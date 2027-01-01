// <copyright file="Issue7282ConversionNullableStructEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import Xunit

/// Issue #7282: as in C#, a conversion operator can convert to or from `S?` inside the struct `S`.
/// The emitted signature keeps `S?`.
open class Issue7282ConversionNullableStructEmitTests {
    @Fact
    func ConversionOperator_ToAndFromNullableStruct_Runs() {
        const source = `package i7282
import System

struct Wrap7282 {
    var V int32
    func operator explicit(n float64) Wrap7282? -> if n < 0.0 { default(Wrap7282?) } else { Wrap7282{V: int32(n)} }
    func operator implicit(w Wrap7282?) string -> if w == nil { "none" } else { "some" }
}

struct Box7282[T] {
    var V T
    func operator implicit(v T) Box7282[T]? -> Box7282[T]{V: v}
}

func Main() {
    let a = cast[Wrap7282?](3.5)
    let b = cast[Wrap7282?](-1.0)
    Console.WriteLine(a?.V)
    Console.WriteLine(b == nil)
    let s string = a
    let t string = b
    let u string = Wrap7282{V: 1}
    Console.WriteLine(s + t + u)
    let boxed Box7282[int32]? = 4
    Console.WriteLine(boxed?.V)
    let conversion = typeof(Wrap7282).GetMethod("op_Explicit")
    Console.WriteLine(conversion!!.ReturnType == typeof(Wrap7282?))
}`
        let output = ImportedMemberMatrixTests.CompileAndRun(source)
        Assert.Equal("3\nTrue\nsomenonesome\n4\nTrue\n", output.ReplaceLineEndings("\n"))
    }

    @Fact
    func FreeConversionOperator_PlainTypeOwnsBeforeNullableType() {
        const source = `package i7282owner
import System

struct Source7282 {
    var V int32
}

struct Target7282 {
    var V int32
}

func operator implicit(s Source7282?) Target7282 -> Target7282{V: 5}

func Main() {
    let converted Target7282 = Source7282{V: 1}
    Console.WriteLine(converted.V)
    Console.WriteLine(typeof(Target7282).GetMethod("op_Implicit") != nil)
    Console.WriteLine(typeof(Source7282).GetMethod("op_Implicit") == nil)
}`
        let output = ImportedMemberMatrixTests.CompileAndRun(source)
        Assert.Equal("5\nTrue\nTrue\n", output.ReplaceLineEndings("\n"))
    }
}
