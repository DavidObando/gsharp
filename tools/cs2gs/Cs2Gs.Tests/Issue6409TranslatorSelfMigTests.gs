// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6409: regression tests for Cs2Gs.Translator and Cs2Gs.Pipeline
/// self-migration compile failures under strict inner nullability (#6265).
open class Issue6409TranslatorSelfMigTests {
    @Fact
    func InvariantContainerTupleContracts_BidirectionalListAndReadOnlyView_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;

public static class P
{
    static void AddEdge(string target, string source, List<(string Target, string Source)> edges)
    {
        if (target == null)
        {
            edges.Add((target, source));
            return;
        }
        edges.Add((target, source));
    }

    static string Summarize(IReadOnlyList<(string Target, string Source)> edges)
    {
        var count = 0;
        foreach (var edge in edges)
        {
            if (edge.Target == null)
            {
                count++;
            }
        }
        return $"{edges.Count}:{count}";
    }

    public static void Main()
    {
        var edges = new List<(string Target, string Source)>();
        AddEdge(null, "a", edges);
        AddEdge("b", "c", edges);
        Console.Write(Summarize(edges));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "List[(Target string?, Source string)]",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "IReadOnlyList[(Target string?, Source string)]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ConstructedDictionaryComparerTupleContract_PromotesInterfaceAndMembers_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

internal sealed class PairComparer : IEqualityComparer<(string Key, object Scope)>
{
    public static readonly PairComparer Instance = new PairComparer();

    public bool Equals((string Key, object Scope) x, (string Key, object Scope) y) =>
        string.Equals(x.Key, y.Key, StringComparison.Ordinal) &&
        ReferenceEquals(x.Scope, y.Scope);

    public int GetHashCode((string Key, object Scope) obj) =>
        HashCode.Combine(
            obj.Key != null ? StringComparer.Ordinal.GetHashCode(obj.Key) : 0,
            RuntimeHelpers.GetHashCode(obj.Scope));
}

public static class P
{
    private static readonly Dictionary<(string Key, object Scope), bool> Cache =
        new Dictionary<(string, object), bool>(PairComparer.Instance);

    static bool Lookup(string key, object scope)
    {
        if (scope == null)
        {
            return false;
        }
        var pair = (key, scope);
        if (Cache.TryGetValue(pair, out bool cached))
        {
            return cached;
        }
        Cache[pair] = key != null;
        return Cache[pair];
    }

    public static void Main()
    {
        var s = new object();
        Console.Write($"{Lookup("x", s)}|{Lookup(null, s)}|{Lookup("x", null)}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "class PairComparer : IEqualityComparer[(Key string?, Scope object?)]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func NullCheckedCovariantSequenceParameter_PromotesDirectAnyCheckAndSkipsDefensiveFilters() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public sealed class TupleRef
{
    public TupleRef(IReadOnlyList<string> elementNames = null)
    {
        ElementNames = elementNames != null && elementNames.Any(n => n != null) ? elementNames : null;
    }

    public IReadOnlyList<string> ElementNames { get; }
}

public static class P
{
    static int CountFiltered(IReadOnlyList<string> items)
    {
        var nonNull = new List<string>();
        nonNull.AddRange(items.Where(c => c != null));
        return nonNull.Count;
    }

    static bool HasLongItem(IReadOnlyList<string> items) =>
        items.Any(c => c != null && c.Length > 2);

    public static void Main()
    {
        var names = new[] { "a", null, "xyz" }
            .Select(s => s == null ? null : s)
            .ToList();
        var tr = new TupleRef(names);
        var plain = new List<string> { "ab", "cde" };
        Console.Write($"{tr.ElementNames?.Count ?? 0}|{CountFiltered(plain)}|{HasLongItem(plain)}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "elementNames IReadOnlyList[string?]?",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "CountFiltered(items IReadOnlyList[string])",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "HasLongItem(items IReadOnlyList[string])",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func WidenedLocalArrayToSameCompilationArrayParameter_PropagatesAndAlignsSiblings() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;

internal sealed class Slots
{
    public Slots(bool isTuple, string[] names)
    {
        IsTuple = isTuple;
        Names = names;
    }

    public bool IsTuple { get; }
    public string[] Names { get; }
}

public static class P
{
    sealed class Item { public string Name; public Item(string name) { Name = name; } }

    static Slots Build(bool tuple, Item[] items)
    {
        if (tuple)
        {
            var tupleNames = new string[items.Length];
            for (int i = 0; i < items.Length; i++)
            {
                tupleNames[i] = "Item" + (i + 1);
            }
            return new Slots(true, tupleNames);
        }

        var names = new string[items.Length];
        for (int i = 0; i < items.Length; i++)
        {
            Item member = items[i];
            names[i] = member?.Name;
        }
        return new Slots(false, names);
    }

    public static void Main()
    {
        var a = Build(true, new[] { new Item("x"), new Item("y") });
        var b = Build(false, new[] { new Item("x"), null });
        Console.Write($"{a.Names[0]},{a.Names[1]}|{b.Names[0]},{b.Names[1] ?? "nil"}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "init(isTuple bool, names []string?)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ObliviousGenericSelectors_MethodGroupTupleAndAnnotatedBlockLambda_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Linq;

public sealed class Node
{
    public string Label;
    public Node(string label) { Label = label; }
}

public static class P
{
    static string MaybeName(string raw)
    {
        if (raw == null)
        {
            return null;
        }
        return raw.ToUpperInvariant();
    }

    [return: NotNullIfNotNull(nameof(node))]
    static Node Wrap(Node node, bool flag) => node == null ? null : new Node(flag ? node.Label + "!" : node.Label);

    static Node MaybeMake(string text) => text == null ? null : new Node(text);

    static List<Node> ViaMethodGroup(string[] inputs) =>
        inputs.Select(MaybeMake).ToList();

    static List<(string Name, int Length)> ViaTupleLambda(string[] inputs) =>
        inputs.Select(s => (MaybeName(s), s.Length)).ToList();

    static List<Node> ViaBlockConditional(string[] inputs) =>
        inputs.Select((s, i) =>
        {
            Node normalized = MaybeMake(s);
            return i % 2 == 0 ? Wrap(normalized, true) : normalized;
        }).ToList();

#nullable enable annotations
    static List<string>? ViaAnnotatedSectionLambda(string[]? inputs)
    {
        var names = inputs?.Select(s => MaybeName(s)).ToList();
        return names;
    }
#nullable disable

    public static void Main()
    {
        var xs = new[] { "a", "bb" };
        var g = ViaMethodGroup(xs);
        var t = ViaTupleLambda(xs);
        var b = ViaBlockConditional(xs);
        var a = ViaAnnotatedSectionLambda(xs);
        Console.Write($"{g[0].Label},{g[1].Label}|{t[0].Name}:{t[1].Length}|{b[0].Label},{b[1].Label}|{a?[0]},{a?[1]}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ObliviousSequenceNarrowing_ParamsArraySlotsToListNullExcludingWhereAndArrayEmptyTupleView_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeText(string s) => s == null ? null : s;

    static List<string> FromParams(params string[] arguments) =>
        new List<string>(arguments);

    static List<string> FromWidenedSlots(string[] inputs)
    {
        var slots = new string[inputs.Length];
        for (int i = 0; i < inputs.Length; i++)
        {
            slots[i] = MaybeText(inputs[i]);
        }
        return slots.ToList();
    }

    static object MaybeObject(object x) => x == null ? null : x;

    static List<object> FromNullExcludingWhere(object[] raw)
    {
        var result = new List<object>();
        result.AddRange(
            raw.Select(MaybeObject)
               .Where(item => item is string or int));
        return result;
    }

    static HashSet<string> FromNonEmptyWhere(string[] raw)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        set.UnionWith(
            raw.Select(x => x?.Trim())
               .Where(id => !string.IsNullOrEmpty(id)));
        return set;
    }

    static IReadOnlyList<(string Path, byte[] Original)> Prepare(bool empty)
    {
        IReadOnlyList<(string Path, byte[] Original)> items = Array.Empty<(string Path, byte[] Original)>();
        if (!empty)
        {
            items = new List<(string Path, byte[] Original)> { ("p", null) };
        }
        return items;
    }

    public static void Main()
    {
        var p = FromParams(MaybeText("x"), MaybeText("y"));
        var s = FromWidenedSlots(new[] { "m", "n" });
        var w = FromNullExcludingWhere(new object[] { "k", null, 3, new object() });
        var h = FromNonEmptyWhere(new[] { " a ", null, "", "b" });
        var e0 = Prepare(true);
        var e1 = Prepare(false);
        Console.Write($"{p.Count}:{p[0]}|{s.Count}:{s[1]}|{w.Count}|{h.Count}|{e0.Count}:{e1.Count}:{(e1[0].Original == null ? "nil" : "set")}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Unsafe.As[[]string](arguments)",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "Enumerable.Select(slots",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        ".OfType[object]()",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        ".OfType[string]()",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "Array.Empty[(Path string, Original []?uint8)]()",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound1_MultiInterfaceComparer_PromotesOnlyMatchingConstructedInterface() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;

internal sealed class MultiComparer :
    IEqualityComparer<(string A, string B)>,
    IEqualityComparer<(string Key, object Scope)>
{
    public static readonly MultiComparer Instance = new MultiComparer();

    public bool Equals((string A, string B) x, (string A, string B) y) =>
        x.A == y.A && x.B == y.B;

    public int GetHashCode((string A, string B) obj) =>
        HashCode.Combine(obj.A, obj.B);

    public bool Equals((string Key, object Scope) x, (string Key, object Scope) y) =>
        string.Equals(x.Key, y.Key, StringComparison.Ordinal) &&
        ReferenceEquals(x.Scope, y.Scope);

    public int GetHashCode((string Key, object Scope) obj) =>
        HashCode.Combine(
            obj.Key != null ? StringComparer.Ordinal.GetHashCode(obj.Key) : 0,
            RuntimeHelpers.GetHashCode(obj.Scope));
}

public static class P
{
    private static readonly Dictionary<(string Key, object Scope), bool> Cache =
        new Dictionary<(string, object), bool>(MultiComparer.Instance);

    static bool Lookup(string key, object scope)
    {
        if (scope == null)
        {
            return false;
        }
        var pair = (key, scope);
        Cache[pair] = key != null;
        return Cache[pair];
    }

    public static void Main()
    {
        var s = new object();
        Console.Write($"{Lookup("x", s)}|{Lookup(null, s)}|{MultiComparer.Instance.Equals(("a", "b"), ("a", "b"))}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "IEqualityComparer[(A string, B string)]",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "IEqualityComparer[(Key string?, Scope object?)]",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound1_UserEnumerableCollisionAndPromotedAddRangeReceiver_PreserveRuntimeAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public sealed class Enumerable
{
    public static int Tag => 42;
}

public static class P
{
    static string Maybe(string s) => s == null ? null : s;

    static List<string> CopyNonNull(params string[] arguments) =>
        new List<string>(arguments);

    static int PreserveNullInPromotedList(params string[] arguments)
    {
        var result = new List<string> { null };
        result.AddRange(arguments);
        return result.Count(x => x == null);
    }

    public static void Main()
    {
        var copied = CopyNonNull(Maybe("a"), Maybe("b"));
        var nullCount = PreserveNullInPromotedList(Maybe("x"), Maybe(null));
        Console.Write($"{Enumerable.Tag}|{copied.Count}:{copied[0]}|{nullCount}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Unsafe.As[[]string](arguments)",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.Contains(
                        "result.AddRange(arguments)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound1_NegativeControls_ReassignedPredicateCustomOperatorConstNullAndNonEnumerableTarget_DoNotRewrite() {
        let source = `
using System;
using System.Collections.Generic;
using System.Linq;

public sealed class Weird
{
    public static bool operator ==(Weird a, Weird b) => false;
    public static bool operator !=(Weird a, Weird b) => true;
    public override bool Equals(object obj) => false;
    public override int GetHashCode() => 0;
}

public static class P
{
    const string Nil = null;

    static string MaybeStr(string s) => s == null ? null : s;
    static Weird MaybeWeird(Weird w) => w == null ? null : w;

    static void TakeReadOnlyList(IReadOnlyList<string> items) { }

    public static void ReassignedPredicate(string[] raw)
    {
        var dst = new List<string>();
        dst.AddRange(raw.Select(MaybeStr).Where(item => (item = "fallback") != null && item != null));
    }

    public static void CustomInequality(Weird[] raw)
    {
        var dst = new List<Weird>();
        dst.AddRange(raw.Select(MaybeWeird).Where(item => item != null));
    }

    public static void ConstNullPattern(string[] raw)
    {
        var dst = new List<string>();
        dst.AddRange(raw.Select(MaybeStr).Where(item => item is Nil));
    }

    public static void NonEnumerableTarget(params string[] arguments)
    {
        TakeReadOnlyList(arguments);
    }

    public static void Caller()
    {
        NonEnumerableTarget(MaybeStr("a"));
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Source.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let printed = GSharpPrinter.Print(unit)
        Assert.DoesNotContain(".OfType[", printed, StringComparison.Ordinal)
        Assert.DoesNotContain(".Select(arguments", printed, StringComparison.Ordinal)
    }

    @Fact
    func ReviewRound2_ExplicitNullableMethodGroupSelect_PreservesNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

#nullable enable annotations
    static bool FirstIsNull(string[] inputs) =>
        inputs.Select<string, string?>(Maybe).First() == null;
#nullable disable

    public static void Main()
    {
        Console.Write(FirstIsNull(new[] { "nil", "a" }));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound2_NullObservingAnyAndIsNullOrEmptyWhere_PreserveNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

    static bool HasNullEquals(string[] inputs) =>
        inputs.Select(Maybe).Any(x => x == null);

    static bool HasNullRefEquals(string[] inputs) =>
        inputs.Select(Maybe).Any(x => ReferenceEquals(x, null));

    static List<string> FilterNonEmpty(string[] inputs) =>
        inputs.Select(Maybe).Where(s => !string.IsNullOrEmpty(s)).ToList();

    public static void Main()
    {
        var xs = new[] { "nil", "a", "", "b" };
        var filtered = FilterNonEmpty(xs);
        Console.Write($"{HasNullEquals(xs)}|{HasNullRefEquals(xs)}|{filtered.Count}:{filtered[0]},{filtered[1]}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound2_AnnotatedNullableArrayReturn_PreservesMethodGroupNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

#nullable enable annotations
    static string?[] Copy(string[] inputs) =>
        inputs.Select(Maybe).ToArray();
#nullable disable

    public static void Main()
    {
        var copied = Copy(new[] { "nil", "a" });
        Console.Write($"{copied.Length}:{(copied[0] == null ? "nil" : copied[0])},{copied[1]}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound2_UnconstrainedWidenedArrayToListCountNull_PreservesNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

    static int CountNullSlots(string[] inputs)
    {
        var slots = new string[inputs.Length];
        for (int i = 0; i < inputs.Length; i++)
        {
            slots[i] = Maybe(inputs[i]);
        }
        return slots.ToList().Count(x => x is null);
    }

    public static void Main()
    {
        Console.Write(CountNullSlots(new[] { "nil", "x", "nil" }));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Enumerable.Select(slots",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound3_ArrayOfSwappedGenericInterface_ProjectsNestedSinkPositionThroughHierarchy() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;

public interface IPair<T1, T2>
{
    T1 First { get; set; }
    T2 Second { get; set; }
}

public sealed class Swap<A, B> : IPair<B, A>
{
    public B First { get; set; }
    public A Second { get; set; }

    public Swap(A second, B first)
    {
        Second = second;
        First = first;
    }
}

public static class P
{
    public static void Main()
    {
        IReadOnlyList<IPair<string?, string>> empty = Array.Empty<Swap<string, string>>();
        Console.Write(empty.Count);
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Array.Empty[Swap[string, string?]]()",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Enable)
    }

    @Fact
    func ReviewRound3_MethodGroupSelectToListCountNull_PreservesNullsAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

    static int CountNulls(string[] inputs) =>
        inputs.Select(Maybe).ToList().Count(x => x is null);

    public static void Main()
    {
        Console.Write(CountNulls(new[] { "nil", "a", "nil" }));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound3_AnnotatedNullableBaseScalarReturn_PreservesMethodGroupNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

#nullable enable annotations
    static object? Read(string[] xs) => xs.Select(Maybe).First();
#nullable disable

    public static void Main()
    {
        Console.Write(Read(new[] { "nil", "a" }) == null ? "nil" : "set");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound3_WhereIsNotDefaultInt_DoesNotMisclassifyAsNullExcluding() {
        let source = `
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static object MaybeObj(object x) => x == null ? null : x;

    public static void Copy(object[] raw)
    {
        var dst = new List<object>();
        dst.AddRange(raw.Select(MaybeObj).Where(x => x is not default(int)));
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Source.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let printed = GSharpPrinter.Print(unit)
        Assert.DoesNotContain(".OfType[", printed, StringComparison.Ordinal)
    }

    @Fact
    func ReviewRound4_NestedSequenceOfSwappedGenericInterface_ProjectsThroughMatchingOuterWrapper() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Collections.Generic;

public interface IPair<T1, T2>
{
    T1 First { get; set; }
    T2 Second { get; set; }
}

public sealed class Swap<A, B> : IPair<B, A>
{
    public B First { get; set; }
    public A Second { get; set; }

    public Swap(A second, B first)
    {
        Second = second;
        First = first;
    }
}

public static class P
{
    public static void Main()
    {
        IReadOnlyList<IReadOnlyList<IPair<string?, string>>> empty =
            Array.Empty<IReadOnlyList<Swap<string, string>>>();
        Console.Write(empty.Count);
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Array.Empty[IReadOnlyList[Swap[string, string?]]]()",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Enable)
    }

    @Fact
    func ReviewRound4_MethodGroupSelectFollowedByNullReplacingSelect_PreservesNullForSecondProjection() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

    static List<string> ReplaceNulls(string[] xs) =>
        xs.Select(Maybe).Select(s => s ?? "fallback").ToList();

    public static void Main()
    {
        var items = ReplaceNulls(new[] { "nil", "ok" });
        Console.Write($"{items[0]}|{items[1]}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound4_MethodGroupSelectStoredAsObject_PreservesNullElements() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "nil" ? null : s;

    static object Keep(string[] xs) => xs.Select(Maybe);

    public static void Main()
    {
        var seq = (IEnumerable<string>)Keep(new[] { "nil", "ok" });
        var list = seq.ToList();
        Console.Write($"{(list[0] == null ? "nil" : list[0])}|{list[1]}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Maybe(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound4_NullableWidenedArrayLocalToAnnotatedEnumerable_ForgivesOuterArrayReference() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
#nullable enable annotations
    static int Consume(IEnumerable<object> items) => items.Count();
#nullable disable

    static int Forward(bool clear, bool writeNull)
    {
        object[] slots = new object[1];
        slots[0] = "ok";
        if (writeNull)
        {
            slots[0] = null;
        }
        if (clear)
        {
            slots = null;
        }
        return Consume(slots);
    }

    public static void Main()
    {
        Console.Write(Forward(false, false));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "Unsafe.As[[]object](slots!!)",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound5_UserDefinedCollectionWithImplicitArrayConversion_PreservesNonNullArrayContract() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections;
using System.Collections.Generic;

#nullable enable
public sealed class Bag<T> : IEnumerable<T>
{
    public int Count { get; }
    public Bag(int count) => Count = count;
    public IEnumerator<T> GetEnumerator() => ((IEnumerable<T>)Array.Empty<T>()).GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => Array.Empty<T>().GetEnumerator();
    public static implicit operator Bag<T>(string[] items) => new Bag<T>(items.Length);
}

public static class P
{
    public static void Main()
    {
        Bag<string?> b = Array.Empty<string>();
        Console.Write(b.Count);
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Array.Empty[string?]()",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Enable)
    }

    @Fact
    func ReviewRound5_ChainedNullFilterAndPredicateFirst_PreserveNullFromPromotedSelector() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "drop" ? null : s;

#nullable enable annotations
    static List<string> Filtered(string[] xs) => xs.Select(Maybe).Reverse().Where(x => x != null).ToList();
    static string FirstNonNull(string[] xs) => xs.Select(Maybe).First(x => x != null);
#nullable disable

    public static void Main()
    {
        var input = new[] { "drop", "keep" };
        var list = Filtered(input);
        Console.Write($"{list.Count}:{FirstNonNull(input)}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ReviewRound5_MethodGroupSelectFirstWithCoalesceFallback_PreservesNullForFallback() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Linq;

public static class P
{
    static string Maybe(string s) => s == "drop" ? null : s;

#nullable enable annotations
    static string Read(string[] xs) => xs.Select(Maybe).First() ?? "fallback";
#nullable disable

    public static void Main()
    {
        Console.Write(Read(new[] { "drop" }));
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    shared {
        private func VerifyStrictIL(assembly string) {
            let arguments = List[string]{"tool", "run", "ilverify", assembly, "-s", "System.Private.CoreLib"}
            for reference in Directory.EnumerateFiles(
                Path.GetDirectoryName(typeof(object).Assembly.Location)!!,
                "*.dll"
            ) {
                arguments.Add("-r")
                arguments.Add(reference)
            }
            let result = ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }
    }
}
