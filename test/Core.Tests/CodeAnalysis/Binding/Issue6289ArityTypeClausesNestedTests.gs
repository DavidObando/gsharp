// <copyright file="Issue6289ArityTypeClausesNestedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Linq
import Xunit

/// Issues #6289, #6280, #6285, and #6287:
/// - Nested-type lookup filters by arity before hiding across class hierarchies (#6289).
/// - Non-generic nested type clauses report GS0149 instead of GS0113 (#6280).
/// - Type clauses with a reachable generic namesake report GS0148 instead of GS0149 (#6285).
/// - Qualified, imported, and CLR generic struct literals with wrong arity report GS0148
///   (and non-generic ones report GS0643) with full error recovery (#6287).
open class Issue6289ArityTypeClausesNestedTests {
    // ── Issue #6289: arity-filtered nested-type lookup before hiding ────────

    @Fact
    func InheritedGenericNestedTypes_BindAcrossAllPositionsWhenDerivedDeclaresNonGenericNamesake() {
        let source = Declarations + `
class SubItem : Derived.Item[int32] {
    init() {}
}

func F() {
    let a = Derived.Item[int32]()
    let b = Derived.Item()
    var c Derived.Item[int32]? = nil
    var d Derived.Item? = nil
    let m = Derived.Item[int32].Make()
    let p = Derived.Pt[int32]{X: 1}
    let q = Derived.Pt{X: 1}
    let r = Derived.Rev()
    let s = Derived.Rev[int32]()
    var rt Derived.Rev? = nil
    var st Derived.Rev[int32]? = nil
    let rm = Derived.Rev.Make()
    let sm = Derived.Rev[int32].Make()
    let l0 = Leaf.Slot()
    let l1 = Leaf.Slot[int32]()
    let l2 = Leaf.Slot[int32, string]()
    var lt0 Leaf.Slot? = nil
    var lt1 Leaf.Slot[int32]? = nil
    var lt2 Leaf.Slot[int32, string]? = nil
    let g = GenDerived.Item[int32]()
    var gt GenDerived.Item[int32]? = nil
    let gm = GenDerived.Item[int32].Make()
}
`
        let errors = ErrorsOf(source)
        Assert.Empty(errors)
    }

    @Fact
    func UnqualifiedInsideDerived_FiltersInheritedNestedTypesByArity() {
        let source = `package P

open class Base {
    init() {}
    open class Item[T] {
        init() {}
    }
    class Rev {
        init() {}
    }
}

class Derived : Base {
    init() {}
    class Item {
        init() {}
    }
    class Rev[T] {
        init() {}
    }
    func Check() {
        let a = Item[int32]()
        let b = Item()
        var c Item[int32]? = nil
        let r0 = Rev()
        let r1 = Rev[int32]()
        var rt0 Rev? = nil
        var rt1 Rev[int32]? = nil
    }
}
`
        Assert.Empty(ErrorsOf(source))
    }

    @Theory
    @InlineData(
        "let a = Derived.Item[int32, int32]()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Item' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "var x Derived.Item[int32, int32]? = nil",
        "Item",
        "GS0148",
        "Generic function 'Item' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let m = Derived.Item[int32, int32].Make()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Item' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let p = Derived.Pt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Pt' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let a = Derived.Rev[int32, int32]()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Rev' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "var x Derived.Rev[int32, int32]? = nil",
        "Rev",
        "GS0148",
        "Generic function 'Rev' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let m = Derived.Rev[int32, int32].Make()",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Rev' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let l = Leaf.Slot[int32, string, bool]()",
        "[int32, string, bool]",
        "GS0148",
        "Generic function 'Slot' requires 1 type arguments but was given 3."
    )
    @InlineData(
        "let a = PrivDerived.Hidden[int32]()",
        "[int32]",
        "GS0643",
        "'Hidden' is not generic and cannot be used with type arguments."
    )
    @InlineData("var x PrivDerived.Hidden[int32]? = nil", "Hidden", "GS0149", "Type 'Hidden' is not generic.")
    func InheritedNestedTypeWrongArityAndPrivacy_ReportExpectedDiagnostic(
        statement string,
        span string,
        id string,
        message string
    ) {
        AssertSingleError(statement, id, span, message)
    }

    @Fact
    func ImportedClrInheritedNestedTypes_FilterByArityBeforeHiding() {
        let librarySource = `namespace Issue6289Lib
{
    public class BaseClr
    {
        public class Item<T>
        {
            public static int Make() => 1;
        }
        public class Rev
        {
            public static int Make() => 2;
        }
        public struct Pt<T>
        {
            public T X;
        }
        private class Secret<T> { }
    }

    public class DerivedClr : BaseClr
    {
        public class Item
        {
            public static int Make() => 3;
        }
        public class Rev<T>
        {
            public static int Make() => 4;
        }
        public struct Pt
        {
            public int X;
        }
        public class Secret
        {
            public static int Make() => 5;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let validSource = `package App
import Issue6289Lib

func F() {
    let a = DerivedClr.Item[int32]()
    let b = DerivedClr.Item()
    var c DerivedClr.Item[int32]? = nil
    var d DerivedClr.Item? = nil
    let m = DerivedClr.Item[int32].Make()
    let r0 = DerivedClr.Rev()
    let r1 = DerivedClr.Rev[int32]()
    var rt0 DerivedClr.Rev? = nil
    var rt1 DerivedClr.Rev[int32]? = nil
    let p0 = DerivedClr.Pt{X: 1}
    let p1 = DerivedClr.Pt[int32]{X: 1}
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let wrongAritySource = `package App
import Issue6289Lib

func F() {
    let a = DerivedClr.Item[int32, int32]()
    var b DerivedClr.Item[int32, int32]? = nil
    let m = DerivedClr.Item[int32, int32].Make()
    let p = DerivedClr.Pt[int32, int32]{X: 1}
    let s = DerivedClr.Secret[int32]()
    let sm = DerivedClr.Secret[int32].Make()
}
`
        let errors = ErrorsOfWithResolver(wrongAritySource, resolver)
        Assert.Equal(6, errors.Length)
        Assert.Equal("GS0148", errors[0].Id)
        Assert.Equal("Generic function 'Item' requires 1 type arguments but was given 2.", errors[0].Message)
        Assert.Equal("GS0148", errors[1].Id)
        Assert.Equal("Generic function 'Item' requires 1 type arguments but was given 2.", errors[1].Message)
        Assert.Equal("GS0148", errors[2].Id)
        Assert.Equal("Generic function 'Item' requires 1 type arguments but was given 2.", errors[2].Message)
        Assert.Equal("GS0148", errors[3].Id)
        Assert.Equal("Generic function 'Pt' requires 1 type arguments but was given 2.", errors[3].Message)
        Assert.Equal("GS0643", errors[4].Id)
        Assert.Equal("'Secret' is not generic and cannot be used with type arguments.", errors[4].Message)
        Assert.Equal("GS0149", errors[5].Id)
        Assert.Equal("Type 'Secret' is not generic.", errors[5].Message)
    }

    @Theory
    @InlineData("var x HiddenDerived.Item[int32, int32]? = nil", "Item", "GS0149", "Type 'Item' is not generic.")
    @InlineData(
        "let a = HiddenDerived.Item[int32, int32]()",
        "[int32, int32]",
        "GS0643",
        "'Item' is not generic and cannot be used with type arguments."
    )
    @InlineData("let m = HiddenDerived.Item[int32, int32].Make()", "Item", "GS0149", "Type 'Item' is not generic.")
    @InlineData(
        "let p = HiddenDerived.Pt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0643",
        "'Pt' is not generic and cannot be used with type arguments."
    )
    func PrivateMidNestedGeneric_HidesPublicRootGenericInWrongArityDiagnostics(
        statement string,
        span string,
        id string,
        message string
    ) {
        AssertSingleError(statement, id, span, message)
    }

    @Fact
    func ImportedClrProtectedNestedTypes_EnforceFamilyAndAssemblyAccessibility() {
        let librarySource = `[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendApp")]

namespace Issue6289AccessLib
{
    public class BaseAcc
    {
        protected class Secret<T>
        {
            public Secret() { }
            public static int Make() => 1;
        }
        protected internal class ProtInt<T>
        {
            public ProtInt() { }
            public static int Make() => 2;
        }
        private protected class PrivProt<T>
        {
            public PrivProt() { }
            public static int Make() => 3;
        }
    }

    public class DerivedAcc : BaseAcc
    {
        public class Secret
        {
            public Secret() { }
            public static int Make() => 10;
        }
        public class ProtInt
        {
            public ProtInt() { }
            public static int Make() => 20;
        }
        public class PrivProt
        {
            public PrivProt() { }
            public static int Make() => 30;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let unrelatedSource = `package App
import Issue6289AccessLib

func Unrelated() {
    let a = DerivedAcc.Secret[int32]()
    var b DerivedAcc.Secret[int32]? = nil
    let c = DerivedAcc.Secret[int32].Make()
    let d = DerivedAcc.ProtInt[int32]()
    let e = DerivedAcc.PrivProt[int32]()
}
`
        let unrelatedErrors = ErrorsOfWithResolver(unrelatedSource, resolver)
        Assert.Equal(5, unrelatedErrors.Length)
        Assert.Equal("GS0643", unrelatedErrors[0].Id)
        Assert.Equal("GS0149", unrelatedErrors[1].Id)
        Assert.Equal("GS0149", unrelatedErrors[2].Id)
        Assert.Equal("GS0643", unrelatedErrors[3].Id)
        Assert.Equal("GS0643", unrelatedErrors[4].Id)

        let directProtectedErrors = ErrorsOfWithResolver(`package App
import Issue6289AccessLib

func UnrelatedDirect() {
    let a = BaseAcc.Secret[int32]()
    var b BaseAcc.Secret[int32]? = nil
}
`, resolver)
        Assert.Equal(2, directProtectedErrors.Length)

        let derivedValidSource = `package App
import Issue6289AccessLib

class SubAcc : DerivedAcc {
    func Allowed() {
        let a = DerivedAcc.Secret[int32]()
        var b DerivedAcc.Secret[int32]? = a
        let c = DerivedAcc.Secret[int32].Make()
        let d = DerivedAcc.ProtInt[int32]()
        var e DerivedAcc.ProtInt[int32]? = d
        let f = DerivedAcc.ProtInt[int32].Make()
        let g = BaseAcc.Secret[int32]()
        var h BaseAcc.Secret[int32]? = g
    }
}
`
        Assert.Empty(ErrorsOfWithResolver(derivedValidSource, resolver))

        let derivedPrivProtSource = `package App
import Issue6289AccessLib

class SubAcc : DerivedAcc {
    func RejectPrivateProtected() {
        let a = DerivedAcc.PrivProt[int32]()
        var b DerivedAcc.PrivProt[int32]? = nil
    }
}
`
        let privProtErrors = ErrorsOfWithResolver(derivedPrivProtSource, resolver)
        Assert.Equal(2, privProtErrors.Length)
        Assert.Equal("GS0643", privProtErrors[0].Id)
        Assert.Equal("GS0149", privProtErrors[1].Id)

        // Friend assembly: protected-internal is visible without derivation, while private-protected
        // requires both family and assembly access.
        using let friendResolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        friendResolver.CurrentAssemblyName = "FriendApp"
        let friendValidSource = `package FriendApp
import Issue6289AccessLib

func UnrelatedFriend() {
    let a = DerivedAcc.ProtInt[int32]()
    var b DerivedAcc.ProtInt[int32]? = a
    let c = DerivedAcc.ProtInt[int32].Make()
}

class SubFriend : DerivedAcc {
    func DerivedFriend() {
        let a = DerivedAcc.PrivProt[int32]()
        var b DerivedAcc.PrivProt[int32]? = a
        let c = DerivedAcc.PrivProt[int32].Make()
    }
}
`
        Assert.Empty(ErrorsOfWithResolver(friendValidSource, friendResolver))

        let friendUnrelatedPrivProt = `package FriendApp
import Issue6289AccessLib

func UnrelatedFriendReject() {
    let a = DerivedAcc.Secret[int32]()
    let b = DerivedAcc.PrivProt[int32]()
    var c DerivedAcc.PrivProt[int32]? = nil
}
`
        let friendErrors = ErrorsOfWithResolver(friendUnrelatedPrivProt, friendResolver)
        Assert.Equal(3, friendErrors.Length)
        Assert.Equal("GS0643", friendErrors[0].Id)
        Assert.Equal("GS0643", friendErrors[1].Id)
        Assert.Equal("GS0149", friendErrors[2].Id)
    }

    @Fact
    func ImportedClrGenericBaseNestedTypes_ResolveAndCloseWithEffectiveBaseArguments() {
        let librarySource = `namespace Issue6289GenBaseLib
{
    public class GenBase<T>
    {
        public class Item<U>
        {
            public T Outer;
            public U Inner;
            public Item(T outer, U inner) { Outer = outer; Inner = inner; }
            public static int Make() => 1;
        }
        public struct Pt<U>
        {
            public T Outer;
            public U Inner;
        }
        public class Plain
        {
            public T Outer;
            public Plain(T outer) { Outer = outer; }
            public static int Make() => 2;
        }
    }

    public class ConcreteDerived : GenBase<string>
    {
        public class Item
        {
            public Item() { }
        }
        public struct Pt
        {
            public int X;
        }
    }

    public class OpenDerived<A> : GenBase<A>
    {
        public class Item
        {
            public Item() { }
        }
        public struct Pt
        {
            public int X;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let validSource = `package App
import Issue6289GenBaseLib

class MyTag {
    init() {}
}

func F() {
    let a = ConcreteDerived.Item[int32]("hi", 42)
    let aOuter string = a.Outer
    let aInner int32 = a.Inner
    var b ConcreteDerived.Item[int32]? = a
    let m = ConcreteDerived.Item[int32].Make()
    let p = ConcreteDerived.Pt[int32]{Outer: "hi", Inner: 7}
    let pOuter string = p.Outer
    let pInner int32 = p.Inner
    let pl = ConcreteDerived.Plain("hi")
    let plOuter string = pl.Outer
    var plt ConcreteDerived.Plain? = pl
    let pm = ConcreteDerived.Plain.Make()

    let sa = OpenDerived[MyTag].Item[int32](MyTag(), 5)
    let saOuter MyTag = sa.Outer
    let saInner int32 = sa.Inner
    var sb OpenDerived[MyTag].Item[int32]? = sa
    let sm = OpenDerived[MyTag].Item[int32].Make()
    let sp = OpenDerived[MyTag].Pt[int32]{Outer: MyTag(), Inner: 9}
    let spOuter MyTag = sp.Outer
    let spInner int32 = sp.Inner
    let spl = OpenDerived[MyTag].Plain(MyTag())
    let splOuter MyTag = spl.Outer
    var splt OpenDerived[MyTag].Plain? = spl
    let spm = OpenDerived[MyTag].Plain.Make()
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let wrongAritySource = `package App
import Issue6289GenBaseLib

func F() {
    let a = ConcreteDerived.Item[int32, int32]()
    var b ConcreteDerived.Item[int32, int32]? = nil
    let c = ConcreteDerived.Item[int32, int32].Make()
    let d = ConcreteDerived.Pt[int32, int32]{X: 1}
}
`
        let errors = ErrorsOfWithResolver(wrongAritySource, resolver)
        Assert.Equal(4, errors.Length)
        Assert.All(
            errors,
            (e Diagnostic) -> {
                Assert.Equal("GS0148", e.Id)
                Assert.Contains("requires 1 type arguments but was given 2", e.Message, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func PerSegmentClrNestedWrongArity_ReportsGS0148AndDiagnosesUnresolvedArguments() {
        let librarySource = `namespace Issue6289PerSegLib
{
    public class OuterLib<U>
    {
        public struct NestedPt<T>
        {
            public T X;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let wrongCountSource = `package App
import Issue6289PerSegLib

func F(x OuterLib[int32].NestedPt[int32, int32]) {}
`
        let singleError = Assert.Single(ErrorsOfWithResolver(wrongCountSource, resolver))
        Assert.Equal("GS0148", singleError.Id)
        Assert.Equal(
            "NestedPt",
            wrongCountSource.Substring(singleError.Location.Span.Start, singleError.Location.Span.Length)
        )
        Assert.Equal("Generic function 'NestedPt' requires 1 type arguments but was given 2.", singleError.Message)

        let unresolvedSource = `package App
import Issue6289PerSegLib

func F(x OuterLib[int32].NestedPt[Nope, MissingB]) {}
`
        let unresolvedErrors = ErrorsOfWithResolver(unresolvedSource, resolver)
        Assert.Equal(3, unresolvedErrors.Length)
        let missingErrors = unresolvedErrors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(2, missingErrors.Length)
        Assert.Equal(
            "Nope",
            unresolvedSource.Substring(missingErrors[0].Location.Span.Start, missingErrors[0].Location.Span.Length)
        )
        Assert.Equal(
            "MissingB",
            unresolvedSource.Substring(missingErrors[1].Location.Span.Start, missingErrors[1].Location.Span.Length)
        )
        let arityError = Assert.Single(unresolvedErrors, (d Diagnostic) -> d.Id == "GS0148")
        Assert.Equal(
            "NestedPt",
            unresolvedSource.Substring(arityError.Location.Span.Start, arityError.Location.Span.Length)
        )
    }

    @Fact
    func SourceDerivedFromImportedClrBase_FiltersInheritedClrNestedTypesByArityBeforeHiding() {
        let librarySource = `namespace Issue6289MixedBaseLib
{
    public class BaseLib
    {
        public class Item<T>
        {
            public Item() { }
            public static int Make() => 1;
        }
        public struct Pt<T>
        {
            public T X;
        }
        public class Rev
        {
            public Rev() { }
            public static int Make() => 2;
        }
        protected class Secret<T>
        {
            public Secret() { }
            public static int Make() => 3;
        }
    }

    public class GenBaseLib<U>
    {
        public class Item<T>
        {
            public U Outer;
            public T Inner;
            public Item(U outer, T inner) { Outer = outer; Inner = inner; }
            public static int Make() => 4;
        }
        public struct Pt<T>
        {
            public U Outer;
            public T Inner;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let header = `package App
import Issue6289MixedBaseLib

class MyTag {
    init() {}
}

open class SourceDerived : BaseLib {
    class Item {
        init() {}
        shared {
            func Make() int32 -> 10
        }
    }
    struct Pt {
        var X int32
    }
    class Rev[T] {
        init() {}
        shared {
            func Make() int32 -> 20
        }
    }
    class Secret {
        init() {}
        shared {
            func Make() int32 -> 30
        }
    }
}

class SourceGenDerived : GenBaseLib[MyTag] {
    class Item {
        init() {}
    }
    struct Pt {
        var X int32
    }
}
`
        let validSource = header + `
class SubOfSourceDerived : SourceDerived {
    func DerivedAccess() {
        let s = SourceDerived.Secret[int32]()
        var st SourceDerived.Secret[int32]? = s
        let sm = SourceDerived.Secret[int32].Make()
    }
}

func F() {
    let a = SourceDerived.Item[int32]()
    var at SourceDerived.Item[int32]? = a
    let am = SourceDerived.Item[int32].Make()
    let b = SourceDerived.Item()
    let p = SourceDerived.Pt[int32]{X: 1}
    let pVal int32 = p.X
    let r = SourceDerived.Rev()
    var rt SourceDerived.Rev? = r
    let rm = SourceDerived.Rev.Make()

    let ga = SourceGenDerived.Item[int32](MyTag(), 5)
    let gOuter MyTag = ga.Outer
    let gInner int32 = ga.Inner
    var gt SourceGenDerived.Item[int32]? = ga
    let gm = SourceGenDerived.Item[int32].Make()
    let gp = SourceGenDerived.Pt[int32]{Outer: MyTag(), Inner: 9}
    let gpOuter MyTag = gp.Outer
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let rejectedSource = header + `
func RejectUnrelatedAndWrongArity() {
    let s1 = SourceDerived.Secret[int32]()
    var s2 SourceDerived.Secret[int32]? = nil
    let s3 = SourceDerived.Secret[int32].Make()
    let w1 = SourceDerived.Item[int32, int32]()
    var w2 SourceDerived.Item[int32, int32]? = nil
    let w3 = SourceDerived.Item[int32, int32].Make()
    let w4 = SourceDerived.Pt[int32, int32]{X: 1}
}
`
        let errors = ErrorsOfWithResolver(rejectedSource, resolver)
        Assert.Equal(7, errors.Length)
        Assert.Equal("GS0643", errors[0].Id)
        Assert.Equal("GS0149", errors[1].Id)
        Assert.Equal("GS0149", errors[2].Id)
        Assert.Equal("GS0148", errors[3].Id)
        Assert.Contains("requires 1 type arguments but was given 2", errors[3].Message, StringComparison.Ordinal)
        Assert.Equal("GS0148", errors[4].Id)
        Assert.Contains("requires 1 type arguments but was given 2", errors[4].Message, StringComparison.Ordinal)
        Assert.Equal("GS0148", errors[5].Id)
        Assert.Contains("requires 1 type arguments but was given 2", errors[5].Message, StringComparison.Ordinal)
        Assert.Equal("GS0148", errors[6].Id)
        Assert.Contains("requires 1 type arguments but was given 2", errors[6].Message, StringComparison.Ordinal)
    }

    @Fact
    func NestedGenericInterfaceStructLiteralWithMatchingArity_ReportsInvalidLiteralTargetNotArityError() {
        let singleArityError = Assert.Single(
            ErrorsOf(Declarations + "\nfunc F() {\n    let a = Host.IGen[int32]{}\n}\n")
        )
        Assert.Equal("GS0157", singleArityError.Id)

        let multiArityError = Assert.Single(
            ErrorsOf(Declarations + "\nfunc F() {\n    let a = Host.IMulti[int32]{}\n}\n")
        )
        Assert.Equal("GS0157", multiArityError.Id)

        let wrongArityError = Assert.Single(
            ErrorsOf(Declarations + "\nfunc F() {\n    let a = Host.IMulti[int32, int32, int32]{}\n}\n")
        )
        Assert.Equal("GS0148", wrongArityError.Id)
        Assert.Equal("Generic function 'IMulti' requires 1 type arguments but was given 3.", wrongArityError.Message)
    }

    @Fact
    func PublicReferenceResolverTryResolveNestedType_PreservesNonPublicDirectLookupContract() {
        let librarySource = `namespace Issue6289PublicApiLib
{
    public class Container
    {
        private class PrivateInner { }
        protected class ProtectedInner { }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        Assert.True(resolver.TryResolveType("Issue6289PublicApiLib.Container", out var containerType))
        Assert.True(resolver.TryResolveNestedType(containerType, "PrivateInner", out var privateInner))
        Assert.Equal("PrivateInner", privateInner.Name)
        Assert.True(resolver.TryResolveNestedType(containerType, "ProtectedInner", out var protectedInner))
        Assert.Equal("ProtectedInner", protectedInner.Name)
    }

    @Fact
    func PrivateSourceMid_BlocksInheritedClrGenericAcrossAllPositions() {
        let librarySource = `namespace Issue6289BlockedClrLib
{
    public class ClrRoot
    {
        public class Item<T>
        {
            public Item() { }
            public static int Make() => 1;
        }
        public struct Pt<T>
        {
            public T X;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import Issue6289BlockedClrLib

open class Mid : ClrRoot {
    private class Item[T] {
        init() {}
    }
    private struct Pt[T] {
        var X T
    }
}

class Leaf : Mid {
    class Item {
        init() {}
        shared {
            func Make() int32 -> 2
        }
    }
    struct Pt {
        var X int32
    }
}

func F() {
    var t Leaf.Item[int32]? = nil
    let c = Leaf.Item[int32]()
    let m = Leaf.Item[int32].Make()
    let p = Leaf.Pt[int32]{X: 1}
    var t2 Leaf.Item[int32, int32]? = nil
    let c2 = Leaf.Item[int32, int32]()
}
`
        let errors = ErrorsOfWithResolver(source, resolver)
        Assert.Equal(6, errors.Length)
        Assert.Equal("GS0149", errors[0].Id)
        Assert.Equal("GS0643", errors[1].Id)
        Assert.Equal("GS0149", errors[2].Id)
        Assert.Equal("GS0643", errors[3].Id)
        Assert.Equal("GS0149", errors[4].Id)
        Assert.Equal("GS0643", errors[5].Id)
    }

    @Fact
    func NearerSourceStaticMethod_WinsOverInheritedClrNestedConstructor() {
        let librarySource = `namespace Issue6289StaticMethodLib
{
    public class ClrRoot
    {
        public class Item
        {
            public Item() { }
        }
        public class Item<T>
        {
            public Item() { }
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let validSource = `package App
import Issue6289StaticMethodLib

class Derived : ClrRoot {
    shared {
        func Item() int32 -> 42
    }
}

func F() {
    let n int32 = Derived.Item()
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let badArgsSource = `package App
import Issue6289StaticMethodLib

class Derived : ClrRoot {
    shared {
        func Item() int32 -> 42
    }
}

func F() {
    let n = Derived.Item[int32]()
}
`
        let err = Assert.Single(ErrorsOfWithResolver(badArgsSource, resolver))
        Assert.Equal("GS0643", err.Id)
    }

    @Fact
    func InheritedClrNonGenericStruct_WinsOverSourceGenericStructForUnannotatedLiteral() {
        let librarySource = `namespace Issue6289StructArity0Lib
{
    public class ClrRoot
    {
        public struct Pt
        {
            public int X;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import Issue6289StructArity0Lib

class Derived : ClrRoot {
    struct Pt[T] {
        var Y T
    }
}

func F() {
    let p = Derived.Pt{X: 1}
    let x int32 = p.X
    let g = Derived.Pt[string]{Y: "ok"}
    let y string = g.Y
}
`
        Assert.Empty(ErrorsOfWithResolver(source, resolver))
    }

    @Fact
    func InheritedClrNullableGenericBaseArguments_PreserveNullabilityAcrossAllPositions() {
        let librarySource = `#nullable enable
namespace Issue6289NullBaseLib
{
    public class NullBase<T>
    {
        public class Item<U>
        {
            public T Value;
            public Item(T value) { Value = value; }
            public static T DefaultValue() => default!;
        }
        public struct Pt<U>
        {
            public T Value;
        }
        public class Plain
        {
            public T Value;
            public Plain(T value) { Value = value; }
            public static T DefaultValue() => default!;
        }
    }

    public class NullDerived : NullBase<string?> { }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let validSource = `package App
import Issue6289NullBaseLib

func CheckValid(a NullDerived.Item[int32], b NullDerived.Plain) {
    let ok1 string? = NullDerived.Item[int32](nil).Value
    let ok2 string? = Issue6289NullBaseLib.NullDerived.Item[int32](nil).Value
    let ok3 string? = a.Value
    let ok4 string? = b.Value
    let ok5 string? = NullDerived.Item[int32].DefaultValue()
    let ok6 string? = Issue6289NullBaseLib.NullDerived.Item[int32].DefaultValue()
    let ok7 string? = NullDerived.Plain.DefaultValue()
    let ok8 string? = NullDerived.Pt[int32]{Value: nil}.Value
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let invalidSource = `package App
import Issue6289NullBaseLib

func CheckInvalid(a NullDerived.Item[int32], b NullDerived.Plain) {
    let s1 string = NullDerived.Item[int32](nil).Value
    let s2 string = Issue6289NullBaseLib.NullDerived.Item[int32](nil).Value
    let s3 string = a.Value
    let s4 string = b.Value
    let s5 string = NullDerived.Item[int32].DefaultValue()
    let s6 string = Issue6289NullBaseLib.NullDerived.Item[int32].DefaultValue()
    let s7 string = NullDerived.Plain.DefaultValue()
    let s8 string = NullDerived.Pt[int32]{Value: nil}.Value
}
`
        let errors = ErrorsOfWithResolver(invalidSource, resolver)
        Assert.Equal(8, errors.Length)
        Assert.All(errors, (e Diagnostic) -> Assert.Equal("GS0155", e.Id))
    }

    @Fact
    func SharedReferenceResolverNestedVisibility_UsesCompilationConsumerAssemblyName() {
        let librarySource = `[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendComp")]

namespace Issue6289SharedResolverLib
{
    public class BaseVis
    {
        internal class InternalItem<T>
        {
            public InternalItem() { }
        }
        protected internal class ProtIntItem<T>
        {
            public ProtIntItem() { }
        }
        private protected class PrivProtItem<T>
        {
            public PrivProtItem() { }
        }
    }

    public class DerivedVis : BaseVis
    {
        public class InternalItem { public InternalItem() { } }
        public class ProtIntItem { public ProtIntItem() { } }
        public class PrivProtItem { public PrivProtItem() { } }
    }
}
`
        using let library = CSharpFixture(librarySource)
        let probeSource = `package App
import Issue6289SharedResolverLib

class SubVis : DerivedVis {
    func Check() {
        let a = DerivedVis.InternalItem[int32]()
        let b = DerivedVis.ProtIntItem[int32]()
        let c = DerivedVis.PrivProtItem[int32]()
        var ta DerivedVis.InternalItem[int32]? = a
        var tb DerivedVis.ProtIntItem[int32]? = b
        var tc DerivedVis.PrivProtItem[int32]? = c
    }
}
`
        // Resolver defaults to FriendComp, but compilation is StrangerComp -> must NOT inherit friend access.
        using let friendNamedResolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        friendNamedResolver.CurrentAssemblyName = "FriendComp"
        let strangerErrors = ErrorsOfWithResolver(probeSource, friendNamedResolver, assemblyName: "StrangerComp")
        Assert.Equal(4, strangerErrors.Length)
        Assert.Equal("GS0643", strangerErrors[0].Id)
        Assert.Equal("GS0643", strangerErrors[1].Id)
        Assert.Equal("GS0149", strangerErrors[2].Id)
        Assert.Equal("GS0149", strangerErrors[3].Id)

        // Resolver defaults to StrangerComp, but compilation is FriendComp -> MUST get friend access.
        using let strangerNamedResolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        strangerNamedResolver.CurrentAssemblyName = "StrangerComp"
        Assert.Empty(ErrorsOfWithResolver(probeSource, strangerNamedResolver, assemblyName: "FriendComp"))
    }

    @Fact
    func MultiSegmentInheritedClrNullableBase_PreservesNullabilityAcrossTypeClauseCallLiteralAndStatic() {
        let librarySource = `#nullable enable
namespace Issue6289DeepNullLib
{
    public class NullBase<T>
    {
        public class Mid
        {
            public class Leaf
            {
                public T Value;
                public Leaf(T value) { Value = value; }
                public static T DefaultValue() => default!;
            }
            public struct LeafPt
            {
                public T Value;
            }
        }
    }

    public class NullDerived : NullBase<string?> { }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let validSource = `package App
import Issue6289DeepNullLib

func CheckValid(x NullDerived.Mid.Leaf, y Issue6289DeepNullLib.NullDerived.Mid.Leaf) {
    let ok1 string? = x.Value
    let ok2 string? = y.Value
    let ok3 string? = NullDerived.Mid.Leaf(nil).Value
    let ok4 string? = Issue6289DeepNullLib.NullDerived.Mid.Leaf(nil).Value
    let ok5 string? = NullDerived.Mid.Leaf.DefaultValue()
    let ok6 string? = Issue6289DeepNullLib.NullDerived.Mid.Leaf.DefaultValue()
    let ok7 string? = NullDerived.Mid.LeafPt{Value: nil}.Value
    let ok8 string? = Issue6289DeepNullLib.NullDerived.Mid.LeafPt{Value: nil}.Value
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let invalidSource = `package App
import Issue6289DeepNullLib

func CheckInvalid(x NullDerived.Mid.Leaf, y Issue6289DeepNullLib.NullDerived.Mid.Leaf) {
    let s1 string = x.Value
    let s2 string = y.Value
    let s3 string = NullDerived.Mid.Leaf(nil).Value
    let s4 string = Issue6289DeepNullLib.NullDerived.Mid.Leaf(nil).Value
    let s5 string = NullDerived.Mid.Leaf.DefaultValue()
    let s6 string = Issue6289DeepNullLib.NullDerived.Mid.Leaf.DefaultValue()
    let s7 string = NullDerived.Mid.LeafPt{Value: nil}.Value
    let s8 string = Issue6289DeepNullLib.NullDerived.Mid.LeafPt{Value: nil}.Value
}
`
        let errors = ErrorsOfWithResolver(invalidSource, resolver)
        Assert.Equal(8, errors.Length)
        Assert.All(errors, (e Diagnostic) -> Assert.Equal("GS0155", e.Id))
    }

    @Fact
    func NearerClrStaticMethod_WinsOverInheritedClrNestedConstructorDirectlyAndThroughSourceDerived() {
        let librarySource = `namespace Issue6289ClrStaticLib
{
    public class ClrRoot
    {
        public class Item
        {
            public Item() { }
        }
        public class Item<T>
        {
            public Item() { }
        }
    }

    public class ClrMid : ClrRoot
    {
        public static int Item() => 42;
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let validSource = `package App
import Issue6289ClrStaticLib

class SourceSub : ClrMid {}

func F() {
    let a int32 = ClrMid.Item()
    let b int32 = Issue6289ClrStaticLib.ClrMid.Item()
    let c int32 = SourceSub.Item()
    var t1 ClrMid.Item? = nil
    var t2 ClrMid.Item[int32]? = nil
    var t3 SourceSub.Item? = nil
    var t4 SourceSub.Item[int32]? = nil
}
`
        Assert.Empty(ErrorsOfWithResolver(validSource, resolver))

        let badArgsSource = `package App
import Issue6289ClrStaticLib

class SourceSub : ClrMid {}

func F() {
    let a = ClrMid.Item[int32]()
    let b = Issue6289ClrStaticLib.ClrMid.Item[int32]()
    let c = SourceSub.Item[int32]()
}
`
        let errors = ErrorsOfWithResolver(badArgsSource, resolver)
        Assert.Equal(3, errors.Length)
        Assert.All(errors, (e Diagnostic) -> Assert.Equal("GS0643", e.Id))
    }

    @Fact
    func SourceClassDerivingFromClrBaseWithoutSourceNamesake_DiagnosesWrongArityAndUnresolvedArgsInTypeClause() {
        let librarySource = `namespace Issue6289NoNamesakeLib
{
    public class BaseLib
    {
        public class Item<T> { }
        public class Plain { }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})

        let wrongAritySource = `package App
import Issue6289NoNamesakeLib

class D : BaseLib {}

func F(x D.Item[int32, int32]) {}
`
        let err = Assert.Single(ErrorsOfWithResolver(wrongAritySource, resolver))
        Assert.Equal("GS0148", err.Id)
        Assert.Equal("Item", wrongAritySource.Substring(err.Location.Span.Start, err.Location.Span.Length))
        Assert.Equal("Generic function 'Item' requires 1 type arguments but was given 2.", err.Message)

        let unresolvedSource = `package App
import Issue6289NoNamesakeLib

class D : BaseLib {}

func F(x D.Item[Nope, MissingB]) {}
`
        let unresolvedErrors = ErrorsOfWithResolver(unresolvedSource, resolver)
        Assert.Equal(3, unresolvedErrors.Length)
        let missing = unresolvedErrors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(2, missing.Length)
        Assert.Equal(
            "Nope",
            unresolvedSource.Substring(missing[0].Location.Span.Start, missing[0].Location.Span.Length)
        )
        Assert.Equal(
            "MissingB",
            unresolvedSource.Substring(missing[1].Location.Span.Start, missing[1].Location.Span.Length)
        )
        let arityErr = Assert.Single(unresolvedErrors, (d Diagnostic) -> d.Id == "GS0148")
        Assert.Equal("Item", unresolvedSource.Substring(arityErr.Location.Span.Start, arityErr.Location.Span.Length))

        let nonGenericSource = `package App
import Issue6289NoNamesakeLib

class D : BaseLib {}

func F(x D.Plain[int32]) {}
`
        let nonGenErr = Assert.Single(ErrorsOfWithResolver(nonGenericSource, resolver))
        Assert.Equal("GS0149", nonGenErr.Id)
        Assert.Equal("Plain", nonGenericSource.Substring(nonGenErr.Location.Span.Start, nonGenErr.Location.Span.Length))
    }

    @Fact
    func PrivateMidNonGeneric_DoesNotBlockInheritedPublicGenericFallback() {
        let source = `package P

open class PtRoot {
    init() {}
    struct Pt[T] {
        var X T
    }
}

open class PtMid : PtRoot {
    init() {}
    private struct Pt {
        var X int32
    }
}

class PtLeaf : PtMid {
    init() {}
}

func Valid() {
    let ok = PtLeaf.Pt[int32]{X: 1}
}
`
        Assert.Empty(ErrorsOf(source))

        let wrongArity = `package P

open class PtRoot {
    init() {}
    struct Pt[T] {
        var X T
    }
}

open class PtMid : PtRoot {
    init() {}
    private struct Pt {
        var X int32
    }
}

class PtLeaf : PtMid {
    init() {}
}

func F() {
    let p = PtLeaf.Pt[int32, int32]{X: 1}
    var t PtLeaf.Pt[int32, int32]? = nil
}
`
        let errors = ErrorsOf(wrongArity)
        Assert.Equal(2, errors.Length)
        Assert.All(
            errors,
            (e Diagnostic) -> {
                Assert.Equal("GS0148", e.Id)
                Assert.Equal("Generic function 'Pt' requires 1 type arguments but was given 2.", e.Message)
            }
        )
    }

    @Fact
    func MixedSourceGenericAndClrNonGenericStaticReceiver_ReportsGS0148WithSourceGenericArity() {
        let librarySource = `namespace Issue6289MixedRevLib
{
    public class BaseLib
    {
        public class Rev
        {
            public static int Make() => 1;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import Issue6289MixedRevLib

class SourceDerived : BaseLib {
    class Rev[T] {
        shared {
            func Make() int32 -> 2
        }
    }
}

func F() {
    let x = SourceDerived.Rev[int32, int32].Make()
}
`
        let err = Assert.Single(ErrorsOfWithResolver(source, resolver))
        Assert.Equal("GS0148", err.Id)
        Assert.Equal("Generic function 'Rev' requires 1 type arguments but was given 2.", err.Message)
    }

    @Fact
    func PerSegmentClrMismatch_RecoversTrailingSegmentTypeArguments() {
        let librarySource = `namespace Issue6289TrailLib
{
    public class Outer<T>
    {
        public class Plain
        {
            public class Tail<U> { }
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import Issue6289TrailLib

func F(x Outer[int32].Plain[Nope].Tail[MissingB]) {}
`
        let errors = ErrorsOfWithResolver(source, resolver)
        Assert.Equal(3, errors.Length)
        let missing = errors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(2, missing.Length)
        Assert.Equal("Nope", source.Substring(missing[0].Location.Span.Start, missing[0].Location.Span.Length))
        Assert.Equal("MissingB", source.Substring(missing[1].Location.Span.Start, missing[1].Location.Span.Length))
        let notGen = Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0149")
        Assert.Equal("Plain", source.Substring(notGen.Location.Span.Start, notGen.Location.Span.Length))
    }

    @Fact
    func NearestGenericAncestor_WinsForUnannotatedStructLiteralInference() {
        let source = `package P

open class PtRoot {
    init() {}
    struct Pt[T] {
        var X T
    }
}

open class PtMid : PtRoot {
    init() {}
    private struct Pt {
        var Z int32
    }
    struct Pt[T, U] {
        var X T
        var Y U
    }
}

class PtLeaf : PtMid {
    init() {}
}

func F() {
    let p = PtLeaf.Pt{X: 1, Y: "s"}
    let x int32 = p.X
    let y string = p.Y
    let r = PtLeaf.Pt[int32]{X: 2}
    let rx int32 = r.X
}
`
        Assert.Empty(ErrorsOf(source))
    }

    // ── Issue #6280: non-generic nested type clauses report GS0149 ─────────

    @Theory
    @InlineData("func G(a Outer[int32].Nested[int32]) {}", "Nested")
    @InlineData("func G(b Host.Inner[int32]) {}", "Inner")
    @InlineData("func G(c Host.Kind[int32]) {}", "Kind")
    @InlineData("func G(s Host.InnerStruct[int32]) {}", "InnerStruct")
    @InlineData("func G(i Host.IInner[int32]) {}", "IInner")
    @InlineData("func G(d TopDel[int32]) {}", "TopDel")
    @InlineData("type AliasBad = Host.Inner[int32]", "Inner")
    @InlineData("class BadBase : Host.Inner[int32] { init() {} }", "Inner")
    @InlineData("func Constrained[T Host.Inner[int32]]() {}", "Inner")
    @InlineData("func G() { let t = typeof(Host.Inner[int32]) }", "Inner")
    @InlineData("func G() { let d = default(Host.Inner[int32]) }", "Inner")
    @InlineData("func G(x object) { let c = cast[Host.Inner[int32]](x) }", "Inner")
    func NonGenericNestedTypeClauses_ReportGS0149(declaration string, name string) {
        AssertSingleErrorInDeclaration(declaration, "GS0149", name, "Type '" + name + "' is not generic.")
    }

    @Theory
    @InlineData("func G(a Q.Host.Inner[int32]) {}", "Inner", "GS0149", "Type 'Inner' is not generic.")
    @InlineData("func G(a Q.Outer[int32].Nested[int32]) {}", "Nested", "GS0149", "Type 'Nested' is not generic.")
    @InlineData("func G(a Q.Plain[int32]) {}", "Plain", "GS0149", "Type 'Plain' is not generic.")
    @InlineData(
        "func G(a Q.Op[int32, int32]) {}",
        "Op",
        "GS0148",
        "Generic function 'Op' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "func G(a Q.Host.Twin[int32, int32]) {}",
        "Twin",
        "GS0148",
        "Generic function 'Twin' requires 1 type arguments but was given 2."
    )
    func PackageQualifiedTypeClauses_ReportExpectedDiagnostic(
        declaration string,
        span string,
        id string,
        message string
    ) {
        AssertSingleCrossPackageDeclarationError(PackageQLibrary, declaration, id, span, message)
    }

    @Theory
    @InlineData("func G(a Host.Inner[Nope]) {}", "GS0149", "Inner", []string{"Nope"})
    @InlineData("func G(a Host.Inner[MissingA, MissingB]) {}", "GS0149", "Inner", []string{"MissingA", "MissingB"})
    @InlineData(
        "func G(a Outer[int32].Nested[MissingA, MissingB]) {}",
        "GS0149",
        "Nested",
        []string{"MissingA", "MissingB"}
    )
    @InlineData("func G(a Host.Twin[MissingA, MissingB]) {}", "GS0148", "Twin", []string{"MissingA", "MissingB"})
    @InlineData("class Bad : Op[MissingA, MissingB] { init() {} }", "GS0148", "Op", []string{"MissingA", "MissingB"})
    @InlineData("func G(a Plain[MissingA, MissingB]) {}", "GS0149", "Plain", []string{"MissingA", "MissingB"})
    func RejectedTypeClausesWithUnresolvedTypeArguments_DiagnoseEveryUnknownArgument(
        declaration string,
        expectedId string,
        expectedSpan string,
        missingNames []string
    ) {
        let source = Declarations + "\n" + declaration + "\n"
        let errors = ErrorsOf(source)
        Assert.Equal(missingNames.Length + 1, errors.Length)
        let missingErrors = errors.Where((d Diagnostic) -> d.Id == "GS0113").ToArray()
        Assert.Equal(missingNames.Length, missingErrors.Length)
        for var i = 0; i < missingNames.Length; i++ {
            Assert.Equal(
                missingNames[i],
                source.Substring(missingErrors[i].Location.Span.Start, missingErrors[i].Location.Span.Length)
            )
        }
        let mainError = Assert.Single(errors, (d Diagnostic) -> d.Id == expectedId)
        Assert.Equal(expectedSpan, source.Substring(mainError.Location.Span.Start, mainError.Location.Span.Length))
    }

    // ── Issue #6285: type clauses with reachable generic namesake report GS0148 ─

    @Theory
    @InlineData("class D : Op[int32, int32] { init() {} }", "Op", int32(1), int32(2))
    @InlineData("class D : IOp[int32, int32] {}", "IOp", int32(1), int32(2))
    @InlineData("func G(x Op[int32, int32]) {}", "Op", int32(1), int32(2))
    @InlineData("interface IRet { func G() Op[int32, int32]?; }", "Op", int32(1), int32(2))
    @InlineData("class Holder { var F Op[int32, int32]? }", "Op", int32(1), int32(2))
    @InlineData("func G() { var x Op[int32, int32]? = nil }", "Op", int32(1), int32(2))
    @InlineData("func G() { let t = typeof(Op[int32, int32]) }", "Op", int32(1), int32(2))
    @InlineData("func G() { let d = default(Op[int32, int32]) }", "Op", int32(1), int32(2))
    @InlineData("func G(x object) { let c = cast[Op[int32, int32]](x) }", "Op", int32(1), int32(2))
    @InlineData("func G[T Op[int32, int32]]() {}", "Op", int32(1), int32(2))
    @InlineData("type BadOp = Op[int32, int32]", "Op", int32(1), int32(2))
    @InlineData("func G(x Host.Twin[int32, int32]) {}", "Twin", int32(1), int32(2))
    @InlineData("func G(x Task[int32, int32]) {}", "Task", int32(1), int32(2))
    @InlineData("func G(x System.Threading.Tasks.Task[int32, int32]) {}", "Task", int32(1), int32(2))
    @InlineData("func G(x List[int32, string]) {}", "List", int32(1), int32(2))
    @InlineData("func G(x System.Collections.Generic.List[int32, string]) {}", "List", int32(1), int32(2))
    func TypeClausesWithGenericNamesake_ReportGS0148(
        declaration string,
        name string,
        expectedArity int32,
        actualArity int32
    ) {
        AssertSingleErrorInDeclaration(
            declaration,
            "GS0148",
            name,
            "Generic function '" +
                name +
                "' requires " +
                expectedArity.ToString() +
                " type arguments but was given " +
                actualArity.ToString() +
                "."
        )
    }

    @Fact
    func ClosedOrNonGenericAliasInTypeClause_StillReportsGS0149() {
        AssertSingleErrorInDeclaration(
            "class D : OpAlias[int32, int32] { init() {} }",
            "GS0149",
            "OpAlias",
            "Type 'OpAlias' is not generic."
        )
        AssertSingleCrossPackageDeclarationError(
            PackageQLibrary,
            "import Q\ntype Op = Q.Op\nclass D : Op[int32, int32] { init() {} }",
            "GS0149",
            "Op",
            "Type 'Op' is not generic."
        )
    }

    // ── Issue #6287: qualified / imported / CLR generic struct literals ────

    @Theory
    @InlineData(
        "let p = Shelf.Pt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Pt' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let p = Shelf.OpPt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'OpPt' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let p = Shelf.Plain[int32]{X: 1}",
        "[int32]",
        "GS0643",
        "'Plain' is not generic and cannot be used with type arguments."
    )
    @InlineData(
        "let v = ValueTask[int32, int32]{}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'ValueTask' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let v = System.Threading.Tasks.ValueTask[int32, int32]{}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'ValueTask' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let g = Guid[int32]{}",
        "[int32]",
        "GS0643",
        "'Guid' is not generic and cannot be used with type arguments."
    )
    @InlineData(
        "let g = System.Guid[int32]{}",
        "[int32]",
        "GS0643",
        "'Guid' is not generic and cannot be used with type arguments."
    )
    func StructLiteralsWithInvalidTypeArguments_ReportExpectedDiagnostic(
        statement string,
        span string,
        id string,
        message string
    ) {
        AssertSingleError(statement, id, span, message)
    }

    @Theory
    @InlineData(
        "let p = Q.OpPt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'OpPt' requires 1 type arguments but was given 2."
    )
    @InlineData(
        "let p = Q.PlainStruct[int32]{X: 1}",
        "[int32]",
        "GS0643",
        "'PlainStruct' is not generic and cannot be used with type arguments."
    )
    @InlineData(
        "let p = Q.Shelf.Pt[int32, int32]{X: 1}",
        "[int32, int32]",
        "GS0148",
        "Generic function 'Pt' requires 1 type arguments but was given 2."
    )
    func PackageQualifiedStructLiteralsWithInvalidTypeArguments_ReportExpectedDiagnostic(
        statement string,
        span string,
        id string,
        message string
    ) {
        let source = "package R\n\nimport Q\n\nfunc F() {\n    " + statement + "\n}\n"
        let libTree = SyntaxTree.Parse(SourceText.From(PackageQLibrary, "q.gs"))
        let appTree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
        let error = Assert.Single(
            Compilation(libTree, appTree)
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        )
        Assert.Equal(id, error.Id)
        Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
        Assert.Equal(message, error.Message)
    }

    @Fact
    func PackageQualifiedRejectedStructLiteral_DiagnosesTypeArgumentsAndInitializers() {
        let source = "package R\n\nimport Q\n\nfunc F() {\n    let p = Q.OpPt[Nope, MissingB]{X: missing}\n}\n"
        let libTree = SyntaxTree.Parse(SourceText.From(PackageQLibrary, "q.gs"))
        let appTree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
        let errors = Compilation(libTree, appTree)
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            .ToArray()
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0148")
        Assert.Equal(2, errors.Count((d Diagnostic) -> d.Id == "GS0113"))
        Assert.Single(errors, (d Diagnostic) -> d.Id == "GS0125")
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0157")
    }

    @Fact
    func ReferencedLibraryGenericStructLiterals_ReportGS0148AndGS0643() {
        let librarySource = `namespace Issue6287Lib
{
    public struct Pt<T>
    {
        public T X;
    }

    public struct PlainLib
    {
        public int X;
    }

    public class OuterLib<U>
    {
        public struct NestedPt<T>
        {
            public T X;
        }
    }
}
`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = `package App
import Issue6287Lib

func F() {
    let a = Pt[int32, int32]{X: 1}
    let b = Issue6287Lib.Pt[int32, int32]{X: 1}
    let c = PlainLib[int32]{X: 1}
    let d = Issue6287Lib.PlainLib[int32]{X: 1}
    let e = OuterLib[int32].NestedPt[int32, int32]{X: 1}
}
`
        let errors = ErrorsOfWithResolver(source, resolver)
        Assert.Equal(5, errors.Length)
        Assert.Equal("GS0148", errors[0].Id)
        Assert.Equal("Generic function 'Pt' requires 1 type arguments but was given 2.", errors[0].Message)
        Assert.Equal("GS0148", errors[1].Id)
        Assert.Equal("Generic function 'Pt' requires 1 type arguments but was given 2.", errors[1].Message)
        Assert.Equal("GS0643", errors[2].Id)
        Assert.Equal("'PlainLib' is not generic and cannot be used with type arguments.", errors[2].Message)
        Assert.Equal("GS0643", errors[3].Id)
        Assert.Equal("'PlainLib' is not generic and cannot be used with type arguments.", errors[3].Message)
        Assert.Equal("GS0148", errors[4].Id)
        Assert.Equal("Generic function 'NestedPt' requires 1 type arguments but was given 2.", errors[4].Message)
    }

    @Theory
    @InlineData("let p = Shelf.Pt[Nope, MissingB]{X: missing}", "GS0148")
    @InlineData("let p = Shelf.Plain[Nope, MissingB]{X: missing}", "GS0643")
    @InlineData("let p = Shelf.Pt[Nope, MissingB]{...missingSpread, X: missing}", "GS0148")
    @InlineData("let v = ValueTask[Nope, MissingB]{X: missing}", "GS0148")
    @InlineData("let v = System.Threading.Tasks.ValueTask[Nope, MissingB]{X: missing}", "GS0148")
    func RejectedStructLiterals_DiagnoseTypeArgumentsSpreadAndInitializers(statement string, expectedId string) {
        let source = Declarations + "\nfunc F() {\n    " + statement + "\n}\n"
        let errors = ErrorsOf(source)
        Assert.Single(errors, (d Diagnostic) -> d.Id == expectedId)
        Assert.Equal(2, errors.Count((d Diagnostic) -> d.Id == "GS0113"))
        let expectedMissing = if statement.Contains("missingSpread", StringComparison.Ordinal) {
            2
        } else {
            1
        }
        Assert.Equal(expectedMissing, errors.Count((d Diagnostic) -> d.Id == "GS0125"))
        Assert.DoesNotContain(errors, (d Diagnostic) -> d.Id == "GS0157")
    }

    @Fact
    func MatchingArityClrStructLiteralWithUnresolvedTypeArgument_DoesNotReportGS0157() {
        let source = Declarations + `
func F() {
    let a = ValueTask[Nope]{}
    let b = System.Threading.Tasks.ValueTask[Nope]{}
}
`
        let errors = ErrorsOf(source)
        Assert.Equal(2, errors.Length)
        Assert.All(errors, (d Diagnostic) -> Assert.Equal("GS0113", d.Id))
    }

    @Fact
    func RejectedStructLiteral_PreservesInitializerSemanticsInSemanticModel() {
        let source = Declarations + `
func F() {
    let argValue = 42
    let a = Shelf.Pt[int32, int32]{X: argValue}
    let b = ValueTask[int32, int32]{X: argValue}
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "issue6287_sm.gs"))
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)
        let argNodes = tree
            .Root
            .DescendantNodes()
            .OfType[NameExpressionSyntax]()
            .Where((n NameExpressionSyntax) -> n.IdentifierToken.ValueText == "argValue")
            .ToArray()
        Assert.Equal(2, argNodes.Length)
        for node in argNodes {
            let symbolInfo = model.GetSymbolInfo(node)
            let local = Assert.IsType[LocalVariableSymbol](symbolInfo.Symbol)
            Assert.Equal("argValue", local.Name)
            let typeInfo = model.GetTypeInfo(node)
            Assert.Equal(TypeSymbol.Int32, typeInfo.Type)
        }
    }

    shared {
        private func ErrorsOf(source string) []Diagnostic {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6289.gs"))
            return Compilation(tree)
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }

        private func ErrorsOfWithResolver(
            source string,
            resolver ReferenceResolver,
            assemblyName string? = nil
        ) []Diagnostic {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6289_ref.gs"))
            let compilation = if assemblyName != nil {
                Compilation(resolver, tree){AssemblyName = assemblyName}
            } else {
                Compilation(resolver, tree)
            }
            return compilation
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
        }

        private func AssertSingleError(statement string, id string, span string, message string) {
            let source = Declarations + "\nfunc F() {\n    " + statement + "\n}\n"
            let errors = ErrorsOf(source)
            let error = Assert.Single(errors)
            Assert.Equal(id, error.Id)
            Assert.Equal(
                source.IndexOf(statement, StringComparison.Ordinal) + statement.IndexOf(span, StringComparison.Ordinal),
                error.Location.Span.Start
            )
            Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private func AssertSingleErrorInDeclaration(declaration string, id string, span string, message string) {
            let source = Declarations + "\n" + declaration + "\n"
            let errors = ErrorsOf(source)
            let error = Assert.Single(errors)
            Assert.Equal(id, error.Id)
            Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private func AssertSingleCrossPackageDeclarationError(
            library string,
            declaration string,
            id string,
            span string,
            message string
        ) {
            let source = "package R\n\n" + declaration + "\n"
            let libTree = SyntaxTree.Parse(SourceText.From(library, "q.gs"))
            let appTree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
            let error = Assert.Single(
                Compilation(libTree, appTree)
                    .GetDiagnostics()
                    .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            )
            Assert.Equal(id, error.Id)
            Assert.Equal("r.gs", error.Location.FileName)
            Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private let PackageQLibrary string = `package Q

open class Op {
    init() {}
}

open class Op[T] {
    init() {}
}

class Plain {
    init() {}
}

struct PlainStruct {
    var X int32
}

struct OpPt[T] {
    var X T
}

class Outer[T] {
    class Nested {}
}

class Host {
    class Inner {}
    class Twin {}
    class Twin[T] {}
}

class Shelf {
    struct Pt[T] {
        var X T
    }
}
`

        private let Declarations string = `package P

import System
import System.Collections.Generic
import System.Threading.Tasks

open class Base {
    init() {}
    open class Item[T] {
        init() {}
        shared {
            func Make() int32 -> 1
        }
    }
    struct Pt[T] {
        var X T
    }
    class Rev {
        init() {}
        shared {
            func Make() int32 -> 2
        }
    }
}

class Derived : Base {
    init() {}
    class Item {
        init() {}
    }
    struct Pt {
        var X int32
    }
    class Rev[T] {
        init() {}
        shared {
            func Make() int32 -> 3
        }
    }
}

open class GrandBase {
    init() {}
    class Slot[T] {
        init() {}
    }
}

open class Mid : GrandBase {
    init() {}
    class Slot {
        init() {}
    }
}

class Leaf : Mid {
    init() {}
    class Slot[A, B] {
        init() {}
    }
}

open class GenBase[U] {
    init() {}
    class Item[T] {
        init() {}
        shared {
            func Make() int32 -> 4
        }
    }
}

class GenDerived : GenBase[string] {
    init() {}
    class Item {
        init() {}
    }
}

open class PrivBase {
    init() {}
    private class Hidden[T] {
        init() {}
    }
}

class PrivDerived : PrivBase {
    init() {}
    class Hidden {
        init() {}
    }
}

open class HiddenRoot {
    init() {}
    class Item[T] {
        init() {}
    }
    struct Pt[T] {
        var X T
    }
}

open class HiddenMid : HiddenRoot {
    init() {}
    private class Item[T] {
        init() {}
    }
    private struct Pt[T] {
        var X T
    }
}

class HiddenDerived : HiddenMid {
    init() {}
    class Item {
        init() {}
        shared {
            func Make() int32 -> 1
        }
    }
    struct Pt {
        var X int32
    }
}

class Outer[T] {
    class Nested {}
}

class Plain {
    init() {}
}

open class Op {
    init() {}
}

open class Op[T] {
    init() {}
}

type OpAlias = Op

interface IOp {}
interface IOp[T] {}

delegate TopDel(x int32) int32;

class Host {
    open class Inner {
        init() {}
    }
    enum Kind { A }
    struct InnerStruct {
        var X int32
    }
    interface IInner {}
    interface IGen[T] {}
    interface IMulti[T] {}
    interface IMulti[T, U] {}
    class Twin {}
    class Twin[T] {}
}

class Shelf {
    struct Pt[T] {
        var X T
    }
    struct Plain {
        var X int32
    }
    struct OpPt {
        var X int32
    }
    struct OpPt[T] {
        var X T
    }
}
`
    }
}
