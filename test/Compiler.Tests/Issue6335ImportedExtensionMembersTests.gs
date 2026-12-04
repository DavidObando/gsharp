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

            // Ambiguous extension indexer -> GS0266.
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
            Assert.Contains("GS0266", ErrorIds(idxLog))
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

        private func RunAndExpect(name string, body string, expectedLines[]string) {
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

        private func NonEmptyLines(output string)[]string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func ErrorIds(log string)[]string -> Regex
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
            rsp.AppendLine(
                if nullable {
                    "/nullable:enable"
                } else {
                    "/nullable:disable"
                }
            )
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
