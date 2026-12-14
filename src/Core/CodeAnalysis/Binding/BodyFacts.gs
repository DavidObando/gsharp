// <copyright file="BodyFacts.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Runtime.CompilerServices

/// Bitmask of pure boolean facts computed in one fused pass over a bound body (#5131).
@Flags
internal enum BodyFactFlags {
    None = 0,
    ContainsYieldInOwnScope = 1,
    ContainsAwaitInOwnScope = 2,
    ContainsAwaitForRangeInOwnScope = 4,
    ContainsFixedInOwnScope = 8,
    ContainsLabelInOwnScope = 16,
    ContainsGotoInOwnScope = 32,
    ContainsYieldInBlockExpressionInOwnScope = 64,
    ContainsControlFlowInBlockExpressionInOwnScope = 128,
    HasAnonymousObjectInOwnScope = 256,
    HasNestedFunctionLiteral = 512,
    All = 1023
}

/// Issue #5131: facts about one bound body, computed once per body object.
/// Each fact is a pure function of the immutable bound tree, so every
/// consumer of the same body object reads one answer instead of walking the
/// tree again. A body is keyed by reference; a rewritten body is a new object
/// and is computed on its own.
///
/// An entry lives as long as its body. A slot is filled under the entry's
/// lock, so concurrent callers compute the fused bitmask once, and a walk that
/// throws leaves the slot empty. The measurement counters `bodyfacts.*-walks`
/// and `bodyfacts.*-reuses` report which happened.
internal shared class BodyFacts {
    private class BodyFactCollector : BoundTreeWalker {
        private var blockExpressionDepth int32

        internal var Flags BodyFactFlags

        public override func VisitStatement(node BoundStatement?) {
            if node == nil || Flags == BodyFactFlags.All {
                return
            }
            if node.Syntax is YieldStatementSyntax {
                Flags |= BodyFactFlags.ContainsYieldInOwnScope
            }
            switch node.Kind {
                case BoundNodeKind.YieldStatement {
                    Flags |= BodyFactFlags.ContainsYieldInOwnScope
                    if blockExpressionDepth > 0 {
                        Flags |= BodyFactFlags.ContainsYieldInBlockExpressionInOwnScope |
                        BodyFactFlags.ContainsControlFlowInBlockExpressionInOwnScope
                    }
                }
                case BoundNodeKind.LabelStatement {
                    Flags |= BodyFactFlags.ContainsLabelInOwnScope
                    return
                }
                case BoundNodeKind.GotoStatement {
                    Flags |= BodyFactFlags.ContainsGotoInOwnScope
                    if blockExpressionDepth > 0 {
                        Flags |= BodyFactFlags.ContainsControlFlowInBlockExpressionInOwnScope
                    }
                    return
                }
                case BoundNodeKind.ConditionalGotoStatement {
                    Flags |= BodyFactFlags.ContainsGotoInOwnScope
                    if blockExpressionDepth > 0 {
                        Flags |= BodyFactFlags.ContainsControlFlowInBlockExpressionInOwnScope
                    }
                }
                case BoundNodeKind.ReturnStatement, BoundNodeKind.ThrowStatement {
                    if blockExpressionDepth > 0 {
                        Flags |= BodyFactFlags.ContainsControlFlowInBlockExpressionInOwnScope
                    }
                }
                case BoundNodeKind.FixedStatement {
                    Flags |= BodyFactFlags.ContainsFixedInOwnScope
                }
                case BoundNodeKind.AwaitForRangeStatement {
                    Flags |= BodyFactFlags.ContainsAwaitForRangeInOwnScope
                }
                default { }
            }
            base.VisitStatement(node)
        }

        public override func VisitExpression(node BoundExpression?) {
            if node == nil || Flags == BodyFactFlags.All {
                return
            }
            if node is BoundFunctionLiteralExpression {
                Flags |= BodyFactFlags.HasNestedFunctionLiteral
            }
            base.VisitExpression(node)
        }

        protected override func VisitAwaitExpression(node BoundAwaitExpression) {
            Flags |= BodyFactFlags.ContainsAwaitInOwnScope
            base.VisitAwaitExpression(node)
        }

        protected override func VisitBlockExpression(node BoundBlockExpression) {
            blockExpressionDepth++
            base.VisitBlockExpression(node)
            blockExpressionDepth--
        }

        protected override func VisitStructLiteralExpression(node BoundStructLiteralExpression) {
            if IsAnonymousObjectType(node.StructType) {
                Flags |= BodyFactFlags.HasAnonymousObjectInOwnScope
            }
            base.VisitStructLiteralExpression(node)
        }

        protected override func VisitConstructorCallExpression(node BoundConstructorCallExpression) {
            if IsAnonymousObjectType(node.StructType) {
                Flags |= BodyFactFlags.HasAnonymousObjectInOwnScope
            }
            base.VisitConstructorCallExpression(node)
        }

        shared {
            private func IsAnonymousObjectType(type StructSymbol?) bool {
                if type == nil {
                    return false
                }
                let definition = type.Definition ?? type
                return definition.IsAnonymousLiteral || definition.Declaration?.IsSynthesizedRichAnonymousObject == true
            }
        }
    }

    private class NestedAnonymousObjectScanner : BoundTreeWalker {
        internal var Found bool

        public override func VisitStatement(node BoundStatement?) {
            if Found || node == nil {
                return
            }
            base.VisitStatement(node)
        }

        public override func VisitExpression(node BoundExpression?) {
            if Found || node == nil {
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument is {} closedArg {
                    VisitExpression(closedArg)
                }
                if !Found && BodyFacts.HasAnonymousObject(literal.Body, includeNestedFunctions: true) {
                    Found = true
                }
                return
            }
            base.VisitExpression(node)
        }
    }

    private class Slots {
        internal var HasComputedFlags bool
        internal var Flags BodyFactFlags
        internal var PreservedFlags BodyFactFlags
        internal var LoweredLambdaBody BoundBlockStatement?
    }

    private let Entries ConditionalWeakTable[BoundStatement, Slots] = ConditionalWeakTable[BoundStatement, Slots]()
    private let CreateSlots ConditionalWeakTable[BoundStatement, Slots].CreateValueCallback = (_ BoundStatement) ->
    Slots()

    /// Computes or returns the fused fact bitmask for [`body`](paramref).
    /// @param body The bound body.
    /// @returns The cached (cref:BodyFactFlags) for the body's own lexical scope.
    func GetFlags(body BoundStatement) BodyFactFlags {
        return GetFlagsCore(body, out _)
    }

    /// Returns whether [`body`](paramref) contains a yield in its own lexical
    /// scope. Nested function and lambda bodies are opaque.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains a yield.
    func ContainsYield(body BoundStatement) bool {
        let slots = Entries.GetValue(body, CreateSlots)
        lock slots {
            if (slots.PreservedFlags & BodyFactFlags.ContainsYieldInOwnScope) != BodyFactFlags.None {
                CompilationMeasurements.Count("bodyfacts.reuses")
                CompilationMeasurements.Count("bodyfacts.yield-reuses")
                return true
            }
            if slots.HasComputedFlags {
                CompilationMeasurements.Count("bodyfacts.reuses")
                CompilationMeasurements.Count("bodyfacts.yield-reuses")
                return (slots.Flags & BodyFactFlags.ContainsYieldInOwnScope) != BodyFactFlags.None
            }
            let collector = BodyFactCollector()
            collector.Visit(body)
            let flags = collector.Flags | slots.PreservedFlags
            slots.Flags = flags
            slots.HasComputedFlags = true
            CompilationMeasurements.Count("bodyfacts.walks")
            CompilationMeasurements.Count("bodyfacts.yield-walks")
            return (flags & BodyFactFlags.ContainsYieldInOwnScope) != BodyFactFlags.None
        }
    }

    /// Returns whether [`body`](paramref) contains an `await` expression in its
    /// own lexical scope. Nested function and lambda bodies are opaque.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains a (cref:BoundAwaitExpression).
    func ContainsAwait(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsAwaitInOwnScope,
        "bodyfacts.await-walks",
        "bodyfacts.await-reuses"
    )

    /// Returns whether [`body`](paramref) contains an `await` expression or
    /// `for await` loop in its own lexical scope.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains either construct.
    func ContainsAwaitOrAwaitForRange(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsAwaitInOwnScope | BodyFactFlags.ContainsAwaitForRangeInOwnScope,
        "bodyfacts.await-walks",
        "bodyfacts.await-reuses"
    )

    /// Returns whether [`body`](paramref) contains a `fixed` statement in its
    /// own lexical scope. Nested function and lambda bodies are opaque.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains a (cref:BoundFixedStatement).
    func ContainsFixed(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsFixedInOwnScope,
        "bodyfacts.fixed-walks",
        "bodyfacts.fixed-reuses"
    )

    /// Returns whether [`body`](paramref) contains a label statement in its own
    /// lexical scope. Nested function and lambda bodies are opaque.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains a (cref:BoundLabelStatement).
    func ContainsLabel(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsLabelInOwnScope,
        "bodyfacts.goto-label-walks",
        "bodyfacts.goto-label-reuses"
    )

    /// Returns whether [`body`](paramref) contains a goto or label statement in
    /// its own lexical scope. Nested function and lambda bodies are opaque.
    /// @param body The bound body.
    /// @returns `true` when the body's own lexical scope contains a goto or label.
    func ContainsGotoOrLabel(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsLabelInOwnScope | BodyFactFlags.ContainsGotoInOwnScope,
        "bodyfacts.goto-label-walks",
        "bodyfacts.goto-label-reuses"
    )

    /// Returns whether [`body`](paramref) contains a `yield` statement inside a
    /// (cref:BoundBlockExpression) in its own lexical scope.
    /// @param body The bound body.
    /// @returns `true` when a block expression in own scope contains a yield.
    func ContainsYieldInBlockExpression(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsYieldInBlockExpressionInOwnScope,
        "bodyfacts.yield-in-block-walks",
        "bodyfacts.yield-in-block-reuses"
    )

    /// Returns whether [`body`](paramref) contains non-local control flow inside a
    /// (cref:BoundBlockExpression) in its own lexical scope.
    /// @param body The bound body.
    /// @returns `true` when a block expression in own scope contains a goto, return, throw, or yield.
    func ContainsControlFlowInBlockExpression(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.ContainsControlFlowInBlockExpressionInOwnScope,
        "bodyfacts.control-flow-block-walks",
        "bodyfacts.control-flow-block-reuses"
    )

    /// Returns whether [`body`](paramref) creates an anonymous object (plain or
    /// rich) in its own lexical scope, or anywhere inside nested function bodies
    /// when [`includeNestedFunctions`](paramref) is `true`.
    /// @param body The bound body.
    /// @param includeNestedFunctions When `true`, also checks nested function literals.
    /// @returns `true` when an anonymous object creation is present.
    func HasAnonymousObject(body BoundStatement, includeNestedFunctions bool = false) bool {
        let flags = GetFlagsCore(body, out var walked)
        CompilationMeasurements.Count(
            if walked {
                "bodyfacts.anon-object-walks"
            } else {
                "bodyfacts.anon-object-reuses"
            }
        )
        if (flags & BodyFactFlags.HasAnonymousObjectInOwnScope) != BodyFactFlags.None {
            return true
        }
        if !includeNestedFunctions || (flags & BodyFactFlags.HasNestedFunctionLiteral) == BodyFactFlags.None {
            return false
        }
        let scanner = NestedAnonymousObjectScanner()
        scanner.Visit(body)
        return scanner.Found
    }

    /// Returns whether [`body`](paramref) contains a function literal or local
    /// function declaration in its own lexical scope.
    /// @param body The bound body.
    /// @returns `true` when at least one nested function literal is present.
    func HasNestedFunctionLiteral(body BoundStatement) bool -> QueryFlag(
        body,
        BodyFactFlags.HasNestedFunctionLiteral,
        "bodyfacts.nested-lambda-walks",
        "bodyfacts.nested-lambda-reuses"
    )

    /// Preserves iterator classification across a lowering rewrite that may prune
    /// dead constant-switch arms containing `yield` statements (#5044).
    func PreserveContainsYield(source BoundStatement, target BoundStatement) {
        if object.ReferenceEquals(source, target) || !ContainsYield(source) {
            return
        }
        let slots = Entries.GetValue(target, CreateSlots)
        lock slots {
            slots.PreservedFlags |= BodyFactFlags.ContainsYieldInOwnScope
            if slots.HasComputedFlags {
                slots.Flags |= BodyFactFlags.ContainsYieldInOwnScope
            }
        }
    }

    /// Returns the lowered form of a function-literal body so bind-time checks,
    /// flow analyses, and zero-capture emit share one lowering per body object.
    /// @param body The function literal's bound body.
    /// @returns The lowered body.
    func LowerLambdaBody(body BoundStatement) BoundBlockStatement {
        let slots = Entries.GetValue(body, CreateSlots)
        lock slots {
            if slots.LoweredLambdaBody != nil {
                CompilationMeasurements.Count("bodyfacts.lambda-lowering-reuses")
                return slots.LoweredLambdaBody!!
            }
            let lowered = Lowerer.Lower(body)
            CompilationMeasurements.Count("bodyfacts.lambda-lowerings")
            slots.LoweredLambdaBody = lowered
            return lowered
        }
    }

    /// Clears a cached lowered lambda body after in-place capture reconciliation
    /// widens a nested literal's capture set (#4221 / #5131).
    /// @param body The function literal's bound body.
    func InvalidateLoweredLambdaBody(body BoundStatement) {
        if Entries.TryGetValue(body, out var slots) {
            lock slots {
                slots.LoweredLambdaBody = nil
            }
        }
    }

    private func GetFlagsCore(body BoundStatement, out walked bool) BodyFactFlags {
        let slots = Entries.GetValue(body, CreateSlots)
        lock slots {
            if slots.HasComputedFlags {
                walked = false
                CompilationMeasurements.Count("bodyfacts.reuses")
                return slots.Flags
            }
            let collector = BodyFactCollector()
            collector.Visit(body)
            let flags = collector.Flags | slots.PreservedFlags
            slots.Flags = flags
            slots.HasComputedFlags = true
            walked = true
            CompilationMeasurements.Count("bodyfacts.walks")
            return flags
        }
    }

    private func QueryFlag(body BoundStatement, flag BodyFactFlags, walkCounter string, reuseCounter string) bool {
        let flags = GetFlagsCore(body, out var walked)
        CompilationMeasurements.Count(
            if walked {
                walkCounter
            } else {
                reuseCounter
            }
        )
        return (flags & flag) != BodyFactFlags.None
    }
}
