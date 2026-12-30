// <copyright file="Issue6705LambdaOverloadBetternessTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import System.Linq
import Xunit

// Issue #6705: C#'s better conversion from a lambda compares the delegate return types
// (better conversion target, including nullable underlying types; non-void beats void).
open class Issue6705LambdaOverloadBetternessTests {
    const ImportedApi = `namespace Betterness6705 {
    using System;
    using System.Collections.Generic;
    using System.Linq.Expressions;
    using System.Threading.Tasks;
    public struct Box {
        public long V;
        public static implicit operator Box(uint v) => new Box { V = v };
        public static implicit operator Box(long v) => new Box { V = v };
    }
    public struct Wrapped {
        public static implicit operator Wrapped(int v) => default;
    }
    public delegate int IntFn(int x);
    public static class Ext {
        public static string E(this object o, Func<uint, long?> f) => "object long?";
        public static string E(this string s, Func<uint, float?> f) => "string float?";
    }
    public static class Api {
        public static string M(Func<uint, long?> f) => "long? " + f(5);
        public static string M(Func<uint, ulong?> f) => "ulong? " + f(5);
        public static string N(Func<uint, long> f) => "long " + f(5);
        public static string N(Func<uint, ulong> f) => "ulong " + f(5);
        public static string G(Func<uint, long> f) => "long";
        public static string G(Func<uint, long?> f) => "long?";
        public static string H(Func<uint, long> f) => "func";
        public static string H(Action<uint> f) => "action";
        public static string F(Func<uint, float?> f) => "float?";
        public static string F(Func<uint, decimal?> f) => "decimal?";
        public static string X(Expression<Func<uint, long>> f) => "expr long " + f.Compile()(5);
        public static string X(Expression<Func<uint, ulong>> f) => "expr ulong " + f.Compile()(5);
        public static string B(Func<uint, long> f) => "long " + f(5);
        public static string B(Func<uint, Box> f) => "Box " + f(5).V;
        public static string D(Func<uint, decimal?> f) => "decimal?";
        public static string D(Func<uint, float> f) => "float";
        public static string W(IntFn f) => "IntFn " + f(5);
        public static string W(Func<int, Wrapped> f) => "Wrapped";
        public static string I(Func<int, long> f) => "long";
        public static string I(Func<int, IComparable<int>> f) => "IComparable<int>";
        public static string R(Func<System.Reflection.MemberInfo, long> f) => "MemberInfo long";
        public static string R(Func<System.Reflection.MemberInfo, ulong> f) => "MemberInfo ulong";
        public static Tagged<Derived> MakeTagged() => () => 3;
        public static string Q(Tagged<object> f) => "Tagged<object>";
        public static string Q(Tagged<Base> f, int extra = 0) => "Tagged<Base> " + f();
        public static string Narrow(Func<byte> f) => "byte " + f();
        public static string Narrow(params ReadOnlySpan<object> values) => "span";
        public static string NarrowWithTail(Func<short> f, string label) => label + " " + f();
        public static string NarrowWithTail(params IEnumerable<object> values) => "enumerable";
        public static string NarrowUnsigned(Func<uint> f) => "uint " + f();
        public static string NarrowUnsigned(params ReadOnlySpan<object> values) => "span";
        public static string NamedNarrow(Func<byte> a, int b = 2) => "named " + a() + " " + b;
        public static string NamedNarrow(params IEnumerable<object> a) => "enumerable";
        public static string BlockObject(Action f) { f(); return "action"; }
        public static string BlockObject(Func<object> f) => "object";
        public static string BlockTask(Action f) { f(); return "action"; }
        public static string BlockTask(Func<Task> f) => "task";
        public static string BlockInt(Action f) => "action";
        public static string BlockInt(Func<int> f) => "int " + f();
        public static string Text() => "a";
        public static int Number() => 5;
        public static Task<int> TaskNumber() => Task.FromResult(5);
        public static Task ExactTask() => Task.CompletedTask;
        public static Mutation State { get; } = new Mutation();
        public static int Count;
        public static void Tick() => Count++;
        public class Mutation {
            public int Field;
            public int Property { get; set; }
            public string? Text;
            public event Action? Changed;
            public void Raise() => Changed?.Invoke();
        }
    }
    public class Base { }
    public class Derived : Base { }
    public delegate int Tagged<out T>();
}`

    @Fact
    func ImportedParams_KeepReleasedLambdaConversions() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "ReleasedParamsLambda")
        let consumer = fixture.Compile(`import System
import Betterness6705
Console.WriteLine(Api.Narrow(() -> 5))
Console.WriteLine(Api.Narrow(() -> 256))
Console.WriteLine(Api.NarrowWithTail(() -> 5, "short"))
Console.WriteLine(Api.NarrowUnsigned(() -> 5))
Console.WriteLine(Api.NamedNarrow(b: 1, a: () -> 5))
Console.WriteLine(Api.NamedNarrow(() -> { 5 }, 1))
`, "released-params-lambda", true, "/r:" + producer)
        IlVerifier.Verify(consumer, []string{producer})
        Assert.Equal("byte 5\nspan\nshort 5\nuint 5\nnamed 5 1\nnamed 5 1\n", fixture.Run(consumer))
    }

    @Fact
    func ImportedParams_InferredDelegateArrayDoesNotInspectCollectionAttributes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`#nullable disable
using System;
using System.Collections.Generic;
namespace VariadicCrash {
    public static class Api {
        public static string F<T>(params T[] values) => "array " + values.Length;
        public static string F(Func<IEnumerable<char>> f, params string[] labels) => "interface";
    }
}
`, "VariadicCrash")
        let consumer = fixture.Compile(`import System
import VariadicCrash
Console.WriteLine(Api.F(() -> "a"))
`, "inferred-delegate-array", true, "/r:" + producer)
        IlVerifier.Verify(consumer, []string{producer})
        Assert.Equal("array 1\n", fixture.Run(consumer))
    }

    @Fact
    func ImportedBlockLambdas_KeepReleasedTargets() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "ReleasedBlockLambda")
        let consumer = fixture.Compile(`import System
import System.Threading.Tasks
import Betterness6705
Console.WriteLine(Api.BlockObject(() -> { Api.Text() }))
Console.WriteLine(Api.BlockTask(() -> { Api.TaskNumber() }))
Console.WriteLine(Api.BlockTask(() -> { Api.ExactTask() }))
Console.WriteLine(Api.BlockInt(() -> { Api.Number() }))
Console.WriteLine(Task.Run(() -> { Api.TaskNumber() }).GetType().Name)
let xs = []int32{1}
Console.WriteLine(Api.BlockObject(() -> { Api.State.Field++ }))
Console.WriteLine(Api.BlockObject(() -> { Api.State.Property-- }))
Console.WriteLine(Api.BlockObject(() -> { xs[0]++ }))
Console.WriteLine(Api.BlockObject(() -> { Api.State.Field += 1 }))
Console.WriteLine(Api.BlockObject(() -> { Api.State.Property = 1 }))
Console.WriteLine(Api.BlockObject(() -> { Api.State.Text ??= "text" }))
Console.WriteLine(Api.BlockObject(() -> { Api.State.Changed += Api.Tick }))
Api.State.Raise()
Console.WriteLine(Api.Count)
`, "released-block-lambda", true, "/r:" + producer)
        IlVerifier.Verify(consumer, []string{producer})
        Assert.Equal(
            "action\naction\ntask\nint 5\nUnwrapPromise`1\naction\naction\naction\naction\naction\naction\naction\n1\n",
            fixture.Run(consumer)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedOverloads_RankLambdaByDelegateReturn(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "Betterness6705")
        let consumer = fixture.Compile(`import System
import System.Reflection
import Betterness6705
Console.WriteLine(Api.M((x uint32) -> x))
Console.WriteLine(Api.N((x uint32) -> x))
Console.WriteLine(Api.G((x uint32) -> x))
Console.WriteLine(Api.H((x uint32) -> x))
Console.WriteLine(Api.X((x uint32) -> x))
Console.WriteLine(Api.B((x uint32) -> x))
Console.WriteLine(Api.W((x int32) -> x))
Console.WriteLine(Api.R((m MemberInfo) -> 5u))
Console.WriteLine(Api.Q(Api.MakeTagged()))`, "betterness6705consumer", true, "/r:" + producer)
        // A stored delegate keeps the released array-only ranking.
        Assert.Equal(
            "long? 5\nlong 5\nlong\nfunc\nexpr long 5\nlong 5\nIntFn 5\nMemberInfo long\nTagged<object>\n",
            fixture.Run(consumer)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedOverloads_IncomparableReturns_AreAmbiguous(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "Betterness6705")
        // Roslyn: CS0121 for each, since neither return type is the better conversion target; for `E`,
        // the better lambda conversion (`long?` converts to `float?`) conflicts with the better receiver.
        for call in[]string{
            "Api.F((x uint32) -> x)",
            "Api.D((x uint32) -> x)",
            "Api.I((x int32) -> x)",
            "\"s\".E((x uint32) -> x)"
        } {
            let (code, output) = fixture.TryCompile(
                "import System\nimport Betterness6705\nlet r = " + call,
                "betterness6705ambiguous",
                true,
                "/r:" + producer
            )
            Assert.True(code != 0, call)
            AssertDiagnosticAt(output, "(3,13,", "GS0160")
        }
    }

    @Fact
    func SourceOverloads_RankLambdaByDelegateReturn_InEitherDeclarationOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let consumer = fixture.Compile(`import System
import System.Threading.Tasks
func M(f Func[uint32, int64?]) string -> "long? ${f(5u)}"
func M(f Func[uint32, uint64?]) string -> "ulong? ${f(5u)}"
func N(f Func[uint32, uint64]) string -> "ulong ${f(5u)}"
func N(f Func[uint32, int64]) string -> "long ${f(5u)}"
func G(f Func[uint32, int64?]) string -> "long?"
func G(f Func[uint32, int64]) string -> "long"
func H(f Action[uint32]) string -> "action"
func H(f Func[uint32, int64]) string -> "func"
func K(f ()->Task[uint64?]) string -> "Task[uint64?]"
func K(f ()->Task[int64?]) string -> "Task[int64?]"
struct Box(V int64) {
    public func operator implicit(v uint32) Box -> Box(int64(v))
    public func operator implicit(v int64) Box -> Box(v)
}
struct Wrapped(V int32) {
    public func operator implicit(v int32) Wrapped -> Wrapped(v)
}
delegate IntFn(x int32) int32;
func B(f Func[uint32, Box]) string -> "Box ${f(5u).V}"
func B(f Func[uint32, int64]) string -> "long ${f(5u)}"
func W(f Func[int32, Wrapped]) string -> "Wrapped"
func W(f IntFn) string -> "IntFn ${f(5)}"
func P(f (int32)->int32) string -> "fn ${f(5)}"
func P(f IntFn) string -> "IntFn"
let stored (int32)->int32 = (x int32) -> x
Console.WriteLine(M((x uint32) -> x))
Console.WriteLine(N((x uint32) -> x))
Console.WriteLine(G((x uint32) -> x))
Console.WriteLine(H((x uint32) -> x))
Console.WriteLine(K(async () -> { return 7u }))
Console.WriteLine(B((x uint32) -> x))
Console.WriteLine(W((x int32) -> x))
Console.WriteLine(P(stored))`, "betterness6705source", true)
        // A stored function value keeps the identity preference.
        Assert.Equal("long? 5\nlong 5\nlong\nfunc\nTask[int64?]\nlong 5\nIntFn 5\nfn 5\n", fixture.Run(consumer))
    }

    // Issue #6764 makes the selected source expression-tree lambda throw at run time, so this case checks
    // the selected overload by its result type without running the lambda; before the fix it reported GS0160.
    @Fact
    func SourceOverloads_RankExpressionTreeLambdaByDelegateReturn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
func X(f Expression[Func[uint32, uint64]]) string -> "expr ulong"
func X(f Expression[Func[uint32, int64]]) int32 -> 1
let r = X((x uint32) -> x)
let selected int32 = r`, "betterness6705sourceexpr", true)
        Assert.True(code == 0, output)
    }

    @Theory
    @InlineData(
        "func F(f Func[uint32, float32?]) string -> \"float?\"\nfunc F(f Func[uint32, decimal?]) string -> \"decimal?\"\nlet r = F((x uint32) -> x)"
    )
    @InlineData(
        "func F(f Func[uint32, decimal?]) string -> \"decimal?\"\nfunc F(f Func[uint32, float32]) string -> \"float\"\nlet r = F((x uint32) -> x)"
    )
    @InlineData(
        "func F(f Func[int32, int64]) string -> \"long\"\nfunc F(f Func[int32, IComparable[int32]]) string -> \"IComparable\"\nlet r = F((x int32) -> x)"
    )
    func SourceOverloads_IncomparableReturns_AreAmbiguous(declarations string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile("import System\n" + declarations, "betterness6705sourceambiguous", true)
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(4,9,", "GS0160")
    }

    private func AssertDiagnosticAt(output string, location string, id string) {
        Assert.True(
            output
                .Split('\n')
                .Any(
                    (line string) -> line.Contains(location, StringComparison.Ordinal) &&
                        line.Contains("error " + id, StringComparison.Ordinal)
                ),
            output
        )
    }
}
