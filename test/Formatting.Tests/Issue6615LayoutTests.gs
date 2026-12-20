// <copyright file="Issue6615LayoutTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Xunit

/// Issue #6615: the parameter list of a function literal, and the operands
/// that continue a broken `&&`, `||`, `??` or `+` expression. Each test pins
/// the whole output and checks that it is a fixed point of the formatter.
class Issue6615LayoutTests {
    @Fact
    func Format_WritesNoSpaceBetweenFuncAndTheParametersOfAFunctionLiteral() {
        AssertFormats(`var increment Func[int32, int32] = func (x int32) int32 {
    return x + 1
}
var greet Action = func () {
    Console.WriteLine("hello")
}
`, `var increment Func[int32, int32] = func(x int32) int32 {
    return x + 1
}
var greet Action = func() {
    Console.WriteLine("hello")
}
`)
    }

    @Fact
    func Format_KeepsTheSpaceBeforeAReceiverClause() {
        AssertFormats(`func (p Point) Twice() int32 {
    return p.X * 2
}
`, `func (p Point) Twice() int32 {
    return p.X * 2
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfAQualifiedCallThatContinuesAnAndExpression() {
        AssertFormats(`func Matches(value object, arrayElementType TypeSymbol) bool {
    return value is Array array && array.GetType().GetElementType() is {} runtimeElementType && DeclarationBinderHandleQueries.TryResolveRuntimeContainerElementType(arrayElementType, out var declaredRuntimeElementType) && !runtimeElementType.IsSameAs(declaredRuntimeElementType)
}
`, `func Matches(value object, arrayElementType TypeSymbol) bool {
    return value is Array array &&
        array.GetType().GetElementType() is {} runtimeElementType &&
        DeclarationBinderHandleQueries.TryResolveRuntimeContainerElementType(
            arrayElementType,
            out var declaredRuntimeElementType
        ) &&
        !runtimeElementType.IsSameAs(declaredRuntimeElementType)
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfACallThatContinuesACoalescingExpression() {
        AssertFormats(`func Name(a string?, b string) string {
    return a ?? Join(b, "a fairly long literal argument number one", "a fairly long literal argument two that makes the line far too long to fit", b)
}
`, `func Name(a string?, b string) string {
    return a ??
        Join(
            b,
            "a fairly long literal argument number one",
            "a fairly long literal argument two that makes the line far too long to fit",
            b
        )
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfACallThatContinuesAConcatenation() {
        AssertFormats(`func Name(a string, b string) string {
    return a + Join(b, "a fairly long literal argument number one", "a fairly long literal argument two that makes the line far too long to fit", a)
}
`, `func Name(a string, b string) string {
    return a +
        Join(
            b,
            "a fairly long literal argument number one",
            "a fairly long literal argument two that makes the line far too long to fit",
            a
        )
}
`)
    }

    @Fact
    func Format_BreaksALongForHeaderBetweenClausesAndKeepsThePostClauseWhole() {
        AssertFormats(`func Run(count int32, ready bool, items []string) {
    for var index = 0; index < count && ready && items.Length > index && items[index] != "a very long stop marker"; index = index + 1 {
        Console.WriteLine(index)
    }
    for var index = 0; index < count; index = index + 1 {
        Console.WriteLine(index)
    }
}
`, `func Run(count int32, ready bool, items []string) {
    for var index = 0;
        index < count && ready && items.Length > index && items[index] != "a very long stop marker";
        index = index + 1 {
        Console.WriteLine(index)
    }
    for var index = 0; index < count; index = index + 1 {
        Console.WriteLine(index)
    }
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
