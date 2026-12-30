// <copyright file="Issue6716SuppressMessageTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6716 (ADR-0239 slice 5): `[SuppressMessage]` and its assembly-level (global) targets suppress
/// analyzer diagnostics, as in Roslyn. Each test that suppresses also keeps an unsuppressed report, so a
/// blanket disable fails it.
open class Issue6716SuppressMessageTests {
    @Fact
    func Local_OnFunction_SuppressesOnlyInsideIt() {
        let hits = Run(Header + `@SuppressMessage("Any", "PROBE001:Title")
func Suppressed() int32 {
    return Ping()
}
` + Other)
        Assert.Equal("Other", hits)
    }

    @Fact
    func Local_OnClass_SuppressesItsMembers() {
        let hits = Run(Header + `@SuppressMessage("Any", "PROBE001")
class Widget {
    func Go() int32 {
        return Ping()
    }

    prop Value int32 {
        get -> Ping()
    }
}
` + Other)
        Assert.Equal("Other", hits)
    }

    @Fact
    func Local_OtherId_DoesNotSuppress() {
        let hits = Run(Header + `@SuppressMessage("Any", "PROBE002")
func Suppressed() int32 {
    return Ping()
}
` + Other)
        Assert.Equal("Suppressed,Other", hits)
    }

    @Fact
    func Global_MemberTarget_SuppressesOnlyThatMember() {
        let hits = Run(
            Prelude + `@assembly:SuppressMessage("Any", "PROBE001", Scope = "member", Target = "~M:App.Suppressed")

` + PingDeclaration + Suppressed + Other
        )
        Assert.Equal("Other", hits)
    }

    @Fact
    func Global_TypeTarget_SuppressesItsMembers() {
        let hits = Run(Prelude + `@assembly:SuppressMessage("Any", "PROBE001", Scope = "type", Target = "T:App.Widget")

` + PingDeclaration + `class Widget {
    func Go() int32 {
        return Ping()
    }
}
` + Other)
        Assert.Equal("Other", hits)
    }

    @Fact
    func Global_WithoutTarget_SuppressesTheCompilation() {
        Assert.Equal("", Run(Prelude + `@module:SuppressMessage("Any", "PROBE001")

` + PingDeclaration + Suppressed + Other))
        Assert.Equal("", Run(Prelude + `@assembly:SuppressMessage("Any", "PROBE001", Scope = "module")

` + PingDeclaration + Suppressed + Other))
    }

    @Fact
    func Global_NamespaceAndDescendants_SuppressesThePackage() {
        let hits = Run(
            Prelude +
                `@assembly:SuppressMessage("Any", "PROBE001", Scope = "namespaceanddescendants", Target = "~N:App")

` +
                PingDeclaration +
                Suppressed +
                Other
        )
        Assert.Equal("", hits)
    }

    @Theory
    @InlineData("member", "~M:App.Missing")
    @InlineData("type", "~T:App.Suppressed")
    @InlineData("namespaceanddescendants", "~N:Ap")
    @InlineData("namespace", "~N:App")
    @InlineData("resource", "~M:App.Suppressed")
    @InlineData("bogus", "~M:App.Suppressed")
    func Global_NonMatchingTargetOrScope_DoesNotSuppress(suppressionScope string, target string) {
        let hits = Run(
            Prelude +
                "@assembly:SuppressMessage(\"Any\", \"PROBE001\", Scope = \"${suppressionScope}\", Target = \"${target}\")\n\n" +
                PingDeclaration +
                Suppressed +
                Other
        )
        Assert.Equal("Suppressed,Other", hits)
    }

    @Fact
    func GeneratedCode_IsSuppressedWhenTheAnalyzerReportsThere() {
        let generated = SyntaxTree.Parse(SourceText.From(Header + `@SuppressMessage("Any", "PROBE001")
func Suppressed() int32 {
    return Ping()
}
`, "gen.g.gs"))
        let user = SyntaxTree.Parse(SourceText.From("package App\n\n" + Other, "app.gs"))
        let compilation = Compilation(generated, user)
        Assert.Empty(compilation.BoundProgram.Diagnostics.Where((d Diagnostic) -> d.IsError))
        let produced = GSharpAnalyzerDriver.Run(
            compilation,
            ImmutableArray.Create[GSharpDiagnosticAnalyzer](
                CallProbeAnalyzer(GeneratedCodeAnalysisFlags.Analyze | GeneratedCodeAnalysisFlags.ReportDiagnostics)
            )
        )
        let hit = Assert.Single(produced.Where((d Diagnostic) -> d.Id == "PROBE001"))
        Assert.Equal("app.gs", hit.Location.Text!!.FileName)
    }

    /// Reports PROBE001 on every call expression.
    @GSharpDiagnosticAnalyzer
    private class CallProbeAnalyzer : GSharpDiagnosticAnalyzer {
        private let flags GeneratedCodeAnalysisFlags

        init(flags GeneratedCodeAnalysisFlags = GeneratedCodeAnalysisFlags.None) {
            this.flags = flags
        }

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(
            Issue6716SuppressMessageTests.ProbeRule
        )

        override func Initialize(context AnalysisContext) {
            context.ConfigureGeneratedCodeAnalysis(flags)
            context.RegisterSyntaxNodeAction(
                (ctx SyntaxNodeAnalysisContext) -> ctx.ReportDiagnostic(
                    Diagnostic.Create(Issue6716SuppressMessageTests.ProbeRule, ctx.Node.Location)
                ),
                SyntaxKind.CallExpression
            )
        }
    }

    shared {
        private const Prelude string = `package App

import System.Diagnostics.CodeAnalysis

`

        private const PingDeclaration string = `func Ping() int32 {
    return 1
}

`

        private const Header string = Prelude + PingDeclaration

        private const Suppressed string = `func Suppressed() int32 {
    return Ping()
}

`

        private const Other string = `func Other() int32 {
    return Ping()
}
`

        private let ProbeRule DiagnosticDescriptor = DiagnosticDescriptor(
            "PROBE001",
            "Probe",
            "Probe hit.",
            "Testing",
            DiagnosticSeverity.Warning,
            isEnabledByDefault: true
        )

        // The names of the functions that hold the reports, in source order.
        private func Run(source string) string {
            let tree = SyntaxTree.Parse(SourceText.From(source, "app.gs"))
            let compilation = Compilation(tree)
            Assert.Empty(compilation.BoundProgram.Diagnostics.Where((d Diagnostic) -> d.IsError))
            let produced = GSharpAnalyzerDriver.Run(
                compilation,
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](CallProbeAnalyzer())
            )
            let lines = source.Split('\n')
            let names = ImmutableArray.CreateBuilder[string]()
            for d in produced
                .Where((d Diagnostic) -> d.Id == "PROBE001")
                .OrderBy((d Diagnostic) -> d.Location.Span.Start) {
                for var i = d.Location.StartLine; i >= 0; i-- {
                    let line = lines[i].TrimStart()
                    if line.StartsWith("func ", StringComparison.Ordinal) ||
                        line.StartsWith("prop ", StringComparison.Ordinal) {
                        names.Add(
                            if line.StartsWith("func ", StringComparison.Ordinal) {
                                line.Substring(5, line.IndexOf('(') - 5)
                            } else {
                                line.Split(' ')[1]
                            }
                        )
                        break
                    }
                }
            }
            return string.Join(",", names)
        }
    }
}
