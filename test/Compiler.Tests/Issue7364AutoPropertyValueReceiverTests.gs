// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import Xunit

/// #7364: a read of an auto-property inside its declaring type gives a copy of a value, as it does outside,
/// so a mutating call does not change the property. Writes that must reach storage still do.
class Issue7364AutoPropertyValueReceiverTests {
    @Fact
    func MutatingCallOnOwnAutoProperty_ChangesACopy() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package P7364
import System
import System.Collections.Generic
import System.Threading.Tasks

struct V {
    var N int32
    func Bump() { N++ }
}
struct Nest { var In V }
interface IB {
    func Bump();
    func Get() int32;
}
struct W : IB {
    var N int32
    func Bump() { N++ }
    func Get() int32 -> N
}
class Ref : IB {
    var N int32
    func Bump() { N++ }
    func Get() int32 -> N
}
class G[T IB] {
    prop P T { get; set; }
    init(p T) { P = p }
    func Run() int32 {
        P.Bump()
        return P.Get()
    }
}
struct Owner {
    prop P V { get; set; }
    func Run() int32 {
        P.Bump()
        this.P.Bump()
        return P.N
    }
}
class C {
    prop P V { get; set; }
    prop Q Nest { get; set; }
    prop R V { get; }
    prop M V? { get; }
    prop E List[int32].Enumerator { get; set; }
    shared {
        prop S V { get; set; }
    }
    init() {
        R.Bump()
        P.Bump()
        M = V{N: 3}
        Console.WriteLine("init " + R.N.ToString() + P.N.ToString())
    }
    func Iterate() sequence[int32] {
        P.Bump()
        yield P.N
    }
    async func Later() int32 {
        P.Bump()
        await Task.Yield()
        P.Bump()
        return P.N
    }
    func Run(other C) {
        P.Bump()
        this.P.Bump()
        other.P.Bump()
        Q.In.Bump()
        R.Bump()
        S.Bump()
        M!!.Bump()
        let later = () -> { P.Bump() }
        later()
        let numbers = List[int32]()
        numbers.Add(7)
        E = numbers.GetEnumerator()
        E.MoveNext()
        Console.WriteLine(P.N + other.P.N + Q.In.N + R.N + S.N + E.Current)
        Console.WriteLine(M!!.N)
        for n in Iterate() {
            Console.WriteLine(n)
        }
        Console.WriteLine(Later().Result)
        var owner = Owner{}
        Console.WriteLine(owner.Run())
        Console.WriteLine(G[W](W{}).Run())
        Console.WriteLine(G[Ref](Ref{}).Run())
    }
}
func Main() {
    C().Run(C())
}
`
        let dll = fixture.Compile(source, "copy7364", true)
        IlVerifier.Verify(dll)
        Assert.Equal("init 00\ninit 00\n0\n3\n0\n0\n0\n0\n1\n", fixture.Run(dll))
    }

    @Fact
    func WritesThroughOwnAutoProperty_StillReachStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package W7364
import System
import System.Collections.Generic

struct V { var Items []int32 }
class C {
    prop P V { get; set; }
    prop Count int32 { get; set; }
    prop Names List[int32] { get; }
    prop Fixed V { get; }
    init() {
        Fixed = V{Items: []int32{1}}
        Names = List[int32]()
        P = V{Items: []int32{0}}
        Count = 1
    }
    func Run() {
        P.Items[0] = 5
        P.Items[0] += 1
        Fixed.Items[0]++
        Count += 2
        let old = Count++
        Names.Add(1)
        Names[0] += 4
        Console.WriteLine(P.Items[0])
        Console.WriteLine(Fixed.Items[0])
        Console.WriteLine(old + Count)
        Console.WriteLine(Names[0])
    }
}
func Main() {
    C().Run()
}
`
        let dll = fixture.Compile(source, "write7364", true)
        IlVerifier.Verify(dll)
        Assert.Equal("6\n2\n7\n5\n", fixture.Run(dll))
    }
}
