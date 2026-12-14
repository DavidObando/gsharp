package GSharp.Compiler.Tests

import System
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// Issue #6396: when an explicitly typed lambda parameter does not accept the
/// element type of the candidate's delegate parameter, the call reports that
/// error and not also GS0159 "Cannot find function". A misspelled function, or
/// a call with no lambda parameter mismatch, still reports GS0159. So does an
/// enclosing call whose argument holds the mismatched call.
class Issue6396LambdaArgumentCascadeTests {
    @Theory
    @InlineData("instance-reference-element", "List[string]().Find((s int32) -> true)", "GS0155", "int32")
    @InlineData(
        "instance-tuple-element",
        "List[(int32, string)]().Find((p (int32, int32)) -> true)",
        "GS0155",
        "(int32, int32)"
    )
    @InlineData("checked-wrapper", "List[string]().Find(checked((s int32) -> true))", "GS0155", "int32")
    @InlineData("unchecked-wrapper", "List[string]().Find(unchecked((s int32) -> true))", "GS0155", "int32")
    @InlineData("misspelled-function", "List[string]().Fnd((s string) -> true)", "GS0159", "Fnd((s string) -> true)")
    @InlineData("non-lambda-argument", "List[string]().Find(1)", "GS0159", "Find(1)")
    func CallWithOneArgumentError_ReportsOneDiagnostic(name string, call string, id string, snippet string) {
        let (source, output) = CompileRejected(name, call)
        let match = Assert.Single(ErrorPattern().Matches(output))
        Assert.Equal(id, match.Groups[5].Value)
        Assert.Equal(snippet, Span(source, match))
    }

    @Fact
    func EnclosingMissingCall_KeepsItsGS0159() {
        let (source, output) = CompileRejected("enclosing-call", "\"\".Fnd(List[string]().Find((s int32) -> true))")
        let errors = ErrorPattern()
            .Matches(output)
            .Select((m Match) -> m.Groups[5].Value + " " + Span(source, m))
            .ToArray()
        Assert.Equal([]string{"GS0159 Fnd(List[string]().Find((s int32) -> true))", "GS0155 int32"}, errors)
    }

    /// The literal's target comes from its context, not from a candidate of the
    /// missing call, so the missing call keeps its GS0159.
    @Theory
    @InlineData("array-element", "\"\".Fnd([]Predicate[string]{(s int32) -> true})")
    @InlineData("parenthesized-assignment", "\"\".Fnd((p = (s int32) -> true))")
    @InlineData("object-initializer", "\"\".Fnd(Holder{P: (s int32) -> true})")
    func MissingCallWithAContextTypedLiteral_KeepsItsGS0159(name string, call string) {
        let (_, output) = CompileRejected(name, call)
        let ids = ErrorPattern().Matches(output).Select((m Match) -> m.Groups[5].Value).ToArray()
        Assert.Contains("GS0159", ids)
        Assert.Contains("GS0155", ids)
    }

    private func CompileRejected(name string, call string)(string, string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System\nimport System.Collections.Generic\n\nfunc Check() {\n    var p Predicate[string] = (s string) -> true\n    let found = " +
            call +
            "\n}\n\nclass Holder {\n    var P Predicate[string]? = nil\n}\n"
        let (code, output) = fixture.TryCompile(
            source,
            "Rejected6396_" + name,
            executable: false,
            Directory
                .GetFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
                .OrderBy((path string) -> path, StringComparer.Ordinal)
                .Select((path string) -> "/r:" + path)
                .ToArray()
        )
        Assert.NotEqual(0, code)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        return (source, output)
    }

    private func ErrorPattern() Regex -> Regex(`Rejected6396_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)

    private func Span(source string, match Match) string {
        let line = int32.Parse(match.Groups[1].Value)
        Assert.Equal(line, int32.Parse(match.Groups[3].Value))
        let startCol = int32.Parse(match.Groups[2].Value)
        let endCol = int32.Parse(match.Groups[4].Value)
        return source.Split('\n')[line - 1].Substring(startCol - 1, endCol - startCol)
    }
}
