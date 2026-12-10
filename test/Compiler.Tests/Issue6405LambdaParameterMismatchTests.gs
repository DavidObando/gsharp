package GSharp.Compiler.Tests

import System
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// Issue #6405: explicitly typed lambda parameter mismatches on imported
/// extension methods, generic instance methods, and generic static methods
/// report GS0155/GS0156 on the lambda parameter type instead of only GS0159,
/// and emit no PE image.
class Issue6405LambdaParameterMismatchTests {
    @Fact
    func ExactFourLineRepro_ReportsOnlyGS0155OnEachParameterType() {
        const source = `import System
import System.Collections.Generic
import System.Linq

func Check() {
    let a = List[string]().Single((s int32) -> true)
    let b = List[int64]().Where((v string) -> v == "a")
    let c = List[string]().ConvertAll((s int32) -> s.ToString())
    let d = Array.FindIndex([]string{"a"}, (s int32) -> true)
}
`
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(source, "Rejected6405_Repro", executable: false, RuntimeRefArgs())
        Assert.NotEqual(0, code)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Rejected6405_Repro.dll")))
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS0159", output, StringComparison.Ordinal)
        let matches = ErrorPattern().Matches(output)
        Assert.Equal(4, matches.Count)
        let errors = matches.Select((m Match) -> m.Groups[5].Value + " " + Span(source, m)).ToArray()
        Assert.Equal([]string{"GS0155 int32", "GS0155 string", "GS0155 int32", "GS0155 int32"}, errors)
    }

    private func RuntimeRefArgs()[]string -> Directory
        .GetFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
        .OrderBy((path string) -> path, StringComparer.Ordinal)
        .Select((path string) -> "/r:" + path)
        .ToArray()

    private func ErrorPattern() Regex -> Regex(`Rejected6405_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)

    private func Span(source string, match Match) string {
        let line = int32.Parse(match.Groups[1].Value)
        Assert.Equal(line, int32.Parse(match.Groups[3].Value))
        let startCol = int32.Parse(match.Groups[2].Value)
        let endCol = int32.Parse(match.Groups[4].Value)
        return source.Split('\n')[line - 1].Substring(startCol - 1, endCol - startCol)
    }
}
