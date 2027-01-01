// <copyright file="ProgramOutputNormalizationAnalyzerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers.Tests

import GSharp.CodeAnalysis.Analyzers.Testing
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.InternalAnalyzers
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

/// Issue #6769: GSA0011 reports raw program output compared with a string that holds `\n`
/// (the #6758 shape), and its fix normalizes the output.
class ProgramOutputNormalizationAnalyzerTests {
    const Stubs string = `package Xunit

shared class Assert {
    func Equal(expected string?, actual string?) { }

    func Equal(expected int32, actual int32) { }

    func StartsWith(expected string?, actual string?) { }

    func Contains(expected string, actual string?) { }

    func DoesNotContain(expected string, actual string?) { }
}

// ---8<--- cs2gs:next-compilation-unit ---
package GSharp.Tests

import System

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method)
class RawProgramOutputAttribute : Attribute { }

class EmittedOracleResult {
    prop Output string -> ""

    prop ErrorOutput string -> ""

    prop ValueText string? -> nil
}

shared class EmittedOracle {
    func Evaluate(source string) EmittedOracleResult -> EmittedOracleResult()
}

shared class ProgramOutput {
    func Text(output string) string -> output.ReplaceLineEndings("\n")
}

// ---8<--- cs2gs:next-compilation-unit ---
`

    @Fact
    func ReportsRawOracleOutput_ComparedWithANewlineLiteral() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

const Expected string = "1\n2\n"

class Holder {
    const Lines string = "a\nb\n"

    func T() {
        let result = EmittedOracle.Evaluate("")
        Assert.Equal(Lines, [|result.Output|])
    }
}

func T() {
    let result = EmittedOracle.Evaluate("")
    let local = "x\ny"
    Assert.Equal(local, [|result.Output|])
    Assert.Equal("5\n", [|result.Output|])
    Assert.Equal(Expected, [|result.ErrorOutput|])
    Assert.StartsWith("a\nb", [|result.Output.TrimEnd()|])
    Assert.Contains("\n", [|EmittedOracle.Evaluate("").Output|])
    Assert.DoesNotContain("x\n", [|result.Output|])
}
`,
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011"
    )

    @Fact
    func ReportsProcessStandardStreams_ReadDirectlyOrThroughALocal() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import System.Diagnostics
import Xunit

func T(process Process) {
    let stdout = process.StandardOutput.ReadToEnd()
    let trimmed = stdout.Trim()
    Assert.Equal("ok\n", [|stdout|])
    Assert.Equal("ok\n", [|trimmed|])
    Assert.Equal("err\n", [|process.StandardError.ReadToEnd()|])
}

async func U(process Process) {
    let stdout = await process.StandardOutput.ReadToEndAsync()
    Assert.Equal("ok\n", [|stdout|])
}
`,
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011"
    )

    /// Issue #6836: output returned by a member marked `@RawProgramOutput` is raw, whether it is
    /// a package function, a shared or instance method, or a property; unmarked helpers are not.
    @Fact
    func ReportsOutputFromMarkedHelpers() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

@RawProgramOutput
func Run(source string) string -> source

func Plain(source string) string -> source

class Runner {
    @RawProgramOutput
    func Execute() string -> ""

    @RawProgramOutput
    prop Captured string -> ""

    shared {
        @RawProgramOutput
        func Start() string -> ""
    }
}

func T(runner Runner) {
    Assert.Equal("1\n", [|Run("")|])
    Assert.Equal("1\n", [|runner.Execute()|])
    Assert.Equal("1\n", [|runner.Captured|])
    Assert.Equal("1\n", [|Runner.Start()|])
    Assert.StartsWith("1\n", [|Run("").TrimEnd()|])
    let output = Run("")
    Assert.Equal("1\n", [|output|])
    Assert.Equal("1\n", Plain(""))
    Assert.Equal("1\n", ProgramOutput.Text(Run("")))
    Assert.Equal("1", Run(""))
}
`,
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011",
        "GSA0011"
    )

    /// A local that another assignment proves raw stays raw when it is reassigned to a trim of
    /// itself. A local copied from a parameter and trimmed in place has no such proof, and neither
    /// has a `ref` parameter whose only raw assignment comes after the read.
    @Fact
    func ReportsRawOutput_ReassignedToATrimOfItself() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

@RawProgramOutput
func Run(source string) string -> source

func T(text string) {
    var output = Run("")
    output = output.Trim()
    Assert.Equal("1\n", [|output|])
    var oracle = EmittedOracle.Evaluate("").Output
    oracle = oracle.TrimEnd().TrimStart()
    Assert.Equal("1\n", [|oracle|])
    var plain = text
    plain = plain.Trim()
    Assert.Equal("1\n", plain)
}

func U(ref output string) {
    output = output.Trim()
    Assert.Equal("1\n", output)
    output = Run("")
}
`,
        "GSA0011",
        "GSA0011"
    )

    /// `EmittedOracleResult.Output` is raw when the type is imported, whose attributes the
    /// analyzer cannot read: the fixed list still names it.
    @Fact
    func ReportsImportedOracleOutput_WithoutTheAttribute() {
        let units = Stubs.Split(GSharpAnalyzerVerifier.UnitSeparator)
        let directory = Directory.CreateTempSubdirectory("gsa0011_imported_").FullName
        try {
            let library = Path.Combine(directory, "Oracle6836.dll")
            using let libraryCompilation = Compilation(SyntaxTree.Parse(SourceText.From(units[1], "oracle.gs")))
            using let peStream = File.Create(library)
            let emitted = libraryCompilation.Emit(peStream, nil, nil, assemblyName: "Oracle6836")
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            peStream.Dispose()
            using let references = ReferenceResolver.WithReferences([]string{library})
            using let compilation = Compilation(
                references,
                SyntaxTree.Parse(SourceText.From(units[0], "xunit.gs")),
                SyntaxTree.Parse(SourceText.From(`package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

func T() {
    let result = EmittedOracle.Evaluate("")
    Assert.Equal("1\n", result.Output)
    Assert.Equal("1\n", result.ErrorOutput)
}
`, "sample.gs"))
            )
            Assert.Empty(compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError))
            let produced = GSharpAnalyzerDriver
                .Run(compilation, ImmutableArray.Create[GSharpDiagnosticAnalyzer](ProgramOutputNormalizationAnalyzer()))
                .OrderBy((d Diagnostic) -> d.Location.Span.Start)
                .Select((d Diagnostic) -> d.Id + " " + d.Location.Text!!.ToString(d.Location.Span))
                .ToArray()
            Assert.Equal([]string{"GSA0011 result.Output", "GSA0011 result.ErrorOutput"}, produced)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    /// In a real build, `string` comes from a MetadataLoadContext, so the `Trim` check must not compare
    /// runtime `Type` identity.
    @Fact
    func ReportsTrimmedRawOutput_WithReferencePackReferences() {
        let produced = AnalyzerTestHelper.RunWithReferencePack(ProgramOutputNormalizationAnalyzer(), Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

func T() {
    let result = EmittedOracle.Evaluate("")
    Assert.Equal("99\n", result.Output.TrimStart())
    Assert.Equal("1\n2", result.Output.Trim())
    Assert.StartsWith("a\nb", result.Output.TrimEnd())
    Assert.Equal("5", result.Output.Trim())
    Assert.Equal("5\n", ProgramOutput.Text(result.Output).Trim())
}
`)
        Assert.Equal(
            []string{
                "GSA0011 result.Output.TrimStart()",
                "GSA0011 result.Output.Trim()",
                "GSA0011 result.Output.TrimEnd()"
            },
            produced
        )
    }

    @Fact
    func IgnoresNormalizedOutput_NewlineFreeExpectations_AndOtherStrings() Task -> AnalyzerTestHelper
        .AssertDiagnosticsAsync(ProgramOutputNormalizationAnalyzer(), Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import System.Diagnostics
import System.IO
import Xunit

func T(process Process, reader StreamReader, built string) {
    let result = EmittedOracle.Evaluate("")
    Assert.Equal("5\n", ProgramOutput.Text(result.Output))
    Assert.Equal("5\n", result.Output.ReplaceLineEndings("\n"))
    Assert.Equal("5", result.Output)
    Assert.Equal("5", result.Output.Trim())
    Assert.Equal("5\n", result.ValueText)
    Assert.Equal("5\n", built)
    Assert.Equal("5\n", reader.ReadToEnd())
    var stdout = process.StandardOutput.ReadToEnd()
    stdout = ProgramOutput.Text(stdout)
    Assert.Equal("ok\n", stdout)
    Assert.Equal(1, 1)
}
`)

    /// GSA0012: expected text is written in `\n`. It is reported in each form that holds
    /// `Environment.NewLine`, whatever the actual text is.
    @Fact
    func ReportsThePlatformNewline_InExpectedText() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import System
import Xunit

class Holder {
    private let Lines string = "a" + Environment.NewLine

    func T(output string) {
        Assert.Equal([|Lines|], output)
    }
}

func T(output string) {
    Assert.Equal([|"42" + Environment.NewLine|], ProgramOutput.Text(output))
    Assert.Equal([|"42${Environment.NewLine}"|], output)
    Assert.StartsWith([|Environment.NewLine|], output)
    Assert.Contains([|string.Join(Environment.NewLine, "a", "b")|], output)
    Assert.Equal([|string.Join("", []string{"a", Environment.NewLine})|], output)
    Assert.Equal([|string.Concat([]string{"a", Environment.NewLine})|], output)
    Assert.Equal([|"a\n".ReplaceLineEndings()|], output)
    let expected = "x" + Environment.NewLine + "y"
    Assert.Equal([|expected|], output)
}
`,
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012"
    )

    /// GSA0012 reports a conversion to the platform newline where it stands, and only once when it
    /// is the expected argument.
    @Fact
    func ReportsConversionsToThePlatformNewline_Once() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import System
import Xunit

func Run(output string) string -> [|output.ReplaceLineEndings(Environment.NewLine)|]

func T(output string) {
    Assert.Equal([|"a\n".ReplaceLineEndings(Environment.NewLine)|], output)
    Assert.Equal([|"a\n".Replace("\n", Environment.NewLine)|], output)
}
`,
        "GSA0012",
        "GSA0012",
        "GSA0012"
    )

    /// Text in `\n`, a conversion to `\n`, a failure message, a number, a local with another source and a
    /// program that holds the name are not reported.
    @Fact
    func IgnoresLineFeedText_Messages_AndPrograms() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import GSharp.Tests
import System
import Xunit

func Fail(message string) { }

class Holder {
    private let Width int32 = Environment.NewLine.Length

    func T() {
        Assert.Equal(Width, 2)
    }
}

func T(output string, other string) {
    Assert.Equal("42\n", ProgramOutput.Text(output))
    Assert.Equal("a", output.Replace(Environment.NewLine, "\n"))
    Assert.Equal("Console.Write(Environment.NewLine)", output)
    Fail(string.Join(Environment.NewLine, "a", output))
    var mixed = "a" + Environment.NewLine
    mixed = other
    Assert.Equal(mixed, output)
}
`
    )

    @Fact
    func Fix_WrapsTheOutputInProgramOutputText_WhenTheHelperIsInScope() {
        let fixedText = ApplyFix(`package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

func T() {
    let result = EmittedOracle.Evaluate("")
    Assert.Equal("5\n", result.Output)
}
`)
        Assert.Contains(
            "Assert.Equal(\"5\\n\", ProgramOutput.Text(result.Output))",
            fixedText,
            StringComparison.Ordinal
        )
    }

    @Fact
    func Fix_QualifiesProgramOutputText_WhenItsPackageIsNotImported() {
        let fixedText = ApplyFix(`package Other

import System.Diagnostics
import Xunit

async func T(process Process) {
    Assert.Equal("5\n", process.StandardOutput.ReadToEnd())
    Assert.Equal("6\n", await process.StandardOutput.ReadToEndAsync())
}
`)
        Assert.Equal(`package Other

import System.Diagnostics
import Xunit

async func T(process Process) {
    Assert.Equal("5\n", GSharp.Tests.ProgramOutput.Text(process.StandardOutput.ReadToEnd()))
    Assert.Equal("6\n", GSharp.Tests.ProgramOutput.Text(await process.StandardOutput.ReadToEndAsync()))
}
`, fixedText)
    }

    /// A project that does not link `ProgramOutput` gets the report without a fix.
    @Fact
    func Fix_IsNotOffered_WhenTheProjectDoesNotHaveTheHelper() {
        let compilation = Compilation(
            SyntaxTree.Parse(SourceText.From(Stubs.Split(GSharpAnalyzerVerifier.UnitSeparator)[0], "xunit.gs")),
            SyntaxTree.Parse(SourceText.From(`package Other

import System.Diagnostics
import Xunit

func T(process Process) {
    Assert.Equal("5\n", process.StandardOutput.ReadToEnd())
}
`, "sample.gs"))
        )
        let reported = Assert.Single(
            GSharpAnalyzerDriver.Run(
                compilation,
                ImmutableArray.Create[GSharpDiagnosticAnalyzer](ProgramOutputNormalizationAnalyzer())
            )
        )
        Assert.Equal("GSA0011", reported.Id)
        let registry = CodeFixRegistry()
        registry.Add(ProgramOutputNormalizationCodeFixProvider())
        Assert.Empty(CodeFixService(registry).GetFixes(compilation, reported))
    }

    /// Applies every GSA0011 fix to the last unit and returns its new text, which must give no GSA0011.
    private func ApplyFix(source string) string {
        let units = (Stubs + source).Split("// ---8<--- cs2gs:next-compilation-unit ---\n")
        let trees = ImmutableArray.CreateBuilder[SyntaxTree]()
        for var i = 0; i < units.Length; i++ {
            trees.Add(SyntaxTree.Parse(SourceText.From(units[i], "unit$i.gs")))
        }
        let analyzers = ImmutableArray.Create[GSharpDiagnosticAnalyzer](ProgramOutputNormalizationAnalyzer())
        let registry = CodeFixRegistry()
        registry.Add(ProgramOutputNormalizationCodeFixProvider())
        let service = CodeFixService(registry)
        var tree = trees[trees.Count - 1]
        var compilation = Compilation(trees.ToArray())
        var diagnostics = GSharpAnalyzerDriver.Run(compilation, analyzers)
        Assert.NotEmpty(diagnostics)
        var remaining = diagnostics.Length
        while diagnostics.Length > 0 {
            Assert.True(remaining > 0, "a fix left its own output reported: " + tree.Text.ToString())
            remaining--
            let fix = Assert.Single(service.GetFixes(compilation, diagnostics[0]))
            Assert.Equal(Applicability.MachineApplicable, fix.Applicability)
            tree = Assert.Single(service.Apply(fix))
            trees[trees.Count - 1] = tree
            compilation = Compilation(trees.ToArray())
            Assert.True(
                !compilation
                    .GlobalScope
                    .Diagnostics
                    .Concat(compilation.BoundProgram.Diagnostics)
                    .Any((d Diagnostic) -> d.IsError),
                tree.Text.ToString()
            )
            diagnostics = GSharpAnalyzerDriver.Run(compilation, analyzers)
        }
        return tree.Text.ToString()
    }
}
