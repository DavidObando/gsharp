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
        FormatterAssertions.Formats(
            `func Index(entries IEnumerable[string]) string -> entries.Select((entry string) -> entry.Trim()).Where((entry string) -> entry.Length > 0).Aggregate((left string, right string) -> left + ", " + right + " and some more text to make this argument list wrap", (all string) -> all.Trim())
`,
            `func Index(entries IEnumerable[string]) string -> entries
    .Select((entry string) -> entry.Trim())
    .Where((entry string) -> entry.Length > 0)
    .Aggregate(
        (left string, right string) -> left + ", " + right + " and some more text to make this argument list wrap",
        (all string) -> all.Trim()
    )
`
        )
    }

    @Fact
    func Format_LaysOutATwoLinkChainWhoseFirstCallWrapsLinkByLink() {
        FormatterAssertions.Formats(
            `func Index(entries IEnumerable[string]) string -> entries.Select((entry string) -> entry.Trim() + " with a suffix that makes this lambda long enough").Aggregate((left string, right string) -> left + ", " + right)
`,
            `func Index(entries IEnumerable[string]) string -> entries
    .Select((entry string) -> entry.Trim() + " with a suffix that makes this lambda long enough")
    .Aggregate((left string, right string) -> left + ", " + right)
`
        )
    }

    @Fact
    func Format_LaysOutATwoLinkChainWhoseFirstGenericCallWrapsLinkByLink() {
        FormatterAssertions.Formats(
            `func Index(entries IEnumerable[string]) string -> entries.Select[string, string]((entry string) -> entry.Trim() + " with a suffix that makes it long").Aggregate((left string, right string) -> left + ", " + right)
`,
            `func Index(entries IEnumerable[string]) string -> entries
    .Select[string, string]((entry string) -> entry.Trim() + " with a suffix that makes it long")
    .Aggregate((left string, right string) -> left + ", " + right)
`
        )
    }

    @Fact
    func Format_LaysOutATwoLinkChainWhoseFirstNullableGenericCallWrapsLinkByLink() {
        FormatterAssertions.Formats(
            `func Index(entries IEnumerable[string]) string -> entries.Select[string, string]?((entry string) -> entry.Trim() + " with a suffix that makes it long").Aggregate((left string, right string) -> left + ", " + right)
`,
            `func Index(entries IEnumerable[string]) string -> entries
    .Select[string, string]?((entry string) -> entry.Trim() + " with a suffix that makes it long")
    .Aggregate((left string, right string) -> left + ", " + right)
`
        )
    }

    @Fact
    func Format_SeparatesANameFromItsArrayTypeButNotIndexesGenericsOrLiterals() {
        FormatterAssertions.Formats(`class Stock(Items[]Item, Lookup map[string, []int32], Pairs List[[]int32])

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
        FormatterAssertions.Formats(`data class Point(X int32, Y int32)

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
        FormatterAssertions.Formats(`func Push(child Child, method Method) int32 {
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
        FormatterAssertions.Formats(
            `let platformNilChecks = ChoiceOption("platform-nil-checks", "Insert the ADR-0186 nil check where a platform value is coerced to a non-null type (default: on; off is an escape hatch, not a supported mode).", "on", "off", "true", "false", "+", "-").WithOptionalValue().WithAliases("platformnilchecks")
`,
            `let platformNilChecks = ChoiceOption(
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
`
        )
    }

    @Fact
    func Format_NestsTheLinksOfAChainThatWrapsAfterACoalescingOperator() {
        FormatterAssertions.Formats(`func Report(operand Operand, cases []Case, i int32, symbol Symbol) {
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
        FormatterAssertions.Formats(`func Joins(previous LayoutToken, current LayoutToken) int32 {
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
        FormatterAssertions.Formats(`func Build() {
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
        FormatterAssertions.Formats(`func Report() {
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

    @Fact
    func Format_KeepsTheArgumentsOfAnUnbrokenCalleeUnderTheDeclarationWhoseParametersWrap() {
        FormatterAssertions.Formats(`class Runs {
    private func AssertRuns(source string, expected string) string -> Issue5626ConstantPatternNarrowingTests.AssertRunsLikeCSharp(source, expected, rejectRedundantAssertions: true)
}
`, `class Runs {
    private func AssertRuns(
        source string,
        expected string
    ) string -> Issue5626ConstantPatternNarrowingTests.AssertRunsLikeCSharp(
        source,
        expected,
        rejectRedundantAssertions: true
    )
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfAQualifiedCallUnderTheOperandThatWraps() {
        FormatterAssertions.Formats(`func Matches(receiver ITypeSymbol, binder ILocalSymbol) bool {
    return receiver.OriginalDefinition.SpecialType == SpecialType.NullableValue && SymbolEqualityComparer.Default.Equals(receiver.TypeArguments[0], TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch))
}
`, `func Matches(receiver ITypeSymbol, binder ILocalSymbol) bool {
    return receiver.OriginalDefinition.SpecialType == SpecialType.NullableValue &&
        SymbolEqualityComparer.Default.Equals(
            receiver.TypeArguments[0],
            TranslationContext.GetRawCSharpLocalType(binder, RawRoslynTypeReason.SyntaxDispatch)
        )
}
`)
    }

    @Fact
    func Format_KeepsTheArgumentsOfAnElseIfConditionUnderItWhenTheFirstConditionWraps() {
        FormatterAssertions.Formats(`func Report(call CallExpression, location TextLocation) {
    if theCallHasAnUnsupportedFeatureInItsDeclaringAssembly && theCallHasAnUnsupportedFeatureInItsReceiverType && isEnabled {
        Report(location)
    } else if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(call.MethodOfTheReceiver, out var unsupportedFeature) {
        Report(location)
    }
}
`, `func Report(call CallExpression, location TextLocation) {
    if theCallHasAnUnsupportedFeatureInItsDeclaringAssembly &&
        theCallHasAnUnsupportedFeatureInItsReceiverType &&
        isEnabled {
        Report(location)
    } else if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
        call.MethodOfTheReceiver,
        out var unsupportedFeature
    ) {
        Report(location)
    }
}
`)
    }

    @Fact
    func Format_KeepsTheArgumentsOfACallAfterACommentUnderTheCall() {
        FormatterAssertions.Formats(`func Matches(ready bool) bool {
    return ready ||
        // Issue #5536: whether a function value keeps its delegate is decidable on an open target type as well as on a closed one.
        ConversionClassifier.KeepsConvertedDelegate("a fairly long literal argument number one", "a fairly long literal argument")
}
`, `func Matches(ready bool) bool {
    return ready ||
        // Issue #5536: whether a function value keeps its delegate is decidable on an open target type as well as on a closed one.
        ConversionClassifier.KeepsConvertedDelegate(
            "a fairly long literal argument number one",
            "a fairly long literal argument"
        )
}
`)
    }

    @Fact
    func Format_NestsAnOperandOnlyWhenTheBreakBeforeItIsUsed() {
        FormatterAssertions.Formats(
            "func Text(name string) string {\n    return `first\n` + strings.Of(name).Select((item string) -> item.Trim()).Where((item string) -> item.Length > 0).Aggregate(name, (left string, right string) -> left + right)\n}\n",
            "func Text(name string) string {\n    return `first\n` + strings\n        .Of(name)\n        .Select((item string) -> item.Trim())\n        .Where((item string) -> item.Length > 0)\n        .Aggregate(name, (left string, right string) -> left + right)\n}\n"
        )
    }

    @Fact
    func Format_NestsTheArgumentsOfACallAfterAQualifiedPatternTypeUnderItsLine() {
        FormatterAssertions.Formats(
            "func Matches(node object) bool {\n    return switch node {\n        case stringConcatenation is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax when stringConcatenation.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression): true\n        default: false\n    }\n}\n",
            "func Matches(node object) bool {\n    return switch node {\n        case stringConcatenation is Microsoft\n            .CodeAnalysis\n            .CSharp\n            .Syntax\n            .BinaryExpressionSyntax when stringConcatenation.IsKind(\n                Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression\n            ): true\n        default: false\n    }\n}\n"
        )
    }

    @Fact
    func Format_NestsTheArgumentsOfAnAssignedCallUnderTheLineOfItsTarget() {
        FormatterAssertions.Formats(
            "func Bind(binder Binder) {\n    binder.binderCtx.Services.AttributeUseSiteContexts = CreateUseSiteContexts(boundStructures, boundInterfaces, boundFunctions, boundEnums, boundVariables)\n}\n",
            "func Bind(binder Binder) {\n    binder\n        .binderCtx\n        .Services\n        .AttributeUseSiteContexts = CreateUseSiteContexts(\n            boundStructures,\n            boundInterfaces,\n            boundFunctions,\n            boundEnums,\n            boundVariables\n        )\n}\n"
        )
    }

    @Fact
    func Format_NestsTheArgumentsAfterAMultiLineStringUnderTheStatement() {
        FormatterAssertions.Formats(
            "func Run(fixture Fixture) {\n    let dll = fixture.Compile(`first\nsecond`.Replace(\"CURRENT_MEMBER\", theReplacementOfTheCurrentMember, StringComparison.Ordinal, theReplacementOfTheFieldUpdate), true)\n}\n",
            "func Run(fixture Fixture) {\n    let dll = fixture.Compile(`first\nsecond`.Replace(\n        \"CURRENT_MEMBER\",\n        theReplacementOfTheCurrentMember,\n        StringComparison.Ordinal,\n        theReplacementOfTheFieldUpdate\n    ), true)\n}\n"
        )
    }

    // Issue #6731: the list stays on the line of its `(`, so the lines after the string do not nest under a break.
    @Fact
    func Format_IndentsTheLinesAfterAMultiLineStringInAnUnbrokenListFromTheStatement() {
        FormatterAssertions.Formats(
            "class InterfaceAdaptationLanguageTests {\n    @Fact\n    func ReferenceAssemblyExposesOnlyTheRequestedInterfaceContract() {\n        using let fixture = NativeSliceLanguageTests.Fixture()\n        let reference = Path.Combine(fixture.Directory, \"AdapterApi.ref.dll\")\n        let implementation = fixture.Compile(`package AdapterApi\npublic interface Reader { func Read() int32; }\npublic class Source(Value int32) { public func Read() int32 -> Value }\npublic func Make() Reader { return adapt[Reader](Source(42)) }`, \"AdapterApi\", executable: false, \"/refout:\" +\n                reference)\n    }\n}\n",
            "class InterfaceAdaptationLanguageTests {\n    @Fact\n    func ReferenceAssemblyExposesOnlyTheRequestedInterfaceContract() {\n        using let fixture = NativeSliceLanguageTests.Fixture()\n        let reference = Path.Combine(fixture.Directory, \"AdapterApi.ref.dll\")\n        let implementation = fixture.Compile(`package AdapterApi\npublic interface Reader { func Read() int32; }\npublic class Source(Value int32) { public func Read() int32 -> Value }\npublic func Make() Reader { return adapt[Reader](Source(42)) }`, \"AdapterApi\", executable: false, \"/refout:\" +\n            reference)\n    }\n}\n"
        )
    }

    // Defect 4: an if-expression that fits on its line stays on it, like any other group.
    @Fact
    func Format_KeepsAShortIfExpressionOnOneLine() {
        FormatterAssertions.Formats(`func Sample(property string) string -> if property == "Features" {
    "runtime-async=on"
} else {
    "true"
}
`, `func Sample(property string) string -> if property == "Features" { "runtime-async=on" } else { "true" }
`)
    }

    // An `else if` chain is one layout: all on one line when it fits, every block broken otherwise.
    @Fact
    func Format_LaysOutAnElseIfChainAsOneUnit() {
        FormatterAssertions.Formats(`func Name(n int32) string {
    let short = if n == 0 { "zero" } else if n == 1 { "one" } else { "many" }
    let long = if n == 0 { "zero with a much longer text" } else if n == 1 { "one with a much longer text too" } else { "many" }
    return short + long
}
`, `func Name(n int32) string {
    let short = if n == 0 { "zero" } else if n == 1 { "one" } else { "many" }
    let long = if n == 0 {
        "zero with a much longer text"
    } else if n == 1 {
        "one with a much longer text too"
    } else {
        "many"
    }
    return short + long
}
`)
    }

    // A block with a statement, a comment or a function literal keeps its lines; an argument stays inline.
    @Fact
    func Format_BreaksAnIfExpressionWhoseBlocksCannotBeFlat() {
        FormatterAssertions.Formats(`func F(n int32) int32 {
    let a = if n > 0 {
        Log()
        n
    } else {
        0
    }
    let b = if n > 0 {
        // positive
        n
    } else {
        0
    }
    let c = if n > 0 { Count(func(x int32) bool { return x > 0 }) } else { 0 }
    return Use(if n > 0 { n } else { 0 }, a + b + c)
}
`, `func F(n int32) int32 {
    let a = if n > 0 {
        Log()
        n
    } else {
        0
    }
    let b = if n > 0 {
        // positive
        n
    } else {
        0
    }
    let c = if n > 0 {
        Count(
            func(x int32) bool {
                return x > 0
            }
        )
    } else {
        0
    }
    return Use(if n > 0 { n } else { 0 }, a + b + c)
}
`)
    }

    @Fact
    func Format_KeepsAnIfExpressionOnOneLineOnlyWhenItsWholeLineFits() {
        // 120 columns.
        FormatterAssertions.Formats(`func F(c bool) string -> if c {
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
} else {
    ""
}
`, `func F(c bool) string -> if c { "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } else { "" }
`)
        // 121 columns.
        let broken = `func F(c bool) string -> if c {
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
} else {
    ""
}
`
        FormatterAssertions.Formats(broken, broken)
        // 120 columns with `.Length`.
        FormatterAssertions.Formats(`func F(c bool) int32 -> if c {
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
} else {
    ""
}.Length
`, `func F(c bool) int32 -> if c { "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } else { "" }.Length
`)
        // 121 columns with `.Length`: the if-expression stays broken, and the parameter list doesn't break
        // to make room for it.
        let brokenWithSuffix = `func F(c bool) int32 -> if c {
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
} else {
    ""
}.Length
`
        FormatterAssertions.Formats(brokenWithSuffix, brokenWithSuffix)
        FormatterAssertions.Formats(
            `func F(c bool) int32 -> if c { "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } else { "" }.Length
`,
            brokenWithSuffix
        )
    }

    @Fact
    func Format_TriesEachNestedIfExpressionOnceOnOneLine() {
        // The statement in the innermost block keeps every level broken, so every trial fails.
        var source = "if c {\nLog()\n1\n} else { 0 }"
        for var level = 1; level < 30; level++ {
            source = "if c { G(" + source + ") } else { 0 }"
        }
        source = "func F(c bool) int32 -> " + source + "\n"
        Assert.Equal(30, GSharpFormatter.CountIfExpressionTrials(SourceText.From(source)))
        FormatterAssertions.Formats(source, "func F(c bool) int32 -> " + BrokenNest(30, 0) + "\n")
    }

    // The broken layout of levels nested if-expressions, `if c { G(…) } else { 0 }`, at indentation.
    // The innermost one is `if c { Log() 1 } else { 0 }`.
    private func BrokenNest(levels int32, indentation int32) string {
        let pad = String(' ', indentation)
        let body = if levels == 1 {
            pad + "    Log()\n" + pad + "    1\n"
        } else {
            pad + "    G(\n" + pad + "        " + BrokenNest(levels - 1, indentation + 8) + "\n" + pad + "    )\n"
        }
        return "if c {\n" + body + pad + "} else {\n" + pad + "    0\n" + pad + "}"
    }

    @Fact
    func Format_PutsEachCallAfterAMultiLineStringOnItsOwnLineWhenALaterCallHoldsABlock() {
        FormatterAssertions.Formats(
            "func RenderHover(others int32) {\n    sb.Append(`\n\n*(+ `).Append(others).Append(if others == 1 { Log()\n\" overload)*\" } else { \" overloads)*\" })\n}\n",
            "func RenderHover(others int32) {\n    sb\n        .Append(`\n\n*(+ `)\n        .Append(others)\n        .Append(\n            if others == 1 {\n                Log()\n                \" overload)*\"\n            } else {\n                \" overloads)*\"\n            }\n        )\n}\n"
        )
    }

    @Fact
    func Format_PutsEachCallOnAMultiLineStringOnItsOwnLineWhenTheyDoNotFit() {
        FormatterAssertions.Formats(
            "func Run(kind string, construction string, expected string) {\n    Verify(`package GenericTreeConstruction\nKIND Box[T](Value T)`.Replace(\"KIND\", kind, StringComparison.Ordinal).Replace(\"CONSTRUCTION\", construction, StringComparison.Ordinal), \"ordinary\\n\" + expected + \"\\n\")\n}\n",
            "func Run(kind string, construction string, expected string) {\n    Verify(`package GenericTreeConstruction\nKIND Box[T](Value T)`\n        .Replace(\"KIND\", kind, StringComparison.Ordinal)\n        .Replace(\"CONSTRUCTION\", construction, StringComparison.Ordinal), \"ordinary\\n\" + expected + \"\\n\")\n}\n"
        )
    }

    @Fact
    func Format_KeepsAShortChainOnAMultiLineStringOnItsLine() {
        FormatterAssertions.Formats(
            "func Run(direct string, argument string) {\n    Verify(`package Direct\nDIRECT ARGUMENT`.Replace(\"DIRECT\", direct).Replace(\"ARGUMENT\", argument), \"ordinary-----------------------------------\")\n}\n",
            "func Run(direct string, argument string) {\n    Verify(`package Direct\nDIRECT ARGUMENT`.Replace(\"DIRECT\", direct).Replace(\"ARGUMENT\", argument), \"ordinary-----------------------------------\")\n}\n"
        )
    }

    @Fact
    func Format_KeepsAChainWhoseLastCallHoldsTheMultiLineStringOnItsLine() {
        FormatterAssertions.Formats(
            "func Run(sb StringBuilder, suffix string) {\n    sb.Append(suffix).Append(`first\nsecond`, theFirstArgumentAfterTheStringOfTheLastCall, theSecondArgumentAfterTheStringOfTheLastCall, theThirdArgumentAfterTheString)\n}\n",
            "func Run(sb StringBuilder, suffix string) {\n    sb.Append(suffix).Append(`first\nsecond`, theFirstArgumentAfterTheStringOfTheLastCall, theSecondArgumentAfterTheStringOfTheLastCall, theThirdArgumentAfterTheString)\n}\n"
        )
    }

    @Fact
    func Format_PutsEachCallOnAMultiLineStringThatIsAnOperandOnItsOwnLine() {
        FormatterAssertions.Formats(
            "func Run(kind string, construction string) {\n    let source = Prelude + `package Tree\nKIND Box`.Replace(\"KIND\", kind, StringComparison.Ordinal).Replace(\"CONSTRUCTION\", constructionOfTheBox, StringComparison.Ordinal)\n}\n",
            "func Run(kind string, construction string) {\n    let source = Prelude + `package Tree\nKIND Box`\n        .Replace(\"KIND\", kind, StringComparison.Ordinal)\n        .Replace(\"CONSTRUCTION\", constructionOfTheBox, StringComparison.Ordinal)\n}\n"
        )
    }

    @Fact
    func Format_PutsEachCallOnAMultiLineStringOnItsOwnLineWhenTheFirstDoesNotFitBeforeABlock() {
        FormatterAssertions.Formats(
            "func Run(sb StringBuilder, others int32) {\n    let text = `first\nthe second line`.Replace(\"CONSTRUCTION\", theConstructionOfTheGenericBoxInTheExpressionTree, StringComparison.Ordinal).Replace(\"KIND\", if others == 1 { Log()\n\"one\" } else { \"many\" })\n}\n",
            "func Run(sb StringBuilder, others int32) {\n    let text = `first\nthe second line`\n        .Replace(\"CONSTRUCTION\", theConstructionOfTheGenericBoxInTheExpressionTree, StringComparison.Ordinal)\n        .Replace(\n            \"KIND\",\n            if others == 1 {\n                Log()\n                \"one\"\n            } else {\n                \"many\"\n            }\n        )\n}\n"
        )
    }

    @Fact
    func Format_PutsEachCallOnItsOwnLineWhenTheFirstOfTwoCallsHoldsABlock() {
        FormatterAssertions.Formats(
            "func Bad(source string, parameter bool, local string) {\n    let text = source.Replace(\"PARAMETER\", if parameter { Log()\n\"b BoneInfo\" } else { string.Empty }).Replace(\"LOCAL\", local)\n}\n",
            "func Bad(source string, parameter bool, local string) {\n    let text = source\n        .Replace(\n            \"PARAMETER\",\n            if parameter {\n                Log()\n                \"b BoneInfo\"\n            } else {\n                string.Empty\n            }\n        )\n        .Replace(\"LOCAL\", local)\n}\n"
        )
    }

    @Fact
    func Format_PutsEachCallOnAMultiLineStringOnItsOwnLineWhenTheFirstOfTwoCallsHoldsABlock() {
        FormatterAssertions.Formats(
            "func Bad(source string, parameter bool, local string) {\n    let text = `unsafe async func bad(PARAMETER) int32 {\n    LOCAL\n}`.Replace(\"PARAMETER\", if parameter { Log()\n\"b BoneInfo\" } else { string.Empty }).Replace(\"LOCAL\", local)\n}\n",
            "func Bad(source string, parameter bool, local string) {\n    let text = `unsafe async func bad(PARAMETER) int32 {\n    LOCAL\n}`\n        .Replace(\n            \"PARAMETER\",\n            if parameter {\n                Log()\n                \"b BoneInfo\"\n            } else {\n                string.Empty\n            }\n        )\n        .Replace(\"LOCAL\", local)\n}\n"
        )
    }

    @Fact
    func Format_KeepsTheReceiverOfTwoCallsWhoseLastHoldsABlock() {
        FormatterAssertions.Formats(
            "func Bad(source string, parameter bool, local string) {\n    let text = source.Replace(\"LOCAL\", local).Replace(\n        \"PARAMETER\",\n        if parameter {\n            Log()\n            \"b BoneInfo\"\n        } else {\n            string.Empty\n        }\n    )\n}\n",
            "func Bad(source string, parameter bool, local string) {\n    let text = source.Replace(\"LOCAL\", local).Replace(\n        \"PARAMETER\",\n        if parameter {\n            Log()\n            \"b BoneInfo\"\n        } else {\n            string.Empty\n        }\n    )\n}\n"
        )
    }
}
