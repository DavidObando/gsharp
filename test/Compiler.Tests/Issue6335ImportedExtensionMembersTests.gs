// <copyright file="Issue6335ImportedExtensionMembersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #6335 (Part of #5765): end-to-end tests importing real C# 14/15 extension properties,
/// extension indexers, extension-block methods, and static extension members with ILVerify and runtime execution.
class Issue6335ImportedExtensionMembersTests {
    @Fact
    func InstanceExtensionProperties_ReadWriteCompoundRefNullConditionalAndGenerics_ExecuteAndVerify() {
        const body = `
var b = Box()
b.Value = 5
Console.WriteLine(b.Doubled)
b.MutableValue = 12
Console.WriteLine(b.MutableValue)
b.WriteOnly = 7
Console.WriteLine(b.Value)
b.MutableValue += 8
Console.WriteLine(b.MutableValue)
let prev = b.MutableValue++
Console.WriteLine(prev)
Console.WriteLine(b.MutableValue)
let next = ++b.MutableValue
Console.WriteLine(next)

// Single-evaluation check for side-effecting receiver in compound assignment.
var evals = 0
let pickBox = func() Box {
    evals++
    return b
}
pickBox().MutableValue += 4
Console.WriteLine(evals)
Console.WriteLine(b.MutableValue)

// Ref-returning extension property read and write.
b.RefFirst = 77
Console.WriteLine(b.RefFirst)

// Null-conditional and nullable receiver extensions.
var nb Box? = nil
let maybeDoubled int32? = nb?.Doubled
Console.WriteLine(maybeDoubled == nil)
Console.WriteLine(nb.SafeValue)
nb = b
Console.WriteLine(nb?.Doubled ?? -1)
Console.WriteLine(nb.SafeValue)

// Receiver-aware nullability (ADR-0186 / ADR-0193).
let label string? = b.NullableLabel
Console.WriteLine(label ?? "none")
b.Value = 0
let nullLabel string? = b.NullableLabel
Console.WriteLine(nullLabel ?? "none")

// Generic extension blocks and constraints.
let names = List[string]()
Console.WriteLine(names.IsEmpty)
Console.WriteLine(names.FirstOrNull ?? "empty")
names.Add("alpha")
Console.WriteLine(names.IsEmpty)
Console.WriteLine(names.FirstOrNull ?? "empty")

let nums = List[int32]()
let zeroNum int32 = nums.FirstOrNull
Console.WriteLine(zeroNum)
nums.Add(33)
Console.WriteLine(nums.FirstOrNull)

let widgets = List[ComparableWidget]()
Console.WriteLine(widgets.MaxOrNew.Score)

let dict = Dictionary[string, int32]()
dict["k"] = 9
Console.WriteLine(dict.PairCount)

// Value-type receivers: by-value, in (works on var/let/rvalue), and ref (mutates in place).
var p = Point{ X: 3, Y: -4 }
let ro = Point{ X: -2, Y: 5 }
Console.WriteLine(p.Manhattan)
Console.WriteLine(p.InManhattan)
Console.WriteLine(ro.InManhattan)
Console.WriteLine((Point{ X: 1, Y: -6 }).InManhattan)
Console.WriteLine(p.Sum)
p.RefX = 10
Console.WriteLine(p.X)
Console.WriteLine(p.Sum)
p.RefX += 5
let prevRefX = p.RefX++
Console.WriteLine(prevRefX)
Console.WriteLine(p.X)

// Single-evaluation check for side-effecting ref-receiver compound assignment.
let pts = []Point{ Point{ X: 1, Y: 2 }, Point{ X: 20, Y: 3 } }
var ptIdxCalls = 0
let nextPtIdx = func() int32 {
    ptIdxCalls++
    return 1
}
pts[nextPtIdx()].RefX += 7
Console.WriteLine(ptIdxCalls)
Console.WriteLine(pts[1].X)
`
        RunAndExpect(
            "instance-properties",
            body,
            []string{
                "10",
                "12",
                "7",
                "15",
                "15",
                "16",
                "17",
                "1",
                "21",
                "77",
                "True",
                "-1",
                "42",
                "21",
                "21",
                "none",
                "True",
                "empty",
                "False",
                "alpha",
                "0",
                "33",
                "100",
                "1",
                "7",
                "7",
                "7",
                "7",
                "-1",
                "10",
                "6",
                "15",
                "16",
                "1",
                "27"
            }
        )
    }

    @Fact
    func InstanceExtensionIndexers_SingleMultiOverloadedCustomNameCompoundNullConditionalAndGenerics_ExecuteAndVerify() {
        const body = `
var b = Box()
b.Value = 3
b[0] = 42
Console.WriteLine(b[0])
b[0] += 8
Console.WriteLine(b[0])
let old0 = b[0]++
Console.WriteLine(old0)
Console.WriteLine(b[0])

// Single evaluation of side-effecting index during compound indexer assignment.
var idxCalls = 0
let nextIdx = func() int32 {
    idxCalls++
    return 2
}
b[2] = 10
b[nextIdx()] += 5
Console.WriteLine(idxCalls)
Console.WriteLine(b[2])

// Multi-argument extension indexer read, write, and compound assignment.
b[1, 2] = 99
Console.WriteLine(b[1, 2])
b[1, 2] += 1
Console.WriteLine(b[1, 2])

// Overloaded string indexer (read-only) and custom DefaultMemberAttribute ([IndexerName("CustomAt")]) long indexer.
Console.WriteLine(b["abcd"])
b[cast[int64](4)] = 55
Console.WriteLine(b[cast[int64](4)])

// Write-only extension indexer.
b[true] = 123
Console.WriteLine(b.Value)

// Null-conditional extension indexing.
var nb Box? = nil
Console.WriteLine(nb?[0] == nil)
Console.WriteLine(nb?[1, 2] == nil)
nb = b
Console.WriteLine(nb?[0] ?? -1)
Console.WriteLine(nb?[1, 2] ?? -1)

// Generic extension indexer coexisting with List<T>'s own instance indexer this[int].
let words = List[string]()
words.Add("zero")
words.Add("one")
Console.WriteLine(words[0])
Console.WriteLine(words["1"])
words["1"] = "ONE"
Console.WriteLine(words[1])

// Multi-arg generic extension indexer on Dictionary<TKey, TVal> with nullable return.
let dict = Dictionary[string, string]()
dict["a"] = "apple"
Console.WriteLine(dict["a", "fallback"] ?? "nil")
Console.WriteLine(dict["missing", "fallback"] ?? "nil")

// String extension indexer coexisting with built-in string[int] char indexing.
let greeting = "hello"
Console.WriteLine(greeting[1])
Console.WriteLine(greeting["ll"])
`
        RunAndExpect(
            "instance-indexers",
            body,
            []string{
                "42",
                "50",
                "50",
                "51",
                "1",
                "15",
                "99",
                "100",
                "7",
                "55",
                "123",
                "True",
                "True",
                "51",
                "100",
                "zero",
                "one",
                "ONE",
                "apple",
                "fallback",
                "e",
                "2"
            }
        )
    }

    /// A `default` without a type goes to the static extension of the type `Box7131.Item`, and does not convert to the
    /// enum of the namespace with the same name.
    @Fact
    func BareDefault_GoesToAStaticExtensionBesideAnEnumOfTheSameDottedName() {
        let dir = CreateWorkDir("BareDefaultStaticExtension")
        try {
            let types = CompileCSharp(
                dir,
                "Types7131",
                "namespace Box7131; public class Item { } public static class ItemExtensions { extension(Item) { public static string Kind(string? s) => s ?? \"extension\"; } }",
                nullable: true
            )
            let enums = CompileCSharp(
                dir,
                "Enums7131",
                "namespace Box7131.Item; public enum Kind { Zero }",
                nullable: true
            )
            let appPath = Path.Combine(dir, "App.dll")
            let log = Compile(
                dir,
                "App.gs",
                "package App\nimport System\nimport Box7131\nConsole.WriteLine(Box7131.Item.Kind(default))\n",
                appPath,
                "/target:exe",
                "/reference:" + types,
                "/reference:" + enums
            )
            Assert.Empty(ErrorIds(log))
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, output)
            Assert.Equal([]string{"extension"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ExtensionBlockMethodsAndStaticExtensionMembers_ExecuteAndVerify() {
        const body = `
var b = Box()
b.Value = 10
Console.WriteLine(b.Add(5))

let nums = List[int32]()
nums.Add(4)
Console.WriteLine(nums.FirstOr(99))
Console.WriteLine(nums.MapFirst(func(x int32) int32 { return x * 10 }))

var p = Point{ X: 2, Y: 3 }
p.Bump(5)
Console.WriteLine(p.X)

var nb Box? = nil
Console.WriteLine(nb.SafeMethod(42))

// Static extension properties and static extension methods.
Console.WriteLine(Box.DefaultSeed)
Console.WriteLine(Box.TypeOnlySeed)
Console.WriteLine(Box.OnlyStaticProp)
Console.WriteLine(Box.StaticAdder(11, 22))
let empty = List[int32].EmptyList
Console.WriteLine(empty.Count)
`
        RunAndExpect("methods-and-statics", body, []string{"15", "4", "40", "7", "42", "42", "99", "7", "33", "0"})
    }

    @Fact
    func ReviewRegressions_RefCompoundCaptureStaticGenericsWriteOnlyAndMultiArgList_ExecuteAndVerify() {
        const body = `
// Finding 2: ref-receiver extension indexer on array element evaluates index expression once.
let pts = []Point{ Point{ X: 1, Y: 2 }, Point{ X: 10, Y: 20 } }
var pickCalls = 0
let nextPt = func() int32 {
    pickCalls++
    return 0
}
pts[nextPt()][0] = 7
Console.WriteLine(pickCalls)
Console.WriteLine(pts[0].X)
pts[nextPt()][0] += 3
Console.WriteLine(pickCalls)
Console.WriteLine(pts[0].X)

// Finding 3 & 9: explicit method type args on non-generic block and inferred method type args on generic block.
Console.WriteLine(Box.Pick(0))
Console.WriteLine(Box.Pick[string](0))
Console.WriteLine(List[int32].Echo("inferred-u"))
Console.WriteLine(List[int32].Echo[string]("explicit-u"))
Console.WriteLine(List[string].ClassOnlyStatic)

// Finding 4: more-specific write-only indexer beats less-specific read/write object indexer.
let wb = WriteOnlyOverloadBox()
wb["specific"] = 42
Console.WriteLine(wb.Log)
wb[123] = 99
Console.WriteLine(wb.Log)
Console.WriteLine(wb[cast[object](123)])

// Finding 5: satisfied class-constrained generic write-only property and indexer succeed.
let strs = List[string]()
strs.ClassWriteOnly = "added-prop"
strs[cast[int64](0)] = "added-idx"
Console.WriteLine(strs.Count)
Console.WriteLine(strs[0])
Console.WriteLine(strs[1])

// Finding 6: mutating variable receiver inside RHS does not retarget simple or compound property write.
let boxA = Box()
boxA.Value = 10
let boxB = Box()
boxB.Value = 200
var target = boxA
let swapAndReturn = func(v int32) int32 {
    target = boxB
    return v
}
target.MutableValue = swapAndReturn(77)
Console.WriteLine(boxA.Value)
Console.WriteLine(boxB.Value)

target = boxA
target.MutableValue += swapAndReturn(5)
Console.WriteLine(boxA.Value)
Console.WriteLine(boxB.Value)

// Finding 7: multi-arg extension indexer write and compound write on List<T> (inapplicable 1-arg instance indexer).
let pairList = List[string]()
pairList.Add("a")
pairList.Add("b")
pairList[0, 1] = "Z"
Console.WriteLine(pairList[1])
pairList[0, 1] += "!"
Console.WriteLine(pairList[1])

// Finding 8: compound and postfix assignment on writable ref-returning extension property and multi-arg indexer.
let rb = Box()
rb.Items[0] = 50
rb.RefFirst += 5
let oldRefProp = rb.RefFirst++
Console.WriteLine(oldRefProp)
Console.WriteLine(rb.Items[0])

rb.Items[6] = 100
rb[1, 2, true] += 10
let oldRefIdx = rb[1, 2, true]++
Console.WriteLine(oldRefIdx)
Console.WriteLine(rb.Items[6])
`
        RunAndExpect(
            "review-regressions",
            body,
            []string{
                "1",
                "7",
                "2",
                "10",
                "non-generic",
                "String",
                "inferred-u",
                "explicit-u",
                "555",
                "string:specific=42",
                "object:123=99",
                "99",
                "2",
                "added-prop",
                "added-idx",
                "77",
                "200",
                "82",
                "200",
                "Z",
                "Z!",
                "55",
                "56",
                "110",
                "111"
            }
        )
    }

    @Fact
    func ReviewRound2Regressions_SingleRefIndexerGenericStaticNamedArgsTieBreakInLiveAndNumericWidening_ExecuteAndVerify() {
        const body = `
// Finding 1: single-arg ref-returning extension indexer evaluates getter once per compound/postfix write.
let rb = Box()
rb.Items[0] = 50
rb.RefIndexCalls = 0
rb[cast[byte](0)] += 5
Console.WriteLine(rb.RefIndexCalls)
Console.WriteLine(rb.Items[0])
let oldSingleRef = rb[cast[byte](0)]++
Console.WriteLine(rb.RefIndexCalls)
Console.WriteLine(oldSingleRef)
Console.WriteLine(rb.Items[0])

// Finding 2: constructed generic static extension property write and compound write.
List[int32].StaticCounter = 10
Console.WriteLine(List[int32].StaticCounter)
List[int32].StaticCounter += 5
Console.WriteLine(List[int32].StaticCounter)

// Finding 3: named arguments (in-order and reordered) on static extension methods.
Console.WriteLine(Box.StaticAdder(a: 11, c: 22))
Console.WriteLine(Box.StaticAdder(c: 20, a: 15))

// Finding 4: non-generic beats generic even with unrelated or applicable write-only property of same name.
let b = Box()
Console.WriteLine(b.PreferConcrete)
Console.WriteLine(b.MixedTieBreak)

// Finding 5: in-receiver setter keeps live lvalue reference when RHS mutates receiver storage.
var lp = Point{ X: 1, Y: 2 }
let mutateLive = func(v int32) int32 {
    lp.X = 50
    return v
}
lp.InObserve = mutateLive(10)
Console.WriteLine(PointObserver.LastSum)

let liveArr = []Point{ Point{ X: 3, Y: 4 } }
var liveIdxCalls = 0
let pickLive = func() int32 {
    liveIdxCalls++
    return 0
}
let mutateElem = func(v int32) int32 {
    liveArr[0].X = 80
    return v
}
liveArr[pickLive()].InObserve = mutateElem(7)
Console.WriteLine(liveIdxCalls)
Console.WriteLine(PointObserver.LastSum)

// Finding 6: mixed getter/write-only indexer pool ranks int32 -> long ahead of int32 -> double.
let nb = NumericIndexBox()
Console.WriteLine(nb[5])
nb[5] = "ok"
Console.WriteLine(nb.Log)
`
        RunAndExpect(
            "review-round2-regressions",
            body,
            []string{
                "1",
                "55",
                "2",
                "55",
                "56",
                "10",
                "15",
                "33",
                "35",
                "concrete",
                "box-non-generic",
                "60",
                "1",
                "87",
                "long:5",
                "long:5=ok"
            }
        )
    }

    @Fact
    func ReviewRound3Regressions_RefIdentityInAndRefReturnIndexersStaticSpecificityParamsAndNamedGeneric_ExecuteAndVerify() {
        const body = `
// Finding 1: exact ref long receiver succeeds on int64 (int32 rejected in DiagnosticCases).
var lval int64 = 1
lval.RefLongWriteOnly = 99
Console.WriteLine(lval)
lval["set-long"] = 123
Console.WriteLine(lval)

// Finding 3: in Point extension indexer on array element evaluates index once and observes live storage.
let inPts = []Point{ Point{ X: 5, Y: 6 } }
var inIdxCalls = 0
let pickIn = func() int32 {
    inIdxCalls++
    return 0
}
let mutateIn = func(v int32) int32 {
    inPts[0].X = 70
    return v
}
inPts[pickIn()]["live"] = mutateIn(9)
Console.WriteLine(inIdxCalls)
Console.WriteLine(PointObserver.LastSum)

// Finding 4: writable ref-returning indexer in extension(ref Point p) mutates array element via captured address.
let refPts = []Point{ Point{ X: 1, Y: 2 } }
var refIdxCalls = 0
let pickRef = func() int32 {
    refIdxCalls++
    return 0
}
refPts[pickRef()][cast[byte](0)] = 444
Console.WriteLine(refIdxCalls)
Console.WriteLine(refPts[0].X)

// Finding 5: concrete static extension property beats generic static extension property on List[int32].
Console.WriteLine(List[int32].SpecificStatic)
Console.WriteLine(List[string].SpecificStatic)

// Finding 6 & 7: expanded params and reordered named arguments on generic static extension methods in generic blocks.
Console.WriteLine(List[int32].Head("first", "second"))
Console.WriteLine(List[int32].EchoNamed(value: "named-ok", ignored: 0))
`
        RunAndExpect(
            "review-round3-regressions",
            body,
            []string{"99", "123", "1", "79", "1", "444", "int-list", "generic-list", "first", "named-ok"}
        )
    }

    @Fact
    func ReviewRound4Regressions_HierarchyOrderByValueSnapshotStaticRefWriteAndConstantNarrowing_ExecuteAndVerify() {
        const body = `
// Finding 2: List<T> beats IEnumerable<T> for both extension property and indexer even when IEnumerable<T> is declared first.
let nums = List[int32]()
nums.Add(1)
Console.WriteLine(nums.RankKind)
Console.WriteLine(nums[OrderKey{}])

// Finding 3: by-value Point extension indexer reads pre-index snapshot tempVar even when ref Point indexers are in scope.
let snapPts = []Point{ Point{ X: 10, Y: 2 } }
let mutateXAndTag = func() float64 {
    snapPts[0].X = 999
    return 1.0
}
snapPts[0][mutateXAndTag()] += 5
Console.WriteLine(PointObserver.LastSum)

// Finding 4: simple assignment and compound assignment on static ref-returning extension property.
Box.StaticRefCounter = 41
Console.WriteLine(Box.StaticRefCounter)
Box.StaticRefCounter += 1
Console.WriteLine(Box.StaticRefCounter)

// Finding 5: constant integer 1 narrows to write-only this[byte] ahead of read/write this[long]; 300 uses this[long].
let cb = ConstNarrowBox()
cb[1] = "fit"
Console.WriteLine(cb.Log)
cb[300] = "wide"
Console.WriteLine(cb.Log)
`
        RunAndExpect(
            "review-round4-regressions",
            body,
            []string{"list", "list-idx", "25", "41", "42", "byte:1=fit", "long:300=wide"}
        )
    }

    @Fact
    func ReviewRound5Regressions_AssignmentConversionsInIndexersStaticInheritanceSpecificityAndOptionalRanking_ExecuteAndVerify() {
        const extraDecls = `
func RunByValOnIn(in p Point, mutate () -> int32) {
    p.ByValueObserve = mutate()
}
`
        const body = `
// Findings 1 & 2: assignment conversions (numeric widening & boxing) on static/instance property, ref-property, and indexer writes.
Box.StaticLong = 123
Console.WriteLine(Box.StaticLong)
Box.StaticRefLong = 321
Console.WriteLine(Box.StaticRefLong)
let wb = Box()
wb.LongValue = 456
Console.WriteLine(wb.LongValue)
wb[cast[object]("box")] = 789
Console.WriteLine(wb.BoxedLast)

// Finding 3 (positive control): exact Cell[object] matches extension(ref Cell<object>).
var objCell = Cell[object]()
objCell.RefObjWriteOnly = 77
Console.WriteLine(objCell.Value)

// Finding 4: this[in InKey, int] captures key address once before RHS in both simple and compound writes.
let ikb = InKeyBox()
let keys = []InKey{ InKey{ Id: 1 }, InKey{ Id: 2 } }
var simpleCalls = 0
let pickSimple = func() int32 {
    let idx = simpleCalls
    simpleCalls++
    return idx
}
let rhsMutate = func() int32 {
    simpleCalls = 1
    return 55
}
ikb[keys[pickSimple()], 10] = rhsMutate()
Console.WriteLine(simpleCalls)
Console.WriteLine(ikb.LastWrite)

var compCalls = 0
let pickComp = func() int32 {
    let idx = compCalls
    compCalls++
    return idx
}
ikb[keys[pickComp()], 20] += 5
Console.WriteLine(compCalls)
Console.WriteLine(ikb.LastWrite)

// Finding 5: MakeBox()[MakeKey()] evaluates receiver before implicit in index spill, and explicit in key works.
let evalLog = List[string]()
let makeBox = func() InKeyBox {
    evalLog.Add("box")
    return ikb
}
let makeKey = func() InKey {
    evalLog.Add("key")
    return InKey{ Id: 9 }
}
let r1 = makeBox()[makeKey()]
Console.WriteLine(string.Join(",", evalLog) + ":" + r1.ToString())
let explicitKey = InKey{ Id: 42 }
Console.WriteLine(ikb[in explicitKey])

// Finding 6: static extension methods and properties match derived receivers and generic base/interface patterns.
Console.WriteLine(DerivedExtTarget.BaseSeed())
Console.WriteLine(DerivedExtTarget.BaseStaticProp)
Console.WriteLine(List[int32].EnumerableStatic())

// Finding 7: static extension method ranking preserves receiver specificity (List<T> beats T).
Console.WriteLine(List[int32].PickSpecific())
Console.WriteLine(Box.PickSpecific())

// Finding 8: generic static extension PickOverload<T>(int) binds even when Box defines non-generic PickOverload(int).
Console.WriteLine(Box.PickOverload(5))
Console.WriteLine(Box.PickOverload[string](5))

// Finding 9: by-value extension setter on in Point parameter observes pre-RHS snapshot even if RHS mutates backing storage.
var aliasPt = Point{ X: 12, Y: 0 }
RunByValOnIn(in aliasPt, () -> {
    aliasPt.X = 900
    return 3
})
Console.WriteLine(PointObserver.LastSum)

// Finding 10: read/write this[int] beats write-only this[int, int = 0] via shared optional-parameter tie-breaker.
let optBox = OptIdxBox()
Console.WriteLine(optBox[1])
optBox[2] = "v"
Console.WriteLine(optBox.Log)
optBox[2, 3] = "w"
Console.WriteLine(optBox.Log)
`
        let dir = CreateWorkDir("review-round5-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let fullSource = "package App6335\nimport System\nimport System.Collections.Generic\nimport ExtDemo6335\n" +
                extraDecls +
                "\nfunc Main() {\n" +
                body +
                "\n}\n"
            let log = Compile(dir, "App.gs", fullSource, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "'review-round5-regressions' must compile. Log:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "123",
                    "321",
                    "456",
                    "789",
                    "77",
                    "1",
                    "1:10=55",
                    "1",
                    "1:20=60",
                    "box,key:9",
                    "42",
                    "from-base",
                    "base-prop",
                    "enum-static:Int32",
                    "from-List",
                    "from-T",
                    "ordinary:5",
                    "ext:String:5",
                    "15",
                    "one:1",
                    "one:2=v",
                    "opt:2,3=w"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func CellOfSourceClass_RejectedOnRefCellObjectExtensionProperty() {
        let dir = CreateWorkDir("diag_ref_cell_object")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const src = `package DiagCell6335
import System
import ExtDemo6335

class MyGsItem { }

func Main() {
    var cell = Cell[MyGsItem]()
    cell.RefObjWriteOnly = 1
}
`
            let log = Compile(dir, "App.gs", src, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.False(File.Exists(appPath), "Cell[MyGsItem] must not bind to extension(ref Cell<object>):\n" + log)
            Assert.Contains("GS0158", ErrorIds(log))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound6Regressions_SymbolicStaticMatchSwappedBaseParamsIndexerAndNullabilityWarning_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round6-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Positive execution checks: Findings 2, 3, 4 (positive), and 6.
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R6
import System
import System.Collections.Generic
import ExtDemo6335

class MyGsItem { }

func Main() {
    // Finding 2: List[MyGsItem] must select extension<T>(List<T>), not erased extension(List<object>).
    Console.WriteLine(List[MyGsItem].ObjVsGeneric)

    // Finding 3: Swapped[int32, string] : Dictionary<string, int32> infers K=string, V=int32.
    Console.WriteLine(Swapped[int32, string].PairTypes())
    let (k, v) = Swapped[int32, string].DefaultPair()
    let ks string = k ?? "nil-k"
    let vi int32 = v
    Console.WriteLine(ks + ":" + vi.ToString())

    // Finding 4 (positive control): reference type satisfies ClassOnly<T> where T : class.
    Console.WriteLine(Box.ClassOnly("ok"))

    // Finding 6: params extension indexer this[params int[] indices] works for 1 and 2 args (read/write/compound).
    let pb = ParamsIdxBox()
    Console.WriteLine(pb[1])
    Console.WriteLine(pb[1, 2])
    pb[1] = "a"
    Console.WriteLine(pb.Log)
    pb[1, 2] = "b"
    Console.WriteLine(pb.Log)
    pb[1, 2] += "!"
    Console.WriteLine(pb.Log)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-6 positive suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "from-generic:MyGsItem",
                    "String:Int32",
                    "nil-k:0",
                    "String",
                    "1",
                    "1,2",
                    "1=a",
                    "1,2=b",
                    "1,2=1,2!"
                },
                NonEmptyLines(output)
            )

            // Finding 2 negative: List[MyGsItem] must NOT match extension(List<object>).
            let objOnlyPath = Path.Combine(dir, "ObjOnly.dll")
            const objOnlySrc = `package ObjOnly6335
import System
import System.Collections.Generic
import ExtDemo6335

class MyGsItem { }

func Main() {
    Console.WriteLine(List[MyGsItem].ObjOnlyStatic)
}
`
            let objOnlyLog = Compile(dir, "ObjOnly.gs", objOnlySrc, objOnlyPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(objOnlyPath),
                "List[MyGsItem] must not match extension(List<object>):\n" + objOnlyLog
            )
            Assert.Contains("GS0158", ErrorIds(objOnlyLog))

            // Finding 4 negative: source value struct must be rejected by ClassOnly<T>(T x) where T : class.
            let structArgPath = Path.Combine(dir, "StructArg.dll")
            const structArgSrc = `package StructArg6335
import System
import ExtDemo6335

struct MyGsVal {
    public var N int32
}

func Main() {
    Console.WriteLine(Box.ClassOnly(MyGsVal{ N: 1 }))
}
`
            let structArgLog = Compile(
                dir,
                "StructArg.gs",
                structArgSrc,
                structArgPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(structArgPath),
                "Value struct must not satisfy ClassOnly<T> where T : class:\n" + structArgLog
            )
            Assert.Contains("GS0159", ErrorIds(structArgLog))

            // Finding 7: ref Cell<string?> extension setter on Cell[string] must report GS0612 (fails under /warnaserror).
            let warnPath = Path.Combine(dir, "RefNullWarn.dll")
            const warnSrc = `package RefNullWarn6335
import System
import ExtDemo6335

func Main() {
    var c = Cell[string]{ Value: "hi" }
    c.ClearNullable = 1
}
`
            let warnLog = Compile(
                dir,
                "RefNullWarn.gs",
                warnSrc,
                warnPath,
                "/target:exe",
                "/warnaserror",
                "/reference:" + libPath
            )
            Assert.False(File.Exists(warnPath), "GS0612 must fail under /warnaserror:\n" + warnLog)
            Assert.Contains("GS0612", ErrorIds(warnLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound7Regressions_WriteOnlyGenericParamsRepeatedSlotClosedBlockSymAndParamsVsBase_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round7-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Positive execution checks: Findings 1, 2 (matching), 4, and 5.
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R7
import System
import System.Collections.Generic
import ExtDemo6335

class MyGsA { }
class MyGsB { }

func Main() {
    // Finding 1: write-only generic params extension indexer on List[int32] accepts expanded args.
    let xs = List[int32]()
    xs[1, 2, 3] = "v"
    Console.WriteLine(ListParamsLog.LastWrite)

    // Finding 2 (positive control): matching Pair[MyGsA, MyGsA] binds extension<T>(InvariantPair<T, T>).
    Console.WriteLine(InvariantPair[MyGsA, MyGsA].SamePair)

    // Finding 4: closed generic-block static extension uses saved symbolic args during applicability.
    Console.WriteLine(List[MyGsA].PickParam(MyGsB()))
    Console.WriteLine(List[MyGsA].PickParam(MyGsA()))

    // Finding 5: expanded params candidate with better conversion vector beats normal base-object candidate.
    Console.WriteLine(RankDerived.ParamsVsObj("x"))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-7 positive suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"Int32:1,2,3=v", "MyGsA", "obj:0", "typed:MyGsA", "derived-params:x"},
                NonEmptyLines(output)
            )

            // Finding 2 negative: Pair[MyGsA, MyGsB] must NOT match extension<T>(InvariantPair<T, T>).
            let pairPath = Path.Combine(dir, "MismatchPair.dll")
            const pairSrc = `package MismatchPair6335
import System
import ExtDemo6335

class MyGsA { }
class MyGsB { }

func Main() {
    Console.WriteLine(InvariantPair[MyGsA, MyGsB].SamePair)
}
`
            let pairLog = Compile(dir, "MismatchPair.gs", pairSrc, pairPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(pairPath),
                "Pair[MyGsA, MyGsB] must not match extension<T>(Pair<T, T>):\n" + pairLog
            )
            Assert.Contains("GS0158", ErrorIds(pairLog))

            // Finding 6 negative: unrelated generic interfaces IA<List<T>> vs IB<T> remain ambiguous.
            let dualPath = Path.Combine(dir, "DualIface.dll")
            const dualSrc = `package DualIface6335
import System
import ExtDemo6335

func Main() {
    Console.WriteLine(DualImpl.DualPick())
}
`
            let dualLog = Compile(dir, "DualIface.gs", dualSrc, dualPath, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(dualPath), "IA<List<T>> vs IB<T> must remain ambiguous:\n" + dualLog)
            Assert.Contains("GS0160", ErrorIds(dualLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound8Regressions_WriteOnlyMultiIdxAndStaticExtCallParity_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round8-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Positive execution checks: Findings 2, 3, 4, and 5.
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R8
import System
import System.Collections.Generic
import ExtDemo6335

class MyGsA {
    var Id int32
}

func Main() {
    // Finding 2: deferred untyped default argument binds through static extension overload resolution.
    Console.WriteLine(Box.StaticAdder(default, 1))

    // Finding 3: untyped arrow lambdas resolve delegate targets against static extensions (non-generic & generic block).
    Console.WriteLine(Box.Apply((x) -> x + 1))
    Console.WriteLine(List[MyGsA].ApplyUser(MyGsA{ Id: 19 }, (a) -> a.Id + 1))
    Console.WriteLine(List[int32].MapBlock(7, (n) -> n * 3))

    // Finding 4: inline out var binds and declares the typed local on static extensions (non-generic & generic block).
    if Box.TryValue(out var v) {
        Console.WriteLine(v)
    }
    if List[MyGsA].TryMake(MyGsA{ Id: 88 }, out var outA) {
        Console.WriteLine(outA.Id)
    }

    // Finding 5: overloaded method-group argument infers U on generic static extension.
    Console.WriteLine(Box.MapFromGroup(Helper6335.Convert))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-8 positive suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"1", "42", "20", "21", "77", "88", "int:5"}, NonEmptyLines(output))

            // Finding 1 negative: reading a write-only multi-param instance indexer must be rejected, not fall through to extension.
            let woPath = Path.Combine(dir, "WriteOnlyMultiIdx.dll")
            const woSrc = `package WriteOnlyMultiIdx6335
import System
import ExtDemo6335

func Main() {
    let b = WriteOnlyMultiIdxBox()
    Console.WriteLine(b[1, 2])
}
`
            let woLog = Compile(dir, "WriteOnlyMultiIdx.gs", woSrc, woPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(woPath),
                "Write-only multi-param instance indexer read must not fall through to extension:\n" + woLog
            )
            Assert.Contains("GS0116", ErrorIds(woLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound9Regressions_ParamsCompoundWriteBackDefaultIndexAndGenericBlockMethodGroup_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round9-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R9
import System
import System.Collections.Generic
import ExtDemo6335

func Main() {
    // Finding 1: b[1] += 5 must retain the selected params extension indexer on write-back, not ordinary this[int[]].
    let overlap = ArrayIdxOverlapBox()
    overlap[1] += 5
    Console.WriteLine(overlap.LastSetter)

    // Finding 2: bare default index argument binds against unique extension indexer this[int] (read, write, compound).
    let defBox = DefaultIdxBox()
    Console.WriteLine(defBox[default])
    defBox[default] = 7
    Console.WriteLine(defBox[default])
    defBox[default] += 2
    Console.WriteLine(defBox[default])

    // Finding 3: generic-block static method infers own type argument U from overloaded method group.
    Console.WriteLine(List[int32].MapBlock(5, Helper6335.Convert))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-9 regression suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"ext:1=15", "0", "7", "9", "int:5"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound10Regressions_CompoundIndexerSetterVisibilityAndOptionalDefaultArg_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round10-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Finding 2: extension indexer this[int i, int j = 0] works with b[1] += 5 and b[1]++ (all 4 setter args).
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R10
import System
import ExtDemo6335

func Main() {
    let opt = OptArgIdxBox()
    opt[1] += 5
    Console.WriteLine(opt.LastLog)
    let prev = opt[1]++
    Console.WriteLine(prev)
    Console.WriteLine(opt.LastLog)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-10 optional-arg compound indexer must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"set:1,0=15", "15", "set:1,0=16"}, NonEmptyLines(output))

            // Finding 1: public getter + private/non-friend internal setter must be rejected on b[0] += 1 and b[0]++.
            for (tag, expr) in[](string, string){
                ("priv-compound", "b[0] += 1"),
                ("priv-inc", "b[0]++"),
                ("internal-compound", "b[true] += 1"),
                ("internal-inc", "b[true]++")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package NegR10
import ExtDemo6335

func Main() {
    let b = RestrictedSetterIdxBox()
    ` + expr + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(negPath),
                    "Inaccessible extension indexer setter must be rejected for " + tag + ":\n" + negLog
                )
                Assert.Contains("GS0116", ErrorIds(negLog))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound11Regressions_UserCompoundOperatorsAndSuspendingStaticExtension_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round11-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R11
import System
import System.Threading.Tasks
import ExtDemo6335

class AccClass {
    var Total int32
    func operator +=(n int32) {
        Total += n * 10
    }
    shared {
        func operator +(a AccClass, n int32) AccClass -> AccClass{ Total: a.Total + n }
    }
}

struct AccStruct {
    var Total int32
    func operator +=(n int32) {
        Total += n * 10
    }
    shared {
        func operator +(a AccStruct, n int32) AccStruct -> AccStruct{ Total: a.Total + n }
    }
}

func Main() {
    // Finding 1a: instance, getter-only reference, ref-returning, and multi-index compound operators on class.
    let hc = Holder6335[AccClass]()
    hc.Item = AccClass{ Total: 1 }
    hc.MutableProp += 2
    Console.WriteLine(hc.Item.Total)
    hc.ReadOnlyProp += 3
    Console.WriteLine(hc.Item.Total)
    hc.RefProp += 4
    Console.WriteLine(hc.Item.Total)
    hc.SetGrid(0, 1, AccClass{ Total: 5 })
    hc[0, 1] += 2
    Console.WriteLine(hc.GetGrid(0, 1).Total)
    hc[0, 1, true] += 3
    Console.WriteLine(hc.GetGrid(0, 1).Total)

    // Finding 1b: static, getter-only static, and static ref-returning compound operators on class.
    Holder6335[AccClass].StaticMutableProp = AccClass{ Total: 2 }
    Holder6335[AccClass].StaticMutableProp += 1
    Console.WriteLine(Holder6335[AccClass].StaticReadOnlyProp.Total)
    Holder6335[AccClass].StaticReadOnlyProp += 2
    Console.WriteLine(Holder6335[AccClass].StaticReadOnlyProp.Total)
    Holder6335[AccClass].StaticRefProp += 3
    Console.WriteLine(Holder6335[AccClass].StaticReadOnlyProp.Total)

    // Finding 1c: value-struct compound operators stage, mutate in place, and write back via setter or ref.
    let hs = Holder6335[AccStruct]()
    hs.Item = AccStruct{ Total: 1 }
    hs.MutableProp += 2
    Console.WriteLine(hs.Item.Total)
    hs.RefProp += 3
    Console.WriteLine(hs.Item.Total)
    hs.SetGrid(1, 0, AccStruct{ Total: 4 })
    hs[1, 0] += 5
    Console.WriteLine(hs.GetGrid(1, 0).Total)
    Holder6335[AccStruct].StaticMutableProp = AccStruct{ Total: 6 }
    Holder6335[AccStruct].StaticMutableProp += 2
    Console.WriteLine(Holder6335[AccStruct].StaticReadOnlyProp.Total)
    Holder6335[AccStruct].StaticRefProp += 1
    Console.WriteLine(Holder6335[AccStruct].StaticReadOnlyProp.Total)

    // Finding 2: [Gsharp.Concurrency.Suspending] static extension returns logical int32, not ValueTask[int32].
    let value int32 = Box.FetchSuspended(23)
    Console.WriteLine(value)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-11 regression suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"21", "51", "91", "25", "55", "12", "32", "62", "21", "51", "54", "26", "36", "123"},
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound12Regressions_InterpolatedStringIdxModifierCheckExpandedGenericParamsAndSingleBindArgs_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round12-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Positive suite: Findings 1, 3, and 4.
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R12
import System
import System.Collections.Generic
import ExtDemo6335

class ListWrap {
    var Xs List[int32] = List[int32]()
}

func Main() {
    // Finding 1: interpolated string index on string selects extension indexer; bare default keeps char indexer.
    let greeting = "hello"
    let needle = "ll"
    Console.WriteLine(greeting["${needle}"])
    Console.WriteLine(greeting[default])

    // Finding 3: generic-block static method retains expanded params candidate when normal form is inapplicable.
    Console.WriteLine(List[int32].PickParams("a", cast[object]("b")))

    // Finding 4: deferred multi-index write & compound assignment reuse bound index args without re-binding after narrowing.
    let xs = List[int32]()
    xs.Add(10)
    xs.Add(20)
    xs.Add(30)
    xs.Add(40)
    var text string? = "ab"
    let reset = () -> {
        text = nil
        return 1
    }
    if text != nil {
        xs[text.Length, reset()] = 77
    }
    Console.WriteLine(xs[3])

    let wrap = ListWrap()
    wrap.Xs.Add(1)
    wrap.Xs.Add(2)
    wrap.Xs.Add(3)
    wrap.Xs.Add(4)
    text = "ab"
    if text != nil {
        wrap.Xs[text.Length, reset()] = 88
    }
    Console.WriteLine(wrap.Xs[3])

    text = "ab"
    if text != nil {
        xs[text.Length, reset()] += 3
    }
    Console.WriteLine(xs[3])
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-12 positive suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"2", "h", "Int32:Object:1", "77", "88", "80"}, NonEmptyLines(output))

            // Finding 2 negative: explicit ref/out modifiers on `in` extension indexer parameter must be rejected.
            for (tag, expr) in[](string, string){
                ("ref-on-in", "Console.WriteLine(box[ref k])"),
                ("out-on-in", "Console.WriteLine(box[out k])")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package NegR12
import System
import ExtDemo6335

func Main() {
    let box = InKeyBox()
    var k = InKey{ Id: 1 }
    ` + expr + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(negPath),
                    "Modifier mismatch on `in` extension indexer must fail for " + tag + ":\n" + negLog
                )
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound13Regressions_UnreadableInstancePropertyNotShadowedByExtensionGetter_ReportsError() {
        let dir = CreateWorkDir("review-round13-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            for (tag, expr) in[](string, string){
                ("writeonly-prop", "Console.WriteLine(b.WriteOnlyProp)"),
                ("private-get-prop", "Console.WriteLine(b.PrivateGetProp)")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package NegR13
import System
import ExtDemo6335

func Main() {
    let b = WriteOnlyPropBox()
    ` + expr + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(negPath),
                    "Unreadable instance property must not fall through to extension getter for " + tag + ":\n" + negLog
                )
                Assert.Contains("GS0158", ErrorIds(negLog))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound15Regressions_RefReceiverMethodStorageAndIteratorByRefTemps_ExecuteAndVerify() {
        let dir = CreateWorkDir("review-round15-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Positive execution checks: exact ref long receiver + synchronous iterator with RefFirst += 1 and idxRef += 2 before yield.
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6335R15
import System
import System.Collections.Generic
import ExtDemo6335

func RunIter(b Box) IEnumerable[int32] {
    b.Items[0] = 10
    b.RefFirst += 1
    yield b.Items[0]
    b[cast[byte](0)] += 2
    yield b.Items[0]
}

func Main() {
    var n int64 = 10
    n.BumpLong(5)
    Console.WriteLine(n)

    let b = Box()
    for item in RunIter(b) {
        Console.WriteLine(item)
    }
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Round-15 positive suite must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"15", "11", "13"}, NonEmptyLines(output))

            // Finding 1 negative: mutable int32 receiver must NOT widen to ref long extension method.
            let widenPath = Path.Combine(dir, "WidenRefLong.dll")
            const widenSrc = `package WidenRefLong6335
import ExtDemo6335

func Main() {
    var x int32 = 10
    x.BumpLong(5)
}
`
            let widenLog = Compile(dir, "WidenRefLong.gs", widenSrc, widenPath, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(widenPath),
                "Mutable int32 receiver must not bind to extension(ref long) method:\n" + widenLog
            )
            Assert.Contains("GS0159", ErrorIds(widenLog))

            // Round-16 Finding 1: narrowed `object` field (`if h.Value is int64`) on `extension(ref long)` passes
            // applicability as an lvalue while addressing `object` field storage, so `CheckByRefArgumentStorage`
            // must emit explicit GS0154 instead of leaving an undiagnosed error node.
            let narrowedFieldPath = Path.Combine(dir, "NarrowedFieldRefLong.dll")
            const narrowedFieldSrc = `package NarrowedFieldRefLong6335
import ExtDemo6335

class Holder {
    public let Value object = cast[int64](10)
}

func Main() {
    let h = Holder()
    if h.Value is int64 {
        h.Value.BumpLong(5)
    }
}
`
            let narrowedFieldLog = Compile(
                dir,
                "NarrowedFieldRefLong.gs",
                narrowedFieldSrc,
                narrowedFieldPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(narrowedFieldPath),
                "Narrowed object field must fail with explicit GS0154 storage mismatch on extension(ref long):\n" +
                    narrowedFieldLog
            )
            Assert.Contains("GS0154", ErrorIds(narrowedFieldLog))

            // Value-type nullable local narrowed by `!= nil` unwraps to an rvalue and rejects `extension(ref long)` with GS9002.
            let narrowedPath = Path.Combine(dir, "NarrowedRefLong.dll")
            const narrowedSrc = `package NarrowedRefLong6335
import ExtDemo6335

func Main() {
    var n int64? = 10
    if n != nil {
        n.BumpLong(5)
    }
}
`
            let narrowedLog = Compile(
                dir,
                "NarrowedRefLong.gs",
                narrowedSrc,
                narrowedPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(narrowedPath),
                "Narrowed int64? local must fail on extension(ref long):\n" + narrowedLog
            )
            Assert.Contains("GS9002", ErrorIds(narrowedLog))

            // Round-18 Finding 1: synchronous iterator ref-returning compound assignment with `yield` in RHS
            // must be rejected cleanly instead of dropping the un-hoisted ByRefTypeSymbol temporary across MoveNext.
            let yieldRefPropPath = Path.Combine(dir, "YieldRefProp.dll")
            const yieldRefPropSrc = `package YieldRefProp6335
import ExtDemo6335

func BadIter(b Box) sequence[int32] {
    b.RefFirst += {
        yield 0
        1
    }
    yield b.Items[0]
}

func Main() { }
`
            let yieldRefPropLog = Compile(
                dir,
                "YieldRefProp.gs",
                yieldRefPropSrc,
                yieldRefPropPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(yieldRefPropPath),
                "Synchronous iterator b.RefFirst += { yield 0; 1 } must fail cleanly:\n" + yieldRefPropLog
            )
            Assert.DoesNotContain("GS9998", yieldRefPropLog, StringComparison.Ordinal)
            Assert.NotEmpty(ErrorIds(yieldRefPropLog))

            let yieldRefIdxPath = Path.Combine(dir, "YieldRefIdx.dll")
            const yieldRefIdxSrc = `package YieldRefIdx6335
import ExtDemo6335

func BadIdxIter(b Box) sequence[int32] {
    b[cast[byte](0)] += {
        yield 0
        1
    }
    yield b.Items[0]
}

func Main() { }
`
            let yieldRefIdxLog = Compile(
                dir,
                "YieldRefIdx.gs",
                yieldRefIdxSrc,
                yieldRefIdxPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(yieldRefIdxPath),
                "Synchronous iterator b[cast[byte](0)] += { yield 0; 1 } must fail cleanly:\n" + yieldRefIdxLog
            )
            Assert.DoesNotContain("GS9998", yieldRefIdxLog, StringComparison.Ordinal)
            Assert.NotEmpty(ErrorIds(yieldRefIdxLog))

            // Round-18 Finding 2: collision-aware keyword escaping keeps exact `return_` unambiguous alongside `@return`.
            let kwPath = Path.Combine(dir, "KeywordCollision.dll")
            const kwSrc = `package KeywordCollision6335
import System
import ExtDemo6335

func Main() {
    let k = KeywordCollisionBox()
    Console.WriteLine(k.return_)
    Console.WriteLine(k.return__)
}
`
            let kwLog = Compile(dir, "KeywordCollision.gs", kwSrc, kwPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", kwLog, StringComparison.Ordinal)
            Assert.True(File.Exists(kwPath), "Keyword collision extension properties must compile:\n" + kwLog)
            IlVerifier.Verify(kwPath, []string{libPath})
            let (kwExit, kwOut) = RunDotnet(kwPath)
            Assert.Equal(0, kwExit)
            Assert.Equal([]string{"2", "1"}, NonEmptyLines(kwOut))

            // Finding 1 nullability warning: Cell[string] calling extension(ref Cell<string?>) method must report GS0612.
            let warnPath = Path.Combine(dir, "WarnRefNullMethod.dll")
            const warnSrc = `package WarnRefNullMethod6335
import ExtDemo6335

func Main() {
    var c = Cell[string]{ Value: "hi" }
    c.ClearCellMethod()
}
`
            let warnLog = Compile(
                dir,
                "WarnRefNullMethod.gs",
                warnSrc,
                warnPath,
                "/target:exe",
                "/warnaserror",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(warnPath),
                "ref Cell<string?> extension method on Cell[string] must report GS0612:\n" + warnLog
            )
            Assert.Contains("GS0612", warnLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func ReviewRound19Regressions_AsyncIteratorYieldDerivedWriteOnlyStringWriteAndStaticBlockPrecedence_VerifyAndExecute() {
        let dir = CreateWorkDir("review-round19-regressions")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)

            // Finding 3 positive + Finding 4 positive (Round 19 + Round 20): non-integer string extension indexer write works,
            // ordinary Box.PickTarget(int x) wins target-typing of `{ default }`, AND named `Box.PickTarget(y: { default })`
            // falls back to static extension `PickTarget(long y)` when ordinary `x` does not match parameter name `y`.
            let okPath = Path.Combine(dir, "OkRound19.dll")
            const okSrc = `package OkRound196335
import System
import ExtDemo6335

func Main() {
    let s = "hello"
    s["ll"] = 42
    Console.WriteLine(StringIdxSink.Last)
    Console.WriteLine(Box.PickTarget({ default }))
    Console.WriteLine(Box.PickTarget(y: { default }))
    Console.WriteLine(Box.MultiBlock({ default }, 7))
    Console.WriteLine(Box.MultiBlock({ default }, "ok"))
    let flag = false
    Console.WriteLine(Box.MultiBlock({
        if flag {
            default
        } else {
            false
        }
    }, "ok"))
    var text string? = "hi"
    let reset = func () string {
        text = nil
        return "ok"
    }
    if text != nil {
        Console.WriteLine(Box.MultiBlock({
            Console.WriteLine(text.Length)
            default
        }, reset()))
    }
}
`
            let okLog = Compile(dir, "OkRound19.gs", okSrc, okPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            Assert.True(File.Exists(okPath), "Round-19/20/21/22 positive cases must compile:\n" + okLog)
            IlVerifier.Verify(okPath, []string{libPath})
            let (okExit, okOut) = RunDotnet(okPath)
            Assert.Equal(0, okExit)
            Assert.Equal(
                []string{
                    "hello:ll=42",
                    "ordinary-int:0",
                    "ext-long:0",
                    "ordinary:0:7",
                    "ext-bool:False:ok",
                    "ext-bool:False:ok",
                    "2",
                    "ext-bool:False:ok"
                },
                NonEmptyLines(okOut)
            )

            // Round-20 & Round-22 negative: conflicting ordinary static overloads (including expanded `params` first slot)
            // must NOT fall back to static extensions.
            for (tag, callExpr) in[](string, string){
                ("ambig-target", "Box.AmbigTarget({ default })"),
                ("ambig-params", "Box.AmbigParams({ default }, 1)")
            } {
                let ambigTargetPath = Path.Combine(dir, tag + ".dll")
                let ambigTargetSrc = `package AmbigTarget6335
import System
import ExtDemo6335

func Main() {
    Console.WriteLine(` + callExpr + `)
}
`
                let ambigTargetLog = Compile(
                    dir,
                    tag + ".gs",
                    ambigTargetSrc,
                    ambigTargetPath,
                    "/target:exe",
                    "/reference:" + libPath
                )
                Assert.False(
                    File.Exists(ambigTargetPath),
                    "Conflicting ordinary static targets must not silently select static extension for " +
                        tag +
                        ":\n" +
                        ambigTargetLog
                )
                Assert.DoesNotContain("GS9998", ambigTargetLog, StringComparison.Ordinal)
                Assert.NotEmpty(ErrorIds(ambigTargetLog))
            }

            // Finding 1 negative: async iterator `b[cast[byte](0)] += { yield 0; 1 }` and `b.RefFirst += { yield 0; 1 }`
            // must be rejected cleanly with a managed-reference diagnostic, never crashing with InvalidOperationException.
            for (tag, stmt) in[](string, string){
                ("async-iter-ref-idx", "b[cast[byte](0)] += { yield 0; 1 }"),
                ("async-iter-ref-prop", "b.RefFirst += { yield 0; 1 }")
            } {
                let p = Path.Combine(dir, tag + ".dll")
                let src = `package AsyncIterRef6335
import System.Collections.Generic
import ExtDemo6335

async func BadAsyncIter(b Box) IAsyncEnumerable[int32] {
    ` + stmt + `
    yield b.Items[0]
}

func Main() { }
`
                let log = Compile(dir, tag + ".gs", src, p, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(p),
                    "Async iterator ref compound across yield must fail for " + tag + ":\n" + log
                )
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.NotEmpty(ErrorIds(log))
            }

            // Finding 2 negative: G# class derived from WriteOnlyPropBox must reject reads of inherited
            // WriteOnlyProp and PrivateGetProp with GS0158 instead of selecting the extension getter.
            for (tag, memberExpr) in[](string, string){
                ("derived-writeonly", "Console.WriteLine(DerivedWriteOnlyBox().WriteOnlyProp)"),
                ("derived-privateget", "Console.WriteLine(DerivedWriteOnlyBox().PrivateGetProp)")
            } {
                let p = Path.Combine(dir, tag + ".dll")
                let src = `package DerivedWriteOnly6335
import System
import ExtDemo6335

class DerivedWriteOnlyBox : WriteOnlyPropBox { }

func Main() {
    ` + memberExpr + `
}
`
                let log = Compile(dir, tag + ".gs", src, p, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(p),
                    "Derived unreadable CLR property must not fall through to extension getter for " + tag + ":\n" + log
                )
                Assert.Contains("GS0158", ErrorIds(log))
            }

            // Round-21 Finding 2 negative: G# interface inheriting imported `IWriteOnlyProp.Value { set; }`
            // must reject reading `x.Value` with GS0158 instead of selecting the extension getter.
            let ifaceWriteOnlyPath = Path.Combine(dir, "IfaceWriteOnly.dll")
            const ifaceWriteOnlySrc = `package IfaceWriteOnly6335
import ExtDemo6335

interface IGsWriteOnly : IWriteOnlyProp { }

func ReadValue(x IGsWriteOnly) int32 -> x.Value

func Main() { }
`
            let ifaceWriteOnlyLog = Compile(
                dir,
                "IfaceWriteOnly.gs",
                ifaceWriteOnlySrc,
                ifaceWriteOnlyPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(ifaceWriteOnlyPath),
                "G# interface inheriting write-only CLR property must not fall through to extension getter:\n" +
                    ifaceWriteOnlyLog
            )
            Assert.Contains("GS0158", ErrorIds(ifaceWriteOnlyLog))

            // Finding 3 negative: `string` built-in read-only char indexer blocks writable integer/default extension indexers.
            for (tag, writeStmt) in[](string, string){
                ("string-int-write", `s[0] = 'x'`),
                ("string-default-write", `s[default] = 'x'`)
            } {
                let p = Path.Combine(dir, tag + ".dll")
                let src = `package StringIntWrite6335
import ExtDemo6335

func Main() {
    let s = "abc"
    ` + writeStmt + `
}
`
                let log = Compile(dir, tag + ".gs", src, p, "/target:exe", "/reference:" + libPath)
                Assert.False(
                    File.Exists(p),
                    "Built-in read-only string indexer must block writable integer/default extension indexer for " +
                        tag +
                        ":\n" +
                        log
                )
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.NotEmpty(ErrorIds(log))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func InstanceMembersAlwaysTakePrecedenceOverExtensionPropertiesAndIndexers() {
        const body = `
let own = OwnMemberBox()
Console.WriteLine(own.Shadowed)
Console.WriteLine(own[0])
`
        RunAndExpect("precedence", body, []string{"instance-prop", "instance-idx"})
    }

    @Fact
    func ObliviousExtensionProperty_ImportsAsPlatformType() {
        let dir = CreateWorkDir("oblivious")
        try {
            let obliviousLib = CompileCSharp(dir, "ObliviousExt6335", ObliviousLibrarySource, nullable: false)
            let appPath = Path.Combine(dir, "App.dll")
            const src = `package ObliviousApp
import System
import ObliviousExt6335

func Main() {
    let o = OblivBox()
    // Platform type string! allows direct member access and optional null check.
    let s = o.Tag
    Console.WriteLine(s.Length)
    let maybe string? = o.Tag
    Console.WriteLine(maybe ?? "nil")

    // Finding 2: oblivious factory result OblivMultiBox! must prefer own multi-arg instance indexer over extension.
    let mb = OblivMultiBox.Create()
    mb[1, 2] = "v"
    Console.WriteLine(mb.LastSource)
}
`
            let log = Compile(dir, "App.gs", src, appPath, "/target:exe", "/reference:" + obliviousLib)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{obliviousLib})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"2", "ok", "instance:1,2=v"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func AccessibilityAndInternalsVisibleTo_EnforcedForExtensionProperties() {
        let dir = CreateWorkDir("ivt")
        try {
            let ivtLib = CompileCSharp(dir, "IvtExt6335", IvtLibrarySource, nullable: true)
            // Non-friend cannot see internal extension property or internal static holder.
            let deniedPath = Path.Combine(dir, "DeniedApp.dll")
            const deniedSrc = `package DeniedApp
import System
import IvtExt6335

func Main() {
    let b = IvtBox()
    Console.WriteLine(b.SecretProp)
}
`
            let deniedLog = Compile(dir, "DeniedApp.gs", deniedSrc, deniedPath, "/target:exe", "/reference:" + ivtLib)
            Assert.False(File.Exists(deniedPath), "Non-friend must not compile:\n" + deniedLog)
            Assert.Contains("GS0158", ErrorIds(deniedLog))

            // Friend assembly sees both internal extension property and internal static holder.
            let friendPath = Path.Combine(dir, "FriendExt6335.dll")
            const friendSrc = `package FriendExt6335
import System
import IvtExt6335

func Main() {
    let b = IvtBox()
    Console.WriteLine(b.SecretProp)
    Console.WriteLine(b.HolderSecret)
}
`
            let friendLog = Compile(
                dir,
                "FriendExt6335.gs",
                friendSrc,
                friendPath,
                "/target:exe",
                "/assemblyname:FriendExt6335",
                "/reference:" + ivtLib
            )
            Assert.DoesNotContain("GS9998", friendLog, StringComparison.Ordinal)
            Assert.True(File.Exists(friendPath), "Friend must compile:\n" + friendLog)
            IlVerifier.Verify(friendPath, []string{ivtLib})
            let (exit, output) = RunDotnet(friendPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"77", "88"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Theory
    @MemberData("DiagnosticCases")
    func InvalidExtensionPropertyAndIndexerUsages_ReportExpectedDiagnostics(
        name string,
        useExtImport bool,
        body string,
        expectedId string
    ) {
        let dir = CreateWorkDir("diag_" + name)
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let ambigLibPath = CompileCSharp(dir, "ExtAmbig6335", AmbiguityLibrarySource, nullable: true, libPath)
            let appPath = Path.Combine(dir, "App.dll")
            let imports = if useExtImport {
                "import System\nimport System.Collections.Generic\nimport ExtDemo6335\n"
            } else {
                "import System\nimport System.Collections.Generic\n"
            }
            let fullSource = "package DiagApp6335\n" + imports + "func Main() {\n" + body + "\n}\n"
            let log = Compile(
                dir,
                "App.gs",
                fullSource,
                appPath,
                "/target:exe",
                "/reference:" + libPath,
                "/reference:" + ambigLibPath
            )
            Assert.False(File.Exists(appPath), "'" + name + "' must not compile. Log:\n" + log)
            Assert.Contains(expectedId, ErrorIds(log))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func AmbiguousExtensionPropertiesAndIndexers_ReportDeterministicAmbiguityDiagnostics() {
        let dir = CreateWorkDir("ambig")
        try {
            let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
            let ambigLibPath = CompileCSharp(dir, "ExtAmbig6335", AmbiguityLibrarySource, nullable: true, libPath)

            // Ambiguous extension property -> GS0160.
            let propApp = Path.Combine(dir, "AmbigProp.dll")
            const propSrc = `package AmbigProp6335
import System
import ExtDemo6335
import ExtAmbig6335

func Main() {
    let b = Box()
    Console.WriteLine(b.Doubled)
}
`
            let propLog = Compile(
                dir,
                "AmbigProp.gs",
                propSrc,
                propApp,
                "/target:exe",
                "/reference:" + libPath,
                "/reference:" + ambigLibPath
            )
            Assert.False(File.Exists(propApp), "Ambiguous property must not compile:\n" + propLog)
            Assert.Contains("GS0160", ErrorIds(propLog))

            // Ambiguous extension indexer -> GS0160.
            let idxApp = Path.Combine(dir, "AmbigIdx.dll")
            const idxSrc = `package AmbigIdx6335
import System
import ExtDemo6335
import ExtAmbig6335

func Main() {
    let b = Box()
    Console.WriteLine(b[0])
}
`
            let idxLog = Compile(
                dir,
                "AmbigIdx.gs",
                idxSrc,
                idxApp,
                "/target:exe",
                "/reference:" + libPath,
                "/reference:" + ambigLibPath
            )
            Assert.False(File.Exists(idxApp), "Ambiguous indexer must not compile:\n" + idxLog)
            Assert.Contains("GS0160", ErrorIds(idxLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_SystemIndexAndRangeExtensionIndexers_ReadWriteCompoundAndPrecedence_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-index-range")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtIdx6388;

public class IndexRangeBox
{
    public int[] Data { get; } = new int[] { 10, 20, 30, 40 };
    public string LastRangeWrite { get; set; } = "";
    public int RangeCounter { get; set; }
}

public struct RefPointBox
{
    public int A;
    public int B;
}

public class NativeCountedBox
{
    public int Length => 3;
    public int this[int i] => (i + 1) * 100;
}

public class WriteOnlyIndexRangeBox
{
    public int LastIndexWrite;
    public string LastRangeWrite = "";
}

public static class IndexRangeExtensions
{
    extension(IndexRangeBox b)
    {
        public int this[Index idx]
        {
            get => b.Data[idx.GetOffset(b.Data.Length)];
            set => b.Data[idx.GetOffset(b.Data.Length)] = value;
        }

        public string this[Range range]
        {
            get
            {
                var (offset, length) = range.GetOffsetAndLength(b.Data.Length);
                return offset + ":" + length + ":" + b.Data[offset];
            }
            set => b.LastRangeWrite = range.ToString() + "=" + value;
        }
    }

    extension(ref RefPointBox p)
    {
        public int this[Index idx]
        {
            get => idx.GetOffset(2) == 0 ? p.A : p.B;
            set
            {
                if (idx.GetOffset(2) == 0) p.A = value;
                else p.B = value;
            }
        }
    }

    extension(NativeCountedBox b)
    {
        public int this[Index idx] => -999;
    }

    extension(WriteOnlyIndexRangeBox b)
    {
        public int this[Index idx]
        {
            set => b.LastIndexWrite = idx.GetOffset(4) + value;
        }

        public string this[Range range]
        {
            set => b.LastRangeWrite = range.ToString() + "=" + value;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtIdx6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388Idx
import System
import ExtIdx6388

func Main() {
    let b = IndexRangeBox()
    Console.WriteLine(b[^1])
    let idx = ^2
    Console.WriteLine(b[idx])
    b[^1] = 99
    Console.WriteLine(b[^1])
    b[idx] = 88
    Console.WriteLine(b[idx])
    b[^1] += 1
    Console.WriteLine(b[^1])

    // Single-evaluation check for side-effecting System.Index in compound assignment.
    var evals = 0
    let pickIdx = () -> {
        evals++
        return ^3
    }
    b[pickIdx()] += 5
    Console.WriteLine(evals)
    Console.WriteLine(b[^3])

    // Syntactic range and System.Range value reads + writes.
    Console.WriteLine(b[1..3])
    let r = ^3..^1
    Console.WriteLine(b[r])
    b[1..3] = "hi"
    Console.WriteLine(b.LastRangeWrite)
    b[r] = "yo"
    Console.WriteLine(b.LastRangeWrite)

    // Null-conditional System.Index and System.Range extension reads.
    var nb IndexRangeBox? = nil
    let missingIdx int32? = nb?[^1]
    let missingRange string? = nb?[1..3]
    Console.WriteLine(missingIdx == nil)
    Console.WriteLine(missingRange == nil)
    nb = b
    Console.WriteLine(nb?[^1] ?? -1)
    Console.WriteLine(nb?[1..3] ?? "none")

    // Ref-receiver struct extension indexer with System.Index read, write, and compound assignment.
    var rp = RefPointBox{ A: 5, B: 6 }
    Console.WriteLine(rp[^1])
    rp[^1] = 50
    rp[^1] += 7
    Console.WriteLine(rp.B)

    // Native/built-in indexers retain precedence over extension indexers.
    let nbNative = NativeCountedBox()
    Console.WriteLine(nbNative[^1])
    let s = "hello"
    Console.WriteLine(s[^1])
    Console.WriteLine(s[1..3])

    // Write-only System.Index and System.Range extension indexers allow writes.
    let wo = WriteOnlyIndexRangeBox()
    wo[^1] = 70
    Console.WriteLine(wo.LastIndexWrite)
    wo[1..2] = "ok"
    Console.WriteLine(wo.LastRangeWrite)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Issue #6388 Index/Range extension indexers must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "40",
                    "30",
                    "99",
                    "88",
                    "100",
                    "1",
                    "25",
                    "1:2:25",
                    "1:2:25",
                    "1..3=hi",
                    "^3..^1=yo",
                    "True",
                    "True",
                    "100",
                    "1:2:25",
                    "6",
                    "57",
                    "300",
                    "o",
                    "el",
                    "73",
                    "1..2=ok"
                },
                NonEmptyLines(output)
            )

            // Negative controls: reading write-only System.Index or System.Range extension indexers must fail with GS0116.
            for (tag, expr) in[](string, string){
                ("wo-from-end", "Console.WriteLine(wo[^1])"),
                ("wo-index-val", "let i = ^1\n    Console.WriteLine(wo[i])"),
                ("wo-range-lit", "Console.WriteLine(wo[1..2])"),
                ("wo-range-val", "let r = 1..2\n    Console.WriteLine(wo[r])")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package Neg6388Idx
import System
import ExtIdx6388

func Main() {
    let wo = WriteOnlyIndexRangeBox()
    ` + expr + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(negPath), "Write-only indexer read must fail for " + tag + ":\n" + negLog)
                Assert.Contains("GS0116", ErrorIds(negLog))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_StaticExtensionExplicitTypeArgsBlockProbing_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-static-explicit-probe")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtStaticProbe6388;

public class PlainTarget { }
public class AmbigTarget { }

public static class ProbeExtensionsA
{
    extension<T>(List<T>)
    {
        public static U Echo<U>(U value) => value;
        public static U EchoStruct<U>(U value) where U : struct => value;
        public static int ApplyExplicit<U>(Func<U, int> fn, U seed) => fn(seed);
    }

    extension(PlainTarget)
    {
        public static U EchoPlain<U>(U value) => value;
    }

    extension(AmbigTarget)
    {
        public static U EchoAmbig<U>(U value) => value;
    }
}

public static class ProbeExtensionsB
{
    extension(AmbigTarget)
    {
        public static U EchoAmbig<U>(U value) => value;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtStaticProbe6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388Probe
import System
import System.Collections.Generic
import ExtStaticProbe6388

func Main() {
    let a = List[int32].Echo[int32]({ default })
    let b = List[int32].Echo[string?]({ default })
    let c = List[int32].EchoStruct[int32]({ default })
    let d = PlainTarget.EchoPlain[int32]({ default })
    let e = List[int32].ApplyExplicit[int32]((x int32) -> x + 5, { default })
    Console.WriteLine(a)
    Console.WriteLine(b == nil)
    Console.WriteLine(c)
    Console.WriteLine(d)
    Console.WriteLine(e)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Issue #6388 explicit method type-arg probing must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"0", "True", "0", "0", "5"}, NonEmptyLines(output))

            // Negative controls: arity mismatch, constraint failure, and ambiguity must fail cleanly without GS9998.
            for (tag, callExpr) in[](string, string){
                ("arity", "let _ = List[int32].Echo[int32, string]({ default })"),
                ("constraint", "let _ = List[int32].EchoStruct[string]({ default })"),
                ("ambiguous", "let _ = AmbigTarget.EchoAmbig[int32]({ default })")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package Neg6388Probe
import System
import System.Collections.Generic
import ExtStaticProbe6388

func Main() {
    ` + callExpr + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.DoesNotContain("GS9998", negLog, StringComparison.Ordinal)
                Assert.False(File.Exists(negPath), "Negative case must fail for " + tag + ":\n" + negLog)
                Assert.NotEmpty(ErrorIds(negLog))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_GenericStaticExtensionLambdaInferenceFromNonLambdaArgs_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-static-lambda-infer")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtStaticLambda6388;

public static class LambdaExtensions
{
    extension<T>(List<T>)
    {
        public static R ApplyInput<U, R>(U input, Func<U, R> map) => map(input);
        public static R ApplyTwo<U, V, R>(U a, V b, Func<U, V, R> map) => map(a, b);
        public static R ApplyChain<U, V, R>(U seed, Func<U, V> f1, Func<V, R> f2) => f2(f1(seed));
        public static R OverloadedApply<U, R>(U input, Func<U, R> map) where U : struct => map(input);
        public static int OverloadedApply(string input, Func<string, int> map) => map(input);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtStaticLambda6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388Lambda
import System
import System.Collections.Generic
import ExtStaticLambda6388

func Main() {
    Console.WriteLine(List[int32].ApplyInput(3, (x) -> x + 1))
    Console.WriteLine(List[int32].ApplyTwo(3, "hi", (n, s) -> n + s.Length))
    Console.WriteLine(List[int32].ApplyChain(10, (x) -> x.ToString(), (s) -> s.Length))
    let optStr string? = nil
    Console.WriteLine(List[int32].ApplyInput(optStr, (s) -> s?.Length ?? 99))
    Console.WriteLine(List[int32].ApplyInput("abc", (s) -> s.Length))
    Console.WriteLine(List[int32].OverloadedApply(7, (x) -> x * 2))
    Console.WriteLine(List[int32].OverloadedApply("abcd", (s) -> s.Length))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Issue #6388 static lambda inference must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"4", "5", "2", "99", "3", "14", "4"}, NonEmptyLines(output))

            // Negative control: nullable non-lambda argument must infer string? for lambda input (dereference fails with nilable GS0158, not GS0304).
            let negPath = Path.Combine(dir, "NullDeref.dll")
            const negSrc = `package Neg6388Lambda
import System
import System.Collections.Generic
import ExtStaticLambda6388

func Main() {
    let optStr string? = nil
    Console.WriteLine(List[int32].ApplyInput(optStr, (s) -> s.Length))
}
`
            let negLog = Compile(dir, "NullDeref.gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(negPath), "Nullable lambda input dereference must fail:\n" + negLog)
            let negErrors = ErrorIds(negLog)
            Assert.Contains("GS0158", negErrors)
            Assert.DoesNotContain("GS0304", negErrors)
            Assert.Contains("?.", negLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_ExplicitTypeArgs_OpenProbeAndSameCompilationSymbolicTypes_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-explicit")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR1Explicit6388;

public class PlainTarget { }

public static class R1ExplicitExtensions
{
    extension(PlainTarget)
    {
        public static int Run<U>(Func<U, int> fn) => fn(default!);
        public static int RunSeed<U>(U seed, Func<U, int> fn) => fn(seed);
    }

    extension<T>(List<T>)
    {
        public static int ApplyExplicit<U>(Func<U, int> fn, U seed) => fn(seed);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1Explicit6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1Explicit
import System
import System.Collections.Generic
import ExtR1Explicit6388

class Item {
    public var Id int32
}

func Main() {
    Console.WriteLine(PlainTarget.Run[int32]((x) -> x + 1))
    Console.WriteLine(PlainTarget.RunSeed[Item](Item{ Id: 7 }, (x) -> x.Id + 3))
    Console.WriteLine(List[int32].ApplyExplicit[Item]((x Item) -> x.Id, Item{ Id: 5 }))
    Console.WriteLine(List[int32].ApplyExplicit[Item]((x) -> x.Id + 1, Item{ Id: 9 }))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 explicit type-arg probes must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"1", "10", "5", "10"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_ExpandedParamsStaticExtensionLambdaInference_ZeroAndSingleScalarArgs_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-params")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR1Params6388;

public static class R1ParamsExtensions
{
    extension<T>(List<T>)
    {
        public static R MapParams<R>(Func<T, R> map, params int[] tags) => map(default!);
        public static int RunParams<U>(U seed, Func<U, int> map, params int[] tags) => map(seed) + tags.Length;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1Params6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1Params
import System
import System.Collections.Generic
import ExtR1Params6388

func Main() {
    Console.WriteLine(List[int32].MapParams((x) -> x + 1))
    Console.WriteLine(List[int32].RunParams(3, (x) -> x + 1, 7))
    Console.WriteLine(List[int32].RunParams(3, (x) -> x + 1, 7, 8))
    Console.WriteLine(List[int32].RunParams(3, (x) -> x + 1, []int32{ 7, 8, 9 }))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 expanded params lambda inference must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"1", "5", "6", "7"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_AllowNullByValueParamStaticExtensionLambdaInference_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-allownull")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

namespace ExtR1AllowNull6388;

public static class R1AllowNullExtensions
{
    extension<T>(List<T>)
    {
        public static R MapAllowNull<R>([AllowNull] string input, Func<T, R> map) => map(default!);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1AllowNull6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1AllowNull
import System
import System.Collections.Generic
import ExtR1AllowNull6388

func Main() {
    let maybe string? = nil
    Console.WriteLine(List[int32].MapAllowNull(maybe, (x) -> x + 41))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 [AllowNull] lambda inference must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"41"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_RefParamStaticExtensionLambdaInference_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-ref")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR1Ref6388;

public static class R1RefExtensions
{
    extension<T>(List<T>)
    {
        public static R ApplyRef<R>(ref int n, Func<T, R> map)
        {
            n += 1;
            return map(default!);
        }

        public static R ApplyRefGeneric<U, R>(ref U n, Func<U, R> map) => map(n);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1Ref6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1Ref
import System
import System.Collections.Generic
import ExtR1Ref6388

func Main() {
    var n = 10
    Console.WriteLine(List[int32].ApplyRef(&n, (x) -> x + 5))
    Console.WriteLine(n)
    var m = 20
    Console.WriteLine(List[int32].ApplyRefGeneric(&m, (x) -> x + 2))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 ref-param lambda inference must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"5", "11", "22"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_GenericAndNonGenericStaticExtensionOverloadLambdaSelection_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-overload")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR1Overload6388;

public static class R1OverloadExtensions
{
    extension<T>(List<T>)
    {
        public static int Pick<U>(U seed, Func<U, int> map) => map(seed);
        public static int Pick(int seed, Func<string, int> map) => map("hello");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1Overload6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1Overload
import System
import System.Collections.Generic
import ExtR1Overload6388

func Main() {
    Console.WriteLine(List[int32].Pick(1, (s) -> s.Length))
    Console.WriteLine(List[int32].Pick(1, (n) -> n + 1))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 generic/non-generic overload lambda selection must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"5", "2"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R1_OpenGenericConstraintShapeDisprovesImpossibleOverload_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r1-open-constraint")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR1Constraint6388;

public static class R1ConstraintExtensions
{
    extension<T>(List<T>)
    {
        public static int BadOrGood<U, V>(U input, Func<string, int> map) where U : IEnumerable<V> => 0;
        public static int BadOrGood<U>(U input, Func<U, int> map) => map(input);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR1Constraint6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R1Constraint
import System
import System.Collections.Generic
import ExtR1Constraint6388

func Main() {
    Console.WriteLine(List[int32].BadOrGood(123, (x) -> x.ToString().Length))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R1 open generic constraint shape pruning must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"3"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_NativeObjectIndexerBeatsExtensionIndexAndRange_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-native-obj-idx")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR2NativeObj6388;

public class ObjIndexerBox
{
    public string LastWrite { get; set; } = "";
    public string this[object key]
    {
        get => "native:" + key;
        set => LastWrite = "native:" + key + "=" + value;
    }
}

public class WriteOnlyObjIndexerBox
{
    public string LastWrite { get; set; } = "";
    public string this[object key]
    {
        set => LastWrite = "wo:" + key + "=" + value;
    }
}

public class ReadOnlyObjIndexerBox
{
    public string this[object key] => "ro:" + key;
}

public static class R2ObjExtensions
{
    extension(ObjIndexerBox b)
    {
        public string this[Index idx]
        {
            get => "ext:" + idx;
            set => b.LastWrite = "ext:" + idx + "=" + value;
        }
        public string this[Range range]
        {
            get => "ext:" + range;
            set => b.LastWrite = "ext:" + range + "=" + value;
        }
    }

    extension(WriteOnlyObjIndexerBox b)
    {
        public string this[Index idx] => "ext:" + idx;
        public string this[Range range] => "ext:" + range;
    }

    extension(ReadOnlyObjIndexerBox b)
    {
        public string this[Index idx]
        {
            set { }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2NativeObj6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2NativeObj
import System
import ExtR2NativeObj6388

func Main() {
    let b = ObjIndexerBox()
    Console.WriteLine(b[^1])
    let idx = ^2
    Console.WriteLine(b[idx])
    b[^1] = "v1"
    Console.WriteLine(b.LastWrite)
    b[idx] = "v2"
    Console.WriteLine(b.LastWrite)
    Console.WriteLine(b[1..3])
    let r = ^3..^1
    Console.WriteLine(b[r])
    b[1..3] = "v3"
    Console.WriteLine(b.LastWrite)
    b[r] = "v4"
    Console.WriteLine(b.LastWrite)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "Native this[object] precedence must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "native:^1",
                    "native:^2",
                    "native:^1=v1",
                    "native:^2=v2",
                    "native:1..3",
                    "native:^3..^1",
                    "native:1..3=v3",
                    "native:^3..^1=v4"
                },
                NonEmptyLines(output)
            )

            // Negative controls: native write-only / read-only this[object] diagnostics must be preserved, not shadowed by extensions.
            for (tag, body) in[](string, string){
                ("wo-index", "let b = WriteOnlyObjIndexerBox()\n    Console.WriteLine(b[^1])"),
                ("wo-range-lit", "let b = WriteOnlyObjIndexerBox()\n    Console.WriteLine(b[1..3])"),
                ("wo-range-val", "let b = WriteOnlyObjIndexerBox()\n    let r = 1..3\n    Console.WriteLine(b[r])"),
                ("ro-index-write", "let b = ReadOnlyObjIndexerBox()\n    b[^1] = \"x\"")
            } {
                let negPath = Path.Combine(dir, tag + ".dll")
                let negSrc = `package NegR2NativeObj
import System
import ExtR2NativeObj6388

func Main() {
    ` + body + `
}
`
                let negLog = Compile(dir, tag + ".gs", negSrc, negPath, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(negPath), "Native accessor diagnostic must hold for " + tag + ":\n" + negLog)
                Assert.Contains("GS0116", ErrorIds(negLog))
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_SameInputDifferentReturnOverloads_BothOrdersAndOpenReturn_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-ret-targets")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR2RetTargets6388;

public static class R2RetExtensions
{
    extension<T>(List<T>)
    {
        public static string PickObjFirst<U>(U seed, Func<U, object> map) => "obj:" + map(seed);
        public static string PickObjFirst<U>(U seed, Func<U, string> map) => "str:" + map(seed);

        public static string PickStrFirst<U>(U seed, Func<U, string> map) => "str:" + map(seed);
        public static string PickStrFirst<U>(U seed, Func<U, object> map) => "obj:" + map(seed);

        public static string PickOpenRet(Func<int, int> map) => "int:" + map(1);
        public static string PickOpenRet<R>(Func<int, R> map) => "gen:" + typeof(R).Name + ":" + map(1);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2RetTargets6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2RetTargets
import System
import System.Collections.Generic
import ExtR2RetTargets6388

func Main() {
    Console.WriteLine(List[int32].PickObjFirst(1, (x) -> "ok"))
    Console.WriteLine(List[int32].PickStrFirst(1, (x) -> "ok"))
    Console.WriteLine(List[int32].PickStrFirst(1, (x) -> cast[object](x)))
    Console.WriteLine(List[int32].PickOpenRet((x) -> "ok"))
    Console.WriteLine(List[int32].PickOpenRet((x) -> x + 1))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R2 return-target overload selection must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"str:ok", "str:ok", "obj:1", "gen:String:ok", "int:2"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_OverloadRankingDisambiguatesCleanlyBoundLambdaTargets_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-rank")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR2Rank6388;

public static class R2RankExtensions
{
    extension<T>(List<T>)
    {
        public static int PickRanked(int seed, Func<int, int> map) => 100 + map(seed);
        public static int PickRanked(long seed, Func<string, int> map) => 200 + map("hi");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2Rank6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2Rank
import System
import System.Collections.Generic
import ExtR2Rank6388

func Main() {
    Console.WriteLine(List[int32].PickRanked(1, (x) -> 1))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R2 ranked lambda disambiguation must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"101"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_OpenConstraint_SameCompilationSliceSatisfiesIEnumerable_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-slice-constraint")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR2SliceConstraint6388;

public static class R2SliceExtensions
{
    extension<T>(List<T>)
    {
        public static V WalkItems<U, V>(U items, Func<U, V> map) where U : IEnumerable<V> => map(items);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2SliceConstraint6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2SliceConstraint
import System
import System.Collections.Generic
import ExtR2SliceConstraint6388

class MyItem {
    public var Id int32
}

func Main() {
    let arr = []MyItem{ MyItem{ Id: 7 } }
    let first = List[int32].WalkItems(arr, (xs) -> xs[0])
    Console.WriteLine(first.Id)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R2 same-compilation slice IEnumerable<V> constraint must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"7"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_OpenConstraint_NestedGenericShapeDisprovesImpossibleOverload_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-nested-constraint")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR2NestedConstraint6388;

public static class R2NestedExtensions
{
    extension<T>(List<T>)
    {
        public static int NestedCheck<U, V>(U input, Func<string, int> map) where U : IEnumerable<List<V>> => 0;
        public static int NestedCheck<U>(U input, Func<U, int> map) => map(input);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2NestedConstraint6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2NestedConstraint
import System
import System.Collections.Generic
import ExtR2NestedConstraint6388

func Main() {
    let nums = List[int32]()
    nums.Add(10)
    Console.WriteLine(List[int32].NestedCheck(nums, (xs) -> (xs.ToString()?.Length ?? 0) > 0 ? 42 : 0))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R2 nested open generic constraint pruning must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"42"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R2_OpenConstraint_CovariantValueTypeBoxingDisproved_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r2-variance-constraint")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR2VarianceConstraint6388;

public interface IBox<out A, B> { }
public class IntStrBox : IBox<int, string> { }

public static class R2VarianceExtensions
{
    extension<T>(List<T>)
    {
        public static int VarianceCheck<U, V>(U input, Func<string, int> map) where U : IBox<object, V> => 0;
        public static int VarianceCheck<U>(U input, Func<U, int> map) => map(input);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR2VarianceConstraint6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R2VarianceConstraint
import System
import System.Collections.Generic
import ExtR2VarianceConstraint6388

func Main() {
    let box = IntStrBox()
    Console.WriteLine(List[int32].VarianceCheck(box, (b) -> (b.ToString()?.Length ?? 0) > 0 ? 77 : 0))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R2 covariant value-type boxing rejection must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"77"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_UserDefinedImplicitConversionNonLambdaArg_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-user-conv")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR3UserConv6388;

public readonly struct Key
{
    public int Value { get; }
    public Key(int value) => Value = value;
}

public readonly struct Source
{
    public int Value { get; }
    public Source(int value) => Value = value;
    public static implicit operator Key(Source s) => new Key(s.Value);
}

public static class R3UserConvExtensions
{
    extension<T>(List<T>)
    {
        public static R MapKey<R>(Key input, Func<T, R> map) => map(default!);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3UserConv6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3UserConv
import System
import System.Collections.Generic
import ExtR3UserConv6388

func Main() {
    let src = Source(7)
    Console.WriteLine(List[int32].MapKey(src, (x) -> x + 5))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R3 user-defined implicit conversion non-lambda arg must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"5"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_ConstrainedInterfaceAndStructCompoundWriteback_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-constrained-struct-wb")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR3ConstrainedStruct6388;

public interface IObjIdx
{
    int this[object key] { get; set; }
}

public class ImplObjIdx : IObjIdx
{
    public int LastVal;
    public string LastKey = "";
    public int this[object key]
    {
        get => LastVal;
        set
        {
            LastKey = key.ToString() ?? "";
            LastVal = value;
        }
    }
}

public struct MutObjIdxStruct
{
    public int A;
    public int B;
    public int this[object key]
    {
        get => key is Index idx && idx.GetOffset(2) == 0 ? A : B;
        set
        {
            if (key is Index idx && idx.GetOffset(2) == 0) A = value;
            else B = value;
        }
    }
}

public static class R3ObjIdxExtensions
{
    extension(IObjIdx b)
    {
        public int this[Index idx]
        {
            get => -1;
            set { }
        }
    }

    extension(ref MutObjIdxStruct s)
    {
        public int this[Index idx]
        {
            get => -2;
            set { }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3ConstrainedStruct6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3ConstrainedStruct
import System
import ExtR3ConstrainedStruct6388

func WriteConstrained[T IObjIdx](x T) {
    x[^1] = 42
}

func Main() {
    let impl = ImplObjIdx()
    WriteConstrained(impl)
    Console.WriteLine(impl.LastKey + ":" + impl.LastVal.ToString())

    var s = MutObjIdxStruct{ A: 10, B: 20 }
    s[^1] += 5
    Console.WriteLine(s.B)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R3 constrained-T write and struct compound writeback must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"^1:42", "25"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_TargetTypedDefaultLambdaBodyWithDifferingReturnOverloads_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-default-ret")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR3DefaultRet6388;

public static class R3DefaultRetExtensions
{
    extension<T>(List<T>)
    {
        public static string PickDef(int seed, Func<int, string?> map) => "str:" + (map(seed) ?? "nil");
        public static string PickDef(long seed, Func<int, int> map) => "int:" + map(1);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3DefaultRet6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3DefaultRet
import System
import System.Collections.Generic
import ExtR3DefaultRet6388

func Main() {
    Console.WriteLine(List[int32].PickDef(1, (x) -> default))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R3 target-typed default lambda body must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"str:nil"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_GenericWinnerOnNonGenericExtensionBlockRanking_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-nongeneric-block-rank")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR3NonGenBlock6388;

public class PlainRankTarget { }

public static class R3NonGenBlockExtensions
{
    extension(PlainRankTarget)
    {
        public static string RankGen<U>(int seed, Func<int, U> map) => "int-gen:" + map(seed);
        public static string RankGen(long seed, Func<string, int> map) => "long:" + map("hi");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3NonGenBlock6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3NonGenBlock
import System
import ExtR3NonGenBlock6388

func Main() {
    Console.WriteLine(PlainRankTarget.RankGen(1, (x) -> 7))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R3 generic winner on non-generic extension block must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"int-gen:7"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_TwoLambdasWithDecisiveNonLambdaArg_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-two-lambdas")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR3TwoLambdas6388;

public static class R3TwoLambdaExtensions
{
    extension<T>(List<T>)
    {
        public static string PairPick<R1, R2>(int seed, Func<int, R1> f1, Func<int, R2> f2) => "int:" + f1(seed) + ":" + f2(seed);
        public static string PairPick<R1, R2>(long seed, Func<string, R1> f1, Func<string, R2> f2) => "long:" + f1("a") + ":" + f2("b");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3TwoLambdas6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3TwoLambdas
import System
import System.Collections.Generic
import ExtR3TwoLambdas6388

func Main() {
    Console.WriteLine(List[int32].PairPick(1, (x) -> 1, (y) -> 2))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R3 two-lambda call with decisive non-lambda arg must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"int:1:2"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_OpenConstraint_SameCompilationSymbolicInvariantTypeArg_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-sym-open-constraint")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR3SymConstraint6388;

public interface ISymBox<A, B>
{
    A Head { get; }
}

public static class R3SymConstraintExtensions
{
    extension<T>(List<T>)
    {
        public static V SymWalk<U, W, V>(U box, W witness, Func<U, V> map) where U : ISymBox<W, V> => map(box);
        public static int SymReject<U, W, V>(U box, W witness, Func<string, int> map) where U : ISymBox<W, V> => 0;
        public static int SymReject<U, W>(U box, W witness, Func<U, int> map) => map(box);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3SymConstraint6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3SymConstraint
import System
import System.Collections.Generic
import ExtR3SymConstraint6388

class Item {
    public var Id int32
}

class OtherItem { }

class ItemBox : ISymBox[Item, int32] {
    public prop Head Item {
        get
        set
    }
}

func Main() {
    let b = ItemBox{ Head: Item{ Id: 9 } }
    Console.WriteLine(List[int32].SymWalk(b, Item{ Id: 1 }, (x) -> x.Head.Id))
    Console.WriteLine(List[int32].SymReject(b, OtherItem(), (x) -> (x.ToString()?.Length ?? 0) > 0 ? 11 : 0))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R3 symbolic invariant open-constraint check must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"9", "11"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R3_OpenConstraint_CovariantBaseClassAndValueTypeGenericIdentity_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r3-base-and-kvp")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR3BaseAndKvp6388;

public interface ICovBox<out A, B>
{
    A Head { get; }
}

public interface IContraBox<in A> { }
public class NullableIntContra : IContraBox<int?> { }

public static class R3BaseAndKvpExtensions
{
    extension<T>(List<T>)
    {
        public static V WalkDerivedBox<U, V>(U box, Func<U, V> map) where U : ICovBox<Exception, V> => map(box);
        public static V WalkDict<U, V>(U dict, Func<U, V> map) where U : IEnumerable<KeyValuePair<V, int>> => map(dict);
        public static V WalkContraNullable<U, V>(U target, Func<U, V> map) where U : IContraBox<V?> where V : struct => map(target);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR3BaseAndKvp6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R3BaseAndKvp
import System
import System.Collections.Generic
import ExtR3BaseAndKvp6388

class MyDerivedEx : Exception {
    public init() : base("derived") { }
}

class DerivedBox : ICovBox[MyDerivedEx, string] {
    public prop Head MyDerivedEx {
        get
        set
    }
}

func Main() {
    let db = DerivedBox{ Head: MyDerivedEx() }
    Console.WriteLine(List[int32].WalkDerivedBox(db, (b) -> b.Head.Message))

    let d = Dictionary[string, int32]()
    d["k"] = 1
    Console.WriteLine(List[int32].WalkDict(d, (xs) -> xs.Count > 0 ? "k" : ""))

    let nc = NullableIntContra()
    Console.WriteLine(List[int32].WalkContraNullable(nc, (c) -> 33))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R3 covariant base-class and value-type generic identity constraints must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"derived", "k", "33"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R4_WritableStructWithInExtension_RefStruct_MutatingGetter_ConstrainedRefAndCompound_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r4-struct-and-constrained")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR4StructConstrained6388;

public struct MutStructWithInExt
{
    public int B;
    public int Gets;
    public int this[object key]
    {
        get
        {
            Gets++;
            return B;
        }
        set => B = value;
    }
}

public ref struct MutRefStruct
{
    public int B;
    public int this[object key]
    {
        get => B;
        set => B = value;
    }
}

public interface IObjIdx4
{
    int this[object key] { get; set; }
}

public class ImplObjIdx4 : IObjIdx4
{
    public int Val = 10;
    public int this[object key]
    {
        get => Val;
        set => Val = value;
    }
}

public interface IRefObjIdx4
{
    ref int this[object key] { get; }
}

public class ImplRefObjIdx4 : IRefObjIdx4
{
    public int Slot = 5;
    public ref int this[object key] => ref Slot;
}

public static class R4InExtensions
{
    extension(in MutStructWithInExt s)
    {
        public int this[Index idx] => -99;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR4StructConstrained6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R4StructConstrained
import System
import ExtR4StructConstrained6388

func IncConstrained[T IObjIdx4](x T) {
    let i = ^1
    x[i] += 3
}

func WriteRefConstrained[T IRefObjIdx4](x T) {
    x[^1] = 88
}

func Main() {
    var s = MutStructWithInExt{ B: 20, Gets: 0 }
    s[^1] += 5
    Console.WriteLine(s.B.ToString() + ":" + s.Gets.ToString())

    var rs = MutRefStruct{ B: 30 }
    rs[^1] += 7
    Console.WriteLine(rs.B)

    let impl = ImplObjIdx4()
    IncConstrained(impl)
    Console.WriteLine(impl.Val)

    let refImpl = ImplRefObjIdx4()
    WriteRefConstrained(refImpl)
    Console.WriteLine(refImpl.Slot)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R4 struct-with-in-ext, ref-struct, constrained ref-indexer, and constrained compound must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"25:1", "37", "13", "88"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R4_JointMultiLambdaViabilityAndConstrainedPartialRanking_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r4-joint-lambda-and-constraint-rank")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR4LambdaRank6388;

public static class R4LambdaRankExtensions
{
    extension<T>(List<T>)
    {
        public static string PairPick<R1, R2>(int seed, Func<int, R1> f1, Func<int, R2> f2) => "int:" + f1(seed) + ":" + f2(seed);
        public static string PairPick<R1, R2>(long seed, Func<string, R1> f1, Func<string, R2> f2) => "long:" + f1("a") + ":" + f2("abc");

        public static string PickConstrained<U>(int seed, Func<int, U> map) where U : struct => "struct:" + map(seed);
        public static string PickConstrained(long seed, Func<string, string> map) => "long:" + map("hi");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR4LambdaRank6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R4LambdaRank
import System
import System.Collections.Generic
import ExtR4LambdaRank6388

func Main() {
    Console.WriteLine(List[int32].PairPick(1, (x) -> 1, (y) -> y.Length))
    Console.WriteLine(List[int32].PickConstrained(1, (x) -> "ok"))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R4 joint multi-lambda viability and constrained ranking must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"long:1:3", "long:ok"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R4_SliceOfSourceStructAndNullableDerivedAndContravariantArrayOpenConstraints_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r4-open-constraints")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR4OpenConstraints6388;

public interface ICovNullBox<out A, B>
{
    A Head { get; }
}

public interface IConsumer4<in A> { }
public class ObjectConsumer4 : IConsumer4<object> { }
public class ArrayConsumer4 : IConsumer4<Array> { }

public static class R4OpenConstraintExtensions
{
    extension<T>(List<T>)
    {
        public static V WalkStructSlice<U, V>(U items, Func<U, V> map) where U : IEnumerable<V> => map(items);
        public static V WalkNullableDerived<U, V>(U box, Func<U, V> map) where U : ICovNullBox<Exception?, V> => map(box);
        public static V WalkContraSzArray<U, V>(U consumer, Func<U, V> map) where U : IConsumer4<V[]> => map(consumer);
        public static V WalkContraMultiArray<U, V>(U consumer, Func<U, V> map) where U : IConsumer4<V[,]> => map(consumer);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR4OpenConstraints6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R4OpenConstraints
import System
import System.Collections.Generic
import ExtR4OpenConstraints6388

struct ValItem {
    public var Id int32
}

class MyDerivedEx4 : Exception {
    public init() : base("ex4") { }
}

class NullableDerivedBox : ICovNullBox[MyDerivedEx4?, string] {
    public prop Head MyDerivedEx4? {
        get
        set
    }
}

func Main() {
    let vs = []ValItem{ ValItem{ Id: 12 } }
    let first = List[int32].WalkStructSlice(vs, (xs) -> xs[0])
    Console.WriteLine(first.Id)

    let nb = NullableDerivedBox{ Head: MyDerivedEx4() }
    Console.WriteLine(List[int32].WalkNullableDerived(nb, (b) -> b.Head?.Message ?? "nil"))

    let oc = ObjectConsumer4()
    Console.WriteLine(List[int32].WalkContraSzArray(oc, (c) -> 41))

    let ac = ArrayConsumer4()
    Console.WriteLine(List[int32].WalkContraMultiArray(ac, (c) -> 42))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R4 open-constraint regressions must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"12", "ex4", "41", "42"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R5_ConstrainedLiveStructGetter_SingleUserObjIndexer_ConstrainedRefCompoundOnce_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r5-constrained-user-ref")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR5Idx6388;

public interface IObjIdx5
{
    int this[object key] { get; set; }
}

public struct MutConstrainedStruct5 : IObjIdx5
{
    public int B;
    public int Gets;
    public int this[object key]
    {
        get
        {
            Gets++;
            return B;
        }
        set => B = value;
    }
}

public interface IRefObjIdx5
{
    ref int this[object key] { get; }
}

public class ImplRefObjIdx5 : IRefObjIdx5
{
    public int Slot = 10;
    public int Gets;
    public ref int this[object key]
    {
        get
        {
            Gets++;
            return ref Slot;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR5Idx6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R5Idx
import System
import ExtR5Idx6388

struct SingleUserObjIdx {
    public var Value int32
    public prop this[key object] int32 {
        get {
            return Value
        }
        set {
            Value = value
        }
    }
}

func IncConstrainedStruct[T IObjIdx5](ref x T) {
    x[^1] += 5
}

func IncConstrainedRefOnce[T IRefObjIdx5](x T) {
    x[^1] += 6
}

func Main() {
    var ms = MutConstrainedStruct5{ B: 20, Gets: 0 }
    IncConstrainedStruct(&ms)
    Console.WriteLine(ms.B.ToString() + ":" + ms.Gets.ToString())

    let rf = ImplRefObjIdx5()
    IncConstrainedRefOnce(rf)
    Console.WriteLine(rf.Slot.ToString() + ":" + rf.Gets.ToString())

    var u = SingleUserObjIdx{ Value: 7 }
    let r0 = u[^1]
    u[^1] = 40
    u[^1] += 2
    Console.WriteLine(r0.ToString() + ":" + u[^1].ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R5 constrained live struct getter, single user this[object], and single-eval ref compound must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"25:1", "16:1", "7:42"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R5_WarningOnlyLambdaProbe_DependentSiblingLambda_AndNonDelegateSibling_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r5-lambda-probes")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR5Lambda6388;

public sealed class WarnBox5
{
    public string Value = "abcd";
}

public static class R5LambdaExtensions
{
    extension<T>(List<T>)
    {
        public static string PickWarn(int seed, Func<WarnBox5, int> f) => "warn:" + f(new WarnBox5());
        public static string PickWarn(long seed, Func<int, int> f) => "long:" + f((int)seed);

        public static string PairDep<U, R>(int seed, Func<int, U> f1, Func<U, R> f2) => "int:" + f2(f1(seed));
        public static string PairDep<U, R>(long seed, Func<string, U> f1, Func<string, R> f2) => "long:" + f1("a") + ":" + f2("abc");

        public static string PickNonDel(int seed, Func<int, int> f1, string label) => "int:" + f1(seed) + ":" + label;
        public static string PickNonDel(long seed, Func<string, int> f1, Func<string, int> f2) => "long:" + f1("a") + ":" + f2("abc");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR5Lambda6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R5Lambda
import System
import System.Collections.Generic
import ExtR5Lambda6388

func Main() {
    Console.WriteLine(List[int32].PickWarn(1, (x) -> x.Value!!.Length))
    Console.WriteLine(List[int32].PairDep(1, (x) -> 1, (y) -> y.Length))
    Console.WriteLine(List[int32].PickNonDel(1, (x) -> 1, (y) -> y.Length))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R5 warning-only lambda probe, dependent sibling lambda, and non-delegate sibling must compile:\n" + log
            )
            Assert.Contains("GS0536", log, StringComparison.Ordinal)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"warn:4", "long:1:3", "long:1:3"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R5_CovariantRectangularArrayOpenConstraint_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r5-rect-variance")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR5Rect6388;

public interface ICovRectBox<out A, B>
{
    A Grid { get; }
}

public sealed class StrRectBox : ICovRectBox<string[,], int>
{
    public string[,] Grid { get; } = new string[,] { { "hi" } };
}

public static class R5RectExtensions
{
    extension<T>(List<T>)
    {
        public static W WalkRect<U, V, W>(U box, V sample, Func<U, W> map) where U : ICovRectBox<V[,], W> => map(box);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR5Rect6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R5Rect
import System
import System.Collections.Generic
import ExtR5Rect6388

class MyRectEx5 : Exception {
    public init() : base("r5") { }
}

class SymRectBox : ICovRectBox[[,]MyRectEx5, int32] {
    public prop Grid [,]MyRectEx5 {
        get
        set
    }
}

func Main() {
    let sb = StrRectBox()
    let obj object = "x"
    Console.WriteLine(List[int32].WalkRect(sb, obj, (b) -> b.Grid.Length))

    let ex Exception = Exception("base")
    let sym = SymRectBox{ Grid: [1, 1]MyRectEx5 }
    Console.WriteLine(List[int32].WalkRect(sym, ex, (b) -> b.Grid.Length))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R5 covariant rectangular-array open constraints must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"1", "1"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R6_NamedArgsWithExpandedParamsAndNormalParamsFallback_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r6-named-expanded-params")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR6Params6388;

public static class R6ParamsExtensions
{
    extension<T>(List<T>)
    {
        public static string PickNamedParams(int seed, Func<int, int> f1, Func<int, int> f2, params int[] tags)
            => "int:" + f1(seed) + ":" + f2(seed) + ":" + tags.Length;
        public static string PickNamedParams(long seed, Func<string, int> f1, Func<string, int> f2, params int[] tags)
            => "long:" + f1("a") + ":" + f2("b") + ":" + tags.Length;

        public static string PickNamedOnlyExpanded(int seed, Func<int, int> f1, Func<int, int> f2, params int[] tags)
            => "int:" + f1(seed) + ":" + f2(seed) + ":" + tags.Length;
        public static string PickNamedOnlyExpanded(long seed, Func<string, int> f1, Func<string, int> f2, int t1, int t2)
            => "long:" + f1("a") + ":" + f2("b") + ":" + t1 + ":" + t2;

        public static string PickParamsFallback<U>(int seed, Func<U, int> f1, Func<U, int> f2, params U[] tags)
            => "int:" + f1(tags[0]) + ":" + f2(tags[0]) + ":" + tags.Length;
        public static string PickParamsFallback(long seed, Func<string, int> f1, Func<string, int> f2, params int[] tags)
            => "long:" + f1("a") + ":" + f2("abc") + ":" + tags.Length;

        public static string PickBadNormal<U>(int seed, Func<int, int> f1, Func<U, int> f2, params U[] tags)
            => "int:" + f1(seed) + ":" + f2(tags[0]) + ":" + tags.Length;
        public static string PickBadNormal(long seed, Func<string, int> f1, Func<string, int> f2, params int[] tags)
            => "long:" + f1("a") + ":" + f2("abc") + ":" + tags.Length;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR6Params6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R6Params
import System
import System.Collections.Generic
import ExtR6Params6388

func Main() {
    Console.WriteLine(List[int32].PickNamedParams(seed: 1, (x) -> 1, (y) -> 2, 7, 8))
    Console.WriteLine(List[int32].PickNamedOnlyExpanded(seed: 1, (x) -> 1, (y) -> y + 2, 7, 8))
    Console.WriteLine(List[int32].PickParamsFallback(1, (x) -> x.Length, (y) -> y.Length, 7))
    Console.WriteLine(List[int32].PickBadNormal(1, (x) -> 1, (y) -> y.Length, 7))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R6 named-arg expanded params and normal-vs-expanded params fallback must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"int:1:2:2", "int:1:3:2", "long:1:3:1", "long:1:3:1"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R7_ConstrainedGenericReceiverSwap_BoxedIndexIdentity_AndInapplicableUserIndexerFallback_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r7-idx-edge-cases")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR7Idx6388;

public interface IObjIdx7
{
    int this[object key] { get; set; }
}

public sealed class ClassIdx7 : IObjIdx7
{
    public int Val;
    public int this[object key]
    {
        get => Val;
        set => Val = value;
    }
}

public struct StructIdx7 : IObjIdx7
{
    public int Val;
    public int Gets;
    public int this[object key]
    {
        get
        {
            Gets++;
            return Val;
        }
        set => Val = value;
    }
}

public sealed class IdentityBox7
{
    public int Val = 10;
    public object? LastGetKey;
    public object? LastSetKey;
    public int this[object key]
    {
        get
        {
            LastGetKey = key;
            return Val;
        }
        set
        {
            LastSetKey = key;
            Val = value;
        }
    }
}

public static class R7ObjectIndexExtensions
{
    public static int LastWritten;
    extension(object o)
    {
        public int this[Index idx]
        {
            get => idx.Value + 100;
            set => LastWritten = value + idx.Value;
        }
        public int this[Range r] => r.Start.Value * 10 + r.End.Value;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR7Idx6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R7Idx
import System
import ExtR7Idx6388

class UserStringOnly {
    public prop this[key string] int32 {
        get {
            return key.Length
        }
        set {
        }
    }
}

func SwapAndReturnIndex[T](ref slot T, replacement T) Index {
    slot = replacement
    return ^1
}

func IncWithSwap[T IObjIdx7](ref x T, replacement T) {
    x[SwapAndReturnIndex(&x, replacement)] += 5
}

func Main() {
    let orig = ClassIdx7{ Val: 10 }
    let repl = ClassIdx7{ Val: 100 }
    var cRef = orig
    IncWithSwap(&cRef, repl)
    Console.WriteLine(orig.Val.ToString() + ":" + repl.Val.ToString())

    var s = StructIdx7{ Val: 20, Gets: 0 }
    let sRepl = StructIdx7{ Val: 100, Gets: 0 }
    IncWithSwap(&s, sRepl)
    Console.WriteLine(s.Val.ToString() + ":" + s.Gets.ToString())

    var sVar = StructIdx7{ Val: 30, Gets: 0 }
    let idxVar = ^1
    sVar[idxVar] += 5
    Console.WriteLine(sVar.Val.ToString() + ":" + sVar.Gets.ToString())

    let ib = IdentityBox7()
    ib[^1] += 1
    Console.WriteLine(ib.Val.ToString() + ":" + object.ReferenceEquals(ib.LastGetKey, ib.LastSetKey).ToString())

    let u = UserStringOnly()
    let r1 = u[^2]
    u[^3] = 70
    let r2 = u[1..4]
    Console.WriteLine(r1.ToString() + ":" + R7ObjectIndexExtensions.LastWritten.ToString() + ":" + r2.ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R7 constrained swap, single-boxed Index key identity, and inapplicable user indexer fallback must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"15:100", "105:1", "35:1", "11:True", "102:73:14"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R7_NullableSliceAndSymbolicArrayToSystemArrayOpenConstraints_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r7-open-array-constraints")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR7OpenArr6388;

public interface ICovNullArr7<out A, B>
{
    A Items { get; }
}

public interface ICovArrBase7<out A, B>
{
    A Data { get; }
}

public interface IInvArrBox7<A, B> { }
public sealed class StrArrBox7 : IInvArrBox7<string[], int> { }

public static class R7OpenArrExtensions
{
    extension<T>(List<T>)
    {
        public static V WalkNullableSlice<U, V>(U box, Func<U, V> map) where U : ICovNullArr7<V[]?, int> => map(box);
        public static W WalkArrayBase<U, W>(U box, Func<U, W> map) where U : ICovArrBase7<Array, W> => map(box);

        public static string PickInvArr<U, V, W>(U box, V sample, Func<V[], W> map) where U : IInvArrBox7<V[], W> => "bad";
        public static string PickInvArr<W>(object box, object sample, Func<StrArrBox7, W> map) => "ok:" + map((StrArrBox7)box);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR7OpenArr6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R7OpenArr
import System
import System.Collections.Generic
import ExtR7OpenArr6388

class MyItem7 {
    public var Id int32
}

class NullableSliceBox7 : ICovNullArr7[[]?MyItem7, int32] {
    public prop Items []?MyItem7 {
        get
        set
    }
}

class SymSliceBox7 : ICovArrBase7[[]MyItem7, int32] {
    public prop Data []MyItem7 {
        get
        set
    }
}

func Main() {
    let nb = NullableSliceBox7{ Items: []MyItem7{ MyItem7{ Id: 9 } } }
    Console.WriteLine(List[int32].WalkNullableSlice(nb, (b) -> b.Items!![0]).Id)

    let sb = SymSliceBox7{ Data: []MyItem7{ MyItem7{ Id: 1 }, MyItem7{ Id: 2 } } }
    Console.WriteLine(List[int32].WalkArrayBase(sb, (b) -> b.Data.Length))

    let inv = StrArrBox7()
    let obj object = "x"
    Console.WriteLine(List[int32].PickInvArr(inv, obj, (b) -> b.GetType().Name))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R7 nullable slice and symbolic array to System.Array open constraints must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"9", "2", "ok:StrArrBox7"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R7_ScalarAgainstOpenNormalParamsArrayDoesNotMaskCompetingOverload_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r7-open-params-array-shape")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR7OpenParams6388;

public static class R7Helpers
{
    public static string Kind(object x) => "obj";
    public static string Kind(object[] x) => "arr";
}

public static class R7OpenParamsExtensions
{
    extension<T>(List<T>)
    {
        public static string PickOpenArr<U>(int seed, Func<int, int> f1, Func<int, int> f2, params U[] tags) where U : class
            => "class:" + f1(seed) + ":" + f2(seed) + ":" + tags.Length;
        public static string PickOpenArr(long seed, Func<string, int> f1, Func<string, int> f2, params int[] tags)
            => "long:" + f1("a") + ":" + f2("b") + ":" + tags.Length;

        public static string SingleMethodParams<U>(Func<U, string> f, Func<U, int> g, params U[] xs)
            => f(xs[0]) + ":" + g(xs[0]) + ":" + xs.Length;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR7OpenParams6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R7OpenParams
import System
import System.Collections.Generic
import ExtR7OpenParams6388

func Main() {
    Console.WriteLine(List[int32].PickOpenArr(1, (x) -> 1, (y) -> 2, 7))
    Console.WriteLine(List[int32].SingleMethodParams((x) -> R7Helpers.Kind(x), (y) -> y.Length, []object{}))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R7 scalar against open normal params array and single-method normal-vs-expanded params must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"long:1:2:1", "arr:0:1"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R8_ExpressionTreeTarget_ExpandedPartialRanking_AndImplicitArrayConversion_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r8-expr-tree-expanded-rank-implicit-arr")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq.Expressions;

namespace ExtR8Static6388;

public sealed class PlainTarget8 { }

public sealed class BoxToArr8
{
    public static implicit operator int[](BoxToArr8 b) => new[] { 9 };
}

public static class R8StaticExtensions
{
    extension(PlainTarget8)
    {
        public static string Pick(int seed, Expression<Func<int, int>> f) => "expr:" + f.Compile()(seed);
        public static string Pick(long seed, Func<string, int> f) => "func:" + f("a");
    }

    extension<T>(List<T>)
    {
        public static string PickExpRank<U, R, S>(Func<int, R> f1, Func<int, S> f2, params U[] tags)
            => "gen:" + f1(1) + ":" + f2(2) + ":" + tags[0];
        public static string PickExpRank<R, S>(Func<string, R> f1, Func<string, S> f2, params long[] tags)
            => "long:" + f1("a") + ":" + f2("b") + ":" + tags[0];

        public static string Go<U>(U[] arr, Func<int, U> map) => "go:" + map(arr.Length);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR8Static6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R8Static
import System
import System.Collections.Generic
import ExtR8Static6388

func Main() {
    Console.WriteLine(PlainTarget8.Pick(1, (x) -> 1))
    Console.WriteLine(List[int32].PickExpRank((x) -> 1, (y) -> 2, 7))
    Console.WriteLine(List[int32].Go(BoxToArr8(), (x) -> x + 1))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R8 expression-tree target, expanded partial ranking, and implicit-array conversion must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"expr:1", "gen:1:2:7", "go:2"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R8_InapplicableSoleUserIndexerRangeWriteFallsBackToExtension_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r8-range-write-fallback")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR8RangeWrite6388;

public static class R8RangeWriteExtensions
{
    public static int LastRangeWritten;
    extension(object o)
    {
        public int this[Range r]
        {
            get => r.Start.Value * 10 + r.End.Value;
            set => LastRangeWritten = r.Start.Value + r.End.Value + value;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR8RangeWrite6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R8RangeWrite
import System
import ExtR8RangeWrite6388

class UserStringOnly8 {
    public prop this[key string] int32 {
        get {
            return key.Length
        }
        set {
        }
    }
}

func Main() {
    let u = UserStringOnly8()
    u[1..3] = 55
    Console.WriteLine(R8RangeWriteExtensions.LastRangeWritten)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R8 inapplicable sole user indexer Range write must fall back to imported extension:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"59"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R9_ConstantNarrowingDefaultUserIndexerPrecedenceAndSourceImplicitArrayConversion_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r9-narrowing-default-and-src-implicit-arr")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR9Polish6388;

public static class R9PolishExtensions
{
    public static int ExtIntWrites;
    public static int ExtObjWrites;
    extension(object o)
    {
        public int this[int i]
        {
            get => -1;
            set => ExtIntWrites += value;
        }
        public int this[object k]
        {
            get => -2;
            set => ExtObjWrites += value;
        }
    }

    extension<T>(List<T>)
    {
        public static string Go9<U>(U[] arr, Func<int, U> map) => "go:" + map(arr.Length);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR9Polish6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R9Polish
import System
import System.Collections.Generic
import ExtR9Polish6388

class ByteIdx9 {
    public var Val int32
    public prop this[key uint8] int32 {
        get {
            return Val
        }
        set {
            Val = value + cast[int32](key)
        }
    }
}

class IntIdx9 {
    public var Val int32
    public prop this[key int32] int32 {
        get {
            return Val
        }
        set {
            Val = value + key
        }
    }
}

class SrcBoxToArr9 {
    shared {
        public func operator implicit(b SrcBoxToArr9) []int32 -> []int32{ 4, 5 }
    }
}

func Main() {
    let b = ByteIdx9()
    b[1] = 9
    Console.WriteLine(b.Val.ToString() + ":" + R9PolishExtensions.ExtIntWrites.ToString())

    let u = IntIdx9()
    u[default] = 17
    Console.WriteLine(u.Val.ToString() + ":" + R9PolishExtensions.ExtObjWrites.ToString())

    Console.WriteLine(List[int32].Go9(SrcBoxToArr9(), (x) -> x + 1))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R9 constant-narrowing / default native user indexer precedence and source op_Implicit array must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"10:0", "17:0", "go:3"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R10_GenericSourceImplicitArrayAndInterpolatedFormattableStringIndexerPrecedence_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r10-generic-implicit-arr-and-formattable-idx")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR10Final6388;

public static class R10FinalExtensions
{
    public static int ExtStringWrites;
    extension(object o)
    {
        public int this[string s]
        {
            get => -1;
            set => ExtStringWrites += value;
        }
    }

    extension<T>(List<T>)
    {
        public static string Go10<U>(U[] arr, Func<int, U> map) => "go:" + map(arr.Length);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR10Final6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R10Final
import System
import System.Collections.Generic
import ExtR10Final6388

class GenBox10[T] {
    public var Item T
    public init(item T) {
        Item = item
    }
    shared {
        public func operator implicit(b GenBox10[T]) T -> b.Item
    }
}

class FormattableIdx10 {
    public var LastFormat string = ""
    public prop this[key FormattableString] int32 {
        get {
            return key.ArgumentCount
        }
        set {
            LastFormat = key.Format + ":" + value.ToString()
        }
    }
}

func Main() {
    let gb = GenBox10[[]int32]([]int32{ 4, 5, 6 })
    Console.WriteLine(List[int32].Go10(gb, (x) -> x + 1))

    let f = FormattableIdx10()
    let x = 7
    f["v=$x"] = 9
    Console.WriteLine(f.LastFormat + ":" + R10FinalExtensions.ExtStringWrites.ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R10 generic source op_Implicit array and FormattableString native indexer precedence must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"go:4", "v={0}:9:0"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R11_ConstrainedClassAndSourceInterfaceIndexersBeatExtension_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r11-constrained-class-and-src-iface")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR11Constrained6388;

public class BaseIdx11
{
    public int Val = 10;
    public int this[object key]
    {
        get => Val;
        set => Val = value;
    }
}

public static class R11Extensions
{
    public static int ExtHits;
    extension(object o)
    {
        public int this[Index idx]
        {
            get { ExtHits++; return -100; }
            set { ExtHits++; }
        }
        public int this[Range r]
        {
            get { ExtHits++; return -200; }
            set { ExtHits++; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR11Constrained6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R11Constrained
import System
import ExtR11Constrained6388

interface ISrcIdx11 {
    prop this[key object] int32 { get; set; }
}

class SrcImpl11 : ISrcIdx11 {
    public var Val int32 = 20
    public prop this[key object] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
}

class SrcBaseIdx11 {
    public var Val int32 = 30
    public prop this[key object] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
}

func ReadClrClass[T BaseIdx11](x T) int32 -> x[^1]
func WriteClrClass[T BaseIdx11](x T, v int32) {
    x[^1] = v
}
func CompoundClrClass[T BaseIdx11](x T) {
    x[^1] += 3
}
func ReadClrClassRange[T BaseIdx11](x T) int32 {
    let r = 1..3
    return x[1..3] + x[r]
}
func WriteClrClassRange[T BaseIdx11](x T, v int32) {
    x[1..3] = v
}
func ReadTransitive[B BaseIdx11, T B](x T) int32 -> x[^1]

func ReadSrcIface[T ISrcIdx11](x T) int32 -> x[^1]
func WriteSrcIface[T ISrcIdx11](x T, v int32) {
    x[^1] = v
}
func CompoundSrcIface[T ISrcIdx11](x T) {
    x[^1] += 4
}
func ReadSrcIfaceRange[T ISrcIdx11](x T) int32 -> x[1..3]
func WriteSrcIfaceRange[T ISrcIdx11](x T, v int32) {
    x[1..3] = v
}

func ReadSrcClass[T SrcBaseIdx11](x T) int32 -> x[^1] + x[1..3]
func WriteSrcClass[T SrcBaseIdx11](x T, v int32) {
    x[^1] = v
}

func Main() {
    let b = BaseIdx11()
    let b0 = ReadClrClass(b)
    WriteClrClass(b, 12)
    CompoundClrClass(b)
    let br = ReadClrClassRange(b)
    WriteClrClassRange(b, 18)
    let bt = ReadTransitive[BaseIdx11, BaseIdx11](b)
    Console.WriteLine(b0.ToString() + ":" + br.ToString() + ":" + bt.ToString())

    let si = SrcImpl11()
    let s0 = ReadSrcIface(si)
    WriteSrcIface(si, 22)
    CompoundSrcIface(si)
    let sr = ReadSrcIfaceRange(si)
    WriteSrcIfaceRange(si, 29)
    Console.WriteLine(s0.ToString() + ":" + sr.ToString() + ":" + si.Val.ToString())

    let sc = SrcBaseIdx11()
    let c0 = ReadSrcClass(sc)
    WriteSrcClass(sc, 35)
    Console.WriteLine(c0.ToString() + ":" + sc.Val.ToString())
    Console.WriteLine(R11Extensions.ExtHits)
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R11 constrained CLR class, source interface, source class, and transitive indexers must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"10:30:18", "20:26:29", "60:35", "0"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R12_MultiOverloadUserIndexerFallback_ReceiverBeforeRhs_AndConstrainedShapes_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r12-constrained-and-receiver-capture")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR12Idx6388;

public interface IClrObjIdx12
{
    int this[object key] { get; set; }
}

public class CountedSliceBase12
{
    private readonly int[] _items = new[] { 10, 20, 30, 40 };
    public int Length => _items.Length;
    public int this[int index]
    {
        get => _items[index];
        set => _items[index] = value;
    }
    public string Slice(int start, int length) => start + ":" + length + ":" + _items[start];
}

public class ProtectedBaseIdx12
{
    private int _secret = 5;
    protected int this[object key]
    {
        get => _secret;
        set => _secret = value;
    }
}

public static class R12ObjectExtensions
{
    public static int ExtReads;
    public static int ExtWrites;
    extension(object o)
    {
        public int this[Index idx]
        {
            get { ExtReads++; return 1000 + idx.Value; }
            set { ExtWrites += value; }
        }
        public int this[Range r]
        {
            get { ExtReads++; return 2000 + r.Start.Value * 10 + r.End.Value; }
            set { ExtWrites += value; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR12Idx6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R12Idx
import System
import ExtR12Idx6388

class MultiInapplicableIdx12 {
    public prop this[key string] int32 {
        get { return key.Length }
        set { }
    }
    public prop this[key DateTime] int32 {
        get { return key.Year }
        set { }
    }
}

interface ISwapSrc12 {
    prop this[key object] int32 { get; set; }
}

class SwapUserIdx12 : ISwapSrc12 {
    public var Val int32 = 0
    public prop this[key object] int32 {
        get { return Val }
        set { Val = value }
    }
}

struct SwapStruct12 : ISwapSrc12 {
    public var Val int32
    public prop this[key object] int32 {
        get { return Val }
        set { Val = value }
    }
}

interface ISrcInheritsClr12 : IClrObjIdx12 { }

class ClrIfaceImpl12 : ISrcInheritsClr12 {
    public var Val int32 = 77
    public prop this[key object] int32 {
        get { return Val }
        set { Val = value }
    }
}

interface IFmtIdx12 {
    prop this[key FormattableString] int32 { get; set; }
}

class FmtImpl12 : IFmtIdx12 {
    public var LastFmt string = ""
    public prop this[key FormattableString] int32 {
        get { return key.Format.Length }
        set { LastFmt = key.Format + ":" + value.ToString() }
    }
}

class DerivedProtectedIdx12 : ProtectedBaseIdx12 {
    public func UseProt[T DerivedProtectedIdx12](x T) int32 {
        x[^1] = 44
        return x[^1]
    }
}

func SwapAndReturn[T](ref slot T, repl T, value int32) int32 {
    slot = repl
    return value
}

func ReadMulti[T MultiInapplicableIdx12](x T) int32 -> x[^2] + x[1..4]
func WriteMulti[T MultiInapplicableIdx12](x T, v int32) {
    x[^1] = v
}
func SetConstrainedSwap[T ISwapSrc12](ref x T, repl T, value int32) {
    x[^1] = SwapAndReturn(&x, repl, value)
}
func ReadInheritedClrIface[T ISrcInheritsClr12](x T) int32 -> x[^1]
func UseCountedSlice[T CountedSliceBase12](x T) string {
    let last = x[^1]
    x[^1] = last + 5
    let sl = x[1..3]
    let r = 2..4
    let sl2 = x[r]
    return last.ToString() + ":" + x[^1].ToString() + ":" + sl + ":" + sl2
}
func UseFmt[T IFmtIdx12](x T) int32 {
    let n = 7
    x["k=$n"] = 12
    return x["r=$n"]
}

func Main() {
    let m = MultiInapplicableIdx12()
    let m1 = m[^1] + m[1..3]
    m[^1] = 10
    let m2 = ReadMulti(m)
    WriteMulti(m, 20)
    Console.WriteLine(m1.ToString() + ":" + m2.ToString() + ":" + R12ObjectExtensions.ExtWrites.ToString())

    let orig1 = SwapUserIdx12()
    let repl1 = SwapUserIdx12()
    var b1 = orig1
    b1[^1] = SwapAndReturn(&b1, repl1, 99)
    Console.WriteLine(orig1.Val.ToString() + ":" + repl1.Val.ToString())

    let orig2 = SwapUserIdx12()
    let repl2 = SwapUserIdx12()
    var b2 = orig2
    SetConstrainedSwap(&b2, repl2, 88)
    Console.WriteLine(orig2.Val.ToString() + ":" + repl2.Val.ToString())

    var st = SwapStruct12{ Val: 1 }
    let stRepl = SwapStruct12{ Val: 2 }
    SetConstrainedSwap(&st, stRepl, 66)
    Console.WriteLine(st.Val)

    let extBefore = R12ObjectExtensions.ExtReads
    let ci = ClrIfaceImpl12()
    let ciVal = ReadInheritedClrIface(ci)

    let cs = CountedSliceBase12()
    let csOut = UseCountedSlice(cs)

    let fi = FmtImpl12()
    let fiLen = UseFmt(fi)

    let dp = DerivedProtectedIdx12()
    let dpVal = dp.UseProt(dp)

    let extDelta = R12ObjectExtensions.ExtReads - extBefore
    Console.WriteLine(ciVal.ToString() + "|" + csOut + "|" + fi.LastFmt + ":" + fiLen.ToString() + "|" + dpVal.ToString() + "|" + extDelta.ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R12 multi-overload fallback, receiver-before-RHS, and constrained shapes must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"3014:3016:30", "99:0", "88:0", "66", "77|40:45:1:2:20:2:2:30|k={0}:12:5|44|0"},
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R12_ExplicitDelegateTypeParam_InDelegateParam_AndNullableConstraintLeaf_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r12-delegate-param-in-and-nullable-leaf")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR12Static6388;

public interface IInvNullBox12<A, B>
{
    int Tag { get; }
}

public sealed class NullableStringBox12 : IInvNullBox12<string?, int>
{
    public int Tag => 55;
}

public static class R12StaticExtensions
{
    extension<T>(List<T>)
    {
        public static string PickDel<D>(int seed, D del) where D : Delegate
            => "del:" + ((Func<int, int>)(object)del)(seed);
        public static string PickDel<D>(long seed, Func<string, int> f) where D : Delegate
            => "long:" + f("a");

        public static string PickIn(int seed, in Func<int, int> f) => "in:" + f(seed);
        public static string PickIn(long seed, Func<string, int> f) => "long:" + f("a");

        public static string MapNullLeaf<W, U, V>(W seed, U box, Func<U, V> map)
            where W : class
            where U : IInvNullBox12<W?, V>
            => "leaf:" + map(box);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR12Static6388", fixtureSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            const okSrc = `package App6388R12Static
import System
import System.Collections.Generic
import ExtR12Static6388

func Main() {
    Console.WriteLine(List[int32].PickDel[Func[int32, int32]](1, (x) -> 1))
    Console.WriteLine(List[int32].PickIn(1, (x) -> 1))
    Console.WriteLine(List[int32].MapNullLeaf("hi", NullableStringBox12(), (b) -> b.Tag))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R12 explicit Delegate type arg, in Func param, and nullable constraint leaf must compile:\n" + log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"del:1", "in:1", "leaf:55"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R13_ExactSourceIndex_CountedCapture_PrivateLen_SourceCountedWrite_AndExplicitIface_ExecuteAndVerify() {
        let dir = CreateWorkDir("r13_idx_shapes")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR13Shapes;

public interface IExplicitIdx13
{
    int this[Index i] { get; }
}

public class ExplicitIdxClass13 : IExplicitIdx13
{
    public int this[object key] => 400;
    int IExplicitIdx13.this[Index i] => 999;
}

public class ClrCountedSwap13
{
    public int Tag;
    public int Length => 3;
    public int this[int i] => Tag + i;
}

public interface IHasLen13
{
    int Length { get; }
}

public interface IHasIntIdx13
{
    int this[int i] { get; set; }
}

public interface IHasSlice13
{
    int Slice(int start, int length);
}

public class SplitImpl13 : IHasLen13, IHasIntIdx13, IHasSlice13
{
    private readonly int[] _data = { 10, 20, 30 };
    public int Length => _data.Length;
    public int this[int i]
    {
        get => _data[i];
        set => _data[i] = value;
    }
    public int Slice(int start, int length) => start * 100 + length;
}

public class FormattableCompound13
{
    public int Stored = 10;
    public string LastKey = "";
    public int this[FormattableString fs]
    {
        get
        {
            LastKey = fs.Format;
            return Stored;
        }
        set
        {
            LastKey = fs.Format;
            Stored = value;
        }
    }
}

public interface IClosedLeafBox13<A, B> { }
public class ClosedLeafNonNull13 : IClosedLeafBox13<string, int> { }
public class ClosedLeafNullable13 : IClosedLeafBox13<string?, int> { }

public static class ClosedLeafStaticExt13
{
    extension<E>(System.Collections.Generic.List<E>)
    {
        public static string PickClosedLeaf<T, U>(T box, Func<int, U> map)
            where T : IClosedLeafBox13<string?, U>
            => "nullable:" + map(42);

        public static string PickClosedLeaf<U>(object box, Func<string, U> map)
            => "fallback:" + map("abcd");
    }
}

public static class ObjectIndexRangeExt13
{
    public static int ExtHits;

    extension(object o)
    {
        public int this[Index idx]
        {
            get { ExtHits++; return 700 + idx.Value; }
            set { ExtHits++; }
        }

        public int this[Range r]
        {
            get { ExtHits++; return 800 + r.Start.Value; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR13Shapes", libSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let okSrc = `package main

import System
import System.Collections.Generic
import ExtR13Shapes

class ExactAndCountedSrc13 {
    public prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 { get { return 100 + i } }
    public prop this[idx Index] int32 { get { return 200 + idx.Value } }
    public prop this[r Range] int32 { get { return 300 + r.Start.Value } }
}

interface ISrcCountedSwap13 {
    prop Length int32 { get }
    prop this[i int32] int32 { get }
}

class SrcCountedSwap13 : ISrcCountedSwap13 {
    public var Tag int32
    public prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 { get { return this.Tag + i } }
}

struct MutatingCountedStruct13 : ISrcCountedSwap13 {
    public var Reads int32
    public prop Length int32 {
        get {
            this.Reads += 1
            return 3
        }
    }
    public prop this[i int32] int32 {
        get {
            this.Reads += 10
            return this.Reads + i
        }
    }
}

class PrivateLenSrc13 {
    private prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 { get { return 500 + i } }
}

interface ISrcCountedWrite13 {
    prop Length int32 { get }
    prop this[i int32] int32 { get set }
}

class SrcCountedWrite13 : ISrcCountedWrite13 {
    private let items[]int32 = []int32{1, 2, 30}
    public prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 {
        get { return this.items[i] }
        set { this.items[i] = value }
    }
}

interface ISplitIdx13 : IHasLen13, IHasIntIdx13 { }
interface ISplitSlice13 : IHasLen13, IHasSlice13 { }

class SourceSplit13 : ISplitIdx13, ISplitSlice13 {
    private let inner SplitImpl13 = SplitImpl13()
    public prop Length int32 { get { return this.inner.Length } }
    public prop this[i int32] int32 {
        get { return this.inner[i] }
        set { this.inner[i] = value }
    }
    public func Slice(start int32, length int32) int32 -> this.inner.Slice(start, length)
}

func ReadExactSrcIdx[T ExactAndCountedSrc13](x T) int32 -> x[^1]
func ReadExactSrcRng[T ExactAndCountedSrc13](x T) int32 -> x[1..2]

func SwapAndReturnIndex[T](ref slot T, repl T) Index {
    slot = repl
    return ^1
}

func ReadClrCountedSwap[T ClrCountedSwap13](ref slot T, repl T) int32 -> slot[SwapAndReturnIndex(ref slot, repl)]
func ReadSrcCountedSwap[T SrcCountedSwap13](ref slot T, repl T) int32 -> slot[SwapAndReturnIndex(ref slot, repl)]
func ReadIfaceCountedSwap[T ISrcCountedSwap13](ref slot T, repl T) int32 -> slot[SwapAndReturnIndex(ref slot, repl)]
func ReadIfaceCountedMut[T ISrcCountedSwap13](ref slot T) int32 -> slot[^1]
func ReadPrivLen[T PrivateLenSrc13](x T) int32 -> x[^1]
func WriteSrcCounted[T ISrcCountedWrite13](x T, v int32) {
    x[^1] = v
    x[^1] += 5
}
func ReadExplicitClass[T ExplicitIdxClass13](x T) int32 -> x[^1]
func UseSplitIdx[T ISplitIdx13](x T) int32 {
    let before = x[^1]
    x[^1] = 77
    return before * 100 + x[^1]
}
func UseSplitSlice[T ISplitSlice13](x T) int32 -> x[1..3]

class KeyCounter13 {
    public var Calls int32
    public func Next() int32 {
        this.Calls += 1
        return this.Calls
    }
}

func Main() {
    let ec = ExactAndCountedSrc13()
    Console.WriteLine("exact:" + ReadExactSrcIdx(ec).ToString() + ":" + ReadExactSrcRng(ec).ToString())

    var c1 = ClrCountedSwap13{Tag: 10}
    let c2 = ClrCountedSwap13{Tag: 90}
    let rClr = ReadClrCountedSwap(ref c1, c2)
    var s1 = SrcCountedSwap13{Tag: 20}
    let s2 = SrcCountedSwap13{Tag: 80}
    let rSrc = ReadSrcCountedSwap(ref s1, s2)
    var i1 = SrcCountedSwap13{Tag: 30}
    let i2 = SrcCountedSwap13{Tag: 70}
    let rIfaceCls = ReadIfaceCountedSwap(ref i1, i2)
    var ms = MutatingCountedStruct13{Reads: 0}
    let rIfaceStr = ReadIfaceCountedMut(ref ms)
    Console.WriteLine("swap:" + rClr.ToString() + ":" + rSrc.ToString() + ":" + rIfaceCls.ToString() + ":" + rIfaceStr.ToString() + ":" + ms.Reads.ToString())

    let sw = SrcCountedWrite13()
    WriteSrcCounted(sw, 40)
    Console.WriteLine("srcw:" + sw[2].ToString())

    let ex = ExplicitIdxClass13()
    Console.WriteLine("expl:" + ex[^1].ToString() + ":" + ReadExplicitClass(ex).ToString())

    let sp = SourceSplit13()
    Console.WriteLine("split:" + UseSplitIdx(sp).ToString() + ":" + UseSplitSlice(sp).ToString())
    Console.WriteLine("hits0:" + ObjectIndexRangeExt13.ExtHits.ToString())

    // Private Length cannot be called from unrelated generic function; falls back to extension.
    let pl = PrivateLenSrc13()
    Console.WriteLine("priv:" + ReadPrivLen(pl).ToString() + ":" + ObjectIndexRangeExt13.ExtHits.ToString())

    // Compound assignment on FormattableString indexer must evaluate Next() once.
    let kc = KeyCounter13()
    let fc = FormattableCompound13()
    fc["k=${kc.Next()}"] += 7
    Console.WriteLine("fmt:" + fc.Stored.ToString() + ":" + kc.Calls.ToString())

    // Closed invariant nullable leaf IClosedLeafBox13<string?, U> must reject ClosedLeafNonNull13 while U is open.
    Console.WriteLine("leaf:" + List[int32].PickClosedLeaf(ClosedLeafNonNull13(), (s) -> s.Length))
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(
                File.Exists(appPath),
                "R13 indexer shapes, receiver capture, private length, and FormattableString compound must compile:\n" +
                    log
            )
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "exact:201:301",
                    "swap:12:22:32:13:11",
                    "srcw:45",
                    "expl:400:400",
                    "split:3077:102",
                    "hits0:0",
                    "priv:701:1",
                    "fmt:17:1",
                    "leaf:fallback:4"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R13_AmbiguousInheritedIndexAndRangeInterfaces_AndPrivateLength_ReportDiagnostics() {
        let dir = CreateWorkDir("r13_ambig_priv")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR13Ambig;

public interface IAmbigA13
{
    int this[Index i] { get; }
    int this[Range r] { get; }
}

public interface IAmbigB13
{
    int this[Index i] { get; }
    int this[Range r] { get; }
}

public interface IAmbigAB13 : IAmbigA13, IAmbigB13 { }

public interface IAmbigLen13 { int Length { get; } }
public interface IAmbigIntA13 { int this[int i] { get; set; } }
public interface IAmbigIntB13 { int this[int i] { get; set; } }
public interface IAmbigCountedAB13 : IAmbigLen13, IAmbigIntA13, IAmbigIntB13 { }
`
            let libPath = CompileCSharp(dir, "ExtR13Ambig", libSrc, nullable: true)

            let ambigDirectIdxSrc = `package main
import System
import ExtR13Ambig
func Read(x IAmbigAB13) int32 -> x[^1]
func main() { }
`
            let out1 = Path.Combine(dir, "A1.dll")
            let log1 = Compile(dir, "A1.gs", ambigDirectIdxSrc, out1, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(out1), "Ambiguous concrete interface this[Index] must fail:\n" + log1)
            Assert.Contains("GS0160", log1, StringComparison.Ordinal)

            let ambigDirectRngSrc = `package main
import System
import ExtR13Ambig
func Read(x IAmbigAB13) int32 -> x[1..2]
func main() { }
`
            let out2 = Path.Combine(dir, "A2.dll")
            let log2 = Compile(dir, "A2.gs", ambigDirectRngSrc, out2, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(out2), "Ambiguous concrete interface this[Range] must fail:\n" + log2)
            Assert.Contains("GS0160", log2, StringComparison.Ordinal)

            let ambigConstrainedSrc = `package main
import System
import ExtR13Ambig
func ReadIdx[T IAmbigAB13](x T) int32 -> x[^1]
func ReadRng[T IAmbigAB13](x T) int32 -> x[1..2]
func main() { }
`
            let out3 = Path.Combine(dir, "A3.dll")
            let log3 = Compile(dir, "A3.gs", ambigConstrainedSrc, out3, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(out3),
                "Ambiguous constrained interface this[Index]/this[Range] must fail:\n" + log3
            )
            Assert.Contains("GS0160", log3, StringComparison.Ordinal)

            let privLenNoExtSrc = `package main
import System
class PrivateLenOnly13 {
    private prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 { get { return i } }
}
func ReadPriv[T PrivateLenOnly13](x T) int32 -> x[^1]
func main() { }
`
            let out4 = Path.Combine(dir, "A4.dll")
            let log4 = Compile(dir, "A4.gs", privLenNoExtSrc, out4, "/target:exe")
            Assert.False(File.Exists(out4), "Inaccessible private Length must not bind counted Index read:\n" + log4)
            Assert.DoesNotContain("GS9998", log4, StringComparison.Ordinal)

            let ambigCountedSrc = `package main
import System
import ExtR13Ambig
func ReadCounted[T IAmbigCountedAB13](x T) int32 -> x[^1]
func WriteCounted[T IAmbigCountedAB13](x T, v int32) { x[^1] = v }
func main() { }
`
            let out5 = Path.Combine(dir, "A5.dll")
            let log5 = Compile(dir, "A5.gs", ambigCountedSrc, out5, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(out5), "Ambiguous constrained split counted this[int] must fail:\n" + log5)
            Assert.Contains("GS0160", log5, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R14_Hiding_LiveStructSlice_RangeCompound_SplitSourceClr_InInt_AndSingleEval_ExecuteAndVerify() {
        let dir = CreateWorkDir("r14_unified_shapes")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR14Unified;

public interface IClrSlice14
{
    int Length { get; }
    int Slice(int start, int length);
}

public interface IClrRangeCompound14
{
    int this[Range r] { get; set; }
}

public interface IClrIntOnly14
{
    int this[int i] { get; set; }
}

public interface IClrSliceOnly14
{
    int Slice(int start, int length);
}

public static class FallbackExt14
{
    public static int Hits;

    extension(object o)
    {
        public int this[Index idx]
        {
            get { Hits++; return -100; }
            set { Hits++; }
        }

        public int this[Range r]
        {
            get { Hits++; return -200; }
            set { Hits++; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR14Unified", libSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let okSrc = `package main

import System
import System.Collections.Generic
import ExtR14Unified

open class ShortList14 : List[int32] {
    public prop Length int32 -> 1
}

open class CustomIntList14 : List[int32] {
    public var Writes int32 = 0
    public var Stored int32 = 0

    public prop this[index int32] int32 {
        get { return this.Stored + index + 100 }
        set {
            this.Writes += 1
            this.Stored = index + value * 10
        }
    }
}

struct MutSliceStruct14 : IClrSlice14 {
    public var LenCalls int32
    public var SliceCalls int32
    public prop Length int32 {
        get {
            this.LenCalls += 1
            return 5
        }
    }
    public func Slice(start int32, length int32) int32 {
        this.SliceCalls += 1
        return start * 10 + length
    }
}

class RefSliceSwap14 : IClrSlice14 {
    public var Tag int32
    public prop Length int32 -> 5
    public func Slice(start int32, length int32) int32 -> this.Tag + start * 10 + length
}

struct MutRangeCompound14 : IClrRangeCompound14 {
    public var GetCalls int32
    public var Stored int32
    public prop this[r Range] int32 {
        get {
            this.GetCalls += 1
            return this.Stored + r.Start.Value
        }
        set {
            this.Stored = value
        }
    }
}

interface ISplitSrcLenClrInt14 : IClrIntOnly14 {
    prop Length int32 { get }
}

interface ISplitSrcLenClrSlice14 : IClrSliceOnly14 {
    prop Length int32 { get }
}

class SplitSrcLenImpl14 : ISplitSrcLenClrInt14, ISplitSrcLenClrSlice14 {
    private let arr[]int32 = []int32{11, 22, 33}
    public prop Length int32 -> 3
    public prop this[i int32] int32 {
        get { return this.arr[i] }
        set { this.arr[i] = value }
    }
    public func Slice(start int32, length int32) int32 -> start * 100 + length
}

interface IInIntSetter14 {
    prop Length int32 { get }
    prop this[in i int32] int32 { get set }
}

class InIntSetterImpl14 : IInIntSetter14 {
    public var LastIdx int32 = -1
    public var LastVal int32 = -1
    public prop Length int32 -> 4
    public prop this[in i int32] int32 {
        get { return this.LastVal + i }
        set {
            this.LastIdx = i
            this.LastVal = value
        }
    }
}

open class InIntRefImpl14 {
    private let data[]int32 = []int32{1, 2, 3, 4}
    public prop Length int32 -> 4
    public prop this[in i int32] ref int32 {
        get { return ref this.data[i] }
    }
    public func At(i int32) int32 -> this.data[i]
}

interface IStructCounted14 {
    prop Length int32 { get }
    prop this[i int32] int32 { get set }
}

struct StructCounted14 : IStructCounted14 {
    public var Val int32
    public prop Length int32 -> 2
    public prop this[i int32] int32 {
        get { return this.Val + i }
        set { this.Val = value + i * 100 }
    }
}

class EvalCounter14 {
    public var Calls int32
    public func Next() int32 {
        this.Calls += 1
        return 0
    }
}

func ReadShort[T ShortList14](x T) int32 -> x[^1]
func ReadCustom[T CustomIntList14](x T) int32 -> x[^1]
func WriteCustom[T CustomIntList14](x T, v int32) { x[^1] = v }

func CutLit[T IClrSlice14](ref x T) int32 -> x[1..3]
func CutVal[T IClrSlice14](ref x T, r Range) int32 -> x[r]
func SwapAndEnd[T](ref slot T, repl T) int32 {
    slot = repl
    return 3
}
func CutRefSwap[T IClrSlice14](ref slot T, repl T) int32 -> slot[1..SwapAndEnd(ref slot, repl)]

func CompoundRangeLit[T IClrRangeCompound14](ref x T) { x[1..2] += 5 }
func CompoundRangeVal[T IClrRangeCompound14](ref x T, r Range) { x[r] += 5 }

func ReadSplit[T ISplitSrcLenClrInt14](x T) int32 -> x[^1]
func WriteSplit[T ISplitSrcLenClrInt14](x T, v int32) { x[^1] = v }
func SliceSplit[T ISplitSrcLenClrSlice14](x T) int32 -> x[1..3]

func WriteInSetter[T IInIntSetter14](x T, v int32) { x[^1] = v }
func WriteInRef[T InIntRefImpl14](x T, v int32) { x[^1] = v }

func ReadStructElem[T IStructCounted14 struct](items[]T, c EvalCounter14) int32 -> items[c.Next()][^1]
func WriteStructElem[T IStructCounted14 struct](items[]T, c EvalCounter14, v int32) { items[c.Next()][^1] = v }

func Main() {
    let sl = ShortList14()
    sl.Add(111)
    sl.Add(222)
    sl.Add(333)
    Console.WriteLine("short:" + ReadShort(sl).ToString())

    let cil = CustomIntList14()
    cil.Add(10)
    cil.Add(20)
    let beforeCustom = ReadCustom(cil)
    WriteCustom(cil, 7)
    let baseList List[int32] = cil
    Console.WriteLine("custom:" + beforeCustom.ToString() + ":" + cil.Writes.ToString() + ":" + cil.Stored.ToString() + ":" + baseList[1].ToString())

    var ms = MutSliceStruct14{LenCalls: 0, SliceCalls: 0}
    let cLit = CutLit(ref ms)
    let r = 2..4
    let cVal = CutVal(ref ms, r)
    var rs1 = RefSliceSwap14{Tag: 1000}
    let rs2 = RefSliceSwap14{Tag: 9000}
    let cSwap = CutRefSwap(ref rs1, rs2)
    Console.WriteLine("slice:" + cLit.ToString() + ":" + cVal.ToString() + ":" + ms.LenCalls.ToString() + ":" + ms.SliceCalls.ToString() + ":" + cSwap.ToString())

    var rc1 = MutRangeCompound14{GetCalls: 0, Stored: 10}
    CompoundRangeLit(ref rc1)
    var rc2 = MutRangeCompound14{GetCalls: 0, Stored: 20}
    let rv = 2..3
    CompoundRangeVal(ref rc2, rv)
    Console.WriteLine("rcmp:" + rc1.GetCalls.ToString() + ":" + rc1.Stored.ToString() + ":" + rc2.GetCalls.ToString() + ":" + rc2.Stored.ToString())

    let sp = SplitSrcLenImpl14()
    let spBefore = ReadSplit(sp)
    WriteSplit(sp, 88)
    Console.WriteLine("split:" + spBefore.ToString() + ":" + ReadSplit(sp).ToString() + ":" + SliceSplit(sp).ToString())

    let inSet = InIntSetterImpl14()
    WriteInSetter(inSet, 55)
    let inRef = InIntRefImpl14()
    WriteInRef(inRef, 66)
    Console.WriteLine("inint:" + inSet.LastIdx.ToString() + ":" + inSet.LastVal.ToString() + ":" + inRef.At(3).ToString())

    let items = []StructCounted14{StructCounted14{Val: 40}}
    let c1 = EvalCounter14()
    let rvStruct = ReadStructElem(items, c1)
    let c2 = EvalCounter14()
    WriteStructElem(items, c2, 9)
    Console.WriteLine("seval:" + rvStruct.ToString() + ":" + c1.Calls.ToString() + ":" + items[0].Val.ToString() + ":" + c2.Calls.ToString())

    Console.WriteLine("ext:" + FallbackExt14.Hits.ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R14 unified native shapes must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "short:111",
                    "custom:101:1:71:20",
                    "slice:12:22:2:2:1012",
                    "rcmp:1:16:1:27",
                    "split:33:88:102",
                    "inint:3:55:66",
                    "seval:41:1:109:1",
                    "ext:0"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R14_SetterOnlyExact_ReadOnlyCounted_VariantAndMixedAmbiguity_ReportDiagnostics() {
        let dir = CreateWorkDir("r14_diag_guards")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR14Diag;

public interface ISetterOnlyIdx14
{
    int Length { get; }
    int this[int i] { get; }
    int this[Index i] { set; }
}

public interface IReadOnlyIntCounted14
{
    int Length { get; }
    int this[int i] { get; }
}

public interface ICov14<out T>
{
    int this[Index i] { get; }
}

public interface ICovBoth14 : ICov14<string>, ICov14<object> { }

public interface IClrExactIdx14
{
    int this[Index i] { get; }
}

public interface ILenA14 { int Length { get; } }
public interface ILenB14 { int Length { get; } }
public interface IIntA14 { int this[int i] { get; set; } }
public interface IIntB14 { int this[int i] { get; set; } }
public interface ISliceA14 { int Slice(int start, int length); }
public interface ISliceB14 { int Slice(int start, int length); }

public interface IAmbigLenCounted14 : ILenA14, ILenB14, IIntA14 { }
public interface IAmbigIntCounted14 : ILenA14, IIntA14, IIntB14 { }
public interface IAmbigSlice14 : ILenA14, ISliceA14, ISliceB14 { }

public static class DiagExt14
{
    extension(object o)
    {
        public int this[Index i]
        {
            get => 999;
            set { }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR14Diag", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, expectedDiag string?) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), tag + " must fail compilation:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                if expectedDiag != nil {
                    Assert.Contains(expectedDiag, log, StringComparison.Ordinal)
                }
            }

            // 1. Setter-only exact `this[Index]` must fail read (never fall back to counted `this[int]` or extension).
            ExpectFail("setter_only_idx", `package main
import System
import ExtR14Diag
func Read[T ISetterOnlyIdx14](x T) int32 -> x[^1]
func main() { }
`, "GS0116")

            // 2. Getter-only native CLR counted `this[int]` must fail write (never fall back to extension Index setter).
            ExpectFail("readonly_clr_int", `package main
import System
import ExtR14Diag
func Write[T IReadOnlyIntCounted14](x T) { x[^1] = 1 }
func main() { }
`, "GS0116")

            // 3. Getter-only native source counted `this[int]` must fail write (never fall back to extension Index setter).
            ExpectFail("readonly_src_int", `package main
import System
import ExtR14Diag
interface ISrcReadOnlyInt14 {
    prop Length int32 { get }
    prop this[i int32] int32 { get }
}
func Write[T ISrcReadOnlyInt14](x T) { x[^1] = 1 }
func main() { }
`, "GS0116")

            // 4. Variant interface inheritance `ICov<string>` + `ICov<object>` must report GS0160 (concrete & constrained).
            ExpectFail("cov_concrete", `package main
import System
import ExtR14Diag
func Read(x ICovBoth14) int32 -> x[^1]
func main() { }
`, "GS0160")
            ExpectFail("cov_constrained", `package main
import System
import ExtR14Diag
func Read[T ICovBoth14](x T) int32 -> x[^1]
func main() { }
`, "GS0160")

            // 5. Mixed unrelated source + CLR exact `this[Index]` constraints must report GS0160.
            ExpectFail("mixed_src_clr_idx", `package main
import System
import ExtR14Diag
interface ISrcExactIdx14 {
    prop this[i Index] int32 { get }
}
interface IMixedExactIdx14 : ISrcExactIdx14, IClrExactIdx14 { }
func Read[T IMixedExactIdx14](x T) int32 -> x[^1]
func main() { }
`, "GS0160")

            // 6. Ambiguous Length / Slice / concrete counted this[int] must report GS0160.
            ExpectFail("ambig_len_constrained", `package main
import System
import ExtR14Diag
func Read[T IAmbigLenCounted14](x T) int32 -> x[^1]
func main() { }
`, "GS0160")
            ExpectFail("ambig_slice_constrained", `package main
import System
import ExtR14Diag
func Cut[T IAmbigSlice14](x T) int32 -> x[1..2]
func main() { }
`, "GS0160")
            ExpectFail("ambig_concrete_counted_int", `package main
import System
import ExtR14Diag
func Read(x IAmbigIntCounted14) int32 -> x[^1]
func main() { }
`, "GS0160")
            ExpectFail("ambig_concrete_slice", `package main
import System
import ExtR14Diag
func Cut(x IAmbigSlice14) int32 -> x[1..2]
func main() { }
`, "GS0160")
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R15_GenericSliceIgnored_InReceiverReadOnly_AmbigLenFallback_ClrInIndex_AndProtectedIndex_ExecuteAndVerify() {
        let dir = CreateWorkDir("r15_polish_exec")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR15Polish;

public interface IGenericAndRealSlice15
{
    int Length { get; }
    int Slice<U>(int start, int length);
    int Slice(int start, int length);
}

public interface IGenericSliceOnly15
{
    int Length { get; }
    int Slice<U>(int start, int length);
}

public class SliceImpl15 : IGenericAndRealSlice15, IGenericSliceOnly15
{
    public int Length => 6;
    public int Slice<U>(int start, int length) => -999;
    public int Slice(int start, int length) => start * 10 + length;
}

public interface IInSlice15
{
    int Length { get; }
    int Slice(int start, int length);
}

public interface ILenOnlyA15 { int Length { get; } }
public interface ILenOnlyB15 { int Length { get; } }
public interface IAmbigLenNoCompanion15 : ILenOnlyA15, ILenOnlyB15 { }

public class AmbigLenOnlyImpl15 : IAmbigLenNoCompanion15
{
    int ILenOnlyA15.Length => 2;
    int ILenOnlyB15.Length => 3;
}

public interface IClrInIndexers15
{
    int Length { get; }
    int this[in Index idx] { get; set; }
    int this[in Range r] { get; }
}

public class ClrInIndexersImpl15 : IClrInIndexers15
{
    public int LastWritten;
    public int Length => 4;
    public int this[in Index idx]
    {
        get => 500 + idx.Value;
        set => LastWritten = idx.Value * 10 + value;
    }
    public int this[in Range r] => 600 + r.Start.Value;
}

public interface IClrInCounted15
{
    int Length { get; }
    int this[in int i] { get; set; }
}

public class ClrInCountedImpl15 : IClrInCounted15
{
    private readonly int[] _a = { 10, 20, 30 };
    public int Length => _a.Length;
    public int this[in int i]
    {
        get => _a[i];
        set => _a[i] = value;
    }
}

public class ProtectedIndexBase15
{
    public int Length => 3;
    public int this[int i] => 100 + i;
    protected int this[Index idx] => 700 + idx.Value;
    protected int this[Range r] => 800 + r.Start.Value;
}

public static class FallbackExt15
{
    extension(object o)
    {
        public int this[Index idx] => 900 + idx.Value;
        public int this[Range r] => 950 + r.Start.Value;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR15Polish", libSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let okSrc = `package main

import System
import ExtR15Polish

struct InMutSliceStruct15 : IInSlice15 {
    public var LenCalls int32
    public var SliceCalls int32
    public prop Length int32 {
        get {
            this.LenCalls += 1
            return 5
        }
    }
    public func Slice(start int32, length int32) int32 {
        this.SliceCalls += 1
        return start * 10 + length
    }
}

open class DerivedProt15 : ProtectedIndexBase15 {
    public func ReadDirectIdx() int32 -> this[^1]
    public func ReadDirectRng() int32 -> this[2..3]
    public func ReadConstrainedIdx[T DerivedProt15](x T) int32 -> x[^1]
    public func ReadConstrainedRng[T DerivedProt15](x T) int32 -> x[2..3]
}

func CutReal[T IGenericAndRealSlice15](x T) int32 -> x[1..4]
func CutGenOnly[T IGenericSliceOnly15](x T) int32 -> x[1..4]

func CutInLit[T IInSlice15](in x T) int32 -> x[1..3]
func CutInVal[T IInSlice15](in x T, r Range) int32 -> x[r]
func CutRefLit[T IInSlice15](ref x T) int32 -> x[1..3]

func ReadAmbigLenExt[T IAmbigLenNoCompanion15](x T) int32 -> x[^2]
func CutAmbigLenExt[T IAmbigLenNoCompanion15](x T) int32 -> x[2..4]

func UseInExact[T IClrInIndexers15](x T) int32 {
    x[^2] = 7
    return x[^1] + x[2..3]
}

func UseInCounted[T IClrInCounted15](x T) int32 {
    let before = x[^1]
    x[^1] = 77
    return before * 100 + x[^1]
}

func Main() {
    let si = SliceImpl15()
    let ifaceReal IGenericAndRealSlice15 = si
    let ifaceGenOnly IGenericSliceOnly15 = si
    Console.WriteLine("gslice:" + ifaceReal[1..4].ToString() + ":" + CutReal(si).ToString() + ":" + ifaceGenOnly[1..4].ToString() + ":" + CutGenOnly(si).ToString())

    var ms = InMutSliceStruct15{LenCalls: 0, SliceCalls: 0}
    let rIn1 = CutInLit(in ms)
    let rng = 2..4
    let rIn2 = CutInVal(in ms, rng)
    let afterIn = ms.LenCalls.ToString() + ":" + ms.SliceCalls.ToString()
    let rRef = CutRefLit(ref ms)
    Console.WriteLine("inro:" + rIn1.ToString() + ":" + rIn2.ToString() + ":" + afterIn + ":" + rRef.ToString() + ":" + ms.LenCalls.ToString() + ":" + ms.SliceCalls.ToString())

    let al = AmbigLenOnlyImpl15()
    let alIface IAmbigLenNoCompanion15 = al
    Console.WriteLine("alen:" + alIface[^2].ToString() + ":" + ReadAmbigLenExt(al).ToString() + ":" + alIface[2..4].ToString() + ":" + CutAmbigLenExt(al).ToString())

    let inEx = ClrInIndexersImpl15()
    let inExDirect = inEx[^1] + inEx[2..3]
    let inExConstrained = UseInExact(inEx)
    let inCnt = ClrInCountedImpl15()
    let inCntRes = UseInCounted(inCnt)
    Console.WriteLine("clrin:" + inExDirect.ToString() + ":" + inExConstrained.ToString() + ":" + inEx.LastWritten.ToString() + ":" + inCntRes.ToString())

    let dp = DerivedProt15()
    Console.WriteLine("prot:" + dp.ReadDirectIdx().ToString() + ":" + dp.ReadDirectRng().ToString() + ":" + dp.ReadConstrainedIdx(dp).ToString() + ":" + dp.ReadConstrainedRng(dp).ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R15 polish execution test must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "gslice:13:13:951:951",
                    "inro:12:22:0:0:12:1:1",
                    "alen:902:902:952:952",
                    "clrin:1103:1103:27:3077",
                    "prot:701:802:701:802"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R15_MixedObjectVsIndex_UnrelatedObjectAmbiguity_AndConstructedGenericAncestry_ReportDiagnostics() {
        let dir = CreateWorkDir("r15_diag_guards")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR15Diag;

public interface IClrReadOnlyIdx15
{
    int this[Index i] { get; }
}

public interface IClrObjIdx15
{
    int this[object key] { get; set; }
}
`
            let libPath = CompileCSharp(dir, "ExtR15Diag", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, expectedDiag string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), tag + " must fail compilation:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.Contains(expectedDiag, log, StringComparison.Ordinal)
            }

            // 1. Mixed source `this[object] { get set }` + getter-only CLR `this[Index] { get }`:
            // write `x[^1] = 1` must select getter-only CLR `this[Index]` and fail with GS0116 (not write `this[object]`).
            ExpectFail("mixed_obj_vs_ro_clr_idx", `package main
import System
import ExtR15Diag
interface ISrcObj15 {
    prop this[k object] int32 { get set }
}
interface IMixed15 : ISrcObj15, IClrReadOnlyIdx15 { }
func Write[T IMixed15](x T) { x[^1] = 1 }
func main() { }
`, "GS0116")

            // 2. Unrelated source `this[object]` + CLR `this[object]`: BOTH read and write must report GS0160.
            ExpectFail("mixed_obj_read_ambig", `package main
import System
import ExtR15Diag
interface ISrcObj15 {
    prop this[k object] int32 { get set }
}
interface IBothObj15 : ISrcObj15, IClrObjIdx15 { }
func Read[T IBothObj15](x T) int32 -> x[^1]
func main() { }
`, "GS0160")
            ExpectFail("mixed_obj_write_ambig", `package main
import System
import ExtR15Diag
interface ISrcObj15 {
    prop this[k object] int32 { get set }
}
interface IBothObj15 : ISrcObj15, IClrObjIdx15 { }
func Write[T IBothObj15](x T) { x[^1] = 1 }
func main() { }
`, "GS0160")

            // 3. Constructed generic ancestry: `IDerived[string]` must NOT hide unrelated `IBase[object]`.
            ExpectFail("constructed_generic_ancestry_ambig", `package main
import System
interface IBase15[T] {
    prop this[i Index] int32 { get }
}
interface IDerived15[T] : IBase15[T] {
    prop this[i Index] int32 { get }
}
interface IMixedGen15 : IDerived15[string], IBase15[object] { }
func Read[T IMixedGen15](x T) int32 -> x[^1]
func main() { }
`, "GS0160")
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R16_JointRanking_ByValueOverIn_ProtectedLength_LetVsInStruct_SigHiding_LiteralRank_AndRefRange_ExecuteAndVerify() {
        let dir = CreateWorkDir("r16_final_exec")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR16Final;

public interface IClrExactInt16
{
    int this[int x] { get; set; }
}

public interface IClrAmbigBoxing16
{
    int this[IComparable x] { get; set; }
    int this[IFormattable x] { get; set; }
}

public class DualByValueAndIn16
{
    public int Length => 4;
    public int this[Index i] => 100 + i.Value;
    public int this[in Index i] => 200 + i.Value;
    public int this[Range r] => 300 + r.Start.Value;
    public int this[in Range r] => 400 + r.Start.Value;
    public int this[int i] => 500 + i;
    public int this[in int i] => 600 + i;
}

public class ProtectedLengthBase16
{
    protected int Length => 3;
    public int this[int i] => 700 + i;
}

public class ClrStringBase16
{
    public int this[string s] => 800 + s.Length;
}

public interface IClrIntLiteral16
{
    int this[int x] { get; }
}

public class RefInRangeHolder16
{
    private int _v = 42;
    public ref int this[in Range r] => ref _v;
}

public interface ICountedStruct16
{
    int Calls { get; }
    int Length { get; }
    int this[int i] { get; }
}
`
            let libPath = CompileCSharp(dir, "ExtR16Final", libSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let okSrc = `package main

import System
import ExtR16Final

interface ISrcAmbigBoxing16 {
    prop this[x IComparable] int32 { get set }
    prop this[x IFormattable] int32 { get set }
}

interface ISrcExactInt16 {
    prop this[x int32] int32 { get set }
}

interface IJointA16 : ISrcAmbigBoxing16, IClrExactInt16 { }
interface IJointB16 : ISrcExactInt16, IClrAmbigBoxing16 { }

class JointImpl16 : IJointA16, IJointB16 {
    public var Last int32 = 0
    public prop this[x int32] int32 {
        get { return 10 + x }
        set { this.Last = 100 + x + value }
    }
    public prop this[x IComparable] int32 {
        get { return -1 }
        set { this.Last = -1 }
    }
    public prop this[x IFormattable] int32 {
        get { return -2 }
        set { this.Last = -2 }
    }
}

open class DerivedProtLen16 : ProtectedLengthBase16 {
    public func ReadConstrained[T DerivedProtLen16](x T) int32 -> x[^1]
}

open class DerivedObjOverStr16 : ClrStringBase16 {
    public prop this[k object] int32 -> 999
}

interface ISrcUInt16 {
    prop this[x uint32] int32 { get }
}

interface ILitRank16 : ISrcUInt16, IClrIntLiteral16 { }

class LitRankImpl16 : ILitRank16 {
    public prop this[x int32] int32 -> 50 + x
    public prop this[x uint32] int32 -> 90 + int32(x)
}

struct MutLetCounted16 : ICountedStruct16 {
    public var _calls int32
    public prop Calls int32 -> this._calls
    public prop Length int32 {
        get {
            this._calls += 1
            return 3
        }
    }
    public prop this[i int32] int32 -> 10 + i
}

func UseJointA[T IJointA16](x T) int32 {
    x[5] = 7
    return x[5]
}

func UseJointB[T IJointB16](x T) int32 {
    x[6] = 8
    return x[6]
}

func ReadDual[T DualByValueAndIn16](x T) int32 -> x[^1] + x[2..3]
func ReadStrOnDerived[T DerivedObjOverStr16](x T) int32 -> x["abcd"]
func ReadLitRank[T ILitRank16](x T) int32 -> x[1]

func ReadLetStruct[T ICountedStruct16 struct](x T) (int32, int32) {
    let localCopy = x
    let v = localCopy[^1]
    return (v, localCopy.Calls)
}

func ReadInStruct[T ICountedStruct16 struct](in x T) int32 -> x[^1]

func Main() {
    let j = JointImpl16()
    let ra = UseJointA(j)
    let la = j.Last
    let rb = UseJointB(j)
    let lb = j.Last
    Console.WriteLine("joint:" + ra.ToString() + ":" + la.ToString() + ":" + rb.ToString() + ":" + lb.ToString())

    let d = DualByValueAndIn16()
    let dDirect = d[^1] + d[2..3]
    let dConstr = ReadDual(d)
    Console.WriteLine("dual:" + dDirect.ToString() + ":" + dConstr.ToString())

    let pl = DerivedProtLen16()
    Console.WriteLine("protlen:" + pl.ReadConstrained(pl).ToString())

    let dos = DerivedObjOverStr16()
    Console.WriteLine("sighide:" + ReadStrOnDerived(dos).ToString())

    let lr = LitRankImpl16()
    Console.WriteLine("lit:" + ReadLitRank(lr).ToString())

    let rr = RefInRangeHolder16()
    let rv = rr[1..2]
    Console.WriteLine("refrng:" + rv.ToString())

    var ms = MutLetCounted16{_calls: 0}
    let inVal = ReadInStruct(in ms)
    let afterIn = ms.Calls
    let (letVal, letCalls) = ReadLetStruct(ms)
    Console.WriteLine("letin:" + inVal.ToString() + ":" + afterIn.ToString() + ":" + letVal.ToString() + ":" + letCalls.ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R16 final execution test must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "joint:15:112:16:114",
                    "dual:403:403",
                    "protlen:702",
                    "sighide:804",
                    "lit:51",
                    "refrng:42",
                    "letin:12:0:12:1"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R16_PrivateSetterInIndex_AndUnrelatedInterfaceByValueVsIn_ReportDiagnostics() {
        let dir = CreateWorkDir("r16_diag_guards")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR16Diag;

public class PrivateSetterInIdx16
{
    public int this[in Index i] { get => i.Value; private set { } }
}

public interface IByValIdx16 { int this[Index i] { get; } }
public interface IByInIdx16 { int this[in Index i] { get; } }
public interface IAmbigValIn16 : IByValIdx16, IByInIdx16 { }
`
            let libPath = CompileCSharp(dir, "ExtR16Diag", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, expectedDiag string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), tag + " must fail compilation:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.Contains(expectedDiag, log, StringComparison.Ordinal)
            }

            // 1. Concrete `this[in Index] { get; private set; }` must reject external write with GS0116.
            ExpectFail("priv_setter_in_idx", `package main
import System
import ExtR16Diag
func Write(x PrivateSetterInIdx16) { x[^1] = 1 }
func main() { }
`, "GS0116")

            // 2. Unrelated interfaces `IByValIdx16` + `IByInIdx16` must still report GS0160 (concrete & constrained).
            ExpectFail("ambig_val_in_concrete", `package main
import System
import ExtR16Diag
func Read(x IAmbigValIn16) int32 -> x[^1]
func main() { }
`, "GS0160")
            ExpectFail("ambig_val_in_constrained", `package main
import System
import ExtR16Diag
func Read[T IAmbigValIn16](x T) int32 -> x[^1]
func main() { }
`, "GS0160")
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R17_CompoundStructGetter_TrailingOptionalClr_AndOpImplicit_ExecuteAndVerify() {
        let dir = CreateWorkDir("r17_polish_exec")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR17Polish;

public interface ICounter17
{
    int this[int i] { get; set; }
}

public interface IOptClr17
{
    int this[int i] { get; }
    int this[int i, int tag = 0] { get; }
}

public class OptClrImpl17 : IOptClr17
{
    public int this[int i] => 100 + i;
    public int this[int i, int tag = 0] => 200 + i + tag;
}

public readonly struct Key17
{
    public readonly int V;
    public Key17(int v) => V = v;
}

public readonly struct WrapKey17
{
    public readonly int V;
    public WrapKey17(int v) => V = v;
    public static implicit operator Key17(WrapKey17 w) => new Key17(w.V);
}

public interface IOpImplicitIdx17
{
    int this[Key17 k] { get; }
}

public class OpImplicitIdxImpl17 : IOpImplicitIdx17
{
    public int this[Key17 k] => 300 + k.V;
}

public static class OpImplicitExt17
{
    extension(object o)
    {
        public int this[WrapKey17 w] => 999;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR17Polish", libSrc, nullable: true)
            let appPath = Path.Combine(dir, "App.dll")
            let okSrc = `package main

import System
import ExtR17Polish

struct MutCounter17 : ICounter17 {
    public var GetCalls int32
    public var Val int32
    public prop this[i int32] int32 {
        get {
            this.GetCalls += 1
            return this.Val + i
        }
        set {
            this.Val = value
        }
    }
}

func Inc[T ICounter17](ref x T) { x[0] += 1 }
func ReadOpt[T IOptClr17](x T) int32 -> x[7]
func ReadImplicit[T IOpImplicitIdx17](x T, w WrapKey17) int32 -> x[w]

func Main() {
    var mc = MutCounter17{GetCalls: 0, Val: 10}
    Inc(ref mc)
    Console.WriteLine("cmp:" + mc.GetCalls.ToString() + ":" + mc.Val.ToString())

    let opt = OptClrImpl17()
    Console.WriteLine("opt:" + ReadOpt(opt).ToString())

    let imp = OpImplicitIdxImpl17()
    Console.WriteLine("imp:" + ReadImplicit(imp, WrapKey17(5)).ToString())
}
`
            let log = Compile(dir, "App.gs", okSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "R17 polish execution test must compile:\n" + log)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"cmp:1:11", "opt:107", "imp:305"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R17_UnrelatedSourceInterfaceIntAmbiguity_AndOutModifierRejected_ReportDiagnostics() {
        let dir = CreateWorkDir("r17_diag_guards")
        try {
            let ExpectFail = func(tag string, src string, expectedDiag string?) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = Compile(dir, tag + ".gs", src, outDll, "/target:exe")
                Assert.False(File.Exists(outDll), tag + " must fail compilation:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                if expectedDiag != nil {
                    Assert.Contains(expectedDiag, log, StringComparison.Ordinal)
                }
            }

            // 1. Unrelated source interfaces with identical `this[int32]` must report GS0160.
            ExpectFail("src_unrelated_int_ambig", `package main
interface ISrcIntA17 { prop this[i int32] int32 { get } }
interface ISrcIntB17 { prop this[i int32] int32 { get } }
interface ISrcIntAB17 : ISrcIntA17, ISrcIntB17 { }
func Read[T ISrcIntAB17](x T) int32 -> x[1]
func Main() { }
`, "GS0160")

            // 2. Sole `this[in int32]` must reject `out n` modifier with GS0235.
            ExpectFail("in_indexer_rejects_out", `package main
interface IInOnly17 { prop this[in i int32] int32 { get } }
func Read[T IInOnly17](x T) int32 {
    var n int32 = 0
    return x[out n]
}
func Main() { }
`, "GS0235")
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R18_CompoundOptionalClr_InFormattable_DerivedInVsBaseByVal_InterpLambda_NullHide_AndCompoundInSource_ExecuteAndVerify() {
        let dir = CreateWorkDir("r18_polish_exec")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR18Exec;

public sealed class IdKey18
{
    public readonly int Id;
    public IdKey18(int id) { Id = id; }
    public static int Conversions;
    public static implicit operator IdKey18(int raw)
    {
        Conversions++;
        return new IdKey18(raw);
    }
}

public sealed class OptKeyBox18
{
    private readonly Dictionary<IdKey18, int> _map = new(ReferenceEqualityComparer.Instance);
    public int this[IdKey18 key, int tag = 7]
    {
        get => _map.TryGetValue(key, out var v) ? v + tag : tag;
        set => _map[key] = value - tag;
    }
}

public sealed class InFmtBox18
{
    private readonly Dictionary<string, int> _map = new();
    public int this[in FormattableString key]
    {
        get => _map.TryGetValue(key.Format + ":" + key.ArgumentCount, out var v) ? v : 10;
        set => _map[key.Format + ":" + key.ArgumentCount] = value;
    }
}

public class BaseValIdx18
{
    public int this[Index i] => 100 + i.Value;
    public int this[Range r] => 200 + r.Start.Value;
}

public class DerivedInIdx18 : BaseValIdx18
{
    public int this[in Index i] => 9100 + i.Value;
    public int this[in Range r] => 9200 + r.Start.Value;
}

public class BaseCountedVal18
{
    public int Length => 5;
    public int this[int i] => 300 + i;
}

public class DerivedCountedIn18 : BaseCountedVal18
{
    public int this[in int i] => 9300 + i;
}

public class ClrObjBase18
{
    public int this[object k] => 500;
}

public static class R18StaticExt
{
    extension(List<int>)
    {
        public static TResult FmtMap<TResult>(FormattableString fmt, Func<int, TResult> fn)
            => fn(fmt.ArgumentCount + 4);
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR18Exec", libSrc, nullable: true)

            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR18Exec

class FmtCounter18 {
    shared {
        var Calls int32 = 0
        func Next() int32 {
            Calls = Calls + 1
            return Calls
        }
    }
}

interface IBaseValSrc18 {
    prop this[i Index] int32 { get }
}
interface IDerivedInSrc18 : IBaseValSrc18 {
    prop this[in i Index] int32 { get }
}
class ImplSrcValIn18 : IDerivedInSrc18 {
    prop this[i Index] int32 { get -> 400 + i.Value }
    prop this[in i Index] int32 { get -> 9400 + i.Value }
}

class SrcObjDerived18 : ClrObjBase18 {
    prop this[k object?] int32 { get -> 600 }
}

interface ISrcInComp18 {
    prop this[in i int32] int32 { get; set }
}
class ImplSrcInComp18 : ISrcInComp18 {
    private let arr []int32 = []int32{1, 2, 30}
    prop this[in i int32] int32 {
        get -> this.arr[i]
        set -> this.arr[i] = value
    }
}

func ReadClrIdx[T DerivedInIdx18](x T) int32 -> x[^2]
func ReadClrRng[T DerivedInIdx18](x T) int32 -> x[1..3]
func ReadClrCounted[T DerivedCountedIn18](x T) int32 -> x[^1]
func ReadSrcIdx[T IDerivedInSrc18](x T) int32 -> x[^3]
func ReadNullHide[T SrcObjDerived18](x T) int32 -> x[Object()]
func BumpSrcIn[T ISrcInComp18](x T) int32 {
    var slot int32 = 2
    x[in slot] += 7
    return x[in slot]
}

func Main() {
    // 1. Compound assignment on CLR indexer with trailing optional parameter captures converted first arg once.
    let kb = OptKeyBox18()
    let updated = kb[5] += 10
    Console.WriteLine("optcmp:" + updated.ToString() + ":" + IdKey18.Conversions.ToString())

    // 2. Imported this[in FormattableString] binds interpolated string on read, write, and single-eval compound.
    let fb = InFmtBox18()
    let r0 = fb["a=${1}"]
    fb["a=${2}"] = 25
    let r1 = fb["a=${FmtCounter18.Next()}"] += 5
    Console.WriteLine("infmt:" + r0.ToString() + ":" + r1.ToString() + ":" + FmtCounter18.Calls.ToString())

    // 3. Derived this[in Index/Range/int] does not displace base by-value this[Index/Range/int].
    let d = DerivedInIdx18()
    let c = DerivedCountedIn18()
    Console.WriteLine(
        "byval:" + d[^2].ToString() + ":" + ReadClrIdx(d).ToString() + ":" +
            d[1..3].ToString() + ":" + ReadClrRng(d).ToString() + ":" +
            c[^1].ToString() + ":" + ReadClrCounted(c).ToString() + ":" +
            ReadSrcIdx(ImplSrcValIn18()).ToString()
    )

    // 5. Generic static extension with FormattableString + untyped lambda infers lambda input.
    let mapped = List[int32].FmtMap("n=${1}:${2}", (x) -> x * 10)
    Console.WriteLine("fmtlam:" + mapped.ToString())

    // 7. Source this[object?] hides inherited CLR this[object] by runtime signature.
    Console.WriteLine("nullhide:" + ReadNullHide(SrcObjDerived18()).ToString())

    // 8. Compound x[in slot] += 7 on constrained source this[in int32] reuses captured managed-ref local.
    Console.WriteLine("srcincmp:" + BumpSrcIn(ImplSrcInComp18()).ToString())
}
`
            let appPath = Path.Combine(dir, "App.dll")
            let log = Compile(dir, "App.gs", gsSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(appPath), "R18 polish execution test must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "optcmp:17:1",
                    "infmt:10:30:1",
                    "byval:102:102:201:201:304:304:403",
                    "fmtlam:60",
                    "nullhide:600",
                    "srcincmp:37"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R18_CountedLengthNarrowingInvalidation_ReportsDiagnostic() {
        let dir = CreateWorkDir("r18_narrow_inv")
        try {
            let libSrc = `#nullable enable
namespace ExtR18Narrow;

public interface IClrCountedMut18
{
    int Length { get; }
    int this[int i] { get; set; }
}
`
            let libPath = CompileCSharp(dir, "ExtR18Narrow", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, extraRef string?) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = if extraRef != nil {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + extraRef)
                } else {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe")
                }
                Assert.False(File.Exists(outDll), tag + " must reject stale non-null proof:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.Contains("GS0158", log, StringComparison.Ordinal)
                Assert.Contains("may be nil", log, StringComparison.Ordinal)
            }

            // 1. Source constrained counted write: synthesized `Length` getter invalidates `state.Text != nil`.
            ExpectFail("src_counted_narrow", `package main
import System
class State18 { let Text string? = "hi" }
interface ISrcCountedMut18 {
    prop Length int32 { get }
    prop this[i int32] int32 { get; set }
}
func Write[T ISrcCountedMut18](receiver T, state State18) {
    if state.Text != nil {
        receiver[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 2. CLR constrained counted write: synthesized `Length` getter invalidates `state.Text != nil`.
            ExpectFail("clr_counted_narrow", `package main
import System
import ExtR18Narrow
class State18 { let Text string? = "hi" }
func Write[T IClrCountedMut18](receiver T, state State18) {
    if state.Text != nil {
        receiver[^1] = state.Text.Length
    }
}
func Main() { }
`, libPath)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R19_MutableStructIndexRangeCompound_ExplicitSliceExcluded_AndFormattableLambdaRank_ExecuteAndVerify() {
        let dir = CreateWorkDir("r19_polish_exec")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR19Exec;

public struct MutIdxRng19
{
    public int GetCalls;
    public int Val;
    public MutIdxRng19(int initial) { GetCalls = 0; Val = initial; }

    public int this[Index i]
    {
        get { GetCalls++; return Val + i.Value; }
        set { Val = value; }
    }

    public int this[Range r]
    {
        get { GetCalls++; return Val + r.Start.Value; }
        set { Val = value; }
    }
}

public static class R19StaticRankExt
{
    extension(List<int>)
    {
        public static int Pick(FormattableString fmt, int x, Func<int, int> fn)
            => 100 + fn(x) + fmt.ArgumentCount;

        public static int Pick(FormattableString fmt, long x, Func<string, int> fn)
            => 200 + fn("a");
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR19Exec", libSrc, nullable: true)

            let gsSrc = `package main
import System
import System.Collections.Generic
import ExtR19Exec

interface ISlice19 {
    func Slice(s int32, l int32) string;
}

class SliceImpl19 : ISlice19 {
    prop Length int32 { get -> 5 }
    func (ISlice19) Slice(s int32, l int32) string -> "explicit"
    func Slice(s int32, l int32) string -> "ordinary:" + s.ToString() + ":" + l.ToString()
}

func ReadSlice[T SliceImpl19](x T) string -> x[1..3]

func Main() {
    // 1. Compound assignment on mutable imported struct Index, literal Range, and Range value preserves getter mutations.
    var s = MutIdxRng19(10)
    s[^1] += 5
    let afterIdx = s.GetCalls.ToString() + ":" + s.Val.ToString()
    s[0..1] += 3
    let afterLitRng = s.GetCalls.ToString() + ":" + s.Val.ToString()
    let r = 0..1
    s[r] += 2
    let afterValRng = s.GetCalls.ToString() + ":" + s.Val.ToString()
    Console.WriteLine("mut:" + afterIdx + "|" + afterLitRng + "|" + afterValRng)

    // 3. Explicit interface Slice must be excluded on constrained T : SliceImpl19.
    Console.WriteLine("slice:" + ReadSlice(SliceImpl19()))

    // 4. Static extension lambda ranking preserves FormattableString interpolation flags.
    let picked = List[int32].Pick("n=${1}", 7, (x) -> x + 1)
    Console.WriteLine("pick:" + picked.ToString())
}
`
            let appPath = Path.Combine(dir, "App.dll")
            let log = Compile(dir, "App.gs", gsSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(appPath), "R19 polish execution test must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"mut:1:16|2:19|3:21", "slice:ordinary:1:2", "pick:109"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R19_IndexRangeWriteKeyConversionNarrowingInvalidation_ReportsDiagnostic() {
        let dir = CreateWorkDir("r19_keyconv_narrow")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR19KeyConv;

public sealed class ClrKey19
{
    public static implicit operator ClrKey19(Index i) => new ClrKey19();
}

public sealed class ClrKeyBox19
{
    public int this[ClrKey19 k] { get => 0; set { } }
}
`
            let libPath = CompileCSharp(dir, "ExtR19KeyConv", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, extraRef string?) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = if extraRef != nil {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + extraRef)
                } else {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe")
                }
                Assert.False(
                    File.Exists(outDll),
                    tag + " must reject stale non-null proof after key conversion:\n" + log
                )
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.Contains("GS0158", log, StringComparison.Ordinal)
                Assert.Contains("may be nil", log, StringComparison.Ordinal)
            }

            // 1. Source setter indexer with user-defined Index -> Key19 conversion.
            ExpectFail("src_setter_keyconv", `package main
import System
class State19 { let Text string? = "hi" }
class Key19 {
    shared {
        func operator implicit(i Index) Key19 -> Key19()
    }
}
class KeyBox19 {
    prop this[k Key19] int32 {
        get -> 0
        set { }
    }
}
func Write(box KeyBox19, state State19) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 2. Source ref-returning indexer with user-defined Index -> Key19 conversion.
            ExpectFail("src_ref_keyconv", `package main
import System
class State19 { let Text string? = "hi" }
class Key19 {
    shared {
        func operator implicit(i Index) Key19 -> Key19()
    }
}
class RefKeyBox19 {
    private let arr []int32 = []int32{0}
    prop this[k Key19] ref int32 {
        get -> ref this.arr[0]
    }
}
func Write(box RefKeyBox19, state State19) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 3. CLR indexer with user-defined Index -> ClrKey19 conversion.
            ExpectFail("clr_keyconv", `package main
import System
import ExtR19KeyConv
class State19 { let Text string? = "hi" }
func Write(box ClrKeyBox19, state State19) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, libPath)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R20_SetterlessClrRefOrder_CountedSwapReceiver_AndCountedMutStructCompound_ExecuteAndVerify() {
        let dir = CreateWorkDir("r20_polish_exec")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR20Exec;

public sealed class RefOrderBox20
{
    public readonly List<string> Log = new();
    private int _slot;
    public int Value => _slot;
    public ref int this[object key]
    {
        get
        {
            Log.Add("get");
            return ref _slot;
        }
    }
}

public sealed class CountedSwap20
{
    private readonly int[] _items;
    public CountedSwap20(int v) { _items = new[] { v }; }
    public int Length => _items.Length;
    public int this[int i]
    {
        get => _items[i];
        set => _items[i] = value;
    }
}

public struct MutCountedStruct20
{
    public int GetCalls;
    public int Val;
    public MutCountedStruct20(int v) { GetCalls = 0; Val = v; }
    public int Length => 1;
    public int this[int i]
    {
        get { GetCalls++; return Val; }
        set { Val = value; }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR20Exec", libSrc, nullable: true)

            let gsSrc = `package main
import System
import ExtR20Exec

func RecordRhs(box RefOrderBox20) int32 {
    box.Log.Add("rhs")
    return 77
}

func SwapAndReturn(ref target CountedSwap20, replacement CountedSwap20) Index {
    target = replacement
    return ^1
}

func Main() {
    // 1. Setter-less CLR ref-return write evaluates getter BEFORE RHS.
    let rb = RefOrderBox20()
    rb[^1] = RecordRhs(rb)
    Console.WriteLine("order:" + string.Join(",", rb.Log) + ":" + rb.Value.ToString())

    // 2. Counted write captures receiver before evaluating index (index swapping variable writes to original).
    let orig = CountedSwap20(1)
    let repl = CountedSwap20(2)
    var cur = orig
    cur[SwapAndReturn(ref cur, repl)] = 99
    Console.WriteLine("swap:" + orig[0].ToString() + ":" + repl[0].ToString())

    // 3. Counted mutable struct compound assignment preserves getter mutations on live storage.
    var ms = MutCountedStruct20(10)
    ms[^1] += 5
    Console.WriteLine("mut:" + ms.GetCalls.ToString() + ":" + ms.Val.ToString())
}
`
            let appPath = Path.Combine(dir, "App.dll")
            let log = Compile(dir, "App.gs", gsSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(appPath), "R20 polish execution test must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"order:get,rhs:77", "swap:99:2", "mut:1:15"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R20_RefReturnIndexerGetterNarrowingInvalidation_ReportsDiagnostic() {
        let dir = CreateWorkDir("r20_refget_narrow")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR20RefNarrow;

public interface IClrRefIdx20 { ref int this[Index i] { get; } }
public interface IClrRefObj20 { ref int this[object k] { get; } }
public sealed class ClrRefObjBox20 : IClrRefObj20
{
    private int _v;
    public ref int this[object k] => ref _v;
}
`
            let libPath = CompileCSharp(dir, "ExtR20RefNarrow", libSrc, nullable: true)

            let ExpectFail = func(tag string, src string, extraRef string?) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let log = if extraRef != nil {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe", "/reference:" + extraRef)
                } else {
                    Compile(dir, tag + ".gs", src, outDll, "/target:exe")
                }
                Assert.False(File.Exists(outDll), tag + " must reject stale non-null proof after ref getter:\n" + log)
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.Contains("GS0158", log, StringComparison.Ordinal)
                Assert.Contains("may be nil", log, StringComparison.Ordinal)
            }

            // 1. Direct source ref-return fallback (`this[object]`) invalidates `state.Text != nil`.
            ExpectFail("direct_src_ref", `package main
import System
class State20 { let Text string? = "hi" }
class SrcRefObjBox20 {
    private let arr []int32 = []int32{0}
    prop this[k object] ref int32 { get -> ref this.arr[0] }
}
func Write(box SrcRefObjBox20, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 2. Direct CLR ref-return fallback (`this[object]`) invalidates `state.Text != nil`.
            ExpectFail("direct_clr_ref", `package main
import System
import ExtR20RefNarrow
class State20 { let Text string? = "hi" }
func Write(box ClrRefObjBox20, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, libPath)

            // 3. Constrained exact source ref-return (`T : SrcRefIdx20`) invalidates `state.Text != nil`.
            ExpectFail("constrained_exact_src_ref", `package main
import System
class State20 { let Text string? = "hi" }
open class SrcRefIdx20 {
    private let arr []int32 = []int32{0}
    prop this[i Index] ref int32 { get -> ref this.arr[0] }
}
func Write[T SrcRefIdx20](box T, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 4. Constrained exact CLR ref-return (`T : IClrRefIdx20`) invalidates `state.Text != nil`.
            ExpectFail("constrained_exact_clr_ref", `package main
import System
import ExtR20RefNarrow
class State20 { let Text string? = "hi" }
func Write[T IClrRefIdx20](box T, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, libPath)

            // 5. Constrained fallback source ref-return (`T : SrcRefObj20`) invalidates `state.Text != nil`.
            ExpectFail("constrained_fallback_src_ref", `package main
import System
class State20 { let Text string? = "hi" }
open class SrcRefObj20 {
    private let arr []int32 = []int32{0}
    prop this[k object] ref int32 { get -> ref this.arr[0] }
}
func Write[T SrcRefObj20](box T, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, nil)

            // 6. Constrained fallback CLR ref-return (`T : IClrRefObj20`) invalidates `state.Text != nil`.
            ExpectFail("constrained_fallback_clr_ref", `package main
import System
import ExtR20RefNarrow
class State20 { let Text string? = "hi" }
func Write[T IClrRefObj20](box T, state State20) {
    if state.Text != nil {
        box[^1] = state.Text.Length
    }
}
func Main() { }
`, libPath)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R21_IndexerNameLengthIgnored_AndDerivedHidesBaseBeforeApplicability_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r21-len-hide")
        try {
            let libSrc = `#nullable enable
using System.Runtime.CompilerServices;
namespace ExtR21LenHide
{
    public interface ILengthIndexer21
    {
        [IndexerName("Length")]
        int this[int i] { get; }
        int Count { get; }
        int Slice(int start, int length);
    }
    public sealed class LengthIndexerBox21 : ILengthIndexer21
    {
        private readonly int[] _items = new[] { 10, 20, 30 };
        [IndexerName("Length")]
        public int this[int i] => _items[i];
        public int Count => _items.Length;
        public int Slice(int start, int length) => start * 100 + length;
    }
    public interface IBaseClrObj21
    {
        int this[object? key] { get; set; }
    }
    public interface IDerivedClrObj21 : IBaseClrObj21
    {
        new int this[object key] { get; set; }
    }
    public class ClrBaseObj21
    {
        public int this[object? key] { get => -1; set { } }
    }
    public sealed class ClrObjImpl21 : IDerivedClrObj21
    {
        private int _v = 42;
        int IBaseClrObj21.this[object? key] { get => -1; set { } }
        public int this[object key] { get => _v; set => _v = value; }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR21LenHide", libSrc, nullable: true)

            // Positive runtime + ILVerify: `[IndexerName("Length")]` indexer is NOT chosen as length property
            // (Count = 3 is used for both concrete and constrained `^1` and `1..^1`); derived `this[object]`
            // handles non-null `"ok"`.
            let gsSrc = `package main
import System
import ExtR21LenHide

interface IBaseSrc21 {
    prop this[k object?] int32 { get; set; }
}
interface IDerivedSrc21 : IBaseSrc21 {
    prop this[k object] int32 { get; set; }
}
class SrcImpl21 : IDerivedSrc21 {
    private var v int32 = 7
    prop (IBaseSrc21) this[k object?] int32 {
        get -> -1
        set { }
    }
    prop this[k object] int32 {
        get -> this.v
        set { this.v = value }
    }
}
open class SrcOverClr21 : ClrBaseObj21 {
    private var v int32 = 99
    prop this[k object] int32 {
        get -> this.v
        set { this.v = value }
    }
}
func ReadLast[T ILengthIndexer21](x T) int32 -> x[^1]
func ReadSlice[T ILengthIndexer21](x T) int32 -> x[1..^1]
func ReadSrc[T IDerivedSrc21](x T) int32 -> x["ok"]
func ReadClr[T IDerivedClrObj21](x T) int32 -> x["ok"]
func ReadMixed[T SrcOverClr21](x T) int32 -> x["ok"]

func Main() {
    let b = LengthIndexerBox21()
    Console.WriteLine("conc:" + b[^1].ToString() + ":" + b[1..^1].ToString())
    Console.WriteLine("gen:" + ReadLast(b).ToString() + ":" + ReadSlice(b).ToString())
    let s = SrcImpl21()
    let c = ClrObjImpl21()
    let m = SrcOverClr21()
    Console.WriteLine("ok:" + ReadSrc(s).ToString() + ":" + ReadClr(c).ToString() + ":" + ReadMixed(m).ToString())
}
`
            let appPath = Path.Combine(dir, "App.dll")
            let log = Compile(dir, "App.gs", gsSrc, appPath, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(appPath), "R21 length/hide execution test must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"conc:30:101", "gen:30:101", "ok:7:42:99"}, NonEmptyLines(output))

            // Negative controls: inapplicable derived `this[object]` hides base `this[object?]` BEFORE
            // applicability filtering for reads and writes across source interfaces, source-over-CLR
            // classes, and CLR interfaces on `x[nil]`.
            let ExpectFail = func(tag string, gsCode string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let failLog = Compile(dir, tag + ".gs", gsCode, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), "Expected compile error for " + tag + ":\n" + failLog)
                Assert.DoesNotContain("GS9998", failLog, StringComparison.Ordinal)
            }
            ExpectFail("src_derived_hides_base_read", `package main
interface IBaseSrc21 { prop this[k object?] int32 { get; set; } }
interface IDerivedSrc21 : IBaseSrc21 { prop this[k object] int32 { get; set; } }
func Bad[T IDerivedSrc21](x T) int32 -> x[nil]
func Main() { }
`)
            ExpectFail("src_derived_hides_base_write", `package main
interface IBaseSrc21 { prop this[k object?] int32 { get; set; } }
interface IDerivedSrc21 : IBaseSrc21 { prop this[k object] int32 { get; set; } }
func Bad[T IDerivedSrc21](x T) { x[nil] = 1 }
func Main() { }
`)
            ExpectFail("src_class_hides_clr_base_read", `package main
import ExtR21LenHide
open class SrcOverClr21 : ClrBaseObj21 { prop this[k object] int32 { get -> 0; set { } } }
func Bad[T SrcOverClr21](x T) int32 -> x[nil]
func Main() { }
`)
            ExpectFail("src_class_hides_clr_base_write", `package main
import ExtR21LenHide
open class SrcOverClr21 : ClrBaseObj21 { prop this[k object] int32 { get -> 0; set { } } }
func Bad[T SrcOverClr21](x T) { x[nil] = 1 }
func Main() { }
`)
            ExpectFail("clr_derived_hides_base_read", `package main
import ExtR21LenHide
func Bad[T IDerivedClrObj21](x T) int32 -> x[nil]
func Main() { }
`)
            ExpectFail("clr_derived_hides_base_write", `package main
import ExtR21LenHide
func Bad[T IDerivedClrObj21](x T) { x[nil] = 1 }
func Main() { }
`)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R21_SetterlessRefIndexerAwaitRhs_RejectedWithManagedRefDiagnostic() {
        let dir = CreateWorkDir("issue6388-r21-ref-await")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR21RefAwait
{
    public interface IRefBox21
    {
        ref int this[Index i] { get; }
    }
    public sealed class ClrRefBox21 : IRefBox21
    {
        private readonly int[] _a = new[] { 0 };
        public ref int this[Index i] => ref _a[0];
    }
    public sealed class ClrRefObjBox21
    {
        private readonly int[] _a = new[] { 0 };
        public ref int this[object key] => ref _a[0];
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR21RefAwait", libSrc, nullable: true)
            let ExpectSuspendedRefError = func(tag string, gsCode string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let failLog = Compile(dir, tag + ".gs", gsCode, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), "Expected compile error for " + tag + ":\n" + failLog)
                Assert.DoesNotContain("GS9998", failLog, StringComparison.Ordinal)
                Assert.Contains("cannot survive suspension", failLog, StringComparison.Ordinal)
            }
            ExpectSuspendedRefError("direct_clr_ref_await", `package main
import System
import System.Threading.Tasks
import ExtR21RefAwait
async func GetVal() Task[int32] {
    await Task.Yield()
    return 7
}
async func Run(box ClrRefBox21) Task {
    box[^1] = await GetVal()
}
func Main() { }
`)
            ExpectSuspendedRefError("fallback_clr_ref_await", `package main
import System
import System.Threading.Tasks
import ExtR21RefAwait
async func GetVal() Task[int32] {
    await Task.Yield()
    return 7
}
async func Run(box ClrRefObjBox21) Task {
    box[^1] = await GetVal()
}
func Main() { }
`)
            ExpectSuspendedRefError("constrained_clr_ref_await", `package main
import System
import System.Threading.Tasks
import ExtR21RefAwait
async func GetVal() Task[int32] {
    await Task.Yield()
    return 7
}
async func Run[T IRefBox21](box T) Task {
    box[^1] = await GetVal()
}
func Main() { }
`)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R22_SetterlessRefIndexerYieldRhs_RejectedWithManagedRefDiagnostic() {
        let dir = CreateWorkDir("issue6388-r22-ref-yield")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR22RefYield
{
    public interface IRefBox22
    {
        ref int this[Index i] { get; }
    }
    public sealed class ClrRefBox22 : IRefBox22
    {
        private readonly int[] _a = new[] { 0 };
        public ref int this[Index i] => ref _a[0];
    }
    public sealed class ClrRefObjBox22
    {
        private readonly int[] _a = new[] { 0 };
        public ref int this[object key] => ref _a[0];
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR22RefYield", libSrc, nullable: true)
            let ExpectSuspendedRefError = func(tag string, gsCode string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let failLog = Compile(dir, tag + ".gs", gsCode, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), "Expected compile error for " + tag + ":\n" + failLog)
                Assert.DoesNotContain("GS9998", failLog, StringComparison.Ordinal)
                Assert.Contains("cannot survive suspension", failLog, StringComparison.Ordinal)
            }
            ExpectSuspendedRefError("direct_clr_ref_yield", `package main
import System
import ExtR22RefYield
func Gen(box ClrRefBox22) sequence[int32] {
    box[^1] = { yield 1; 7 }
}
func Main() { }
`)
            ExpectSuspendedRefError("fallback_clr_ref_yield", `package main
import System
import ExtR22RefYield
func Gen(box ClrRefObjBox22) sequence[int32] {
    box[^1] = { yield 1; 7 }
}
func Main() { }
`)
            ExpectSuspendedRefError("constrained_clr_ref_yield", `package main
import System
import ExtR22RefYield
func Gen[T IRefBox22](box T) sequence[int32] {
    box[^1] = { yield 1; 7 }
}
func Main() { }
`)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R23_DerivedRequiredParamHidesBaseOptionalIndexer_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r23-derived-hides-opt")
        try {
            let libSrc = `#nullable enable
namespace ExtR23HideOpt
{
    public interface IBaseOpt23
    {
        int this[int i, int tag = 0] { get; set; }
    }
    public interface IDerivedReq23 : IBaseOpt23
    {
        new int this[int i, int tag] { get; set; }
    }
    public sealed class Impl23 : IDerivedReq23
    {
        private int _v = 10;
        int IBaseOpt23.this[int i, int tag]
        {
            get => 100 + i + tag;
            set => _v = -1;
        }
        public int this[int i, int tag]
        {
            get => _v + i * 10 + tag;
            set => _v = value + i + tag;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR23HideOpt", libSrc, nullable: true)
            let okCode = `package main
import System
import ExtR23HideOpt

interface ISub23 : IBaseOpt23, IDerivedReq23 { }

func ReadBaseOpt[T IBaseOpt23](x T) int32 {
    return x[1]
}

func UseDerivedTwoArgs(x IDerivedReq23) int32 {
    x[1, 2] = 50
    return x[1, 2]
}

func Main() {
    let impl = Impl23()
    Console.WriteLine(ReadBaseOpt[Impl23](impl).ToString() + ":" + UseDerivedTwoArgs(impl).ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okCode, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "Compile failed:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"101:65"}, NonEmptyLines(output))

            let ExpectHiddenError = func(tag string, gsCode string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let failLog = Compile(dir, tag + ".gs", gsCode, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), "Expected compile error for " + tag + ":\n" + failLog)
                Assert.DoesNotContain("GS9998", failLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS0005", failLog, StringComparison.Ordinal)
                Assert.Contains("GS0267", failLog, StringComparison.Ordinal)
            }
            // Source interface inheriting both CLR IBaseOpt23 (optional 2nd param) and IDerivedReq23 (required 2nd param):
            // 1-arg read and write MUST NOT select the hidden base optional indexer (in either interface listing order).
            ExpectHiddenError("clr_sub_read_hidden", `package main
import ExtR23HideOpt
interface ISub23 : IBaseOpt23, IDerivedReq23 { }
func Read[T ISub23](x T) int32 {
    return x[0]
}
func Main() { }
`)
            ExpectHiddenError("clr_sub_write_hidden", `package main
import ExtR23HideOpt
interface ISub23 : IBaseOpt23, IDerivedReq23 { }
func Write[T ISub23](x T) {
    x[0] = 7
}
func Main() { }
`)
            ExpectHiddenError("clr_sub_rev_read_hidden", `package main
import ExtR23HideOpt
interface ISubRev23 : IDerivedReq23, IBaseOpt23 { }
func Read[T ISubRev23](x T) int32 {
    return x[0]
}
func Main() { }
`)
            // Source-only equivalent: derived interface redeclares optional 2nd param as required
            ExpectHiddenError("src_derived_read_hidden", `package main
interface IGsBaseOpt23 {
    prop this[i int32, tag int32 = 0] int32 { get }
}
interface IGsDerivedReq23 : IGsBaseOpt23 {
    prop this[i int32, tag int32] int32 { get }
}
interface IGsSub23 : IGsBaseOpt23, IGsDerivedReq23 { }
func Read[T IGsSub23](x T) int32 {
    return x[0]
}
func Main() { }
`)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R24_UnrelatedInterfacesByValueVsInIndexer_ReportsAmbiguousReadAndWrite() {
        let dir = CreateWorkDir("issue6388-r24-unrelated-in-ambig")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR24InAmbig
{
    public interface IByValObj24
    {
        int this[object key] { get; set; }
    }
    public interface IByInObj24
    {
        int this[in object key] { get; set; }
    }
    public interface IByValIndex24
    {
        int this[Index key] { get; set; }
    }
    public interface IRelatedBaseIn24
    {
        int this[in object key] { get; set; }
    }
    public interface IRelatedDerivedVal24 : IRelatedBaseIn24
    {
        int this[object key] { get; set; }
    }
    public interface IBetterConv24 : IByValIndex24, IByInObj24 { }
    public interface IRelatedSub24 : IRelatedBaseIn24, IRelatedDerivedVal24 { }
    public sealed class Impl24 : IBetterConv24, IRelatedSub24
    {
        private int _v = 10;
        public int this[Index key]
        {
            get => _v + key.Value + 100;
            set => _v = value + key.Value;
        }
        int IByInObj24.this[in object key]
        {
            get => -1;
            set => _v = -1;
        }
        int IRelatedBaseIn24.this[in object key]
        {
            get => -2;
            set => _v = -2;
        }
        public int this[object key]
        {
            get => _v + 200;
            set => _v = value + 1;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR24InAmbig", libSrc, nullable: true)
            // Positive controls:
            // 1. Better conversion (`Index` vs `in object`) still wins across unrelated interfaces.
            // 2. Related interfaces (`IDerived.this[object]` vs `IBase.this[in object]`) still prefer by-value.
            let okSrc = `package main
import System
import ExtR24InAmbig

func ReadBetter[T IBetterConv24](x T) int32 {
    x[^1] = 20
    return x[^1]
}

func ReadRelated[T IRelatedSub24](x T) int32 {
    x[^1] = 30
    return x[^1]
}

func Main() {
    let a = Impl24()
    let b = Impl24()
    Console.WriteLine(ReadBetter[Impl24](a).ToString() + ":" + ReadRelated[Impl24](b).ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "Positive control failed:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"122:231"}, NonEmptyLines(output))

            // Negative controls: unrelated `IByValObj24` (`this[object]`) + `IByInObj24` (`this[in object]`)
            // MUST report GS0160 on BOTH read and write for `x[^1]`.
            let ExpectAmbiguous = func(tag string, gsCode string) {
                let outDll = Path.Combine(dir, tag + ".dll")
                let failLog = Compile(dir, tag + ".gs", gsCode, outDll, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(outDll), "Expected GS0160 for " + tag + ":\n" + failLog)
                Assert.DoesNotContain("GS9998", failLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS0005", failLog, StringComparison.Ordinal)
                Assert.Contains("GS0160", failLog, StringComparison.Ordinal)
            }
            ExpectAmbiguous("unrelated_byval_vs_in_read", `package main
import System
import ExtR24InAmbig
interface IBoth24 : IByValObj24, IByInObj24 { }
func Read[T IBoth24](x T) int32 -> x[^1]
func Main() { }
`)
            ExpectAmbiguous("unrelated_byval_vs_in_write", `package main
import System
import ExtR24InAmbig
interface IBoth24 : IByValObj24, IByInObj24 { }
func Write[T IBoth24](x T) {
    x[^1] = 42
}
func Main() { }
`)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R25_DerivedNonIntLengthHidesBaseIntLength_ExtensionIndexerWins_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r25-hide-length")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR25HideLen
{
    public interface IBaseLen25
    {
        int Length { get; }
        int this[int i] { get; }
    }
    public interface IDerivedStrLen25 : IBaseLen25
    {
        new string Length { get; }
    }
    public interface IExtMarker25 { }
    public sealed class Impl25 : IDerivedStrLen25
    {
        int IBaseLen25.Length => 3;
        public string Length => "three";
        public int this[int i] => 10 + i;
    }
    public static class Ext25Len
    {
        extension<T>(T self) where T : IDerivedStrLen25
        {
            public int this[Index i] => 900 + i.Value;
        }
    }
    public static class Ext25Marker
    {
        extension<T>(T self) where T : IExtMarker25
        {
            public int this[Index i] => 700 + i.Value;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR25HideLen", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR25HideLen

interface IGsBaseLen25 {
    prop Length int32 { get }
    prop this[i int32] int32 { get }
}
interface IGsDerivedStrLen25 : IGsBaseLen25, IExtMarker25 {
    prop Length string { get }
}
class GsImpl25 : IGsDerivedStrLen25 {
    prop (IGsBaseLen25) Length int32 { get { return 3 } }
    public prop Length string { get { return "three" } }
    public prop this[i int32] int32 { get { return 20 + i } }
}

func ReadClrBase[T IBaseLen25](x T) int32 -> x[^1]
func ReadClrDerived[T IDerivedStrLen25](x T) int32 -> x[^1]
func ReadSrcBase[T IGsBaseLen25](x T) int32 -> x[^1]
func ReadSrcDerived[T IGsDerivedStrLen25](x T) int32 -> x[^1]

func Main() {
    let clrImpl = Impl25()
    let clrIface IDerivedStrLen25 = clrImpl
    let gsImpl = GsImpl25()
    Console.WriteLine(
        clrIface[^1].ToString() + ":" +
        ReadClrDerived[Impl25](clrImpl).ToString() + ":" +
        ReadClrBase[Impl25](clrImpl).ToString() + ":" +
        ReadSrcDerived[GsImpl25](gsImpl).ToString() + ":" +
        ReadSrcBase[GsImpl25](gsImpl).ToString()
    )
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", gsSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R25 Length hiding test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"901:901:12:701:22"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R26_ConstrainedExactIndexRangeReceiverCapture_AndHiddenLengthSurvivorsFallback_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r26-exact-capture-and-len-survivors")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR26Capture
{
    public interface IClrExact26
    {
        int this[Index i] { get; }
        int this[Range r] { get; }
    }
    public sealed class ClrBox26 : IClrExact26
    {
        private readonly int _id;
        public ClrBox26(int id) => _id = id;
        public int this[Index i] => _id + i.Value;
        public int this[Range r] => _id + r.Start.Value * 10 + r.End.Value;
    }
    public struct ClrMutStruct26 : IClrExact26
    {
        public int Hits;
        public int this[Index i] { get { Hits += 1; return Hits * 10 + i.Value; } }
        public int this[Range r] { get { Hits += 1; return Hits * 10 + r.End.Value; } }
    }

    // Item 5: hidden base int Length under TWO surviving non-int Length properties
    public interface IBaseIntLen26
    {
        int Length { get; }
        int this[int i] { get; }
    }
    public interface IDerivedStrA26 : IBaseIntLen26
    {
        new string Length { get; }
    }
    public interface IDerivedStrB26 : IBaseIntLen26
    {
        new string Length { get; }
    }
    public interface ICombinedLen26 : IDerivedStrA26, IDerivedStrB26 { }
    public sealed class CombinedLenImpl26 : ICombinedLen26
    {
        int IBaseIntLen26.Length => 3;
        string IDerivedStrA26.Length => "a";
        string IDerivedStrB26.Length => "b";
        public int this[int i] => 10 + i;
    }
    public static class Ext26CombinedLen
    {
        extension<T>(T self) where T : ICombinedLen26
        {
            public int this[Index i] => 880 + i.Value;
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR26Capture", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR26Capture

interface ISrcExact26 {
    prop this[i Index] int32 { get }
    prop this[r Range] int32 { get }
}
class SrcBox26 : ISrcExact26 {
    private let id int32
    public init(id int32) { this.id = id }
    public prop this[i Index] int32 { get { return id + i.Value } }
    public prop this[r Range] int32 { get { return id + r.Start.Value * 10 + r.End.Value } }
}
struct SrcMutStruct26 : ISrcExact26 {
    public var Hits int32
    public prop this[i Index] int32 {
        get {
            Hits += 1
            return Hits * 10 + i.Value
        }
    }
    public prop this[r Range] int32 {
        get {
            Hits += 1
            return Hits * 10 + r.End.Value
        }
    }
}

func SwapIdx[T](ref slot T, repl T) Index {
    slot = repl
    return ^2
}
func SwapEnd[T](ref slot T, repl T) int32 {
    slot = repl
    return 3
}
func SwapRange[T](ref slot T, repl T) Range {
    slot = repl
    return 1..4
}

func ReadClrIdx[T IClrExact26](ref x T, repl T) int32 -> x[SwapIdx[T](ref x, repl)]
func ReadClrLitRange[T IClrExact26](ref x T, repl T) int32 -> x[1..SwapEnd[T](ref x, repl)]
func ReadClrValRange[T IClrExact26](ref x T, repl T) int32 -> x[SwapRange[T](ref x, repl)]

func ReadSrcIdx[T ISrcExact26](ref x T, repl T) int32 -> x[SwapIdx[T](ref x, repl)]
func ReadSrcLitRange[T ISrcExact26](ref x T, repl T) int32 -> x[1..SwapEnd[T](ref x, repl)]
func ReadSrcValRange[T ISrcExact26](ref x T, repl T) int32 -> x[SwapRange[T](ref x, repl)]

func ReadClrStructIdx[T IClrExact26](ref x T) int32 -> x[^1]
func ReadSrcStructIdx[T ISrcExact26](ref x T) int32 -> x[^1]

func Main() {
    var c1 = ClrBox26(100)
    var c2 = ClrBox26(100)
    var c3 = ClrBox26(100)
    let cRepl = ClrBox26(900)
    Console.WriteLine(
        "clr:" +
        ReadClrIdx[ClrBox26](ref c1, cRepl).ToString() + ":" +
        ReadClrLitRange[ClrBox26](ref c2, cRepl).ToString() + ":" +
        ReadClrValRange[ClrBox26](ref c3, cRepl).ToString()
    )

    var s1 = SrcBox26(200)
    var s2 = SrcBox26(200)
    var s3 = SrcBox26(200)
    let sRepl = SrcBox26(900)
    Console.WriteLine(
        "src:" +
        ReadSrcIdx[SrcBox26](ref s1, sRepl).ToString() + ":" +
        ReadSrcLitRange[SrcBox26](ref s2, sRepl).ToString() + ":" +
        ReadSrcValRange[SrcBox26](ref s3, sRepl).ToString()
    )

    var msClr = ClrMutStruct26()
    var msSrc = default(SrcMutStruct26)
    let rClr = ReadClrStructIdx[ClrMutStruct26](ref msClr)
    let rSrc = ReadSrcStructIdx[SrcMutStruct26](ref msSrc)
    Console.WriteLine("struct:" + rClr.ToString() + ":" + msClr.Hits.ToString() + ":" + rSrc.ToString() + ":" + msSrc.Hits.ToString())

    let comb ICombinedLen26 = CombinedLenImpl26()
    Console.WriteLine("comb:" + comb[^1].ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", gsSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R26 exact capture & hidden length test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"clr:102:113:114", "src:202:213:214", "struct:11:1:11:1", "comb:881"},
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R27_CompoundRefReturnAndRangeSingleEval_AndOrdinaryConstrainedReadCapture_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r27-compound-and-ord-capture")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR27Comp
{
    public interface IClrRefIdx27
    {
        ref int this[Index i] { get; }
        int GetterCalls { get; }
    }
    public sealed class ClrRefBox27 : IClrRefIdx27
    {
        private readonly int[] _a = new[] { 10, 20 };
        public int GetterCalls { get; private set; }
        public ref int this[Index i]
        {
            get
            {
                GetterCalls += 1;
                return ref _a[i.Value];
            }
        }
        public int First => _a[1];
    }
    public interface IClrRangeRw27
    {
        int this[Range r] { get; set; }
    }
    public sealed class ClrRangeBox27 : IClrRangeRw27
    {
        public int Val = 5;
        public int LastKey;
        public int this[Range r]
        {
            get { LastKey = r.Start.Value * 10 + r.End.Value; return Val; }
            set { LastKey = r.Start.Value * 10 + r.End.Value; Val = value; }
        }
    }
    public interface IClrIntIdx27
    {
        int this[int i] { get; }
    }
    public sealed class ClrIntBox27 : IClrIntIdx27
    {
        private readonly int _id;
        public ClrIntBox27(int id) => _id = id;
        public int this[int i] => _id + i;
    }
    public struct ClrMutIntStruct27 : IClrIntIdx27
    {
        public int Hits;
        public int this[int i] { get { Hits += 1; return Hits * 10 + i; } }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR27Comp", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR27Comp

interface ISrcIntIdx27 {
    prop this[i int32] int32 { get }
}
class SrcIntBox27 : ISrcIntIdx27 {
    private let id int32
    public init(id int32) { this.id = id }
    public prop this[i int32] int32 { get { return id + i } }
}
struct SrcMutIntStruct27 : ISrcIntIdx27 {
    public var Hits int32
    public prop this[i int32] int32 {
        get {
            Hits += 1
            return Hits * 10 + i
        }
    }
}

class Counters27 {
    shared {
        public var StartCalls int32
        public var EndCalls int32
        public func NextStart() int32 {
            StartCalls += 1
            return StartCalls
        }
        public func NextEnd() int32 {
            EndCalls += 1
            return EndCalls + 2
        }
    }
}

func SwapAndIdx[T](ref slot T, repl T) Index {
    slot = repl
    return ^1
}
func IncRef[T IClrRefIdx27 class](ref x T, repl T) {
    x[SwapAndIdx[T](ref x, repl)] += 7
}
func IncLitRange[T IClrRangeRw27 class](x T) {
    x[Counters27.NextStart()..Counters27.NextEnd()] += 5
}

func SwapAndInt[T](ref slot T, repl T) int32 {
    slot = repl
    return 3
}
func ReadSrcOrd[T ISrcIntIdx27](ref x T, repl T) int32 -> x[SwapAndInt[T](ref x, repl)]
func ReadClrOrd[T IClrIntIdx27](ref x T, repl T) int32 -> x[SwapAndInt[T](ref x, repl)]
func ReadSrcMut[T ISrcIntIdx27](ref x T) int32 -> x[4]
func ReadClrMut[T IClrIntIdx27](ref x T) int32 -> x[4]

func Main() {
    var rb = ClrRefBox27()
    let rbOrig = rb
    let rbRepl = ClrRefBox27()
    IncRef[ClrRefBox27](ref rb, rbRepl)
    Console.WriteLine("ref:" + rbOrig.GetterCalls.ToString() + ":" + rbOrig.First.ToString() + ":" + rbRepl.GetterCalls.ToString() + ":" + rbRepl.First.ToString())

    let rgb = ClrRangeBox27()
    IncLitRange[ClrRangeBox27](rgb)
    Console.WriteLine("range:" + Counters27.StartCalls.ToString() + ":" + Counters27.EndCalls.ToString() + ":" + rgb.Val.ToString() + ":" + rgb.LastKey.ToString())

    var sb = SrcIntBox27(100)
    var cb = ClrIntBox27(200)
    let rSrc = ReadSrcOrd[SrcIntBox27](ref sb, SrcIntBox27(900))
    let rClr = ReadClrOrd[ClrIntBox27](ref cb, ClrIntBox27(900))
    Console.WriteLine("ord:" + rSrc.ToString() + ":" + rClr.ToString())

    var ms = default(SrcMutIntStruct27)
    var mc = ClrMutIntStruct27()
    let vSrc = ReadSrcMut[SrcMutIntStruct27](ref ms)
    let vClr = ReadClrMut[ClrMutIntStruct27](ref mc)
    Console.WriteLine("mut:" + vSrc.ToString() + ":" + ms.Hits.ToString() + ":" + vClr.ToString() + ":" + mc.Hits.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", gsSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R27 compound & ordinary capture test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"ref:1:27:0:20", "range:1:1:10:13", "ord:103:203", "mut:14:1:14:1"},
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R30_ConcreteSourceCountedIndexPrecedence_AndMultiNativeIndexerRangeWriteFallback_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r30-src-counted-and-range-write")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR30Idx
{
    public static class Ext30
    {
        public static int LastRangeSum;
        public static int IndexExtCalls;
        extension<T>(T self) where T : class
        {
            public int this[Index i]
            {
                get { IndexExtCalls += 1; return -999; }
                set { IndexExtCalls += 1; }
            }
            public int this[Range r]
            {
                get => r.Start.Value * 10 + r.End.Value;
                set => LastRangeSum = r.Start.Value * 100 + r.End.Value * 10 + value;
            }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR30Idx", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR30Idx

class SrcCounted30 {
    private let data[]int32 = []int32{10, 20, 30}
    public prop Length int32 { get { return data.Length } }
    public prop this[i int32] int32 {
        get { return data[i] }
        set { data[i] = value }
    }
}

class MultiNative30 {
    public prop this[i int32] int32 {
        get { return i }
        set { }
    }
    public prop this[s string] int32 {
        get { return s.Length }
        set { }
    }
}

func Main() {
    let c = SrcCounted30()
    let r1 = c[^1]
    c[^1] = 44
    let r2 = c[^1]
    c[^2] += 5
    let r3 = c[^2]
    Console.WriteLine("counted:" + r1.ToString() + ":" + r2.ToString() + ":" + r3.ToString() + ":" + Ext30.IndexExtCalls.ToString())

    let m = MultiNative30()
    m[1..3] = 7
    Console.WriteLine("range:" + Ext30.LastRangeSum.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", gsSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(
                File.Exists(okExe),
                "R30 concrete source counted & range write fallback test must compile:\n" + okLog
            )
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"counted:30:44:25:0", "range:137"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R31_NativeObjectOverCounted_OptionalTrailingCounted_AndClrBaseCountWithSourceIndexer_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r31-counted-precedence")
        try {
            let libSrc = `#nullable enable
using System;
namespace ExtR31Idx
{
    public class ClrCountBase31
    {
        public int Count => 3;
    }
    public static class Ext31
    {
        public static int IndexExtCalls;
        extension<T>(T self) where T : class
        {
            public int this[Index i]
            {
                get { IndexExtCalls += 1; return -999; }
                set { IndexExtCalls += 1; }
            }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR31Idx", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR31Idx

class NativeObjOverCounted31 {
    public var ObjGets int32
    public var ObjSets int32
    public var Val int32 = 50
    public prop Length int32 { get { return 3 } }
    public prop this[i int32] int32 {
        get { return -10 }
        set { }
    }
    public prop this[k object] int32 {
        get {
            ObjGets += 1
            return Val
        }
        set {
            ObjSets += 1
            Val = value
        }
    }
}

class OptionalTrailingCounted31 {
    private let data[]int32 = []int32{1, 2, 3}
    public prop Length int32 { get { return data.Length } }
    public prop this[i int32, bias int32 = 100] int32 {
        get { return data[i] + bias }
        set { data[i] = value - bias }
    }
}

class ClrBaseCountSrcIdx31 : ClrCountBase31 {
    private let data[]int32 = []int32{7, 8, 9}
    public prop this[i int32] int32 {
        get { return data[i] }
        set { data[i] = value }
    }
}

func Main() {
    let o = NativeObjOverCounted31()
    let o1 = o[^1]
    o[^1] = 60
    o[^1] += 5
    Console.WriteLine("obj:" + o1.ToString() + ":" + o.Val.ToString() + ":" + o.ObjGets.ToString() + ":" + o.ObjSets.ToString())

    let opt = OptionalTrailingCounted31()
    let p1 = opt[^1]
    opt[^1] = 150
    let p2 = opt[^1]
    opt[^2] += 10
    let p3 = opt[^2]
    Console.WriteLine("opt:" + p1.ToString() + ":" + p2.ToString() + ":" + p3.ToString())

    let cb = ClrBaseCountSrcIdx31()
    let b1 = cb[^1]
    cb[^1] = 19
    let b2 = cb[^1]
    cb[^2] += 4
    let b3 = cb[^2]
    Console.WriteLine("clrbase:" + b1.ToString() + ":" + b2.ToString() + ":" + b3.ToString() + ":" + Ext31.IndexExtCalls.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", gsSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R31 counted precedence test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"obj:50:65:2:2", "opt:103:150:112", "clrbase:9:19:12:0"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R32_ConstrainedAndConcrete_CountedCanonicalUnification_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r32-counted-unification")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR32Unify;

public class ClrIntIndexerBase32
{
    public int[] Data = new int[] { 10, 20, 30 };
    public int this[int i]
    {
        get => Data[i];
        set => Data[i] = value;
    }
}

public static class Ext32
{
    public static int IndexExtCalls;
    extension<T>(T self)
    {
        public int this[Index idx]
        {
            get { IndexExtCalls++; return -999; }
            set { IndexExtCalls++; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR32Unify", fixtureSrc, nullable: true)
            const okSrc = `package App6388R32Ok
import System
import ExtR32Unify

class NativeObjOverCounted32 {
    public var ObjGets int32 = 0
    public var ObjSets int32 = 0
    public var ObjVal int32 = 70
    public var IntVal int32 = 7
    public prop Length int32 {
        get {
            return 3
        }
    }
    public prop this[i int32] int32 {
        get {
            return IntVal + i
        }
        set {
            IntVal = value
        }
    }
    public prop this[key object] int32 {
        get {
            ObjGets++
            return ObjVal
        }
        set {
            ObjSets++
            ObjVal = value
        }
    }
}

class OptionalTrailingCounted32 {
    public var Data []int32 = []int32{ 201, 202, 203 }
    public prop Length int32 {
        get {
            return Data.Length
        }
    }
    public prop this[i int32, bias int32 = 0] int32 {
        get {
            return Data[i] + bias
        }
        set {
            Data[i] = value + bias
        }
    }
}

class SrcCountClrIntIdx32 : ClrIntIndexerBase32 {
    public prop Length int32 {
        get {
            return Data.Length
        }
    }
}

func ReadObj[T NativeObjOverCounted32](x T) int32 -> x[^1]
func WriteObj[T NativeObjOverCounted32](x T, v int32) {
    x[^1] = v
}
func CompoundObj[T NativeObjOverCounted32](x T) {
    x[^1] += 5
}

func ReadOpt[T OptionalTrailingCounted32](x T) int32 -> x[^1]
func WriteOpt[T OptionalTrailingCounted32](x T, v int32) {
    x[^1] = v
}
func CompoundOpt[T OptionalTrailingCounted32](x T) {
    x[^2] += 8
}

func Main() {
    let o = NativeObjOverCounted32()
    let o1 = ReadObj(o)
    WriteObj(o, 80)
    CompoundObj(o)
    let o2 = ReadObj(o)
    Console.WriteLine("cobj:" + o1.ToString() + ":" + o2.ToString() + ":" + o.ObjGets.ToString() + ":" + o.ObjSets.ToString())

    let p = OptionalTrailingCounted32()
    let p1 = ReadOpt(p)
    WriteOpt(p, 250)
    let p2 = ReadOpt(p)
    CompoundOpt(p)
    let p3 = p[^2]
    Console.WriteLine("copt:" + p1.ToString() + ":" + p2.ToString() + ":" + p3.ToString())

    let s = SrcCountClrIntIdx32()
    let s1 = s[^1]
    s[^1] = 44
    let s2 = s[^1]
    s[^2] += 5
    let s3 = s[^2]
    Console.WriteLine("split:" + s1.ToString() + ":" + s2.ToString() + ":" + s3.ToString() + ":" + Ext32.IndexExtCalls.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R32 canonical counted/constrained test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"cobj:70:85:3:2", "copt:203:250:210", "split:30:44:25:0"}, NonEmptyLines(output))

            // Concrete ambiguity diagnostics (GS0160): unrelated interfaces & equal-ranked optional overloads.
            let diagCases = [](Tag string, Body string){
                ("iface-int-read", "let _ = ic[^1]"),
                ("iface-int-write", "ic[^1] = 1"),
                ("iface-idx-read", "let _ = icIdx[^1]"),
                ("iface-idx-write", "icIdx[^1] = 1"),
                ("opt-int-read", "let _ = eqInt[^1]"),
                ("opt-int-write", "eqInt[^1] = 1"),
                ("opt-idx-read", "let _ = eqIdx[^1]"),
                ("opt-idx-write", "eqIdx[^1] = 1")
            }
            for c in diagCases {
                let diagSrc = `package App6388R32Diag
import System
import ExtR32Unify

interface IAInt32 {
    prop this[i int32] int32 { get; set; }
}
interface IBInt32 {
    prop this[i int32] int32 { get; set; }
}
interface ICInt32 : IAInt32, IBInt32 {
    prop Length int32 { get; }
}

interface IAIdx32 {
    prop this[i Index] int32 { get; set; }
}
interface IBIdx32 {
    prop this[i Index] int32 { get; set; }
}
interface ICIdx32 : IAIdx32, IBIdx32 { }

class EqualOptInt32 {
    public prop Length int32 { get { return 3 } }
    public prop this[i int32, a int32 = 0] int32 { get { return i } set { } }
    public prop this[i int32, b string = ""] int32 { get { return i } set { } }
}

class EqualOptIdx32 {
    public prop this[i Index, a int32 = 0] int32 { get { return 1 } set { } }
    public prop this[i Index, b string = ""] int32 { get { return 2 } set { } }
}

func Probe(ic ICInt32, icIdx ICIdx32, eqInt EqualOptInt32, eqIdx EqualOptIdx32) {
    ` + c.Body + `
}
`
                let outDll = Path.Combine(dir, "diag_" + c.Tag + ".dll")
                let diagLog = Compile(
                    dir,
                    "diag_" + c.Tag + ".gs",
                    diagSrc,
                    outDll,
                    "/target:library",
                    "/reference:" + libPath
                )
                Assert.False(File.Exists(outDll), "Case " + c.Tag + " must fail with GS0160:\n" + diagLog)
                Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R33_HidingBeforeArity_ParamsEmptyArray_JointExactClr_TieBreak_AndUnrelatedObjectIface_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r33-canonical-edge-cases")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR33Cases;

public class ClrHideBase33
{
    public int this[Index idx, int tag = 0]
    {
        get => -111;
        set { }
    }
}

public class ClrHideDerived33 : ClrHideBase33
{
    public new int this[Index idx, int tag]
    {
        get => 222;
        set { }
    }
}

public class ClrParamsCounted33
{
    public int LastWrite = 0;
    public int Length => 3;
    public int this[int i, params int[] rest]
    {
        get => rest == null ? -500 : (i * 100 + rest.Length);
        set => LastWrite = rest == null ? -500 : (value * 10 + rest.Length);
    }
}

public class ClrParamsIndex33
{
    public int LastWrite = 0;
    public int this[Index idx, params int[] rest]
    {
        get => rest == null ? -600 : (idx.Value * 10 + rest.Length);
        set => LastWrite = rest == null ? -600 : (value * 10 + rest.Length);
    }
}

public class ClrParamsObj33
{
    public int LastWrite = 0;
    public int this[object key, params int[] rest]
    {
        get => rest == null ? -700 : (77 + rest.Length);
        set => LastWrite = rest == null ? -700 : (value * 10 + rest.Length);
    }
}

public class ClrExactIndexBase33
{
    public int Val = 55;
    public int this[Index idx]
    {
        get => Val;
        set => Val = value;
    }
    public int this[Range r] => 88;
}

public static class Ext33
{
    public static int ExtGets;
    public static int ExtSets;
    extension<T>(T self)
    {
        public int this[Index idx]
        {
            get { ExtGets++; return 901; }
            set { ExtSets++; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR33Cases", fixtureSrc, nullable: true)
            const okSrc = `package App6388R33Ok
import System
import ExtR33Cases

open class SrcHideBase33 {
    public prop this[idx Index, tag int32 = 0] int32 {
        get {
            return -222
        }
        set {
        }
    }
}

class SrcHideDerived33 : SrcHideBase33 {
    public prop this[idx Index, tag int32] int32 {
        get {
            return 333
        }
        set {
        }
    }
}

class SrcSubWithOptIndex33 : ClrExactIndexBase33 {
    public prop this[idx Index, bias int32 = 0] int32 {
        get {
            return -333
        }
        set {
            Val = -333
        }
    }
    public prop this[r Range, bias int32 = 0] int32 {
        get {
            return -444
        }
    }
}

class TieBreakOpt33 {
    public var Last int32 = 0
    public prop this[idx Index, a int32 = 0] int32 {
        get {
            return 41
        }
        set {
            Last = value + 1
        }
    }
    public prop this[idx Index, a int32 = 0, b bool = false] int32 {
        get {
            return -42
        }
        set {
            Last = -42
        }
    }
}

func ReadConstrainedHide[T ClrHideDerived33](x T) int32 -> x[^1]
func ReadConstrainedParamsCounted[T ClrParamsCounted33](x T) int32 -> x[^1]
func WriteConstrainedParamsCounted[T ClrParamsCounted33](x T, v int32) {
    x[^1] = v
}
func ReadConstrainedParamsIdx[T ClrParamsIndex33](x T) int32 -> x[^2]
func WriteConstrainedParamsIdx[T ClrParamsIndex33](x T, v int32) {
    x[^2] = v
}
func ReadConstrainedParamsObj[T ClrParamsObj33](x T) int32 -> x[^1]
func WriteConstrainedParamsObj[T ClrParamsObj33](x T, v int32) {
    x[^1] = v
}

func Main() {
    // Item 1: derived required-trailing hides base optional-trailing (falls through to extension 901, NOT -111/-222).
    let cd = ClrHideDerived33()
    let sd = SrcHideDerived33()
    let h1 = cd[^1]
    cd[^1] = 1
    let h2 = sd[^1]
    sd[^1] = 2
    let h3 = ReadConstrainedHide(cd)
    Console.WriteLine("hide:" + h1.ToString() + ":" + h2.ToString() + ":" + h3.ToString() + ":" + Ext33.ExtGets.ToString() + ":" + Ext33.ExtSets.ToString())

    // Item 2: omitted params receives non-null length-0 array on concrete & constrained reads & writes.
    let pc = ClrParamsCounted33()
    let pc1 = pc[^1]
    pc[^1] = 5
    let pc2 = ReadConstrainedParamsCounted(pc)
    WriteConstrainedParamsCounted(pc, 6)
    let pi = ClrParamsIndex33()
    let pi1 = pi[^2]
    pi[^2] = 7
    let pi2 = ReadConstrainedParamsIdx(pi)
    WriteConstrainedParamsIdx(pi, 8)
    let po = ClrParamsObj33()
    let po1 = po[^1]
    po[^1] = 3
    let po2 = ReadConstrainedParamsObj(po)
    WriteConstrainedParamsObj(po, 4)
    Console.WriteLine("params:" + pc1.ToString() + ":" + pc2.ToString() + ":" + pc.LastWrite.ToString() + ":" + pi1.ToString() + ":" + pi2.ToString() + ":" + pi.LastWrite.ToString() + ":" + po1.ToString() + ":" + po2.ToString() + ":" + po.LastWrite.ToString())

    // Item 3: inherited exact CLR this[Index]/this[Range] beats source optional-trailing this[Index, int = 0].
    let sub = SrcSubWithOptIndex33()
    let e1 = sub[^1]
    sub[^1] = 66
    let e2 = sub[^1]
    let e3 = sub[0..1]
    Console.WriteLine("exactclr:" + e1.ToString() + ":" + e2.ToString() + ":" + e3.ToString())

    // Item 4: fewer omitted defaults (2 params) beats more omitted defaults (3 params).
    let tb = TieBreakOpt33()
    let t1 = tb[^1]
    tb[^1] = 90
    Console.WriteLine("tie:" + t1.ToString() + ":" + tb.Last.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R33 canonical edge cases must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "hide:901:901:901:3:2",
                    "params:200:200:60:20:20:80:77:77:40",
                    "exactclr:55:66:88",
                    "tie:41:91"
                },
                NonEmptyLines(output)
            )

            // Item 5: unrelated interfaces IC : IA, IB both declaring `this[object]` report GS0160 on `x[^1]`.
            let diagCases = [](Tag string, Body string){
                ("obj-iface-read", "let _ = ic[^1]"),
                ("obj-iface-write", "ic[^1] = 1")
            }
            for c in diagCases {
                let diagSrc = `package App6388R33Diag
import System
import ExtR33Cases

interface IAObj33 {
    prop this[key object] int32 { get; set; }
}
interface IBObj33 {
    prop this[key object] int32 { get; set; }
}
interface ICObj33 : IAObj33, IBObj33 { }

func Probe(ic ICObj33) {
    ` + c.Body + `
}
`
                let outDll = Path.Combine(dir, "diag_" + c.Tag + ".dll")
                let diagLog = Compile(
                    dir,
                    "diag_" + c.Tag + ".gs",
                    diagSrc,
                    outDll,
                    "/target:library",
                    "/reference:" + libPath
                )
                Assert.False(File.Exists(outDll), "Case " + c.Tag + " must fail with GS0160:\n" + diagLog)
                Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R34_ClrIfaceFallback_SymbolicHiding_NullableIndexExact_DiamondOrder_AndInGenericDefault_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r34-final-polish")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR34Polish;

public interface IClrObjIdx34
{
    int this[object key] { get; set; }
}

public class ClrGenHideBase34<T>
{
    public int this[Index idx, T? extra = default]
    {
        get => -555;
        set { }
    }
}

public class ClrInGenericDefault34<T>
{
    public int LastWrite;
    public int this[Index idx, in T tag = default!]
    {
        get => idx.Value * 10 + (tag is null ? 0 : 1);
        set => LastWrite = value * 10 + (tag is null ? 0 : 1);
    }
}

public static class Ext34
{
    public static int ExtGets;
    public static int ExtSets;
    extension<T>(T self)
    {
        public int this[Index idx]
        {
            get { ExtGets++; return 901; }
            set { ExtSets++; }
        }
        public int this[Range r] => 902;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR34Polish", fixtureSrc, nullable: true)
            const okSrc = `package App6388R34Ok
import System
import ExtR34Polish

interface ISubObj34 : IClrObjIdx34 { }

class SubObjImpl34 : ISubObj34 {
    public var Val int32 = 30
    public prop this[key object] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
}

class Local34 { }

class DerivedSame34 : ClrGenHideBase34[Local34] {
    public prop this[idx Index, extra Local34] int32 {
        get {
            return 777
        }
        set {
        }
    }
}

class NullableAndExact34 {
    public var Val int32 = 11
    public prop this[idx Index] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
    public prop this[idx Index?] int32 {
        get {
            return -11
        }
        set {
            Val = -11
        }
    }
}

interface INullableAndExact34 {
    prop this[idx Index] int32 { get; set; }
    prop this[idx Index?] int32 { get; set; }
}

class NullableAndExactImpl34 : INullableAndExact34 {
    public var Val int32 = 22
    public prop this[idx Index] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
    public prop this[idx Index?] int32 {
        get {
            return -22
        }
        set {
            Val = -22
        }
    }
}

interface IA34 {
    prop this[key object] int32 { get; set; }
}
interface IB34 : IA34 {
    prop this[key object] int32 { get; set; }
}
interface IC34 : IA34, IB34 { }

class DiamondImpl34 : IC34 {
    public var Val int32 = 40
    prop (IA34) this[key object] int32 {
        get {
            return -40
        }
        set {
            Val = -40
        }
    }
    prop (IB34) this[key object] int32 {
        get {
            return Val
        }
        set {
            Val = value
        }
    }
}

func ReadInGen[T ClrInGenericDefault34[int32]](x T) int32 -> x[^2]
func WriteInGen[T ClrInGenericDefault34[int32]](x T, v int32) {
    x[^2] = v
}

func Main() {
    // Item 1: source interface inheriting CLR this[object] uses CLR indexer on read, write, compound, range.
    let impl = SubObjImpl34()
    let iface ISubObj34 = impl
    let r1 = iface[^1]
    iface[^1] = 35
    iface[^1] += 4
    let r2 = iface[0..1]
    Console.WriteLine("clriface:" + r1.ToString() + ":" + r2.ToString() + ":" + impl.Val.ToString())

    // Item 2b: source this[Index, Local34] hides CLR ClrGenHideBase34<Local34>.this[Index, Local34? = default].
    let ds = DerivedSame34()
    let h1 = ds[^1]
    Console.WriteLine("symhide:" + h1.ToString() + ":" + Ext34.ExtGets.ToString() + ":" + Ext34.ExtSets.ToString())

    // Item 3: this[Index] + this[Index?] resolves cleanly to exact this[Index] on class & interface.
    let ne = NullableAndExact34()
    let ne1 = ne[^1]
    ne[^1] = 15
    let ne2 = ne[^1]
    let nei INullableAndExact34 = NullableAndExactImpl34()
    let nei1 = nei[^1]
    nei[^1] = 25
    let nei2 = nei[^1]
    Console.WriteLine("nullidx:" + ne1.ToString() + ":" + ne2.ToString() + ":" + nei1.ToString() + ":" + nei2.ToString())

    // Item 4: declaration-order diamond IC34 : IA34, IB34 (where IB34 : IA34) selects IB34 cleanly.
    let dimpl = DiamondImpl34()
    let dic IC34 = dimpl
    let d1 = dic[^1]
    dic[^1] = 48
    let d2 = dic[^1]
    Console.WriteLine("diamond:" + d1.ToString() + ":" + d2.ToString())

    // Item 5: generic CLR this[Index, in T = default] unwraps byref pointee type cleanly (concrete & constrained).
    let g = ClrInGenericDefault34[int32]()
    let g1 = g[^3]
    g[^3] = 5
    let g2 = ReadInGen(g)
    WriteInGen(g, 6)
    Console.WriteLine("ingen:" + g1.ToString() + ":" + g2.ToString() + ":" + g.LastWrite.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R34 final polish test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "clriface:30:39:39",
                    "symhide:901:1:0",
                    "nullidx:11:15:22:25",
                    "diamond:40:48",
                    "ingen:31:21:61"
                },
                NonEmptyLines(output)
            )

            // Item 2a: `DerivedDistinct34 : ClrGenHideBase34[Local34]` with `this[Index, object? = nil]` must NOT
            // hide CLR `Base<Local34>.this[Index, Local34? = default]` — equal-arity tie must report GS0160.
            const diagSrc = `package App6388R34Diag
import System
import ExtR34Polish

class Local34 { }

class DerivedDistinct34 : ClrGenHideBase34[Local34] {
    public prop this[idx Index, extra object? = nil] int32 {
        get {
            return 123
        }
    }
}

func Probe(d DerivedDistinct34) {
    let _ = d[^1]
}
`
            let diagDll = Path.Combine(dir, "diag_distinct.dll")
            let diagLog = Compile(dir, "diag_distinct.gs", diagSrc, diagDll, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(diagDll), "DerivedDistinct34 must fail with GS0160:\n" + diagLog)
            Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R35_CompoundParamsIdentity_SymbolicConstructedHidingAndDedup_AndClrInterfaceEmit_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r35-symbolic-owners-and-compound-params")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR35Owners;

public class ClrCompoundParams35
{
    public int Val = 10;
    public int[]? LastGetRest;
    public bool SameRestOnSet;
    public int this[Index idx, params int[] rest]
    {
        get { LastGetRest = rest; return Val; }
        set { SameRestOnSet = object.ReferenceEquals(LastGetRest, rest); Val = value; }
    }
}

public interface IClrIdx35<T>
{
    int this[Index idx] { get; set; }
    int this[object key] { get; set; }
}

public interface IClrGenericObj35<T>
{
    T this[object key] { get; set; }
}

public static class Ext35
{
    public static int ExtGets;
    extension<T>(T self)
    {
        public int this[Index idx]
        {
            get { ExtGets++; return 901; }
            set { }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR35Owners", fixtureSrc, nullable: true)
            const okSrc = `package App6388R35Ok
import System
import ExtR35Owners

open class GenHideBase35[T] {
    public prop this[idx Index, tag int32 = 0] int32 {
        get {
            return -222
        }
        set {
        }
    }
}

class GenHideDerived35[T] : GenHideBase35[T] {
    public prop this[idx Index, tag int32] int32 {
        get {
            return 333
        }
        set {
        }
    }
}

class Item35 {
    public var Code int32
    public init(code int32) {
        Code = code
    }
}

interface ISubItem35 : IClrGenericObj35[Item35] { }

class SubItemImpl35 : ISubItem35 {
    public var Cur Item35 = Item35(42)
    public prop this[key object] Item35 {
        get {
            return Cur
        }
        set {
            Cur = value
        }
    }
}

func Main() {
    // Item 1: compound obj[^1] += 5 reuses the single captured empty params array instance.
    let cp = ClrCompoundParams35()
    cp[^1] += 5
    Console.WriteLine("compound:" + cp.Val.ToString() + ":" + cp.SameRestOnSet.ToString())

    // Item 2b: constructed GenHideDerived35[int32] hides GenHideBase35[int32] optional indexer (falls through to 901).
    let gd = GenHideDerived35[int32]()
    let g1 = gd[^1]
    Console.WriteLine("genhide:" + g1.ToString() + ":" + Ext35.ExtGets.ToString())

    // Item 4: concrete source interface ISubItem35 : IClrGenericObj35[Item35] emits against IClrGenericObj35<Item35>.
    let impl = SubItemImpl35()
    let si ISubItem35 = impl
    let before = si[^1]
    si[^1] = Item35(99)
    let after = si[^1]
    Console.WriteLine("clremit:" + before.Code.ToString() + ":" + after.Code.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R35 symbolic owners & compound params test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"compound:15:True", "genhide:901:1", "clremit:42:99"}, NonEmptyLines(output))

            // Items 2a & 3: distinct constructed CLR instantiations IClrIdx35[A35] vs IClrIdx35[B35] must NOT
            // falsely hide or collapse by erased metadata (must report GS0160 on Index and ordinary reads/writes).
            let diagCases = [](Tag string, Body string){
                ("hide-user-idx-read", "let _ = bothHide[^1]"),
                ("hide-user-idx-write", "bothHide[^1] = 1"),
                ("dedup-idx-read", "let _ = bothDedup[^1]"),
                ("dedup-idx-write", "bothDedup[^1] = 1"),
                ("dedup-obj-read", "let _ = bothDedup[\"k\"]"),
                ("dedup-obj-write", "bothDedup[\"k\"] = 1")
            }
            for c in diagCases {
                let diagSrc = `package App6388R35Diag
import System
import ExtR35Owners

class A35 { }
class B35 { }

interface IUserA35 : IClrIdx35[A35] {
    prop this[idx Index] int32 { get; set; }
}
interface IBothHide35 : IUserA35, IClrIdx35[B35] { }
interface IBothDedup35 : IClrIdx35[A35], IClrIdx35[B35] { }

func Probe(bothHide IBothHide35, bothDedup IBothDedup35) {
    ` + c.Body + `
}
`
                let diagDll = Path.Combine(dir, "diag_" + c.Tag + ".dll")
                let diagLog = Compile(
                    dir,
                    "diag_" + c.Tag + ".gs",
                    diagSrc,
                    diagDll,
                    "/target:library",
                    "/reference:" + libPath
                )
                Assert.False(File.Exists(diagDll), "Case " + c.Tag + " must fail with GS0160:\n" + diagLog)
                Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R36_SymbolicInTieBreak_ConcreteSliceShape_SoleParams_StructCompound_AndTransitiveHiding_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r36-polish")
        try {
            const fixtureSrc = `#nullable enable
using System;

namespace ExtR36Polish;

public interface IInIdx36<T>
{
    int this[in Index idx] { get; set; }
}

public interface IClrSlice36
{
    int Slice(int start, int length);
}

public class SoleParamsIdx36
{
    public int Val = 30;
    public Index[]? LastGetKeys;
    public bool SameKeysOnSet;
    public int this[params Index[] keys]
    {
        get { LastGetKeys = keys; return Val + keys.Length; }
        set { SameKeysOnSet = object.ReferenceEquals(LastGetKeys, keys); Val = value; }
    }
}

public struct MutStructMultiArg36
{
    public int Val;
    public int this[int i, int bias = 0]
    {
        get => Val + i + bias;
        set => Val = value;
    }
}

public class ClrTransBase36<T>
{
    public int this[Index idx, T? extra = default]
    {
        get => -555;
        set { }
    }
}

public class ClrTransMid36<T> : ClrTransBase36<T> { }
public class ClrTransTop36<T> : ClrTransMid36<T> { }

public static class Ext36
{
    public static int ExtGets;
    extension<T>(T self)
    {
        public int this[Index idx]
        {
            get { ExtGets++; return 901; }
            set { }
        }
        public int this[Range r]
        {
            get { ExtGets++; return -200; }
        }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR36Polish", fixtureSrc, nullable: true)
            const okSrc = `package App6388R36Ok
import System
import ExtR36Polish

interface ISplitSrcLenClrSlice36 : IClrSlice36 {
    prop Length int32 { get; }
}

class SplitSliceImpl36 : ISplitSrcLenClrSlice36 {
    public prop Length int32 { get { return 5 } }
    public func Slice(start int32, length int32) int32 -> start * 100 + length
}

class Local36 { }

class SrcOverTrans36 : ClrTransTop36[Local36] {
    public prop this[idx Index, extra Local36] int32 {
        get { return 777 }
        set { }
    }
}

open class GenHideBase36[T] {
    public prop this[idx Index, tag int32 = 0] int32 {
        get { return -222 }
        set { }
    }
}

class GenHideDerived36[T] : GenHideBase36[T] {
    public prop this[idx Index, tag int32] int32 {
        get { return 333 }
        set { }
    }
}

func ReadSoleParams[T SoleParamsIdx36](x T) int32 -> x[^1]
func WriteSoleParams[T SoleParamsIdx36](x T, v int32) {
    x[^1] = v
}
func CompoundSoleParams[T SoleParamsIdx36](x T) {
    x[^1] += 4
}

func Main() {
    // Item 2: concrete source interface with source Length + CLR Slice beats extension on x[1..3] and x[r].
    let spImpl = SplitSliceImpl36()
    let sp ISplitSrcLenClrSlice36 = spImpl
    let r = 1..3
    Console.WriteLine("slice:" + sp[1..3].ToString() + ":" + sp[r].ToString())

    // Item 3: sole params Index[] indexer beats extension on concrete & constrained read, write, and compound.
    let p = SoleParamsIdx36()
    let p1 = p[^1]
    p[^1] = 40
    p[^1] += 5
    let sameConcrete = p.SameKeysOnSet
    let p2 = ReadSoleParams(p)
    WriteSoleParams(p, 50)
    CompoundSoleParams(p)
    let sameConstrained = p.SameKeysOnSet
    Console.WriteLine("soleparams:" + p1.ToString() + ":" + p2.ToString() + ":" + p.Val.ToString() + ":" + sameConcrete.ToString() + ":" + sameConstrained.ToString())

    // Item 4: mutable CLR struct with multi-arg optional indexer mutates in place on s[0] += 7.
    var ms = default(MutStructMultiArg36)
    ms.Val = 10
    ms[0] += 7
    Console.WriteLine("mutstruct:" + ms.Val.ToString())

    // Item 5 & 6: constructed GenHideDerived36[int32] hides base, and SrcOverTrans36 hides transitive ClrTransBase36[Local36].
    let gd = GenHideDerived36[int32]()
    let td = SrcOverTrans36()
    Console.WriteLine("hides:" + gd[^1].ToString() + ":" + td[^1].ToString() + ":" + Ext36.ExtGets.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R36 polish test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{"slice:102:102", "soleparams:31:47:55:True:True", "mutstruct:17", "hides:901:901:2"},
                NonEmptyLines(output)
            )

            // Item 1: IUserA : IInIdx36[A] declaring by-value this[Index] + IBoth : IUserA, IInIdx36[B]
            // must NOT let omitted-in tie-break pick IUserA over unrelated IInIdx36[B] (must report GS0160).
            let diagCases = [](Tag string, Body string){
                ("in-tie-read", "let _ = both[^1]"),
                ("in-tie-write", "both[^1] = 1")
            }
            for c in diagCases {
                let diagSrc = `package App6388R36Diag
import System
import ExtR36Polish

class A36 { }
class B36 { }

interface IUserA36 : IInIdx36[A36] {
    prop this[idx Index] int32 { get; set; }
}
interface IBothIn36 : IUserA36, IInIdx36[B36] { }

func Probe(both IBothIn36) {
    ` + c.Body + `
}
`
                let diagDll = Path.Combine(dir, "diag_" + c.Tag + ".dll")
                let diagLog = Compile(
                    dir,
                    "diag_" + c.Tag + ".gs",
                    diagSrc,
                    diagDll,
                    "/target:library",
                    "/reference:" + libPath
                )
                Assert.False(File.Exists(diagDll), "Case " + c.Tag + " must fail with GS0160:\n" + diagLog)
                Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
                Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
            }
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R37_AllNinePolishFixes_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r37-nine-fixes")
        try {
            const fixtureSrc = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtR37Nine;

public interface ICounted37<T>
{
    int Length { get; }
    T this[int i] { get; set; }
    T Slice(int start, int length);
}

public interface IParamsA37
{
    int this[params object[] keys] { get; }
}

public interface IParamsB37
{
    int this[params object[] keys] { get; }
}

public interface IParamsBoth37 : IParamsA37, IParamsB37 { }

public class GenericParamsBag37<T>
{
    public string LastRestType = "";
    public int this[int i, params T[] rest]
    {
        get { LastRestType = rest.GetType().FullName ?? ""; return i + rest.Length; }
    }
}

public class NormalOverParams37
{
    public int this[params int[] keys] => keys.Length * 10 + (keys.Length > 0 ? keys[0] : 0);
}

public class SetOnlyTie37
{
    public int LastTag = -1;
    public int this[int i, int tag = 7] { set => LastTag = i * 100 + tag; }
    public int this[int i, params int[] rest] { set => LastTag = -999; }
}

public class ObjBeatsSlice37
{
    public int Length => 5;
    public int Slice(int start, int length) => -333;
    public int this[object key] => 88;
}

public interface IKey37 { }

public class ElemConvVsObj37
{
    public int this[object key] => -444;
    public int this[params IKey37[] keys] => 77 + keys.Length;
}

public class UserConvElem37
{
    public int this[params IKey37[] keys] => 66 + keys.Length;
}

public static class Ext37
{
    extension<T>(List<T>)
    {
        public static string PickDef(int seed, Func<int, string?> f) => "str:" + (f(seed) ?? "null");
        public static string PickDef(long seed, Func<int, int> f) => "int:" + f(1).ToString();
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR37Nine", fixtureSrc, nullable: true)
            const okSrc = `package App6388R37Ok
import System
import System.Collections.Generic
import ExtR37Nine

class Item37 {
    public var Code int32
    public init(code int32) { Code = code }
}

interface ISubCounted37 : ICounted37[Item37] { }

class SubCountedImpl37 : ISubCounted37 {
    public var Data []Item37 = []Item37{ Item37(10), Item37(20), Item37(30) }
    public prop Length int32 { get { return Data.Length } }
    public prop this[i int32] Item37 {
        get { return Data[i] }
        set { Data[i] = value }
    }
    public func Slice(start int32, length int32) Item37 -> Item37(start * 100 + length)
}

class KeyToArr37 {
    shared {
        public func operator implicit(k KeyToArr37) []int32 -> []int32{ 4, 5 }
    }
}

class SrcKey37 : IKey37 { }

class WrapperToKey37 {
    shared {
        public func operator implicit(w WrapperToKey37) IKey37 -> SrcKey37()
    }
}

func ConstrainedObjBeatsSlice[T ObjBeatsSlice37](x T) int32 {
    let r = 1..3
    return x[1..3] + x[r]
}

func Main() {
    // Item 1: ISubCounted37 : ICounted37[Item37] emits count getter/setter/slice against ICounted37<Item37> (ILVerify!).
    let cImpl = SubCountedImpl37()
    let ci ISubCounted37 = cImpl
    let c1 = ci[^1]
    ci[^1] = Item37(99)
    let c2 = ci[^1]
    let cr = ci[1..3]
    Console.WriteLine("counted:" + c1.Code.ToString() + ":" + c2.Code.ToString() + ":" + cr.Code.ToString())

    // Item 3: GenericParamsBag37[Item37] with omitted params allocates Item37[] (NOT object[]).
    let bag = GenericParamsBag37[Item37]()
    let _ = bag[0]
    Console.WriteLine("bag:" + bag.LastRestType.Contains("Item37").ToString())

    // Item 4: KeyToArr37 with implicit operator []int32 binds this[params int[]] in normal form (length 2, first 4 -> 24).
    let np = NormalOverParams37()
    Console.WriteLine("normalconv:" + np[KeyToArr37()].ToString())

    // Item 5: multi-statement block lambda with tail default does not commit bogus object return in PickDef.
    let pick = List[int32].PickDef(1, (x) -> {
        let ignored = x
        default
    })
    Console.WriteLine("pickdef:" + pick)

    // Item 6: set-only this[int, int = 7] beats omitted-params this[int, params int[]] on x[1] = 7.
    let so = SetOnlyTie37()
    so[1] = 7
    Console.WriteLine("setonly:" + so.LastTag.ToString())

    // Item 7: native this[object] beats Length+Slice on both concrete and constrained x[1..3] and x[r].
    let os = ObjBeatsSlice37()
    let rr = 1..3
    Console.WriteLine("objslice:" + os[1..3].ToString() + ":" + os[rr].ToString() + ":" + ConstrainedObjBeatsSlice(os).ToString())

    // Item 8 & 9: user-defined implicit conversion to params element, and this[params IKey37[]] beats this[object] for SrcKey37.
    let evo = ElemConvVsObj37()
    let uce = UserConvElem37()
    Console.WriteLine("paramsrank:" + evo[SrcKey37()].ToString() + ":" + uce[WrapperToKey37()].ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R37 all-nine-fixes test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "counted:30:99:102",
                    "bag:True",
                    "normalconv:24",
                    "pickdef:str:null",
                    "setonly:107",
                    "objslice:88:88:176",
                    "paramsrank:78:67"
                },
                NonEmptyLines(output)
            )

            // Item 2: indexing IParamsBoth37 with 2 source-defined keys reports GS0160 without crashing (no IndexOutOfRangeException / GS9998).
            const diagSrc = `package App6388R37Diag
import ExtR37Nine

class Key37 { }

func Probe(both IParamsBoth37) {
    let _ = both[Key37(), Key37()]
}
`
            let diagDll = Path.Combine(dir, "diag_params_both.dll")
            let diagLog = Compile(
                dir,
                "diag_params_both.gs",
                diagSrc,
                diagDll,
                "/target:library",
                "/reference:" + libPath
            )
            Assert.False(File.Exists(diagDll), "IParamsBoth37 2-key lookup must fail with GS0160:\n" + diagLog)
            Assert.Contains("GS0160", diagLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", diagLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R38: constrained `SetOnlyTie37` prefers non-expanded `this[int, int = 7]` over
    /// expanded `this[int, params int[]]`; bare `default`/`nil` on `this[params int[]?]` passes `null`
    /// in normal form instead of packing `[0]`; and two expanded `params` indexers prefer more fixed
    /// parameters (`this[object, params object[]]` over `this[params object[]]`) per C# §12.6.4.3.
    @Fact
    func Issue6388_R38_ConstrainedParamsTie_DefaultParamsNull_AndExpandedFixedTieBreak_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r38")
        try {
            const csharpSource = `#nullable enable
using System;
namespace ExtR38Polish
{
    public class SetOnlyTie38
    {
        public int LastTag = -1;
        public int this[int i, int tag = 7] { set => LastTag = tag + i * 100; }
        public int this[int i, params int[] rest] { set => LastTag = -999; }
    }

    public class ParamsDefault38
    {
        public string this[params int[]? xs] => xs == null ? "null" : "len:" + xs.Length + ":" + (xs.Length > 0 ? xs[0] : -1);
    }

    public class ExpandedFixedTie38
    {
        public string this[params object[] rest] => "all_params:" + rest.Length;
        public string this[object first, params object[] rest] => "fixed_plus_params:" + rest.Length;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR38Polish", csharpSource, nullable: true)
            const okSrc = `package App6388R38
import System
import ExtR38Polish

class SrcObj38 { }

func WriteConstrained[T SetOnlyTie38](x T) {
    x[1] = 7
}

func Main() {
    // Item 1 (PRRT_kwDOCzQNb87Cm5a6): constrained write picks non-expanded this[int, int = 7] (107), not this[int, params int[]] (-999).
    let so = SetOnlyTie38()
    WriteConstrained(so)
    Console.WriteLine("constrained_setonly:" + so.LastTag.ToString())

    // Item 2 (6ee3a8fe #1): bare default and nil on this[params int[]?] pass null in normal form, not [0]; 2 defaults still pack [0, 0].
    let pd = ParamsDefault38()
    Console.WriteLine("params_default:" + pd[default] + ":" + pd[nil] + ":" + pd[default, default])

    // Item 3 (6ee3a8fe #2): between two expanded params indexers, more fixed parameters wins (this[object, params object[]]).
    let eft = ExpandedFixedTie38()
    Console.WriteLine("expanded_fixed:" + eft[SrcObj38(), SrcObj38()])
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R38 polish test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal(
                []string{
                    "constrained_setonly:107",
                    "params_default:null:null:len:2:0",
                    "expanded_fixed:fixed_plus_params:1"
                },
                NonEmptyLines(output)
            )
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R39: exact/counted single-arg expanded `params` indexers prefer longer parameter
    /// lists (matching `MemberLookup.IsBetterSymbolicIndexerCandidate`), `BindClrIndexerArguments`
    /// packs bare `nil` into a 1-element array when the `params` array carrier is non-null while
    /// keeping `default` as `null` on nullable carriers, and normal-over-expanded tie-breaking in
    /// `OverloadResolver` never resolves incomparable conversion vectors (`GS0160`).
    @Fact
    func Issue6388_R39_ExpandedIndexArity_NonNullParamsNilPacking_AndIncomparableParamsAmbiguity_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r39")
        try {
            const csharpSource = `#nullable enable
using System;
namespace ExtR39Polish
{
    public class ExpandedIndexTie39
    {
        public string this[Index i, params int[] rest] => "short:" + i.Value;
        public string this[Index i, int tag = 7, params int[] rest] => "long:" + i.Value + ":" + tag;
    }

    public class CountedExpandedTie39
    {
        public int Length => 5;
        public string this[int i, params int[] rest] => "cshort:" + i;
        public string this[int i, int tag = 9, params int[] rest] => "clong:" + i + ":" + tag;
    }

    public class NonNullParamsCarrier39
    {
        public string this[params string?[] xs] => xs == null
            ? "null"
            : "len:" + xs.Length + ":" + (xs.Length > 0 ? (xs[0] ?? "elem_null") : "empty");
    }

    public class NullableParamsCarrier39
    {
        public string this[params int[]? xs] => xs == null ? "null" : "len:" + xs.Length;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR39Polish", csharpSource, nullable: true)

            // Item 3 (C# §12.6.4.3, verified against .NET 11 csc): between expanded `this[Index/int, params int[]]`
            // (0 omitted defaults) and `this[Index/int, int = 7/9, params int[]]` (1 omitted default), 0-default wins
            // consistently across exact `Index`, counted `^1`, and ordinary constrained `x[1]`.
            const idxSrc = `package App6388R39Idx
import System
import ExtR39Polish

func ReadClr[T ExpandedIndexTie39](x T) string -> x[^1]
func ReadCounted[T CountedExpandedTie39](x T) string -> x[^1]
func ReadCountedOrd[T CountedExpandedTie39](x T) string -> x[1]

func Main() {
    let idx = ExpandedIndexTie39()
    let cnt = CountedExpandedTie39()
    Console.WriteLine("clr_idx:" + idx[^1] + ":" + ReadClr(idx))
    Console.WriteLine("cnt_idx:" + cnt[^1] + ":" + ReadCounted(cnt) + ":" + ReadCountedOrd(cnt))
}
`
            let idxExe = Path.Combine(dir, "idx.dll")
            let idxLog = Compile(dir, "idx.gs", idxSrc, idxExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(idxExe), "R39 idx test must compile:\n" + idxLog)
            Assert.DoesNotContain("GS9998", idxLog, StringComparison.Ordinal)
            IlVerifier.Verify(idxExe, []string{libPath})
            let (idxExit, idxOutput) = RunDotnet(idxExe)
            Assert.Equal(0, idxExit)
            Assert.Equal(
                []string{"clr_idx:short:1:short:1", "cnt_idx:cshort:4:cshort:4:cshort:1"},
                NonEmptyLines(idxOutput)
            )

            // Item 4 (6ee3a8fe #1): bare nil on non-null params string?[] packs [nil]; default/nil on params int[]? passes null.
            const nilSrc = `package App6388R39Nil
import System
import ExtR39Polish

func Main() {
    let nn = NonNullParamsCarrier39()
    let nc = NullableParamsCarrier39()
    Console.WriteLine("params_nil:" + nn[nil] + ":" + nc[default] + ":" + nc[nil])
}
`
            let nilExe = Path.Combine(dir, "nil.dll")
            let nilLog = Compile(dir, "nil.gs", nilSrc, nilExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(nilExe), "R39 nil test must compile:\n" + nilLog)
            Assert.DoesNotContain("GS9998", nilLog, StringComparison.Ordinal)
            IlVerifier.Verify(nilExe, []string{libPath})
            let (nilExit, nilOutput) = RunDotnet(nilExe)
            Assert.Equal(0, nilExit)
            Assert.Equal([]string{"params_nil:len:1:elem_null:null:null"}, NonEmptyLines(nilOutput))

            // Item 5 (6ee3a8fe #2): incomparable conversion vectors must report GS0160, never tie-break via normal-over-expanded.
            const diagSrc = `package App6388R39Diag
func F(a string, rest ...object) int32 -> 1
func F(a object, rest ...string) int32 -> 2
func G(a string, rest ...object) int32 -> 1
func G(a object, xs []string) int32 -> 2

func Main() {
    let _ = F("hi", []string{"a"})
    let _ = G("hi", []string{"a"})
}
`
            let diagExe = Path.Combine(dir, "diag.dll")
            let diagLog = Compile(dir, "diag.gs", diagSrc, diagExe, "/target:exe")
            Assert.False(File.Exists(diagExe), "Incomparable conversion vectors must be ambiguous:\n" + diagLog)
            Assert.Equal([]string{"GS0160", "GS0160"}, ErrorIds(diagLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R40: bare `default` on non-null `params int[]` stays normal form (`null`) while
    /// bare `nil` on non-null `params string?[]` packs `[nil]`; `AreUserCandidateConversionsTied`
    /// requires equivalent target types (`F(IA)` vs `F(...IB)` -> `GS0160`) and gates Phase 2c
    /// default-count tie-breaking (`F(string, object, int = 0)` vs `F(object, ...string)` -> `GS0160`);
    /// constrained source-interface indexers support `??=` with live mutable-struct storage; and
    /// CLR indexers with `private set` are rejected on `??=`.
    @Fact
    func Issue6388_R40_BareDefaultParams_UnrelatedTargetAndDefaultAmbiguity_ConstrainedSourceNca_AndPrivateClrSetter_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r40")
        try {
            const csharpSource = `#nullable enable
using System;
namespace ExtR40Polish
{
    public class NonNullIntParams40
    {
        public string this[params int[] xs] => xs == null ? "null" : "len:" + xs.Length + ":" + (xs.Length > 0 ? xs[0] : -1);
    }

    public class NonNullNullableElemParams40
    {
        public string this[params string?[] xs] => xs == null ? "null" : "len:" + xs.Length + ":" + (xs.Length > 0 ? (xs[0] ?? "elem_null") : "empty");
    }

    public class PrivSetIndex40
    {
        private string? _val;
        public string? this[Index i] { get => _val; private set => _val = value; }
        public string? this[int i] { get => _val; private set => _val = value; }
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR40Polish", csharpSource, nullable: true)

            // Items 1 & 4: p[default] on non-null params int[] passes null; nn[nil] on params string?[] packs [nil];
            // constrained source interface indexer ??= works on both class and mutable struct (preserving getter & setter mutations).
            const okSrc = `package App6388R40Ok
import System
import ExtR40Polish

interface IBox40 {
    prop this[i int32] string? { get; set }
}

class ClsBox40 : IBox40 {
    public var Val string?
    public var GetHits int32
    public var SetHits int32
    public prop this[i int32] string? {
        get {
            GetHits += 1
            return Val
        }
        set {
            SetHits += 1
            Val = value
        }
    }
}

struct MutStructBox40 : IBox40 {
    public var Val string?
    public var GetHits int32
    public var SetHits int32
    public prop this[i int32] string? {
        get {
            GetHits += 1
            return Val
        }
        set {
            SetHits += 1
            Val = value
        }
    }
}

func FillExpr[T IBox40](ref x T, v string) string? -> x[0] ??= v
func FillStmt[T IBox40](ref x T, v string) {
    x[0] ??= v
}

func Main() {
    let pi = NonNullIntParams40()
    let ps = NonNullNullableElemParams40()
    Console.WriteLine("params:" + pi[default] + ":" + ps[nil])

    var c = ClsBox40()
    let c1 = FillExpr(ref c, "cls")
    FillStmt(ref c, "ignored")
    Console.WriteLine("cls:" + (c1 ?? "nil") + ":" + (c.Val ?? "nil") + ":" + c.GetHits.ToString() + ":" + c.SetHits.ToString())

    var s = default(MutStructBox40)
    let s1 = FillExpr(ref s, "str")
    FillStmt(ref s, "ignored")
    Console.WriteLine("struct:" + (s1 ?? "nil") + ":" + (s.Val ?? "nil") + ":" + s.GetHits.ToString() + ":" + s.SetHits.ToString())
}
`
            let okExe = Path.Combine(dir, "ok.dll")
            let okLog = Compile(dir, "ok.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R40 ok test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (okExit, okOutput) = RunDotnet(okExe)
            Assert.Equal(0, okExit)
            Assert.Equal(
                []string{"params:null:len:1:elem_null", "cls:cls:cls:2:1", "struct:str:str:2:1"},
                NonEmptyLines(okOutput)
            )

            // Items 2 & 3: unrelated interface targets & incomparable default-count vectors stay ambiguous (GS0160).
            const ambigSrc = `package App6388R40Ambig
interface IA40 { }
interface IB40 { }
class Both40 : IA40, IB40 { }

func PickIface(x IA40) int32 -> 1
func PickIface(xs ...IB40) int32 -> 2

func PickDef(a string, b object, c int32 = 0) int32 -> 1
func PickDef(a object, rest ...string) int32 -> 2

func Main() {
    let _ = PickIface(Both40())
    let _ = PickDef("a", "b")
}
`
            let ambigExe = Path.Combine(dir, "ambig.dll")
            let ambigLog = Compile(dir, "ambig.gs", ambigSrc, ambigExe, "/target:exe")
            Assert.False(File.Exists(ambigExe), "Unrelated/incomparable overloads must be ambiguous:\n" + ambigLog)
            Assert.Equal([]string{"GS0160", "GS0160"}, ErrorIds(ambigLog))

            // Item 5: constrained and concrete CLR indexers with `private set` are rejected on `??=`.
            const privSrc = `package App6388R40Priv
import System
import ExtR40Polish

func WriteConstrainedIdx[T PrivSetIndex40](x T) {
    x[^1] ??= "v"
}

func Main() {
    let p = PrivSetIndex40()
    p[^1] ??= "v"
    WriteConstrainedIdx(p)
}
`
            let privExe = Path.Combine(dir, "priv.dll")
            let privLog = Compile(dir, "priv.gs", privSrc, privExe, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(privExe), "CLR indexer with private set must reject ??=:\n" + privLog)
            Assert.DoesNotContain("GS9998", privLog, StringComparison.Ordinal)
            let privErrors = ErrorIds(privLog)
            Assert.True(privErrors.Length == 2, "Expected 2 cannot-assign errors:\n" + privLog)
            Assert.All(privErrors, (id string) -> Assert.Equal("GS0127", id))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R41: Phase 2d non-generic-over-generic tie-break in `OverloadResolver.Candidates`
    /// only fires when per-argument conversions and parameter types tie, keeping incomparable
    /// `F(string, object, int32 = 0)` vs `F[T](object, ...T)` calls ambiguous (`GS0160`).
    @Fact
    func Issue6388_R41_IncomparableNonGenericTieBreak_ReportsGS0160() {
        let dir = CreateWorkDir("issue6388-r41")
        try {
            const diagSrc = `package App6388R41
func F(a string, b object, c int32 = 0) int32 -> 1
func F[T](a object, rest ...T) int32 -> 2

func Main() {
    let _ = F("a", "b")
}
`
            let diagExe = Path.Combine(dir, "diag.dll")
            let diagLog = Compile(dir, "diag.gs", diagSrc, diagExe, "/target:exe")
            Assert.False(
                File.Exists(diagExe),
                "Incomparable non-generic vs generic call must be ambiguous:\n" + diagLog
            )
            Assert.Equal([]string{"GS0160"}, ErrorIds(diagLog))

            // R43 (C# §12.6.4.3, verified against .NET 11 csc): non-generic beats generic before expanded-length
            // (`M2(...object)` beats `M2[T](T, ...object)` and `M3(...object)` beats `M3[T](T)`), while two
            // expanded overloads that both omit optional defaults (`M5`) remain ambiguous (`GS0160`, csc `CS0121`).
            const okSrc = `package App6388R43Ok
import System

func M2(rest ...object) string -> "M2_nongeneric"
func M2[T](first T, rest ...object) string -> "M2_generic"

func M3(rest ...object) string -> "M3_nongeneric"
func M3[T](first T) string -> "M3_generic"

func M7(v int32, align int32 = 0, fmt string? = nil) string -> "M7_nongen_2def"
func M7[T](v T) string -> "M7_gen_0def"

func M8(a int32, b int32 = 7) string -> "M8_nongen_normal_1def"
func M8[T](a T, rest ...int32) string -> "M8_gen_exp_0def"

func M7f(a int32, rest ...int32) string -> "M7f_nongen_exp_0def"
func M7f[T](a T, b int32 = 0) string -> "M7f_gen_normal_1def"

func Main() {
    Console.WriteLine(
        M2(cast[object](1), cast[object](2)) +
            ":" +
            M3(cast[object](1)) +
            ":" +
            M7(1) +
            ":" +
            M8(1) +
            ":" +
            M7f(1)
    )
}
`
            let okExe = Path.Combine(dir, "ok43.dll")
            let okLog = Compile(dir, "ok43.gs", okSrc, okExe, "/target:exe")
            Assert.True(File.Exists(okExe), "R43 non-generic-first tie-break must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe)
            let (okExit, okOut) = RunDotnet(okExe)
            Assert.Equal(0, okExit)
            Assert.Equal(
                []string{"M2_nongeneric:M3_nongeneric:M7_gen_0def:M8_nongen_normal_1def:M7f_gen_normal_1def"},
                NonEmptyLines(okOut)
            )

            const m5Src = `package App6388R43M5
func M5(i int32, a int32 = 1, rest ...int32) int32 -> 1
func M5(i int32, a int32 = 1, b int32 = 2, rest ...int32) int32 -> 2
func Main() { let _ = M5(1) }
`
            let m5Exe = Path.Combine(dir, "m5.dll")
            let m5Log = Compile(dir, "m5.gs", m5Src, m5Exe, "/target:exe")
            Assert.False(File.Exists(m5Exe), "Two defaulted expanded overloads must be ambiguous:\n" + m5Log)
            Assert.Equal([]string{"GS0160"}, ErrorIds(m5Log))

            // R55: non-transitive tie-break cycle {A > B > C > A} plus incomparable 4th overload D
            // must remain ambiguous (GS0160) and never promote D (C# §12.6.4.1 Condorcet winner).
            const cyc1Src = `package App6388R55Cyc1
func F(a string, b object, c object, rest ...int32) int32 -> 1
func F[T](a string, b object, c T) int32 -> 2
func F(a string, b object, c object, d int32 = 0) int32 -> 3
func F(a object, b string, c object) int32 -> 4
func Main() { let _ = F("a", "b", cast[object](0)) }
`
            let cyc1Exe = Path.Combine(dir, "cyc1.dll")
            let cyc1Log = Compile(dir, "cyc1.gs", cyc1Src, cyc1Exe, "/target:exe")
            Assert.False(
                File.Exists(cyc1Exe),
                "Cyclic tied group + incomparable D (3-arg) must report GS0160:\n" + cyc1Log
            )
            Assert.Equal([]string{"GS0160"}, ErrorIds(cyc1Log))

            const cyc2Src = `package App6388R55Cyc2
func F[T](a T, b object, rest ...int32) int32 -> 1
func F(a string, b object, z int32 = 0, rest ...int32) int32 -> 2
func F[T](a T, b object, z int32 = 0) int32 -> 3
func F(a object, b string) int32 -> 4
func Main() { let _ = F("a", "b") }
`
            let cyc2Exe = Path.Combine(dir, "cyc2.dll")
            let cyc2Log = Compile(dir, "cyc2.gs", cyc2Src, cyc2Exe, "/target:exe")
            Assert.False(
                File.Exists(cyc2Exe),
                "Cyclic tied group + incomparable D (2-arg) must report GS0160:\n" + cyc2Log
            )
            Assert.Equal([]string{"GS0160"}, ErrorIds(cyc2Log))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    /// Issue #6388 R57 (PRRT_kwDOCzQNb87C_NlI): constrained generic receiver with a source indexer
    /// interface supports `x[{ ... }] ??= v` (unwrapping synthetic capture wrappers even when
    /// `indexSyntax` is a `BlockExpressionSyntax`), while genuine user block expressions
    /// `{ x[0] } ??= v` remain rejected with `GS0299`.
    @Fact
    func Issue6388_R57_ConstrainedSourceIndexer_BlockIndexNullCoalescingAssignment_ExecutesAndVerifies() {
        let dir = CreateWorkDir("issue6388-r57-nc")
        try {
            const okSrc = `package App6388R57Ok
import System

interface ISrcIdx57 {
    prop this[i int32] string? { get; set; }
}

struct MutBox57 : ISrcIdx57 {
    var Slot string?
    var Gets int32
    var Sets int32
    prop this[i int32] string? {
        get {
            Gets++
            return Slot
        }
        set {
            Sets++
            Slot = value
        }
    }
}

class Counter57 {
    shared {
        var IndexEvals int32 = 0
        func NextIdx() int32 {
            IndexEvals++
            return 0
        }
    }
}

func Fill[T ISrcIdx57](ref x T, v string) string {
    return x[{
        let k = Counter57.NextIdx()
        k
    }] ??= v
}

func Main() {
    var b = MutBox57{ Slot: nil }
    let r1 = Fill(ref b, "first")
    let r2 = Fill(ref b, "second")
    Console.WriteLine(r1 + ":" + r2 + ":" + (b.Slot ?? "nil") + ":" + Counter57.IndexEvals.ToString() + ":" + b.Gets.ToString() + ":" + b.Sets.ToString())
}
`
            let okExe = Path.Combine(dir, "ok57.dll")
            let okLog = Compile(dir, "ok57.gs", okSrc, okExe, "/target:exe")
            Assert.True(
                File.Exists(okExe),
                "Constrained source indexer with block index in ??= must compile:\n" + okLog
            )
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe)
            let (okExit, okOut) = RunDotnet(okExe)
            Assert.Equal(0, okExit)
            Assert.Equal([]string{"first:first:first:2:2:1"}, NonEmptyLines(okOut))

            const badSrc = `package App6388R57Bad
interface ISrcIdx57Bad {
    prop this[i int32] string? { get; set; }
}
func Bad[T ISrcIdx57Bad](ref x T) {
    { x[0] } ??= "nope"
}
func Main() { }
`
            let badExe = Path.Combine(dir, "bad57.dll")
            let badLog = Compile(dir, "bad57.gs", badSrc, badExe, "/target:exe")
            Assert.False(File.Exists(badExe), "Genuine user block target in ??= must remain rejected:\n" + badLog)
            Assert.Equal([]string{"GS0299"}, ErrorIds(badLog))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R58_ExactSourceIndexSetter_ReturnsAssignedValueAndSupportsCompoundAssignment() {
        let dir = CreateWorkDir("issue6388-r58-exact-idx-setter")
        try {
            const src = `package App6388R58
import System

interface IExactIdx58 {
    prop this[i Index] int32 { get; set; }
}

class ExactBox58 : IExactIdx58 {
    private let items []int32 = []int32{10, 20, 30}
    public prop this[i Index] int32 {
        get {
            let slot = if i.IsFromEnd { this.items.Length - i.Value } else { i.Value }
            return this.items[slot]
        }
        set {
            let slot = if i.IsFromEnd { this.items.Length - i.Value } else { i.Value }
            this.items[slot] = value
        }
    }
}

class Trace58 {
    public var Log string = ""
    private let box ExactBox58 = ExactBox58()
    public func GetBox() ExactBox58 {
        this.Log = this.Log + "R"
        return this.box
    }
    public func GetIface() IExactIdx58 {
        this.Log = this.Log + "I"
        return this.box
    }
    public func GetOff(n int32) int32 {
        this.Log = this.Log + "K"
        return n
    }
    public func GetVal(v int32) int32 {
        this.Log = this.Log + "V"
        return v
    }
}

func Main() {
    let t = Trace58()
    let n int32 = (t.GetBox()[^t.GetOff(1)] = t.GetVal(7))
    let m int32 = (t.GetBox()[^t.GetOff(1)] += t.GetVal(5))
    let k int32 = (t.GetIface()[^t.GetOff(2)] = t.GetVal(99))
    let p int32 = (t.GetIface()[^t.GetOff(2)] += t.GetVal(1))
    let final1 = t.GetBox()[^1]
    let final2 = t.GetBox()[^2]
    Console.WriteLine(
        n.ToString() + ":" + m.ToString() + ":" + k.ToString() + ":" + p.ToString() + ":" +
        final1.ToString() + ":" + final2.ToString() + ":" + t.Log
    )
}
`
            let exe = Path.Combine(dir, "app58.dll")
            let log = Compile(dir, "app58.gs", src, exe, "/target:exe")
            Assert.True(File.Exists(exe), "Exact source Index setter assignment expressions must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(exe)
            let (exit, output) = RunDotnet(exe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"7:12:99:100:12:100:RKVRKVIKVIKVRR"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R59_AllowNullParamsIndexer_NilUsesNormalFormAndMultiExpands() {
        let dir = CreateWorkDir("issue6388-r59-allownull-params-idx")
        try {
            let libSrc = `#nullable enable
using System.Diagnostics.CodeAnalysis;

namespace ExtR59AllowNull;

public interface IAllowNullParams59
{
    string this[[AllowNull] params object?[] keys] { get; }
}

public sealed class AllowNullParamsBox59 : IAllowNullParams59
{
    public string this[[AllowNull] params object?[] keys]
        => keys == null ? "null" : $"len:{keys.Length}:{(keys.Length > 0 && keys[0] == null ? "nil0" : "val0")}";
}

public sealed class NonNullParamsBox59
{
    public string this[params object?[] keys]
        => keys == null ? "null" : $"len:{keys.Length}:{(keys.Length > 0 && keys[0] == null ? "nil0" : "val0")}";
}

public sealed class SetOnlyAllowNullParamsBox59
{
    public string Last = "";
    public string this[[AllowNull] params object?[] keys]
    {
        set => Last = (keys == null ? "null" : $"len:{keys.Length}") + "=" + value;
    }
}
`
            let libPath = CompileCSharp(dir, "ExtR59AllowNull", libSrc, nullable: true)
            let gsSrc = `package main
import System
import ExtR59AllowNull

func ReadConstrained[T IAllowNullParams59](x T) string -> x[nil]

func Main() {
    let a = AllowNullParamsBox59()
    let n = NonNullParamsBox59()
    let s = SetOnlyAllowNullParamsBox59()
    let r1 = a[nil]
    let r2 = a[nil, nil]
    let r3 = n[nil]
    let r4 = ReadConstrained(a)
    s[nil] = "v1"
    let s1 = s.Last
    s[nil, nil] = "v2"
    let s2 = s.Last
    Console.WriteLine(r1 + "|" + r2 + "|" + r3 + "|" + r4 + "|" + s1 + "|" + s2)
}
`
            let exe = Path.Combine(dir, "app59.dll")
            let log = Compile(dir, "app59.gs", gsSrc, exe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(exe), "[AllowNull] params indexer test must compile:\n" + log)
            Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
            IlVerifier.Verify(exe, []string{libPath})
            let (exit, output) = RunDotnet(exe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"null|len:2:nil0|len:1:nil0|null|null=v1|len:2=v2"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R62_AllowNullParamsNullableArrayVar_AndOpenUnmanagedGenericStruct_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r62-allownull-unmanaged")
        try {
            let libSrc = `#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

namespace ExtR62;

public static class R62StaticExt
{
    extension(List<int>)
    {
        public static string Apply<U>(U seed, Func<U, int> f, [AllowNull] params string[] tags)
            => f(seed).ToString() + ":" + (tags == null ? "null" : "len=" + tags.Length);
        public static string Apply<U>(U seed, Func<int, int> f, object? tags)
            => "obj:" + f(0);
    }
}

public static class UnmanagedApi62
{
    public static int Tag<U>(U value) where U : unmanaged => value.ToString()?.Length ?? 0;
}
`
            let libPath = CompileCSharp(dir, "ExtR62", libSrc, nullable: true)
            let okSrc = `package main
import System
import System.Collections.Generic
import ExtR62

func CallOpenKvp[T unmanaged](v T) int32 {
    let kvp = KeyValuePair[T, int32](v, 5)
    return UnmanagedApi62.Tag[KeyValuePair[T, int32]](kvp)
}

func CallOpenTuple[T unmanaged](v T) int32 {
    let tup (T, int32) = (v, 5)
    return UnmanagedApi62.Tag[(T, int32)](tup)
}

func CallApply(seed string, tags []?string) string -> List[int32].Apply(seed, (x) -> x.Length, tags)

func Main() {
    let a = CallApply("abcd", nil)
    let b = CallApply("01234567890123456789", []string{"a", "b"})
    let c = CallOpenKvp(7)
    let d = CallOpenTuple(7)
    Console.WriteLine(a + "|" + b + "|" + (c > 0).ToString() + "|" + (d > 0).ToString())
}
`
            let okExe = Path.Combine(dir, "ok62.dll")
            let okLog = Compile(dir, "ok62.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R62 positive test must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"4:null|20:len=2|True|True"}, NonEmptyLines(output))

            let badManagedFieldSrc = `package main
import System.Collections.Generic
import ExtR62

func BadManaged[T unmanaged](v T) int32 {
    let kvp = KeyValuePair[T, string](v, "x")
    return UnmanagedApi62.Tag[KeyValuePair[T, string]](kvp)
}
func Main() { }
`
            let bad1Exe = Path.Combine(dir, "bad62_1.dll")
            let bad1Log = Compile(
                dir,
                "bad62_1.gs",
                badManagedFieldSrc,
                bad1Exe,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(File.Exists(bad1Exe), "KeyValuePair[T, string] must fail unmanaged constraint:\n" + bad1Log)
            Assert.DoesNotContain("GS9998", bad1Log, StringComparison.Ordinal)

            let badStructOnlySrc = `package main
import System.Collections.Generic
import ExtR62

func BadStructOnly[T struct](v T) int32 {
    let kvp = KeyValuePair[T, int32](v, 5)
    return UnmanagedApi62.Tag[KeyValuePair[T, int32]](kvp)
}
func Main() { }
`
            let bad2Exe = Path.Combine(dir, "bad62_2.dll")
            let bad2Log = Compile(dir, "bad62_2.gs", badStructOnlySrc, bad2Exe, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(bad2Exe),
                "KeyValuePair[T struct, int32] must fail unmanaged constraint:\n" + bad2Log
            )
            Assert.DoesNotContain("GS9998", bad2Log, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R63_StructAutoPropertyAndFieldLikeEventBackingFields_EnforceUnmanagedConstraint() {
        let dir = CreateWorkDir("issue6388-r63-struct-prop-event-unmanaged")
        try {
            let libSrc = `#nullable enable
namespace ExtR63;

public static class UnmanagedApi63
{
    public static int Tag<U>(U value) where U : unmanaged => value.ToString()?.Length ?? 0;
}
`
            let libPath = CompileCSharp(dir, "ExtR63", libSrc, nullable: true)

            let okSrc = `package main
import System
import ExtR63

struct GoodAutoProp63[T] {
    public var X T
    public prop Count int32 { get; set; }
}

struct ComputedProp63[T] {
    public var X T
    public prop Text string { get -> "" }
}

struct StaticAutoProp63[T] {
    public var X T
    shared {
        public prop SharedText string? { get; set; }
    }
}

func CallGood[T unmanaged](v T) int32 {
    let a = GoodAutoProp63[T]{ X: v }
    let b = ComputedProp63[T]{ X: v }
    let c = StaticAutoProp63[T]{ X: v }
    return (if UnmanagedApi63.Tag[GoodAutoProp63[T]](a) > 0 { 1 } else { 0 }) +
        (if UnmanagedApi63.Tag[ComputedProp63[T]](b) > 0 { 10 } else { 0 }) +
        (if UnmanagedApi63.Tag[StaticAutoProp63[T]](c) > 0 { 100 } else { 0 })
}

func Main() {
    Console.WriteLine(CallGood(7).ToString())
}
`
            let okExe = Path.Combine(dir, "ok63.dll")
            let okLog = Compile(dir, "ok63.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "R63 positive unmanaged struct cases must compile:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"111"}, NonEmptyLines(output))

            let badAutoPropSrc = `package main
import ExtR63

struct BadAutoProp63[T] {
    public var X T
    public prop Text string? { get; set; }
}

func CallBadProp[T unmanaged](v T) int32 {
    let s = BadAutoProp63[T]{ X: v }
    return UnmanagedApi63.Tag[BadAutoProp63[T]](s)
}
func Main() { }
`
            let badPropExe = Path.Combine(dir, "bad63_prop.dll")
            let badPropLog = Compile(
                dir,
                "bad63_prop.gs",
                badAutoPropSrc,
                badPropExe,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.False(
                File.Exists(badPropExe),
                "Struct with string? auto-property must fail unmanaged constraint:\n" + badPropLog
            )
            Assert.DoesNotContain("GS9998", badPropLog, StringComparison.Ordinal)

            let badEventSrc = `package main
import System
import ExtR63

struct BadEvent63[T] {
    public var X T
    public event Ping Action?
}

func CallBadEvent[T unmanaged](v T) int32 {
    let s = BadEvent63[T]{ X: v }
    return UnmanagedApi63.Tag[BadEvent63[T]](s)
}
func Main() { }
`
            let badEvExe = Path.Combine(dir, "bad63_ev.dll")
            let badEvLog = Compile(dir, "bad63_ev.gs", badEventSrc, badEvExe, "/target:exe", "/reference:" + libPath)
            Assert.False(
                File.Exists(badEvExe),
                "Struct with field-like event must fail unmanaged constraint:\n" + badEvLog
            )
            Assert.DoesNotContain("GS9998", badEvLog, StringComparison.Ordinal)
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    @Fact
    func Issue6388_R65_ExactClrIndexerHiding_ComparesProjectedParameterSymbols_ExecuteAndVerify() {
        let dir = CreateWorkDir("issue6388-r65-projected-exact-hiding")
        try {
            let libSrc = `#nullable enable
using System;

namespace ExtR65;

public interface IBaseIdx65<U>
{
    int this[Index i, U? tag = default] { get; }
}

public interface IDerivedIdx65<T, U> : IBaseIdx65<U>
{
    new int this[Index i, T? tag = default] { get; }
}

public sealed class SameIdxImpl65<T> : IDerivedIdx65<T, T>
{
    int IBaseIdx65<T>.this[Index i, T? tag] => 100 + i.Value;
    public int this[Index i, T? tag = default] => 200 + i.Value;
}

public interface IBaseRng65<U>
{
    int this[Range r, U? tag = default] { get; }
}

public interface IDerivedRng65<T, U> : IBaseRng65<U>
{
    new int this[Range r, T? tag = default] { get; }
}

public sealed class SameRngImpl65<T> : IDerivedRng65<T, T>
{
    int IBaseRng65<T>.this[Range r, T? tag] => 300 + r.Start.Value;
    public int this[Range r, T? tag = default] => 400 + r.Start.Value;
}
`
            let libPath = CompileCSharp(dir, "ExtR65", libSrc, nullable: true)

            let ExpectAmbiguous = func(tag string, src string) {
                let exe = Path.Combine(dir, tag + ".dll")
                let log = Compile(dir, tag + ".gs", src, exe, "/target:exe", "/reference:" + libPath)
                Assert.False(File.Exists(exe), tag + " must report GS0160:\n" + log)
                Assert.Equal([]string{"GS0160"}, ErrorIds(log))
            }

            ExpectAmbiguous("constrained_idx_amb", `package main
import System
import ExtR65
class A65 { }
class B65 { }
func Read[T IDerivedIdx65[A65, B65]](x T) int32 -> x[^1]
func Main() { }
`)
            ExpectAmbiguous("concrete_idx_amb", `package main
import System
import ExtR65
class A65 { }
class B65 { }
func Read(x IDerivedIdx65[A65, B65]) int32 -> x[^1]
func Main() { }
`)
            ExpectAmbiguous("concrete_rng_amb", `package main
import System
import ExtR65
class A65 { }
class B65 { }
func Read(x IDerivedRng65[A65, B65]) int32 -> x[1..2]
func Main() { }
`)

            let okSrc = `package main
import System
import ExtR65

class A65 { }

func ReadConstrained[T IDerivedIdx65[A65, A65]](x T) int32 -> x[^3]
func ReadConcrete(x IDerivedIdx65[A65, A65]) int32 -> x[^4]
func ReadConcreteRange(x IDerivedRng65[A65, A65]) int32 -> x[2..5]

func Main() {
    let idx = SameIdxImpl65[A65]()
    let rng = SameRngImpl65[A65]()
    Console.WriteLine(
        ReadConstrained(idx).ToString() + ":" +
        ReadConcrete(idx).ToString() + ":" +
        ReadConcreteRange(rng).ToString()
    )
}
`
            let okExe = Path.Combine(dir, "ok65.dll")
            let okLog = Compile(dir, "ok65.gs", okSrc, okExe, "/target:exe", "/reference:" + libPath)
            Assert.True(File.Exists(okExe), "Same-type derived exact indexer must hide base cleanly:\n" + okLog)
            Assert.DoesNotContain("GS9998", okLog, StringComparison.Ordinal)
            IlVerifier.Verify(okExe, []string{libPath})
            let (exit, output) = RunDotnet(okExe)
            Assert.Equal(0, exit)
            Assert.Equal([]string{"203:204:402"}, NonEmptyLines(output))
        } finally {
            Directory.Delete(dir, recursive: true)
        }
    }

    shared {
        func DiagnosticCases() IEnumerable[[]object] {
            yield []object{"write-readonly-property", true, `let b = Box()
b.Doubled = 10`, "GS0127"}
            yield []object{"read-writeonly-property", true, `let b = Box()
Console.WriteLine(b.WriteOnly)`, "GS0158"}
            yield []object{"compound-readonly-property", true, `let b = Box()
b.Doubled += 1`, "GS0127"}
            yield []object{"nonnull-extension-property-on-nullable-receiver", true, `var nb Box? = nil
Console.WriteLine(nb.Doubled)`, "GS0158"}
            yield []object{"ref-extension-property-on-readonly-struct", true, `let ro = Point{ X: 1, Y: 2 }
ro.RefX = 9`, "GS0127"}
            yield []object{"write-readonly-indexer", true, `let b = Box()
b["key"] = 5`, "GS0116"}
            yield []object{"read-writeonly-indexer", true, `let b = Box()
Console.WriteLine(b[true])`, "GS0116"}
            yield []object{"unimported-namespace-hides-extension-property", false, `let b = ExtDemo6335.Box()
Console.WriteLine(b.Doubled)`, "GS0158"}
            yield []object{"unimported-namespace-hides-extension-indexer", false, `let b = ExtDemo6335.Box()
Console.WriteLine(b[0])`, "GS0116"}
            yield []object{"generic-constraint-violation-on-extension-property", true, `let xs = List[string]()
Console.WriteLine(xs.MaxOrNew)`, "GS0158"}
            yield []object{"nullable-property-return-enforced", true, `let b = Box()
Console.WriteLine(b.NullableLabel.Length)`, "GS0158"}
            yield []object{"ref-extension-method-on-readonly-let-struct", true, `let ro = Point{ X: 2, Y: 3 }
ro.Bump(5)`, "GS9009"}
            yield []object{"write-only-string-indexer-wins-over-object-on-read", true, `let wb = WriteOnlyOverloadBox()
Console.WriteLine(wb["specific"])`, "GS0116"}
            yield []object{
                "static-generic-constraint-violation-class",
                true,
                `Console.WriteLine(List[int32].ClassOnlyStatic)`,
                "GS0158"
            }
            yield []object{"writeonly-generic-property-constraint-violation", true, `let nums = List[int32]()
nums.ClassWriteOnly = 5`, "GS0158"}
            yield []object{"writeonly-generic-indexer-constraint-violation", true, `let nums = List[int32]()
nums[cast[int64](0)] = 5`, "GS0267"}
            yield []object{"writeonly-ref-long-property-rejects-int32", true, `var i int32 = 1
i.RefLongWriteOnly = 2`, "GS0158"}
            yield []object{"writeonly-ref-long-indexer-rejects-int32", true, `var i int32 = 1
i["tag"] = 2`, "GS0116"}
            yield []object{"ref-returning-ref-receiver-indexer-rejects-readonly-let-compound", true, `let ro = Point{ X: 1, Y: 2 }
ro[cast[byte](0)] += 1`, "GS0127"}
            yield []object{"incompatible-string-into-instance-extension-property", true, `let b = Box()
b.MutableValue = "bad"`, "GS0155"}
            yield []object{
                "incompatible-string-into-static-extension-property",
                true,
                `Box.StaticLong = "bad"`,
                "GS0155"
            }
            yield []object{
                "incompatible-string-into-static-ref-extension-property",
                true,
                `Box.StaticRefCounter = "bad"`,
                "GS0155"
            }
            yield []object{"incompatible-string-into-extension-indexer", true, `let b = Box()
b[0] = "bad"`, "GS0155"}
            yield []object{
                "constructed-generic-getonly-static-property-not-bypassed-by-extension",
                true,
                `GenericHolder[int32].ReadOnlyP = 1`,
                "GS0127"
            }
            yield []object{
                "static-extension-cross-rank-receiver-and-args-ambiguous",
                true,
                `Console.WriteLine(RankDerived.CrossRank(RankDerived(), RankDerived()))`,
                "GS0160"
            }
        }

        private const Preamble string = `package App6335
import System
import System.Collections.Generic
import ExtDemo6335

func Main() {
`

        private const LibrarySource string = `#nullable enable
using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

namespace ExtDemo6335
{

public class Box
{
    public int Value { get; set; }
    public long LongStore { get; set; }
    public object? BoxedLast { get; set; }
    public int[] Items { get; } = new int[16];
    public int RefIndexCalls { get; set; }
    public static string PickOverload(int x) => "ordinary:" + x;
    public static string PickTarget(int x) => "ordinary-int:" + x;
    public static string AmbigTarget(int x) => "ordinary-int:" + x;
    public static string AmbigTarget(long x) => "ordinary-long:" + x;
    public static string AmbigParams(int x, params int[] rest) => "ordinary-int:" + x + ":" + rest.Length;
    public static string AmbigParams(long x, params int[] rest) => "ordinary-long:" + x + ":" + rest.Length;
    public static string MultiBlock(int x, int tag) => "ordinary:" + x + ":" + tag;
}

public static class StringIdxSink
{
    public static string Last = "";
}

public struct Cell<T>
{
    public T Value;
}

public struct InKey
{
    public int Id;
}

public class InKeyBox
{
    public int Stored { get; set; }
    public string LastWrite { get; set; } = "";
}

public class BaseExtTarget { }
public class DerivedExtTarget : BaseExtTarget { }

public class OptIdxBox
{
    public string Log { get; set; } = "";
}

public class GenericHolder<T>
{
    public static int ReadOnlyP => 5;
}

public class Swapped<A, B> : Dictionary<B, A> { }

public class RankBase { }
public class RankDerived : RankBase { }

public class ParamsIdxBox
{
    public string Log { get; set; } = "";
}

public static class ListParamsLog
{
    public static string LastWrite { get; set; } = "";
}

public class InvariantPair<A, B> { }

public interface IUnrelA<T> { }
public interface IUnrelB<T> { }
public class DualImpl : IUnrelA<List<int>>, IUnrelB<int> { }

public class NumericIndexBox
{
    public string Log { get; set; } = "";
}

public class ConstNarrowBox
{
    public string Log { get; set; } = "";
}

public static class StaticRefStore
{
    public static int Counter;
    public static long LongCounter;
    public static long LongProp;
}

public static class PointObserver
{
    public static int LastSum { get; set; }
}

public static class ListStaticStore
{
    public static int Counter { get; set; }
}

public class OwnMemberBox
{
    public string Shadowed => "instance-prop";
    public string this[int i] => "instance-idx";
}

public class WriteOnlyOverloadBox
{
    public string Log { get; set; } = "";
    public int LastValue { get; set; }
}

public class ComparableWidget : IComparable<ComparableWidget>
{
    public int Score { get; set; } = 100;
    public int CompareTo(ComparableWidget? other) => Score.CompareTo(other?.Score ?? 0);
}

public class WriteOnlyMultiIdxBox
{
    public int Last;
    public int this[int r, int c] { set => Last = r + c + value; }
}

public class WriteOnlyPropBox
{
    public int Last;
    public int WriteOnlyProp { set => Last = value; }
    public int PrivateGetProp { private get => Last; set => Last = value; }
}

public interface IWriteOnlyProp
{
    int Value { set; }
}

public class KeywordCollisionBox { }

public class ArrayIdxOverlapBox
{
    public string LastSetter = "";
    public int this[int[] keys]
    {
        get => -1;
        set => LastSetter = "instance:" + value;
    }
}

public class DefaultIdxBox
{
    public int Last;
}

public class OptArgIdxBox
{
    public int Value = 10;
    public string LastLog = "";
}

public class RestrictedSetterIdxBox
{
    public int Value = 10;
}

public class Holder6335<T>
{
    public T Item = default!;
    public static T StaticItem = default!;
    public T[,] Grid = new T[2, 2];
    public T GetGrid(int r, int c) => Grid[r, c];
    public void SetGrid(int r, int c, T v) => Grid[r, c] = v;
}

public static class Helper6335
{
    public static string Convert(int x) => "int:" + x;
    public static int Convert(string s) => s.Length;
}

public struct Point
{
    public int X;
    public int Y;
}

public static class BasicExtensions
{
    extension(Box b)
    {
        public int Doubled => b.Value * 2;
        public int MutableValue
        {
            get => b.Value;
            set => b.Value = value;
        }
        public long LongValue
        {
            get => b.LongStore;
            set => b.LongStore = value;
        }
        public object this[object key]
        {
            get => b.BoxedLast ?? "";
            set => b.BoxedLast = value;
        }
        public static long StaticLong
        {
            get => StaticRefStore.LongProp;
            set => StaticRefStore.LongProp = value;
        }
        public static ref long StaticRefLong => ref StaticRefStore.LongCounter;
        public static string PickOverload<T>(int x) => "ext:" + typeof(T).Name + ":" + x;
        public static string ClassOnly<T>(T x) where T : class => typeof(T).Name;
        public int WriteOnly
        {
            set => b.Value = value;
        }
        public ref int RefFirst => ref b.Items[0];
        public string? NullableLabel => b.Value > 0 ? b.Value.ToString() : null;
        public int Add(int delta) => b.Value + delta;
        public int this[int index]
        {
            get => b.Items[index];
            set => b.Items[index] = value;
        }
        public int this[int row, int col]
        {
            get => b.Items[row * 4 + col];
            set => b.Items[row * 4 + col] = value;
        }
        public int this[string key] => key.Length + b.Value;
        public int this[bool flag]
        {
            set => b.Value = flag ? value : -value;
        }
        public static int DefaultSeed => 42;
        public static int StaticAdder(int a, int c) => a + c;
        public static int Apply(Func<int, int> f) => f(41);
        public static bool TryValue(out int value) { value = 77; return true; }
        public static U MapFromGroup<U>(Func<int, U> f) => f(5);
        [global::Gsharp.Concurrency.Suspending]
        public static global::System.Threading.Tasks.ValueTask<int> FetchSuspended(int seed) =>
            new global::System.Threading.Tasks.ValueTask<int>(seed + 100);
        public static string Pick(int x) => "non-generic";
        public static string Pick<T>(int x) => typeof(T).Name;
        public ref int this[int row, int col, bool byRef] => ref b.Items[row * 4 + col];
        public ref int this[byte slot]
        {
            get
            {
                b.RefIndexCalls++;
                return ref b.Items[slot];
            }
        }
        public string PreferConcrete => "concrete";
        public string MixedTieBreak => "box-non-generic";
    }

    extension<T>(T value)
    {
        public string PreferConcrete => "generic";
        public string MixedTieBreak => "generic";
    }

    extension(object o)
    {
        public string MixedTieBreak { set { } }
    }

    extension(NumericIndexBox nb)
    {
        public string this[long key]
        {
            get => "long:" + key;
            set => nb.Log = "long:" + key + "=" + value;
        }
        public string this[double key]
        {
            set => nb.Log = "double:" + key + "=" + value;
        }
    }

    extension(WriteOnlyOverloadBox wb)
    {
        public int this[object key]
        {
            get => wb.LastValue;
            set { wb.LastValue = value; wb.Log = "object:" + key + "=" + value; }
        }
        public int this[string key]
        {
            set { wb.LastValue = value; wb.Log = "string:" + key + "=" + value; }
        }
    }

    extension(Box? b)
    {
        public int SafeValue => b?.Value ?? -1;
        public int SafeMethod(int fallback) => b?.Value ?? fallback;
    }

    extension(Box)
    {
        public static int TypeOnlySeed => 99;
        public static ref int StaticRefCounter => ref StaticRefStore.Counter;
        public static string PickTarget(long y) => "ext-long:" + y;
        public static string AmbigTarget(string s) => "ext-string:" + s;
        public static string AmbigParams(bool x, int rest) => "ext-bool:" + x + ":" + rest;
        public static string MultiBlock(bool x, string tag) => "ext-bool:" + x + ":" + tag;
    }

    extension(ConstNarrowBox cb)
    {
        public string this[long key]
        {
            get => "long:" + key;
            set => cb.Log = "long:" + key + "=" + value;
        }
        public string this[byte key]
        {
            set => cb.Log = "byte:" + key + "=" + value;
        }
    }

    extension(OwnMemberBox o)
    {
        public string Shadowed => "extension-prop";
        public string this[int i] => "extension-idx";
    }

    extension<T>(List<T> list) where T : notnull
    {
        public bool IsEmpty => list.Count == 0;
        public T FirstOr(T fallback) => list.Count > 0 ? list[0] : fallback;
        public T? FirstOrNull => list.Count > 0 ? list[0] : default;
        public U MapFirst<U>(Func<T, U> f) => f(list[0]);
        public T this[string tag]
        {
            get => list[int.Parse(tag)];
            set => list[int.Parse(tag)] = value;
        }
        public T this[int baseIdx, int offset]
        {
            get => list[baseIdx + offset];
            set => list[baseIdx + offset] = value;
        }
        public static List<T> EmptyList => new List<T>();
        public static U Echo<U>(U value) => value;
        public static int StaticCounter
        {
            get => ListStaticStore.Counter;
            set => ListStaticStore.Counter = value;
        }
        public static string SpecificStatic => "generic-list";
        public static U Head<U>(params U[] values) => values[0];
        public static U EchoNamed<U>(int ignored, U value) => value;
    }

    extension(List<int> intList)
    {
        public static string SpecificStatic => "int-list";
    }

    extension(ref long n)
    {
        public int RefLongWriteOnly { set => n = value; }
        public int this[string tag] { set => n = value; }
    }

    extension<T>(List<T> xs) where T : class
    {
        public static int ClassOnlyStatic => 555;
        public T ClassWriteOnly { set => xs.Add(value); }
        public T this[long tag] { set => xs.Add(value); }
    }

    extension<T>(List<T> xs) where T : class, IComparable<T>, new()
    {
        public T MaxOrNew => xs.Count > 0 ? xs[0] : new T();
    }

    extension<TKey, TVal>(Dictionary<TKey, TVal> map) where TKey : notnull
    {
        public int PairCount => map.Count;
        public TVal? this[TKey key, TVal? fallback] => map.TryGetValue(key, out var v) ? v : fallback;
    }

    extension(ref Point p)
    {
        public int Sum => p.X + p.Y;
        public int RefX
        {
            get => p.X;
            set => p.X = value;
        }
        public int this[int axis]
        {
            get => axis == 0 ? p.X : p.Y;
            set { if (axis == 0) p.X = value; else p.Y = value; }
        }
        public ref int this[byte axis] => ref (axis == 0 ? ref p.X : ref p.Y);
        public void Bump(int dx) { p.X += dx; }
    }

    extension(in Point p)
    {
        public int InManhattan => Math.Abs(p.X) + Math.Abs(p.Y);
        public int InObserve { set => PointObserver.LastSum = p.X + value; }
        public int this[string tag] { set => PointObserver.LastSum = p.X + value; }
    }

    extension(Point p)
    {
        public int Manhattan => Math.Abs(p.X) + Math.Abs(p.Y);
        public int PreferConcrete { set { } }
        public int ByValueObserve { set => PointObserver.LastSum = p.X + value; }
        public int this[double tag]
        {
            get => p.X;
            set => PointObserver.LastSum = p.X + value;
        }
    }

    extension(ref Cell<object> c)
    {
        public int RefObjWriteOnly { set => c.Value = value; }
    }

    extension(ref Cell<string?> c)
    {
        public int ClearNullable { set => c.Value = null; }
        public void ClearCellMethod() { c.Value = null; }
    }

    extension(ref long n)
    {
        public void BumpLong(long d) { n += d; }
    }

    extension(KeywordCollisionBox k)
    {
        public int @return => 1;
        public int return_ => 2;
    }

    extension<T>(GenericHolder<T>)
    {
        public static int ReadOnlyP { get => 1; set { } }
    }

    extension(List<object>)
    {
        public static string ObjOnlyStatic => "obj-only";
        public static string ObjVsGeneric => "from-obj";
    }

    extension<T>(List<T> xs)
    {
        public static string ObjVsGeneric => "from-generic:" + typeof(T).Name;
        public string this[params int[] indices]
        {
            set => ListParamsLog.LastWrite = typeof(T).Name + ":" + string.Join(",", indices) + "=" + value;
        }
        public static string PickParam(T x) => "typed:" + typeof(T).Name;
        public static string PickParam(object x, int tag = 0) => "obj:" + tag;
        public static int ApplyUser(T item, Func<T, int> f) => f(item);
        public static U MapBlock<U>(T item, Func<T, U> f) => f(item);
        public static bool TryMake(T src, out T dst) { dst = src; return true; }
        public static string PickParams<U>(U first, params U[] rest) => typeof(T).Name + ":" + typeof(U).Name + ":" + rest.Length;
    }

    extension(WriteOnlyMultiIdxBox b)
    {
        public int this[int r, int c] => 999;
    }

    extension(WriteOnlyPropBox b)
    {
        public int WriteOnlyProp => 999;
        public int PrivateGetProp => 888;
    }

    extension(IWriteOnlyProp w)
    {
        public int Value => 777;
    }

    extension(ArrayIdxOverlapBox b)
    {
        public int this[params int[] keys]
        {
            get => 10;
            set => b.LastSetter = "ext:" + string.Join(",", keys) + "=" + value;
        }
    }

    extension(DefaultIdxBox b)
    {
        public int this[int i]
        {
            get => b.Last + i;
            set => b.Last = i * 10 + value;
        }
    }

    extension(OptArgIdxBox b)
    {
        public int this[int i, int j = 0]
        {
            get => b.Value;
            set
            {
                b.Value = value;
                b.LastLog = "set:" + i + "," + j + "=" + value;
            }
        }
    }

    extension(RestrictedSetterIdxBox b)
    {
        public int this[int i]
        {
            get => b.Value + i;
            private set => b.Value = value;
        }
        public int this[bool flag]
        {
            get => flag ? b.Value : -b.Value;
            internal set => b.Value = value;
        }
    }

    extension<T>(Holder6335<T> h)
    {
        public T MutableProp
        {
            get => h.Item;
            set => h.Item = value;
        }
        public T ReadOnlyProp => h.Item;
        public ref T RefProp => ref h.Item;
        public T this[int r, int c]
        {
            get => h.Grid[r, c];
            set => h.Grid[r, c] = value;
        }
        public T this[int r, int c, bool ro] => h.Grid[r, c];
        public static T StaticMutableProp
        {
            get => Holder6335<T>.StaticItem;
            set => Holder6335<T>.StaticItem = value;
        }
        public static T StaticReadOnlyProp => Holder6335<T>.StaticItem;
        public static ref T StaticRefProp => ref Holder6335<T>.StaticItem;
    }

    extension<T>(InvariantPair<T, T>)
    {
        public static string SamePair => typeof(T).Name;
    }

    extension<K, V>(Dictionary<K, V>)
    {
        public static string PairTypes() => typeof(K).Name + ":" + typeof(V).Name;
        public static (K?, V?) DefaultPair() => (default, default);
    }

    extension(RankDerived)
    {
        public static string CrossRank(RankBase a, RankDerived b) => "derived-ext";
        public static string ParamsVsObj(params string[] xs) => "derived-params:" + string.Join(",", xs);
    }

    extension(RankBase)
    {
        public static string CrossRank(RankDerived a, RankBase b) => "base-ext";
        public static string ParamsVsObj(object x) => "base-obj";
    }

    extension(ParamsIdxBox b)
    {
        public string this[params int[] indices]
        {
            get => string.Join(",", indices);
            set => b.Log = string.Join(",", indices) + "=" + value;
        }
    }

    extension(InKeyBox b)
    {
        public int this[in InKey k] => k.Id;
        public int this[in InKey k, int tag]
        {
            get => b.Stored;
            set
            {
                b.Stored = value;
                b.LastWrite = k.Id + ":" + tag + "=" + value;
            }
        }
    }

    extension(BaseExtTarget)
    {
        public static string BaseSeed() => "from-base";
        public static string BaseStaticProp => "base-prop";
    }

    extension<T>(IEnumerable<T>)
    {
        public static string EnumerableStatic() => "enum-static:" + typeof(T).Name;
    }

    extension(OptIdxBox b)
    {
        public string this[int i]
        {
            get => "one:" + i;
            set => b.Log = "one:" + i + "=" + value;
        }
        public string this[int i, int j = 0]
        {
            set => b.Log = "opt:" + i + "," + j + "=" + value;
        }
    }

    extension(string s)
    {
        public int this[string needle]
        {
            get => s.IndexOf(needle, StringComparison.Ordinal);
            set => StringIdxSink.Last = s + ":" + needle + "=" + value;
        }
        public char this[int index]
        {
            set => StringIdxSink.Last = "int:" + index + "=" + value;
        }
    }
}

public static class CustomIndexerExtensions
{
    extension(Box b)
    {
        [IndexerName("CustomAt")]
        public int this[long index]
        {
            get => b.Items[(int)index];
            set => b.Items[(int)index] = value;
        }
    }
}

public static class StaticOnlyExtensions
{
    extension(Box)
    {
        public static int OnlyStaticProp => 7;
    }
}

public struct OrderKey { }

public static class OrderSensitiveExtensions
{
    extension<T>(IEnumerable<T> seq)
    {
        public string RankKind => "enumerable";
        public string this[OrderKey key] => "enum-idx";
    }

    extension<T>(List<T> list)
    {
        public string RankKind => "list";
        public string this[OrderKey key] => "list-idx";
    }
}

public static class StaticPickGenericTHolder
{
    extension<T>(T)
    {
        public static string PickSpecific() => "from-T";
    }
}

public static class StaticPickGenericListHolder
{
    extension<T>(List<T>)
    {
        public static string PickSpecific() => "from-List";
    }
}

public static class DualPickAHolder
{
    extension<T>(IUnrelA<List<T>>)
    {
        public static string DualPick() => "A";
    }
}

public static class DualPickBHolder
{
    extension<T>(IUnrelB<T>)
    {
        public static string DualPick() => "B";
    }
}
}

namespace Gsharp.Concurrency
{
    [global::System.AttributeUsage(global::System.AttributeTargets.Method)]
    internal sealed class SuspendingAttribute : global::System.Attribute
    {
    }
}
`

        private const AmbiguityLibrarySource string = `#nullable enable
using ExtDemo6335;

namespace ExtAmbig6335;

public static class ConflictingExtensions
{
    extension(Box b)
    {
        public int Doubled => b.Value * 3;
        public int this[int index] => b.Items[index] + 1;
    }
}
`

        private const ObliviousLibrarySource string = `#nullable disable
namespace ObliviousExt6335;

public class OblivBox { }

public class OblivMultiBox
{
    public string LastSource { get; set; } = "";
    public static OblivMultiBox Create() => new OblivMultiBox();
    public string this[int r, int c]
    {
        get => LastSource;
        set => LastSource = "instance:" + r + "," + c + "=" + value;
    }
}

public static class OblivExtensions
{
    extension(OblivBox b)
    {
        public string Tag => "ok";
    }

    extension(OblivMultiBox b)
    {
        public string this[int r, int c]
        {
            get => "ext";
            set => b.LastSource = "ext:" + value;
        }
    }
}
`

        private const IvtLibrarySource string = `#nullable enable
using System.Runtime.CompilerServices;

[assembly: InternalsVisibleTo("FriendExt6335")]

namespace IvtExt6335;

public class IvtBox { }

public static class PublicHolder
{
    extension(IvtBox b)
    {
        internal int SecretProp => 77;
    }
}

internal static class InternalHolder
{
    extension(IvtBox b)
    {
        public int HolderSecret => 88;
    }
}
`

        private func CreateWorkDir(tag string) string {
            let dir = Path.Combine(AppContext.BaseDirectory, "ext-6335-tests", tag + "_" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(dir)
            return dir
        }

        private func RunAndExpect(name string, body string, expectedLines []string) {
            let dir = CreateWorkDir(name)
            try {
                let libPath = CompileCSharp(dir, "ExtLib6335", LibrarySource, nullable: true)
                let appPath = Path.Combine(dir, "App.dll")
                let log = Compile(
                    dir,
                    "App.gs",
                    Preamble + body + "\n}\n",
                    appPath,
                    "/target:exe",
                    "/reference:" + libPath
                )
                Assert.DoesNotContain("GS9998", log, StringComparison.Ordinal)
                Assert.True(File.Exists(appPath), "'" + name + "' must compile. Log:\n" + log)
                IlVerifier.Verify(appPath, []string{libPath})
                let (exit, output) = RunDotnet(appPath)
                Assert.True(exit == 0, "'" + name + "' must run cleanly. Exit " + exit.ToString() + ":\n" + output)
                Assert.Equal(expectedLines, NonEmptyLines(output))
            } finally {
                Directory.Delete(dir, recursive: true)
            }
        }

        private func NonEmptyLines(output string) []string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func ErrorIds(log string) []string -> Regex
            .Matches(log, "error (GS[0-9]{4})")
            .Select((match Match) -> match.Groups[1].Value)
            .ToArray()

        private func CompileCSharp(
            dir string,
            assemblyName string,
            source string,
            nullable bool,
            extraReference string? = nil
        ) string {
            let srcPath = Path.Combine(dir, assemblyName + ".cs")
            let libPath = Path.Combine(dir, assemblyName + ".dll")
            let rspPath = Path.Combine(dir, assemblyName + ".rsp")
            File.WriteAllText(srcPath, source)
            let rsp = StringBuilder()
            rsp.AppendLine("/nologo")
            rsp.AppendLine("/target:library")
            rsp.AppendLine("/langversion:15")
            rsp.AppendLine(if nullable { "/nullable:enable" } else { "/nullable:disable" })
            rsp.AppendLine("/deterministic")
            rsp.AppendLine("/out:\"" + libPath + "\"")
            for path in TrustedPlatformAssemblies() {
                rsp.AppendLine("/r:\"" + path + "\"")
            }
            if extraReference != nil {
                rsp.AppendLine("/r:\"" + extraReference + "\"")
            }
            rsp.AppendLine("\"" + srcPath + "\"")
            File.WriteAllText(rspPath, rsp.ToString())
            let cscDll = FindCSharp15Compiler()
            let psi = ProcessStartInfo("dotnet", "\"" + cscDll + "\" @\"" + rspPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = dir
            }
            using let proc = Process.Start(psi)!!
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            Assert.True(proc.WaitForExit(30000), "csc.dll timed out")
            let output = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
            Assert.True(
                proc.ExitCode == 0 && File.Exists(libPath),
                "C# 15 fixture '" + assemblyName + "' must compile:\n" + output
            )
            return libPath
        }

        private func FindCSharp15Compiler() string {
            let psi = ProcessStartInfo("dotnet", "--list-sdks"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let proc = Process.Start(psi)!!
            let output = proc.StandardOutput.ReadToEnd()
            Assert.True(proc.WaitForExit(15000))
            var bestPath string? = nil
            for rawLine in output.Split('\n') {
                let line = rawLine.Trim()
                let bracket = line.IndexOf('[')
                let close = line.LastIndexOf(']')
                if bracket <= 0 || close <= bracket {
                    continue
                }
                let version = line.Substring(0, bracket).Trim()
                let sdkRoot = line.Substring(bracket + 1, close - bracket - 1).Trim()
                let candidate = Path.Combine(sdkRoot, version, "Roslyn", "bincore", "csc.dll")
                if File.Exists(candidate) {
                    if version.StartsWith("11.", StringComparison.Ordinal) {
                        return candidate
                    }
                    bestPath = candidate
                }
            }
            Assert.True(bestPath != nil, "Could not locate .NET 11 SDK csc.dll from `dotnet --list-sdks`:\n" + output)
            return bestPath!!
        }

        private func Compile(
            tempDir string,
            sourceName string,
            source string,
            outPath string,
            extraArgs ...string
        ) string {
            let srcPath = Path.Combine(tempDir, sourceName)
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/deterministic"}
            args.AddRange(extraArgs)
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return compileOut.ToString() + compileErr.ToString()
        }

        private func RunDotnet(dllPath string)(ExitCode int32, Output string) {
            let psi = ProcessStartInfo("dotnet", "\"$dllPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(dllPath) ?? "."
            }
            using let proc = Process.Start(psi)!!
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            Assert.True(proc.WaitForExit(30000), "Process timed out: " + dllPath)
            let combined = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
            return (proc.ExitCode, combined)
        }

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? ""
            return tpa.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
        }
    }
}
