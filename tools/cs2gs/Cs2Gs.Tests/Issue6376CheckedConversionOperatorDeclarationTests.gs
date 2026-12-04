// <copyright file="Issue6376CheckedConversionOperatorDeclarationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import Xunit

/// Regression tests for issue #6376: C# 11 user-defined checked conversion
/// operator declarations (`explicit operator checked T(...)`) have no G#
/// declaration form. The translator must reject them specifically at the
/// offending `ConversionOperatorDeclarationSyntax` with
/// `CS2GS-UNSUPPORTED-OPERATOR` while keeping required unchecked conversion
/// siblings and ordinary conversions whose bodies contain `checked` syntax.
@Collection("IlVerifyPipeline")
open class Issue6376CheckedConversionOperatorDeclarationTests {
    @Fact
    func Issue6376Repro_ReportsSpecificUnsupportedOperatorDiagnostic_AndKeepsUncheckedSibling() {
        const source = `public struct CheckedInt
{
    public int Value;
    public CheckedInt(int value) { Value = value; }
    public static explicit operator byte(CheckedInt v) => (byte)v.Value;
    public static explicit operator checked byte(CheckedInt v) => checked((byte)v.Value);
}
`
        let (printed, context) = Translate("CheckedInt.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        let diagnostic = Assert.Single(unsupported)
        Assert.Equal(ExpectedDiagnosticId, diagnostic.DiagnosticId)
        Assert.Equal("ConversionOperatorDeclaration", diagnostic.ConstructKind)
        Assert.Equal(UnsupportedClassification.Gap, diagnostic.Classification)
        Assert.Contains("explicit operator checked", diagnostic.Message!!, StringComparison.Ordinal)
        Assert.NotNull(diagnostic.Location)
        Assert.True(diagnostic.Location!!.IsInSource)
        let span = diagnostic.Location!!.GetLineSpan()
        Assert.Equal("CheckedInt.cs", span.Path)
        Assert.Equal(6, span.StartLinePosition.Line + 1)
        Assert.Equal(5, span.StartLinePosition.Character + 1)
        Assert.Equal(1, CountOccurrences(printed, "func operator explicit("))
        Assert.Contains("func operator explicit(v CheckedInt) uint8", printed, StringComparison.Ordinal)
        if let bindResult = TranslationTestValidation.AssertBinds(printed) {
            Assert.True(bindResult.Success, string.Join(Environment.NewLine, bindResult.Errors))
        } else {
            Assert.Fail("TranslationTestValidation.AssertBinds returned nil.")
        }
    }

    @Fact
    func BlockBodyAndRecordCheckedConversionOperators_ReportSpecificDiagnosticsAndKeepBindableSiblings() {
        const source = `namespace Demo
{
    public sealed class BlockChecked
    {
        public int Value;
        public BlockChecked(int value) { Value = value; }
        public static explicit operator byte(BlockChecked v)
        {
            return (byte)v.Value;
        }
        public static explicit operator checked byte(BlockChecked v)
        {
            checked
            {
                return (byte)v.Value;
            }
        }
    }

    public readonly record struct RecordChecked(int Value)
    {
        public static explicit operator short(RecordChecked v) => (short)v.Value;
        public static explicit operator checked short(RecordChecked v) => checked((short)v.Value);
    }
}
`
        let (printed, context) = Translate("BlockAndRecordChecked.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(2, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("ConversionOperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.Contains("explicit operator checked", d.Message!!, StringComparison.Ordinal)
                Assert.NotNull(d.Location)
                Assert.Equal("BlockAndRecordChecked.cs", d.Location!!.GetLineSpan().Path)
                Assert.Equal(9, d.Location!!.GetLineSpan().StartLinePosition.Character + 1)
            }
        )
        let lines = unsupported.Select(
            (d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line + 1
        )
            .ToArray()
        Assert.Equal([]int32{11, 23}, lines)
        Assert.Equal(1, CountOccurrences(printed, "func operator explicit(v BlockChecked) uint8"))
        Assert.Equal(1, CountOccurrences(printed, "func operator explicit(v RecordChecked) int16"))
        if let bindResult = TranslationTestValidation.AssertBinds(printed) {
            Assert.True(bindResult.Success, string.Join(Environment.NewLine, bindResult.Errors))
        } else {
            Assert.Fail("TranslationTestValidation.AssertBinds returned nil.")
        }
    }

    @Fact
    func InterfaceAndExplicitImplCheckedConversionOperators_ReportSpecificDiagnosticsWithExactLocations() {
        const source = `namespace Demo
{
    public interface IByteConvertible<TSelf> where TSelf : IByteConvertible<TSelf>
    {
        static abstract explicit operator byte(TSelf value);
        static abstract explicit operator checked byte(TSelf value);
    }

    public struct ExplicitByte : IByteConvertible<ExplicitByte>
    {
        public int Value;
        public ExplicitByte(int value) { Value = value; }
        static explicit IByteConvertible<ExplicitByte>.operator byte(ExplicitByte value) => (byte)value.Value;
        static explicit IByteConvertible<ExplicitByte>.operator checked byte(ExplicitByte value) => checked((byte)value.Value);
    }
}
`
        let (printed, context) = Translate("InterfaceCheckedConversion.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(4, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("ConversionOperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.Equal("InterfaceCheckedConversion.cs", d.Location!!.GetLineSpan().Path)
                Assert.Equal(9, d.Location!!.GetLineSpan().StartLinePosition.Character + 1)
            }
        )
        let lines = unsupported.Select(
            (d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line + 1
        )
            .ToArray()
        Assert.Equal([]int32{5, 6, 13, 14}, lines)
        Assert.Contains("interface 'explicit operator'", unsupported[0].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit operator checked", unsupported[1].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit interface 'explicit operator'", unsupported[2].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit operator checked", unsupported[3].Message!!, StringComparison.Ordinal)
        Assert.Equal(0, CountOccurrences(printed, "func operator explicit("))
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func OrdinaryConversionsWithCheckedBodies_RemainSupportedWithoutUnsupportedDiagnostic() {
        const source = `namespace Demo
{
    public struct CheckedBodyValue
    {
        public int Value;
        public CheckedBodyValue(int value) { Value = value; }
        public static explicit operator byte(CheckedBodyValue v) => checked((byte)v.Value);
        public static implicit operator int(CheckedBodyValue v)
        {
            checked
            {
                return v.Value + 1;
            }
        }
    }
}
`
        let (printed, context) = Translate("CheckedBodyValue.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Empty(unsupported)
        Assert.Contains("func operator explicit(v CheckedBodyValue) uint8", printed, StringComparison.Ordinal)
        Assert.Contains("func operator implicit(v CheckedBodyValue) int32", printed, StringComparison.Ordinal)
        if let bindResult = TranslationTestValidation.AssertBinds(printed) {
            Assert.True(bindResult.Success, string.Join(Environment.NewLine, bindResult.Errors))
        } else {
            Assert.Fail("TranslationTestValidation.AssertBinds returned nil.")
        }
    }

    @Fact
    func RealCliMigrateDriver_RejectsCheckedConversionAtTranslate_WithoutRoundTripOrCompileCollision() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6376-reject", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "CheckedConversionApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "CheckedConversionApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public struct CheckedInt
{
    public int Value;
    public CheckedInt(int value) { Value = value; }
    public static explicit operator byte(CheckedInt v) => (byte)v.Value;
    public static explicit operator checked byte(CheckedInt v) => checked((byte)v.Value);
}

public static class Program
{
    public static void Main()
    {
        var v = new CheckedInt(42);
        Console.WriteLine((byte)v);
        Console.WriteLine(checked((byte)v));
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "CheckedConversionApp.csproj"),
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
            let artifact = Assert.Single(artifacts)
            Assert.DoesNotContain(artifacts, (a TriageArtifact) -> a.Diagnostic?.Id == "CS2GS-ROUNDTRIP")
            Assert.Equal("translate", artifact.Stage)
            Assert.Equal(ExpectedDiagnosticId, artifact.Diagnostic!!.Id)
            Assert.Equal("error", artifact.Diagnostic!!.Severity)
            Assert.Equal("ConversionOperatorDeclaration", artifact.OffendingCSharpConstruct!!.Kind)
            Assert.EndsWith("Program.cs", artifact.SourceLocation.CsFile!!, StringComparison.OrdinalIgnoreCase)
            Assert.Equal(9, artifact.SourceLocation.CsLine)
            Assert.Equal(5, artifact.SourceLocation.CsColumn)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func RealCliMigrateDriver_SupportedConversionsWithCheckedBodies_CompileVerifyAndMatchNativeRuntime() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6376-control", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "SupportedConversionApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "SupportedConversionApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public struct SafeValue
{
    public int Value;
    public SafeValue(int value) { Value = value; }
    public static explicit operator byte(SafeValue v) => checked((byte)v.Value);
    public static implicit operator int(SafeValue v)
    {
        checked
        {
            return v.Value + 10;
        }
    }
}

public static class Program
{
    private static int _calls;

    private static SafeValue Next(int value)
    {
        _calls++;
        Console.WriteLine("next:" + _calls + ":" + value);
        return new SafeValue(value);
    }

    public static void Main()
    {
        byte narrow = (byte)Next(200);
        int wide = Next(5);
        Console.WriteLine(narrow + ":" + wide + ":" + _calls);
        try
        {
            byte fail = (byte)Next(300);
            Console.WriteLine("unexpected:" + fail);
        }
        catch (OverflowException)
        {
            Console.WriteLine("overflow:" + _calls);
        }
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "SupportedConversionApp.csproj"),
                    "-c",
                    "Release",
                    "--nologo",
                    "-nodeReuse:false",
                    "-p:UseSharedCompilation=false"
                },
                root
            )
            let nativeStdout = RunProgram(
                Path.Combine(appDir, "bin", "Release", "net10.0", "SupportedConversionApp.dll")
            )
            let expectedStdout = Encoding.UTF8.GetBytes(
                "next:1:200" +
                    Environment.NewLine +
                    "next:2:5" +
                    Environment.NewLine +
                    "200:15:2" +
                    Environment.NewLine +
                    "next:3:300" +
                    Environment.NewLine +
                    "overflow:3" +
                    Environment.NewLine
            )
            Assert.Equal(expectedStdout, nativeStdout)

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
            let emittedAssembly = Path.Combine(directory, "MigratedSupportedConversion.dll")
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

        private func CountOccurrences(text string, needle string) int32 {
            var count = 0
            var index = 0
            while true {
                let found = text.IndexOf(needle, index, StringComparison.Ordinal)
                if found < 0 {
                    break
                }
                count++
                index = found + needle.Length
            }
            return count
        }

        private func BuildTool(project string, file string) string -> Path.GetFullPath(
            Path.Combine(AppContext.BaseDirectory, "..", project, file)
        )

        private func Run(executable string, arguments[]string, directory string) {
            let result = ProcessRunner.Run(executable, arguments, directory)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }

        private func RunProgram(assembly string)[]uint8 {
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
