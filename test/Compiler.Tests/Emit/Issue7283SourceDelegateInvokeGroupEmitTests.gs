// <copyright file="Issue7283SourceDelegateInvokeGroupEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import Xunit

/// Issue #7283: `value.Invoke` on a source-declared delegate is a method group.
/// As in C#, the new delegate's target is the delegate value at the time of the reference.
open class Issue7283SourceDelegateInvokeGroupEmitTests {
    @Fact
    func InvokeGroup_CapturesValueAtReference() {
        const source = `package i7283capture
import System

delegate Dl7283(n int32) int32;

func Apply(f (int32) -> int32) int32 -> f(10)

func Main() {
    var d Dl7283 = (n int32) -> n + 2
    let a = cast[Dl7283](d.Invoke)
    let b Func[int32, int32] = d.Invoke
    let c = d.Invoke
    Console.WriteLine(Apply(d.Invoke))
    Console.WriteLine(Object.ReferenceEquals(a, d))
    Console.WriteLine(Object.ReferenceEquals(cast[Delegate](a).Target, d))
    d = (n int32) -> n * 100
    Console.WriteLine(a(3))
    Console.WriteLine(b(3))
    Console.WriteLine(c(3))
}`
        let output = ImportedMemberMatrixTests.CompileAndRun(source)
        Assert.Equal("12\nFalse\nTrue\n5\n5\n5\n", output.ReplaceLineEndings("\n"))
    }

    @Fact
    func InvokeGroup_GenericRefAndVariadicDelegates_Run() {
        const source = `package i7283shapes
import System

delegate Gen7283[T any](value T) T;
delegate Ref7283(ref n int32);
delegate Var7283(n ...int32) int32;

func Bump(ref n int32) {
    n += 1
}

func Generic[T any](g Gen7283[T], v T) T {
    let f (T) -> T = g.Invoke
    return f(v)
}

func Main() {
    let g Gen7283[string] = (s string) -> s + "!"
    let h Gen7283[string] = g.Invoke
    Console.WriteLine(h("x"))
    Console.WriteLine(Generic[string](g, "y"))
    let r Ref7283 = Bump
    let r2 Ref7283 = r.Invoke
    var x = 1
    r2(ref x)
    Console.WriteLine(x)
    let v Var7283 = (n ...int32) -> n.Length
    let v2 = v.Invoke
    Console.WriteLine(v2(1, 2, 3))
}`
        let output = ImportedMemberMatrixTests.CompileAndRun(source)
        Assert.Equal("x!\ny!\n2\n3\n", output.ReplaceLineEndings("\n"))
    }
}
