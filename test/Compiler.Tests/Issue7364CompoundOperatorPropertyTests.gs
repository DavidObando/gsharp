// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import Xunit

/// #7364: an instance `operator +=` changes its receiver, so a by-value property of a struct type is not
/// its target. As in C#, the binary operator and the setter apply. Variables still change in place.
class Issue7364CompoundOperatorPropertyTests {
    shared {
        private const Types string = `import System

struct V {
    var N int32
    func operator +=(d int32) { N += d * 100 }
    func operator -=(d int32) { N -= d * 100 }
}
`
    }

    @Fact
    func CompoundAssignmentToProperty_UsesBinaryOperatorAndSetter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "package C7364\n" + Types + `func (a V) operator +(d int32) V -> V{N: a.N + d}
func (a V) operator -(d int32) V -> V{N: a.N - d}
interface IH { prop H V { get; set; } }
open class Base { prop B V { get; set; } }
class C : Base, IH {
    prop P V { get; set; }
    prop H V { get; set; }
    shared {
        prop S V { get; set; }
    }
    func Run(other C) {
        P += 5
        this.P += 5
        other.P += 5
        P -= 1
        S += 5
        C.S += 5
        B += 5
        base.B += 5
        let h IH = this
        h.H += 5
        Console.WriteLine(P.N)
        Console.WriteLine(other.P.N)
        Console.WriteLine(S.N)
        Console.WriteLine(B.N)
        Console.WriteLine(H.N)
    }
}
func Main() {
    let c = C()
    c.Run(C())
    c.P += 5
    Console.WriteLine(c.P.N)
}
`
        let dll = fixture.Compile(source, "property7364", true)
        IlVerifier.Verify(dll)
        Assert.Equal("9\n5\n10\n10\n5\n14\n", fixture.Run(dll))
    }

    @Fact
    func CompoundAssignmentToVariable_ChangesItInPlace() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "package V7364\n" + Types + `class C {
    var F V
    var Slots []V = []V{V{}}
    shared {
        var S V
    }
    prop R ref V { get { return ref F } }
    func Run(other C) {
        F += 1
        this.F += 1
        other.F += 1
        R += 1
        S += 1
        C.S += 1
        Slots[0] += 1
        var local = V{}
        local += 1
        Console.WriteLine(F.N)
        Console.WriteLine(other.F.N)
        Console.WriteLine(S.N)
        Console.WriteLine(Slots[0].N)
        Console.WriteLine(local.N)
    }
}
func Main() {
    C().Run(C())
}
`
        let dll = fixture.Compile(source, "variable7364", true)
        IlVerifier.Verify(dll)
        Assert.Equal("300\n100\n200\n100\n100\n", fixture.Run(dll))
    }

    @Theory
    @InlineData("P += 5")
    @InlineData("this.P += 5")
    @InlineData("c.P += 5")
    @InlineData("P -= 5")
    @InlineData("S += 5")
    @InlineData("C.S += 5")
    func CompoundAssignmentToPropertyWithoutBinaryOperator_ReportsGS0129(statement string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = "package E7364\n" + Types + `class C {
    prop P V { get; set; }
    shared {
        prop S V { get; set; }
    }
    func Run(c C) {
        ` + statement + `
    }
}
func Main() {
    C().Run(C())
}
`
        let (code, output) = fixture.TryCompile(source, "error7364", true)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0129", output)
    }
}
