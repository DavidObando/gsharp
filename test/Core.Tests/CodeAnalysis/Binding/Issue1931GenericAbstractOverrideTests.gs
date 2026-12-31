// <copyright file="Issue1931GenericAbstractOverrideTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #1931: an abstract (Issue #987 style no-body `open func`) GENERIC
/// method's own type parameter is a distinct (cref:TypeParameterSymbol)
/// instance from the overriding method's own same-named type parameter. Two
/// unrelated code paths compared those signatures without mapping the base
/// method's type parameter onto the override's: `SignaturesMatch` (used to
/// classify the `override` declaration itself) and
/// `StructSymbol.AbstractMethodSatisfiedBy` (used to decide whether a
/// concrete class still has unimplemented abstract members). Both saw the base's
/// `T` and the override's `T` as different types, so a `T?`-typed
/// parameter never compared equal — cascading into GS0185 (override signature
/// mismatch), which in turn left the abstract method looking unoverridden
/// (GS0387 on the class, GS0386 at the construction site). A third, unrelated
/// bug in generic-argument inference meant even a correctly-matched generic
/// method with only a `T?` parameter could never infer `T` from a plain
/// (non-nullable) argument, forcing every call site to spell out `[T]` (GS0151).
/// These tests verify all four clear together for the grid G08
/// `DefaultConstraint` fixture shape (a C# `where T : default`
/// override, which G# has no `where`-clause spelling for and represents as a
/// plain, unconstrained `[T]`).
open class Issue1931GenericAbstractOverrideTests {
    @Fact
    func GenericAbstractMethodOverride_WithNullableTypeParameter_BindsClean() {
        let source = `
open class MaybeShower {
    open func Show[T](value T?) string;
}

class PlainShower() : MaybeShower {
    override func Show[T](value T?) string {
        return "value"
    }
}

let s MaybeShower = PlainShower()
s.Show[string]("x")
`
        SourceNullableKindAssertions.Reject(source, "T", 2)
        let result = Evaluate(source.Replace("[T]", "[T class?]"))
        Assert.Empty(result.Diagnostics)
        Assert.Equal("value", result.Value)
    }

    @Fact
    func GenericAbstractMethodOverride_InfersTypeArgumentFromNonNullableArgument() {
        // Issue #1931: the only parameter is `T?`; a plain `string` argument
        // (not itself `T?`) must still infer `T := string` (GS0151 regression).
        let source = `
open class MaybeShower {
    open func Show[T](value T?) string;
}

class PlainShower() : MaybeShower {
    override func Show[T](value T?) string {
        return "value"
    }
}

let s MaybeShower = PlainShower()
s.Show("x")
`
        SourceNullableKindAssertions.Reject(source, "T", 2)
        let result = Evaluate(source.Replace("[T]", "[T class?]"))
        Assert.Empty(result.Diagnostics)
        Assert.Equal("value", result.Value)
    }

    @Fact
    func GenericAbstractMethodOverride_ConcreteClassConstructsCleanly() {
        // Regression guard for the GS0386/GS0387 cascade: constructing the
        // concrete override must not be rejected as "still abstract".
        let source = `
open class MaybeShower {
    open func Show[T](value T?) string;
}

class PlainShower() : MaybeShower {
    override func Show[T](value T?) string {
        return "value"
    }
}

PlainShower()
`
        SourceNullableKindAssertions.Reject(source, "T", 2)
        let result = Evaluate(source.Replace("[T]", "[T class?]"))
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func GenericAbstractMethodOverride_StillCatchesGenuineMismatch() {
        // A real signature mismatch (different arity) must still be rejected —
        // the fix maps type parameters onto each other, it does not disable the
        // rest of override validation.
        let source = `
open class MaybeShower {
    open func Show[T](value T?) string;
}

class BrokenShower() : MaybeShower {
    override func Show[T, U](value T?) string {
        return "value"
    }
}
`
        let result = Evaluate(source)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0185")
    }

    /// A method without `override` is compared with the same constructed signature: `R(a E)` is `R(a int32)` in a
    /// class that derives from `Outer[int32].B`, and a method with another parameter type is a new overload.
    @Theory
    @InlineData("int32", "GS0182")
    @InlineData("string", nil)
    func MethodOfABaseNestedInAGenericClass_NeedsOverrideForTheConstructedSignature(type string, id string?) {
        let source = "open class Outer[E] { open class B { open func R(a E) { } } }\n" +
            "class D : Outer[int32].B { func R(a ${type}) { } }\nlet d = D()"
        let ids = Evaluate(source).Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id)
        Assert.Equal(if id == nil { "" } else { id }, string.Join(",", ids))
    }

    /// Methods with another number of type parameters are different methods, also when their parameters are the same.
    @Theory
    @InlineData("B", "override func R(a int32) { }", "GS0185")
    @InlineData("B", "func R(a int32) { }", nil)
    @InlineData("Outer[int32].B", "override func R(a int32) { }", "GS0185")
    @InlineData("Outer[int32].B", "func R(a int32) { }", nil)
    @InlineData("Outer[int32].B", "override func R[T, U](a int32) { }", "GS0185")
    @InlineData("Outer[int32].B", "override func R[T](a int32) { }", nil)
    func MethodWithAnotherNumberOfTypeParameters_IsNoOverride(baseClass string, method string, id string?) {
        let source = "open class B { open func R[T](a int32) { } }\n" +
            "open class Outer[E] { open class B { open func R[T](a E) { } } }\n" +
            "class D : ${baseClass} { ${method} }\nlet d = D()"
        let ids = Evaluate(source).Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id)
        Assert.Equal(if id == nil { "" } else { id }, string.Join(",", ids))
    }

    /// `E` is the parameter of `Outer[E]` around `C` in the new method, and `int32` in the method of the base class.
    @Theory
    @InlineData("override func R(a E) { }", "GS0185")
    @InlineData("override func R(a int32) { }", nil)
    @InlineData("func R(a E) { }", nil)
    @InlineData("func R(a int32) { }", "GS0182")
    func MethodNestedInTheClassAroundItsBase_KeepsItsOwnTypeParameter(method string, id string?) {
        let source = "open class Outer[E] { open class A { open func R(a E) { } } " +
            "class C : Outer[int32].A { ${method} } }\nlet c = Outer[string].C()"
        let ids = Evaluate(source).Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id)
        Assert.Equal(if id == nil { "" } else { id }, string.Join(",", ids))
    }

    shared {
        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}
