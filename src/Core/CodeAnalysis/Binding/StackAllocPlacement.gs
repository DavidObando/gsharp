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
    /// an empty evaluation stack. A statement nested in a block expression is
    /// classified on its own only when that block expression is itself at a
    /// root position, applied recursively; a block expression at a non-empty
    /// stack position, such as a later call argument, carries its whole
    /// contents into the enclosing statement's placement.
    /// @param statement The statement to classify.
    /// @param sink The collection that receives the empty-stack nodes.
    internal func AddRootPositions(statement BoundStatement, sink ICollection[BoundStackAllocExpression]) {
        AddRootPositionsCore(statement, sink, nil)
    }

    /// PR #6740 review: the one boundary predicate. Returns the block
    /// expressions of [`statement`](paramref) that are evaluated at an empty
    /// stack, and whose nested statements are therefore classified and
    /// materialised by their own pass. Every other nested statement belongs to
    /// the placement region of [`statement`](paramref), so the binder's GS0702
    /// check and the emitter's spill materialisation both stop at exactly
    /// these blocks.
    /// @param statement The statement to classify.
    /// @returns The block expressions whose statements are their own.
    internal func CollectOwnStatementBlocks(statement BoundStatement) HashSet[BoundBlockExpression] {
        let blocks = HashSet[BoundBlockExpression](ReferenceEqualityComparer.Instance)
        AddRootPositionsCore(statement, nil, blocks)
        return blocks
    }

    private func AddRootPositionsCore(
        statement BoundStatement,
        sink ICollection[BoundStackAllocExpression]?,
        ownBlocks ICollection[BoundBlockExpression]?
    ) {
        switch statement {
            case es is BoundExpressionStatement {
                AddRootPositionsOf(es.Expression, sink, ownBlocks)
            }
            case rs is BoundReturnStatement {
                AddRootPositionsOf(rs.Expression, sink, ownBlocks)
            }
            case vd is BoundVariableDeclaration {
                AddRootPositionsOf(vd.Initializer, sink, ownBlocks)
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
        let roots = HashSet[BoundStackAllocExpression](ReferenceEqualityComparer.Instance)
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
        let repeated = HashSet[BoundStackAllocExpression](ReferenceEqualityComparer.Instance)
        StackAllocCollector(candidates, repeated, CollectOwnStatementBlocks(statement)).VisitStatement(statement)
        if candidates.Count == 0 {
            return candidates
        }
        let roots = HashSet[BoundStackAllocExpression](ReferenceEqualityComparer.Instance)
        AddRootPositions(statement, roots)
        let rejected = List[BoundStackAllocExpression]()
        for candidate in candidates {
            if roots.Contains(candidate) {
                continue
            }
            // A node the statement runs more than once cannot move to the
            // statement start: one hoisted buffer would be shared by every
            // iteration.
            if repeated.Contains(candidate) || !HasHoistableOperands(statement, candidate) {
                rejected.Add(candidate)
            }
        }
        return rejected
    }

    /// Issue #6711: a root position carries through the parts that are still
    /// evaluated at an empty stack: the statements and the trailing value of a
    /// block expression, the arms of a conditional (the condition is consumed
    /// by the branch), a conversion applied to the result, and the right-hand
    /// side of an assignment to a local slot. A `let ref` alias instead pushes
    /// the destination address first, so its right-hand side is not at an
    /// empty stack.
    private func AddRootPositionsOf(
        expression BoundExpression?,
        sink ICollection[BoundStackAllocExpression]?,
        ownBlocks ICollection[BoundBlockExpression]?
    ) {
        switch expression {
            case sa is BoundStackAllocExpression {
                sink?.Add(sa)
            }
            case block is BoundBlockExpression {
                // PR #6740 review: the block runs at an empty stack, so each of
                // its statements does too and is classified on its own.
                ownBlocks?.Add(block)
                if sink is {} roots {
                    for nested in block.Statements {
                        OwnStatementRootCollector(roots).VisitStatement(nested)
                    }
                }
                AddRootPositionsOf(block.Expression, sink, ownBlocks)
            }
            case conditional is BoundConditionalExpression {
                AddRootPositionsOf(conditional.WhenTrue, sink, ownBlocks)
                AddRootPositionsOf(conditional.WhenFalse, sink, ownBlocks)
            }
            case conversion is BoundConversionExpression {
                AddRootPositionsOf(conversion.Expression, sink, ownBlocks)
            }
            case assignment is BoundAssignmentExpression {
                if !(assignment.Variable is LocalVariableSymbol alias && alias.RefKind != RefKind.None) {
                    AddRootPositionsOf(assignment.Expression, sink, ownBlocks)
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
            case conversion is BoundConversionExpression: !conversion.IsChecked &&
                IsHoistableOperand(conversion.Expression, allowsReads)
            case unary is BoundUnaryExpression: !unary.IsChecked && IsHoistableOperand(unary.Operand, allowsReads)
            case binary is BoundBinaryExpression: !CanThrow(binary) &&
                IsHoistableOperand(binary.Left, allowsReads) &&
                IsHoistableOperand(binary.Right, allowsReads)
            default: false
        }
    }

    /// PR #6740 review: checked arithmetic, a checked conversion and integer
    /// `/` and `%` can throw, so moving them to the statement start can turn
    /// one exception into another. Only a folded constant survives.
    private func CanThrow(node BoundBinaryExpression) bool -> node.IsChecked ||
        node.BinaryOperatorKind == BoundBinaryOperatorKind.Quotient ||
        node.BinaryOperatorKind == BoundBinaryOperatorKind.Remainder

    /// Whether [`statement`](paramref) contains anything that could write a
    /// local or parameter: everything that is not on the pure allow-list
    /// counts, so calls, `ref`/`out` arguments, user-defined operators and
    /// conversions, assignments and declarations all do.
    private func HasPossibleWrite(statement BoundStatement) bool {
        let detector = PossibleWriteDetector()
        detector.VisitStatement(statement)
        return detector.Found
    }

    /// Adds the empty-stack `stackalloc` nodes of a statement that is itself
    /// evaluated at an empty stack, and of the statements it contains that are
    /// evaluated at an empty stack too. Block expressions are left to
    /// (cref:AddRootPositionsCore), which decides whether their statements are
    /// their own.
    private class OwnStatementRootCollector : BoundTreeWalker {
        private let sink ICollection[BoundStackAllocExpression]

        init(sink ICollection[BoundStackAllocExpression]) {
            this.sink = sink
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil {
                return
            }
            AddRootPositionsCore(node, this.sink, nil)
            base.VisitStatement(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if node is BoundBlockExpression {
                return
            }
            base.VisitExpression(node)
        }
    }

    /// Collects every `stackalloc` that a statement must place itself, without
    /// entering a nested local function, which is a separate body, and without
    /// entering the statements of a block expression that is at an empty stack,
    /// since those statements are classified on their own.
    private class StackAllocCollector : BoundTreeWalker {
        private let sink List[BoundStackAllocExpression]
        private let repeated ICollection[BoundStackAllocExpression]
        private let ownBlocks HashSet[BoundBlockExpression]
        private var blockDepth int32
        private var repeats int32
        private var enteredRoot bool

        init(
            sink List[BoundStackAllocExpression],
            repeated ICollection[BoundStackAllocExpression],
            ownBlocks HashSet[BoundBlockExpression]
        ) {
            this.sink = sink
            this.repeated = repeated
            this.ownBlocks = ownBlocks
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil {
                return
            }
            if !this.enteredRoot {
                // The statement being classified: its own operands belong to it.
                this.enteredRoot = true
                base.VisitStatement(node)
                return
            }
            if this.blockDepth == 0 {
                // A separately bound nested statement places its own
                // allocations; its own pass classifies them.
                return
            }
            // A statement inside a non-root block expression must hoist its
            // allocation to the enclosing statement, so a region the block
            // runs more than once matters. A loop is either a loop node or,
            // after the ADR-0070 lowering of `while` and `for cond`, a block
            // of label and goto statements, whose body label precedes the body.
            if node is BoundLoopStatement or BoundLabelStatement {
                this.repeats += 1
                base.VisitStatement(node)
                if node is BoundLoopStatement {
                    this.repeats -= 1
                }
                return
            }
            base.VisitStatement(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if node is BoundBlockExpression block {
                if this.ownBlocks.Contains(block) {
                    // The statements of this block are their own; its trailing
                    // value is still part of the enclosing statement.
                    this.VisitExpression(block.Expression)
                    return
                }
                // The whole block belongs to the enclosing statement's region.
                let savedRepeats = this.repeats
                this.blockDepth += 1
                base.VisitExpression(node)
                this.blockDepth -= 1
                this.repeats = savedRepeats
                return
            }
            if node is BoundStackAllocExpression stackAlloc {
                this.sink.Add(stackAlloc)
                if this.repeats > 0 {
                    this.repeated.Add(stackAlloc)
                }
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
            case conversion is BoundConversionExpression: node.ConstantValue.HasValue || !conversion.IsChecked
            case unary is BoundUnaryExpression: node.ConstantValue.HasValue || !unary.IsChecked
            case binary is BoundBinaryExpression: node.ConstantValue.HasValue || !CanThrow(binary)
            case block is BoundBlockExpression: true
            case conditional is BoundConditionalExpression: true
            default: node.ConstantValue.HasValue
        }
    }
}
