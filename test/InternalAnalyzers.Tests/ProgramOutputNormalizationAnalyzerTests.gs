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

    func Equal(expected bool, actual bool) { }

    func Equal(expected []uint8, actual []uint8) { }

    func StartsWith(expected string?, actual string?) { }

    func EndsWith(expected string?, actual string?, ignoreCase bool = false, ignoreSpace bool = false) { }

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

    /// Emitting replaces an interpolated initializer by calls of a string handler; the newline in it is found
    /// all the same, in the type that reads the field and in another one.
    @Fact
    func ReportsThePlatformNewline_InAnInterpolatedInitializer_AfterEmitting() {
        let produced = AnalyzerTestHelper.RunWithReferencePack(ProgramOutputNormalizationAnalyzer(), Stubs + `package GSharp.Tests.Sample

import System
import Xunit

class Holder {
    private let instance string = "a${Environment.NewLine}"

    func T(output string) {
        Assert.Equal(instance, output)
        Assert.Equal(Joined, output)
        Assert.Equal(Cases.Outside, output)
        Assert.Equal(Cases.Plain, output)
    }

    shared {
        private let Joined string = "2${Environment.NewLine}3" + "4"
    }
}

shared class Cases {
    let Outside string = "3${Environment.NewLine}4${Environment.NewLine}"
    let Plain string = "3${1 + 1}\n"
}
`)
        Assert.Equal([]string{"GSA0012 instance", "GSA0012 Joined", "GSA0012 Cases.Outside"}, produced)
    }

    /// The reported code of one statement: named arguments in any order, omitted optional parameters, and the
    /// forms of a text that the platform newline can or cannot reach. Nothing is reported for an empty text.
    /// The block of a `guard let` with a condition is in the bound tree twice, and so is its report.
    @Theory
    @InlineData("", "Assert.Equal(expected: \"1\\n\", actual: result.Output)", "GSA0011 result.Output")
    @InlineData("", "Assert.Equal(actual: result.Output, expected: \"1\\n\")", "GSA0011 result.Output")
    @InlineData("", "Assert.EndsWith(\"1\\n\", result.Output, ignoreCase: true)", "GSA0011 result.Output")
    @InlineData("", "Assert.Equal(actual: text, expected: \"1\\n\")", "")
    @InlineData("", "Assert.Equal(expected: Environment.NewLine, actual: text)", "GSA0012 Environment.NewLine")
    @InlineData("", "Assert.Equal(actual: text, expected: Environment.NewLine)", "GSA0012 Environment.NewLine")
    @InlineData(
        "",
        "Assert.Equal(string.Join(value: parts, separator: Environment.NewLine), text)",
        "GSA0012 string.Join(value: parts, separator: Environment.NewLine)"
    )
    @InlineData(
        "",
        "Assert.Equal(string.Join(\"\", \"a\", Environment.NewLine), text)",
        "GSA0012 string.Join(\"\", \"a\", Environment.NewLine)"
    )
    @InlineData(
        "",
        "Assert.Equal(string.Concat(\"a\", \"b\", \"c\", \"d\", Environment.NewLine), text)",
        "GSA0012 string.Concat(\"a\", \"b\", \"c\", \"d\", Environment.NewLine)"
    )
    @InlineData(
        "shared class Cases {\n    let Joined string = string.Join(\"\", \"a\", Environment.NewLine)\n}\n",
        "Assert.Equal(Cases.Joined, text)",
        "GSA0012 Cases.Joined"
    )
    @InlineData("", "Assert.Equal(string.Join(Environment.NewLine, []string{\"a\"}), text)", "")
    @InlineData(
        "",
        "Assert.Equal(string.Join(Environment.NewLine, \"abc\"), text)",
        "GSA0012 string.Join(Environment.NewLine, \"abc\")"
    )
    @InlineData(
        "",
        "Assert.Equal(string.Join(Environment.NewLine, parts), text)",
        "GSA0012 string.Join(Environment.NewLine, parts)"
    )
    @InlineData("", "Assert.Equal(\"plain\".ReplaceLineEndings(), text)", "")
    @InlineData(
        "shared class Cases {\n    const Plain string = \"plain\"\n}\n",
        "Assert.Equal(Cases.Plain.ReplaceLineEndings(), text)",
        ""
    )
    @InlineData("", "Assert.Equal(text.ReplaceLineEndings(), text)", "GSA0012 text.ReplaceLineEndings()")
    @InlineData("let Lines = \"a\" + Environment.NewLine\n", "Assert.Equal(Lines, text)", "GSA0012 Lines")
    @InlineData("var Lines = \"a\" + Environment.NewLine\n", "Lines = \"a\\n\"\n    Assert.Equal(Lines, text)", "")
    @InlineData(
        "shared class Cases {\n    let Width int32 = Environment.NewLine.Length\n}\n",
        "Assert.Equal(Cases.Width, 2)",
        ""
    )
    @InlineData(
        "",
        "var lines = Environment.NewLine\n    try {\n        lines = \"a\\n\"\n    } catch (e Exception) {\n        lines = \"b\\n\"\n    }\n    Assert.Equal(lines, text)",
        ""
    )
    @InlineData(
        "",
        "var lines = Environment.NewLine\n    try {\n        lines = text.Trim()\n    } catch (e Exception) { }\n    Assert.Equal(lines, text)",
        "GSA0012 lines"
    )
    @InlineData(
        "",
        "var thrown = \"\\n\"\n    try {\n        text.Trim()\n    } catch (e Exception) {\n        thrown = Environment.NewLine\n        throw e\n    }\n    Assert.Equal(thrown, text)",
        ""
    )
    @InlineData(
        "",
        "var caught = \"\\n\"\n    try {\n        caught = Environment.NewLine\n        throw Exception()\n    } catch (e Exception) { }\n    Assert.Equal(caught, text)",
        "GSA0012 caught"
    )
    @InlineData(
        "",
        "var once = Environment.NewLine\n    do {\n        once = \"\\n\"\n    } while false\n    Assert.Equal(once, text)",
        ""
    )
    @InlineData(
        "",
        "var skipped = Environment.NewLine\n    do {\n        if text == \"\" {\n            break\n        }\n        skipped = \"\\n\"\n    } while false\n    Assert.Equal(skipped, text)",
        "GSA0012 skipped"
    )
    @InlineData(
        "",
        "var both = Environment.NewLine\n    if text != \"\" && (both = \"\\n\") == \"\\n\" {\n        Assert.Equal(both, text)\n    }",
        ""
    )
    @InlineData(
        "",
        "var either = Environment.NewLine\n    if text != \"\" || (either = \"\\n\") == \"\\n\" {\n        Assert.Equal(either, text)\n    }",
        "GSA0012 either"
    )
    @InlineData(
        "",
        "var after = Environment.NewLine\n    if text != \"\" && (after = \"\\n\") == \"\\n\" {\n        text.Trim()\n    }\n    Assert.Equal(after, text)",
        "GSA0012 after"
    )
    @InlineData("", "Assert.Equal(string.Join(Environment.NewLine, Array.Empty[string]()), text)", "")
    @InlineData(
        "",
        "var chained = Environment.NewLine\n    if (text != \"\" && (chained = \"\\n\") == \"\\n\") && parts.Length > 0 {\n        Assert.Equal(chained, text)\n    }",
        ""
    )
    @InlineData(
        "",
        "var returned = \"\\n\"\n    try {\n        if text == \"\" {\n            returned = Environment.NewLine\n            return\n        }\n        text.Trim()\n    } catch (e Exception) { }\n    Assert.Equal(returned, text)",
        ""
    )
    @InlineData(
        "",
        "var looped = Environment.NewLine\n    while text != \"\" && (looped = \"\\n\") == \"\\n\" {\n        Assert.Equal(looped, text)\n    }",
        ""
    )
    @InlineData(
        "",
        "var repeated = Environment.NewLine\n    for text != \"\" && (repeated = \"\\n\") == \"\\n\" {\n        Assert.Equal(repeated, text)\n    }",
        ""
    )
    @InlineData(
        "",
        "var behind = Environment.NewLine\n    while text != \"\" && (behind = \"\\n\") == \"\\n\" { }\n    Assert.Equal(behind, text)",
        "GSA0012 behind"
    )
    @InlineData(
        "",
        "var bound = Environment.NewLine\n    let maybe string? = text\n    if let value = maybe && value != \"\" && (bound = \"\\n\") == \"\\n\" {\n        Assert.Equal(bound, value)\n    }",
        ""
    )
    @InlineData(
        "",
        "var unbound = Environment.NewLine\n    let maybe string? = text\n    if let value = maybe && value != \"\" && (unbound = \"\\n\") == \"\\n\" {\n        value.Trim()\n    } else {\n        Assert.Equal(unbound, text)\n    }",
        "GSA0012 unbound"
    )
    @InlineData(
        "",
        "var pulled = Environment.NewLine\n    let maybe string? = text\n    while let value = maybe && value != \"\" && (pulled = \"\\n\") == \"\\n\" {\n        Assert.Equal(pulled, value)\n    }",
        ""
    )
    @InlineData(
        "",
        "var guarded = Environment.NewLine\n    let maybe string? = text\n    guard let value = maybe && value != \"\" && (guarded = \"\\n\") == \"\\n\" else {\n        Assert.Equal(guarded, text)\n        return\n    }",
        "GSA0012 guarded; GSA0012 guarded"
    )
    @InlineData(
        "",
        "var chosen = Environment.NewLine\n    Assert.Equal(if text != \"\" && (chosen = \"\\n\") == \"\\n\" { chosen } else { \"\" }, text)",
        ""
    )
    @InlineData(
        "",
        "var other = Environment.NewLine\n    Assert.Equal(if text != \"\" && (other = \"\\n\") == \"\\n\" { \"\" } else { other }, text)",
        "GSA0012 if text != \"\" && (other = \"\\n\") == \"\\n\" { \"\" } else { other }"
    )
    @InlineData(
        "",
        "var cased = Environment.NewLine\n    switch text {\n        case \"a\" when text != \"\" && (cased = \"\\n\") == \"\\n\" {\n            Assert.Equal(cased, text)\n        }\n        default { }\n    }",
        ""
    )
    @InlineData(
        "",
        "var stepped = Environment.NewLine\n    for var i = 0; text != \"\" && (stepped = \"\\n\") == \"\\n\"; i++ {\n        Assert.Equal(stepped, text)\n    }",
        ""
    )
    @InlineData(
        "",
        "var passed = Environment.NewLine\n    for var i = 0; text != \"\" && (passed = \"\\n\") == \"\\n\"; i++ { }\n    Assert.Equal(passed, text)",
        "GSA0012 passed"
    )
    func Reports_OnlyWhatReachesTheAssertion(declarations string, statement string, reported string) {
        let source = "package GSharp.Tests.Sample\n\nimport GSharp.Tests\nimport System\nimport Xunit\n\n" +
            declarations +
            "\nfunc T(result EmittedOracleResult, text string, parts []string) {\n    " +
            statement +
            "\n}\n"
        let produced = AnalyzerTestHelper.RunWithReferencePack(ProgramOutputNormalizationAnalyzer(), Stubs + source)
        Assert.Equal(reported, string.Join("; ", produced))
    }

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

    /// The value of a text decides, whatever branch, assignment or field supplies it. The conditional
    /// expectation is the one of `Issue2388NullableCustomEqualityEmitTests`.
    @Fact
    func ReportsThePlatformNewline_ThatCanReachTheAssertion() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import System
import System.Text
import Xunit

open class Base {
    let Inherited string = Environment.NewLine
}

interface Constants {
    shared {
        let Shared string = Environment.NewLine
    }
}

class Holder : Base {
    private let Maybe string? = "a" + Environment.NewLine

    private let Copy string = Environment.NewLine

    shared {
        private let Common string = "a${Environment.NewLine}"
    }

    func T(output string) {
        Assert.Equal([|Maybe|], output)
        Assert.Equal([|Common|], output)
        Assert.Equal([|Copy|], output)
        Assert.Equal([|Inherited|], output)
        Assert.Equal([|Constants.Shared|], output)
    }
}

func Branches(output string, expected bool, count int32) {
    Assert.Equal([|if expected { "True${Environment.NewLine}" } else { "False${Environment.NewLine}" }|], output)
    Assert.Equal([|if expected { "True\n" } else { Environment.NewLine }|], output)
    let chosen = switch count {
        case 1: "a\n"
        default: Environment.NewLine
    }
    Assert.Equal([|chosen|], output)
    Assert.Equal([|Encoding.UTF8.GetBytes(Environment.NewLine)|], Encoding.UTF8.GetBytes(output))
}

func AfterSwitch(output string, count int32) {
    var expected = "a\n"
    switch count {
        case 1 {
            expected = Environment.NewLine
        }
        default { }
    }
    Assert.Equal([|expected|], output)
}

func AfterTry(output string) {
    var expected = "a\n"
    try {
        expected = Environment.NewLine
        throw Exception("x")
    } catch (e Exception) {
        Assert.Equal([|expected|], output)
    }
}

func Assignments(output string, flag bool, maybe string?) {
    var oneBranch = "a\n"
    if flag {
        oneBranch = "a" + Environment.NewLine
    }
    Assert.Equal([|oneBranch|], output)
    var skipped = Environment.NewLine
    if flag && (skipped = "a\n") == "" { }
    Assert.Equal([|skipped|], output)
    var skippedCall = Environment.NewLine
    maybe?.Equals(skippedCall = "a\n")
    Assert.Equal([|skippedCall|], output)
    var appended = "a" + Environment.NewLine
    appended += "b"
    Assert.Equal([|appended|], output)
    var nextRound = "a"
    for var i = 0; i < 2; i++ {
        Assert.Equal([|nextRound|], output)
        nextRound = Environment.NewLine
    }
    nextRound = "b\n"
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
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012",
        "GSA0012"
    )

    /// A comparison is no text, a value that is overwritten or in another branch does not reach the
    /// assertion, and another member with the name of a framework one can give any text.
    @Fact
    func IgnoresThePlatformNewline_ThatCannotReachTheAssertion() Task -> AnalyzerTestHelper.AssertDiagnosticsAsync(
        ProgramOutputNormalizationAnalyzer(),
        Stubs + `package GSharp.Tests.Sample

import System
import Xunit

shared class CustomFormatting {
    prop NewLine string -> "\n"

    func Join(separator string, text string) string -> text

    func Concat(left string, right string) string -> left

    func ReplaceLineEndings() string -> "\n"

    func GetBytes(text string) []uint8 -> []uint8{}
}

class Holder {
    private let Lines string = CustomFormatting.NewLine

    private let Tail string = if true {
        CustomHandler().AppendFormatted(Environment.NewLine)
        "a\n"
    } else {
        "b\n"
    }

    private let Same bool = Environment.NewLine == "\n"

    func T(output string) {
        Assert.Equal(Lines, output)
        Assert.Equal(Tail, output)
        Assert.Equal(Same, true)
    }
}

class CustomHandler {
    func AppendFormatted(text string) { }
}

func Use(text string) { }

func Calls(output string) {
    Assert.Equal(Environment.NewLine == "", false)
    Assert.Equal(CustomFormatting.Join(Environment.NewLine, "a"), output)
    Assert.Equal(CustomFormatting.Concat("a", Environment.NewLine), output)
    Assert.Equal(CustomFormatting.ReplaceLineEndings(), output)
    Assert.Equal(CustomFormatting.GetBytes(Environment.NewLine), []uint8{})
}

func Assignments(output string, flag bool, count int32) {
    var overwritten = Environment.NewLine
    if flag {
        overwritten = "a" + Environment.NewLine
    }
    overwritten = "a\n"
    Assert.Equal(overwritten, output)
    var inArgument = Environment.NewLine
    Use(inArgument = "a\n")
    Assert.Equal(inArgument, output)
    var inMemberCall = Environment.NewLine
    output.Equals(inMemberCall = "a\n")
    Assert.Equal(inMemberCall, output)
    var inCondition = Environment.NewLine
    if (inCondition = "a\n") == "" { }
    Assert.Equal(inCondition, output)
    var inLeftOperand = Environment.NewLine
    if "" == (inLeftOperand = "a\n") && flag { }
    Assert.Equal(inLeftOperand, output)
    var inFinally = Environment.NewLine
    try { } finally {
        inFinally = "a\n"
    }
    Assert.Equal(inFinally, output)
    var beside = Environment.NewLine
    Assert.Equal(string.Concat(beside = "a\n", beside), output)
    var inOwnCondition = Environment.NewLine
    if (inOwnCondition = "a\n") == output {
        Assert.Equal(inOwnCondition, output)
    }
    var sameBranch = "a\n"
    if flag {
        sameBranch = Environment.NewLine
        sameBranch = "b\n"
    }
    Assert.Equal(sameBranch, output)
    var everyBranch = Environment.NewLine
    if flag {
        everyBranch = "a\n"
    } else if count == 0 {
        return
    } else {
        everyBranch = "b\n"
    }
    Assert.Equal(everyBranch, output)
    var everyCase = Environment.NewLine
    switch count {
        case 1 {
            everyCase = "a\n"
        }
        default {
            everyCase = "b\n"
        }
    }
    Assert.Equal(everyCase, output)
    var converted = "a" + Environment.NewLine
    converted = converted.Replace(Environment.NewLine, "\n")
    Assert.Equal(converted, output)
    var branch = "a\n"
    if flag {
        branch = Environment.NewLine
    } else {
        Assert.Equal(branch, output)
    }
    var eachCase = "a\n"
    switch count {
        case 1 {
            eachCase = Environment.NewLine
        }
        default {
            Assert.Equal(eachCase, output)
        }
    }
    for var i = 0; i < 2; i++ {
        var fresh = "a\n"
        Assert.Equal(fresh, output)
        fresh = Environment.NewLine
    }
    var wrapped = "a\n"
    for var i = 0; i < 2; i++ {
        Assert.Equal(wrapped, output)
        wrapped = Environment.NewLine
        wrapped = "b\n"
    }
    var thrown = "a\n"
    if flag {
        thrown = Environment.NewLine
        throw Exception("x")
    }
    Assert.Equal(thrown, output)
    var returned = "a\n"
    if flag {
        returned = Environment.NewLine
        return
    }
    Assert.Equal(returned, output)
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

    /// The fix of a named argument wraps its value, not its name.
    @Fact
    func Fix_WrapsTheValue_OfANamedArgument() {
        let fixedText = ApplyFix(`package GSharp.Tests.Sample

import GSharp.Tests
import Xunit

func T() {
    Assert.Equal(actual: EmittedOracle.Evaluate("").Output, expected: "5\n")
    Assert.Equal(expected: "6\n", actual: EmittedOracle.Evaluate("").ErrorOutput)
}
`)
        Assert.Contains(
            "(actual: ProgramOutput.Text(EmittedOracle.Evaluate(\"\").Output), expected: \"5\\n\")",
            fixedText,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "(expected: \"6\\n\", actual: ProgramOutput.Text(EmittedOracle.Evaluate(\"\").ErrorOutput))",
            fixedText,
            StringComparison.Ordinal
        )
    }

    /// A local, and a type of another package, can have the helper's short name.
    @Theory
    @InlineData("", "    let ProgramOutput = 1\n")
    @InlineData("class ProgramOutput { }\n\n", "")
    @InlineData("interface ProgramOutput { }\n\n", "")
    @InlineData("enum ProgramOutput { A }\n\n", "")
    @InlineData("type ProgramOutput = int32\n\n", "")
    func Fix_QualifiesProgramOutputText_WhenItsShortNameIsTaken(declaration string, local string) {
        let source = "package GSharp.Tests.Sample\n\nimport GSharp.Tests\nimport Xunit\n\n" +
            declaration +
            "func T() {\n" +
            local +
            "    Assert.Equal(\"5\\n\", EmittedOracle.Evaluate(\"\").Output)\n}\n"
        Assert.Contains(
            "GSharp.Tests.ProgramOutput.Text(EmittedOracle.Evaluate(\"\").Output)",
            ApplyFix(source),
            StringComparison.Ordinal
        )
    }

    /// A project that does not link `ProgramOutput` gets the report without a fix.
    /// An unrelated type or local with the name of the helper does not change that.
    @Theory
    @InlineData("", "")
    @InlineData("class ProgramOutput { }\n\n", "")
    @InlineData("", "    let ProgramOutput = 1\n")
    func Fix_IsNotOffered_WhenTheProjectDoesNotHaveTheHelper(declaration string, local string) {
        let compilation = Compilation(
            SyntaxTree.Parse(SourceText.From(Stubs.Split(GSharpAnalyzerVerifier.UnitSeparator)[0], "xunit.gs")),
            SyntaxTree.Parse(SourceText.From(`package Other

import System.Diagnostics
import Xunit

` + declaration + "func T(process Process) {\n" + local + `    Assert.Equal("5\n", process.StandardOutput.ReadToEnd())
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
