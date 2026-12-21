// <copyright file="GSharpAnalyzerHost.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import System.Threading
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Text
import System.Text

/// Loads analyzer assemblies (gsc's `/gsanalyzer:`, the language
/// server's project analyzer set) and runs them through
/// (cref:GSharpAnalyzerDriver) (ADR-0169). Delegates assembly loading to
/// (cref:AnalyzerAssemblyLoader.Shared) so unchanged analyzer assemblies reuse
/// their collectible (cref:AssemblyLoadContext) across calls (issues #5138, #6277).
shared class GSharpAnalyzerHost {
    /// Loads every assembly in [`analyzerPaths`](paramref) and discovers
    /// its analyzers. Load failures surface as GS9301; Core version
    /// mismatches as GS9303.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301/GS9303 diagnostics produced while loading.
    /// @returns The discovered analyzers.
    func Load(analyzerPaths IReadOnlyList[string], out hostDiagnostics ImmutableArray[Diagnostic]) ImmutableArray[
        GSharpDiagnosticAnalyzer
    ] -> AnalyzerAssemblyLoader
        .Shared
        .LoadAnalyzers(analyzerPaths, out hostDiagnostics)

    /// Loads every assembly in [`analyzerPaths`](paramref) and discovers its code-fix providers
    /// (ADR-0227 D2): the exported, non-abstract (cref:GSharp.Core.CodeAnalysis.CodeFixes.GSharpCodeFixProvider)
    /// types with (cref:GSharp.Core.CodeAnalysis.CodeFixes.GSharpCodeFixProviderAttribute). The order is
    /// the order of the paths, then the full type name (ordinal). An assembly with no provider is
    /// not an error. Load failures surface as GS9301; Core version mismatches as GS9303.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301/GS9303 diagnostics produced while loading.
    /// @returns The discovered providers.
    func LoadCodeFixProviders(
        analyzerPaths IReadOnlyList[string],
        out hostDiagnostics ImmutableArray[Diagnostic]
    ) ImmutableArray[GSharpCodeFixProvider] -> AnalyzerAssemblyLoader
        .Shared
        .LoadCodeFixProviders(analyzerPaths, out hostDiagnostics)

    /// Builds a registry of the built-in providers and the providers of [`analyzerPaths`](paramref)
    /// (ADR-0227 D2). A provider that the registry rejects (no fixable ID, or a getter that throws)
    /// is left out and reported as GS9301; the other providers stay.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param hostDiagnostics GS9301/GS9303 diagnostics produced while loading and registering.
    /// @returns The registry.
    func LoadCodeFixRegistry(
        analyzerPaths IReadOnlyList[string],
        out hostDiagnostics ImmutableArray[Diagnostic]
    ) CodeFixRegistry -> AnalyzerAssemblyLoader
        .Shared
        .LoadCodeFixRegistry(analyzerPaths, out hostDiagnostics)

    /// Loads the analyzers in [`analyzerPaths`](paramref) and runs them
    /// over [`compilation`](paramref).
    /// @param compilation The bound compilation to analyze.
    /// @param analyzerPaths Analyzer assembly paths.
    /// @param options Optional driver options.
    /// @param cancellationToken Cancels the driver run.
    /// @returns Host and analyzer diagnostics.
    func Run(
        compilation Compilation,
        analyzerPaths IReadOnlyList[string],
        options AnalyzerOptions? = nil,
        cancellationToken CancellationToken = default(CancellationToken)
    ) ImmutableArray[Diagnostic] -> Run(compilation, analyzerPaths, options, nil, cancellationToken)

    // Internal overload used by gsc so explicitly enabled disabled-by-default rules can surface.
    internal func Run(
        compilation Compilation,
        analyzerPaths IReadOnlyList[string],
        options AnalyzerOptions?,
        severityOptions DiagnosticSeverityOptions?,
        cancellationToken CancellationToken = default(CancellationToken)
    ) ImmutableArray[Diagnostic] {
        let analyzers = Load(analyzerPaths, out var hostDiagnostics)
        try {
            let produced = GSharpAnalyzerDriver.Run(compilation, analyzers, options, severityOptions, cancellationToken)
            return hostDiagnostics.AddRange(produced)
        } finally {
            AnalyzerAssemblyLoader.Shared.ReleaseConsumers(analyzers)
        }
    }

    // Whether the exported types include an attributed code-fix provider.
    internal func ContainsCodeFixProviders(exportedTypes []Type) bool -> exportedTypes.Any(
        (type Type) -> !type.IsAbstract &&
            typeof(GSharpCodeFixProvider).IsAssignableFrom(type) &&
            type.GetCustomAttribute[GSharpCodeFixProviderAttribute]() != nil
    )
}
