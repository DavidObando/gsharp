// <copyright file="Issue6248NonNullableValueNullConditionalEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

/// Issue #6248: non-nullable value-type receivers in null-conditional accesses
/// (`?.` / `?[]`) must verify strictly under ILVerify and execute their
/// member/index access once without a `brtrue` over a struct slot or a falsy
/// zero-value branch.
class Issue6248NonNullableValueNullConditionalEmitTests {
    @Fact
    func GenericConditionalCalls_MutateByValueParameterAndLet() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading.Tasks
interface ICounter {
    func Bump(n int32);
    func Apply(amount () -> Task[int32]);
    func Read() int32;
}
struct Counter : ICounter {
    var count int32
    init(n int32) { count = n }
    func Bump(n int32) { count += n }
    func Apply(amount () -> Task[int32]) { count += amount().GetAwaiter().GetResult() }
    func Read() int32 -> count
}
async func Two() Task[int32] {
    await Task.Yield()
    return 2
}
func Check[T ICounter](parameter T, initial T) {
    let local = initial
    parameter?.Bump(2)
    local?.Apply(async () -> await Two())
    Console.Write("${parameter.Read()}:${local.Read()}")
}
Check(Counter(1), Counter(1))
`, "ConditionalReceiverStorage", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("3:3"), fixture.RunBytes(program))
    }

    @Fact
    func GenericFieldIndexerAndConditionalCall_PreserveStructStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
interface IBump {
    func Bump(by int32);
    prop this[i int32] int32 { get; set }
    prop P int32 { get; set }
}
struct Step : IBump {
    prop P int32
    prop this[i int32] int32 {
        get -> P - i
        set -> P = value + i
    }
    func Bump(by int32) { P += by }
}
class ReferenceStep : IBump {
    prop P int32
    prop this[i int32] int32 {
        get -> P - i
        set -> P = value + i
    }
    init(p int32) { P = p }
    func Bump(by int32) { P += by }
}
class Box[T IBump] {
    var F T
    init(t T) { F = t }
    func Run() {
        F[1] = 3
        Console.Write(F.P)
        F[1] += 4
        Console.Write(F.P)
        F?.Bump(2)
        Console.Write(F.P)
    }
}
func Replace[T](ref slot T, next T) int32 {
    slot = next
    return 2
}
func Apply[T IBump](ref slot T, next T) {
    slot?.Bump(Replace(&slot, next))
}
Box[Step](Step{}).Run()
var value = Step{P: 1}
Apply(&value, Step{P: 10})
let original = ReferenceStep(1)
var reference = original
Apply(&reference, ReferenceStep(10))
var absent = default(ReferenceStep)
Apply(&absent, ReferenceStep(10))
Console.WriteLine("|${value.P}:${original.P}:${reference.P}:${absent == nil}")
`, "GenericField6925", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("4810|12:3:10:True" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Fact
    func ConditionalReceiver_AcceptsCovariantArrayWithoutLosingValueStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
func Show[T](items []T) {
    for var i = 0; i < items.Length; i++ {
        Console.Write(items[i]?.ToString() ?? "")
        Console.Write(";")
    }
}
let names = []string?{"a", nil, "b"}
let widened = cast[[]object?](names)
Show(widened)
`, "ConditionalCovariantArray6925", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("a;;b;"), fixture.RunBytes(program))
    }

    @Fact
    func ConditionalReceiver_ReadsTemporarySpanOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
func Show[T](items []T) {
    var calls = 0
    let get = () -> {
        calls++
        return items
    }
    let span = Span[T](items)
    let a = get().AsSpan()[1]?.ToString()
    let b = Span[T](get())[1]?.ToString()
    let c = span.Slice(1)[0]?.ToString()
    let d = get().AsMemory().Span[1]?.ToString()
    let e = ReadOnlySpan[T](items)[1]?.ToString()
    let f = span[1]?.ToString()
    Console.Write("${a ?? "-"}:${b ?? "-"}:${c ?? "-"}:${d ?? "-"}:${e ?? "-"}:${f ?? "-"}:$calls;")
}
Show([]string?{"a", "b"})
Show([]string?{"a", nil})
Show([]int32{1, 2})
`, "ConditionalTemporarySpan6925", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("b:b:b:b:b:b:3;-:-:-:-:-:-:3;2:2:2:2:2:2:3;"), fixture.RunBytes(program))
    }

    @Fact
    func Repro_NonNullableNativeSliceVoidExtension_VerifiesAndRuns() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
func (self slice[int32]) Keep() { Console.Write("m") }
func Receiver() slice[int32] -> slice[int32]{1}
Receiver()?.Keep()`
        let program = fixture.Compile(source, "Repro6248", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("m"), fixture.RunBytes(program))
    }

    @Fact
    func NonNullableNativeSlice_MethodPropertyChainIndexAndNullableControls_VerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System

var calls = 0

func (self slice[int32]) Keep() { Console.Write("m") }
func (self slice[int32]) Get() int32 -> self[0] + 10
func (self readonly slice[int32]) ReadFirst() int32 -> self[0]

func NextSlice() slice[int32] {
    calls++
    return slice[int32]{7, 8}
}

class Holder {
    var Items slice[int32] = slice[int32]{3, 4}
}

func Run() {
    let directLen int32? = NextSlice()?.Length
    let directGet int32? = NextSlice()?.Get()
    let chainedRo int32? = NextSlice()?.AsReadOnly()?.Length
    let chainedRoGet int32? = NextSlice()?.AsReadOnly()?.ReadFirst()
    let viaHolder int32? = Holder()?.Items?.Length
    Holder()?.Items?.Keep()
    Console.Write("|")
    Console.Write(directLen)
    Console.Write("|")
    Console.Write(directGet)
    Console.Write("|")
    Console.Write(chainedRo)
    Console.Write("|")
    Console.Write(chainedRoGet)
    Console.Write("|")
    Console.Write(viaHolder)
    Console.Write("|")
    Console.Write(calls)

    let present slice[int32]? = slice[int32]{5}
    let absent slice[int32]? = nil
    present?.Keep()
    absent?.Keep()
    Console.Write("|")
    Console.Write(present?.Length ?? -1)
    Console.Write("|")
    Console.Write(absent?.Length ?? -1)
    Console.Write("|")
    Console.Write(present?[0] ?? -1)
    Console.Write("|")
    Console.Write(absent?[0] ?? -1)
}
Run()`
        let program = fixture.Compile(source, "SliceMatrix6248", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("m|2|17|2|7|2|4m|1|-1|5|-1"), fixture.RunBytes(program))
    }

    @Fact
    func NonNullableNativeSlice_NullConditionalIndex_EmitsGS0300_VerifiesAndRuns() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
var calls = 0
func Next() slice[int32] {
    calls++
    return slice[int32]{42, 99}
}
let hit int32? = Next()?[1]
Console.Write(hit)
Console.Write("|")
Console.Write(calls)`
        let (code, output) = fixture.TryCompile(source, "SliceIndex6248", executable: true)
        Assert.Equal(0, code)
        Assert.Contains("warning GS0300", output, StringComparison.Ordinal)
        let program = System.IO.Path.Combine(fixture.Directory, "SliceIndex6248.dll")
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("99|1"), fixture.RunBytes(program))
    }

    @Fact
    func SiblingNonNullableValueAndReferenceReceivers_VerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System

enum ZeroEnum {
    Zero;
    One
}

struct PairStruct {
    var Value int32
    var Items []int32
    func Keep() { Console.Write("s:" + Value.ToString()) }
    func Get() int32 -> Value
}

class RefBox {
    var Label string = "ref"
    func Get() string -> Label
}

func (self bytestring) KeepBytes() { Console.Write("b:" + self.Length.ToString()) }

func CheckStructGeneric[T struct](value T) string -> value?.ToString() ?? "nil"

shared class P {
    func Main() {
        let bs = b"hi"
        bs?.KeepBytes()
        Console.Write("|")
        Console.Write(bs?.Length ?? -1)
        Console.Write("|")

        let fixedArr [3]int32 = [3]int32{4, 5, 6}
        Console.Write(fixedArr?.Length ?? -1)
        Console.Write("|")
        Console.Write(fixedArr?[1] ?? -1)
        Console.Write("|")

        var ps = PairStruct{Value: 0, Items: []int32{1, 2}}
        ps?.Keep()
        Console.Write("|")
        Console.Write(ps?.Value ?? -1)
        Console.Write("|")
        Console.Write(ps?.Get() ?? -1)
        Console.Write("|")
        ps?.Items[0] = 9
        Console.Write(ps.Items[0])
        Console.Write("|")

        let zeroInt int32 = 0
        let falseBool bool = false
        let zeroEnum = ZeroEnum.Zero
        Console.Write(zeroInt?.ToString() ?? "NIL")
        Console.Write("|")
        Console.Write(falseBool?.ToString() ?? "NIL")
        Console.Write("|")
        Console.Write(zeroEnum?.ToString() ?? "NIL")
        Console.Write("|")

        let tup = (0, "ok")
        Console.Write(tup?.Item1 ?? -1)
        Console.Write("|")
        Console.Write(tup?.1 ?? "NIL")
        Console.Write("|")

        let sp = span[int32]([]int32{10, 20})
        sp?.Clear()
        Console.Write(sp?.Length ?? -1)
        Console.Write("|")
        Console.Write(sp[0])
        Console.Write("|")

        let rb = RefBox()
        Console.Write(rb?.Get() ?? "NIL")
        Console.Write("|")
        Console.Write("abc"?.Length ?? -1)
        Console.Write("|")
        Console.Write(CheckStructGeneric[int32](0))
    }
}`
        let (code, output) = fixture.TryCompile(source, "Siblings6248", executable: true)
        Assert.Equal(0, code)
        Assert.Contains("warning GS0300", output, StringComparison.Ordinal)
        let program = System.IO.Path.Combine(fixture.Directory, "Siblings6248.dll")
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes("b:2|2|3|5|s:0|0|0|9|0|False|Zero|0|ok|2|0|ref|3|0"),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func AsyncNonNullableValueReceivers_SpillVerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Threading.Tasks

func (self slice[int32]) KeepAsync(suffix string) {
    Console.Write(self[0].ToString() + suffix)
}

func (self slice[int32]) AddAt(index int32, delta int32) int32 -> self[index] + delta

func GetSliceAsync() Task[slice[int32]] -> Task.FromResult(slice[int32]{5, 6})

async func RunAsync() Task[string] {
    (await GetSliceAsync())?.KeepAsync(":")
    let a int32? = (await GetSliceAsync())?.Length
    let b int32? = slice[int32]{5, 6}?.AddAt(0, await Task.FromResult(3))
    let z int32 = 0
    let c string? = z?.ToString().PadLeft(await Task.FromResult(2), '0')
    slice[int32]{7}?.KeepAsync(await Task.FromResult("!"))
    return "${a}|${b}|${c}"
}

Console.Write(RunAsync().GetAwaiter().GetResult())`
        let program = fixture.Compile(source, "Async6248", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("5:7!2|8|00"), fixture.RunBytes(program))
    }
}
