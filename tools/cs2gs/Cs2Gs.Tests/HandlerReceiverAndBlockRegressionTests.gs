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
            "var source = new int[] { 1 }; return (from e in source select Invoke(() => { y!.Bump(2); return y.Get(); })).First();"
        } {
            let methodName = "Case" + methods.Count.ToString()
            methods.Add("public int $methodName(T x, T y, bool choose) { $body }")
            calls.Add("values.Add(new Box<T>(make()).$methodName(x, make(), true));")
        }
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
public interface IBump { void Bump(int by); int Get(); int P { get; set; } int this[int i] { get; set; } }
public struct S : IBump {
public int P { get; set; }
public void Bump(int by) { P += by; }
public int Get() => P;
public int this[int i] { get => P - i; set => P = value + i; }
}
public class R : IBump {
public int P { get; set; }
public void Bump(int by) { P += by; }
public int Get() => P;
public int this[int i] { get => P - i; set => P = value + i; }
}
public class Box<T> where T : IBump {
public T Field;
public readonly T ReadOnly;
public T Prop { get; set; }
public Box<T>? Nx { get; set; }
public T this[int i] => Prop;
public Box(T value) { Field = value; ReadOnly = value; Prop = value; }
static T Echo(T value) => value;
static int Read(T value) => value.Get();
void Do(Action action) => action();
static int Invoke(Func<int> f) => f();
METHODS
}
public static class Demo {
static string Matrix<T>(Func<T> make) where T : IBump {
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
            ",8,8,3,8,8,3,8,8,3,8,8,3,4,1,6,44,3|" +
            "4,5,8,5,8,5,8,5,8,5,8,5,8,11,4,5,4,5,4,5,4,5,4,4,4,4,4,4,8,5,8,5,8,11,14,17,20,23,1,1,1,1" +
            ",8,8,3,8,8,3,8,8,3,8,8,3,4,7,6,44,3", referenceQueryable: true)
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
    @InlineData("get { return v; }")
    @InlineData("get => v;")
    func ObliviousPropertyWithNullTestingSetter_RunsLikeCSharp(getter string) {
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
        var b = new Box();
        b.P = null;
        return $"{b.SawNull}:{b.P is null}";
    }
}
`.Replace(
            "GETTER",
            getter
        ), library: "namespace External { public interface IBox { string P { get; set; } } }", expectedOutput: "True:True", nullableContext: NullableContextOptions.Disable)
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

    @Fact
    func ConstrainedFormattableNullProvider_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
using System;
public interface ICustom : IFormattable { int Read(); }
public struct Value : ICustom {
    int calls;
    public string ToString(string? format, IFormatProvider? provider) =>
        provider is null ? $"{format}:{++calls}" : "provider";
    public int Read() => calls;
}
public static class Demo {
    static string Format<T>(T t, string format) where T : struct, ICustom =>
        $"{t.ToString(format, null)}:{t.Read()}";
    public static string Run() => Format(new Value(), "probe");
}
`, expectedOutput: "probe:1:1", strictIl: true)
    }

    @Fact
    func ConstrainedClrCalls_PreserveOverloadSelectionAndBoxArguments() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public interface IKey<K> : IEquatable<K>, IComparable { }
public interface IId : IEquatable<IId> { }
public struct Key : IKey<Key> {
    public bool Equals(Key other) => true;
    public override bool Equals(object? other) => false;
    public override int GetHashCode() => 0;
    public int CompareTo(object? other) => other is int n ? n : -1;
}
public class Id : IId {
    public bool Equals(IId? other) => other is null;
    public override bool Equals(object? other) => other is string;
    public override int GetHashCode() => 0;
}
public static class Demo {
    static string Inherited<T>(T a, T b) where T : IKey<T> =>
        $"{a.Equals(b)}:{a.Equals((object)b)}:{a.Equals(null)}:{a.CompareTo(5)}";
    static string Direct<T>(T a, T b) where T : IEquatable<T> =>
        $"{a.Equals(b)}:{a.Equals((object)b)}:{a.Equals(null)}";
    static bool CompareId<T>(T a, object o) where T : IId => a.Equals(o);
    static bool CompareNull<T>(T a) where T : class, IId => a.Equals(null);
    public static string Run() =>
        $"{Inherited(new Key(), new Key())}|{Direct(new Key(), new Key())}|{CompareId(new Id(), "text")}:{CompareNull(new Id())}";
}
`, expectedOutput: "True:False:False:5|True:False:False|True:True", strictIl: true)
    }
}
