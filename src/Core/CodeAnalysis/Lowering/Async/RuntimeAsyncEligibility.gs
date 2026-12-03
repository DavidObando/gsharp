// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Lowering.Async

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis

/// Single shared eligibility predicate for ADR-0232 Slice 1 Runtime Async emission (#6340).
/// Any ineligible async method falls back silently to the ADR-0023 state-machine pipeline.
internal shared class RuntimeAsyncEligibility {
    /// Returns `true` when [`function`](paramref) satisfies the ADR-0232 Slice 1 safety boundary.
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
        if KnownAttributes.HasMethodImplSynchronizedBit(function.Attributes) {
            return false
        }
        if HasCustomAsyncMethodBuilderAttribute(function.Attributes) {
            return false
        }
        let isSynthesizedTopLevelEntry = object.ReferenceEquals(function, program.EntryPoint) &&
            function.Declaration == nil &&
            function.IsTopLevelEntryPoint
        // Slice 1 excludes local functions and lambdas (deferred to Slice 2).
        if !isSynthesizedTopLevelEntry {
            if function.Declaration == nil || function.LocalDeclaration != nil {
                return false
            }
        }
        // Slice 1 allows free, shared, and class instance methods; struct instance methods stay on fallback
        // until Slice 2 implements by-value `*this` snapshot lowering (ADR-0232 D4/D6).
        if function.IsInstanceMethod {
            if function.ReceiverType is not StructSymbol{IsClass: true} {
                return false
            }
        } else if function.StaticOwnerType is InterfaceSymbol {
            return false
        }
        // Check Slice 1 body safety invariants.
        let walker = Slice1BodyEligibilityWalker()
        walker.Visit(body)
        return walker.IsEligible
    }

    private func HasCustomAsyncMethodBuilderAttribute(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if attr.AttributeType?.ClrType?.FullName == "System.Runtime.CompilerServices.AsyncMethodBuilderAttribute" {
                return true
            }
        }
        return false
    }

    /// Walks a method body to enforce the Slice 1 safety boundary (ADR-0232 D6 Slice 1).
    private class Slice1BodyEligibilityWalker : BoundTreeWalker {
        private var allowedTopLevelAwait BoundAwaitExpression?
        private var expressionDepth int32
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

        override func VisitStatement(node BoundStatement?) {
            if !IsEligible || node == nil {
                return
            }
            switch node {
                case BoundTryStatement, BoundFixedStatement, BoundGoStatement, BoundAwaitForRangeStatement {
                    Reject()
                    return
                }
                case exprStmt is BoundExpressionStatement {
                    if expressionDepth == 0 && TryExtractSafeTopLevelAwait(exprStmt.Expression, out var topAwait) {
                        VisitWithAllowedAwait(exprStmt.Expression, topAwait)
                        return
                    }
                }
                case decl is BoundVariableDeclaration {
                    // Reject ref-alias locals until Slice 2 wires RefInitializationHoister.
                    // Short-lived ref struct locals (e.g. DefaultInterpolatedStringHandler) are safe because
                    // RefStructAsyncLivenessAnalyzer already rejects any ref struct live across await (GS0219).
                    if IsByRefVariable(decl.Variable) {
                        Reject()
                        return
                    }
                    if expressionDepth == 0 &&
                        decl.Initializer != nil &&
                        TryExtractSafeTopLevelAwait(decl.Initializer, out var topAwait) {
                        VisitWithAllowedAwait(decl.Initializer, topAwait)
                        return
                    }
                }
                case ret is BoundReturnStatement {
                    if expressionDepth == 0 &&
                        ret.Expression != nil &&
                        TryExtractSafeTopLevelAwait(ret.Expression, out var topAwait) {
                        VisitWithAllowedAwait(ret.Expression, topAwait)
                        return
                    }
                }
            }
            base.VisitStatement(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if !IsEligible || node == nil {
                return
            }
            // Increment expressionDepth for every expression so statements nested inside expressions
            // (for example BoundBlockExpression) can never be treated as stack-empty statement-level awaits.
            expressionDepth++
            try {
                switch node {
                    case BoundStackAllocExpression,
                    BoundBaseClassCallExpression,
                    BoundBaseInterfaceCallExpression,
                    BoundFunctionLiteralExpression {
                        Reject()
                        return
                    }
                    case userCall is BoundUserInstanceCallExpression {
                        if userCall.Method.Name.StartsWith("<>n__", StringComparison.Ordinal) {
                            Reject()
                            return
                        }
                    }
                    case methodGroup is BoundMethodGroupExpression {
                        if methodGroup.ForceNonVirtualDispatch ||
                            (methodGroup.Function?.Name.StartsWith("<>n__", StringComparison.Ordinal) == true) {
                            Reject()
                            return
                        }
                    }
                    case eventSub is BoundEventSubscriptionExpression {
                        if eventSub.IsNonVirtualBaseCall {
                            Reject()
                            return
                        }
                    }
                    case clrEventSub is BoundClrEventSubscriptionExpression {
                        if clrEventSub.IsNonVirtualBaseCall {
                            Reject()
                            return
                        }
                    }
                    case importedInstance is BoundImportedInstanceCallExpression {
                        if importedInstance.IsNonVirtualBaseCall || ChannelRuntimeBinder.IsScopeExit(
                            importedInstance
                        ) ||
                            ChannelRuntimeBinder.IsSelectWait(importedInstance) ||
                            ChannelRuntimeBinder.IsAsyncLetCancelIfUnread(importedInstance) {
                            Reject()
                            return
                        }
                    }
                    case importedStatic is BoundImportedCallExpression {
                        if ChannelRuntimeBinder.IsFacadeCall(importedStatic, "Receive") ||
                            ChannelRuntimeBinder.IsFacadeCall(importedStatic, "Receive2") ||
                            ChannelRuntimeBinder.IsFacadeCall(importedStatic, "Send") {
                            Reject()
                            return
                        }
                    }
                    case v is BoundVariableExpression when IsByRefVariable(v.Variable) {
                        Reject()
                        return
                    }
                    case awaitExpr is BoundAwaitExpression {
                        if !object.ReferenceEquals(awaitExpr, allowedTopLevelAwait) {
                            Reject()
                            return
                        }
                        if !CanEmitAwaitExpression(awaitExpr) {
                            Reject()
                            return
                        }
                        // Clear allowedTopLevelAwait before visiting the operand so nested awaits reject.
                        let saved = allowedTopLevelAwait
                        allowedTopLevelAwait = nil
                        try {
                            VisitExpression(awaitExpr.Expression)
                        } finally {
                            allowedTopLevelAwait = saved
                        }
                        return
                    }
                }
                base.VisitExpression(node)
            } finally {
                expressionDepth--
            }
        }

        private func VisitWithAllowedAwait(expression BoundExpression, topAwait BoundAwaitExpression) {
            let saved = allowedTopLevelAwait
            allowedTopLevelAwait = topAwait
            try {
                VisitExpression(expression)
            } finally {
                allowedTopLevelAwait = saved
            }
        }

        private func TryExtractSafeTopLevelAwait(
            expression BoundExpression,
            @NotNullWhen(true) out awaitExpr BoundAwaitExpression?
        ) bool {
            awaitExpr = nil
            if expression is BoundAwaitExpression direct {
                awaitExpr = direct
                return true
            }
            if expression is BoundAssignmentExpression assign && !IsByRefVariable(assign.Variable) {
                if assign.Expression is BoundAwaitExpression assignedAwait {
                    awaitExpr = assignedAwait
                    return true
                }
                if assign.Expression is BoundConversionExpression conv &&
                    conv.Expression is BoundAwaitExpression convertedAssignAwait {
                    awaitExpr = convertedAssignAwait
                    return true
                }
            }
            if expression is BoundConversionExpression conv && conv.Expression is BoundAwaitExpression convertedAwait {
                awaitExpr = convertedAwait
                return true
            }
            return false
        }

        private func IsByRefVariable(variable VariableSymbol) bool {
            // `var p = &x` binds a ByRefTypeSymbol local with RefKind.None; `let ref`/`var ref` sets RefKind.
            // Both require RefInitializationHoister (Slice 2) before Runtime Async emission.
            if variable.Type is ByRefTypeSymbol {
                return true
            }
            if variable is LocalVariableSymbol local && local.RefKind != RefKind.None {
                return true
            }
            return false
        }

        private func CanEmitAwaitExpression(awaitExpr BoundAwaitExpression) bool {
            let operandType = awaitExpr.Expression?.Type
            if operandType == nil {
                return false
            }
            let bare = PlatformTypeSymbol.StripTopLevel(operandType)
            let clr = bare.ClrType
            if clr == nil {
                return false
            }
            return AwaitableShape.Resolve(clr) != nil
        }
    }
}
