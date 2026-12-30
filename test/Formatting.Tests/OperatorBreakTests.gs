// <copyright file="OperatorBreakTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import Xunit

/// OperatorBreakTests checks where a line that is too wide breaks: before the guard of a case, then behind the operators
/// that bind loosest. It also checks the blanks before `[` and `{`, and the width of a comment behind a statement.
class OperatorBreakTests {
    // IsSettledStamp of WorkerProtocol.gs. The parameter list breaks before the comparison.
    @Fact
    func Format_KeepsAComparisonAtTheStartOfABodyTogether() {
        FormatterAssertions.Formats(
            "class C {\n    private func IsSettledStamp(stamp FileIdentityStamp, nowUtcTicks int64) bool -> stamp.LastWriteTimeUtcTicks <=\n    nowUtcTicks &&\n        (nowUtcTicks - stamp.LastWriteTimeUtcTicks) >= SafeCacheAgeTicks\n}\n",
            "class C {\n    private func IsSettledStamp(\n        stamp FileIdentityStamp,\n        nowUtcTicks int64\n    ) bool -> stamp.LastWriteTimeUtcTicks <= nowUtcTicks &&\n        (nowUtcTicks - stamp.LastWriteTimeUtcTicks) >= SafeCacheAgeTicks\n}\n"
        )
    }

    // Without parameters to break, the comparison breaks.
    @Fact
    func Format_BreaksAComparisonInABodyWithoutParameters() {
        let operand = "someFairlyLongOperandOfTheComparisonThatNeedsHalfOfTheLine"
        FormatterAssertions.Formats(
            "func F() bool -> " + operand + " == " + operand + "\n",
            "func F() bool -> " + operand + " ==\n    " + operand + "\n"
        )
    }

    // The arguments of a call in the body stay together when the comparison is not the first one.
    @Fact
    func Format_BreaksALambdaBodyBehindItsComparison() {
        let name = "\"System.Runtime.CompilerServices.CallerMemberNameAttribute.LongerName\""
        FormatterAssertions.Formats(
            Function("let f = (handle Handle) -> GetCustomAttributeTypeName(metadata, handle) == " + name),
            Function("let f = (handle Handle) -> GetCustomAttributeTypeName(metadata, handle) ==\n        " + name)
        )
    }

    // A body ends with its line, so the member after it breaks like any other.
    @Fact
    func Format_BreaksAComparisonInTheMemberAfterABody() {
        let name = "\"System.Runtime.CompilerServices.CallerMemberNameAttribute.LongerName\""
        let first = "class C {\n    func F() bool -> true\n\n    let isCaller bool = "
        FormatterAssertions.Formats(
            first + "GetCustomAttributeTypeName(metadata, handle) == " + name + "\n}\n",
            first + "GetCustomAttributeTypeName(metadata, handle) ==\n        " + name + "\n}\n"
        )
    }

    @Theory
    @InlineData("*")
    @InlineData("/")
    @InlineData("%")
    @InlineData("<<")
    @InlineData("&")
    @InlineData("&^")
    @InlineData("-")
    @InlineData("|")
    @InlineData("^")
    @InlineData("==")
    @InlineData("!=")
    @InlineData("<")
    @InlineData(">=")
    @InlineData("??")
    func Format_JoinsAShortOperandAfterANewline(operator_ string) {
        FormatterAssertions.Formats(
            Function("let x = a " + operator_ + "\n        b"),
            Function("let x = a " + operator_ + " b")
        )
    }

    // DeclaredInstance of ExpressionBinder.Async.gs.
    @Fact
    func Format_PutsEachOperandOfAWideChainOnItsOwnLine() {
        FormatterAssertions.Formats(
            Function(
                "const DeclaredInstance = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly"
            ),
            Function(
                "const DeclaredInstance = BindingFlags.Instance |\n        BindingFlags.Public |\n        BindingFlags.NonPublic |\n        BindingFlags.DeclaredOnly"
            )
        )
    }

    @Theory
    @InlineData("*", "+")
    @InlineData("+", "==")
    @InlineData("==", "&&")
    @InlineData("&&", "||")
    @InlineData("||", "??")
    func Format_BreaksBehindTheOperatorThatBindsLoosest(tight string, loose string) {
        let left = "someFairlyLongOperandNumberOne " + tight + " someFairlyLongOperandNumberTwo " + loose
        let right = "someFairlyLongOperandNumberThree " + tight + " someFairlyLongOperandNumberFour"
        FormatterAssertions.Formats(
            Function("let x = " + left + " " + right),
            Function("let x = " + left + "\n        " + right)
        )
    }

    // The caret text of ReplApp.gs. The condition stays together, and each value has its own line.
    @Theory
    @InlineData("replacementLines.Count == 1", "before + replacementLines[0]")
    @InlineData("isSingleLine ?? isOnlyLine", "replacementLines[0] ?? before")
    func Format_BreaksAConditionalExpressionBehindItsCondition(condition string, whenTrue string) {
        let whenFalse = "replacementLines[replacementLines.Count - 1].TrimEnd()"
        FormatterAssertions.Formats(
            Function("let caretText = " + condition + " ? " + whenTrue + " : " + whenFalse),
            Function("let caretText = " + condition + " ?\n        " + whenTrue + " :\n        " + whenFalse)
        )
    }

    // Selection of ReplTheme.gs has the newline before `?`.
    @Theory
    @InlineData("let x = a\n    ? b : c")
    @InlineData("let x = a ? b\n        : c")
    @InlineData("let x = a ?\n        b :\n        c")
    func Format_JoinsAShortConditionalExpression(statement string) {
        FormatterAssertions.Formats(Function(statement), Function("let x = a ? b : c"))
    }

    // `and` binds tighter than `or`, and a pattern tighter than `&&`.
    @Fact
    func Format_BreaksAPatternAfterTheOperatorsAroundIt() {
        FormatterAssertions.Formats(
            Function(
                "let x = token.Kind is SyntaxKind.PlusToken or SyntaxKind.MinusToken && someFairlyLongOperandNumberThree && someOperandNumberFour"
            ),
            Function(
                "let x = token.Kind is SyntaxKind.PlusToken or SyntaxKind.MinusToken &&\n        someFairlyLongOperandNumberThree &&\n        someOperandNumberFour"
            )
        )
        FormatterAssertions.Formats(
            Function(
                "let x = value is someFairlyLongPatternNumberOne and SomeFairlyLongPatternNumberTwo or SomeFairlyLongPatternNumberThree and Four"
            ),
            Function(
                "let x = value is someFairlyLongPatternNumberOne and SomeFairlyLongPatternNumberTwo or\n        SomeFairlyLongPatternNumberThree and Four"
            )
        )
    }

    // The line does not break behind a single operator only because its left operand has several lines.
    @Theory
    @InlineData("!= nil")
    @InlineData("- 1")
    @InlineData("& mask")
    func Format_KeepsAShortRightOperandAfterABrokenCall(right string) {
        let argument = "someFairlyLongArgumentThatNeedsMostOfTheLine"
        FormatterAssertions.Formats(
            Function("let x = Find(" + argument + ", " + argument + ", " + argument + ") " + right),
            Function(
                "let x = Find(\n        " +
                    argument +
                    ",\n        " +
                    argument +
                    ",\n        " +
                    argument +
                    "\n    ) " +
                    right
            )
        )
    }

    // FormatCore of GSharpFormatter.gs.
    @Fact
    func Format_BreaksBehindAComparisonBeforeTheArgumentsOfItsRightOperand() {
        FormatterAssertions.Formats(
            Function(
                "let same = formatted.Replace(first, second, StringComparison.Ordinal) == original.Replace(first, second, StringComparison.Ordinal)"
            ),
            Function(
                "let same = formatted.Replace(first, second, StringComparison.Ordinal) ==\n        original.Replace(first, second, StringComparison.Ordinal)"
            )
        )
    }

    // A prefix operator and a dereference have no break behind them.
    @Fact
    func Format_KeepsPrefixOperatorsAndPointersAtTheirOperand() {
        let body = "*p = -a * -b\n    let y = &x"
        FormatterAssertions.Formats(Function(body), Function(body))
    }

    // From ExpressionBinder.NullCoalescingAssignment.gs, with a second condition.
    @Fact
    func Format_BreaksACaseBeforeItsGuard() {
        FormatterAssertions.Formats(
            Function(
                "switch node {\n        case coalesce is BoundBinaryExpression when coalesce.Op.Kind == BoundBinaryOperatorKind.NullCoalesce && accept(coalesce) {\n            Run()\n        }\n    }"
            ),
            Function(
                "switch node {\n        case coalesce is BoundBinaryExpression\n            when coalesce.Op.Kind == BoundBinaryOperatorKind.NullCoalesce && accept(coalesce) {\n            Run()\n        }\n    }"
            )
        )
    }

    @Fact
    func Format_BreaksAWideGuardUnderItsKeyword() {
        let condition = "someFairlyLongConditionOfTheGuardThatNeedsMoreThanHalfOfTheLine"
        FormatterAssertions.Formats(
            Function(
                "switch node {\n        case A when " +
                    condition +
                    " && " +
                    condition +
                    " {\n            Run()\n        }\n    }"
            ),
            Function(
                "switch node {\n        case A\n            when " +
                    condition +
                    " &&\n                " +
                    condition +
                    " {\n            Run()\n        }\n    }"
            )
        )
    }

    @Fact
    func Format_BreaksAnArmOfASwitchExpressionBeforeItsGuard() {
        FormatterAssertions.Formats(
            Function(
                "let x = switch node {\n        case access is BoundPropertyAccessExpression when access.NarrowedType != nil && access.Property.IsDeclaredByUser: false\n        default: true\n    }"
            ),
            Function(
                "let x = switch node {\n        case access is BoundPropertyAccessExpression\n            when access.NarrowedType != nil && access.Property.IsDeclaredByUser: false\n        default: true\n    }"
            )
        )
    }

    // From ConstantExpressionEvaluator.gs. The arm breaks before its guard also when only the value is too wide,
    // because the value then often fits.
    @Fact
    func Format_BreaksAnArmBeforeItsGuardWhenItsValueIsTooWide() {
        FormatterAssertions.Formats(
            Function(
                "let x = switch kind {\n        case BoundUnaryOperatorKind.Negation when checkedNegation: cast[Expression](Expression.NegateChecked(unaryOperand))\n        default: nil\n    }"
            ),
            Function(
                "let x = switch kind {\n        case BoundUnaryOperatorKind.Negation\n            when checkedNegation: cast[Expression](Expression.NegateChecked(unaryOperand))\n        default: nil\n    }"
            )
        )
    }

    // From ConversionClassifier.gs, DataStructSynthesizer.gs, ExpressionBinder.Literals.gs and StatementBinder.Blocks.gs.
    // The value of an arm is no part of the last comparison of its guard, and indents from the line on which the guard
    // ends. A guard of several conditions breaks behind `&&` first.
    @Theory
    @InlineData(
        "variable is BoundVariableExpression when variable.NarrowedType != nil: cast[BoundExpression](BoundVariableExpression(variable.Syntax, variable.Variable))",
        "variable is BoundVariableExpression\n            when variable.NarrowedType != nil: cast[BoundExpression](\n                BoundVariableExpression(variable.Syntax, variable.Variable)\n            )"
    )
    @InlineData(
        "_ when metadataMethod != nil: this.RequireSymbolEmitter(metadataMethod.Owner.Module.Set).ImportMethodFromTheOtherModule(metadataMethod)",
        "_\n            when metadataMethod != nil: this\n                .RequireSymbolEmitter(metadataMethod.Owner.Module.Set)\n                .ImportMethodFromTheOtherModule(metadataMethod)"
    )
    @InlineData(
        "A when a.B != nil: firstOperandOfTheValueThatIsLongEnoughToFillHalfTheLine + secondOperandOfTheValueThatIsLongEnoughToo",
        "A\n            when a.B != nil: firstOperandOfTheValueThatIsLongEnoughToFillHalfTheLine +\n                secondOperandOfTheValueThatIsLongEnoughToo"
    )
    @InlineData(
        "structSymbol is StructSymbol when structSymbol.TypeArguments.IsDefaultOrEmpty && structSymbol.EnclosingTypeArguments.IsDefaultOrEmpty: !StructSymbol.CollectEnclosingTypeParameters(structSymbol).IsDefaultOrEmpty",
        "structSymbol is StructSymbol\n            when structSymbol.TypeArguments.IsDefaultOrEmpty &&\n                structSymbol.EnclosingTypeArguments.IsDefaultOrEmpty: !StructSymbol\n                    .CollectEnclosingTypeParameters(structSymbol)\n                    .IsDefaultOrEmpty"
    )
    @InlineData(
        "BoundClrPropertyAccessExpression{Member: FieldInfo field} when !field.IsStatic && HasUnboxedValueStorage(receiver): IsFixedVariable(receiver, isHeapPromoted, allowTemporaryValues)",
        "BoundClrPropertyAccessExpression{Member: FieldInfo field}\n            when !field.IsStatic &&\n                HasUnboxedValueStorage(receiver): IsFixedVariable(receiver, isHeapPromoted, allowTemporaryValues)"
    )
    @InlineData(
        "A when items.Where(item -> item.IsReadyForTheNextStep).Select(item -> item.NameWithoutSuffix).Any(name -> name == node.Name): node.First(isNameOfThisNode).Second(nameOfTheItem).Third(isReadyForTheNextStep).Fourth()",
        "A\n            when items\n                .Where(item -> item.IsReadyForTheNextStep)\n                .Select(item -> item.NameWithoutSuffix)\n                .Any(name -> name == node.Name): node\n                    .First(isNameOfThisNode)\n                    .Second(nameOfTheItem)\n                    .Third(isReadyForTheNextStep)\n                    .Fourth()"
    )
    func Format_LaysOutTheValueOfAnArmApartFromItsGuard(arm string, expected string) {
        FormatterAssertions.Formats(
            Function("let x = switch node {\n        case " + arm + "\n        default: nil\n    }"),
            Function("let x = switch node {\n        case " + expected + "\n        default: nil\n    }")
        )
    }

    // The value of a binding ends at the `&&` before the guard, also after `??`.
    @Theory
    @InlineData("if")
    @InlineData("while")
    func Format_BreaksALetHeaderBeforeItsGuard(keyword string) {
        let binding = keyword +
            " let found = someDictionaryOfThings.FindTheValueOfTheKey(key) ?? somethingElseThatIsLong &&"
        FormatterAssertions.Formats(
            Function(binding + " found.IsReadyToRunNow && ok {\n        Run()\n    }"),
            Function(binding + "\n        found.IsReadyToRunNow &&\n        ok {\n        Run()\n    }")
        )
    }

    // A comment on a line of its own keeps that line, and a second pass changes nothing.
    @Theory
    @InlineData("let x = a ==\n        // own line comment\n        b")
    @InlineData("let x = a &&\n        // own line comment\n        b")
    @InlineData(
        "let f = (stamp FileIdentityStamp, nowUtcTicks int64) -> stamp.LastWriteTimeUtcTicks12345678901234567890123456789 <=\n        // own line comment\n        nowUtcTicks"
    )
    func Format_KeepsACommentOnItsOwnLineAfterAnOperator(statement string) {
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // The comment stands at the indentation of its operand, also after an operator that binds tighter than the first
    // one, and the code before it breaks only when it does not fit.
    @Theory
    @InlineData("let x = a || b ==\n        // own line comment\n        c")
    @InlineData("let x = a && b == c * d +\n        // own line comment\n        e")
    @InlineData("let x = value is A or B and\n        // own line comment\n        C")
    @InlineData("if a || b ==\n        // own line comment\n        c {\n        Run()\n    }")
    func Format_AlignsACommentOnItsOwnLineWithItsOperand(statement string) {
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    // An operand after a comment in a guard that breaks stands under the `when`.
    @Fact
    func Format_NestsAnOperandAfterACommentUnderTheGuard() {
        let condition = "someFairlyLongConditionOfTheGuardThatNeedsMoreThanHalfOfTheLine"
        FormatterAssertions.Formats(
            Function(
                "switch node {\n        case someFairlyLongPatternOfTheCase when " +
                    condition +
                    "OrMore && // why\n            limit {\n            Run()\n        }\n    }"
            ),
            Function(
                "switch node {\n        case someFairlyLongPatternOfTheCase\n            when " +
                    condition +
                    "OrMore && // why\n                limit {\n            Run()\n        }\n    }"
            )
        )
    }

    // A comment on a line of its own in a body and in a guard: a second pass does not join what the first one broke.
    @Fact
    func Format_IsStableWithACommentOnItsOwnLineInABodyAndAGuard() {
        FormatterAssertions.Formats(
            "class C {\n    private func IsSettled(stamp FileIdentityStamp, nowUtcTicks int64) bool -> stamp.LastWriteTimeUtcTicks12345 <=\n        // own line comment\n        nowUtcTicks\n}\n",
            "class C {\n    private func IsSettled(stamp FileIdentityStamp, nowUtcTicks int64) bool -> stamp.LastWriteTimeUtcTicks12345 <=\n        // own line comment\n        nowUtcTicks\n}\n"
        )
        FormatterAssertions.Formats(
            Function(
                "switch node {\n        case someFairlyLongArgumentOne when someFairlyLongArgumentTwo + someFairlyLongArgumentThree12 &&\n            // own line comment\n            limit {\n            Run()\n        }\n    }"
            ),
            Function(
                "switch node {\n        case someFairlyLongArgumentOne when someFairlyLongArgumentTwo + someFairlyLongArgumentThree12 &&\n            // own line comment\n            limit {\n            Run()\n        }\n    }"
            )
        )
    }

    // A short guard stays on the line of its case, and `when` is a usual name elsewhere.
    @Fact
    func Format_JoinsAShortGuard() {
        FormatterAssertions.Formats(
            Function(
                "switch a {\n        case 1\n            when b {\n            Run()\n        }\n    }\n    let when = a"
            ),
            Function("switch a {\n        case 1 when b {\n            Run()\n        }\n    }\n    let when = a")
        )
    }

    @Theory
    @InlineData("let x = \"abc\" [0]", "let x = \"abc\"[0]")
    @InlineData("let x = `a\nb` [0]", "let x = `a\nb`[0]")
    @InlineData("let x = []int32{1, 2} [0]", "let x = []int32{1, 2}[0]")
    @InlineData("let x = \"abc\" /* c */ [0]", "let x = \"abc\" /* c */ [0]")
    @InlineData("let x = []string? {\"a\", nil}", "let x = []string?{\"a\", nil}")
    @InlineData("let x = [4]List[int32]? {}", "let x = [4]List[int32]?{}")
    func Format_PutsNoBlankBeforeAnIndexOrTheElementsOfANullableType(input string, expected string) {
        FormatterAssertions.Formats(Function(input), Function(expected))
    }

    // The block of a function that returns a nullable type keeps its blank.
    @Fact
    func Format_KeepsTheBlankBeforeABlockAfterANullableType() {
        let source = "func F() string? {\n    return nil\n}\n"
        FormatterAssertions.Formats(source, source)
    }

    @Theory
    @InlineData("Assert.Empty(items)")
    @InlineData("let x = first.Second().Third()")
    @InlineData("let x = if a { b } else { c }")
    @InlineData("let x = a && b")
    func Format_KeepsAStatementBeforeAWideComment(statement string) {
        let comment = " // a comment that is so long that the whole line, with the statement before it, is wider than the limit"
        FormatterAssertions.Formats(Function(statement + comment), Function(statement + comment))
    }

    // The width of both comments does not count: the code before them has fewer than 120 columns.
    @Theory
    @InlineData(" + /* a block comment */ // why\n        d")
    @InlineData(" /* a block comment */ // why")
    func Format_KeepsAnIfExpressionBeforeABlockCommentAndALineComment(rest string) {
        let statement = "let r = if condition { someFairlyLongOperandNumberOne } else { someFairlyLongOperandNumberTwo1234567 }" +
            rest
        FormatterAssertions.Formats(Function(statement), Function(statement))
    }

    private func Function(body string) string -> "func F() {\n    " + body + "\n}\n"
}
