// <copyright file="Issue7001IndexerReceiverStorageTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System.Text
import Xunit

class Issue7001IndexerReceiverStorageTests {
    @Theory
    @InlineData("RR")
    @InlineData("this.RR")
    func RefReadonlyProperty_RejectsBothIndexerWriteSpellings(receiver string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `struct S {
    var n int32
    prop this[i int32] int32 { get -> n; set -> n = value }
}
class B {
    var f S
    prop RR ref readonly S { get { return ref f } }
    func Run() {
        TARGET[0] = 5
    }
}
`.Replace("TARGET", receiver)
        let (code, output) = fixture.TryCompile(source, "RefReadonlyIndexer7017", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("(9,9,", output)
        Assert.Contains("error GS0127:", output)
    }

    @Fact
    func BareRefProperty_IndexAssignmentKeepsTheReturnedStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
struct Slot {
    var n int32
    prop this[i int32] int32 { get -> n; set -> n = value }
    prop this[i int32, j int32] int32 { get -> n; set -> n = value }
}
class Box {
    var field Slot
    var reads int32
    prop RP ref Slot {
        get {
            reads++
            return ref field
        }
    }
    func Run() {
        RP[0] = 7
        Console.Write("${field[0]}:$reads:")
        let assigned = (RP[0,0] = 8)
        Console.Write("$assigned:${field[0]}:$reads:")
        this.RP[0] = 9
        Console.Write("${field[0]}:$reads")
    }
}
Box().Run()
`, "RefPropertyIndexer7017", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("7:1:8:8:2:9:3"), fixture.RunBytes(program))
    }

    @Fact
    func CompoundIndexerGetterReadsTheSelectedStorageAfterTheIndex() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`package CompoundIndexer
import System
struct Cell {
    var Value int32
    prop this[i int32] int32 {
        get {
            Console.Write("get:")
            return Value + i
        }
        set {
            Console.Write("set:")
            Value = value - i
        }
    }
}
func Index(ref cell Cell) int32 {
    Console.Write("index:")
    cell.Value = 46
    return 1
}
func Right() int32 {
    Console.Write("value:")
    return 7
}
func Main() {
    let cells = []Cell{Cell{Value: 6}}
    let updated = (cells[0][Index(ref cells[0])] += Right())
    Console.Write("$updated:${cells[0].Value};")
    cells[0].Value = 6
    let span = Span[Cell](cells)
    let old = span[0][Index(ref cells[0])]++
    Console.Write("$old:${cells[0].Value}")
}
`, "NativeCompoundIndexer7096", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal("index:get:value:set:54:53;index:get:set:47:47", fixture.Run(program))
    }

    @Fact
    func ImportedCompoundIndexerPreservesTheReceiverThroughYieldingIndex() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let imported = fixture.CompileCSharp(`namespace CompoundIndexer7096;
public struct Cell {
    public int Value;
    public int this[int i] {
        get => Value + i;
        set => Value = value - i;
    }
}`, "CompoundIndexer7096")
        let program = fixture.Compile(`package CompoundIndexer
import CompoundIndexer7096
import System
func Update(cells []Cell) sequence[int32] {
    cells[0][{
        yield 1
        cells[0].Value = 46
        1
    }] += 7
    yield cells[0].Value
}
func Main() {
    let cells = []Cell{Cell{Value: 6}}
    for value in Update(cells) {
        Console.Write("$value:${cells[0].Value};")
    }
}
`, "ImportedCompoundIndexer7096", executable: true, "/r:" + imported)
        IlVerifier.Verify(program, []string{imported})
        Assert.Equal("1:6;53:53;", fixture.Run(program))
    }

    @Fact
    func ArrayAndSliceLocationsRebuildAfterSuspendingCallsAndArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let app = fixture.Compile(`import System
import System.Threading.Tasks
struct Cell {
    var V int32
    func Add(n int32) { V += n }
}
class Owner { var Cells []Cell = []Cell{Cell{V: 1}} }
class Holder {
    var Owner Owner = Owner()
    func Borrow() ref Owner { return ref Owner }
}
func Add(ref n int32, by int32) { n += by }
async func Next() int32 {
    await Task.Yield()
    return 6
}
async func Run() {
    let h = Holder()
    let s = slice[Cell]{Cell{V: 1}}
    h.Borrow().Cells[0].Add(await Next())
    s[0].Add(await Next())
    Add(ref s[0].V, {
        var n = 0
        if s[0].V > 0 { n = await Next() }
        n
    })
    Console.Write("${h.Owner.Cells[0].V}:${s[0].V}")
}
Run().Wait()
`, "RebuildAcrossSuspension7054", executable: true)
        IlVerifier.Verify(app)
        Assert.Equal("7:13", fixture.Run(app))
    }

    @Fact
    func IteratorRebuildsEarlierRefArgumentsAfterYield() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let app = fixture.Compile(`import System
struct Cell { var Value int32 }
func Add(ref n int32, by int32) { n += by }
func Run(a []Cell, s slice[Cell]) sequence[int32] {
    Add(ref a[0].Value, {
        yield 1
        6
    })
    s[0].Value += {
        yield 2
        6
    }
}
let a = []Cell{Cell{Value: 1}}
let s = slice[Cell]{Cell{Value: 2}}
for n in Run(a, s) {
    Console.Write("$n:${a[0].Value}:${s[0].Value};")
}
Console.Write("${a[0].Value}:${s[0].Value}")
`, "IteratorRebuild7054", executable: true)
        IlVerifier.Verify(app)
        Assert.Equal("1:1:2;2:7:2;7:8", fixture.Run(app))
    }

    @Fact
    func HeapOwnerReachedThroughABorrowSurvivesAwaitWithoutRetainingTheBorrow() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let imported = fixture.CompileCSharp(`namespace HeapOwner7054;
public struct Cell { public int Value; public Owner Owner; }
public class Owner { public Cell Cell; }
public class Holder {
    public Owner Owner = new();
    public Cell Cell = new() { Owner = new() };
    public ref Owner BorrowOwner() => ref Owner;
    public ref Cell BorrowCell() => ref Cell;
}`, "HeapOwner7054")
        let app = fixture.Compile(`import System
import System.Threading.Tasks
import HeapOwner7054
async func Replace(h Holder) int32 {
    await Task.Yield()
    h.Owner = Owner()
    h.Cell.Owner = Owner()
    return 6
}
async func Run() {
    let h = Holder()
    let first = h.Owner
    h.BorrowOwner().Cell.Value = await Replace(h)
    let second = h.Cell.Owner
    h.BorrowCell().Owner.Cell.Value += await Replace(h)
    Console.Write("${first.Cell.Value}:${second.Cell.Value}:${h.Owner.Cell.Value}:${h.Cell.Owner.Cell.Value}")
}
Run().Wait()
`, "HeapOwnerConsumer7054", executable: true, "/r:" + imported)
        IlVerifier.Verify(app, []string{imported})
        Assert.Equal("6:6:0:0", fixture.Run(app))
    }

    @Fact
    func ControlFlowValuesPreserveBorrowedReceiverAndOperandOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
struct Cell {
    var V int32
    func Add(n int32) { V += n }
}
class Counter { var F int32 }
func Index() int32 {
    Console.Write("index:")
    return 0
}
func Add(ref result int32, n int32) { result += n }
func Run(flag int32) {
    let a = []Cell{Cell{V: 5}}
    let s = Span[Cell](a)
    let gate = []int32{0}
    s[Index()].V = {
        var n = 0
        if flag > 0 { n = 6 }
        Console.Write("value:")
        n
    }
    Console.Write("${a[0].V}:")
    s[0].Add({
        var n = 0
        try { n = 3 } finally { Console.Write("finally:") }
        n
    })
    Add(ref s[0].V, {
        var n = 0
        lock gate { n = 7 }
        n
    })
    let counter = Counter()
    counter.F += {
        var n = 0
        lock counter { n = 4 }
        n
    }
    Console.Write("${a[0].V}:${counter.F}")
}
Run(1)
`, "BorrowedBlockValues7054", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("index:value:6:finally:16:4"), fixture.RunBytes(program))
    }

    @Fact
    func BorrowedReceiverCannotCrossChannelIterationInLiftedValue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package P
import System
struct Cell { var V int32 }
async func Run(ch chan[int32]) {
    let a = []Cell{Cell{V: 5}}
    let s = Span[Cell](a)
    s[0].V = {
        var n = 0
        for v in ch { n = v }
        n
    }
}
`, "BorrowedBlockSuspension7054", executable: false)
        Assert.NotEqual(0, code)
        Assert.Matches("\\([789],\\d+,\\d+,\\d+\\): error GS0604:", output)
    }

    @Fact
    func ArrayAndSliceLocationsRebuildAfterSuspendingCallsAndArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let app = fixture.Compile(`import System
import System.Threading.Tasks
struct Cell {
    var V int32
    func Add(n int32) { V += n }
}
class Owner { var Cells []Cell = []Cell{Cell{V: 1}} }
class Holder {
    var Owner Owner = Owner()
    func Borrow() ref Owner { return ref Owner }
}
func Add(ref n int32, by int32) { n += by }
async func Next() int32 {
    await Task.Yield()
    return 6
}
async func Run() {
    let h = Holder()
    let s = slice[Cell]{Cell{V: 1}}
    h.Borrow().Cells[0].Add(await Next())
    s[0].Add(await Next())
    Add(ref s[0].V, {
        var n = 0
        if s[0].V > 0 { n = await Next() }
        n
    })
    Console.Write("${h.Owner.Cells[0].V}:${s[0].V}")
}
Run().Wait()
`, "RebuildAcrossSuspension7054", executable: true)
        IlVerifier.Verify(app)
        Assert.Equal("7:13", fixture.Run(app))
    }

    @Fact
    func IteratorRebuildsEarlierRefArgumentsAfterYield() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let app = fixture.Compile(`import System
struct Cell { var Value int32 }
func Add(ref n int32, by int32) { n += by }
func Run(a []Cell, s slice[Cell]) sequence[int32] {
    Add(ref a[0].Value, {
        yield 1
        6
    })
    s[0].Value += {
        yield 2
        6
    }
}
let a = []Cell{Cell{Value: 1}}
let s = slice[Cell]{Cell{Value: 2}}
for n in Run(a, s) {
    Console.Write("$n:${a[0].Value}:${s[0].Value};")
}
Console.Write("${a[0].Value}:${s[0].Value}")
`, "IteratorRebuild7054", executable: true)
        IlVerifier.Verify(app)
        Assert.Equal("1:1:2;2:7:2;7:8", fixture.Run(app))
    }

    @Fact
    func HeapOwnerReachedThroughABorrowSurvivesAwaitWithoutRetainingTheBorrow() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let imported = fixture.CompileCSharp(`namespace HeapOwner7054;
public struct Cell { public int Value; public Owner Owner; }
public class Owner { public Cell Cell; }
public class Holder {
    public Owner Owner = new();
    public Cell Cell = new() { Owner = new() };
    public ref Owner BorrowOwner() => ref Owner;
    public ref Cell BorrowCell() => ref Cell;
}`, "HeapOwner7054")
        let app = fixture.Compile(`import System
import System.Threading.Tasks
import HeapOwner7054
async func Replace(h Holder) int32 {
    await Task.Yield()
    h.Owner = Owner()
    h.Cell.Owner = Owner()
    return 6
}
async func Run() {
    let h = Holder()
    let first = h.Owner
    h.BorrowOwner().Cell.Value = await Replace(h)
    let second = h.Cell.Owner
    h.BorrowCell().Owner.Cell.Value += await Replace(h)
    Console.Write("${first.Cell.Value}:${second.Cell.Value}:${h.Owner.Cell.Value}:${h.Cell.Owner.Cell.Value}")
}
Run().Wait()
`, "HeapOwnerConsumer7054", executable: true, "/r:" + imported)
        IlVerifier.Verify(app, []string{imported})
        Assert.Equal("6:6:0:0", fixture.Run(app))
    }

    @Fact
    func ControlFlowValuesPreserveBorrowedReceiverAndOperandOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
struct Cell {
    var V int32
    func Add(n int32) { V += n }
}
class Counter { var F int32 }
func Index() int32 {
    Console.Write("index:")
    return 0
}
func Add(ref result int32, n int32) { result += n }
func Run(flag int32) {
    let a = []Cell{Cell{V: 5}}
    let s = Span[Cell](a)
    let gate = []int32{0}
    s[Index()].V = {
        var n = 0
        if flag > 0 { n = 6 }
        Console.Write("value:")
        n
    }
    Console.Write("${a[0].V}:")
    s[0].Add({
        var n = 0
        try { n = 3 } finally { Console.Write("finally:") }
        n
    })
    Add(ref s[0].V, {
        var n = 0
        lock gate { n = 7 }
        n
    })
    let counter = Counter()
    counter.F += {
        var n = 0
        lock counter { n = 4 }
        n
    }
    Console.Write("${a[0].V}:${counter.F}")
}
Run(1)
`, "BorrowedBlockValues7054", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("index:value:6:finally:16:4"), fixture.RunBytes(program))
    }

    @Fact
    func BorrowedReceiverCannotCrossChannelIterationInLiftedValue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package P
import System
struct Cell { var V int32 }
async func Run(ch chan[int32]) {
    let a = []Cell{Cell{V: 5}}
    let s = Span[Cell](a)
    s[0].V = {
        var n = 0
        for v in ch { n = v }
        n
    }
}
`, "BorrowedBlockSuspension7054", executable: false)
        Assert.NotEqual(0, code)
        Assert.Matches("\\([789],\\d+,\\d+,\\d+\\): error GS0604:", output)
    }

    @Fact
    func StructFieldIndexers_WriteTheSameStorageAsQualifiedAccess() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
struct Counter {
    var data int32
    prop P int32 { get -> data; set -> data = value }
    prop this[i int32] int32 { get -> data; set -> data = value + i }
    prop this[i int32, j int32] int32 { get -> data; set -> data = value + i + j }
}
struct Outer { var G Counter }
class Board {
    var F Counter
    var Nested Outer
    shared { var SF Counter }
    func Bare() {
        F[0] = 7
        Console.Write("${F.P}:")
        Console.Write("${(F[1, 2] = 8)}:${F.P}:")
        F[0, 1] += 2
        Console.Write("${F.P}:")
        SF[0] = 7
        Console.Write("${SF.P}:")
        SF[1, 2] = 8
        Console.Write("${SF.P}:")
        Nested.G[1, 2] = 8
        Console.Write("${Nested.G.P}\n")
    }
    func Qualified() {
        this.F[0] = 7
        Console.Write("${F.P}:")
        Console.Write("${(this.F[1, 2] = 8)}:${F.P}:")
        this.F[0, 1] += 2
        Console.Write("${F.P}:")
        Board.SF[0] = 7
        Console.Write("${SF.P}:")
        Board.SF[1, 2] = 8
        Console.Write("${SF.P}:")
        this.Nested.G[1, 2] = 8
        Console.Write("${Nested.G.P}\n")
    }
}
Board().Bare()
Board().Qualified()
`, "IndexerReceiverStorage7001", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("7:8:11:14:7:11:11\n7:8:11:14:7:11:11\n"), fixture.RunBytes(program))
    }

    @Fact
    func ReadonlyStructFields_WriteOnlyInTheirOwnInitializers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
struct Cfg {
    var n int32
    prop V int32 -> n
    prop this[i int32] int32 { get -> n; set -> n = value }
    prop this[i int32, j int32] int32 { get -> n; set -> n = value }
}
struct Nest { var G Cfg }
struct Record {
    let F Cfg
    init() { F = Cfg{n: 1} }
    func Mutate() {
        F[0,0]++
        Console.Write("${F.V}:")
    }
}
class C {
    let F Cfg = Cfg{n: 1}
    let O Nest = Nest{G: Cfg{n: 1}}
    init() {
        F[0] = 3
        Console.Write("${F.V}:")
        this.F[0,0] = 4
        Console.Write("${F.V}:")
    }
    shared {
        let Limit Cfg = Cfg{n: 1}
        init {
            Limit[0] = 3
            Console.Write("${Limit.V}:")
            C.Limit[0,0] = 4
            Console.Write("${Limit.V}:")
        }
    }
    func Mutate() {
        F[0] = 98
        this.F[0] += 1
        Limit[0] = 98
        F[0,0] = 99
        this.F[0,0] += 5
        this.O.G[0,0]++
        C.Limit[0,0] = 99
        Console.Write("${F.V}:${O.G.V}:${Limit.V}")
    }
}
Record().Mutate()
C().Mutate()
`, "ReadonlyIndexerReceiverStorage7001", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("1:3:4:3:4:4:1:4"), fixture.RunBytes(program))
    }

    @Fact
    func ImportedStructFields_KeepTheReceiverAcrossIndexSideEffects() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`namespace Slots7001;
public struct ImportedSlot {
    public int Value;
    public int this[int i] { get => Value; set => Value = value + i; }
    public int this[int i, int j] { get => Value; set => Value = value + i + j; }
}
public class ImportedBoard {
    public readonly ImportedSlot Slot;
}`, "ImportedSlot7001")
        let program = fixture.Compile(`import System
import Slots7001
class Board {
    var F ImportedSlot
    var calls int32
    func Index() int32 {
        calls++
        F = ImportedSlot{}
        return 1
    }
    func Run() {
        F[Index()] = 7
        Console.Write("${F.Value}:$calls:")
        let amount = (F[Index(), 2] = 8)
        Console.Write("$amount:${F.Value}:$calls")
    }
}
Board().Run()
let imported = ImportedBoard()
imported.Slot[1, 2] = 99
Console.Write(":${imported.Slot.Value}")
`, "ImportedStructStorage7001", executable: true, "/reference:$producer")
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal(Encoding.UTF8.GetBytes("8:1:8:11:2:0"), fixture.RunBytes(program))
    }
}
