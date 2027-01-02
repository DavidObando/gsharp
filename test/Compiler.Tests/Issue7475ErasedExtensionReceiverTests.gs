// <copyright file="Issue7475ErasedExtensionReceiverTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

/// Issue #7475: an imported extension's `this` parameter accepts only a receiver
/// that converts to it implicitly, also when the receiver's CLR shape is erased.
class Issue7475ErasedExtensionReceiverTests {
    @Theory
    @InlineData("map[string, () -> S]{}", "Functions", "GS0159")
    @InlineData("map[string, () -> C]{}", "Functions", "GS0159")
    @InlineData("List[S]()", "Objects", "GS0159")
    @InlineData("map[string, () -> S]{}", "GenericKey", "GS0156")
    @InlineData("map[S, []C]{}", "GenericKeyArrays", "GS0156")
    func AReceiverThatOnlyTheErasureAcceptsIsACompileError(receiver string, method string, code string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(Library, "Receivers7475")
        let (exitCode, output) = fixture.TryCompile(
            Prelude + "let value = " + receiver + "\nConsole.WriteLine(value." + method + "())\n",
            "Rejected7475",
            true,
            "/r:" + library
        )
        Assert.NotEqual(0, exitCode)
        Assert.Contains(code, output)
    }

    @Fact
    func AReceiverThatConvertsImplicitlyStillBinds() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(Library, "Receivers7475")
        let dll = fixture.Compile(Prelude + `Console.WriteLine(List[C]{C()}.Objects())
Console.WriteLine([]C{C()}.Array())
Console.WriteLine(List[[]C]{[]C{C()}}.Arrays())
Console.WriteLine(List[() -> C]{() -> C()}.Results())
Console.WriteLine(map[C, object]{C(): 1}.GenericKey2())
Console.WriteLine(map[S, []object]{S{}: []object{1}}.GenericKeyArrays())
Console.WriteLine(List[S]{S{}}.Pick())
Console.WriteLine(List[C]{C()}.Pick())
`, "Accepted7475", true, "/r:" + library)
        IlVerifier.Verify(dll, []string{library})
        Assert.Equal("1\n1\n1\n1\n1\n1\nobject\nsequence\n", fixture.Run(dll))
    }

    shared {
        private const Prelude string = `package P
import System
import System.Collections.Generic
import Receivers

struct S {
}

class C {
}

`

        private const Library string = `using System;
using System.Collections.Generic;
using System.Linq;
namespace Receivers;
public static class Api
{
    public static int Functions(this IEnumerable<KeyValuePair<string, Func<object>>> s) => s.Count();
    public static int Objects(this IEnumerable<object> s) => s.Count();
    public static int Array(this object[] s) => s.Length;
    public static int Arrays(this IEnumerable<object[]> s) => s.Count();
    public static int Results(this IEnumerable<Func<object>> s) => s.Count(f => f() != null);
    public static int GenericKey<K>(this IEnumerable<KeyValuePair<K, Func<object>>> s) => s.Count();
    public static int GenericKey2<K>(this IEnumerable<KeyValuePair<K, object>> s) => s.Count();
    public static int GenericKeyArrays<K>(this IEnumerable<KeyValuePair<K, object[]>> s) => s.Count();
    public static string Pick(this object s) => "object";
    public static string Pick(this IEnumerable<object> s) => "sequence";
}`
    }
}
