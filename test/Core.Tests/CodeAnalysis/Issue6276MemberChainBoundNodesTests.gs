// <copyright file="Issue6276MemberChainBoundNodesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6276: every segment of a right-nested member-access chain answers `GetBoundNode`,
/// `GetSymbolInfo`, and `GetTypeInfo` through the node-based APIs.
open class Issue6276MemberChainBoundNodesTests {
    @Fact
    func MemberChain_EveryPrefix_AnswersBoundNodeSymbolAndType() {
        let (model, tree, compilation) = CreateModel("a.B.C(d).E")
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let aNode = NameNode(tree, "a")
        let bNode = NameNode(tree, "B")
        let cCall = CallNode(tree, "C")
        let eNode = NameNode(tree, "E")
        let outer = AccessorNode(tree, "a.B.C(d).E")

        Assert.IsType[BoundVariableExpression](model.GetBoundNode(aNode))
        Assert.Equal("a", model.GetSymbolInfo(aNode).Symbol?.Name)
        Assert.Equal("Root", model.GetTypeInfo(aNode).Type?.ToString())

        Assert.IsType[BoundPropertyAccessExpression](model.GetBoundNode(bNode))
        Assert.Equal("B", model.GetSymbolInfo(bNode).Symbol?.Name)
        Assert.Equal(SymbolKind.Property, model.GetSymbolInfo(bNode).Symbol?.Kind)
        Assert.Equal("Middle", model.GetTypeInfo(bNode).Type?.ToString())

        Assert.IsType[BoundUserInstanceCallExpression](model.GetBoundNode(cCall))
        Assert.Equal("C", model.GetSymbolInfo(cCall).Symbol?.Name)
        Assert.Equal(SymbolKind.Function, model.GetSymbolInfo(cCall).Symbol?.Kind)
        Assert.Equal("Leaf", model.GetTypeInfo(cCall).Type?.ToString())

        Assert.IsType[BoundPropertyAccessExpression](model.GetBoundNode(eNode))
        Assert.Equal("E", model.GetSymbolInfo(eNode).Symbol?.Name)
        Assert.Equal(SymbolKind.Property, model.GetSymbolInfo(eNode).Symbol?.Kind)
        Assert.Equal("int32", model.GetTypeInfo(eNode).Type?.ToString())

        Assert.IsType[BoundPropertyAccessExpression](model.GetBoundNode(outer))
        Assert.Equal("E", model.GetSymbolInfo(outer).Symbol?.Name)
        Assert.Equal("int32", model.GetTypeInfo(outer).Type?.ToString())
    }

    @Fact
    func MemberChain_GenericMethod_EveryPrefix_AnswersBoundNodeSymbolAndType() {
        let (model, tree, compilation) = CreateModel("a.Wrap[int32](1).Value")
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let aNode = NameNode(tree, "a")
        let wrapCall = CallNode(tree, "Wrap")
        let valueNode = NameNode(tree, "Value")
        let outer = AccessorNode(tree, "a.Wrap[int32](1).Value")

        Assert.NotNull(model.GetBoundNode(aNode))
        Assert.Equal("a", model.GetSymbolInfo(aNode).Symbol?.Name)
        Assert.Equal("Root", model.GetTypeInfo(aNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(wrapCall))
        Assert.Equal("Wrap", model.GetSymbolInfo(wrapCall).Symbol?.Name)
        Assert.Equal("Box[int32]", model.GetTypeInfo(wrapCall).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(valueNode))
        Assert.Equal("Value", model.GetSymbolInfo(valueNode).Symbol?.Name)
        Assert.Equal("int32", model.GetTypeInfo(valueNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(outer))
        Assert.Equal("Value", model.GetSymbolInfo(outer).Symbol?.Name)
        Assert.Equal("int32", model.GetTypeInfo(outer).Type?.ToString())
    }

    @Fact
    func MemberChain_StaticQualifiedAndImportedField_AnswerMemberSegments() {
        let (model, tree, compilation) = CreateModel("Statics.Prop.E")
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let typeNode = NameNode(tree, "Statics")
        let propNode = NameNode(tree, "Prop")
        let eNode = NameNode(tree, "E")

        Assert.Null(model.GetBoundNode(typeNode))
        Assert.Equal("Statics", model.GetSymbolInfo(typeNode).Symbol?.Name)

        Assert.NotNull(model.GetBoundNode(propNode))
        Assert.Equal("Prop", model.GetSymbolInfo(propNode).Symbol?.Name)
        Assert.Equal("Leaf", model.GetTypeInfo(propNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(eNode))
        Assert.Equal("E", model.GetSymbolInfo(eNode).Symbol?.Name)
        Assert.Equal("int32", model.GetTypeInfo(eNode).Type?.ToString())

        let (clrModel, clrTree, clrCompilation) = CreateModel("System.String.Empty.Length")
        Assert.DoesNotContain(clrCompilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        let emptyNode = NameNode(clrTree, "Empty")
        let lengthNode = NameNode(clrTree, "Length")
        Assert.IsType[BoundClrPropertyAccessExpression](clrModel.GetBoundNode(emptyNode))
        Assert.Equal("Empty", clrModel.GetSymbolInfo(emptyNode).Symbol?.Name)
        Assert.Equal(SymbolKind.Field, clrModel.GetSymbolInfo(emptyNode).Symbol?.Kind)
        Assert.Equal("string", clrModel.GetTypeInfo(emptyNode).Type?.ToString())
        Assert.IsType[BoundClrPropertyAccessExpression](clrModel.GetBoundNode(lengthNode))
        Assert.Equal("Length", clrModel.GetSymbolInfo(lengthNode).Symbol?.Name)
        Assert.Equal("int32", clrModel.GetTypeInfo(lengthNode).Type?.ToString())
    }

    @Fact
    func MemberChain_IndexedAndNullAssertedSegments_AnswerBoundNodeSymbolAndType() {
        let (indexModel, indexTree, indexCompilation) = CreateModel("a.Items[0].E")
        Assert.DoesNotContain(
            indexCompilation.GetDiagnostics(),
            (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error
        )

        let itemsNode = NameNode(indexTree, "Items")
        let indexedNode = IndexNode(indexTree, "Items[0]")
        let eNode = NameNode(indexTree, "E")

        Assert.NotNull(indexModel.GetBoundNode(itemsNode))
        Assert.Equal("Items", indexModel.GetSymbolInfo(itemsNode).Symbol?.Name)
        Assert.Equal("[]Leaf", indexModel.GetTypeInfo(itemsNode).Type?.ToString())

        Assert.IsType[BoundIndexExpression](indexModel.GetBoundNode(indexedNode))
        Assert.Equal("Leaf", indexModel.GetTypeInfo(indexedNode).Type?.ToString())

        Assert.NotNull(indexModel.GetBoundNode(eNode))
        Assert.Equal("E", indexModel.GetSymbolInfo(eNode).Symbol?.Name)
        Assert.Equal("int32", indexModel.GetTypeInfo(eNode).Type?.ToString())

        let (assertModel, assertTree, assertCompilation) = CreateModel("a.Maybe!!.E")
        Assert.DoesNotContain(
            assertCompilation.GetDiagnostics(),
            (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error
        )

        let maybeNode = NameNode(assertTree, "Maybe")
        let assertedNode = assertTree
            .Root
            .DescendantNodes()
            .OfType[UnaryExpressionSyntax]()
            .Single((u UnaryExpressionSyntax) -> u.Span.Start > ExprStart(assertTree))
        let afterAssertNode = NameNode(assertTree, "E")

        Assert.NotNull(assertModel.GetBoundNode(maybeNode))
        Assert.Equal("Maybe", assertModel.GetSymbolInfo(maybeNode).Symbol?.Name)
        Assert.Equal("Leaf?", assertModel.GetTypeInfo(maybeNode).Type?.ToString())

        Assert.IsType[BoundUnaryExpression](assertModel.GetBoundNode(assertedNode))
        Assert.Equal("Leaf", assertModel.GetTypeInfo(assertedNode).Type?.ToString())

        Assert.NotNull(assertModel.GetBoundNode(afterAssertNode))
        Assert.Equal("E", assertModel.GetSymbolInfo(afterAssertNode).Symbol?.Name)
        Assert.Equal("int32", assertModel.GetTypeInfo(afterAssertNode).Type?.ToString())

        let (midAssertModel, midAssertTree, midAssertCompilation) = CreateModel("a.B.OptLeaf!!.E")
        Assert.DoesNotContain(
            midAssertCompilation.GetDiagnostics(),
            (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error
        )
        let midBNode = NameNode(midAssertTree, "B")
        let optLeafNode = NameNode(midAssertTree, "OptLeaf")
        let midAssertedNode = midAssertTree
            .Root
            .DescendantNodes()
            .OfType[UnaryExpressionSyntax]()
            .Single((u UnaryExpressionSyntax) -> u.Span.Start > ExprStart(midAssertTree))
        let midAfterAssertNode = NameNode(midAssertTree, "E")

        Assert.NotNull(midAssertModel.GetBoundNode(midBNode))
        Assert.Equal("B", midAssertModel.GetSymbolInfo(midBNode).Symbol?.Name)
        Assert.Equal("Middle", midAssertModel.GetTypeInfo(midBNode).Type?.ToString())

        Assert.NotNull(midAssertModel.GetBoundNode(optLeafNode))
        Assert.Equal("OptLeaf", midAssertModel.GetSymbolInfo(optLeafNode).Symbol?.Name)
        Assert.Equal("Leaf?", midAssertModel.GetTypeInfo(optLeafNode).Type?.ToString())

        Assert.IsType[BoundUnaryExpression](midAssertModel.GetBoundNode(midAssertedNode))
        Assert.Equal("Leaf", midAssertModel.GetTypeInfo(midAssertedNode).Type?.ToString())

        Assert.NotNull(midAssertModel.GetBoundNode(midAfterAssertNode))
        Assert.Equal("E", midAssertModel.GetSymbolInfo(midAfterAssertNode).Symbol?.Name)
        Assert.Equal("int32", midAssertModel.GetTypeInfo(midAfterAssertNode).Type?.ToString())
    }

    @Fact
    func MemberChain_NullConditional_EverySegmentAnswers() {
        let (model, tree, compilation) = CreateModel("optA?.OptB?.OptC(d)?.E")
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let optA = NameNode(tree, "optA")
        let optB = NameNode(tree, "OptB")
        let optC = CallNode(tree, "OptC")
        let eNode = NameNode(tree, "E")
        let outer = AccessorNode(tree, "optA?.OptB?.OptC(d)?.E")

        Assert.NotNull(model.GetBoundNode(optA))
        Assert.Equal("optA", model.GetSymbolInfo(optA).Symbol?.Name)
        Assert.Equal("Root?", model.GetTypeInfo(optA).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(optB))
        Assert.Equal("OptB", model.GetSymbolInfo(optB).Symbol?.Name)
        Assert.Equal("Middle?", model.GetTypeInfo(optB).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(optC))
        Assert.Equal("OptC", model.GetSymbolInfo(optC).Symbol?.Name)
        Assert.Equal("Leaf?", model.GetTypeInfo(optC).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(eNode))
        Assert.Equal("E", model.GetSymbolInfo(eNode).Symbol?.Name)
        Assert.Equal("int32?", model.GetTypeInfo(eNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(outer))
        Assert.Equal("E", model.GetSymbolInfo(outer).Symbol?.Name)
        Assert.Equal("int32?", model.GetTypeInfo(outer).Type?.ToString())
    }

    @Fact
    func MemberChain_ExtensionWithReceiverConversionAndMethodGroup_InnerSegmentsAnswer() {
        let (extModel, extTree, extCompilation) = CreateModel("a.Sub.BaseExt().E")
        Assert.DoesNotContain(extCompilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let subNode = NameNode(extTree, "Sub")
        let extCall = CallNode(extTree, "BaseExt")
        let eNode = NameNode(extTree, "E")

        Assert.NotNull(extModel.GetBoundNode(subNode))
        Assert.Equal("Sub", extModel.GetSymbolInfo(subNode).Symbol?.Name)
        Assert.Equal("DerivedMarker", extModel.GetTypeInfo(subNode).Type?.ToString())

        Assert.NotNull(extModel.GetBoundNode(extCall))
        Assert.Equal("BaseExt", extModel.GetSymbolInfo(extCall).Symbol?.Name)
        Assert.Equal("Leaf", extModel.GetTypeInfo(extCall).Type?.ToString())

        Assert.NotNull(extModel.GetBoundNode(eNode))
        Assert.Equal("E", extModel.GetSymbolInfo(eNode).Symbol?.Name)
        Assert.Equal("int32", extModel.GetTypeInfo(eNode).Type?.ToString())

        let source = Template.Replace("    let value = @@EXPR\n", "    let fn (string) -> Leaf = a.B.C\n")
        let mgTree = SyntaxTree.Parse(SourceText.From(source, "issue6276-mg.gs"))
        let mgCompilation = Compilation(mgTree)
        Assert.DoesNotContain(mgCompilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        let mgModel = mgCompilation.GetSemanticModel(mgTree)
        let start = source.IndexOf("let fn", StringComparison.Ordinal)
        let bNode = mgTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.Span.Start > start && n.IdentifierToken.Text == "B")
        let cNode = mgTree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Single((n NameExpressionSyntax) -> n.Span.Start > start && n.IdentifierToken.Text == "C")
        Assert.NotNull(mgModel.GetBoundNode(bNode))
        Assert.Equal("B", mgModel.GetSymbolInfo(bNode).Symbol?.Name)
        Assert.Equal("Middle", mgModel.GetTypeInfo(bNode).Type?.ToString())
        Assert.NotNull(mgModel.GetBoundNode(cNode))
        Assert.Equal("C", mgModel.GetSymbolInfo(cNode).Symbol?.Name)
    }

    @Fact
    func MemberChain_TupleElement_AnswersBoundNodeAndTypeWithoutReceiverSymbolLeak() {
        let (model, tree, compilation) = CreateModel("a.Pair.First.Length")
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)

        let pairNode = NameNode(tree, "Pair")
        let firstNode = NameNode(tree, "First")
        let lengthNode = NameNode(tree, "Length")

        Assert.NotNull(model.GetBoundNode(pairNode))
        Assert.Equal("Pair", model.GetSymbolInfo(pairNode).Symbol?.Name)

        Assert.IsType[BoundTupleElementAccessExpression](model.GetBoundNode(firstNode))
        Assert.Null(model.GetSymbolInfo(firstNode).Symbol)
        Assert.Equal("string", model.GetTypeInfo(firstNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(lengthNode))
        Assert.Equal("Length", model.GetSymbolInfo(lengthNode).Symbol?.Name)
        Assert.Equal("int32", model.GetTypeInfo(lengthNode).Type?.ToString())
    }

    @Fact
    func MemberChain_FailedTail_PrecedingInnerSegmentsStillAnswer() {
        let (model, tree, compilation) = CreateModel("a.B.Next.Missing")
        Assert.Contains(compilation.GetDiagnostics(), (d Diagnostic) -> d.Id == "GS0158")

        let aNode = NameNode(tree, "a")
        let bNode = NameNode(tree, "B")
        let nextNode = NameNode(tree, "Next")
        let missingNode = NameNode(tree, "Missing")

        Assert.NotNull(model.GetBoundNode(aNode))
        Assert.Equal("a", model.GetSymbolInfo(aNode).Symbol?.Name)
        Assert.Equal("Root", model.GetTypeInfo(aNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(bNode))
        Assert.Equal("B", model.GetSymbolInfo(bNode).Symbol?.Name)
        Assert.Equal("Middle", model.GetTypeInfo(bNode).Type?.ToString())

        Assert.NotNull(model.GetBoundNode(nextNode))
        Assert.Equal("Next", model.GetSymbolInfo(nextNode).Symbol?.Name)
        Assert.Equal("Leaf", model.GetTypeInfo(nextNode).Type?.ToString())

        Assert.Null(model.GetBoundNode(missingNode))
        Assert.Null(model.GetSymbolInfo(missingNode).Symbol)
        Assert.Null(model.GetTypeInfo(missingNode).Type)
    }

    shared {
        private const Template string = `package P

open class BaseMarker { }
class DerivedMarker : BaseMarker { }

class Box[T] {
    prop Value T { get; }
    init(value T) {
        Value = value
    }
}

class Leaf {
    prop E int32 -> 42
}

class Middle {
    prop Next Leaf -> Leaf()
    prop OptLeaf Leaf? -> Leaf()
    func C(d string) Leaf -> Leaf()
    func OptC(d string) Leaf? -> Leaf()
}

class Root {
    prop B Middle -> Middle()
    prop OptB Middle? -> Middle()
    prop Items []Leaf -> []Leaf{Leaf()}
    prop Maybe Leaf? -> Leaf()
    prop Sub DerivedMarker -> DerivedMarker()
    prop Pair (First string, Second int32) -> ("hi", 1)
    func Wrap[T](value T) Box[T] -> Box[T](value)
}

shared class Statics {
    prop Prop Leaf -> Leaf()
}

func (marker BaseMarker) BaseExt() Leaf -> Leaf()

func Use(a Root, optA Root?, d string) {
    let value = @@EXPR
}
`

        private func CreateModel(expression string)(SemanticModel, SyntaxTree, Compilation) {
            let tree = SyntaxTree.Parse(SourceText.From(Template.Replace("@@EXPR", expression), "issue6276.gs"))
            let compilation = Compilation(tree)
            return (compilation.GetSemanticModel(tree), tree, compilation)
        }

        private func ExprStart(tree SyntaxTree) int32 -> tree
            .Text
            .ToString()
            .IndexOf("let value", StringComparison.Ordinal)

        private func NameNode(tree SyntaxTree, name string) NameExpressionSyntax {
            let start = ExprStart(tree)
            return tree
                .Root
                .DescendantNodes()
                .OfType[NameExpressionSyntax]()
                .Single((n NameExpressionSyntax) -> n.Span.Start > start && n.IdentifierToken.Text == name)
        }

        private func CallNode(tree SyntaxTree, name string) CallExpressionSyntax {
            let start = ExprStart(tree)
            return tree
                .Root
                .DescendantNodes()
                .OfType[CallExpressionSyntax]()
                .Single((c CallExpressionSyntax) -> c.Span.Start > start && c.Identifier.Text == name)
        }

        private func IndexNode(tree SyntaxTree, text string) IndexExpressionSyntax {
            let start = ExprStart(tree)
            return tree
                .Root
                .DescendantNodes()
                .OfType[IndexExpressionSyntax]()
                .Single((i IndexExpressionSyntax) -> i.Span.Start > start && tree.Text.ToString(i.Span) == text)
        }

        private func AccessorNode(tree SyntaxTree, text string) AccessorExpressionSyntax {
            let start = ExprStart(tree)
            return tree
                .Root
                .DescendantNodes()
                .OfType[AccessorExpressionSyntax]()
                .Single((a AccessorExpressionSyntax) -> a.Span.Start > start && tree.Text.ToString(a.Span) == text)
        }
    }
}
