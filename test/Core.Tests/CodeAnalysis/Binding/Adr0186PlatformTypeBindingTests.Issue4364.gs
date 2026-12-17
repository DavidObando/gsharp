// <copyright file="Adr0186PlatformTypeBindingTests.Issue4364.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import Xunit

/// Issues #4364 and #5955 (ADR-0186 Option B): `??` propagates `T!` when the
/// fallback operand is platform-typed (`T? ?? T! -> T!`, `T! ?? T! -> T!`),
/// preserves non-null `T` for a non-null fallback (`T! ?? T -> T`,
/// `T? ?? T -> T`), and preserves `T?` for a nullable fallback (`T! ?? T? -> T?`).
///
/// Propagating `T!` preserves nil when flowing into an explicitly nullable
/// destination (`s = other = seed ?? Ob.Nil()`) while still enforcing the
/// ADR-0186 §4 boundary nil check whenever the result flows into a declared
/// non-null destination (`let nonNull string = seed ?? Ob.Nil()`).
partial class Adr0186PlatformTypeBindingTests {
    @Theory
    @InlineData("var seed string? = nil\nlet probe = seed ?? Ob.Value()", "string!")
    @InlineData("let probe = Ob.Value() ?? Ob.Suffix()", "string!")
    @InlineData("let probe = Ob.Value() ?? \"fallback\"", "string")
    @InlineData("var maybe string? = nil\nlet probe = Ob.Value() ?? maybe", "string?")
    @InlineData("var seed string? = nil\nlet probe = seed ?? \"fallback\"", "string")
    @InlineData("var a string? = nil\nvar b string? = nil\nlet probe = a ?? b", "string?")
    @InlineData("let probe = nil ?? Ob.Value()", "string!")
    @InlineData("var a string? = nil\nvar b string? = nil\nlet probe = a ?? b ?? Ob.Value()", "string!")
    @InlineData("var a string? = nil\nlet probe = a ?? Ob.Value() ?? \"default\"", "string")
    @InlineData("var a string? = nil\nvar b string? = nil\nlet probe = a ?? Ob.Value() ?? b", "string?")
    @InlineData("var n int32? = nil\nlet probe = n ?? 42", "int32")
    @InlineData("var n int32? = nil\nvar m int32? = nil\nlet probe = n ?? m", "int32?")
    func Issue4364_NullCoalesce_Propagates_Fallback_Nullability(globals string, expected string) {
        using let world = World()
        let _ = world.GlobalProbeType(globals, NullabilityMode.PlatformTypes)
        Assert.Equal(expected, world.LastProbeDisplay)
    }

    @Theory
    @InlineData("var d Derived? = nil\nlet probe = d ?? MakeBase()", "Base!")
    @InlineData("var b Base? = nil\nlet probe = b ?? MakeDerived()", "Base!")
    @InlineData("let probe = MakeDerived() ?? MakeBase()", "Base!")
    @InlineData("let probe = MakeBase() ?? MakeDerived()", "Base!")
    @InlineData("let probe = MakeDerived() ?? Base()", "Base")
    @InlineData("let probe = MakeBase() ?? Derived()", "Base")
    @InlineData("var b Base? = nil\nlet probe = MakeDerived() ?? b", "Base?")
    @InlineData("var d Derived? = nil\nlet probe = MakeBase() ?? d", "Base?")
    func Issue4364_NullCoalesce_BestCommonType_Preserves_PlatformFallback(globals string, expected string) {
        const hierarchy = `open class Base {}
class Derived : Base {}
@Oblivious
func MakeBase() Base -> Base()
@Oblivious
func MakeDerived() Derived -> Derived()`
        using let world = World()
        let _ = world.GlobalProbeType(hierarchy + "\n" + globals, NullabilityMode.PlatformTypes)
        Assert.Equal(expected, world.LastProbeDisplay)
    }

    @Fact
    func Issue4364_BoundBinaryOperator_Bind_Propagates_PlatformFallback() {
        let nonNull = TypeSymbol.String
        let nullable = NullableTypeSymbol.Get(TypeSymbol.String)
        let platform = PlatformTypeSymbol.Get(TypeSymbol.String)

        let nullableThenPlatform = BoundBinaryOperator.Bind(SyntaxKind.QuestionQuestionToken, nullable, platform)
        Assert.NotNull(nullableThenPlatform)
        Assert.Same(platform, nullableThenPlatform!!.Type)

        let platformThenPlatform = BoundBinaryOperator.Bind(SyntaxKind.QuestionQuestionToken, platform, platform)
        Assert.NotNull(platformThenPlatform)
        Assert.Same(platform, platformThenPlatform!!.Type)

        let platformThenNonNull = BoundBinaryOperator.Bind(SyntaxKind.QuestionQuestionToken, platform, nonNull)
        Assert.NotNull(platformThenNonNull)
        Assert.Same(nonNull, platformThenNonNull!!.Type)

        let platformThenNullable = BoundBinaryOperator.Bind(SyntaxKind.QuestionQuestionToken, platform, nullable)
        Assert.NotNull(platformThenNullable)
        Assert.Same(nullable, platformThenNullable!!.Type)

        let nilThenPlatform = BoundBinaryOperator.Bind(SyntaxKind.QuestionQuestionToken, TypeSymbol.Null, platform)
        Assert.NotNull(nilThenPlatform)
        Assert.Same(platform, nilThenPlatform!!.Type)
    }

    @Theory
    @InlineData(`    var seed string? = nil
    var s string? = nil
    var other string? = nil
    s = (other = (seed ?? Ob.Nil()))
    Console.WriteLine(object.ReferenceEquals(s, nil))`, "True")
    @InlineData(`    var seed string? = nil
    var s string? = nil
    s = seed ?? Ob.Nil()
    Console.WriteLine(object.ReferenceEquals(s, nil))`, "True")
    @InlineData(`    var seed string? = nil
    var s string? = nil
    var other string? = nil
    s = (other = (seed ?? Ob.Value()))
    Console.WriteLine(object.ReferenceEquals(s, nil))`, "False")
    @InlineData(`    var seed string? = "seed"
    var s string? = nil
    var other string? = nil
    s = (other = (seed ?? Ob.Nil()))
    Console.WriteLine(s + ":" + other)`, "seed:seed")
    @InlineData(`    var seed string? = nil
    let x = seed ?? Ob.Nil()
    Console.WriteLine(x == nil)`, "True")
    @InlineData(`    var seed string? = nil
    let x = seed ?? Ob.Nil()
    Console.WriteLine(x?.Length == nil)`, "True")
    @InlineData(`    var seed string? = nil
    let x = seed ?? Ob.Nil()
    Console.WriteLine(x ?? "default")`, "default")
    @InlineData(`    var s string? = nil
    var seed string? = nil
    s ??= (seed ?? Ob.Nil())
    Console.WriteLine(object.ReferenceEquals(s, nil))`, "True")
    @InlineData(`    var seed object? = nil
    var s object? = nil
    s = seed ?? Ob.Nil()
    Console.WriteLine(object.ReferenceEquals(s, nil))`, "True")
    func Issue5955_PlatformCoalesceFallback_PreservesNil_IntoNullableAndPlatformDestinations(
        body string,
        expected string
    ) {
        using let world = World()
        let output = world.Run(body, NullabilityMode.PlatformTypes)
        Assert.Equal(expected, output.Trim())
    }

    @Theory
    @InlineData(`    var seed string? = nil
    let s string = seed ?? Ob.Nil()
    Console.WriteLine(s)`, "nullable left with platform fallback into non-null local")
    @InlineData(`    let s string = Ob.Nil() ?? Ob.Nil()
    Console.WriteLine(s)`, "platform left with platform fallback into non-null local")
    @InlineData(`    var seed object? = nil
    let o object = seed ?? Ob.Nil()
    Console.WriteLine(o)`, "base nullable left with derived platform fallback into non-null base local")
    func Issue4364_PlatformCoalesceFallback_Throws_AtNonNullBoundary(body string, site string) {
        using let world = World()
        let thrown = Assert.Throws[NullReferenceException](
            func () object? {
                return world.Run(body, NullabilityMode.PlatformTypes)
            }
        )
        Assert.Contains("nullability-oblivious", thrown.Message, StringComparison.Ordinal)
        Assert.Contains("coerced at", thrown.Message, StringComparison.Ordinal)
        Assert.False(string.IsNullOrWhiteSpace(thrown.Message), site)
    }

    @Fact
    func Issue4364_ExplicitNullAssertion_OnPlatformCoalesce_DoesNotWarnRedundant() {
        using let world = World()
        let compiled = world.Compile(`    var seed string? = nil
    let s string = (seed ?? Ob.Value())!!
    Console.WriteLine(s)`, NullabilityMode.PlatformTypes)
        Assert.True(compiled.Success, Describe(compiled))
        Assert.DoesNotContain(compiled.Diagnostics, (d DiagnosticLine) -> d.Id == "GS0536")
    }

    @Theory
    @InlineData("s = seed ?? Ob.Nil()", "s")
    @InlineData("s = (seed ?? Ob.Nil())", "s")
    @InlineData("s = ((seed ?? Ob.Nil()))", "s")
    @InlineData("s = checked(seed ?? Ob.Nil())", "s")
    @InlineData("s = unchecked(seed ?? Ob.Nil())", "s")
    @InlineData("s = ({ let _ = 1\n    seed ?? Ob.Nil() })", "s")
    @InlineData("s = (other = (seed ?? Ob.Nil()))", "s")
    @InlineData("s = (other = (seed ?? Ob.Nil()))", "other")
    @InlineData("s = (if flag { seed ?? Ob.Nil() } else { \"ok\" })", "s")
    @InlineData("s = (if flag { Ob.Nil() } else { \"ok\" })", "s")
    @InlineData("s = (flag ? seed ?? Ob.Nil() : \"ok\")", "s")
    @InlineData("s = (switch flag { case true: seed ?? Ob.Nil() default: \"ok\" })", "s")
    @InlineData("s = (switch flag { case true: Ob.Nil() default: \"ok\" })", "s")
    func Issue5955_PlatformCoalesceAssignment_DoesNotNarrowNullableTarget(assignment string, checkedVar string) {
        using let world = World()
        let compiled = world.Compile(`    let flag = true
    var seed string? = nil
    var s string? = nil
    var other string? = nil
    ` + assignment + `
    Console.WriteLine(` + checkedVar + `.Length)`, NullabilityMode.PlatformTypes)
        Assert.False(compiled.Success, Describe(compiled))
        Assert.Contains(
            compiled.Diagnostics,
            (d DiagnosticLine) -> d.Id == "GS0158" && d.Message.Contains("Length", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData("s = (seed ?? \"ok\")", "2")
    @InlineData("s = (if flag { seed ?? \"ok\" } else { \"a\" })", "2")
    @InlineData("s = (switch flag { case true: seed ?? \"ok\" default: \"a\" })", "2")
    func Issue5955_ParenthesizedNonNullCoalesceAssignment_StillNarrowsNullableTarget(
        assignment string,
        expected string
    ) {
        using let world = World()
        let output = world.Run(`    let flag = true
    var seed string? = nil
    var s string? = nil
    ` + assignment + `
    Console.WriteLine(s.Length)`, NullabilityMode.PlatformTypes)
        Assert.Equal(expected, output.Trim())
    }
}
