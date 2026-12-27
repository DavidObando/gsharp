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
