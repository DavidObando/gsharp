// <copyright file="Issue6715AttributeUsageTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Analyzers.NetAnalyzers
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import System.Threading
import Xunit

/// Issue #6715 (ADR-0239 slice 4): the G# port of CA1018, in both metadata modes. The cases mirror
/// upstream's `MarkAttributesWithAttributeUsageTests`.
class Issue6715AttributeUsageTests {
    shared {
        private const Source string = `package Tests

import System

class Missing : Attribute { }

@AttributeUsage(AttributeTargets.Method)
open class Marked : Attribute { }

class Derived : Marked { }

abstract class AbstractAttr : Attribute { }

class NotAnAttribute { }

@SuppressDiagnostic("CA1018")
class Suppressed : Attribute { }

class Qualified : System.Attribute { }
`
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func OnlyDirectNonAbstractAttributesWithoutUsage_AreReported(handles bool) {
        let diagnostics = Analyze(Source, "tests.gs", handles, DiagnosticSeverityOptions.Default)
        Assert.Equal(2, diagnostics.Length)
        Assert.All(diagnostics, (d Diagnostic) -> Assert.Equal("CA1018", d.Id))
        Assert.All(diagnostics, (d Diagnostic) -> Assert.Equal(DiagnosticSeverity.Info, d.Severity))
        let missing = diagnostics.Single((d Diagnostic) -> d.Message == "Specify AttributeUsage on Missing")
        Assert.Equal(Source.IndexOf("Missing", StringComparison.Ordinal), missing.Location.Span.Start)
        Assert.Equal("Missing".Length, missing.Location.Span.Length)
        let qualified = diagnostics.Single((d Diagnostic) -> d.Message == "Specify AttributeUsage on Qualified")
        Assert.Equal(Source.IndexOf("Qualified", StringComparison.Ordinal), qualified.Location.Span.Start)
    }

    @Fact
    func Severity_FollowsTheConfiguredPolicy() {
        let warn = Analyze(
            Source,
            "tests.gs",
            false,
            DiagnosticSeverityOptions.Default.WithDiagnosticOption("CA1018", ReportDiagnostic.Warn)
        )
        Assert.All(warn, (d Diagnostic) -> Assert.Equal(DiagnosticSeverity.Warning, d.Severity))
        Assert.Equal(2, warn.Length)
        Assert.Empty(
            Analyze(
                Source,
                "tests.gs",
                false,
                DiagnosticSeverityOptions.Default.WithDiagnosticOption("CA1018", ReportDiagnostic.Suppress)
            )
        )
    }

    @Fact
    func GeneratedCode_IsNotAnalyzed() {
        Assert.Empty(Analyze(Source, "tests.g.gs", false, DiagnosticSeverityOptions.Default))
    }

    /// Records the rule's work for the ADR-0239 measurement: the rule registers one type-symbol
    /// action and nothing else, and a probe with that registration gets one callback per declared
    /// type (7 here): no syntax, body, operation or compilation callbacks.
    @Fact
    func Rule_RegistersOnlyTypeSymbolCallbacks() {
        let probe = TypeCallbackCounter()
        Analyze(Source, "tests.gs", false, DiagnosticSeverityOptions.Default, probe)
        Assert.Equal(7, probe.Callbacks)
        let registry = AnalyzerRegistry()
        let analyzer = MarkAttributesWithAttributeUsageAnalyzer()
        analyzer.Initialize(AnalysisContext(registry, analyzer))
        Assert.Equal(SymbolKind.Type, Assert.Single(registry.SymbolActions.Keys))
        Assert.Single(registry.SymbolActions[SymbolKind.Type])
        Assert.Empty(registry.SyntaxNodeActions)
        Assert.Empty(registry.BoundNodeActions)
        Assert.Empty(registry.BoundBodyActions)
        Assert.Empty(registry.SemanticModelActions)
        Assert.Empty(registry.CompilationStartActions)
    }

    private func Analyze(
        source string,
        path string,
        handles bool,
        severity DiagnosticSeverityOptions,
        extra GSharpDiagnosticAnalyzer? = nil
    ) ImmutableArray[Diagnostic] {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, path)))
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        return CompilationWithAnalyzers(
            compilation,
            if extra == nil {
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](MarkAttributesWithAttributeUsageAnalyzer())
            } else {
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](MarkAttributesWithAttributeUsageAnalyzer(), extra)
            },
            CompilationWithAnalyzersOptions(severityOptions: severity)
        ).GetAnalyzerDiagnostics()
    }
}

/// Counts the type-symbol callbacks the driver makes for the registration CA1018 uses.
@GSharpDiagnosticAnalyzer
class TypeCallbackCounter : GSharpDiagnosticAnalyzer {
    var Callbacks int32

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[
        DiagnosticDescriptor
    ].Empty

    override func Initialize(context AnalysisContext) {
        context.RegisterSymbolAction((_ SymbolAnalysisContext) -> Interlocked.Increment(&Callbacks), SymbolKind.Type)
    }
}
