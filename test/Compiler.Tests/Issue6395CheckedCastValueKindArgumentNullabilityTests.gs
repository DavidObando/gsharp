package GSharp.Compiler.Tests

import System
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #6395: a checked cast to a variant interface view keeps the inner
/// nullability of a value-kind type argument (a tuple or a generic struct). A
/// nested invariant container in that argument must not change its element
/// nullability, because the view shares the runtime object with the source.
/// Casts whose views agree still compile, verify and run.
class Issue6395CheckedCastValueKindArgumentNullabilityTests {
    @Fact
    func SoundValueKindArgumentCasts_CompileVerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = RuntimeReferences()
        const source = `import System
import System.Collections.Generic
import System.Linq

func Main() {
    let rows = List[(int32, List[string])]()
    rows.Add((1, List[string]{"a"}))
    let same = cast[IEnumerable[(int32, List[string])]](rows)
    let back = cast[List[(int32, List[string])]](same)
    let widened = cast[IEnumerable[(int32, string?)]](List[(int32, string)]{(2, "b")})
    let pairs = List[KeyValuePair[int32, List[string]]]()
    pairs.Add(KeyValuePair[int32, List[string]](3, List[string]{"c"}))
    let pairView = cast[IEnumerable[KeyValuePair[int32, List[string]]]](pairs)
    let nullableRows = List[(int32, List[string?])]()
    nullableRows.Add((4, List[string?]{nil}))
    let nullableView = cast[IReadOnlyList[(int32, List[string?])]](nullableRows)
    let entries = List[KeyValuePair[string, object?]]()
    entries.Add(KeyValuePair[string, object?]("d", nil))
    let entryView = cast[IReadOnlyCollection[KeyValuePair[string, object?]]](entries)
    let keyed = List[KeyValuePair[int32?, List[string]]]()
    keyed.Add(KeyValuePair[int32?, List[string]](nil, List[string]{"e"}))
    let keyedView = cast[IEnumerable[KeyValuePair[int32?, List[string]]]](keyed)
    var total = 0
    for row in back {
        total += row.Item1 + row.Item2.Count
    }
    for item in widened {
        total += item.Item1
    }
    for pair in pairView {
        total += pair.Key
    }
    for row in nullableView {
        total += row.Item1 + row.Item2.Count
    }
    total += entryView.Count
    for entry in keyedView {
        total += entry.Value.Count
    }
    Console.WriteLine("${total}|${same.Count()}")
}
`
        let references = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        let dll = fixture.Compile(source, "SoundCasts6395", executable: true, references)
        IlVerifier.Verify(dll, runtimeReferences)
        Assert.Equal(Encoding.UTF8.GetBytes("14|1" + Environment.NewLine), fixture.RunBytes(dll))
    }

    @Theory
    @InlineData(
        "tuple-enumerable",
        "func Bad(rows List[(int32, List[string])]) IEnumerable[(int32, List[string?])] -> cast[IEnumerable[(int32, List[string?])]](rows)",
        "rows"
    )
    @InlineData(
        "tuple-read-only-list",
        "func Bad(rows List[(int32, List[string])]) IReadOnlyList[(int32, List[string?])] -> cast[IReadOnlyList[(int32, List[string?])]](rows)",
        "rows"
    )
    @InlineData(
        "tuple-narrowing",
        "func Bad(rows List[(int32, List[string?])]) IEnumerable[(int32, List[string])] -> cast[IEnumerable[(int32, List[string])]](rows)",
        "rows"
    )
    @InlineData(
        "struct-argument",
        "func Bad(pairs List[KeyValuePair[int32, List[string]]]) IEnumerable[KeyValuePair[int32, List[string?]]] -> cast[IEnumerable[KeyValuePair[int32, List[string?]]]](pairs)",
        "pairs"
    )
    @InlineData(
        "nested-tuple",
        "func Bad(rows List[(int32, (int32, List[string]))]) IEnumerable[(int32, (int32, List[string?]))] -> cast[IEnumerable[(int32, (int32, List[string?]))]](rows)",
        "rows"
    )
    @InlineData(
        "tuple-element-narrowing",
        "func Bad(rows List[(int32, string?)]) IEnumerable[(int32, string)] -> cast[IEnumerable[(int32, string)]](rows)",
        "rows"
    )
    @InlineData(
        "struct-argument-narrowing",
        "func Bad(pairs List[KeyValuePair[int32, List[string?]]]) IEnumerable[KeyValuePair[int32, List[string]]] -> cast[IEnumerable[KeyValuePair[int32, List[string]]]](pairs)",
        "pairs"
    )
    @InlineData(
        "struct-reference-element-narrowing",
        "func Bad(entries List[KeyValuePair[string, object?]]) IEnumerable[KeyValuePair[string, object]] -> cast[IEnumerable[KeyValuePair[string, object]]](entries)",
        "entries"
    )
    @InlineData(
        "struct-value-nullable-key",
        "func Bad(pairs List[KeyValuePair[int32?, List[string]]]) IEnumerable[KeyValuePair[int32?, List[string?]]] -> cast[IEnumerable[KeyValuePair[int32?, List[string?]]]](pairs)",
        "pairs"
    )
    @InlineData(
        "struct-array-key",
        "func Bad(pairs List[KeyValuePair[[]int32?, List[string]]]) IEnumerable[KeyValuePair[[]int32?, List[string?]]] -> cast[IEnumerable[KeyValuePair[[]int32?, List[string?]]]](pairs)",
        "pairs"
    )
    @InlineData(
        "struct-long-tuple-value",
        "func Bad(pairs List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, List[string])]]) IEnumerable[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, List[string?])]] -> cast[IEnumerable[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, List[string?])]]](pairs)",
        "pairs"
    )
    @InlineData(
        "struct-sequence-key",
        "func Bad(pairs List[KeyValuePair[sequence[int32?], List[string]]]) IEnumerable[KeyValuePair[sequence[int32?], List[string?]]] -> cast[IEnumerable[KeyValuePair[sequence[int32?], List[string?]]]](pairs)",
        "pairs"
    )
    @InlineData(
        "struct-function-key",
        "func Bad(pairs List[KeyValuePair[(int32?) -> bool, List[string]]]) IEnumerable[KeyValuePair[(int32?) -> bool, List[string?]]] -> cast[IEnumerable[KeyValuePair[(int32?) -> bool, List[string?]]]](pairs)",
        "pairs"
    )
    func UnsoundValueKindArgumentCasts_AreRejected(name string, body string, expectedSnippet string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "import System.Collections.Generic\n\n" + body + "\n"
        let (code, output) = fixture.TryCompile(
            source,
            "Rejected6395_" + name,
            executable: false,
            RuntimeReferences().Select((path string) -> "/r:" + path).ToArray()
        )
        Assert.NotEqual(0, code)
        let match = Assert.Single(
            Regex.Matches(output, `Rejected6395_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
        )
        Assert.Equal("GS0155", match.Groups[5].Value)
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
