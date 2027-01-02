// <copyright file="Issue6615LayoutTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import Xunit

/// Issue #6615: the parameter list of a function literal, and the operands
/// that continue a broken `&&`, `||`, `??` or `+` expression. Each test pins
/// the whole output and checks that it is a fixed point of the formatter.
class Issue6615LayoutTests {
    @Fact
    func Format_WritesNoSpaceBetweenFuncAndTheParametersOfAFunctionLiteral() {
        FormatterAssertions.Formats(`var increment Func[int32, int32] = func (x int32) int32 {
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
        FormatterAssertions.Formats(`func (p Point) Twice() int32 {
    return p.X * 2
}
`, `func (p Point) Twice() int32 {
    return p.X * 2
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfAQualifiedCallThatContinuesAnAndExpression() {
        FormatterAssertions.Formats(`func Matches(value object, arrayElementType TypeSymbol) bool {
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
        FormatterAssertions.Formats(`func Check(slots []Slot) {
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
        FormatterAssertions.Formats(`func Name(a string?, b string) string {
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
        FormatterAssertions.Formats(`func Name(a string, b string) string {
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
        FormatterAssertions.Formats(`func Run(count int32, ready bool, items []string) {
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
        FormatterAssertions.Formats(
            `func Run(deferredLambdaExplicitParameterTypes []int32, boundFn FunctionType, ready bool) {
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
`,
            `func Run(deferredLambdaExplicitParameterTypes []int32, boundFn FunctionType, ready bool) {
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
`
        )
    }

    // A sample modeled on the `else if var b = Tick("b", a * 2); Check("b", b, 4)` header of
    // Issue4962IfExpressionInitializerEmitTests.gs:48, with arguments that do not fit on one line.
    @Fact
    func Format_NestsAWrappedCallInAnIfConditionUnderTheCondition() {
        FormatterAssertions.Formats(`func Run(a int32) {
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
        FormatterAssertions.Formats(`func Run(a int32) {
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

    // Binder.gs: the arguments of a call that follows a broken assignment target indent from the line of its `(`.
    @Fact
    func Format_IndentsTheArgumentsOfACallAfterABrokenAssignmentTarget() {
        FormatterAssertions.Formats(`func F() {
    binder.binderCtx.Services.AttributeUseSiteContexts = CreateUseSiteContexts(structs, interfaces, functions, binder.$scope.GetDeclaredDelegates(), enums, variables)
}
`, `func F() {
    binder
        .binderCtx
        .Services
        .AttributeUseSiteContexts = CreateUseSiteContexts(
            structs,
            interfaces,
            functions,
            binder.$scope.GetDeclaredDelegates(),
            enums,
            variables
        )
}
`)
    }

    // An indexer `[` at the end of a broken assignment target.
    @Fact
    func Format_IndentsTheArgumentsOfACallAfterABrokenIndexedAssignmentTarget() {
        FormatterAssertions.Formats(`func F() {
    binder.binderCtx.Services.AttributeUseSiteContexts[key] = CreateUseSiteContexts(structs, interfaces, functions, delegates, enums, variables)
}
`, `func F() {
    binder
        .binderCtx
        .Services
        .AttributeUseSiteContexts[key] = CreateUseSiteContexts(
            structs,
            interfaces,
            functions,
            delegates,
            enums,
            variables
        )
}
`)
    }

    // A type name with type arguments before the `(`.
    @Fact
    func Format_IndentsTheArgumentsOfAGenericTypeNameAfterABrokenAssignmentTarget() {
        FormatterAssertions.Formats(`func F() {
    binder.binderCtx.Services.AttributeUseSiteContextsByName = Dictionary[string, AttributeUseSiteContext](StringComparer.Ordinal, capacity: initialCapacity)
}
`, `func F() {
    binder
        .binderCtx
        .Services
        .AttributeUseSiteContextsByName = Dictionary[string, AttributeUseSiteContext](
            StringComparer.Ordinal,
            capacity: initialCapacity
        )
}
`)
    }

    // ExpressionBinder.SwitchExpr.gs: the `[` of a chain link indents its contents from the link line.
    @Fact
    func Format_IndentsTheTypeArgumentsOfABrokenChainLink() {
        FormatterAssertions.Formats(`func F() {
    let builders = ImmutableArray.CreateBuilder[(Syntax SwitchExpressionArmSyntax, Pattern BoundPattern?, Guard BoundExpression?, Result BoundExpression)]()
}
`, `func F() {
    let builders = ImmutableArray
        .CreateBuilder[
            (Syntax SwitchExpressionArmSyntax, Pattern BoundPattern?, Guard BoundExpression?, Result BoundExpression)
        ]()
}
`)
    }

    // BoundNullConditionalAccessExpression.gs: the blocks and the broken condition of an `if` operand nest under the `if`.
    @Fact
    func Format_NestsTheBlocksAndConditionOfAnIfOperandUnderTheIf() {
        FormatterAssertions.Formats(`class C {
    init() {
        ResultSlot = resultSlot ?? if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) && nullableUnderlying is TypeParameterSymbol {
            LocalVariableSymbol(capture.Name + "_result", isReadOnly: false, type)
        } else {
            default(VariableSymbol?)
        }
    }
}
`, `class C {
    init() {
        ResultSlot = resultSlot ??
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                nullableUnderlying is TypeParameterSymbol {
                LocalVariableSymbol(capture.Name + "_result", isReadOnly: false, type)
            } else {
                default(VariableSymbol?)
            }
    }
}
`)
    }

    // The `else if` blocks and condition of an operand nest under the first `if` of the chain.
    @Fact
    func Format_NestsAnElseIfChainOperandUnderItsFirstIf() {
        FormatterAssertions.Formats(`class C {
    init() {
        ResultSlot = resultSlot ?? if first.IsSomethingVeryLongIndeed(out var firstValueWithAVeryLongName) && firstValueWithAVeryLongName != nil { firstValueWithAVeryLongName } else if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) && nullableUnderlying is TypeParameterSymbol { nullableUnderlying } else { fallback }
    }
}
`, `class C {
    init() {
        ResultSlot = resultSlot ??
            if first.IsSomethingVeryLongIndeed(out var firstValueWithAVeryLongName) &&
                firstValueWithAVeryLongName != nil {
                firstValueWithAVeryLongName
            } else if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                nullableUnderlying is TypeParameterSymbol {
                nullableUnderlying
            } else {
                fallback
            }
    }
}
`)
    }

    // RefCapabilities.gs: the arms of a `switch` operand of a broken `||` nest under the `switch`.
    @Fact
    func Format_NestsTheArmsOfASwitchOperandUnderTheSwitch() {
        FormatterAssertions.Formats(
            `func IsRefReturningAccess(expression BoundExpression) bool -> IsNativeRefReturningCall(expression) || IsOtherRefReturningCall(expression) || switch expression {
    case call is BoundFunctionPointerInvocationExpression: call.ReturnRefKind != RefKind.None
    default: false
}
`,
            `func IsRefReturningAccess(expression BoundExpression) bool -> IsNativeRefReturningCall(expression) ||
    IsOtherRefReturningCall(expression) ||
    switch expression {
        case call is BoundFunctionPointerInvocationExpression: call.ReturnRefKind != RefKind.None
        default: false
    }
`
        )
    }

    // An `if` that continues a broken `&&` nests its condition and blocks under the `if`.
    @Fact
    func Format_NestsTheBlocksOfAnIfOperandOfAnAndExpression() {
        FormatterAssertions.Formats(`func F() bool {
    return isEnabledForThisParticularCompilationUnit && if type.TryGetStatedNullableUnderlying(out var underlying) && underlying is TypeParameterSymbol {
        true
    } else {
        false
    }
}
`, `func F() bool {
    return isEnabledForThisParticularCompilationUnit &&
        if type.TryGetStatedNullableUnderlying(out var underlying) &&
            underlying is TypeParameterSymbol {
            true
        } else {
            false
        }
}
`)
    }

    // CSharpToGSharpTranslator.Expressions.gs: a standalone block indents from its own `{` line, not
    // from the `{` of the enclosing block after a wrapped condition.
    @Fact
    func Format_IndentsAStandaloneBlockFromItsOwnBraceAfterAWrappedCondition() {
        FormatterAssertions.Formats(`func F() {
    if returnType is ArrayTypeSymbol && invokedMethodWithALongName.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is MethodDeclarationSyntax declaration {
        var mapped int32
        {
            mapped = Compute()
        }
        Use(mapped)
    }
}
`, `func F() {
    if returnType is ArrayTypeSymbol &&
        invokedMethodWithALongName
            .DeclaringSyntaxReferences
            .FirstOrDefault()
            ?.GetSyntax() is MethodDeclarationSyntax declaration {
        var mapped int32
        {
            mapped = Compute()
        }
        Use(mapped)
    }
}
`)
    }

    @Fact
    func Format_NestsTheBlocksOfAConditionalOperandUnderTheConditional() {
        FormatterAssertions.Formats(`func Slot(resultSlot VariableSymbol?, type TypeSymbol) VariableSymbol? {
    return resultSlot ?? if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) && nullableUnderlying is TypeParameterSymbol {
        LocalVariableSymbol("_result", isReadOnly: false, type)
    } else {
        default(VariableSymbol?)
    }
}
`, `func Slot(resultSlot VariableSymbol?, type TypeSymbol) VariableSymbol? {
    return resultSlot ??
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
            nullableUnderlying is TypeParameterSymbol {
            LocalVariableSymbol("_result", isReadOnly: false, type)
        } else {
            default(VariableSymbol?)
        }
}
`)
    }

    @Fact
    func Format_KeepsAConditionalOperandThatFitsOnTheLineOfItsOperator() {
        FormatterAssertions.Formats(`func Slot(slot string?, ready bool) string {
    return slot ?? if ready { "ready" } else { "waiting" }
}
`, `func Slot(slot string?, ready bool) string {
    return slot ?? if ready { "ready" } else { "waiting" }
}
`)
    }

    @Fact
    func Format_NestsTheArgumentsOfAnUnbrokenCalleeAfterAnEarlierWrappedCall() {
        FormatterAssertions.Formats(`func Matches(ready bool) bool {
    return ready && Compare("a fairly long literal argument number one", "a fairly long literal argument number two", "three") == Service.Check("a fairly long literal argument number four", "a fairly long literal argument number five", "six")
}
`, `func Matches(ready bool) bool {
    return ready &&
        Compare("a fairly long literal argument number one", "a fairly long literal argument number two", "three") ==
            Service.Check(
                "a fairly long literal argument number four",
                "a fairly long literal argument number five",
                "six"
            )
}
`)
    }

    // The guard continuations of an `if let` operand nest under the `if let`, as an `if` operand's do.
    @Fact
    func Format_NestsTheGuardOfAnIfLetOperandUnderTheIfLet() {
        FormatterAssertions.Formats(`class C {
    init() {
        ResultSlot = resultSlot ?? if let underlying = type.TryGetStatedNullableUnderlyingTypeSymbol() && underlying is TypeParameterSymbol && underlying.IsReferenceType {
            LocalVariableSymbol(capture.Name + "_result", isReadOnly: false, type)
        } else {
            default(VariableSymbol?)
        }
    }
}
`, `class C {
    init() {
        ResultSlot = resultSlot ??
            if let underlying = type.TryGetStatedNullableUnderlyingTypeSymbol() &&
                underlying is TypeParameterSymbol &&
                underlying.IsReferenceType {
                LocalVariableSymbol(capture.Name + "_result", isReadOnly: false, type)
            } else {
                default(VariableSymbol?)
            }
    }
}
`)
    }
}
