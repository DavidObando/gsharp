// <copyright file="Issue6271ParseExpressionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6271: standalone expression parsing with exact spans, parse diagnostics, and speculative binding.
open class Issue6271ParseExpressionTests {
    @Fact
    func ParseExpression_GenericMethodMemberChain_HasExactSpansAndBindsSpeculatively() {
        const text = "a.B[int32](c).D"
        let expression = SyntaxTree.ParseExpression(text, out var diagnostics)
        let accessor = Assert.IsType[AccessorExpressionSyntax](expression)
        Assert.Empty(diagnostics)
        Assert.Empty(accessor.SyntaxTree.Diagnostics)
        Assert.Equal(TextSpan(0, text.Length), accessor.Span)
        Assert.Equal(text, accessor.SyntaxTree.Text.ToString(accessor.Span))

        let receiver = Assert.IsType[NameExpressionSyntax](accessor.LeftPart)
        Assert.Equal(TextSpan(0, 1), receiver.Span)
        Assert.Equal("a", receiver.IdentifierToken.Text)

        let middle = Assert.IsType[AccessorExpressionSyntax](accessor.RightPart)
        let call = Assert.IsType[CallExpressionSyntax](middle.LeftPart)
        Assert.Equal(TextSpan(2, 11), call.Span)
        Assert.Equal("B", call.Identifier.Text)
        let typeArgument = Assert.Single(call.TypeArgumentList!!.Arguments)
        Assert.Equal(TextSpan(4, 5), typeArgument.Span)
        let argument = Assert.Single(call.Arguments)
        Assert.Equal(TextSpan(11, 1), argument.Span)

        let terminal = Assert.IsType[NameExpressionSyntax](middle.RightPart)
        Assert.Equal(TextSpan(14, 1), terminal.Span)
        Assert.Equal("D", terminal.IdentifierToken.Text)

        const source = `package P

class Box[T] {
    prop D T { get; }
    init(value T) {
        D = value
    }
}

class Host {
    func B[T](value T) Box[T] -> Box[T](value)
}

func Use(a Host, c int32) {
    let keep = c
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "host.gs"))
        let compilation = Compilation(tree)
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        let model = compilation.GetSemanticModel(tree)
        let position = source.IndexOf("let keep", StringComparison.Ordinal)
        let typeInfo = model.GetSpeculativeTypeInfo(position, accessor)
        Assert.Equal("int32", typeInfo.Type?.ToString())
    }

    @Fact
    func ParseExpression_SourceTextOverloads_PreserveFileNameAndDiagnostics() {
        let validSource = SourceText.From("a.B[int32](c).D", "receiver.gs")
        let valid = Assert.IsType[AccessorExpressionSyntax](SyntaxTree.ParseExpression(validSource))
        Assert.Equal("receiver.gs", valid.SyntaxTree.Text.FileName)
        Assert.Equal(TextSpan(0, 15), valid.Span)
        Assert.Empty(valid.SyntaxTree.Diagnostics)

        let brokenSource = SourceText.From("a +", "broken.gs")
        let broken = Assert.IsType[BinaryExpressionSyntax](
            SyntaxTree.ParseExpression(brokenSource, out var brokenDiagnostics)
        )
        Assert.NotEmpty(brokenDiagnostics)
        Assert.Equal(broken.SyntaxTree.Diagnostics.Length, brokenDiagnostics.Length)
        let first = brokenDiagnostics[0]
        Assert.Equal("GS0005", first.Id)
        Assert.Equal(DiagnosticPhase.Parse, first.Phase)
        Assert.Equal("broken.gs", first.Location.FileName)
        Assert.Equal(TextSpan(3, 0), first.Location.Span)
    }

    @Theory
    @InlineData("", 0, 0)
    @InlineData("a b", 2, 1)
    @InlineData("let x = 1", 0, 3)
    @InlineData("a + )", 4, 1)
    func ParseExpression_InvalidFragment_ReturnsNullWithParseDiagnostics(text string, start int32, length int32) {
        let expression = SyntaxTree.ParseExpression(text, out var diagnostics)
        Assert.Null(expression)
        Assert.NotEmpty(diagnostics)
        Assert.All(diagnostics, (d Diagnostic) -> Assert.Equal(DiagnosticPhase.Parse, d.Phase))
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Id == "GS0005" && d.Location.Span.Start == start && d.Location.Span.Length == length
        )
    }

    @Fact
    func ParseExpression_NullInput_ThrowsArgumentNullException() {
        let nullText string = default(string)
        let nullSource SourceText = default(SourceText)
        Assert.Throws[ArgumentNullException](
            func () object? {
                return SyntaxTree.ParseExpression(nullText, out _)
            }
        )
        Assert.Throws[ArgumentNullException](
            func () object? {
                return SyntaxTree.ParseExpression(nullSource, out _)
            }
        )
    }

    @Fact
    func ParseExpression_SpeculativeTypeInfo_UsesHostTreeImports() {
        const source = `package P

import System.Text

func Use(n int32) {
    let keep = n
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "imports.gs"))
        let compilation = Compilation(tree)
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        let model = compilation.GetSemanticModel(tree)
        let expression = SyntaxTree.ParseExpression("StringBuilder().Append(n).Length", out var diagnostics)
        Assert.NotNull(expression)
        Assert.Empty(diagnostics)
        let position = source.IndexOf("let keep", StringComparison.Ordinal)
        Assert.Equal("int32", model.GetSpeculativeTypeInfo(position, expression!!).Type?.ToString())
    }
}
