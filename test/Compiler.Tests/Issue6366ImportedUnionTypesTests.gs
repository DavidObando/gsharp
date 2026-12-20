// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Verifies C# 15 union import: conversions, pattern matching, non-boxing access, and exhaustiveness (#6366).
class Issue6366ImportedUnionTypesTests {
    @Fact
    func ImportedCSharp15Unions_ConversionsGenericsAndIUnionMembers_VerifyAndRun() {
        using let env = UnionInteropEnv("cs15-conversions")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import UnionFixture6366

struct LocalPair(a int32, b int32) {
    prop A int32 -> a
    prop B int32 -> b
}

func MakePet(useCat bool) Pet {
    if useCat {
        return Cat("Mittens")
    }
    return Dog("Rex")
}

func MakeNullablePet(mode int32) Pet? {
    if mode == 0 {
        return nil
    }
    if mode == 1 {
        return Cat("Luna")
    }
    return Dog("Bolt")
}

func MakeResult(ok bool) Result[int32, string] {
    if ok {
        return 42
    }
    return "err"
}

func MakeLocalPairResult(ok bool) Result[LocalPair, string] {
    if ok {
        return LocalPair(3, 4)
    }
    return "bad"
}

func MakeClassUnion(useInt bool) ClassUnion {
    if useInt {
        return 7
    }
    return "hello"
}

func MakeProvider(ok bool) ProviderUnion[int32] {
    if ok {
        return 99
    }
    return InvalidOperationException("boom")
}

func MakeInParam(useGuid bool) InParamUnion {
    if useGuid {
        return Guid.Empty
    }
    return "tag"
}

func DescribePet(p Pet) string {
    return switch p {
        case c is Cat: "cat:" + c.Name
        case d is Dog: "dog:" + d.Name
    }
}

let p1 Pet = Cat("Milo")
let p2 Pet = Dog("Otis")
let np0 Pet? = MakeNullablePet(0)
let np1 Pet? = MakeNullablePet(1)
let pets = []Pet{Cat("A"), Dog("B")}

Console.WriteLine(DescribePet(p1))
Console.WriteLine(DescribePet(p2))
Console.WriteLine(DescribePet(MakePet(true)))
Console.WriteLine(DescribePet(MakePet(false)))
Console.WriteLine(UnionApi.DescribePet(Cat("DirectArg")))
Console.WriteLine(UnionApi.DescribeNullablePet(Dog("NullableArg")))
Console.WriteLine(UnionApi.DescribeNullablePet(nil))
Console.WriteLine(np0 is nil)
Console.WriteLine(np1 is Cat c1 ? c1.Name : "none")
Console.WriteLine(pets.Length.ToString() + ":" + DescribePet(pets[0]) + "," + DescribePet(pets[1]))

let rOk = MakeResult(true)
let rErr = MakeResult(false)
Console.WriteLine(switch rOk { case n is int32: "ok:" + n.ToString()  case e is string: "err:" + e })
Console.WriteLine(switch rErr { case n is int32: "ok:" + n.ToString()  case e is string: "err:" + e })

let lpOk = MakeLocalPairResult(true)
Console.WriteLine(switch lpOk { case lp is LocalPair: (lp.A + lp.B).ToString()  case e is string: e })

let cu1 = MakeClassUnion(true)
let cu2 = MakeClassUnion(false)
Console.WriteLine(switch cu1 { case n is int32: n.ToString()  case s is string: s })
Console.WriteLine(switch cu2 { case n is int32: n.ToString()  case s is string: s })

let prov1 = MakeProvider(true)
let prov2 = MakeProvider(false)
Console.WriteLine(switch prov1 { case n is int32: "p:" + n.ToString()  case ex is Exception: "ex:" + ex.Message })
Console.WriteLine(switch prov2 { case n is int32: "p:" + n.ToString()  case ex is Exception: "ex:" + ex.Message })

let ip1 = MakeInParam(true)
let ip2 = MakeInParam(false)
Console.WriteLine(switch ip1 { case g is Guid: g == Guid.Empty ? "empty-guid" : "guid"  case s is string: s })
Console.WriteLine(switch ip2 { case g is Guid: "guid"  case s is string: s })

// Explicit user-defined implicit operator takes precedence over union conversion.
let op1 OpPrecedenceUnion = 5
Console.WriteLine(op1.Tag)
let op2 OpPrecedenceUnion = "hi"
Console.WriteLine(op2.Tag)
`, "consumer-conversions", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "cat:Milo\ndog:Otis\ncat:Mittens\ndog:Rex\nCat:DirectArg\nDog:NullableArg\nnull\nTrue\nLuna\n2:cat:A,dog:B\nok:42\nerr:err\n7\n7\nhello\np:99\nex:boom\nempty-guid\ntag\nfrom-op-implicit\nfrom-union-ctor\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_OverloadPrecedenceAndAmbiguityRejection() {
        using let env = UnionInteropEnv("cs15-overload")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")

        // Exact/identity and standard conversions must beat union conversions in both G# and CLR overloads.
        let program = env.CompileGSharpNet11(`import System
import UnionFixture6366

func LocalOverload(c Cat) string -> "exact-cat"
func LocalOverload(p Pet) string -> "union-pet"

func NumericOverload(x int32) string -> "widening-int32"
func NumericOverload(u FastIntOrString) string -> "union-fast"

let s int16 = 7
Console.WriteLine(LocalOverload(Cat("M")))
Console.WriteLine(LocalOverload(Dog("D")))
Console.WriteLine(NumericOverload(s))
Console.WriteLine(UnionApi.Overloaded(Cat("M")))
Console.WriteLine(UnionApi.Overloaded(Dog("D")))
`, "overload-ok", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal("exact-cat\nunion-pet\nwidening-int32\nexact-cat\nunion-pet\n", env.RunExecutable(program))

        // Ambiguous union conversion (AB implements both IA and IB in AmbiguousUnion(IA, IB)) must fail to compile.
        let (ambigCode, ambigOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Fail() AmbiguousUnion {
    let ab = ImplAB()
    return ab
}
`, "ambig-fail", executable: false, []string{csLib})
        Assert.NotEqual(0, ambigCode)
        Assert.Contains("GS0", ambigOut, StringComparison.Ordinal)

        // Implementing IUnion without [Union] must NOT admit implicit union conversions.
        let (nonUnionCode, nonUnionOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Fail() OnlyIUnion {
    return Cat("x")
}
`, "non-union-fail", executable: false, []string{csLib})
        Assert.NotEqual(0, nonUnionCode)
        Assert.Contains("GS0", nonUnionOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedCSharp15Unions_PatternMatchingNonBoxingAndSingleEvaluation_VerifyAndRun() {
        using let env = UnionInteropEnv("cs15-patterns")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import UnionFixture6366

var evalCount = 0
func NextPet(p Pet) Pet {
    evalCount = evalCount + 1
    return p
}

func ClassifyFast(u FastIntOrString) string {
    return switch u {
        case nil: "nil"
        case 0: "zero"
        case > 10: "big"
        case <= 10: "small"
        case _ is int32: "int"
        case "special": "special"
        case s is string: "str:" + s
    }
}

// 1. Single scrutinee evaluation in is-expression and switch.
let m1 = NextPet(Cat("Mittens")) is Cat or Dog
let m2 = NextPet(Dog("Rex")) is Dog d && d.Name == "Rex"
let m3 = switch NextPet(Cat("Neko")) {
    case Cat { Name: "Neko" }: 10
    case _ is Cat: 20
    case _ is Dog: 30
}
Console.WriteLine(evalCount.ToString() + ":" + m1.ToString() + ":" + m2.ToString() + ":" + m3.ToString())

// 2. Self-type pattern matches union directly; untyped property pattern matches union instance.
let directPet Pet = Cat("Whiskers")
Console.WriteLine((directPet is Pet).ToString() + ":" + (directPet is { Value: Cat }).ToString())
let selfSwitch = switch directPet {
    case _ is Pet: "matched-self"
}
Console.WriteLine(selfSwitch)

// 3. Default struct union has null Value -> matches nil and fails not nil!
let emptyPet = default(Pet)
Console.WriteLine((emptyPet is nil).ToString() + ":" + (emptyPet is not nil).ToString())

// 4. Nullable struct union and class union null patterns.
let nullStructPet Pet? = nil
let emptyWrappedPet Pet? = default(Pet)
let fullWrappedPet Pet? = Cat("Zoe")
Console.WriteLine((nullStructPet is nil).ToString() + ":" + (emptyWrappedPet is nil).ToString() + ":" + (fullWrappedPet is nil).ToString())

let nullClass ClassUnion? = nil
let emptyClass = ClassUnion.Empty()
let fullClass ClassUnion? = 123
Console.WriteLine((nullClass is nil).ToString() + ":" + (emptyClass is nil).ToString() + ":" + (fullClass is nil).ToString())

// 5. Constant, relational, and logical patterns on union.
Console.WriteLine(ClassifyFast(default(FastIntOrString)))
Console.WriteLine(ClassifyFast(0))
Console.WriteLine(ClassifyFast(25))
Console.WriteLine(ClassifyFast(5))
Console.WriteLine(ClassifyFast("special"))
Console.WriteLine(ClassifyFast("other"))

// 6. Non-boxing TryGetValue / HasValue fast path verification (ValueCalls must remain 0!).
CountingUnion.ResetCounters()
let cuInt CountingUnion = 42
let cuStr CountingUnion = "ok"
let cuEmpty = default(CountingUnion)
let r1 = switch cuInt {
    case i is int32: i + 1
    case s is string: s.Length
}
let r2 = cuInt is > 40
let r3 = cuStr is "ok"
let r4 = cuEmpty is nil
let r5 = cuInt is not nil
Console.WriteLine(r1.ToString() + ":" + r2.ToString() + ":" + r3.ToString() + ":" + r4.ToString() + ":" + r5.ToString())
Console.WriteLine("counters:" + CountingUnion.ValueCalls.ToString() + ":" + (CountingUnion.HasValueCalls > 0).ToString() + ":" + (CountingUnion.TryGetIntCalls > 0).ToString() + ":" + (CountingUnion.TryGetStringCalls > 0).ToString())

// 7. Value fallback for supertype pattern (object) and struct IUnionMembers provider union (constrained callvirt).
let anyHit = cuInt is object
Console.WriteLine("fallback:" + anyHit.ToString() + ":" + (CountingUnion.ValueCalls > 0).ToString())
let psVal ProviderStructUnion = 77
Console.WriteLine(switch psVal { case i is int32: i.ToString()  case s is string: s })
`, "consumer-patterns", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "3:True:True:10\nTrue:True\nmatched-self\nTrue:False\nTrue:True:False\nTrue:True:False\nnil\nzero\nbig\nsmall\nspecial\nstr:other\n43:True:True:True:True\ncounters:0:True:True:True\nfallback:True:True\n77\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_ExhaustivenessAndNullabilityRules() {
        using let env = UnionInteropEnv("cs15-exhaustive")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let obliviousLib = env.CompileCSharp15(ObliviousUnionFixtureSource, "ObliviousUnion6366", nullableEnable: false)

        // Missing case in switch expression -> GS0177 naming Dog.
        let (exprCode, exprOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(p Pet) int32 {
    return switch p {
        case _ is Cat: 1
    }
}
`, "missing-expr", executable: false, []string{csLib})
        Assert.NotEqual(0, exprCode)
        Assert.Contains("GS0177", exprOut, StringComparison.Ordinal)
        Assert.Contains("Dog", exprOut, StringComparison.Ordinal)

        // Missing case in switch statement -> GS0178 naming Dog.
        let (stmtCode, stmtOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(p Pet) {
    switch p {
        case _ is Cat { }
    }
}
`, "missing-stmt", executable: false, []string{csLib})
        Assert.NotEqual(0, stmtCode)
        Assert.Contains("GS0178", stmtOut, StringComparison.Ordinal)
        Assert.Contains("Dog", stmtOut, StringComparison.Ordinal)

        // Nullable struct union Pet? requires nil arm.
        let (nullStructCode, nullStructOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(p Pet?) int32 {
    return switch p {
        case _ is Cat: 1
        case _ is Dog: 2
    }
}
`, "missing-nil-nullable-struct", executable: false, []string{csLib})
        Assert.NotEqual(0, nullStructCode)
        Assert.Contains("GS0177", nullStructOut, StringComparison.Ordinal)
        Assert.Contains("nil", nullStructOut, StringComparison.Ordinal)

        // Union with nullable reference case (MaybePet(Cat?, Dog)) requires nil arm.
        let (maybeCaseCode, maybeCaseOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(p MaybePet) int32 {
    return switch p {
        case _ is Cat: 1
        case _ is Dog: 2
    }
}
`, "missing-nil-maybe-case", executable: false, []string{csLib})
        Assert.NotEqual(0, maybeCaseCode)
        Assert.Contains("GS0177", maybeCaseOut, StringComparison.Ordinal)
        Assert.Contains("nil", maybeCaseOut, StringComparison.Ordinal)

        // Union with nullable value case (NullableIntOrStr(int?, string)) requires nil arm.
        let (nullValCaseCode, nullValCaseOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(u NullableIntOrStr) int32 {
    return switch u {
        case _ is int32: 1
        case _ is string: 2
    }
}
`, "missing-nil-val-case", executable: false, []string{csLib})
        Assert.NotEqual(0, nullValCaseCode)
        Assert.Contains("GS0177", nullValCaseOut, StringComparison.Ordinal)
        Assert.Contains("nil", nullValCaseOut, StringComparison.Ordinal)

        // Oblivious union (#nullable disable -> platform T! case types) requires nil arm (ADR-0186).
        let (oblivCode, oblivOut) = env.TryCompileGSharpNet11(`import ObliviousUnion6366
func Bad(u ObliviousPet) int32 {
    return switch u {
        case _ is OblivCat: 1
        case _ is OblivDog: 2
    }
}
`, "missing-nil-oblivious", executable: false, []string{obliviousLib})
        Assert.NotEqual(0, oblivCode)
        Assert.Contains("GS0177", oblivOut, StringComparison.Ordinal)
        Assert.Contains("nil", oblivOut, StringComparison.Ordinal)

        // Covering all cases + nil compiles cleanly and executes accurately across all shapes.
        let program = env.CompileGSharpNet11(`import System
import UnionFixture6366
import ObliviousUnion6366

func HandleNullablePet(p Pet?) string -> switch p {
    case c is Cat: c.Name
    case d is Dog: d.Name
    case nil: "none"
}

func HandleMaybePet(p MaybePet) string -> switch p {
    case c is Cat: c.Name
    case d is Dog: d.Name
    case nil: "empty"
}

func HandleNullableVal(u NullableIntOrStr) string -> switch u {
    case n is int32: n.ToString()
    case s is string: s
    case nil: "null-val"
}

func HandleOblivious(u ObliviousPet) string -> switch u {
    case _ is OblivCat: "ocat"
    case _ is OblivDog: "odog"
    case nil: "onil"
}

func HandleGenericResult(r Result[int32?, string]) string -> switch r {
    case n is int32: n.ToString()
    case s is string: s
    case nil: "rnil"
}

func HandleStmt(p Pet) string {
    var outVal = ""
    switch p {
        case c is Cat { outVal = "sc:" + c.Name }
        case d is Dog { outVal = "sd:" + d.Name }
    }
    return outVal
}

Console.WriteLine(HandleNullablePet(nil))
Console.WriteLine(HandleNullablePet(Cat("K")))
Console.WriteLine(HandleMaybePet(default(MaybePet)))
Console.WriteLine(HandleMaybePet(Dog("D")))
Console.WriteLine(HandleNullableVal(default(NullableIntOrStr)))
Console.WriteLine(HandleNullableVal(5))
Console.WriteLine(HandleOblivious(OblivCat()))
Console.WriteLine(HandleGenericResult(default(Result[int32?, string])))
Console.WriteLine(HandleStmt(Dog("B")))
`, "exhaustive-all-ok", executable: true, []string{csLib, obliviousLib})
        IlVerifier.Verify(program, []string{csLib, obliviousLib})
        Assert.Equal("none\nK\nempty\nD\nnull-val\n5\nocat\nrnil\nsd:B\n", env.RunExecutable(program))

        // Type parameter constrained to a union class is NEVER a union type per C# 15 resolved spec.
        let (tpCode, tpOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func BadGeneric[T ClassUnion](u T) int32 {
    return switch u {
        case _ is int32: 1
        case _ is string: 2
    }
}
`, "tp-not-union", executable: false, []string{csLib})
        Assert.NotEqual(0, tpCode)
        Assert.Contains("GS0176", tpOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedCSharp15Unions_GenericTryGetExplicitOpTargetTypedSwitchAndAsync_VerifyAndRun() {
        using let env = UnionInteropEnv("cs15-advanced")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

struct LocalBox(v int32) {
    prop V int32 -> v
}

func TargetTypedPet(flag bool) Pet -> switch flag {
    case true: Cat("SwCat")
    default: Dog("SwDog")
}

async func DescribeAsync(p Pet) Task[string] {
    await Task.Yield()
    return switch p {
        case c is Cat: "async-cat:" + c.Name
        case d is Dog: "async-dog:" + d.Name
    }
}

let frInt FastResult[int32, string] = 88
let frBox FastResult[LocalBox, string] = LocalBox(19)
let frEmpty = default(FastResult[LocalBox, string])
Console.WriteLine(switch frInt { case n is int32: n.ToString()  case e is string: e })
Console.WriteLine(switch frBox { case b is LocalBox: b.V.ToString()  case e is string: e })
Console.WriteLine((frEmpty is nil).ToString())

let exImpl OpExplicitUnion = 10
let exCast = cast[OpExplicitUnion](20)
Console.WriteLine(exImpl.Tag + ":" + exCast.Tag)

let ttCat = TargetTypedPet(true)
let ttDog = TargetTypedPet(false)
Console.WriteLine((ttCat is Cat and { Name: "SwCat" }).ToString() + ":" + (ttDog is Dog and { Name: "SwDog" }).ToString())
Console.WriteLine(DescribeAsync(Cat("AsyncMilo")).GetAwaiter().GetResult())
`, "consumer-advanced", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "88\n19\nTrue\nfrom-union-ctor:from-op-explicit\nTrue:True\nasync-cat:AsyncMilo\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_ReviewFindingsAll6EdgeCases_Verified() {
        using let env = UnionInteropEnv("cs15-round1-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")

        // Finding 2: a union accessor can mutate external state and must invalidate narrowed mutable globals/closures (GS0158).
        // Positive control: a pure `is int32` over a non-union keeps `globalText` narrowed.
        let (narrowOkCode, narrowOkOut) = env.TryCompileGSharpNet11(`var globalText string? = "ok"
func CheckOk(u int32) int32 {
    if globalText != nil && u is int32 {
        return globalText.Length
    }
    return 0
}
let _ = CheckOk(1)
`, "finding2-narrowing-ok", executable: true, []string{csLib})
        Assert.True(narrowOkCode == 0, narrowOkOut)

        // With an imported union, `u is int32` calls TryGetValue/Value which can clear `globalText`.
        let (narrowCode, narrowOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
var globalText string? = "ok"
func Check(u CountingUnion) int32 {
    if globalText != nil && u is int32 {
        return globalText.Length
    }
    return 0
}
let _ = Check(1)
`, "finding2-narrowing-fail", executable: true, []string{csLib})
        Assert.NotEqual(0, narrowCode)
        Assert.Contains("GS0158", narrowOut, StringComparison.Ordinal)

        // Finding 3: mutually recursive unions RecA(RecB) / RecB(RecA) must not stack-overflow on unrelated int32.
        let (recCode, recOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func BadCall() string {
    return UnionApi.TakeRecA(42)
}
`, "finding3-recursive-fail", executable: false, []string{csLib})
        Assert.NotEqual(0, recCode)
        Assert.Contains("GS0", recOut, StringComparison.Ordinal)

        // Findings 1, 4, 5, 6: capture boxing, TryGetValue(out int?), inherited generic base/provider, async == operator.
        let program = env.CompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

struct LocalTag(id int32) {
    prop Id int32 -> id
}

func TestCaptureBoxing(p Pet) string {
    var expected = "Mittens"
    let mutate = func () { expected = "Mittens" }
    mutate()
    let matched = p is Cat { Name: expected }
    return matched.ToString()
}

func TestNullableOutTryGet(u NullableOutTryGetUnion) string {
    return switch u {
        case x is int32: "int:" + x.ToString()
        case s is string: "str:" + s
        case nil: "nil"
    }
}

async func TestAsyncEqualityOrder() Task[string] {
    OrderLog.Clear()
    let hit = LoggedEqUnion(CustomEq(10)) is == await GetEqAsync(10)
    let log1 = OrderLog.Read()
    OrderLog.Clear()
    let miss = LoggedEqUnion("other") is == await GetEqAsync(10)
    let log2 = OrderLog.Read()
    return hit.ToString() + ":" + log1 + "|" + miss.ToString() + ":" + log2
}

async func GetEqAsync(v int32) Task[CustomEq] {
    await Task.Yield()
    OrderLog.Add("rhs")
    return CustomEq(v)
}

// Finding 1: capture-boxed variable in union property pattern.
Console.WriteLine("f1:" + TestCaptureBoxing(Cat("Mittens")) + ":" + TestCaptureBoxing(Cat("Other")))

// Finding 4: TryGetValue(out int?) falls back to Value cleanly on int32 pattern (ILVerify clean).
let nuInt NullableOutTryGetUnion = 42
let nuStr NullableOutTryGetUnion = "hi"
let nuEmpty = default(NullableOutTryGetUnion)
Console.WriteLine("f4:" + TestNullableOutTryGet(nuInt) + ":" + TestNullableOutTryGet(nuStr) + ":" + TestNullableOutTryGet(nuEmpty))

// Finding 5: inherited generic IUnionMembers : IFactoryBase<U, int> and U : GenericTryGetBase<string>.
let ipInt InheritedProviderUnion = 55
let ipStr InheritedProviderUnion = "prov"
Console.WriteLine("f5p:" + (switch ipInt { case n is int32: n.ToString()  case s is string: s }) + ":" + (switch ipStr { case n is int32: n.ToString()  case s is string: s }))

let itStr InheritedTryGetUnion = "hello"
let itInt InheritedTryGetUnion = 9
Console.WriteLine("f5b:" + (switch itStr { case s is string: s  case n is int32: n.ToString() }) + ":" + (switch itInt { case s is string: s  case n is int32: n.ToString() }))

let gitBox GenericInheritedTryGet[LocalTag] = LocalTag(77)
Console.WriteLine("f5g:" + (switch gitBox { case t is LocalTag: t.Id.ToString()  case s is string: s }))

// Finding 6: async == pattern preserves overloaded operator == and evaluates union accessor before RHS.
Console.WriteLine("f6:" + TestAsyncEqualityOrder().GetAwaiter().GetResult())
`, "consumer-round1-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "f1:True:False\nf4:int:42:str:hi:nil\nf5p:55:prov\nf5b:hello:9\nf5g:77\nf6:True:accessor,rhs,op_eq|False:accessor\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_Round2Findings_BroaderTryGetByValInTieBreakAndAsyncConst_Verified() {
        using let env = UnionInteropEnv("cs15-round2-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

async func GetIntLoggedAsync(v int32) Task[int32] {
    await Task.Yield()
    OrderLog.Add("rhs")
    return v
}

async func TestAsyncConstOrder() Task[string] {
    OrderLog.Clear()
    let skip = LoggedConstUnion("other") is (await GetIntLoggedAsync(42))
    let logSkip = OrderLog.Read()

    OrderLog.Clear()
    let hit = LoggedConstUnion(42) is (await GetIntLoggedAsync(42))
    let logHit = OrderLog.Read()

    OrderLog.Clear()
    let miss = LoggedConstUnion(10) is (await GetIntLoggedAsync(42))
    let logMiss = OrderLog.Read()

    return skip.ToString() + ":" + logSkip + "|" + hit.ToString() + ":" + logHit + "|" + miss.ToString() + ":" + logMiss
}

// Round-2 Finding 1: TryGetValue(out IComparable) with int32 / float64 constant patterns (ILVerify clean).
let icInt IComparableTryGetUnion = 42
let icStr IComparableTryGetUnion = "text"
let icZero IComparableTryGetUnion = 0.0
let icNan IComparableTryGetUnion = float64.NaN
Console.WriteLine(
    "r2f1:" +
        (icInt is 42).ToString() +
        ":" +
        (icInt is 99).ToString() +
        ":" +
        (icStr is 42).ToString() +
        ":" +
        (icZero is -0.0).ToString() +
        ":" +
        (icNan is float64.NaN).ToString()
)

// Round-2 Finding 2: TryGetValue(out object) with int32 relational & equality patterns (ILVerify clean).
let obPos ObjectTryGetUnion = 5
let obZero ObjectTryGetUnion = 0
let obStr ObjectTryGetUnion = "abc"
Console.WriteLine(
    "r2f2:" +
        (obPos is > 0).ToString() +
        ":" +
        (obZero is > 0).ToString() +
        ":" +
        (obZero is == 0).ToString() +
        ":" +
        (obPos is == 5).ToString() +
        ":" +
        (obStr is > 0).ToString() +
        ":" +
        (obStr is == 0).ToString()
)

// Round-2 Finding 3: U(int) vs U(in int) prefers by-value in both assignment and imported CLR call.
let bvLocal ByValOrInUnion = 7
Console.WriteLine("r2f3:" + bvLocal.Tag + ":" + UnionApi.TakeByValOrIn(7))

// Round-2 Finding 4: async constant pattern evaluates union accessor first and skips awaited RHS on mismatch.
Console.WriteLine("r2f4:" + TestAsyncConstOrder().GetAwaiter().GetResult())
`, "consumer-round2-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "r2f1:True:False:False:True:False\nr2f2:True:False:True:True:False:False\nr2f3:by-val:by-val\nr2f4:False:accessor|True:accessor,rhs|False:accessor,rhs\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_PreviouslyMissed5EdgeCases_Verified() {
        using let env = UnionInteropEnv("cs15-round3-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")

        // Item 1 & Item 2: target specificity (U(byte) beats U(long) for literal 1), and non-nullable class self-type pattern exhaustive.
        let program = env.CompileGSharpNet11(`import System
import UnionFixture6366

func ExhaustiveNonNullClassSelf(u NullablePayloadClassUnion) int32 -> switch u {
    case _ is NullablePayloadClassUnion: 1
}

let small ByteOrLongUnion = 1
let big ByteOrLongUnion = 1000
Console.WriteLine("pm1:" + small.Tag + ":" + big.Tag)
Console.WriteLine("pm2:" + ExhaustiveNonNullClassSelf(NullablePayloadClassUnion.Empty()).ToString())
`, "consumer-round3-ok", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal("pm1:byte:long\npm2:1\n", env.RunExecutable(program))

        // Item 2 negative: nullable carrier NullablePayloadClassUnion? still requires explicit nil arm.
        let (nullCarrierCode, nullCarrierOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
func Bad(u NullablePayloadClassUnion?) int32 -> switch u {
    case _ is NullablePayloadClassUnion: 1
}
`, "pm2-nullable-carrier-fail", executable: false, []string{csLib})
        Assert.NotEqual(0, nullCarrierCode)
        Assert.Contains("GS0177", nullCarrierOut, StringComparison.Ordinal)
        Assert.Contains("nil", nullCarrierOut, StringComparison.Ordinal)

        // Item 3: RefStructAsyncLivenessAnalyzer treats union pattern unwraps as potentially throwing (GS0219 on live span in catch).
        // Positive control: a non-throwing non-union `is int32` keeps the catch unreachable so `s` is not live across await.
        let (livenessOkCode, livenessOkOut) = env.TryCompileGSharpNet11(`import System
import System.Threading.Tasks

async func OkSpanCatch(x int32) Task[int32] {
    let arr = []int32{1, 2, 3}
    let s = span[int32](arr)
    var hit = 0
    await Task.Yield()
    try {
        if x is int32 {
            hit = 1
        }
    } catch (ex Exception) {
        hit = s.Length
    }
    return hit
}
`, "pm3-span-liveness-ok", executable: false, []string{csLib})
        Assert.True(livenessOkCode == 0, livenessOkOut)

        // With an imported union, `u is Cat` calls an accessor that may throw, making the catch reachable -> GS0219.
        let (livenessCode, livenessOut) = env.TryCompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

async func BadSpanCatch(u Pet) Task[int32] {
    let arr = []int32{1, 2, 3}
    let s = span[int32](arr)
    var hit = 0
    await Task.Yield()
    try {
        if u is Cat {
            hit = 1
        }
    } catch (ex Exception) {
        hit = s.Length
    }
    return hit
}
`, "pm3-span-liveness-fail", executable: false, []string{csLib})
        Assert.NotEqual(0, livenessCode)
        Assert.Contains("GS0219", livenessOut, StringComparison.Ordinal)

        // Item 4: CompilerFeatureRequiredAnalyzer checks union pattern accessors (TryGetValue, Value, HasValue) for GS0644.
        let cfrLib = env.CompileGSharpNet11(`package CfrUnionLib6366
import System
import System.Runtime.CompilerServices

@Union
public struct CfrTryGetUnion {
    private let val object?
    public init(x int32) { this.val = x }
    public init(s string) { this.val = s }
    public prop Value object? -> this.val
    @CompilerFeatureRequired("UnknownTryGetFeature")
    public func TryGetValue(out x int32) bool {
        x = 0
        return false
    }
}

@Union
public struct CfrValueUnion {
    private let val object?
    public init(x int32) { this.val = x }
    public init(s string) { this.val = s }
    @CompilerFeatureRequired("UnknownValueFeature")
    public prop Value object? -> this.val
}

@Union
public struct CfrHasValueUnion {
    private let val object?
    public init(x int32) { this.val = x }
    public init(s string) { this.val = s }
    public prop Value object? -> this.val
    @CompilerFeatureRequired("UnknownHasValueFeature")
    public prop HasValue bool -> this.val != nil
}
`, "CfrUnionLib6366", executable: false, Array.Empty[string]())

        let (cfrTryGetCode, cfrTryGetOut) = env.TryCompileGSharpNet11(`import CfrUnionLib6366
func Check(u CfrTryGetUnion) bool -> u is int32
`, "pm4-cfr-tryget", executable: false, []string{cfrLib})
        Assert.NotEqual(0, cfrTryGetCode)
        Assert.Contains("GS0644", cfrTryGetOut, StringComparison.Ordinal)
        Assert.Contains("UnknownTryGetFeature", cfrTryGetOut, StringComparison.Ordinal)

        let (cfrValueCode, cfrValueOut) = env.TryCompileGSharpNet11(`import CfrUnionLib6366
func Check(u CfrValueUnion) bool -> u is string
`, "pm4-cfr-value", executable: false, []string{cfrLib})
        Assert.NotEqual(0, cfrValueCode)
        Assert.Contains("GS0644", cfrValueOut, StringComparison.Ordinal)
        Assert.Contains("UnknownValueFeature", cfrValueOut, StringComparison.Ordinal)

        let (cfrHasValCode, cfrHasValOut) = env.TryCompileGSharpNet11(`import CfrUnionLib6366
func Check(u CfrHasValueUnion) bool -> u is nil
`, "pm4-cfr-hasvalue", executable: false, []string{cfrLib})
        Assert.NotEqual(0, cfrHasValCode)
        Assert.Contains("GS0644", cfrHasValOut, StringComparison.Ordinal)
        Assert.Contains("UnknownHasValueFeature", cfrHasValOut, StringComparison.Ordinal)
    }

    @Fact
    func ImportedCSharp15Unions_Round4Findings_ObjectBoxedConstDupCasesLoopNarrowingAndClrCalls_Verified() {
        using let env = UnionInteropEnv("cs15-round4-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")

        // Finding 3: loop reading a narrowed mutable global then running a union pattern accessor must invalidate across iterations (GS0158).
        // Positive control: non-union `x is int32` in the loop keeps `globalText` narrowed across iterations.
        let (loopOkCode, loopOkOut) = env.TryCompileGSharpNet11(`var globalText string? = "ok"
func LoopOk(x int32) int32 {
    if globalText != nil {
        var total = 0
        for var i = 0; i < 2; i++ {
            total = total + globalText.Length
            if x is int32 {
                total = total + 1
            }
        }
        return total
    }
    return 0
}
let _ = LoopOk(1)
`, "r4f3-loop-ok", executable: true, []string{csLib})
        Assert.True(loopOkCode == 0, loopOkOut)

        // With an imported union `u is int32`, the accessor can clear `globalText` before the next loop iteration -> GS0158.
        let (loopTypeCode, loopTypeOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
var globalText string? = "ok"
func LoopBad(u CountingUnion) int32 {
    if globalText != nil {
        var total = 0
        for var i = 0; i < 2; i++ {
            total = total + globalText.Length
            if u is int32 {
                total = total + 1
            }
        }
        return total
    }
    return 0
}
let _ = LoopBad(1)
`, "r4f3-loop-type-fail", executable: true, []string{csLib})
        Assert.NotEqual(0, loopTypeCode)
        Assert.Contains("GS0158", loopTypeOut, StringComparison.Ordinal)

        // Also verify `u is nil` in a loop invalidates `globalText` (calls HasValue / Value) -> GS0158.
        let (loopNilCode, loopNilOut) = env.TryCompileGSharpNet11(`import UnionFixture6366
var globalText string? = "ok"
func LoopBadNil(u CountingUnion) int32 {
    if globalText != nil {
        var total = 0
        for var i = 0; i < 2; i++ {
            total = total + globalText.Length
            if u is nil {
                total = total + 1
            }
        }
        return total
    }
    return 0
}
let _ = LoopBadNil(1)
`, "r4f3-loop-nil-fail", executable: true, []string{csLib})
        Assert.NotEqual(0, loopNilCode)
        Assert.Contains("GS0158", loopNilOut, StringComparison.Ordinal)

        // Findings 1, 2, 4, 5: runtime + ILVerify verification.
        let program = env.CompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

async func GetDoubleAsync(v float64) Task[float64] {
    await Task.Yield()
    return v
}

async func GetIntAsync(v int32) Task[int32] {
    await Task.Yield()
    return v
}

async func RunAsyncChecks() Task[string] {
    let oNan = ObjectOnlyUnion(float64.NaN)
    let oZero = ObjectOnlyUnion(0.0)
    let ic42 = IComparableOnlyUnion(42)
    let a1 = oNan is (await GetDoubleAsync(float64.NaN))
    let a2 = oZero is (await GetDoubleAsync(-0.0))
    let a3 = ic42 is (await GetIntAsync(42))
    let a4 = ic42 is (await GetIntAsync(99))
    return a1.ToString() + ":" + a2.ToString() + ":" + a3.ToString() + ":" + a4.ToString()
}

// Finding 1: object-only union with NaN/-0.0 and IComparable-only union with TryGetValue(out IComparable) matching int 42.
let objNan = ObjectOnlyUnion(float64.NaN)
let objZero = ObjectOnlyUnion(0.0)
let icOnly = IComparableOnlyUnion(42)
Console.WriteLine(
    "r4f1:" +
        (objNan is float64.NaN).ToString() +
        ":" +
        (objZero is -0.0).ToString() +
        ":" +
        (icOnly is 42).ToString() +
        ":" +
        (icOnly is 99).ToString() +
        "|" +
        RunAsyncChecks().GetAwaiter().GetResult()
)

// Finding 2: duplicate case types U(byte) + U(in byte) and ByValOrInUnion with constant and relational patterns.
let bOne ByteByValOrInUnion = 1
let bvSeven ByValOrInUnion = 7
Console.WriteLine(
    "r4f2:" +
        (bOne is 1).ToString() +
        ":" +
        (bOne is 2).ToString() +
        ":" +
        (bOne is > 0).ToString() +
        ":" +
        (bvSeven is > 0).ToString()
)

// Finding 4: imported Take(ByteOrStringUnion) accepts constant-adapted literal 1 -> byte.
Console.WriteLine("r4f4:" + UnionApi.TakeByteOrString(1))

// Finding 5: imported Take(ShortOrUShortUnion) selects short over ushort for a byte variable.
let bVal uint8 = 5
let suLocal ShortOrUShortUnion = bVal
Console.WriteLine("r4f5:" + suLocal.Tag + ":" + UnionApi.TakeShortOrUShort(bVal))
`, "consumer-round4-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "r4f1:False:True:True:False|False:True:True:False\nr4f2:True:False:True:True\nr4f4:byte:1\nr4f5:short:5:short:5\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_Round5Findings_ImplicitOpOverAmbiguousCasesAndOpenGenericConst_Verified() {
        using let env = UnionInteropEnv("cs15-round5-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import System.Threading.Tasks
import UnionFixture6366

func Match[T](u FastResult[T, string], expected T) bool -> u is (expected)

async func EchoAsync[T](value T) Task[T] {
    await Task.Yield()
    return value
}

async func MatchAsync[T](u FastResult[T, string], expected T) Task[bool] -> u is (await EchoAsync[T](expected))

// Round-5 Finding 1: explicit implicit operator AB -> U beats ambiguous union cases IA / IB in both assignment and imported calls.
let ab = ImplAB()
let localU AmbiguousWithImplicitOpUnion = ab
Console.WriteLine("r5f1:" + localU.Tag + ":" + UnionApi.TakeAmbiguousWithOp(ab))

// Round-5 Finding 2: open generic Match[T] and MatchAsync[T] box T cleanly for value and reference instantiations (ILVerify clean).
let rInt FastResult[int32, string] = 42
let rErr FastResult[int32, string] = "err"
let rex = Dog("Rex")
let rDog FastResult[Dog, string] = rex
Console.WriteLine(
    "r5f2:" +
        Match[int32](rInt, 42).ToString() +
        ":" +
        Match[int32](rInt, 99).ToString() +
        ":" +
        Match[int32](rErr, 42).ToString() +
        ":" +
        Match[Dog](rDog, rex).ToString() +
        "|" +
        MatchAsync[int32](rInt, 42).GetAwaiter().GetResult().ToString() +
        ":" +
        MatchAsync[int32](rErr, 42).GetAwaiter().GetResult().ToString() +
        ":" +
        MatchAsync[Dog](rDog, rex).GetAwaiter().GetResult().ToString()
)
`, "consumer-round5-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "r5f1:from-op-implicit:from-op-implicit\nr5f2:True:False:False:True|True:False:True\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_Round6Findings_ExprTreeGenericFactoryByteIntIdentityGuidConstAndInheritedValue_Verified() {
        using let env = UnionInteropEnv("cs15-round6-fixes")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")
        let program = env.CompileGSharpNet11(`import System
import System.Linq.Expressions
import System.Threading.Tasks
import UnionFixture6366

func MakeProviderExpr[T]() Expression[Func[T, ProviderUnion[T]]] -> (x T) -> x

async func GetGuidAsync(g Guid) Task[Guid] {
    await Task.Yield()
    return g
}

async func TestAsyncGuidConst() Task[string] {
    let g1 GuidTryGetUnion = Guid.Empty
    let g2 GuidTryGetUnion = "nope"
    let v1 GuidValueOnlyUnion = Guid.Empty
    let v2 GuidValueOnlyUnion = "nope"
    let a1 = g1 is (await GetGuidAsync(Guid.Empty))
    let a2 = g2 is (await GetGuidAsync(Guid.Empty))
    let a3 = v1 is (await GetGuidAsync(Guid.Empty))
    let a4 = v2 is (await GetGuidAsync(Guid.Empty))
    return a1.ToString() + ":" + a2.ToString() + ":" + a3.ToString() + ":" + a4.ToString()
}

// Round-6 Finding 1: expression-tree lambda returning ProviderUnion[T] preserves generic container and exact selected factory.
let intExpr = MakeProviderExpr[int32]()
let intFn = intExpr.Compile()
let intRes = intFn(55)
let strExpr = MakeProviderExpr[string]()
let strFn = strExpr.Compile()
let strRes = strFn("hi")
let exExpr = MakeProviderExpr[Exception]()
let exFn = exExpr.Compile()
let exRes = exFn(InvalidOperationException("boom"))
Console.WriteLine(
    "r6f1:" +
        (switch intRes { case n is int32: n.ToString()  case ex is Exception: ex.Message }) +
        ":" +
        (switch strRes { case s is string: s  case ex is Exception: ex.Message }) +
        ":" +
        (switch exRes { case ex is Exception: ex.Message })
)

// Round-6 Findings 2 & 3: U(byte) + U(int) prefers int32 identity for is 1 and is > 0; U(byte) + U(string) still adapts.
let biInt = ByteOrIntUnion(1)
let biByte = ByteOrIntUnion(uint8(1))
let bsByte = ByteOrStringUnion(uint8(1))
Console.WriteLine(
    "r6f23:" +
        (biInt is 1).ToString() +
        ":" +
        (biInt is > 0).ToString() +
        ":" +
        (biByte is uint8(1)).ToString() +
        ":" +
        (bsByte is 1).ToString() +
        ":" +
        (bsByte is > 0).ToString()
)

// Round-6 Finding 4: non-primitive struct Guid constant patterns (TryGetValue and Value-only, sync and async, ILVerify clean).
let gtHit GuidTryGetUnion = Guid.Empty
let gtMiss GuidTryGetUnion = Guid.NewGuid()
let gtStr GuidTryGetUnion = "str"
let gvHit GuidValueOnlyUnion = Guid.Empty
let gvMiss GuidValueOnlyUnion = Guid.NewGuid()
Console.WriteLine(
    "r6f4:" +
        (gtHit is (Guid.Empty)).ToString() +
        ":" +
        (gtMiss is (Guid.Empty)).ToString() +
        ":" +
        (gtStr is (Guid.Empty)).ToString() +
        ":" +
        (gvHit is (Guid.Empty)).ToString() +
        ":" +
        (gvMiss is (Guid.Empty)).ToString() +
        "|" +
        TestAsyncGuidConst().GetAwaiter().GetResult()
)

// Round-6 Finding 5: inherited Value/HasValue declared as TVal/THas on GenericValueBase<object?, bool>.
let iv InheritedGenericValueUnion = 77
Console.WriteLine("r6f5:" + (switch iv { case n is int32: n.ToString()  case s is string: s }))
`, "consumer-round6-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "r6f1:55:hi:boom\nr6f23:True:True:True:True:True\nr6f4:True:False:False:True:False|True:False:True:False\nr6f5:77\n",
            env.RunExecutable(program)
        )
    }

    @Fact
    func ImportedCSharp15Unions_Round7Findings_RecursiveRelObjectUnionShadowedLoopAndBridgedGeneric_Verified() {
        using let env = UnionInteropEnv("round7-findings")
        let csLib = env.CompileCSharp15(UnionFixtureSource, "UnionFixture6366")

        let program = env.CompileGSharpNet11(`
import System
import UnionFixture6366

// Round-7 Finding 1: recursive class union U(U) + U(int) with u is == otherU does not stack-overflow.
let leaf = SelfRecursiveClassUnion(5)
let wrapped = SelfRecursiveClassUnion(leaf)
let other = SelfRecursiveClassUnion(6)
Console.WriteLine(
    "r7f1:" +
        (wrapped is == leaf).ToString() +
        ":" +
        (wrapped is != other).ToString() +
        ":" +
        (leaf is == 5).ToString()
)

// Round-7 Finding 2 & Round-8: [Union] struct U(object) allows implicit assignment and imported call from object,
// while [Union] struct U<T> with implicit operator U<T>(T) prefers the implicit operator over the constructor,
// and explicit cast[...](obj) still unboxes.
let rawObj object = "hello-obj"
let fromAssign ObjectCaseStructUnion = rawObj
let fromCall = ObjectCaseStructUnionApi.Take(rawObj)
let boxedUnion object = ObjectCaseStructUnion(42)
let unboxed = cast[ObjectCaseStructUnion](boxedUnion)
let fromOp GenericObjOpUnion[object] = rawObj
let boxedOp object = GenericObjOpUnion[object]("ctor-val")
let unboxedOp = cast[GenericObjOpUnion[object]](boxedOp)
Console.WriteLine(
    "r7f2:" +
        (fromAssign.Value?.ToString() ?? "nil") +
        ":" +
        fromCall +
        ":" +
        (unboxed.Value?.ToString() ?? "nil") +
        ":" +
        (unboxed.Value is ObjectCaseStructUnion).ToString() +
        ":" +
        fromOp.Path +
        ":" +
        (fromOp.Value?.ToString() ?? "nil") +
        ":" +
        unboxedOp.Path +
        ":" +
        (unboxedOp.Value?.ToString() ?? "nil")
)

// Round-7 Finding 4: generic union implementing IUnionMembers through a generic interface or base class.
let ib InterfaceBridgedGenericUnion[int32] = 99
let bb BaseBridgedGenericUnion[string] = "bridged"
Console.WriteLine(
    "r7f4:" +
        (switch ib { case n is int32: n.ToString()  case s is string: s }) +
        ":" +
        (switch bb { case s is string: s  case n is int32: n.ToString() })
)
`, "consumer-round7-fixes", executable: true, []string{csLib})
        IlVerifier.Verify(program, []string{csLib})
        Assert.Equal(
            "r7f1:True:True:True\nr7f2:hello-obj:hello-obj:42:False:op:hello-obj:ctor:ctor-val\nr7f4:99:bridged\n",
            env.RunExecutable(program)
        )

        // Round-7 Finding 3: entry-scope int variable shadowing a global-namespace union type U in a loop `case U:`
        // binds a constant pattern (calling the mutating union accessor) and must invalidate global narrowing (GS0158).
        let shadowLib = env.CompileCSharp15(`#nullable enable
using System;
using System.Runtime.CompilerServices;

[Union]
public struct ShadowedMutUnion {
    private readonly int _v;
    private readonly Action _onAccess;
    public ShadowedMutUnion(int v, Action onAccess) { _v = v; _onAccess = onAccess; }
    public ShadowedMutUnion(int v) { _v = v; _onAccess = () => { }; }
    public object? Value {
        get {
            _onAccess();
            return _v;
        }
    }
}

namespace ShadowHelper {
    public static class ShadowFactory {
        public static ShadowedMutUnion Make(int v) => new ShadowedMutUnion(v);
    }
}
`, "ShadowedMutUnionLib")

        let (shadowFailCode, shadowFailOutput) = env.TryCompileGSharpNet11(`
import System
import ShadowHelper

var sharedText string? = "ok"

func LoopShadowedBad() int32 {
    let u = ShadowFactory.Make(1)
    let ShadowedMutUnion = 1
    var total = 0
    if sharedText != nil {
        for var i = 0; i < 2; i++ {
            total += sharedText.Length
            switch u {
                case ShadowedMutUnion: { total += 1 }
                default: { }
            }
        }
    }
    return total
}
let _ = LoopShadowedBad()
`, "consumer-round7-shadow-fail", executable: true, []string{shadowLib})
        Assert.NotEqual(0, shadowFailCode)
        Assert.Contains("GS0158", shadowFailOutput)

        // Non-shadowed self-type test in a loop preserves global narrowing cleanly.
        let shadowOkExe = env.CompileGSharpNet11(`
import System
import UnionFixture6366

var sharedText string? = "ok"

func LoopSelfTypeOk(u CountingUnion) int32 {
    var total = 0
    if sharedText != nil {
        for var i = 0; i < 2; i++ {
            total += sharedText.Length
            switch u {
                case _ is CountingUnion: { total += 1 }
            }
        }
    }
    return total
}
let _ = LoopSelfTypeOk(1)
`, "consumer-round7-shadow-ok", executable: true, []string{csLib})
        IlVerifier.Verify(shadowOkExe, []string{csLib})
    }

    private const UnionFixtureSource string = `#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace UnionFixture6366 {
    public sealed record Cat(string Name);
    public sealed record Dog(string Name);

    public union Pet(Cat, Dog);
    public union Result<T, E>(T, E);
    public union MaybePet(Cat?, Dog);
    public union NullableIntOrStr(int?, string);

    public interface IA { }
    public interface IB { }
    public sealed class ImplAB : IA, IB { }
    public union AmbiguousUnion(IA, IB);

    public struct OnlyIUnion : IUnion {
        public OnlyIUnion(Cat c) => Value = c;
        public OnlyIUnion(Dog d) => Value = d;
        public object? Value { get; }
    }

    [Union]
    public struct FastIntOrString {
        private readonly int _tag;
        private readonly int _intVal;
        private readonly string? _strVal;

        public FastIntOrString(int value) { _tag = 1; _intVal = value; _strVal = null; }
        public FastIntOrString(string value) { _tag = 2; _intVal = 0; _strVal = value; }

        public object? Value => _tag switch { 1 => _intVal, 2 => _strVal, _ => null };
        public bool HasValue => _tag != 0;
        public bool TryGetValue(out int value) { value = _intVal; return _tag == 1; }
        public bool TryGetValue(out string value) { value = _strVal!; return _tag == 2; }
    }

    [Union]
    public struct CountingUnion {
        public static int ValueCalls;
        public static int HasValueCalls;
        public static int TryGetIntCalls;
        public static int TryGetStringCalls;

        public static void ResetCounters() {
            ValueCalls = 0;
            HasValueCalls = 0;
            TryGetIntCalls = 0;
            TryGetStringCalls = 0;
        }

        private readonly int _tag;
        private readonly int _intVal;
        private readonly string? _strVal;

        public CountingUnion(int value) { _tag = 1; _intVal = value; _strVal = null; }
        public CountingUnion(string value) { _tag = 2; _intVal = 0; _strVal = value; }

        public object? Value {
            get {
                ValueCalls++;
                return _tag switch { 1 => _intVal, 2 => _strVal, _ => null };
            }
        }

        public bool HasValue {
            get {
                HasValueCalls++;
                return _tag != 0;
            }
        }

        public bool TryGetValue(out int value) {
            TryGetIntCalls++;
            value = _intVal;
            return _tag == 1;
        }

        public bool TryGetValue(out string value) {
            TryGetStringCalls++;
            value = _strVal!;
            return _tag == 2;
        }
    }

    [Union]
    public struct InParamUnion {
        public InParamUnion(in Guid value) => Value = value;
        public InParamUnion(string value) => Value = value;
        public object? Value { get; }
    }

    [Union]
    public struct ProviderStructUnion : ProviderStructUnion.IUnionMembers {
        private readonly object? _value;
        private ProviderStructUnion(object? value) => _value = value;
        public interface IUnionMembers {
            public static ProviderStructUnion Create(int value) => new ProviderStructUnion(value);
            public static ProviderStructUnion Create(string value) => new ProviderStructUnion(value);
            public object? Value { get; }
        }
        object? IUnionMembers.Value => _value;
    }

    [Union]
    public struct OpPrecedenceUnion {
        public OpPrecedenceUnion(int value) { Value = value; Tag = "from-union-ctor"; }
        public OpPrecedenceUnion(string value) { Value = value; Tag = "from-union-ctor"; }
        private OpPrecedenceUnion(object? value, string tag) { Value = value; Tag = tag; }
        public object? Value { get; }
        public string Tag { get; }
        public static implicit operator OpPrecedenceUnion(int value) => new OpPrecedenceUnion(value, "from-op-implicit");
    }

    [Union]
    public struct OpExplicitUnion {
        public OpExplicitUnion(int value) { Value = value; Tag = "from-union-ctor"; }
        public OpExplicitUnion(string value) { Value = value; Tag = "from-union-ctor"; }
        private OpExplicitUnion(object? value, string tag) { Value = value; Tag = tag; }
        public object? Value { get; }
        public string Tag { get; }
        public static explicit operator OpExplicitUnion(int value) => new OpExplicitUnion(value, "from-op-explicit");
    }

    [Union]
    public struct FastResult<T, E> {
        private readonly int _tag;
        private readonly T _ok;
        private readonly E _err;

        public FastResult(T value) { _tag = 1; _ok = value; _err = default!; }
        public FastResult(E value) { _tag = 2; _ok = default!; _err = value; }

        public object? Value => _tag switch { 1 => _ok, 2 => _err, _ => null };
        public bool HasValue => _tag != 0;
        public bool TryGetValue(out T value) { value = _ok; return _tag == 1; }
        public bool TryGetValue(out E value) { value = _err; return _tag == 2; }
    }

    [Union]
    public class ClassUnion {
        private ClassUnion() { Value = null; }
        public ClassUnion(int value) => Value = value;
        public ClassUnion(string value) => Value = value;
        public object? Value { get; }
        public static ClassUnion Empty() => new ClassUnion();
    }

    [Union]
    public class ProviderUnion<T> : ProviderUnion<T>.IUnionMembers {
        private object? _value;
        public interface IUnionMembers {
            public static ProviderUnion<T> Create(T value) => new ProviderUnion<T> { _value = value };
            public static ProviderUnion<T> Create(Exception value) => new ProviderUnion<T> { _value = value };
            public object? Value { get; }
        }
        object? IUnionMembers.Value => _value;
    }

    public static class UnionApi {
        public static string DescribePet(Pet p) => p switch {
            Cat c => "Cat:" + c.Name,
            Dog d => "Dog:" + d.Name,
        };

        public static string DescribeNullablePet(Pet? p) => p switch {
            Cat c => "Cat:" + c.Name,
            Dog d => "Dog:" + d.Name,
            null => "null",
        };

        public static string Overloaded(Cat c) => "exact-cat";
        public static string Overloaded(Pet p) => "union-pet";
        public static string TakeRecA(RecA a) => a.Value?.ToString() ?? "null";
        public static string TakeByValOrIn(ByValOrInUnion u) => u.Tag;
        public static string TakeByteOrString(ByteOrStringUnion u) => u.Tag;
        public static string TakeShortOrUShort(ShortOrUShortUnion u) => u.Tag;
        public static string TakeAmbiguousWithOp(AmbiguousWithImplicitOpUnion u) => u.Tag;
    }

    [Union]
    public struct AmbiguousWithImplicitOpUnion {
        public AmbiguousWithImplicitOpUnion(IA a) { Value = a; Tag = "from-ia"; }
        public AmbiguousWithImplicitOpUnion(IB b) { Value = b; Tag = "from-ib"; }
        private AmbiguousWithImplicitOpUnion(object? value, string tag) { Value = value; Tag = tag; }
        public object? Value { get; }
        public string Tag { get; }
        public static implicit operator AmbiguousWithImplicitOpUnion(ImplAB ab) => new AmbiguousWithImplicitOpUnion(ab, "from-op-implicit");
    }

    [Union]
    public struct ByteOrIntUnion {
        public ByteOrIntUnion(byte value) => Value = value;
        public ByteOrIntUnion(int value) => Value = value;
        public object? Value { get; }
    }

    [Union]
    public struct GuidTryGetUnion {
        private readonly int _tag;
        private readonly Guid _guidVal;
        private readonly string? _strVal;
        public GuidTryGetUnion(Guid value) { _tag = 1; _guidVal = value; _strVal = null; }
        public GuidTryGetUnion(string value) { _tag = 2; _guidVal = default; _strVal = value; }
        public object? Value => _tag switch { 1 => _guidVal, 2 => _strVal, _ => null };
        public bool HasValue => _tag != 0;
        public bool TryGetValue(out Guid value) { value = _guidVal; return _tag == 1; }
        public bool TryGetValue(out string value) { value = _strVal!; return _tag == 2; }
    }

    [Union]
    public struct GuidValueOnlyUnion {
        public GuidValueOnlyUnion(Guid value) => Value = value;
        public GuidValueOnlyUnion(string value) => Value = value;
        public object? Value { get; }
    }

    public class GenericValueBase<TVal, THas> {
        protected object? _value;
        public TVal Value => (TVal)_value!;
        public THas HasValue => (THas)(object)(_value != null);
    }

    [Union]
    public class InheritedGenericValueUnion : GenericValueBase<object?, bool> {
        public InheritedGenericValueUnion(int value) { _value = value; }
        public InheritedGenericValueUnion(string value) { _value = value; }
    }

    [Union]
    public struct ObjectOnlyUnion {
        public ObjectOnlyUnion(object value) => Value = value;
        public object? Value { get; }
    }

    [Union]
    public struct IComparableOnlyUnion {
        private readonly IComparable? _value;
        public IComparableOnlyUnion(IComparable value) => _value = value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out IComparable value) {
            if (_value != null) { value = _value; return true; }
            value = default!;
            return false;
        }
    }

    [Union]
    public struct ByteByValOrInUnion {
        public ByteByValOrInUnion(byte value) { Value = value; Tag = "by-val:" + value; }
        public ByteByValOrInUnion(in byte value) { Value = value; Tag = "by-in:" + value; }
        public ByteByValOrInUnion(string value) { Value = value; Tag = "str:" + value; }
        public object? Value { get; }
        public string Tag { get; }
    }

    [Union]
    public struct ByteOrStringUnion {
        public ByteOrStringUnion(byte value) { Value = value; Tag = "byte:" + value; }
        public ByteOrStringUnion(string value) { Value = value; Tag = "str:" + value; }
        public object? Value { get; }
        public string Tag { get; }
    }

    [Union]
    public struct ShortOrUShortUnion {
        public ShortOrUShortUnion(short value) { Value = value; Tag = "short:" + value; }
        public ShortOrUShortUnion(ushort value) { Value = value; Tag = "ushort:" + value; }
        public object? Value { get; }
        public string Tag { get; }
    }

    [Union]
    public struct IComparableTryGetUnion {
        private readonly IComparable? _value;
        public IComparableTryGetUnion(int value) => _value = value;
        public IComparableTryGetUnion(double value) => _value = value;
        public IComparableTryGetUnion(IComparable value) => _value = value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out IComparable value) {
            if (_value != null) { value = _value; return true; }
            value = default!;
            return false;
        }
    }

    [Union]
    public struct ObjectTryGetUnion {
        private readonly object? _value;
        public ObjectTryGetUnion(int value) => _value = value;
        public ObjectTryGetUnion(object value) => _value = value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out object value) {
            if (_value != null) { value = _value; return true; }
            value = default!;
            return false;
        }
    }

    [Union]
    public struct ByValOrInUnion {
        public ByValOrInUnion(int value) { Value = value; Tag = "by-val"; }
        public ByValOrInUnion(in int value) { Value = value; Tag = "by-in"; }
        public ByValOrInUnion(string value) { Value = value; Tag = "str"; }
        public object? Value { get; }
        public string Tag { get; }
    }

    [Union]
    public struct LoggedConstUnion {
        private readonly int _tag;
        private readonly int _intVal;
        private readonly string? _strVal;
        public LoggedConstUnion(int value) { _tag = 1; _intVal = value; _strVal = null; }
        public LoggedConstUnion(string value) { _tag = 2; _intVal = 0; _strVal = value; }
        public object? Value => _tag switch { 1 => _intVal, 2 => _strVal, _ => null };
        public bool HasValue => _tag != 0;
        public bool TryGetValue(out int value) {
            OrderLog.Add("accessor");
            value = _intVal;
            return _tag == 1;
        }
        public bool TryGetValue(out string value) {
            OrderLog.Add("accessor");
            value = _strVal!;
            return _tag == 2;
        }
    }

    [Union]
    public struct ByteOrLongUnion {
        public ByteOrLongUnion(byte value) { Value = value; Tag = "byte"; }
        public ByteOrLongUnion(long value) { Value = value; Tag = "long"; }
        public object? Value { get; }
        public string Tag { get; }
    }

    [Union]
    public class NullablePayloadClassUnion {
        private NullablePayloadClassUnion() => Value = null;
        public NullablePayloadClassUnion(string? value) => Value = value;
        public NullablePayloadClassUnion(int value) => Value = value;
        public object? Value { get; }
        public static NullablePayloadClassUnion Empty() => new NullablePayloadClassUnion();
    }

    [Union]
    public class RecA {
        public RecA(RecB b) => Value = b;
        public object? Value { get; }
    }

    [Union]
    public class RecB {
        public RecB(RecA a) => Value = a;
        public object? Value { get; }
    }

    [Union]
    public struct NullableOutTryGetUnion {
        private readonly object? _value;
        public NullableOutTryGetUnion(int? value) => _value = value;
        public NullableOutTryGetUnion(string value) => _value = value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out int? value) {
            if (_value is int i) { value = i; return true; }
            value = null;
            return false;
        }
    }

    public interface IGenericProviderFactory<TUnion, TCase> {
        public static TUnion Create(TCase value) => (TUnion)Activator.CreateInstance(typeof(TUnion), value)!;
        public object? Value { get; }
    }

    [Union]
    public class InheritedProviderUnion : InheritedProviderUnion.IUnionMembers {
        private readonly object? _value;
        public InheritedProviderUnion(int value) => _value = value;
        private InheritedProviderUnion(object? value) => _value = value;
        public interface IUnionMembers : IGenericProviderFactory<InheritedProviderUnion, int> {
            public static InheritedProviderUnion Create(string value) => new InheritedProviderUnion(value);
        }
        object? IGenericProviderFactory<InheritedProviderUnion, int>.Value => _value;
    }

    public class GenericTryGetBase<T> {
        protected object? _value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out T value) {
            if (_value is T typed) { value = typed; return true; }
            value = default!;
            return false;
        }
    }

    [Union]
    public class InheritedTryGetUnion : GenericTryGetBase<string> {
        public InheritedTryGetUnion(string s) { _value = s; }
        public InheritedTryGetUnion(int i) { _value = i; }
    }

    [Union]
    public class GenericInheritedTryGet<T> : GenericTryGetBase<T> {
        public GenericInheritedTryGet(T value) { _value = value; }
        public GenericInheritedTryGet(string s) { _value = s; }
    }

    public static class OrderLog {
        private static readonly System.Collections.Generic.List<string> _items = new();
        public static void Clear() => _items.Clear();
        public static void Add(string item) => _items.Add(item);
        public static string Read() => string.Join(",", _items);
    }

    public readonly struct CustomEq {
        public int Code { get; }
        public CustomEq(int code) => Code = code;
        public static bool operator ==(CustomEq a, CustomEq b) {
            OrderLog.Add("op_eq");
            return a.Code == b.Code;
        }
        public static bool operator !=(CustomEq a, CustomEq b) => !(a == b);
        public override bool Equals(object? obj) => obj is CustomEq other && Code == other.Code;
        public override int GetHashCode() => Code;
    }

    [Union]
    public struct LoggedEqUnion {
        private readonly object? _value;
        public LoggedEqUnion(CustomEq eq) => _value = eq;
        public LoggedEqUnion(string s) => _value = s;
        public object? Value {
            get {
                OrderLog.Add("accessor");
                return _value;
            }
        }
    }

    [Union]
    public class SelfRecursiveClassUnion {
        public SelfRecursiveClassUnion(SelfRecursiveClassUnion inner) => Value = inner;
        public SelfRecursiveClassUnion(int n) => Value = n;
        public object? Value { get; }
    }

    [Union]
    public struct ObjectCaseStructUnion {
        public ObjectCaseStructUnion(object value) => Value = value;
        public ObjectCaseStructUnion(int value) => Value = value;
        public object? Value { get; }
    }

    public static class ObjectCaseStructUnionApi {
        public static string Take(ObjectCaseStructUnion u) => u.Value?.ToString() ?? "nil";
    }

    [Union]
    public struct GenericObjOpUnion<T> {
        public GenericObjOpUnion(T value) { Value = value; Path = "ctor"; }
        private GenericObjOpUnion(object? value, string path) { Value = value; Path = path; }
        public static implicit operator GenericObjOpUnion<T>(T value) => new GenericObjOpUnion<T>(value, "op");
        public object? Value { get; }
        public string Path { get; }
    }

    public interface IBridgeProvider<T> : InterfaceBridgedGenericUnion<T>.IUnionMembers { }

    [Union]
    public class InterfaceBridgedGenericUnion<T> : IBridgeProvider<T> {
        private readonly object? _value;
        private InterfaceBridgedGenericUnion(object? value) => _value = value;
        public interface IUnionMembers {
            public static InterfaceBridgedGenericUnion<T> Create(T value) => new InterfaceBridgedGenericUnion<T>(value);
            public static InterfaceBridgedGenericUnion<T> Create(string value) => new InterfaceBridgedGenericUnion<T>(value);
            public object? Value { get; }
        }
        public object? Value => _value;
    }

    public abstract class BaseBridgeProvider<T> : BaseBridgedGenericUnion<T>.IUnionMembers {
        protected object? _value;
        public object? Value => _value;
    }

    [Union]
    public class BaseBridgedGenericUnion<T> : BaseBridgeProvider<T> {
        private BaseBridgedGenericUnion(object? value) { _value = value; }
        public interface IUnionMembers {
            public static BaseBridgedGenericUnion<T> Create(T value) => new BaseBridgedGenericUnion<T>(value);
            public static BaseBridgedGenericUnion<T> Create(int value) => new BaseBridgedGenericUnion<T>(value);
            public object? Value { get; }
        }
    }
}
`

    private const ObliviousUnionFixtureSource string = `#nullable disable
using System;
using System.Runtime.CompilerServices;

namespace ObliviousUnion6366 {
    public sealed class OblivCat { }
    public sealed class OblivDog { }

    [Union]
    public struct ObliviousPet {
        public ObliviousPet(OblivCat c) => Value = c;
        public ObliviousPet(OblivDog d) => Value = d;
        public object Value { get; }
    }
}
`

    private class UnionInteropEnv : IDisposable {
        internal init(prefix string) {
            DirectoryPath = Path.Combine(
                Path.GetTempPath(),
                "gsharp-union-interop-" + prefix + "-" + Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(DirectoryPath)
            Net11RefPaths = LocateNet11ReferencePaths()
            CscPath = LocateNet11CscDll()
        }

        internal prop DirectoryPath string
        internal prop Net11RefPaths[]string
        internal prop CscPath string

        internal func CompileCSharp15(source string, assemblyName string, nullableEnable bool = true) string {
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            let sourcePath = Path.Combine(DirectoryPath, assemblyName + ".cs")
            let rspPath = Path.Combine(DirectoryPath, assemblyName + ".rsp")
            File.WriteAllText(sourcePath, source)
            let lines = List[string]{
                "-target:library",
                "-langversion:15",
                if nullableEnable {
                    "-nullable:enable"
                } else {
                    "-nullable:disable"
                },
                "-deterministic",
                "-out:\"" + outputPath + "\""
            }
            for refPath in Net11RefPaths {
                lines.Add("-r:\"" + refPath + "\"")
            }
            lines.Add("\"" + sourcePath + "\"")
            File.WriteAllLines(rspPath, lines)
            let (code, output) = RunDotnet("exec \"" + CscPath + "\" @\"" + rspPath + "\"")
            Assert.True(code == 0, "csc failed:\n" + output)
            return outputPath
        }

        internal func CompileGSharpNet11(source string, name string, executable bool, references[]string) string {
            let (code, output) = TryCompileGSharpNet11(source, name, executable, references)
            Assert.True(code == 0, output)
            let outPath = Path.Combine(DirectoryPath, name + ".dll")
            if executable {
                WriteRuntimeConfig(outPath)
            }
            return outPath
        }

        internal func TryCompileGSharpNet11(source string, name string, executable bool, references[]string)(
            Code int32,
            Output string
        ) {
            let sourceFile = Path.Combine(DirectoryPath, name + ".gs")
            File.WriteAllText(sourceFile, source)
            let args = List[string]{
                "/out:" + Path.Combine(DirectoryPath, name + ".dll"),
                if executable {
                    "/target:exe"
                } else {
                    "/target:library"
                },
                "/targetframework:net11.0"
            }
            for refPath in Net11RefPaths {
                args.Add("/r:" + refPath)
            }
            for r in references {
                args.Add("/r:" + r)
            }
            args.Add(sourceFile)
            using let output = StringWriter()
            let stdout = Console.Out
            let stderr = Console.Error
            Console.SetOut(output)
            Console.SetError(output)
            try {
                return (Program.Main(args.ToArray()), output.ToString())
            } finally {
                Console.SetOut(stdout)
                Console.SetError(stderr)
            }
        }

        internal func RunExecutable(executablePath string) string {
            let (code, output) = RunDotnet("\"" + executablePath + "\"")
            Assert.True(code == 0, output)
            return output
        }

        func Dispose() {
            try {
                if Directory.Exists(DirectoryPath) {
                    Directory.Delete(DirectoryPath, recursive: true)
                }
            } catch { }
        }

        private func WriteRuntimeConfig(assemblyPath string) {
            let configPath = Path.ChangeExtension(assemblyPath, ".runtimeconfig.json")
            File.WriteAllText(configPath, `{
  "runtimeOptions": {
    "tfm": "net11.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "11.0.0"
    }
  }
}`)
        }

        private func RunDotnet(arguments string)(Code int32, Output string) {
            let info = ProcessStartInfo("dotnet", arguments){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
            using let process = Process.Start(info)!!
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            process.WaitForExit()
            return (process.ExitCode, ProgramOutput.Text(stdout + stderr))
        }

        shared {
            private func CandidateDotnetRoots() List[string] {
                let candidates = List[string]()
                let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
                if !string.IsNullOrEmpty(dotnetRoot) {
                    candidates.Add(dotnetRoot)
                }
                let processPath = Environment.ProcessPath
                if !string.IsNullOrEmpty(processPath) {
                    let processDir = Path.GetDirectoryName(processPath)
                    if !string.IsNullOrEmpty(processDir) {
                        candidates.Add(processDir)
                    }
                }
                candidates.Add("/usr/local/share/dotnet")
                candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
                candidates.Add("/usr/share/dotnet")
                return candidates
            }

            private func LocateNet11ReferencePaths()[]string {
                for root in CandidateDotnetRoots() {
                    let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                    if !Directory.Exists(packRoot) {
                        continue
                    }
                    for dir in Directory.GetDirectories(packRoot, "11.*").OrderByDescending(
                        (d string) -> d,
                        StringComparer.Ordinal
                    ) {
                        let refDir = Path.Combine(dir, "ref", "net11.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
            }

            private func LocateNet11CscDll() string {
                for root in CandidateDotnetRoots() {
                    let sdkRoot = Path.Combine(root, "sdk")
                    if !Directory.Exists(sdkRoot) {
                        continue
                    }
                    for dir in Directory.GetDirectories(sdkRoot, "11.*").OrderByDescending(
                        (d string) -> d,
                        StringComparer.Ordinal
                    ) {
                        let csc = Path.Combine(dir, "Roslyn", "bincore", "csc.dll")
                        if File.Exists(csc) {
                            return csc
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 csc.dll.")
            }
        }
    }
}
