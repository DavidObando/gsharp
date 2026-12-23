// <copyright file="Issue6274InProcessBindBenchTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Text.Json
import System.Threading
import Xunit

class Issue6274InProcessBindBenchTests {
    @Fact
    func InProcessBindBench_MeasuresPhasesMemoryAndReclamation() {
        let directory = Path.Combine(AppContext.BaseDirectory, "inprocess-bind-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let originalOut = Console.Out
        let originalError = Console.Error
        let previousPhases = Environment.GetEnvironmentVariable("GSHARP_MEASURE_PHASES")
        try {
            let sourceA = Path.Combine(directory, "Model.gs")
            let sourceB = Path.Combine(directory, "Service.gs")
            let rspPath = Path.Combine(directory, "project.rsp")
            let reportPath = Path.Combine(directory, "bind-report.json")
            let phasesPath = Path.Combine(directory, "nested", "phases", "phases.json")
            File.WriteAllText(sourceA, `package BenchSample

struct Counter {
    var Value int32
    func Next() int32 -> Value + 1
}
`)
            File.WriteAllText(sourceB, `package BenchSample

func Compute(c Counter) int32 -> c.Next() + 10
`)
            File.WriteAllText(rspPath, "/target:library\n/assemblyname:BenchSample\n" + sourceA + "\n" + sourceB + "\n")
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)
            Environment.SetEnvironmentVariable("GSHARP_MEASURE_PHASES", phasesPath)

            let exitCode = Program.Main(
                []string{"--bench-inprocess-bind", "--memory-profile", "--report", reportPath, "@" + rspPath}
            )
            Assert.Equal(0, exitCode)
            Assert.True(File.Exists(reportPath))
            Assert.True(File.Exists(phasesPath))

            using let json = JsonDocument.Parse(File.ReadAllText(reportPath))
            let root = json.RootElement
            Assert.Equal(1, root.GetProperty("schemaVersion").GetInt32())
            Assert.Equal("BenchSample", root.GetProperty("assemblyName").GetString())
            Assert.Equal(2, root.GetProperty("sourceCount").GetInt32())
            Assert.Equal(0, root.GetProperty("errorCount").GetInt32())
            Assert.True(root.GetProperty("methodCount").GetInt32() >= 2)
            Assert.True(root.GetProperty("wallMs").GetDouble() > 0.0)
            Assert.True(root.GetProperty("peakManagedBytes").GetInt64() > 0L)
            Assert.Equal(10, root.GetProperty("peakSampleIntervalMs").GetInt32())
            Assert.True(root.GetProperty("peakSampleCount").GetInt64() >= 2L)
            Assert.True(root.GetProperty("liveManagedBytes").GetInt64() > 0L)
            Assert.True(root.GetProperty("allocatedBytes").GetInt64() > 0L)

            let iterations = root.GetProperty("iterations").EnumerateArray().ToArray()
            Assert.Single(iterations)
            let iter0 = iterations[0]
            Assert.True(iter0.GetProperty("compilationReclaimed").GetBoolean())
            Assert.True(iter0.GetProperty("syntaxTreeReclaimed").GetBoolean())
            Assert.True(iter0.GetProperty("globalScopeReclaimed").GetBoolean())
            Assert.True(iter0.GetProperty("boundProgramReclaimed").GetBoolean())
            Assert.True(iter0.GetProperty("afterClearProcessCachesManagedBytes").GetInt64() > 0L)

            let phases = iter0.GetProperty("phases")
            for name in[]string{"references", "parse", "declarations", "bodies", "dispose"} {
                Assert.True(phases.TryGetProperty(name, out var phase))
                Assert.True(phase.GetProperty("wallMs").GetDouble() >= 0.0)
                Assert.True(phase.GetProperty("allocatedBytes").GetInt64() >= 0L)
                if name != "dispose" {
                    Assert.True(phase.GetProperty("liveManagedBytes").GetInt64() > 0L)
                }
            }
        } finally {
            Console.SetOut(originalOut)
            Console.SetError(originalError)
            Environment.SetEnvironmentVariable("GSHARP_MEASURE_PHASES", previousPhases)
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func InProcessBindBench_ReuseResolver_ReusesResolverOnSecondIteration() {
        let directory = Path.Combine(AppContext.BaseDirectory, "inprocess-reuse-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let originalOut = Console.Out
        let originalError = Console.Error
        try {
            let source = Path.Combine(directory, "Single.gs")
            let reportPath = Path.Combine(directory, "reuse-report.json")
            File.WriteAllText(source, "package ReuseSample\nfunc Value() int32 -> 7\n")
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)

            let exitCode = Program.Main(
                []string{
                    "--bench-inprocess-bind",
                    "--iterations",
                    "2",
                    "--reuse-resolver",
                    "--report",
                    reportPath,
                    "/target:library",
                    source
                }
            )
            Assert.Equal(0, exitCode)
            using let json = JsonDocument.Parse(File.ReadAllText(reportPath))
            let iterations = json.RootElement.GetProperty("iterations").EnumerateArray().ToArray()
            Assert.Equal(2, iterations.Length)
            Assert.False(iterations[0].GetProperty("reusedResolver").GetBoolean())
            Assert.True(iterations[1].GetProperty("reusedResolver").GetBoolean())
            Assert.False(iterations[0].GetProperty("resolverReclaimed").GetBoolean())
            Assert.True(iterations[1].GetProperty("resolverReclaimed").GetBoolean())
            Assert.Equal(
                0L,
                iterations[1].GetProperty("phases").GetProperty("references").GetProperty("allocatedBytes").GetInt64()
            )
            Assert.Equal(
                0.0,
                iterations[1].GetProperty("phases").GetProperty("references").GetProperty("wallMs").GetDouble()
            )
        } finally {
            Console.SetOut(originalOut)
            Console.SetError(originalError)
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func InProcessBindBench_ReuseResolver_ReportsZeroReferenceAllocationsUnderConcurrentNoise() {
        let directory = Path.Combine(AppContext.BaseDirectory, "inprocess-reuse-noise-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let originalOut = Console.Out
        let originalError = Console.Error
        var stopNoise = 0
        let noiseThread = Thread(
            () -> {
                while Volatile.Read(&stopNoise) == 0 {
                    let _ = [64]byte
                    Thread.SpinWait(10)
                }
            }
        )
        noiseThread.IsBackground = true
        try {
            let source = Path.Combine(directory, "Single.gs")
            let reportPath = Path.Combine(directory, "reuse-noise-report.json")
            File.WriteAllText(source, "package ReuseNoise\nfunc Value() int32 -> 7\n")
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)

            noiseThread.Start()
            let exitCode = Program.Main(
                []string{
                    "--bench-inprocess-bind",
                    "--iterations",
                    "8",
                    "--reuse-resolver",
                    "--report",
                    reportPath,
                    "/target:library",
                    source
                }
            )
            Assert.Equal(0, exitCode)
            using let json = JsonDocument.Parse(File.ReadAllText(reportPath))
            let iterations = json.RootElement.GetProperty("iterations").EnumerateArray().ToArray()
            Assert.Equal(8, iterations.Length)
            for var i = 1; i < iterations.Length; i++ {
                Assert.True(iterations[i].GetProperty("reusedResolver").GetBoolean())
                let refs = iterations[i].GetProperty("phases").GetProperty("references")
                Assert.Equal(0L, refs.GetProperty("allocatedBytes").GetInt64())
                Assert.Equal(0.0, refs.GetProperty("wallMs").GetDouble())
            }
        } finally {
            Volatile.Write(&stopNoise, 1)
            if noiseThread.IsAlive {
                noiseThread.Join(1000)
            }
            Console.SetOut(originalOut)
            Console.SetError(originalError)
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func InProcessBindBench_FailsClosedOnCompilerErrors() {
        let directory = Path.Combine(AppContext.BaseDirectory, "inprocess-err-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let originalOut = Console.Out
        let originalError = Console.Error
        try {
            let source = Path.Combine(directory, "Broken.gs")
            let reportPath = Path.Combine(directory, "err-report.json")
            File.WriteAllText(source, "package BrokenSample\nfunc Bad() int32 -> \"not an int\"\n")
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)

            let exitCode = Program.Main(
                []string{"--bench-inprocess-bind", "--report", reportPath, "/target:library", source}
            )
            Assert.NotEqual(0, exitCode)
            Assert.True(File.Exists(reportPath))
            using let json = JsonDocument.Parse(File.ReadAllText(reportPath))
            Assert.True(json.RootElement.GetProperty("errorCount").GetInt32() > 0)
            Assert.Contains("failed with compiler errors", stderr.ToString())
        } finally {
            Console.SetOut(originalOut)
            Console.SetError(originalError)
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func HeapWatermark_CapturesMidWindowAllocationSpikeBeforeEnd() {
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        GC.WaitForPendingFinalizers()
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        let baseline = GC.GetTotalMemory(forceFullCollection: false)

        using let watermark = InProcessBindBench.HeapWatermark(intervalMs: 5)
        watermark.Start()
        AllocateTransientSpikeAndHold(16 * 1024 * 1024, holdMs: 60)
        // Reclaim the transient spike before stopping the sampler so boundary-only sampling misses it.
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        GC.WaitForPendingFinalizers()
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        watermark.Dispose()

        Assert.True(watermark.SampleCount >= 4L, "Expected periodic background samples during the window.")
        Assert.True(
            watermark.PeakManagedBytes >= baseline + int64(12 * 1024 * 1024),
            "Expected periodic peak sampler to observe transient 16 MiB spike (baseline=$baseline, peak=${watermark.PeakManagedBytes})."
        )
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func AllocateTransientSpikeAndHold(bytes int32, holdMs int32) {
        let buffer = [bytes]uint8
        for var i = 0; i < buffer.Length; i += 4096 {
            buffer[i] = 1
        }
        Thread.Sleep(holdMs)
        GC.KeepAlive(buffer)
    }

    @Fact
    func InProcessBindBench_NonReuseMode_SeparatesCompilationDisposeFromResolverDispose() {
        let directory = Path.Combine(AppContext.BaseDirectory, "inprocess-sep-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let originalOut = Console.Out
        let originalError = Console.Error
        try {
            let source = Path.Combine(directory, "Sep.gs")
            let rspPath = Path.Combine(directory, "sep.rsp")
            let reportPath = Path.Combine(directory, "sep-report.json")
            File.WriteAllText(source, `package SepSample
import System
import System.Collections.Generic
import System.Linq

func Run(items List[int32]) int32 -> items.Sum()
`)
            let rspLines = List[string]{"/target:library", "/assemblyname:SepSample"}
            for dll in HostRuntime
                .Assemblies()
                .Where(
                    (path string) -> Path.GetFileName(path).StartsWith("System", StringComparison.OrdinalIgnoreCase)
                ) {
                rspLines.Add("/r:\"" + dll + "\"")
            }
            rspLines.Add(source)
            File.WriteAllLines(rspPath, rspLines)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            Console.SetOut(stdout)
            Console.SetError(stderr)

            let exitCode = Program.Main(
                []string{"--bench-inprocess-bind", "--memory-profile", "--report", reportPath, "@" + rspPath}
            )
            Assert.Equal(0, exitCode)
            using let json = JsonDocument.Parse(File.ReadAllText(reportPath))
            let iter0 = json.RootElement.GetProperty("iterations")[0]
            let afterComp = iter0.GetProperty("afterCompilationDisposeManagedBytes").GetInt64()
            let afterFull = iter0.GetProperty("afterFullDisposeManagedBytes").GetInt64()
            Assert.True(iter0.GetProperty("compilationReclaimed").GetBoolean())
            Assert.True(iter0.GetProperty("resolverReclaimed").GetBoolean())
            Assert.True(
                afterComp - afterFull >= int64(1024 * 1024),
                "Expected resolver disposal to reclaim at least 1 MiB beyond compilation-only disposal (afterComp=$afterComp, afterFull=$afterFull)."
            )
        } finally {
            Console.SetOut(originalOut)
            Console.SetError(originalError)
            Directory.Delete(directory, recursive: true)
        }
    }
}
