// <copyright file="Issue6941NestedStructInitializerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System.Text
import Xunit

class Issue6941NestedStructInitializerTests {
    @Fact
    func FieldsMutateStorageThroughGenericAndImportedOwners() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`using System.Diagnostics.CodeAnalysis;
namespace Foreign6941;
public struct Cell<T> { public T Value; public int Init { get; init; } }
public class Box<T> { public Cell<T> Cell; public required int Marker { get; init; } }
public class Ready {
    public required Cell<int> Cell;
    [SetsRequiredMembers] public Ready() { Cell.Value = -1; }
}
`, "foreign6941")
        let dll = fixture.Compile(`package Fields6941
import System
import Foreign6941
struct Leaf[T] { var Value T }
struct Branch[T] { var Leaf Leaf[T] }
class Root[T] { var Branch Branch[T] }
data struct Record(Tag int32) { var Cell Leaf[int32] }
interface Writable { prop Number int32 { get; set; } }
struct WritableLeaf : Writable { prop Number int32 { get; set; } }
class Generic[T Writable] { var Member T }
open class Base { var Leaf Leaf[int32] }
func MakeOwner[T Base init()]() T -> T{Leaf: { Value = 12 }}
func MakeMember[T Writable]() Generic[T] -> Generic[T]() { Member = { Number = 13 } }
class Fields {
    shared { var Shared Root[int32] = Root[int32]() { Branch = { .Leaf: { Value = 5 } } } }
    var Own Branch[int32] = Branch[int32]{Leaf: { Value = 6 }}
}
func Main() {
    let root = Root[int32]() { Branch = { .Leaf: { Value = 1 } } }
    let branch = Branch[int32]{Leaf: { Value = 2 }}
    let box = Box[int32]() { Marker = 3, Cell = { Value = 4, Init = 7 } }
    let original = Record(8) { Cell = { Value = 9 } }
    let copy = original with { Cell = Leaf[int32]{Value: 10} }
    let elements = []Branch[int32]{Branch[int32]{Leaf: { Value = 11 }}}
    let fields = Fields()
    let ready = Ready() { Cell = { Value = 14 } }
    Console.Write("${root.Branch.Leaf.Value}:${branch.Leaf.Value}:${box.Marker}:${box.Cell.Value}:${box.Cell.Init}:${Fields.Shared.Branch.Leaf.Value}:${fields.Own.Leaf.Value}:${original.Cell.Value}:${copy.Cell.Value}:${elements[0].Leaf.Value}:${MakeOwner[Base]().Leaf.Value}:${MakeMember[WritableLeaf]().Member.Number}:${ready.Cell.Value}")
}
`, "fields6941", true, "/reference:" + library)
        IlVerifier.Verify(dll, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("1:2:3:4:7:5:6:9:10:11:12:13:14"), fixture.RunBytes(dll))
    }

    @Fact
    func CollectionAndRefEntriesUseOneReceiverInSourceOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package Collections6941
import System
struct Cell {
    var Value int32
    var Other int32
}
struct Counter {
    var Total int32
    func Add(value int32) { Total = Total * 10 + value }
    prop this[i int32] int32 {
        get { return Total }
        set { Total = Total * 100 + i * 10 + value }
    }
}
class RefSlots {
    var Value int32
    prop this[i int32] ref int32 {
        get {
            Console.Write("I")
            return ref Value
        }
    }
}
class Owner {
    var Counts Counter
    var Slot Cell
    var Slots RefSlots = RefSlots()
    prop RefCell ref Cell {
        get {
            Console.Write("R")
            return ref Slot
        }
    }
    init() { Console.Write("C") }
}
func Mark(value int32) int32 {
    Console.Write(value)
    return value
}
func Main() {
    let owner = Owner() {
        Counts = { Mark(1), ...[]int32{2}, [Mark(3)] = Mark(4) },
        RefCell = { Value = Mark(5), Other = Mark(8) },
        Slots = { [Mark(6)] = Mark(7) }
    }
    Console.Write(":${owner.Counts.Total}:${owner.Slot.Value}:${owner.Slot.Other}:${owner.Slots.Value}")
}
`, "collections6941", true)
        IlVerifier.Verify(dll)
        Assert.Equal(Encoding.UTF8.GetBytes("C134R586I7:1234:5:8:7"), fixture.RunBytes(dll))
    }

    @Fact
    func IndexedInitializerBlockEvaluatesAsAnOrdinaryRightHandSide() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package IndexBlock6941
import System
import System.Collections.Generic
func Main() {
    var y = 0
    let numbers = Dictionary[string, int32]{ ["a"] = 1, ["c"] = { y = 3
        y
    } }
    Console.Write("${numbers["a"]} ${numbers["c"]} $y")
}
`, "indexed-blocks6941", true)
        IlVerifier.Verify(dll)
        Assert.Equal(Encoding.UTF8.GetBytes("1 3 3"), fixture.RunBytes(dll))
    }

    @Fact
    func IndexedInitializerBlockAssignsTheOuterVariable() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package IndexAssign6941
import System
import System.Collections.Generic
class Node(Value int32) { var Cur Node? }
func Main() {
    var Cur = Node(1)
    let two = Node(2)
    let nodes = Dictionary[string, Node]{ ["c"] = Node(1), ["c"] = { Cur = two } }
    Console.Write("${Cur.Value} ${nodes["c"].Value}")
}
`, "indexed-assignment6941", true)
        IlVerifier.Verify(dll)
        Assert.Equal(Encoding.UTF8.GetBytes("2 2"), fixture.RunBytes(dll))
    }

    @Fact
    func WithDoesNotTreatABracedOverrideAsAnInPlaceUpdate() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Copy6941
class Inner { var Value int32 }
data struct Record(Tag int32) { var Member Inner = Inner() }
func Make(value Record) Record -> value with { Member = { Value = 4 } }
`, "copy6941", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,57,4,58): error GS0369:", output)
    }

    @Fact
    func FieldStorageSurvivesAwaitAndResumableBodies() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package Async6941
import System
import System.Threading.Tasks
struct Pair {
    var A int32
    var B int32
}
class Box { var Value Pair }
async func Number() int32 {
    await Task.Yield()
    return 4
}
async func Compute() int32 {
    let b = Box() { Value = { A = 3, B = await Number() } }
    return b.Value.A * 10 + b.Value.B
}
func Values() sequence[int32] {
    yield 1
    let b = Box() { Value = { A = 2 } }
    yield b.Value.A
}
func Main() {
    let create Func[Box] = () -> Box() { Value = { A = 3 } }
    for value in Values() {
        Console.Write(value)
    }
    Console.Write(create().Value.A)
    Console.Write(Compute().GetAwaiter().GetResult())
}
`, "async6941", true)
        IlVerifier.Verify(dll)
        Assert.Equal(Encoding.UTF8.GetBytes("12334"), fixture.RunBytes(dll))
    }

    @Theory
    @InlineData("prop Member Cell { get; set; }", "Member = { Value = 1 }", "9,22,9,28", "GS0499")
    @InlineData("let Member Cell", "Member = { Value = 1 }", "9,22,9,28", "GS0499")
    @InlineData(
        "prop Member ref readonly Cell { get { return ref Slot } }",
        "Member = { Value = 1 }",
        "9,22,9,28",
        "GS0499"
    )
    @InlineData("func Member() Cell -> Slot", "Member = { Value = 1 }", "9,22,9,28", "GS0582")
    @InlineData("prop Member Cell -> Slot", "Member = { Missing = 1 }", "9,33,9,40", "GS0158")
    @InlineData("prop Member Cell -> Slot", "Member = { [0] = 1 }", "9,37,9,38", "GS0116")
    func TargetsWithoutWritableStorageAreDiagnosed(
        declaration string,
        entry string,
        location string,
        diagnostic string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Rejected6941
struct Cell { var Value int32 }
class Owner {
    var Slot Cell
    prop Self Owner -> this
    ` + declaration + `
}
func Make() Owner {
    return Owner() { ` + entry + ` }
}
`, "rejected6941", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(${location}): error ${diagnostic}:", output)
    }

    @Fact
    func EmptyBracedInitializerStillEvaluatesTheGetter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`package Empty6941
import System
class Owner {
    prop Member bool {
        get {
            Console.Write("get")
            return true
        }
    }
}
let _ = Owner() { Member = {} }
`, "empty6941", true)
        IlVerifier.Verify(dll)
        Assert.Equal(Encoding.UTF8.GetBytes("get"), fixture.RunBytes(dll))
    }
}
