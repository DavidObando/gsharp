// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import Xunit

class Issue7013RefStorageTranslationTests {
    @Theory
    @InlineData("ref struct Box { public ref int F; public Box(ref int x) { F = ref x; } }", "public ref int F;")
    @InlineData("ref struct Box { public ref readonly int F; }", "public ref readonly int F;")
    @InlineData("ref struct Box { public readonly ref int F; }", "public readonly ref int F;")
    @InlineData(
        "ref struct Box<T>(ref T x) { public readonly ref readonly T F = ref x; }",
        "public readonly ref readonly T F = ref x;"
    )
    func RefFieldsDoNotBecomeValueFields(source string, declaration string) {
        let printed = AssertGap(source, declaration)
        Assert.DoesNotContain("ref struct Box", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("class C { void M() { int a = 1, b = 2; ref int r = ref a; r = ref b; } }", "ref b", "r = b")
    @InlineData("class C { int M() { int a = 1, b = 2; ref int r = ref a; return (r = ref b); } }", "ref b", "r = b")
    @InlineData(
        "class C { async System.Threading.Tasks.Task M(Items a) { await foreach (ref int x in a) x++; } } " +
            "class Items { public Cursor GetAsyncEnumerator() => new Cursor(); } " +
            "class Cursor { int value; public System.Threading.Tasks.Task<bool> MoveNextAsync() => " +
            "System.Threading.Tasks.Task.FromResult(false); public ref int Current => ref value; }",
        "ref int",
        "while __enumerator"
    )
    func UnsupportedRefStorageDoesNotPassTranslation(source string, construct string, lossyText string) {
        let printed = AssertGap(source, construct)
        Assert.DoesNotContain(lossyText, printed, StringComparison.Ordinal)
        Assert.Contains("throw System.NotSupportedException(", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("ref int", "Span<int>", "x *= 2;", "2,4")
    @InlineData("scoped ref int", "Span<int>", "x *= 2;", "2,4")
    @InlineData("ref readonly var", "Span<int>", "a[0] = 7; Console.Write(x);", "727,2")
    @InlineData("scoped ref readonly int", "ReadOnlySpan<int>", "a[0] = 7; Console.Write(x);", "727,2")
    func SpanIterationKeepsTheElementReference(binding string, span string, body string, output string) {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
static class P {
    static void Main() => Run();
    static void Run() {
        int[] a = [1, 2];
        ` + span + ` s = a.AsSpan();
        foreach (` + binding + ` x in s) { ` + body + ` }
        Console.Write($"{a[0]},{a[1]}");
    }
}`, expectedOutput: output)
    }

    @Fact
    func SpanIterationWritesThroughNestedStructFields() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
struct M {
    public int X;
    public void Mv() { X++; }
}
struct Item { public M In; }
static class P {
    static void Main() => Run();
    static void Run() {
        Item[] a = [new Item { In = new M { X = 1 } }];
        foreach (ref var e in a.AsSpan()) e.In.Mv();
        Console.Write(a[0].In.X);
        foreach (ref var e in a.AsSpan()) e.In.X = 5;
        Console.Write(a[0].In.X);
        foreach (ref var e in a.AsSpan()) e = new Item { In = new M { X = 9 } };
        Console.Write(a[0].In.X);
    }
}`, expectedOutput: "259")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func EntryPointKeepsARefLoopInALocalFrame(nativeTopLevel bool) {
        const body = `int[] a = [1, 2];
foreach (scoped ref int x in a.AsSpan()) x *= 2;
Console.Write($"{args.Length}|{a[0]},{a[1]}");`
        let source = if nativeTopLevel {
            "using System;\nawait System.Threading.Tasks.Task.CompletedTask;\n" + body + "\nreturn 0;"
        } else {
            "using System;\nstatic class P { static void Main(string[] args) {\n" + body + "\n} }"
        }
        LiteralConstructionRuntimeParity.AssertMatches(source, expectedOutput: "0|2,4")
    }

    @Fact
    func ExplicitMainKeepsStaticLocalFunctionWithItsConstant() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
const int K = 5;
int[] a = [1, 2];
int sum = 0;
foreach (ref readonly var x in a.AsSpan()) sum += Scale(x);
Console.Write(sum);
static int Scale(int x) => x * K;`, expectedOutput: "15")
    }

    @Fact
    func IteratorCanReadArraySpanElementsByValue() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
using System.Collections.Generic;
static class P {
    static IEnumerable<int> Totals(int[] a) {
        int total = 0;
        foreach (ref readonly var x in a.AsSpan()) { total += x; }
        yield return total;
    }
    static void Main() {
        foreach (int n in Totals([1, 2, 3])) Console.Write(n);
    }
}`, expectedOutput: "6")
    }

    @Fact
    func IteratorCannotSnapshotAcrossElementWrites() {
        const source = `using System;
using System.Collections.Generic;
class C {
    IEnumerable<int> Run(int[] a) {
        int sum = 0;
        foreach (ref readonly int x in a.AsSpan()) {
            a[0] = 50;
            sum += x;
        }
        yield return sum;
    }
}`
        let printed = AssertGap(source, "ref readonly int")
        Assert.DoesNotContain("for x in", printed, StringComparison.Ordinal)
    }

    @Fact
    func SpanIterationEvaluatesOnceAndKeepsControlFlow() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
static class P {
    static void Main() => Run();
    static Span<int> Mark(Span<int> s) { Console.Write("S"); return s; }
    static void Run() {
        int[] a = [1, 2, 3, 4];
        Span<int> s = a.AsSpan();
        int __span = 10, __index = 5, total = 0;
        Action add = () => total += __span;
        goto Again;
    Again:
        foreach (ref int x in Mark(s)) {
            s = a.AsSpan(3);
            if (x == 1) continue;
            foreach (ref readonly var y in a.AsSpan(0, 2)) {
                if (y != 1) break;
                x += y + __index;
            }
            add();
            if (x == 9) goto Done;
        }
    Done:
        Console.Write($"{total}:{a[0]},{a[1]},{a[2]},{a[3]}");
    }
}`, expectedOutput: "S20:1,8,9,4")
    }

    @Fact
    func CustomRefEnumeratorKeepsCurrentAndDisposesOnBreak() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
struct Items {
    private readonly int[] data;
    public Items(int[] data) { this.data = data; }
    public Cursor GetEnumerator() { Console.Write("G"); return new Cursor(data); }
}
ref struct Cursor {
    private readonly int[] data;
    private int index;
    public Cursor(int[] data) { this.data = data; index = -1; }
    public bool MoveNext() => ++index < data.Length;
    public ref int Current => ref data[index];
    public void Dispose() { Console.Write("D"); }
}
static class P {
    static void Main() => Run();
    static void Run() {
        int[] a = [1, 2];
        foreach (ref int x in new Items(a)) { x = 9; break; }
        Console.Write($"{a[0]},{a[1]}");
    }
}`, expectedOutput: "GD9,2")
    }

    @Fact
    func ReadOnlyRefIterationOverStructsDoesNotReportAGap() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
struct Item { public int V; }
static class P {
    static void Main() => Run();
    static void Run() {
        Item[] items = [new Item { V = 3 }];
        int t = 0;
        foreach (ref readonly var x in items.AsSpan()) t += x.V;
        foreach (ref int x in new[] { 4 }.AsSpan()) t += x;
        Console.Write(t);
    }
}`, expectedOutput: "7")
    }

    @Fact
    func ReferenceEnumeratorDisposesItsRuntimeType() {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
class Cursor {
    protected int[] data;
    private int index = -1;
    public Cursor(int[] data) { this.data = data; }
    public bool MoveNext() => ++index < data.Length;
    public ref readonly int Current => ref data[index];
}
sealed class DisposableCursor : Cursor, IDisposable {
    public DisposableCursor(int[] data) : base(data) { }
    public void Dispose() => Console.Write("D");
}
class Items {
    private int[] data;
    public Items(int[] data) { this.data = data; }
    public Cursor GetEnumerator() => new DisposableCursor(data);
}
static class P {
    static void Main() => Run();
    static void Run() {
        int[] a = [1, 2];
        foreach (scoped ref readonly int x in new Items(a)) {
            a[0] = 8;
            Console.Write(x);
        }
    }
}`, expectedOutput: "82D")
    }

    @Theory
    @InlineData("in ")
    @InlineData("")
    func ConditionalReadOnlyArgumentBorrowsBeforeOtherArguments(modifier string) {
        LiteralConstructionRuntimeParity.AssertMatches(`using System;
static class P {
    static int N(in int x, int ignored) => x;
    static int Index() { Console.Write("I"); return 0; }
    static int Update(int[] data) { Console.Write("U"); data[0] = 50; return 0; }
    static void Main() {
        int[] data = [2, 3];
        bool condition = data.Length == 2;
        Console.Write(N(` + modifier + `(condition ? ref data[Index()] : ref data[1]), Update(data)));
    }
}`, expectedOutput: "IU50")
    }

    @Fact
    func ScopedRefLocalKeepsTheAliasAndScope() {
        LiteralConstructionRuntimeParity.AssertMatches(`class P {
    static void Main() => System.Console.Write(Run());
    static int Run() {
        int a = 1;
        scoped ref int r = ref a;
        r = 9;
        return a;
    }
}`, verifyTranslation: (
            text string
        ) -> Assert.Contains("scoped ref r int32 = a", text, StringComparison.Ordinal), expectedOutput: "9")
    }

    shared {
        private func AssertGap(source string, construct string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("RefStorage.cs", source)})
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            let diagnostic = Assert.Single(context.Diagnostics)
            Assert.Equal(TranslationSeverity.Unsupported, diagnostic.Severity)
            let artifact = TriageBuilder("test", "", nil, "ref-storage").TranslationUnsupported(diagnostic)
            Assert.Equal("CS2GS-GAP", artifact.Diagnostic!!.Id)
            Assert.Equal(source.IndexOf(construct, StringComparison.Ordinal), diagnostic.Location!!.SourceSpan.Start)
            Assert.Equal(construct.Length, diagnostic.Location!!.SourceSpan.Length)
            return GSharpPrinter.Print(unit)
        }
    }
}
