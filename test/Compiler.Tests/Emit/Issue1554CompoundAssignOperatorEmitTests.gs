// <copyright file="Issue1554CompoundAssignOperatorEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #1554 — compound assignment `x op= y` only resolved the BUILT-IN
/// binary operator; it did NOT fall back to USER-DEFINED
/// (`func (a T) operator +(b U) R`) or CLR (`op_*`, e.g.
/// `TimeSpan.op_Addition`) operator resolution the way the equivalent
/// binary expression `x = x op y` does. So `x += y` reported GS0129 for
/// any type whose operator is user-defined or a BCL operator, even though
/// `x + y` bound fine.
///
/// The fix routes (cref:GSharp.Binding.ExpressionBinder.TryBindCompoundBinaryOperation)
/// through the same user/CLR operator fallback the binary path uses (a shared
/// helper), so every compound-assignment target kind (local, instance field,
/// static field, chained member) works uniformly for user and BCL operators.
///
/// Each test uses a UNIQUE package/type name because the in-process
/// `FunctionTypeSymbol` cache is name-keyed for user types.
open class Issue1554CompoundAssignOperatorEmitTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func CompoundAndPlainAssignmentsHaveTheSameFlow(compound bool) {
        let template = `package i6972parity
import System

class Box {
    prop this[index int32] int32 -> index + 8
}
func (left Box) operator -(right Box) Box -> Box()
class Holder {
    let Field Box?
    init(input Box?) {
        Field = input
        if Field != nil { FIELD_WRITE }
        if Field != nil { Console.WriteLine(Field[1]) }
    }
}
enum Bits { Left = 1; Right = 2 }
func Use(text string) int32 -> text.Length
func Check(input object, count int32?, box Box?) int32 {
    var text = input as string
    if text != nil && text.Length > 0 {
        TEXT_WRITE
        Console.WriteLine(Use(text))
    }
    var item = box
    if item != nil {
        BOX_WRITE
        Console.WriteLine(item[0])
    }
    var n = count
    var i = 0
    while n != nil && i < 2 {
        try {
            INC_WRITE
            DEC_WRITE
            if n != nil { Console.WriteLine(n) }
        } catch (InvalidOperationException) { return -1 }
        i++
    }
    var bits Bits? = Bits.Left
    if bits != nil {
        ENUM_WRITE
        if bits != nil { Console.WriteLine(int32(bits)) }
    }
    var number object = 5
    if number is int32 { BOXED_WRITE }
    if number is int32 { Console.WriteLine(int32(number)) }
    var fallback string? = nil
    COALESCE_WRITE
    var captured string? = input as string
    let update = () -> {
        if captured != nil {
            CAPTURED_WRITE
            Console.WriteLine(Use(captured))
        }
    }
    update()
    let _ = Holder(box)
    return fallback.Length
}
Console.WriteLine(Check("a", 3, Box()))`
        let source = template
            .Replace("i6972parity", if compound { "i6972compound" } else { "i6972plain" })
            .Replace("TEXT_WRITE", if compound { `text += "!"` } else { `text = text + "!"` })
            .Replace("BOX_WRITE", if compound { "item -= Box()" } else { "item = item - Box()" })
            .Replace("INC_WRITE", if compound { "n++" } else { "n = n + 1" })
            .Replace("DEC_WRITE", if compound { "--n" } else { "n = n - 1" })
            .Replace("ENUM_WRITE", if compound { "bits |= Bits.Right" } else { "bits = bits | Bits.Right" })
            .Replace("BOXED_WRITE", if compound { "number += 2" } else { "number = number + 2" })
            .Replace("COALESCE_WRITE", if compound { `fallback ??= "ok"` } else { `fallback = fallback ?? "ok"` })
            .Replace("CAPTURED_WRITE", if compound { `captured += "!"` } else { `captured = captured + "!"` })
            .Replace("FIELD_WRITE", if compound { "Field -= Box()" } else { "Field = Field - Box()" })
        let nl = Environment.NewLine
        Assert.Equal("2${nl}8${nl}3${nl}3${nl}3${nl}7${nl}2${nl}9${nl}2${nl}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NullableOperatorResultDoesNotKeepTheReceiverNarrowed(compound bool) {
        let source = `package i6972nullableResult
class Box {
    var Payload int32
}
func (left Box) operator -(right Box) Box? -> nil
func Check(input Box?) int32 {
    var item = input
    if item != nil {
        WRITE
        return item.Payload
    }
    return 0
}`
            .Replace("i6972nullableResult", if compound { "i6972nullableCompound" } else { "i6972nullablePlain" })
            .Replace("WRITE", if compound { "item -= Box()" } else { "item = item - Box()" })
        let (exit, output) = CompileOnly(source)
        Assert.NotEqual(0, exit)
        let expected = if compound { "(9,17,9,22): error GS0155:" } else { "(10,21,10,28): error GS0158:" }
        Assert.Contains(expected, output, StringComparison.Ordinal)
    }

    @Fact
    func NarrowedReferenceCompoundValueKeepsItsResultType() {
        const source = `package i6972string
import System
func Check(input string?) {
    var text = input
    if text != nil {
        let updated string = (text += "b")
        Console.WriteLine(updated)
    }
}
Check("a")`
        Assert.Equal("ab${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func BoxedCompoundWritesReplaceTheDeclaredSlot() {
        const source = `package i6972boxed
import System

class Holder {
    let Count object
    init() {
        Count = 10
        if Count is int32 { Count += 2 }
    }
}
func Check() {
    var boxed object = 5
    let original = boxed
    if boxed is int32 {
        let updated int32 = ++boxed
        Console.WriteLine(updated)
    }
    switch boxed {
        case _ is int32 {
            let previous int32 = boxed--
            Console.WriteLine(previous)
        }
    }
    Console.WriteLine(boxed)
    Console.WriteLine(original)

    var comparable IComparable = 3.5
    let increase = () -> {
        if comparable is float64 { comparable *= 2.0 }
    }
    increase()
    Console.WriteLine(comparable)

    var days object = TimeSpan.FromDays(1.0)
    if days is TimeSpan { days += TimeSpan.FromDays(2.0) }
    Console.WriteLine(days)
    Console.WriteLine(Holder().Count)
}
Check()`
        let nl = Environment.NewLine
        Assert.Equal("6${nl}6${nl}5${nl}5${nl}7${nl}3.00:00:00${nl}12${nl}", CompileAndRun(source))
    }

    @Fact
    func BoxedIndexerWritesKeepTheOriginalReceiver() {
        const source = `package i6972boxedIndexer
import System
struct Point {
    var X int32
    prop this[index int32] int32 {
        get { return X }
        set { X = value }
    }
}
struct Outer { var Inner Point }
func Check() {
    var boxed object = Point{X: 3}
    if boxed is Point { boxed[0] = 9 }
    if boxed is Point { boxed[0] += 4 }
    if boxed is Point { boxed[0]++ }
    if boxed is Point { Console.WriteLine(boxed.X) }

    var outer object = Outer{Inner: Point{X: 3}}
    if outer is Outer { outer.Inner[0] = 9 }
    if outer is Outer { outer.Inner[0] += 9 }
    if outer is Outer { Console.WriteLine(outer.Inner.X) }
}
Check()`
        Assert.Equal(
            "14${Environment.NewLine}18${Environment.NewLine}",
            CompileAndRun(source, boxedReceiverScope: "<Program>\\.Check$$")
        )
    }

    @Fact
    func NarrowedNullableCompoundWritesLiftBackToStorage() {
        const source = `package i6972storage
import System

func Check(input int64?, branch bool) {
    var number = input
    if number != nil {
        let old int64 = (number++)
        if number != nil {
            let next int64 = --number
            checked { number += 2 }
            if branch { number += 3 } else { number -= 3 }
            Console.WriteLine("$old,$next,$number")
            number = nil
            Console.WriteLine(number ?? -1L)
        }
    }
}

func Loop(input int32?) {
    var number = input
    var count = 0
    while number != nil && count < 2 {
        number += 2
        Console.WriteLine(number ?? -1)
        count++
    }
}

var n int32? = 3
if n != nil {
    n += 4
    n -= 2
    n *= 5
    n /= 2
    n %= 10
    n &= 6
    n |= 8
    n ^= 1
    n &^= 8
    n <<= 3
    n >>= 1
    n >>>= 1
    Console.WriteLine("$n")
}
Check(20L, true)
Check(20L, false)
Loop(10)`
        let nl = Environment.NewLine
        Assert.Equal("6${nl}20,20,25${nl}-1${nl}20,20,19${nl}-1${nl}12${nl}14${nl}", CompileAndRun(source))
    }

    @Fact
    func NarrowedNullableCompoundWritesBackUserAndClrOperatorResults() {
        const source = `package i6972operators
import System

struct Counter {
    var Total int32
    func operator +=(amount int32) { Total = Total + amount }
}

var counter Counter? = Counter{Total: 8}
if counter != nil {
    counter += 5
}
if counter != nil {
    let old = counter++
    Console.WriteLine(old.Total)
}
if counter != nil { Console.WriteLine(counter.Total) }
var date DateTime? = DateTime(2026, 12, 25)
if date != nil {
    date += TimeSpan.FromDays(1.0)
}
if date != nil { Console.WriteLine(date.Day) }`
        let nl = Environment.NewLine
        Assert.Equal("13${nl}14${nl}26${nl}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CapturedCompoundStoreCanEndNonNilProof(localFunction bool) {
        let source = `package i6997lifted
func Null() int32? -> nil
func Use(value int32) int32 -> value
func Check(input int32?) int32 {
    var number = input
    let clear = CLOSURE { number *= Null() }
    if number != nil {
        clear()
        return Use(number)
    }
    return 0
}
Check(nil)`.Replace("CLOSURE", if localFunction { "func()" } else { "() ->" })
        let (exit, output) = CompileOnly(source)
        Assert.NotEqual(0, exit)
        Assert.Contains("(9,20,9,26): error GS0154:", output, StringComparison.Ordinal)
    }

    @Fact
    func CapturedDelegateRemovalCanEndNonNilProof() {
        const source = `package i6997delegate
import System
func Check() {
    let handler Action = () -> Console.WriteLine("handler")
    var d Action? = handler
    let clear = () -> { d -= handler }
    if d != nil {
        clear()
        d()
    }
}
Check()`
        let (exit, output) = CompileOnly(source)
        Assert.NotEqual(0, exit)
        Assert.Contains("(9,9,9,10): error GS0503:", output, StringComparison.Ordinal)
    }

    @Fact
    func CapturedDelegateOperationsThatCannotClearTheTargetKeepItsProof() {
        const source = `package i6997combine
import System
func Check(extra Action?) {
    let handler Action = () -> Console.WriteLine("handler")
    var d Action? = handler
    let add = () -> {
        d += extra
        d -= nil
    }
    if d != nil {
        add()
        d()
    }
}
Check(nil)`
        Assert.Equal("handler${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func CapturedLiftedOperatorsKeepProofWithNarrowedRightOperands() {
        const source = `package i6997narrowedRhs
import System
struct V { var X int32 }
func (left V) operator +(right V) V -> V{X: left.X + right.X}
func I(n int32) int32 -> n
func Day(d DateTime) int32 -> d.Day
func Money(n decimal) decimal -> n
func Coordinate(v V) int32 -> v.X
func NI() int32? -> 2
func Check(input int32?, span TimeSpan?, amount decimal?, point V?) {
    var n = input
    let add = () -> {
        let r = NI()
        if r != nil { n += r }
    }
    if n != nil {
        add()
        Console.WriteLine(I(n))
    }
    var d DateTime? = DateTime(2026, 12, 25)
    let next = () -> {
        if let r = span { d += r }
    }
    if d != nil {
        next()
        Console.WriteLine(Day(d))
    }
    var total decimal? = 6m
    let addMoney = func() {
        if amount == nil { return }
        total += amount
    }
    if total != nil {
        addMoney()
        Console.WriteLine(Money(total))
    }
    var v V? = V{X: 3}
    let move = () -> {
        if point != nil { v += point }
    }
    if v != nil {
        move()
        Console.WriteLine(Coordinate(v))
    }
}
Check(3, TimeSpan.FromDays(1.0), 2m, V{X: 5})`
        let nl = Environment.NewLine
        Assert.Equal("5${nl}26${nl}8${nl}8${nl}", CompileAndRun(source))
    }

    @Fact
    func CapturedLiftedOperatorsKeepExistingNarrowing() {
        const source = `package i6972liftedCapture
import System
struct V { var X int32 }
func (left V) operator +(right V) V -> V{X: left.X + right.X}
func Day(d DateTime) int32 -> d.Day
func Coordinate(v V) int32 -> v.X
func Check(date DateTime?, point V?) {
    var d = date
    let next = () -> { d += TimeSpan.FromDays(1.0) }
    if d != nil {
        next()
        Console.WriteLine(Day(d))
    }
    var v = point
    let move = () -> { v += V{X: 5} }
    if v != nil {
        move()
        Console.WriteLine(Coordinate(v))
    }
}
Check(DateTime(2026, 12, 25), V{X: 3})`
        Assert.Equal("26${Environment.NewLine}8${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func NonNilCaptureAndCompoundExpressionKeepMainBehavior() {
        const source = `package i6972expression
import System
func Consume(value int32) int32 -> value
func Check(input int32?) {
    var captured = input
    let increment = () -> { captured += 1 }
    if captured != nil {
        increment()
        Console.WriteLine(Consume(captured))
    }
    var number = input
    if number != nil {
        var destination int32
        destination = number += 1
        Console.WriteLine(destination)
        if number != nil { Console.WriteLine(number) }
    }
}
Check(3)`
        let nl = Environment.NewLine
        Assert.Equal("4${nl}4${nl}4${nl}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_TimeSpanPlusEquals_Local_Runs() {
        const source = `package i1554tsadd
import System
func Main() {
  var x = TimeSpan.FromSeconds(int64(1))
  x += TimeSpan.FromSeconds(int64(2))
  Console.WriteLine(x.TotalSeconds)
}`
        let output = CompileAndRun(source)
        Assert.Equal("3${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_TimeSpanMinusEquals_Local_Runs() {
        const source = `package i1554tssub
import System
func Main() {
  var x = TimeSpan.FromSeconds(int64(5))
  x -= TimeSpan.FromSeconds(int64(2))
  Console.WriteLine(x.TotalSeconds)
}`
        let output = CompileAndRun(source)
        Assert.Equal("3${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_DateTimePlusEqualsTimeSpan_Local_Runs() {
        const source = `package i1554dtadd
import System
func Main() {
  var d = DateTime(2020, 1, 1, 0, 0, 0)
  d += TimeSpan.FromDays(float64(5))
  Console.WriteLine(d.Day)
}`
        let output = CompileAndRun(source)
        Assert.Equal("6${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_UserOperatorPlusEquals_Local_Runs() {
        const source = `package i1554vecadd
import System
class VecA {
  var X int32
  var Y int32
}
func (a VecA) operator +(b VecA) VecA {
  return VecA{X: a.X + b.X, Y: a.Y + b.Y}
}
func Main() {
  var p = VecA{X: 1, Y: 2}
  p += VecA{X: 3, Y: 4}
  Console.WriteLine(p.X)
  Console.WriteLine(p.Y)
}`
        let output = CompileAndRun(source)
        Assert.Equal("4${Environment.NewLine}6${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_UserOperatorStarEquals_Local_Runs() {
        const source = `package i1554moneymul
import System
struct MoneyM {
  var Cents int32
}
func (a MoneyM) operator *(b MoneyM) MoneyM {
  return MoneyM{Cents: a.Cents * b.Cents}
}
func Main() {
  var m = MoneyM{Cents: 3}
  m *= MoneyM{Cents: 4}
  Console.WriteLine(m.Cents)
}`
        let output = CompileAndRun(source)
        Assert.Equal("12${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_UserOperatorPlusEquals_InstanceField_Runs() {
        const source = `package i1554ifield
import System
class VecB {
  var X int32
  var Y int32
}
func (a VecB) operator +(b VecB) VecB {
  return VecB{X: a.X + b.X, Y: a.Y + b.Y}
}
class HolderB { var V VecB }
func Main() {
  var h = HolderB{}
  h.V = VecB{X: 1, Y: 2}
  h.V += VecB{X: 3, Y: 4}
  Console.WriteLine(h.V.X)
  Console.WriteLine(h.V.Y)
}`
        let output = CompileAndRun(source)
        Assert.Equal("4${Environment.NewLine}6${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_UserOperatorPlusEquals_StaticField_Runs() {
        const source = `package i1554sfield
import System
struct MoneyS {
  var Cents int32
}
func (a MoneyS) operator +(b MoneyS) MoneyS {
  return MoneyS{Cents: a.Cents + b.Cents}
}
class BankS {
  shared {
    var Total MoneyS
  }
}
func Main() {
  BankS.Total = MoneyS{Cents: 3}
  BankS.Total += MoneyS{Cents: 4}
  Console.WriteLine(BankS.Total.Cents)
}`
        let output = CompileAndRun(source)
        Assert.Equal("7${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_UserOperatorPlusEquals_ChainedMember_Runs() {
        const source = `package i1554chain
import System
struct VecC {
  var X int32
}
func (a VecC) operator +(b VecC) VecC {
  return VecC{X: a.X + b.X}
}
class InnerC { var V VecC }
class OuterC { var In InnerC }
func Main() {
  var o = OuterC{In: InnerC{V: VecC{X: 1}}}
  o.In.V += VecC{X: 10}
  Console.WriteLine(o.In.V.X)
}`
        let output = CompileAndRun(source)
        Assert.Equal("11${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_Int32PlusEquals_Local_StillRuns() {
        const source = `package i1554i32
import System
func Main() {
  var i int32 = 10
  i += 5
  Console.WriteLine(i)
}`
        let output = CompileAndRun(source)
        Assert.Equal("15${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_DecimalPlusEquals_Local_StillRuns() {
        const source = `package i1554dec
import System
func Main() {
  var d decimal = decimal(10)
  d += decimal(5)
  Console.WriteLine(d)
}`
        let output = CompileAndRun(source)
        Assert.Equal("15${Environment.NewLine}", output)
    }

    @Fact
    func CompileOnly_Uint8PlusEqualsInt32_StillRejected() {
        const source = `package i1554u8reject
import System
func Main() {
  var b uint8 = uint8(1)
  var i int32 = 5
  b += i
  Console.WriteLine(b)
}`
        let (exit, output) = CompileOnly(source)
        Assert.NotEqual(0, exit)
        Assert.True(
            output.Contains("GS0129") || output.Contains("GS0156"),
            (`expected a compound-assignment rejection diagnostic, got:
` + "$output")
        )
    }

    shared {
        private func CompileAndRun(source string, boxedReceiverScope string? = nil) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1554_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                // The boxed receiver uses a controlled-mutability address.
                IlVerifier.Verify(
                    dllPath,
                    ignoredErrorCodes: if boxedReceiverScope != nil { []string{"StackUnexpected"} } else { nil },
                    ignoredErrorScope: boxedReceiverScope
                )
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc.ExitCode == 0, (`exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func CompileOnly(source string)(Exit int32, Output string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_1554_neg_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                return (compileExit, stdoutWriter.ToString() + stderrWriter.ToString())
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
