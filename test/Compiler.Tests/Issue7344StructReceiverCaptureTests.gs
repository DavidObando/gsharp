// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import System.Text.RegularExpressions
import Xunit

class Issue7344StructReceiverCaptureTests {
    @Theory
    @InlineData("let f = () -> { n += 1 }")
    @InlineData("let f = () -> { P = 1 }")
    @InlineData("let f = () -> { Touch() }")
    @InlineData("let f = () -> { Changed += () -> Console.Write(1) }")
    @InlineData("let f = func() { n++ }")
    @InlineData("let f = () -> { let g = () -> { n = 2 } }")
    @InlineData("go { n = 2 }")
    @InlineData("scope { go this.Touch() }")
    func ClosureWriteThroughStructReceiver_IsRejected(statement string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(
            "import System\nstruct S {\n    var n int32\n    prop P int32 { get; set; }\n    event Changed Action\n" +
                "    func Touch() { n += 1 }\n    func Run() {\n        " +
                statement +
                "\n    }\n}\n",
            "receiver",
            false
        )
        Assert.Equal(1, code)
        Assert.Matches(Regex("receiver\\.gs\\(8,\\d+,8,\\d+\\): error GS9012"), diagnostics)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "receiver.dll")))
    }

    @Fact
    func InitializerGetterAndImportedFieldWrites_AreRejected() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System.Numerics
struct S {
    var n int32
    var v Vector2
    init(x int32) {
        let f = () -> { n = x }
    }
    prop Q int32 {
        get {
            let f = () -> { n += 1 }
            return n
        }
    }
    func Run() {
        let f = () -> { v.X = float32(3) }
    }
}
`, "receiver", false)
        Assert.Equal(1, code)
        for line in[]int32{6, 10, 15} {
            Assert.Matches(Regex("receiver\\.gs\\($line,\\d+,$line,\\d+\\): error GS9012"), diagnostics)
        }
    }

    @Fact
    func ArrayElementWritesThroughTheCopy_StayAllowed() {
        Check(`import System
struct P {
    var x int32
    func Set() { x += 1 }
}
struct S {
    var a [2]P
    var b [2]int32
    func Poke() { a[0].x += 100 }
    func Run() {
        let f = () -> {
            a[0].x = 5
            a[1].Set()
            b[0] = 7
            b[1] += 4
            Poke()
        }
        f()
        Console.Write("${a[0].x},${a[1].x},${b[0]},${b[1]}")
    }
}
var s = S{a: [2]P{P{}, P{}}, b: [2]int32{0, 0}}
s.Run()
`, "105,1,7,4")
    }

    @Fact
    func ReadsThroughAGetterThatWrites_StayAllowed() {
        Check(`import System
struct S {
    var c int32
    prop V int32 {
        get {
            if c == 0 { c = 42 }
            return c
        }
    }
    prop this[i int32] int32 {
        get {
            if c == 0 { c = 7 }
            return c + i
        }
    }
    func Cached() int32 -> V
    func Run() {
        let direct = () -> V
        let indexed = () -> this[1]
        let nested = () -> Cached()
        Console.Write("${direct()},${indexed()},${nested()},${c}")
    }
}
var s = S{}
s.Run()
`, "42,8,42,0")
    }

    @Fact
    func ReadsLocalCopiesAndClassReceivers_StayAllowed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System
import System.Collections.Generic
struct S {
    var n int32
    var items List[int32]
    func Get() int32 -> n
    func Run() {
        var copy = this
        let add = () -> {
            copy.n += 1
            items.Add(Get())
        }
        add()
        scope { go Console.Write(n) }
        Console.Write(copy.n)
        Console.Write(items[0])
    }
}
class C {
    var n int32
    func Run() {
        let add = () -> { n += 1 }
        add()
        Console.Write(n)
    }
}
var s = S{n: 1, items: List[int32]()}
s.Run()
C().Run()
`, "receiver", true)
        Assert.True(code == 0, diagnostics)
        let path = Path.Combine(fixture.Directory, "receiver.dll")
        IlVerifier.Verify(path)
        Assert.Equal("1211", fixture.Run(path))
    }

    @Theory
    @InlineData("let f = () -> { this[0] = 5 }")
    @InlineData("let f = () -> { this[0] += 5 }")
    @InlineData("let f = () -> { this[0]++ }")
    @InlineData("let f = () -> { inner[0] = 5 }")
    @InlineData("let f Action = Touch")
    @InlineData("let f Action = this.Touch")
    @InlineData("let f = () -> { let g Action = Touch }")
    @InlineData("Use(Touch)")
    @InlineData("Changed += Touch")
    @InlineData("let f = () -> { m.Translation = Vector3.Zero }")
    @InlineData("let f = () -> { m[0, 0] = float32(1) }")
    @InlineData("let f = () -> { m[0, 0] += float32(1) }")
    func LostWriteThroughStructReceiver_IsRejected(statement string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(
            "import System\nimport System.Numerics\nstruct I { var n int32\n prop this[i int32] int32 { get { return n } set { n = value } } }\n" +
                "struct S {\n    var n int32\n    var inner I\n    var m Matrix4x4\n    event Changed Action\n" +
                "    prop this[i int32] int32 { get { return n } set { n = value } }\n" +
                "    func Touch() { n += 1 }\n    func Use(a Action) { a() }\n    func Run() {\n        " +
                statement +
                "\n    }\n}\n",
            "receiver",
            false
        )
        Assert.Equal(1, code)
        Assert.Matches(Regex("receiver\\.gs\\(14,\\d+,14,\\d+\\): error GS9012"), diagnostics)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "receiver.dll")))
    }

    /// A method group that does not write, and a write that reaches shared storage, stay legal.
    @Fact
    func MethodGroupReadsAndSharedImportedIndexer_StayAllowed() {
        Check(`import System
struct S {
    var n int32
    var seg ArraySegment[int32]
    prop this[i int32] int32 {
        get { return n + i }
        set { n = value }
    }
    func Get() int32 -> n
    func Touch() { n += 1 }
    func Run() {
        let get Func[int32] = Get
        let f = () -> {
            seg[0] = 5
            return this[1]
        }
        var copy = this
        let touch Action = copy.Touch
        touch()
        let r = f()
        Console.Write("${get()},${r},${seg[0]},${n}")
    }
}
var s = S{n: 2, seg: ArraySegment[int32]([]int32{0, 0})}
s.Run()
`, "2,3,5,2")
    }

    shared {
        private func Check(source string, expected string) {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let (code, diagnostics) = fixture.TryCompile(source, "receiver", true)
            Assert.True(code == 0, diagnostics)
            let path = Path.Combine(fixture.Directory, "receiver.dll")
            IlVerifier.Verify(path)
            Assert.Equal(expected, fixture.Run(path))
        }
    }
}
