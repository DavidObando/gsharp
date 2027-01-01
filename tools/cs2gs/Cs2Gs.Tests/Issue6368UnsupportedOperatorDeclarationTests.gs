// <copyright file="Issue6368UnsupportedOperatorDeclarationTests.cs" company="GSharp">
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
import System.Numerics
import System.Text
import System.Text.Json
import Xunit

/// Regression tests for issue #6368: C# user-defined `operator true`,
/// `operator false`, and `operator checked` binary, unary, and compound-assignment
/// declarations have no G# declaration form (`OperatorNames` supports unchecked
/// binary, unary `+ - ! ~`, and C# 14 compound-assignment tokens only).
///
/// The translator must reject them early with `CS2GS-UNSUPPORTED-OPERATOR`
/// anchored at the offending declaration instead of emitting unparseable G#
/// (`CS2GS-ROUNDTRIP`) or colliding unchecked duplicates, while keeping
/// supported unchecked operators intact.
@Collection("IlVerifyPipeline")
open class Issue6368UnsupportedOperatorDeclarationTests {
    @Fact
    func StaticAbstractInterfaceOperator_ReportsUnsupportedDeclaration() {
        let (_, context) = Translate("Contract.cs", `interface IAdd<T> where T : IAdd<T> {
    static abstract T operator +(T a, T b);
}`)
        let diagnostic = Assert.Single(context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported))
        Assert.Equal(ExpectedDiagnosticId, diagnostic.DiagnosticId)
        let location = diagnostic.Location!!.GetLineSpan()
        Assert.Equal("Contract.cs", location.Path)
        Assert.Equal(1, location.StartLinePosition.Line)
        Assert.Equal(4, location.StartLinePosition.Character)
    }

    @Fact
    func NonVirtualInterfaceOperatorsAndExplicitImplementations_StillRun() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System.Numerics;
public interface IMoney {
    decimal Value { get; }
    static decimal operator +(IMoney a, IMoney b) => a.Value + b.Value;
}

public struct Point : IEqualityOperators<Point, Point, bool> {
    static bool IEqualityOperators<Point, Point, bool>.operator ==(Point a, Point b) => true;
    static bool IEqualityOperators<Point, Point, bool>.operator !=(Point a, Point b) => false;
}
public static class Demo {
    public static string Run() => "ok";
}
`, inspect: (
            context TranslationContext
        ) -> {
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.DiagnosticId == ExpectedDiagnosticId
            )
        }, expectedOutput: "ok", compilerReferences: []string{typeof(IEqualityOperators[_, _, _]).Assembly.Location})
    }

    @Fact
    func ImportedStaticInterfaceOperator_ReportsConstraintDispatch() {
        let (_, context) = Translate("ContractUse.cs", `using System.Numerics;
class Compare {
    static bool Same<T>(T a, T b) where T : IEqualityOperators<T, T, bool> => a == b;
}`)
        let diagnostic = Assert.Single(context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported))
        Assert.Equal(ExpectedDiagnosticId, diagnostic.DiagnosticId)
        let location = diagnostic.Location!!.GetLineSpan()
        Assert.Equal("ContractUse.cs", location.Path)
        Assert.Equal(2, location.StartLinePosition.Line)
        Assert.Equal(78, location.StartLinePosition.Character)
    }

    @Fact
    func Issue6368Repro_ReportsSpecificDiagnosticsForCheckedAndTrueFalse_AndKeepsUncheckedSibling() {
        const source = `public struct CheckedValue
{
    public int Value;
    public CheckedValue(int value) { Value = value; }
    public static CheckedValue operator +(CheckedValue a, CheckedValue b) => new CheckedValue(a.Value + b.Value);
    public static CheckedValue operator checked +(CheckedValue a, CheckedValue b) => new CheckedValue(checked(a.Value + b.Value));
    public static bool operator true(CheckedValue v) => v.Value != 0;
    public static bool operator false(CheckedValue v) => v.Value == 0;
}
`
        let (printed, context) = Translate("CheckedValue.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(3, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.True(d.Location!!.IsInSource)
                Assert.Equal("CheckedValue.cs", d.Location!!.GetLineSpan().Path)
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
        Assert.Equal(6, actual[0].Line)
        Assert.Equal(5, actual[0].Column)
        Assert.Contains("operator checked +", actual[0].Message, StringComparison.Ordinal)
        Assert.Equal(7, actual[1].Line)
        Assert.Equal(5, actual[1].Column)
        Assert.Contains("operator true", actual[1].Message, StringComparison.Ordinal)
        Assert.Equal(8, actual[2].Line)
        Assert.Equal(5, actual[2].Column)
        Assert.Contains("operator false", actual[2].Message, StringComparison.Ordinal)

        // Required unchecked sibling stays emitted once; unsupported forms are omitted.
        Assert.Equal(1, CountOccurrences(printed, "operator +"))
        Assert.DoesNotContain("operator true", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator false", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func TrueFalseOperatorPair_ReportsSpecificDiagnostics_AndKeepsNeighborOperator() {
        const source = `namespace Demo
{
    public interface ITruthy<TSelf> where TSelf : ITruthy<TSelf>
    {
        static abstract bool operator true(TSelf value);
        static abstract bool operator false(TSelf value);
    }

    public struct Gate : ITruthy<Gate>
    {
        public int Bits;
        public Gate(int bits) { Bits = bits; }
        public static Gate operator &(Gate a, Gate b) => new Gate(a.Bits & b.Bits);
        public static bool operator true(Gate v) => v.Bits != 0;
        public static bool operator false(Gate v) => v.Bits == 0;
    }

    public struct ExplicitGate : ITruthy<ExplicitGate>
    {
        public int Bits;
        public ExplicitGate(int bits) { Bits = bits; }
        static bool ITruthy<ExplicitGate>.operator true(ExplicitGate v) => v.Bits != 0;
        static bool ITruthy<ExplicitGate>.operator false(ExplicitGate v) => v.Bits == 0;
    }
}
`
        let (printed, context) = Translate("Gate.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(6, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.Equal("Gate.cs", d.Location!!.GetLineSpan().Path)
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
        Assert.Equal(
            []int32{5, 6, 14, 15, 22, 23},
            actual.Select((item(Line int32, Column int32, Message string)) -> item.Line).ToArray()
        )
        Assert.All(actual, (item(Line int32, Column int32, Message string)) -> Assert.Equal(9, item.Column))
        Assert.Contains("operator true", actual[0].Message, StringComparison.Ordinal)
        Assert.Contains("operator false", actual[1].Message, StringComparison.Ordinal)
        Assert.Contains("operator true", actual[2].Message, StringComparison.Ordinal)
        Assert.Contains("operator false", actual[3].Message, StringComparison.Ordinal)
        Assert.Contains("operator true", actual[4].Message, StringComparison.Ordinal)
        Assert.Contains("operator false", actual[5].Message, StringComparison.Ordinal)

        Assert.Equal(1, CountOccurrences(printed, "operator &"))
        Assert.DoesNotContain("operator true", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("operator false", printed, StringComparison.Ordinal)
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func CheckedBinaryAndUnaryOperators_ReportSpecificDiagnostics_WithoutDuplicateUncheckedEmission() {
        const source = `using System.Numerics;

namespace Demo
{
    public interface ICheckedOps<TSelf> where TSelf : ICheckedOps<TSelf>
    {
        static abstract TSelf operator -(TSelf value);
        static abstract TSelf operator checked -(TSelf value);
        static abstract TSelf operator +(TSelf a, TSelf b);
        static abstract TSelf operator checked +(TSelf a, TSelf b);
    }

    public struct CheckedNum
    {
        public int Value;
        public CheckedNum(int value) { Value = value; }
        public static CheckedNum operator -(CheckedNum v) => new CheckedNum(-v.Value);
        public static CheckedNum operator checked -(CheckedNum v) => new CheckedNum(checked(-v.Value));
        public static CheckedNum operator +(CheckedNum a, CheckedNum b) => new CheckedNum(a.Value + b.Value);
        public static CheckedNum operator checked +(CheckedNum a, CheckedNum b) => new CheckedNum(checked(a.Value + b.Value));
        public static CheckedNum operator -(CheckedNum a, CheckedNum b) => new CheckedNum(a.Value - b.Value);
        public static CheckedNum operator checked -(CheckedNum a, CheckedNum b) => new CheckedNum(checked(a.Value - b.Value));
        public static CheckedNum operator *(CheckedNum a, CheckedNum b) => new CheckedNum(a.Value * b.Value);
        public static CheckedNum operator checked *(CheckedNum a, CheckedNum b) => new CheckedNum(checked(a.Value * b.Value));
        public static CheckedNum operator /(CheckedNum a, CheckedNum b) => new CheckedNum(a.Value / b.Value);
        public static CheckedNum operator checked /(CheckedNum a, CheckedNum b) => new CheckedNum(checked(a.Value / b.Value));
    }

    public struct ExplicitCheckedNum :
        IUnaryNegationOperators<ExplicitCheckedNum, ExplicitCheckedNum>,
        IAdditionOperators<ExplicitCheckedNum, ExplicitCheckedNum, ExplicitCheckedNum>
    {
        public int Value;
        public ExplicitCheckedNum(int value) { Value = value; }
        static ExplicitCheckedNum IUnaryNegationOperators<ExplicitCheckedNum, ExplicitCheckedNum>.operator -(ExplicitCheckedNum v) => new ExplicitCheckedNum(-v.Value);
        static ExplicitCheckedNum IUnaryNegationOperators<ExplicitCheckedNum, ExplicitCheckedNum>.operator checked -(ExplicitCheckedNum v) => new ExplicitCheckedNum(checked(-v.Value));
        static ExplicitCheckedNum IAdditionOperators<ExplicitCheckedNum, ExplicitCheckedNum, ExplicitCheckedNum>.operator +(ExplicitCheckedNum a, ExplicitCheckedNum b) => new ExplicitCheckedNum(a.Value + b.Value);
        static ExplicitCheckedNum IAdditionOperators<ExplicitCheckedNum, ExplicitCheckedNum, ExplicitCheckedNum>.operator checked +(ExplicitCheckedNum a, ExplicitCheckedNum b) => new ExplicitCheckedNum(checked(a.Value + b.Value));
    }
}
`
        let (printed, context) = Translate("CheckedNum.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(11, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.Equal("CheckedNum.cs", d.Location!!.GetLineSpan().Path)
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
        Assert.Equal(
            []int32{7, 8, 9, 10, 18, 20, 22, 24, 26, 36, 38},
            actual.Select((item(Line int32, Column int32, Message string)) -> item.Line).ToArray()
        )
        Assert.All(actual, (item(Line int32, Column int32, Message string)) -> Assert.Equal(9, item.Column))
        Assert.Contains("static interface 'operator -'", actual[0].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked -", actual[1].Message, StringComparison.Ordinal)
        Assert.Contains("static interface 'operator +'", actual[2].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked +", actual[3].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked -", actual[4].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked +", actual[5].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked -", actual[6].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked *", actual[7].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked /", actual[8].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked -", actual[9].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked +", actual[10].Message, StringComparison.Ordinal)

        // Each unchecked CheckedNum sibling is emitted once without checked collision.
        Assert.Equal(1, CountOccurrences(printed, "func (v CheckedNum) operator -("))
        Assert.Equal(1, CountOccurrences(printed, "func (a CheckedNum) operator +("))
        Assert.Equal(1, CountOccurrences(printed, "func (a CheckedNum) operator -("))
        Assert.Equal(1, CountOccurrences(printed, "func (a CheckedNum) operator *("))
        Assert.Equal(1, CountOccurrences(printed, "func (a CheckedNum) operator /("))
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func CSharp14CheckedCompoundAssignmentOperators_ReportSpecificDiagnostics_AndKeepUncheckedSiblings() {
        const source = `namespace Demo
{
    public class CheckedAcc
    {
        public int Value;
        public CheckedAcc(int value) { Value = value; }
        public void operator +=(int d) { Value += d; }
        public void operator checked +=(int d) { Value = checked(Value + d); }
        public void operator -=(int d) { Value -= d; }
        public void operator checked -=(int d) { Value = checked(Value - d); }
        public void operator *=(int d) { Value *= d; }
        public void operator checked *=(int d) { Value = checked(Value * d); }
        public void operator /=(int d) { Value /= d; }
        public void operator checked /=(int d) { Value = checked(Value / d); }
    }
}
`
        let (printed, context) = Translate("CheckedAcc.cs", source)
        let unsupported = context.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
        Assert.Equal(4, unsupported.Count)
        Assert.All(
            unsupported,
            (d TranslationDiagnostic) -> {
                Assert.Equal(ExpectedDiagnosticId, d.DiagnosticId)
                Assert.Equal("OperatorDeclaration", d.ConstructKind)
                Assert.Equal(UnsupportedClassification.Gap, d.Classification)
                Assert.NotNull(d.Location)
                Assert.Equal("CheckedAcc.cs", d.Location!!.GetLineSpan().Path)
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
        Assert.Equal(
            []int32{8, 10, 12, 14},
            actual.Select((item(Line int32, Column int32, Message string)) -> item.Line).ToArray()
        )
        Assert.All(actual, (item(Line int32, Column int32, Message string)) -> Assert.Equal(9, item.Column))
        Assert.Contains("operator checked +=", actual[0].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked -=", actual[1].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked *=", actual[2].Message, StringComparison.Ordinal)
        Assert.Contains("operator checked /=", actual[3].Message, StringComparison.Ordinal)

        Assert.Equal(1, CountOccurrences(printed, "operator +="))
        Assert.Equal(1, CountOccurrences(printed, "operator -="))
        Assert.Equal(1, CountOccurrences(printed, "operator *="))
        Assert.Equal(1, CountOccurrences(printed, "operator /="))
        let roundTrip = GSharpRoundTrip.Validate(printed)
        Assert.True(roundTrip.Success, string.Join(Environment.NewLine, roundTrip.Errors))
    }

    @Fact
    func RealCliMigrateDriver_RejectsTrueFalseAtTranslate_WithoutRoundTripError() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6368-truefalse", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "GateApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "GateApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public struct Gate
{
    public int Value;
    public Gate(int value) { Value = value; }
    public static bool operator true(Gate v) => v.Value != 0;
    public static bool operator false(Gate v) => v.Value == 0;
}

public static class Program
{
    public static void Main()
    {
        var g = new Gate(1);
        Console.WriteLine(g ? "yes" : "no");
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "GateApp.csproj"),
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
                    Assert.Equal("OperatorDeclaration", a.OffendingCSharpConstruct!!.Kind)
                    Assert.EndsWith("Program.cs", a.SourceLocation.CsFile!!, StringComparison.OrdinalIgnoreCase)
                    Assert.Equal(5, a.SourceLocation.CsColumn)
                }
            )
            let lines = artifacts
                .Select((a TriageArtifact) -> a.SourceLocation.CsLine!!)
                .OrderBy((n int32) -> n)
                .ToArray()
            Assert.Equal([]int32{8, 9}, lines)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func RealCliMigrateDriver_RejectsCheckedOperatorsAtTranslate_WithoutDuplicateCompileCollision() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6368-checked", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "CheckedApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "CheckedApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public struct CheckedBox
{
    public int Value;
    public CheckedBox(int value) { Value = value; }
    public static CheckedBox operator -(CheckedBox v) => new CheckedBox(-v.Value);
    public static CheckedBox operator checked -(CheckedBox v) => new CheckedBox(checked(-v.Value));
    public static CheckedBox operator +(CheckedBox a, CheckedBox b) => new CheckedBox(a.Value + b.Value);
    public static CheckedBox operator checked +(CheckedBox a, CheckedBox b) => new CheckedBox(checked(a.Value + b.Value));
    public void operator +=(int d) { Value += d; }
    public void operator checked +=(int d) { Value = checked(Value + d); }
}

public static class Program
{
    public static void Main()
    {
        var a = new CheckedBox(3);
        var b = new CheckedBox(4);
        var c = checked(a + b);
        c = checked(-c);
        checked { c += 2; }
        Console.WriteLine(c.Value);
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "CheckedApp.csproj"),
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
            Assert.Equal(3, artifacts.Count)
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
            Assert.Equal([]int32{9, 11, 13}, lines)
        } finally {
            if Directory.Exists(directory) {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func RealCliMigrateDriver_AllSupportedUncheckedOperators_CompileVerifyAndMatchNativeRuntime() {
        let root = IlVerifyRunner().RepoRoot ?? throw DirectoryNotFoundException("Repository root not found.")
        let compiler = BuildTool("Compiler", "gsc.dll")
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-6368-supported", Guid.NewGuid().ToString("N"))
        let corpusRoot = Path.Combine(directory, "corpus")
        let appDir = Path.Combine(corpusRoot, "SupportedOpsApp")
        let outDir = Path.Combine(directory, "out")
        Directory.CreateDirectory(appDir)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(corpusRoot)
            File.WriteAllText(Path.Combine(appDir, "SupportedOpsApp.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(appDir, "Program.cs"), `#nullable disable
using System;

public class Num
{
    public int Value;
    public static int EvalCount;
    public Num(int value) { Value = value; }
    public static Num Make(int v) { EvalCount++; return new Num(v); }
    public static Num operator +(Num a) => new Num(+a.Value);
    public static Num operator -(Num a) => new Num(-a.Value);
    public static bool operator !(Num a) => a.Value == 0;
    public static Num operator ~(Num a) => new Num(~a.Value);
    public static Num operator +(Num a, Num b) => new Num(a.Value + b.Value);
    public static Num operator -(Num a, Num b) => new Num(a.Value - b.Value);
    public static Num operator *(Num a, Num b) => new Num(a.Value * b.Value);
    public static Num operator /(Num a, Num b) => new Num(a.Value / b.Value);
    public static Num operator %(Num a, Num b) => new Num(a.Value % b.Value);
    public static Num operator &(Num a, Num b) => new Num(a.Value & b.Value);
    public static Num operator |(Num a, Num b) => new Num(a.Value | b.Value);
    public static Num operator ^(Num a, Num b) => new Num(a.Value ^ b.Value);
    public static Num operator <<(Num a, int s) => new Num(a.Value << s);
    public static Num operator >>(Num a, int s) => new Num(a.Value >> s);
    public static Num operator >>>(Num a, int s) => new Num(a.Value >>> s);
    public static bool operator ==(Num a, Num b) => a.Value == b.Value;
    public static bool operator !=(Num a, Num b) => a.Value != b.Value;
    public static bool operator <(Num a, Num b) => a.Value < b.Value;
    public static bool operator <=(Num a, Num b) => a.Value <= b.Value;
    public static bool operator >(Num a, Num b) => a.Value > b.Value;
    public static bool operator >=(Num a, Num b) => a.Value >= b.Value;
    public override bool Equals(object obj) => obj is Num other && Value == other.Value;
    public override int GetHashCode() => Value;
    public void operator +=(int d) { Value += d; }
    public void operator -=(int d) { Value -= d; }
    public void operator *=(int d) { Value *= d; }
    public void operator /=(int d) { Value /= d; }
    public void operator %=(int d) { Value %= d; }
    public void operator &=(int d) { Value &= d; }
    public void operator |=(int d) { Value |= d; }
    public void operator ^=(int d) { Value ^= d; }
    public void operator <<=(int s) { Value <<= s; }
    public void operator >>=(int s) { Value >>= s; }
    public void operator >>>=(int s) { Value >>>= s; }
}

public static class Program
{
    public static void Main()
    {
        var a = Num.Make(12);
        var b = Num.Make(5);
        Console.WriteLine((+a).Value);
        Console.WriteLine((-a).Value);
        Console.WriteLine(!a);
        Console.WriteLine((~b).Value);
        Console.WriteLine((a + b).Value);
        Console.WriteLine((a - b).Value);
        Console.WriteLine((a * b).Value);
        Console.WriteLine((a / b).Value);
        Console.WriteLine((a % b).Value);
        Console.WriteLine((a & b).Value);
        Console.WriteLine((a | b).Value);
        Console.WriteLine((a ^ b).Value);
        Console.WriteLine((a << 1).Value);
        Console.WriteLine((a >> 1).Value);
        Console.WriteLine((new Num(-8) >>> 1).Value);
        Console.WriteLine(a == b);
        Console.WriteLine(a != b);
        Console.WriteLine(a < b);
        Console.WriteLine(a <= b);
        Console.WriteLine(a > b);
        Console.WriteLine(a >= b);
        var m = new Num(10);
        m += 6;
        m -= 2;
        m *= 3;
        m /= 2;
        m %= 13;
        m |= 12;
        m &= 14;
        m ^= 3;
        m <<= 2;
        m >>= 1;
        m >>>= 1;
        Console.WriteLine(m.Value);
        Console.WriteLine(Num.EvalCount);
    }
}
`)
            Run(
                "dotnet",
                []string{
                    "build",
                    Path.Combine(appDir, "SupportedOpsApp.csproj"),
                    "-c",
                    "Release",
                    "--nologo",
                    "-nodeReuse:false",
                    "-p:UseSharedCompilation=false"
                },
                root
            )
            let nativeStdout = RunProgram(Path.Combine(appDir, "bin", "Release", "net10.0", "SupportedOpsApp.dll"))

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
            let emittedAssembly = Path.Combine(directory, "MigratedSupportedOps.dll")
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
