// <copyright file="Issue6713AnalyzerPortPolicyTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6713 (ADR-0239 slice 2): the shared policy a native port of a Roslyn rule relies on. The
/// fixture is a symbol-based candidate rule shaped like CA1707 (identifiers should not contain
/// underscores); the policy comes from the driver and severity options, not from the rule.
open class Issue6713AnalyzerPortPolicyTests {
    @Fact
    func CandidateRule_ReportsAtGSharpDeclaration() {
        let diagnostics = Run(Source, DiagnosticSeverityOptions.Default)
        let names = []string{"First_Name", "Second_Name", "Third_Name"}
        Assert.Equal(names.Length, diagnostics.Length)
        for var i = 0; i < names.Length; i++ {
            let d = diagnostics[i]
            Assert.Equal("port.gs", d.Location.FileName)
            let declaration = "func ${names[i]}() { }"
            Assert.Equal(Source.IndexOf(declaration, StringComparison.Ordinal), d.Location.Span.Start)
            Assert.Equal(declaration, Source.Substring(d.Location.Span.Start, d.Location.Span.Length))
        }
    }

    @Fact
    func SymbolCallbacks_RunInDeclarationOrder_OnEveryRun() {
        let expected = []string{"z_last", "a_first", "m_mid", "Clean", "b_more", "y_end", "Other", "c_tail"}
        for var run = 0; run < 5; run++ {
            let tree = SyntaxTree.Parse(SourceText.From(OrderSource, "order.gs"))
            using let compilation = Compilation(tree)
            let probe = OrderProbeAnalyzer()
            GSharpAnalyzerDriver.Run(compilation, ImmutableArray.Create[GSharpDiagnosticAnalyzer](probe))
            Assert.Equal(expected, probe.Seen.Where((n string) -> expected.Contains(n)).ToArray())
        }
    }

    @Fact
    func EditorConfigSeverity_AppliesToTheRule() {
        let error = SeverityFromEditorConfig("error")
        Assert.Equal(3, error.Length)
        Assert.All(error, (d Diagnostic) -> Assert.Equal(DiagnosticSeverity.Error, d.Severity))
        Assert.Empty(SeverityFromEditorConfig("none"))
    }

    @Fact
    func SuppressDiagnostic_SuppressesOnlyItsScope() {
        let source = Source.Replace(
            "func Second_Name()",
            "@SuppressDiagnostic(\"PORT6713\")\nfunc Second_Name()",
            StringComparison.Ordinal
        )
        let diagnostics = Run(source, DiagnosticSeverityOptions.Default)
        Assert.Equal(2, diagnostics.Length)
        Assert.DoesNotContain(
            diagnostics,
            (d Diagnostic) -> d.Message.Contains("Second_Name", StringComparison.Ordinal)
        )
    }

    // ADR-0239: [SuppressMessage] and GlobalSuppressions are unsupported until #6716 and must not be
    // silently honored; the diagnostic still surfaces.
    @Fact
    func SuppressMessage_IsNotHonored() {
        let source = Source
            .Replace(
                "import System\n",
                "import System\nimport System.Diagnostics.CodeAnalysis\n\n@assembly:SuppressMessage(\"Naming\", \"PORT6713:Underscores\", Scope = \"member\", Target = \"~M:App.Third_Name\")\n",
                StringComparison.Ordinal
            )
            .Replace(
                "func First_Name()",
                "@SuppressMessage(\"Naming\", \"PORT6713:Underscores\")\nfunc First_Name()",
                StringComparison.Ordinal
            )
        let diagnostics = Run(source, DiagnosticSeverityOptions.Default)
        Assert.Equal(3, diagnostics.Length)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Message.Contains("First_Name", StringComparison.Ordinal))
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Message.Contains("Third_Name", StringComparison.Ordinal))
    }

    private func SeverityFromEditorConfig(severity string) ImmutableArray[Diagnostic] {
        let options = DiagnosticSeverityOptions.Default.WithSpecificDiagnosticOptions(
            DiagnosticSeverityOptions.ParseEditorConfigLines(
                []string{"[*.gs]", "dotnet_diagnostic.PORT6713.severity = $severity"}
            )
        )
        return Run(Source, options)
    }

    private func Run(source string, severityOptions DiagnosticSeverityOptions) ImmutableArray[Diagnostic] {
        let tree = SyntaxTree.Parse(SourceText.From(source, "port.gs"))
        using let compilation = Compilation(tree)
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.IsError)
        return compilation
            .WithAnalyzers(
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](UnderscoreRuleAnalyzer()),
                CompilationWithAnalyzersOptions(severityOptions: severityOptions)
            )
            .GetAnalyzerDiagnostics()
    }

    shared {
        private const Source string = `package App

import System

func First_Name() { }

func Second_Name() { }

func Clean() { }

func Third_Name() { }
`

        private const OrderSource string = `package App

func z_last() { }
func a_first() { }
func m_mid() { }
func Clean() { }
func b_more() { }
func y_end() { }
func Other() { }
func c_tail() { }
`
    }

    @GSharpDiagnosticAnalyzer
    private class UnderscoreRuleAnalyzer : GSharpDiagnosticAnalyzer {
        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterSymbolAction(
                (ctx SymbolAnalysisContext) -> {
                    if ctx.Symbol.Name.Contains("_", StringComparison.Ordinal) {
                        ctx.ReportDiagnostic(Diagnostic.Create(Rule, ctx.Symbol.Location, ctx.Symbol.Name))
                    }
                },
                SymbolKind.Function
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PORT6713",
                "Identifiers should not contain underscores",
                "Remove the underscores from '{0}'.",
                "Naming",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class OrderProbeAnalyzer : GSharpDiagnosticAnalyzer {
        let Seen List[string] = List[string]()

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(
            UnderscoreRuleAnalyzer.Rule
        )

        override func Initialize(context AnalysisContext) {
            context.RegisterSymbolAction((ctx SymbolAnalysisContext) -> Seen.Add(ctx.Symbol.Name), SymbolKind.Function)
        }
    }
}
