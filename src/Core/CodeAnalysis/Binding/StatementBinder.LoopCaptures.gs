// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal partial class StatementBinder {
    internal prop ProbeLoopCaptures((StatementSyntax, LoopNilCaptures) -> BoundStatement?)?
    private var activeLoopCaptures LoopNilCaptures?
    private var activeLoopCaptureOwner FunctionSymbol?

    internal func SetLoopCaptureFacts(facts LoopNilCaptures) {
        activeLoopCaptures = facts
        activeLoopCaptureOwner = function
    }

    private prop HasLoopCaptureFacts bool -> activeLoopCaptures is {} facts &&
        !facts.IsEmpty &&
        object.ReferenceEquals(activeLoopCaptureOwner, function)

    private func LoopCaptureCanStoreNil(variable VariableSymbol) bool {
        if !HasLoopCaptureFacts || activeLoopCaptures is not{} facts {
            return false
        }
        return facts.Contains(variable) ||
            (
                variable is LocalVariableSymbol{RefKind: not RefKind.None} &&
                    AliasChain(variable).Any((alias VariableSymbol) -> facts.Contains(alias))
            )
    }

    private func BindLoopWithCaptureFacts(syntax StatementSyntax, facts LoopNilCaptures) BoundStatement? {
        let oldCaptures = activeLoopCaptures
        let oldOwner = activeLoopCaptureOwner
        SetLoopCaptureFacts(facts)
        try {
            return BindStatementCore(syntax)
        } finally {
            activeLoopCaptures = oldCaptures
            activeLoopCaptureOwner = oldOwner
        }
    }

    private func DiscoverLoopCaptures(loop StatementSyntax) LoopNilCaptures? {
        let inner = if loop is LabeledStatementSyntax label { label.Statement } else { loop }
        if !IsLabelableLoop(inner) {
            return nil
        }
        if ProbeLoopCaptures is not{} probe ||
            GetLoopCaptureBody(loop) is not{} body ||
            !ContainsCompoundCaptureCandidate(body) {
            return nil
        }
        let facts = LoopNilCaptures()
        if HasLoopCaptureFacts {
            facts.UnionWith(activeLoopCaptures!!)
        }
        // A new kill can change overload resolution in a subsequent lambda.
        // Keep every discovered store and repeat only when the set grows.
        while probe(loop, facts) is {} bound {
            let collector = LoopCaptureCollector(
                body,
                (variable VariableSymbol) ->
                object.ReferenceEquals($scope.TryLookupSymbol(variable.Name), variable)
            )
            collector.VisitStatement(bound)
            if !facts.UnionWith(collector.Facts) {
                break
            }
        }
        return if facts.IsEmpty { nil } else { facts }
    }

    shared {
        private func GetLoopCaptureBody(statement StatementSyntax) StatementSyntax? -> switch statement {
            case loop is ForInfiniteStatementSyntax: loop.Body
            case loop is ForEllipsisStatementSyntax: loop.Body
            case loop is ForConditionStatementSyntax: loop.Body
            case loop is ForClauseStatementSyntax: loop.Body
            case loop is ForRangeStatementSyntax: loop.Body
            case loop is ForTupleRangeStatementSyntax: loop.Body
            case loop is AwaitForRangeStatementSyntax: loop.Body
            case loop is WhileStatementSyntax: loop.Body
            case loop is WhileLetStatementSyntax: loop.Body
            case loop is DoWhileStatementSyntax: loop.Body
            case label is LabeledStatementSyntax: GetLoopCaptureBody(label.Statement)
            default: nil
        }

        private func ContainsCompoundCaptureCandidate(body StatementSyntax) bool {
            let pending = Stack[(Node SyntaxNode, InLiteral bool)]()
            pending.Push((body, false))
            while pending.TryPop(out var entry) {
                let node = entry.Node
                if entry.InLiteral &&
                    node is EventSubscriptionExpressionSyntax{
                        IsIncrementDecrement: false,
                        LeftHandSide: NameExpressionSyntax
                    } {
                    return true
                }
                let inLiteral = entry.InLiteral || node is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax
                for var i = 0; i < node.ChildCount; i++ {
                    let child = node.GetChild(i)
                    if child is not SyntaxToken {
                        pending.Push((child, inLiteral))
                    }
                }
            }
            return false
        }
    }

    internal class LoopNilCaptures {
        private let variables HashSet[(SyntaxTree?, int32, string, VariableSymbol?)] =
        HashSet[(SyntaxTree?, int32, string, VariableSymbol?)]()

        internal prop IsEmpty bool -> variables.Count == 0

        private func Key(variable VariableSymbol)(SyntaxTree?, int32, string, VariableSymbol?) ->
        if variable.DeclaringSyntax is {} declaration {
            (declaration.SyntaxTree, declaration.Span.Start, variable.Name, nil)
        } else {
            (nil, 0, variable.Name, variable)
        }

        internal func Add(variable VariableSymbol) {
            variables.Add(Key(variable))
        }

        internal func Contains(variable VariableSymbol) bool -> variables.Contains(Key(variable))

        internal func UnionWith(other LoopNilCaptures) bool {
            let count = variables.Count
            variables.UnionWith(other.variables)
            return variables.Count != count
        }
    }

    private class LoopCaptureCollector(
        loopBody StatementSyntax,
        isOuterVariable(VariableSymbol) -> bool
    ) : BoundTreeWalker {
        internal let Facts LoopNilCaptures = LoopNilCaptures()
        private let visited HashSet[BoundFunctionLiteralExpression] = HashSet[BoundFunctionLiteralExpression]()
        private var literal BoundFunctionLiteralExpression?

        override func VisitExpression(node BoundExpression?) {
            if node is BoundFunctionLiteralExpression functionLiteral && visited.Add(functionLiteral) {
                let old = literal
                literal = if functionLiteral.Syntax is {} syntax &&
                    object.ReferenceEquals(syntax.SyntaxTree, loopBody.SyntaxTree) &&
                    syntax.Span.Start >= loopBody.Span.Start &&
                    syntax.Span.End <= loopBody.Span.End {
                    functionLiteral
                } else {
                    nil
                }
                try {
                    VisitStatement(functionLiteral.Body)
                } finally {
                    literal = old
                }
            }
            base.VisitExpression(node)
        }

        protected override func VisitAssignmentExpression(node BoundAssignmentExpression) {
            if node.MayClearNonNilCapture &&
                literal is {} containingLiteral &&
                containingLiteral.CapturedVariables.Contains(node.Variable) &&
                (node.Variable.DeclaringSyntax != nil || isOuterVariable(node.Variable)) {
                Facts.Add(node.Variable)
            }
            base.VisitAssignmentExpression(node)
        }
    }
}
