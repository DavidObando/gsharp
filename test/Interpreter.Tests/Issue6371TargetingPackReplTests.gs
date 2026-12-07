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
