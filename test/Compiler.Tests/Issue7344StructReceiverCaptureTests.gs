// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.IO
import Xunit

class Issue7344StructReceiverCaptureTests {
    @Theory
    @InlineData("let f = () -> { n += 1 }")
    @InlineData("let f = () -> { this.n = 1 }")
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
        Assert.Contains("receiver.gs(8,", diagnostics, StringComparison.Ordinal)
        Assert.Contains("error GS9012", diagnostics, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "receiver.dll")))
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
}
