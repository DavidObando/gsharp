// <copyright file="Issue6318IncrementDecrementOperatorDeclarationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import Xunit

/// Regression tests for issue #6318: user-defined C# increment/decrement
/// operator declarations (`++`, `--`, `checked ++`, `checked --`, and C# 14
/// instance `++`/`--`) have no G# declaration form (`OperatorNames` maps
/// binary, unary `+ - ! ~`, and compound-assignment tokens only).
///
/// The translator must reject them specifically and early with
/// `CS2GS-UNSUPPORTED-OPERATOR` anchored at the offending declaration instead
/// of emitting unparseable G# that reaches `CS2GS-ROUNDTRIP`, while keeping
/// supported neighboring operators intact.
@Collection("IlVerifyPipeline")
open class Issue6318IncrementDecrementOperatorDeclarationTests {
    @Fact
    func Issue6318Repro_ReportsSpecificUnsupportedOperatorDiagnostic_AndEmitsParseableRemainder() {
        const source = `#nullable disable
public sealed class StepTask : System.Threading.Tasks.Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => new StepTask();
}
`
        let (printed, context) = Translate("StepTask.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        let diagnostic = Assert.Single(unsupported)
        Assert.Equal(ExpectedDiagnosticId, diagnostic.DiagnosticId)
        Assert.Equal("OperatorDeclaration", diagnostic.ConstructKind)
        Assert.Equal(UnsupportedClassification.Gap, diagnostic.Classification)
        Assert.Contains("operator ++", diagnostic.Message!!, StringComparison.Ordinal)
        Assert.NotNull(diagnostic.Location)
        Assert.True(diagnostic.Location!!.IsInSource)
        let span = diagnostic.Location!!.GetLineSpan()
        Assert.Equal("StepTask.cs", span.Path)
        Assert.Equal(5, span.StartLinePosition.Line + 1)
        Assert.Equal(5, span.StartLinePosition.Character + 1)
        Assert.DoesNotContain("operator ++", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func StaticCheckedAndUncheckedIncrementDecrement_AllReportSpecificDiagnosticWithExactLocations() {
        const source = `namespace Demo
{
    public struct Counter
    {
        public int Value;
        public Counter(int value) { Value = value; }
        public static Counter operator ++(Counter c) => new Counter(c.Value + 1);
        public static Counter operator checked ++(Counter c) => new Counter(checked(c.Value + 1));
        public static Counter operator --(Counter c) => new Counter(c.Value - 1);
        public static Counter operator checked --(Counter c) => new Counter(checked(c.Value - 1));
        public static Counter operator +(Counter a, Counter b) => new Counter(a.Value + b.Value);
    }
}
`
        let (printed, context) = Translate("Counter.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(4, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.NotNull(d.Location)
                Assert.Equal("Counter.cs", d.Location!!.GetLineSpan().Path)
            }
        )
        let actual = unsupported
            .Select(
                (d TranslationDiagnostic) -> (
                    Line: d.Location!!.GetLineSpan().StartLinePosition.Line + 1,
                    Column: d.Location!!.GetLineSpan().StartLinePosition.Character + 1,
                    Message: d.Message!!
                )
            )
            .ToList()
        Assert.Equal(7, actual[0].Line)
        Assert.Equal(9, actual[0].Column)
        Assert.Contains("operator ++", actual[0].Message, StringComparison.Ordinal)
        Assert.Equal(8, actual[1].Line)
        Assert.Equal(9, actual[1].Column)
        Assert.Contains("operator checked ++", actual[1].Message, StringComparison.Ordinal)
        Assert.Equal(9, actual[2].Line)
        Assert.Equal(9, actual[2].Column)
        Assert.Contains("operator --", actual[2].Message, StringComparison.Ordinal)
        Assert.Equal(10, actual[3].Line)
        Assert.Equal(9, actual[3].Column)
        Assert.Contains("operator checked --", actual[3].Message, StringComparison.Ordinal)

        // Neighboring supported operator stays translated and the emitted G# round-trip-parses.
        Assert.Contains("operator +", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator ++", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator --", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func CSharp14InstanceAndInterfaceIncrementDecrement_ReportSpecificDiagnostic() {
        const source = `using System.Numerics;

namespace Demo
{
    public interface IStepper<TSelf> where TSelf : IStepper<TSelf>
    {
        static abstract TSelf operator ++(TSelf value);
        static abstract TSelf operator checked ++(TSelf value);
        static abstract TSelf operator --(TSelf value);
        static abstract TSelf operator checked --(TSelf value);
    }

    public struct ExplicitCounter : IIncrementOperators<ExplicitCounter>, IDecrementOperators<ExplicitCounter>
    {
        public int Value;
        public ExplicitCounter(int value) { Value = value; }
        static ExplicitCounter IIncrementOperators<ExplicitCounter>.operator ++(ExplicitCounter value) => new ExplicitCounter(value.Value + 1);
        static ExplicitCounter IIncrementOperators<ExplicitCounter>.operator checked ++(ExplicitCounter value) => new ExplicitCounter(checked(value.Value + 1));
        static ExplicitCounter IDecrementOperators<ExplicitCounter>.operator --(ExplicitCounter value) => new ExplicitCounter(value.Value - 1);
        static ExplicitCounter IDecrementOperators<ExplicitCounter>.operator checked --(ExplicitCounter value) => new ExplicitCounter(checked(value.Value - 1));
    }

    public class Tally
    {
        private int _value;
        public void operator ++() { _value++; }
        public void operator --() { _value--; }
        public void operator +=(int amount) { _value += amount; }
        public int Current() => _value;
    }
}
`
        let (printed, context) = Translate("InstanceAndInterface.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(10, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.NotNull(d.Location)
                Assert.Equal("InstanceAndInterface.cs", d.Location!!.GetLineSpan().Path)
            }
        )
        let lines = unsupported
            .Select((d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line + 1)
            .ToArray()
        Assert.Equal([]int32{7, 8, 9, 10, 17, 18, 19, 20, 26, 27}, lines)
        Assert.Contains("operator +=", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator ++", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator --", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func RealCliMigrateDriver_RejectsUnsupportedIncrementDecrementAtTranslate_WithoutRoundTripError() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6318-reject", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "StepApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "StepApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;
using System.Threading.Tasks;

public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => new StepTask();
    public static StepTask operator checked ++(StepTask t) => new StepTask();
    public static StepTask operator --(StepTask t) => new StepTask();
    public static StepTask operator checked --(StepTask t) => new StepTask();
}

public static class Program
{
    public static void Main()
    {
        var s = new StepTask();
        s++;
        Console.WriteLine(s != null);
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "StepApp.csproj"),
                    "-c",
                    "Release",
                    "--nologo",
                    "-nodeReuse:false",
                    "-p:UseSharedCompilation=false"
                },
                root
            )
            let migration = ProcessRunner.Run(
                "dotnet",
                []string{
                    BuildTool("Cs2Gs.Cli", "cs2gs.dll"),
                    "migrate",
                    "--diagnostic-run",
                    "--corpus",
                    corpusRoot,
                    "--out",
                    outDir,
                    "--gsc",
                    compiler,
                    "--config",
                    "Release",
                    "--stop-after",
                    "compile"
                },
                root
            )
            Assert.False(migration.TimedOut, migration.Output)
            Assert.NotEqual(0, migration.ExitCode)
            let runJsonPath = Assert.Single(Directory.GetFiles(outDir, "run.json", SearchOption.AllDirectories))
            let runResult = JsonSerializer.Deserialize[RunResult](
                File.ReadAllText(runJsonPath),
                TriageSerialization.Options
            )
            Assert.False(runResult.Succeeded)
            let app = Assert.Single(runResult.Apps)
            Assert.False(app.Succeeded)
            Assert.Equal("translation-unsupported", app.FailureCategory)
            Assert.Equal(
                []string{"translate=failed", "compile=skipped"},
                app.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
            )
            let artifacts = GapLedger.LoadRunArtifacts(Path.GetDirectoryName(runJsonPath)!!)
            Assert.Equal(4, artifacts.Count)
            Assert.DoesNotContain(artifacts, (a TriageArtifact) -> a.Diagnostic?.Id == "CS2GS-ROUNDTRIP")
            Assert.All(
                artifacts,
                (a TriageArtifact) -> {
                    Assert.Equal("translate", a.Stage)
                    Assert.Equal(ExpectedDiagnosticId, a.Diagnostic!!.Id)
                    Assert.Equal("error", a.Diagnostic!!.Severity)
                    Assert.Equal("OperatorDeclaration", a.OffendingCSharpConstruct!!.Kind)
                    Assert.EndsWith("Program.cs", a.SourceLocation.CsFile!!, StringComparison.OrdinalIgnoreCase)
                    Assert.Equal(5, a.SourceLocation.CsColumn)
                }
            )
            let lines = artifacts
                .Select((a TriageArtifact) -> a.SourceLocation.CsLine!!)
                .OrderBy((n int32) -> n)
                .ToArray()
            Assert.Equal([]int32{8, 9, 10, 11}, lines)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func RealCliMigrateDriver_SupportedNeighborOperators_CompileVerifyAndMatchNativeRuntime() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6318-control", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "NeighborOpsApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "NeighborOpsApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public class Meter
{
    public int Value;
    public Meter(int value) { Value = value; }
    public static Meter operator -(Meter m) => new Meter(-m.Value);
    public static Meter operator ~(Meter m) => new Meter(~m.Value);
    public static Meter operator +(Meter a, Meter b) => new Meter(a.Value + b.Value);
    public void operator +=(int delta) { Value += delta; }
}

public static class Program
{
    public static void Main()
    {
        var a = new Meter(10);
        var b = new Meter(5);
        var c = a + b;
        c += 4;
        Console.WriteLine((-c).Value);
        Console.WriteLine((~b).Value);
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "NeighborOpsApp.csproj"),
                    "-c",
                    "Release",
                    "--nologo",
                    "-nodeReuse:false",
                    "-p:UseSharedCompilation=false"
                },
                root
            )
            let nativeStdout = RunProgram(Path.Combine(appDir, "bin", "Release", "net10.0", "NeighborOpsApp.dll"))
            Assert.Equal(Encoding.UTF8.GetBytes("-19" + Environment.NewLine + "-6" + Environment.NewLine), nativeStdout)

            let migration = ProcessRunner.Run(
                "dotnet",
                []string{
                    BuildTool("Cs2Gs.Cli", "cs2gs.dll"),
                    "migrate",
                    "--diagnostic-run",
                    "--corpus",
                    corpusRoot,
                    "--out",
                    outDir,
                    "--gsc",
                    compiler,
                    "--config",
                    "Release",
                    "--stop-after",
                    "compile"
                },
                root
            )
            Assert.False(migration.TimedOut, migration.Output)
            Assert.True(migration.ExitCode == 0, migration.Output)
            let runJsonPath = Assert.Single(Directory.GetFiles(outDir, "run.json", SearchOption.AllDirectories))
            let runResult = JsonSerializer.Deserialize[RunResult](
                File.ReadAllText(runJsonPath),
                TriageSerialization.Options
            )
            Assert.True(runResult.Succeeded)
            let app = Assert.Single(runResult.Apps)
            Assert.True(app.Succeeded)
            let emittedGs = Assert.Single(Directory.GetFiles(outDir, "Program.gs", SearchOption.AllDirectories))
            let emittedAssembly = Path.Combine(directory, "MigratedNeighborOps.dll")
            Run(
                "dotnet",
                []string{compiler, "/target:exe", "/targetframework:net10.0", "/out:" + emittedAssembly, emittedGs},
                root
            )
            let verify = IlVerifyRunner(root).Verify(emittedAssembly)
            Assert.True(verify.Status == IlVerifyStatus.Passed, verify.Output)
            Assert.Equal(nativeStdout, RunProgram(emittedAssembly))
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    shared {
        private const ExpectedDiagnosticId string = CSharpToGSharpTranslator.UnsupportedOperatorDeclarationDiagnosticId

        private func Translate(fileName string, source string)(Printed string, Context TranslationContext) {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){(fileName, source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Fixture should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return (GSharpPrinter.Print(unit), context)
        }

        private func BuildTool(project string, file string) string -> Path.GetFullPath(
            Path.Combine(AppContext.BaseDirectory, "..", project, file)
        )

        private func Run(executable string, arguments []string, directory string) {
            let result = ProcessRunner.Run(executable, arguments, directory)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }

        private func RunProgram(assembly string) []uint8 {
            let start = ProcessStartInfo("dotnet"){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.ArgumentList.Add(assembly)
            using let process = Process.Start(start) ?? throw InvalidOperationException("Could not start dotnet.")
            using let output = MemoryStream()
            let stdout = process.StandardOutput.BaseStream.CopyToAsync(output)
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(120000) {
                process.Kill(entireProcessTree: true)
                process.WaitForExit()
                Assert.Fail("dotnet process timed out.")
            }
            stdout.GetAwaiter().GetResult()
            Assert.True(process.ExitCode == 0, stderr.GetAwaiter().GetResult())
            return output.ToArray()
        }
    }
}
