// <copyright file="ParseErrorCascadeTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// A parse error gives one diagnostic at its token. Two rules prevent cascades:
/// the parser reports GS0005 once while it stays at one token, and the compilation
/// leaves out what the binder reports at the place of a name that the source lacks.
open class ParseErrorCascadeTests {
    /// The repro from the Oats compiler-as-library notes. Before the change it
    /// gave GS0113 "Type ''" and two GS0005 diagnostics at the `{` token.
    @Fact
    func MissingParameterTypeAndCloseParen_ReportsOneGs0005() {
        const source = `
package R
func f( int32 {
}
`
        let diagnostics = GetDiagnostics(source)
        let diagnostic = Assert.Single(diagnostics)
        Assert.Equal("GS0005", diagnostic.Id)
        Assert.Equal(2, diagnostic.Location.StartLine)
        Assert.Equal(14, diagnostic.Location.StartCharacter)
    }

    /// The missing type token alone: the parser reports GS0005 and the binder
    /// adds no GS0113 for the synthesized empty type name.
    @Fact
    func MissingParameterType_ReportsNoEmptyTypeName() {
        const source = `
package R
func f(x) {
}
`
        let diagnostics = GetDiagnostics(source)
        let diagnostic = Assert.Single(diagnostics)
        Assert.Equal("GS0005", diagnostic.Id)
        Assert.Equal(2, diagnostic.Location.StartLine)
        Assert.Equal(8, diagnostic.Location.StartCharacter)
    }

    /// GS0521 comes between the two failed matches at the `{` token. The parser
    /// still reports GS0005 only once there, and GS0521 stays.
    @Fact
    func InterveningDiagnosticAtStalledToken_ReportsOneGs0005() {
        const source = `
package R
func f(x List[* {}
`
        let diagnostics = GetDiagnostics(source)
        let unexpected = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0005")
        Assert.Equal(2, unexpected.Location.StartLine)
        Assert.Equal(16, unexpected.Location.StartCharacter)
        let pointerArgument = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "GS0521")
        Assert.Equal(2, pointerArgument.Location.StartLine)
        Assert.Equal(14, pointerArgument.Location.StartCharacter)
    }

    /// A missing name gives GS0005 at the token after it, marked with `§`, and no report with an empty name. The
    /// binder reports each of these names in another way: a receiver, a member, a pattern field, a declaration,
    /// and the length of an array, which is a literal.
    @Theory
    @InlineData("let n = §.X\n")
    @InlineData("let n = §.ToString()\n")
    @InlineData("let n = §.A.B\n")
    @InlineData("let n = 1 + §.X\n")
    @InlineData("let s = \"$${§.X}\"\n")
    @InlineData("func F() int32 { return §.X }\n")
    @InlineData("let a object = 1\nif a is { §: 1 } { /* Only the pattern is under test. */ }\n")
    @InlineData("data class P(X int32)\nlet { §= a } = P(1)\n")
    @InlineData("enum Color { Red }\nlet c = Color.§")
    @InlineData("func f(a [§int32) { }\n")
    func MissingName_ReportsOnlyGs0005(marked string) {
        let diagnostic = Assert.Single(GetDiagnostics(marked.Replace("§", "")))
        Assert.Equal("GS0005", diagnostic.Id)
        Assert.Equal(marked.IndexOf('§'), diagnostic.Location.Span.Start)
    }

    /// Two fields without a name are two syntax errors, not a second declaration of the name ''.
    @Fact
    func FieldsWithoutName_AreNotDuplicates() {
        let ids = GetDiagnostics("class C {\n    var = 1\n    var = 2\n}\n").Select((d Diagnostic) -> d.Id)
        Assert.Equal([]string{"GS0005", "GS0005"}, ids)
    }

    /// An interpolation hole without an expression is one error of the parser, not a variable without a name.
    @Theory
    @InlineData("let s = \"$${}\"\n")
    @InlineData("let s = \"a$${ }b\"\n")
    @InlineData("let s = \"$${:N}\"\n")
    @InlineData("let s = \"$${/* c */}\"\n")
    func HoleWithoutExpression_ReportsOnlyGs0223(source string) {
        Assert.Equal("GS0223", Assert.Single(GetDiagnostics(source)).Id)
    }

    /// The lexer has reported the bad character, so the hole is not reported as empty.
    @Fact
    func HoleWithBadCharacter_ReportsOnlyGs0001() {
        Assert.Equal("GS0001", Assert.Single(GetDiagnostics("let s = \"$${#}\"\n")).Id)
    }

    /// A missing `)` is not a missing name: the report on the number of arguments, which stands there, stays.
    @Fact
    func ReportOnMissingCloseParen_Stays() {
        let ids = GetDiagnostics("func f(a int32, b int32) { }\nfunc g() { f(1 }\n").Select((d Diagnostic) -> d.Id)
        Assert.Equal([]string{"GS0005", "GS0144"}, ids)
    }

    /// An edit of another body moves the missing name. The successor reuses the declarations, and the rule holds.
    @Fact
    func EditBeforeMissingName_ReportsOnlyGs0005() {
        let before = SyntaxTree.Parse(SourceText.From("func G() { }\nfunc F() int32 { return .X }\n"))
        let after = SyntaxTree.Parse(SourceText.From("func G() { let a = 1 }\nfunc F() int32 { return .X }\n"))
        let compilation = Compilation(before)
        Assert.Equal("GS0005", Assert.Single(compilation.GetDiagnostics()).Id)
        let edited = compilation.ReplaceSyntaxTree(before, after)
        Assert.Equal("GS0005", Assert.Single(edited.GetDiagnostics(), (d Diagnostic) -> d.IsError).Id)
    }

    /// An annotation without a name keeps both reports of the parser, and gets none of the binder (GS0198).
    @Fact
    func AnnotationWithoutName_ReportsOnlyTheSyntaxErrors() {
        let ids = GetDiagnostics("@\nfunc F() { }\n").Select((d Diagnostic) -> d.Id)
        Assert.Equal([]string{"GS0196", "GS0005"}, ids)
    }

    /// The rule covers only the place of the missing name: an unknown name in the same statement is still reported.
    @Fact
    func UnknownNameBesideMissingName_IsReported() {
        let ids = GetDiagnostics("let n = unknown + .X\n").Select((d Diagnostic) -> d.Id)
        Assert.Equal([]string{"GS0005", "GS0125"}, ids)
    }

    /// `Emit` joins the diagnostics on its own path, and gives the same answer.
    @Fact
    func Emit_MissingName_ReportsOnlyGs0005() {
        using let output = MemoryStream()
        let result = Compilation(SyntaxTree.Parse(SourceText.From("let n = .X\n"))).Emit(output)
        Assert.False(result.Success)
        Assert.Equal("GS0005", Assert.Single(result.Diagnostics).Id)
    }

    /// Regression guard: separate errors at different tokens are all reported.
    @Fact
    func ErrorsAtDifferentTokens_AreEachReported() {
        const source = `
package R
func f(a int32 b int32) {
}
func g( {
}
`
        let diagnostics = GetDiagnostics(source).Where((d Diagnostic) -> d.Id == "GS0005").ToArray()
        Assert.True(diagnostics.Length >= 2, "expected one GS0005 per failing token")
        Assert.Equal(diagnostics.Length, diagnostics.Select((d Diagnostic) -> d.Location.Span.Start).Distinct().Count())
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Location.StartLine == 2)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Location.StartLine == 4)
    }

    shared {
        private func GetDiagnostics(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Compilation(tree).GetDiagnostics()
        }
    }
}
