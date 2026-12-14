package GSharp.Compiler.Tests

import System
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #6394: a value tuple in an imported or native variant interface slot
/// widens a tuple element from `T` to `T?` (`out` slot) or accepts the reverse
/// (`in` slot), as a top-level tuple does. The views are one runtime type, so the
/// conversion emits no cast and verifies. Narrowing and nested invariant
/// containers stay rejected.
class Issue6394VariantTupleArgumentNullabilityTests {
    @Fact
    func VariantTupleElementWidening_CompilesVerifiesAndRuns() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = RuntimeReferences()
        const source = `import System
import System.Collections.Generic
import System.Linq

interface IRows[out T] {
    func First() T;
}

class Rows : IRows[(int32, string)] {
    func First() (int32, string) -> (7, "seven")
}

class ByName : IComparer[(int32, string?)] {
    func Compare(x (int32, string?), y (int32, string?)) int32 -> string.CompareOrdinal(x.Item2, y.Item2)
}

func Stated() IReadOnlyList[(N int32, V string)] {
    let rows = List[(N int32, V string)]()
    rows.Add((2, "bb"))
    rows.Add((1, "a"))
    return rows
}

func Widened() IReadOnlyList[(N int32, V string?)] -> Stated()

func Sorted(comparer IComparer[(int32, string)]) string {
    let items = List[(int32, string)]()
    items.Add((2, "b"))
    items.Add((1, "a"))
    items.Sort(comparer)
    return string.Join(",", items.Select((item (int32, string)) -> item.Item2))
}

func Main() {
    var total = 0
    for row in Widened() {
        total += row.N + (row.V?.Length ?? 0)
    }
    let projected IEnumerable[(int32, string?)] = List[(int32, string)]{(5, "x")}
    for item in projected {
        total += item.Item1
    }
    let native IRows[(int32, string?)] = Rows()
    Console.WriteLine("${total}|${Sorted(ByName())}|${native.First().Item2}")
}
`
        let references = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        let dll = fixture.Compile(source, "VariantTupleWidening6394", executable: true, references)
        IlVerifier.Verify(dll, runtimeReferences)
        Assert.Equal(Encoding.UTF8.GetBytes("11|a,b|seven" + Environment.NewLine), fixture.RunBytes(dll))
    }

    @Theory
    @InlineData(
        "narrowing",
        "func Bad(rows List[(int32, string?)]) IEnumerable[(int32, string)] {\n    return rows\n}",
        "GS0155",
        "rows"
    )
    @InlineData(
        "contravariant-read",
        "func Bad(comparer IComparer[(int32, string)]) IComparer[(int32, string?)] {\n    return comparer\n}",
        "GS0155",
        "comparer"
    )
    // Issue #6395: GS0155, not GS0156. GS0156 said that an explicit conversion exists, but that
    // checked cast is the unsound view that #6395 rejects, so no conversion exists.
    @InlineData(
        "nested-invariant",
        "func Bad(rows List[(int32, List[string])]) IEnumerable[(int32, List[string?])] {\n    return rows\n}",
        "GS0155",
        "rows"
    )
    @InlineData(
        "invariant-generic",
        "func Bad(rows List[(int32, string)]) List[(int32, string?)] {\n    return rows\n}",
        "GS0155",
        "rows"
    )
    func UnsoundVariantTupleConversions_AreRejected(
        name string,
        body string,
        expectedId string,
        expectedSnippet string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Collections.Generic\n\n" + body + "\n"
        let (code, output) = fixture.TryCompile(
            source,
            "Rejected6394_" + name,
            executable: false,
            RuntimeReferences().Select((path string) -> "/r:" + path).ToArray()
        )
        Assert.NotEqual(0, code)
        let match = Assert.Single(
            Regex.Matches(output, `Rejected6394_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
        )
        Assert.Equal(expectedId, match.Groups[5].Value)
        let line = int32.Parse(match.Groups[1].Value)
        let startCol = int32.Parse(match.Groups[2].Value)
        let endCol = int32.Parse(match.Groups[4].Value)
        Assert.Equal(line, int32.Parse(match.Groups[3].Value))
        Assert.Equal(expectedSnippet, source.Split('\n')[line - 1].Substring(startCol - 1, endCol - startCol))
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    private func RuntimeReferences()[]string -> Directory
        .GetFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
        .OrderBy((path string) -> path, StringComparer.Ordinal)
        .ToArray()
}
