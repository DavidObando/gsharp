// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Symbols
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
            return (process.ExitCode, stdout + stderr)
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
