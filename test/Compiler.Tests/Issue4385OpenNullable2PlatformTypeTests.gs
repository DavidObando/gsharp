package GSharp.Compiler.Tests

import System
import System.IO
import System.Text
import Xunit

/// Issue #4385 / ADR-0193: an in-scope unconstrained (or unknown-kind:
/// `notnull`, interface-only) type parameter substituted into an imported
/// `[Nullable(2)]` open slot binds as the platform type `U!`.
class Issue4385OpenNullable2PlatformTypeTests {
    @Fact
    func OpenNullable2_OverUnconstrainedTypeParameter_ChecksReferenceAndAllowsValueTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385;
public interface ITagged { string Tag { get; } }
public sealed class Box<T> {
    private readonly T? _value;
    public Box(T? value) { _value = value; }
    public T? MaybeGet() => _value;
    public void ReadOut(out T? value) { value = _value; }
}
public static class Sink {
    public static string Accept<T>(T? value) => value == null ? "NULL" : value.ToString() ?? "";
}
`, "Imports4385")
        let source = `import Imports4385
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

struct Pair {
    var A int32
}

class TaggedItem : ITagged {
    prop Tag string { get; }
    init(tag string) { Tag = tag }
}

struct TaggedStruct : ITagged {
    var Code int32
    prop Tag string -> "S" + Code.ToString()
}

func FirstRequired[U](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstAsObject[U](xs IEnumerable[U]) object -> xs.FirstOrDefault()

func FirstToString[U](xs IEnumerable[U]) string? -> xs.FirstOrDefault().ToString()

func FirstNotNullConstraint[U notnull](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstInterfaceConstraint[U ITagged](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstExplicitBang[U](xs IEnumerable[U]) U -> xs.FirstOrDefault()!!

func FirstIsNil[U](xs IEnumerable[U]) bool {
    let x = xs.FirstOrDefault()
    return x == nil
}

func FirstCoalesce[U](xs IEnumerable[U], fallback U) U {
    let x = xs.FirstOrDefault()
    return x ?? fallback
}

func FirstNullCond[U](xs IEnumerable[U]) string? {
    let x = xs.FirstOrDefault()
    return x?.ToString()
}

func FirstIfLet[U](xs IEnumerable[U]) string {
    if let v = xs.FirstOrDefault() {
        return "GOT:" + v.ToString()
    }
    return "NONE"
}

func FirstPatterns[U](xs IEnumerable[U]) string {
    let x = xs.FirstOrDefault()
    let isStr = x is string
    let isObj = x is {}
    let isNil = x is nil
    return "${isStr}/${isObj}/${isNil}"
}

func AssignDefaultToPlatformSlot[U](xs IEnumerable[U]) bool {
    var x = xs.FirstOrDefault()
    x = default
    return x == nil
}

func PassDefaultToOpenSlot[U]() string {
    let a = Sink.Accept[U](default)
    let b = Box[U](default).MaybeGet() == nil
    return "${a}/${b}"
}

func FindRequired[U notnull](xs List[U], match Predicate[U]) U -> xs.Find(match)

func ImmutableFirstRequired[U](xs ImmutableArray[U]) U -> xs.FirstOrDefault()

func TryGetOrFallback[K notnull, V](dict Dictionary[K, V], key K, fallback V) V {
    if dict.TryGetValue(key, out var val) {
        return val
    }
    return fallback
}

func ReadOutCoalesce[U](box Box[U], fallback U) U {
    box.ReadOut(out var v)
    return v ?? fallback
}

func BoxMaybeRequired[U notnull](box Box[U]) U -> box.MaybeGet()

func FirstStructConstrained[U struct](xs IEnumerable[U]) U -> xs.FirstOrDefault()

let sb = System.Text.StringBuilder()
sb.Append(FirstRequired[string]([]string{"hi"})).Append("|")
sb.Append(FirstRequired[int32]([]int32{})).Append("|")
sb.Append(FirstRequired[int32?]([]int32?{}).HasValue).Append("|")
sb.Append(FirstRequired[string?]([]string?{}) == nil).Append("|")
sb.Append(FirstRequired[Pair]([]Pair{}).A).Append("|")
sb.Append(FirstNotNullConstraint[int32]([]int32{})).Append("|")
sb.Append(FirstInterfaceConstraint[TaggedStruct]([]TaggedStruct{}).Tag).Append("|")
sb.Append(FirstIsNil[string]([]string{})).Append("|")
sb.Append(FirstIsNil[int32]([]int32{})).Append("|")
sb.Append(FirstCoalesce[string]([]string{}, "fb")).Append("|")
sb.Append(FirstCoalesce[int32]([]int32{}, 42)).Append("|")
sb.Append(FirstExplicitBang[int32]([]int32{})).Append("|")
sb.Append(FirstToString[int32]([]int32{}) ?? "NIL").Append("|")
sb.Append(FirstNullCond[string]([]string{}) ?? "NIL").Append("|")
sb.Append(FirstNullCond[int32]([]int32{}) ?? "NIL").Append("|")
sb.Append(FirstIfLet[string]([]string{})).Append("|")
sb.Append(FirstIfLet[string]([]string{"ok"})).Append("|")
sb.Append(FirstIfLet[int32]([]int32{})).Append("|")
sb.Append(FirstPatterns[string]([]string{})).Append("|")
sb.Append(FirstPatterns[string]([]string{"ok"})).Append("|")
sb.Append(FirstPatterns[int32]([]int32{})).Append("|")
sb.Append(AssignDefaultToPlatformSlot[string]([]string{"x"})).Append("|")
sb.Append(AssignDefaultToPlatformSlot[int32]([]int32{5})).Append("|")
sb.Append(PassDefaultToOpenSlot[string]()).Append("|")
sb.Append(PassDefaultToOpenSlot[int32]()).Append("|")
sb.Append(FindRequired[int32](List[int32]{}, (x int32) -> x == 1)).Append("|")
sb.Append(ImmutableFirstRequired[int32](ImmutableArray[int32].Empty)).Append("|")
sb.Append(TryGetOrFallback[string, int32](Dictionary[string, int32](), "missing", 9)).Append("|")
sb.Append(ReadOutCoalesce[string](Box[string](nil), "fb2")).Append("|")
sb.Append(ReadOutCoalesce[int32](Box[int32](0), 77)).Append("|")
sb.Append(FirstStructConstrained[int32]([]int32{})).Append("|")

try {
    let _ = FirstAsObject[string]([]string{})
    sb.Append("NO_THROW_1|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_1|" } else { "BAD_1:" + e.Message + "|" })
}

try {
    let _ = FirstToString[string]([]string{})
    sb.Append("NO_THROW_1B|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_1B|" } else { "BAD_1B|" })
}

try {
    let _ = FirstExplicitBang[string]([]string{})
    sb.Append("NO_THROW_1C|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_1C|" } else { "BAD_1C|" })
}

try {
    let _ = FirstNotNullConstraint[string]([]string{})
    sb.Append("NO_THROW_2|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_2|" } else { "BAD_2|" })
}

try {
    let _ = FirstInterfaceConstraint[TaggedItem]([]TaggedItem{})
    sb.Append("NO_THROW_3|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_3|" } else { "BAD_3|" })
}

try {
    let _ = FindRequired[string](List[string](), (s string) -> s.Length > 0)
    sb.Append("NO_THROW_4|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_4|" } else { "BAD_4|" })
}

try {
    let _ = BoxMaybeRequired[string](Box[string](nil))
    sb.Append("NO_THROW_5")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_5" } else { "BAD_5" })
}

Console.Write(sb.ToString())
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385", true, "/warnaserror+", "/r:" + library)
        Assert.True(code == 0, diagnostics)
        let app = Path.Combine(fixture.Directory, "Probe4385.dll")
        IlVerifier.Verify(app, []string{library})
        let expected = "hi|0|False|True|0|0|S0|True|False|fb|0|0|0|NIL|0|NONE|GOT:ok|GOT:0|False/False/True|True/True/False|False/True/False|True|False|NULL/True|0/False|0|0|9|fb2|0|0|ATTR_1|ATTR_1B|ATTR_1C|ATTR_2|ATTR_3|ATTR_4|ATTR_5"
        Assert.Equal(Encoding.UTF8.GetBytes(expected), fixture.RunBytes(app))
    }

    @Theory
    @InlineData("func BadAssign[U](xs IEnumerable[U]) { var x = xs.FirstOrDefault()\n x = nil }")
    @InlineData("func BadArg[U]() string -> Sink.Accept[U](nil)")
    @InlineData("func BadCtor[U]() Box[U] -> Box[U](nil)")
    func OpenNullable2_UnknownKindPlatformSlot_RejectsLiteralNil(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385Nil;
public sealed class Box<T> {
    public Box(T? value) { }
}
public static class Sink {
    public static string Accept<T>(T? value) => value == null ? "NULL" : "OK";
}
`, "Imports4385Nil")
        let source = `import Imports4385Nil
import System.Collections.Generic
import System.Linq

` + body + "\n"
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385Nil", false, "/r:" + library)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0155", diagnostics)
    }

    @Fact
    func OpenNullable2_GenericRefReturnAndArrayElement_ReadWriteVerifyAndExecute() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385Ref;
public sealed class RefBox<T> {
    private T? _value;
    public T?[] Items;
    public RefBox(T? initial) {
        _value = initial;
        Items = new T?[] { initial };
    }
    public ref T? GetRef() => ref _value;
}
`, "Imports4385Ref")
        let source = `import Imports4385Ref
import System

func ReadRef[U](box RefBox[U]) U -> box.GetRef()

func WriteRef[U](box RefBox[U], value U) {
    box.GetRef() = value
}

func ReadWriteArrayElem[U](box RefBox[U], next U) (U, U) {
    let first = box.Items[0]
    box.Items[0] = next
    return (first, box.Items[0])
}

let intBox = RefBox[int32](11)
let i0 = ReadRef[int32](intBox)
WriteRef[int32](intBox, 22)
let i1 = ReadRef[int32](intBox)
let (ia0, ia1) = ReadWriteArrayElem[int32](intBox, 44)

let strBox = RefBox[string](nil)
let s0 = ReadRef[string](strBox) == nil
WriteRef[string](strBox, "abc")
let s1 = ReadRef[string](strBox)
let (sa0, sa1) = ReadWriteArrayElem[string](strBox, "q")

let nullableIntBox = RefBox[int32?](nil)
let n0 = ReadRef[int32?](nullableIntBox).HasValue
WriteRef[int32?](nullableIntBox, 7)
let n1 = ReadRef[int32?](nullableIntBox) ?? -1
let (na0, na1) = ReadWriteArrayElem[int32?](nullableIntBox, 8)

Console.Write("${i0}/${i1}/${ia0}/${ia1}|${s0}/${s1}/${sa0 == nil}/${sa1}|${n0}/${n1}/${na0.HasValue}/${na1 ?? -1}")
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385Ref", true, "/warnaserror+", "/r:" + library)
        Assert.True(code == 0, diagnostics)
        let app = Path.Combine(fixture.Directory, "Probe4385Ref.dll")
        IlVerifier.Verify(app, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("11/22/11/44|True/abc/True/q|False/7/False/8"), fixture.RunBytes(app))
    }

    @Fact
    func OpenNullable2_ConstrainedMutableStructReceiver_MutatesOriginalStorageAndChecksNil() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385Mut;
public interface ICounter {
    int Count { get; }
    void Increment();
}
public interface IProp {
    int Value { get; set; }
}
public sealed class ElemBox<T> {
    public T?[] Items;
    public ElemBox(T? initial) {
        Items = new T?[] { initial };
    }
}
`, "Imports4385Mut")
        let source = `import Imports4385Mut
import System
import System.Collections.Generic
import System.Linq

struct MutableCounter : ICounter, IProp {
    var count int32
    var stored int32
    prop Count int32 -> count
    func Increment() {
        count += 1
    }
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
}

class RefCounter : ICounter, IProp {
    var count int32
    var stored int32
    prop Count int32 -> count
    func Increment() {
        count += 1
    }
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
}

class ProbeState {
    shared {
        var IndexCalls int32 = 0
        func NextIndex() int32 {
            IndexCalls += 1
            return 0
        }
    }
}

func MutateLocalMethod[U ICounter](xs IEnumerable[U]) U {
    var x = xs.FirstOrDefault()
    x.Increment()
    return x
}

func MutateLocalPropSet[U IProp](xs IEnumerable[U], v int32) U {
    var x = xs.FirstOrDefault()
    x.Value = v
    return x
}

func MutateArrayElemMethod[U ICounter](box ElemBox[U]) int32 {
    box.Items[ProbeState.NextIndex()].Increment()
    return box.Items[0].Count
}

func MutateArrayElemPropSet[U IProp](box ElemBox[U], v int32) int32 {
    box.Items[ProbeState.NextIndex()].Value = v
    return box.Items[0].Value
}

let sMethod = MutateLocalMethod[MutableCounter]([]MutableCounter{MutableCounter{}})
let sPropSet = MutateLocalPropSet[MutableCounter]([]MutableCounter{MutableCounter{}}, 42)

let arrBox = ElemBox[MutableCounter](MutableCounter{})
ProbeState.IndexCalls = 0
let aMethod = MutateArrayElemMethod[MutableCounter](arrBox)
let aMethodIdx = ProbeState.IndexCalls
ProbeState.IndexCalls = 0
let aPropSet = MutateArrayElemPropSet[MutableCounter](arrBox, 77)
let aPropSetIdx = ProbeState.IndexCalls

let refObj = RefCounter()
let rMethod = MutateLocalMethod[RefCounter]([]RefCounter{refObj}).Count
let rPropSet = MutateLocalPropSet[RefCounter]([]RefCounter{refObj}, 99).Value

var nilMethod = "NO_THROW"
try {
    let _ = MutateLocalMethod[RefCounter]([]RefCounter{})
} catch (e NullReferenceException) {
    nilMethod = if e.Message.Contains("was nil") && e.Message.Contains("U!") { "NRE_M" } else { "BAD_M" }
}

var nilPropSet = "NO_THROW"
try {
    let _ = MutateLocalPropSet[RefCounter]([]RefCounter{}, 1)
} catch (e NullReferenceException) {
    nilPropSet = if e.Message.Contains("was nil") && e.Message.Contains("U!") { "NRE_P" } else { "BAD_P" }
}

var nilArrMethod = "NO_THROW"
ProbeState.IndexCalls = 0
try {
    let _ = MutateArrayElemMethod[RefCounter](ElemBox[RefCounter](nil))
} catch (e NullReferenceException) {
    nilArrMethod = if e.Message.Contains("was nil") && e.Message.Contains("U!") && ProbeState.IndexCalls == 1 { "NRE_AM" } else { "BAD_AM:${ProbeState.IndexCalls}" }
}

var nilArrPropSet = "NO_THROW"
ProbeState.IndexCalls = 0
try {
    let _ = MutateArrayElemPropSet[RefCounter](ElemBox[RefCounter](nil), 1)
} catch (e NullReferenceException) {
    nilArrPropSet = if e.Message.Contains("was nil") && e.Message.Contains("U!") && ProbeState.IndexCalls == 1 { "NRE_AP" } else { "BAD_AP:${ProbeState.IndexCalls}" }
}

Console.Write("${sMethod.Count}/${sPropSet.Value}|${aMethod}:${aMethodIdx}/${aPropSet}:${aPropSetIdx}|${rMethod}/${rPropSet}|${nilMethod}/${nilPropSet}/${nilArrMethod}/${nilArrPropSet}")
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385Mut", true, "/warnaserror+", "/r:" + library)
        Assert.True(code == 0, diagnostics)
        let app = Path.Combine(fixture.Directory, "Probe4385Mut.dll")
        IlVerifier.Verify(app, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("1/42|1:1/77:1|1/99|NRE_M/NRE_P/NRE_AM/NRE_AP"), fixture.RunBytes(app))
    }

    @Fact
    func OpenNullable2_GuardedNarrowingAndChecksOff_PreserveMutableStructStorageAndReadOnlyCopy() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385Guard;
public interface ICounter {
    int Count { get; }
    void Increment();
}
public interface IProp {
    int Value { get; set; }
}
public sealed class ElemBox<T> {
    public T?[] Items;
    public readonly T? ReadOnlyItem;
    public ElemBox(T? initial) {
        Items = new T?[] { initial };
        ReadOnlyItem = initial;
    }
}
`, "Imports4385Guard")
        let source = `import Imports4385Guard
import System
import System.Collections.Generic
import System.Linq

struct MutableCounter : ICounter, IProp {
    var count int32
    var stored int32
    prop Count int32 -> count
    func Increment() {
        count += 1
    }
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
}

class RefCounter : ICounter, IProp {
    var count int32
    var stored int32
    prop Count int32 -> count
    func Increment() {
        count += 1
    }
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
}

func GuardedMethodAndProp[U ICounter](xs IEnumerable[U]) U {
    var x = xs.FirstOrDefault()
    if x != nil {
        x.Increment()
    }
    return x
}

func GuardedPropSet[U IProp](xs IEnumerable[U], v int32) U {
    var x = xs.FirstOrDefault()
    if x != nil {
        x.Value = v
    }
    return x
}

func IfLetMutateMethod[U ICounter](xs IEnumerable[U]) int32 {
    if let v = xs.FirstOrDefault() {
        // Step 2 of #7003 changes this result for a let receiver.
        @SuppressDiagnostic("GS0707") {
            v.Increment()
        }
        return v.Count
    }
    return -1
}

func IfLetMutateProp[U IProp](xs IEnumerable[U], next int32) int32 {
    if let v = xs.FirstOrDefault() {
        // Step 2 of #7003 changes this result for a let receiver.
        @SuppressDiagnostic("GS0707") {
            v.Value = next
        }
        return v.Value
    }
    return -1
}

func MutateLocalMethod[U ICounter](xs IEnumerable[U]) U {
    var x = xs.FirstOrDefault()
    x.Increment()
    return x
}

func MutateLocalPropSet[U IProp](xs IEnumerable[U], v int32) U {
    var x = xs.FirstOrDefault()
    x.Value = v
    return x
}

func MutateArrayElemMethod[U ICounter](box ElemBox[U]) int32 {
    box.Items[0].Increment()
    return box.Items[0].Count
}

func MutateArrayElemPropSet[U IProp](box ElemBox[U], v int32) int32 {
    box.Items[0].Value = v
    return box.Items[0].Value
}

func ReadOnlyFieldDefensiveCopy[U ICounter](box ElemBox[U]) int32 {
    box.ReadOnlyItem.Increment()
    return box.ReadOnlyItem.Count
}

func ReadOnlyFieldPropSetDefensiveCopy[U IProp](box ElemBox[U], next int32) int32 {
    box.ReadOnlyItem.Value = next
    return box.ReadOnlyItem.Value
}

func HasFirstEq[U comparable](xs IEnumerable[U], expected U) bool -> xs.FirstOrDefault() == expected

func HasFirstEqReversed[U comparable](xs IEnumerable[U], expected U) bool -> expected == xs.FirstOrDefault()

func HasFirstNeq[U comparable](xs IEnumerable[U], expected U) bool -> xs.FirstOrDefault() != expected

let gm = GuardedMethodAndProp[MutableCounter]([]MutableCounter{MutableCounter{}}).Count
let gp = GuardedPropSet[MutableCounter]([]MutableCounter{MutableCounter{}}, 42).Value
let ilm = IfLetMutateMethod[MutableCounter]([]MutableCounter{MutableCounter{}})
let ilp = IfLetMutateProp[MutableCounter]([]MutableCounter{MutableCounter{}}, 55)
let ilRefNil = IfLetMutateMethod[RefCounter]([]RefCounter{})
let lm = MutateLocalMethod[MutableCounter]([]MutableCounter{MutableCounter{}}).Count
let lp = MutateLocalPropSet[MutableCounter]([]MutableCounter{MutableCounter{}}, 66).Value
let ab = ElemBox[MutableCounter](MutableCounter{})
let am = MutateArrayElemMethod[MutableCounter](ab)
let ap = MutateArrayElemPropSet[MutableCounter](ab, 77)
let roBox = ElemBox[MutableCounter](MutableCounter{})
let roCount = ReadOnlyFieldDefensiveCopy[MutableCounter](roBox)
let roVal = ReadOnlyFieldPropSetDefensiveCopy[MutableCounter](roBox, 88)
let roRef = RefCounter()
let roRefVal = ReadOnlyFieldPropSetDefensiveCopy[RefCounter](ElemBox[RefCounter](roRef), 91)
let cmpIntEq = HasFirstEq[int32]([]int32{5}, 5)
let cmpIntRev = HasFirstEqReversed[int32]([]int32{}, 0)
let cmpIntNeq = HasFirstNeq[int32]([]int32{5}, 6)
let cmpStrEmptyEq = HasFirstEq[string]([]string{}, "a")
let cmpStrEmptyNeq = HasFirstNeq[string]([]string{}, "a")
let cmpStrHitEq = HasFirstEq[string]([]string{"a"}, "a")
let cmpNIntEmptyEq = HasFirstEq[int32?]([]int32?{}, nil)
let cmpNIntEmptyNeq = HasFirstNeq[int32?]([]int32?{}, 1)

var roNilNre = "NO_THROW"
try {
    let _ = ReadOnlyFieldPropSetDefensiveCopy[RefCounter](ElemBox[RefCounter](nil), 1)
} catch (e NullReferenceException) {
    roNilNre = if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_RO" } else { "PLAIN_NRE" }
}

Console.Write("${gm}/${gp}/${ilm}/${ilp}/${ilRefNil}|${lm}/${lp}/${am}/${ap}|${roCount}/${roVal}/${roRefVal}/${roNilNre}|${cmpIntEq}/${cmpIntRev}/${cmpIntNeq}/${cmpStrEmptyEq}/${cmpStrEmptyNeq}/${cmpStrHitEq}/${cmpNIntEmptyEq}/${cmpNIntEmptyNeq}")
`
        let (codeOn, diagOn) = fixture.TryCompile(source, "Probe4385GuardOn", true, "/warnaserror+", "/r:" + library)
        Assert.True(codeOn == 0, diagOn)
        let appOn = Path.Combine(fixture.Directory, "Probe4385GuardOn.dll")
        IlVerifier.Verify(appOn, []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("1/42/1/55/-1|1/66/1/77|0/0/91/ATTR_RO|True/True/True/False/True/True/True/True"),
            fixture.RunBytes(appOn)
        )

        let (codeOff, diagOff) = fixture.TryCompile(
            source,
            "Probe4385GuardOff",
            true,
            "/warnaserror+",
            "/platform-nil-checks:off",
            "/r:" + library
        )
        Assert.True(codeOff == 0, diagOff)
        let appOff = Path.Combine(fixture.Directory, "Probe4385GuardOff.dll")
        IlVerifier.Verify(appOff, []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("1/42/1/55/-1|1/66/1/77|0/0/91/PLAIN_NRE|True/True/True/False/True/True/True/True"),
            fixture.RunBytes(appOff)
        )
    }

    @Fact
    func OpenNullable2_ConstrainedReceiverWithSideEffectingArgument_SnapshotsRefAndRetainsStructStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385ArgReplace;
public interface IAdder {
    int Total { get; }
    int Value { get; set; }
    int this[int index] { get; set; }
    void Add(int amount);
}
public sealed class ElemBox<T> {
    public T?[] Items;
    public ElemBox(T? initial) {
        Items = new T?[] { initial };
    }
}
`, "Imports4385ArgReplace")
        let source = `import Imports4385ArgReplace
import System

struct MutableAdder : IAdder {
    var total int32
    var stored int32
    var indexed int32
    prop Total int32 -> total
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
    prop this[index int32] int32 {
        get { return indexed }
        set { indexed = value + index }
    }
    func Add(amount int32) {
        total += amount
    }
}

class RefAdder : IAdder {
    var total int32
    var stored int32
    var indexed int32
    prop Total int32 -> total
    prop Value int32 {
        get { return stored }
        set { stored = value }
    }
    prop this[index int32] int32 {
        get { return indexed }
        set { indexed = value + index }
    }
    func Add(amount int32) {
        total += amount
    }
}

class ReplaceState {
    shared {
        var ReplaceCalls int32 = 0
        var IndexCalls int32 = 0
        func NextIndex() int32 {
            IndexCalls += 1
            return 0
        }
    }
}

func ReplaceElement[U](box ElemBox[U], replacement U, amount int32) int32 {
    ReplaceState.ReplaceCalls += 1
    box.Items[0] = replacement
    return amount
}

func CallAddWithReplacement[U IAdder](box ElemBox[U], replacement U, amount int32) {
    box.Items[ReplaceState.NextIndex()].Add(ReplaceElement[U](box, replacement, amount))
}

func CallAddNoReplace[U IAdder](box ElemBox[U], amount int32) {
    box.Items[ReplaceState.NextIndex()].Add(ComputeAmount(amount))
}

func ComputeAmount(amount int32) int32 {
    ReplaceState.ReplaceCalls += 1
    return amount
}

func SetPropWithReplacement[U IAdder](box ElemBox[U], replacement U, next int32) {
    box.Items[ReplaceState.NextIndex()].Value = ReplaceElement[U](box, replacement, next)
}

func SetIndexerWithReplacement[U IAdder](box ElemBox[U], replacement U, next int32) {
    box.Items[ReplaceState.NextIndex()][0] = ReplaceElement[U](box, replacement, next)
}

func SetIndexerNoReplace[U IAdder](box ElemBox[U], next int32) {
    box.Items[ReplaceState.NextIndex()][0] = ComputeAmount(next)
}

// 1. Reference instantiation: Add must mutate ORIGINAL object, NOT replacement.
let origAdd = RefAdder()
let replAdd = RefAdder()
let refAddBox = ElemBox[RefAdder](origAdd)
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
CallAddWithReplacement[RefAdder](refAddBox, replAdd, 17)
let refAddRes = "${origAdd.Total}:${replAdd.Total}:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"

// 2. Reference instantiation: property setter must mutate ORIGINAL object, NOT replacement.
let origProp = RefAdder()
let replProp = RefAdder()
let refPropBox = ElemBox[RefAdder](origProp)
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
SetPropWithReplacement[RefAdder](refPropBox, replProp, 99)
let refPropRes = "${origProp.Value}:${replProp.Value}:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"

// 3. Reference instantiation: nested indexer setter must mutate ORIGINAL object, NOT replacement.
let origIdx = RefAdder()
let replIdx = RefAdder()
let refIdxBox = ElemBox[RefAdder](origIdx)
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
SetIndexerWithReplacement[RefAdder](refIdxBox, replIdx, 88)
let refIdxRes = "${origIdx[0]}:${replIdx[0]}:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"

// 4. Mutable struct instantiation: retains original array element storage and evaluates index once.
let structBox = ElemBox[MutableAdder](MutableAdder{})
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
CallAddNoReplace[MutableAdder](structBox, 23)
let structAddRes = "${structBox.Items[0].Total}:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
SetIndexerNoReplace[MutableAdder](structBox, 45)
let structIdxRes = "${structBox.Items[0][0]}:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"

// 5. Nil reference instantiation: throws NRE before argument evaluation when checks are on.
let nilBox = ElemBox[RefAdder](nil)
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
var nilAddRes = "NO_THROW"
try {
    CallAddWithReplacement[RefAdder](nilBox, RefAdder(), 5)
} catch (e NullReferenceException) {
    nilAddRes = if e.Message.Contains("was nil") && e.Message.Contains("U!") {
        "ATTR:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"
    } else {
        "PLAIN:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"
    }
}
let nilIdxBox = ElemBox[RefAdder](nil)
ReplaceState.IndexCalls = 0
ReplaceState.ReplaceCalls = 0
var nilIdxRes = "NO_THROW"
try {
    SetIndexerWithReplacement[RefAdder](nilIdxBox, RefAdder(), 5)
} catch (e NullReferenceException) {
    nilIdxRes = if e.Message.Contains("was nil") && e.Message.Contains("U!") {
        "ATTR:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"
    } else {
        "PLAIN:${ReplaceState.IndexCalls}:${ReplaceState.ReplaceCalls}"
    }
}

Console.Write("${refAddRes}|${refPropRes}|${refIdxRes}|${structAddRes}|${structIdxRes}|${nilAddRes}|${nilIdxRes}")
`
        let (codeOn, diagOn) = fixture.TryCompile(source, "Probe4385ArgRepOn", true, "/warnaserror+", "/r:" + library)
        Assert.True(codeOn == 0, diagOn)
        let appOn = Path.Combine(fixture.Directory, "Probe4385ArgRepOn.dll")
        IlVerifier.Verify(appOn, []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("17:0:1:1|99:0:1:1|88:0:1:1|23:1:1|45:1:1|ATTR:1:0|ATTR:1:0"),
            fixture.RunBytes(appOn)
        )

        let (codeOff, diagOff) = fixture.TryCompile(
            source,
            "Probe4385ArgRepOff",
            true,
            "/warnaserror+",
            "/platform-nil-checks:off",
            "/r:" + library
        )
        Assert.True(codeOff == 0, diagOff)
        let appOff = Path.Combine(fixture.Directory, "Probe4385ArgRepOff.dll")
        IlVerifier.Verify(appOff, []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("17:0:1:1|99:0:1:1|88:0:1:1|23:1:1|45:1:1|PLAIN:1:1|PLAIN:1:1"),
            fixture.RunBytes(appOff)
        )
    }

    @Fact
    func OpenNullable2_ReferenceConstrainedPlatformReceiver_SnapshotsBeforeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
namespace Issue4385RefConstrained {
    public static class Ob {
        public static T Echo<T>(T value) => value;
    }
}
`, "Issue4385RefConstrainedLib")
        let source = `import System
import Issue4385RefConstrained

class Token {
}

class EvalState {
    shared {
        var ReplacementCalls int32 = 0
    }
}

func TakeReplacement[U class](replacement U) U {
    EvalState.ReplacementCalls = EvalState.ReplacementCalls + 1
    return replacement
}

func EqualsDirect[U class](original U, replacement U) bool {
    var x = Ob.Echo[U](original)
    return x.Equals((x = TakeReplacement[U](replacement)))
}

func EqualsGuarded[U class](original U, replacement U) bool {
    var x = Ob.Echo[U](original)
    if x != nil {
        return x.Equals((x = TakeReplacement[U](replacement)))
    }
    return true
}

func EqualsPlain[U class](original U, replacement U) bool {
    var x U = original
    return x.Equals((x = TakeReplacement[U](replacement)))
}

func EqualsNil[U class](replacement U) bool {
    var x = Ob.Echo[U](default(U))
    return x.Equals((x = TakeReplacement[U](replacement)))
}

let a = Token()
let b = Token()

EvalState.ReplacementCalls = 0
let directEq = EqualsDirect[Token](a, b)
let directCalls = EvalState.ReplacementCalls

EvalState.ReplacementCalls = 0
let guardedEq = EqualsGuarded[Token](a, b)
let guardedCalls = EvalState.ReplacementCalls

EvalState.ReplacementCalls = 0
let plainEq = EqualsPlain[Token](a, b)
let plainCalls = EvalState.ReplacementCalls

EvalState.ReplacementCalls = 0
var nilRes = "NO_THROW"
try {
    let _ = EqualsNil[Token](b)
} catch (e NullReferenceException) {
    nilRes = if e.Message.Contains("was nil") && e.Message.Contains("U!") {
        "ATTR:${EvalState.ReplacementCalls}"
    } else {
        "PLAIN:${EvalState.ReplacementCalls}"
    }
}

Console.Write("${directEq}:${directCalls}|${guardedEq}:${guardedCalls}|${plainEq}:${plainCalls}|${nilRes}")
`
        let (codeOn, diagOn) = fixture.TryCompile(source, "Probe4385RefOn", true, "/warnaserror+", "/r:" + library)
        Assert.True(codeOn == 0, diagOn)
        let appOn = Path.Combine(fixture.Directory, "Probe4385RefOn.dll")
        IlVerifier.Verify(appOn, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("False:1|False:1|False:1|ATTR:0"), fixture.RunBytes(appOn))

        let (codeOff, diagOff) = fixture.TryCompile(
            source,
            "Probe4385RefOff",
            true,
            "/warnaserror+",
            "/platform-nil-checks:off",
            "/r:" + library
        )
        Assert.True(codeOff == 0, diagOff)
        let appOff = Path.Combine(fixture.Directory, "Probe4385RefOff.dll")
        IlVerifier.Verify(appOff, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("False:1|False:1|False:1|PLAIN:1"), fixture.RunBytes(appOff))
    }

    @Fact
    func ConditionalConstrainedReceiverCalls_ElideMethodAndArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
using System.Diagnostics;
namespace Issue4385Conditional {
    public static class ImportedTrace {
        public static int Calls;
    }

    public class ImportedBase {
        [Conditional("NOT_DEFINED_IMPORTED_4385")]
        public void Keep(int value) { ImportedTrace.Calls++; }
    }
}
`, "Issue4385ConditionalLib")
        let program = fixture.Compile(`import System
import System.Diagnostics
import Issue4385Conditional

shared class Trace {
    var SourceCalls int32 = 0
    var ArgumentCalls int32 = 0
}

class SourceBase {
    @Conditional("NOT_DEFINED_SOURCE_4385")
    func Keep(value int32) {
        Trace.SourceCalls++
    }
}

func Argument() int32 {
    Trace.ArgumentCalls++
    return 1
}

func CallImported[U ImportedBase](receiver U) {
    receiver.Keep(Argument())
}

func CallSource[U SourceBase](receiver U) {
    receiver.Keep(Argument())
}

CallImported[ImportedBase](ImportedBase())
CallSource[SourceBase](SourceBase())
Console.Write(
    "${ImportedTrace.Calls}:${Trace.SourceCalls}:${Trace.ArgumentCalls}"
)`, "ConditionalConstrainedReceiver4385", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("0:0:0"), fixture.RunBytes(program))
    }

    @Fact
    func OpenNullable2_ClassConstrainedStillStatedNullable_RejectsDirectNonNullReturn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System.Collections.Generic
import System.Linq

func FirstClass[T class](xs IEnumerable[T]) T -> xs.FirstOrDefault()
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385Class", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,50,4,69): error GS0155: Cannot convert type 'T?' to 'T'.", diagnostics)
    }

    @Fact
    func OpenNullable2_QuotedGenericReceiverCallsRemainExpressionTreeNodes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Collections.Generic
import System.Linq.Expressions

class Holder { prop Value string -> "a" }

func MethodTree[U IComparable[string]]() Expression[Func[U, int32]] {
    let tree Expression[Func[U, int32]] = (x U) -> x.CompareTo(x.ToString())
    return tree
}

func PropertyTree[U IComparable[string]]() Expression[Func[U, Holder, int32]] {
    let tree Expression[Func[U, Holder, int32]] = (x U, holder Holder) ->
        x.CompareTo(holder.Value.ToString())
    return tree
}

func IndexerTree[U IComparable[string]]() Expression[Func[U, List[string], int32]] {
    let tree Expression[Func[U, List[string], int32]] = (x U, items List[string]) ->
        x.CompareTo(items[0].ToString())
    return tree
}

Console.Write("OK")
`
        let (code, diagnostics) = fixture.TryCompile(source, "QuotedReceiver4385", true, "/warnaserror+")
        Assert.True(code == 0, diagnostics)
        let program = Path.Combine(fixture.Directory, "QuotedReceiver4385.dll")
        IlVerifier.Verify(program, []string{})
        Assert.Equal(Encoding.UTF8.GetBytes("OK"), fixture.RunBytes(program))
    }

    @Fact
    func OpenNullable2_KnownReferenceConditionalRvalueIsSnapshottedBeforeArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System

var effectCount = 0
let first = Token()
let second = Token()
let replacement = Token()
let result = Compare[Token](true, first, second, replacement)
Console.Write("${result}/${effectCount}")

class Token { }

func Identity[T class](value T) T -> value

func Effect[T class](replacement T) T {
    effectCount += 1
    return replacement
}

func Compare[T class](choose bool, a T, b T, replacement T) bool {
    return (choose ? Identity[T](a) : Identity[T](b)).Equals(Effect[T](replacement))
}
`
        let (code, diagnostics) = fixture.TryCompile(source, "ConditionalReceiver4385", true, "/warnaserror+")
        Assert.True(code == 0, diagnostics)
        let program = Path.Combine(fixture.Directory, "ConditionalReceiver4385.dll")
        IlVerifier.Verify(program, []string{})
        Assert.Equal(Encoding.UTF8.GetBytes("False/1"), fixture.RunBytes(program))
    }

    @Fact
    func ClassConstrainedImportedPlatformFieldReceiverEvaluation() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable disable
namespace Imports4385Field;
public static class Api {
   public static T Echo<T>(T value) => value;
}
`, "Imports4385Field")
        let source = `import Imports4385Field
import System

class SomeClass {
   public var F int32
   init(value int32) { F = value }
}

class State {
    shared {
        var calls int32 = 0
       var receiverCalls int32 = 0
       func Rhs(value int32) int32 {
            calls += 1
           return value
       }
       func RhsValue(value int32) int32 {
           calls += 1
           return value
       }
       func Receiver[U](value U) U {
           receiverCalls += 1
           return value
        }
    }
}

func SetField[U SomeClass](input U) int32 {
   var x = Api.Echo[U](State.Receiver[U](input))
   x.F = State.Rhs(7)
    return x.F
}

func AddField[U SomeClass](input U) int32 {
   var x = Api.Echo[U](State.Receiver[U](input))
   x.F += State.Rhs(7)
   return x.F
}

func SetFieldAndReassign[U SomeClass](input U, replacement U) int32 {
   var x = Api.Echo[U](State.Receiver[U](input))
   x.F = State.RhsValue((x = replacement).F)
   return x.F
}

func AddFieldAndReassign[U SomeClass](input U, replacement U) int32 {
   var x = Api.Echo[U](State.Receiver[U](input))
   x.F += State.RhsValue((x = replacement).F)
   return x.F
}

func NilSetField[U SomeClass]() {
   var x = Api.Echo[U](default(U))
   x.F = State.Rhs(7)
}

func NilAddField[U SomeClass]() {
   var x = Api.Echo[U](default(U))
   x.F += State.Rhs(7)
}

func PlainSetField(input SomeClass) int32 {
   var x = Api.Echo[SomeClass](State.Receiver[SomeClass](input))
   x.F = State.Rhs(7)
   return x.F
}

func PlainAddField(input SomeClass) int32 {
   var x = Api.Echo[SomeClass](State.Receiver[SomeClass](input))
   x.F += State.Rhs(7)
   return x.F
}

func PlainNilSetField() {
   var x = Api.Echo[SomeClass](default(SomeClass))
   x.F = State.Rhs(7)
}

func PlainNilAddField() {
   var x = Api.Echo[SomeClass](default(SomeClass))
   x.F += State.Rhs(7)
}

let set = SomeClass(1)
State.calls = 0
State.receiverCalls = 0
let setResult = SetField[SomeClass](set)
let setOutput = "${set.F}:${setResult}:${State.calls}:${State.receiverCalls}"

let add = SomeClass(2)
State.calls = 0
State.receiverCalls = 0
let addResult = AddField[SomeClass](add)
let addOutput = "${add.F}:${addResult}:${State.calls}:${State.receiverCalls}"

let setReassigned = SomeClass(31)
let setReplacement = SomeClass(7)
State.calls = 0
State.receiverCalls = 0
let setReassignResult = SetFieldAndReassign[SomeClass](setReassigned, setReplacement)
let setReassignOutput =
   "${setReassigned.F}:${setReplacement.F}:${setReassignResult}:${State.calls}:${State.receiverCalls}"

let addReassigned = SomeClass(40)
let addReplacement = SomeClass(9)
State.calls = 0
State.receiverCalls = 0
let addReassignResult = AddFieldAndReassign[SomeClass](addReassigned, addReplacement)
let addReassignOutput =
   "${addReassigned.F}:${addReplacement.F}:${addReassignResult}:${State.calls}:${State.receiverCalls}"

State.calls = 0
State.receiverCalls = 0
var nilSet = "NO_THROW"
try {
   NilSetField[SomeClass]()
} catch (e NullReferenceException) {
   nilSet = "${if e.Message.Contains("was nil") { "ATTR" } else { "PLAIN" }}:${State.calls}"
}
let nilSetOutput = "${nilSet}:${State.receiverCalls}"

State.calls = 0
State.receiverCalls = 0
var nilAdd = "NO_THROW"
try {
   NilAddField[SomeClass]()
} catch (e NullReferenceException) {
   nilAdd = "${if e.Message.Contains("was nil") { "ATTR" } else { "PLAIN" }}:${State.calls}"
}
let nilAddOutput = "${nilAdd}:${State.receiverCalls}"

State.calls = 0
State.receiverCalls = 0
var plainNilSet = "NO_THROW"
try {
   PlainNilSetField()
} catch (e NullReferenceException) {
   plainNilSet = "${if e.Message.Contains("was nil") { "ATTR" } else { "PLAIN" }}:${State.calls}"
}
let plainNilSetOutput = "${plainNilSet}:${State.receiverCalls}"

State.calls = 0
State.receiverCalls = 0
var plainNilAdd = "NO_THROW"
try {
   PlainNilAddField()
} catch (e NullReferenceException) {
   plainNilAdd = "${if e.Message.Contains("was nil") { "ATTR" } else { "PLAIN" }}:${State.calls}"
}
let plainNilAddOutput = "${plainNilAdd}:${State.receiverCalls}"

let plain = SomeClass(3)
State.calls = 0
State.receiverCalls = 0
let plainSetResult = PlainSetField(plain)
let plainSetOutput = "${plain.F}:${plainSetResult}:${State.calls}:${State.receiverCalls}"

let plainAdd = SomeClass(4)
State.calls = 0
State.receiverCalls = 0
let plainAddResult = PlainAddField(plainAdd)
let plainAddOutput = "${plainAdd.F}:${plainAddResult}:${State.calls}:${State.receiverCalls}"

Console.Write("${setOutput}|${addOutput}|${setReassignOutput}|${addReassignOutput}|${nilSetOutput}|${nilAddOutput}|${plainNilSetOutput}|${plainNilAddOutput}|${plainSetOutput}|${plainAddOutput}")
`
        let (codeOn, diagOn) = fixture.TryCompile(source, "FieldReceiver4385On", true, "/warnaserror+", "/r:" + library)
        Assert.True(codeOn == 0, diagOn)
        let programOn = Path.Combine(fixture.Directory, "FieldReceiver4385On.dll")
        IlVerifier.Verify(programOn, []string{library})
        let outputOn = Encoding.UTF8.GetString(fixture.RunBytes(programOn))
        let (codeOff, diagOff) = fixture.TryCompile(
            source,
            "FieldReceiver4385Off",
            true,
            "/warnaserror+",
            "/platform-nil-checks:off",
            "/r:" + library
        )
        Assert.True(codeOff == 0, diagOff)
        let programOff = Path.Combine(fixture.Directory, "FieldReceiver4385Off.dll")
        IlVerifier.Verify(programOff, []string{library})
        let outputOff = Encoding.UTF8.GetString(fixture.RunBytes(programOff))
        Assert.Equal(
            "7:7:1:1|9:9:1:1|7:7:7:1:1|49:9:9:1:1|ATTR:0:0|ATTR:0:0|ATTR:0:0|ATTR:0:0|7:7:1:1|11:11:1:1",
            outputOn
        )
        Assert.Equal(
            "7:7:1:1|9:9:1:1|7:7:7:1:1|49:9:9:1:1|PLAIN:1:0|PLAIN:0:0|PLAIN:1:0|PLAIN:0:0|7:7:1:1|11:11:1:1",
            outputOff
        )
    }
}
