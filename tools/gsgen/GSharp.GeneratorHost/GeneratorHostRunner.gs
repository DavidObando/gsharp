// <copyright file="GeneratorHostRunner.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost

import Compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.Diagnostics
import System
import System.Collections.Generic
import System.IO
import System.Linq
import GSharp.Core.CodeAnalysis.Compilation

/// ADR-0145 §B/§C facade: drives the full source-generator loop for a bound G#
/// (cref:Compilation) — project to a C# stub, run the generators, and
/// back-translate their output into G# `partial` parts.
shared class GeneratorHostRunner {
    /// Runs the supplied generator instances over the projection of
    /// [`gsCompilation`](paramref) and back-translates their output.
    /// @param gsCompilation The bound G# compilation to project and generate against.
    /// @param references The metadata references the C# stub/generated code binds against.
    /// @param generators The incremental generators to run.
    /// @param additionalTexts Non-source inputs forwarded to generators as (cref:AdditionalText) (issue
    /// #2223).
    /// @param optionsProvider The MSBuild-derived generator options, or `null` for none.
    /// @returns The aggregate host result.
    func Run(
        gsCompilation Compilation,
        references IReadOnlyList[MetadataReference],
        generators IReadOnlyList[IIncrementalGenerator],
        additionalTexts IReadOnlyList[AdditionalText]? = nil,
        optionsProvider AnalyzerConfigOptionsProvider? = nil
    ) GeneratorHostResult {
        ArgumentNullException.ThrowIfNull(gsCompilation, paramName: "gsCompilation")
        ArgumentNullException.ThrowIfNull(references, paramName: "references")
        ArgumentNullException.ThrowIfNull(generators, paramName: "generators")
        if generators.Count == 0 {
            return Empty(Array.Empty[GeneratorFailure]())
        }
        let renderer = ProjectStub(gsCompilation, references, out var stub, out var notes)
        let runResult = GeneratorRunner.Run(stub, references, generators, additionalTexts, optionsProvider)
        return Assemble(stub, runResult, references, renderer, notes)
    }

    /// Runs generators loaded from analyzer assembly paths over the projection
    /// of [`gsCompilation`](paramref) and back-translates their output.
    /// @param gsCompilation The bound G# compilation to project and generate against.
    /// @param references The metadata references the C# stub/generated code binds against.
    /// @param analyzerAssemblyPaths The analyzer/generator assembly paths.
    /// @param additionalTexts Non-source inputs forwarded to generators as (cref:AdditionalText) (issue
    /// #2223).
    /// @param optionsProvider The MSBuild-derived generator options, or `null` for none.
    /// @returns The aggregate host result.
    func RunFromAnalyzerPaths(
        gsCompilation Compilation,
        references IReadOnlyList[MetadataReference],
        analyzerAssemblyPaths IReadOnlyList[string],
        additionalTexts IReadOnlyList[AdditionalText]? = nil,
        optionsProvider AnalyzerConfigOptionsProvider? = nil
    ) GeneratorHostResult {
        ArgumentNullException.ThrowIfNull(gsCompilation, paramName: "gsCompilation")
        ArgumentNullException.ThrowIfNull(references, paramName: "references")
        using let discovery = GeneratorRunner.Discover(analyzerAssemblyPaths)
        return RunDiscovered(gsCompilation, references, discovery, additionalTexts, optionsProvider)
    }

    /// Projects and runs an already discovered request without loading analyzers twice.
    /// @param gsCompilation The compilation to project only when generators exist.
    /// @param references Metadata references for generation and translation.
    /// @param discovery Request-scoped generators and load diagnostics.
    /// @param additionalTexts Non-source generator inputs.
    /// @param optionsProvider Project and additional-file options.
    /// @returns Generated G# source and all diagnostics.
    func RunDiscovered(
        gsCompilation Compilation,
        references IReadOnlyList[MetadataReference],
        discovery GeneratorDiscovery,
        additionalTexts IReadOnlyList[AdditionalText]? = nil,
        optionsProvider AnalyzerConfigOptionsProvider? = nil
    ) GeneratorHostResult {
        ArgumentNullException.ThrowIfNull(gsCompilation, paramName: "gsCompilation")
        ArgumentNullException.ThrowIfNull(references, paramName: "references")
        ArgumentNullException.ThrowIfNull(discovery, paramName: "discovery")
        if discovery.Generators.Count == 0 {
            return Empty(discovery.Failures)
        }
        let renderer = ProjectStub(gsCompilation, references, out var stub, out var notes, discovery.RequiresWitnesses)
        let runResult = GeneratorRunner.RunDiscovered(stub, references, discovery, additionalTexts, optionsProvider)
        return Assemble(stub, runResult, references, renderer, notes)
    }

    /// Creates a no-generator result without parsing or binding a projection.
    /// @param failures Analyzer load failures which must still be reported.
    /// @returns An empty source result retaining the supplied failures.
    func Empty(failures IReadOnlyList[GeneratorFailure]) GeneratorHostResult -> GeneratorHostResult(
        Array.Empty[(HintName string, GSharpSource string)](),
        Array.Empty[Diagnostic](),
        failures,
        Array.Empty[string]()
    )

    /// Loads and parses G# source files in input order under the shared request work budget.
    /// @param paths Source file paths in original input order.
    /// @param workBudget Shared request concurrency and memory budget.
    /// @returns Parsed syntax trees in the exact order of [`paths`](paramref).
    func LoadSyntaxTrees(paths IReadOnlyList[string], workBudget CompilationWorkBudget) []GsSyntaxTree {
        ArgumentNullException.ThrowIfNull(paths, paramName: "paths")
        ArgumentNullException.ThrowIfNull(workBudget, paramName: "workBudget")
        let trees = [paths.Count]GsSyntaxTree
        if paths.Count == 0 {
            return trees
        }
        var largestSource int64 = 0
        var totalSourceBytes int64 = 0
        if workBudget.MaxWorkers > 1 {
            for var index = 0; index < paths.Count; index++ {
                let sourceBytes = FileInfo(paths[index]).Length
                largestSource = Math.Max(largestSource, sourceBytes)
                totalSourceBytes += sourceBytes
            }
        }
        workBudget.Run(
            paths.Count,
            (index int32) -> {
                trees[index] = GsSyntaxTree.Load(paths[index])
            },
            Math.Max(16777216, largestSource * 16),
            allowParallel: paths.Count >= 4 || totalSourceBytes >= 65536
        )
        CompilationMeasurements.Count("generator.parse.workers.active", workBudget.LastObservedWorkers)
        return trees
    }

    private func ProjectStub(
        gsCompilation Compilation,
        references IReadOnlyList[MetadataReference],
        out stub string,
        out notes IReadOnlyList[GeneratorHostDiagnostic],
        requiresWitnesses bool = true
    ) GsStubRenderer {
        using let phase = CompilationMeasurements.BeginPhase("generator.projection")
        CompilationMeasurements.Count("generator.witnesses.enabled", if requiresWitnesses { 1 } else { 0 })
        if !requiresWitnesses {
            notes = Array.Empty[GeneratorHostDiagnostic]()
            stub = GsToCSharpProjection.ProjectDeclarations(gsCompilation, out var declarations)
            return declarations
        }
        stub = GsToCSharpProjection.ProjectToCSharp(gsCompilation, references, out var renderer, out notes)
        return renderer
    }

    private func Assemble(
        stub string,
        runResult GeneratorRunResult,
        references IReadOnlyList[MetadataReference],
        renderer GsStubRenderer,
        notes IReadOnlyList[GeneratorHostDiagnostic]
    ) GeneratorHostResult {
        // ADR-0192 follow-on 2: the lone declaring parts the stub offered to
        // generators, whose headers the generated implementing parts copy; and
        // the data types, whose generated parts are `data` parts.
        let translated = GeneratedDocTranslator.Translate(
            stub,
            runResult.Documents,
            references,
            renderer.PartialDefinitions,
            renderer.DataTypes,
            runResult.InputStubTree,
            renderer.SemanticOnlyAbstractTypes
        )
        // Deterministic ordering: sort back-translated parts by hint name.
        let gsFiles = translated
            .OrderBy((t TranslatedGsDocument) -> t.HintName, StringComparer.Ordinal)
            .Select((t TranslatedGsDocument) -> (t.HintName, t.GSharpSource))
            .ToList()
        return GeneratorHostResult(
            gsFiles,
            runResult.GeneratorDiagnostics,
            runResult.Failures,
            renderer.Fallbacks,
            notes
                .Concat(
                    translated.SelectMany(
                        func(t TranslatedGsDocument) IEnumerable[GeneratorHostDiagnostic] {
                            return t.HostDiagnostics
                        }
                    )
                )
                .ToList()
        )
    }
}

/// The aggregate outcome of a (cref:GeneratorHostRunner) run (ADR-0145
/// §B/§C/§H): the back-translated G# parts, generator diagnostics, crash-
/// isolated failures, and the type-spelling fallbacks the stub projection hit.
class GeneratorHostResult {
    /// Initializes a new instance of the (cref:GeneratorHostResult) class.
    /// @param generatedGsFiles The back-translated G# parts (hint name + G# source).
    /// @param generatorDiagnostics The diagnostics reported by the generators.
    /// @param failures Crash-isolated generator/load failures.
    /// @param stubFallbacks The type-spelling fallbacks (GS9204) from the stub projection.
    /// @param hostDiagnostics Diagnostics the host itself reported (e.g. GS9208), or `null` for none.
    init(
        generatedGsFiles IReadOnlyList[(HintName string, GSharpSource string)],
        generatorDiagnostics IReadOnlyList[Diagnostic],
        failures IReadOnlyList[GeneratorFailure],
        stubFallbacks IReadOnlyList[string],
        hostDiagnostics IReadOnlyList[GeneratorHostDiagnostic]? = nil
    ) {
        GeneratedGsFiles = generatedGsFiles
        GeneratorDiagnostics = generatorDiagnostics
        Failures = failures
        StubFallbacks = stubFallbacks
        HostDiagnostics = hostDiagnostics ?? Array.Empty[GeneratorHostDiagnostic]()
    }

    /// Gets the back-translated G# parts (hint name + G# source).
    prop GeneratedGsFiles IReadOnlyList[(HintName string, GSharpSource string)] {
        get;
    }

    /// Gets the diagnostics reported by the generators.
    prop GeneratorDiagnostics IReadOnlyList[Diagnostic] {
        get;
    }

    /// Gets the crash-isolated generator/load failures.
    prop Failures IReadOnlyList[GeneratorFailure] {
        get;
    }

    /// Gets the type-spelling fallbacks (GS9204) from the stub projection.
    prop StubFallbacks IReadOnlyList[string] {
        get;
    }

    /// Gets the diagnostics the host itself reported (e.g. `GS9208`).
    prop HostDiagnostics IReadOnlyList[GeneratorHostDiagnostic] {
        get;
    }
}
