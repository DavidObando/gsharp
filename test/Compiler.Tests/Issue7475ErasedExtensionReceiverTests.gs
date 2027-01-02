// <copyright file="Issue7475ErasedExtensionReceiverTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Linq
import Xunit

/// Issue #7475: an imported extension's `this` parameter accepts only a receiver
/// that converts to it implicitly, also when the receiver's CLR shape is erased.
class Issue7475ErasedExtensionReceiverTests {
    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func AReceiverThatOnlyTheErasureAcceptsIsACompileError(mode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            using let fixture = NativeSliceLanguageTests.Fixture()
            let library = fixture.CompileCSharp(Library, "Receivers7475", true)
            let references = fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray()
            let cases = [](string, string){
                ("map[string, () -> S]{}.Functions()", "GS0159"),
                ("map[string, () -> C]{}.Functions()", "GS0159"),
                ("List[S]().Objects()", "GS0159"),
                ("map[string, () -> S]{}.BlockMethod()", "GS0159"),
                ("map[string, () -> S]{}.GenericKey()", "GS0156"),
                ("map[S, []C]{}.GenericKeyArrays()", "GS0156"),
                ("List[S]().Concat([]object{})", "GS0156"),
                ("List[(S, C)]().SamePairs()", "GS0156")
            }
            for (call, code) in cases {
                let (exitCode, output) = fixture.TryCompile(
                    Prelude + "Console.WriteLine(" + call + ")\n",
                    "Rejected7475",
                    true,
                    references
                )
                Assert.True(exitCode != 0 && output.Contains(code), call + ": " + output)
            }
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func AReceiverThatConvertsImplicitlyStillBinds(mode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            using let fixture = NativeSliceLanguageTests.Fixture()
            let library = fixture.CompileCSharp(Library, "Receivers7475", true)
            let references = fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray()
            let dll = fixture.Compile(Prelude + `Console.WriteLine(List[C]{C()}.Objects())
Console.WriteLine([]C{C()}.Array())
Console.WriteLine(List[[]C]{[]C{C()}}.Arrays())
Console.WriteLine(List[() -> C]{() -> C()}.Results())
Console.WriteLine(map[C, object]{C(): 1}.GenericKey2())
Console.WriteLine(map[S, []object]{S{}: []object{1}}.GenericKeyArrays())
Console.WriteLine(List[S]{S{}}.Pick())
Console.WriteLine(List[C]{C()}.Pick())
Console.WriteLine(List[S]{S{}}.Concat([]S{S{}}).Count())
Console.WriteLine([]S{S{}}.SpanLength(S{}))
`, "Accepted7475", true, references)
            IlVerifier.Verify(dll, []string{library})
            Assert.Equal("1\n1\n1\n1\n1\n1\nobject\nsequence\n2\n1\n", fixture.Run(dll))
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    shared {
        private const Prelude string = `package P
import System
import System.Collections.Generic
import System.Linq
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
    extension(IEnumerable<KeyValuePair<string, Func<object>>> s)
    {
        public int BlockMethod() => s.Count();
    }
    public static int SamePairs<T>(this IEnumerable<(T, T)> s) => s.Count();
    public static int SpanLength<T>(this ReadOnlySpan<T> s, T item) => s.Length;
    public static string Pick(this object s) => "object";
    public static string Pick(this IEnumerable<object> s) => "sequence";
}`
    }
}
