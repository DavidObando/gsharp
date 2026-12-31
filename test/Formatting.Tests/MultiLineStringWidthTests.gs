// <copyright file="MultiLineStringWidthTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import System
import Xunit

/// MultiLineStringWidthTests checks the layout of a line on which a string with newlines starts: the line is measured
/// up to the first newline of the string, as the same line without a string.
class MultiLineStringWidthTests {
    // The first line has 120 columns with 99 characters in the name. A carriage return in the string is no column.
    @Theory
    @InlineData("\n")
    @InlineData("\r\n")
    func Format_KeepsAListWhoseFirstLineEndsAtTheLimit(newline string) {
        let source = Function("Verify(\"" + String('x', 99) + "\", `first" + newline + "second`)")
        FormatterAssertions.Formats(source, source)
    }

    // The first line has 120 columns with 79 characters in the string of the if-expression.
    @Theory
    @InlineData("\n")
    @InlineData("\r\n")
    func Format_KeepsAnIfExpressionBeforeAStringWhoseFirstLineEndsAtTheLimit(newline string) {
        let source = Function("Verify(if a { b } else { \"" + String('x', 79) + "\" }, `first" + newline + "second`)")
        FormatterAssertions.Formats(source, source)
    }

    @Fact
    func Format_BreaksAListWhoseFirstLineIsOneColumnTooWide() {
        let name = "\"" + String('x', 100) + "\""
        FormatterAssertions.Formats(
            Function("Verify(" + name + ", `first\nsecond`)"),
            Function("Verify(\n        " + name + ",\n        `first\nsecond`\n    )")
        )
    }

    // RunTranslatedGsa0001 of Adr0169SnippetTranslationTests, whose line had 121 columns.
    @Fact
    func Format_BreaksAListWhoseLastArgumentEndsInAMultiLineString() {
        FormatterAssertions.Formats(
            "class C {\n    func Run(tree SyntaxTree, gsSource string) {\n        Assert.True(tree.Diagnostics.IsEmpty, string.Join(\"\\n\", tree.Diagnostics.Select((d Diagnostic) -> d.Message)) + `\n---\n` + gsSource)\n    }\n}\n",
            "class C {\n    func Run(tree SyntaxTree, gsSource string) {\n        Assert.True(\n            tree.Diagnostics.IsEmpty,\n            string.Join(\"\\n\", tree.Diagnostics.Select((d Diagnostic) -> d.Message)) + `\n---\n` + gsSource\n        )\n    }\n}\n"
        )
    }

    // The code before the string has 120 columns.
    @Fact
    func Format_PutsEachCallOnItsOwnLineWhenTheStringOfTheLastOneStartsBeyondTheLimit() {
        let first = "\"" + String('x', 32) + "\""
        let second = "\"" + String('y', 32) + "\""
        FormatterAssertions.Formats(
            Function("let t = source.Replace(" + first + ", a).Replace(" + second + ", b).Append(`first\nsecond`)"),
            Function(
                "let t = source\n        .Replace(" +
                    first +
                    ", a)\n        .Replace(" +
                    second +
                    ", b)\n        .Append(`first\nsecond`)"
            )
        )
    }

    // A break after the string does not make its first line shorter.
    @Theory
    @InlineData(".Replace(\"A\", a)")
    @InlineData(".Replace(\"A\", a).Replace(\"B\", b)")
    func Format_KeepsTheCallsOnAStringWhoseFirstLineIsTooWide(calls string) {
        let statement = "let t = `" + String('x', 130) + "\nsecond`" + calls
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // The comma stands on the line before, so a break there does not make the line of the second string shorter.
    @Fact
    func Format_KeepsTheCallsAfterAWideStringThatFollowsAnotherString() {
        let wide = "`" + String('x', 130) + "\nEND`"
        let statement = "let t = verify(\"n\", `a\nb` is " + wide + ").First().Second()"
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // Only the first and the last line of a string share their line with other code.
    @Fact
    func Format_KeepsTheCallsOnAStringWhoseMiddleLineIsTooWide() {
        let statement = "let t = `a\n" + String('x', 130) + "\nEND`.Replace(\"A\", a).Replace(\"B\", b)"
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // The last line of the string is still measured: the calls do not fit behind the last line of the string.
    @Fact
    func Format_BreaksTheCallsOnAWideStringWhenTheyDoNotFitAfterItsLastLine() {
        let text = "`" + String('x', 130) + "\nsecond`"
        let first = ".Replace(\"" + String('y', 60) + "\", a)"
        let second = ".Replace(\"" + String('z', 60) + "\", b)"
        FormatterAssertions.Formats(
            Function("let t = " + text + first + second),
            Function("let t = " + text + "\n        " + first + "\n        " + second)
        )
    }

    // The list stays on its line because its check ends at the first newline of the string, and the condition fits
    // behind the string. The first condition is that of Issue6963ObliviousPropertyMetadataTests.
    @Theory
    @InlineData("assembly == model")
    @InlineData("a && b")
    @InlineData("a <= b || c + d > e")
    func Format_KeepsAConditionBehindAStringWhenTheValuesBreak(condition string) {
        let first = "\"" + String('x', 60) + "\""
        let second = "\"" + String('y', 60) + "\""
        let statement = "let t = verify(`first\nsecond`, if " +
            condition +
            " {\n        " +
            first +
            "\n    } else {\n        " +
            second +
            "\n    })"
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // A block behind the string is laid out as any other block, as in Issue6801ReferencePackGenericSubstitutionTests.
    @Fact
    func Format_KeepsTheCallsInABlockBehindAString() {
        let statement = "run(`first\nsecond`, (appPath string) -> {\n        Verify(appPath)\n        let (exit, output) = RunDotnet(appPath)\n        Assert.True(exit == 0, output)\n    })"
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // The condition breaks when it does not fit behind the string.
    @Fact
    func Format_BreaksAConditionThatDoesNotFitBehindAString() {
        let left = String('a', 60)
        let right = String('b', 60)
        FormatterAssertions.Formats(
            Function("let t = verify(`first\nsecond`, if " + left + " == " + right + " { \"x\" } else { \"y\" })"),
            Function(
                "let t = verify(`first\nsecond`, if " +
                    left +
                    " ==\n        " +
                    right +
                    " {\n        \"x\"\n    } else {\n        \"y\"\n    })"
            )
        )
    }

    // The conditions behind the string have 128 columns on one line. As an operand of `||` they break on their own.
    @Theory
    @InlineData("", "        ")
    @InlineData("||", "            ")
    func Format_BreaksConditionsThatDoNotFitBehindAString(outer string, indentation string) {
        let first = String('n', 70)
        let second = String('m', 48)
        let start = if outer == "" { "let ok = " } else { "let ok = " + String('a', 110) + " ||\n        " }
        FormatterAssertions.Formats(
            Function(start + "text == `first\ny` && " + first + " && " + second),
            Function(start + "text == `first\ny` &&\n" + indentation + first + " &&\n" + indentation + second)
        )
    }

    // The parts of a text stay together, also on a line of 123 columns, and so do conditions that fit.
    @Theory
    @InlineData("text == `first\nsecond` && a && b")
    @InlineData(
        "`first\n` + nameOfTheFirstPart + `\nsecond ` + nameOfTheSecondPartOfTheText + ` and ` + nameOfTheThirdPartOfTheText + ` and ` + nameOfTheLastPartOfTheWholeText"
    )
    func Format_KeepsTheOperandsBehindAStringTogether(expression string) {
        let statement = "let ok = " + String('a', 110) + " ||\n        " + expression
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // Function returns a function whose body is statement.
    private func Function(statement string) string -> "func Run(source string, a string, b string) {\n    " +
        statement +
        "\n}\n"
}
