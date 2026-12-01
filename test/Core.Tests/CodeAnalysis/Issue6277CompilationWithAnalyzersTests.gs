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
                Assert.Same(firstAnalyzers[i], secondAnalyzers[i])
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
