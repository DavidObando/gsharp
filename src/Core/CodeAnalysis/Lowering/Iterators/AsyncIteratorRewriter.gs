// <copyright file="AsyncIteratorRewriter.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Lowering.Iterators

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Rewrites async iterator functions (explicitly async or containing `yield`, and returning
/// `IAsyncEnumerable<T>` or `IAsyncEnumerator<T>`)
/// into state-machine classes. Combines the yield-lowering of
/// (cref:IteratorRewriter) with the await-lowering of
/// (cref:AsyncStateMachineRewriter).
shared class AsyncIteratorRewriter {
    /// Assigns monotonically decreasing yield states starting from
    /// (cref:StateMachineStates.FirstResumableAsyncIteratorState) (-4, -5, ...).
    class YieldStateCollector : BoundTreeWalker {
        private let allocator ResumableStateAllocator = ResumableStateAllocator()
        private let states ImmutableDictionary[BoundYieldStatement, int32].Builder = ImmutableDictionary.CreateBuilder[
            BoundYieldStatement,
            int32
        ]()
        prop States ImmutableDictionary[BoundYieldStatement, int32] -> states.ToImmutable()

        protected override func VisitYieldStatement(node BoundYieldStatement) {
            states.Add(node, allocator.AllocateYieldState())
        }
    }

    /// Assigns monotonically increasing await states starting from 0.
    class AwaitStateCollector : BoundTreeWalker {
        private let allocator ResumableStateAllocator = ResumableStateAllocator()
        private let states ImmutableDictionary[BoundAwaitExpression, int32].Builder = ImmutableDictionary.CreateBuilder[
            BoundAwaitExpression,
            int32
        ]()
        prop States ImmutableDictionary[BoundAwaitExpression, int32] -> states.ToImmutable()

        protected override func VisitAwaitExpression(node BoundAwaitExpression) {
            states.Add(node, allocator.AllocateAwaitState())
            base.VisitAwaitExpression(node)
        }
    }

    private class AwaiterTypeCollector : BoundTreeWalker {
        private let references ReferenceResolver?

        init(references ReferenceResolver? = nil) {
            this.references = references
            AwaiterTypes = List[(ClrType Type, TypeSymbol TypeSymbol)]()
        }

        prop AwaiterTypes List[(ClrType Type, TypeSymbol TypeSymbol)] {
            get;
        }

        protected override func VisitAwaitExpression(node BoundAwaitExpression) {
            let shape AwaitableShape? = AwaitableShape.Resolve(node.Expression?.Type, references)
            if shape != nil {
                AwaiterTypes.Add(
                    (
                        shape.AwaiterType,
                        node.AwaiterTypeSymbol ??
                            shape.SubstitutedAwaiterType ??
                            TypeSymbol.FromClrTypeWithoutNullability(shape.AwaiterType, NullabilityFreeReason.EmitShape)
                    )
                )
            }
            base.VisitAwaitExpression(node)
        }
    }

    /// Scans the bound program for async iterator functions and builds rewrite plans.
    /// @param program The bound program.
    /// @param references The compilation's reference resolver, used to lower channel operations onto their
    /// suspending forms (ADR-0174 D4); `null` leaves them blocking.
    /// @returns The rewrite result.
    func Rewrite(program BoundProgram?, references ReferenceResolver? = nil) AsyncIteratorRewriteResult {
        if program == nil {
            throw ArgumentNullException("program")
        }
        let plans = ImmutableArray.CreateBuilder[AsyncIteratorPlan]()
        let candidates = List[KeyValuePair[FunctionSymbol, BoundBlockStatement]]()
        for pair in program.Functions {
            if AsyncIteratorDetection.IsAsyncIteratorFunction(pair.Key, pair.Value) {
                candidates.Add(pair)
            }
        }
        if candidates.Count == 0 {
            return AsyncIteratorRewriteResult(program, plans.ToImmutable())
        }
        // Issue #4663: the name order ties for same-named functions; break ties stably.
        for pair in candidates.OrderBy(
            (p KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> p.Key.Name,
            StringComparer.Ordinal
        )
            .ThenBy(
            (p KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> p.Key,
            SymbolSourceOrderComparer.Instance
        ) {
            let function = pair.Key
            let body = pair.Value
            let elementType TypeSymbol? = GetAsyncIteratorElementType(function.Type)
            if elementType == nil {
                continue
            }
            // Issue #2662: lower loops first so synthesized await-for locals
            // and awaits participate in state-machine slot/state allocation.
            var loweredBody = Lowerer.Lower(body, references)
            // ADR-0174 D4: channel operations park the state machine, not a thread.
            loweredBody = ChannelOperationRewriter.Rewrite(loweredBody, references)
            // Run async lowering pipeline on the body: exception handler rewrite,
            // spill, ref-hoist. This lifts awaits to statement level.
            let exhRewritten = AsyncExceptionHandlerRewriter.Rewrite(loweredBody, preserveFinallyAcrossSuspension: true)
            var spilledBody = SpillSequenceSpiller.Rewrite(exhRewritten)
            spilledBody = SpillSequenceSpiller.RewriteIteratorBlocks(spilledBody)
            let refHoisted = RefInitializationHoister.Rewrite(spilledBody)
            // Collect yields (for state assignment) and awaits.
            let yieldCollector = AsyncIteratorRewriter.YieldStateCollector()
            yieldCollector.Visit(refHoisted)
            let awaitCollector = AsyncIteratorRewriter.AwaitStateCollector()
            awaitCollector.Visit(refHoisted)
            // Reuse the ordinary async capture analysis so assignment-only
            // loop variables and nested-lambda captures are both hoisted.
            let hoist = AsyncCaptureWalker.Analyze(refHoisted, function.Parameters)
            let hoistedLocals = hoist.Locals.Concat(hoist.SpillLocals).Cast[VariableSymbol]().ToImmutableArray()
            // Collect awaiter types for pooled awaiter fields.
            let awaiterTypes = CollectAwaiterTypes(refHoisted, references)
            let plan = AsyncIteratorPlan(
                function,
                refHoisted,
                elementType,
                yieldCollector.States,
                awaitCollector.States,
                hoistedLocals,
                awaiterTypes
            ){References = references}
            plans.Add(plan)
        }
        return AsyncIteratorRewriteResult(program, plans.ToImmutable())
    }

    private func GetAsyncIteratorElementType(type TypeSymbol) TypeSymbol? -> AsyncIteratorDetection.GetElementType(type)

    private func CollectAwaiterTypes(body BoundStatement, references ReferenceResolver?) ImmutableArray[
        (PoolKey Type, FieldType TypeSymbol)
    ] {
        let collector = AsyncIteratorRewriter.AwaiterTypeCollector(references)
        collector.Visit(body)
        let result = ImmutableArray.CreateBuilder[(Type, TypeSymbol)]()
        let seen = HashSet[string](StringComparer.Ordinal)
        for (awaiterClrType, awaiterTypeSymbol) in collector.AwaiterTypes {
            let poolKey = SynthesizedStateMachineType.GetAwaiterPoolKey(awaiterClrType, awaiterTypeSymbol)
            if !seen.Add(poolKey) {
                continue
            }
            if awaiterClrType.IsValueType {
                result.Add((awaiterClrType, awaiterTypeSymbol))
            } else {
                result.Add(
                    (
                        typeof(object),
                        TypeSymbol.FromClrTypeWithoutNullability(typeof(object), NullabilityFreeReason.TypeLiteral)
                    )
                )
            }
        }
        return result.ToImmutable()
    }
}

/// Result of running the async iterator rewriter.
class AsyncIteratorRewriteResult {
    init(program BoundProgram, plans ImmutableArray[AsyncIteratorPlan]) {
        Program = program
        Plans = plans
    }

    prop Program BoundProgram {
        get;
    }

    prop Plans ImmutableArray[AsyncIteratorPlan] {
        get;
    }
}

/// Plan for rewriting a single async iterator function into a state machine.
class AsyncIteratorPlan {
    init(
        function FunctionSymbol,
        loweredBody BoundBlockStatement,
        elementType TypeSymbol,
        yieldStates ImmutableDictionary[BoundYieldStatement, int32],
        awaitStates ImmutableDictionary[BoundAwaitExpression, int32],
        hoistedLocals ImmutableArray[VariableSymbol],
        awaiterTypes ImmutableArray[(PoolKey Type, FieldType TypeSymbol)]
    ) {
        Function = function
        LoweredBody = loweredBody
        ElementType = elementType
        YieldStates = yieldStates
        AwaitStates = awaitStates
        HoistedLocals = hoistedLocals
        AwaiterTypes = awaiterTypes
    }

    prop Function FunctionSymbol {
        get;
    }

    prop LoweredBody BoundBlockStatement {
        get;
    }

    prop ElementType TypeSymbol {
        get;
    }

    prop YieldStates ImmutableDictionary[BoundYieldStatement, int32] {
        get;
    }

    prop AwaitStates ImmutableDictionary[BoundAwaitExpression, int32] {
        get;
    }

    prop HoistedLocals ImmutableArray[VariableSymbol] {
        get;
    }

    prop AwaiterTypes ImmutableArray[(PoolKey Type, FieldType TypeSymbol)] {
        get;
    }

    /// Gets the compilation reference resolver used when planning this async iterator.
    internal prop References ReferenceResolver? {
        get;
        init;
    }

    /// Returns true if the function returns IAsyncEnumerable (vs IAsyncEnumerator).
    /// IAsyncEnumerable gets GetAsyncEnumerator; IAsyncEnumerator does not.
    prop IsEnumerable bool {
        get -> AsyncIteratorDetection.IsAsyncEnumerable(Function.Type)
    }
}
