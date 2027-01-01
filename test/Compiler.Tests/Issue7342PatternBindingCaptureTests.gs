// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

class Issue7342PatternBindingCaptureTests {
    @Fact
    func IsBinding_LambdaObservesLaterWrite() {
        Check(`let o object = St{}
if o is St n {
    let read = () -> n.b
    n[0] = 1
    Console.Write("${n.b},${read()}")
}
`, "1,1")
    }

    @Fact
    func IsBinding_LaterReadObservesLambdaWrite() {
        Check(`let o object = St{}
if o is St n {
    let bump = () -> { n.Bump() }
    bump()
    Console.Write("${n.b}")
}
`, "1")
    }

    @Fact
    func IsBinding_EveryConditionShapeSharesOneCell() {
        Check(`func Negated(o object) int32 {
    if !(o is St n) { return -1 }
    return Poke(() -> n.b, () -> { n.Bump() })
}
func NotPattern(o object) int32 {
    if o is not St n { return -1 }
    return Poke(() -> n.b, () -> { n.Bump() })
}
func NotElse(o object) int32 {
    if o is not St n { return -1 } else { return Poke(() -> n.b, () -> { n.Bump() }) }
}
func NotOr(o object) bool -> o is not St n || Poke(() -> n.b, () -> { n.Bump() }) == 1
func And(o object) int32 {
    if o is St n && Poke(() -> n.b, () -> { n.Bump() }) == 1 { return Poke(() -> n.b, () -> { n.Bump() }) }
    return -1
}
func Ternary(o object) int32 -> o is St n ? Poke(() -> n.b, () -> { n.Bump() }) : -1
func Guard(o object) int32 {
    switch o {
        case var x when x is St n { return Poke(() -> n.b, () -> { n.Bump() }) }
    }
    return -1
}
let v object = St{}
Console.Write("${Negated(v)},${NotPattern(v)},${NotElse(v)},${NotOr(v)},${And(v)},${Ternary(v)},${Guard(v)}")
Console.Write(",${Negated("x")},${NotPattern("x")},${NotElse("x")},${NotOr("x")},${Ternary("x")}")
`, "1,1,1,True,2,1,1,-1,-1,-1,True,-1")
    }

    @Fact
    func IsBinding_EveryDesignationFormSharesOneCell() {
        Check(`func Designated(h Holder) int32 {
    if h.P is { } n { return Poke(() -> n.b, () -> { n.Bump() }) }
    return -1
}
func VarPattern(s St) int32 {
    if s is var n { return Poke(() -> n.b, () -> { n.Bump() }) }
    return -1
}
func Nested(h Holder) int32 {
    if h is { P: St n } { return Poke(() -> n.b, () -> { n.Bump() }) }
    return -1
}
func Generic[T IBump](o object) int32 {
    if o is T n { return Poke(() -> n.Value(), () -> { n.Bump() }) }
    return -1
}
let h = Holder{P: St{}}
Console.Write("${Designated(h)},${VarPattern(St{})},${Nested(h)},${Generic[St](St{})}")
`, "1,1,1,1")
    }

    @Fact
    func IsBinding_NestedLambdaAsyncAndIteratorShareOneCell() {
        Check(`func Local(o object) int32 {
    if o is St n {
        let step = func() { n.Bump() }
        step()
        return n.b
    }
    return -1
}
func Nested(o object) int32 {
    if o is St n {
        let outer = () -> {
            let inner = () -> { n.Bump() }
            inner()
        }
        outer()
        return n.b
    }
    return -1
}
func Inside(o object) int32 {
    let run = () -> {
        if o is St n {
            let read = () -> n.b
            n.Bump()
            return read()
        }
        return -1
    }
    return run()
}
async func Later(o object) Task[int32] {
    if o is St n {
        let read = () -> n.b
        await Task.Yield()
        n.Bump()
        return read()
    }
    return -1
}
async func Get() object {
    await Task.Yield()
    return St{}
}
async func Awaited() int32 {
    if await Get() is St n && Poke(() -> n.b, () -> { n.Bump() }) == 1 {
        await Task.Yield()
        return Poke(() -> n.b, () -> { n.Bump() })
    }
    return -1
}
func Values(o object) sequence[int32] {
    if o is St n {
        let read = () -> n.b
        yield 0
        n.Bump()
        yield read()
    }
}
let v object = St{}
Console.Write("${Local(v)},${Nested(v)},${Inside(v)},${Later(v).Result},${Awaited().Result}")
for value in Values(v) { Console.Write(",${value}") }
`, "1,1,1,1,2,0,1")
    }

    @Fact
    func IsBinding_LoopConditionGivesEachIterationItsOwnCell() {
        Check(`func Next(i int32) object -> i < 3 ? object(St{b: i * 10}) : object("end")
let reads = List[() -> int32]()
var i = 0
for Next(i) is St n {
    reads.Add(() -> n.b)
    n.Bump()
    i++
}
for read in reads { Console.Write("${read()};") }
`, "1;11;21;")
    }

    @Fact
    func OtherBindingKinds_LambdaObservesLaterWrite() {
        Check(`func Make(out s St) { s = St{} }
func Arm(o object) int32 {
    switch o {
        case n is St { return Poke(() -> n.b, () -> { n.Bump() }) }
    }
    return -1
}
func ArmExpression(o object) int32 -> switch o {
    case n is St: Poke(() -> n.b, () -> { n.Bump() })
    default: -1
}
func OutVar() int32 {
    Make(out var n)
    return Poke(() -> n.b, () -> { n.Bump() })
}
func ForIn() int32 {
    var total = 0
    for n in []St{St{}, St{}} { total += Poke(() -> n.b, () -> { n.Bump() }) }
    return total
}
func Parameter(n St) int32 -> Poke(() -> n.b, () -> { n.Bump() })
let v object = St{}
Console.Write("${Arm(v)},${ArmExpression(v)},${OutVar()},${ForIn()},${Parameter(St{})}")
`, "1,1,1,2,1")
    }

    shared {
        private let Prelude string = `import System
import System.Collections.Generic
import System.Threading.Tasks
interface IBump {
    func Bump();
    func Value() int32;
}
struct St : IBump {
    var b int32
    prop this[i int32] int32 {
        get { return b }
        set { b = value }
    }
    func Bump() { b = b + 1 }
    func Value() int32 -> b
}
struct Holder {
    var P St
}
func Poke(read () -> int32, write () -> void) int32 {
    write()
    return read()
}
`

        private func Check(body string, expected string) {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let (code, diagnostics) = fixture.TryCompile(Prelude + body, "capture", true)
            Assert.True(code == 0, diagnostics)
            let path = Path.Combine(fixture.Directory, "capture.dll")
            IlVerifier.Verify(path)
            Assert.Equal(expected, fixture.Run(path))
        }
    }
}
