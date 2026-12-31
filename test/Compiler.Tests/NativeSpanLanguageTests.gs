package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import Xunit

class NativeSpanLanguageTests {
    @Theory
    @InlineData("span[T]")
    @InlineData("readonly span[T]")
    func ParameterlessGenericAliasesPreserveElementTypes(typeName string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package SpanGenericDefault
import System
enum Code { A = 1 }
func Check[T]() {
    let empty = TARGET()
    let values []T = empty.ToArray()
    Console.WriteLine(values.Length)
}
func Main() {
    Check[byte]()
    Check[Code]()
}`.Replace("TARGET", typeName)
        let assembly = fixture.Compile(source, "span-generic-default", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("0\n0\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("span[Code]")
    @InlineData("readonly span[Code]")
    func ParameterlessEnumAliasesPreserveOverloadSelection(typeName string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package SpanEnumDefault
import System
enum Code { A = 1 }
func Kind(value TARGET) string -> "Code"
func Kind(value OTHER) string -> "Object"
func Main() {
    let empty = TARGET()
    Console.WriteLine(Kind(empty))
}`.Replace("TARGET", typeName).Replace("OTHER", typeName.Replace("Code", "object"))
        let assembly = fixture.Compile(source, "span-enum-default", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("Code\n", fixture.Run(assembly))
    }

    @Fact
    func SourceEnumSpanConversionsAndExtensionsPreserveElementIdentity() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace SpanOverloadContract;
public static class Probe {
    public static string OnlyObj(ReadOnlySpan<object> value) => "Object";
    public static string OnlyInt(ReadOnlySpan<int> value) => "Int32";
}
public class IntSpanHolder {
    public IntSpanHolder(Span<int> value) {}
    public IntSpanHolder(ReadOnlySpan<int> value, int tag) {}
}`, "SpanOverloadContract")
        let assembly = fixture.Compile(`package Preexisting
import System
enum Code { A = 1, B = 2 }
func Kind(value System.ReadOnlySpan[Code]) string -> "Code"
func Kind(value System.ReadOnlySpan[object]) string -> "Object"
func Main() {
    let view System.Span[Code] = []Code{Code.A, Code.B}
    let view2 Span[Code] = []Code{Code.A, Code.B}
    let view3 span[Code] = []Code{Code.A, Code.B}
    Console.WriteLine(Kind(view))
    Console.WriteLine(Kind(view2))
    Console.WriteLine(Kind(view3))
    Console.WriteLine(MemoryExtensions.IndexOf(view, Code.B))
    Console.WriteLine(MemoryExtensions.IndexOf(view2, Code.B))
    Console.WriteLine(MemoryExtensions.IndexOf(view3, Code.B))
}`, "span-enum-overload-identity", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("Code\nCode\nCode\n1\n1\n1\n", fixture.Run(assembly))
        for (rejectedCall, expectedDiag) in[](Call string, Diag string){
            ("Probe.OnlyObj(sp1)", "GS0154"),
            ("Probe.OnlyObj(sp2)", "GS0154"),
            ("Probe.OnlyInt(sp3)", "GS0154"),
            ("IntSpanHolder(sp1)", "GS0155"),
            ("IntSpanHolder(sp3, 1)", "GS0130")
        } {
            let (code, output) = fixture.TryCompile(`package PreexistingReject
import System
import SpanOverloadContract
enum Code { A = 1 }
struct Item { var X int32 }
func Main() {
    let sp1 System.Span[Code] = []Code{Code.A}
    let sp2 Span[Item] = []Item{Item{X: 1}}
    let sp3 Span[Code] = []Code{Code.A}
    Console.WriteLine(` + rejectedCall + `)
}`, "span-enum-overload-reject", true, "/reference:" + contract)
            Assert.NotEqual(0, code)
            Assert.Contains(expectedDiag, output, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("span[byte](data)")
    @InlineData("Registry.span[byte](data)")
    func EnclosingAndQualifiedSpanMethodsKeepTheirSideEffects(call string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package SpanCallable
import System
class Registry {
    shared {
        func span[T](value []T) []T {
            Console.WriteLine("called")
            return value
        }
        func Run() {
            let data = []byte{65, 66}
            Console.WriteLine(CALL.Length)
        }
    }
}
func Main() { Registry.Run() }`.Replace("CALL", call)
        let assembly = fixture.Compile(source, "span-callable", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("called\n2\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("shared {", "}", "Registry.Run()")
    @InlineData("", "", "Registry().Run()")
    func InheritedSpanMethodsKeepTheirSideEffects(openShared string, closeShared string, invoke string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package InheritedSpanCallable
import System
open class Parent {
    shared {
        public func span[T](value []T) []T {
            Console.WriteLine("called")
            return value
        }
    }
}
class Registry : Parent {
    OPEN
    public func Run() {
        let data = []byte{65, 66}
        Console.WriteLine(span[byte](data).Length)
    }
    CLOSE
}
func Main() { INVOKE }`.Replace("OPEN", openShared).Replace("CLOSE", closeShared).Replace("INVOKE", invoke)
        let assembly = fixture.Compile(source, "inherited-span-callable", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("called\n2\n", fixture.Run(assembly))
    }

    @Fact
    func ImportedInheritedSpanMethodsKeepTheirSideEffects() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace InheritedSpanContract;
public class Parent {
    public static T[] span<T>(T[] value) {
        Console.WriteLine("called");
        return value;
    }
}`, "InheritedSpanContract")
        let assembly = fixture.Compile(`package ImportedInheritedSpanCallable
import System
import InheritedSpanContract
class Registry : Parent {
    shared {
        public func Run() {
            let data = []byte{65, 66}
            Console.WriteLine(span[byte](data).Length)
        }
    }
}
func Main() { Registry.Run() }`, "imported-inherited-span-callable", true, "/reference:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        Assert.Equal("called\n2\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("shared {", "}", "Outer.Inner.Run()")
    @InlineData("", "", "Outer.Inner().Run()")
    func LexicallyEnclosingSpanMethodsKeepTheirSideEffects(openShared string, closeShared string, invoke string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package NestedSpanCallable
import System
class Outer {
    shared {
        func span[T](value []T) []T {
            Console.WriteLine("called")
            return value
        }
    }
    class Inner {
        OPEN
        public func Run() {
            let data = []byte{65, 66}
            Console.WriteLine(span[byte](data).Length)
        }
        CLOSE
    }
}
func Main() { INVOKE }`.Replace("OPEN", openShared).Replace("CLOSE", closeShared).Replace("INVOKE", invoke)
        let assembly = fixture.Compile(source, "nested-span-callable", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("called\n2\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("public string[] span = new[] { \"x\", \"hello\" };")
    @InlineData("public string[] span => new[] { \"x\", \"hello\" };")
    func InheritedClrSpanValuesKeepOrdinaryIndexing(member string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(
            "namespace SpanValueContract; public class Parent { " + member + " }",
            "SpanValueContract"
        )
        let assembly = fixture.Compile(`package InheritedSpanValue
import System
import SpanValueContract
class Reader : Parent {
    public func Read() int32 {
        let i = 1
        return span[i].Length
    }
}
func Main() { Console.WriteLine(Reader().Read()) }`, "inherited-span-value", true, "/reference:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        Assert.Equal("5\n", fixture.Run(assembly))
    }

    @Fact
    func DefaultInterfaceSpanValuesKeepOrdinaryIndexing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package InterfaceSpanValue
import System
interface IReader {
    prop span []string { get; set; }
    func Read() int32 {
        let i = 1
        return span[i].Length
    }
}
class Reader : IReader {
    prop span []string { get; set; }
}
func Main() {
    let value IReader = Reader()
    value.span = []string{"x", "hello"}
    Console.WriteLine(value.Read())
}`, "interface-span-value", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("5\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("span[byte]")
    @InlineData("readonly span[byte]")
    func AliasesUseExistingClrRangeConstructors(typeName string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `package SpanConstructor
import System
func Main() {
    let data = []byte{99, 65, 0, 195, 169, 99}
    let view = TARGET(data, 1, 4)
    Console.WriteLine(view.Length)
    Console.WriteLine(Convert.ToHexString(view.ToArray()))
}`.Replace("TARGET", typeName)
        let assembly = fixture.Compile(source, "span-constructor", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("4\n4100C3A9\n", fixture.Run(assembly))
    }

    @Fact
    func AliasesDoNotBindAUserDefinedSystemSpanLookalike() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let counterfeit = fixture.CompileCSharp(`namespace System {
public class Span<T> { }
public class ReadOnlySpan<T> { }
}`, "SpanLookalike")
        let assembly = fixture.Compile(`package NativeSpanIdentity
import System
func Main() {
    let value readonly span[byte] = []byte{65}
    Console.WriteLine(typeof(span[byte]).IsByRefLike)
    Console.WriteLine(typeof(readonly span[byte]).Assembly == typeof(object).Assembly)
    Console.WriteLine(Convert.ToHexString(value.ToArray()))
}`, "native-span-identity", true, "/reference:" + counterfeit)
        IlVerifier.Verify(assembly, []string{counterfeit})
        Assert.Equal("True\nTrue\n41\n", fixture.Run(assembly))
    }

    @Fact
    func AliasesKeepClrIdentityAndByteAccessThroughTheDriver() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace NativeSpanContract;
public static class Contract {
    public static int Sum(ReadOnlySpan<byte> value) {
        int sum = 0;
        foreach (byte item in value) sum += item;
        return sum;
    }
}`, "NativeSpanContract")
        let assembly = fixture.Compile(`package NativeSpanWitness
import System
import NativeSpanContract
enum Code { A = 1, B = 4 }
func First[T](value readonly span[T]) T -> value[0]
func Main() {
    let raw = []byte{65, 0, 195, 169}
    let writable = span[byte](raw)
    writable[0] = 66
    let view readonly span[byte] = writable
    let clr ReadOnlySpan[byte] = view
    Console.WriteLine(typeof(span[byte]) == typeof(Span[byte]))
    Console.WriteLine(typeof(readonly span[byte]) == typeof(ReadOnlySpan[byte]))
    Console.WriteLine(typeof(span[_]) == typeof(Span[_]))
    Console.WriteLine(typeof(readonly span[_]) == typeof(ReadOnlySpan[_]))
    Console.WriteLine(view.Length)
    Console.WriteLine(Convert.ToHexString(clr.ToArray()))
    Console.WriteLine(Contract.Sum(view))
    Console.WriteLine(First[byte](view))
    Console.WriteLine(readonly span[byte].Empty.Length)
    Console.WriteLine(span[byte].Empty.Length)
    let codes = readonly span[Code]([]Code{Code.B, Code.A})
    Console.WriteLine(int32(First[Code](codes)))
    var total = 0
    for code in codes { total += int32(code) }
    Console.WriteLine(total)
}`, "native-span-witness", true, "/reference:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        Assert.Equal("True\nTrue\nTrue\nTrue\n4\n4200C3A9\n430\n66\n0\n0\n4\n5\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("let value readonly span[int32, int32]", "exactly one element type")
    @InlineData("let value span[void]", "ordinary heap-storable element type")
    @InlineData("let value span[Span[byte]]", "ordinary heap-storable element type")
    @InlineData("let value = readonly span[byte]{1, 2}", "no collection-literal allocation")
    @InlineData("let value = span[byte]{}", "no collection-literal allocation")
    @InlineData("let value = span[byte]{Value: 1}", "no collection-literal allocation")
    @InlineData("let value = span[byte]?([]byte{1})", "non-nullable CLR span type")
    @InlineData("let value = readonly span[byte]?([]byte{1})", "non-nullable CLR span type")
    func InvalidAliasesReportLocatedDiagnostics(statement string, reason string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "package NativeSpanReject\nimport System\nfunc Main() {\n" + statement + "\n}",
            "native-span-reject",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0631", output, StringComparison.Ordinal)
        Assert.Contains(reason, output, StringComparison.Ordinal)
        Assert.Contains(".gs(4,", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(`class span[T] { var Value T }
func Main() {
    let value span[int32] = span[int32]{Value: 7}
    let escaped $span[int32] = $span[int32]{Value: 9}
    let clr System.ReadOnlySpan[byte] = []byte{1, 2, 3}
    Console.WriteLine(value.Value + escaped.Value)
    Console.WriteLine(clr.Length)
}`, "16\n3\n")
    @InlineData(`func span[T](value T) T -> value
func Main() { Console.WriteLine(span[int32](7)) }`, "7\n")
    @InlineData(`class span[T] { var Value T }
func Main() {
    let value = span[int32]() { Value = 7 }
    Console.WriteLine(value.Value)
}`, "7\n")
    @InlineData(`func span[T](callback () -> void) { callback() }
func Main() {
    span[int32]() func() { Console.WriteLine(7) }
}`, "7\n")
    func OrdinaryUserNamesKeepPrecedence(declarations string, expected string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(
            "package NativeSpanOrdinary\nimport System\n" + declarations,
            "native-span-ordinary",
            true
        )
        IlVerifier.Verify(assembly)
        Assert.Equal(expected, fixture.Run(assembly))
    }

    @Fact
    func AliasesKeepAsyncLivenessAndHeapStorageRestrictions() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package NativeSpanAsync
import System
import System.Threading.Tasks
async func Read(data []byte) Task[int32] {
    let view readonly span[byte] = data
    let length = view.Length
    await Task.Yield()
    return length
}
func Main() { Console.WriteLine(Read([]byte{1, 2, 3}).Result) }`, "native-span-async", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("3\n", fixture.Run(assembly))
        let (code, output) = fixture.TryCompile(`package NativeSpanUnsafe
import System.Threading.Tasks
class Heap { prop Value span[byte] }
async func Read(data []byte) Task[int32] {
    let view readonly span[byte] = data
    await Task.Yield()
    return view.Length
}`, "native-span-unsafe", false)
        Assert.NotEqual(0, code)
        for location in[]string{".gs(3,", ".gs(5,"} {
            Assert.Contains(
                output.Split('\n'),
                (line string) ->
                line.Contains("GS0219", StringComparison.Ordinal) && line.Contains(location, StringComparison.Ordinal)
            )
        }
    }

    @Fact
    func ArraySpanOverloadsUseSafeAlternativesAcrossSuspension() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
using System.Collections.Generic;
namespace SpanLifetime;
public static class Api {
    public static string Pick(ReadOnlySpan<int> values, int item) => "span";
    public static string Pick(IEnumerable<int> values, int item) => "sequence";
}`, "SpanLifetimeContract")
        let assembly = fixture.Compile(`import System
import System.Linq
import System.Threading.Tasks
import SpanLifetime
class Item : IEquatable[Item] {
    var N int32
    func Equals(other Item?) bool -> other != nil && other.N == N
}
async func Next() Task[int32] {
    await Task.Yield()
    return 2
}
async func Values() Task[[]int32] {
    await Task.Yield()
    return []int32{1, 2}
}
async func TupleValue() Task[(Item, int32)] {
    await Task.Yield()
    return (Item{N: 2}, 2)
}
func Inferred(ch chan[int32]) string {
    return Api.Pick([]int32{1, 2}, <-ch)
}
async func Run(ch chan[int32]) Task {
    let a = []int32{1, 2}
    Console.WriteLine(a.Contains(await Next()))
    Console.WriteLine(a.SequenceEqual(await Values()))
    Console.WriteLine((await Values()).Contains(2))
    Console.WriteLine(a.Reverse().Contains(await Next()))
    Console.WriteLine(a.Contains(<-ch))
    let items = [](Item, int32){(Item{N: 2}, 2)}
    Console.WriteLine(items.Contains(await TupleValue()))
    Console.WriteLine(Api.Pick(values: a, item: await Next()))
    Console.WriteLine(Api.Pick(item: await Next(), values: a))
    ch <- 2
    lock Item() {
        Console.WriteLine(Api.Pick(a, <-ch))
    }
}
func Main() {
    let ch = chan[int32](1)
    ch <- 2
    Run(ch).GetAwaiter().GetResult()
    ch <- 2
    Console.WriteLine(Inferred(ch))
    ch <- 2
    Console.WriteLine(Api.Pick([]int32{1, 2}, <-ch))
}`, "array-span-safe-overloads", executable: true, "/r:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        Assert.Equal(
            "True\nTrue\nTrue\nTrue\nTrue\nTrue\nsequence\nspan\nspan\nsequence\nspan\n",
            fixture.Run(assembly)
        )
    }

    @Fact
    func ArraySpanOnlyOverloadStillReportsSuspension() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Threading.Tasks
async func Read(a []int32, value Task[int32]) Task[int32] {
    return MemoryExtensions.IndexOf(a, await value)
}`, "array-span-only-overload", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0219:", output)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ArrayCallsRetainSafeOverloadsInInferredSuspensionContexts(mode MetadataModelMode) {
        using let model = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.Linq
import System.Threading.Tasks
class Item {}
class Api {
    shared {
        func Main(ch chan[int32]) bool -> []int32{2}.Contains(<-ch)
    }
}
func Send(result bool, done chan[bool]) { done <- result }
func Spawn(ch chan[int32], done chan[bool]) { go Send([]int32{2}.Contains(<-ch), done) }
func InScope(ch chan[int32]) bool {
    var okay = false
    scope {
        okay = []int32{2}.Contains(<-ch)
    }
    return okay
}
func NestedIterator(ch chan[int32]) bool {
    let iter = func() sequence[int32] {
        yield 2
    }
    return []int32{2}.Contains(<-ch)
}
async func Next(item []Item) Task[[]Item] {
    await Task.Yield()
    return item
}
async func NestedArray() Task[int32] {
    let item = []Item{Item()}
    let values = [][]Item{item}
    return values.IndexOf(await Next(item))
}
let ch = chan[int32](1)
let done = chan[bool](1)
ch <- 2
Spawn(ch, done)
Console.WriteLine(<-done)
ch <- 2
Console.WriteLine(InScope(ch))
ch <- 2
Console.WriteLine(NestedIterator(ch))
ch <- 2
Console.WriteLine(Api.Main(ch))
Console.WriteLine(NestedArray().Result)
`, "array-span-inferred-suspension", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(assembly)
        Assert.Equal("True\nTrue\nTrue\nTrue\n0\n", fixture.Run(assembly))
    }

    @Fact
    func SpanParamsNormalFormDoesNotExpandAcrossSuspension() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let contract = fixture.CompileCSharp(`using System;
namespace SpanParamsLifetime;
public static class A {
    public static string PR(int a, params ReadOnlySpan<object> r) => "n" + r.Length;
}`, "SpanParamsLifetimeContract")
        let assembly = fixture.Compile(`import System
import SpanParamsLifetime
Console.WriteLine(A.PR(r: []object{1, 2, 3}, a: 1))
`, "span-params-normal", executable: true, "/r:" + contract)
        IlVerifier.Verify(assembly, []string{contract})
        Assert.Equal("n3\n", fixture.Run(assembly))

        for expression in[]string{"await gi()", "<-ch"} {
            let (code, output) = fixture.TryCompile(`import System.Threading.Tasks
import SpanParamsLifetime
async func gi() Task[int32] {
    await Task.Yield()
    return 1
}
async func Read(ch chan[int32]) Task[string] {
    return A.PR(r: []object{1, 2, 3}, a: ` + expression + `)
}`, "span-params-suspension", executable: false, "/r:" + contract)
            Assert.NotEqual(0, code)
            Assert.Equal(2, output.Split(": error ").Length)
            Assert.Contains("error GS0219:", output)
        }
    }

    @Fact
    func ReadonlyAliasRejectsElementStores() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package NativeSpanReadonly
func Main() {
    let view readonly span[byte] = []byte{65}
    view[0] = 66
}`, "native-span-readonly", true)
        Assert.NotEqual(0, code)
        Assert.Contains(
            output.Split('\n'),
            (line string) ->
            line.Contains("GS0226", StringComparison.Ordinal) && line.Contains(".gs(4,", StringComparison.Ordinal)
        )
    }

    @Fact
    func ReadonlyDoesNotSilentlyModifyAShadowingUserType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package NativeSpanShadowReject
class span[T] { var Value T }
func Main() {
    let value readonly span[int32]
    let reflected = typeof(readonly span[_])
}`, "native-span-shadow-reject", true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0631", output, StringComparison.Ordinal)
        Assert.Contains(".gs(4,", output, StringComparison.Ordinal)
        Assert.Contains(
            output.Split('\n'),
            (line string) ->
            line.Contains("GS0631", StringComparison.Ordinal) && line.Contains(".gs(5,", StringComparison.Ordinal)
        )
    }
}
