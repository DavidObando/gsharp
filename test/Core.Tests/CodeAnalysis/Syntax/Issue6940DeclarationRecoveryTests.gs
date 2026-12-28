// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import System
import Xunit

class Issue6940DeclarationRecoveryTests {
    @Theory
    @InlineData("class:,(", 5)
    @InlineData("class C : (", 11)
    @InlineData("class C : Base, (", 17)
    @InlineData("struct S : map[", 15)
    @InlineData("data class D : Base, []", 23)
    func MalformedDeclarationsReportSyntaxErrorsAtTheMissingTokens(source string, errorStart int32) {
        let tree = SyntaxTree.Parse(source)
        Assert.Contains(tree.Diagnostics, (d Diagnostic) -> d.Id == "GS0005" && d.Location.Span.Start == errorStart)
    }

    @Theory
    @InlineData("let x = object : [](", "GS0005", 20)
    @InlineData("let x = object : map[string]int32 { }", "GS0366", 17)
    func MalformedAnonymousBasesKeepTheirSyntaxDiagnostics(source string, diagnosticId string, errorStart int32) {
        let diagnostics = Compilation(SyntaxTree.Parse(source)).GetDiagnostics()
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == diagnosticId && d.Location.Span.Start == errorStart)
    }

    @Theory
    @InlineData("class C : (int32, int32) { }", "GS0157")
    @InlineData("struct S : (int32, int32) { }", "GS0382")
    @InlineData("let x = object : (int32, int32) { }", "GS0157")
    func IllegalCompositeBasesReportTheWholeClause(source string, diagnosticId string) {
        let diagnostics = Compilation(SyntaxTree.Parse(source)).GetDiagnostics()
        const clause = "(int32, int32)"
        let diagnostic = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == diagnosticId)
        Assert.Equal(source.IndexOf(clause, StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal(clause.Length, diagnostic.Location.Span.Length)
        Assert.Contains(clause, diagnostic.Message, StringComparison.Ordinal)
    }
}
