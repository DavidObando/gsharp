// <copyright file="Issue6450ResolvePackageNullabilityTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import Xunit

/// Issue #6450: oblivious generic selector lambdas returning tuples whose
/// elements are null-filtered or null-observed downstream (such as
/// `CSharpToGSharpTranslator.ResolvePackage`) must not assert `!!` on the
/// filtered tuple element before the downstream LINQ predicate runs, and must
/// propagate the nullable tuple element type to downstream lambda parameters.
@Collection("IlVerifyPipeline")
open class Issue6450ResolvePackageNullabilityTests {
    @Fact
    func ResolvePackageShape_SelectTupleWithPromotedNullableElement_WhereConditionalAccessRecursivePattern_PreservesNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public sealed class NsInfo
{
    public bool IsGlobalNamespace { get; }
    public string FullName { get; }
    public NsInfo(bool isGlobal, string fullName)
    {
        IsGlobalNamespace = isGlobal;
        FullName = fullName;
    }
}

public sealed class SymInfo
{
    public NsInfo ContainingNamespace { get; }
    public SymInfo(NsInfo ns) { ContainingNamespace = ns; }
}

public sealed class DeclNode
{
    public SymInfo Declared { get; }
    public string Location { get; }
    public DeclNode(SymInfo declared, string location)
    {
        Declared = declared;
        Location = location;
    }
}

public static class P
{
    static SymInfo GetDeclaredSymbol(DeclNode node)
    {
        if (node.Declared == null)
        {
            return null;
        }
        return node.Declared;
    }

    static string GetNamespaceName(NsInfo ns) => ns.IsGlobalNamespace ? null : ns.FullName;

    static string ResolvePackage(IEnumerable<DeclNode> members)
    {
        List<(string Name, string Location)> namespaces = members
            .Select(member => (
                Symbol: GetDeclaredSymbol(member),
                Location: member.Location))
            .Where(item => item.Symbol?.ContainingNamespace is { IsGlobalNamespace: false })
            .Select(item => (
                GetNamespaceName(item.Symbol.ContainingNamespace)!,
                item.Location))
            .ToList();

        if (namespaces.Count == 0)
        {
            return null;
        }

        return namespaces[0].Name + "@" + namespaces[0].Location + ":" + namespaces.Count;
    }

    public static void Main()
    {
        var onlyTopLevel = new[]
        {
            new DeclNode(null, "L1"),
            new DeclNode(null, "L2"),
        };
        var mixed = new[]
        {
            new DeclNode(null, "L1"),
            new DeclNode(new SymInfo(new NsInfo(true, "")), "L2"),
            new DeclNode(new SymInfo(new NsInfo(false, "App.Core")), "L3"),
            new DeclNode(null, "L4"),
            new DeclNode(new SymInfo(new NsInfo(false, "App.Extra")), "L5"),
        };
        string a = ResolvePackage(onlyTopLevel) ?? "<global>";
        string b = ResolvePackage(mixed) ?? "<global>";
        Console.Write($"{a}|{b}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "GetDeclaredSymbol(member)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func TupleElementNullFilters_BinaryPatternHelperNestedChainedAndSelect_PreserveNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public sealed class Item
{
    public string Text { get; }
    public bool Active { get; }
    public Item(string text, bool active) { Text = text; Active = active; }
}

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();
    static Item MaybeItem(string raw) => raw == null ? null : new Item(raw, raw.Length > 1);

    static List<string> ViaBinaryNotNull(string[] inputs) =>
        inputs
            .Select(s => (Text: MaybeText(s), Len: s == null ? 0 : s.Length))
            .Where(x => x.Text != null)
            .Select(x => x.Text.ToUpperInvariant() + ":" + x.Len)
            .ToList();

    static List<string> ViaPositionalAndPattern(string[] inputs) =>
        inputs
            .Select(s => (MaybeText(s), s == null ? 0 : s.Length))
            .Where(x => x is (not null, _))
            .Select(x => x.Item1 + "#" + x.Item2)
            .ToList();

    static List<string> ViaPropertyPatternAndIsNullOrEmpty(string[] inputs) =>
        inputs
            .Select(s => (Name: MaybeText(s), Tag: 1))
            .Where(x => !string.IsNullOrEmpty(x.Name))
            .Select(x => x.Name)
            .ToList();

    static List<string> ViaNestedAndChainedReverse(string[] inputs) =>
        inputs
            .Select(s => (Inner: (Node: MaybeItem(s), Id: 7), Raw: s ?? ""))
            .Reverse()
            .Where(x => x.Inner.Node?.Active == true)
            .Select(x => x.Inner.Node.Text)
            .ToList();

    static List<string> ViaReferenceEqualsAndSelectFallback(string[] inputs)
    {
        bool anyNull = inputs
            .Select(s => (Name: MaybeText(s), Id: 1))
            .Any(x => object.ReferenceEquals(x.Name, null));
        List<string> mapped = inputs
            .Select(s => (Name: MaybeText(s), Id: 1))
            .Select(x => x.Name ?? "nil")
            .ToList();
        mapped.Add(anyNull ? "has-null" : "no-null");
        return mapped;
    }

    public static void Main()
    {
        var xs = new[] { null, "", "a", "hi", null, "ok" };
        Console.Write(
            string.Join(",", ViaBinaryNotNull(xs)) + "|" +
            string.Join(",", ViaPositionalAndPattern(xs)) + "|" +
            string.Join(",", ViaPropertyPatternAndIsNullOrEmpty(xs)) + "|" +
            string.Join(",", ViaNestedAndChainedReverse(xs)) + "|" +
            string.Join(",", ViaReferenceEqualsAndSelectFallback(xs)));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
                Assert.DoesNotContain(
                        "MaybeItem(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ScalarLambdaNullFilteredChain_SelectWhereSelectAndFallback_PreserveNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeName(string raw) => raw == "drop" ? null : raw;

    static List<string> Filtered(string[] xs) =>
        xs.Select(s => MaybeName(s))
          .Where(x => x != null)
          .Select(x => x.ToUpperInvariant())
          .ToList();

    static List<string> Replaced(string[] xs) =>
        xs.Select(s => MaybeName(s))
          .Select(x => x ?? "fallback")
          .ToList();

    public static void Main()
    {
        var xs = new[] { "drop", "keep", "drop" };
        Console.Write(string.Join(",", Filtered(xs)) + "|" + string.Join(",", Replaced(xs)));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeName(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func NegativeControl_UnfilteredSiblingTupleElement_KeepsNonNullContractAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeA(string raw) => raw == "drop" ? null : raw;
    static string MaybeB(string raw) => raw == null ? null : raw.ToUpperInvariant();

    static List<(string B, int Len)> FilterOnlyFirstElement(string[] xs) =>
        xs.Select(s => (A: MaybeA(s), B: MaybeB(s)))
          .Where(x => x.A != null)
          .Select(x => (x.B, x.A.Length))
          .ToList();

    public static void Main()
    {
        var res = FilterOnlyFirstElement(new[] { "drop", "ok" });
        Console.Write($"{res.Count}:{res[0].B}:{res[0].Len}");
    }
}
`, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ExtendedPropertyPatternTupleNullFilter_DistinctOuterAndInnerIndices_PreservesNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    // Outer tuple index 1 (Inner), inner tuple index 0 (Name) — distinct indices [1, 0].
    static List<string> ViaExtendedPropertyPattern(string[] inputs) =>
        inputs
            .Select(s => (Tag: 1, Inner: (Name: MaybeText(s), Code: 2)))
            .Where(x => x is { Inner.Name: not null })
            .Select(x => x.Inner.Name.ToUpperInvariant() + ":" + x.Inner.Code)
            .ToList();

    // Outer tuple index 1 (Inner), inner tuple index 1 (Name), plus intermediate member access .Length.
    static List<string> ViaExtendedPropertyIntermediateNullRejectingAccess(string[] inputs) =>
        inputs
            .Select(s => (Tag: 1, Inner: (Code: 2, Name: MaybeText(s))))
            .Where(x => x is { Inner.Name.Length: > 0 })
            .Select(x => x.Inner.Name + "#" + x.Tag)
            .ToList();

    // Sibling at [0, 0] (Other.Name) must NOT match [1, 0] (Inner.Name).
    static List<string> ViaUnrelatedSiblingNegativeControl(string[] inputs) =>
        inputs
            .Select(s => (Other: (Name: "ok", Code: 0), Inner: (Name: MaybeText(s), Code: 2)))
            .Where(x => x is { Inner.Name: not null })
            .Select(x => x.Other.Name + "/" + x.Inner.Name)
            .ToList();

    public static void Main()
    {
        var xs = new[] { null, "", "hi", null, "ok" };
        Console.Write(
            string.Join(",", ViaExtendedPropertyPattern(xs)) + "|" +
            string.Join(",", ViaExtendedPropertyIntermediateNullRejectingAccess(xs)) + "|" +
            string.Join(",", ViaUnrelatedSiblingNegativeControl(xs)));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func SelectManyResultSelector_FluentStaticAndNamedArgs_PreserveNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    static List<string> FluentResultSelector(string[] inputs) =>
        inputs
            .Select(s => (Name: MaybeText(s), Id: 1))
            .SelectMany(x => new[] { 0, 1 }, (x, i) => (x.Name ?? "nil") + ":" + i)
            .ToList();

    static List<string> StaticNamedResultSelector(string[] inputs) =>
        Enumerable.SelectMany(
            resultSelector: (x, i) => (x.Name ?? "nil") + "#" + i,
            source: inputs.Select(s => (Name: MaybeText(s), Id: 2)),
            collectionSelector: x => new[] { x.Id })
            .ToList();

    static List<string> IndexedCollectionAndResultSelector(string[] inputs) =>
        inputs
            .Select(s => (Name: MaybeText(s), Id: 3))
            .SelectMany((x, idx) => new[] { idx }, (x, i) => x.Name ?? ("nil" + i))
            .ToList();

    static List<string> ScalarSelectManyResultSelector(string[] inputs) =>
        inputs
            .Select(s => MaybeText(s))
            .SelectMany(x => new[] { 0 }, (x, i) => x ?? "nil")
            .ToList();

    public static void Main()
    {
        var xs = new[] { null, "ok", null };
        Console.Write(
            string.Join(",", FluentResultSelector(xs)) + "|" +
            string.Join(",", StaticNamedResultSelector(xs)) + "|" +
            string.Join(",", IndexedCollectionAndResultSelector(xs)) + "|" +
            string.Join(",", ScalarSelectManyResultSelector(xs)));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func FixedExternalNonNullTupleSequenceConsumer_SelectWhereWithoutProjection_PreservesNullAndStrictIL() {
        const consumerLibrary = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace Library
{
    public interface IItemSource
    {
        IEnumerable<(string Name, int Id)> GetItems(string?[] xs);
    }

    public static class Consumer
    {
        public static string Consume(IEnumerable<(string Name, int Id)> items) =>
            string.Join(",", items.Select(x => $"{x.Name}:{x.Id}"));

        public static string ConsumeList(IReadOnlyList<(string Name, int Id)> items) =>
            string.Join(",", items.Select(x => $"{x.Name}#{x.Id}"));

        public static string ConsumeNested(IEnumerable<(int Tag, (string Name, int Code) Inner)> items) =>
            string.Join(",", items.Select(x => $"{x.Tag}/{x.Inner.Name}/{x.Inner.Code}"));
    }
}
`
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;
using Library;

public sealed class SourceImpl : IItemSource
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    public IEnumerable<(string Name, int Id)> GetItems(string[] xs) =>
        xs.Select(s => (Name: MaybeText(s), Id: 4)).Where(x => x.Name != null);
}

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    static string Run(string[] xs)
    {
        string a = Consumer.Consume(
            xs.Select(s => (Name: MaybeText(s), Id: 1))
              .Where(x => x.Name != null));
        string b = Consumer.ConsumeList(
            xs.Select(s => (Name: MaybeText(s), Id: 2))
              .Where(x => x.Name != null)
              .ToList());
        string c = Consumer.ConsumeNested(
            xs.Select(s => (Tag: 1, Inner: (Name: MaybeText(s), Code: 3)))
              .Where(x => x is { Inner.Name: not null }));
        IItemSource src = new SourceImpl();
        string d = Consumer.Consume(src.GetItems(xs));
        return $"{a}|{b}|{c}|{d}";
    }

    public static void Main()
    {
        var xs = new[] { null, "ok", null, "hi" };
        Console.Write(Run(xs));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, librarySource: consumerLibrary, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func GenericExternalNonNullTupleSequenceConsumer_UnconstrainedFieldTypeParameter_PreservesNullAndStrictIL() {
        const consumerLibrary = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace Library
{
    public interface IGenericSource<T>
    {
        IEnumerable<(string Name, T Value)> GetItems(string?[] xs, T value);
    }

    public static class GenericConsumer<T>
    {
        public static string Consume(IEnumerable<(string Name, T Value)> items) =>
            string.Join(",", items.Select(x => $"{x.Name}={x.Value}"));

        public static string ConsumeList(IReadOnlyList<(string Name, T Value)> items) =>
            string.Join(",", items.Select(x => $"{x.Name}#{x.Value}"));
    }
}
`
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;
using Library;

public sealed class GenericSourceImpl<T> : IGenericSource<T>
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    public IEnumerable<(string Name, T Value)> GetItems(string[] xs, T value) =>
        xs.Select(s => (Name: MaybeText(s), Value: value)).Where(x => x.Name != null);
}

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    static string RunGeneric<T>(string[] xs, T value) =>
        GenericConsumer<T>.Consume(
            xs.Select(s => (Name: MaybeText(s), Value: value))
              .Where(x => x.Name != null)) +
        ";" +
        GenericConsumer<T>.ConsumeList(
            xs.Select(s => (Name: MaybeText(s), Value: value))
              .Where(x => x.Name != null)
              .ToList());

    public static void Main()
    {
        var xs = new[] { null, "ok", null, "hi" };
        string a = RunGeneric(xs, 42);
        string b = RunGeneric(xs, "tag");
        IGenericSource<int> intSrc = new GenericSourceImpl<int>();
        string c = GenericConsumer<int>.Consume(intSrc.GetItems(xs, 7));
        IGenericSource<string> strSrc = new GenericSourceImpl<string>();
        string d = GenericConsumer<string>.Consume(strSrc.GetItems(xs, "v"));
        Console.Write($"{a}|{b}|{c}|{d}");
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
                if printed.Contains(
                        "RunGeneric",
                        StringComparison.Ordinal
                    ) {
                    Assert.Contains(
                            "Unsafe.As",
                            printed,
                            StringComparison.Ordinal
                        )
                }
            }, librarySource: consumerLibrary, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
    }

    @Fact
    func ExtendedPropertyPatternSharedPrefixes_OneAndTwoLevelNestedTuples_PreserveNullAndStrictIL() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
using System.Collections.Generic;
using System.Linq;

public static class P
{
    static string MaybeText(string raw) => raw == null ? null : raw.Trim();

    static List<string> OneLevelSharedPrefixLength(string[] inputs) =>
        inputs
            .Select(s => (Tag: 1, Inner: (Name: MaybeText(s), Code: 2)))
            .Where(x => x is { Inner.Name.Length: > 0, Inner.Code: 2 })
            .Select(x => x.Inner.Name + ":" + x.Inner.Code)
            .ToList();

    static List<string> OneLevelSharedPrefixNotNull(string[] inputs) =>
        inputs
            .Select(s => (Tag: 1, Inner: (Name: MaybeText(s), Code: 2)))
            .Where(x => x is { Inner.Name: not null, Inner.Code: 2 })
            .Select(x => x.Inner.Name.ToUpperInvariant() + "#" + x.Tag)
            .ToList();

    static List<string> TwoLevelNestedSharedPrefix(string[] inputs) =>
        inputs
            .Select(s => (Tag: 1, A: (B: (Name: MaybeText(s), Code: 2), Z: 9)))
            .Where(x => x is { A.B.Name.Length: > 0, A.B.Code: 2, A.Z: 9 })
            .Select(x => x.A.B.Name + "/" + x.A.B.Code + "/" + x.A.Z)
            .ToList();

    public static void Main()
    {
        var xs = new[] { null, "", "hi", null, "ok" };
        Console.Write(
            string.Join(",", OneLevelSharedPrefixLength(xs)) + "|" +
            string.Join(",", OneLevelSharedPrefixNotNull(xs)) + "|" +
            string.Join(",", TwoLevelNestedSharedPrefix(xs)));
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "MaybeText(s)!!",
                        printed,
                        StringComparison.Ordinal
                    )
            }, verifyAssembly: VerifyStrictIL, nullableContextOptions: NullableContextOptions.Disable)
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
            if Path.GetDirectoryName(assembly) is {} assemblyDir {
                for sibling in Directory.EnumerateFiles(assemblyDir, "*.dll") {
                    let fileName = Path.GetFileName(sibling)
                    if !string.Equals(sibling, assembly, StringComparison.OrdinalIgnoreCase) && !string.Equals(
                        fileName,
                        "Native.dll",
                        StringComparison.OrdinalIgnoreCase
                    ) {
                        arguments.Add("-r")
                        arguments.Add(sibling)
                    }
                }
            }
            let result = ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot)
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }
    }
}
