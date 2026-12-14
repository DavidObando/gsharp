// <copyright file="Issue6365TargetingPackOptionTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit
import Xunit.Abstractions

/// Issue #6365 and ADR-0208: `gsc /targetingpack:<dir>` takes framework effect trust from the build's
/// resolved targeting pack, not from the reference packs that the host .NET install has.
open class Issue6365TargetingPackOptionTests {
    private let output ITestOutputHelper

    init(output ITestOutputHelper) {
        this.output = output
    }

    @Fact
    func TargetingPackOption_IsRepeatableAndKeepsOrder() {
        let parsed = Program.ParseCommandLine([]string{"/targetingpack:first", "-targetingpack:second", "a.gs"})
        Assert.Equal([]string{"first", "second"}, parsed.TargetingPacks)
        Assert.Empty(Program.ParseCommandLine([]string{"a.gs"}).TargetingPacks)
    }

    @Fact
    func TargetingPackOption_RequiresAPath() {
        let error = Assert.Throws[Program.CommandLineException](
            () -> Program.ParseCommandLine([]string{"/targetingpack:", "a.gs"})
        )
        Assert.Contains("/targetingpack", error.Message)
    }

    @Fact
    func Driver_WithoutTheResolvedPack_LosesTheNarrowing() {
        using let pack = Issue6365TargetingPackFixture()
        let result = Compile(pack, includePack: false)
        Assert.NotEqual(0, result.Code)
        Assert.Contains(
            "Program.gs(${Issue6365TargetingPackFixture.DereferenceLine},",
            result.Output,
            StringComparison.Ordinal
        )
        Assert.Contains("error GS0158", result.Output, StringComparison.Ordinal)
    }

    @Fact
    func Driver_WithTheResolvedPack_KeepsTheNarrowing() {
        using let pack = Issue6365TargetingPackFixture()
        let result = Compile(pack, includePack: true)
        Assert.True(result.Code == 0, result.Output)
        Assert.DoesNotContain("GS0158", result.Output, StringComparison.Ordinal)
    }

    private func Compile(pack Issue6365TargetingPackFixture, includePack bool)(Code int32, Output string) {
        let source = Path.Combine(pack.Root, "Program.gs")
        File.WriteAllText(source, Issue6365TargetingPackFixture.Source)
        let lines = List[string]{"/target:library", "/out:" + Path.Combine(pack.Root, "Program.dll")}
        lines.AddRange(pack.ReferencePaths.Select((reference string) -> "/reference:" + reference))
        if includePack {
            lines.Add("/targetingpack:" + pack.PackRoot)
        }
        lines.Add(source)
        let responseFile = Path.Combine(pack.Root, "Program.rsp")
        File.WriteAllLines(responseFile, lines.Select((line string) -> "\"" + line + "\""))
        let start = ProcessStartInfo("dotnet"){
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }
        start.ArgumentList.Add(typeof(Program).Assembly.Location)
        start.ArgumentList.Add("@" + responseFile)
        using let process = Process.Start(start) ?? throw InvalidOperationException("Could not start dotnet.")
        let stdout = process.StandardOutput.ReadToEndAsync()
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(120_000) {
            process.Kill(entireProcessTree: true)
            Assert.Fail("gsc exceeded 120 seconds.")
        }
        let text = stdout.GetAwaiter().GetResult() + stderr.GetAwaiter().GetResult()
        output.WriteLine("exit: " + process.ExitCode.ToString() + "\n" + text)
        return (process.ExitCode, text)
    }
}
