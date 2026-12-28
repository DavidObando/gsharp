// <copyright file="Issue7072DelegatePositionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Linq
import Xunit

class Issue7072DelegatePositionTests {
    @Theory
    @InlineData(`xs.Select[int32, E]((x int32) -> "s")`, "GS0155")
    @InlineData(`xs.Select[int32, V]((x int32) -> value)`, "GS0156")
    @InlineData(`Lazy[object](read).Value`, "GS0155")
    @InlineData(`Gc[object](produce).Value`, "GS0155")
    @InlineData(`Gc[object]().M(produce)`, "GS0155")
    @InlineData(`List[Func[int32, object]]().Add(produce)`, "GS0155")
    @InlineData(`Dictionary[string, Func[int32, int64]]{"a": number}`, "GS0155")
    @InlineData(`map[string, Func[int32, int64]]{"a": number}`, "GS0155")
    @InlineData(`func Reject[T struct](v T) { let _ Func[int32, V] = func(x int32) T { return v } }`, "GS0155")
    func CallablePositionsRejectRepresentationalMismatches(expression string, id string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = CreateApi(fixture)
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Linq
import Positions7072
struct V { var X int32 }
enum E { A = 0, B = 1 }
let value object = "s"
let read = () -> V{X:1}
let produce = (x int32) -> V{X:x}
let number = (x int32) -> x
let xs = []int32{1}
` + expression, "RejectPosition7072", true, "/r:" + api, "/r:" + typeof(Enumerable).Assembly.Location)
        Assert.NotEqual(0, code)
        Assert.Contains("(12,", output, StringComparison.Ordinal)
        Assert.Contains(": error " + id + ":", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(`let f Func[int32, T?] = func(x int32) T { return v }
    return f(1)`)
    @InlineData(`let f (int32) -> T? = func(x int32) T { return v }
    return f(1)`)
    @InlineData(`return Returned[T](v)(1)`)
    @InlineData(`return Api.Invoke[T, T?](v, func(x T) T { return x })`)
    @InlineData(`return Src.Map[T, T?](v, func(x T) T { return x })`)
    @InlineData(`return Consume[T](func(x int32) T { return v })`)
    func CallablePositionsUseSymbolicDelegateResults(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = CreateApi(fixture)
        let program = fixture.Compile(`import System
import Positions7072
class Src {
    shared { func Map[T, R](v T, f Func[T, R]) R -> f(v) }
}
func Returned[T struct](v T) Func[int32, T?] -> func(x int32) T { return v }
func Consume[T struct](f Func[int32, T?]) T? -> f(1)
func Run[T struct](v T) T? {
    ` + body + `
}
Console.WriteLine(Run(73))
`, "SymbolicPositions7072", true, "/r:" + api)
        IlVerifier.Verify(program, additionalReferences: []string{api})
        Assert.Equal("73\n", fixture.Run(program))
    }

    @Fact
    func OpenParameterAndSequenceResultsKeepTheirDeclaredSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
func Show[T struct](v T) {
    let f Func[int32, IEnumerable[T]] = func(x int32) List[T] { return List[T]{v} }
    let g Func[T, string] = func(x object) string { return x.ToString() ?? "<nil>" }
    for item in f(1) {
        Console.WriteLine(g(item))
    }
}
Show(73)
`, "SymbolicTypeSlots7072", true)
        IlVerifier.Verify(program)
        Assert.Equal("73\n", fixture.Run(program))
    }

    @Fact
    func CallablePositionsAdaptLiteralBodiesBeforeEmission() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = CreateApi(fixture)
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Threading.Tasks
import Positions7072
struct V { var X int32 }
let direct = Gc[object]().M(func(x int32) V { return V{X:x} })
let values = List[Func[int32, object]]()
values.Add(func(x int32) V { return V{X:x+1} })
let dictionary = Dictionary[string, Func[int32, int64]]{"a": func(x int32) int32 { return x+2 }}
let native = map[string, Func[int32, int64]]{"a": func(x int32) int32 { return x+3 }}
let completion = TaskCompletionSource[int32]()
let nested = List[HashSet[Action[int32]]]{HashSet[Action[int32]]{async (x int32) -> {
    await Task.Yield()
    completion.SetResult(x)
}}}
for callback in nested[0] { callback(7) }
Console.WriteLine(cast[V](direct).X)
Console.WriteLine(cast[V](values[0](3)).X)
Console.WriteLine(dictionary["a"](3))
Console.WriteLine(native["a"](3))
Console.WriteLine(completion.Task.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult())
`, "AdaptPositions7072", true, "/r:" + api)
        IlVerifier.Verify(program, additionalReferences: []string{api})
        Assert.Equal("3\n4\n5\n6\n7\n", fixture.Run(program))
    }

    private func CreateApi(fixture NativeSliceLanguageTests.Fixture) string -> fixture.CompileCSharp(`#nullable disable
using System;
namespace Positions7072;
public static class Api {
    public static R Invoke<T,R>(T v, Func<T,R> f) => f(v);
}
public class Gc<T> {
    public Gc() {}
    public Gc(Func<int,T> f) { Value = f(2); }
    public T Value { get; }
    public T M(Func<int,T> f) => f(3);
}
`, "Positions7072Api")
}
