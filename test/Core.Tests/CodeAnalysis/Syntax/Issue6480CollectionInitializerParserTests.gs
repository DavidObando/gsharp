// <copyright file="Issue6480CollectionInitializerParserTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6480: parser regression coverage for child-first no-parentheses
/// collection/composite initializers (`Type{ expr, ... }`) and disambiguation
/// from control-flow headers and standalone block statements.
open class Issue6480CollectionInitializerParserTests {
    @Fact
    func ChildFirst_NoParens_SingleStructLiteralElement_ParsesAsStructLiteral() {
        let tree = SyntaxTree.Parse(`
package Probe
func B() Blob {
    return Container{ Text{Content: "child first"} }
}
`)
        Assert.Empty(tree.Diagnostics)
        let ret = Descendants(tree.Root).OfType[ReturnStatementSyntax]().Single()
        let container = Assert.IsType[StructLiteralExpressionSyntax](ret.Expression)
        Assert.Equal("Container", container.TypeIdentifier.Text)
        let content = Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
        let text = Assert.IsType[StructLiteralExpressionSyntax](content.Expression)
        Assert.Equal("Text", text.TypeIdentifier.Text)
    }

    @Fact
    func ChildFirst_NoParens_MultipleElementsAndMemberAfter_ParsesInLexicalOrder() {
        let tree = SyntaxTree.Parse(`
let c = Column{ Text{Content: "a"}, Gap: 4.0, Container{}, }
`)
        Assert.Empty(tree.Diagnostics)
        let column = Descendants(tree.Root).OfType[StructLiteralExpressionSyntax]().First()
        Assert.Equal("Column", column.TypeIdentifier.Text)
        Assert.Equal(3, column.Elements.Count)
        Assert.IsType[StructLiteralContentElementSyntax](column.Elements[0])
        Assert.Equal("Gap", Assert.IsType[FieldInitializerSyntax](column.Elements[1]).FieldIdentifier.Text)
        Assert.IsType[StructLiteralContentElementSyntax](column.Elements[2])
    }

    @Fact
    func ChildFirst_NoParens_IfElseElement_ParsesAsStructLiteral() {
        let tree = SyntaxTree.Parse(`
func A(flag bool) Blob {
    return Container{ if flag { Text{Content: "yes"} } else { Container{} } }
}
`)
        Assert.Empty(tree.Diagnostics)
        let ret = Descendants(tree.Root).OfType[ReturnStatementSyntax]().Single()
        let container = Assert.IsType[StructLiteralExpressionSyntax](ret.Expression)
        Assert.Equal("Container", container.TypeIdentifier.Text)
        let content = Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
        Assert.IsType[IfExpressionSyntax](content.Expression)
    }

    @Fact
    func ChildFirst_NoParens_MultilineSameLineBrace_ParsesAsStructLiteral() {
        let tree = SyntaxTree.Parse(`
func B() Blob {
    return Container{
        Text{Content: "child first"}
    }
}
`)
        Assert.Empty(tree.Diagnostics)
        let ret = Descendants(tree.Root).OfType[ReturnStatementSyntax]().Single()
        let container = Assert.IsType[StructLiteralExpressionSyntax](ret.Expression)
        Assert.Equal("Container", container.TypeIdentifier.Text)
        Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
    }

    @Fact
    func ChildFirst_NoParens_QualifiedTypeName_ParsesAsAccessorStructLiteral() {
        let tree = SyntaxTree.Parse(`
func B() Blob {
    return Goo.Container{ Text{Content: "qualified"} }
}
`)
        Assert.Empty(tree.Diagnostics)
        let ret = Descendants(tree.Root).OfType[ReturnStatementSyntax]().Single()
        let accessor = Assert.IsType[AccessorExpressionSyntax](ret.Expression)
        Assert.Equal("Goo", Assert.IsType[NameExpressionSyntax](accessor.LeftPart).IdentifierToken.Text)
        let container = Assert.IsType[StructLiteralExpressionSyntax](accessor.RightPart)
        Assert.Equal("Container", container.TypeIdentifier.Text)
        Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
    }

    @Fact
    func ChildFirst_NoParens_ArrayLiteralElement_ParsesAsStructLiteral() {
        let tree = SyntaxTree.Parse(`
let c = Container{ []int32{1, 2} }
`)
        Assert.Empty(tree.Diagnostics)
        let decl = Descendants(tree.Root).OfType[VariableDeclarationSyntax]().Single()
        let container = Assert.IsType[StructLiteralExpressionSyntax](decl.Initializer)
        let content = Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
        Assert.IsType[ArrayCreationExpressionSyntax](content.Expression)
    }

    @Fact
    func ChildFirst_NoParens_AwaitAndChannelReceiveAndRangeElements_ParsesAsStructLiteral() {
        let tree = SyntaxTree.Parse(`
package P
async func F(children chan[Blob]) {
    let a = Container{ await MakeChild() }
    let b = Container{ <-children }
    let c = Ranges{ ..3 }
}
`)
        Assert.Empty(tree.Diagnostics)
        let decls = Descendants(tree.Root).OfType[VariableDeclarationSyntax]().ToList()
        Assert.Equal(3, decls.Count)
        let a = Assert.IsType[StructLiteralExpressionSyntax](decls[0].Initializer)
        Assert.IsType[AwaitExpressionSyntax](
            Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(a.Elements)).Expression
        )
        let b = Assert.IsType[StructLiteralExpressionSyntax](decls[1].Initializer)
        let recv = Assert.IsType[UnaryExpressionSyntax](
            Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(b.Elements)).Expression
        )
        Assert.Equal(SyntaxKind.LeftArrowToken, recv.OperatorToken.Kind)
        let c = Assert.IsType[StructLiteralExpressionSyntax](decls[2].Initializer)
        Assert.IsType[RangeExpressionSyntax](
            Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(c.Elements)).Expression
        )
    }

    @Fact
    func ControlFlowHeaders_NotMisreadAsChildFirstStructLiteral() {
        let tree = SyntaxTree.Parse(`
package P
func F(flag bool, xs []int32) {
    if flag { Text{Content: "yes"} }
    if flag { Step() } { var y = 1 }
    while flag { Step() }
    for x in xs { Use(x) }
}
`)
        Assert.Empty(tree.Diagnostics)
        let ifs = Descendants(tree.Root).OfType[IfStatementSyntax]().ToList()
        Assert.Equal(2, ifs.Count)
        Assert.All(ifs, (stmt IfStatementSyntax) -> Assert.IsType[NameExpressionSyntax](stmt.Condition))
        let whileStmt = Descendants(tree.Root).OfType[WhileStatementSyntax]().Single()
        Assert.IsType[NameExpressionSyntax](whileStmt.Condition)
        let forRange = Descendants(tree.Root).OfType[ForRangeStatementSyntax]().Single()
        Assert.IsType[NameExpressionSyntax](forRange.Collection)
    }

    @Fact
    func NewlineBeforeBrace_StaysSeparateBlockStatement() {
        let tree = SyntaxTree.Parse(`
package P
func F(x int32) {
    let a = x
    {
        Step()
    }
}
`)
        Assert.Empty(tree.Diagnostics)
        let decl = Descendants(tree.Root).OfType[VariableDeclarationSyntax]().Single()
        Assert.IsType[NameExpressionSyntax](decl.Initializer)
        Assert.Equal(2, Descendants(tree.Root).OfType[BlockStatementSyntax]().Count())
    }

    @Fact
    func ChildFirst_ParenthesizedInSuppressedHeader_ParsesAsStructLiteral_AndBareIfBodyNotStolen() {
        let tree = SyntaxTree.Parse(`
package P
func F(c Container, flag bool) {
    if (Container{ Text{Content: "a"} }) == c { /* Only the condition is under test. */ }
    let x = if flag { 0 } + 1
}
`)
        Assert.Empty(tree.Diagnostics)
        let ifStmt = Descendants(tree.Root).OfType[IfStatementSyntax]().Single()
        let eq = Assert.IsType[BinaryExpressionSyntax](ifStmt.Condition)
        let paren = Assert.IsType[ParenthesizedExpressionSyntax](eq.Left)
        let container = Assert.IsType[StructLiteralExpressionSyntax](paren.Expression)
        Assert.Equal("Container", container.TypeIdentifier.Text)
        Assert.IsType[StructLiteralContentElementSyntax](Assert.Single(container.Elements))
        let ifExpr = Descendants(tree.Root).OfType[IfExpressionSyntax]().Single()
        Assert.IsType[NameExpressionSyntax](ifExpr.Condition)
    }

    @Fact
    func SwitchCaseUnaryConstantPattern_NotMisreadAsChildFirstStructLiteral() {
        let tree = SyntaxTree.Parse(`
package P
func F(x float64) {
    switch x {
        case -Double.NaN { Step() }
        case > Double.MaxValue { Step() }
        default { Step() }
    }
    if x is -Double.NaN { Step() }
}
`)
        Assert.Empty(tree.Diagnostics)
        Assert.Empty(Descendants(tree.Root).OfType[StructLiteralExpressionSyntax]())
        Assert.Equal(3, Descendants(tree.Root).OfType[SwitchCaseSyntax]().Count())
    }

    shared {
        private func Descendants(node SyntaxNode) sequence[SyntaxNode] {
            for child in node.GetChildren() {
                yield child
                for descendant in Descendants(child) {
                    yield descendant
                }
            }
        }
    }
}
