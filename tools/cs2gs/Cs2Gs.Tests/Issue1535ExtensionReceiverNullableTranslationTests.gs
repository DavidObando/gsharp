// <copyright file="Issue1535ExtensionReceiverNullableTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import Xunit

/// Translator-fidelity tests for issue #1535: a C# extension method translates to
/// the receiver-clause form (`func (self T) Name()`). In nullable-oblivious
/// sources the receiver is frequently null-compared in the body (`this object o
/// => o == null`), which — like any ordinary parameter (issue #1072) — makes
/// the receiver truly nullable. The receiver-clause path bypasses
/// `MapParameters`, so its nullability promotion must be applied where the
/// `Receiver` is built; otherwise gsc rejects the guard with `GS0129`.
/// The negative test pins the precision guard: a receiver that is never
/// null-checked keeps its non-nullable type.
open class Issue1535ExtensionReceiverNullableTranslationTests {
    @Fact
    func InExtensionReceiver_WithNestedNullableArgument_RunsLikeCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public struct Row<T> { }
public static class Extensions { public static int Touch(this in Row<string> row) => 7; }
public static class Demo {
    public static string Run() {
        Row<string?> row = default;
        return (row.Touch() + Extensions.Touch(in row)).ToString();
    }
}
`, strictIl: true, expectedOutput: "14")
    }

    @Fact
    func InExtensionReceiver_PreservesAliasAndTemporaryEvaluation() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
public struct Row<T> { public T Value; }
public static class Extensions {
    public static string Observe(this in Row<string> row, int unused) => row.Value;
}
public static class Demo {
    public static Row<string?> Storage;
    static int Count;
    static int Change() { Storage.Value = "after"; Count++; return 0; }
    static Row<string?> Make() { Count++; return new Row<string?> { Value = "temporary" }; }
    public static string Run() {
        Storage.Value = "before";
        var first = Storage.Observe(Change());
        var second = Make().Observe(Change());
        return first + ":" + second + ":" + Count;
    }
}
`, strictIl: true, expectedOutput: "after:temporary:3")
    }

    @Fact
    func InExtensionVoidCall_WithTemporaryReceiverRunsOnce() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public struct Row<T> { }
public static class Extensions { public static void Touch(this in Row<string> row) { Demo.Count++; } }
public static class Demo {
    public static int Count;
    static Row<string?> Make() { Count++; return default; }
    public static string Run() { Make().Touch(); return Count.ToString(); }
}
`, strictIl: true, expectedOutput: "2")
    }

    @Fact
    func ConditionalInExtensionReceiver_PreservesNestedNullability() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public struct Row<T> { }
public static class Extensions { public static int Touch(this in Row<string> row, int unused) => 7; }
public static class Demo {
    static int Count;
    static int Next() { Count++; return 0; }
    public static string Run() {
        Row<string?>? row = default(Row<string?>);
        int first = row?.Touch(Next()) ?? -1;
        row = null;
        int second = row?.Touch(Next()) ?? -1;
        return first + ":" + second + ":" + Count;
    }
}
`, strictIl: true, expectedOutput: "7:-1:1")
    }

    @Fact
    func GenericInExtensionReceiver_UsesConstructedParameterType() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public struct Row<T> { public int Count; }
public static class Extensions { public static int Touch<T>(this in Row<T> row, T value) => row.Count; }
public static class Demo {
    static Row<string?> Storage;
    static string Change() { Storage.Count++; return "arg"; }
    public static string Run() {
        Storage.Count = 3;
        int first = Storage.Touch<string>(Change());
        int second = Storage.Touch(Change());
        return first + ":" + second;
    }
}
`, strictIl: true, expectedOutput: "4:5")
        Assert.Contains("Unsafe.As[Row[string?], Row[string]]", printed, StringComparison.Ordinal)
    }

    @Fact
    func HandlerInExtensionReceiver_PreservesAliasAndEvaluationOrder() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public int Count; }
[InterpolatedStringHandler]
public ref struct Handler {
    public readonly int Seen;
    public Handler(int literalLength, int formattedCount, in Row<string> row) { Seen = row.Count; }
    public void AppendFormatted(int value) { }
}
public static class Extensions {
    public static string Touch(this in Row<string> row, [InterpolatedStringHandlerArgument("row")] Handler handler)
        => handler.Seen + ":" + row.Count;
}
public static class Demo {
    public static Row<string?> Storage;
    static int IndexCalls;
    static int Change() { Storage.Count++; return 0; }
    static ref Row<string?> Read() { IndexCalls++; return ref Storage; }
    public static string Run() {
        Storage.Count = 3;
        return Read().Touch($"{Change()}") + ":" + IndexCalls;
    }
}
`, strictIl: true, expectedOutput: "3:4:1")
    }

    // Issue #6750: the generic handler's type argument uses the extension call's projection.
    // The handler constructor takes the row by value; `in` there hits gsc defect #6785.
    @Theory
    @InlineData("F.Touch2<string>($\"x{1}\")")
    @InlineData("F.Touch2($\"x{1}\")")
    func GenericHandlerInExtensionReceiver_UsesTheCallProjection(call string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct Handler2<T> {
    public readonly bool Missing;
    public Handler2(int literalLength, int formattedCount, Row<T> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<U>(U value) { }
}
public static class Ext {
    public static string Touch2<T>(this Row<T> row, [InterpolatedStringHandlerArgument("row")] Handler2<T> handler)
        => handler.Missing.ToString();
}
public static class Demo {
    static Row<string?> F;
    public static string Run() => ` + call + `;
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("Handler2[string?](", printed)
    }

    // Issue #6750: method type parameters nested inside the handler's type arguments
    // (`Handler3<List<T>>`) take the call's projection too.
    @Theory
    @InlineData("F.Touch3<string>($\"x{1}\")")
    @InlineData("F.Touch3($\"x{1}\")")
    func NestedGenericHandlerInExtensionReceiver_UsesTheCallProjection(call string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Collections.Generic;
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct Handler3<TList> {
    public readonly bool Missing;
    public Handler3(int literalLength, int formattedCount, object row) { Missing = row is Row<string?> r && r.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<U>(U value) { }
}
public static class Ext {
    public static string Touch3<T>(this Row<T> row, [InterpolatedStringHandlerArgument("row")] Handler3<List<T>> handler)
        => handler.Missing.ToString();
}
public static class Demo {
    static Row<string?> F;
    public static string Run() => ` + call + `;
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("Handler3[List[string?]](", printed)
    }

    // Issue #6750: an annotated `T?` slot keeps its `?` when the call's explicit type
    // argument is substituted into the hoisted handler-argument temp. Regression guard: main
    // already passes; this pins a defect an earlier revision of this change introduced.
    @Fact
    func AnnotatedTypeParameterSlot_KeepsTheAnnotationUnderAnExplicitTypeArgument() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct Handler2<T> where T : class {
    public readonly bool Missing;
    public Handler2(int literalLength, int formattedCount, Row<T?> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<U>(U value) { }
}
public static class Ext {
    public static string Touch5<T>(Row<T?> row, [InterpolatedStringHandlerArgument("row")] Handler2<T> handler) where T : class
        => handler.Missing.ToString();
}
public static class Demo {
    static Row<string?> F;
    public static string Run() => Ext.Touch5<string>(F, $"x{1}");
}
`, strictIl: true, expectedOutput: "True")
        Assert.DoesNotContain("Row[string] = ", printed)
    }

    // Issue #6750: the substituted `T?` slot is annotated only where the declaration
    // mapping could annotate the type argument; a type parameter of unknown kind stays bare.
    @Theory
    @InlineData(
        "static string RunU<U>(Row<U> r) => Ext.Touch6<U>(r, $\"x{1}\"); public static string Run() => RunU<string>(default);",
        "True",
        "Row[U] = ",
        "Row[U?] = "
    )
    @InlineData(
        "static string RunU<U>(Row<U> r) where U : notnull => Ext.Touch6<U>(r, $\"x{1}\"); public static string Run() => RunU<string>(new Row<string> { Value = \"a\" });",
        "False",
        "Row[U] = ",
        "Row[U?] = "
    )
    @InlineData(
        "static string RunU<U>(Row<U?> r) where U : class => Ext.Touch5<U>(r, $\"x{1}\"); public static string Run() => RunU<string>(default);",
        "True",
        "Row[U?] = ",
        "Row[U] = "
    )
    @InlineData(
        "public static string Run() => Ext.Touch6<int>(new Row<int>(), $\"x{1}\");",
        "False",
        "Row[int32] = ",
        "Row[int32?] = "
    )
    @InlineData(
        "static Row<string?> F; public static string Run() => Ext.Touch5<string>(F, $\"x{1}\");",
        "True",
        "Row[string?] = ",
        "Row[string] = "
    )
    @InlineData(
        "public static string Run() => Ext.Touch6<int?>(new Row<int?>(), $\"x{1}\");",
        "True",
        "Row[int32?] = ",
        "Row[int32??] = "
    )
    @InlineData(
        "public static string Run() => Ext.Touch6<string>(new Row<string>(), $\"x{1}\");",
        "True",
        "Row[string] = ",
        "Row[string?] = "
    )
    @InlineData(
        "static string RunU<U>(Row<U> r) where U : class => Ext.Touch6<U>(r, $\"x{1}\"); public static string Run() => RunU<string>(new Row<string> { Value = \"a\" });",
        "False",
        "Row[U] = ",
        "Row[U?] = "
    )
    @InlineData(
        "static class Holder<C> where C : class { public static string Go(Row<C> r) => Ext.Touch6<C>(r, $\"x{1}\"); } public static string Run() => Holder<string>.Go(new Row<string>());",
        "True",
        "Row[C] = ",
        "Row[C?] = "
    )
    @InlineData(
        "public static string Run() => Ext.Touch6(new Row<string>(), $\"x{1}\");",
        "True",
        "Row[string] = ",
        "Row[string?] = "
    )
    @InlineData(
        "public static string Run() => new Row<string>().ETouch6($\"x{1}\");",
        "True",
        "Row[string] = ",
        "Row[string?] = "
    )
    func AnnotatedTypeParameterSlot_FollowsTheDeclarationAnnotationRule(
        demo string,
        expected string,
        emitted string,
        notEmitted string
    ) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct Handler6<T> {
    public readonly bool Missing;
    public Handler6(int literalLength, int formattedCount, Row<T?> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
[InterpolatedStringHandler]
public ref struct Handler5<T> where T : class {
    public readonly bool Missing;
    public Handler5(int literalLength, int formattedCount, Row<T?> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public static class Ext {
    public static string Touch5<T>(Row<T?> row, [InterpolatedStringHandlerArgument("row")] Handler5<T> handler) where T : class
        => handler.Missing.ToString();
    public static string Touch6<T>(Row<T?> row, [InterpolatedStringHandlerArgument("row")] Handler6<T> handler)
        => handler.Missing.ToString();
    public static string ETouch6<T>(this Row<T?> row, [InterpolatedStringHandlerArgument("row")] Handler6<T> handler)
        => handler.Missing.ToString();
}
public static class Demo {
    ` + demo + `
}
`, strictIl: true, expectedOutput: expected)
        Assert.Contains(emitted, printed)
        Assert.DoesNotContain(notEmitted, printed)
    }

    // Issue #6750: a `T?` nested inside an array, a tuple or a generic argument follows the
    // same projection as a top-level one, so the hoisted temp and the argument agree.
    @Theory
    @InlineData("Ext.TouchA(new[] { new Row<string>() }, $\"x{1}\")")
    @InlineData("Ext.TouchT((new Row<string>(), \"a\"), $\"x{1}\")")
    @InlineData("Ext.TouchL(new List<Row<string>> { new Row<string>() }, $\"x{1}\")")
    @InlineData("Ext.TouchCA(new[] { new Row<string>() }, $\"x{1}\")")
    @InlineData("Ext.TouchCT((new Row<string>(), \"a\"), $\"x{1}\")")
    @InlineData("Ext.TouchCL(new List<Row<string>> { new Row<string>() }, $\"x{1}\")")
    // Issue #6860: an argument already annotated at an unconstrained `T?` slot binds `T` to
    // `string?` in G#, at every depth, so the temp and the handler keep that annotation.
    @InlineData("Ext.TouchA(new[] { new Row<string?>() }, $\"x{1}\")")
    @InlineData("Ext.TouchT((new Row<string?>(), \"a\"), $\"x{1}\")")
    @InlineData("Ext.TouchL(new List<Row<string?>> { new Row<string?>() }, $\"x{1}\")")
    @InlineData("Ext.TouchR(F1, $\"x{1}\")")
    func NestedAnnotatedTypeParameterSlot_FollowsTheProjectionAtEveryDepth(call string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Collections.Generic;
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct HN<T> {
    public readonly bool Missing;
    public HN(int literalLength, int formattedCount, Row<T?>[] rows) { Missing = rows[0].Value == null; }
    public HN(int literalLength, int formattedCount, (Row<T?>, T?) pair) { Missing = pair.Item1.Value == null; }
    public HN(int literalLength, int formattedCount, List<Row<T?>> rows) { Missing = rows[0].Value == null; }
    public HN(int literalLength, int formattedCount, Row<T?> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
[InterpolatedStringHandler]
public ref struct HC<T> where T : class {
    public readonly bool Missing;
    public HC(int literalLength, int formattedCount, Row<T?>[] rows) { Missing = rows[0].Value == null; }
    public HC(int literalLength, int formattedCount, (Row<T?>, T?) pair) { Missing = pair.Item1.Value == null; }
    public HC(int literalLength, int formattedCount, List<Row<T?>> rows) { Missing = rows[0].Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public static class Ext {
    public static string TouchA<T>(Row<T?>[] rows, [InterpolatedStringHandlerArgument("rows")] HN<T> h) => h.Missing.ToString();
    public static string TouchT<T>((Row<T?>, T?) pair, [InterpolatedStringHandlerArgument("pair")] HN<T> h) => h.Missing.ToString();
    public static string TouchL<T>(List<Row<T?>> rows, [InterpolatedStringHandlerArgument("rows")] HN<T> h) => h.Missing.ToString();
    public static string TouchR<T>(Row<T?> row, [InterpolatedStringHandlerArgument("row")] HN<T> h) => h.Missing.ToString();
    public static string TouchCA<T>(Row<T?>[] rows, [InterpolatedStringHandlerArgument("rows")] HC<T> h) where T : class => h.Missing.ToString();
    public static string TouchCT<T>((Row<T?>, T?) pair, [InterpolatedStringHandlerArgument("pair")] HC<T> h) where T : class => h.Missing.ToString();
    public static string TouchCL<T>(List<Row<T?>> rows, [InterpolatedStringHandlerArgument("rows")] HC<T> h) where T : class => h.Missing.ToString();
}
public static class Demo {
    static Row<string?> F1;
    public static string Run() => ` + call + `;
}
`, strictIl: true, expectedOutput: "True")
    }

    // Issue #6750: the hoisted handler-argument temp and the handler take their structure from
    // the call-site parameter type, so the containing type's type arguments are substituted too.
    // Regression guard: main already passes; this pins a defect an earlier revision introduced.
    @Theory
    @InlineData("Box<string>.Touch<int>(new Row<string>(), 1, $\"x{1}\")")
    @InlineData("new Inst<string>().Touch<int>(new Row<string>(), 1, $\"x{1}\")")
    func ContainingTypeArguments_AreSubstitutedIntoTheHandlerArgumentTemp(call string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public T Value; }
[InterpolatedStringHandler]
public ref struct HandlerG<C, T> {
    public readonly bool Missing;
    public HandlerG(int literalLength, int formattedCount, Row<C> row) { Missing = row.Value == null; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted<V>(V value) { }
}
public static class Box<C> {
    public static string Touch<T>(Row<C> row, T t, [InterpolatedStringHandlerArgument("row")] HandlerG<C, T> h)
        => h.Missing.ToString();
}
public sealed class Inst<C> {
    public string Touch<T>(Row<C> row, T t, [InterpolatedStringHandlerArgument("row")] HandlerG<C, T> h)
        => h.Missing.ToString();
}
public static class Demo {
    public static string Run() => ` + call + `;
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("Row[string] = ", printed)
        Assert.DoesNotContain("Row[C]", printed.Substring(printed.IndexOf("class Demo")))
        Assert.Contains("HandlerG[string, int32](", printed)
    }

    /// Issue #6689: a conditional receiver is bridged inside the null guard before the handler
    /// that takes it as an `in Row<string>` constructor argument is constructed.
    @Theory
    @InlineData(
        "string first = row?.Touch($\"{Change()}\") ?? \"none\"; row = null; string second = row?.Touch($\"{Change()}\") ?? \"none\"; return first + \":\" + second + \":\" + Count;",
        "3:3:none:1"
    )
    @InlineData(
        "row?.Touch($\"{Change()}\"); row?.Touch($\"{1}\"); row = null; row?.Touch($\"{Change()}\"); return Last + \":\" + Count;",
        "3:3:1"
    )
    @InlineData(
        "Field = row; string a = Field?.Touch($\"{Change()}\") ?? \"none\"; string b = Make()?.Touch($\"{Change()}\") ?? \"none\"; return a + \":\" + b + \":\" + Count;",
        "3:3:5:5:3"
    )
    func ConditionalHandlerInExtensionReceiver_BridgesBeforeHandlerConstruction(body string, expected string) {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> { public int Count; public T Value; }
[InterpolatedStringHandler]
public ref struct Handler {
    public readonly int Seen;
    public Handler(int literalLength, int formattedCount, in Row<string> row) { Seen = row.Count; }
    public void AppendFormatted(int value) { }
}
public static class Extensions {
    public static string Touch(this in Row<string> row, [InterpolatedStringHandlerArgument("row")] Handler handler)
        => Demo.Last = handler.Seen + ":" + row.Count;
}
public static class Demo {
    public static Row<string?>? Field;
    static Row<string?>? Make() { Count++; return new Row<string?> { Count = 5 }; }
    public static string Last = "";
    static int Count;
    static int Change() { Count++; return 0; }
    public static string Run() {
        Row<string?>? row = new Row<string?> { Count = 3 };
        BODY
    }
}
`.Replace("BODY", body), strictIl: true, expectedOutput: expected)
    }

    /// Issue #6689: when the handler constructor's `in Row<string?>` differs from the call's
    /// `in Row<string>`, the handler still receives the same captured storage by reference; `Row<T>`
    /// has private generic state, so no value projection exists.
    @Fact
    func ConditionalHandlerInExtensionReceiver_ConstructorAnnotationsDiffer_KeepsTheReference() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System.Runtime.CompilerServices;
public struct Row<T> {
    private T state;
    public int Count;
    public Row(int count, T value) { Count = count; state = value; }
    public T State => state;
}
[InterpolatedStringHandler]
public ref struct Handler {
    public readonly int Seen;
    public Handler(int literalLength, int formattedCount, in Row<string?> row) { Seen = row.Count; }
    public void AppendFormatted(int value) { }
}
public static class Extensions {
    public static string Touch(this in Row<string> row, [InterpolatedStringHandlerArgument("row")] Handler handler)
        => handler.Seen + ":" + row.Count;
}
public static class Demo {
    public static string Run() {
        Row<string?>? row = new Row<string?>(3, "s");
        string first = row?.Touch($"{1}") ?? "none";
        row = null;
        return first + ":" + (row?.Touch($"{1}") ?? "none");
    }
}
`, strictIl: true, expectedOutput: "3:3:none")
    }

    /// Issue #6689: at top level, the receiver bridge's readonly alias and the ref-struct handler
    /// share the wrapper lambda, so the alias is not a top-level ref local (GS0258).
    @Fact
    func TopLevelConditionalHandlerInExtensionReceiver_BridgesInsideTheWrapper() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System.Runtime.CompilerServices;
Row<string?>? row = new Row<string?> { Count = 3 };
var result = row?.Touch($"{1}");
row = null;
var missing = row?.Touch($"{1}");
System.Console.Write(result + ":" + (missing ?? "none"));
public struct Row<T> { public int Count; public T Value; }
[InterpolatedStringHandler]
public ref struct Handler {
    public readonly int Seen;
    public Handler(int literalLength, int formattedCount, in Row<string> row) { Seen = row.Count; }
    public void AppendFormatted(int value) { }
}
public static class Extensions {
    public static string Touch(this in Row<string> row, [InterpolatedStringHandlerArgument("row")] Handler handler)
        => handler.Seen + ":" + row.Count;
}
`, verifyIL: true, expectedOutput: "3:3:none")
    }

    @Fact
    func NullComparedObjectReceiver_RendersNullableReceiver() {
        let printed = TranslateUnit(`
namespace Demo
{
    public static class Ext
    {
        public static bool IsNull(this object o) => o == null;
    }
}`)
        Assert.Contains("func (o object?) IsNull()", printed)
    }

    @Fact
    func NullComparedGenericSequenceReceiver_RendersNullableReceiver() {
        let printed = TranslateUnit(`
namespace Demo
{
    using System.Collections.Generic;
    using System.Linq;

    public static class Ext
    {
        public static bool IsNullOrEmpty<T>(this IEnumerable<T> e) => e == null || !e.Any();
    }
}`)
        Assert.Contains("func (e IEnumerable[T]?) IsNullOrEmpty[T]()", printed)
    }

    @Fact
    func NullComparedArrayReceiver_RendersNullableReceiver() {
        let printed = TranslateUnit(`
namespace Demo
{
    public static class Ext
    {
        public static bool StartsBad(this byte[] bytes) => bytes == null || bytes.Length < 8;
    }
}`)
        Assert.Contains("func (bytes []?uint8) StartsBad()", printed)
    }

    @Fact
    func NonNullCheckedReceiver_KeepsNonNullableReceiver() {
        // Precision guard: a receiver that is never null-compared nor null-assigned
        // must NOT be promoted — its type clause stays non-nullable.
        let printed = TranslateUnit(`
namespace Demo
{
    public static class Ext
    {
        public static int Twice(this int n) => n + n;
        public static int Len(this string s) => s.Length;
    }
}`)
        Assert.Contains("func (s string) Len()", printed)
        Assert.DoesNotContain("string?", printed)
    }

    shared {
        private func TranslateUnit(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            let printed = GSharpPrinter.Print(unit)
            let result RoundTripResult? = TranslationTestValidation.AssertBinds(printed)
            Assert.True(
                result!!.Success,
                "Translated G# must round-trip. Errors:\n" + string.Join("\n", result!!.Errors) + `

Printed:
` + printed
            )
            return printed
        }
    }
}
