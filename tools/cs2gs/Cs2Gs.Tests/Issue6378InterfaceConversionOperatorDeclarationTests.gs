// <copyright file="Issue6378InterfaceConversionOperatorDeclarationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.IO
import System.Linq
import System.Text.Json
import Xunit

/// Regression tests for issue #6378: C# interface static abstract/virtual
/// conversion operators and explicit-interface conversion operator
/// implementations have no G# declaration form. The translator must reject
/// them specifically at the offending `ConversionOperatorDeclarationSyntax`
/// with `CS2GS-UNSUPPORTED-OPERATOR` instead of emitting unparseable G# inside
/// interfaces (`GS0005` / `CS2GS-ROUNDTRIP`) or dropping the explicit
/// interface qualifier to emit a public conversion operator.
@Collection("IlVerifyPipeline")
open class Issue6378InterfaceConversionOperatorDeclarationTests {
    @Fact
    func Issue6378Repro_ReportsSpecificUnsupportedOperatorDiagnostics_WithoutInvalidInterfaceOrPublicEmission() {
        const source = `namespace Demo
{
    public interface IByteConvertible<TSelf> where TSelf : IByteConvertible<TSelf>
    {
        static abstract explicit operator byte(TSelf value);
    }

    public struct ExplicitByte : IByteConvertible<ExplicitByte>
    {
        public int Value;
        public ExplicitByte(int value) { Value = value; }
        static explicit IByteConvertible<ExplicitByte>.operator byte(ExplicitByte value) => (byte)value.Value;
        public static implicit operator int(ExplicitByte value) => value.Value;
    }
}
`
        let (printed, context) = Translate("Issue6378Repro.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(2, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("ConversionOperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.True(d.Location!!.IsInSource)
                Assert.Equal("Issue6378Repro.cs", d.Location!!.GetLineSpan().Path)
                Assert.Equal(9, d.Location!!.GetLineSpan().StartLinePosition.Character + 1)
            }
        )
        let lines = unsupported.Select(
            (d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line + 1
        )
            .ToArray()
        Assert.Equal([]int32{5, 12}, lines)
        Assert.Contains("interface 'explicit operator'", unsupported[0].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit interface 'explicit operator'", unsupported[1].Message!!, StringComparison.Ordinal)
        Assert.Equal(0, CountOccurrences(printed, "func operator explicit("))
        Assert.Equal(1, CountOccurrences(printed, "func operator implicit(value ExplicitByte) int32"))
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
        if let bindResult = TranslationTestValidation.AssertBinds(printed) {
            Assert.True(bindResult.Success, string.Join(Environment.NewLine, bindResult.Errors))
        } else {
            Assert.Fail("TranslationTestValidation.AssertBinds returned nil.")
        }
    }

    @Fact
    func InterfaceStaticVirtualAndExplicitImplicitForms_ReportSpecificDiagnosticsWithExactSpans() {
        const source = `namespace Demo
{
    public interface IVirtualConversions<TSelf> where TSelf : IVirtualConversions<TSelf>
    {
        static abstract implicit operator int(TSelf value);
        static virtual explicit operator byte(TSelf value) => 0;
        static virtual implicit operator long(TSelf value)
        {
            return 0L;
        }
        int GetTag();
    }

    public interface IDerivedConversions<TSelf> : IVirtualConversions<TSelf> where TSelf : IDerivedConversions<TSelf>
    {
        static explicit IVirtualConversions<TSelf>.operator byte(TSelf value) => 1;
    }

    public sealed class ExplicitImplicitHolder : IVirtualConversions<ExplicitImplicitHolder>
    {
        public int Value;
        public ExplicitImplicitHolder(int value) { Value = value; }
        public int GetTag() => Value;
        static implicit IVirtualConversions<ExplicitImplicitHolder>.operator int(ExplicitImplicitHolder value)
        {
            return value.Value;
        }
        static explicit IVirtualConversions<ExplicitImplicitHolder>.operator byte(ExplicitImplicitHolder value) => (byte)value.Value;
        public static explicit operator short(ExplicitImplicitHolder value) => (short)value.Value;
    }
}
`
        let (printed, context) = Translate("InterfaceConversionForms.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(6, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("ConversionOperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.True(d.Location!!.IsInSource)
                Assert.Equal("InterfaceConversionForms.cs", d.Location!!.GetLineSpan().Path)
                Assert.Equal(9, d.Location!!.GetLineSpan().StartLinePosition.Character + 1)
            }
        )
        let lines = unsupported.Select(
            (d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line + 1
        )
            .ToArray()
        Assert.Equal([]int32{5, 6, 7, 16, 24, 28}, lines)
        Assert.Contains("interface 'implicit operator'", unsupported[0].Message!!, StringComparison.Ordinal)
        Assert.Contains("interface 'explicit operator'", unsupported[1].Message!!, StringComparison.Ordinal)
        Assert.Contains("interface 'implicit operator'", unsupported[2].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit interface 'explicit operator'", unsupported[3].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit interface 'implicit operator'", unsupported[4].Message!!, StringComparison.Ordinal)
        Assert.Contains("explicit interface 'explicit operator'", unsupported[5].Message!!, StringComparison.Ordinal)
        Assert.Equal(0, CountOccurrences(printed, "func operator implicit("))
        Assert.Equal(1, CountOccurrences(printed, "func operator explicit("))
        Assert.Contains("func operator explicit(value ExplicitImplicitHolder) int16", printed, StringComparison.Ordinal)
        Assert.Contains("func GetTag() int32", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func OrdinaryConversionInsideTypeNestedInInterface_DoesNotReportUnsupportedConversionOperator() {
        const source = `namespace Demo
{
    public interface IContainer
    {
        public sealed class NestedClass
        {
            public int Value;
            public NestedClass(int value) { Value = value; }
            public static explicit operator byte(NestedClass value) => (byte)value.Value;
            public static implicit operator int(NestedClass value) => value.Value;
        }
    }
}
`
        let (printed, context) = Translate("NestedInInterface.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        // Only the conversion operator representability check is asserted here:
        // G# interfaces separately do not parse nested type declarations, so
        // round-trip/binding of the outer interface is out of scope for #6378.
        Assert.Empty(unsupported)
        Assert.Equal(1, CountOccurrences(printed, "func operator explicit(value NestedClass) uint8"))
        Assert.Equal(1, CountOccurrences(printed, "func operator implicit(value NestedClass) int32"))
    }

    @Fact
    func RealCliMigrateDriver_RejectsInterfaceAndExplicitInterfaceConversionsAtTranslate_WithoutRoundTripOrImage() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6378-reject", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "InterfaceConversionApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "InterfaceConversionApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

namespace Demo
{
    public interface IByteConvertible<TSelf> where TSelf : IByteConvertible<TSelf>
    {
        static abstract explicit operator byte(TSelf value);
    }

    public struct ExplicitByte : IByteConvertible<ExplicitByte>
    {
        public int Value;
        public ExplicitByte(int value) { Value = value; }
        static explicit IByteConvertible<ExplicitByte>.operator byte(ExplicitByte value) => (byte)value.Value;
    }

    public static class Program
    {
        private static byte Convert<T>(T value) where T : IByteConvertible<T> => (byte)value;

        public static void Main()
        {
            Console.WriteLine(Convert(new ExplicitByte(42)));
        }
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "InterfaceConversionApp.csproj"),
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
            Assert.Equal(2, artifacts.Count)
            Assert.DoesNotContain(artifacts, (a TriageArtifact) -> a.Diagnostic?.Id == "CS2GS-ROUNDTRIP")
            Assert.All(
                artifacts,
                (a TriageArtifact) -> {
                    Assert.Equal("translate", a.Stage)
                    Assert.Equal(ExpectedDiagnosticId, a.Diagnostic!!.Id)
                    Assert.Equal("error", a.Diagnostic!!.Severity)
                    Assert.Equal("ConversionOperatorDeclaration", a.OffendingCSharpConstruct!!.Kind)
                    Assert.EndsWith("Program.cs", a.SourceLocation.CsFile!!, StringComparison.OrdinalIgnoreCase)
                    Assert.Equal(9, a.SourceLocation.CsColumn)
                }
            )
            let lines = artifacts
                .Select((a TriageArtifact) -> a.SourceLocation.CsLine!!)
                .OrderBy((n int32) -> n)
                .ToArray()
            Assert.Equal([]int32{8, 15}, lines)
            Assert.Empty(Directory.GetFiles(outDir, "*.dll", SearchOption.AllDirectories))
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
    }
}
