// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Sdk.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Workers
import Gsharp.NET.Sdk.Tools
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text.RegularExpressions
import System.Threading
import Xunit
import Xunit.Abstractions

/// Verifies 50 consecutive compiler-worker requests retain flat heap and match standalone output (#5134).
open class Issue5134WorkerRequestCapTests : IDisposable {
    private let outputHelper ITestOutputHelper
    private let directory string = Path.Combine(
        Environment.CurrentDirectory,
        "TestArtifacts",
        "issue5134-worker-cap-" + Guid.NewGuid().ToString("N")
    )
    private let messages List[string] = List[string]()
    private let client WorkerProcessClient = WorkerProcessClient()

    init(outputHelper ITestOutputHelper) {
        this.outputHelper = outputHelper
        Directory.CreateDirectory(directory)
    }

    func Dispose() {
        client.Dispose()
        if Directory.Exists(directory) {
            Directory.Delete(directory, recursive: true)
        }
        GC.SuppressFinalize(this)
    }

    @Fact
    func FiftyConsecutiveWorkerRequests_MaintainFlatRetainedHeapAndStandaloneParity() {
        let totalRequests = 50
        let retainedSamples = List[int64](totalRequests)
        let pids = List[int32](totalRequests)
        let retireFlags = List[bool](totalRequests)
        let compiler = CompilerPath()

        for var i = 0; i < totalRequests; i++ {
            let sourceName = "sample_$i.gs"
            let outName = "sample_$i.dll"
            let isNegativeProbeCase = (i % 10) == 9
            let source = if isNegativeProbeCase {
                "package P5134\nopen class Bad_$i {\n    func Run(o object) int32 -> o.MissingProbe5134_$i()\n}\n"
            } else {
                "package P5134\nimport System.Collections.Generic\nopen class Good_$i {\n    func Run() int32 {\n        let xs = List[int32]()\n        xs.Add($i)\n        return xs.Count\n    }\n}\n"
            }
            File.WriteAllText(Path.Combine(directory, sourceName), source)

            let arguments = []string{"/out:" + outName, "/target:library", "/deterministic", sourceName}
            let output = List[string]()
            let errors = List[string]()
            let beforeCount = messages.Count
            Assert.True(
                client.TryRun(
                    compiler,
                    "--compiler-worker",
                    directory,
                    WithReferences(arguments),
                    1,
                    CancellationToken.None,
                    (line string) -> output.Add(line),
                    (line string) -> errors.Add(line),
                    (line string) -> messages.Add(line),
                    out var workerExit
                )
            )
            let expectedExit = if isNegativeProbeCase {
                1
            } else {
                0
            }
            Assert.Equal(expectedExit, workerExit)

            // Spot-check byte-identical output and diagnostics against standalone gsc across the single worker lifetime.
            if i == 0 || i == 9 || i == 25 || i == 49 {
                let workerDiagnostics = string.Join("\n", output.Concat(errors))
                let workerBytes = if workerExit == 0 {
                    File.ReadAllBytes(Path.Combine(directory, outName))
                } else {
                    Array.Empty[uint8]()
                }
                if File.Exists(Path.Combine(directory, outName)) {
                    File.Delete(Path.Combine(directory, outName))
                }
                let (standaloneExit, standaloneDiagnostics) = Standalone(directory, arguments)
                Assert.Equal(standaloneExit, workerExit)
                Assert.Equal(standaloneDiagnostics, workerDiagnostics)
                if workerExit == 0 {
                    Assert.Equal[uint8](workerBytes, File.ReadAllBytes(Path.Combine(directory, outName)))
                }
            }

            let completionLine = messages.Skip(beforeCount).Single((m string) -> m.Contains("worker completed:"))
            let (pid, retained, workingSet, retire) = ParseCompletion(completionLine)
            pids.Add(pid)
            retainedSamples.Add(retained)
            retireFlags.Add(retire)
            outputHelper.WriteLine("req=${i + 1} pid=$pid retained=$retained workingSet=$workingSet retire=$retire")
        }

        Assert.Equal(totalRequests, retainedSamples.Count)
        Assert.Equal(totalRequests, pids.Count)
        Assert.Equal(totalRequests, retireFlags.Count)

        // All 50 consecutive requests must reuse one single worker PID without retiring (#5134).
        let workerPid = pids[0]
        Assert.NotEmpty(retireFlags)
        Assert.All(retireFlags, (retire bool) -> Assert.False(retire))
        Assert.NotEmpty(pids)
        Assert.All(pids, (pid int32) -> Assert.Equal(workerPid, pid))
        Assert.Equal(1, pids.Distinct().Count())

        // Verify retained heap stays flat and well below MaxRetainedBytes across requests 10..50.
        let maxRetained = retainedSamples.Max()
        Assert.True(
            maxRetained < WorkerProtocol.MaxRetainedBytes,
            "Max retained heap $maxRetained exceeded worker budget ${WorkerProtocol.MaxRetainedBytes}."
        )
        let steadySamples = retainedSamples.Skip(9).ToArray()
        Assert.Equal(totalRequests - 9, steadySamples.Length)
        let steadyMin = steadySamples.Min()
        let steadyMax = steadySamples.Max()
        let steadyDelta = steadyMax - steadyMin
        let steadyDeltaLimit = 32L * 1024L * 1024L
        Assert.True(
            steadyDelta <= steadyDeltaLimit,
            "Retained heap spread across requests 10..50 was $steadyDelta bytes (min=$steadyMin, max=$steadyMax, limit=$steadyDeltaLimit)."
        )
        let earlyWindow = retainedSamples.Skip(9).Take(10).ToArray()
        let lateWindow = retainedSamples.Skip(totalRequests - 10).Take(10).ToArray()
        Assert.NotEmpty(earlyWindow)
        Assert.NotEmpty(lateWindow)
        let earlyAvg = earlyWindow.Average((v int64) -> float64(v))
        let lateAvg = lateWindow.Average((v int64) -> float64(v))
        let driftLimit = float64(16L * 1024L * 1024L)
        Assert.True(
            lateAvg <= earlyAvg + driftLimit,
            "Retained heap drifted upward across requests 10..50 from earlyAvg=$earlyAvg to lateAvg=$lateAvg bytes."
        )
    }

    shared {
        private let CompletionPattern Regex = Regex(
            "pid=(\\d+), retained=(\\d+) bytes, workingSet=(\\d+) bytes, retire=(True|False)",
            RegexOptions.CultureInvariant
        )

        private func ParseCompletion(line string)(Pid int32, Retained int64, WorkingSet int64, Retire bool) {
            let match = CompletionPattern.Match(line)
            Assert.True(match.Success, "Unexpected worker completion format: $line")
            return (
                int32.Parse(match.Groups[1].Value),
                int64.Parse(match.Groups[2].Value),
                int64.Parse(match.Groups[3].Value),
                bool.Parse(match.Groups[4].Value)
            )
        }

        private func WithReferences(arguments []string) []string -> arguments
            .Concat(
                RuntimeReferences()
                    .OrderBy((path string) -> path, StringComparer.Ordinal)
                    .Select((path string) -> "/r:" + path)
            )
            .ToArray()

        private func RuntimeReferences() []string {
            let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)
            let paths = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Where(
                    (path string) -> string.Equals(
                        Path.GetDirectoryName(path),
                        runtime,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                .ToArray()
            Assert.NotEmpty(paths)
            return paths
        }

        private func CompilerPath() string {
            let configuration = Directory.GetParent(Path.GetDirectoryName(typeof(Program).Assembly.Location) ?? ".")
            let path = Path.Combine(configuration?.FullName ?? ".", "Compiler", "gsc.dll")
            Assert.True(File.Exists(path), path)
            return path
        }

        private func Standalone(directory string, arguments []string)(Exit int32, Diagnostics string) {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                WorkingDirectory = directory,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.ArgumentList.Add(CompilerPath())
            for argument in WithReferences(arguments) {
                start.ArgumentList.Add(argument)
            }
            using let deadline = CancellationTokenSource(30000)
            using let child = Process.Start(start) ??
                throw InvalidOperationException("Cannot start standalone compiler.")
            let stdout = child.StandardOutput.ReadToEndAsync(deadline.Token)
            let stderr = child.StandardError.ReadToEndAsync(deadline.Token)
            var completed = false
            try {
                child.WaitForExitAsync(deadline.Token).GetAwaiter().GetResult()
                let output = stdout.GetAwaiter().GetResult()
                let errors = stderr.GetAwaiter().GetResult()
                completed = true
                let lines = (output + errors).Replace("\r\n", "\n").TrimEnd('\n')
                return (child.ExitCode, lines)
            } catch (ex OperationCanceledException) when deadline.IsCancellationRequested {
                throw TimeoutException("Standalone compiler ${child.Id} exceeded its 30000 ms deadline.", ex)
            } finally {
                if !completed {
                    WorkerProcessClient.Kill(child)
                    child.WaitForExit(1000)
                }
            }
        }
    }
}
