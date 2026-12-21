// <copyright file="Issue4967NullCoalescingAssignmentExpressionEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import Xunit

/// Issue #4967 / ADR-0072 (amended): `??=` is an expression, like every
/// other assignment operator. Each test compiles via in-process `gsc`,
/// IL-verifies the emitted PE, and runs it under `dotnet exec`, asserting
/// captured stdout: the value (the target's final value), single evaluation
/// of the target's receiver and indices, and a right side evaluated only
/// when the target is nil.
open class Issue4967NullCoalescingAssignmentExpressionEmitTests {
    @Theory
    @InlineData("External.Value.N")
    @InlineData("External.Value.P")
    @InlineData("External.Read(External.Value)")
    func ImportedStaticReadonlyStruct_ReadsUseVerifiableCopies(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace ReadonlyField4980;
public struct Cell {
    public int N;
    public Cell(int value) { N = value; }
    public readonly int P => N;
}
public static class External {
    public static readonly Cell Value = new Cell(42);
    public static int Read(in Cell value) => value.N;
}`, "ReadonlyField4980")
        let executable = fixture.Compile(`package Consumer
import System
import ReadonlyField4980
Console.WriteLine(EXPRESSION)`.Replace("EXPRESSION", expression), "ReadonlyFieldConsumer4980", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal("42\n", fixture.Run(executable))
    }

    @Fact
    func ConditionalStorageProperty_CapturesReadOnlyRefSelectorValue() {
        let source = `package Test
import System
struct Cell {
    var Stored int32
    prop P int32 {
        get -> Stored
        set { Stored = value }
    }
}
func Run() {
    var first = Cell{}
    var second = Cell{}
    var flag = true
    let ref readonly choice = flag
    (*&(choice ? first : second)).P = {
        flag = false
        1
    }
    Console.WriteLine("${first.Stored} ${second.Stored}")
}
Run()`
        Assert.Equal("1 0${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func NativeStorageProperty_CapturesReadOnlyRefOwnerValue() {
        let source = `package Test
import System
struct Cell {
    var Stored int32
    prop P int32 {
        get -> Stored
        set { Stored = value }
    }
}
class Owner { var Cell Cell }
func Run() {
    var owner = Owner{}
    let original = owner
    let replacement = Owner{}
    let ref readonly view = owner
    view.Cell.P = {
        owner = replacement
        1
    }
    Console.WriteLine("${original.Cell.Stored} ${replacement.Cell.Stored}")
}
Run()`
        Assert.Equal("1 0${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func ClrStorageProperty_CapturesReadOnlyRefOwnerValue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`namespace RefOwnerStorage4980;
public struct Cell { public int P { get; set; } }
public sealed class Owner { public Cell Cell; }`, "RefOwnerStorage4980")
        let executable = fixture.Compile(`package Consumer
import System
import RefOwnerStorage4980
func Run() {
    var owner = Owner()
    let original = owner
    let replacement = Owner()
    let ref readonly view = owner
    view.Cell.P = {
        owner = replacement
        1
    }
    Console.WriteLine("${original.Cell.P} ${replacement.Cell.P}")
}
Run()`, "RefOwnerStorageConsumer4980", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal("1 0\n", fixture.Run(executable))
    }

    @Theory
    @InlineData("owner.ReadOnly.Value ??= \"v\"", "GS0127", "ReadOnly")
    @InlineData("let _ = (owner.ReadOnly.Value ??= \"v\")", "GS0127", "ReadOnly")
    @InlineData("Owner.StaticReadOnly.Value ??= \"v\"", "GS0127", "StaticReadOnly")
    @InlineData("let _ = (Owner.StaticReadOnly.Value ??= \"v\")", "GS0127", "StaticReadOnly")
    @InlineData("frozen.Cell.Value ??= \"v\"", "GS0127", "frozen")
    @InlineData("let _ = (frozen.Cell.Value ??= \"v\")", "GS0127", "frozen")
    @InlineData("owner.Copy.Value ??= \"v\"", "GS0499", "Value")
    @InlineData("let _ = (owner.Copy.Value ??= \"v\")", "GS0499", "Value")
    func Issue5022_ReadOnlyOrValueCopyClrReceiver_ReportsMemberNameNotSyntaxTreeDump(
        statement string,
        expectedDiagnostic string,
        expectedName string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace ReadonlyReceiver5022;
public struct Cell { public string? Value { get; set; } }
public sealed class Owner {
    public readonly Cell ReadOnly;
    public static readonly Cell StaticReadOnly;
    public Cell Copy => default;
}`, "ReadonlyReceiver5022")
        let source = `package Consumer
import ReadonlyReceiver5022
struct Holder { var Cell Cell }
func Test(in frozen Holder) {
    var owner = Owner()
    STATEMENT
}
`.Replace("STATEMENT", statement)
        let (code, output) = fixture.TryCompile(source, "ReadonlyReceiverConsumer5022", false, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains(expectedDiagnostic, output, StringComparison.Ordinal)
        Assert.Contains("'" + expectedName + "'", output, StringComparison.Ordinal)
        Assert.DoesNotContain("└──", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false, 0)
    @InlineData(true, 0)
    @InlineData(false, 1)
    @InlineData(true, 1)
    @InlineData(false, 2)
    @InlineData(true, 2)
    @InlineData(false, 3)
    @InlineData(true, 3)
    func ClrFieldChain_SupportsBothNullCoalescingAssignmentPositions(valuePosition bool, receiverKind int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System.Collections;
namespace FieldStorage4980;
public struct Carrier {
    public DictionaryEntry Item;
    public Carrier(DictionaryEntry item) { Item = item; }
}`, "FieldStorage4980")
        let source = `package Test
import System
import System.Collections
import System.Runtime.CompilerServices
import FieldStorage4980
SETUP
ASSIGN
Console.WriteLine(RECEIVER.Value)`.Replace(
                "SETUP",
                switch receiverKind {
                    case 0: `var box = StrongBox[DictionaryEntry](DictionaryEntry("key", nil))`
                    case 1: `var carrier = Carrier(DictionaryEntry("key", nil))`
                    case 2: `var carriers = []Carrier{
    Carrier(DictionaryEntry("key", nil))
}`
                    default: `struct Holder { var Carrier Carrier }
var holder = Holder{}
holder.Carrier = Carrier(DictionaryEntry("key", nil))`
                }
            ).Replace(
                "ASSIGN",
                if valuePosition {
                    `Console.WriteLine(RECEIVER.Value ??= "v")`
                } else {
                    `RECEIVER.Value ??= "v"
Console.WriteLine(RECEIVER.Value)`
                }
            ).Replace(
                "RECEIVER",
                switch receiverKind {
                    case 0: "box.Value"
                    case 1: "carrier.Item"
                    case 2: "carriers[0].Item"
                    default: "holder.Carrier.Item"
                }
            )
        let executable = fixture.Compile(source, "FieldStorageConsumer4980", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal("v\nv\n", fixture.Run(executable))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ClrFieldPropertyAssignment_ValidatesStorageBeforeRhs(staticField bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
using System;
namespace StorageOrder4980;
public struct Cell { public int P { get; set; } }
public sealed class Owner { public Cell Cell; }
public static class Factory { public static Owner Missing = null!; }
public static class State {
    public static Cell Cell;
    static State() { Console.Write("init "); }
}`, "StorageOrder4980")
        let source = `package Consumer
import System
import StorageOrder4980
func Rhs() int32 {
    Console.Write("rhs ")
    return 1
}
ASSIGN`.Replace(
            "ASSIGN",
            if staticField {
                `State.Cell.P = Rhs()
Console.WriteLine(State.Cell.P)`
            } else {
                `try {
    Factory.Missing.Cell.P = Rhs()
} catch (ex NullReferenceException) {
    Console.WriteLine("null")
}`
            }
        )
        let executable = fixture.Compile(source, "StorageOrderConsumer4980", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal(
            if staticField {
                "init rhs 1\n"
            } else {
                "null\n"
            },
            fixture.Run(executable)
        )
    }

    @Theory
    @InlineData("owner.ReadOnly", "GS0127")
    @InlineData("Owner.StaticReadOnly", "GS0127")
    @InlineData("owner.Copy", "GS0499")
    @InlineData("frozen.Cell", "GS0127")
    func ClrFieldChain_ReadOnlyAndComputedStorage_RemainRejected(receiver string, expectedDiagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace ReadOnlyStorage4980;
public struct Cell { public object? Value { get; set; } }
public struct Carrier { public Cell Cell; }
public sealed class Owner {
    public readonly Cell ReadOnly;
    public static readonly Cell StaticReadOnly;
    public Cell Copy => default;
}`, "ReadOnlyStorage4980")
        let (code, output) = fixture.TryCompile(`package Consumer
import ReadOnlyStorage4980
var owner = Owner()
let frozen = Carrier()
RECEIVER.Value ??= "v"`.Replace("RECEIVER", receiver), "ReadOnlyStorageConsumer4980", true, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.True(output.Contains(expectedDiagnostic, StringComparison.Ordinal), output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ConditionalStorageProperty_ChecksAddressBeforeSimpleAssignmentRhs(selectFirst bool) {
        let source = `package Test
import System
struct Cell {
    var Stored int32
    prop Value int32 {
        get -> Stored
        set { Stored = value }
    }
}
var first = []Cell{}
var second = []Cell{}
var calls = 0
func Rhs() int32 {
    calls++
    return 1
}
try {
    (*&(SELECT ? first[0] : second[0])).Value = Rhs()
} catch (ex IndexOutOfRangeException) {
    Console.WriteLine(calls)
}`.Replace(
            "SELECT",
            if selectFirst {
                "true"
            } else {
                "false"
            }
        )
        Assert.Equal("0${Environment.NewLine}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func ConditionalStorageProperty_CapturesOnlySelectedComponents(selectFirst bool, suspendingRhs bool) {
        let source = `package Test
import System
import System.Threading.Tasks
struct Cell {
    var Stored int32
    prop Value int32 {
        get -> Stored
        set { Stored = value }
    }
}
var first = []Cell{Cell{}}
var second = []Cell{Cell{}}
var selectFirst = SELECT
var selects = 0
var firstIndices = 0
var secondIndices = 0
func Choose() bool {
    selects++
    return selectFirst
}
func FirstIndex() int32 {
    firstIndices++
    return 0
}
func SecondIndex() int32 {
    secondIndices++
    return 0
}
ASYNCfunc Fill() int32 {
    (*&(Choose() ? first[FirstIndex()] : second[SecondIndex()])).Value += {
        SUSPEND
        selectFirst = !selectFirst
        1
    }
    return 0
}
Console.WriteLine(Fill()RESULT)
Console.WriteLine("${first[0].Stored} ${second[0].Stored} ${selects} ${firstIndices} ${secondIndices}")`.Replace(
                "SELECT",
                if selectFirst {
                    "true"
                } else {
                    "false"
                }
            ).Replace(
                "ASYNC",
                if suspendingRhs {
                    "async "
                } else {
                    ""
                }
            ).Replace(
                "SUSPEND",
                if suspendingRhs {
                    "await Task.Yield()"
                } else {
                    ""
                }
            ).Replace(
                "RESULT",
                if suspendingRhs {
                    ".Result"
                } else {
                    ""
                }
            )
        Assert.Equal(
            "0${Environment.NewLine}" +
                (
                    if selectFirst {
                        "1 0 1 1 0"
                    } else {
                        "0 1 1 0 1"
                    }
                ) +
                Environment.NewLine,
            CompileAndRun(source)
        )
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(true, true, false)
    @InlineData(false, false, true)
    @InlineData(true, false, true)
    @InlineData(false, true, true)
    @InlineData(true, true, true)
    func StructReceivers_GenericArrayProperty_PreservesStorage(
        valuePosition bool,
        suspendingRhs bool,
        structConstraint bool
    ) {
        let source = `package Test
import System
import System.Runtime.CompilerServices
import System.Threading.Tasks
struct Cell : IStrongBox {
    var Stored object?
    prop Value object? {
        get -> Stored
        set { Stored = value }
    }
}
var indices = 0
func Index() int32 {
    indices++
    return 0
}
ASYNCfunc Fill[T IStrongBoxCONSTRAINT](items []T) object? {
    ASSIGN
}
let values = []Cell{Cell{}}
Console.WriteLine(Fill(values)RESULT)
Console.WriteLine("${values[0].Stored ?? "nil"} ${indices}")`.Replace(
                "ASYNC",
                if suspendingRhs {
                    "async "
                } else {
                    ""
                }
            ).Replace(
                "CONSTRAINT",
                if structConstraint {
                    " struct"
                } else {
                    ""
                }
            ).Replace(
                "ASSIGN",
                (
                    if valuePosition {
                        "return "
                    } else {
                        ""
                    }
                ) +
                    `items[Index()].Value ??= {
        SUSPEND
        "v"
    }` +
                    (
                        if valuePosition {
                            ""
                        } else {
                            "\n    return \"v\""
                        }
                    )
            ).Replace(
                "SUSPEND",
                if suspendingRhs {
                    "await Task.Yield()"
                } else {
                    ""
                }
            ).Replace(
                "RESULT",
                if suspendingRhs {
                    ".Result"
                } else {
                    ""
                }
            )
        Assert.Equal("v${Environment.NewLine}v 1${Environment.NewLine}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func OrdinaryClrPropertyAssignment_SnapshotsMutableReferenceLink(structReceiver bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`#nullable enable
namespace OwnerContract4980;
public sealed class Holder { public Box Child = new(); }
public sealed class Box {
    public string? P { get; set; }
    public Cell Cell;
}
public struct Cell { public string? P { get; set; } }`, "OwnerContract4980")
        let source = `package Consumer
import System
import OwnerContract4980
func main() {
    let h Holder = Holder()
    let first = h.Child
    let other = Box()
    h.Child.MEMBER = {
        h.Child = other
        "v"
    }
    Console.WriteLine("${first.MEMBER ?? "nil"} ${other.MEMBER ?? "nil"}")
}
main()`.Replace(
            "MEMBER",
            if structReceiver {
                "Cell.P"
            } else {
                "P"
            }
        )
        let executable = fixture.Compile(source, "OwnerConsumer4980", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal("v nil\n", fixture.Run(executable))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func GenericStaticField_PreservesConstructedType(valuePosition bool) {
        let source = `package Test
import System
class Cache[T class] {
    shared {
        var Value T?
    }
}
ASSIGN
Console.WriteLine(Cache[string].Value)`.Replace(
            "ASSIGN",
            if valuePosition {
                `Console.WriteLine(Cache[string].Value ??= "v")`
            } else {
                `Cache[string].Value ??= "v"
Console.WriteLine(Cache[string].Value)`
            }
        )
        Assert.Equal("v${Environment.NewLine}v${Environment.NewLine}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(true, true, false)
    @InlineData(false, false, true)
    @InlineData(true, false, true)
    @InlineData(false, true, true)
    @InlineData(true, true, true)
    func StructReceivers_GenericReassignment_PreservesRuntimeStorage(
        valuePosition bool,
        structReceiver bool,
        suspendingRhs bool
    ) {
        let rhs = `{
        SUSPEND
        items = replacement
        "v"
    }`.Replace(
            "SUSPEND",
            if suspendingRhs {
                "await Task.Yield()"
            } else {
                ""
            }
        )
        let source = `package Test
import System
import System.Collections.Generic
import System.Threading.Tasks
ASYNCfunc Fill[T IList[string?]](input T, replacement T) string? {
    var items = input
    ASSIGN
}
let original = COLLECTION
let replacement = COLLECTION
let result = Fill(original, replacement)RESULT
Console.WriteLine("${result} ${original[0] ?? "nil"} ${replacement[0] ?? "nil"}")`.Replace(
                "ASYNC",
                if suspendingRhs {
                    "async "
                } else {
                    ""
                }
            ).Replace(
                "ASSIGN",
                if valuePosition {
                    "return items[0] ??= " + rhs
                } else {
                    "items[0] ??= " + rhs + "\n    return \"v\""
                }
            ).Replace(
                "COLLECTION",
                if structReceiver {
                    "ArraySegment[string?]([]string?{nil})"
                } else {
                    "List[string?]{nil}"
                }
            ).Replace(
                "RESULT",
                if suspendingRhs {
                    ".Result"
                } else {
                    ""
                }
            )
        Assert.Equal(
            (
                if structReceiver {
                    "v nil v"
                } else {
                    "v v nil"
                }
            ) +
                Environment.NewLine,
            CompileAndRun(source)
        )
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func StructReceivers_ConstrainedGenericIndexer_PreservesDispatch(valuePosition bool, refTarget bool) {
        let source = `package Test
import System
import System.Collections.Generic
func Fill[T IList[string?]](input T) string? {
    var items = input
    var ref alias = items
    ASSIGN
}
let values = []string?{nil}
let segment = ArraySegment[string?](values)
Console.WriteLine(Fill(segment))
Console.WriteLine(Fill(segment))
Console.WriteLine(values[0])`.Replace(
            "ASSIGN",
            if valuePosition {
                `return TARGET[0] ??= "v"`
            } else {
                `TARGET[0] ??= "v"
    return items[0]`
            }
        )
            .Replace(
                "TARGET",
                if refTarget {
                    "alias"
                } else {
                    "items"
                }
            )
        Assert.Equal("v${Environment.NewLine}v${Environment.NewLine}v${Environment.NewLine}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StructReceivers_ProjectedGenericClrField_UsesSymbolicStorage(constrainedReceiver bool) {
        let source = `package Test
import System
import System.Runtime.CompilerServices
FUNCTION
Console.WriteLine(CALL)`.Replace(
            "FUNCTION",
            if constrainedReceiver {
                `func Compare[T IComparable[T]](box StrongBox[T], other T) int32 -> box.Value.CompareTo(other)`
            } else {
                `func Count[T](box StrongBox[ArraySegment[T]]) int32 -> box.Value.Count`
            }
        )
            .Replace(
                "CALL",
                if constrainedReceiver {
                    `Compare(StrongBox[int32](7), 3)`
                } else {
                    `Count(StrongBox[ArraySegment[int32]](ArraySegment[int32]([]int32{7, 3})))`
                }
            )
        Assert.Equal(
            (
                if constrainedReceiver {
                    "1"
                } else {
                    "2"
                }
            ) +
                Environment.NewLine,
            CompileAndRun(source)
        )
    }

    /// The issue's exact repro: `??=` is accepted in value position like `=` and `+=`.
    @Fact
    func Issue4967_Repro_ExpressionAndStatementFormsAgree() {
        let source = `package Test
import System
var x = 0
let a = (x = 5)
let b = (x += 4)
Console.WriteLine("${a} ${b} ${x}")
var s string? = nil
s ??= "stmt"
Console.WriteLine(s)
var t string? = nil
let r = (t ??= "expr")
Console.WriteLine("${r} ${t}")`
        Assert.Equal(
            "5 9 9${Environment.NewLine}stmt${Environment.NewLine}expr expr${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// `a[i()] ??= v()` evaluates `i()` once per evaluation, `v()` only when the element is nil, and yields the final element value.
    @Fact
    func Indexer_ReceiverAndIndexEvaluatedOnce_RhsOnlyWhenNil() {
        let source = `package Test
import System

var log = ""
func i() int32 {
    log += "i"
    return 0
}
func v(s string) string {
    log += "v"
    return s
}

func main() {
    var a = []string?{nil}
    let first = (a[i()] ??= v("one"))
    Console.WriteLine("${first} ${log}")
    let second = (a[i()] ??= v("two"))
    Console.WriteLine("${second} ${log} ${a[0]}")
}

main()`
        Assert.Equal("one iv${Environment.NewLine}one ivi one${Environment.NewLine}", CompileAndRun(source))
    }

    /// `o().F ??= v()` evaluates the receiver once and the right side only when the field is nil.
    @Fact
    func MemberReceiverEvaluatedOnce_RhsOnlyWhenNil() {
        let source = `package Test
import System

class Box {
    var F string?
}
var log = ""
func o(b Box) Box {
    log += "o"
    return b
}
func v(s string) string {
    log += "v"
    return s
}

func main() {
    let b = Box{}
    let first = (o(b).F ??= v("one"))
    let second = (o(b).F ??= v("two"))
    Console.WriteLine("${first} ${second} ${log} ${b.F}")
}

main()`
        Assert.Equal("one one ovo one${Environment.NewLine}", CompileAndRun(source))
    }

    /// A property target is read through its getter once per `??=` and written through its setter only when nil; the value is never a re-read.
    @Fact
    func Property_GetterOncePerEvaluation_SetterOnlyWhenNil() {
        let source = `package Test
import System

class Counter {
    var gets int32
    var sets int32
    var backing string?
    prop P string? {
        get {
            gets++
            return backing
        }
        set {
            sets++
            backing = value
        }
    }
}

func main() {
    let c = Counter{}
    let first = (c.P ??= "one")
    Console.WriteLine("${first} gets=${c.gets} sets=${c.sets}")
    let second = (c.P ??= "two")
    Console.WriteLine("${second} gets=${c.gets} sets=${c.sets}")
}

main()`
        Assert.Equal(
            "one gets=1 sets=1${Environment.NewLine}one gets=2 sets=1${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// `int32? ??= int32` yields `int32` (C#: the underlying type when the right side converts to it).
    @Fact
    func NullableValueType_ResultIsUnderlyingType() {
        let source = `package Test
import System

func main() {
    var n int32? = nil
    let first int32 = (n ??= 42)
    let second int32 = (n ??= 7)
    Console.WriteLine("${first} ${second} ${n}")
}

main()`
        Assert.Equal("42 42 42${Environment.NewLine}", CompileAndRun(source))
    }

    /// `??=` works as a call argument, a `return` value, a lambda body and inside a larger expression.
    @Fact
    func ValuePositions_ArgumentReturnLambdaAndCondition() {
        let source = `package Test
import System

func show(s string) string -> "[" + s + "]"
func pick(x string?) string {
    var y = x
    return y ??= "default"
}

func main() {
    var s string? = nil
    Console.WriteLine(show(s ??= "arg"))
    Console.WriteLine(pick(nil) + " " + pick("given"))
    var w string? = nil
    let f () -> string = () -> w ??= "lambda"
    Console.WriteLine(f() + " " + w!!)
    var m string? = nil
    Console.WriteLine((m ??= "abc").Length + 1)
}

main()`
        Assert.Equal(
            "[arg]${Environment.NewLine}default given${Environment.NewLine}lambda lambda${Environment.NewLine}4${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// `a ??= b ??= c` is `a ??= (b ??= c)`, as in C#; the inner assignment runs only when `a` is nil.
    @Fact
    func Chained_IsRightAssociative() {
        let source = `package Test
import System

func main() {
    var a string? = nil
    var b string? = nil
    let r = (a ??= b ??= "c")
    Console.WriteLine("${r} ${a} ${b}")
    var c string? = "kept"
    var d string? = nil
    let r2 = (c ??= d ??= "unused")
    Console.WriteLine("${r2} ${c} ${d ?? "nil"}")
}

main()`
        Assert.Equal("c c c${Environment.NewLine}kept kept nil${Environment.NewLine}", CompileAndRun(source))
    }

    /// A right side that may be nil keeps the result `T?`; nil is stored and yielded.
    @Fact
    func NullableRhs_YieldsNullableResult() {
        let source = `package Test
import System

func main() {
    var maybe string? = nil
    var t string? = nil
    let r string? = (t ??= maybe)
    Console.WriteLine(r ?? "nil")
    var n int32? = nil
    var other int32? = nil
    let k int32? = (n ??= other)
    Console.WriteLine(k ?? -1)
}

main()`
        Assert.Equal("nil${Environment.NewLine}-1${Environment.NewLine}", CompileAndRun(source))
    }

    /// A CLR indexer target (`Dictionary`) evaluates its receiver and key once in value position.
    @Fact
    func CompositeIndexer_EvaluatesKeyOnce() {
        let source = `package Test
import System
import System.Collections.Generic

var log = ""
func key() string {
    log += "k"
    return "k"
}

func main() {
    let d = Dictionary[string, string?]()
    d["k"] = nil
    let first = (d[key()] ??= "set")
    let second = (d[key()] ??= "ignored")
    Console.WriteLine("${first} ${second} ${log} ${d["k"]}")
}

main()`
        Assert.Equal("set set kk set${Environment.NewLine}", CompileAndRun(source))
    }

    /// An awaited right side spills correctly in statement and value position and runs only when the target is nil.
    @Fact
    func AwaitRhs_InBothPositions_RunsOnlyWhenNil() {
        let source = `package Test
import System
import System.Threading.Tasks

var log = ""
async func get(s string) string {
    await Task.Yield()
    log += s
    return s
}
async func run() string {
    var a string? = nil
    a ??= await get("a")
    let kept = (a ??= await get("x"))
    var b string? = nil
    let made = (b ??= await get("b"))
    return "${kept} ${made} ${log}"
}

func main() {
    Console.WriteLine(run().Result)
}

main()`
        Assert.Equal("a b ab${Environment.NewLine}", CompileAndRun(source))
    }

    /// `yield x ??= v` yields the final value in an iterator.
    @Fact
    func IteratorYield_ValuePosition() {
        let source = `package Test
import System

func gen() sequence[string] {
    var x string? = nil
    yield x ??= "first"
    yield x ??= "second"
}

func main() {
    for s in gen() {
        Console.WriteLine(s)
    }
}

main()`
        Assert.Equal("first${Environment.NewLine}first${Environment.NewLine}", CompileAndRun(source))
    }

    /// Statement-position `??=` (also in a for-header post statement) keeps its behavior.
    @Fact
    func ForHeaderAndStatement_Unchanged() {
        let source = `package Test
import System

func main() {
    var count = 0
    for var i string? = nil; i == nil; i ??= "done" {
        count++
    }
    var s string? = "keep"
    s ??= "lost"
    Console.WriteLine("${count} ${s}")
}

main()`
        Assert.Equal("1 keep${Environment.NewLine}", CompileAndRun(source))
    }

    /// Review of #4980: the value is converted to the target once, so a boxed value stored in an `object?` target is the same object the expression yields.
    @Fact
    func BoxedValue_StoredAndYieldedValueAreTheSameObject() {
        let source = `package Test
import System

func main() {
    var x object? = nil
    let r = (x ??= 42)
    Console.WriteLine("${object.ReferenceEquals(x, r)} ${r}")
    var big int64? = nil
    let widened int64 = (big ??= 5)
    Console.WriteLine(widened)
}

main()`
        Assert.Equal("True 42${Environment.NewLine}5${Environment.NewLine}", CompileAndRun(source))
    }

    /// Review of #4980: a throwing right side is the coalesce fallback, in statement and value position; it runs only when the target is nil.
    @Fact
    func ThrowingRhs_StatementAndValuePositions() {
        let source = `package Test
import System

func main() {
    var s string? = "kept"
    s ??= throw Exception("missing")
    Console.WriteLine(s)
    var t string? = "also kept"
    let k = (t ??= throw Exception("missing"))
    Console.WriteLine(k)
    var u string? = nil
    try {
        let _ = (u ??= throw Exception("thrown"))
    } catch (e Exception) {
        Console.WriteLine(e.Message)
    }
    try {
        u ??= throw Exception("thrown again")
    } catch (e Exception) {
        Console.WriteLine(e.Message)
    }
}

main()`
        Assert.Equal(
            "kept${Environment.NewLine}also kept${Environment.NewLine}thrown${Environment.NewLine}thrown again${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// Lambda and method-group right sides are target-typed by the nullable function-typed target in both positions.
    @Fact
    func LambdaAndMethodGroupRhs_TargetTyped() {
        let source = `package Test
import System

class Holder {
    var F (() -> int32)?
}
func seven() int32 -> 7

func main() {
    let h = Holder{}
    h.F ??= () -> 3
    var g (() -> int32)? = nil
    let picked = (g ??= seven)
    Console.WriteLine("${h.F!!()} ${picked()}")
}

main()`
        Assert.Equal("3 7${Environment.NewLine}", CompileAndRun(source))
    }

    /// The statement form keeps its lowering (`if read == nil { write }`),
    /// so its existing flow facts are unchanged: after `t ??= throw e` the
    /// target is non-nil on every path that continues and stays narrowed.
    @Fact
    func Statement_ThrowingRhs_KeepsItsNarrowing() {
        let source = `package Test
import System

func main() {
    var t string? = "text"
    t ??= throw Exception("missing")
    Console.WriteLine(t.Length)

    var e string? = "expr"
    let _ = (e ??= throw Exception("missing"))
    Console.WriteLine(e.Length)
}

main()`
        Assert.Equal("4${Environment.NewLine}4${Environment.NewLine}", CompileAndRun(source))
    }

    /// Review of #4980 / issue #5000: in value position the right side runs
    /// before the write, so a reference receiver or CLR indexer key held in a
    /// variable is snapshotted; a right side that reassigns it does not
    /// redirect the write (C#: the target is evaluated once). A struct
    /// receiver keeps writing through its storage.
    @Fact
    func ValuePosition_RhsReassigningReceiverOrKey_WritesTheOriginalTarget() {
        let source = `package Test
import System
import System.Collections.Generic

class Box {
    var F string?
}
struct S {
    var F string?
}

func main() {
    let first = Box{}
    let other = Box{}
    var box = first
    let r = (box.F ??= {
        box = other
        "v"
    })
    Console.WriteLine("${r} first=${first.F ?? "nil"} other=${other.F ?? "nil"}")
    let d = Dictionary[string, string?]()
    d["a"] = nil
    d["b"] = nil
    var key = "a"
    let r2 = (d[key] ??= {
        key = "b"
        "w"
    })
    Console.WriteLine("${r2} a=${d["a"] ?? "nil"} b=${d["b"] ?? "nil"}")
    var s = S{}
    let r3 = (s.F ??= "struct")
    Console.WriteLine("${r3} ${s.F ?? "nil"}")
}

main()`
        Assert.Equal(
            "v first=v other=nil${Environment.NewLine}w a=w b=nil${Environment.NewLine}struct struct${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// Issue #5000: in statement position a right side that reassigns a
    /// variable holding a reference receiver or CLR indexer argument (directly,
    /// through a helper call, or through a `ref` argument) still writes the
    /// target whose nil test ran, and a struct field receiver reassigned by
    /// the right side compiles and writes without violating the emitter's
    /// field-assignment receiver precondition.
    @Fact
    func StatementPosition_RhsReassigningReceiverOrKey_WritesTheOriginalTarget() {
        let source = `package Test
import System
import System.Collections.Generic
import System.Runtime.CompilerServices

class Box {
    var F string?
    var backing string?
    prop P string? {
        get -> backing
        set { backing = value }
    }
}
struct S {
    var Tag int32
    var F string?
}
func replaceBox(ref target Box, next Box) string {
    target = next
    return "ref"
}
var globalKey = "a"
func mutateGlobalKey() string {
    globalKey = "b"
    return "global"
}
func fillViaInAndRefAlias(d Dictionary[string, string?], in key string, ref alias string) {
    d[key] ??= {
        alias = "b"
        "inAlias"
    }
}
func fillViaRefAndGlobalCall(d Dictionary[string, string?], ref key string) {
    d[key] ??= mutateGlobalKey()
}
func fillViaReassignedCallable(d Dictionary[string, string?], noop () -> string) {
    var key = "a"
    var change () -> string = func () string {
        key = "b"
        return "callable"
    }
    d[key] ??= {
        let v = change()
        change = noop
        v
    }
}

func main() {
    let first = Box{}
    let other = Box{}
    var box = first
    box.F ??= {
        box = other
        "v"
    }
    Console.WriteLine("first=${first.F ?? "nil"} other=${other.F ?? "nil"}")

    let propFirst = Box{}
    let propOther = Box{}
    var propBox = propFirst
    propBox.P ??= {
        propBox = propOther
        "p"
    }
    Console.WriteLine("propFirst=${propFirst.P ?? "nil"} propOther=${propOther.P ?? "nil"}")

    let sbFirst = StrongBox[string?](nil)
    let sbOther = StrongBox[string?](nil)
    var sb = sbFirst
    sb.Value ??= {
        sb = sbOther
        "sb"
    }
    Console.WriteLine("sbFirst=${sbFirst.Value ?? "nil"} sbOther=${sbOther.Value ?? "nil"}")

    var d = Dictionary[string, string?]()
    d["a"] = nil
    d["b"] = nil
    var key = "a"
    d[key] ??= {
        key = "b"
        "w"
    }
    Console.WriteLine("a=${d["a"] ?? "nil"} b=${d["b"] ?? "nil"}")

    let d2 = Dictionary[string, string?]()
    d2["a"] = nil
    var dictTarget = d2
    var dictKey = "a"
    let swapDictAndKey = func () string {
        dictTarget = d
        dictKey = "b"
        return "helper"
    }
    dictTarget[dictKey] ??= swapDictAndKey()
    Console.WriteLine("d2a=${d2["a"] ?? "nil"} db=${d["b"] ?? "nil"}")

    let refFirst = Box{}
    let refOther = Box{}
    var refBox = refFirst
    refBox.F ??= replaceBox(ref refBox, refOther)
    Console.WriteLine("refFirst=${refFirst.F ?? "nil"} refOther=${refOther.F ?? "nil"}")

    var s = S{Tag: 1, F: nil}
    s.F ??= {
        s = S{Tag: 2, F: "other"}
        "struct"
    }
    Console.WriteLine("sTag=${s.Tag} sF=${s.F ?? "nil"}")

    let dIn = Dictionary[string, string?]()
    dIn["a"] = nil
    dIn["b"] = nil
    var sharedKey = "a"
    fillViaInAndRefAlias(dIn, in sharedKey, ref sharedKey)
    Console.WriteLine("inA=${dIn["a"] ?? "nil"} inB=${dIn["b"] ?? "nil"}")

    let dGlobal = Dictionary[string, string?]()
    dGlobal["a"] = nil
    dGlobal["b"] = nil
    globalKey = "a"
    fillViaRefAndGlobalCall(dGlobal, ref globalKey)
    Console.WriteLine("globA=${dGlobal["a"] ?? "nil"} globB=${dGlobal["b"] ?? "nil"}")

    let dCall = Dictionary[string, string?]()
    dCall["a"] = nil
    dCall["b"] = nil
    fillViaReassignedCallable(dCall, () -> "noop")
    Console.WriteLine("callA=${dCall["a"] ?? "nil"} callB=${dCall["b"] ?? "nil"}")

    let dTuple = Dictionary[ValueTuple[int32, int32], string?]()
    dTuple[ValueTuple[int32, int32](0, 0)] = nil
    dTuple[ValueTuple[int32, int32](1, 0)] = nil
    var tupleKey = ValueTuple[int32, int32](0, 0)
    dTuple[tupleKey] ??= {
        tupleKey.Item1 = 1
        "tupleRhs"
    }
    Console.WriteLine("t00=${dTuple[ValueTuple[int32, int32](0, 0)] ?? "nil"} t10=${dTuple[ValueTuple[int32, int32](1, 0)] ?? "nil"}")
}

main()`
        Assert.Equal(
            "first=v other=nil${Environment.NewLine}" +
                "propFirst=p propOther=nil${Environment.NewLine}" +
                "sbFirst=sb sbOther=nil${Environment.NewLine}" +
                "a=w b=nil${Environment.NewLine}" +
                "d2a=helper db=nil${Environment.NewLine}" +
                "refFirst=ref refOther=nil${Environment.NewLine}" +
                "sTag=2 sF=struct${Environment.NewLine}" +
                "inA=inAlias inB=nil${Environment.NewLine}" +
                "globA=global globB=nil${Environment.NewLine}" +
                "callA=callable callB=nil${Environment.NewLine}" +
                "t00=tupleRhs t10=nil${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// Issue #5018: imported dependent generic bounds that mention a non-zero
    /// generic parameter position (`where TThird : IList<TSecond>`) resolve
    /// the referenced parameter slot instead of equating every open generic
    /// parameter with slot 0 via a nil `FullName`, and derived interfaces that
    /// redeclare a generic method with a renamed method type parameter hide the
    /// base interface declaration instead of reporting an ambiguity.
    @Fact
    func ImportedDependentGenericBound_ResolvesNonInitialTypeParameterPosition() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System.Collections.Generic;
namespace DependentBound5018;
public class Coupled<TFirst, TSecond, TThird>
    where TThird : IList<TSecond>
{
    public string Tag { get; set; } = "ok";
}
public interface IBaseEcho {
    T Echo<T>(T value);
}
public interface IDerivedEcho : IBaseEcho {
    new U Echo<U>(U value);
}`, "DependentBound5018")
        let validSource = `package Consumer
import System
import System.Collections.Generic
import DependentBound5018
class First {}
class Second {}
class EchoImpl : IDerivedEcho {
    func Echo[T](value T) T -> value
}
let c = Coupled[First, Second, List[Second]]()
let d IDerivedEcho = EchoImpl()
Console.WriteLine("${c.Tag} ${d.Echo("hi")}")`
        let executable = fixture.Compile(validSource, "DependentBoundValid5018", true, "/r:" + contract)
        IlVerifier.Verify(contract)
        IlVerifier.Verify(executable, []string{contract})
        Assert.Equal("ok hi\n", fixture.Run(executable))
        let invalidSource = `package Consumer
import System.Collections.Generic
import DependentBound5018
class First {}
class Second {}
let _ = Coupled[First, Second, List[First]]()`
        let (code, output) = fixture.TryCompile(invalidSource, "DependentBoundInvalid5018", true, "/r:" + contract)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0152", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func StructReceivers_InvalidArrayElement_ThrowsBeforeIndexerArguments(valuePosition bool, suspendingArgument bool) {
        let source = `package Test
import System
import System.Threading.Tasks
var calls = 0
func key() int32 {
    calls++
    return 0
}
async func delayedKey() int32 {
    await Task.Yield()
    return key()
}
async func run() {
    var a = []ArraySegment[string?]{ArraySegment[string?]([]string?{nil})}
    try {
        INVALID_ASSIGN
    } catch (ex IndexOutOfRangeException) {
        Console.WriteLine("bounds ${calls}")
    }
    VALID_ASSIGN
    Console.WriteLine("${a[0][0] ?? "nil"} ${calls}")
}
run().Wait()`.Replace(
                "INVALID_ASSIGN",
                if valuePosition {
                    `let _ = (a[1][KEY()] ??= "lost")`
                } else {
                    `a[1][KEY()] ??= "lost"`
                }
            ).Replace(
                "VALID_ASSIGN",
                if valuePosition {
                    `let _ = (a[0][KEY()] ??= "v")`
                } else {
                    `a[0][KEY()] ??= "v"`
                }
            ).Replace(
                "KEY()",
                if suspendingArgument {
                    "await delayedKey()"
                } else {
                    "key()"
                }
            )
        Assert.Equal("bounds 0${Environment.NewLine}v 1${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func Issue4984_BranchyRhsWithNonNilArms_YieldsUnderlyingType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package Test
import System

open class Animal {
    open func Kind() string -> "animal"
}
class Dog : Animal {
    override func Kind() string -> "dog"
}
class Cat : Animal {
    override func Kind() string -> "cat"
}

func TernaryStr(flag bool) string {
    var s string? = nil
    return s ??= (flag ? "a" : "b")
}

func IfStr(flag bool) string {
    var s string? = nil
    return s ??= if flag { "c" } else { "d" }
}

func SwitchStr(n int32) string {
    var s string? = nil
    return s ??= switch n {
        case 1: "e"
        default: "f"
    }
}

func BlockStr() string {
    var s string? = nil
    return s ??= {
        defer Console.Write("")
        "g"
    }
}

func SiblingTargetTyped(flag bool) string {
    var a Animal? = nil
    let picked Animal = (a ??= (flag ? Dog() : Cat()))
    return picked.Kind()
}

func ValueTypeBranchy(flag bool) int32 {
    var n int32? = nil
    return n ??= (flag ? 10 : 20)
}

func StatementNarrows(flag bool) int32 {
    var s string? = nil
    s ??= (flag ? "abc" : "de")
    return s.Length
}

func NullableArmStaysNullable(flag bool) string {
    var s string? = nil
    let r string? = (s ??= if flag { nil } else { "z" })
    return r ?? "nil"
}

Console.WriteLine("${TernaryStr(true)} ${TernaryStr(false)} ${IfStr(true)} ${SwitchStr(2)} ${BlockStr()} ${SiblingTargetTyped(true)} ${SiblingTargetTyped(false)} ${ValueTypeBranchy(false)} ${StatementNarrows(true)} ${NullableArmStaysNullable(true)}")`
        Assert.Equal("a b c f g dog cat 20 3 nil${Environment.NewLine}", CompileAndRun(source))

        let (code, output) = fixture.TryCompile(`package Invalid4984
func Bad(flag bool) string {
    var s string? = nil
    return s ??= if flag { nil } else { "z" }
}`, "Invalid4984", false)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0155", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StructReceivers_ArrayElementsAndNestedFields_KeepTheirStorage(valuePosition bool) {
        let source = `package Test
import System

struct S {
    var F string?
    var gets int32
    var sets int32
    prop P string? {
        get {
            gets++
            return F
        }
        set {
            sets++
            F = value
        }
    }
}
struct Outer {
    var Inner S
}
class Holder {
    var O Outer
}
var calls = 0
func index() int32 {
    calls++
    return 0
}
func main() {
    var a = []Outer{Outer{}}
    ARRAY_ASSIGN
    let h = Holder{}
    NESTED_ASSIGN
    var o = Outer{}
    LOCAL_ASSIGN
    PROPERTY_ASSIGN
    KEPT_ASSIGN
    Console.WriteLine("${a[0].Inner.F ?? "nil"} ${h.O.Inner.F ?? "nil"} ${o.Inner.F ?? "nil"} ${calls}")
    Console.WriteLine("${a[0].Inner.gets} ${a[0].Inner.sets} ${h.O.Inner.gets} ${h.O.Inner.sets}")
}
main()`.Replace(
                "ARRAY_ASSIGN",
                if valuePosition {
                    `Console.WriteLine(a[index()].Inner.F ??= "array")`
                } else {
                    `a[index()].Inner.F ??= "array"`
                }
            ).Replace(
                "NESTED_ASSIGN",
                if valuePosition {
                    `Console.WriteLine(h.O.Inner.P ??= "nested")`
                } else {
                    `h.O.Inner.P ??= "nested"`
                }
            ).Replace(
                "LOCAL_ASSIGN",
                if valuePosition {
                    `Console.WriteLine(o.Inner.F ??= "local")`
                } else {
                    `o.Inner.F ??= "local"`
                }
            ).Replace(
                "PROPERTY_ASSIGN",
                if valuePosition {
                    `Console.WriteLine(a[index()].Inner.P ??= "lost")`
                } else {
                    `a[index()].Inner.P ??= "lost"`
                }
            ).Replace(
                "KEPT_ASSIGN",
                if valuePosition {
                    `Console.WriteLine(a[index()].Inner.F ??= "lost")`
                } else {
                    `a[index()].Inner.F ??= "lost"`
                }
            )
        let values = if valuePosition {
            "array${Environment.NewLine}nested${Environment.NewLine}local${Environment.NewLine}array${Environment.NewLine}array${Environment.NewLine}"
        } else {
            ""
        }
        Assert.Equal(
            values + "array nested local 3${Environment.NewLine}1 0 1 1${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StructReceivers_AwaitRhs_SnapshotsOwnersAndIndicesWithoutCopyingStorage(valuePosition bool) {
        let source = `package Test
import System
import System.Threading.Tasks

struct S {
    var F string?
    prop P string? {
        get {
            return F
        }
        set {
            F = value
        }
    }
}
struct Outer {
    var Inner S
}
class Holder {
    var O Outer
}
async func run() string {
    var a = []S{S{}, S{}}
    let first = a
    let other = []S{S{}, S{}}
    var i = 0
    ARRAY_ASSIGN
    var h = Holder{}
    let firstHolder = h
    let otherHolder = Holder{}
    NESTED_ASSIGN
    return "${first[0].F ?? "nil"} ${other[1].F ?? "nil"} ${firstHolder.O.Inner.F ?? "nil"} ${otherHolder.O.Inner.F ?? "nil"}"
}
func main() {
    Console.WriteLine(run().Result)
}
main()`.Replace(
            "ARRAY_ASSIGN",
            (
                if valuePosition {
                    "let _ = ("
                } else {
                    ""
                }
            ) +
                `a[i].F ??= {
        await Task.Yield()
        a = other
        i = 1
        "array"
    }` +
                (
                    if valuePosition {
                        ")"
                    } else {
                        ""
                    }
                )
        )
            .Replace(
                "NESTED_ASSIGN",
                (
                    if valuePosition {
                        "let _ = ("
                    } else {
                        ""
                    }
                ) +
                    `h.O.Inner.P ??= {
        await Task.Yield()
        h = otherHolder
        "nested"
    }` +
                    (
                        if valuePosition {
                            ")"
                        } else {
                            ""
                        }
                    )
            )
        Assert.Equal("array nil nested nil${Environment.NewLine}", CompileAndRun(source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StructReceivers_RefReturningCall_IsEvaluatedOnce(valuePosition bool) {
        let source = `package Test
import System
struct S {
    var F string?
}
var calls = 0
func pick(a []S) ref S {
    calls++
    return ref a[0]
}
func main() {
    var a = []S{S{}}
    ASSIGN
    Console.WriteLine("${a[0].F ?? "nil"} ${calls}")
}
main()`.Replace(
            "ASSIGN",
            if valuePosition {
                `Console.WriteLine(pick(a).F ??= "ref")`
            } else {
                `pick(a).F ??= "ref"`
            }
        )
        Assert.Equal(
            (
                if valuePosition {
                    "ref${Environment.NewLine}"
                } else {
                    ""
                }
            ) +
                "ref 1${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    /// Review of #4980: a target-less lambda whose body ends in `??=` infers
    /// `void`, as one ending in `=` does (issue #2152), in block and expression
    /// bodies, so it still passes as a `() -> void` callback. With a target
    /// type the lambda yields the value.
    @Fact
    func LambdaTail_InfersVoidLikeAssignment_UnlessTargetTyped() {
        let source = `package Test
import System

func run(cb () -> void) {
    cb()
}

func main() {
    var x string? = nil
    let fill = () -> {
        x ??= "block"
    }
    run(fill)
    var y string? = nil
    let fillExpr = () -> y ??= "expr"
    run(fillExpr)
    var z string? = nil
    let get () -> string = () -> z ??= "typed"
    var a string? = nil
    run(() -> {
        a ??= "direct"
    })
    var c string? = nil
    let f Func[string] = () -> c ??= "func"
    var d string? = nil
    let act Action = () -> d ??= "action"
    act()
    Console.WriteLine("${x} ${y} ${get()} ${a} ${f()} ${d}")
}

main()`
        Assert.Equal("block expr typed direct func action${Environment.NewLine}", CompileAndRun(source))
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue4967_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{
                    "/out:" + outPath,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/nowarn:GS9100",
                    srcPath
                }
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed (exit ` + "$compileExit" + `):
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
                IlVerifier.Verify(outPath)
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(Path.ChangeExtension(outPath, ".runtimeconfig.json"))
                psi.ArgumentList.Add(outPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                // Drain both pipes concurrently and enforce the timeout before
                // collecting them, so a stalled sample fails instead of hanging.
                let stdoutTask = proc.StandardOutput.ReadToEndAsync()
                let stderrTask = proc.StandardError.ReadToEndAsync()
                if !proc.WaitForExit(30_000) {
                    try {
                        proc.Kill(entireProcessTree: true)
                    } catch (InvalidOperationException) { }
                    Assert.Fail("dotnet exec timed out")
                }
                let stdout = stdoutTask.GetAwaiter().GetResult()
                let stderr = stderrTask.GetAwaiter().GetResult()
                Assert.True(proc.ExitCode == 0, (`sample exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch { }
            }
        }
    }
}
