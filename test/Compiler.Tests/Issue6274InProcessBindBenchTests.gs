// <copyright file="Issue6274InProcessBindBenchTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import System
import System.IO
import System.Linq
import System.Text.Json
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
            let phasesPath = Path.Combine(directory, "phases.json")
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
            Assert.Equal(
                0L,
                iterations[1].GetProperty("phases").GetProperty("references").GetProperty("allocatedBytes").GetInt64()
            )
        } finally {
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
}
