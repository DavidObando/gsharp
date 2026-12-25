// <copyright file="StackAllocPlacement.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Generic
import System.Collections.Immutable

/// Issue #6711 and PR #6740 review: the single decision about where a
/// `stackalloc` may be emitted. The lowering pass that keeps evaluation order
/// ((cref:Lowering.Async.SpillSequenceSpiller.RewriteControlFlowBlocks)) and
/// the emitter's slot planner both consult this class, so they cannot disagree.
///
/// A `localloc` is only valid at an empty evaluation stack. A `stackalloc` is
/// therefore emitted in place, when the statement evaluates it at an empty
/// stack; or its count and initializer are hoisted to the start of the
/// statement, when that cannot change behaviour; or, otherwise (issues #6885
/// and #6886), lowering spills everything that runs before it to temps and
/// allocates in a temp declaration, which keeps source order.
///
/// The hoisting rule is an allow-list by construction: an operand qualifies
/// when it is a compile-time constant, or a read of a local that the body
/// itself declares, that no function literal or local function captures, and
/// that the statement contains nothing that could write. Any call, any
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
    /// the placement region of [`statement`](paramref), so the lowering that
    /// keeps source order and the emitter's spill materialisation both stop at
    /// exactly these blocks.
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
    /// @param ownedLocals The locals the body declares that no closure captures.
    /// @returns Whether the operands may be hoisted to the statement start.
    internal func HasHoistableOperands(
        statement BoundStatement,
        node BoundStackAllocExpression,
        ownedLocals IReadOnlySet[VariableSymbol]
    ) bool {
        // The operands themselves must be reorder-safe reads: a hoisted
        // operand that can throw or write would move that effect ahead of the
        // rest of the statement.
        let reads = HashSet[VariableSymbol]()
        if !CollectHoistableReads(node.Count, reads) {
            return false
        }
        for element in node.InitializerElements {
            if !CollectHoistableReads(element, reads) {
                return false
            }
        }
        if reads.Count == 0 {
            return true
        }
        // Issue #6885: a parameter, an outer variable or a captured local can
        // be written by any call, through a closure declared anywhere.
        for read in reads {
            if !ownedLocals.Contains(read) {
                return false
            }
        }
        // PR #6740 review: only what runs BEFORE the allocation in evaluation
        // order can change what those reads see. The call that consumes the
        // buffer runs after its own arguments, and the declaration that stores
        // the result runs after its initializer, so neither is a barrier.
        let detector = PossibleWriteDetector(node, reads, HasAliasRisk(statement, reads))
        detector.VisitStatement(statement)
        return !detector.Found
    }

    /// The `stackalloc` nodes of [`statement`](paramref) that are neither
    /// evaluated at an empty stack nor hoistable, which lowering spills in
    /// source order. Nested statements are excluded; each is classified on
    /// its own.
    /// @param statement The statement to classify.
    /// @param ownedLocals The locals the body declares that no closure captures.
    /// @returns The nodes to spill, in syntax order.
    internal func CollectOutOfOrder(
        statement BoundStatement,
        ownedLocals IReadOnlySet[VariableSymbol]
    ) IReadOnlyList[BoundStackAllocExpression] {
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
            if repeated.Contains(candidate) || !HasHoistableOperands(statement, candidate, ownedLocals) {
                rejected.Add(candidate)
            }
        }
        return rejected
    }

    /// Issue #6711 and PR #6740 review: a root position carries through every
    /// construct whose subexpression still starts at an empty evaluation
    /// stack, enumerated once by (cref:EnumerateEmptyStackChildren). Block
    /// expressions are the one shape with statements of their own, so they are
    /// handled here as well.
    private func AddRootPositionsOf(
        expression BoundExpression?,
        sink ICollection[BoundStackAllocExpression]?,
        ownBlocks ICollection[BoundBlockExpression]?
    ) {
        if expression == nil {
            return
        }
        if expression is BoundStackAllocExpression sa {
            sink?.Add(sa)
            return
        }
        if expression is BoundBlockExpression block {
            // PR #6740 review: the block runs at an empty stack, so each of
            // its statements does too and is classified on its own.
            ownBlocks?.Add(block)
            if sink is {} roots {
                for nested in block.Statements {
                    OwnStatementRootCollector(roots).VisitStatement(nested)
                }
            }
        }
        for child in EnumerateEmptyStackChildren(expression) {
            AddRootPositionsOf(child, sink, ownBlocks)
        }
    }

    /// PR #6740 review: the single enumeration of the subexpressions that run
    /// at an empty evaluation stack whenever [`expression`](paramref) itself
    /// does. The branch of a conditional or of a switch arm, the right-hand
    /// operand of `??`, `&&` and `||` (the left operand is consumed by the
    /// branch), the trailing value of a block expression, a conversion applied
    /// to the result and the source of an assignment to a local slot all
    /// qualify. A `let ref` alias instead pushes the destination address
    /// first, so its source is not at an empty stack.
    /// @param expression The expression that runs at an empty stack.
    /// @returns Its subexpressions that also run at an empty stack.
    private func EnumerateEmptyStackChildren(expression BoundExpression) IEnumerable[BoundExpression] {
        let children = List[BoundExpression]()
        switch expression {
            case block is BoundBlockExpression {
                if block.Expression is {} tail {
                    children.Add(tail)
                }
            }
            case conditional is BoundConditionalExpression {
                children.Add(conditional.WhenTrue)
                children.Add(conditional.WhenFalse)
            }
            case switchExpression is BoundSwitchExpression {
                for arm in switchExpression.Arms {
                    if arm.Guard is {} armGuard {
                        children.Add(armGuard)
                    }
                    children.Add(arm.Result)
                }
            }
            case binary is BoundBinaryExpression {
                // The left operand runs first, so it starts at the same stack
                // depth as the whole expression. The right operand of a
                // short-circuiting operator starts at that depth too, because
                // the left operand has been consumed by the branch.
                children.Add(binary.Left)
                if IsShortCircuiting(binary.Op.Kind) {
                    children.Add(binary.Right)
                }
            }
            case unary is BoundUnaryExpression {
                children.Add(unary.Operand)
            }
            case conversion is BoundConversionExpression {
                children.Add(conversion.Expression)
            }
            case assignment is BoundAssignmentExpression {
                if !(assignment.Variable is LocalVariableSymbol alias && alias.RefKind != RefKind.None) {
                    children.Add(assignment.Expression)
                }
            }
            default {
                // The first operand of any other expression also starts at the
                // stack depth of that expression: nothing of it has been
                // pushed yet.
                if FirstEvaluatedOperand(expression) is {} first {
                    children.Add(first)
                }
            }
        }
        return children
    }

    /// The operand of [`expression`](paramref) that is evaluated first, when
    /// that operand is pushed before anything else of the expression.
    /// @param expression The expression to inspect.
    /// @returns The first evaluated operand, or `nil`.
    private func FirstEvaluatedOperand(expression BoundExpression) BoundExpression? {
        // Only a call without a receiver qualifies: the arguments of such a
        // call are the first thing it pushes. A receiver, a delegate target or
        // an indexed target is pushed first instead, and the emitter spills a
        // value-type receiver to a temp, so those positions are left to the
        // hoisting path.
        if expression is BoundCallExpression ||
            expression is BoundImportedCallExpression ||
            expression is BoundClrStaticCallExpression ||
            expression is BoundConstrainedStaticCallExpression {
            let call = cast[BoundCallOperationExpression](expression)
            if call.Arguments.Length > 0 {
                return call.Arguments[0]
            }
        }
        return nil
    }

    /// Whether [`kind`](paramref) evaluates its right operand only after the
    /// left operand has been consumed by a branch, which leaves the stack
    /// empty again.
    private func IsShortCircuiting(kind BoundBinaryOperatorKind) bool -> kind ==
    BoundBinaryOperatorKind.NullCoalesce ||
        kind == BoundBinaryOperatorKind.LogicalAnd ||
        kind == BoundBinaryOperatorKind.LogicalOr

    /// Collects the locals and parameters that [`expression`](paramref) reads,
    /// and reports whether the expression as a whole is a reorder-safe read:
    /// a constant, a local or parameter read, or a built-in operation over
    /// those that can neither write nor throw.
    /// @param expression The operand to classify.
    /// @param reads The set that receives the variables the operand reads.
    /// @returns Whether the operand may move to the statement start.
    private func CollectHoistableReads(expression BoundExpression?, reads HashSet[VariableSymbol]) bool {
        if expression == nil {
            return true
        }
        if expression.ConstantValue.HasValue {
            return true
        }
        return switch expression {
            case literal is BoundLiteralExpression: true
            case variable is BoundVariableExpression: AddRead(variable, reads)
            case conversion is BoundConversionExpression: IsReorderSafe(conversion) &&
                CollectHoistableReads(conversion.Expression, reads)
            case unary is BoundUnaryExpression: IsReorderSafe(unary) && CollectHoistableReads(unary.Operand, reads)
            case binary is BoundBinaryExpression: IsReorderSafe(binary) &&
                CollectHoistableReads(binary.Left, reads) &&
                CollectHoistableReads(binary.Right, reads)
            default: false
        }
    }

    private func AddRead(variable BoundVariableExpression, reads HashSet[VariableSymbol]) bool {
        if variable.Variable is {} symbol {
            reads.Add(symbol)
            return true
        }
        return false
    }

    /// Whether the statement gives a call a way to write one of the hoisted
    /// reads: the read is a `ref` alias, its address is taken, it is passed as
    /// a `ref`/`out` argument, or a function literal captures it. Without such
    /// an alias a call cannot reach a local or parameter of this body, so an
    /// earlier call is not a barrier for it.
    private func HasAliasRisk(statement BoundStatement, reads HashSet[VariableSymbol]) bool {
        for read in reads {
            if read is LocalVariableSymbol local && local.RefKind != RefKind.None {
                return true
            }
        }
        let detector = AliasDetector(reads)
        detector.VisitStatement(statement)
        return detector.Found
    }

    /// PR #6740 review: the single purity decision. Moving an operation ahead
    /// of the rest of the statement is only sound when the operation itself
    /// can neither write state nor throw, because hoisting would otherwise
    /// replace one observable exception with another. Only an operation the
    /// emitter turns into non-trapping primitive instructions qualifies: a
    /// built-in conversion between primitive numeric types, outside a
    /// `checked` context, and built-in arithmetic or comparison on primitives
    /// that is neither checked nor integer division. A `decimal` operand, a
    /// nullable unwrap, an unboxing or reference cast and a user-defined
    /// operator or conversion all run user or library code that can throw, so
    /// none of them is reorder-safe.
    /// @param node The candidate operation.
    /// @returns Whether the operation may move to the statement start.
    private func IsReorderSafe(node BoundExpression) bool {
        if node.ConstantValue.HasValue {
            return true
        }
        return switch node {
            case conversion is BoundConversionExpression: !conversion.IsChecked &&
                IsNonTrappingPrimitive(conversion.Type) &&
                IsNonTrappingPrimitive(conversion.Expression.Type)
            case unary is BoundUnaryExpression: !unary.IsChecked &&
                IsNonTrappingPrimitive(unary.Type) &&
                IsNonTrappingPrimitive(unary.Operand.Type)
            case binary is BoundBinaryExpression: !binary.IsChecked &&
                binary.Op.Kind != BoundBinaryOperatorKind.Quotient &&
                binary.Op.Kind != BoundBinaryOperatorKind.Remainder &&
                IsNonTrappingPrimitive(binary.Op.LeftType) &&
                IsNonTrappingPrimitive(binary.Op.RightType) &&
                IsNonTrappingPrimitive(binary.Op.Type)
            default: false
        }
    }

    /// Whether [`type`](paramref) is a primitive the emitter operates on with
    /// plain IL instructions. `decimal`, nullable and reference types are
    /// excluded: their conversions and operators are method calls that throw.
    private func IsNonTrappingPrimitive(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        return type == TypeSymbol.Int8 ||
            type == TypeSymbol.UInt8 ||
            type == TypeSymbol.Int16 ||
            type == TypeSymbol.UInt16 ||
            type == TypeSymbol.Int32 ||
            type == TypeSymbol.UInt32 ||
            type == TypeSymbol.Int64 ||
            type == TypeSymbol.UInt64 ||
            type == TypeSymbol.NInt ||
            type == TypeSymbol.NUInt ||
            type == TypeSymbol.Float32 ||
            type == TypeSymbol.Float64 ||
            type == TypeSymbol.Char ||
            type == TypeSymbol.Bool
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
        private var backwardEdges Dictionary[BoundLabel, BoundStatement]? = nil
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
                this.backwardEdges = BackwardEdgeFinder.Find(node)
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
            // after the ADR-0070 lowering of `while` and `for cond`, the
            // statements from a label to the last goto that jumps back to it.
            // PR #6740 review: a label that is only jumped to forward does not
            // repeat anything.
            if node is BoundLoopStatement {
                this.repeats += 1
                base.VisitStatement(node)
                this.repeats -= 1
                return
            }
            if node is BoundLabelStatement label && this.backwardEdges?.ContainsKey(label.Label) == true {
                this.repeats += 1
            }
            base.VisitStatement(node)
            if BackwardEdgeFinder.TargetOf(node) is {} target &&
                this.backwardEdges?.TryGetValue(target, out var last) == true &&
                object.ReferenceEquals(last, node) {
                this.repeats -= 1
            }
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

    /// PR #6740 review: maps each label that a later goto jumps back to onto
    /// the last such goto, so the loop region runs from the label to it.
    private class BackwardEdgeFinder : BoundTreeWalker {
        private let seen HashSet[BoundLabel] = HashSet[BoundLabel]()
        private let edges Dictionary[BoundLabel, BoundStatement] = Dictionary[BoundLabel, BoundStatement]()

        shared {
            func Find(statement BoundStatement) Dictionary[BoundLabel, BoundStatement] {
                let finder = BackwardEdgeFinder()
                finder.VisitStatement(statement)
                return finder.edges
            }

            func TargetOf(statement BoundStatement) BoundLabel? -> switch statement {
                case jump is BoundGotoStatement: jump.Label
                case conditional is BoundConditionalGotoStatement: conditional.Label
                default: nil
            }
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil {
                return
            }
            if node is BoundLabelStatement label {
                this.seen.Add(label.Label)
            } else if TargetOf(node) is {} target && this.seen.Contains(target) {
                this.edges[target] = node
            }
            base.VisitStatement(node)
        }

        protected override func VisitLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) { }
    }

    /// PR #6740 review: flags a write to one of the hoisted reads that runs
    /// BEFORE the allocation in evaluation order. Children run before the node
    /// that contains them, so the walk visits them first and only then judges
    /// the node itself; once the allocation is reached, nothing later can
    /// affect its operands. When the statement gives a call a way to reach one
    /// of the reads (see (cref:HasAliasRisk)), every earlier node that is not a
    /// reorder-safe built-in operation counts as a write.
    private class PossibleWriteDetector : BoundTreeWalker {
        private let target BoundStackAllocExpression
        private let reads HashSet[VariableSymbol]
        private let aliasRisk bool

        init(target BoundStackAllocExpression, reads HashSet[VariableSymbol], aliasRisk bool) {
            this.target = target
            this.reads = reads
            this.aliasRisk = aliasRisk
        }

        /// Gets a value indicating whether an earlier write was found.
        prop Found bool {
            get;
            private set;
        }

        /// Gets a value indicating whether the allocation has been reached.
        prop Reached bool {
            get;
            private set;
        }

        override func VisitExpression(node BoundExpression?) {
            if node == nil || this.Found || this.Reached {
                return
            }
            if object.ReferenceEquals(node, this.target) {
                this.Reached = true
                return
            }
            base.VisitExpression(node)
            if this.Found || this.Reached {
                return
            }
            if node is BoundAssignmentExpression assignment && this.reads.Contains(assignment.Variable) {
                this.Found = true
                return
            }
            if this.aliasRisk && !IsPureExpression(node) {
                this.Found = true
            }
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil || this.Found || this.Reached {
                return
            }
            base.VisitStatement(node)
            if this.Found || this.Reached {
                return
            }
            // A declaration writes a local the operands could read; the write
            // itself happens after its initializer.
            if node is BoundVariableDeclaration declaration && this.reads.Contains(declaration.Variable) {
                this.Found = true
            }
        }

        private func IsPureExpression(node BoundExpression) bool -> switch node {
            case literal is BoundLiteralExpression: true
            case variable is BoundVariableExpression: true
            case stackAlloc is BoundStackAllocExpression: true
            case block is BoundBlockExpression: true
            case conditional is BoundConditionalExpression: true
            default: IsReorderSafe(node)
        }
    }

    /// Reports whether the statement contains an alias through which a call
    /// could write one of the hoisted reads: an address-of, a `ref`/`out`
    /// argument, or a function literal that captures it.
    private class AliasDetector : BoundTreeWalker {
        private let reads HashSet[VariableSymbol]

        init(reads HashSet[VariableSymbol]) {
            this.reads = reads
        }

        /// Gets a value indicating whether such an alias was found.
        prop Found bool {
            get;
            private set;
        }

        override func VisitExpression(node BoundExpression?) {
            if node == nil || this.Found {
                return
            }
            if node is BoundAddressOfExpression address && this.ReadsOneOfTheOperands(address.Operand) {
                this.Found = true
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                for captured in literal.CapturedVariables {
                    if this.reads.Contains(captured) {
                        this.Found = true
                        return
                    }
                }
            }
            if HasRefArgument(node) {
                this.Found = true
                return
            }
            base.VisitExpression(node)
        }

        /// A local function body is bound separately, so its writes are not
        /// visible here; a capture of one of the reads is the alias.
        protected override func VisitLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) {
            this.Found = true
        }

        private func ReadsOneOfTheOperands(node BoundExpression?) bool -> node is
        BoundVariableExpression variable && variable.Variable is {} symbol && this.reads.Contains(symbol)

        private func HasRefArgument(node BoundExpression) bool {
            let kinds = switch node {
                case call is BoundImportedCallExpression: call.ArgumentRefKinds
                case call is BoundImportedInstanceCallExpression: call.ArgumentRefKinds
                case call is BoundClrStaticCallExpression: call.ArgumentRefKinds
                case call is BoundClrConstructorCallExpression: call.ArgumentRefKinds
                case call is BoundIndirectCallExpression: call.ArgumentRefKinds
                case call is BoundConstrainedStaticCallExpression: call.ArgumentRefKinds
                default: default(ImmutableArray[RefKind])
            }
            if kinds.IsDefaultOrEmpty {
                // A call to a source function carries its `ref` parameters on
                // the symbol, which the argument walk cannot see, so any call
                // with a by-reference parameter counts.
                return HasByReferenceParameter(node)
            }
            for kind in kinds {
                if kind != RefKind.None {
                    return true
                }
            }
            return HasByReferenceParameter(node)
        }

        private func HasByReferenceParameter(node BoundExpression) bool {
            if node is not BoundCallExpression call {
                return false
            }
            for parameter in call.Function.Parameters {
                if parameter.RefKind != RefKind.None {
                    return true
                }
            }
            return false
        }
    }
}
