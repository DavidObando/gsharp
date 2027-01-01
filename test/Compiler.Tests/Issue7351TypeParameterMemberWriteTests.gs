// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import Xunit

/// Issue #7351: a write through a bare member of a class-constrained type-parameter type emits a member load.
class Issue7351TypeParameterMemberWriteTests {
    @Fact
    func BareMemberReceiversWriteThroughTheReference() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(
            `import System
open class B {
    var X int32
}
struct S[T B] {
    var item T
    func Run() {
        let f = () -> { item.X = 1 }
        f()
        Console.WriteLine(item.X)
        item.X = 2
        Console.WriteLine(item.X)
    }
}
open class Base[T B] {
    var inherited T
}
class C[T B] : Base[T] {
    private var field T
    prop Item T {
        get;
        set;
    }
    shared {
        var sharedField T
        prop SharedItem T {
            get;
            set;
        }
    }
    func Run(value T) {
        field = value
        Item = value
        inherited = value
        sharedField = value
        SharedItem = value
        field.X = 3
        Console.WriteLine(value.X)
        Item.X = 4
        Console.WriteLine(value.X)
        inherited.X = 5
        Console.WriteLine(value.X)
        sharedField.X = 6
        Console.WriteLine(value.X)
        SharedItem.X = 7
        Console.WriteLine(value.X)
        let g = () -> {
            field.X = 8
            Item.X += 1
        }
        g()
        Console.WriteLine(value.X)
    }
}
var s = S[B]{item: B()}
s.Run()
var c = C[B]()
c.Run(B())
`,
            "type-parameter-member-write",
            true
        )
        IlVerifier.Verify(dll)
        Assert.Equal("1\n2\n3\n4\n5\n6\n7\n9\n", fixture.Run(dll))
    }
}
