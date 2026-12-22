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

    // The condition of DeclarationBinder.Attributes.gs:366-369: a qualified call in a later operand
    // stays together with its argument list, so the expression breaks at its operators.
    @Fact
    func Format_BreaksAtTheOperatorsBeforeTheArgumentsOfAQualifiedCall() {
        AssertFormats(`func Check(slots []Slot) {
    for slot in slots {
        if slot.IsDeclared {
            if FindUnscopedRefAttribute(implParam.Attributes) is {} paramAttr && RefCapabilities.UsesUpdatedEscapeRules(slotParam) && !RefCapabilities.HasUnscopedRef(slotParam) && reportedUnscopedRefDiagnostics.Add(paramAttr.Syntax) {
                return
            }
        }
    }
}
`, `func Check(slots []Slot) {
    for slot in slots {
        if slot.IsDeclared {
            if FindUnscopedRefAttribute(implParam.Attributes) is {} paramAttr &&
                RefCapabilities.UsesUpdatedEscapeRules(slotParam) &&
                !RefCapabilities.HasUnscopedRef(slotParam) &&
                reportedUnscopedRefDiagnostics.Add(paramAttr.Syntax) {
                return
            }
        }
    }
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

    @Fact
    func Format_NestsABrokenOperandInsideAForClauseUnderTheClause() {
        // The header at ClrOverloadResolution.gs:4574-4575, at a depth where its condition does not fit.
        AssertFormats(`func Run(deferredLambdaExplicitParameterTypes []int32, boundFn FunctionType, ready bool) {
    if ready {
        if ready {
            if ready {
                if ready {
                    if ready {
                        if ready {
                            if ready {
                                for var k = 0; k < deferredLambdaExplicitParameterTypes.Length && k < boundFn.ParameterTypes.Length; k++ {
                                    Console.WriteLine(k)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
`, `func Run(deferredLambdaExplicitParameterTypes []int32, boundFn FunctionType, ready bool) {
    if ready {
        if ready {
            if ready {
                if ready {
                    if ready {
                        if ready {
                            if ready {
                                for var k = 0;
                                    k < deferredLambdaExplicitParameterTypes.Length &&
                                        k < boundFn.ParameterTypes.Length;
                                    k++ {
                                    Console.WriteLine(k)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
`)
    }

    // A sample modeled on the `else if var b = Tick("b", a * 2); Check("b", b, 4)` header of
    // Issue4962IfExpressionInitializerEmitTests.gs:48, with arguments that do not fit on one line.
    @Fact
    func Format_NestsAWrappedCallInAnIfConditionUnderTheCondition() {
        AssertFormats(`func Run(a int32) {
    if var b = Tick("b", a * 2); Check("b", b, "a fairly long literal argument number one", "a fairly long literal argument two that makes the line too long") {
        Console.WriteLine(b)
    }
}
`, `func Run(a int32) {
    if var b = Tick("b", a * 2);
        Check(
            "b",
            b,
            "a fairly long literal argument number one",
            "a fairly long literal argument two that makes the line too long"
        ) {
        Console.WriteLine(b)
    }
}
`)
    }

    @Fact
    func Format_KeepsAShortIfInitializerHeaderOnOneLine() {
        AssertFormats(`func Run(a int32) {
    if var b = Tick("b", a * 2); Check("b", b, 4) {
        Console.WriteLine(b)
    }
}
`, `func Run(a int32) {
    if var b = Tick("b", a * 2); Check("b", b, 4) {
        Console.WriteLine(b)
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
