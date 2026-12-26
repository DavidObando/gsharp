// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.Text
import Xunit

class Issue6936ChainedInitializerTests {
    @Fact
    func ChainedInitializerRunsSetterThatCallsMethodWithEmptyCatch() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System

class Node {
    var Next Node?
    private var saved int32
    prop Value int32 {
        get -> saved
        set {
            Empty()
            saved = value
        }
    }
    shared {
        private func Empty() { try { } catch { } }
    }
}

struct Root { var Next Node }

let x = Root{Next: Node()}
x.Next.Next = Node{Value: 42}
Console.WriteLine(x.Next.Next!!.Value)
`, "chained-initializer", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(Encoding.UTF8.GetBytes("42" + Environment.NewLine), fixture.RunBytes(assembly))
    }
}
