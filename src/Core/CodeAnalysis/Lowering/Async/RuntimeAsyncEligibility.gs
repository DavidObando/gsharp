// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Lowering.Async

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis

/// Single shared eligibility predicate for ADR-0232 Runtime Async emission (#6340, #6355).
/// Any ineligible async method falls back silently to the ADR-0023 state-machine pipeline.
internal shared class RuntimeAsyncEligibility {
    /// Returns `true` when [`function`](paramref) is eligible for ADR-0232 Runtime Async emission.
    /// @param program The bound program being lowered.
    /// @param function The candidate async function.
    /// @param body The function's bound body.
    /// @param capabilities The probed corlib capabilities, or `null` when Runtime Async is disabled.
    /// @returns `true` to emit via Runtime Async; `false` to fall back to a state machine.
    internal func IsEligible(
        program BoundProgram,
        function FunctionSymbol,
        body BoundBlockStatement,
        capabilities RuntimeAsyncCapabilities?
    ) bool {
        if !HasEligibleSignatureAndAttributes(function, function.Attributes, body, capabilities) {
            return false
        }
        let isSynthesizedTopLevelEntry = object.ReferenceEquals(function, program.EntryPoint) &&
            function.Declaration == nil &&
            function.IsTopLevelEntryPoint
        if !isSynthesizedTopLevelEntry && function.Declaration == nil && function.LocalDeclaration == nil {
            return false
        }
        return IsBodyEligible(body)
    }

    /// Returns `true` when an async lambda or local function is eligible for Runtime Async emission.
    /// @param literalFunction The original bound lambda or local-function symbol.
    /// @param kickoffFunction The emitted method symbol (the lambda itself or a closure `Invoke` method).
    /// @param body The lowered lambda body.
    /// @param capabilities The probed corlib capabilities, or `null` when Runtime Async is disabled.
    /// @returns `true` to emit via Runtime Async; `false` to fall back to a state machine.
    internal func IsEligibleLambda(
        literalFunction FunctionSymbol,
        kickoffFunction FunctionSymbol,
        body BoundBlockStatement,
        capabilities RuntimeAsyncCapabilities?
    ) bool {
        if !HasEligibleSignatureAndAttributes(kickoffFunction, literalFunction.Attributes, body, capabilities) {
            return false
        }
        if !object.ReferenceEquals(kickoffFunction, literalFunction) {
            if KnownAttributes.HasMethodImplSynchronizedBit(kickoffFunction.Attributes) ||
                HasCustomAsyncMethodBuilderAttribute(kickoffFunction.Attributes) {
                return false
            }
        }
        return IsBodyEligible(body)
    }

    /// Verifies post-lowering invariants on a Runtime Async prepared body before emitting IL.
    /// Rejects any unresolvable awaitable or any suspension point left inside a handler region.
    /// @param preparedBody The body returned by the Runtime Async preparation passes.
    /// @returns `true` when the prepared body is sound to emit directly with `MethodImplAttributes.Async`.
    internal func IsPreparedBodyEligible(preparedBody BoundBlockStatement) bool {
        let walker = PreparedBodyEligibilityWalker()
        walker.Visit(preparedBody)
        return walker.IsEligible
    }

    private func HasEligibleSignatureAndAttributes(
        function FunctionSymbol,
        attributes ImmutableArray[BoundAttribute],
        body BoundBlockStatement,
        capabilities RuntimeAsyncCapabilities?
    ) bool {
        if capabilities == nil {
            return false
        }
        // Decouple ADR-0174 suspend functions and goroutines in Phase 1 (ADR-0232 D2).
        if !function.IsAsync || function.IsSuspending || function.IsAsyncVoid {
            return false
        }
        if function.IsAbstract || function.IsPInvoke {
            return false
        }
        if function.ReturnRefKind != RefKind.None || TypeSymbol.IsByRefLike(function.Type) {
            return false
        }
        for p in function.Parameters {
            if p.RefKind != RefKind.None || p.Type is ByRefTypeSymbol || TypeSymbol.IsByRefLike(p.Type) {
                return false
            }
        }
        if AsyncIteratorDetection.IsAsyncIteratorFunction(function, body) {
            return false
        }
        if KnownAttributes.HasMethodImplSynchronizedBit(attributes) {
            return false
        }
        if HasCustomAsyncMethodBuilderAttribute(attributes) {
            return false
        }
        return true
    }

    private func IsBodyEligible(body BoundBlockStatement) bool {
        let walker = BodyEligibilityWalker()
        walker.Visit(body)
        return walker.IsEligible
    }

    private func HasCustomAsyncMethodBuilderAttribute(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if MetadataTypeSymbolQueries.HasFullName(
                attr.AttributeType,
                "System.Runtime.CompilerServices.AsyncMethodBuilderAttribute"
            ) {
                return true
            }
        }
        return false
    }

    private func CanEmitAwaitExpression(awaitExpr BoundAwaitExpression) bool {
        if awaitExpr.PreboundAwaiter != nil {
            return false
        }
        let operandType = awaitExpr.Expression?.Type
        if operandType == nil {
            return false
        }
        let bare = PlatformTypeSymbol.StripTopLevel(operandType)
        // Runtime Async emit (`ReflectionMetadataEmitter.PlanRuntimeAsyncAwaits` and
        // `MethodBodyEmitter.EmitRuntimeAsyncAwaitExpression`) still requires a legacy
        // reflected CLR type until emit migration completes (ADR-0209 PR 6d).
        if !MetadataTypeSymbolQueries.HasLegacyClrType(bare) {
            return false
        }
        return AwaitableShape.IsAwaitable(bare)
    }

    /// Walks a candidate method body to enforce permanent ECMA-335 Runtime Async exclusions (ADR-0232 D2).
    private class BodyEligibilityWalker : BoundTreeWalker {
        internal prop IsEligible bool {
            get;
            private set;
        }

        init() {
            IsEligible = true
        }

        private func Reject() {
            IsEligible = false
        }

        protected override func VisitGoStatement(node BoundGoStatement) {
            // Only the sink expression runs in the enclosing method; the goroutine body runs in its own closure.
            if IsEligible && node.Sink != nil {
                VisitExpression(node.Sink)
            }
        }

        override func VisitExpression(node BoundExpression?) {
            if !IsEligible || node == nil {
                return
            }
            switch node {
                case BoundStackAllocExpression {
                    // ECMA-335 forbids localloc inside MethodImplAttributes.Async methods.
                    Reject()
                    return
                }
                case awaitExpr is BoundAwaitExpression {
                    if !RuntimeAsyncEligibility.CanEmitAwaitExpression(awaitExpr) {
                        Reject()
                        return
                    }
                }
            }
            base.VisitExpression(node)
        }
    }

    /// Verifies prepared bodies contain no illegal localloc, unresolvable await, or handler suspension point.
    private class PreparedBodyEligibilityWalker : BoundTreeWalker {
        private var handlerDepth int32

        internal prop IsEligible bool {
            get;
            private set;
        }

        init() {
            IsEligible = true
        }

        private func Reject() {
            IsEligible = false
        }

        protected override func VisitGoStatement(node BoundGoStatement) {
            if IsEligible && node.Sink != nil {
                VisitExpression(node.Sink)
            }
        }

        protected override func VisitTryStatement(node BoundTryStatement) {
            if !IsEligible {
                return
            }
            VisitStatement(node.TryBlock)
            handlerDepth++
            try {
                for clause in node.CatchClauses {
                    if clause.Filter != nil {
                        VisitExpression(clause.Filter)
                    }
                    VisitStatement(clause.Body)
                }
                if node.FinallyBlock != nil {
                    VisitStatement(node.FinallyBlock)
                }
            } finally {
                handlerDepth--
            }
        }

        override func VisitExpression(node BoundExpression?) {
            if !IsEligible || node == nil {
                return
            }
            switch node {
                case BoundStackAllocExpression {
                    Reject()
                    return
                }
                case awaitExpr is BoundAwaitExpression {
                    if handlerDepth > 0 || !RuntimeAsyncEligibility.CanEmitAwaitExpression(awaitExpr) {
                        Reject()
                        return
                    }
                }
            }
            base.VisitExpression(node)
        }
    }
}
