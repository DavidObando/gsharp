// <copyright file="Issue7175NativeMapLinqLambdaTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

class Issue7175NativeMapLinqLambdaTests {
    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func UntypedLambdasBindOverNestedAndGenericMapsWithTheReferencePack(mode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
            using let fixture = NativeSliceLanguageTests.Fixture()
            let dll = fixture.Compile(`
package P
import System
import System.Collections.Generic
import System.Linq

class C {
    public var Number int32
}

let maps = map[string, map[string, C]]{"a": map[string, C]{"x": C{Number: 1}}}
Console.WriteLine(maps.Where((kv) -> true).Select((kv) -> kv.Value["x"].Number).Sum())
let slices = map[string, []C]{"a": []C{C{Number: 2}}}
Console.WriteLine(slices.Where((kv) -> kv.Key == "a").Select((kv) -> kv.Value[0].Number).Sum())
let channel = chan[C](1)
channel <- C{Number: 3}
let channels = map[string, chan[C]]{"a": channel}
Console.WriteLine(channels.Where((kv) -> kv.Key == "a").Select((kv) -> (<-kv.Value).Number).Sum())
struct S {
    public var Number int32
}
enum E { A, B }

let arrays = map[string, [1]S]{"a": [1]S{S{Number: 4}}}
Console.WriteLine(arrays.Where((kv) -> true).Select((kv) -> kv.Value[0].Number).Sum())
let grids = map[string, [,]S]{"a": [1, 5]S}
Console.WriteLine(grids.Where((kv) -> true).Select((kv) -> kv.Value.Length).Sum())
let sequences = map[string, sequence[C]]{"a": []C{C{Number: 6}}}
Console.WriteLine(sequences.Where((kv) -> true).Select((kv) -> kv.Value.Count()).Sum())
let asyncs = map[string, async sequence[C]]{}
Console.WriteLine(asyncs.Where((kv) -> true).Count())
let enums = map[E, []E]{E.B: []E{E.B}}
Console.WriteLine(enums.Where((kv) -> kv.Key == E.B).Select((kv) -> kv.Value[0]).Single())

func Values[K, V](m map[K, V]) int32 -> m.Where((kv) -> true).Select((kv) -> kv.Value).Count()
func Keys[V](m map[string, V]) int32 -> m.Where((kv) -> true).Select((kv) -> kv.Key.Length).Sum()
Console.WriteLine(Values(map[string, int32]{"a": 1, "b": 2}))
Console.WriteLine(Keys(map[string, C]{"abc": C{}}))
`, "NestedMapLinq7175", true, fixture.ReferencePackArguments(true))
            IlVerifier.Verify(dll)
            Assert.Equal("1\n2\n3\n4\n5\n1\n0\nB\n2\n3\n", fixture.Run(dll))
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }
}
