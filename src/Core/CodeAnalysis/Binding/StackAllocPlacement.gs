// <copyright file="StackAllocPlacement.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Generic

/// Issue #6711 and PR #6740 review: the single decision about where a
/// `stackalloc` may be emitted. The binder's GS0702 diagnostic and the
/// emitter's slot planner both consult this class, so they cannot disagree.
///
/// A `localloc` is only valid at an empty evaluation stack. The emitter
/// therefore either emits the allocation in place, when the statement
/// evaluates it at an empty stack, or hoists its count and initializer to the
/// start of the statement and allocates there. Hoisting moves evaluation
/// ahead of everything else in the statement, so it is only sound when the
/// operands cannot observe or cause a side effect of that statement.
///
/// The hoisting rule is an allow-list by construction: an operand qualifies
/// when it is a compile-time constant, or a local or parameter read in a
/// statement that contains nothing that could write it. Any call, any
/// `ref`/`out` argument, any user-defined operator or conversion, any
/// assignment and any declaration count as a possible write, because each
/// node that is not on the pure allow-list is treated as one.
internal shared class StackAllocPlacement {
    /// Adds the `stackalloc` nodes that [`statement`](paramref) evaluates at
    /// an empty evaluation stack. Nested statements are not walked; each is
    /// classified on its own.
    /// @param statement The statement to classify.
    /// @param sink The collection that receives the empty-stack nodes.
    internal func AddRootPositions(statement BoundStatement, sink ICollection[BoundStackAllocExpression]) {
        switch statement {
            case es is BoundExpressionStatement {
                AddRootPositionsOf(es.Expression, sink)
            }
            case rs is BoundReturnStatement {
                AddRootPositionsOf(rs.Expression, sink)
            }
            case vd is BoundVariableDeclaration {
                AddRootPositionsOf(vd.Initializer, sink)
            }
            default { }
        }
    }

    /// Whether [`statement`](paramref) evaluates [`node`](paramref) at an
    /// empty evaluation stack.
    /// @param statement The enclosing statement.
    /// @param node The stackalloc node.
    /// @returns Whether the node is at an empty evaluation stack.
    internal func IsEmptyStackPosition(statement BoundStatement, node BoundStackAllocExpression) bool {
        let roots = HashSet[BoundStackAllocExpression]()
        AddRootPositions(statement, roots)
        return roots.Contains(node)
    }

    /// Whether the count and initializer elements of [`node`](paramref) may
    /// be evaluated at the start of [`statement`](paramref) without changing
    /// behaviour.
    /// @param statement The enclosing statement.
    /// @param node The stackalloc node.
    /// @returns Whether the operands may be hoisted to the statement start.
    internal func HasHoistableOperands(statement BoundStatement, node BoundStackAllocExpression) bool {
        // A statement that could write anywhere could write what the operands
        // read, so only constants survive it.
        let allowsReads = !HasPossibleWrite(statement)
        if !IsHoistableOperand(node.Count, allowsReads) {
            return false
        }
        for element in node.InitializerElements {
            if !IsHoistableOperand(element, allowsReads) {
                return false
            }
        }
        return true
    }

    /// The `stackalloc` nodes of [`statement`](paramref) that are neither
    /// evaluated at an empty stack nor hoistable, which GS0702 rejects.
    /// Nested statements are excluded; each is classified on its own.
    /// @param statement The statement to classify.
    /// @returns The rejected nodes, in syntax order.
    internal func CollectOutOfOrder(statement BoundStatement) IReadOnlyList[BoundStackAllocExpression] {
        let candidates = List[BoundStackAllocExpression]()
        StackAllocCollector(candidates).VisitStatement(statement)
        if candidates.Count == 0 {
            return candidates
        }
        let roots = HashSet[BoundStackAllocExpression]()
        AddRootPositions(statement, roots)
        let rejected = List[BoundStackAllocExpression]()
        for candidate in candidates {
            if !roots.Contains(candidate) && !HasHoistableOperands(statement, candidate) {
                rejected.Add(candidate)
            }
        }
        return rejected
    }

    /// Issue #6711: a root position carries through the parts that are still
    /// evaluated at an empty stack: the trailing value of a block expression,
    /// the arms of a conditional (the condition is consumed by the branch), a
    /// conversion applied to the result, and the right-hand side of an
    /// assignment to a local slot. A `let ref` alias instead pushes the
    /// destination address first, so its right-hand side is not at an empty
    /// stack.
    private func AddRootPositionsOf(expression BoundExpression?, sink ICollection[BoundStackAllocExpression]) {
        switch expression {
            case sa is BoundStackAllocExpression {
                sink.Add(sa)
            }
            case block is BoundBlockExpression {
                AddRootPositionsOf(block.Expression, sink)
            }
            case conditional is BoundConditionalExpression {
                AddRootPositionsOf(conditional.WhenTrue, sink)
                AddRootPositionsOf(conditional.WhenFalse, sink)
            }
            case conversion is BoundConversionExpression {
                AddRootPositionsOf(conversion.Expression, sink)
            }
            case assignment is BoundAssignmentExpression {
                if !(assignment.Variable is LocalVariableSymbol alias && alias.RefKind != RefKind.None) {
                    AddRootPositionsOf(assignment.Expression, sink)
                }
            }
            default { }
        }
    }

    /// Whether [`expression`](paramref) reads nothing the statement can write.
    private func IsHoistableOperand(expression BoundExpression?, allowsReads bool) bool {
        if expression == nil {
            return true
        }
        if expression.ConstantValue.HasValue {
            return true
        }
        return switch expression {
            case literal is BoundLiteralExpression: true
            case variable is BoundVariableExpression: allowsReads
            case conversion is BoundConversionExpression: IsHoistableOperand(conversion.Expression, allowsReads)
            case unary is BoundUnaryExpression: IsHoistableOperand(unary.Operand, allowsReads)
            case binary is BoundBinaryExpression: IsHoistableOperand(binary.Left, allowsReads) &&
                IsHoistableOperand(binary.Right, allowsReads)
            default: false
        }
    }

    /// Whether [`statement`](paramref) contains anything that could write a
    /// local or parameter: everything that is not on the pure allow-list
    /// counts, so calls, `ref`/`out` arguments, user-defined operators and
    /// conversions, assignments and declarations all do.
    private func HasPossibleWrite(statement BoundStatement) bool {
        let detector = PossibleWriteDetector()
        detector.VisitStatement(statement)
        return detector.Found
    }

    /// Collects every `stackalloc` of a statement without entering a nested
    /// local function, which is a separate body.
    private class StackAllocCollector : BoundTreeWalker {
        private let sink List[BoundStackAllocExpression]

        init(sink List[BoundStackAllocExpression]) {
            this.sink = sink
        }

        override func VisitExpression(node BoundExpression?) {
            if node is BoundStackAllocExpression stackAlloc {
                this.sink.Add(stackAlloc)
            }
            base.VisitExpression(node)
        }

        protected override func VisitLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) { }
    }

    /// Flags every node that is not a pure read or a pure built-in operation.
    private class PossibleWriteDetector : BoundTreeWalker {
        /// Gets a value indicating whether a possible write was found.
        prop Found bool {
            get;
            private set;
        }

        override func VisitExpression(node BoundExpression?) {
            if node == nil || this.Found {
                return
            }
            if !IsPureExpression(node) {
                this.Found = true
                return
            }
            base.VisitExpression(node)
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil || this.Found {
                return
            }
            // A declaration writes a local the operands could read, and the
            // write happens after the hoisted position.
            if node is BoundVariableDeclaration {
                this.Found = true
                return
            }
            base.VisitStatement(node)
        }

        private func IsPureExpression(node BoundExpression) bool -> switch node {
            case literal is BoundLiteralExpression: true
            case variable is BoundVariableExpression: true
            case stackAlloc is BoundStackAllocExpression: true
            case conversion is BoundConversionExpression: true
            case unary is BoundUnaryExpression: true
            case binary is BoundBinaryExpression: true
            case block is BoundBlockExpression: true
            case conditional is BoundConditionalExpression: true
            default: node.ConstantValue.HasValue
        }
    }
}
