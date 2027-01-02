// <copyright file="Issue7441SpanResultRefReturnTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.Tests
import GSharp.Tests
import Xunit

/// Issue #7441: as in C#, a span that a verified class member returns is caller-safe when no
/// input can carry a local referent. A `return ref` through it is legal.
class Issue7441SpanResultRefReturnTests {
    @Theory
    @InlineData("return ref o.B[0]")
    @InlineData("var s = o.B\n    return ref s[0]")
    @InlineData("return ref o.M()[0]")
    func SpanFromAClassMember_RefReturn_AliasesTheArray(body string) {
        let result = EmittedOracle.Evaluate(`import System

class Owner {
    var A []int32 = []int32{10, 20}
    prop B Span[int32] {
        get {
            return A
        }
    }
    func M() Span[int32] -> Span[int32](A)
}
func First(o Owner) ref int32 {
    ` + body + `
}
func Run() int32 {
    var o = Owner{}
    var ref alias = First(o)
    alias = 42
    return o.A[0]
}
var answer = Run()`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(42, result.ReadGlobals()["answer"])
    }

    @Fact
    func SpanFromAnImportedClassMember_RefReturn_Compiles() {
        let result = EmittedOracle.Evaluate(`import System
import System.Buffers

func First(w ArrayBufferWriter[int32]) ref readonly int32 {
    return ref w.WrittenSpan[0]
}
func Run() int32 {
    var writer = ArrayBufferWriter[int32]()
    writer.GetSpan(1)[0] = 7
    writer.Advance(1)
    let ref readonly alias = First(writer)
    return alias
}
var answer = Run()`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(7, result.ReadGlobals()["answer"])
    }

    @Theory
    @InlineData("var x = 0\n    return ref FromRef(ref x)[0]")
    @InlineData("var x = 0\n    var s = FromRef(ref x)\n    return ref s[0]")
    @InlineData("var s Span[int32] = stackalloc [4]int32\n    return ref s[0]")
    @InlineData("var o = Holder{}\n    return ref o.Own()[0]")
    @InlineData("var v = Virtual()\n    return ref v.Get()[0]")
    @InlineData("var s Span[int32] = stackalloc [4]int32\n    return ref Owner().Pass(s)[0]")
    @InlineData("var x = 0\n    return ref Owner().Wrap(ref x)[0]")
    func SpanThatCanCarryALocalOrIsUnverified_RefReturn_ReportsGS0254(body string) {
        let result = EmittedOracle.Evaluate(`import System
import System.Runtime.InteropServices
import System.Diagnostics.CodeAnalysis

struct Holder {
    var X int32
    @UnscopedRef
    func Own() Span[int32] -> MemoryMarshal.CreateSpan[int32](ref this.X, 1)
}
open class Virtual {
    open func Get() Span[int32] -> Span[int32]([]int32{1})
}
class Owner {
    func Pass(s Span[int32]) Span[int32] -> s
    func Wrap(ref v int32) Span[int32] -> MemoryMarshal.CreateSpan[int32](ref v, 1)
}
func FromRef(ref v int32) Span[int32] -> MemoryMarshal.CreateSpan[int32](ref v, 1)
func Bad() ref int32 {
    ` + body + `
}`)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0254")
    }
}
