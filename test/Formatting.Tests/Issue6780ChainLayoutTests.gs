// <copyright file="Issue6780ChainLayoutTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import Xunit

/// Issue #6780: a `!!` or a comment between two calls does not end the member
/// chain. Each test pins the whole output and checks that it is a fixed point.
class Issue6780ChainLayoutTests {
    @Fact
    func Format_LaysOutAChainThroughANullAssertionLinkByLink() {
        FormatterAssertions.Formats(
            `func Read(delta Delta) string -> typeof(Delta).GetProperty("BodyLocalFallbackReason", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(delta)?.ToString() ?? "(none)"
`,
            `func Read(delta Delta) string -> typeof(Delta)
    .GetProperty("BodyLocalFallbackReason", BindingFlags.Instance | BindingFlags.NonPublic)!!
    .GetValue(delta)
    ?.ToString() ??
    "(none)"
`
        )
    }

    @Fact
    func Format_LaysOutAChainThroughATrailingLineCommentLinkByLink() {
        FormatterAssertions.Formats(`func Main() {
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

    // A line comment breaks its chain: each link and each comment between the links has a line of its own.
    @Theory
    @InlineData(
        "func f() {\n    let x = items // a\n    .Where(x).Select(y)\n}\n",
        "func f() {\n    let x = items // a\n        .Where(x)\n        .Select(y)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    // b\n    .Where(x).Select(y)\n}\n",
        "func f() {\n    let x = items // a\n        // b\n        .Where(x)\n        .Select(y)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items.Where(x) // a\n    .Select(y)\n}\n",
        "func f() {\n    let x = items\n        .Where(x) // a\n        .Select(y)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    // a\n    .Where(x).Select(y)\n}\n",
        "func f() {\n    let x = items\n        // a\n        .Where(x)\n        .Select(y)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n\n    // b\n    .Where(x).Select(y)\n}\n",
        "func f() {\n    let x = items // a\n\n        // b\n        .Where(x)\n        .Select(y)\n}\n"
    )
    @InlineData(
        "func f() {\n    let n = items // a\n    .Count\n}\n",
        "func f() {\n    let n = items // a\n        .Count\n}\n"
    )
    @InlineData(
        "func f() {\n    let n = items.First()!! // a\n    ?.Name\n}\n",
        "func f() {\n    let n = items\n        .First()!! // a\n        ?.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    g(items.Where(x) // a\n    .Select(y), 2)\n}\n",
        "func f() {\n    g(\n        items\n            .Where(x) // a\n            .Select(y),\n        2\n    )\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    /* b */\n    .Where(x)\n}\n",
        "func f() {\n    let x = items // a\n        /* b */\n        .Where(x)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    /* b */ // a\n    .Where(x)\n}\n",
        "func f() {\n    let x = items\n        /* b */ // a\n        .Where(x)\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items.First() // a\n    !!.Name\n}\n",
        "func f() {\n    let x = items\n        .First() // a\n        !!.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !!.Name\n}\n",
        "func f() {\n    let x = items // a\n        !!.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    /* b */\n    !!.Name\n}\n",
        "func f() {\n    let x = items // a\n        /* b */!!.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !!\n    .Name\n}\n",
        "func f() {\n    let x = items // a\n        !!.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !! /* b */ .Name\n}\n",
        "func f() {\n    let x = items // a\n        !! /* b */.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !! // b\n    .Name\n}\n",
        "func f() {\n    let x = items // a\n        !! // b\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !!\n    /* b */\n    .Name\n}\n",
        "func f() {\n    let x = items // a\n        !!\n        /* b */\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    /* b */\n    !!.First() // a\n    .Name\n}\n",
        "func f() {\n    let x = items\n        /* b */!!.First() // a\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    !!.First() // a\n    .Name\n}\n",
        "func f() {\n    let x = items!!\n        .First() // a\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    !!\n    .First() // a\n    .Name\n}\n",
        "func f() {\n    let x = items!!\n        .First() // a\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items\n    /* b */ !!.First() // a\n    .Name\n}\n",
        "func f() {\n    let x = items\n        /* b */!!.First() // a\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    /* b */ .Name\n}\n",
        "func f() {\n    let x = items // a\n        /* b */.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items!!.First() // a\n    .Name\n}\n",
        "func f() {\n    let x = items!!\n        .First() // a\n        .Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items.Where(x) /// a\n    .Select(y).Count()\n}\n",
        "func f() {\n    let x = items\n        .Where(x) /// a\n        .Select(y)\n        .Count()\n}\n"
    )
    @InlineData(
        "func f() {\n    if items.Where(x) // a\n    .Any() {\n        g()\n    }\n}\n",
        "func f() {\n    if items\n        .Where(x) // a\n        .Any() {\n        g()\n    }\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = (a.b // a\n    .c).d\n}\n",
        "func f() {\n    let x = (\n        a\n            .b // a\n            .c\n    ).d\n}\n"
    )
    func Format_LaysOutAChainWithALineCommentLinkByLink(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // The links nest from the line on which the receiver ends, also in an operand on a continuation line.
    @Theory
    @InlineData(
        "let ok = a && // why\nitems.Where(x) // c\n.Any() && b\n",
        "let ok = a && // why\n    items\n        .Where(x) // c\n        .Any() && b\n"
    )
    @InlineData(
        "let ok = aVeryLongConditionNameThatTakesManyColumnsOfTheLine && anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine && items.Where(x) // c\n.Any()\n",
        "let ok = aVeryLongConditionNameThatTakesManyColumnsOfTheLine &&\n    anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine &&\n    items\n        .Where(x) // c\n        .Any()\n"
    )
    func Format_NestsAChainWithALineCommentFromItsReceiver(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // A link that begins with a `!!` or a block comment keeps its dot there, also when its arguments break.
    @Theory
    @InlineData(
        "let ok = a && // why\nitems // c\n/* b */ .Where(func(x int32) bool {\n    return x > 0\n}).Any()\n",
        "let ok = a && // why\n    items // c\n        /* b */.Where(\n            func(x int32) bool {\n                return x > 0\n            }\n        )\n        .Any()\n"
    )
    @InlineData(
        "func f() {\n    let x = items // a\n    !!.Where(func(v int32) bool {\n        return v > 0\n    }).Select(y)\n}\n",
        "func f() {\n    let x = items // a\n        !!.Where(\n            func(v int32) bool {\n                return v > 0\n            }\n        )\n        .Select(y)\n}\n"
    )
    func Format_KeepsADotBehindTheStartOfItsLink(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // A `!!` stays at the end of the line before it. Only a line comment there can move it to a line of its own.
    @Theory
    @InlineData("func f() {\n    let x = items\n        !!\n}\n", "func f() {\n    let x = items!!\n}\n")
    @InlineData("func f() {\n    let x = items\n        !!.Name\n}\n", "func f() {\n    let x = items!!.Name\n}\n")
    @InlineData(
        "func f() {\n    let x = items\n        !!\n        .First()\n        .Name\n}\n",
        "func f() {\n    let x = items!!.First().Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = items /* b */\n        !!.Name\n}\n",
        "func f() {\n    let x = items /* b */!!.Name\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = F(\n        items\n        !!\n    )\n}\n",
        "func f() {\n    let x = F(items!!)\n}\n"
    )
    func Format_KeepsANullAssertionBehindItsOperand(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // Only a line comment between two links breaks a chain, and it breaks no other chain of the statement.
    @Theory
    @InlineData("func f() {\n    let x = items.Where(x).Select(y) // a\n    g()\n}\n")
    @InlineData("func f() {\n    a.b.c = items\n        .Where(x) // a\n        .Select(y)\n}\n")
    func Format_KeepsAChainWithoutALineCommentBetweenItsLinksOnItsLine(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData(
        "func f() {\n    let y = items.Select[int32]((x int32) -> x + 1)?.Where((x int32) -> x > 1).Select[string]((x int32) -> x.ToString())?.ToList()\n}\n",
        "func f() {\n    let y = items\n        .Select[int32]((x int32) -> x + 1)\n        ?.Where((x int32) -> x > 1)\n        .Select[string]((x int32) -> x.ToString())\n        ?.ToList()\n}\n"
    )
    func Format_LaysOutGenericAndNullConditionalLinksLinkByLink(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    @Theory
    @InlineData("func f() {\n    let x = a?[0]\n    let y = a?.b?.c()\n}\n")
    func Format_KeepsANullConditionalIndexBehindItsReceiver(source string) {
        FormatterAssertions.Formats(source, source)
    }
}
