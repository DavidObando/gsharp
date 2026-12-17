// <copyright file="Issue6584LayoutTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Xunit

/// Issue #6584: layout of member chains whose link arguments wrap, of array
/// types after a name, and of with-expressions. Each test pins the whole
/// output and checks that it is a fixed point of the formatter.
class Issue6584LayoutTests {
    @Fact
    func Format_NestsTheWrappedArgumentsOfAChainLinkUnderTheLink() {
        AssertFormats(`func Index(entries IEnumerable[string]) string -> entries.Select((entry string) -> entry.Trim()).Where((entry string) -> entry.Length > 0).Aggregate((left string, right string) -> left + ", " + right + " and some more text to make this argument list wrap", (all string) -> all.Trim())
`, `func Index(entries IEnumerable[string]) string -> entries
    .Select((entry string) -> entry.Trim())
    .Where((entry string) -> entry.Length > 0)
    .Aggregate(
        (left string, right string) -> left + ", " + right + " and some more text to make this argument list wrap",
        (all string) -> all.Trim()
    )
`)
    }

    @Fact
    func Format_LaysOutATwoLinkChainWhoseFirstCallWrapsLinkByLink() {
        AssertFormats(`func Index(entries IEnumerable[string]) string -> entries.Select((entry string) -> entry.Trim() + " with a suffix that makes this lambda long enough").Aggregate((left string, right string) -> left + ", " + right)
`, `func Index(entries IEnumerable[string]) string -> entries
    .Select((entry string) -> entry.Trim() + " with a suffix that makes this lambda long enough")
    .Aggregate((left string, right string) -> left + ", " + right)
`)
    }

    @Fact
    func Format_SeparatesANameFromItsArrayTypeButNotIndexesGenericsOrLiterals() {
        AssertFormats(`class Stock(Items[]Item, Lookup map[string, []int32], Pairs List[[]int32])

func Count(names[]string, parts[]int32)[]int32 {
    let local[]string = []string{"a"}
    let grid[2]int32 = [2]int32{1, 2}
    let list = List[string]()
    return []int32{names.Length + parts[0], local[0].Length, grid[1], list.Count}
}
`, `class Stock(Items []Item, Lookup map[string, []int32], Pairs List[[]int32])

func Count(names []string, parts []int32) []int32 {
    let local []string = []string{"a"}
    let grid [2]int32 = [2]int32{1, 2}
    let list = List[string]()
    return []int32{names.Length + parts[0], local[0].Length, grid[1], list.Count}
}
`)
    }

    private func AssertFormats(input string, expected string) {
        let result = GSharpFormatter.Format(SourceText.From(input))
        Assert.Empty(result.Diagnostics)
        let text = result.Text!!.ToString()
        Assert.Equal(expected, text)
        Assert.Equal(text, GSharpFormatter.Format(result.Text!!).Text!!.ToString())
    }
}
