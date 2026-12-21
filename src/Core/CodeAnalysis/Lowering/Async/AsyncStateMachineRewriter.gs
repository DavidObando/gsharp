// <copyright file="AsyncStateMachineRewriter.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Lowering.Async

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// First-stage async state-machine lowering orchestrator.
/// @remarks This scaffold wires together the already-landed async emit building blocks:
/// it creates the synthesized state-machine type, materializes the field map,
/// allocates deterministic await resume states, and links the kickoff method to
/// its state machine. It intentionally does not rewrite the kickoff body or
/// relax (cref:AsyncEmitPrecheck) yet; later slices consume the returned
/// plans to build the kickoff stub and `MoveNext` body.
shared class AsyncStateMachineRewriter {
    // Liveness diagnostics and emission must see the same explicit and implicit suspension points.
    // MoveNextBodyRewriter guards native synchronous finally blocks across suspension via `cachedState < 0`,
    // so only awaited finally blocks need lifting (#6476).
    internal func PrepareBody(body BoundBlockStatement, references ReferenceResolver?) BoundBlockStatement {
        let channelAwaited = ChannelOperationRewriter.Rewrite(body, references)
        let exhRewritten = AsyncExceptionHandlerRewriter.Rewrite(channelAwaited, preserveFinallyAcrossSuspension: true)
        return SpillSequenceSpiller.Rewrite(exhRewritten)
    }

    // Runs the shared Runtime Async preparation passes while keeping native try/finally and direct awaits (ADR-0232 D3).
    internal func PrepareRuntimeAsyncBody(body BoundBlockStatement, references ReferenceResolver?) BoundBlockStatement {
        let channelAwaited = ChannelOperationRewriter.Rewrite(body, references)
        let exhRewritten = AsyncExceptionHandlerRewriter.Rewrite(channelAwaited, preserveFinallyAcrossSuspension: true)
        let spilled = SpillSequenceSpiller.RewriteForRuntimeAsync(exhRewritten)
        return RefInitializationHoister.Rewrite(spilled)
    }

    private class AwaitStateCollector : BoundTreeWalker {
        private let allocator ResumableStateAllocator = ResumableStateAllocator()
        private let states ImmutableDictionary[BoundAwaitExpression, int32].Builder = ImmutableDictionary.CreateBuilder[
            BoundAwaitExpression,
            int32
        ]()

        protected override func VisitAwaitExpression(node BoundAwaitExpression) {
            states.Add(node, allocator.AllocateAwaitState())
            base.VisitAwaitExpression(node)
        }

        shared {
            func Allocate(body BoundStatement) ImmutableDictionary[BoundAwaitExpression, int32] {
                let collector = AsyncStateMachineRewriter.AwaitStateCollector()
                collector.Visit(body)
                return collector.states.ToImmutable()
            }
        }
    }

    /// Builds state-machine plans for every async function in
    /// [`program`](paramref).
    /// @param program The bound program to inspect.
    /// @param references The compilation reference resolver, or
    /// `null` when none is available, in which case no builder
    /// resolves and no plan is produced.
    /// @returns A rewrite result containing the original program and one plan
    /// per async function whose builder could be resolved.
    func Rewrite(program BoundProgram?, references ReferenceResolver?) AsyncStateMachineRewriteResult -> Rewrite(
        program,
        references,
        runtimeAsyncCapabilities: nil
    )

    /// Builds state-machine and Runtime Async plans for every async function in [`program`](paramref) (ADR-0232, #6340).
    /// @param program The bound program to inspect.
    /// @param references The compilation reference resolver, or `null`.
    /// @param runtimeAsyncCapabilities The probed corlib capabilities when Runtime Async is enabled, or `null`.
    /// @returns A rewrite result containing state-machine plans and Runtime Async plans.
    internal func Rewrite(
        program BoundProgram?,
        references ReferenceResolver?,
        runtimeAsyncCapabilities RuntimeAsyncCapabilities?
    ) AsyncStateMachineRewriteResult {
        if program == nil {
            throw ArgumentNullException("program")
        }
        let plans = ImmutableArray.CreateBuilder[AsyncStateMachinePlan]()
        let runtimeAsyncPlans = ImmutableArray.CreateBuilder[RuntimeAsyncMethodPlan]()
        let candidates = List[KeyValuePair[FunctionSymbol, BoundBlockStatement]]()
        for pair in program.Functions {
            if pair.Key.IsAsyncOrSuspending {
                candidates.Add(pair)
            }
        }
        if candidates.Count == 0 {
            return AsyncStateMachineRewriteResult(
                program,
                plans.ToImmutable(),
                runtimeAsyncPlans.ToImmutable(),
                runtimeAsyncCapabilities
            )
        }
        let ordinalsByScopeAndName = Dictionary[string, int32]()
        // Issue #4663: the key ties for same-named, same-signature methods on
        // different types; break ties in source order, never hash order.
        for pair in candidates
            .OrderBy(
                (pair KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> GetFunctionSortKey(program, pair.Key),
                StringComparer.Ordinal
            )
            .ThenBy(
                (pair KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> pair.Key,
                SymbolSourceOrderComparer.Instance
            ) {
            let function = pair.Key
            // Skip async iterators — they are handled by the async iterator rewriter.
            if AsyncIteratorDetection.IsAsyncIteratorFunction(function, pair.Value) {
                continue
            }
            if RuntimeAsyncEligibility.IsEligible(program, function, pair.Value, runtimeAsyncCapabilities) {
                let preparedBody = PrepareRuntimeAsyncBody(pair.Value, references)
                if RuntimeAsyncEligibility.IsPreparedBodyEligible(preparedBody) && RuntimeAsyncMethodPlan.TryCreate(
                    function,
                    preparedBody,
                    references
                ) is {} runtimePlan {
                    function.StateMachineType = nil
                    function.IsRuntimeAsyncEmitted = true
                    runtimeAsyncPlans.Add(runtimePlan)
                    continue
                }
            }
            function.IsRuntimeAsyncEmitted = false
            let ordinal = AllocateTypeOrdinal(program, function, ordinalsByScopeAndName)
            let spilledBody = PrepareBody(pair.Value, references)
            // Eliminate ref locals (byref pointers) that cannot be hoisted into
            // state-machine fields. Inlines operand expressions at each use site.
            let refHoisted = RefInitializationHoister.Rewrite(spilledBody)
            let stateMachine SynthesizedStateMachineType? = AsyncStateMachineTypeBuilder.Build(
                function,
                refHoisted,
                references,
                ordinal
            )
            if stateMachine == nil {
                function.StateMachineType = nil
                continue
            }
            let fieldMap = AsyncStateMachineFieldMap.Create(stateMachine, refHoisted)
            let awaitStates = AsyncStateMachineRewriter.AwaitStateCollector.Allocate(refHoisted)
            let kickoffPlan = KickoffBodyBuilder.Build(function, fieldMap)
            let moveNextPlan = MoveNextBodyBuilder.Build(refHoisted, awaitStates)
            function.StateMachineType = stateMachine
            plans.Add(
                AsyncStateMachinePlan(
                    function,
                    refHoisted,
                    stateMachine,
                    fieldMap,
                    awaitStates,
                    kickoffPlan,
                    moveNextPlan
                ){References = references}
            )
        }
        return AsyncStateMachineRewriteResult(
            program,
            plans.ToImmutable(),
            runtimeAsyncPlans.ToImmutable(),
            runtimeAsyncCapabilities
        )
    }

    /// Builds a Runtime Async plan for a single async lambda or local function (ADR-0232 D4, #6355).
    /// @param literalFunction The original bound lambda or local-function symbol.
    /// @param kickoffFunction The emitted method symbol (the lambda itself or a closure `Invoke` method).
    /// @param body The lowered lambda body (already closure-rewritten if captures exist).
    /// @param references The compilation reference resolver.
    /// @param capabilities The probed corlib capabilities, or `null` when Runtime Async is disabled.
    /// @returns A Runtime Async plan, or `null` to fall back to an ADR-0023 state machine.
    internal func RewriteSingleRuntimeAsync(
        literalFunction FunctionSymbol,
        kickoffFunction FunctionSymbol,
        body BoundBlockStatement,
        references ReferenceResolver?,
        capabilities RuntimeAsyncCapabilities?
    ) RuntimeAsyncMethodPlan? {
        if !RuntimeAsyncEligibility.IsEligibleLambda(literalFunction, kickoffFunction, body, capabilities) {
            return nil
        }
        let preparedBody = PrepareRuntimeAsyncBody(body, references)
        if !RuntimeAsyncEligibility.IsPreparedBodyEligible(preparedBody) {
            return nil
        }
        if RuntimeAsyncMethodPlan.TryCreate(kickoffFunction, preparedBody, references) is {} runtimePlan {
            kickoffFunction.StateMachineType = nil
            kickoffFunction.IsRuntimeAsyncEmitted = true
            return runtimePlan
        }
        return nil
    }

    /// Builds a state-machine plan for a single async lambda function.
    /// Used by the emitter after closure synthesis has produced the final
    /// lambda body.
    /// @param function The lambda's function symbol (must have IsAsync == true).
    /// @param body The lambda body (already closure-rewritten if captures exist).
    /// @param references The compilation reference resolver.
    /// @param packageName The host package name for ordinal allocation.
    /// @returns A plan, or null if the builder could not be resolved.
    func RewriteSingle(
        function FunctionSymbol?,
        body BoundBlockStatement,
        references ReferenceResolver?,
        packageName string
    ) AsyncStateMachinePlan? {
        if function == nil || !function.IsAsyncOrSuspending {
            return nil
        }
        let ordinalsByScopeAndName = Dictionary[string, int32]()
        let key = (packageName ?? string.Empty) + ":" + function.Name
        ordinalsByScopeAndName.TryGetValue(key, out var ordinal)
        ordinalsByScopeAndName[key] = ordinal + 1
        let spilledBody = PrepareBody(body, references)
        let refHoisted = RefInitializationHoister.Rewrite(spilledBody)
        let stateMachine SynthesizedStateMachineType? = AsyncStateMachineTypeBuilder.Build(
            function,
            refHoisted,
            references,
            ordinal
        )
        if stateMachine == nil {
            function.StateMachineType = nil
            return nil
        }
        let fieldMap = AsyncStateMachineFieldMap.Create(stateMachine, refHoisted)
        let awaitStates = AsyncStateMachineRewriter.AwaitStateCollector.Allocate(refHoisted)
        let kickoffPlan = KickoffBodyBuilder.Build(function, fieldMap)
        let moveNextPlan = MoveNextBodyBuilder.Build(refHoisted, awaitStates)
        function.StateMachineType = stateMachine
        return AsyncStateMachinePlan(
            function,
            refHoisted,
            stateMachine,
            fieldMap,
            awaitStates,
            kickoffPlan,
            moveNextPlan
        ){References = references}
    }

    private func AllocateTypeOrdinal(
        program BoundProgram,
        function FunctionSymbol,
        ordinalsByScopeAndName Dictionary[string, int32]
    ) int32 {
        let packageName = function.Package?.Name ?? program.PackageName ?? string.Empty
        let key = packageName + ":" + function.Name
        ordinalsByScopeAndName.TryGetValue(key, out var ordinal)
        ordinalsByScopeAndName[key] = ordinal + 1
        return ordinal
    }

    private func GetFunctionSortKey(program BoundProgram, function FunctionSymbol) string {
        let packageName = function.Package?.Name ?? program.PackageName ?? string.Empty
        let parameterTypes = string.Join(
            ",",
            function.Parameters.Select((parameter ParameterSymbol) -> parameter.Type?.Name ?? string.Empty)
        )
        return packageName + ":" + function.Name + ":" + function.Parameters.Length.ToString() + ":" + parameterTypes
    }
}

/// Result of running the async state-machine rewriter scaffold.
class AsyncStateMachineRewriteResult {
    /// Initializes a new instance of the (cref:AsyncStateMachineRewriteResult) class.
    /// @param program The program passed to the rewriter.
    /// @param stateMachines The synthesized state-machine plans.
    init(program BoundProgram, stateMachines ImmutableArray[AsyncStateMachinePlan]) {
        Program = program
        StateMachines = stateMachines
        RuntimeAsyncMethods = ImmutableArray[RuntimeAsyncMethodPlan].Empty
    }

    internal init(
        program BoundProgram,
        stateMachines ImmutableArray[AsyncStateMachinePlan],
        runtimeAsyncMethods ImmutableArray[RuntimeAsyncMethodPlan],
        runtimeAsyncCapabilities RuntimeAsyncCapabilities?
    ) {
        Program = program
        StateMachines = stateMachines
        RuntimeAsyncMethods = runtimeAsyncMethods
        RuntimeAsyncCapabilities = runtimeAsyncCapabilities
    }

    /// Gets the bound program passed to the rewriter.
    prop Program BoundProgram {
        get;
    }

    /// Gets the synthesized state-machine plans.
    prop StateMachines ImmutableArray[AsyncStateMachinePlan] {
        get;
    }

    /// Gets the methods lowered for .NET 11 Runtime Async emission (ADR-0232, #6340).
    internal prop RuntimeAsyncMethods ImmutableArray[RuntimeAsyncMethodPlan] {
        get;
    }

    /// Gets the probed corlib capabilities when Runtime Async is enabled.
    internal prop RuntimeAsyncCapabilities RuntimeAsyncCapabilities? {
        get;
    }
}

/// Captures the synthesized artifacts for one async kickoff method.
class AsyncStateMachinePlan {
    /// Initializes a new instance of the (cref:AsyncStateMachinePlan) class.
    /// @param kickoffMethod The original async kickoff method.
    /// @param loweredBody The lowered body that will become `MoveNext`.
    /// @param stateMachine The synthesized state-machine type.
    /// @param fieldMap The state-machine field map.
    /// @param awaitResumeStates Resume-state numbers keyed by await expression.
    /// @param kickoffPlan The planned kickoff body shape.
    /// @param moveNextPlan The planned `MoveNext` body shape.
    init(
        kickoffMethod FunctionSymbol,
        loweredBody BoundBlockStatement,
        stateMachine SynthesizedStateMachineType,
        fieldMap AsyncStateMachineFieldMap,
        awaitResumeStates ImmutableDictionary[BoundAwaitExpression, int32],
        kickoffPlan KickoffBodyPlan,
        moveNextPlan MoveNextBodyPlan
    ) {
        KickoffMethod = kickoffMethod ?? throw ArgumentNullException("kickoffMethod")
        LoweredBody = loweredBody ?? throw ArgumentNullException("loweredBody")
        StateMachine = stateMachine ?? throw ArgumentNullException("stateMachine")
        FieldMap = fieldMap ?? throw ArgumentNullException("fieldMap")
        AwaitResumeStates = awaitResumeStates ?? ImmutableDictionary[BoundAwaitExpression, int32].Empty
        KickoffPlan = kickoffPlan ?? throw ArgumentNullException("kickoffPlan")
        MoveNextPlan = moveNextPlan ?? throw ArgumentNullException("moveNextPlan")
    }

    /// Gets the original async kickoff method.
    prop KickoffMethod FunctionSymbol {
        get;
    }

    /// Gets the lowered body that will become `MoveNext`.
    prop LoweredBody BoundBlockStatement {
        get;
    }

    /// Gets the synthesized state-machine type.
    prop StateMachine SynthesizedStateMachineType {
        get;
    }

    /// Gets the state-machine field map.
    prop FieldMap AsyncStateMachineFieldMap {
        get;
    }

    /// Gets await resume-state numbers keyed by await expression.
    prop AwaitResumeStates ImmutableDictionary[BoundAwaitExpression, int32] {
        get;
    }

    /// Gets the compilation reference resolver used when planning this state machine.
    internal prop References ReferenceResolver? {
        get;
        init;
    }

    /// Gets the planned kickoff body shape.
    prop KickoffPlan KickoffBodyPlan {
        get;
    }

    /// Gets the planned `MoveNext` body shape.
    prop MoveNextPlan MoveNextBodyPlan {
        get;
    }
}
