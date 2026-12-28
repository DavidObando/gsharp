// <copyright file="Issue4734ConstructorThisMultiAssignmentTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.Linq
import System.Reflection
import GSharp.Tests
import Xunit
import GSharp.Compiler.Tests

class Issue4734ConstructorThisMultiAssignmentTests {
    @Fact
    func ReadonlyCoalescingAssignmentKeepsTheConstructorReceiver() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package ReadonlyCoalescing
import System
class Cell {
    let Value int32?
    init() {
        let first = this.Value ??= 9
        let second = Value ??= Replacement()
        Console.Write("$first:$second:$Value")
    }
}
func Replacement() int32 {
    Console.Write("unexpected:")
    return 10
}
func Main() { let cell = Cell() }
`, "ReadonlyCoalescing7116", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("9:9:9", fixture.Run(dll))
    }

    @Fact
    func FieldInitializerLoopsCanContinue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package InitializerLoops
import System
class Cell {
    let Value int32 = {
        var sum = 0
        for var i = 0; i < 4; i++ {
            if i == 1 { continue }
            sum += i
        }
        sum
    }
    shared {
        let Count int32 = {
            var count = 0
            for var i = 0; i < 4; i++ {
                if i == 2 { continue }
                count++
            }
            count
        }
    }
}
func Main() { Console.Write("${Cell().Value}:${Cell.Count}") }
`, "InitializerLoops7116", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("5:3", fixture.Run(dll))
    }

    @Fact
    func BaseConstructorArgumentBlocksPreserveOrderAndTheEvaluationStack() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package BaseArgumentBlocks
import System
open class Base {
    init(a int32, b int32, c int32) { Console.Write("base:$a:$b:$c;") }
}
class Cell : Base {
    init(v int32) : base(Record("first:", 1), {
        var sum = 0
        for var i = 0; i < v; i++ {
            if i == 0 { continue }
            sum += i
        }
        try {
            Console.Write("second:")
        } finally {
            Console.Write("finally:")
        }
        sum
    }, Record("third:", 3)) { Console.Write("derived") }
}
func Record(text string, result int32) int32 {
    Console.Write(text)
    return result
}
func Main() { let cell = Cell(4) }
`, "BaseArgumentBlocks7116", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("first:second:finally:third:base:1:6:3;derived", fixture.Run(dll))
    }

    @Fact
    func ConstructorArgumentsDeclareTheirBranchResultLocals() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package ArgumentBranches
import System
open class Base {
    init(first int32, second int32) { Console.Write("$first:$second;") }
}
class Direct : Base {
    init(v int32) : base(Record(v), if v > 0 { v } else { throw InvalidOperationException("x") }) { }
    convenience init() { init(if Record(3) > 0 { 3 } else { throw InvalidOperationException("x") }) }
}
class Primary(v int32?) : Base(Record(4), Normalize(v ?? {
    var sum = 0
    while sum < 7 { sum++ }
    sum
})) { }
class Loops : Base {
    init(flag bool) : base(Record(5), if flag {
        var n = 0
        while n < 8 { n++ }
        n
    } else { 0 }) { }
}
func Record(value int32) int32 {
    Console.Write("[$value]")
    return value
}
func Normalize(value int32) int32 -> value
func Main() {
    let direct = Direct()
    let primary = Primary(nil)
    let loops = Loops(true)
    try { let bad = Direct(0) } catch (e InvalidOperationException) { Console.Write(e.Message) }
}
`, "ArgumentBranches7116", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("[3][3]3:3;[4]4:7;[5]5:8;[0]x", fixture.Run(dll))
    }

    @Fact
    func LiftedReadonlyStoresKeepTheOriginalConstructorReceiver() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package ReadonlyBlockStores
import System
import System.Threading.Tasks

struct Inner { var Value int32 }
struct Outer { var Inner Inner }
open class Base {
    let Seed int32
    init(seed int32) {
        Seed = if seed > 0 { seed } else { throw ArgumentOutOfRangeException("seed") }
    }
}
class Cell : Base {
    let Value int32
    let Nested Outer = Outer{Inner: Inner{Value: 1}}
    let Items []int32 = []int32{1}
    var Read () -> int32
    init(seed int32) : base(seed) {
        Read = () -> this.Value
        this.Value = {
            var z = 0
            if seed > 0 {
                Console.Write("value:")
                z = seed
            }
            z
        }
        Value += {
            var z = 1
            if seed > 0 { z = 2 }
            z
        }
        Value++
        this.Nested.Inner.Value = {
            var z = 0
            if seed > 0 { z = 9 }
            z
        }
        Items[0] = if seed > 0 { 5 } else { throw ArgumentOutOfRangeException("seed") }
    }
    convenience init() { init(3) }
    async func After() int32 {
        await Task.Yield()
        return Value
    }
    func Values() sequence[int32] {
        yield Seed
        yield Items[0]
    }
}
struct WithValue {
    let Value int32
    init(seed int32) {
        this.Value = if seed > 0 { seed } else { throw ArgumentOutOfRangeException("seed") }
        Value++
    }
}
class Primary(seed int32) {
    let Value int32 = {
        var z = 0
        if seed > 0 { z = seed }
        z
    }
}
class Initializer {
    var Raw int32
    prop Value int32 {
        get { return Raw }
        init { Raw = if value > 0 { value } else { throw ArgumentOutOfRangeException("value") } }
    }
    shared {
        let StaticValue int32
        init { StaticValue = if DateTime.UnixEpoch.Year > 0 { 11 } else { throw Exception() } }
    }
}
func Main() {
    let cell = Cell()
    let initializer = Initializer{Value: 10}
    Console.Write("${cell.Seed}:${cell.Value}:${cell.Read()}:${cell.Nested.Inner.Value}:${WithValue(4).Value}:${Primary(7).Value}:${initializer.Value}:${Initializer.StaticValue}:${cell.After().Result}:")
    for v in cell.Values() { Console.Write("$v:") }
}
`, "ReadonlyBlockStores", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal("value:3:6:6:9:5:7:10:11:6:3:5:", fixture.Run(dll))
    }

    @Theory
    @InlineData("class", "this.", "(3, 7)")
    @InlineData("class", "", "(3, 7)")
    @InlineData("class", "this.", "3, 7")
    @InlineData("class", "", "3, 7")
    @InlineData("struct", "this.", "(3, 7)")
    @InlineData("struct", "", "(3, 7)")
    @InlineData("struct", "this.", "3, 7")
    @InlineData("struct", "", "3, 7")
    func GetterOnlyConstructorStores_VerifyRunAndKeepReadonlyMetadata(kind string, receiver string, values string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile((`package InitOnlyRepro
import System

public ` + "$kind" + ` TupleProperties {
    public prop First int32 { get; }
    public prop Second int32 { get; }
    public init() {
        ` + "$receiver" + `First, ` + "$receiver" + `Second = ` + "$values" + `
    }
}
func Main() {
    let value = TupleProperties()
    Console.WriteLine(value.First)
    Console.WriteLine(value.Second)
}`), "InitOnlyRepro", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal(`3
7
`, fixture.Run(dll))
        let type = EmittedFixture.Load(dll).GetType("InitOnlyRepro.TupleProperties") ??
            throw InvalidOperationException("TupleProperties was not emitted")
        for name in[]string{"First", "Second"} {
            let property = type.GetProperty(name) ?? throw InvalidOperationException("Missing property " + name)
            Assert.Null(property.SetMethod)
            let field = type.GetField(
                "<" + name + ">k__BackingField",
                BindingFlags.NonPublic | BindingFlags.Instance
            ) ??
                throw InvalidOperationException("Missing backing field " + name)
            Assert.Equal(FieldAttributes.Private | FieldAttributes.InitOnly, field.Attributes)
        }
    }

    @Theory
    @InlineData("class")
    @InlineData("struct")
    func ReadonlyFieldsAndScalarInitializers_KeepTheirExistingContracts(kind string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile((`package ReadonlyControls
import System
public ` + "$kind" + ` Fields {
    public let First int32 = 1
    public let Second int32
    public prop Scalar int32 { get; }
    public init() {
        this.First, this.Second = (5, 11)
        this.Scalar = 13
    }
}
class Primary(seed int32) {
    public let Field int32 = seed
    public prop Value int32 -> Field + 1
}
func Main() {
    let value = Fields()
    let primary = Primary(17)
    Console.WriteLine(value.First)
    Console.WriteLine(value.Second)
    Console.WriteLine(value.Scalar)
    Console.WriteLine(primary.Field)
    Console.WriteLine(primary.Value)
}`), "ReadonlyControls", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal(`5
11
13
17
18
`, fixture.Run(dll))
        let type = EmittedFixture.Load(dll).GetType("ReadonlyControls.Fields") ??
            throw InvalidOperationException("Fields was not emitted")
        let fields = type.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)
        Assert.Equal(3, fields.Length)
        Assert.All(fields, (field FieldInfo) -> Assert.True(field.IsInitOnly, field.Name))
    }

    @Fact
    func MutableReceiversAndIndices_AreCapturedBeforeTheSingleTupleRhs() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package CaptureControls
import System
func Step(n int32) { order = order * 10 + n }
class Box {
    var Raw int32
    prop Value int32 {
        get { return Raw }
        set(v) {
            writes = writes * 10 + v
            Raw = v
        }
    }
}
func Target() Box {
    Step(1)
    return current
}
func Index() int32 {
    Step(2)
    return 0
}
func Rhs() (int32, int32, int32, int32) {
    Step(3)
    calls = calls + 1
    current = replacement
    return (7, 8, 9, 10)
}
class Control {
    var Raw int32
    prop Value int32 {
        get { return Raw }
        set(v) {
            writes = writes * 10 + v
            Raw = v
        }
    }
    init() { this.Value, current.Value, Target().Value, values[Index()] = Rhs() }
}
var order = 0
var writes = 0
var calls = 0
var old = Box{Raw: 5}
var current = old
var replacement = Box{Raw: 6}
var values = []int32{0}
let value = Control()
Console.WriteLine(order)
Console.WriteLine(writes)
Console.WriteLine(calls)
Console.WriteLine(value.Raw)
Console.WriteLine(old.Raw)
Console.WriteLine(current.Raw)
Console.WriteLine(values[0])`, "CaptureControls", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal(`123
789
1
7
9
6
10
`, fixture.Run(dll))
    }

    @Fact
    func StructPropertyReceivers_PreserveConstructorAndRefStorageIdentity() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package StructControls
import System
struct Counter {
    var Raw int32
    prop Value int32 { get { return Raw } set(v) { Raw = v } }
    init() { this.Value, this.Raw = (7, 8) }
}
func Update(ref value Counter) { value.Value, value.Raw = (9, 10) }
func Main() {
    var value = Counter()
    Console.WriteLine(value.Raw)
    Update(ref value)
    Console.WriteLine(value.Raw)
}`, "StructControls", executable: true)
        IlVerifier.Verify(dll)
        Assert.Equal(`8
10
`, fixture.Run(dll))
    }

    @Theory
    @InlineData("prop First int32 { get; }", "func Bad()", "this.First")
    @InlineData("let First int32", "func Bad()", "this.First")
    @InlineData("prop First int32 { get; }", "init(other C)", "other.First")
    @InlineData("let First int32", "init(other C)", "other.First")
    func MultiAssignment_DoesNotRelaxReadonlyReceiverProtection(member string, function string, target string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile((`package ReadonlyRejection
class C {
    ` + "$member" + `
    var Second int32
    ` + "$function" + ` {
        ` + "$target" + `, this.Second = (3, 7)
    }
}`), "ReadonlyRejection", executable: false)
        Assert.NotEqual(0, code)
        let errors = output
            .Split('\n')
            .Where((line string) -> line.Contains("error GS0127:", StringComparison.Ordinal))
            .ToArray()
        Assert.Single(errors)
        Assert.Contains("ReadonlyRejection.gs(6,", errors[0], StringComparison.Ordinal)
    }

    @Theory
    @InlineData("prop First int32 { get; }")
    @InlineData("let First int32")
    func DerivedConstructor_CannotWriteForeignReadonlyMembers(member string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile((`package OwnerRejection
open class Base {
    ` + "$member" + `
    init() { First = 1 }
}
class Derived : Base {
    var Second int32
    init() : base() {
        this.First, this.Second = (3, 7)
    }
}`), "OwnerRejection", executable: false)
        Assert.NotEqual(0, code)
        let errors = output
            .Split('\n')
            .Where((line string) -> line.Contains("error GS0127:", StringComparison.Ordinal))
            .ToArray()
        Assert.Single(errors)
        Assert.Contains("OwnerRejection.gs(9,", errors[0], StringComparison.Ordinal)
    }
}
