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
    func Format_LaysOutATwoLinkChainWhoseFirstGenericCallWrapsLinkByLink() {
        AssertFormats(`func Index(entries IEnumerable[string]) string -> entries.Select[string, string]((entry string) -> entry.Trim() + " with a suffix that makes it long").Aggregate((left string, right string) -> left + ", " + right)
`, `func Index(entries IEnumerable[string]) string -> entries
    .Select[string, string]((entry string) -> entry.Trim() + " with a suffix that makes it long")
    .Aggregate((left string, right string) -> left + ", " + right)
`)
    }

    @Fact
    func Format_LaysOutATwoLinkChainWhoseFirstNullableGenericCallWrapsLinkByLink() {
        AssertFormats(`func Index(entries IEnumerable[string]) string -> entries.Select[string, string]?((entry string) -> entry.Trim() + " with a suffix that makes it long").Aggregate((left string, right string) -> left + ", " + right)
`, `func Index(entries IEnumerable[string]) string -> entries
    .Select[string, string]?((entry string) -> entry.Trim() + " with a suffix that makes it long")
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

    @Fact
    func Format_PadsTheUpdateListOfAWithExpression() {
        AssertFormats(`data class Point(X int32, Y int32)

func Move(p Point) Point -> p with{X = 10}

func Same(p Point) Point -> p with{}

func MoveFar(p Point) Point -> p with{X = p.X + 1000000000 + 1000000000 + 1000000000, Y = p.Y + 1000000000 + 1000000000 + 100}

func Literal() []int32 -> []int32{1, 2}
`, `data class Point(X int32, Y int32)

func Move(p Point) Point -> p with { X = 10 }

func Same(p Point) Point -> p with { }

func MoveFar(p Point) Point -> p with {
    X = p.X + 1000000000 + 1000000000 + 1000000000,
    Y = p.Y + 1000000000 + 1000000000 + 100
}

func Literal() []int32 -> []int32{1, 2}
`)
    }

    @Fact
    func Format_KeepsTheReceiverOfAShortChainThatEndsInACall() {
        AssertFormats(`func Push(child Child, method Method) int32 {
    let labelsPushed = child.Diagnostics.PushPremiseIf(PrefixBindingContext.IsOpen(method.Declaration!!.Body), PrefixPremise.RestOfBody, more)
    return labelsPushed
}
`, `func Push(child Child, method Method) int32 {
    let labelsPushed = child.Diagnostics.PushPremiseIf(
        PrefixBindingContext.IsOpen(method.Declaration!!.Body),
        PrefixPremise.RestOfBody,
        more
    )
    return labelsPushed
}
`)
    }

    @Fact
    func Format_KeepsTheArgumentsOfAChainReceiverCallUnderTheCall() {
        AssertFormats(`let platformNilChecks = ChoiceOption("platform-nil-checks", "Insert the ADR-0186 nil check where a platform value is coerced to a non-null type (default: on; off is an escape hatch, not a supported mode).", "on", "off", "true", "false", "+", "-").WithOptionalValue().WithAliases("platformnilchecks")
`, `let platformNilChecks = ChoiceOption(
    "platform-nil-checks",
    "Insert the ADR-0186 nil check where a platform value is coerced to a non-null type (default: on; off is an escape hatch, not a supported mode).",
    "on",
    "off",
    "true",
    "false",
    "+",
    "-"
)
    .WithOptionalValue()
    .WithAliases("platformnilchecks")
`)
    }

    @Fact
    func Format_NestsTheLinksOfAChainThatWrapsAfterACoalescingOperator() {
        AssertFormats(`func Report(operand Operand, cases []Case, i int32, symbol Symbol) {
    Diagnostics.ReportSelectChannelSentAndReceived(operand.Syntax?.Location ?? Invariant.Required(cases[i].Body.Syntax, "a select arm has a body", expression: "cases[i].Body.Syntax").Location, symbol.Name)
}
`, `func Report(operand Operand, cases []Case, i int32, symbol Symbol) {
    Diagnostics.ReportSelectChannelSentAndReceived(
        operand.Syntax?.Location ??
            Invariant
                .Required(cases[i].Body.Syntax, "a select arm has a body", expression: "cases[i].Body.Syntax")
                .Location,
        symbol.Name
    )
}
`)
    }

    @Fact
    func Format_NestsTheContentsOfAParenthesizedOperandThatWrapsAfterAnOperator() {
        AssertFormats(`func Joins(previous LayoutToken, current LayoutToken) int32 {
    if previous.Token.Kind == SyntaxKind.CloseBraceToken && (current.Token.Kind is SyntaxKind.ElseKeyword or SyntaxKind.CatchKeyword or SyntaxKind.FinallyKeyword or SyntaxKind.WhileKeyword) {
        return 0
    }
    return current.NewlinesBefore
}
`, `func Joins(previous LayoutToken, current LayoutToken) int32 {
    if previous.Token.Kind == SyntaxKind.CloseBraceToken &&
        (
            current.Token.Kind is SyntaxKind.ElseKeyword or
                SyntaxKind.CatchKeyword or
                SyntaxKind.FinallyKeyword or
                SyntaxKind.WhileKeyword
        ) {
        return 0
    }
    return current.NewlinesBefore
}
`)
    }

    // The chain of Issue6345UnmanagedConstraintIlVerifyTests.gs:496-497 with a block argument:
    // a prefix that fits stays on one line, and one that breaks at its dots nests the arguments.
    @Fact
    func Format_NestsTheArgumentsOfAGroupedPrefixWithABlockArgumentWhenThePrefixBreaks() {
        AssertFormats(`func Build() {
    BlobEncoder(genericIntSigBlob).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(0, (p ParametersEncoder) -> {
        p.AddParameter().Type().Int32()
    })
    BlobEncoder(genericIntSigBlob).MethodSignature(genericParameterCount: 1, isInstanceMethod: false, callingConvention: 0).Parameters(0, (p ParametersEncoder) -> {
        p.AddParameter().Type().Int32()
    })
}
`, `func Build() {
    BlobEncoder(genericIntSigBlob).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
        0,
        (p ParametersEncoder) -> {
            p.AddParameter().Type().Int32()
        }
    )
    BlobEncoder(genericIntSigBlob)
        .MethodSignature(genericParameterCount: 1, isInstanceMethod: false, callingConvention: 0)
        .Parameters(
            0,
            (p ParametersEncoder) -> {
                p.AddParameter().Type().Int32()
            }
        )
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfAnOverWideTwoLinkPrefixThatBreaks() {
        AssertFormats(`func Report() {
    binderContextForTheSelectStatement.DiagnosticsOfTheEnclosingFunctionBody.ReportSelectChannelSentAndReceivedForOperand(operandLocationOfTheSelectArm, symbolNameOfTheChannelThatTheArmUses)
}
`, `func Report() {
    binderContextForTheSelectStatement
        .DiagnosticsOfTheEnclosingFunctionBody
        .ReportSelectChannelSentAndReceivedForOperand(
            operandLocationOfTheSelectArm,
            symbolNameOfTheChannelThatTheArmUses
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
