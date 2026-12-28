// <copyright file="HandlerReceiverAndBlockRegressionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Microsoft.CodeAnalysis
import System.Collections.Generic
import Xunit

open class HandlerReceiverAndBlockRegressionTests {
    @Fact
    func ArrayCreationBeforeBlock_PreservesStatementBoundary() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public sealed class Box { public int Value; }
public static class Demo {
    static int calls;
    static int Mark() => 3;
    static void Log() { calls++; }
    static int[] Fill() { calls++; return new int[5]; }
    static int Store(Box? box) {
        var a = new int[2];
        Log();
        box!.Value = Mark();
        return a.Length;
    }
    public static string Run() {
        var a = new int[2];
        Fill();
        { var n = a.Length; a[0] = n; }
        var n2 = Mark();
        { n2 = n2 + a[0]; }
        var box = new Box();
        var len = Store(box);
        return $"{n2},{len},{box.Value},{calls}";
    }
}
`, strictIl: true, expectedOutput: "5,2,3,2")
        let formatted = GSharpFormatter.Format(SourceText.From(printed))
        Assert.NotNull(formatted.Text)
        let again = GSharpFormatter.Format(formatted.Text!!)
        Assert.NotNull(again.Text)
        Assert.Equal(formatted.Text!!.ToString(), again.Text!!.ToString())
    }

    @Fact
    func NullableArrayArgument_UsesInferredHandlerType() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
[InterpolatedStringHandler]
public ref struct HA<T> {
    public readonly bool Missing;
    public HA(int literalLength, int formattedCount, T?[] xs) { Missing = xs[0] == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public static class Demo {
    public static string A<T>(T?[] xs, [InterpolatedStringHandlerArgument("xs")] HA<T> h) => h.Missing.ToString();
    public static string Run() => A(new string?[] { null }, $"x{1}");
}
`, strictIl: true, expectedOutput: "True")
    }

    @Fact
    func NullableArrayArgument_UsesConstructedAndClassConstrainedHandlerTypes() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
[InterpolatedStringHandler]
public ref struct HA<T> {
    public readonly bool Missing;
    public HA(int literalLength, int formattedCount, T?[] xs) { Missing = xs[0] == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public sealed class K<T> {
    public bool Missing;
    public K(T?[] xs, [InterpolatedStringHandlerArgument("xs")] HA<T> h) { Missing = h.Missing; }
}
public static class Demo {
    static bool C<T>(T?[] xs, [InterpolatedStringHandlerArgument("xs")] HA<T> h) where T : class => h.Missing;
    public static string Run() {
        bool constructed = new K<string>(new string?[] { null }, $"x{1}").Missing;
        bool constrained = C(new string?[] { null }, $"x{1}");
        return $"{constructed}:{constrained}";
    }
}
`, strictIl: true, expectedOutput: "True:True")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NullableValueHandlerArgument_BoxesNull(box bool) {
        let argumentType = if box { "Box<S>?" } else { "S?" }
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Box<S> where S : struct { }
[InterpolatedStringHandler]
public ref struct HX<S> where S : struct {
    public readonly bool Missing;
    public HX(int literalLength, int formattedCount, object? value) { Missing = value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public static class Demo {
    public static string Touch<S>(ARGTYPE value, [InterpolatedStringHandlerArgument("value")] HX<S> h)
        where S : struct => h.Missing.ToString();
    public static string Run() {
        CONCRETETYPE value = null;
        return Touch<int>(value, $"x{1}");
    }
}
`
            .Replace("ARGTYPE", argumentType)
            .Replace("CONCRETETYPE", if box { "Box<int>?" } else { "int?" }), strictIl: true, expectedOutput: "True")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ForgivenGenericReceiver_PreservesMutations(awaited bool) {
        let argument = if awaited { "await MarkAsync()" } else { "Mark()" }
        let signature = if awaited { "async Task<int>" } else { "int" }
        let result = if awaited { "Gen(new S()).GetAwaiter().GetResult()" } else { "Gen(new S())" }
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System.Threading.Tasks;
public interface IBump { void Bump(int by); int Get(); }
public struct S : IBump {
    public int V;
    public void Bump(int by) { V += by; }
    public int Get() => V;
}
public sealed class R : IBump {
    public void Bump(int by) { }
    public int Get() => 0;
}
public static class Demo {
    static string trace = "";
    static int Mark() { trace += "M"; return 1; }
    static async Task<int> MarkAsync() { await Task.Yield(); return Mark(); }
    static SIGNATURE Gen<T>(T t) where T : IBump { t!.Bump(ARGUMENT); return t.Get(); }
    static SIGNATURE Ref<T>(T? t) where T : class, IBump { t!.Bump(ARGUMENT); return t.Get(); }
    public static string Run() {
        int value = RESULT;
        trace = "";
        try { REFRESULT; }
        catch (System.NullReferenceException) { trace += "N"; }
        return $"{value}:{trace}";
    }
}
`
            .Replace("SIGNATURE", signature)
            .Replace("ARGUMENT", argument)
            .Replace("REFRESULT", if awaited { "Ref<R>(null).GetAwaiter().GetResult()" } else { "Ref<R>(null)" })
            .Replace("RESULT", result), strictIl: true, expectedOutput: "1:MN")
    }

    @Fact
    func ConstrainedReceiverStorageMatrix_RunsLikeCSharp() {
        // Setters require a writable receiver when T can be a struct.
        let rows = [](string, string, string, string, string, bool){
            ("local", "T value = x;", "value", "value.Get()", "", true),
            ("parameter", "", "x", "x.Get()", "", true),
            ("ref", "", "x", "x.Get()", "ref ", true),
            ("in", "", "x", "x.Get()", "in ", false),
            ("out", "x = y;", "x", "x.Get()", "out ", true),
            ("field", "", "Field", "Field.Get()", "", true),
            ("readonly", "", "ReadOnly", "ReadOnly.Get()", "", false),
            ("property", "", "Prop", "Prop.Get()", "", false),
            ("indexer", "", "this[0]", "Prop.Get()", "", false),
            ("array", "T[] xs = { x };", "xs[0]", "xs[0].Get()", "", true),
            ("cast", "", "((T)x)", "x.Get()", "", false),
            ("conditional", "", "(choose ? x : y)", "x.Get()", "", false),
            ("call", "", "Echo(x)", "x.Get()", "", false),
            ("conditionalAccess", "Box<T>? h = this;", "h?.Prop", "Prop.Get()", "", false),
            ("expressionTree", "", "e.Prop", "Prop.Get()", "", false),
            ("queryTree", "", "e.Prop", "Prop.Get()", "", false)
        }
        let methods = List[string]()
        let calls = List[string]()
        for (kind, prefix, receiver, observe, modifier, canSet) in rows {
            for suppress in[]string{"", "!"} {
                // The base translator rejects authored assertions inside an expression tree.
                if suppress != "" && (kind is "expressionTree" or "queryTree") {
                    continue
                }
                for setter in[]bool{false, true} {
                    if setter && !canSet {
                        continue
                    }
                    let methodName = "Case" + methods.Count.ToString()
                    let change = if setter {
                        "$receiver$suppress.P = 5;"
                    } else if kind == "expressionTree" {
                        "Expression<Func<Box<T>, int>> read = e => ${receiver}${suppress}.Get(); return read.Compile()(this);"
                    } else if kind == "queryTree" {
                        "var source = new Box<T>[] { this }.AsQueryable(); return (from e in source where e.Prop.Get() > 0 select e.Prop.Get()).First();"
                    } else if kind == "conditionalAccess" {
                        "return $receiver$suppress.Get() ?? -1;"
                    } else {
                        "$receiver$suppress.Bump(3);"
                    }
                    let finish = if kind is "conditionalAccess" or "expressionTree" or "queryTree" {
                        ""
                    } else {
                        "return $observe;"
                    }
                    methods.Add("public int $methodName(${modifier}T x, T y, bool choose) { $prefix $change $finish }")
                    calls.Add("values.Add(new Box<T>(make()).$methodName(${modifier}x, make(), true));")
                }
            }
        }
        for (prefix, receiver) in[](string, string){
            ("T local = y;", "local"),
            ("", "y"),
            ("", "Field"),
            ("T[] values = { y };", "values[0]")
        } {
            for suppress in[]string{"", "!"} {
                let methodName = "Case" + methods.Count.ToString()
                methods.Add(
                    "public int $methodName(T x, T y, bool choose) { $prefix ${receiver}${suppress}[1] = 3; ${receiver}${suppress}[1] += 4; return $receiver.Get(); }"
                )
                calls.Add("values.Add(new Box<T>(make()).$methodName(x, make(), true));")
            }
            let conditionalName = "Case" + methods.Count.ToString()
            methods.Add(
                "public int $conditionalName(T x, T y, bool choose) { $prefix $receiver?.Bump(2); return Read($receiver); }"
            )
            calls.Add("values.Add(new Box<T>(make()).$conditionalName(x, make(), true));")
        }
        for body in[]string{
            "Box<T>? h = this; h?.Do(() => { y!.Bump(1); y.Bump(1); y!.P += 1; }); return y.Get();",
            "Box<T>? h = this; h?.Do(() => { Prop.Bump(3); ReadOnly.Bump(3); }); return ReadOnly.Get();",
            "Box<T>? h = this; h.Nx = h; h?.Nx?.Field!.Bump(3); h?.Nx?.Field.Bump(2); return Field.Get();",
            "(y!.P, Field!.P) = (3, 4); (y!.P, _) = (y.P + 1, 0); return y.Get() * 10 + Field.Get();",
            "var source = new int[] { 1 }; return (from e in source select Invoke(() => { y!.Bump(2); return y.Get(); })).First();",
            "T v = y; v?.Apply(async () => await Two()); return Read(v);"
        } {
            let methodName = "Case" + methods.Count.ToString()
            methods.Add("public int $methodName(T x, T y, bool choose) { $body }")
            calls.Add("values.Add(new Box<T>(make()).$methodName(x, make(), true));")
        }
        methods.Add("public async Task<int> Awaited(T v) { v?.Bump(await Two()); return Read(v); }")
        calls.Add("values.Add(new Box<T>(make()).Awaited(make()).GetAwaiter().GetResult());")
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).Method());")
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).Property);")
        calls.Add("values.Add(int.Parse(new ReadOnlyRecord<T> { F = make() }.ToString()));")
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).GetHashCode());")
        calls.Add("values.Add(new Box<T>(make()).ReadOnlyContinuation(make()));")
        calls.Add("values.Add(new ReadOnlyInit<T>(make()).Initialized());")
        calls.Add("values.Add(new ReadOnlyInit<T>(make()).InConstructorLambda());")
        calls.Add("values.Add(new ReadOnlyInit<T>(make()) { Start = 1 }.Initialized());")
        calls.Add("values.Add(ReadOnlyStatic<T>.Read());")
        calls.Add("T readonlyInput = make();")
        calls.Add("values.Add(new Box<T>(make()).Borrowed(in readonlyInput));")
        calls.Add("values.Add(new Box<T>(make()).ReadOnlyAlias(in readonlyInput));")
        calls.Add("values.Add(new Box<T>(make()).ChainValue(make()));")
        calls.Add("values.Add(new Box<T>(make()).ChainField(make()));")
        calls.Add("values.Add(new Box<T>(make()).ChainMethod(make()));")
        calls.Add("values.Add(new Box<T>(make()).ChainIndexer(make()));")
        calls.Add("values.Add(new Box<T>(make()).ReadOnlyNarrow());")
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).ReadOnlyNarrow());")
        calls.Add("var asyncReceiver = new ReadOnlyMembers<T>(make());")
        calls.Add(
            "values.Add(asyncReceiver.ReadOnlyAsync(() => { asyncReceiver.Stamp = 9; }).GetAwaiter().GetResult());"
        )
        calls.Add("values.Add(asyncReceiver.Stamp);")
        calls.Add("values.Add(new ReadOnlyNumericInit<T>(make()).Read());")
        calls.Add("values.AddRange(new ReadOnlyMembers<T>(make()).ReadOnlyIterator());")
        calls.Add(
            "values.Add(FirstAsync(new ReadOnlyMembers<T>(make()).ReadOnlyAsyncIterator()).GetAwaiter().GetResult());"
        )
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).NonIteratorWithLocalIterator());")
        calls.Add("values.Add(new GetOnlyBox<T>().Single());")
        calls.Add("values.Add(new GetOnlyBox<T>().Nested());")
        calls.Add("values.Add(new GetOnlyBox<T>().OtherProperties());")
        calls.Add("values.Add(new ReadOnlyMembers<T>(make()).IteratorProperty.First());")
        calls.Add("values.Add(((IIteratorIndex)new ReadOnlyMembers<T>(make()))[2].First());")
        calls.Add("values.Add(new GetOnlyBox<T>().InitOnly());")
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
using System.Threading.Tasks;
public interface IBump { void Bump(int by); void Apply(Func<Task<int>> amount); int Get(); int P { get; set; } byte By { get; set; } int this[int i] { get; set; } }
public struct S : IBump {
public int P { get; set; }
public byte By { get => (byte)P; set => P = value; }
public void Bump(int by) { P += by; }
public void Apply(Func<Task<int>> amount) { P += amount().GetAwaiter().GetResult(); }
public int Get() => P;
public int this[int i] { get => P - i; set => P = value + i; }
}
public class R : IBump {
public int P { get; set; }
public byte By { get => (byte)P; set => P = value; }
public void Bump(int by) { P += by; }
public void Apply(Func<Task<int>> amount) { P += amount().GetAwaiter().GetResult(); }
public int Get() => P;
public int this[int i] { get => P - i; set => P = value + i; }
}
public class Box<T> where T : IBump {
public T Field;
public readonly T ReadOnly;
public T Prop { get; set; }
public Box<T>? Nx { get; set; }
public T this[int i] => Prop;
public Box<T>? this[string name] => Nx;
public Box(T value) { Field = value; ReadOnly = value; Prop = value; }
static T Echo(T value) => value;
static int Read(T value) => value.Get();
static async Task<int> Two() { await Task.Yield(); return 2; }
void Do(Action action) => action();
static int Invoke(Func<int> f) => f();
public int ReadOnlyContinuation(T value) {
    Nx = new Box<T>(value);
    Nx?.ReadOnly.Bump(1);
    return Nx.ReadOnly.Get();
}
public int Borrowed(in T value) { value?.Bump(1); return value.Get(); }
public int ReadOnlyAlias(in T value) {
    ref readonly T alias = ref value;
    alias?.Bump(1);
    return alias.Get();
}
void Connect(T value) {
    Nx = new Box<T>(value) { Nx = new Box<T>(value) { Nx = new Box<T>(value) } };
}
Box<T>? Tail() => Nx;
public int ChainValue(T value) {
    Connect(value);
    var text = Nx?.Nx?.Prop.ToString();
    var equal = Nx?.Nx?.Prop.Equals(value);
    var hash = Nx?.Nx?.Prop.GetHashCode();
    return text is null || equal is null || hash is null ? -1 : 1;
}
public int ChainField(T value) {
    Connect(value);
    Nx?.Nx?.ReadOnly.Bump(1);
    return Nx.Nx.ReadOnly.Get();
}
public int ChainMethod(T value) {
    Connect(value);
    Nx?.Tail()?.Nx?.ReadOnly.Bump(1);
    return Nx.Nx.Nx.ReadOnly.Get();
}
public int ChainIndexer(T value) {
    Connect(value);
    Nx?["tail"]?.Nx?.ReadOnly.Bump(1);
    return Nx.Nx.Nx.ReadOnly.Get();
}
public int ReadOnlyNarrow() {
    ReadOnly.By += 9;
    ReadOnly.By++;
    return ReadOnly.Get();
}
METHODS
}
public class ReadOnlyInit<T> where T : IBump {
    readonly T instanceField;
    readonly T lambdaField;
    public ReadOnlyInit(T value) {
        instanceField = value;
        instanceField?.Bump(1);
        lambdaField = value;
        Invoke(() => { lambdaField?.Bump(2); });
    }
    static void Invoke(Action action) => action();
    public int Start { init { instanceField?.Bump(value); } }
    public int Initialized() => instanceField.Get();
    public int InConstructorLambda() => lambdaField.Get();
}
public static class ReadOnlyStatic<T> where T : IBump {
    static readonly T field;
    static ReadOnlyStatic() { field = default; field?.Bump(1); }
    public static int Read() => field?.Get() ?? -1;
}
public class ReadOnlyNumericInit<T> where T : IBump {
    readonly T field;
    public ReadOnlyNumericInit(T value) {
        field = value;
        checked { field.By += 3; }
    }
    public int Read() => field.Get();
}
public interface IIteratorIndex { IEnumerable<int> this[int n] { get; } }
public struct ReadOnlyMembers<T> : IIteratorIndex where T : IBump {
    public T F;
    public int Stamp;
    public ReadOnlyMembers(T value) { F = value; }
    public readonly int Method() { F?.Bump(1); return F.Get(); }
    public int Property { readonly get { F?.Bump(1); return F.Get(); } set { } }
    public override readonly int GetHashCode() { F?.Bump(1); return F.Get(); }
    public readonly int ReadOnlyNarrow() {
        checked { F.By += 3; }
        F.P = 4;
        return F.Get();
    }
    public readonly async Task<int> ReadOnlyAsync(Action callback) {
        callback();
        await Task.Yield();
        F?.Bump(1);
        return Stamp + F.Get();
    }
    public readonly IEnumerable<int> ReadOnlyIterator() {
        F.By += 2;
        yield return F.By;
        F.P = 5;
        yield return F.P;
        F.P++;
        yield return F.P;
        F.Bump(1);
        yield return F.Get();
    }
    public readonly async IAsyncEnumerable<int> ReadOnlyAsyncIterator() {
        F.P = 5;
        await Task.Yield();
        F.Bump(1);
        yield return F.Get();
    }
    public readonly int NonIteratorWithLocalIterator() {
        static IEnumerable<int> Amount() { yield return 1; }
        F.Bump(Amount().First());
        return F.Get();
    }
    public readonly IEnumerable<int> IteratorProperty {
        get { F.By += 2; yield return F.By; }
    }
    readonly IEnumerable<int> IIteratorIndex.this[int n] {
        get { F.P = n; yield return F.Get(); }
    }
}
public class GetOnlyBox<T> where T : IBump, new() {
    public T Go { get; } = new T();
    public T Gi { get; init; } = new T();
    public T Mutable { get; set; } = new T();
    public T Computed => Mutable;
    public GetOnlyBox<T>? Nx;
    public int Single() {
        GetOnlyBox<T>? h = new GetOnlyBox<T>();
        h?.Go.Bump(1);
        return h.Go.Get();
    }
    public int Nested() {
        GetOnlyBox<T>? h = new GetOnlyBox<T> { Nx = new GetOnlyBox<T>() };
        h?.Nx?.Go.Bump(1);
        return h.Nx.Go.Get();
    }
    public int OtherProperties() {
        GetOnlyBox<T>? h = new GetOnlyBox<T> { Nx = new GetOnlyBox<T>() };
        h?.Nx?.Mutable.Bump(1);
        h?.Nx?.Computed.Bump(1);
        return h.Nx.Mutable.Get();
    }
    public int InitOnly() {
        GetOnlyBox<T>? single = new GetOnlyBox<T>();
        GetOnlyBox<T>? nested = new GetOnlyBox<T> { Nx = new GetOnlyBox<T>() };
        single?.Gi.Bump(1);
        nested?.Nx?.Gi.Bump(1);
        return single.Gi.Get() * 10 + nested.Nx.Gi.Get();
    }
}
public record struct ReadOnlyRecord<T> where T : IBump {
    public T F;
    public override readonly string ToString() { F?.Bump(1); return F.Get().ToString(); }
}
public static class Demo {
static async Task<int> FirstAsync(IAsyncEnumerable<int> values) {
    await foreach (int value in values) { return value; }
    return -1;
}
static string Matrix<T>(Func<T> make) where T : IBump, new() {
    List<int> values = new List<int>();
    T x = make();
    CALLS
    return string.Join(",", values);
}
static S MakeS() => new S { P = 1 };
static R MakeR() => new R { P = 1 };
public static string Run() => Matrix<S>(MakeS) + "|" + Matrix<R>(MakeR);
}
`
            .Replace("METHODS", string.Join("\n", methods))
            .Replace(
                "CALLS",
                string.Join("\n", calls)
            ), strictIl: true, expectedOutput: "4,5,4,5,4,5,4,5,4,5,8,5,5,5,4,5,4,5,4,5,4,5,1,1,1,1,1,1,8,5,8,5,5,5,5,5,5,5,1,1,1,1" +
            ",8,8,3,8,8,3,8,8,3,8,8,3,4,1,6,44,3,3,3,1,1,1,1,1,2,1,3,1,1,1,1,1,1,1,1,1,2,9,4,3,5,6,7,6,1,0,0,0,3,2,0|" +
            "4,5,8,5,8,5,8,5,8,5,8,5,8,11,4,5,4,5,4,5,4,5,4,4,4,4,4,4,8,5,8,5,8,11,14,17,20,23,1,1,1,1" +
            ",8,8,3,8,8,3,8,8,3,8,8,3,4,7,6,44,3,3,3,2,2,2,2,2,4,4,5,-1,2,3,1,2,2,2,11,4,2,9,4,3,5,6,7,6,2,1,1,2,3,2,11", referenceQueryable: true)
    }

    @Fact
    func GenericReadOnlyReceivers_CopyExceptInConstructor() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System.Threading.Tasks;
public interface IBump { void Bump(int by); int Get(); }
public struct S : IBump {
    public int V;
    public void Bump(int by) { V += by; }
    public int Get() => V;
}
public class Box<T> where T : IBump {
    readonly T ro;
    T Prop { get; set; }
    T GetOnly { get; }
    public Box(T value) {
        ro = value;
        ro!.Bump(2);
        ro.Bump(3);
        Prop = value;
        GetOnly = value;
    }
    static async Task<int> One() { await Task.Yield(); return 1; }
    public async Task<string> Check() {
        ro!.Bump(await One());
        ro.Bump(1);
        Prop!.Bump(1);
        Prop.Bump(1);
        GetOnly!.Bump(1);
        GetOnly.Bump(1);
        return $"{ro.Get()}:{Prop.Get()}:{GetOnly.Get()}";
    }
}
public static class Demo {
    public static string Run() => new Box<S>(new S()).Check().GetAwaiter().GetResult();
}
`, strictIl: true, expectedOutput: "5:0:0")
    }

    @Fact
    func ConstrainedStaticPropertyDispatch_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public interface IW { static abstract int W { get; } }
public sealed class Impl : IW { public static int W => 7; }
public static class Demo {
    static int Get<T>() where T : IW => T.W;
    public static string Run() => Get<Impl>().ToString();
}
`, expectedOutput: "7")
    }

    @Fact
    func ConstructedStaticInterfaceDispatch_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public interface IW<T> where T : IW<T> {
    static abstract int W { get; }
    static abstract int Read();
}
public struct Impl : IW<Impl> {
    public static int W => 7;
    public static int Read() => 8;
}
public static class Demo {
    static string Get<T>() where T : IW<T> => $"{T.W},{T.Read()}";
    public static string Run() => Get<Impl>();
}
`, expectedOutput: "7,8")
    }

    @Fact
    func ConditionalTemporarySpanReceivers_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public static class Demo {
    static string Show<T>(T[] items) {
        int calls = 0;
        T[] Get() { calls++; return items; }
        var span = new Span<T>(items);
        var a = Get().AsSpan()[1]?.ToString();
        var b = new Span<T>(Get())[1]?.ToString();
        var c = span.Slice(1)[0]?.ToString();
        var d = Get().AsMemory().Span[1]?.ToString();
        var e = new ReadOnlySpan<T>(items)[1]?.ToString();
        var f = span[1]?.ToString();
        return $"{a ?? "-"}:{b ?? "-"}:{c ?? "-"}:{d ?? "-"}:{e ?? "-"}:{f ?? "-"}:{calls};";
    }
    public static string Run() => Show(new string?[] { "a", "b" }) +
        Show(new string?[] { "a", null }) + Show(new[] { 1, 2 });
}
`, expectedOutput: "b:b:b:b:b:b:3;-:-:-:-:-:-:3;2:2:2:2:2:2:3;", strictIl: true)
    }

    @Fact
    func ConstrainedStaticPropertyWrite_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
public interface IW<T> where T : IW<T> { static abstract int W { get; set; } }
public struct Impl : IW<Impl> { public static int W { get; set; } }
public static class Demo {
    static string Set<T>() where T : IW<T> {
        T.W = 9;
        T.W += 2;
        int previous = T.W++;
        return $"{previous}:{++T.W}:{T.W}";
    }
    public static string Run() => Set<Impl>();
}
`, expectedOutput: "11:13:13")
    }

    @Theory
    @InlineData("get { return v; }", false)
    @InlineData("get => v;", false)
    @InlineData("get { return v; }", true)
    @InlineData("get => v;", true)
    func ObliviousPropertyWithNullTestingSetter_RunsLikeCSharp(getter string, interfaceOnly bool) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using External;
public class Box : IBox {
    string v;
    public Box() { v = null; }
    public bool SawNull { get; private set; }
    public string P {
        GETTER
        set { SawNull = value == null; v = value; }
    }
}
public static class Demo {
    public static string Run() {
        USE
    }
}
`
            .Replace("GETTER", getter)
            .Replace(
                "USE",
                if interfaceOnly {
                    "IBox b = new Box(); return (b.P is null).ToString();"
                } else {
                    "var b = new Box(); b.P = null; return $\"{b.SawNull}:{b.P is null}\";"
                }
            ), library: "namespace External { public interface IBox { string P { get; set; } } }", expectedOutput: if interfaceOnly {
                "True"
            } else {
                "True:True"
            }, nullableContext: NullableContextOptions.Disable)
    }

    @Fact
    func ConstrainedEventSubscription_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public interface IEvent { event Action Changed; void Raise(); }
public struct Signal : IEvent {
    Action? changed;
    public event Action Changed {
        add { changed = value; Count += 100; }
        remove { changed = null; Count -= 10; }
    }
    public int Count { get; private set; }
    public void Raise() => changed?.Invoke();
}
public static class Demo {
    static T Listen<T>(T t) where T : IEvent {
        int calls = 0;
        Action handler = () => { calls++; };
        t!.Changed += handler;
        t.Raise();
        t!.Changed -= handler;
        t.Raise();
        if (calls != 1) throw new InvalidOperationException();
        return t;
    }
    public static string Run() => Listen(new Signal()).Count.ToString();
}
`, expectedOutput: "90", strictIl: true)
    }
}
