// <copyright file="Issue7404TypeParameterStructFieldWriteTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

/// Issue #7404: a write through a struct field of a class-constrained T value changes the object.
class Issue7404TypeParameterStructFieldWriteTests {
    @Fact
    func WritesThroughAStructFieldReachTheObject() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
struct W {
    var X int32
}
struct V {
    var X int32
    var W W
    func Bump() {
        X += 100
    }
}
open class B {
    var V V
}
class Box[T B] {
    var stored T
    var all []T
    var reads int32
    prop Value T {
        get {
            reads++
            return stored
        }
    }
    init(v T) {
        stored = v
        all = []T{v}
    }
    func Get() T {
        reads++
        return stored
    }
    func Report() {
        Console.WriteLine("${stored.V.X} ${stored.V.W.X} $reads")
        reads = 0
        this.stored.V = default(V)
    }
    func Run(arg T) {
        stored.V.X += 1
        Console.WriteLine(stored.V.X)
        stored.V.X = 5
        Report()
        stored.V.W.X += 2
        stored.V.Bump()
        Report()
        Value.V.X += 1
        Report()
        Get().V.W.X += 3
        Report()
        let local = stored
        local.V.X += 4
        Report()
        arg.V.X += 6
        Report()
        all[0].V.X += 7
        Report()
        let change = func() {
            local.V.X += 8
        }
        change()
        Report()
    }
}
let value = B()
Box[B](value).Run(value)
`, "typeparam-struct-field", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(dll)
        Assert.Equal("1\n5 0 0\n100 2 0\n1 0 1\n0 3 1\n4 0 0\n6 0 0\n7 0 0\n8 0 0\n", fixture.Run(dll))
    }
}
