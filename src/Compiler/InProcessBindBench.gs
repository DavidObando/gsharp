// <copyright file="InProcessBindBench.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Diagnostics
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Globalization
import System.IO
import System.Linq
import System.Reflection
import System.Runtime
import System.Runtime.CompilerServices
import System.Text
import System.Text.Json
import System.Threading

/// Measures an in-process full bind of a G# project for performance tracking (#6274).
internal shared class InProcessBindBench {
    private const Success int32 = 0
    private const Error int32 = 1

    private class BenchOptions {
        var ReportPath string?
        var Iterations int32 = 1
        var ReuseResolver bool
        var MemoryProfile bool
        let CompilerArgs List[string] = List[string]()
    }

    private class PhaseStats {
        init(name string) {
            Name = name
        }

        prop Name string {
            get;
        }
        var WallMs float64
        var AllocatedBytes int64
        var LiveManagedBytes int64 = -1
        var RetainedDeltaBytes int64 = -1
    }

    /// Samples managed heap high-water marks periodically and at phase boundaries (#6274).
    internal sealed class HeapWatermark : IDisposable {
        internal const DefaultSampleIntervalMs int32 = 10
        private let intervalMs int32
        private let stopSignal ManualResetEventSlim = ManualResetEventSlim(false)
        private var samplerThread Thread?
        private var peakManagedBytes int64
        private var peakGcHeapSizeBytes int64
        private var sampleCount int64
        private var disposed bool

        internal init(intervalMs int32 = DefaultSampleIntervalMs) {
            this.intervalMs = Math.Max(1, intervalMs)
        }

        internal prop SampleIntervalMs int32 -> intervalMs
        internal prop PeakManagedBytes int64 -> Volatile.Read(&peakManagedBytes)
        internal prop PeakGcHeapSizeBytes int64 -> Volatile.Read(&peakGcHeapSizeBytes)
        internal prop SampleCount int64 -> Volatile.Read(&sampleCount)

        internal func Start() {
            Sample()
            let thread = Thread(RunLoop){IsBackground = true, Name = "InProcessBindBench.HeapSampler"}
            samplerThread = thread
            thread.Start()
        }

        internal func Sample() {
            RecordMax(&peakManagedBytes, GC.GetTotalMemory(forceFullCollection: false))
            RecordMax(&peakGcHeapSizeBytes, GC.GetGCMemoryInfo().HeapSizeBytes)
            Interlocked.Increment(&sampleCount)
        }

        private func RunLoop() {
            while !stopSignal.Wait(intervalMs) {
                Sample()
            }
        }

        private func RecordMax(ref target int64, candidate int64) {
            var current = Volatile.Read(&target)
            while candidate > current {
                let observed = Interlocked.CompareExchange(&target, candidate, current)
                if observed == current {
                    return
                }
                current = observed
            }
        }

        func Dispose() {
            if disposed {
                return
            }
            disposed = true
            stopSignal.Set()
            if samplerThread is {} thread {
                thread.Join()
                samplerThread = nil
            }
            Sample()
            stopSignal.Dispose()
        }
    }

    private class IterationResult {
        var Index int32
        var WallMs float64
        var TotalWithGcProbesMs float64
        var BaselineManagedBytes int64
        var PeakManagedBytes int64
        var PeakGcHeapSizeBytes int64
        var PeakSampleIntervalMs int32
        var PeakSampleCount int64
        var LiveManagedBytes int64
        var RetainedManagedDeltaBytes int64
        var AllocatedBytes int64
        var AfterCompilationDisposeManagedBytes int64
        var AfterFullDisposeManagedBytes int64
        var AfterClearProcessCachesManagedBytes int64 = -1
        var CompilationReclaimed bool
        var SyntaxTreeReclaimed bool
        var GlobalScopeReclaimed bool
        var BoundProgramReclaimed bool
        var ResolverReclaimed bool
        var WorkingSetBytes int64
        var PeakWorkingSetBytes int64
        var Gen0Collections int32
        var Gen1Collections int32
        var Gen2Collections int32
        var SourceCount int32
        var SourceBytes int64
        var ReferenceCount int32
        var MethodCount int32
        var DeclarationDiagnosticCount int32
        var TotalDiagnosticCount int32
        var ErrorCount int32
        var WarningCount int32
        var ReusedResolver bool
        let ErrorSamples List[string] = List[string]()
        let References PhaseStats = PhaseStats("references")
        let Parse PhaseStats = PhaseStats("parse")
        let Declarations PhaseStats = PhaseStats("declarations")
        let Bodies PhaseStats = PhaseStats("bodies")
        let DisposePhase PhaseStats = PhaseStats("dispose")
    }

    /// Runs the in-process bind benchmark and writes a deterministic JSON report.
    /// @param args Command-line arguments starting with `--bench-inprocess-bind`.
    /// @returns Zero when every iteration binds without errors, else non-zero.
    func Run(args []string) int32 {
        if !TryParseBenchOptions(args, out var benchOptions, out var parseError) {
            Console.Error.WriteLine(parseError)
            return Error
        }
        var parsed Program.CommandLineArgs
        try {
            parsed = Program.ParseCommandLine(benchOptions.CompilerArgs.ToArray())
        } catch (ex Program.CommandLineException) {
            Console.Error.WriteLine(ex.Message)
            return Error
        } catch (ex IOException) {
            Console.Error.WriteLine("Fatal I/O error: ${ex.Message}")
            return Error
        } catch (ex UnauthorizedAccessException) {
            Console.Error.WriteLine("Fatal I/O error: ${ex.Message}")
            return Error
        }
        if parsed.SourceFiles.Count == 0 {
            Console.Error.WriteLine("In-process bind benchmark requires at least one source file.")
            return Error
        }
        let fullPaths = [parsed.SourceFiles.Count]string
        var totalSourceBytes int64 = 0
        var largestSourceBytes int64 = 0
        for var i = 0; i < parsed.SourceFiles.Count; i++ {
            let path = parsed.SourceFiles[i]
            if !File.Exists(path) {
                Console.Error.WriteLine("Unable to find specified file $path")
                return Error
            }
            let fullPath = Path.GetFullPath(path)
            fullPaths[i] = fullPath
            let length = FileInfo(fullPath).Length
            totalSourceBytes += length
            if length > largestSourceBytes {
                largestSourceBytes = length
            }
        }
        if !ReferenceResolver.TryValidateDriverReferencePaths(parsed.References, out var referenceError) {
            Console.Error.WriteLine(referenceError)
            return Error
        }
        let runtimeDir = Program.ResolveRuntimeDirectory(parsed)
        let referencePaths = ReferenceResolver.ResolveDriverReferencePaths(
            parsed.References,
            runtimeDir,
            useSdkToolsVariable: false
        )
        let results = List[IterationResult](benchOptions.Iterations)
        let hasErrors = RunAllIterations(
            parsed,
            fullPaths,
            totalSourceBytes,
            largestSourceBytes,
            referencePaths,
            benchOptions,
            results,
            out var sharedResolverRef
        )
        if sharedResolverRef != nil && results.Count > 0 {
            let finalIteration = results[results.Count - 1]
            finalIteration.AfterFullDisposeManagedBytes = ForceFullGc()
            finalIteration.ResolverReclaimed = !sharedResolverRef.IsAlive
            if benchOptions.MemoryProfile {
                Compilation.ClearProcessCaches()
                finalIteration.AfterClearProcessCachesManagedBytes = ForceFullGc()
            }
        }
        let json = BuildReportJson(parsed, benchOptions, results)
        if benchOptions.ReportPath is {} reportPath {
            let reportDir = Path.GetDirectoryName(Path.GetFullPath(reportPath))
            if !string.IsNullOrEmpty(reportDir) {
                Directory.CreateDirectory(reportDir)
            }
            File.WriteAllText(reportPath, json, UTF8Encoding(encoderShouldEmitUTF8Identifier: false))
        } else {
            Console.WriteLine(json)
        }
        if hasErrors {
            Console.Error.WriteLine("In-process bind benchmark failed with compiler errors.")
            return Error
        }
        return Success
    }

    private func TryParseBenchOptions(args []string, out options BenchOptions, out error string) bool {
        options = BenchOptions()
        error = ""
        var forwardAll = false
        var i = 1
        while i < args.Length {
            let arg = args[i]
            if forwardAll {
                options.CompilerArgs.Add(arg)
                i++
                continue
            }
            if arg == "--" {
                forwardAll = true
                i++
                continue
            }
            if arg == "--report" {
                if i + 1 >= args.Length {
                    error = "Missing value for --report."
                    return false
                }
                options.ReportPath = args[i + 1]
                i += 2
                continue
            }
            if arg.StartsWith("--report:", StringComparison.Ordinal) {
                options.ReportPath = arg.Substring("--report:".Length)
                i++
                continue
            }
            if arg == "--iterations" {
                if i + 1 >= args.Length || !int32.TryParse(
                    args[i + 1],
                    NumberStyles.Integer,
                    CultureInfo.InvariantCulture,
                    out var count
                ) ||
                    count < 1 {
                    error = "Invalid --iterations value; expected an integer >= 1."
                    return false
                }
                options.Iterations = count
                i += 2
                continue
            }
            if arg.StartsWith("--iterations:", StringComparison.Ordinal) {
                let raw = arg.Substring("--iterations:".Length)
                if !int32.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var count) ||
                    count < 1 {
                    error = "Invalid --iterations value; expected an integer >= 1."
                    return false
                }
                options.Iterations = count
                i++
                continue
            }
            if arg == "--reuse-resolver" {
                options.ReuseResolver = true
                i++
                continue
            }
            if arg == "--memory-profile" {
                options.MemoryProfile = true
                i++
                continue
            }
            options.CompilerArgs.Add(arg)
            i++
        }
        return true
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RunAllIterations(
        parsed Program.CommandLineArgs,
        fullPaths []string,
        totalSourceBytes int64,
        largestSourceBytes int64,
        referencePaths IReadOnlyList[string],
        benchOptions BenchOptions,
        results List[IterationResult],
        out sharedResolverRef WeakReference?
    ) bool {
        var sharedResolver ReferenceResolver? = nil
        var hasErrors = false
        sharedResolverRef = nil
        try {
            for var iter = 0; iter < benchOptions.Iterations; iter++ {
                let recordMeasurements = iter == benchOptions.Iterations - 1
                var result IterationResult
                if recordMeasurements {
                    EnsurePhaseOutputDirectory()
                    using let measurements = CompilationMeasurements.StartFromEnvironment("gsc-inprocess-bind")
                    result = RunIteration(
                        iter,
                        parsed,
                        fullPaths,
                        totalSourceBytes,
                        largestSourceBytes,
                        referencePaths,
                        benchOptions,
                        &sharedResolver
                    )
                } else {
                    result = RunIteration(
                        iter,
                        parsed,
                        fullPaths,
                        totalSourceBytes,
                        largestSourceBytes,
                        referencePaths,
                        benchOptions,
                        &sharedResolver
                    )
                }
                results.Add(result)
                if result.ErrorCount > 0 {
                    hasErrors = true
                    for sample in result.ErrorSamples {
                        Console.Error.WriteLine(sample)
                    }
                    break
                }
            }
        } finally {
            if sharedResolver != nil {
                sharedResolverRef = WeakReference(sharedResolver)
                sharedResolver.Dispose()
                sharedResolver = nil
            }
        }
        return hasErrors
    }

    private func EnsurePhaseOutputDirectory() {
        let phasePath = Environment.GetEnvironmentVariable("GSHARP_MEASURE_PHASES")
        if string.IsNullOrWhiteSpace(phasePath) {
            return
        }
        let dir = Path.GetDirectoryName(Path.GetFullPath(phasePath))
        if !string.IsNullOrEmpty(dir) {
            Directory.CreateDirectory(dir)
        }
    }

    private func RunIteration(
        index int32,
        parsed Program.CommandLineArgs,
        fullPaths []string,
        totalSourceBytes int64,
        largestSourceBytes int64,
        referencePaths IReadOnlyList[string],
        benchOptions BenchOptions,
        ref sharedResolver ReferenceResolver?
    ) IterationResult {
        let result = IterationResult()
        result.Index = index
        result.SourceCount = fullPaths.Length
        result.SourceBytes = totalSourceBytes
        result.ReferenceCount = referencePaths.Count
        result.BaselineManagedBytes = ForceFullGc()
        let reusingResolver = benchOptions.ReuseResolver && sharedResolver != nil
        result.ReusedResolver = reusingResolver
        if benchOptions.ReuseResolver {
            var createdResolver ReferenceResolver? = nil
            var compilationRef WeakReference? = nil
            var syntaxTreeRef WeakReference? = nil
            var globalScopeRef WeakReference? = nil
            var boundProgramRef WeakReference? = nil
            var resolverRef WeakReference? = nil
            ExecuteAndMeasureBind(
                parsed,
                fullPaths,
                totalSourceBytes,
                largestSourceBytes,
                referencePaths,
                benchOptions,
                reusingResolver,
                sharedResolver,
                result,
                out createdResolver,
                out compilationRef,
                out syntaxTreeRef,
                out globalScopeRef,
                out boundProgramRef,
                out resolverRef
            )
            if sharedResolver == nil {
                sharedResolver = createdResolver
            }
            // Measure live heap after ExecuteAndMeasureBind returns while sharedResolver stays live.
            result.AfterCompilationDisposeManagedBytes = ForceFullGc()
            GC.KeepAlive(sharedResolver)
            result.CompilationReclaimed = compilationRef == nil || !compilationRef.IsAlive
            result.SyntaxTreeReclaimed = syntaxTreeRef == nil || !syntaxTreeRef.IsAlive
            result.GlobalScopeReclaimed = globalScopeRef == nil || !globalScopeRef.IsAlive
            result.BoundProgramReclaimed = boundProgramRef == nil || !boundProgramRef.IsAlive
            result.AfterFullDisposeManagedBytes = result.AfterCompilationDisposeManagedBytes
            result.ResolverReclaimed = false
        } else {
            var resolverRef WeakReference? = nil
            RunNonReuseIterationScope(
                parsed,
                fullPaths,
                totalSourceBytes,
                largestSourceBytes,
                referencePaths,
                benchOptions,
                result,
                out resolverRef
            )
            // Measure full-disposal heap after RunNonReuseIterationScope exits so the resolver is unrooted.
            result.AfterFullDisposeManagedBytes = ForceFullGc()
            result.ResolverReclaimed = resolverRef == nil || !resolverRef.IsAlive
            if benchOptions.MemoryProfile {
                Compilation.ClearProcessCaches()
                result.AfterClearProcessCachesManagedBytes = ForceFullGc()
            }
        }
        return result
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RunNonReuseIterationScope(
        parsed Program.CommandLineArgs,
        fullPaths []string,
        totalSourceBytes int64,
        largestSourceBytes int64,
        referencePaths IReadOnlyList[string],
        benchOptions BenchOptions,
        result IterationResult,
        out resolverRef WeakReference?
    ) {
        var createdResolver ReferenceResolver? = nil
        var compilationRef WeakReference? = nil
        var syntaxTreeRef WeakReference? = nil
        var globalScopeRef WeakReference? = nil
        var boundProgramRef WeakReference? = nil
        resolverRef = nil
        ExecuteAndMeasureBind(
            parsed,
            fullPaths,
            totalSourceBytes,
            largestSourceBytes,
            referencePaths,
            benchOptions,
            reusingResolver: false,
            existingResolver: nil,
            result,
            out createdResolver,
            out compilationRef,
            out syntaxTreeRef,
            out globalScopeRef,
            out boundProgramRef,
            out resolverRef
        )
        // Measure compilation-only disposal retention while createdResolver stays live and undisposed.
        result.AfterCompilationDisposeManagedBytes = ForceFullGc()
        GC.KeepAlive(createdResolver)
        result.CompilationReclaimed = compilationRef == nil || !compilationRef.IsAlive
        result.SyntaxTreeReclaimed = syntaxTreeRef == nil || !syntaxTreeRef.IsAlive
        result.GlobalScopeReclaimed = globalScopeRef == nil || !globalScopeRef.IsAlive
        result.BoundProgramReclaimed = boundProgramRef == nil || !boundProgramRef.IsAlive
        createdResolver?.Dispose()
        createdResolver = nil
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func ExecuteAndMeasureBind(
        parsed Program.CommandLineArgs,
        fullPaths []string,
        totalSourceBytes int64,
        largestSourceBytes int64,
        referencePaths IReadOnlyList[string],
        benchOptions BenchOptions,
        reusingResolver bool,
        existingResolver ReferenceResolver?,
        result IterationResult,
        out createdResolver ReferenceResolver?,
        out compilationRef WeakReference?,
        out syntaxTreeRef WeakReference?,
        out globalScopeRef WeakReference?,
        out boundProgramRef WeakReference?,
        out resolverRef WeakReference?
    ) {
        createdResolver = nil
        compilationRef = nil
        syntaxTreeRef = nil
        globalScopeRef = nil
        boundProgramRef = nil
        resolverRef = nil
        using let watermark = HeapWatermark()
        watermark.Start()
        let gen0Start = GC.CollectionCount(0)
        let gen1Start = GC.CollectionCount(1)
        let gen2Start = GC.CollectionCount(2)
        let allocStart = GC.GetTotalAllocatedBytes(precise: true)
        let probeStart = Stopwatch.GetTimestamp()
        var gcProbeTimeMs float64 = 0.0
        var prevLiveBytes = result.BaselineManagedBytes

        CompilationMeasurements.SetProperty("target-framework", parsed.TargetFramework ?? "unspecified")
        CompilationMeasurements.SetProperty("nullability", parsed.Nullability.ToString())
        CompilationMeasurements.SetProperty("optimize", parsed.Optimize.ToString())
        CompilationMeasurements.SetProperty("mode", "in-process-bind")
        CompilationMeasurements.Count("input.sources", fullPaths.Length)
        CompilationMeasurements.Count("input.source-bytes", totalSourceBytes)
        CompilationMeasurements.Count("input.references", referencePaths.Count)

        // Phase 1: Reference load.
        var references ReferenceResolver
        if reusingResolver && existingResolver != nil {
            references = existingResolver
            result.References.WallMs = 0.0
            result.References.AllocatedBytes = 0L
        } else {
            let refStart = Stopwatch.GetTimestamp()
            let refAllocStart = GC.GetTotalAllocatedBytes(precise: true)
            using let refPhase = CompilationMeasurements.BeginPhase("references.setup")
            if parsed.References.Count > 0 {
                references = ReferenceResolver.WithTargetingPackReferences(referencePaths, parsed.TargetingPacks)
            } else {
                let hostSnapshot = ReferenceResolver.CaptureHostAssemblies()
                references = ReferenceResolver.WithRuntimeReferences(referencePaths, hostSnapshot)
            }
            refPhase.Dispose()
            createdResolver = references
            result.References.WallMs = Stopwatch.GetElapsedTime(refStart).TotalMilliseconds
            result.References.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - refAllocStart
        }
        watermark.Sample()
        if benchOptions.MemoryProfile {
            let probeSw = Stopwatch.GetTimestamp()
            let live = ForceFullGc()
            GC.KeepAlive(references)
            gcProbeTimeMs += Stopwatch.GetElapsedTime(probeSw).TotalMilliseconds
            result.References.LiveManagedBytes = live
            result.References.RetainedDeltaBytes = Math.Max(0L, live - prevLiveBytes)
            prevLiveBytes = live
        }

        // Phase 2: Parse all source files into SyntaxTrees.
        let parseStart = Stopwatch.GetTimestamp()
        let parseAllocStart = GC.GetTotalAllocatedBytes(precise: true)
        var granted = parsed.MaxWorkers
        if int32.TryParse(Environment.GetEnvironmentVariable("GSHARP_WORKER_GRANT"), out var requestGrant) &&
            requestGrant > 0 {
            granted = Math.Min(granted, requestGrant)
        }
        let workBudget = CompilationWorkBudget(granted, parsed.WorkerMemoryBudgetMiB)
        let syntaxTrees = [fullPaths.Length]SyntaxTree
        using let parsePhase = CompilationMeasurements.BeginPhase("parse")
        workBudget.Run(
            fullPaths.Length,
            (index int32) -> {
                syntaxTrees[index] = SyntaxTree.Load(fullPaths[index])
            },
            Math.Max(16777216, largestSourceBytes * 16),
            allowParallel: fullPaths.Length >= 4 || totalSourceBytes >= 65536
        )
        CompilationMeasurements.Count("parse.workers.active", workBudget.LastObservedWorkers)
        parsePhase.Dispose()
        result.Parse.WallMs = Stopwatch.GetElapsedTime(parseStart).TotalMilliseconds
        result.Parse.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - parseAllocStart
        watermark.Sample()
        if benchOptions.MemoryProfile {
            let probeSw = Stopwatch.GetTimestamp()
            let live = ForceFullGc()
            GC.KeepAlive(references)
            GC.KeepAlive(syntaxTrees)
            gcProbeTimeMs += Stopwatch.GetElapsedTime(probeSw).TotalMilliseconds
            result.Parse.LiveManagedBytes = live
            result.Parse.RetainedDeltaBytes = Math.Max(0L, live - prevLiveBytes)
            prevLiveBytes = live
        }

        // Phase 3: Declaration bind (GlobalScope + declaration diagnostics).
        let declStart = Stopwatch.GetTimestamp()
        let declAllocStart = GC.GetTotalAllocatedBytes(precise: true)
        let compilation = Compilation(references, ownsReferences: false, syntaxTrees){
            WorkBudget = workBudget,
            ImplicitSystemImport = parsed.ImplicitSystemImport,
            Nullability = parsed.Nullability,
            PlatformNilChecks = parsed.PlatformNilChecks,
            PreprocessorSymbols = parsed.ConditionalSymbols.ToImmutableHashSet(StringComparer.Ordinal),
            IsLibrary = parsed.Target == Program.OutputTarget.Library,
            Optimize = parsed.Optimize,
            AssemblyName = parsed.AssemblyName
        }
        let globalScope = compilation.GlobalScope
        let declDiagnostics = compilation.GetDeclarationDiagnostics()
        result.DeclarationDiagnosticCount = declDiagnostics.Length
        result.Declarations.WallMs = Stopwatch.GetElapsedTime(declStart).TotalMilliseconds
        result.Declarations.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - declAllocStart
        watermark.Sample()
        if benchOptions.MemoryProfile {
            let probeSw = Stopwatch.GetTimestamp()
            let live = ForceFullGc()
            GC.KeepAlive(references)
            GC.KeepAlive(syntaxTrees)
            GC.KeepAlive(compilation)
            GC.KeepAlive(globalScope)
            gcProbeTimeMs += Stopwatch.GetElapsedTime(probeSw).TotalMilliseconds
            result.Declarations.LiveManagedBytes = live
            result.Declarations.RetainedDeltaBytes = Math.Max(0L, live - prevLiveBytes)
            prevLiveBytes = live
        }

        // Phase 4: Body bind (BoundProgram + full diagnostics).
        let bodyStart = Stopwatch.GetTimestamp()
        let bodyAllocStart = GC.GetTotalAllocatedBytes(precise: true)
        let boundProgram = compilation.BoundProgram
        let allDiagnostics = compilation.GetDiagnostics()
        result.Bodies.WallMs = Stopwatch.GetElapsedTime(bodyStart).TotalMilliseconds
        result.Bodies.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - bodyAllocStart
        watermark.Dispose()

        let totalWithProbesMs = Stopwatch.GetElapsedTime(probeStart).TotalMilliseconds
        result.TotalWithGcProbesMs = totalWithProbesMs
        result.WallMs = Math.Max(0.0, totalWithProbesMs - gcProbeTimeMs)
        result.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - allocStart
        result.Gen0Collections = GC.CollectionCount(0) - gen0Start
        result.Gen1Collections = GC.CollectionCount(1) - gen1Start
        result.Gen2Collections = GC.CollectionCount(2) - gen2Start
        result.PeakManagedBytes = watermark.PeakManagedBytes
        result.PeakGcHeapSizeBytes = watermark.PeakGcHeapSizeBytes
        result.PeakSampleIntervalMs = watermark.SampleIntervalMs
        result.PeakSampleCount = watermark.SampleCount
        using let process = Process.GetCurrentProcess()
        result.WorkingSetBytes = process.WorkingSet64
        result.PeakWorkingSetBytes = process.PeakWorkingSet64

        result.MethodCount = boundProgram.Functions.Count
        result.TotalDiagnosticCount = allDiagnostics.Length
        var errors = 0
        var warnings = 0
        for diagnostic in allDiagnostics {
            if diagnostic.IsError {
                errors++
                if result.ErrorSamples.Count < 20 {
                    result.ErrorSamples.Add(diagnostic.ToString())
                }
            } else if diagnostic.Severity == DiagnosticSeverity.Warning {
                warnings++
            }
        }
        result.ErrorCount = errors
        result.WarningCount = warnings

        // Measure retained managed heap while the compilation stays live, after wall timing ends.
        let liveAfterBind = ForceFullGc()
        GC.KeepAlive(references)
        GC.KeepAlive(syntaxTrees)
        GC.KeepAlive(compilation)
        GC.KeepAlive(globalScope)
        GC.KeepAlive(boundProgram)
        result.LiveManagedBytes = liveAfterBind
        result.RetainedManagedDeltaBytes = Math.Max(0L, liveAfterBind - result.BaselineManagedBytes)
        if benchOptions.MemoryProfile {
            result.Bodies.LiveManagedBytes = liveAfterBind
            result.Bodies.RetainedDeltaBytes = Math.Max(0L, liveAfterBind - prevLiveBytes)
        }

        // Phase 5: Compilation disposal (#6275). Leave references open for the caller's post-compilation GC probe.
        compilationRef = WeakReference(compilation)
        syntaxTreeRef = WeakReference(syntaxTrees[0])
        globalScopeRef = WeakReference(globalScope)
        boundProgramRef = WeakReference(boundProgram)
        resolverRef = WeakReference(references)
        let disposeStart = Stopwatch.GetTimestamp()
        let disposeAllocStart = GC.GetTotalAllocatedBytes(precise: true)
        compilation.Dispose()
        result.DisposePhase.WallMs = Stopwatch.GetElapsedTime(disposeStart).TotalMilliseconds
        result.DisposePhase.AllocatedBytes = GC.GetTotalAllocatedBytes(precise: true) - disposeAllocStart
    }

    private func ForceFullGc() int64 {
        GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        GC.WaitForPendingFinalizers()
        GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        return GC.GetTotalMemory(forceFullCollection: false)
    }

    private func BuildReportJson(
        parsed Program.CommandLineArgs,
        benchOptions BenchOptions,
        results List[IterationResult]
    ) string {
        let summary = if results.Count > 0 {
            results[results.Count - 1]
        } else {
            IterationResult()
        }
        using let stream = MemoryStream()
        let writerOptions = JsonWriterOptions(){Indented = true}
        using let writer = Utf8JsonWriter(stream, writerOptions)
        writer.WriteStartObject()
        writer.WriteNumber("schemaVersion", 1)
        writer.WriteString(
            "compilerVersion",
            typeof(CompilationMeasurements).Assembly.GetName().Version?.ToString() ?? ""
        )
        writer.WriteString(
            "compilerInformationalVersion",
            typeof(CompilationMeasurements)
                .Assembly
                .GetCustomAttribute[AssemblyInformationalVersionAttribute]()
                ?.InformationalVersion ??
                ""
        )
        writer.WriteString("runtimeVersion", Environment.Version.ToString())
        writer.WriteNumber("logicalProcessors", Environment.ProcessorCount)
        writer.WriteNumber("workers", parsed.MaxWorkers)
        writer.WriteString("assemblyName", parsed.AssemblyName ?? "")
        writer.WriteString("nullability", parsed.Nullability.ToString())
        writer.WriteBoolean("reuseResolver", benchOptions.ReuseResolver)
        writer.WriteBoolean("memoryProfile", benchOptions.MemoryProfile)
        writer.WriteNumber("sourceCount", summary.SourceCount)
        writer.WriteNumber("sourceBytes", summary.SourceBytes)
        writer.WriteNumber("referenceCount", summary.ReferenceCount)
        writer.WriteNumber("methodCount", summary.MethodCount)
        writer.WriteNumber("errorCount", summary.ErrorCount)
        writer.WriteNumber("warningCount", summary.WarningCount)
        writer.WriteNumber("wallMs", Math.Round(summary.WallMs, 3))
        writer.WriteNumber("peakManagedBytes", summary.PeakManagedBytes)
        writer.WriteNumber("peakGcHeapSizeBytes", summary.PeakGcHeapSizeBytes)
        writer.WriteNumber("peakSampleIntervalMs", summary.PeakSampleIntervalMs)
        writer.WriteNumber("peakSampleCount", summary.PeakSampleCount)
        writer.WriteNumber("liveManagedBytes", summary.LiveManagedBytes)
        writer.WriteNumber("retainedManagedDeltaBytes", summary.RetainedManagedDeltaBytes)
        writer.WriteNumber("allocatedBytes", summary.AllocatedBytes)
        writer.WriteNumber("afterCompilationDisposeManagedBytes", summary.AfterCompilationDisposeManagedBytes)
        writer.WriteNumber("afterFullDisposeManagedBytes", summary.AfterFullDisposeManagedBytes)
        if summary.AfterClearProcessCachesManagedBytes >= 0 {
            writer.WriteNumber("afterClearProcessCachesManagedBytes", summary.AfterClearProcessCachesManagedBytes)
        }
        writer.WriteNumber("workingSetBytes", summary.WorkingSetBytes)
        writer.WriteNumber("peakWorkingSetBytes", summary.PeakWorkingSetBytes)
        writer.WriteStartArray("iterations")
        for item in results {
            WriteIteration(writer, item)
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(stream.ToArray())
    }

    private func WriteIteration(writer Utf8JsonWriter, item IterationResult) {
        writer.WriteStartObject()
        writer.WriteNumber("index", item.Index)
        writer.WriteBoolean("reusedResolver", item.ReusedResolver)
        writer.WriteNumber("wallMs", Math.Round(item.WallMs, 3))
        writer.WriteNumber("totalWithGcProbesMs", Math.Round(item.TotalWithGcProbesMs, 3))
        writer.WriteNumber("baselineManagedBytes", item.BaselineManagedBytes)
        writer.WriteNumber("peakManagedBytes", item.PeakManagedBytes)
        writer.WriteNumber("peakGcHeapSizeBytes", item.PeakGcHeapSizeBytes)
        writer.WriteNumber("peakSampleIntervalMs", item.PeakSampleIntervalMs)
        writer.WriteNumber("peakSampleCount", item.PeakSampleCount)
        writer.WriteNumber("liveManagedBytes", item.LiveManagedBytes)
        writer.WriteNumber("retainedManagedDeltaBytes", item.RetainedManagedDeltaBytes)
        writer.WriteNumber("allocatedBytes", item.AllocatedBytes)
        writer.WriteNumber("afterCompilationDisposeManagedBytes", item.AfterCompilationDisposeManagedBytes)
        writer.WriteNumber("afterFullDisposeManagedBytes", item.AfterFullDisposeManagedBytes)
        if item.AfterClearProcessCachesManagedBytes >= 0 {
            writer.WriteNumber("afterClearProcessCachesManagedBytes", item.AfterClearProcessCachesManagedBytes)
        }
        writer.WriteBoolean("compilationReclaimed", item.CompilationReclaimed)
        writer.WriteBoolean("syntaxTreeReclaimed", item.SyntaxTreeReclaimed)
        writer.WriteBoolean("globalScopeReclaimed", item.GlobalScopeReclaimed)
        writer.WriteBoolean("boundProgramReclaimed", item.BoundProgramReclaimed)
        writer.WriteBoolean("resolverReclaimed", item.ResolverReclaimed)
        writer.WriteNumber("workingSetBytes", item.WorkingSetBytes)
        writer.WriteNumber("peakWorkingSetBytes", item.PeakWorkingSetBytes)
        writer.WriteNumber("gen0Collections", item.Gen0Collections)
        writer.WriteNumber("gen1Collections", item.Gen1Collections)
        writer.WriteNumber("gen2Collections", item.Gen2Collections)
        writer.WriteNumber("declarationDiagnosticCount", item.DeclarationDiagnosticCount)
        writer.WriteNumber("totalDiagnosticCount", item.TotalDiagnosticCount)
        writer.WriteNumber("errorCount", item.ErrorCount)
        writer.WriteNumber("warningCount", item.WarningCount)
        writer.WriteStartObject("phases")
        WritePhase(writer, item.References)
        WritePhase(writer, item.Parse)
        WritePhase(writer, item.Declarations)
        WritePhase(writer, item.Bodies)
        WritePhase(writer, item.DisposePhase)
        writer.WriteEndObject()
        writer.WriteEndObject()
    }

    private func WritePhase(writer Utf8JsonWriter, phase PhaseStats) {
        writer.WriteStartObject(phase.Name)
        writer.WriteNumber("wallMs", Math.Round(phase.WallMs, 3))
        writer.WriteNumber("allocatedBytes", phase.AllocatedBytes)
        if phase.LiveManagedBytes >= 0 {
            writer.WriteNumber("liveManagedBytes", phase.LiveManagedBytes)
            writer.WriteNumber("retainedDeltaBytes", phase.RetainedDeltaBytes)
        }
        writer.WriteEndObject()
    }
}
