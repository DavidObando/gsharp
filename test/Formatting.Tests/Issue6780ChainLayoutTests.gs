// <copyright file="Issue6780ChainLayoutTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Xunit

/// Issue #6780: a `!!` or a comment between two calls does not end the member
/// chain. Each test pins the whole output and checks that it is a fixed point.
class Issue6780ChainLayoutTests {
    @Fact
    func Format_LaysOutAChainThroughANullAssertionLinkByLink() {
        AssertFormats(`func Read(delta Delta) string -> typeof(Delta).GetProperty("BodyLocalFallbackReason", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(delta)?.ToString() ?? "(none)"
`, `func Read(delta Delta) string -> typeof(Delta)
    .GetProperty("BodyLocalFallbackReason", BindingFlags.Instance | BindingFlags.NonPublic)!!
    .GetValue(delta)
    ?.ToString() ??
    "(none)"
`)
    }

    @Fact
    func Format_LaysOutAChainThroughATrailingLineCommentLinkByLink() {
        AssertFormats(`func Main() {
    var doubledEvens = list.Where(func(x int32) bool {
        return x % 2 == 0
    }) // even numbers
    .Select(func(x int32) int32 {
        return x * 10
    })
}
`, `func Main() {
    var doubledEvens = list
        .Where(
            func(x int32) bool {
                return x % 2 == 0
            }
        ) // even numbers
        .Select(
            func(x int32) int32 {
                return x * 10
            }
        )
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
