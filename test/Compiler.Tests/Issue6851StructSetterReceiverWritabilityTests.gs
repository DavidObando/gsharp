// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import Xunit

/// #6851: like Roslyn CS1612, a struct property setter can't run through a receiver that isn't writable storage
/// (a by-value property, a call result, or a `ref readonly` getter), because the write would land on a temporary.
/// Writable receivers (variables, fields, array elements, `ref` getters, `this` in a struct) keep compiling.
class Issue6851StructSetterReceiverWritabilityTests {
    shared {
        private const Prelude string = `import System
struct S {
    prop Y int32 { get; set; }
}
class B {
    var store S
    var arr []S = []S{S{}}
    prop V S { get; set; }
    prop R ref readonly S { get { return ref store } }
    prop W ref S { get { return ref store } }
    prop this[i int32] ref readonly S { get { return ref arr[i] } }
}
class Holder {
    shared {
        var store S
        prop R ref readonly S { get { return ref store } }
        prop W ref S { get { return ref store } }
        prop V S { get; set; }
        func Unqualified(op int32) {
            switch op {
                case 0 { V.Y = 1 }
                case 1 { V.Y += 1 }
                default { V.Y++ }
            }
        }
    }
}
struct T2 {
    prop Y int32 { get; set; }
    func Bump() int32 {
        this.Y = 1
        Y += 2
        Y++
        return Y
    }
}
func GetS() S -> S{}
`
    }

    @Theory
    @InlineData("b.V.Y = 1", "(4,11,4,12)")
    @InlineData("b.V.Y += 1", "(4,11,4,13)")
    @InlineData("b.V.Y++", "(4,10,4,12)")
    @InlineData("GetS().Y = 1", "(4,14,4,15)")
    @InlineData("GetS().Y += 1", "(4,14,4,16)")
    @InlineData("GetS().Y++", "(4,13,4,15)")
    @InlineData("Holder.V.Y = 1", "(4,16,4,17)")
    @InlineData("Holder.R.Y = 1", "(4,16,4,17)")
    @InlineData("b.R.Y = 1", "(4,11,4,12)")
    @InlineData("b.R.Y += 1", "(4,11,4,13)")
    @InlineData("b.R.Y++", "(4,10,4,12)")
    @InlineData("Holder.R.Y += 1", "(4,16,4,18)")
    @InlineData("Holder.R.Y++", "(4,15,4,17)")
    @InlineData("b[0].Y += 1", "(4,12,4,14)")
    @InlineData("b[0].Y++", "(4,11,4,13)")
    @InlineData("b[0].Y = 1", "(4,12,4,13)")
    func SetterThroughNonWritableReceiver_ReportsGS0499(statement string, location string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            Prelude + "func Main() {\n    let b = B()\n    let _ = b\n    " + statement + "\n}\n",
            "nonwritable6851",
            true
        )
        Assert.NotEqual(0, code)
        let line = (Prelude.Split('\n').Length + 3).ToString()
        Assert.Contains(
            location.Replace("(4,", "(" + line + ",").Replace(",4,", "," + line + ",") + ": error GS0499",
            output
        )
        Assert.DoesNotContain("GS0127", output)
    }

    @Fact
    func UnqualifiedStaticPropertySetter_ReportsGS0499() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(Prelude + "func Main() {}\n", "unqualified6851", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(21,30,21,31): error GS0499", output)
        Assert.Contains("(22,30,22,32): error GS0499", output)
        Assert.Contains("(23,30,23,32): error GS0499", output)
    }

    @Fact
    func SetterThroughWritableReceiver_WritesStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = Prelude
            .Replace("V.Y = 1", "let _ = 0")
            .Replace("V.Y += 1", "let _ = 1")
            .Replace("V.Y++", "let _ = 2") +
            `func Main() {
    let b = B()
    b.W.Y = 3
    b.W.Y++
    Console.WriteLine(b.store.Y)
    b.store.Y += 10
    Console.WriteLine(b.W.Y)
    b.arr[0].Y = 5
    Console.WriteLine(b.arr[0].Y)
    Holder.W.Y = 7
    Console.WriteLine(Holder.store.Y)
    var s = S{}
    s.Y = 8
    Console.WriteLine(s.Y)
    var t = T2{}
    Console.WriteLine(t.Bump())
}
`
        let dll = fixture.Compile(source, "writable6851", true)
        Assert.Equal("4\n14\n5\n7\n8\n4\n", fixture.Run(dll))
    }
}
