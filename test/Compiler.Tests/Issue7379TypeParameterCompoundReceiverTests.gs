// <copyright file="Issue7379TypeParameterCompoundReceiverTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

/// Issue #7379: a compound write through a type-parameter receiver evaluates that receiver once.
class Issue7379TypeParameterCompoundReceiverTests {
    @Fact
    func CompoundFieldWriteReadsTheReceiverOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
open class B {
    var X int32
}
class Box[T B] {
    var stored T
    var reads int32
    prop Value T {
        get {
            reads = reads + 1
            return stored
        }
    }
    func Get() T {
        reads = reads + 1
        return stored
    }
    func Report() {
        Console.WriteLine("${reads} ${stored.X}")
        reads = 0
    }
    func Run(other Box[T]) {
        Value.X += 1
        Report()
        Value.X++
        Report()
        this.Value.X += 1
        Report()
        other.Value.X += 1
        Report()
        Get().X += 1
        Report()
        let result = (Value.X += 1)
        Report()
        Console.WriteLine(result)
        let f = () -> {
            Value.X += 1
        }
        f()
        Report()
    }
}
var box = Box[B]{stored: B()}
box.Run(box)
`, "type-parameter-compound-receiver", true)
        IlVerifier.Verify(dll)
        Assert.Equal("1 1\n1 2\n1 3\n1 4\n1 5\n1 6\n6\n1 7\n", fixture.Run(dll))
    }

    @Fact
    func IncrementThroughInterfaceConstraintReadsTheReceiverOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let dll = fixture.Compile(`import System
interface IN {
    prop N int32 { get; set; }
}
class C : IN {
    prop N int32 {
        get;
        set;
    }
}
struct S : IN {
    prop N int32 {
        get;
        set;
    }
}
class Box[T IN] {
    var stored T
    var reads int32
    prop Value T {
        get {
            reads = reads + 1
            return stored
        }
    }
    func Report() {
        Console.WriteLine("${reads} ${stored.N}")
        reads = 0
    }
    func Run() {
        Value.N++
        Report()
        let old = Value.N++
        Report()
        Value.N += 1
        Report()
    }
}
Box[C]{stored: C{}}.Run()
Box[S]{stored: S{}}.Run()
`, "type-parameter-compound-interface", true)
        IlVerifier.Verify(dll)
        Assert.Equal("1 1\n1 2\n1 3\n1 0\n1 0\n1 0\n", fixture.Run(dll))
    }
}
