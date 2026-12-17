// <copyright file="Issue6277CompilationWithAnalyzersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Runtime.Loader
import System.Threading
import System.Threading.Tasks
import Xunit

/// Covers issue #6277: in-process analyzer execution via (cref:CompilationWithAnalyzers),
/// build-equivalent (cref:DiagnosticSeverityOptions), reusable (cref:AnalyzerAssemblyLoader)
/// load contexts, concurrency/determinism, and real `InternalAnalyzers` GSA0007 parity.
open class Issue6277CompilationWithAnalyzersTests {
    @Fact
    func InternalAnalyzers_PlantedGsa0007_ReportsErrorUnderTreatWarningsAsErrors() {
        let analyzerPath = LocateInternalAnalyzersAssembly()
        let tree = SyntaxTree.Parse(SourceText.From(PlantedGsa0007Source, "PlantedConsumer.gs"))
        using let compilation = Compilation(tree)
        // Compiler-only diagnostics miss repository analyzers like GSA0007.
        let compilerDiagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(compilerDiagnostics, (d Diagnostic) -> d.Id == "GSA0007")
        using let loader = AnalyzerAssemblyLoader()
        let options = CompilationWithAnalyzersOptions(
            severityOptions: DiagnosticSeverityOptions.Default.WithTreatWarningsAsErrors(true)
        )
        let withAnalyzers = CompilationWithAnalyzers.FromAnalyzerPaths(
            compilation,
            []string{analyzerPath},
            out _,
            options,
            loader
        )
        let analyzerDiagnostics = withAnalyzers.GetAnalyzerDiagnostics()
        let gsa0007 = Assert.Single(analyzerDiagnostics, (d Diagnostic) -> d.Id == "GSA0007")
        Assert.Equal(DiagnosticSeverity.Error, gsa0007.Severity)
        Assert.Contains("FromClrType", gsa0007.Message, StringComparison.Ordinal)
        let expectedStart = PlantedGsa0007Source.IndexOf("FromClrType(t)", StringComparison.Ordinal)
        Assert.True(expectedStart >= 0)
        Assert.Equal(expectedStart, gsa0007.Location.Span.Start)
        Assert.Equal("FromClrType(t)".Length, gsa0007.Location.Span.Length)
    }

    @Fact
    func RealSrcCoreCompilation_WithPlantedGsa0007_ReportsSameErrorAsBuild() {
        let repoRoot = LocateRepoRoot()
        let rspPath = LocateCoreResponseFile(repoRoot)
        let config = ProjectAnalyzerConfiguration.FromResponseFile(rspPath)
        Assert.NotEmpty(config.AnalyzerPaths)
        Assert.Contains(
            config.AnalyzerPaths,
            (p string) -> p.EndsWith("GSharp.InternalAnalyzers.dll", StringComparison.OrdinalIgnoreCase)
        )
        Assert.True(config.SeverityOptions.TreatWarningsAsErrors)
        let coreDir = Path.Combine(repoRoot, "src", "Core")
        let (referencePaths, defineSymbols, sourcePaths) = ParseCoreCompilationInputs(rspPath, coreDir)
        Assert.NotEmpty(referencePaths)
        Assert.NotEmpty(sourcePaths)
        let trees = ImmutableArray.CreateBuilder[SyntaxTree](sourcePaths.Count + 1)
        for sourcePath in sourcePaths {
            trees.Add(SyntaxTree.Load(sourcePath))
        }
        const plantedSource = `package GSharp.Core.CodeAnalysis.Symbols

import System

internal shared class Issue6277PlantedViolation {
    func BypassFunnel(t Type) TypeSymbol -> TypeSymbol.FromClrType(t)
}
`
        let plantedPath = Path.Combine(coreDir, "Issue6277PlantedViolation.gs")
        let plantedTree = SyntaxTree.Parse(SourceText.From(plantedSource, plantedPath))
        trees.Add(plantedTree)
        using let references = ReferenceResolver.WithReferences(referencePaths)
        using let compilation = Compilation(references, trees.ToImmutable().ToArray()){
            AssemblyName = "GSharp.Core",
            IsLibrary = true,
            PreprocessorSymbols = defineSymbols
        }
        let compilerDiagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(compilerDiagnostics, (d Diagnostic) -> d.Id == "GSA0007")
        using let loader = AnalyzerAssemblyLoader()
        let withAnalyzers = CompilationWithAnalyzers.FromProjectConfiguration(
            compilation,
            config,
            out _,
            loader: loader
        )
        let analyzerDiagnostics = withAnalyzers.GetAnalyzerDiagnostics()
        let gsa0007 = Assert.Single(analyzerDiagnostics, (d Diagnostic) -> d.Id == "GSA0007")
        Assert.Equal(DiagnosticSeverity.Error, gsa0007.Severity)
        Assert.Equal(plantedPath, gsa0007.Location.FileName)
        let expectedStart = plantedSource.IndexOf("FromClrType(t)", StringComparison.Ordinal)
        Assert.Equal(expectedStart, gsa0007.Location.Span.Start)
        Assert.Equal("FromClrType(t)".Length, gsa0007.Location.Span.Length)
        Assert.Contains("FromClrType", gsa0007.Message, StringComparison.Ordinal)
    }

    @Fact
    func SeverityOptions_EditorConfigChainAndBuildSwitches_MatchBuildSemantics() {
        let tempRoot = CreateTempDirectory("severity-parity")
        try {
            let parentDir = Path.Combine(tempRoot, "parent")
            let childDir = Path.Combine(parentDir, "child")
            let leafDir = Path.Combine(childDir, "leaf")
            Directory.CreateDirectory(leafDir)
            File.WriteAllText(Path.Combine(tempRoot, ".editorconfig"), `root = true
[*]
dotnet_diagnostic.RULE_ANCESTOR.severity = error
`)
            File.WriteAllText(Path.Combine(parentDir, ".editorconfig"), `root = true
[*.{cs,gs}]
dotnet_diagnostic.RULE_ERR.severity = error
dotnet_diagnostic.RULE_WARN.severity = warning
dotnet_diagnostic.RULE_INFO.severity = suggestion
dotnet_diagnostic.RULE_SILENT.severity = silent
dotnet_diagnostic.RULE_NONE.severity = none
dotnet_diagnostic.RULE_OVERRIDE.severity = error
[*.cs]
dotnet_diagnostic.RULE_CS_ONLY.severity = error
`)
            File.WriteAllText(Path.Combine(leafDir, ".editorconfig"), `[*.gs]
dotnet_diagnostic.RULE_OVERRIDE.severity = warning
`)
            let fromConfig = DiagnosticSeverityOptions.FromEditorConfig(leafDir)
            // parentDir has root = true, so tempRoot's RULE_ANCESTOR must not apply.
            Assert.False(fromConfig.SpecificDiagnosticOptions.ContainsKey("RULE_ANCESTOR"))
            // [*.cs] section must not apply to .gs files.
            Assert.False(fromConfig.SpecificDiagnosticOptions.ContainsKey("RULE_CS_ONLY"))
            // Nearer leaf .editorconfig overrides parentDir.
            Assert.Equal(ReportDiagnostic.Warn, fromConfig.SpecificDiagnosticOptions["RULE_OVERRIDE"])
            let makeDiag = (id string, defaultSeverity DiagnosticSeverity) -> Diagnostic(
                default(TextLocation),
                id,
                defaultSeverity,
                "msg-$id"
            )
            Assert.Equal(
                DiagnosticSeverity.Error,
                fromConfig.Apply(makeDiag("RULE_ERR", DiagnosticSeverity.Warning))?.Severity
            )
            Assert.Equal(
                DiagnosticSeverity.Warning,
                fromConfig.Apply(makeDiag("RULE_WARN", DiagnosticSeverity.Info))?.Severity
            )
            Assert.Equal(
                DiagnosticSeverity.Info,
                fromConfig.Apply(makeDiag("RULE_INFO", DiagnosticSeverity.Warning))?.Severity
            )
            // silent maps to Hidden: GetEffectiveSeverity returns Hidden, default Apply omits it like gsc.
            Assert.Equal(
                DiagnosticSeverity.Hidden,
                fromConfig.GetEffectiveSeverity(makeDiag("RULE_SILENT", DiagnosticSeverity.Warning))
            )
            Assert.Null(fromConfig.Apply(makeDiag("RULE_SILENT", DiagnosticSeverity.Warning)))
            Assert.Equal(
                DiagnosticSeverity.Hidden,
                fromConfig.WithIncludeHidden(true).Apply(makeDiag("RULE_SILENT", DiagnosticSeverity.Warning))?.Severity
            )
            // none suppresses completely even when IncludeHidden is true.
            Assert.Null(fromConfig.GetEffectiveSeverity(makeDiag("RULE_NONE", DiagnosticSeverity.Error)))
            Assert.Null(fromConfig.WithIncludeHidden(true).Apply(makeDiag("RULE_NONE", DiagnosticSeverity.Error)))
            // TreatWarningsAsErrors + NoWarn + WarningsAsErrors + WarningsNotAsErrors + advisory GS9100.
            let buildStyle = fromConfig
                .WithTreatWarningsAsErrors(true)
                .WithNoWarn([]string{"RULE_NOWARN"})
                .WithWarningsAsErrors([]string{"RULE_PROMOTED"})
                .WithWarningsNotAsErrors([]string{"RULE_KEPT_WARN", "RULE_PROMOTED"})
            Assert.Equal(
                DiagnosticSeverity.Error,
                buildStyle.Apply(makeDiag("RULE_WARN", DiagnosticSeverity.Warning))?.Severity
            )
            // suggestion stays Info under TreatWarningsAsErrors.
            Assert.Equal(
                DiagnosticSeverity.Info,
                buildStyle.Apply(makeDiag("RULE_INFO", DiagnosticSeverity.Warning))?.Severity
            )
            // NoWarn suppresses warning even under TreatWarningsAsErrors, but never suppresses an error.
            Assert.Null(buildStyle.Apply(makeDiag("RULE_NOWARN", DiagnosticSeverity.Warning)))
            Assert.Equal(
                DiagnosticSeverity.Error,
                buildStyle.Apply(makeDiag("RULE_NOWARN", DiagnosticSeverity.Error))?.Severity
            )
            // WarningsNotAsErrors keeps warning as Warning under global TreatWarningsAsErrors.
            Assert.Equal(
                DiagnosticSeverity.Warning,
                buildStyle.Apply(makeDiag("RULE_KEPT_WARN", DiagnosticSeverity.Warning))?.Severity
            )
            // Explicit WarningsAsErrors beats WarningsNotAsErrors, matching gsc.
            Assert.Equal(
                DiagnosticSeverity.Error,
                buildStyle.Apply(makeDiag("RULE_PROMOTED", DiagnosticSeverity.Warning))?.Severity
            )
            // GS9100 stays advisory under global TreatWarningsAsErrors unless explicitly promoted.
            Assert.Equal(
                DiagnosticSeverity.Warning,
                buildStyle.Apply(makeDiag("GS9100", DiagnosticSeverity.Warning))?.Severity
            )
            Assert.Equal(
                DiagnosticSeverity.Error,
                buildStyle
                    .WithWarningsAsErrors([]string{"GS9100"})
                    .Apply(makeDiag("GS9100", DiagnosticSeverity.Warning))
                    ?.Severity
            )
        } finally {
            TryDeleteDirectory(tempRoot)
        }
    }

    @Fact
    func CompilationWithAnalyzers_ExplicitOverride_EnablesDisabledByDefaultRule() {
        let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "simple.gs"))
        using let compilation = Compilation(tree)
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](DisabledByDefaultProbeAnalyzer())
        // Default configuration drops disabled-by-default rules.
        Assert.Empty(compilation.WithAnalyzers(analyzers).GetAnalyzerDiagnostics())
        // Explicit severity override enables it with the configured severity.
        let enabledOptions = CompilationWithAnalyzersOptions(
            severityOptions: DiagnosticSeverityOptions.Default.WithDiagnosticOption(
                "PROBE6277_OFF",
                ReportDiagnostic.Error
            )
        )
        let diagnostics = compilation.WithAnalyzers(analyzers, enabledOptions).GetAnalyzerDiagnostics()
        let reported = Assert.Single(diagnostics)
        Assert.Equal("PROBE6277_OFF", reported.Id)
        Assert.Equal(DiagnosticSeverity.Error, reported.Severity)
    }

    @Fact
    func AnalyzerAssemblyLoader_ReusesLoadContext_ReloadsOnChange_AndReleasesOnClearAndDispose() {
        let sourceDll = LocateInternalAnalyzersAssembly()
        let tempDir = CreateTempDirectory("loader-reuse")
        try {
            let copiedDll = Path.Combine(tempDir, "CopiedInternalAnalyzers.dll")
            File.Copy(sourceDll, copiedDll)
            using let loader = AnalyzerAssemblyLoader()
            let firstAssembly = loader.LoadAssembly(copiedDll)
            let secondAssembly = loader.LoadAssembly(copiedDll)
            Assert.Equal(1, loader.CachedAssemblyCount)
            Assert.Same(firstAssembly, secondAssembly)
            Assert.Same(
                AssemblyLoadContext.GetLoadContext(firstAssembly),
                AssemblyLoadContext.GetLoadContext(secondAssembly)
            )
            let firstAnalyzers = loader.LoadAnalyzers([]string{copiedDll}, out _)
            let secondAnalyzers = loader.LoadAnalyzers([]string{copiedDll}, out _)
            Assert.NotEmpty(firstAnalyzers)
            Assert.Equal(firstAnalyzers.Length, secondAnalyzers.Length)
            for var i = 0; i < firstAnalyzers.Length; i++ {
                // Reuses the same loaded Type from the cached ALC while isolating instances per load.
                Assert.Same(firstAnalyzers[i].GetType(), secondAnalyzers[i].GetType())
                Assert.NotSame(firstAnalyzers[i], secondAnalyzers[i])
            }
            // Simulate a rebuilt DLL at the same path (works on Windows too because bytes load via stream).
            File.Copy(sourceDll, copiedDll, overwrite: true)
            File.SetLastWriteTimeUtc(copiedDll, File.GetLastWriteTimeUtc(copiedDll).AddSeconds(5.0))
            let reloadedAssembly = loader.LoadAssembly(copiedDll)
            Assert.NotSame(firstAssembly, reloadedAssembly)
            Assert.NotSame(
                AssemblyLoadContext.GetLoadContext(firstAssembly),
                AssemblyLoadContext.GetLoadContext(reloadedAssembly)
            )
            // Clear unloads cached contexts while keeping the loader usable.
            loader.Clear()
            Assert.Equal(0, loader.CachedAssemblyCount)
            let afterClearAssembly = loader.LoadAssembly(copiedDll)
            Assert.Equal(1, loader.CachedAssemblyCount)
            Assert.NotSame(reloadedAssembly, afterClearAssembly)
            // Dispose unloads cached contexts and rejects further calls.
            loader.Dispose()
            Assert.Equal(0, loader.CachedAssemblyCount)
            Assert.Throws[ObjectDisposedException](
                func () object? {
                    return loader.LoadAssembly(copiedDll)
                }
            )
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func CompilationWithAnalyzers_ConcurrentCalls_ReturnIdenticalDeterministicDiagnostics() {
        let treeA = SyntaxTree.Parse(SourceText.From(MultiCallSourceA, "a.gs"))
        let treeB = SyntaxTree.Parse(SourceText.From(MultiCallSourceB, "b.gs"))
        using let compilation = Compilation(treeA, treeB)
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](
            CallProbeAnalyzer(),
            FunctionSymbolProbeAnalyzer()
        )
        let options = CompilationWithAnalyzersOptions(
            severityOptions: DiagnosticSeverityOptions.Default.WithTreatWarningsAsErrors(true)
        )
        let sharedInstance = compilation.WithAnalyzers(analyzers, options)
        let serial = sharedInstance.GetAllDiagnostics()
        Assert.NotEmpty(serial)
        Assert.All(serial, (d Diagnostic) -> Assert.Equal(DiagnosticSeverity.Error, d.Severity))
        Assert.Equal("a.gs", serial[0].Location.FileName)
        Assert.Equal("b.gs", serial[serial.Length - 1].Location.FileName)
        let expectedKeys = DiagnosticKeys(serial)
        const threadCount = 8
        let barrier = Barrier(threadCount)
        let tasks = [threadCount]Task[[]string]
        for var i = 0; i < threadCount; i++ {
            let index = i
            tasks[i] = Task.Run(
                func ()[]string {
                    barrier.SignalAndWait()
                    // Half share one CompilationWithAnalyzers; half create independent instances on one Compilation.
                    let instance = if index % 2 == 0 {
                        sharedInstance
                    } else {
                        compilation.WithAnalyzers(analyzers, options)
                    }
                    return DiagnosticKeys(instance.GetAllDiagnostics())
                }
            )
        }
        for task in tasks {
            let actualKeys = task.GetAwaiter().GetResult()
            Assert.Equal(expectedKeys, actualKeys)
        }
    }

    @Fact
    func GetAllDiagnostics_CombinesCompilerAndAnalyzerDiagnostics_AndHonorsCancellationAndDispose() {
        const sourceWithCompilerWarning = `package App
func Warn(s string) string {
    return Helper(s!!)
}

func Helper(s string) string -> s
`
        let tree = SyntaxTree.Parse(SourceText.From(sourceWithCompilerWarning, "warn.gs"))
        let compilation = Compilation(tree)
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](CallProbeAnalyzer())
        let options = CompilationWithAnalyzersOptions(
            severityOptions: DiagnosticSeverityOptions.Default.WithTreatWarningsAsErrors(true)
        )
        let withAnalyzers = compilation.WithAnalyzers(analyzers, options)
        // Pre-cancelled call throws without poisoning subsequent calls.
        using let cts = CancellationTokenSource()
        cts.Cancel()
        Assert.ThrowsAny[OperationCanceledException](
            func () object? {
                return withAnalyzers.GetAnalyzerDiagnostics(cts.Token)
            }
        )
        let analyzerOnly = withAnalyzers.GetAnalyzerDiagnostics()
        let analyzerDiag = Assert.Single(analyzerOnly)
        Assert.Equal("PROBE6277_CALL", analyzerDiag.Id)
        Assert.Equal(DiagnosticSeverity.Error, analyzerDiag.Severity)
        let all = withAnalyzers.GetAllDiagnostics()
        Assert.Contains(all, (d Diagnostic) -> d.Id == "PROBE6277_CALL" && d.Severity == DiagnosticSeverity.Error)
        // Compiler diagnostic (unused local warning) is also present and promoted to Error.
        let compilerOnly = compilation.GetDiagnostics()
        Assert.NotEmpty(compilerOnly)
        for cd in compilerOnly {
            Assert.Contains(all, (d Diagnostic) -> d.Id == cd.Id && d.Severity == DiagnosticSeverity.Error)
        }
        // Disposed compilation rejects further queries.
        compilation.Dispose()
        Assert.Throws[ObjectDisposedException](
            func () object? {
                return withAnalyzers.GetAnalyzerDiagnostics()
            }
        )
        Assert.Throws[ObjectDisposedException](
            func () object? {
                return withAnalyzers.GetAllDiagnostics()
            }
        )
    }

    @Fact
    func ConcurrentIndependentWrappers_WithSharedStatefulAnalyzer_DoNotRaceOrMixDiagnostics() {
        let treeA = SyntaxTree.Parse(SourceText.From(SimpleSource, "alpha.gs"))
        let treeB = SyntaxTree.Parse(SourceText.From(SimpleSource, "beta.gs"))
        using let compA = Compilation(treeA)
        using let compB = Compilation(treeB)
        let sharedStateful = StatefulTreeRecordingAnalyzer()
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](sharedStateful)
        const threadCount = 8
        const iterations = 16
        let barrier = Barrier(threadCount)
        let tasks = [threadCount]Task
        for var i = 0; i < threadCount; i++ {
            let isAlpha = i % 2 == 0
            tasks[i] = Task.Run(
                func () {
                    barrier.SignalAndWait()
                    for var iter = 0; iter < iterations; iter++ {
                        let target = if isAlpha {
                            compA
                        } else {
                            compB
                        }
                        let expectedFile = if isAlpha {
                            "alpha.gs"
                        } else {
                            "beta.gs"
                        }
                        let diagnostics = target.WithAnalyzers(analyzers).GetAnalyzerDiagnostics()
                        let diag = Assert.Single(diagnostics)
                        Assert.Equal("PROBE6277_STATE", diag.Id)
                        Assert.Equal("Observed:$expectedFile", diag.Message)
                    }
                }
            )
        }
        Task.WaitAll(tasks)
    }

    @Fact
    func AnalyzerAssemblyLoader_ThrowingProviderOrAnalyzerCtor_DoesNotDisableOtherRole() {
        let tempDir = CreateTempDirectory("role-isolation")
        try {
            let workingAnalyzerBadProviderDll = Path.Combine(tempDir, "WorkingAnalyzerBadProvider.dll")
            EmitTestPluginAssembly(workingAnalyzerBadProviderDll, `package PluginA
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.CodeFixes
import System
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class WorkingPluginAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) { }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("PLUG01", "t", "m", "c", DiagnosticSeverity.Warning, true)
    }
}

@GSharpCodeFixProvider
class ThrowingPluginProvider : GSharpCodeFixProvider {
    init() {
        throw InvalidOperationException("broken provider constructor")
    }
    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("PLUG01")
    override func RegisterCodeFixes(context CodeFixContext) { }
}
`)
            let badAnalyzerWorkingProviderDll = Path.Combine(tempDir, "BadAnalyzerWorkingProvider.dll")
            EmitTestPluginAssembly(badAnalyzerWorkingProviderDll, `package PluginB
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.CodeFixes
import System
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class ThrowingPluginAnalyzer : GSharpDiagnosticAnalyzer {
    init() {
        throw InvalidOperationException("broken analyzer constructor")
    }
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) { }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("PLUG02", "t", "m", "c", DiagnosticSeverity.Warning, true)
    }
}

@GSharpCodeFixProvider
class WorkingPluginProvider : GSharpCodeFixProvider {
    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("PLUG02")
    override func RegisterCodeFixes(context CodeFixContext) { }
}
`)
            using let loader = AnalyzerAssemblyLoader()
            let analyzers = loader.LoadAnalyzers([]string{workingAnalyzerBadProviderDll}, out var analyzerDiags)
            Assert.Empty(analyzerDiags)
            let loadedAnalyzer = Assert.Single(analyzers)
            Assert.Equal("PluginA.WorkingPluginAnalyzer", loadedAnalyzer.GetType().FullName)
            Assert.Equal(1, loader.CachedAssemblyCount)
            let providersFromA = loader.LoadCodeFixProviders(
                []string{workingAnalyzerBadProviderDll},
                out var providerADiags
            )
            Assert.Empty(providersFromA)
            Assert.Contains(providerADiags, (d Diagnostic) -> d.Id == "GS9301")

            let providers = loader.LoadCodeFixProviders([]string{badAnalyzerWorkingProviderDll}, out var providerDiags)
            Assert.Empty(providerDiags)
            let loadedProvider = Assert.Single(providers)
            Assert.Equal("PluginB.WorkingPluginProvider", loadedProvider.GetType().FullName)
            let analyzersFromB = loader.LoadAnalyzers([]string{badAnalyzerWorkingProviderDll}, out var analyzerBDiags)
            Assert.Empty(analyzersFromB)
            Assert.Contains(analyzerBDiags, (d Diagnostic) -> d.Id == "GS9301")
            // A throwing analyzer constructor does not discard the cached assembly for code-fix loading.
            let providersAgain = loader.LoadCodeFixProviders(
                []string{badAnalyzerWorkingProviderDll},
                out var providerAgainDiags
            )
            Assert.Empty(providerAgainDiags)
            Assert.Single(providersAgain)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func CompilationWithAnalyzers_CancellationInsideFinalCallback_ThrowsAndDoesNotCachePartialDiagnostics() {
        let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "cancel.gs"))
        using let compilation = Compilation(tree)
        using let cts = CancellationTokenSource()
        let analyzer = CancelInFinalCallbackAnalyzer(cts)
        let withAnalyzers = compilation.WithAnalyzers(ImmutableArray.Create[GSharpDiagnosticAnalyzer](analyzer))
        Assert.ThrowsAny[OperationCanceledException](
            func () object? {
                return withAnalyzers.GetAnalyzerDiagnostics(cts.Token)
            }
        )
        // A later uncancelled call must not observe an empty cached result from the cancelled run.
        let full = withAnalyzers.GetAnalyzerDiagnostics(default(CancellationToken))
        let reported = Assert.Single(full)
        Assert.Equal("PROBE6277_FINAL", reported.Id)
    }

    @Fact
    func ProjectAnalyzerConfiguration_FromResponseFile_ResolvesRelativeAnalyzerAgainstWorkingDirectory() {
        let tempDir = CreateTempDirectory("rsp-workingdir")
        try {
            let projectDir = Path.Combine(tempDir, "App")
            let analyzerDir = Path.Combine(projectDir, "analyzers")
            let rspDir = Path.Combine(projectDir, "obj", "Debug")
            Directory.CreateDirectory(analyzerDir)
            Directory.CreateDirectory(rspDir)
            let expectedDll = Path.Combine(analyzerDir, "Rules.dll")
            File.WriteAllBytes(expectedDll, Array.Empty[uint8]())
            let rspPath = Path.Combine(rspDir, "App.rsp")
            File.WriteAllLines(rspPath, []string{"/gsanalyzer:analyzers/Rules.dll", "/warnaserror"})
            let config = ProjectAnalyzerConfiguration.FromResponseFile(rspPath, projectDir)
            let resolved = Assert.Single(config.AnalyzerPaths)
            Assert.Equal(Path.GetFullPath(expectedDll), resolved)
            Assert.True(File.Exists(resolved))
            Assert.True(config.SeverityOptions.TreatWarningsAsErrors)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func SeverityOptions_EditorConfigIgnoresDefaultHiddenInfo_MatchingSdkReader_WhileCliAcceptsAliases() {
        let tempDir = CreateTempDirectory("editorconfig-sdk-parity")
        try {
            let childDir = Path.Combine(tempDir, "sub")
            Directory.CreateDirectory(childDir)
            File.WriteAllText(Path.Combine(tempDir, ".editorconfig"), `root = true
[*.gs]
dotnet_diagnostic.RULE_DEFAULT.severity = error
`)
            File.WriteAllText(Path.Combine(childDir, ".editorconfig"), `[*.gs]
dotnet_diagnostic.RULE_DEFAULT.severity = default
dotnet_diagnostic.RULE_HIDDEN.severity = hidden
dotnet_diagnostic.RULE_INFO.severity = info
dotnet_diagnostic.RULE_SILENT.severity = silent
dotnet_diagnostic.RULE_SUGGESTION.severity = suggestion
`)
            let fromEditorConfig = DiagnosticSeverityOptions.FromEditorConfig(childDir)
            // Matches EditorConfigSeverityReader: `default`, `hidden`, and `info` are ignored in .editorconfig.
            Assert.Equal(ReportDiagnostic.Error, fromEditorConfig.SpecificDiagnosticOptions["RULE_DEFAULT"])
            Assert.False(fromEditorConfig.SpecificDiagnosticOptions.ContainsKey("RULE_HIDDEN"))
            Assert.False(fromEditorConfig.SpecificDiagnosticOptions.ContainsKey("RULE_INFO"))
            Assert.Equal(ReportDiagnostic.Hidden, fromEditorConfig.SpecificDiagnosticOptions["RULE_SILENT"])
            Assert.Equal(ReportDiagnostic.Info, fromEditorConfig.SpecificDiagnosticOptions["RULE_SUGGESTION"])
            // Command-line /gsdiag: still accepts both CLI names (hidden, info) and aliases (silent, suggestion).
            let fromCli = DiagnosticSeverityOptions.FromCommandLineArguments(
                []string{"/gsdiag:RULE_HIDDEN=hidden;RULE_INFO=info;RULE_SILENT=silent;RULE_SUGGESTION=suggestion"}
            )
            Assert.Equal(ReportDiagnostic.Hidden, fromCli.SpecificDiagnosticOptions["RULE_HIDDEN"])
            Assert.Equal(ReportDiagnostic.Info, fromCli.SpecificDiagnosticOptions["RULE_INFO"])
            Assert.Equal(ReportDiagnostic.Hidden, fromCli.SpecificDiagnosticOptions["RULE_SILENT"])
            Assert.Equal(ReportDiagnostic.Info, fromCli.SpecificDiagnosticOptions["RULE_SUGGESTION"])
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func CompilationWithAnalyzers_PreprocessorSymbolsChange_InvalidatesAnalyzerAndAllDiagnosticCaches() {
        const conditionalSource = `package App
func Run() {
    @If(@defined("ENABLE_BAD")) {
        Helper()
        MissingSymbol()
    }
}

func Helper() { }
`
        let tree = SyntaxTree.Parse(SourceText.From(conditionalSource, "conditional.gs"))
        using let compilation = Compilation(tree){IsLibrary = true}
        let withAnalyzers = compilation.WithAnalyzers(
            ImmutableArray.Create[GSharpDiagnosticAnalyzer](CallProbeAnalyzer())
        )
        // Before enabling ENABLE_BAD, both analyzer and combined caches observe clean code.
        Assert.Empty(withAnalyzers.GetAnalyzerDiagnostics())
        Assert.Empty(withAnalyzers.GetAllDiagnostics())
        // Mutating PreprocessorSymbols advances BindingGeneration and must invalidate both caches.
        compilation.PreprocessorSymbols = ImmutableHashSet.Create("ENABLE_BAD")
        let updatedAnalyzer = withAnalyzers.GetAnalyzerDiagnostics()
        Assert.Contains(updatedAnalyzer, (d Diagnostic) -> d.Id == "PROBE6277_CALL")
        let updatedAll = withAnalyzers.GetAllDiagnostics()
        Assert.Contains(updatedAll, (d Diagnostic) -> d.Id == "PROBE6277_CALL")
        Assert.Contains(updatedAll, (d Diagnostic) -> d.Id == "GS0130")
    }

    @Fact
    func GSharpAnalyzerDriver_ConcurrentAreBodyLocalAndRun_SerializeSharedStatefulAnalyzer() {
        let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "bodylocal.gs"))
        using let compilation = Compilation(tree)
        let sharedAnalyzer = InitResettingStatefulAnalyzer()
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](sharedAnalyzer)
        using let done = ManualResetEventSlim(false)
        let probeTask = Task.Run(
            func () {
                while !done.IsSet {
                    let _ = GSharpAnalyzerDriver.AreBodyLocal(analyzers, compilation)
                }
            }
        )
        try {
            for var i = 0; i < 40; i++ {
                let produced = GSharpAnalyzerDriver.Run(compilation, analyzers)
                let diag = Assert.Single(produced)
                Assert.Equal("PROBE6277_INIT", diag.Id)
                Assert.Equal("OK", diag.Message)
            }
        } finally {
            done.Set()
            probeTask.GetAwaiter().GetResult()
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_PrivateDependencyRebuiltBesideAnalyzer_ReloadsUpdatedDependency() {
        let tempDir = CreateTempDirectory("private-dep-reload")
        try {
            let helperDll = Path.Combine(tempDir, "Helper6277.dll")
            let analyzerDll = Path.Combine(tempDir, "Analyzer6277.dll")
            EmitTestPluginAssembly(helperDll, `package Helper6277
shared class Tag {
    func Value() string -> "v1"
}
`)
            EmitTestPluginAssembly(analyzerDll, `package Analyzer6277
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import Helper6277
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class DepUsingAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) {
        context.RegisterCompilationAction(
            (ctx CompilationAnalysisContext) -> ctx.ReportDiagnostic(
                Diagnostic.Create(Rule, default(GSharp.Core.CodeAnalysis.Text.TextLocation), Tag.Value())
            )
        )
    }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("DEP6277", "t", "{0}", "c", DiagnosticSeverity.Warning, true)
    }
}
`, extraReferences: []string{helperDll})
            let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "dep.gs"))
            using let compilation = Compilation(tree)
            using let loader = AnalyzerAssemblyLoader()
            let first = CompilationWithAnalyzers.FromAnalyzerPaths(
                compilation,
                []string{analyzerDll},
                out var firstHostDiags,
                loader: loader
            )
            Assert.Empty(firstHostDiags)
            let firstDiag = Assert.Single(first.GetAnalyzerDiagnostics())
            Assert.Equal("v1", firstDiag.Message)
            // Rebuild ONLY the private helper dependency while leaving Analyzer6277.dll untouched.
            EmitTestPluginAssembly(helperDll, `package Helper6277
shared class Tag {
    func Value() string -> "v2-updated"
}
`)
            File.SetLastWriteTimeUtc(helperDll, File.GetLastWriteTimeUtc(helperDll).AddSeconds(5.0))
            let second = CompilationWithAnalyzers.FromAnalyzerPaths(
                compilation,
                []string{analyzerDll},
                out var secondHostDiags,
                loader: loader
            )
            Assert.Empty(secondHostDiags)
            let secondDiag = Assert.Single(second.GetAnalyzerDiagnostics())
            Assert.Equal("v2-updated", secondDiag.Message)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_PathComparer_PreservesCaseSensitivityOnNonWindows() {
        let expected = if OperatingSystem.IsWindows() {
            StringComparer.OrdinalIgnoreCase
        } else {
            StringComparer.Ordinal
        }
        Assert.Same(expected, AnalyzerAssemblyLoader.PathComparer)
        if !OperatingSystem.IsWindows() {
            Assert.False(AnalyzerAssemblyLoader.PathComparer.Equals("/analyzers/Rules.dll", "/analyzers/rules.dll"))
        }
    }

    @Fact
    func CompilationWithAnalyzers_CancelledWaiterOnSharedSlowAnalyzer_ThrowsPromptlyAndReleasesLocks() {
        let tree1 = SyntaxTree.Parse(SourceText.From(SimpleSource, "slow1.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(SimpleSource, "slow2.gs"))
        let tree3 = SyntaxTree.Parse(SourceText.From(SimpleSource, "fast3.gs"))
        using let comp1 = Compilation(tree1)
        using let comp2 = Compilation(tree2)
        using let comp3 = Compilation(tree3)
        using let started = ManualResetEventSlim(false)
        using let releaseGate = ManualResetEventSlim(false)
        let fastAnalyzer = CallProbeAnalyzer()
        let slowAnalyzer = BlockingProbeAnalyzer(started, releaseGate)
        let slowTask = Task.Run(
            func () ImmutableArray[Diagnostic] {
                return comp1.WithAnalyzers(ImmutableArray.Create[GSharpDiagnosticAnalyzer](slowAnalyzer))
                    .GetAnalyzerDiagnostics()
            }
        )
        try {
            Assert.True(started.Wait(TimeSpan.FromSeconds(5.0)), "Slow analyzer did not enter callback.")
            using let cts = CancellationTokenSource()
            let waiterTask = Task.Run(
                func () ImmutableArray[Diagnostic] {
                    return comp2.WithAnalyzers(
                        ImmutableArray.Create[GSharpDiagnosticAnalyzer](fastAnalyzer, slowAnalyzer)
                    )
                        .GetAnalyzerDiagnostics(cts.Token)
                }
            )
            Thread.Sleep(50)
            cts.Cancel()
            // Waiter must abort promptly without waiting for slowTask's releaseGate.
            let waiterCompleted = Task
                .WhenAny(waiterTask, Task.Delay(TimeSpan.FromSeconds(3.0)))
                .GetAwaiter()
                .GetResult()
            Assert.True(
                object.ReferenceEquals(waiterTask, waiterCompleted),
                "Cancelled waiter stayed blocked on shared analyzer lock."
            )
            Assert.ThrowsAny[OperationCanceledException](
                func () object? {
                    return waiterTask.GetAwaiter().GetResult()
                }
            )
            // fastAnalyzer's lock must have been released when acquiring slowAnalyzer's lock was cancelled.
            let fastTask = Task.Run(
                func () ImmutableArray[Diagnostic] {
                    return comp3.WithAnalyzers(ImmutableArray.Create[GSharpDiagnosticAnalyzer](fastAnalyzer))
                        .GetAnalyzerDiagnostics()
                }
            )
            let fastCompleted = Task.WhenAny(fastTask, Task.Delay(TimeSpan.FromSeconds(3.0))).GetAwaiter().GetResult()
            Assert.True(
                object.ReferenceEquals(fastTask, fastCompleted),
                "Already-acquired lock for fastAnalyzer was not released on cancellation."
            )
            Assert.Single(fastTask.GetAwaiter().GetResult())
        } finally {
            releaseGate.Set()
            let _ = slowTask.GetAwaiter().GetResult()
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_LoadUnmanagedDll_ResolvesAdjacentNativeLibrariesAndPlatformVariants() {
        let tempDir = CreateTempDirectory("unmanaged-probe")
        try {
            let winDir = Path.Combine(tempDir, "win")
            let macDir = Path.Combine(tempDir, "mac")
            let linuxDir = Path.Combine(tempDir, "linux")
            Directory.CreateDirectory(winDir)
            Directory.CreateDirectory(macDir)
            Directory.CreateDirectory(linuxDir)
            let winLib = Path.Combine(winDir, "native6277.dll")
            let macLib = Path.Combine(macDir, "libnative6277.dylib")
            let linuxLib = Path.Combine(linuxDir, "libnative6277.so")
            File.WriteAllBytes(winLib, []uint8{0, 1, 2, 3})
            File.WriteAllBytes(macLib, []uint8{0, 1, 2, 3})
            File.WriteAllBytes(linuxLib, []uint8{0, 1, 2, 3})
            Assert.Equal(
                Path.GetFullPath(winLib),
                AnalyzerAssemblyLoader.ResolveAdjacentUnmanagedLibraryPath(
                    winDir,
                    "native6277",
                    isWindows: true,
                    isMacOS: false
                )
            )
            Assert.Equal(
                Path.GetFullPath(macLib),
                AnalyzerAssemblyLoader.ResolveAdjacentUnmanagedLibraryPath(
                    macDir,
                    "native6277",
                    isWindows: false,
                    isMacOS: true
                )
            )
            Assert.Equal(
                Path.GetFullPath(macLib),
                AnalyzerAssemblyLoader.ResolveAdjacentUnmanagedLibraryPath(
                    macDir,
                    "native6277.dylib",
                    isWindows: false,
                    isMacOS: true
                )
            )
            Assert.Equal(
                Path.GetFullPath(linuxLib),
                AnalyzerAssemblyLoader.ResolveAdjacentUnmanagedLibraryPath(
                    linuxDir,
                    "native6277",
                    isWindows: false,
                    isMacOS: false
                )
            )
            Assert.Equal(
                Path.GetFullPath(linuxLib),
                AnalyzerAssemblyLoader.ResolveAdjacentUnmanagedLibraryPath(
                    linuxDir,
                    "native6277.so",
                    isWindows: false,
                    isMacOS: false
                )
            )
            // Verify the real stream-loaded AnalyzerLoadContext overrides LoadUnmanagedDll and probes beside the analyzer.
            let pluginDir = Path.Combine(tempDir, "plugin")
            Directory.CreateDirectory(pluginDir)
            let copiedAnalyzer = Path.Combine(pluginDir, "CopiedInternalAnalyzers.dll")
            File.Copy(LocateInternalAnalyzersAssembly(), copiedAnalyzer)
            let hostNativeFileName = if OperatingSystem.IsWindows() {
                "probe_native_6277.dll"
            } else if OperatingSystem.IsMacOS() {
                "libprobe_native_6277.dylib"
            } else {
                "libprobe_native_6277.so"
            }
            let adjacentNativePath = Path.Combine(pluginDir, hostNativeFileName)
            File.WriteAllBytes(adjacentNativePath, []uint8{0, 1, 2, 3})
            using let loader = AnalyzerAssemblyLoader()
            let loadedAssembly = loader.LoadAssembly(copiedAnalyzer)
            let alc = AssemblyLoadContext.GetLoadContext(loadedAssembly)!!
            let loadUnmanaged = typeof(AssemblyLoadContext).GetMethod(
                "LoadUnmanagedDll",
                System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic
            )!!
            // Calling LoadUnmanagedDll must locate the adjacent file and pass it to LoadUnmanagedDllFromPath
            // (which rejects the dummy bytes with BadImageFormatException/DllNotFoundException rather than
            // returning IntPtr.Zero like the unoverridden base AssemblyLoadContext).
            let tie = Assert.Throws[System.Reflection.TargetInvocationException](
                func () object? {
                    return loadUnmanaged.Invoke(alc, []object? {"probe_native_6277"})
                }
            )
            Assert.True(
                tie.InnerException is BadImageFormatException || tie.InnerException is DllNotFoundException,
                "Expected native loader error for dummy adjacent library, got: ${tie.InnerException}"
            )
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func CompilationWithAnalyzers_CancelledWhileWaitingForInFlightBind_ThrowsPromptlyAndReleasesAnalyzerLock() {
        let tree1 = SyntaxTree.Parse(SourceText.From(SimpleSource, "inflight1.gs"))
        let tree2 = SyntaxTree.Parse(SourceText.From(SimpleSource, "inflight2.gs"))
        using let comp1 = Compilation(tree1)
        using let comp2 = Compilation(tree2)
        let sharedAnalyzer = CallProbeAnalyzer()
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](sharedAnalyzer)
        // Hold comp1's buildGate to simulate another thread binding comp1.
        let buildGateField = typeof(Compilation).GetField(
            "buildGate",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic
        )!!
        let buildGate = cast[SemaphoreSlim](buildGateField.GetValue(comp1)!!)
        buildGate.Wait()
        try {
            using let cts = CancellationTokenSource()
            let blockedTask = Task.Run(
                func () ImmutableArray[Diagnostic] {
                    return comp1.WithAnalyzers(analyzers).GetAnalyzerDiagnostics(cts.Token)
                }
            )
            Thread.Sleep(50)
            cts.Cancel()
            let completed = Task.WhenAny(blockedTask, Task.Delay(TimeSpan.FromSeconds(3.0))).GetAwaiter().GetResult()
            Assert.True(
                object.ReferenceEquals(blockedTask, completed),
                "Analyzer run stayed blocked waiting for comp1's buildGate after cancellation."
            )
            Assert.ThrowsAny[OperationCanceledException](
                func () object? {
                    return blockedTask.GetAwaiter().GetResult()
                }
            )
            // Releasing sharedAnalyzer's lock on cancellation lets comp2 run immediately while comp1 is still blocked.
            let otherTask = Task.Run(
                func () ImmutableArray[Diagnostic] {
                    return comp2.WithAnalyzers(analyzers).GetAnalyzerDiagnostics()
                }
            )
            let otherCompleted = Task.WhenAny(otherTask, Task.Delay(TimeSpan.FromSeconds(3.0))).GetAwaiter().GetResult()
            Assert.True(
                object.ReferenceEquals(otherTask, otherCompleted),
                "Shared analyzer lock was not released when wait on compilation bind was cancelled."
            )
            Assert.Single(otherTask.GetAwaiter().GetResult())
        } finally {
            buildGate.Release()
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_SameLengthSameTimestampOverwrite_ReloadsAndUnloadsOldContext() {
        let tempDir = CreateTempDirectory("same-len-same-mtime")
        try {
            let analyzerDll = Path.Combine(tempDir, "SameStamp5138.dll")
            let v1Dll = Path.Combine(tempDir, "v1.dll")
            let v2Dll = Path.Combine(tempDir, "v2.dll")
            let template = (tag string) -> `package SameStamp5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class TagAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) {
        context.RegisterCompilationAction(
            (ctx CompilationAnalysisContext) -> ctx.ReportDiagnostic(
                Diagnostic.Create(Rule, default(GSharp.Core.CodeAnalysis.Text.TextLocation), "__TAG__")
            )
        )
    }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("TAG5138", "t", "{0}", "c", DiagnosticSeverity.Warning, true)
    }
}
`.Replace("__TAG__", tag)
            EmitTestPluginAssembly(v1Dll, template("v1"))
            EmitTestPluginAssembly(v2Dll, template("v2"))
            let v1Bytes = File.ReadAllBytes(v1Dll)
            let v2Bytes = File.ReadAllBytes(v2Dll)
            Assert.Equal(v1Bytes.Length, v2Bytes.Length)
            let fixedTime = DateTime.UtcNow.AddSeconds(-10.0)
            File.WriteAllBytes(analyzerDll, v1Bytes)
            File.SetLastWriteTimeUtc(analyzerDll, fixedTime)
            using let loader = AnalyzerAssemblyLoader()
            let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "stamp.gs"))
            using let compilation = Compilation(tree)
            let firstDiag = RunSingleAnalyzerDiagnostic(loader, compilation, analyzerDll)
            Assert.Equal("v1", firstDiag)
            // Overwrite with identical byte length and restore identical mtime.
            File.WriteAllBytes(analyzerDll, v2Bytes)
            File.SetLastWriteTimeUtc(analyzerDll, fixedTime)
            let secondDiag = RunSingleAnalyzerDiagnostic(loader, compilation, analyzerDll)
            Assert.Equal("v2", secondDiag)
            // The evicted v1 load context must finish unloading cleanly.
            for var i = 0; i < 6 && !loader.AllEvictedContextsUnloaded(); i++ {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }
            Assert.True(loader.AllEvictedContextsUnloaded())
            Assert.Equal(0, loader.PendingUnloadCount)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_PinnedEvictedContext_ReportsNotUnloadedUntilPinReleased() {
        let tempDir = CreateTempDirectory("pinned-unload")
        try {
            let analyzerDll = Path.Combine(tempDir, "Pinned5138.dll")
            File.Copy(LocateInternalAnalyzersAssembly(), analyzerDll)
            using let loader = AnalyzerAssemblyLoader()
            PinAndEvictContext(loader, analyzerDll)
            // After PinAndEvictContext returns, the external reference is gone and the evicted context unloads.
            for var i = 0; i < 6 && !loader.AllEvictedContextsUnloaded(); i++ {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }
            Assert.True(loader.AllEvictedContextsUnloaded())
            Assert.Equal(0, loader.PendingUnloadCount)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_BoundedCache_EvictsLeastRecentlyUsed() {
        let tempDir = CreateTempDirectory("bounded-cache")
        try {
            let sourceDll = Path.Combine(tempDir, "Seed5138.dll")
            EmitTestPluginAssembly(sourceDll, `package Seed5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class EmptyAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[DiagnosticDescriptor].Empty
    override func Initialize(context AnalysisContext) { }
}
`)
            let total = AnalyzerAssemblyLoader.MaxCachedAssemblies + 1
            let paths = [total]string
            for var i = 0; i < total; i++ {
                let copy = Path.Combine(tempDir, "Analyzer_${i}.dll")
                File.Copy(sourceDll, copy)
                paths[i] = copy
            }
            using let loader = AnalyzerAssemblyLoader()
            let first = loader.LoadAssembly(paths[0])
            let second = loader.LoadAssembly(paths[1])
            // Touch paths[0] again so paths[1] becomes the least-recently-used entry.
            Assert.Same(first, loader.LoadAssembly(paths[0]))
            for var i = 2; i < total; i++ {
                let _ = loader.LoadAssembly(paths[i])
            }
            Assert.Equal(AnalyzerAssemblyLoader.MaxCachedAssemblies, loader.CachedAssemblyCount)
            // paths[0] was touched after paths[1], so paths[1] was evicted first while paths[0] stays cached.
            Assert.Same(first, loader.LoadAssembly(paths[0]))
            Assert.NotSame(second, loader.LoadAssembly(paths[1]))
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_ExceedingCacheCapacityInSingleLoad_DefersUnloadForLazyDependency() {
        let tempDir = CreateTempDirectory("defer-unload-65")
        try {
            let helperDll = Path.Combine(tempDir, "LazyDep5138.dll")
            let lazyAnalyzerDll = Path.Combine(tempDir, "LazyUser5138.dll")
            let padSeedDll = Path.Combine(tempDir, "PadSeed5138.dll")
            EmitTestPluginAssembly(helperDll, `package LazyDep5138
shared class Tag {
    func Value() string -> "lazy-ok"
}
`)
            EmitTestPluginAssembly(lazyAnalyzerDll, `package LazyUser5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import LazyDep5138
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class LazyDepAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) {
        context.RegisterCompilationAction(
            (ctx CompilationAnalysisContext) -> ctx.ReportDiagnostic(
                Diagnostic.Create(Rule, default(GSharp.Core.CodeAnalysis.Text.TextLocation), Tag.Value())
            )
        )
    }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("LAZY5138", "t", "{0}", "c", DiagnosticSeverity.Warning, true)
    }
}
`, extraReferences: []string{helperDll})
            EmitTestPluginAssembly(padSeedDll, `package PadSeed5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class EmptyPadAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[DiagnosticDescriptor].Empty
    override func Initialize(context AnalysisContext) { }
}
`)
            let total = AnalyzerAssemblyLoader.MaxCachedAssemblies + 1
            let paths = [total]string
            paths[0] = lazyAnalyzerDll
            for var i = 1; i < total; i++ {
                let copy = Path.Combine(tempDir, "Pad_${i}.dll")
                File.Copy(padSeedDll, copy)
                paths[i] = copy
            }
            let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "lazy65.gs"))
            using let compilation = Compilation(tree)
            using let loader = AnalyzerAssemblyLoader()
            let produced = RunBatchAnalyzerDiagnostics(loader, compilation, paths)
            Assert.DoesNotContain(produced, (d Diagnostic) -> d.Id == "GS9300")
            let reported = Assert.Single(produced, (d Diagnostic) -> d.Id == "LAZY5138")
            Assert.Equal("lazy-ok", reported.Message)
            Assert.Equal(AnalyzerAssemblyLoader.MaxCachedAssemblies, loader.CachedAssemblyCount)
            for var i = 0; i < 6 && !loader.AllEvictedContextsUnloaded(); i++ {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }
            Assert.True(loader.AllEvictedContextsUnloaded())
            Assert.Equal(0, loader.PendingUnloadCount)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_RetainedAssemblyAfterCapacityEviction_LoadsLazyDependency() {
        let tempDir = CreateTempDirectory("retained-assembly-65")
        try {
            let helperDll = Path.Combine(tempDir, "LazyDepRetained5138.dll")
            let lazyAnalyzerDll = Path.Combine(tempDir, "LazyUserRetained5138.dll")
            let padSeedDll = Path.Combine(tempDir, "PadSeedRetained5138.dll")
            EmitTestPluginAssembly(helperDll, `package LazyDepRetained5138
shared class Tag {
    func Value() string -> "retained-lazy-ok"
}
`)
            EmitTestPluginAssembly(lazyAnalyzerDll, `package LazyUserRetained5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import LazyDepRetained5138
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class RetainedLazyAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) {
        context.RegisterCompilationAction(
            (ctx CompilationAnalysisContext) -> ctx.ReportDiagnostic(
                Diagnostic.Create(Rule, default(GSharp.Core.CodeAnalysis.Text.TextLocation), Tag.Value())
            )
        )
    }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("LAZYR5138", "t", "{0}", "c", DiagnosticSeverity.Warning, true)
    }
}
`, extraReferences: []string{helperDll})
            EmitTestPluginAssembly(padSeedDll, `package PadSeedRetained5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class EmptyPadRetainedAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[DiagnosticDescriptor].Empty
    override func Initialize(context AnalysisContext) { }
}
`)
            let padCount = AnalyzerAssemblyLoader.MaxCachedAssemblies
            let padPaths = [padCount]string
            for var i = 0; i < padCount; i++ {
                let copy = Path.Combine(tempDir, "PadRetained_${i}.dll")
                File.Copy(padSeedDll, copy)
                padPaths[i] = copy
            }
            let tree = SyntaxTree.Parse(SourceText.From(SimpleSource, "retained65.gs"))
            using let compilation = Compilation(tree)
            using let loader = AnalyzerAssemblyLoader()
            let produced = RunRetainedAssemblyAfterEviction(loader, compilation, lazyAnalyzerDll, padPaths)
            Assert.DoesNotContain(produced, (d Diagnostic) -> d.Id == "GS9300")
            let reported = Assert.Single(produced, (d Diagnostic) -> d.Id == "LAZYR5138")
            Assert.Equal("retained-lazy-ok", reported.Message)
            Assert.Equal(AnalyzerAssemblyLoader.MaxCachedAssemblies, loader.CachedAssemblyCount)
            loader.Clear()
            for var i = 0; i < 6 && !loader.AllEvictedContextsUnloaded(); i++ {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }
            Assert.True(loader.AllEvictedContextsUnloaded())
            Assert.Equal(0, loader.PendingUnloadCount)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RunRetainedAssemblyAfterEviction(
        loader AnalyzerAssemblyLoader,
        compilation Compilation,
        lazyAnalyzerDll string,
        padPaths[]string
    ) ImmutableArray[Diagnostic] {
        let retained = loader.LoadAssembly(lazyAnalyzerDll)
        for path in padPaths {
            let _ = loader.LoadAssembly(path)
        }
        let analyzerType = retained.GetType("LazyUserRetained5138.RetainedLazyAnalyzer")!!
        let analyzer = cast[GSharpDiagnosticAnalyzer](Activator.CreateInstance(analyzerType)!!)
        return GSharpAnalyzerDriver.Run(compilation, ImmutableArray.Create(analyzer))
    }

    @Fact
    func AnalyzerAssemblyLoader_NativeDependencySameLengthSameTimestampOverwrite_ReloadsContext() {
        let tempDir = CreateTempDirectory("native-hash-reload")
        try {
            let copiedAnalyzer = Path.Combine(tempDir, "CopiedInternalAnalyzers.dll")
            File.Copy(LocateInternalAnalyzersAssembly(), copiedAnalyzer)
            let runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
            let (sourceName, probeFileName) = if OperatingSystem.IsWindows() {
                ("System.IO.Compression.Native.dll", "probe_native_hash_5138.dll")
            } else if OperatingSystem.IsMacOS() {
                ("libSystem.IO.Compression.Native.dylib", "libprobe_native_hash_5138.dylib")
            } else {
                ("libSystem.IO.Compression.Native.so", "libprobe_native_hash_5138.so")
            }
            let sourceNative = Path.Combine(runtimeDir, sourceName)
            Assert.True(File.Exists(sourceNative), sourceNative)
            let adjacentNative = Path.Combine(tempDir, probeFileName)
            let originalBytes = File.ReadAllBytes(sourceNative)
            let fixedTime = DateTime.UtcNow.AddSeconds(-10.0)
            File.WriteAllBytes(adjacentNative, originalBytes)
            File.SetLastWriteTimeUtc(adjacentNative, fixedTime)
            using let loader = AnalyzerAssemblyLoader()
            let firstAssembly = loader.LoadAssembly(copiedAnalyzer)
            Assert.False(loader.RequiresWorkerRetirement([]string{copiedAnalyzer}))
            let handle = NativeLibrary.Load("probe_native_hash_5138", firstAssembly, nil)
            Assert.NotEqual(IntPtr.Zero, handle)
            NativeLibrary.Free(handle)
            Assert.True(loader.RequiresWorkerRetirement([]string{copiedAnalyzer}))
            // Unchanged native library keeps the cached load context.
            Assert.Same(firstAssembly, loader.LoadAssembly(copiedAnalyzer))
            // Equal-length overwrite restoring the exact mtime must invalidate the cached context via SHA-256.
            let mutatedBytes = [originalBytes.Length]uint8
            Array.Copy(originalBytes, mutatedBytes, originalBytes.Length)
            mutatedBytes[mutatedBytes.Length - 1] = uint8(mutatedBytes[mutatedBytes.Length - 1] ^ uint8(0xFF))
            File.WriteAllBytes(adjacentNative, mutatedBytes)
            File.SetLastWriteTimeUtc(adjacentNative, fixedTime)
            let reloadedAssembly = loader.LoadAssembly(copiedAnalyzer)
            Assert.NotSame(firstAssembly, reloadedAssembly)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func AnalyzerAssemblyLoader_PositiveAllowlist_AllowsInternalAnalyzersAndRejectsFileStreamAndDynamicLoad() {
        let tempDir = CreateTempDirectory("allowlist-gate")
        try {
            let internalAnalyzers = LocateInternalAnalyzersAssembly()
            let pureDll = Path.Combine(tempDir, "Pure5138.dll")
            let fileStreamDll = Path.Combine(tempDir, "FileStream5138.dll")
            let loadFromDll = Path.Combine(tempDir, "LoadFrom5138.dll")
            EmitTestPluginAssembly(pureDll, `package Pure5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable

@GSharpDiagnosticAnalyzer
class PureAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)
    override func Initialize(context AnalysisContext) {
        context.RegisterSyntaxTreeAction(
            (ctx SyntaxTreeAnalysisContext) -> ctx.ReportDiagnostic(
                Diagnostic.Create(Rule, default(GSharp.Core.CodeAnalysis.Text.TextLocation), "ok")
            )
        )
    }
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor("PURE5138", "t", "{0}", "c", DiagnosticSeverity.Warning, true)
    }
}
`)
            EmitTestPluginAssembly(fileStreamDll, `package FileStream5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable
import System.IO

@GSharpDiagnosticAnalyzer
class FileStreamAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[DiagnosticDescriptor].Empty
    override func Initialize(context AnalysisContext) {
        let _ = typeof(FileStream)
    }
}
`)
            EmitTestPluginAssembly(loadFromDll, `package LoadFrom5138
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import System.Collections.Immutable
import System.Reflection

@GSharpDiagnosticAnalyzer
class LoadFromAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray[DiagnosticDescriptor].Empty
    override func Initialize(context AnalysisContext) {
        if false {
            let _ = Assembly.LoadFrom("unused.dll")
        }
    }
}
`)
            using let loader = AnalyzerAssemblyLoader()
            let _ = loader.LoadAssembly(internalAnalyzers)
            let _ = loader.LoadAssembly(pureDll)
            let _ = loader.LoadAssembly(fileStreamDll)
            let _ = loader.LoadAssembly(loadFromDll)
            Assert.False(loader.RequiresWorkerRetirement([]string{internalAnalyzers}))
            Assert.False(loader.RequiresWorkerRetirement([]string{pureDll}))
            Assert.True(loader.RequiresWorkerRetirement([]string{fileStreamDll}))
            Assert.True(loader.RequiresWorkerRetirement([]string{loadFromDll}))
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RunBatchAnalyzerDiagnostics(
        loader AnalyzerAssemblyLoader,
        compilation Compilation,
        paths[]string
    ) ImmutableArray[Diagnostic] {
        let withAnalyzers = CompilationWithAnalyzers.FromAnalyzerPaths(
            compilation,
            paths,
            out var hostDiags,
            loader: loader
        )
        Assert.Empty(hostDiags)
        return withAnalyzers.GetAnalyzerDiagnostics()
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RunSingleAnalyzerDiagnostic(
        loader AnalyzerAssemblyLoader,
        compilation Compilation,
        analyzerDll string
    ) string {
        let withAnalyzers = CompilationWithAnalyzers.FromAnalyzerPaths(
            compilation,
            []string{analyzerDll},
            out var hostDiags,
            loader: loader
        )
        Assert.Empty(hostDiags)
        return Assert.Single(withAnalyzers.GetAnalyzerDiagnostics()).Message
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func PinAndEvictContext(loader AnalyzerAssemblyLoader, analyzerDll string) {
        let pinned = loader.LoadAssembly(analyzerDll)
        loader.Evict([]string{analyzerDll})
        Assert.Equal(0, loader.CachedAssemblyCount)
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        Assert.False(loader.AllEvictedContextsUnloaded())
        Assert.Equal(1, loader.PendingUnloadCount)
        GC.KeepAlive(pinned)
    }

    @GSharpDiagnosticAnalyzer
    private class InitResettingStatefulAnalyzer : GSharpDiagnosticAnalyzer {
        private var state int32 = 0

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            state = 0
            context.RegisterSyntaxTreeAction(
                (ctx SyntaxTreeAnalysisContext) -> {
                    state = 1
                    Thread.Yield()
                }
            )
            context.RegisterCompilationAction(
                (ctx CompilationAnalysisContext) -> {
                    Thread.Yield()
                    let status = if state == 1 {
                        "OK"
                    } else {
                        "MISMATCH"
                    }
                    ctx.ReportDiagnostic(Diagnostic.Create(Rule, default(TextLocation), status))
                }
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_INIT",
                "Init reset probe",
                "{0}",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class BlockingProbeAnalyzer : GSharpDiagnosticAnalyzer {
        private let started ManualResetEventSlim
        private let releaseGate ManualResetEventSlim

        init(started ManualResetEventSlim, releaseGate ManualResetEventSlim) {
            this.started = started
            this.releaseGate = releaseGate
        }

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterCompilationAction(
                (ctx CompilationAnalysisContext) -> {
                    started.Set()
                    releaseGate.Wait()
                    ctx.ReportDiagnostic(Diagnostic.Create(Rule, default(TextLocation)))
                }
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_BLOCK",
                "Blocking probe",
                "Blocked run finished.",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class StatefulTreeRecordingAnalyzer : GSharpDiagnosticAnalyzer {
        private var recordedTree string = string.Empty

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterSyntaxTreeAction(
                (ctx SyntaxTreeAnalysisContext) -> {
                    recordedTree = ctx.Tree.Text.FileName
                    Thread.Yield()
                }
            )
            context.RegisterCompilationAction(
                (ctx CompilationAnalysisContext) -> {
                    Thread.Yield()
                    ctx.ReportDiagnostic(Diagnostic.Create(Rule, default(TextLocation), recordedTree))
                }
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_STATE",
                "Stateful probe",
                "Observed:{0}",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class CancelInFinalCallbackAnalyzer : GSharpDiagnosticAnalyzer {
        private let cts CancellationTokenSource

        init(cts CancellationTokenSource) {
            this.cts = cts
        }

        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterCompilationAction(
                (ctx CompilationAnalysisContext) -> {
                    if ctx.CancellationToken.CanBeCanceled {
                        cts.Cancel()
                        return
                    }
                    ctx.ReportDiagnostic(Diagnostic.Create(Rule, default(TextLocation)))
                }
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_FINAL",
                "Final callback probe",
                "Completed final callback.",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class CallProbeAnalyzer : GSharpDiagnosticAnalyzer {
        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterSyntaxNodeAction(
                (ctx SyntaxNodeAnalysisContext) -> ctx.ReportDiagnostic(Diagnostic.Create(Rule, ctx.Node.Location)),
                SyntaxKind.CallExpression
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_CALL",
                "Call probe",
                "Saw call expression.",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class FunctionSymbolProbeAnalyzer : GSharpDiagnosticAnalyzer {
        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterSymbolAction(
                (ctx SymbolAnalysisContext) -> ctx.ReportDiagnostic(
                    Diagnostic.Create(Rule, ctx.Symbol.Location, ctx.Symbol.Name)
                ),
                SymbolKind.Function
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_FN",
                "Function probe",
                "Saw function '{0}'.",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: true
            )
        }
    }

    @GSharpDiagnosticAnalyzer
    private class DisabledByDefaultProbeAnalyzer : GSharpDiagnosticAnalyzer {
        override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

        override func Initialize(context AnalysisContext) {
            context.RegisterSyntaxNodeAction(
                (ctx SyntaxNodeAnalysisContext) -> ctx.ReportDiagnostic(Diagnostic.Create(Rule, ctx.Node.Location)),
                SyntaxKind.CallExpression
            )
        }

        shared {
            let Rule DiagnosticDescriptor = DiagnosticDescriptor(
                "PROBE6277_OFF",
                "Disabled probe",
                "Disabled by default rule fired.",
                "Testing",
                DiagnosticSeverity.Warning,
                isEnabledByDefault: false
            )
        }
    }

    shared {
        private const PlantedGsa0007Source string = `package GSharp.Core.CodeAnalysis.Symbols

import System

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor)
internal class NullabilityFunnelAttribute : Attribute {
}

internal open class TypeSymbol {
    shared {
        @NullabilityFunnel
        func FromClrType(t Type) TypeSymbol -> TypeSymbol()
    }
}

internal shared class Consumer {
    func Bypass(t Type) TypeSymbol -> TypeSymbol.FromClrType(t)
}
`

        private const SimpleSource string = `package App
func Run() int32 -> Helper()
func Helper() int32 -> 1
`

        private const MultiCallSourceA string = `package App
func First() int32 -> Second() + Third()
func Second() int32 -> 1
`

        private const MultiCallSourceB string = `package App
func Third() int32 -> Second()
`

        private func DiagnosticKeys(diagnostics ImmutableArray[Diagnostic])[]string -> diagnostics.Select(
            (
                d Diagnostic
            ) -> "${d.Location.FileName}@${d.Location.Span.Start}:${d.Location.Span.Length}|${d.Id}|${d.Severity}|${d.Message}"
        )
            .ToArray()

        private func LocateRepoRoot() string {
            let root = RepositoryRootMarker.Locate()
            Assert.False(string.IsNullOrEmpty(root), "Could not locate repository root.")
            return root!!
        }

        private func LocateInternalAnalyzersAssembly() string {
            let sibling = Path.GetFullPath(
                Path.Combine(AppContext.BaseDirectory, "..", "InternalAnalyzers", "GSharp.InternalAnalyzers.dll")
            )
            if File.Exists(sibling) {
                return sibling
            }
            let repoRoot = LocateRepoRoot()
            for config in[]string{"Release", "Debug"} {
                let candidate = Path.Combine(
                    repoRoot,
                    "out",
                    "bin",
                    config,
                    "InternalAnalyzers",
                    "GSharp.InternalAnalyzers.dll"
                )
                if File.Exists(candidate) {
                    return candidate
                }
            }
            throw FileNotFoundException("Could not locate GSharp.InternalAnalyzers.dll.", sibling)
        }

        private func LocateCoreResponseFile(repoRoot string) string {
            let configName = Path.GetFileName(
                Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory)) ?? string.Empty
            )
            let primary = Path.Combine(repoRoot, "out", "obj", "Core", configName, "GSharp.Core.rsp")
            if File.Exists(primary) {
                return primary
            }
            for fallback in[]string{"Release", "Debug"} {
                let candidate = Path.Combine(repoRoot, "out", "obj", "Core", fallback, "GSharp.Core.rsp")
                if File.Exists(candidate) {
                    return candidate
                }
            }
            throw FileNotFoundException("Could not locate GSharp.Core.rsp.", primary)
        }

        private func ParseCoreCompilationInputs(rspPath string, coreDir string)(
            References List[string],
            Defines ImmutableHashSet[string],
            Sources List[string]
        ) {
            let references = List[string]()
            let defines = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
            let sources = List[string]()
            for token in DiagnosticSeverityOptions.ReadResponseFileTokens(rspPath) {
                if DiagnosticSeverityOptions.IsSwitchToken(token) {
                    var body = token.Substring(1)
                    if body.StartsWith("-", StringComparison.Ordinal) {
                        body = body.Substring(1)
                    }
                    let sep = DiagnosticSeverityOptions.IndexOfSwitchValueSeparator(body)
                    if sep <= 0 {
                        continue
                    }
                    let name = body.Substring(0, sep)
                    let value = body.Substring(sep + 1)
                    if string.Equals(name, "r", StringComparison.OrdinalIgnoreCase) || string.Equals(
                        name,
                        "reference",
                        StringComparison.OrdinalIgnoreCase
                    ) {
                        references.Add(value)
                    } else if string.Equals(name, "define", StringComparison.OrdinalIgnoreCase) || string.Equals(
                        name,
                        "d",
                        StringComparison.OrdinalIgnoreCase
                    ) {
                        for entry in value.Split([]char{',', ';'}, StringSplitOptions.RemoveEmptyEntries) {
                            let symbol = entry.Trim()
                            if ConditionalSymbols.IsValidName(symbol) {
                                defines.Add(symbol)
                            }
                        }
                    }
                } else if token.EndsWith(".gs", StringComparison.OrdinalIgnoreCase) {
                    let fullPath = if Path.IsPathRooted(token) {
                        token
                    } else {
                        Path.GetFullPath(Path.Combine(coreDir, token))
                    }
                    sources.Add(fullPath)
                }
            }
            return (references, defines.ToImmutable(), sources)
        }

        private func EmitTestPluginAssembly(outputPath string, source string, extraReferences[]?string = nil) {
            let tree = SyntaxTree.Parse(SourceText.From(source, Path.ChangeExtension(outputPath, ".gs")))
            let refPaths = List[string]{typeof(GSharpDiagnosticAnalyzer).Assembly.Location}
            if extraReferences != nil {
                refPaths.AddRange(extraReferences)
            }
            using let references = ReferenceResolver.WithRuntimeReferences(refPaths)
            using let compilation = Compilation(references, tree){
                AssemblyName = Path.GetFileNameWithoutExtension(outputPath),
                IsLibrary = true
            }
            using let peStream = File.Create(outputPath)
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "Failed to emit test plugin assembly: " + string.Join(
                    "; ",
                    result.Diagnostics.Select((d Diagnostic) -> d.ToString())
                )
            )
        }

        private func CreateTempDirectory(prefix string) string {
            let path = Path.Combine(AppContext.BaseDirectory, "issue6277-$prefix-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(path)
            return path
        }

        private func TryDeleteDirectory(path string) {
            try {
                if Directory.Exists(path) {
                    Directory.Delete(path, recursive: true)
                }
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }
}
