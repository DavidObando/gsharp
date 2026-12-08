// <copyright file="Issue6371TargetingPackReplTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Interpreter.Tests

import CoreDiagnostic = GSharp.Core.CodeAnalysis.Diagnostic
import GSharp.Repl
import GSharp.Repl.Engine
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6371 and ADR-0208 A5: `gsi` and `EmittedSessionEngine` take framework effect trust from
/// resolved targeting packs (`/targetingpack:<dir>`).
@Collection("ConsoleIo")
open class Issue6371TargetingPackReplTests {
    @Fact
    func EmittedSessionEngine_WithoutTargetingPack_ReportsNarrowingError() {
        // Control: proves the fixture pack images are not trusted by host discovery in the REPL.
        using let pack = Issue6365TargetingPackFixture()
        using let engine = EmittedSessionEngine(pack.ReferencePaths)
        let analysis = engine.AnalyzeEditor(ReplProbeSource)
        Assert.Contains(analysis.Diagnostics, (d EditorDiagnostic) -> d.Severity == 1 && d.Code == "GS0158")
        let cell = engine.Evaluate(ReplProbeSource)
        Assert.True(cell.HasError)
        AssertNarrowingLost(cell.Diagnostics)
    }

    @Fact
    func EmittedSessionEngine_WithTargetingPack_KeepsNarrowingInEvaluationChainingAndAnalysis() {
        using let pack = Issue6365TargetingPackFixture()
        using let engine = EmittedSessionEngine(pack.ReferencePaths, []string{pack.PackRoot})

        let analysis = engine.AnalyzeEditor(ReplProbeSource)
        Assert.DoesNotContain(analysis.Diagnostics, (d EditorDiagnostic) -> d.Severity == 1)

        let first = engine.Evaluate(ReplProbeSource)
        Assert.False(first.HasError, string.Join("; ", first.Diagnostics))

        let second = engine.Evaluate("var found Node? = nil\nProbe.Narrowed(Node(), out found)")
        Assert.False(second.HasError, string.Join("; ", second.Diagnostics))
        Assert.Equal(true, second.Value)
    }

    @Fact
    func GsiScript_WithoutTargetingPack_FailsWithNarrowingError() {
        using let pack = Issue6365TargetingPackFixture()
        let scriptPath = WriteScript(pack)
        let args = BuildScriptArgs(pack, scriptPath, targetingPackArg: nil)
        let result = Capture(() -> Program.Main(args))
        Assert.Equal(1, result.ExitCode)
        Assert.Contains("error GS0158", result.StandardError, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("/targetingpack:")
    @InlineData("--targetingpack=")
    func GsiScript_WithTargetingPack_KeepsNarrowingAndRuns(switchPrefix string) {
        using let pack = Issue6365TargetingPackFixture()
        let scriptPath = WriteScript(pack)
        let args = BuildScriptArgs(pack, scriptPath, targetingPackArg: switchPrefix + pack.PackRoot)
        let result = Capture(() -> Program.Main(args))
        Assert.True(result.ExitCode == 0, "stderr: ${result.StandardError}")
        Assert.Equal(string.Empty, result.StandardError)
        Assert.Equal("True${Environment.NewLine}", result.StandardOutput)
    }

    @Fact
    func GsiCli_EmptyTargetingPackOption_ReturnsError() {
        let result = Capture(() -> Program.Main([]string{"/targetingpack:"}))
        Assert.Equal(1, result.ExitCode)
        Assert.Contains("/targetingpack requires a path", result.StandardError, StringComparison.Ordinal)
    }

    @Fact
    func EmittedSessionEngine_PacksOnlyWithoutExplicitReferences_PreservesPackPolicyAcrossAnalysisChainingAndReset() {
        // PR #6436 review: packs-only session must apply pack trust consistently before cell 1, after
        // chaining submissions, and after Reset(), without host discovery leaking on initial analysis.
        using let pack = Issue6365TargetingPackFixture()
        using let engine = EmittedSessionEngine(nil, []string{pack.PackRoot})

        let initialAnalysis = engine.AnalyzeEditor(ReplProbeSource)
        Assert.Contains(initialAnalysis.Diagnostics, (d EditorDiagnostic) -> d.Severity == 1 && d.Code == "GS0158")

        let initialEval = engine.Evaluate(ReplProbeSource)
        Assert.True(initialEval.HasError)
        AssertNarrowingLost(initialEval.Diagnostics)

        let seed = engine.Evaluate("let x = 1")
        Assert.False(seed.HasError, string.Join("; ", seed.Diagnostics))

        let chainedAnalysis = engine.AnalyzeEditor(ReplProbeSource)
        Assert.Contains(chainedAnalysis.Diagnostics, (d EditorDiagnostic) -> d.Severity == 1 && d.Code == "GS0158")
        let chainedEval = engine.Evaluate(ReplProbeSource)
        Assert.True(chainedEval.HasError)
        AssertNarrowingLost(chainedEval.Diagnostics)

        engine.Reset()

        let postResetAnalysis = engine.AnalyzeEditor(ReplProbeSource)
        Assert.Contains(postResetAnalysis.Diagnostics, (d EditorDiagnostic) -> d.Severity == 1 && d.Code == "GS0158")
        let postResetEval = engine.Evaluate(ReplProbeSource)
        Assert.True(postResetEval.HasError)
        AssertNarrowingLost(postResetEval.Diagnostics)
    }

    @Fact
    func GsiScript_TransitiveSiblingDependency_ResolvesWithAndWithoutTargetingPack() {
        using let pack = Issue6365TargetingPackFixture()
        let depsDir = Path.Combine(pack.Root, "deps")
        Directory.CreateDirectory(depsDir)
        let depSrc = Path.Combine(depsDir, "Dep6371.gs")
        let depDll = Path.Combine(depsDir, "Dep6371.dll")
        File.WriteAllText(depSrc, `package Dep6371

class DepValue {
    func GetNumber() int32 -> 7
}`)
        let depCompile = Capture(
            () -> GSharp.Compiler.Program.Main([]string{"/target:library", "/out:" + depDll, depSrc})
        )
        Assert.True(depCompile.ExitCode == 0, depCompile.StandardOutput + depCompile.StandardError)

        let midSrc = Path.Combine(depsDir, "Mid6371.gs")
        let midDll = Path.Combine(depsDir, "Mid6371.dll")
        File.WriteAllText(midSrc, `package Mid6371

import Dep6371

class MidApi {
    shared {
        func Make() DepValue -> DepValue()
        func Answer() int32 -> Make().GetNumber() * 6
    }
}`)
        let midCompile = Capture(
            () -> GSharp.Compiler.Program.Main([]string{"/target:library", "/r:" + depDll, "/out:" + midDll, midSrc})
        )
        Assert.True(midCompile.ExitCode == 0, midCompile.StandardOutput + midCompile.StandardError)

        // 1) No targeting pack: /r:Mid6371.dll alone must still probe depsDir/Dep6371.dll.
        let noPackScript = Path.Combine(pack.Root, "no_pack_transitive.gs")
        File.WriteAllText(noPackScript, `import System
import Mid6371

let d = MidApi.Make()
Console.WriteLine(MidApi.Answer())`)
        let noPackResult = Capture(() -> Program.Main([]string{"/r:" + midDll, noPackScript}))
        Assert.True(noPackResult.ExitCode == 0, "stderr: ${noPackResult.StandardError}")
        Assert.Equal("42${Environment.NewLine}", noPackResult.StandardOutput)

        // 2) With targeting pack: /r:Mid6371.dll + pack references + /targetingpack: must resolve Dep6371.dll
        //    and keep narrowing.
        let withPackScript = Path.Combine(pack.Root, "with_pack_transitive.gs")
        File.WriteAllText(withPackScript, `import System
import System.Diagnostics.CodeAnalysis
import Mid6371

class Node {
    var Name string = ""
}

class Probe {
    shared {
        func TryGet(@NotNullWhen(true) out node Node?) bool {
            node = Node()
            return true
        }
        func Narrowed(other Node, @NotNullWhen(true) out node Node?) bool {
            if TryGet(out node) {
                return !object.ReferenceEquals(node, other) && node.Name == ""
            }
            return false
        }
    }
}

let d = MidApi.Make()
var found Node? = nil
Console.WriteLine(MidApi.Answer().ToString() + ":" + Probe.Narrowed(Node(), out found).ToString())`)
        let withPackArgs = List[string]{"/r:" + midDll}
        for reference in pack.ReferencePaths {
            withPackArgs.Add("/r:" + reference)
        }
        withPackArgs.Add("/targetingpack:" + pack.PackRoot)
        withPackArgs.Add(withPackScript)
        let withPackResult = Capture(() -> Program.Main(withPackArgs.ToArray()))
        Assert.True(withPackResult.ExitCode == 0, "stderr: ${withPackResult.StandardError}")
        Assert.Equal("42:True${Environment.NewLine}", withPackResult.StandardOutput)
    }

    @Fact
    func GsiScript_RebuiltTransitiveSiblingDependency_SeesUpdatedBytesInProcess() {
        using let pack = Issue6365TargetingPackFixture()
        let depsDir = Path.Combine(pack.Root, "rebuilt-deps")
        Directory.CreateDirectory(depsDir)
        let depSrc = Path.Combine(depsDir, "DepRebuild6371.gs")
        let depDll = Path.Combine(depsDir, "DepRebuild6371.dll")
        let midSrc = Path.Combine(depsDir, "MidRebuild6371.gs")
        let midDll = Path.Combine(depsDir, "MidRebuild6371.dll")

        // Build v1 of Dep + Mid.
        File.WriteAllText(depSrc, `package DepRebuild6371

class DepToken {
    func First() int32 -> 10
}`)
        let dep1 = Capture(() -> GSharp.Compiler.Program.Main([]string{"/target:library", "/out:" + depDll, depSrc}))
        Assert.True(dep1.ExitCode == 0, dep1.StandardOutput + dep1.StandardError)
        File.WriteAllText(midSrc, `package MidRebuild6371

import DepRebuild6371

class MidTokenApi {
    shared {
        func Make() DepToken -> DepToken()
    }
}`)
        let mid1 = Capture(
            () -> GSharp.Compiler.Program.Main([]string{"/target:library", "/r:" + depDll, "/out:" + midDll, midSrc})
        )
        Assert.True(mid1.ExitCode == 0, mid1.StandardOutput + mid1.StandardError)

        // First in-process gsi run with /targetingpack: loads DepRebuild6371.dll as a transitive sibling.
        let script1 = Path.Combine(pack.Root, "rebuild_1.gs")
        File.WriteAllText(script1, `import System
import MidRebuild6371

Console.WriteLine(MidTokenApi.Make().First())`)
        let args1 = List[string]{"/r:" + midDll}
        for reference in pack.ReferencePaths {
            args1.Add("/r:" + reference)
        }
        args1.Add("/targetingpack:" + pack.PackRoot)
        args1.Add(script1)
        let run1 = Capture(() -> Program.Main(args1.ToArray()))
        Assert.True(run1.ExitCode == 0, "run1 stderr: ${run1.StandardError}")
        Assert.Equal("10${Environment.NewLine}", run1.StandardOutput)
        // Reclaim run1's unloaded collectible AssemblyLoadContext so path-backed LoadFromAssemblyPath
        // does not observe the still-alive v1 PE mapping on run2.
        for var gcPass = 0; gcPass < 3; gcPass++ {
            GC.Collect()
            GC.WaitForPendingFinalizers()
        }

        // Rebuild Dep atomically (new inode, matching MSBuild/compiler output replacement) adding Second();
        // second in-process run must NOT see stale cached bytes from SharedHostAssemblyBytes.
        File.WriteAllText(depSrc, `package DepRebuild6371

class DepToken {
    func First() int32 -> 10
    func Second() int32 -> 99
}`)
        let depNext = depDll + ".next"
        let dep2 = Capture(
            () -> GSharp
                .Compiler
                .Program
                .Main([]string{"/target:library", "/assemblyname:DepRebuild6371", "/out:" + depNext, depSrc})
        )
        Assert.True(dep2.ExitCode == 0, dep2.StandardOutput + dep2.StandardError)
        File.Move(depNext, depDll, overwrite: true)

        let script2 = Path.Combine(pack.Root, "rebuild_2.gs")
        File.WriteAllText(script2, `import System
import MidRebuild6371

Console.WriteLine(MidTokenApi.Make().Second())`)
        let args2 = List[string]{"/r:" + midDll}
        for reference in pack.ReferencePaths {
            args2.Add("/r:" + reference)
        }
        args2.Add("/targetingpack:" + pack.PackRoot)
        args2.Add(script2)
        let run2 = Capture(() -> Program.Main(args2.ToArray()))
        Assert.True(run2.ExitCode == 0, "run2 stderr: ${run2.StandardError}")
        Assert.Equal("99${Environment.NewLine}", run2.StandardOutput)
    }

    @Fact
    func GsiScript_ReferenceAssemblyTransitiveSibling_ResolvesAtBindTime() {
        using let pack = Issue6365TargetingPackFixture()
        let refDir = Path.Combine(pack.Root, "ref-deps")
        Directory.CreateDirectory(refDir)
        let depSrc = Path.Combine(refDir, "DepRef6371.gs")
        let depOut = Path.Combine(refDir, "DepRef6371.impl.dll")
        let depRef = Path.Combine(refDir, "DepRef6371.dll")
        File.WriteAllText(depSrc, `package DepRef6371

class DepRefItem {
    func Count() int32 -> 5
}`)
        let depCompile = Capture(
            () -> GSharp
                .Compiler
                .Program
                .Main(
                []string{"/target:library", "/assemblyname:DepRef6371", "/out:" + depOut, "/refout:" + depRef, depSrc}
            )
        )
        Assert.True(depCompile.ExitCode == 0, depCompile.StandardOutput + depCompile.StandardError)

        let midSrc = Path.Combine(refDir, "MidRef6371.gs")
        let midOut = Path.Combine(refDir, "MidRef6371.impl.dll")
        let midRef = Path.Combine(refDir, "MidRef6371.dll")
        File.WriteAllText(midSrc, `package MidRef6371

import DepRef6371

class MidRefApi {
    shared {
        func Get() DepRefItem -> DepRefItem()
    }
}`)
        let midCompile = Capture(
            () -> GSharp
                .Compiler
                .Program
                .Main(
                []string{
                    "/target:library",
                    "/assemblyname:MidRef6371",
                    "/r:" + depRef,
                    "/out:" + midOut,
                    "/refout:" + midRef,
                    midSrc
                }
            )
        )
        Assert.True(midCompile.ExitCode == 0, midCompile.StandardOutput + midCompile.StandardError)

        // Declaration-only script referencing MidRef6371.dll (reference assembly) whose transitive
        // sibling DepRef6371.dll is also a reference assembly in refDir.
        let script = Path.Combine(pack.Root, "ref_sibling.gs")
        File.WriteAllText(script, `import MidRef6371

func Probe() int32 -> MidRefApi.Get().Count()`)
        let result = Capture(() -> Program.Main([]string{"/r:" + midRef, script}))
        Assert.True(result.ExitCode == 0, "stderr: ${result.StandardError}")
    }

    @Fact
    func GsiScript_ReferencedAssembly_PreservesAssemblyLocation() {
        using let pack = Issue6365TargetingPackFixture()
        let dir = Path.Combine(pack.Root, "loc-probe")
        Directory.CreateDirectory(dir)
        let libSrc = Path.Combine(dir, "LocProbe6371.gs")
        let libDll = Path.Combine(dir, "LocProbe6371.dll")
        File.WriteAllText(libSrc, `package LocProbe6371

class LocMarker { }`)
        let compile = Capture(() -> GSharp.Compiler.Program.Main([]string{"/target:library", "/out:" + libDll, libSrc}))
        Assert.True(compile.ExitCode == 0, compile.StandardOutput + compile.StandardError)

        let script = Path.Combine(pack.Root, "loc_script.gs")
        File.WriteAllText(script, `import System
import LocProbe6371

Console.WriteLine(typeof(LocMarker).Assembly.Location)`)
        let result = Capture(() -> Program.Main([]string{"/r:" + libDll, script}))
        Assert.True(result.ExitCode == 0, "stderr: ${result.StandardError}")
        Assert.Equal(Path.GetFullPath(libDll) + Environment.NewLine, result.StandardOutput)
    }

    shared {
        private const ReplProbeSource string = `import System.Diagnostics.CodeAnalysis

class Node {
    var Name string = ""
}

class Probe {
    shared {
        func TryGet(@NotNullWhen(true) out node Node?) bool {
            node = Node()
            return true
        }
        func Narrowed(other Node, @NotNullWhen(true) out node Node?) bool {
            if TryGet(out node) {
                return !object.ReferenceEquals(node, other) && node.Name == ""
            }
            return false
        }
    }
}`

        private const ScriptSource string = `import System
import System.Diagnostics.CodeAnalysis

class Node {
    var Name string = ""
}

class Probe {
    shared {
        func TryGet(@NotNullWhen(true) out node Node?) bool {
            node = Node()
            return true
        }
        func Narrowed(other Node, @NotNullWhen(true) out node Node?) bool {
            if TryGet(out node) {
                return !object.ReferenceEquals(node, other) && node.Name == ""
            }
            return false
        }
    }
}

var found Node? = nil
Console.WriteLine(Probe.Narrowed(Node(), out found))`

        private func WriteScript(pack Issue6365TargetingPackFixture) string {
            let scriptPath = Path.Combine(pack.Root, "script.gs")
            File.WriteAllText(scriptPath, ScriptSource)
            return scriptPath
        }

        private func BuildScriptArgs(
            pack Issue6365TargetingPackFixture,
            scriptPath string,
            targetingPackArg string?
        )[]string {
            let args = List[string]()
            for reference in pack.ReferencePaths {
                args.Add("/r:" + reference)
            }
            if targetingPackArg != nil {
                args.Add(targetingPackArg)
            }
            args.Add(scriptPath)
            return args.ToArray()
        }

        private func AssertNarrowingLost(diagnostics IReadOnlyList[CoreDiagnostic]) {
            let errors = diagnostics.Where((diagnostic CoreDiagnostic) -> diagnostic.IsError).ToArray()
            let error = Assert.Single(errors)
            Assert.Equal("GS0158", error.Id)
        }

        private func Capture(action() -> int32)(ExitCode int32, StandardOutput string, StandardError string) {
            using let stdout = StringWriter{NewLine: Environment.NewLine}
            using let stderr = StringWriter{NewLine: Environment.NewLine}
            let previousOut = Console.Out
            let previousError = Console.Error
            var exitCode int32
            try {
                Console.SetOut(stdout)
                Console.SetError(stderr)
                exitCode = action()
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (
                exitCode,
                stdout.ToString().ReplaceLineEndings(Environment.NewLine),
                stderr.ToString().ReplaceLineEndings(Environment.NewLine)
            )
        }
    }
}
