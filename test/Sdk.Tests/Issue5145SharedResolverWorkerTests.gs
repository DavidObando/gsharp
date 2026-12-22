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
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading
import Xunit
import Xunit.Abstractions

/// End-to-end worker and SDK tests for issue #5145:
/// - Consumer-independent resolver reuse across worker requests
/// - Friend vs non-friend isolation in both compilation orders
/// - Identical assembly names at distinct paths & in-place equal-length same-mtime rebuilds
/// - 50 alternating multi-project requests with flat retained heap
/// - GSharpUseSharedCompilation default=true and explicit false opt-out
open class Issue5145SharedResolverWorkerTests : IDisposable {
    private let outputHelper ITestOutputHelper
    private let directory string = Path.Combine(
        Environment.CurrentDirectory,
        "TestArtifacts",
        "issue5145-shared-resolver-" + Guid.NewGuid().ToString("N")
    )
    private let messages List[string] = List[string]()

    init(outputHelper ITestOutputHelper) {
        this.outputHelper = outputHelper
        Directory.CreateDirectory(directory)
    }

    func Dispose() {
        if Directory.Exists(directory) {
            Directory.Delete(directory, recursive: true)
        }
        GC.SuppressFinalize(this)
    }

    @Fact
    func FriendAndNonFriendProjects_CompiledInBothOrdersOnOneWorker_MatchStandaloneBytesAndDiagnostics() {
        let libDir = Path.Combine(directory, "targetlib")
        Directory.CreateDirectory(libDir)
        File.WriteAllText(Path.Combine(libDir, "TargetLib.gs"), `package TargetLib

@assembly: InternalsVisibleTo("FriendApp")

internal data class SecretData(Code int32)

public data class SharedData(PublicVal int32) {
    internal func SecretValue() int32 -> PublicVal + 42
}

internal class InternalHelper {
    shared {
        func Compute() int32 -> 99
    }
}
`)
        let libDll = Path.Combine(libDir, "TargetLib.dll")
        let (libExit, libDiag) = Standalone(
            libDir,
            []string{
                "/out:TargetLib.dll",
                "/target:library",
                "/assemblyname:TargetLib",
                "/deterministic",
                "TargetLib.gs"
            },
            Array.Empty[string]()
        )
        Assert.True(libExit == 0, libDiag)
        Assert.True(File.Exists(libDll))

        let friendDir = Path.Combine(directory, "friend")
        let strangerFailDir = Path.Combine(directory, "stranger-fail")
        let strangerPublicDir = Path.Combine(directory, "stranger-public")
        Directory.CreateDirectory(friendDir)
        Directory.CreateDirectory(strangerFailDir)
        Directory.CreateDirectory(strangerPublicDir)

        File.WriteAllText(Path.Combine(friendDir, "FriendApp.gs"), `package FriendApp
import TargetLib

public open class Runner {
    func Run() int32 {
        let s = SecretData(5)
        let d = SharedData(10)
        return s.Code + d.SecretValue() + InternalHelper.Compute()
    }
}
`)
        File.WriteAllText(Path.Combine(strangerFailDir, "StrangerFail.gs"), `package StrangerApp
import TargetLib

public open class Runner {
    func Run() int32 {
        let d = SharedData(10)
        return d.SecretValue() + InternalHelper.Compute()
    }
}
`)
        File.WriteAllText(Path.Combine(strangerPublicDir, "StrangerPublic.gs"), `package StrangerApp
import TargetLib

public open class Runner {
    func Run() int32 {
        let d = SharedData(10)
        return d.PublicVal
    }
}
`)

        let extraRefs = []string{libDll}
        let friendArgs = []string{
            "/out:FriendApp.dll",
            "/target:library",
            "/assemblyname:FriendApp",
            "/deterministic",
            "FriendApp.gs"
        }
        let strangerFailArgs = []string{
            "/out:StrangerApp.dll",
            "/target:library",
            "/assemblyname:StrangerApp",
            "/deterministic",
            "StrangerFail.gs"
        }
        let strangerPublicArgs = []string{
            "/out:StrangerApp.dll",
            "/target:library",
            "/assemblyname:StrangerApp",
            "/deterministic",
            "StrangerPublic.gs"
        }

        // Capture standalone ground truth.
        let (friendExpectedExit, friendExpectedDiag, friendExpectedBytes) = CaptureStandalone(
            friendDir,
            friendArgs,
            "FriendApp.dll",
            extraRefs
        )
        Assert.Equal(0, friendExpectedExit)
        let (failExpectedExit, failExpectedDiag, _failExpectedBytes) = CaptureStandalone(
            strangerFailDir,
            strangerFailArgs,
            "StrangerApp.dll",
            extraRefs
        )
        Assert.NotEqual(0, failExpectedExit)
        Assert.False(string.IsNullOrWhiteSpace(failExpectedDiag))
        let (pubExpectedExit, pubExpectedDiag, pubExpectedBytes) = CaptureStandalone(
            strangerPublicDir,
            strangerPublicArgs,
            "StrangerApp.dll",
            extraRefs
        )
        Assert.Equal(0, pubExpectedExit)

        let cases = [](
            Name string,
            Dir string,
            Args[]string,
            OutFile string,
            ExpectedExit int32,
            ExpectedDiag string,
            ExpectedBytes[]uint8
        ){
            (
                "friend",
                friendDir,
                friendArgs,
                "FriendApp.dll",
                friendExpectedExit,
                friendExpectedDiag,
                friendExpectedBytes
            ),
            (
                "stranger-fail",
                strangerFailDir,
                strangerFailArgs,
                "StrangerApp.dll",
                failExpectedExit,
                failExpectedDiag,
                Array.Empty[uint8]()
            ),
            (
                "stranger-public",
                strangerPublicDir,
                strangerPublicArgs,
                "StrangerApp.dll",
                pubExpectedExit,
                pubExpectedDiag,
                pubExpectedBytes
            )
        }

        // Run both orders (Friend -> Stranger and Stranger -> Friend), each on ONE reused worker PID.
        let orders = [][]int32{[]int32{0, 1, 2}, []int32{1, 2, 0}}
        let previousMeasure = Environment.GetEnvironmentVariable("GSHARP_MEASURE_PHASES")
        try {
            for var orderIndex = 0; orderIndex < orders.Length; orderIndex++ {
                let order = orders[orderIndex]
                let measureDir = Path.Combine(directory, "measure-order-$orderIndex")
                Directory.CreateDirectory(measureDir)
                Environment.SetEnvironmentVariable(
                    "GSHARP_MEASURE_PHASES",
                    Path.Combine(measureDir, "m-{pid}-{id}.json")
                )
                using let client = WorkerProcessClient()
                let pids = List[int32]()
                for var step = 0; step < order.Length; step++ {
                    let c = cases[order[step]]
                    let outPath = Path.Combine(c.Dir, c.OutFile)
                    if File.Exists(outPath) {
                        File.Delete(outPath)
                    }
                    let stdout = List[string]()
                    let stderr = List[string]()
                    let beforeCount = messages.Count
                    Assert.True(
                        client.TryRun(
                            CompilerPath(),
                            "--compiler-worker",
                            c.Dir,
                            WithReferences(c.Args, extraRefs),
                            1,
                            CancellationToken.None,
                            (line string) -> stdout.Add(line),
                            (line string) -> stderr.Add(line),
                            (line string) -> messages.Add(line),
                            out var workerExit
                        )
                    )
                    let completionLine = messages
                        .Skip(beforeCount)
                        .Single((m string) -> m.Contains("worker completed:"))
                    let (pid, _retained, _ws, retire) = ParseCompletion(completionLine)
                    Assert.False(retire)
                    pids.Add(pid)
                    Assert.Equal(c.ExpectedExit, workerExit)
                    Assert.Equal(c.ExpectedDiag, string.Join("\n", stdout.Concat(stderr)))
                    if c.ExpectedExit == 0 {
                        Assert.Equal[uint8](c.ExpectedBytes, File.ReadAllBytes(outPath))
                    }
                }
                Assert.Equal(1, pids.Distinct().Count())
                // Requests 2 and 3 must hit the worker resolver cache (at least 2 cache hits across 3 requests).
                var totalHits int64 = 0
                var totalMisses int64 = 0
                for reportFile in Directory.GetFiles(measureDir, "m-*.json") {
                    using let doc = JsonDocument.Parse(File.ReadAllText(reportFile))
                    let counters = doc.RootElement.GetProperty("Counters")
                    if counters.TryGetProperty("references.worker-cache-hits", out var hitsEl) {
                        totalHits += hitsEl.GetInt64()
                    }
                    if counters.TryGetProperty("references.worker-cache-misses", out var missesEl) {
                        totalMisses += missesEl.GetInt64()
                    }
                }
                Assert.Equal(int64(1), totalMisses)
                Assert.Equal(int64(2), totalHits)
            }
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_MEASURE_PHASES", previousMeasure)
        }
    }

    @Fact
    func AlternatingSameAssemblyNameReferences_AndInPlaceEqualLengthSameMtimeRebuild_MatchStandalone() {
        let dirA = Path.Combine(directory, "projA")
        let dirB = Path.Combine(directory, "projB")
        let libDirA = Path.Combine(directory, "libA")
        let libDirB = Path.Combine(directory, "libB")
        let libDirA2 = Path.Combine(directory, "libA2")
        Directory.CreateDirectory(dirA)
        Directory.CreateDirectory(dirB)
        Directory.CreateDirectory(libDirA)
        Directory.CreateDirectory(libDirB)
        Directory.CreateDirectory(libDirA2)

        File.WriteAllText(
            Path.Combine(libDirA, "SharedLib.gs"),
            "package SharedLib\npublic class MarkerAAAA {\n    shared {\n        func Tag() int32 -> 1111\n    }\n}\n"
        )
        File.WriteAllText(
            Path.Combine(libDirB, "SharedLib.gs"),
            "package SharedLib\npublic class MarkerBBBB {\n    shared {\n        func Tag() int32 -> 2222\n    }\n}\n"
        )
        File.WriteAllText(
            Path.Combine(libDirA2, "SharedLib.gs"),
            "package SharedLib\npublic class MarkerCCCC {\n    shared {\n        func Tag() int32 -> 3333\n    }\n}\n"
        )
        let libA = Path.Combine(libDirA, "SharedLib.dll")
        let libB = Path.Combine(libDirB, "SharedLib.dll")
        let libA2 = Path.Combine(libDirA2, "SharedLib.dll")
        for pair in[](Dir string, Source string){
            (libDirA, "SharedLib.gs"),
            (libDirB, "SharedLib.gs"),
            (libDirA2, "SharedLib.gs")
        } {
            let (exit, diag) = Standalone(
                pair.Dir,
                []string{
                    "/out:SharedLib.dll",
                    "/target:library",
                    "/assemblyname:SharedLib",
                    "/deterministic",
                    pair.Source
                },
                Array.Empty[string]()
            )
            Assert.True(exit == 0, diag)
        }

        File.WriteAllText(
            Path.Combine(dirA, "AppA.gs"),
            "package AppA\nimport SharedLib\npublic class UseA { func Get() int32 -> MarkerAAAA.Tag() }\n"
        )
        File.WriteAllText(
            Path.Combine(dirB, "AppB.gs"),
            "package AppB\nimport SharedLib\npublic class UseB { func Get() int32 -> MarkerBBBB.Tag() }\n"
        )

        let argsA = []string{"/out:AppA.dll", "/target:library", "/assemblyname:AppA", "/deterministic", "AppA.gs"}
        let argsB = []string{"/out:AppB.dll", "/target:library", "/assemblyname:AppB", "/deterministic", "AppB.gs"}
        let (expExitA, _expDiagA, expBytesA) = CaptureStandalone(dirA, argsA, "AppA.dll", []string{libA})
        let (expExitB, _expDiagB, expBytesB) = CaptureStandalone(dirB, argsB, "AppB.dll", []string{libB})
        Assert.Equal(0, expExitA)
        Assert.Equal(0, expExitB)

        using let client = WorkerProcessClient()
        let pids = List[int32]()
        // Alternate A -> B -> A -> B on ONE reused worker PID.
        for var round = 0; round < 2; round++ {
            for item in[](Dir string, Args[]string, Out string, Ref string, Bytes[]uint8){
                (dirA, argsA, "AppA.dll", libA, expBytesA),
                (dirB, argsB, "AppB.dll", libB, expBytesB)
            } {
                let outPath = Path.Combine(item.Dir, item.Out)
                if File.Exists(outPath) {
                    File.Delete(outPath)
                }
                let beforeCount = messages.Count
                Assert.True(
                    client.TryRun(
                        CompilerPath(),
                        "--compiler-worker",
                        item.Dir,
                        WithReferences(item.Args, []string{item.Ref}),
                        1,
                        CancellationToken.None,
                        (_ string) -> { },
                        (_ string) -> { },
                        (line string) -> messages.Add(line),
                        out var exit
                    )
                )
                Assert.Equal(0, exit)
                Assert.Equal[uint8](item.Bytes, File.ReadAllBytes(outPath))
                let completion = messages.Skip(beforeCount).Single((m string) -> m.Contains("worker completed:"))
                let (pid, _r, _w, retire) = ParseCompletion(completion)
                Assert.False(retire)
                pids.Add(pid)
            }
        }
        Assert.Equal(1, pids.Distinct().Count())

        // In-place equal-length, same-mtime overwrite of libA with libA2 (MarkerAAAA -> MarkerCCCC).
        let origLength = FileInfo(libA).Length
        let origMtime = File.GetLastWriteTimeUtc(libA)
        let replacementBytes = File.ReadAllBytes(libA2)
        Assert.Equal(origLength, int64(replacementBytes.Length))
        File.WriteAllBytes(libA, replacementBytes)
        File.SetLastWriteTimeUtc(libA, origMtime)
        Assert.Equal(origLength, FileInfo(libA).Length)
        Assert.Equal(origMtime, File.GetLastWriteTimeUtc(libA))

        // AppA referencing MarkerAAAA must now fail on the SAME worker PID (proving invalidation!).
        let stdoutAfter = List[string]()
        let stderrAfter = List[string]()
        let beforeAfter = messages.Count
        Assert.True(
            client.TryRun(
                CompilerPath(),
                "--compiler-worker",
                dirA,
                WithReferences(argsA, []string{libA}),
                1,
                CancellationToken.None,
                (line string) -> stdoutAfter.Add(line),
                (line string) -> stderrAfter.Add(line),
                (line string) -> messages.Add(line),
                out var afterFailExit
            )
        )
        Assert.NotEqual(0, afterFailExit)
        let (afterPid, _r2, _w2, afterRetire) = ParseCompletion(
            messages.Skip(beforeAfter).Single((m string) -> m.Contains("worker completed:"))
        )
        Assert.False(afterRetire)
        Assert.Equal(pids[0], afterPid)

        // Updating AppA to use MarkerCCCC must succeed and match standalone bytes on the SAME worker PID.
        File.WriteAllText(
            Path.Combine(dirA, "AppA.gs"),
            "package AppA\nimport SharedLib\npublic class UseA { func Get() int32 -> MarkerCCCC.Tag() }\n"
        )
        let (expExitA2, _expDiagA2, expBytesA2) = CaptureStandalone(dirA, argsA, "AppA.dll", []string{libA})
        Assert.Equal(0, expExitA2)
        File.Delete(Path.Combine(dirA, "AppA.dll"))
        let beforeUpdated = messages.Count
        Assert.True(
            client.TryRun(
                CompilerPath(),
                "--compiler-worker",
                dirA,
                WithReferences(argsA, []string{libA}),
                1,
                CancellationToken.None,
                (_ string) -> { },
                (_ string) -> { },
                (line string) -> messages.Add(line),
                out var updatedExit
            )
        )
        Assert.Equal(0, updatedExit)
        Assert.Equal[uint8](expBytesA2, File.ReadAllBytes(Path.Combine(dirA, "AppA.dll")))
        let (updatedPid, _r3, _w3, updatedRetire) = ParseCompletion(
            messages.Skip(beforeUpdated).Single((m string) -> m.Contains("worker completed:"))
        )
        Assert.False(updatedRetire)
        Assert.Equal(pids[0], updatedPid)
    }

    @Fact
    func FiftyAlternatingMultiProjectRequests_OnOneWorker_MaintainFlatRetainedHeap() {
        let projectCount = 3
        let totalRequests = 50
        let libPaths = [projectCount]string
        let projectDirs = [projectCount]string
        for var p = 0; p < projectCount; p++ {
            let lDir = Path.Combine(directory, "alt-lib-$p")
            let pDir = Path.Combine(directory, "alt-proj-$p")
            Directory.CreateDirectory(lDir)
            Directory.CreateDirectory(pDir)
            File.WriteAllText(
                Path.Combine(lDir, "Lib$p.gs"),
                "package Lib$p\npublic class Helper$p {\n    shared {\n        func Value() int32 -> ${100 + p}\n    }\n}\n"
            )
            let (exit, diag) = Standalone(
                lDir,
                []string{"/out:Lib$p.dll", "/target:library", "/assemblyname:Lib$p", "/deterministic", "Lib$p.gs"},
                Array.Empty[string]()
            )
            Assert.True(exit == 0, diag)
            libPaths[p] = Path.Combine(lDir, "Lib$p.dll")
            projectDirs[p] = pDir
        }

        let retainedSamples = List[int64](totalRequests)
        let pids = List[int32](totalRequests)
        let retireFlags = List[bool](totalRequests)
        using let client = WorkerProcessClient()

        for var i = 0; i < totalRequests; i++ {
            let p = i % projectCount
            let pDir = projectDirs[p]
            let srcName = "src_$i.gs"
            let outName = "out_$i.dll"
            File.WriteAllText(
                Path.Combine(pDir, srcName),
                "package AltProj$p\nimport Lib$p\npublic class Entry_$i { func Run() int32 -> Helper$p.Value() + $i }\n"
            )
            let args = []string{
                "/out:" + outName,
                "/target:library",
                "/assemblyname:AltProj$p",
                "/deterministic",
                srcName
            }
            let beforeCount = messages.Count
            Assert.True(
                client.TryRun(
                    CompilerPath(),
                    "--compiler-worker",
                    pDir,
                    WithReferences(args, []string{libPaths[p]}),
                    1,
                    CancellationToken.None,
                    (_ string) -> { },
                    (_ string) -> { },
                    (line string) -> messages.Add(line),
                    out var exit
                )
            )
            Assert.Equal(0, exit)
            let completion = messages.Skip(beforeCount).Single((m string) -> m.Contains("worker completed:"))
            let (pid, retained, workingSet, retire) = ParseCompletion(completion)
            pids.Add(pid)
            retainedSamples.Add(retained)
            retireFlags.Add(retire)
            outputHelper.WriteLine(
                "req=${i + 1} proj=$p pid=$pid retained=$retained workingSet=$workingSet retire=$retire"
            )
        }

        Assert.Equal(totalRequests, pids.Count)
        Assert.NotEmpty(retireFlags)
        Assert.All(retireFlags, (r bool) -> Assert.False(r))
        Assert.Equal(1, pids.Distinct().Count())

        let maxRetained = retainedSamples.Max()
        Assert.True(
            maxRetained < WorkerProtocol.MaxRetainedBytes,
            "Max retained heap $maxRetained exceeded worker cap ${WorkerProtocol.MaxRetainedBytes}."
        )
        let steady = retainedSamples.Skip(9).ToArray()
        let spread = steady.Max() - steady.Min()
        let spreadLimit = 32L * 1024L * 1024L
        Assert.True(
            spread <= spreadLimit,
            "Retained heap spread across alternating requests 10..50 was $spread bytes (limit=$spreadLimit)."
        )
        let earlyAvg = retainedSamples.Skip(9).Take(10).Average((v int64) -> float64(v))
        let lateAvg = retainedSamples.Skip(totalRequests - 10).Take(10).Average((v int64) -> float64(v))
        let driftLimit = float64(16L * 1024L * 1024L)
        Assert.True(
            lateAvg <= earlyAvg + driftLimit,
            "Retained heap drifted upward from earlyAvg=$earlyAvg to lateAvg=$lateAvg bytes."
        )
    }

    @Fact
    func SdkProps_EnablesSharedCompilationByDefault_AndFalseOptOutRunsStandalone() {
        let propsPath = Path.Combine(RepoRoot.SdkSourceDir, "build", "Gsharp.NET.Sdk.props")
        let taskAssembly = typeof(BuildTask).Assembly.Location
        let compiler = CompilerPath()
        let referencesXml = string.Join(
            "",
            RuntimeReferences()
                .OrderBy((p string) -> p, StringComparer.Ordinal)
                .Select((p string) -> "<Refs Include=\"$p\"/>")
        )
        File.WriteAllText(Path.Combine(directory, "input.gs"), "public open class Sample { func Value() int32 -> 42 }")
        for name in[]string{"first", "second"} {
            let xml = "<Project>\n" +
                "  <Import Project=\"$propsPath\"/>\n" +
                "  <UsingTask AssemblyFile=\"$taskAssembly\" TaskName=\"Gsharp.NET.Sdk.Tools.BuildTask\"/>\n" +
                "  <ItemGroup>\n" +
                "    <Sources Include=\"input.gs\"/>\n" +
                "    $referencesXml\n" +
                "  </ItemGroup>\n" +
                "  <Target Name=\"Build\">\n" +
                "    <BuildTask\n" +
                "      GsharpCompilerFullPath=\"$compiler\"\n" +
                "      OutputPath=\"out\"\n" +
                "      OutputName=\"$name\"\n" +
                "      TempOutputPath=\"obj\"\n" +
                "      TargetFramework=\"net10.0\"\n" +
                "      BasePath=\"$directory\"\n" +
                "      OutputType=\"Library\"\n" +
                "      Compile=\"@(Sources)\"\n" +
                "      References=\"@(Refs)\"\n" +
                "      ResponseFilePath=\"obj/$name.rsp\"\n" +
                "      UseSharedCompilation=\"$$(GSharpUseSharedCompilation)\"\n" +
                "      WorkerGrant=\"$$(GSharpWorkerGrant)\"\n" +
                "      Deterministic=\"true\"/>\n" +
                "  </Target>\n" +
                "</Project>\n"
            File.WriteAllText(Path.Combine(directory, "$name.proj"), xml)
        }
        let driver = Path.Combine(directory, "driver.proj")
        File.WriteAllText(driver, `<Project>
  <Target Name="Build">
    <MSBuild Projects="first.proj;second.proj" Targets="Build" BuildInParallel="false"/>
  </Target>
</Project>`)

        // Default (GSharpUseSharedCompilation omitted): must use ONE shared compiler worker.
        let (defaultExit, defaultLog) = RunMsBuild(driver, directory, Array.Empty[string]())
        Assert.True(defaultExit == 0, defaultLog)
        Assert.Contains("G# worker accepted request:", defaultLog)
        Assert.Contains("G# worker completed:", defaultLog)
        Assert.DoesNotContain("using standalone", defaultLog)
        let defaultPids = Regex
            .Matches(defaultLog, "G# worker completed: pid=(\\d+),")
            .Cast[Match]()
            .Select((m Match) -> m.Groups[1].Value)
            .ToArray()
        Assert.Equal(2, defaultPids.Length)
        Assert.Single(defaultPids.Distinct())
        let defaultFirstBytes = File.ReadAllBytes(Path.Combine(directory, "out", "first.dll"))
        let defaultSecondBytes = File.ReadAllBytes(Path.Combine(directory, "out", "second.dll"))

        // Explicit opt-out (-p:GSharpUseSharedCompilation=false): must run standalone and match bytes.
        Directory.Delete(Path.Combine(directory, "out"), recursive: true)
        let (optOutExit, optOutLog) = RunMsBuild(driver, directory, []string{"-p:GSharpUseSharedCompilation=false"})
        Assert.True(optOutExit == 0, optOutLog)
        Assert.DoesNotContain("G# worker accepted request:", optOutLog)
        Assert.DoesNotContain("G# worker completed:", optOutLog)
        Assert.Equal[uint8](defaultFirstBytes, File.ReadAllBytes(Path.Combine(directory, "out", "first.dll")))
        Assert.Equal[uint8](defaultSecondBytes, File.ReadAllBytes(Path.Combine(directory, "out", "second.dll")))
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

        private func WithReferences(arguments []string, extraReferences []string) []string -> arguments
            .Concat(
                RuntimeReferences()
                    .OrderBy((path string) -> path, StringComparer.Ordinal)
                    .Concat(extraReferences)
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

        private func CaptureStandalone(
            workingDirectory string,
            arguments []string,
            outFileName string,
            extraReferences []string
        )(Exit int32, Diagnostics string, Bytes[]uint8) {
            let (exit, diag) = Standalone(workingDirectory, arguments, extraReferences)
            let outPath = Path.Combine(workingDirectory, outFileName)
            let bytes = if exit == 0 {
                let data = File.ReadAllBytes(outPath)
                File.Delete(outPath)
                data
            } else {
                Array.Empty[uint8]()
            }
            return (exit, diag, bytes)
        }

        private func Standalone(workingDirectory string, arguments []string, extraReferences []string)(
            Exit int32,
            Diagnostics string
        ) {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                WorkingDirectory = workingDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.ArgumentList.Add(CompilerPath())
            for argument in WithReferences(arguments, extraReferences) {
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

        private func RunMsBuild(projectPath string, workingDirectory string, extraArgs []string)(
            Exit int32,
            Output string
        ) {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                WorkingDirectory = workingDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.ArgumentList.Add("msbuild")
            start.ArgumentList.Add(projectPath)
            start.ArgumentList.Add("-nr:false")
            start.ArgumentList.Add("-v:normal")
            for arg in extraArgs {
                start.ArgumentList.Add(arg)
            }
            using let deadline = CancellationTokenSource(60000)
            using let child = Process.Start(start) ?? throw InvalidOperationException("Cannot start dotnet msbuild.")
            let stdout = child.StandardOutput.ReadToEndAsync(deadline.Token)
            let stderr = child.StandardError.ReadToEndAsync(deadline.Token)
            var completed = false
            try {
                child.WaitForExitAsync(deadline.Token).GetAwaiter().GetResult()
                let text = stdout.GetAwaiter().GetResult() + "\n" + stderr.GetAwaiter().GetResult()
                completed = true
                return (child.ExitCode, text)
            } catch (ex OperationCanceledException) when deadline.IsCancellationRequested {
                throw TimeoutException("dotnet msbuild exceeded 60000 ms deadline.", ex)
            } finally {
                if !completed {
                    WorkerProcessClient.Kill(child)
                    child.WaitForExit(1000)
                }
            }
        }
    }
}
