// <copyright file="TrailingLineCommentTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import Xunit

/// A line comment at the end of a line keeps its place: behind the list element before it, before the
/// continued operand after its operator, and without the blanks at its end wherever it stands in the file.
/// Each test pins the whole output and checks that it is a fixed point.
class TrailingLineCommentTests {
    @Theory
    @InlineData("let a = []int32{\n    1, // one\n    2, // two\n}\n")
    @InlineData("let a = []int32{\n    1, // one\n    2 // two\n}\n")
    @InlineData("let a = []int32{\n    1,\n    // two\n    2,\n}\n")
    @InlineData("let a = []int32{\n    1, // one\n\n    2,\n}\n")
    @InlineData("func f() {\n    g(\n        1, // one\n        2, // two\n    )\n}\n")
    @InlineData("func f(\n    a int32, // a\n    b int32, // b\n) { }\n")
    @InlineData("let m = map[string, int32]{\n    \"a\": 1, // one\n    \"b\": 2,\n}\n")
    func Format_KeepsALineCommentBehindItsListElement(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Fact
    func Format_BreaksAOneLineListAtALineCommentBehindAnElement() {
        FormatterAssertions.Formats(
            "let a = []int32{1, // one\n    2}\n",
            "let a = []int32{\n    1, // one\n    2\n}\n"
        )
    }

    @Theory
    @InlineData("let ok = first && // why\nsecond\n", "let ok = first && // why\n    second\n")
    @InlineData("let ok = a && b && // why\nc && d\n", "let ok = a && b && // why\n    c && d\n")
    @InlineData("let ok = a || // why\nb\n", "let ok = a || // why\n    b\n")
    @InlineData("let s = a + // why\nb\n", "let s = a + // why\n    b\n")
    @InlineData("let s = a ?? // why\nb\n", "let s = a ?? // why\n    b\n")
    @InlineData("let ok = a && // one\n// two\nb\n", "let ok = a && // one\n    // two\n    b\n")
    @InlineData(
        "func f() {\n    if a && // why\n    b {\n        g()\n    }\n}\n",
        "func f() {\n    if a && // why\n        b {\n        g()\n    }\n}\n"
    )
    @InlineData(
        "func f() {\n    g(a && // why\n    b)\n}\n",
        "func f() {\n    g(\n        a && // why\n            b\n    )\n}\n"
    )
    @InlineData(
        "func f(x int32) bool {\n    return x is 1 or // one\n    2\n}\n",
        "func f(x int32) bool {\n    return x is 1 or // one\n        2\n}\n"
    )
    @InlineData(
        "func f(x int32) bool {\n    return x is > 1 and // one\n    < 9\n}\n",
        "func f(x int32) bool {\n    return x is > 1 and // one\n        < 9\n}\n"
    )
    func Format_ContinuesTheOperandAfterALineCommentBehindItsOperator(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    @Theory
    @InlineData(
        "let ok = aVeryLongConditionNameThatTakesManyColumnsOfTheLine && anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine && // why\nthird\n",
        "let ok = aVeryLongConditionNameThatTakesManyColumnsOfTheLine &&\n    anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine && // why\n    third\n"
    )
    @InlineData(
        "let s = aVeryLongConditionNameThatTakesManyColumnsOfTheLine + anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine + // why\nthird\n",
        "let s = aVeryLongConditionNameThatTakesManyColumnsOfTheLine +\n    anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine + // why\n    third\n"
    )
    @InlineData(
        "func f() {\n    if aVeryLongConditionNameThatTakesManyColumnsOfTheLine && anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine && // why\n    third {\n        g()\n    }\n}\n",
        "func f() {\n    if aVeryLongConditionNameThatTakesManyColumnsOfTheLine &&\n        anotherVeryLongConditionNameThatAlsoTakesManyColumnsOfTheLine && // why\n        third {\n        g()\n    }\n}\n"
    )
    func Format_KeepsALineCommentBehindItsOperatorWhenTheExpressionBreaks(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    @Theory
    @InlineData(
        "func f() bool {\n    return a && // why\n        items.Where((x int32) -> x > 1).Select((x int32) -> x * 2).Where((x int32) -> x < 100).Select((x int32) -> x + 1).Count() > 0\n}\n",
        "func f() bool {\n    return a && // why\n        items\n            .Where((x int32) -> x > 1)\n            .Select((x int32) -> x * 2)\n            .Where((x int32) -> x < 100)\n            .Select((x int32) -> x + 1)\n            .Count() > 0\n}\n"
    )
    @InlineData(
        "func f() {\n    if a || // why\n        items.Where((x int32) -> x > 1).Select((x int32) -> x * 2).Where((x int32) -> x < 100).Select((x int32) -> x + 1).Count() > 0 {\n        g()\n    }\n}\n",
        "func f() {\n    if a || // why\n        items\n            .Where((x int32) -> x > 1)\n            .Select((x int32) -> x * 2)\n            .Where((x int32) -> x < 100)\n            .Select((x int32) -> x + 1)\n            .Count() > 0 {\n        g()\n    }\n}\n"
    )
    @InlineData(
        "let ok = a && // why\n    items.Where((x int32) -> x > 1).Select((x int32) -> x * 2).Where((x int32) -> x < 100).Select((x int32) -> x + 1).Count() > 0 && b\n",
        "let ok = a && // why\n    items\n        .Where((x int32) -> x > 1)\n        .Select((x int32) -> x * 2)\n        .Where((x int32) -> x < 100)\n        .Select((x int32) -> x + 1)\n        .Count() > 0 &&\n    b\n"
    )
    func Format_NestsTheWholeOperandAfterALineCommentBehindItsOperator(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // An operand after a comment nests from the continuation line on which its construct begins.
    @Theory
    @InlineData(
        "func f() bool {\n    return aVeryLongConditionNameThatTakesManyColumnsOfTheLine && aVeryLongConditionNameThatTakesManyColumnsOfTheLineSecond && if a && // why\n    b { c } else { d }\n}\n",
        "func f() bool {\n    return aVeryLongConditionNameThatTakesManyColumnsOfTheLine &&\n        aVeryLongConditionNameThatTakesManyColumnsOfTheLineSecond &&\n        if a && // why\n            b {\n            c\n        } else {\n            d\n        }\n}\n"
    )
    func Format_NestsTheOperandAfterALineCommentFromItsContinuationLine(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // The width of a line comment behind a comma or an operator does not break the code before it.
    @Theory
    @InlineData(
        "func f() {\n    g(\n        compute(first, second), // word word word word word word word word word word word word word word word word word word word word end\n        first + second, // word word word word word word word word word word word word word word word word word word word word end\n        items.First(1), // word word word word word word word word word word word word word word word word word word word word end\n        2\n    )\n}\n"
    )
    @InlineData(
        "func f() bool {\n    return compute(first, second) && // word word word word word word word word word word word word word word word word word word word word end\n        b\n}\n"
    )
    @InlineData(
        "func f() {\n    g(\n        compute(first, second), /* x */ // word word word word word word word word word word word word word word word word word word word word end\n        2\n    )\n}\n"
    )
    func Format_KeepsTheCodeBeforeAWideLineCommentOnItsLine(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData("let ok = a && // one\n\nb\n")
    @InlineData("let ok = a && // one\n\n// two\nb\n")
    @InlineData("func f() bool {\n    return a && // one\n\n    // two\n    b\n}\n")
    func Format_EndsTheContinuedOperandAtABlankLine(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData("func f() { }\n// last  \n", "func f() { }\n// last\n")
    @InlineData("func f() { }\n// last\t\n", "func f() { }\n// last\n")
    @InlineData("func f() { }\n/// last  \n", "func f() { }\n/// last\n")
    @InlineData("// first  \nfunc f() { }\n", "// first\nfunc f() { }\n")
    @InlineData("func f() { } // middle  \nfunc g() { }\n", "func f() { } // middle\nfunc g() { }\n")
    func Format_RemovesTheBlanksAtTheEndOfALineComment(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // Block comments before the line comment stay on its line too.
    @Theory
    @InlineData("let ok = a && /* x */ // why\nb\n", "let ok = a && /* x */ // why\n    b\n")
    @InlineData(
        "let ok = a && /* x */ /* y */ // why\n// two\nb\n",
        "let ok = a && /* x */ /* y */ // why\n    // two\n    b\n"
    )
    @InlineData("let ok = a && // why\n/* x */ // two\nb\n", "let ok = a && // why\n    /* x */ // two\n    b\n")
    @InlineData(
        "let a = []int32{\n    1, /* x */ // one\n    2,\n}\n",
        "let a = []int32{\n    1, /* x */ // one\n    2,\n}\n"
    )
    @InlineData(
        "let a = []int32{\n    1,\n    /* x */ // one\n    2,\n}\n",
        "let a = []int32{\n    1,\n    /* x */ // one\n    2,\n}\n"
    )
    @InlineData("func f() {\n    g(1, /* two */ 2)\n}\n", "func f() {\n    g(1, /* two */ 2)\n}\n")
    func Format_KeepsBlockCommentsBeforeALineCommentOnItsLine(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // The width of the comment does not break a one-line if-expression before it; the width of the code does.
    @Theory
    @InlineData(
        "func f() {\n    g(\n        if condition { first } else { second }, // word word word word word word word word word word word word word word word word word word word word end\n        2\n    )\n}\n"
    )
    @InlineData(
        "func f() {\n    g(\n        if condition { first } else { second }, /* x */ // word word word word word word word word word word word word word word word word word word word word end\n        2\n    )\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = if condition { first } else { second } + // word word word word word word word word word word word word word word word word word word word word end\n        1\n}\n"
    )
    @InlineData(
        "func f() {\n    g(\n        if conditionWithAVeryLongNameThatTakesColumns {\n            firstValueWithAVeryLongName\n        } else {\n            secondValueWithAVeryLongNameToo1\n        }, // c\n        2\n    )\n}\n"
    )
    func Format_KeepsAnIfExpressionBeforeAWideLineCommentOnItsLine(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData("func f() {\n    g()\n    /// last\n}\n")
    @InlineData("let a = []int32{\n    // none\n}\n")
    func Format_KeepsAFinalCommentOnItsLine(source string) {
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData("func f() {\n    g()\n    // last\n\n}\n", "func f() {\n    g()\n    // last\n}\n")
    @InlineData(
        "func f() {\r\n    g(1, // one\r\n    2)\r\n    let ok = a && // why\r\n    b\r\n}\r\n",
        "func f() {\n    g(\n        1, // one\n        2\n    )\n    let ok = a && // why\n        b\n}\n"
    )
    func Format_NormalizesTheLinesAroundALineComment(input string, expected string) {
        FormatterAssertions.Formats(input, expected)
    }

    // An if-expression before an operator has one layout, wherever the comment after the operator stands: a comment
    // on its own line that would move behind the operator does not break it.
    @Theory
    @InlineData(
        "func f() {\n    let x = if condition { first } else { second } +\n        // wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww\n        1\n}\n"
    )
    @InlineData(
        "func f() {\n    let x = if condition { first } else { second } +\n        /* x */ // wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww\n        1\n}\n"
    )
    func Format_KeepsAnIfExpressionBeforeACommentOnItsOwnLine(source string) {
        FormatterAssertions.Formats(source, source)
    }
}
