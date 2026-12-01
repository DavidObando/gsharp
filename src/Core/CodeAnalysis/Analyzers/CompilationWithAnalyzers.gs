// <copyright file="CompilationWithAnalyzers.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

/// Runs configured (cref:GSharpDiagnosticAnalyzer) instances against an in-memory
/// (cref:Compilation.Compilation) with build-equivalent severity configuration (issue #6277).
/// @remarks Safe for concurrent read-only calls to (cref:GetAnalyzerDiagnostics) and
/// (cref:GetAllDiagnostics) from multiple threads. The first completed run is cached
/// single-flight on this instance; a cancelled run publishes nothing. Returned diagnostics are
/// sorted deterministically by syntax tree, span, ID, severity, and message.
class CompilationWithAnalyzers {
    private let gate SemaphoreSlim = SemaphoreSlim(1, 1)
    private var cachedAnalyzerDiagnostics DiagnosticSnapshot?
    private var cachedAllDiagnostics DiagnosticSnapshot?

    /// Initializes a new instance of the (cref:CompilationWithAnalyzers) class.
    /// @param compilation The compilation to analyze.
    /// @param analyzers The analyzers to run against [`compilation`](paramref).
    /// @param options Optional driver and severity configuration; `null` uses defaults.
    init(
        compilation Compilation,
        analyzers ImmutableArray[GSharpDiagnosticAnalyzer],
        options CompilationWithAnalyzersOptions? = nil
    ) {
        ArgumentNullException.ThrowIfNull(compilation, paramName: "compilation")
        Compilation = compilation
        Analyzers = if analyzers.IsDefault {
            ImmutableArray[GSharpDiagnosticAnalyzer].Empty
        } else {
            analyzers
        }
        AnalysisOptions = options ?? CompilationWithAnalyzersOptions.Default
    }

    /// Gets the underlying compilation.
    prop Compilation Compilation {
        get;
    }

    /// Gets the configured analyzers.
    prop Analyzers ImmutableArray[GSharpDiagnosticAnalyzer] {
        get;
    }

    /// Gets the driver and severity options.
    prop AnalysisOptions CompilationWithAnalyzersOptions {
        get;
    }

    /// Runs (cref:Analyzers) against (cref:Compilation), applies
    /// (cref:CompilationWithAnalyzersOptions.SeverityOptions), and returns the analyzer diagnostics
    /// in deterministic order.
    /// @param cancellationToken Cancels waiting or execution of the analyzer run.
    /// @returns The configured analyzer diagnostics.
    func GetAnalyzerDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[
        Diagnostic
    ] {
        while true {
            Compilation.ThrowIfDisposed()
            cancellationToken.ThrowIfCancellationRequested()
            let generation = Compilation.BindingGeneration
            let published = Volatile.Read[DiagnosticSnapshot?](&cachedAnalyzerDiagnostics)
            if published != nil && published.BindingGeneration == generation {
                return published.Items
            }
            gate.Wait(cancellationToken)
            try {
                Compilation.ThrowIfDisposed()
                cancellationToken.ThrowIfCancellationRequested()
                let currentGeneration = Compilation.BindingGeneration
                let existing = Volatile.Read[DiagnosticSnapshot?](&cachedAnalyzerDiagnostics)
                if existing != nil && existing.BindingGeneration == currentGeneration {
                    return existing.Items
                }
                let severityOptions = AnalysisOptions.SeverityOptions
                let produced = GSharpAnalyzerDriver.Run(
                    Compilation,
                    Analyzers,
                    AnalysisOptions.AnalyzerOptions,
                    severityOptions,
                    cancellationToken
                )
                // Recheck cancellation after driver execution so an early-returning callback cannot cache partial results.
                cancellationToken.ThrowIfCancellationRequested()
                if Compilation.BindingGeneration != currentGeneration {
                    continue
                }
                let configured = severityOptions.Apply(produced)
                let sorted = SortDiagnostics(Compilation, configured)
                Volatile.Write[DiagnosticSnapshot?](
                    &cachedAnalyzerDiagnostics,
                    DiagnosticSnapshot(currentGeneration, sorted)
                )
                return sorted
            } finally {
                gate.Release()
            }
        }
    }

    /// Returns compiler diagnostics from (cref:Compilation.Compilation.GetDiagnostics) combined with
    /// (cref:GetAnalyzerDiagnostics), with (cref:CompilationWithAnalyzersOptions.SeverityOptions)
    /// applied to both and sorted deterministically.
    /// @param cancellationToken Cancels waiting or execution of compilation and analyzer runs.
    /// @returns The combined compiler and analyzer diagnostics.
    func GetAllDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[
        Diagnostic
    ] {
        while true {
            Compilation.ThrowIfDisposed()
            cancellationToken.ThrowIfCancellationRequested()
            let generation = Compilation.BindingGeneration
            let published = Volatile.Read[DiagnosticSnapshot?](&cachedAllDiagnostics)
            if published != nil && published.BindingGeneration == generation {
                return published.Items
            }
            let compilerDiagnostics = Compilation.GetDiagnostics(cancellationToken)
            let analyzerDiagnostics = GetAnalyzerDiagnostics(cancellationToken)
            gate.Wait(cancellationToken)
            try {
                Compilation.ThrowIfDisposed()
                cancellationToken.ThrowIfCancellationRequested()
                let currentGeneration = Compilation.BindingGeneration
                if currentGeneration != generation {
                    continue
                }
                let existing = Volatile.Read[DiagnosticSnapshot?](&cachedAllDiagnostics)
                if existing != nil && existing.BindingGeneration == currentGeneration {
                    return existing.Items
                }
                let severityOptions = AnalysisOptions.SeverityOptions
                let configuredCompiler = severityOptions.Apply(compilerDiagnostics)
                let combined = configuredCompiler.AddRange(analyzerDiagnostics)
                let sorted = SortDiagnostics(Compilation, combined)
                Volatile.Write[DiagnosticSnapshot?](
                    &cachedAllDiagnostics,
                    DiagnosticSnapshot(currentGeneration, sorted)
                )
                return sorted
            } finally {
                gate.Release()
            }
        }
    }

    private class DiagnosticSnapshot {
        internal init(bindingGeneration int64, items ImmutableArray[Diagnostic]) {
            BindingGeneration = bindingGeneration
            Items = items
        }

        internal prop BindingGeneration int64 {
            get;
        }

        internal prop Items ImmutableArray[Diagnostic] {
            get;
        }
    }

    shared {
        /// Loads analyzers from [`analyzerPaths`](paramref) using [`loader`](paramref) (or
        /// (cref:AnalyzerAssemblyLoader.Shared) when `null`) and binds them to [`compilation`](paramref).
        /// @param compilation The compilation to analyze.
        /// @param analyzerPaths The analyzer assembly paths.
        /// @param hostDiagnostics GS9301 and GS9303 diagnostics produced while loading.
        /// @param options Optional driver and severity configuration.
        /// @param loader Optional reusable loader; `null` uses (cref:AnalyzerAssemblyLoader.Shared).
        /// @returns A (cref:CompilationWithAnalyzers) bound to [`compilation`](paramref).
        func FromAnalyzerPaths(
            compilation Compilation,
            analyzerPaths IReadOnlyList[string],
            out hostDiagnostics ImmutableArray[Diagnostic],
            options CompilationWithAnalyzersOptions? = nil,
            loader AnalyzerAssemblyLoader? = nil
        ) CompilationWithAnalyzers {
            ArgumentNullException.ThrowIfNull(compilation, paramName: "compilation")
            ArgumentNullException.ThrowIfNull(analyzerPaths, paramName: "analyzerPaths")
            let effectiveLoader = loader ?? AnalyzerAssemblyLoader.Shared
            let analyzers = effectiveLoader.LoadAnalyzers(analyzerPaths, out hostDiagnostics)
            return CompilationWithAnalyzers(compilation, analyzers, options)
        }

        /// Loads analyzers from [`configuration`](paramref) using [`loader`](paramref) (or
        /// (cref:AnalyzerAssemblyLoader.Shared) when `null`) and binds them to [`compilation`](paramref)
        /// with the configuration's severity options.
        /// @param compilation The compilation to analyze.
        /// @param configuration Project analyzer paths and severity configuration.
        /// @param hostDiagnostics GS9301 and GS9303 diagnostics produced while loading.
        /// @param analyzerOptions Optional driver options such as a time budget.
        /// @param loader Optional reusable loader; `null` uses (cref:AnalyzerAssemblyLoader.Shared).
        /// @returns A (cref:CompilationWithAnalyzers) bound to [`compilation`](paramref).
        func FromProjectConfiguration(
            compilation Compilation,
            configuration ProjectAnalyzerConfiguration,
            out hostDiagnostics ImmutableArray[Diagnostic],
            analyzerOptions AnalyzerOptions? = nil,
            loader AnalyzerAssemblyLoader? = nil
        ) CompilationWithAnalyzers {
            ArgumentNullException.ThrowIfNull(compilation, paramName: "compilation")
            ArgumentNullException.ThrowIfNull(configuration, paramName: "configuration")
            let options = CompilationWithAnalyzersOptions(analyzerOptions, configuration.SeverityOptions)
            return FromAnalyzerPaths(compilation, configuration.AnalyzerPaths, out hostDiagnostics, options, loader)
        }

        private func SortDiagnostics(compilation Compilation, diagnostics ImmutableArray[Diagnostic]) ImmutableArray[
            Diagnostic
        ] {
            if diagnostics.Length <= 1 {
                return diagnostics
            }
            let treeOrder = Dictionary[SourceText, int32](ReferenceEqualityComparer.Instance)
            for var i = 0; i < compilation.SyntaxTrees.Length; i++ {
                let text = compilation.SyntaxTrees[i].Text
                if !treeOrder.ContainsKey(text) {
                    treeOrder[text] = i
                }
            }
            let items = [diagnostics.Length]Diagnostic
            diagnostics.CopyTo(items)
            Array.Sort(items, (a Diagnostic, b Diagnostic) -> CompareDiagnostics(a, b, treeOrder))
            return ImmutableArray.Create(items)
        }

        private func CompareDiagnostics(a Diagnostic, b Diagnostic, treeOrder Dictionary[SourceText, int32]) int32 {
            let aTree = GetTreeIndex(a, treeOrder)
            let bTree = GetTreeIndex(b, treeOrder)
            var cmp = aTree.CompareTo(bTree)
            if cmp != 0 {
                return cmp
            }
            cmp = StringComparer.Ordinal.Compare(a.Location.FileName, b.Location.FileName)
            if cmp != 0 {
                return cmp
            }
            cmp = a.Location.Span.Start.CompareTo(b.Location.Span.Start)
            if cmp != 0 {
                return cmp
            }
            cmp = a.Location.Span.Length.CompareTo(b.Location.Span.Length)
            if cmp != 0 {
                return cmp
            }
            cmp = StringComparer.Ordinal.Compare(a.Id, b.Id)
            if cmp != 0 {
                return cmp
            }
            cmp = cast[int32](a.Severity).CompareTo(cast[int32](b.Severity))
            if cmp != 0 {
                return cmp
            }
            return StringComparer.Ordinal.Compare(a.Message, b.Message)
        }

        private func GetTreeIndex(diagnostic Diagnostic, treeOrder Dictionary[SourceText, int32]) int32 {
            let text SourceText? = diagnostic.Location.Text
            if text != nil && treeOrder.TryGetValue(text, out var index) {
                return index
            }
            return int32.MaxValue
        }
    }
}
