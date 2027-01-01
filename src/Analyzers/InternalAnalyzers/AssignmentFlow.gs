// <copyright file="AssignmentFlow.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Generic

/// Decides on the syntax tree which assignments of a local can still hold when the local is read.
/// Analyzers see bodies before lowering, and `ControlFlowGraph` needs a lowered one.
///
/// Limitations: `goto`, `fallthrough`, `break` and `continue` are not followed, and a function
/// literal is taken to run where it is written.
shared class AssignmentFlow {
    /// Whether the value written at [`source`](paramref) can be the one that [`read`](paramref)
    /// sees, where [`assigned`](paramref) holds every value of the local. A place without syntax
    /// counts as reached. O(n * s) time for n assignments and s statements of the body.
    func Reaches(source SyntaxNode?, read SyntaxNode?, assigned List[BoundExpression]) bool {
        if source == nil || read == nil {
            return true
        }
        let meeting = CommonAncestor(source, read)
        if meeting == nil {
            return true
        }
        if LeavesBefore(source, meeting) || IsWrittenBeside(source, read, assigned) {
            return false
        }
        var from = source.Span.Start
        var loop SyntaxNode? = nil
        if source.Span.End > read.Span.Start || AreAlternatives(source, read, meeting) {
            // The value arrives only through the next round of a loop around both places.
            loop = EnclosingLoop(meeting)
            if loop == nil {
                return false
            }
            from = loop.Span.Start
        }
        // The value has to leave the blocks around its assignment, and to enter those around the read. On the
        // way to the next round, the whole rest of the loop lies between them.
        let to = if loop == nil { read.Span.Start } else { loop.Span.End }
        return !IsWrittenBetween(source, source.Span.End - 1, to, assigned) &&
            !IsWrittenBetween(read, from, read.Span.Start, assigned)
    }

    /// Whether the statement of [`read`](paramref) itself writes the local between the two places, as in
    /// `F(x = "a", x)` or in a condition before its branches.
    private func IsWrittenBeside(source SyntaxNode, read SyntaxNode, assigned List[BoundExpression]) bool {
        for value in assigned {
            let write = value.Syntax
            if write != nil && source.Span.End <= write.Span.Start && write.Span.End <= read.Span.Start {
                let runs = AlwaysRunWith(write, read)
                if runs != nil && Holds(runs, read) {
                    return true
                }
            }
        }
        return false
    }

    private func CommonAncestor(first SyntaxNode, second SyntaxNode) SyntaxNode? {
        var node SyntaxNode? = first
        while node != nil && !Holds(node, second) {
            node = node.Parent
        }
        return node
    }

    private func Holds(outer SyntaxNode, inner SyntaxNode) bool -> outer.Span.Start <= inner.Span.Start &&
        inner.Span.End <= outer.Span.End

    /// Whether a block around [`source`](paramref), inside [`meeting`](paramref), ends with `return`
    /// or `throw`. In a function literal they end only the literal, and after a `throw` in the body of a `try`
    /// the code behind it can still run.
    private func LeavesBefore(source SyntaxNode, meeting SyntaxNode) bool {
        var returns = false
        var throws = false
        var node SyntaxNode? = source
        while node != nil && !object.ReferenceEquals(node, meeting) {
            if node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax {
                return false
            }
            if node is TryStatementSyntax guarded && Holds(guarded.TryBlock, source) {
                throws = false
            } else if node is BlockStatementSyntax block && !block.Statements.IsEmpty {
                let last = block.Statements[block.Statements.Length - 1]
                returns = returns || last is ReturnStatementSyntax
                throws = throws || last is ThrowStatementSyntax
            }
            node = node.Parent
        }
        return (returns || throws) && meeting is not TryStatementSyntax
    }

    /// Whether the two places are in different branches of [`meeting`](paramref), the innermost node
    /// around both.
    private func AreAlternatives(source SyntaxNode, read SyntaxNode, meeting SyntaxNode) bool {
        if meeting is IfStatementSyntax conditional {
            return InElse(read, conditional.ElseClause) && Holds(conditional.ThenStatement, source)
        }
        if meeting is IfLetStatementSyntax binding {
            return InElse(read, binding.ElseClause) && Holds(binding.ThenStatement, source)
        }
        return meeting is SwitchStatementSyntax choice && !Holds(choice.Expression, source)
    }

    private func InElse(node SyntaxNode, clause ElseClauseSyntax?) bool -> clause != nil && Holds(clause, node)

    private func EnclosingLoop(node SyntaxNode) SyntaxNode? {
        var current SyntaxNode? = node
        while current != nil {
            if current is ForClauseStatementSyntax or
                ForConditionStatementSyntax or
                ForEllipsisStatementSyntax or
                ForInfiniteStatementSyntax or
                ForRangeStatementSyntax or
                ForTupleRangeStatementSyntax or
                AwaitForRangeStatementSyntax or
                WhileStatementSyntax or
                WhileLetStatementSyntax or
                DoWhileStatementSyntax {
                return current
            }
            current = current.Parent
        }
        return nil
    }

    /// Whether the blocks around [`place`](paramref) hold a statement that starts after [`from`](paramref),
    /// ends up to [`to`](paramref), and writes the local on every path. A `return` or `throw` of these blocks
    /// themselves does not count: `LeavesBefore` judges it, because a `try` can catch it.
    private func IsWrittenBetween(place SyntaxNode, from int32, to int32, assigned List[BoundExpression]) bool {
        for node in place.Ancestors() {
            if node is BlockStatementSyntax block {
                for statement in block.Statements {
                    if statement is not ReturnStatementSyntax &&
                        statement is not ThrowStatementSyntax &&
                        statement.Span.Start > from &&
                        statement.Span.End <= to &&
                        EveryPathWrites(statement, assigned) {
                        return true
                    }
                }
            } else if node is CompilationUnitSyntax unit {
                for member in unit.Members {
                    if member is GlobalStatementSyntax global &&
                        global.Span.Start > from &&
                        global.Span.End <= to &&
                        EveryPathWrites(global.Statement, assigned) {
                        return true
                    }
                }
            }
        }
        return false
    }

    /// Whether every path through [`statement`](paramref) writes the local, or leaves the function.
    private func EveryPathWrites(statement StatementSyntax, assigned List[BoundExpression]) bool {
        if statement is ReturnStatementSyntax or ThrowStatementSyntax {
            return true
        }
        // The condition of an `if` runs before its branches.
        for value in assigned {
            if object.ReferenceEquals(AlwaysRunWith(value.Syntax, nil), statement) {
                return true
            }
        }
        if statement is BlockStatementSyntax block {
            for inner in block.Statements {
                if EveryPathWrites(inner, assigned) {
                    return true
                }
            }
            return false
        }
        if statement is IfStatementSyntax conditional {
            let clause = conditional.ElseClause
            return clause != nil &&
                EveryPathWrites(conditional.ThenStatement, assigned) &&
                EveryPathWrites(clause.ElseStatement, assigned)
        }
        if statement is DoWhileStatementSyntax loop {
            // The body runs at least once, but `break` and `continue` can skip the assignment.
            for node in loop.Body.DescendantNodes() {
                if node is BreakStatementSyntax or ContinueStatementSyntax {
                    return false
                }
            }
            return EveryPathWrites(loop.Body, assigned)
        }
        if statement is TryStatementSyntax guarded {
            let clause = guarded.FinallyClause
            if clause != nil && EveryPathWrites(clause.Body, assigned) {
                return true
            }
            for handler in guarded.CatchClauses {
                if !EveryPathWrites(handler.Body, assigned) {
                    return false
                }
            }
            return EveryPathWrites(guarded.TryBlock, assigned)
        }
        if statement is SwitchStatementSyntax choice {
            var hasDefault = false
            for arm in choice.Cases {
                if !EveryPathWrites(arm.Body, assigned) {
                    return false
                }
                hasDefault = hasDefault || arm.IsDefault
            }
            return hasDefault
        }
        return false
    }

    /// The statement that always runs the assignment of [`value`](paramref): the assignment itself, or a call
    /// or an operator with it as an argument. An expression that can skip it, such as the right side of `&&`,
    /// ends the search. With [`place`](paramref), the search ends at the first expression around both, and
    /// goes on through each `&&` that is true when the place is reached.
    private func AlwaysRunWith(value SyntaxNode?, place SyntaxNode?) SyntaxNode? {
        // The syntax of a value can be only a part of it: the call `B()` for `a.B()`.
        var node = value
        while node != nil && node is not AssignmentExpressionSyntax && node is not StatementSyntax {
            node = node.Parent
        }
        var inner = node
        while node is AssignmentExpressionSyntax or
            CallExpressionSyntax or
            ParenthesizedExpressionSyntax or
            AccessorExpressionSyntax{IsNullConditional: false} ||
            node is BinaryExpressionSyntax binary &&
            (AlwaysRuns(binary, inner) || place != nil && IsTrueAt(binary, place)) {
            if node != nil && place != nil && Holds(node, place) {
                return node
            }
            inner = node
            node = node?.Parent
        }
        return node
    }

    /// Whether [`condition`](paramref) is an `&&` that is true whenever [`place`](paramref) is reached: the place
    /// is on the right side of another `&&`, or in the part that a statement or an expression runs when its
    /// condition is true. That part follows the condition. In a `guard let` it runs when the condition is false.
    private func IsTrueAt(condition BinaryExpressionSyntax, place SyntaxNode) bool {
        if condition.OperatorToken.Kind != SyntaxKind.AmpersandAmpersandToken {
            return false
        }
        var whole SyntaxNode = condition
        for node in condition.Ancestors() {
            if node is ForClauseStatementSyntax loop {
                // Its step stands between the condition and the body.
                return Holds(loop.Body, place)
            }
            if node is IfStatementSyntax or
                IfLetStatementSyntax or
                IfExpressionSyntax or
                IfLetExpressionSyntax or
                ConditionalExpressionSyntax or
                SwitchCaseSyntax or
                SwitchExpressionArmSyntax or
                WhileStatementSyntax or
                WhileLetStatementSyntax or
                ForConditionStatementSyntax {
                for part in node.GetChildren() {
                    if part is not SyntaxToken && part.Span.Start >= whole.Span.End {
                        return Holds(part, place)
                    }
                }
                return false
            }
            if node is BinaryExpressionSyntax outer && outer.OperatorToken.Kind == SyntaxKind.AmpersandAmpersandToken {
                if Holds(outer, place) {
                    return true
                }
            } else if node is not ParenthesizedExpressionSyntax {
                return false
            }
            whole = node
        }
        return false
    }

    /// Whether [`operation`](paramref) always evaluates its [`operand`](paramref).
    private func AlwaysRuns(operation BinaryExpressionSyntax, operand SyntaxNode?) bool {
        return object.ReferenceEquals(operation.Left, operand) ||
            operation.OperatorToken.Kind != SyntaxKind.AmpersandAmpersandToken &&
            operation.OperatorToken.Kind != SyntaxKind.PipePipeToken &&
            operation.OperatorToken.Kind != SyntaxKind.QuestionQuestionToken
    }
}
