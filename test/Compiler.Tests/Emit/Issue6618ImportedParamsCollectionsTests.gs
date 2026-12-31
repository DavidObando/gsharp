// <copyright file="Issue6618ImportedParamsCollectionsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

@Collection("Issue6618Console")
open class Issue6618ImportedParamsCollectionsTests {
    @Fact
    func ImportedCollections_ExecuteAndVerifyInBothMetadataModes() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(Contracts.Read())
Console.WriteLine(Contracts.Read(7, 9))
Console.WriteLine(Contracts.Write(8, 9))
Console.WriteLine(Contracts.Pick())
Console.WriteLine(Contracts.Pick(1, 2))
Console.WriteLine(Contracts.Generic(1, 2))
Console.WriteLine(Contracts.Nullable(nil, "ok"))
Console.WriteLine(Contracts.Immutable(4, 5))
Console.WriteLine(Contracts.Immutable())
Console.WriteLine(Contracts.Immutable(Contracts.GetImmutable()))
Console.WriteLine(Contracts.Sequence(6, 7))
Console.WriteLine(Contracts.Sequence())
Console.WriteLine(Contracts.Sequence(Contracts.GetSequence()))
Console.WriteLine(Contracts.Mutable(2, 3))
Console.WriteLine(Contracts.ListItems(2, 3))
Console.WriteLine(Contracts.ListItems())
Console.WriteLine(Contracts.ListItems(Contracts.GetList()))
Console.WriteLine(Contracts.ReadOnlyCollection(1, 2))
Console.WriteLine(Contracts.ReadOnlyCollection())
Console.WriteLine(Contracts.ReadOnlyList(1, 2))
Console.WriteLine(Contracts.ReadOnlyList())
Console.WriteLine(Contracts.MutableList(1, 2))
Console.WriteLine(Contracts.MutableList())
Console.WriteLine(Contracts.PickBoth(1, 2))
Console.WriteLine(Contracts.CSharpPickBoth())
Console.WriteLine(Contracts.GenericBuilder(1, 2))
let local = Local()
Console.WriteLine(Contracts.TypeName(local))
Console.WriteLine(Contracts.BuilderTypeName(local))
Console.WriteLine(Contracts.Builder(8, 9))
Console.WriteLine(Contracts.Builder())
Console.WriteLine(Contracts.Builder(Contracts.GetBuilder()))
let values = []int32{3, 4}
let span = ReadOnlySpan[int32](values)
Console.WriteLine(Contracts.Read(span))
class Local { }
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    "0\n207\n208\narray\narray\n2\n2\n209\n0\n209\n213\n0\n213\n306\n205\n0\n205\n2\n0\n2\n0\n3\n1\nread\nread\n2\nLocal\nLocal\n217\n0\n217\n203\n"
                ),
                fixture.Run()
            )
        }
    }

    @Fact
    func ExpandedConsumersPreserveBehavior() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
let indexed = Indexed()
Console.WriteLine(indexed[1, 2])
Console.WriteLine(indexed[Contracts.GetList()])
indexed[1, 2] = 5
Console.WriteLine(indexed.Last)
Console.WriteLine(FixedIndexed()[7])
Console.WriteLine(FixedArrayIndexed()[8])
Console.WriteLine(NullableIndexed()[nil, "ok"])
let ext = Extended()
Console.WriteLine(ext[1, 2])
ext[2, 3] = 4
Console.WriteLine(ext.Last)
Console.WriteLine(Derived().Value)
Console.WriteLine(Base().Value)
Console.WriteLine(Base(Contracts.GetList()).Value)
Console.WriteLine(FormatDerived().Value)
Console.WriteLine(GenericDerived().Value)
Console.WriteLine(EmptyGenericDerived().Value)
Console.WriteLine(NullableDerived().Value)
Console.WriteLine(Contracts.Apply((x int32) -> x + 1))
Console.WriteLine(Contracts.Apply(Contracts.PlusOne))
Console.WriteLine(Contracts.ApplyGeneric(41, (x int32) -> x + 1))
Console.WriteLine(Contracts.Format("v=${3}"))
Console.WriteLine(Contracts.OrderList(b: Contracts.Trace(1), a: Contracts.Trace(2)))
Console.WriteLine(Contracts.OrderSpan(b: Contracts.Trace(3), a: Contracts.Trace(4)))
Console.WriteLine(Contracts.OrderBag(b: Contracts.Trace(5), a: Contracts.Trace(6)))
Console.WriteLine(Contracts.OrderInterface(b: Contracts.Trace(7), a: Contracts.Trace(8)))
class Derived : Base {
    init() : base(1, 2) { }
}
class FormatDerived : FormatBase {
    init() : base("v=${3}") { }
}
class Local { }
class GenericDerived : GenericBase[Local] {
    init() : base(Local(), Local()) { }
}
class EmptyGenericDerived : GenericBase[Local] {
    init() : base() { }
}
class NullableDerived : NullableBase {
    init() : base(nil, "ok") { }
}
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    "3\n5\n8\n7\n8\n2\n3\n9\n3\n0\n5\nv=3\nLocal\nLocal\n2\n42\n42\n42\nv=3\n1\n2\n21\n3\n4\n43\n5\n6\n65\n7\n8\n87\n"
                ),
                fixture.Run()
            )
        }
    }

    @Fact
    func OptionalIndexer() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Read(OptionalIndexer()))
func Read[T IOptionalIndexer notnull](value T) int32 -> value[1]
`, "1\n")
    }

    @Fact
    func GenericNormalFormWithUntypedLambda() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.Map(x -> x + 1, Contracts.GetList()))
Console.WriteLine(Contracts.MapSequence(x -> x + 1, Contracts.GetImmutable()))
`, "3\n5\n")
    }

    @Fact
    func GenericStaticExtensionWithSourceElement() {
        AssertRuntime(`import System
import System.Collections.Generic
import Probe
Console.WriteLine(List[Local].CountItems(Local(), Local()))
class Local { }
`, "2\n")
    }

    @Fact
    func SymbolicIndexerKeepsTheReleasedArray() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(GenericIndexer[Local]()[Local()])
class Local { }
`, "array\n")
    }

    @Fact
    func WriteOnlyExtensionIndexerKeepsTheReleasedArray() {
        AssertRuntime(`import System
import Probe
let obj = WriteOnlyExtended()
obj[1, 2] = 3
Console.WriteLine(obj.Last)
`, "array:3\n")
    }

    /// Issue #6625: an imported params collection that is built through a
    /// parameterless constructor plus `Add`.
    @Fact
    func AddBasedCarrierBuildsInSourceOrder() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.AddItems())
Console.WriteLine(Contracts.AddItems(1, 2, 3))
Console.WriteLine(Contracts.AddItems(Contracts.GetAddBag()))
Console.WriteLine(Contracts.AddStrings("a", "b"))
Console.WriteLine(Contracts.AddGeneric(Local(), Local()))
class Local { }
`, "0:\n3:1,2,3\n2:8,9\na,b\n2\n")
    }

    /// Issue #6625: the selected `Add` may widen the element, and a struct
    /// carrier is built from its implicit parameterless constructor.
    @Fact
    func AddBasedCarrierWidensAndSupportsStructs() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.AddWiden(1, 2))
Console.WriteLine(Contracts.AddStruct())
Console.WriteLine(Contracts.AddStruct(3, 4))
`, "1,2\n0\n7\n")
    }

    /// Issue #6625: Add-based carriers participate in overload resolution and
    /// in constructor and indexer calls like any other params collection.
    @Fact
    func AddBasedCarrierInConsumers() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.AddOrArray(1, 2))
Console.WriteLine(Contracts.AddOrArray("a", "b"))
Console.WriteLine(AddBase(1, 2, 3).Value)
Console.WriteLine(AddIndexed()[1, 2, 3])
`, "array\nadd\n1,2,3\n3\n")
    }

    /// Issue #6625: arguments are evaluated in source order, including when
    /// named arguments reorder the fixed parameters.
    @Fact
    func AddBasedCarrierEvaluatesArgumentsInSourceOrder() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.OrderAdd(Contracts.Trace(1), Contracts.Trace(2), Contracts.Trace(3), Contracts.Trace(4)))
Console.WriteLine(Contracts.OrderAdd(b: Contracts.Trace(5), a: Contracts.Trace(6)))
`, "1\n2\n3\n4\n12\n5\n6\n65\n")
    }

    /// PR #6879 review: as in C#, the carrier is constructed before the first
    /// element is evaluated, and each element is evaluated and then added.
    @Fact
    func AddBasedCarrierInterleavesConstructionAndAdds() {
        AssertRuntime(`import System
import Probe
Contracts.TraceAdd(Contracts.Arg(3), Contracts.Arg(4), Contracts.Arg(5), Contracts.Arg(6))
Contracts.TraceAdd(a: Contracts.Arg(3), b: Contracts.Arg(4), Contracts.Arg(5), Contracts.Arg(6))
Contracts.TraceAdd(b: Contracts.Arg(4), a: Contracts.Arg(3), Contracts.Arg(5), Contracts.Arg(6))
`, "arg3\narg4\nctor\narg5\nadd5\narg6\nadd6\ncall\n" +
            "arg3\narg4\nctor\narg5\nadd5\narg6\nadd6\ncall\n" +
            "arg4\narg3\nctor\narg5\nadd5\narg6\nadd6\ncall\n")
    }

    /// PR #6879 review: `Add` is chosen by C# overload resolution over the
    /// accessible candidates, and a non-generic carrier keeps its element type
    /// for overload ranking.
    @Fact
    func AddBasedCarrierSelectsTheBestAccessibleAdd() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.PickPrivate(1))
Console.WriteLine(Contracts.PickWidest(1))
Console.WriteLine(Contracts.PickBag(1, 2))
Console.WriteLine(Contracts.AddGenericMethod(1, 2))
Console.WriteLine(Contracts.Mismatched(3, 4))
Console.WriteLine(Contracts.RankMismatched(3, 4))
Console.WriteLine(Contracts.MismatchedGeneric[string](5, 6))
Console.WriteLine(Contracts.PickNonGeneric("a"))
`, "object\nlong\nbag\n1,2\n3,4\narray\nString:5,6\nstring\n")
    }

    /// PR #6879 review: a carrier with several type arguments takes its element
    /// from its iteration type, so it ranks like C# against `IEnumerable<string>`,
    /// in the expanded and the empty call.
    @Fact
    func AddBasedCarrierWithSeveralTypeArgumentsRanksByItsElement() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.RankMulti("a", "b"))
Console.WriteLine(Contracts.RankMulti())
`, "bag\nbag\n")
    }

    /// PR #6879 review: the element of `Multi<T, U> : IEnumerable<U>` is the
    /// annotated argument at `U`'s position, even when both arguments erase to
    /// the same CLR type. A nil element is accepted for `Multi<string, string?>`
    /// without a warning. Its counterpart `Multi<string?, string>` has a non-null
    /// element, and G# rejects nil for a non-null `string` (GS0155) where C# warns.
    @Fact
    func AddBasedCarrierElementKeepsTheAnnotationOfItsPosition() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.NullableSecond(nil, "ok"))
`, "second\n")
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (acceptedExit, acceptedLog) = fixture.Compile(
                "import System\nimport Probe\nConsole.WriteLine(Contracts.NullableSecond(nil, \"ok\"))\n"
            )
            Assert.True(acceptedExit == 0 && !acceptedLog.Contains("warning"), "$mode: $acceptedLog")
            let (rejectedExit, rejectedLog) = fixture.Compile(
                "import System\nimport Probe\nConsole.WriteLine(Contracts.NullableFirst(nil, \"ok\"))\n"
            )
            Assert.True(rejectedExit != 0 && rejectedLog.Contains("error GS0155"), "$mode: $rejectedLog")
        }
    }

    private func AssertRuntime(source string, expected string, referencePack bool = false) {
        using let fixture = Fixture(referencePack: referencePack)
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(source, referencePack: referencePack)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(Encoding.UTF8.GetBytes(expected), fixture.Run())
        }
    }

    @Fact
    func AddUsesOriginalExpressionsAndOptionalDefaults() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.Original("x", Object(), "y"))
Console.WriteLine(Contracts.Optional())
Console.WriteLine(Contracts.Optional(7))
Console.WriteLine(Contracts.Untyped("x"))
`, "string,object,string\nctor\nctor:7:add\nstring\n")
    }

    @Fact
    func AddUsesApplicableDerivedMethodsAndOriginalInterpolations() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.DerivedAdds("a", 1))
Console.WriteLine(Contracts.InterpolatedAdds("value ${Contracts.Trace(4)}"))
`, "derived;derived;\n4\nstring:value 4;\n")
    }

    @Fact
    func AddOverridesUseTheOriginalSlotOwnerForOverloadResolution() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.OverrideAdds("a"))
Console.WriteLine(Contracts.OverrideBothAdds("a", 1))
Console.WriteLine(Contracts.MiddleOverrideAdds("a", 1))
`, "base.str;\nboth.str;base.int;\nbase.str;leaf.long;\n")
    }

    @Fact
    func ExpandedAddCarriersWorkWithBothNarrowedInArgumentForms() {
        AssertRuntime(`import System
import Probe
func Run(first object, second object) {
    if first is string && second is string {
        Console.WriteLine(Contracts.InStorage(in first, in second, "a", 1))
        Console.WriteLine(Contracts.InCopy(in first, in second, "b", Object()))
    }
}
Run("left", "right")
`, "left:right:derived;derived;\nleft:right:string,object\n")
    }

    @Fact
    func AddAndConstructorCanExpandArrayParameters() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.ArrayAdd(3, 4))
Console.WriteLine(Contracts.FixedArrayAdd(3, 4))
Console.WriteLine(Contracts.ArrayCtor())
Console.WriteLine(Contracts.ArrayCtor(3, 4))
`, "1:3;1:4;\n3:0;4:0;\nctor:0;\nctor:0;3;4;\n")
    }

    @Fact
    func BuilderSuppliesParamsButNotCollectionInitializers() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.BothForms(1, 2))
Console.WriteLine(BothForms[int32]{1, 2}.Text)
Console.WriteLine(BothForms[int32](){1, 2}.Text)
`, "builder:1,2\nctor:add 1:add 2\nctor:add 1:add 2\n")
    }

    @Fact
    func GeneralBuildersConstructExpandedParams() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.LineItems(Contracts.GetLine()))
Console.WriteLine(Contracts.LineItems())
Console.WriteLine(Contracts.LineItems('x', 'y'))
Console.WriteLine(Contracts.PairItems[int32, string]())
Console.WriteLine(Contracts.PairItems[int32, string]("x", "y"))
Console.WriteLine(Contracts.NullablePair(nil, "x"))
Console.WriteLine(Contracts.ViewItems(1, 2))
Console.WriteLine(Symbolic(Local()))
func Symbolic[T](x T) string -> Contracts.PairItems[int32, T](x)
class Local { }
`, "normal\n\nxy\nInt32:String:0\nInt32:String:2\nString:String:2\nview:2\nInt32:Local:1\n")
    }

    @Fact
    func MultiArgumentBuilderChecksTheActualElementNullability() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func f() string -> Contracts.NonNullablePair(nil, "x")
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("App.gs(2,46,2,49): error GS0155", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func MutableInterfacesWorkWithTargetingPack() {
        using let fixture = Fixture(referencePack: true)
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(Contracts.Mutable(2, 3))
Console.WriteLine(Contracts.MutableList(1, 2))
`, referencePack: true)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(Encoding.UTF8.GetBytes("306\n3\n"), fixture.Run())
        }
    }

    @Fact
    func InaccessibleBuilderIsDiagnosed() {
        using let fixture = Fixture()
        fixture.UseInaccessibleBuilder()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func f() int32 -> HiddenContracts.Hidden(1)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0544", log, StringComparison.Ordinal)
            let (indexExit, indexLog) = fixture.Compile(`import Probe
func f() int32 -> HiddenIndexer()[1, 2, 3]
`, library: true)
            Assert.NotEqual(0, indexExit)
            Assert.Contains("GS0544", indexLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", indexLog, StringComparison.Ordinal)
        }
    }

    @Fact
    func FriendAssemblyCanAccessInternalBuilder() {
        using let fixture = Fixture()
        fixture.UseInaccessibleBuilder(friend: true)
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(HiddenContracts.Hidden(1))
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath, fixture.ExtraReference!!})
            Assert.Equal(Encoding.UTF8.GetBytes("0\n"), fixture.Run())
        }
    }

    @Fact
    func ExpandedSpanCannotEscape() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
func leak(x int32) ReadOnlySpan[int32] -> Contracts.Echo(x, x)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0219", log, StringComparison.Ordinal)
        }
    }

    /// Roslyn (C# 13) compares only argument-corresponding parameters before the
    /// non-generic tie-break, so omitted optional parameters and empty params
    /// tails do not block it: `OmitMixed(1)` and `TailMixed(1)` pick the
    /// non-generic overload. `TailCarrier(1)` keeps the released array. The final
    /// params-collection rule compares whole carriers, so `TailSpecific(1)` and
    /// `TailSpecific(1, 2)` pick `params List<T>` over `params IEnumerable<T>`.
    /// The more-specific rule pairs the parameters that receive the same named
    /// argument, so `NamedSpecific` picks `List<T>` in either argument order.
    @Fact
    func OmittedParametersAndEmptyTailsFollowRoslynTieBreaks() {
        AssertRuntime(`import System
import System.Collections.Generic
import Probe
Console.WriteLine(Contracts.OmitMixed(1))
Console.WriteLine(Contracts.TailMixed(1))
Console.WriteLine(Contracts.TailCarrier(1))
Console.WriteLine(Contracts.TailSpecific(1))
Console.WriteLine(Contracts.TailSpecific(1, 2))
Console.WriteLine(Contracts.NamedSpecific(b: Object(), a: List[int]()))
Console.WriteLine(Contracts.NamedSpecific(a: List[int](), b: Object()))
`, "nongeneric\nnongeneric\narray\nlist\nlist\nlist\nlist\n")
    }

    /// Roslyn reports CS0121 for both calls: the candidates differ only in an
    /// omitted optional parameter or in an empty params tail's element, and an
    /// omitted optional parameter does not take part in the more-specific rule.
    /// `NamedAmbiguous` must pair `a` with `a` and `b` with `b`, not compare
    /// declaration positions.
    @Theory
    @InlineData("Contracts.OmitGeneric(1)")
    @InlineData("Contracts.OmitSpecific(1)")
    @InlineData("Contracts.NamedAmbiguous(a: 1, b: Object())")
    @InlineData("Contracts.TailElement(1)")
    func OmittedParametersAndEmptyTailsRemainAmbiguous(call string) {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
func f() string -> ` + call + `
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
            Assert.Contains("App.gs(3,", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func NormalFormGenericCandidatesRemainAmbiguous() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
func f() string -> Contracts.NormalChoice(nil, Object(), []object{Object()})
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
            Assert.Contains("App.gs(3,", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func BaseInitializerKeepsTheReleasedArray() {
        AssertRuntime(`import System
import Probe
class A { }
class B { }
class Derived : Dual[A, A] { init() : base() { } }
class Other : Dual[A, B] { init() : base() { } }
Console.WriteLine(Derived().Kind)
Console.WriteLine(Other().Kind)
`, "array\narray\n")
    }

    @Fact
    func ExpandedSpansDoNotMakeReleasedCallsAmbiguous() {
        AssertRuntime(`import System
import Probe
class A { }
class B { }
class Derived : Dual[A, A] { init() : base(0) { } }
class Other : Dual[A, B] { init() : base(0) { } }
Console.WriteLine(Rank.F(1, 1))
Console.WriteLine(Other().Pick())
Console.WriteLine(Rank.Pick(1))
Console.WriteLine(Rank.G(1, 2))
Console.WriteLine(Rank.Choose(1))
Console.WriteLine(Derived().Pick())
`, "array\narray\ncomparable\narray\nobject\narray\n")
    }

    @Fact
    func ExpandedTargetsCompareThroughReadOnlyRefsAndDefaultLiterals() {
        // Roslyn: by-value wins over `in`/`ref readonly` for a value argument,
        // and `default`/`nil` rank by better conversion target (string over object).
        AssertRuntime(`import System
import Probe
Console.WriteLine(RefRank(1).Kind)
Console.WriteLine(RefRank(1, 2).Kind)
Console.WriteLine(InRank(1).Kind)
Console.WriteLine(DefaultRank(default, default).Kind)
Console.WriteLine(DefaultRank(nil, nil).Kind)
Console.WriteLine(DefaultFixedRank(default).Kind)
Console.WriteLine(DefaultFixedRank(nil, 1).Kind)
`, "value\nvalue\nvalue\nstring\nstring\nstring\nstring\n")
    }

    @Fact
    func NullAndDefaultRankNullableValueAgainstReferenceTargets() {
        // Roslyn: `int?` is a better target than `object` for both `default`
        // and `null` (int? -> object exists, not the reverse), and `int?`
        // against `string` is ambiguous (CS0121) because neither converts.
        AssertRuntime(`import System
import Probe
Console.WriteLine(NullTargetRank.M(default))
Console.WriteLine(NullTargetRank.M(nil))
`, "int?\nint?\n")
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            for call in[]string{"NullTargetRank.A(default)", "NullTargetRank.A(nil)"} {
                let (exit, log) = fixture.Compile("import System\nimport Probe\nConsole.WriteLine(" + call + ")\n")
                Assert.True(exit != 0, "$mode: expected ambiguity for $call")
                Assert.Contains("GS0160", log, StringComparison.Ordinal)
            }
        }
    }

    @Fact
    func BareDefaultBaseInitializerArgumentsTakeTheParameterType() {
        // #6734: C# binds `base(default)` against the imported constructor.
        AssertRuntime(`import System
import Probe
class ListDerived : DefaultListBase { init() : base(default) { } }
class ValueDerived : DefaultValueBase { init() : base(default, default) { } }
Console.WriteLine(ListDerived().Kind)
Console.WriteLine(ValueDerived().Kind)
`, "null\n0:null\n")
    }

    @Fact
    func ArrayIsNormalFormForGenericSpanParams() {
        AssertRuntime(`import System
import Probe
let values = []int32{2}
Console.WriteLine(Contracts.MapSpan(0, x -> x + 1, values))
Console.WriteLine(Contracts.MapSpan(0, x -> x + 1, Span[int32](values)))
Console.WriteLine(Contracts.MapNested(0, x -> x + 1, values))
`, "3\n3\n3\n")
    }

    @Fact
    func NormalFormInferenceWidensAcrossCarrierArgument() {
        // Roslyn C# 13 prints Object/Object/2 for the array, List, IEnumerable and ImmutableArray
        // carriers. The span case matches Roslyn LangVersion 14 first-class span inference.
        AssertRuntime(`import System
import System.Collections.Generic
import System.Collections.Immutable
import Probe
let two = []object{Object(), Object()}
Console.WriteLine(Contracts.MapSpan("seed", x -> x, []object{Object()}).GetType().Name)
Console.WriteLine(Contracts.MapSeedSequence("seed", x -> x, List[object]([]object{Object()})).GetType().Name)
Console.WriteLine(Contracts.ShapeArr("seed", x -> x, two))
Console.WriteLine(Contracts.ShapeArr(1, x -> x, two))
Console.WriteLine(Contracts.ShapeSpan("seed", x -> x, two))
Console.WriteLine(Contracts.ShapeSeq("seed", x -> x, List[object](two)))
Console.WriteLine(Contracts.ShapeSeq(1, x -> x, ImmutableArray.Create[object](two)))
Console.WriteLine(Contracts.ShapeList("seed", x -> x, List[object](two)))
`, "Object\nObject\nObject/Object/2\nObject/Object/2\nObject/Object/2\nObject/Object/2\nObject/Object/2\nObject/Object/2\n")
    }

    @Fact
    func NormalFormInferenceRejectsUnrelatedSpanElement() {
        // Roslyn reports CS1503 (C# 13) or CS0411 (C# 14); no common T exists for string and Base.
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
open class Base { }
func f() string -> Contracts.ShapeSpan("seed", x -> x, []Base{Base()})
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("App.gs(3,", log, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func ExpandedDefaultAndNilElementsTakeTheElementType() {
        AssertRuntime(`import System
import Probe
class Ints : DefaultsBase { init() : base(1, 7, 2) { } }
class Refs : RefDefaultsBase { init() : base(nil, "x", nil) { } }
Console.WriteLine(Contracts.Defaults(default, default))
Console.WriteLine(Contracts.DefaultsArr(default, default))
Console.WriteLine(Contracts.DefaultsList(default, default))
Console.WriteLine(Contracts.RefDefaults(default, default))
Console.WriteLine(Contracts.RefDefaultsArr(default, default))
Console.WriteLine(Contracts.RefDefaultsList(default, default))
Console.WriteLine(Contracts.RefDefaults(nil, "a", nil))
Console.WriteLine(Contracts.RefDefaultsArr(nil, "a", nil))
Console.WriteLine(Contracts.RefDefaultsList(nil, "a", nil))
Console.WriteLine(Ints().Value)
Console.WriteLine(Refs().Value)
`, "span:0,0\narr:0,0\nlist:0,0\nspan:null,null\narr:null,null\nlist:null,null\nspan:null,a,null\narr:null,a,null\nlist:null,a,null\n1,7,2\nnull,x,null\n")
    }

    @Fact
    func ExpandedElementsRejectImplicitDowncastLikeArrayLiteral() {
        // Roslyn reports CS1503 for every call: B has no implicit conversion to D.
        let calls = []string{
            "Contracts.ElementArr[D]([]D{B()})",
            "Contracts.Generic[D](B())",
            "Contracts.Generic[D](D(), B())",
            "Contracts.ElementArr[D](B())",
            "Contracts.ElementList[D](B())",
            "Contracts.ElementSeq[D](B())",
            "Contracts.GenericBuilder[D](B())",
        }
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            for call in calls {
                let (exit, log) = fixture.Compile(
                    "import Probe\nopen class B { }\nclass D : B { }\nfunc f() int32 -> " + call + "\n",
                    library: true
                )
                Assert.NotEqual(0, exit)
                Assert.Contains(
                    "GS0156: Cannot convert type 'B' to 'D'. An explicit conversion exists",
                    log,
                    StringComparison.Ordinal
                )
            }
            let (exit, log) = fixture.Compile(`import Probe
open class B { }
class D : B { }
class X : GenericBase[D] { init() : base(B()) { } }
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("App.gs(4,", log, StringComparison.Ordinal)
            Assert.Contains(
                "GS0156: Cannot convert type 'B' to 'D'. An explicit conversion exists",
                log,
                StringComparison.Ordinal
            )
        }
    }

    @Fact
    func ExpandedElementsKeepImplicitUpcastsAndWidening() {
        AssertRuntime(`import System
import Probe
open class B { }
class D : B { }
class X : GenericBase[B] { init() : base(D()) { } }
let n int32 = 1
Console.WriteLine(Contracts.Generic[B](D()))
Console.WriteLine(Contracts.ElementArr[B](D(), B()))
Console.WriteLine(Contracts.ElementList[B](D()))
Console.WriteLine(Contracts.ElementSeq[B](D()))
Console.WriteLine(Contracts.Generic[int64](n, 2))
Console.WriteLine(X().Value)
`, "1\n2\n1\n1\n2\nB\n")
    }

    @Fact
    func SymbolicArrayWinsBeforeInterfaceCarrierExpansion() {
        AssertRuntime(`import System
import Probe
class A { }
class B { }
Console.WriteLine(Dual[A, B](0).Mixed(nil))
`, "array\n")
    }

    @Fact
    func ImportedFrameworkOverloadsPreserveArrayAndHandleConversions() {
        AssertRuntime(`import System
import System.Collections.Immutable
import System.Reflection.Metadata.Ecma335
let values = []int32{1, 2}
Console.WriteLine(ImmutableArray.Create(values).Length)
Console.WriteLine(MetadataTokens.GetToken(MetadataTokens.TypeDefinitionHandle(1)))
`, "2\n33554433\n")
    }

    @Fact
    func ExpandedCarriersDoNotCompeteWithAReleasedWinner() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.ObjectOrArray(1))
Console.WriteLine(Contracts.ObjectOrSpan(1))
Console.WriteLine(Contracts.LongOrArray(1))
`, "object\nobject\nlong\n")
    }

    @Fact
    func CarrierExpansionRunsOnlyWithoutAReleasedWinner() {
        AssertRuntime(`import System
import Probe
func Value() uint32 {
    Console.WriteLine("value")
    return 5
}
Console.WriteLine(Contracts.ReleasedCarrier(Value()))
Console.WriteLine(Contracts.CarrierBreaksArrayTie(Value()))
`, "value\narray\nvalue\nspan\n")
    }

    @Fact
    func ImportedStorageTargetsPreferMatchingNonGenericOverloads() {
        AssertRuntime(`import System
import Probe
var value int32 = 3
Console.WriteLine(Contracts.RefChoice(&value, 5))
Console.WriteLine(Contracts.OutChoice("key", &value))
Console.WriteLine(Contracts.OutChoice("key", out var inferred))
Console.WriteLine("key".RefChoice(&value))
let small uint8 = 3
Console.WriteLine(Contracts.ReadonlyConstraintChoice(1, in value, small))
`, "concrete\nconcrete\nconcrete\nconcrete\nconstrained\n")
    }

    @Fact
    func ContextualLambdasKeepReleasedScalarPreferences() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.ContextualOptional(5, (x) -> x))
Console.WriteLine(Contracts.ContextualOnly((x) -> x))
Console.WriteLine(Contracts.ContextualAsync(DateTime.Now, async () -> 5))
let callback Func[int32] = () -> 1
Console.WriteLine(Contracts.ContextualDelegate(callback, (x) -> { }))
`, "optional\noptional\noptional\nmulticast\n")
    }

    @Fact
    func ReleasedStageRequiresAnEmittableSpanConversion() {
        AssertRuntime(`import System
import System.Collections.Generic
import Probe
let strings = []string{"a"}
Console.WriteLine(Contracts.SpanTail(strings, 1, 2))
Console.WriteLine(SpanReceiver().Pick(strings))
Console.WriteLine(Contracts.SpanAgainstEnumerable([]int32{1}, List[int32]{1}))
`, "array\nspan\nspan\n", referencePack: true)
    }

    @Fact
    func ReleasedFormsKeepArrayExpansionAndBoxedLambdaResults() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.ArrayOrSpan([]int32{1, 2}))
let value int64 = 1
Console.WriteLine(Contracts.BoxedCallback(() -> 5, value))
`, "array\nboxed\n")
    }

    @Theory
    @InlineData("Contracts.CrossedSpan(SpanChoice.A, []int32{1})")
    @InlineData("NullableArrayIndex().CrossedSpan([]string{\"a\"}, \"a\")")
    func SpanPreferenceDoesNotSettleCrossedArgumentConversions(call string) {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile("import Probe\nlet result = " + call + "\n")
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func CarrierExpansionCanSupplyALambdaTarget() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.ContextualCarrier((x) -> x))
`, "span\n")
    }

    @Fact
    func IndexerFallsBackWhenReleasedArrayCannotBeMaterialized() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(NullableArrayIndex()[typeof(int32)])
`, "collection\n")
    }

    @Fact
    func OptionalArgumentsBeatArrayExpansion() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.F2(1))
Console.WriteLine(Contracts.G2(1))
`, "nullable+optional\nnullable+optional\n")
    }

    @Fact
    func ArrayFallbackPreservesReleasedSelections() {
        AssertRuntime(`import System
import Probe
let values = []int32{1}
let fn Func[int32] = () -> 1
let n int32? = 1
Console.WriteLine(Contracts.ByteOrExpanded(5))
Console.WriteLine(Contracts.SpanOrExpanded(values))
Console.WriteLine(Contracts.DelegateBase(fn))
Console.WriteLine(Contracts.NullableOrExpanded(n))
Console.WriteLine(Contracts.FuncOrExpanded((x int32) -> x + 1))
Console.WriteLine(Contracts.FixedPairOrExpanded(5, "a"))
`, "byte\nspan\nmulticast\nnullable-long\nfunc\nfixed\n")
    }

    @Fact
    func ExpandedErasedElementDoesNotCompeteWithNormalCollection() {
        AssertRuntime(`import System
import System.Collections.Generic
import System.Collections.Immutable
class Local { }
let target = ImmutableArray.CreateRange([]Local{})
let items = List[Local]()
items.Add(Local())
Console.WriteLine(target.AddRange(items).Length)
`, "1\n")
    }

    @Fact
    func ExpandedFormsRespectRequiredArgumentsAndBetterMemberRules() {
        // Roslyn C# 13 picks object, fixed-array, and in respectively.
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.RequiredFixed(1))
Console.WriteLine(Contracts.RequiredOptional(1))
Console.WriteLine(Contracts.FixedExpanded(1, 2))
Console.WriteLine(Contracts.NonGenericExpanded(1, 2))
Console.WriteLine(Contracts.InOrExpanded(1))
Console.WriteLine(Contracts.SymbolicOrObject[First](Second()))
class First { }
class Second { }
`, "object\noptional\nfixed-array\nnon-generic\nin\nobject\n")
    }

    @Fact
    func ExpandedFormsRejectOmittedRequiredFixedArguments() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, _) = fixture.Compile(`import Probe
func f() int32 -> Contracts.RequiredSpan()
`, library: true)
            Assert.NotEqual(0, exit)
        }
    }

    @Fact
    func ArrayExpansionDoesNotCompeteWithANormalForm() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.GenericOrArray(1))
Console.WriteLine(Contracts.OptionalOrArray(1))
`, "generic\nnormal\n")
    }

    @Fact
    func ArrayExpansionDoesNotCompeteWithCrossedConversions() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.CrossedConversions(1, 1))
`, "normal\n")
    }

    @Fact
    func NumericLambdaTargetsPreferTheClosestReturnType() {
        // Roslyn C# 13 chooses long over decimal and nullable decimal.
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.NumericDelegate((x uint32) -> x))
Console.WriteLine(Contracts.DecimalDelegate((x uint32) -> x))
Console.WriteLine(Contracts.NullableLongOnly((x uint32) -> x))
`, "long\ndecimal\n7\n")
    }

    @Fact
    func NumericLambdaPrefersSignedReturnTarget() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.SignedLambda((x uint32) -> x))
`, "long\n")
    }

    @Fact
    func NullableNumericLambdaPrefersNarrowerLiftedReturnTarget() {
        AssertRuntime(`import System
import Probe
Console.WriteLine(Contracts.LiftedLambda((x int32) -> cast[int32?](x)))
`, "long?\n")
    }

    @Fact
    func StoredDelegateCannotBeWidenedWithoutAnAdapter() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, _) = fixture.Compile(`import System
import Probe
func f() int64? {
    let stored Func[uint32, uint32] = (x uint32) -> x
    return Contracts.NullableLongOnly(stored)
}
`, library: true)
            Assert.NotEqual(0, exit)
        }
    }

    @Fact
    func IncomparableLiftedLambdaReturnTargetsStayAmbiguous() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            // Roslyn C# 13 reports CS0121 for nullable long versus decimal.
            let (exit, log) = fixture.Compile(`import Probe
func f() string -> Contracts.NumericIncomparable((x uint32) -> x)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func NumericLambdaRankingPreservesSymbolicParameterTypes() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
class A { }
class B { }
func f() string -> Dual[A, B]().Numeric(x -> uint32(1))
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
        }
        AssertRuntime(`import System
import Probe
class A { }
Console.WriteLine(Dual[A, A]().Numeric(x -> uint32(1)))
`, "long\n")
    }

    @Fact
    func StaticExtensionEmptyTailKeepsTheReleasedArray() {
        AssertRuntime(`import System
import Probe
class A { }
class B { }
Console.WriteLine(Dual[A, B].BlockPick())
Console.WriteLine(Dual[A, A].BlockPick())
`, "array\narray\n")
    }

    @Fact
    func StringConvertsToNormalFormSpan() {
        AssertRuntime(`import System
import Probe
func first(seed char) char -> Contracts.MapSpan(seed, x -> x, "abc")
Console.WriteLine(first('z'))
`, "a\n")
    }

    @Fact
    func NormalFormSpanPreservesSymbolicElements() {
        AssertRuntime(`import System
import Probe
class Local { }
func name[T](value T) string -> Contracts.TypeName(Span[T]([]T{value}))
Console.WriteLine(Contracts.TypeName(Span[Local]([]Local{Local()})))
Console.WriteLine(name[Local](Local()))
`, "Local\nLocal\n")
    }

    @Fact
    func LargeExpandedTailRanksWithoutRepeatedInference() {
        let values = string.Join(", ", Enumerable.Repeat("1", 200))
        AssertRuntime(`import System
import Probe
Console.WriteLine(Dual[int32, int32](0).Pick(VALUES))
`.Replace("VALUES", values), "array\n")
    }

    @Fact
    func DuplicateFrameworkExtensionMethodsResolve() {
        using let fixture = Fixture(referencePack: true)
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import System.Reflection
Console.WriteLine("abc".AsSpan().Length)
Console.WriteLine(typeof(String).GetCustomAttribute[ObsoleteAttribute]() == nil)
func reflected() Attribute? -> typeof(String).GetCustomAttribute[Attribute]()
`, referencePack: true)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(Encoding.UTF8.GetBytes("3\nTrue\n"), fixture.Run())
        }
    }

    @Fact
    func FixedSymbolicTargetAmbiguitiesStayAmbiguous() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (sameExit, sameLog) = fixture.Compile(`import Probe
class A { }
class B { }
func f() string -> Dual[A, B](0).Same(nil)
`, library: true)
            Assert.NotEqual(0, sameExit)
            Assert.Contains("GS0160", sameLog, StringComparison.Ordinal)
            let (sameTypeExit, sameTypeLog) = fixture.Compile(`import Probe
class A { }
func f() string -> Dual[A, A](0).Same(nil)
`, library: true)
            Assert.NotEqual(0, sameTypeExit)
            Assert.Contains("GS0160", sameTypeLog, StringComparison.Ordinal)
            let (optionalExit, optionalLog) = fixture.Compile(`import Probe
class A { }
class B { }
func f() string -> Dual[A, B](0).PickOptional()
`, library: true)
            Assert.NotEqual(0, optionalExit)
            Assert.Contains("GS0156", optionalLog, StringComparison.Ordinal)
        }
        AssertRuntime(`import System
import Probe
class A { }
class B { }
Console.WriteLine(Dual[A, A](0).PickFixed(nil))
Console.WriteLine(Dual[A, B](0).PickFixed(nil))
Console.WriteLine(Dual[A, A](0).PickOptional(nil))
`, "array\narray\narray\n")
    }

    @Fact
    func RetainingBuilderCannotEscape() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func leak(x int32) Retained[int32] -> Contracts.EchoRetained(x, x)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0219", log, StringComparison.Ordinal)
            let (safeExit, safeLog) = fixture.Compile(`import Probe
func safe(x int32) int32 -> Contracts.EchoRetained(x, x).Length
`, library: true)
            Assert.True(safeExit == 0, "$mode: $safeLog")
        }
    }

    @Fact
    func SymbolicArrayOverloadsWinBeforeCarrierExpansion() {
        AssertRuntime(`import System
import Probe
class A { }
class B { }
func constrained[T IDual[A, B] notnull](x T) string -> x.Pick()
func sameConstraint[T IDual[A, A] notnull](x T) string -> x.Pick()
Console.WriteLine(Contracts.Dual[A, B]())
Console.WriteLine(Dual[A, B]().Kind)
Console.WriteLine(Dual[A, B](0).Pick())
Console.WriteLine(Dual[A, B](0)[0])
Console.WriteLine(Contracts.Dual[A, A]())
Console.WriteLine(Dual[A, A]().Kind)
Console.WriteLine(Dual[A, A](0).Pick())
Console.WriteLine(Dual[A, A](0)[A()])
Console.WriteLine(Dual[A, A](0)[0])
`, "array\narray\narray\narray\narray\narray\narray\narray\narray\n")
    }

    @Fact
    func SymbolicArrayIndexerKeepsTheReleasedNilDiagnostic() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
class A { }
class B { }
func f() string -> Dual[A, B](0)[nil]
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("GS0155", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func EmptyJoinUsesTheReleasedArrayOverload() {
        AssertRuntime(`import System
Console.WriteLine(String.Join(","))
`, "\n")
    }

    @Fact
    func IndexerRejectsNilNonNullableElements() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func f() int32 -> RequiredIndexed()[nil, nil]
`, library: true)
            Assert.True(exit != 0, "$mode: $log")
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func BaseConstructorRejectsNilNonNullableElements() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
class Bad : RequiredBase {
    init() : base(nil, nil) { }
}
`, library: true)
            Assert.True(exit != 0, "$mode: $log")
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
        }
    }

    @Fact
    func NonNullableElementRejectsNil() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import Probe
func f() int32 -> Contracts.Required(nil)
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("(2,38,2,41): error GS0155", log, StringComparison.Ordinal)
        }
    }

    /// Roslyn C# 13 picks `List<int>` for an empty call against `IEnumerable<int>` (#6672),
    /// `List<T>[]` against `IEnumerable<T>[]` (#6708), and `string[][]` against `object[][]`. The array rule follows CLR array covariance
    /// and is used for ranking only; G# still has no array covariance conversion.
    @Fact
    func EmptyCallsPreferTheMoreSpecificCarrier() {
        AssertRuntime(`import System
import System.Collections.Generic
import Probe
Console.WriteLine(Carriers.Empty())
Console.WriteLine(Carriers.Empty(1))
Console.WriteLine(Carriers.Arrays[int32]())
Console.WriteLine(Carriers.Arrays[int32](List[int32]()))
Console.WriteLine(Carriers.Strings())
Console.WriteLine(Carriers.Nested())
`, "list\nlist\nlist[]\nlist[]\nlist[]\nstring[][]\n")
    }

    /// Roslyn C# 13 reports CS0121: neither carrier converts to the other,
    /// value-type element arrays are not covariant, and a non-reference element
    /// conversion (the `Channel<T>` reader projection) does not relate the arrays.
    @Theory
    @InlineData("Carriers.Unrelated()")
    @InlineData("Carriers.Cells()")
    @InlineData("Carriers.Chans()")
    func EmptyCallsWithUnrelatedCarriersRemainAmbiguous(call string) {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile("import Probe\nfunc f() string -> " + call + "\n", library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("App.gs(2,", log, StringComparison.Ordinal)
            Assert.Contains("GS0160", log, StringComparison.Ordinal)
        }
    }

    /// Roslyn C# 13 binds the normal form (with nullability warning CS8620) and does not
    /// fall back to the expanded form. G# reports the nullability mismatch as GS0154.
    @Fact
    func ContainerNullabilityMismatchKeepsTheNormalForm() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System.Collections.Generic
import Probe
func f() string -> Carriers.Normal(List[object?]())
`, library: true)
            Assert.NotEqual(0, exit)
            Assert.Contains("App.gs(3,36,3,51): error GS0154", log, StringComparison.Ordinal)
        }
    }

    private class Fixture : IDisposable {
        private let root string
        prop ContractPath string
        prop OutputPath string
        var ExtraReference string? = nil

        init(referencePack bool = false) {
            root = Path.Combine(AppContext.BaseDirectory, "issue6618-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(root)
            ContractPath = Path.Combine(root, "Probe.dll")
            OutputPath = Path.Combine(root, "App.dll")
            let frameworkReferences = if referencePack {
                ReferenceClosure.RefPackAssemblies()
            } else {
                TrustedPlatformAssemblies()
            }
            let references = frameworkReferences.Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
            let compilation = CSharpCompilation.Create(
                "Probe",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ContractSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let result = compilation.Emit(ContractPath)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        func UseInaccessibleBuilder(friend bool = false) {
            let typesPath = Path.Combine(root, "HiddenTypes.dll")
            let references = TrustedPlatformAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let options = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            let types = CSharpCompilation.Create(
                "HiddenTypes",
                []SyntaxTree{CSharpSyntaxTree.ParseText(HiddenTypesSource)},
                references,
                options
            )
            let typesResult = types.Emit(typesPath)
            Assert.True(typesResult.Success, string.Join(Environment.NewLine, typesResult.Diagnostics))
            let api = CSharpCompilation.Create(
                "HiddenApi",
                []SyntaxTree{CSharpSyntaxTree.ParseText(HiddenApiSource)},
                references.Append(MetadataReference.CreateFromFile(typesPath)),
                options
            )
            let apiPath = Path.Combine(root, "HiddenApi.dll")
            let apiResult = api.Emit(apiPath)
            Assert.True(apiResult.Success, string.Join(Environment.NewLine, apiResult.Diagnostics))
            let friendAttribute = if friend {
                "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"App\")]\n"
            } else {
                ""
            }
            let hiddenSource = HiddenTypesSource
                .Replace("namespace Probe", friendAttribute + "namespace Probe")
                .Replace("public static class HiddenContainer", "internal static class HiddenContainer")
            let hiddenTypes = CSharpCompilation.Create(
                "HiddenTypes",
                []SyntaxTree{CSharpSyntaxTree.ParseText(hiddenSource)},
                references,
                options
            )
            let hiddenResult = hiddenTypes.Emit(typesPath)
            Assert.True(hiddenResult.Success, string.Join(Environment.NewLine, hiddenResult.Diagnostics))
            ContractPath = apiPath
            ExtraReference = typesPath
        }

        func Compile(source string, library bool = false, referencePack bool = false)(int32, string) {
            let sourcePath = Path.Combine(root, "App.gs")
            File.WriteAllText(sourcePath, source)
            let args = List[string]{
                "/out:" + OutputPath,
                "/assemblyname:App",
                if library { "/target:library" } else { "/target:exe" },
                "/targetframework:net10.0",
                "/reference:" + ContractPath
            }
            if ExtraReference != nil {
                args.Add("/reference:" + ExtraReference)
            }
            let frameworkReferences = if referencePack {
                ReferenceClosure.RefPackAssemblies()
            } else {
                TrustedPlatformAssemblies()
            }
            args.AddRange(frameworkReferences.Select((path string) -> "/reference:" + path))
            args.Add(sourcePath)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exit int32
            try {
                exit = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (exit, stdout.ToString() + stderr.ToString())
        }

        func Run() []uint8 {
            File.WriteAllText(Path.ChangeExtension(OutputPath, "runtimeconfig.json"), `{
  "runtimeOptions": { "tfm": "net10.0", "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" } }
}`)
            let info = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            info.ArgumentList.Add("exec")
            info.ArgumentList.Add(OutputPath)
            using let process = Process.Start(info)!!
            let output = process.StandardOutput.ReadToEnd()
            let error = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, error)
            return Encoding.UTF8.GetBytes(output.Replace("\r\n", "\n"))
        }

        func Dispose() {
            Directory.Delete(root, recursive: true)
        }
    }

    @CollectionDefinition("Issue6618Console", DisableParallelization = true)
    class ConsoleCollection { }

    shared {
        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            return if string.IsNullOrEmpty(tpa) {
                Enumerable.Empty[string]()
            } else {
                tpa.Split(Path.PathSeparator).Where(File.Exists)
            }
        }

        private const HiddenTypesSource string = `using System;
using System.Collections;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
namespace Probe {
 [CollectionBuilder(typeof(HiddenContainer.Builder), "Create")]
 public class HiddenBag<T> : IEnumerable<T> {
   public IEnumerator<T> GetEnumerator() => ((IEnumerable<T>)Array.Empty<T>()).GetEnumerator();
   IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public static class HiddenContainer { public static class Builder { public static HiddenBag<T> Create<T>(ReadOnlySpan<T> xs) => new(); } }
}`
        private const HiddenApiSource string = `namespace Probe { public class HiddenIndexer { public int this[int first, params HiddenBag<int> xs] => 0; } public static class HiddenContracts { public static int Hidden(params HiddenBag<int> xs) => 0; } }`

        private const ContractSource string = `using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;
namespace Probe {
 [CollectionBuilder(typeof(BagBuilder), "Create")]
 public class Bag<T> : IEnumerable<T> {
   readonly T[] values;
   public Bag(T[] values) { this.values = values; }
   public IEnumerator<T> GetEnumerator() => ((IEnumerable<T>)values).GetEnumerator();
   IEnumerator IEnumerable.GetEnumerator() => values.GetEnumerator();
   public int Length => values.Length;
   public T this[int index] => values[index];
 }
 public static class BagBuilder { public static Bag<T> Create<T>(ReadOnlySpan<T> items) => new(items.ToArray()); }
 [CollectionBuilder(typeof(GeneralBuilders), "Create")]
 public class Line : IEnumerable<char> {
   internal Line(string text) => Text = text;
   public string Text { get; }
   public IEnumerator<char> GetEnumerator() => ((IEnumerable<char>)Text).GetEnumerator();
   IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 [CollectionBuilder(typeof(GeneralBuilders), "Create")]
 public class BuiltPair<T,U> : IEnumerable<U> {
   internal BuiltPair(string text) => Text = text;
   public string Text { get; }
   public IEnumerator<U> GetEnumerator() { yield break; }
   IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 [CollectionBuilder(typeof(GeneralBuilders), "CreateView")]
 public interface BuiltView : IEnumerable<int> { string Text { get; } }
 public struct ViewValue(string text) : BuiltView {
   public string Text => text;
   public IEnumerator<int> GetEnumerator() { yield break; }
   IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public static class GeneralBuilders {
   public static Line Create(ReadOnlySpan<char> items) => new(items.ToString());
   public static Line Create(ReadOnlySpan<string> items) => throw new InvalidOperationException();
   public static BuiltPair<T,U> Create<T,U>(ReadOnlySpan<T> items) => throw new InvalidOperationException();
   public static BuiltPair<T,U> Create<T,U>(ReadOnlySpan<U> items) =>
      new(typeof(T).Name + ":" + typeof(U).Name + ":" + items.Length);
   public static ViewValue CreateView(ReadOnlySpan<int> items) => new("view:" + items.Length);
   public static BothForms<T> CreateBoth<T>(ReadOnlySpan<T> items) => new() { Text = "builder:" + string.Join(",", items.ToArray()) };
 }
 [CollectionBuilder(typeof(GeneralBuilders), "CreateBoth")]
 public class BothForms<T> : IEnumerable<T> {
   public string Text = "ctor";
   public void Add(T value) => Text += ":add " + value;
   public IEnumerator<T> GetEnumerator() { yield break; }
   IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 [CollectionBuilder(typeof(RetainedBuilder), "Create")]
 public readonly ref struct Retained<T> : IEnumerable<T> {
  private readonly ReadOnlySpan<T> values;
  public Retained(ReadOnlySpan<T> values) => this.values = values;
  public int Length => values.Length;
  IEnumerator<T> IEnumerable<T>.GetEnumerator() => throw new NotSupportedException();
  IEnumerator IEnumerable.GetEnumerator() => throw new NotSupportedException();
 }
 public static class RetainedBuilder { public static Retained<T> Create<T>(ReadOnlySpan<T> values) => new(values); }
 public interface IDual<T, U> {
  string Pick(params T[] xs);
  string Pick(params ReadOnlySpan<U> xs);
 }
 public class Dual<T, U> {
  public string Kind;
  public Dual(int marker) => Kind = "fixed";
  public Dual(params T[] xs) => Kind = "array";
  public Dual(params ReadOnlySpan<U> xs) => Kind = "span";
  public string Same(T? first) => "first";
  public string Same(U? first) => "second";
  public string Mixed(T[]? first, params int[] xs) => "array";
  public string Mixed(IEnumerable<U>? first, params ReadOnlySpan<int> xs) => "span";
  public string PickFixed(T? first, params int[] xs) => "array";
  public string PickFixed(U? first, params ReadOnlySpan<int> xs) => "span";
  public string PickOptional(T? first = default, params int[] xs) => "array";
  public string PickOptional(U? first = default, params ReadOnlySpan<int> xs) => "span";
  public string Pick(params T[] xs) => "array";
  public string Pick(params ReadOnlySpan<U> xs) => "span";
  public string Numeric(Func<T, long> f) => "long";
  public string Numeric(Func<U, decimal> f) => "decimal";
  public string this[params T[] xs] => "array";
  public string this[params ReadOnlySpan<U> xs] => "span";
  public string this[int marker, params T[] xs] => "array";
  public string this[int marker, params ReadOnlySpan<U> xs] => "span";
 }

 public class Extended { public int Last; }
 public static class Extensions {
  extension(Extended e) {
   public int this[params List<int> xs] { get => xs[0] + xs[1]; set => e.Last = xs[0] + xs[1] + value; }
  }
 }
 public interface IOptionalIndexer { int this[int key, int fallback = 0, params List<int> xs] { get; } }
 public class OptionalIndexer : IOptionalIndexer { public int this[int key, int fallback = 0, params List<int> xs] => key + fallback + xs.Count; }
 public class GenericIndexer<T> { public string this[params T[] xs] => "array"; public string this[params ReadOnlySpan<T> xs] => "span"; }
 public class WriteOnlyExtended { public string Last = ""; }
 public static class MoreExtensions {
  extension<T>(List<T>) { public static int CountItems(params ReadOnlySpan<T> xs) => xs.Length; }
  extension<T, U>(Dual<T, U>) {
   public static string BlockPick(params T[] xs) => "array";
   public static string BlockPick(params ReadOnlySpan<U> xs) => "span";
  }
  extension(WriteOnlyExtended x) {
   public int this[params int[] xs] { set => x.Last = "array:" + value; }
   public int this[params ReadOnlySpan<int> xs] { set => x.Last = "span:" + value; }
  }
 }
 public class NullableIndexed { public int this[params List<string?> xs] => xs.Count; }
 public class RequiredIndexed { public int this[params List<string> xs] => xs.Count; }
 public class FixedArrayIndexed { public int this[int first, params int[] xs] => first + xs.Length; }
 public class FixedIndexed { public int this[int first, params List<int> xs] => first + xs.Count; }
 public class Indexed { public int Last; public int this[params List<int> xs] { get => xs.Count == 0 ? 0 : xs[0] + xs[1]; set => Last = xs[0] + xs[1] + value; } }
 public class FormatBase { public string Value; public FormatBase(params ReadOnlySpan<FormattableString> xs) { Value = xs[0].ToString(); } }
 public class GenericBase<T> { public string Value; public GenericBase(params List<T> xs) { Value = typeof(T).Name; } }
 public class DefaultsBase { public string Value; public DefaultsBase(params ReadOnlySpan<int> xs) { Value = string.Join(",", xs.ToArray()); } }
 public class RefDefaultsBase { public string Value; public RefDefaultsBase(params List<string?> xs) { Value = Contracts.Show(xs); } }
 public class RequiredBase { public RequiredBase(params List<string> xs) { } }
 public class NullableBase { public int Value; public NullableBase(params List<string?> xs) { Value = xs.Count; } }
 public class Base { public int Value; public Base(params List<int> xs) { Value = xs.Count == 0 ? 0 : xs[0] + xs[1]; } }
 public class AddBag<T> : IEnumerable<T> {
  readonly List<T> values = new();
  public void Add(T value) { values.Add(value); }
  public IEnumerator<T> GetEnumerator() => values.GetEnumerator();
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
  public int Count => values.Count;
 }
 public class OriginalAdd : IEnumerable<object> {
  public readonly List<string> Items = new();
  public void Add(object x) => Items.Add("object");
  public void Add(string x) => Items.Add("string");
  public IEnumerator<object> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class OptionalAdd : IEnumerable<int> {
  public string Last;
  public OptionalAdd(string prefix = "ctor") => Last = prefix;
  public void Add(int item, string suffix = "add") => Last += ":" + item + ":" + suffix;
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class UntypedAdd : IEnumerable {
  public string Last = "";
  public void Add(object x) => Last = "object";
  public void Add(string x) => Last = "string";
  IEnumerator IEnumerable.GetEnumerator() { yield break; }
 }
 public class BaseAdds : IEnumerable<object> {
  public string Text = "";
  public void Add(string value) => Text += "base;";
  public IEnumerator<object> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class DerivedAdds : BaseAdds {
  public void Add(object value) => Text += "derived;";
 }
 public class SlotAdds<T> : IEnumerable<object> {
  public string Text = "";
  public virtual void Add(object value) => Text += "base.obj;";
  public virtual void Add(string value) => Text += "base.str;";
  public void Add(int value) => Text += "base.int;";
  public IEnumerator<object> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class OverrideAdds : SlotAdds<int> {
  public override void Add(object value) => Text += "override.obj;";
 }
 public abstract class IntermediateAdds : SlotAdds<int> { }
 public class OverrideBothAdds : IntermediateAdds {
  public override void Add(object value) => Text += "both.obj;";
  public override void Add(string value) => Text += "both.str;";
 }
 public class MiddleAdds<T> : SlotAdds<T> {
  public override void Add(object value) => Text += "middle.obj;";
 }
 public class MiddleOverrideAdds : MiddleAdds<int> {
  public void Add(long value) => Text += "leaf.long;";
 }
 public class InterpolatedAdds : IEnumerable<IFormattable> {
  public string Text = "";
  public void Add(string value) => Text += "string:" + value + ";";
  public void Add(IFormattable value) => Text += "formattable:" + value + ";";
  public IEnumerator<IFormattable> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class ArrayAdd : IEnumerable<int> {
  public string Text = "";
  public void Add(params int[] values) => Text += values.Length + ":" + values[0] + ";";
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class FixedArrayAdd : IEnumerable<int> {
  public string Text = "";
  public void Add(int value, params string[] rest) => Text += value + ":" + rest.Length + ";";
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class ArrayCtor : IEnumerable<int> {
  public string Text;
  public ArrayCtor(params string[] values) => Text = "ctor:" + values.Length + ";";
  public void Add(int value) => Text += value + ";";
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class AddWide : IEnumerable<int> {
  public readonly List<string> Items = new();
  public void Add(object value) { Items.Add(value == null ? "null" : value.ToString()); }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public struct AddCounter : IEnumerable<int> {
  public int Total;
  public void Add(int value) { Total += value; }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class AddBase { public string Value; public AddBase(params AddBag<int> xs) { Value = string.Join(",", xs); } }
 public class AddIndexed { public int this[int first, params AddBag<int> xs] => first + xs.Count; }
 public class TraceBag : IEnumerable<int> {
  public TraceBag() { Console.WriteLine("ctor"); }
  public void Add(int value) { Console.WriteLine("add" + value); }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class PrivateAdd : IEnumerable<int> {
  public string Last = "";
  private void Add(int value) { Last = "int"; }
  public void Add(object value) { Last = "object"; }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class WidestAdd : IEnumerable<int> {
  public string Last = "";
  public void Add(long value) { Last = "long"; }
  public void Add(object value) { Last = "object"; }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class GenericAdd : IEnumerable<int> {
  public readonly List<int> Items = new();
  public void Add<T>(T value) { Items.Add(Convert.ToInt32(value)); }
  public IEnumerator<int> GetEnumerator() => Items.GetEnumerator();
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class MismatchBag<T> : IEnumerable<int> {
  public readonly List<int> Items = new();
  public void Add(int value) { Items.Add(value); }
  public IEnumerator<int> GetEnumerator() => Items.GetEnumerator();
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class GenericOrString : IEnumerable<string> {
  public string Last = "";
  public void Add(string value) { Last = "string"; }
  public void Add<T>(T value) { Last = "generic"; }
  public IEnumerator<string> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class Multi<T, U> : IEnumerable<U> {
  public void Add(U value) { }
  public IEnumerator<U> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class SpecificBag : IEnumerable<int> {
  public void Add(int value) { }
  public IEnumerator<int> GetEnumerator() { yield break; }
  IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
 }
 public class NullableArrayIndex {
  public string this[Type type, params IEnumerable<int> items] => "collection";
  public string this[object type, object other = null, params int?[] items] => "array";
 }
 public enum SpanChoice { A }
 public class SpanReceiver {
  public string Pick(ReadOnlySpan<string> items) => "span";
  public string Pick(object items) => "object";
 }
 public static class Contracts {
  public static string RefChoice(ref int value, int addend) => "concrete";
  public static string RefChoice<T>(ref T value, T addend) => "generic";
  public static string RefChoice(this string receiver, ref int value) => "concrete";
  public static string RefChoice<T>(this string receiver, ref T value) => "generic";
  public static string OutChoice(string key, out int value) { value = 1; return "concrete"; }
  public static string OutChoice<T>(string key, out T value) { value = default; return "generic"; }
  public static string ReadonlyConstraintChoice<T>(short? value, in T storage, long tail) => "unconstrained";
  public static string ReadonlyConstraintChoice<T>(T? value, in T storage, uint tail) where T : struct => "constrained";
  public static string ContextualOptional(int? value, Func<int, int> callback, int tail = 7) => "optional";
  public static string ContextualOptional(double value, Func<int, int> callback, params object[] tail) => "params";
  public static string ContextualOnly(Func<string, string> callback, string tail = "") => "optional";
  public static string ContextualOnly(Func<int, object> callback, params ReadOnlySpan<int> tail) => "params";
  public static string ContextualAsync(DateTime? value, Func<System.Threading.Tasks.Task<int>> callback, int tail = 7) => "optional";
  public static string ContextualAsync(object value, Func<System.Threading.Tasks.Task<int>> callback, params object[] tail) => "params";
  public static string ContextualDelegate(MulticastDelegate value, Action<int> callback) => "multicast";
  public static string ContextualDelegate(Delegate value, Action<int> callback) => "delegate";
#nullable disable
  public static string SpanTail(string[] items, params ReadOnlySpan<int> tail) => "array";
  public static string SpanTail(ReadOnlySpan<string> items, params int[] tail) => "span";
#nullable enable
  public static string SpanAgainstEnumerable(Span<int> items, in List<int> values) => "span";
  public static string SpanAgainstEnumerable<T>(IEnumerable<int> items, IEnumerable<T> values) => "enumerable";
  public static string ArrayOrSpan<T>(T value, params object[] items) => "array";
  public static string ArrayOrSpan<T>(ReadOnlySpan<T> value, System.Threading.CancellationToken token = default) => "span";
  public static string BoxedCallback(Func<int> callback, object value, object tail = null) => "exact";
  public static string BoxedCallback(Func<object> callback, double value, int? tail = null) => "wider";
  public static string BoxedCallback(Func<object> callback, float value) => "boxed";
  public static string CrossedSpan(SpanChoice? value, Span<int> items, object tail = null) => "span";
  public static string CrossedSpan(object value, ReadOnlySpan<int> items, int? tail = null) => "readonly";
  public static string CrossedSpan<T>(this NullableArrayIndex receiver, T items, IEnumerable<char> text) => "other";
  public static string CrossedSpan<T>(this NullableArrayIndex receiver, ReadOnlySpan<string> items, T text) => "readonly";
  public static string ContextualCarrier(params object[] items) => "array";
  public static string ContextualCarrier(Func<int, object> f, params ReadOnlySpan<int> items) => "span";
  public static string ReleasedCarrier<T>(T value, params int?[] items) => "array";
  public static string ReleasedCarrier<T>(T value, params List<int> items) => "list";
  public static string CarrierBreaksArrayTie(params IComparable[] items) => "comparable";
  public static string CarrierBreaksArrayTie(params IFormattable[] items) => "formattable";
  public static string CarrierBreaksArrayTie(params ReadOnlySpan<uint> items) => "span";
  public static string F2(int? a, int b = 7) => "nullable+optional";
  public static string F2(double a, params string[] b) => "double+params";
  public static string G2(int? a, int b = 7) => "nullable+optional";
  public static string G2(long a, params string[] b) => "long+params";
  public static string ByteOrExpanded(byte a) => "byte";
  public static string ByteOrExpanded(params object[] a) => "expanded";
  public static string SpanOrExpanded(ReadOnlySpan<int> a) => "span";
  public static string SpanOrExpanded(IEnumerable<int> a, params string[] b) => "expanded";
  public static string DelegateBase(MulticastDelegate a) => "multicast";
  public static string DelegateBase(Delegate a) => "delegate";
  public static string NullableOrExpanded(long? a) => "nullable-long";
  public static string NullableOrExpanded(decimal? a, params object[] b) => "expanded";
  public static string FuncOrExpanded(Func<int, long> a) => "func";
  public static string FuncOrExpanded(Delegate a, params object[] b) => "expanded";
  public static string FixedPairOrExpanded(byte a, string b) => "fixed";
  public static string FixedPairOrExpanded(object a, params object[] b) => "expanded";
  public static string Original(params OriginalAdd xs) => string.Join(",", xs.Items);
  public static string Optional(params OptionalAdd xs) => xs.Last;
  public static string Untyped(params UntypedAdd xs) => xs.Last;
  public static Line GetLine() => new("normal");
  public static string LineItems(params Line xs) => xs.Text;
  public static string PairItems<T,U>(params BuiltPair<T,U> xs) => xs.Text;
  public static string NullablePair(params BuiltPair<string,string?> xs) => xs.Text;
  public static string NonNullablePair(params BuiltPair<string?,string> xs) => xs.Text;
  public static string ViewItems(params BuiltView xs) => xs.Text;
  public static string DerivedAdds(params DerivedAdds xs) => xs.Text;
  public static string InStorage(in object first, in object second, params DerivedAdds xs) => $"{first}:{second}:{xs.Text}";
  public static string InCopy(in string first, in string second, params OriginalAdd xs) => $"{first}:{second}:{string.Join(",", xs.Items)}";
  public static string OverrideAdds(params OverrideAdds xs) => xs.Text;
  public static string OverrideBothAdds(params OverrideBothAdds xs) => xs.Text;
  public static string MiddleOverrideAdds(params MiddleOverrideAdds xs) => xs.Text;
  public static string InterpolatedAdds(params InterpolatedAdds xs) => xs.Text;
  public static string ArrayAdd(params ArrayAdd xs) => xs.Text;
  public static string FixedArrayAdd(params FixedArrayAdd xs) => xs.Text;
  public static string ArrayCtor(params ArrayCtor xs) => xs.Text;
  public static string BothForms(params BothForms<int> xs) => xs.Text;
  public static string RequiredFixed(object x) => "object";
  public static string AddItems(params AddBag<int> xs) => xs.Count + ":" + string.Join(",", xs);
  public static string AddStrings(params AddBag<string> xs) => string.Join(",", xs);
  public static string AddWiden(params AddWide xs) => string.Join(",", xs.Items);
  public static int AddStruct(params AddCounter xs) => xs.Total;
  public static int OrderAdd(int a, int b, params AddBag<int> xs) => a * 10 + b;
  public static int Arg(int x) { Console.WriteLine("arg" + x); return x; }
  public static void TraceAdd(int a, int b, params TraceBag xs) { Console.WriteLine("call"); }
  public static string PickPrivate(params PrivateAdd xs) => xs.Last;
  public static string PickNonGeneric(params GenericOrString xs) => xs.Last;
  public static string RankMulti(params Multi<int, string> xs) => "bag";
  public static string RankMulti(params IEnumerable<string> xs) => "enumerable";
  public static string NullableSecond(params Multi<string, string?> xs) => "second";
  public static string NullableFirst(params Multi<string?, string> xs) => "first";
  public static string AddGenericMethod(params GenericAdd xs) => string.Join(",", xs.Items);
  public static string Mismatched(params MismatchBag<string> xs) => string.Join(",", xs.Items);
  public static string MismatchedGeneric<T>(params MismatchBag<T> xs) => typeof(T).Name + ":" + string.Join(",", xs.Items);
  public static string RankMismatched(params MismatchBag<string> xs) => "bag";
  public static string RankMismatched(params long[] xs) => "array";
  public static string PickWidest(params WidestAdd xs) => xs.Last;
  public static string PickBag(params SpecificBag xs) => "bag";
  public static string PickBag(params IEnumerable<int> xs) => "enumerable";
  public static AddBag<int> GetAddBag() { var bag = new AddBag<int>(); bag.Add(8); bag.Add(9); return bag; }
  public static int AddGeneric<T>(params AddBag<T> xs) => xs.Count;
  public static string AddOrArray(params int[] xs) => "array";
  public static string AddOrArray(params AddBag<string> xs) => "add";
  public static string RequiredFixed(int x, int y, params int[] tail) => "wrong";
  public static string RequiredOptional(int x, int y = 0, params int[] tail) => "optional";
  public static int RequiredSpan(int x, params ReadOnlySpan<int> tail) => x;
  public static string FixedExpanded(int first, params int[] tail) => "fixed-array";
  public static string FixedExpanded(params ReadOnlySpan<int> tail) => "span";
  public static string NonGenericExpanded<T>(T first, params T[] tail) => "generic-fixed";
  public static string NonGenericExpanded(params int[] tail) => "non-generic";
  public static string InOrExpanded(in int value) => "in";
  public static string InOrExpanded(params ReadOnlySpan<int> tail) => "span";
  public static string SymbolicOrObject<T>(params T[] tail) => "wrong";
  public static string SymbolicOrObject<T>(object value) => "object";
  public static string ObjectOrArray(object x) => "object";
  public static string ObjectOrArray(params int[] xs) => "array";
  public static string ObjectOrSpan(object x) => "object";
  public static string ObjectOrSpan(params ReadOnlySpan<int> xs) => "span";
  public static string LongOrArray(long x) => "long";
  public static string LongOrArray(params int[] xs) => "array";
  public static string GenericOrArray<T>(T x) => "generic";
  public static string GenericOrArray(params int[] xs) => "array";
  public static string OptionalOrArray(int x, int y = 0) => "normal";
  public static string OptionalOrArray(params int[] xs) => "array";
  public static string CrossedConversions(int a, object b) => "normal";
  public static string CrossedConversions(object a, int b, params int[] tail) => "expanded";
  public static string SignedLambda(Func<uint, long> f) => "long";
  public static string SignedLambda(Func<uint, ulong> f) => "ulong";
  public static string LiftedLambda(Func<int, long?> f) => "long?";
  public static string LiftedLambda(Func<int, double?> f) => "double?";
  public static string NumericDelegate(Func<uint, long> f) => "long";
  public static string NumericDelegate(Func<uint, decimal> f) => "decimal";
  public static string NumericDelegate(Func<uint, decimal?> f) => "nullable decimal";
  public static string DecimalDelegate(Func<uint, decimal> f) => "decimal";
  public static string DecimalDelegate(Func<uint, decimal?> f) => "nullable decimal";
  public static long? NullableLongOnly(Func<uint, long?> f) => f(7);
  public static string NumericIncomparable(Func<uint, long?> f) => "nullable long";
  public static string NumericIncomparable(Func<uint, decimal> f) => "decimal";
  public static R Map<T, R>(Func<T, R> f, params List<T> xs) => f(xs[0]);
  public static R MapSequence<T, R>(Func<T, R> f, params IEnumerable<T> xs) => f(System.Linq.Enumerable.First(xs));
  public static string ShapeSpan<T, R>(T seed, Func<T, R> f, params ReadOnlySpan<T> xs) => typeof(T).Name + "/" + typeof(R).Name + "/" + xs.Length;
  public static string ShapeSeq<T, R>(T seed, Func<T, R> f, params IEnumerable<T> xs) => typeof(T).Name + "/" + typeof(R).Name + "/" + System.Linq.Enumerable.Count(xs);
  public static string ShapeList<T, R>(T seed, Func<T, R> f, params List<T> xs) => typeof(T).Name + "/" + typeof(R).Name + "/" + xs.Count;
  public static string ShapeArr<T, R>(T seed, Func<T, R> f, params T[] xs) => typeof(T).Name + "/" + typeof(R).Name + "/" + xs.Length;
  public static R MapSpan<T, R>(T seed, Func<T, R> f, params ReadOnlySpan<T> xs) => f(xs[0]);
  public static R MapSeedSequence<T, R>(T seed, Func<T, R> f, params IEnumerable<T> xs) => f(System.Linq.Enumerable.First(xs));
  public static R MapNested<T, R>(T seed, Func<T, R> f, params ReadOnlySpan<IEnumerable<T>> xs) => f(System.Linq.Enumerable.First(xs[0]));
  public static string NormalChoice<T, U>(IEnumerable<U>? first, U second, params T[] xs) => "first";
  public static string OmitGeneric<T>(T x, int y = 0) => "int";
  public static string OmitGeneric<T>(T x, string y = "") => "string";
  public static string OmitMixed<T>(T x, int y = 0) => "generic";
  public static string OmitMixed(int x, string y = "") => "nongeneric";
  public static string TailMixed<T>(T a, params T[] xs) => "generic";
  public static string TailMixed(int a, params string[] xs) => "nongeneric";
  public static string TailCarrier(int a, params int[] xs) => "array";
  public static string TailCarrier(int a, params ReadOnlySpan<int> xs) => "span";
  public static string TailElement(int a, params int[] xs) => "int";
  public static string TailElement(int a, params string[] xs) => "string";
  public static string OmitSpecific<T>(T x, IEnumerable<T>? y = null) => "enumerable";
  public static string OmitSpecific<T>(T x, List<T>? y = null) => "list";
  public static string TailSpecific<T>(T x, params IEnumerable<T> ys) => "enumerable";
  public static string TailSpecific<T>(T x, params List<T> ys) => "list";
  public static string NamedAmbiguous<T>(T a, object b, int unused = 0) => "first";
  public static string NamedAmbiguous<T>(string unused = "", T a = default!, object b = null!) => "second";
  public static string NamedSpecific<T>(T a, object b) => "open";
  public static string NamedSpecific<T>(object b, List<T> a) => "list";
  public static string NormalChoice<T, U>(IEnumerable<T>? first, U second, params T[] xs) => "second";
  public static int PlusOne(int x) => x + 1;
  public static int Apply(params ReadOnlySpan<Func<int, int>> fs) => fs[0](41);
  public static T ApplyGeneric<T>(T value, params ReadOnlySpan<Func<T, T>> fs) => fs[0](value);
  public static string Format(params ReadOnlySpan<FormattableString> fs) => fs[0].ToString();
  public static int Trace(int x) { Console.WriteLine(x); return x; }
  public static int OrderList(int a, int b, params List<int> xs) => a * 10 + b;
  public static int OrderSpan(int a, int b, params ReadOnlySpan<int> xs) => a * 10 + b;
  public static int OrderBag(int a, int b, params Bag<int> xs) => a * 10 + b;
  public static int OrderInterface(int a, int b, params ICollection<int> xs) => a * 10 + b;
  public static int Read(params ReadOnlySpan<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] : 0);
  public static int Write(params Span<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] : 0);
  public static string Pick(params int[] xs) => "array";
  public static string Pick(params ReadOnlySpan<int> xs) => "read";
  public static int Generic<T>(params ReadOnlySpan<T> xs) => xs.Length;
  public static int ElementArr<T>(params T[] xs) => xs.Length;
  public static string Show(IEnumerable<string?> xs) => string.Join(",", System.Linq.Enumerable.Select(xs, x => x ?? "null"));
  public static string Defaults(params ReadOnlySpan<int> xs) => "span:" + string.Join(",", xs.ToArray());
  public static string DefaultsArr(params int[] xs) => "arr:" + string.Join(",", xs);
  public static string DefaultsList(params List<int> xs) => "list:" + string.Join(",", xs);
  public static string RefDefaults(params ReadOnlySpan<string?> xs) => "span:" + Show(xs.ToArray());
  public static string RefDefaultsArr(params string?[] xs) => "arr:" + Show(xs);
  public static string RefDefaultsList(params List<string?> xs) => "list:" + Show(xs);
  public static int ElementList<T>(params List<T> xs) => xs.Count;
  public static int ElementSeq<T>(params IEnumerable<T> xs) => System.Linq.Enumerable.Count(xs);
  public static int Nullable(params ReadOnlySpan<string?> xs) => xs.Length;
  public static ImmutableArray<int> GetImmutable() => ImmutableArray.Create(4, 5);
  public static int Immutable(params ImmutableArray<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] + xs[1] : 0);
  public static IEnumerable<int> GetSequence() => new int[] { 6, 7 };
  public static int Sequence(params IEnumerable<int> xs) { int n = 0, sum = 0; foreach (var x in xs) { n++; sum += x; } return n * 100 + sum; }
  public static List<int> GetList() => new() { 2, 3 };
  public static int ReadOnlyCollection(params IReadOnlyCollection<int> xs) => xs.Count;
  public static int ReadOnlyList(params IReadOnlyList<int> xs) => xs.Count;
  public static int MutableList(params IList<int> xs) { xs.Add(1); return xs.Count; }
  public static int ListItems(params List<int> xs) => xs.Count * 100 + (xs.Count > 0 ? xs[0] + xs[1] : 0);
  public static int Required(params ReadOnlySpan<string> xs) => xs.Length;
  public static int Mutable(params ICollection<int> xs) { xs.Add(1); return xs.Count * 100 + (xs is List<int> ? 6 : 0); }
  public static string PickBoth(params ReadOnlySpan<int> xs) => "read";
  public static string PickBoth(params Span<int> xs) => "write";
  public static string CSharpPickBoth() => PickBoth(1, 2);
  public static string Dual<T, U>(params T[] xs) => "array";
  public static string Dual<T, U>(params ReadOnlySpan<U> xs) => "span";
  public static int GenericBuilder<T>(params Bag<T> xs) => xs.Length;
  public static string TypeName<T>(params ReadOnlySpan<T> xs) => typeof(T).Name;
  public static string BuilderTypeName<T>(params Bag<T> xs) => typeof(T).Name;
  public static Bag<int> GetBuilder() => new(new int[] { 8, 9 });
  public static int Builder(params Bag<int> xs) => xs.Length * 100 + (xs.Length > 0 ? xs[0] + xs[1] : 0);
  public static ReadOnlySpan<int> Echo([System.Diagnostics.CodeAnalysis.UnscopedRef] params ReadOnlySpan<int> xs) => xs;
  public static Retained<int> EchoRetained([System.Diagnostics.CodeAnalysis.UnscopedRef] params Retained<int> xs) => xs;
 }
 public struct Token { public int Value; public static implicit operator Token(int x) => new Token { Value = x }; }
 public static class Rank {
  public static string F(int a, object b, params int[] tail) => "array";
  public static string F(object a, params ReadOnlySpan<int> tail) => "span";
  public static string G(int a, int b, params int[] tail) => "array";
  public static string G(object a, params ReadOnlySpan<int> tail) => "span";
  public static string Pick(IComparable x) => "comparable";
  public static string Pick(params ReadOnlySpan<Token> xs) => "span";
  public static string Choose(object x) => "object";
  public static string Choose(params ReadOnlySpan<Token> xs) => "span:" + xs[0].Value;
 }
 public class RefRank { public string Kind; public RefRank(long x, params int[] t) => Kind = "value"; public RefRank(ref readonly long x, params int[] t) => Kind = "rr"; }
 public class InRank { public string Kind; public InRank(long x, params int[] t) => Kind = "value"; public InRank(in long x, params int[] t) => Kind = "in"; }
 public class DefaultRank { public string Kind; public DefaultRank(params string?[] xs) => Kind = "string"; public DefaultRank(params object?[] xs) => Kind = "object"; }
 public static class NullTargetRank { public static string M(int? x) => "int?"; public static string M(object? x) => "object"; public static string A(int? x) => "int?"; public static string A(string? x) => "string"; }
 public class DefaultFixedRank { public string Kind; public DefaultFixedRank(string? a, params int[] xs) => Kind = "string"; public DefaultFixedRank(object? a, params int[] xs) => Kind = "object"; }
 public class DefaultListBase { public string Kind; public DefaultListBase(List<int>? xs) => Kind = xs == null ? "null" : "list"; }
 public class DefaultValueBase { public string Kind; public DefaultValueBase(int x, string? s) => Kind = x + ":" + (s ?? "null"); }
 public static class Carriers {
  public static string Normal(params List<object> xs) => "normal:" + xs.Count;
  public static string Empty(params List<int> xs) => "list";
  public static string Empty(params IEnumerable<int> xs) => "enumerable";
  public static string Arrays<T>(params IEnumerable<T>[] xs) => "enumerable[]";
  public static string Arrays<T>(params List<T>[] xs) => "list[]";
  public static string Strings(params IEnumerable<string>[] xs) => "enumerable[]";
  public static string Strings(params List<string>[] xs) => "list[]";
  public static string Unrelated(params List<string>[] xs) => "list[]";
  public static string Unrelated(params HashSet<string>[] xs) => "set[]";
  public static string Cells(params Cell[] xs) => "cell[]";
  public static string Cells(params IComparable[] xs) => "comparable[]";
  public static string Chans(params System.Threading.Channels.Channel<int>[] xs) => "channel[]";
  public static string Chans(params System.Threading.Channels.ChannelReader<int>[] xs) => "reader[]";
  public static string Nested(params string[][] xs) => "string[][]";
  public static string Nested(params object[][] xs) => "object[][]";
 }
 public struct Cell : IComparable { public int CompareTo(object? other) => 0; }
}`
    }
}
