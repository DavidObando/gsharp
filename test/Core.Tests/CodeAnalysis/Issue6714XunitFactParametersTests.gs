// <copyright file="Issue6714XunitFactParametersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Analyzers.Xunit
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6714 (ADR-0239 slice 3): the G# port of xUnit1001 against xUnit v2- and v3-shaped
/// `Xunit.FactAttribute` references, in both metadata modes. The cases mirror upstream's
/// `X1001_FactMethodMustNotHaveParametersTests`.
class Issue6714XunitFactParametersTests {
    shared {
        private const V2Contract string = `namespace Xunit {
    [System.AttributeUsage(System.AttributeTargets.Method)]
    public class FactAttribute : System.Attribute { }
    public class TheoryAttribute : FactAttribute { }
}
namespace Other {
    public class FactAttribute : System.Attribute { }
}
`

        private const V3Contract string = `namespace Xunit.v3 {
    public interface IFactAttribute { }
}
namespace Xunit {
    [System.AttributeUsage(System.AttributeTargets.Method)]
    public class FactAttribute : System.Attribute, Xunit.v3.IFactAttribute { }
    public class TheoryAttribute : FactAttribute { }
    public class CulturedFactAttribute : FactAttribute { }
}
namespace Other {
    public class FactAttribute : System.Attribute { }
}
`

        private const Source string = `package Tests

import Xunit

class TestClass {
    @Fact
    func NoParameters_DoesNotTrigger() { }

    @Theory
    func TheoryWithParameters_DoesNotTrigger(p string) { }

    @Other.Fact
    func OtherFactWithParameters_DoesNotTrigger(p string) { }

    @Fact
    func FactWithParameters_Triggers(p string) { }

    @Fact
    @SuppressDiagnostic("xUnit1001")
    func SuppressedFactWithParameters(p string) { }
}
`
    }

    @Theory
    @InlineData("xunit.core", false)
    @InlineData("xunit.core", true)
    @InlineData("xunit.v3.core", false)
    @InlineData("xunit.v3.core", true)
    func FactWithParameters_IsTheOnlyReport(assemblyName string, handles bool) {
        let diagnostics = Analyze(assemblyName, handles, DiagnosticSeverityOptions.Default)
        let report = Assert.Single(diagnostics)
        Assert.Equal("xUnit1001", report.Id)
        Assert.Equal(DiagnosticSeverity.Error, report.Severity)
        Assert.Equal(
            Source.IndexOf("FactWithParameters_Triggers", StringComparison.Ordinal),
            report.Location.Span.Start
        )
        Assert.Equal("FactWithParameters_Triggers".Length, report.Location.Span.Length)
        Assert.Equal(
            "Fact methods cannot have parameters. Remove the parameters from the method or convert it into a Theory.",
            report.Message
        )
    }

    @Theory
    @InlineData("xunit.core")
    @InlineData("xunit.v3.core")
    func Severity_FollowsTheConfiguredPolicy(assemblyName string) {
        let warn = Analyze(
            assemblyName,
            false,
            DiagnosticSeverityOptions.Default.WithDiagnosticOption("xUnit1001", ReportDiagnostic.Warn)
        )
        Assert.Equal(DiagnosticSeverity.Warning, Assert.Single(warn).Severity)
        Assert.Empty(
            Analyze(
                assemblyName,
                false,
                DiagnosticSeverityOptions.Default.WithDiagnosticOption("xUnit1001", ReportDiagnostic.Suppress)
            )
        )
    }

    /// The xunit.core that this test assembly runs on, not a contract stand-in.
    @Theory
    @InlineData(false)
    @InlineData(true)
    func RealXunitV2_ReportsOnlyTheFactWithParameters(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let resolver = ReferenceResolver.WithRuntimeReferences(
            []string{typeof(FactAttribute).Assembly.Location, typeof(Xunit.Abstractions.ITest).Assembly.Location}
        )
        let tree = SyntaxTree.Parse(SourceText.From(Source.Replace("@Other.Fact\n", ""), "tests.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let report = Assert.Single(Run(compilation, DiagnosticSeverityOptions.Default))
        Assert.Equal("xUnit1001", report.Id)
    }

    @Fact
    func WithoutXunit_NothingIsReported() {
        let tree = SyntaxTree.Parse(
            SourceText.From("package Tests\n\nclass C {\n    func M(p string) { }\n}\n", "noxunit.gs")
        )
        using let compilation = Compilation(tree)
        Assert.Empty(Run(compilation, DiagnosticSeverityOptions.Default))
    }

    /// Upstream's `XunitDiagnosticAnalyzer` analyzes and reports in generated code too.
    @Fact
    func GeneratedTree_IsAnalyzedAndReported() {
        using let fixture = CSharpFixture(V2Contract, assemblyName: "xunit.core")
        using let resolver = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
        let tree = SyntaxTree.Parse(SourceText.From(Source, "tests.g.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let report = Assert.Single(Run(compilation, DiagnosticSeverityOptions.Default))
        Assert.Equal("xUnit1001", report.Id)
    }

    /// Records the rule's work for the ADR-0239 measurement: one symbol callback per declared
    /// function and no syntax, body or operation callbacks.
    @Fact
    func Rule_RegistersOnlyFunctionSymbolCallbacks() {
        let registry = AnalyzerRegistry()
        let analyzer = FactMethodMustNotHaveParametersAnalyzer()
        analyzer.Initialize(AnalysisContext(registry, analyzer))
        Assert.Equal(SymbolKind.Function, Assert.Single(registry.SymbolActions.Keys))
        Assert.Single(registry.SymbolActions[SymbolKind.Function])
        Assert.Empty(registry.SyntaxNodeActions)
        Assert.Empty(registry.BoundNodeActions)
        Assert.Empty(registry.BoundBodyActions)
        Assert.Empty(registry.SemanticModelActions)
        Assert.Empty(registry.CompilationStartActions)
    }

    private func Analyze(assemblyName string, handles bool, severity DiagnosticSeverityOptions) ImmutableArray[
        Diagnostic
    ] {
        using let fixture = CSharpFixture(
            if assemblyName == "xunit.core" { V2Contract } else { V3Contract },
            assemblyName: assemblyName
        )
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let resolver = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
        let tree = SyntaxTree.Parse(SourceText.From(Source, "tests.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        return Run(compilation, severity)
    }

    private func Run(compilation Compilation, severity DiagnosticSeverityOptions) ImmutableArray[Diagnostic] ->
    CompilationWithAnalyzers(
        compilation,
        ImmutableArray.Create[GSharpDiagnosticAnalyzer](FactMethodMustNotHaveParametersAnalyzer()),
        CompilationWithAnalyzersOptions(severityOptions: severity)
    ).GetAnalyzerDiagnostics()
}
