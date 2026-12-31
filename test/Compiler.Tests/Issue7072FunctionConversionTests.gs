// <copyright file="Issue7072FunctionConversionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

class Issue7072FunctionConversionTests {
    @Theory
    @InlineData("handles")
    @InlineData("mlc")
    func ExplicitImportedTypeArgumentsContextualizeLiteralReturns(stringMode string) {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        try {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", stringMode)
            using let fixture = NativeSliceLanguageTests.Fixture()
            let api = fixture.CompileCSharp(`
using System;
namespace ExplicitResults;
public static class Api {
    public static R Apply<T, R>(T input, Func<T, R> convert) => convert(input);
    public static R ApplyInt<R>(int input, Func<int, R> convert) => convert(input);
    public static string Pick<T>(Action action) => "Action";
    public static string Pick<T>(Func<object> function) => "Func";
    public static string PickTask<T>(Action action) => "Action";
    public static string PickTask<T>(Func<System.Threading.Tasks.Task> function) => "Func";
}
`, "ExplicitResults")
            let dll = fixture.Compile(`
import System
import ExplicitResults
struct V { var X int32 }
func Signed(value nint) decimal -> value
func Unsigned(value nuint) decimal -> value
Console.WriteLine(Signed(nint(-42)))
Console.WriteLine(Unsigned(nuint(42)))
Console.WriteLine(Api.Apply[int32, uint8](3, (x int32) -> 7))
Console.WriteLine(Api.ApplyInt[object](4, (x int32) -> V{X: 1}) is V)
var n = 0
Console.WriteLine(Api.Pick[Exception](() -> n = 1))
Console.WriteLine(Api.Pick[Exception](() -> { throw Exception() }))
Console.WriteLine(Api.PickTask[Exception](() -> { throw Exception() }))
`, "ExplicitResultsConsumer", true, "/r:" + api)
            IlVerifier.Verify(dll, additionalReferences: []string{api})
            Assert.Equal("-42\n42\n7\nTrue\nAction\nAction\nAction\n", fixture.Run(dll))
            let (code, log) = fixture.TryCompile(`
import System
import ExplicitResults
let stored Func[int32, int32] = (x int32) -> 7
Console.WriteLine(Api.Apply[int32, uint8](3, stored))
`, "ExplicitResultsStored", true, "/r:" + api)
            Assert.NotEqual(0, code)
            Assert.Contains("GS0159", log)
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    @Fact
    func CollectionsAdaptLiteralsButNotStoredValueReturns() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
let values = List[Func[int32, int64]]{func(x int32) int32 { return x - 4 }}
Console.WriteLine(values[0](3))
`, "LiteralCollection7072", true)
        Assert.Equal("-1\n", fixture.Run(program))
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
let value Func[int32, int32] = (x int32) -> x
let values = List[Func[int32, int64]]{value}
`, "ValueCollection7072", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,39,4,44): error GS0155:", output, StringComparison.Ordinal)
    }

    @Fact
    func ImportedGenericCallsDoNotChangeStoredDelegateSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
namespace ImportedValues7072;
public class Api<T> { public R M<R>(Func<T, R> f) => f(default); }
`, "ImportedValues7072")
        let (code, output) = fixture.TryCompile(`import System
import ImportedValues7072
struct V { var X int32 }
enum E { A = 0, B = 1 }
func Make(x int32) V -> V{X: 1}
let box = Make
let enumValue = (x int32) -> E.B
let a = Api[int32]().M[object](box)
let b = Api[int32]().M[int32](enumValue)
`, "ValueCalls7072", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("(8,32,8,35): error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains("(9,31,9,40): error GS0155:", output, StringComparison.Ordinal)
    }

    @Fact
    func VoidFunctionLiteralDiagnosticsKeepTheirNominalTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
func Consume(f Func[int32, int64]) int64 -> f(1)
let f Func[int32, int64] = func(x int32) { Console.Write("") }
Consume(func(x int32) { Console.Write("") })
`, "VoidDiagnostic7072", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,28,3,63): error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains("(4,9,4,44): error GS0154:", output, StringComparison.Ordinal)
        Assert.Contains("System.Func[int32, int64]", output, StringComparison.Ordinal)
    }

    @Fact
    func CallableConversionsDoNotChangeIncompatibleSlots() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
func St(v object, f Func[object, int32]) int32 -> f(v)
open class C { var N int32 = 4 }
func Nop() { }
enum E { A = 0, B = 1 }
func P(fs ...Func[int32, E]) E -> fs[0](3)
func V() int32 -> 1
class Q { prop this[f Func[int32, E]] E { get -> f(3) } }
Console.WriteLine(St("text", (y int32) -> y))
let f Func[int32, C] = func(x int32) int32 { return x }
let g Func[int32, object] = (x int32) -> Nop()
Console.WriteLine(P((x int32) -> V()))
Console.WriteLine(Q()[(x int32) -> V()])
`, "Invalid7072", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(9,30,9,44): error GS0154:", output, StringComparison.Ordinal)
        Assert.Contains(": error GS0155: Cannot convert type 'int32' to 'C'.", output, StringComparison.Ordinal)
        Assert.Contains(": error GS0155: Cannot convert type 'void' to 'object'.", output, StringComparison.Ordinal)
        Assert.Contains("(12,34,12,37): error GS0156:", output, StringComparison.Ordinal)
        Assert.Contains("(13,36,13,39): error GS0156:", output, StringComparison.Ordinal)
    }

    @Fact
    func ClosedDelegateTypesReceiveBuiltValuesWithTheRightRepresentation() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
namespace Imported7072;
public class Api<T> { public R M<R>(Func<T, R> f) => f(default); }
`, "Imported7072")
        let program = fixture.Compile(`import System
import System.Threading.Tasks
import Imported7072
struct V { var X int32 }
func Box[T](x T, f Func[T, object]) object -> f(x)
let use = (f Func[int32, Task[int64]]) -> f(3).GetAwaiter().GetResult()
Console.WriteLine(Box(3, func(x int32) int32 { return x }))
Console.WriteLine(use(async (x int32) -> x - 4))
Console.WriteLine(cast[V](Api[int32]().M[object]((x int32) -> V{X: 1})).X)
`, "Representations7072", true, "/r:" + api)
        Assert.Equal("3\n-1\n1\n", fixture.Run(program))
    }
}
