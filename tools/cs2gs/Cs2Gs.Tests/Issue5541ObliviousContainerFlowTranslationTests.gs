// <copyright file="Issue5541ObliviousContainerFlowTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import GSourceText = GSharp.Core.CodeAnalysis.Text.SourceText
import GSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import Xunit

/// Issue #5541: one nested-position flow analysis decides which storage that
/// receives an imported oblivious container keeps nullable element positions, and
/// which reads of it need `!!`. Each test translates enabled C# that reads a
/// Roslyn-compiled oblivious library, compiles the output with no diagnostics,
/// verifies it with strict ILVerify before it runs, and compares each method's
/// result with the original C# compiled by Roslyn. A nil element stays nil where
/// C# keeps it, and throws (cref:NullReferenceException) where C# throws.
class Issue5541ObliviousContainerFlowTranslationTests : IDisposable {
    private let directory string = Path.Combine(
        Path.GetTempPath(),
        "cs2gs-5541-container-flow-" + Guid.NewGuid().ToString("N")
    )

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    func Dispose() {
        try {
            Directory.Delete(this.directory, recursive: true)
        } catch (IOException) {
            // Best effort: a loaded assembly can keep the file open on some hosts.

        } catch (UnauthorizedAccessException) {
            // Best effort, as above.

        }
    }

    /// Item 1: an extension or LINQ result and a lambda parameter take the nullable
    /// element of the storage. The lambda parameter states `string?`, and each
    /// dereference gets `!!`.
    @Fact
    func Linq_Results_And_Lambda_Parameters_Read_Nullable_Elements() {
        this.Check("Item1", `using System.Linq;
using ObLib;

public static class Use
{
    public static int First(string p) { string[] lines; lines = Node.Lines(p); return lines.First().Length + lines.Select(l => l.Length).Sum(); }
    public static int Where(string p) { string[] lines; lines = Node.Holes(p); return lines.Where(l => l != null).Count(); }
    public static int SelectThrows(string p) { string[] lines; lines = Node.Holes(p); try { return lines.Select(l => l.Length).Sum(); } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "return lines.First()!!.Length + lines.Select((l string?) -> l!!.Length).Sum()",
                "return lines.Where((l string?) -> l != nil).Count()"
            }, []string{"First", "6", "Where", "1", "SelectThrows", "-1"})
    }

    /// Item 2: a construction that converts the storage to another container type
    /// states the nullable type argument, so the copy keeps the nil element.
    @Fact
    func A_Construction_From_Storage_States_Nullable_Type_Arguments() {
        this.Check("Item2", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Copy(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        var copy = new List<string>(lines);
        int nils = 0;
        foreach (var s in copy) { if (s == null) { nils++; } }
        return nils + copy.Count + copy[0].Length;
    }
}`, []string{"let copy = List[string?](lines)", "return nils + copy.Count + copy[0]!!.Length"}, []string{"Copy", "5"})
    }

    /// Item 3: an override, an interface implementation, the member it implements, an
    /// indexer and an `async` method state one signature with the nullable element.
    @Fact
    func Overrides_Implementations_Indexers_And_Async_Methods_Share_Nullable_Elements() {
        this.Check("Item3", `using System.Threading.Tasks;
using ObLib;

public interface IGet { string[] Get(string p); }
public class Getter : IGet { public string[] Get(string p) { return Node.Holes(p); } }
public abstract class Base { public abstract string[] Make(string p); }
public class Derived : Base { public override string[] Make(string p) { return Node.Lines(p); } }
public class Holder { public string[] this[string p] { get { return Node.Holes(p); } } }

public static class Use
{
    public static int Interface(string p) { IGet g = new Getter(); return g.Get(p)[0].Length + (g.Get(p)[1] == null ? 10 : 0); }
    public static int InterfaceThrows(string p) { IGet g = new Getter(); try { return g.Get(p)[1].Length; } catch (System.NullReferenceException) { return -1; } }
    public static int Override(string p) { Base b = new Derived(); return b.Make(p)[1].Length; }
    public static int Indexer(string p) { var h = new Holder(); return h[p][1] == null ? 1 : 0; }
    static async Task<string[]> LoadAsync(string p) { await Task.Yield(); return Node.Holes(p); }
    public static int Async(string p) { return LoadAsync(p).Result[1] == null ? 1 : 0; }
}`, []string{
                "func Get(p string) []string?;",
                "func Get(p string) []string? {",
                "open func Make(p string) []string?;",
                "open override func Make(p string) []string? {",
                "prop this[p string] []string? {",
                "private async func LoadAsync(p string) []string? {",
                "return g.Get(p)[0]!!.Length"
            }, []string{"Interface", "12", "InterfaceThrows", "-1", "Override", "2", "Indexer", "1", "Async", "1"})
    }

    /// Item 4: enabled storage that is stored as a whole into oblivious container
    /// storage states the same nullable element, so no conversion widens the
    /// element of a mutable container.
    @Fact
    func Storage_Stored_Into_Container_Storage_States_The_Same_Element() {
        this.Check("Item4", `using ObLib;

public static class Use
{
    public static int Back(string p)
    {
        string[] lines;
        lines = Node.Lines(p);
        string[] other = new string[1];
        other[0] = "x";
        lines = other;
        return lines[0].Length + other[0].Length;
    }
}`, []string{"let other []string? = [1]string?", "return lines[0]!!.Length + other[0]!!.Length"}, []string{"Back", "2"})
    }

    /// Item 5: a chained element read follows the storage's full position path, for
    /// nested generic containers and for jagged arrays.
    @Fact
    func Chained_Element_Reads_Follow_The_Full_Position_Path() {
        this.Check("Item5", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Chained(string p) { List<List<string>> nested; nested = Node.Nested(p); return nested[0][0].Length + (nested[0][1] == null ? 10 : 0); }
    public static int Jagged(string p) { string[][] j; j = Node.Jagged(p); return j[0][0].Length + (j[0][1] == null ? 10 : 0); }
    public static int JaggedThrows(string p) { string[][] j; j = Node.Jagged(p); try { return j[0][1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "var nested List[List[string?]?]",
                "return nested[0]!![0]!!.Length + (if nested[0]!![1] == nil { 10 } else { 0 })",
                "var j [][]?string?",
                "return j[0]!![1]!!.Length"
            }, []string{"Chained", "12", "Jagged", "12", "JaggedThrows", "-1"})
    }

    /// Item 6: a local that infers the platform container from its initializer is a
    /// source for other storage.
    @Fact
    func Inferred_Platform_Locals_Are_Sources() {
        this.Check("Item6", `using ObLib;

public static class Use
{
    public static int Inferred(string p) { var a = Node.Lines(p); string[] b; b = a; return b[0].Length; }
    public static int Typed(string p) { string[] a = Node.Holes(p); string[] b; b = a; return b[1] == null ? 1 : 0; }
}`, []string{"var b []string?", "return b[0]!!.Length"}, []string{"Inferred", "2", "Typed", "1"})
    }

    /// Item 7: the arms of a conditional, switch or coalescing value merge into the
    /// storage. Arms that give different positions make a local state the merged type.
    @Fact
    func Conditional_Switch_And_Coalescing_Arms_Merge() {
        this.Check("Item7", `using ObLib;

public static class Use
{
    public static int Conditional(string p) { string[] lines; lines = p.Length > 1 ? Node.Lines(p) : Node.Holes(p); return lines[1].Length; }
    public static int Coalesce(string p) { string[] lines; lines = Node.Holes(p) ?? Node.Lines(p); return lines[1] == null ? 1 : 0; }
    public static int Switch(string p) { string[] lines; lines = p.Length switch { 1 => Node.Lines(p), _ => Node.Holes(p) }; return lines[0].Length; }
    public static int MixedArms(string p) { string[] other = new string[] { "x" }; string[] lines = other ?? Node.Lines(p); return lines[0].Length; }
}`, []string{
                "lines = if p.Length > 1 { Node.Lines(p)!! } else { Node.Holes(p)!! }",
                "lines = (Node.Holes(p) ?? Node.Lines(p))!!\n",
                "let lines []string? = (other ?? Node.Lines(p))!!"
            }, []string{"Conditional", "2", "Coalesce", "1", "Switch", "2", "MixedArms", "1"})
    }

    /// Item 8: a `Dictionary` entry, key collection and value collection read the
    /// nullable positions of the dictionary.
    @Fact
    func Dictionary_Entries_Keys_And_Values_Read_Nullable_Positions() {
        this.Check("Item8", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Entries(string p)
    {
        Dictionary<string, string> d;
        d = Node.Map(p);
        int n = 0;
        foreach (var kv in d) { n += kv.Value.Length + kv.Key.Length; }
        foreach (var k in d.Keys) { n += k.Length; }
        foreach (var v in d.Values) { n += v.Length; }
        return n;
    }
}`, []string{
                "n += kv.Value!!.Length + kv.Key!!.Length",
                "n += k!!.Length",
                "n += v!!.Length"
            }, []string{"Entries", "6"})
    }

    /// Item 9: a `foreach` variable that a nil test narrows needs no `!!`, so the
    /// output has no GS0536 warning.
    @Fact
    func A_Guarded_ForEach_Variable_Gets_No_Assertion() {
        this.Check("Item9", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Guard(string p) { IEnumerable<string> xs; xs = Node.Seq(p); int n = 0; foreach (var s in xs) { if (s != null) { n += s.Length; } } return n; }
}`, []string{"if s != nil {\n                n += s.Length\n"}, []string{"Guard", "2"})
    }

    /// Item 10: a generic call result takes the nullable element of its argument,
    /// whether the method is source or imported from oblivious metadata.
    @Fact
    func Generic_Call_Results_Read_Nullable_Elements() {
        this.Check("Item10", `using ObLib;

public static class Use
{
    static T Id<T>(T x) { return x; }
    public static int Source(string p) { string[] lines; lines = Node.Holes(p); return Id(lines)[0].Length + (Id(lines)[1] == null ? 10 : 0); }
    public static int Imported(string p) { string[] lines; lines = Node.Holes(p); return Node.OId(lines)[0].Length; }
    public static int Stored(string p) { string[] lines; lines = Node.Holes(p); var copy = Id(lines); return copy[0].Length; }
    public static int Throws(string p) { string[] lines; lines = Node.Holes(p); try { return Id(lines)[1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "return Id(lines)[0]!!.Length + (if Id(lines)[1] == nil { 10 } else { 0 })",
                "return Node.OId(lines)[0]!!.Length",
                "return copy[0]!!.Length"
            }, []string{"Source", "12", "Imported", "2", "Stored", "2", "Throws", "-1"})
    }

    /// Item 11: an explicit type argument and a declared return of a generic call
    /// result state the nullable element.
    @Fact
    func Explicit_Type_Arguments_And_Returns_State_Nullable_Elements() {
        this.Check("Item11", `using ObLib;

public static class Use
{
    static T Id<T>(T x) { return x; }
    public static int Explicit(string p) { string[] lines; lines = Node.Holes(p); return Id<string[]>(lines)[0].Length; }
    static string[] Pass(string p) { string[] lines; lines = Node.Holes(p); return Id(lines); }
    public static int Returned(string p) { return Pass(p)[1] == null ? 1 : 0; }
}`, []string{
                "return Id[[]string?](lines)[0]!!.Length",
                "private func Pass(p string) []string? {"
            }, []string{"Explicit", "2", "Returned", "1"})
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-Md0X, PRRT_kwDOCzQNb86-Md1B): every spelling of
    /// a call takes one type-argument decision. The static and bare forms of a
    /// source extension, its instance form, and an overload whose erasure collides
    /// with a non-generic sibling all state the nullable type argument that the
    /// `T?[]` sink needs. Authored type arguments and a non-null sink stay unchanged.
    @Fact
    func Every_Call_Spelling_States_The_Sink_Type_Argument() {
        this.Check("CallSpelling", `using System.Collections.Generic;

public sealed class Item { }

public static class Use
{
    public static T[] Pack<T>(this T value) { return new[] { value }; }
    static T[] Collide<T>(IEnumerable<T> xs) { return new List<T>(xs).ToArray(); }
    static object[] Collide(IEnumerable<object> xs) { return new object[] { "o" }; }
    public static int StaticForm(string p) { string?[] xs = Use.Pack(p.Trim()); xs[0] = null; return xs.Length + (xs[0] == null ? 10 : 0); }
    public static int BareForm(string p) { string?[] xs = Pack(p.ToUpperInvariant()); xs[0] = null; return xs.Length + (xs[0] == null ? 20 : 0); }
    public static int InstanceForm(string p) { string?[] xs = p.Pack(); xs[0] = null; return xs.Length + (xs[0] == null ? 30 : 0); }
    public static int Authored(string p) { string[] xs = Use.Pack<string>(p); return xs[0].Length; }
    public static int NonNullSink(string p) { string[] xs = Pack(p); return xs[0].Length; }
    public static int Collision(string p) { Item?[] xs = Collide(new[] { new Item() }); xs[0] = null; return xs.Length + (xs[0] == null ? 40 : 0); }
    public static int CollisionNonNull(string p) { Item[] xs = Collide(new[] { new Item() }); return xs.Length; }
}`, []string{
                "let xs = p.Trim().Pack[string?]()",
                "let xs = p.ToUpperInvariant().Pack[string?]()",
                "let xs = p.Pack[string?]()",
                "let xs = p.Pack[string]()",
                "let xs = p.Pack()",
                "let xs = Collide[Item?]([]Item?{Item()})",
                "let xs = Collide[Item]([]Item{Item()})"
            }, []string{
                "StaticForm",
                "11",
                "BareForm",
                "21",
                "InstanceForm",
                "31",
                "Authored",
                "2",
                "NonNullSink",
                "2",
                "Collision",
                "41",
                "CollisionNonNull",
                "1"
            })
    }

    /// PR #6265 (b353 review): generic local functions take the same type-argument
    /// decision as other calls. A static local, a static recursive local, and a
    /// capturing recursive local, a mutually recursive local, and the lifted
    /// capturing and static recursive locals that a switch section forces all
    /// state the nullable type argument that the `T?[]` sink needs. A non-null sink and an authored type argument stay unchanged.
    @Fact
    func Generic_Local_Function_Calls_State_The_Sink_Type_Argument() {
        this.Check("LocalSpelling", `public static class Use
{
    public static int LocalStatic(string p)
    {
        static T[] Pack<T>(T v) { return new[] { v }; }
        string?[] xs = Pack(p);
        xs[0] = null;
        return xs.Length + (xs[0] == null ? 10 : 0);
    }
    public static int LocalStaticRecursive(string p)
    {
        static T[] Repeat<T>(T v, int n) { return n <= 1 ? new[] { v } : Repeat(v, n - 1); }
        string?[] xs = Repeat(p, 3);
        xs[0] = null;
        return xs.Length + (xs[0] == null ? 20 : 0);
    }
    public static int LocalCapturingRecursive(string p)
    {
        int step = 1;
        T[] Walk<T>(T v, int n) { return n <= 1 ? new[] { v } : Walk(v, n - step); }
        string?[] xs = Walk(p, 4);
        xs[0] = null;
        return xs.Length + (xs[0] == null ? 30 : 0);
    }
    public static int LocalMutualRecursive(string p)
    {
        int step = 1;
        T[] Even<T>(T v, int n) { return n <= 0 ? new[] { v } : Odd(v, n - step); }
        T[] Odd<T>(T v, int n) { return Even(v, n - step); }
        string?[] xs = Even(p, 3);
        xs[0] = null;
        return xs.Length + (xs[0] == null ? 40 : 0);
    }
    public static int LocalLiftedCapturingRecursive(string p)
    {
        int step = 1;
        switch (p.Length)
        {
            case 0:
                T[] Climb<T>(T v, int n) { return n <= 1 ? new[] { v } : Climb(v, n - step); }
                return 0;
            default:
                string?[] xs = Climb(p, 3);
                xs[0] = null;
                return xs.Length + (xs[0] == null ? 50 : 0);
        }
    }
    public static int LocalLiftedStaticRecursive(string p)
    {
        switch (p.Length)
        {
            case 0:
                static T[] Drop<T>(T v, int n) { return n <= 1 ? new[] { v } : Drop(v, n - 1); }
                return 0;
            default:
                string?[] xs = Drop(p, 3);
                xs[0] = null;
                return xs.Length + (xs[0] == null ? 60 : 0);
        }
    }
    public static int LocalNonNullSink(string p)
    {
        static T[] Pack<T>(T v) { return new[] { v }; }
        string[] xs = Pack(p);
        return xs[0].Length;
    }
    public static int LocalAuthored(string p)
    {
        static T[] Pack<T>(T v) { return new[] { v }; }
        string[] xs = Pack<string>(p);
        return xs[0].Length;
    }
}`, []string{
                "let xs = Pack[string?](p)",
                "let xs = Repeat[string?](p, 3)",
                "let xs = Walk[string?](p, 4)",
                "Even[string?](p, 3)",
                "let xs = Climb[string?](p, 3, step)",
                "let xs = Drop[string?](p, 3)",
                "let xs = Pack(p)",
                "let xs = Pack[string](p)"
            }, []string{
                "LocalStatic",
                "11",
                "LocalStaticRecursive",
                "21",
                "LocalCapturingRecursive",
                "31",
                "LocalMutualRecursive",
                "41",
                "LocalLiftedCapturingRecursive",
                "51",
                "LocalLiftedStaticRecursive",
                "61",
                "LocalNonNullSink",
                "2",
                "LocalAuthored",
                "2"
            })
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-Ubbd): every arm of a conditional and each concrete
    /// construction in it share the sink-adjusted result contract. A `List<string[]>`
    /// construction and `Enumerable.Empty<string[]>()` both reach `IEnumerable[[]string?]`
    /// in either arm order and for both flag values, as a direct construction does.
    @Fact
    func Conditional_Arms_Share_The_Sink_Adjusted_Result_Contract() {
        this.Check("ConditionalContract", `using System.Collections.Generic;
using System.Linq;

public static class Use
{
    static int Count(IEnumerable<string?[]> xs)
    {
        int total = 0;
        foreach (var row in xs) { row[0] = null; total += row.Length + (row[0] == null ? 10 : 0); }
        return total;
    }
    public static int ConstructionFirst(string p) { IEnumerable<string?[]> xs = p.Length > 0 ? new List<string[]> { new[] { p } } : Enumerable.Empty<string[]>(); return Count(xs); }
    public static int ConstructionFirstEmpty(string p) { IEnumerable<string?[]> xs = p.Length == 0 ? new List<string[]> { new[] { p } } : Enumerable.Empty<string[]>(); return Count(xs) + 100; }
    public static int InterfaceFirst(string p) { IEnumerable<string?[]> xs = p.Length == 0 ? Enumerable.Empty<string[]>() : new List<string[]> { new[] { p } }; return Count(xs); }
    public static int DirectConstruction(string p) { IEnumerable<string?[]> xs = new List<string[]> { new[] { p } }; return Count(xs); }
    public static int DirectEmpty(string p) { IEnumerable<string?[]> xs = Enumerable.Empty<string[]>(); return Count(xs); }
}`, []string{
                "let xs = if p.Length > 0 { cast[IEnumerable[[]string?]](List[[]string?]{ []string?{p} }) } else { Enumerable.Empty[[]string?]() }",
                "let xs = if p.Length == 0 { Enumerable.Empty[[]string?]() } else { cast[IEnumerable[[]string?]](List[[]string?]{ []string?{p} }) }",
                "let xs IEnumerable[[]string?] = List[[]string?]{ []string?{p} }"
            }, []string{
                "ConstructionFirst",
                "11",
                "ConstructionFirstEmpty",
                "100",
                "InterfaceFirst",
                "11",
                "DirectConstruction",
                "11",
                "DirectEmpty",
                "0"
            })
    }

    /// PR #6265 (b353 review): the arms of a switch expression share the same
    /// sink-adjusted result contract as conditional arms. A `List<string[]>`
    /// construction and `Enumerable.Empty<string[]>()` both reach
    /// `IEnumerable[[]string?]` in either arm order and for either selected arm,
    /// and a `null` arm takes the same contract as `default(IEnumerable[[]string?]?)`.
    @Fact
    func Switch_Arms_Share_The_Sink_Adjusted_Result_Contract() {
        this.Check("SwitchContract", `using System.Collections.Generic;
using System.Linq;

public static class Use
{
    static int Count(IEnumerable<string?[]> xs)
    {
        int total = 0;
        foreach (var row in xs) { row[0] = null; total += row.Length + (row[0] == null ? 10 : 0); }
        return total;
    }
    public static int EmptyFirstPicksList(string p) { IEnumerable<string?[]> xs = p.Length switch { 0 => Enumerable.Empty<string[]>(), _ => new List<string[]> { new[] { p } } }; return Count(xs); }
    public static int EmptyFirstPicksEmpty(string p) { IEnumerable<string?[]> xs = p.Length switch { 2 => Enumerable.Empty<string[]>(), _ => new List<string[]> { new[] { p } } }; return Count(xs) + 100; }
    public static int ListFirstPicksList(string p) { IEnumerable<string?[]> xs = p.Length switch { 2 => new List<string[]> { new[] { p } }, _ => Enumerable.Empty<string[]>() }; return Count(xs); }
    public static int ListFirstPicksEmpty(string p) { IEnumerable<string?[]> xs = p.Length switch { 0 => new List<string[]> { new[] { p } }, _ => Enumerable.Empty<string[]>() }; return Count(xs) + 100; }
    public static int NullArmSelected(string p) { IEnumerable<string?[]>? xs = p.Length switch { 0 => new List<string[]>(), 1 => Enumerable.Empty<string[]>(), _ => null }; return xs == null ? -1 : Count(xs); }
    public static int NullArmListSelected(string p) { IEnumerable<string?[]>? xs = p.Length switch { 2 => new List<string[]> { new[] { p } }, 1 => Enumerable.Empty<string[]>(), _ => null }; return xs == null ? -1 : Count(xs); }
}`, []string{
                "case 0: Enumerable.Empty[[]string?]()",
                "default: cast[IEnumerable[[]string?]](List[[]string?]{ []string?{p} })",
                "case 0: cast[IEnumerable[[]string?]](List[[]string?]{ []string?{p} })",
                "default: default(IEnumerable[[]string?]?)"
            }, []string{
                "EmptyFirstPicksList",
                "11",
                "EmptyFirstPicksEmpty",
                "100",
                "ListFirstPicksList",
                "11",
                "ListFirstPicksEmpty",
                "100",
                "NullArmSelected",
                "-1",
                "NullArmListSelected",
                "11"
            })
    }

    /// PR #6265 (b353 review): a stored `List<string[]>` arm keeps its authored element
    /// contract. The shared switch contract does not copy it, assert it, or retype it,
    /// so `gsc` rejects the `[]string -> []string?` view explicitly.
    @Fact
    func Switch_Arm_Strict_Stored_List_Keeps_Its_Contract_And_Is_Rejected() {
        const source = `#nullable enable
using System.Collections.Generic;
using System.Linq;

public static class Use
{
    public static int StoredArm(string p)
    {
        List<string[]> rows = new List<string[]> { new[] { p } };
        IEnumerable<string?[]> xs = p.Length switch { 0 => Enumerable.Empty<string[]>(), _ => rows };
        return xs.Count();
    }
}`
        let tree = CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Latest), path: "Snippet.cs")
        let consumer = CSharpCompilation.Create(
            "Use5541SwitchStored",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let model = consumer.GetSemanticModel(tree)
        let document = LoadedDocument("Snippet.cs", tree, model)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    document,
                    TranslationContext(consumer, model, document.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("let rows = List[[]string]{ []string{p} }", printed, StringComparison.Ordinal)
        Assert.Contains("default: cast[IEnumerable[[]string?]](rows)", printed, StringComparison.Ordinal)
        let compilation = GCompilation([]GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(printed))})
        compilation.IsLibrary = true
        using let peStream = MemoryStream()
        let emit = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: "Use5541SwitchStored")
        Assert.False(emit.Success)
        let rejected = Assert.Single(emit.Diagnostics)
        Assert.Equal("GS0155", rejected.Id)
        Assert.Equal(
            "Cannot convert type 'System.Collections.Generic.List[[]string]' to 'System.Collections.Generic.IEnumerable[[]string?]'.",
            rejected.Message
        )
        Assert.Equal(
            printed.IndexOf("cast[IEnumerable[[]string?]](rows)", StringComparison.Ordinal) + 29,
            rejected.Location.Span.Start
        )
        Assert.Equal("rows", printed.Substring(rejected.Location.Span.Start, rejected.Location.Span.Length))
        Assert.Equal(
            (8, 50, 8, 54),
            (
                rejected.Location.StartLine,
                rejected.Location.StartCharacter,
                rejected.Location.EndLine,
                rejected.Location.EndCharacter
            )
        )
    }

    /// PR #6265 (abu4 review): a typed null switch arm is a null-preserving constant, so it
    /// takes the projected shared null-arm type like a `null` or `default` arm. The arm order
    /// and the selected arm do not change the type, and the results match native C#.
    @Fact
    func Switch_Typed_Null_Arm_Takes_The_Projected_Shared_Result_Type() {
        const source = `#nullable enable
using Gsharp.Values;

public interface IProducer<out T> { int Value { get; } }
public sealed class Producer<T> : IProducer<T[][]> { public int Value => 42; }
public static class Use
{
    private static IProducer<T[][]> WrapInterface<T>(T[] source) => new Producer<T>();
    public static int NullLast(bool flag)
    {
        var source = new ManagedRef<int>[1];
        var selected = flag switch { true => WrapInterface(source), _ => (IProducer<ManagedRef<int>[][]>?)null };
        return selected == null ? 7 : selected.Value;
    }
    public static int NullFirst(bool flag)
    {
        var source = new ManagedRef<int>[1];
        var selected = flag switch { false => ((IProducer<ManagedRef<int>[][]>?)null), _ => WrapInterface(source) };
        return selected == null ? 7 : selected.Value;
    }
}`
        let managedRefPath = typeof(Gsharp.Values.ManagedRef[_]).Assembly.Location
        let tree = CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Latest), path: "Snippet.cs")
        let consumer = CSharpCompilation.Create(
            "Use5541SwitchTypedNull",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromFile(managedRefPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        Directory.CreateDirectory(this.directory)
        let oraclePath = Path.Combine(this.directory, "Use5541SwitchTypedNullCSharp.dll")
        let oracleEmit = consumer.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumer.GetSemanticModel(tree)
        let document = LoadedDocument("Snippet.cs", tree, model)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    document,
                    TranslationContext(consumer, model, document.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("default: default(IProducer[[][]managed[int32]?]?)", printed, StringComparison.Ordinal)
        Assert.Contains("case false: default(IProducer[[][]managed[int32]?]?)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("(nil)", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, managedRefPath, "Use5541SwitchTypedNull")
        let oracle = EmittedFixture.Load(oraclePath)
        for (method, flag, expected) in[](string, bool, int32){
            ("NullLast", true, 42),
            ("NullLast", false, 7),
            ("NullFirst", true, 42),
            ("NullFirst", false, 7)
        } {
            let native = oracle.GetTypes().Single((type Type) -> type.Name == "Use").GetMethod(method)!!.Invoke(
                nil,
                []object? {flag}
            )
            Assert.Equal(expected, native)
            Assert.Equal(
                native,
                translated.GetTypes().Single((type Type) -> type.Name == "Use").GetMethod(method)!!.Invoke(
                    nil,
                    []object? {flag}
                )
            )
        }
    }

    /// Review of #5571: a construction that states a nullable type argument makes its
    /// element reads nullable even when no storage holds the container.
    @Fact
    func A_Construction_Without_Storage_Reads_Nullable_Elements() {
        this.Check("Review1", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Read(string p) { return new List<string>(Node.Holes(p))[0].Length + (new List<string>(Node.Holes(p))[1] == null ? 10 : 0); }
    public static int Throws(string p) { try { return new List<string>(Node.Holes(p))[1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{"List[string?](Node.Holes(p)!!)[0]!!.Length"}, []string{"Read", "12", "Throws", "-1"})
    }

    /// Review of #5571: a base method that implements an interface member only through
    /// a derived class shares the interface member's signature.
    @Fact
    func An_Inherited_Interface_Implementation_Shares_The_Signature() {
        this.Check("Review2", `using ObLib;

public interface IGet { string[] Get(string p); }
public class Base { public string[] Get(string p) { return Node.Holes(p); } }
public class Derived : Base, IGet { }

public static class Use
{
    public static int Interface(string p) { IGet g = new Derived(); return g.Get(p)[1] == null ? 1 : 0; }
    public static int Direct(string p) { Base b = new Base(); return b.Get(p)[0].Length; }
}`, []string{
                "func Get(p string) []string?;",
                "func Get(p string) []string? {"
            }, []string{"Interface", "1", "Direct", "2"})
    }

    /// Review of #5571: a target-typed construction states the same nullable type
    /// argument as an explicit one.
    @Fact
    func A_Target_Typed_Construction_States_Nullable_Type_Arguments() {
        this.Check("Review3", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Copy(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        List<string> copy = new(lines);
        return copy[0].Length + (copy[1] == null ? 10 : 0);
    }
}`, []string{"let copy = List[string?](lines)", "return copy[0]!!.Length"}, []string{"Copy", "12"})
    }

    /// Review of #5571: a type parameter whose constraint rejects a `T?` argument keeps
    /// its type argument and the argument's `!!`, for a call and a construction.
    @Fact
    func A_Constrained_Type_Parameter_Keeps_A_Non_Null_Argument() {
        this.Check("Review4", `using ObLib;

public class Box<T> where T : class
{
    public T Value;
    public Box(T value) { Value = value; }
}

public static class Use
{
    static T Keep<T>(T x) where T : class { return x; }
    public static int Explicit(string p) { string[] lines; lines = Node.Lines(p); return Keep<string>(lines[0]).Length; }
    public static int Constructed(string p) { string[] lines; lines = Node.Lines(p); return new Box<string>(lines[0]).Value.Length; }
    public static int Throws(string p) { string[] lines; lines = Node.Holes(p); try { return Keep<string>(lines[1]).Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "Keep[string](lines[0]!!)",
                "Box[string](lines[0]!!)"
            }, []string{"Explicit", "2", "Constructed", "2", "Throws", "-1"})
    }

    /// Review of #5571: an expanded `params` argument passes a nil element through, so
    /// the parameter's element is nullable.
    @Fact
    func An_Expanded_Params_Argument_Passes_A_Nil_Element() {
        this.Check("Review5", `using ObLib;

public static class Use
{
    static int Count(params string[] values) { return values[0] == null ? 1 : 0; }
    public static int Expanded(string p) { string[] lines; lines = Node.Holes(p); return Count(lines[1]); }
}`, []string{"private func Count(values ...string?) int32 {", "return Count(lines[1])\n"}, []string{"Expanded", "1"})
    }

    /// Review of #5571: an argument for a parameter typed by a type argument that the
    /// call binds to a nullable position passes a nil element through, for a stated
    /// type argument, a construction and an inferred one. The call result then keeps
    /// its `!!` at a dereference.
    @Fact
    func A_Generic_Argument_Bound_To_A_Nullable_Type_Argument_Passes_Nil() {
        this.Check("Review6", `using ObLib;

public class Box<T>
{
    public T Value;
    public Box(T value) { Value = value; }
}

public static class Use
{
    static T Id<T>(T x) { return x; }
    public static int Explicit(string p) { string[] lines; lines = Node.Holes(p); return Id<string>(lines[1]) == null ? 1 : 0; }
    public static int Constructed(string p) { string[] lines; lines = Node.Holes(p); return new Box<string>(lines[1]).Value == null ? 1 : 0; }
    public static int Inferred(string p) { string[] lines; lines = Node.Lines(p); return Id(lines[0]).Length; }
    public static int InferredNil(string p) { string[] lines; lines = Node.Holes(p); return Id(lines[1]) == null ? 1 : 0; }
    public static int InferredThrows(string p) { string[] lines; lines = Node.Holes(p); try { return Id(lines[1]).Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "return if Id[string?](lines[1]) == nil { 1 } else { 0 }",
                "return if Box[string?](lines[1]).Value == nil { 1 } else { 0 }",
                "return Id(lines[0])!!.Length",
                "return if Id(lines[1]) == nil { 1 } else { 0 }"
            }, []string{
                "Explicit",
                "1",
                "Constructed",
                "1",
                "Inferred",
                "2",
                "InferredNil",
                "1",
                "InferredThrows",
                "-1"
            })
    }

    /// Review of #5571: a block-bodied lambda returns a nullable element as it is when
    /// the call binds the delegate result to a nullable position.
    @Fact
    func A_Block_Lambda_Returns_A_Nullable_Element_Unchanged() {
        this.Check("Review7", `using System.Linq;
using ObLib;

public static class Use
{
    public static int Block(string p) { string[] lines; lines = Node.Holes(p); return lines.Select(l => { return l; }).Count(x => x == null); }
    public static int BlockFirst(string p) { string[] lines; lines = Node.Holes(p); return lines.Select(l => { return l; }).First().Length; }
}`, []string{"return l\n", ").First()!!.Length"}, []string{"Block", "1", "BlockFirst", "2"})
    }

    /// Review of #5571: a local that a G# nil test narrows passes a non-null value to a
    /// generic call and to a local that takes its type from it, so neither result gets
    /// a redundant `!!` (GS0536).
    @Fact
    func A_Narrowed_Local_Gives_A_Non_Null_Generic_Result() {
        this.Check("Review8", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    static T Id<T>(T x) { return x; }
    public static int Guard(string p)
    {
        IEnumerable<string> xs;
        xs = Node.Seq(p);
        int n = 0;
        foreach (var s in xs)
        {
            if (s != null)
            {
                var t = Id(s);
                n += t.Length + Id(s).Length;
            }
        }
        return n;
    }
}`, []string{"n += t.Length + Id(s).Length"}, []string{"Guard", "4"})
    }

    /// Review of #5571: enabled storage that an `async` method returns as its task's
    /// result states the result's nullable element, so no conversion widens it.
    @Fact
    func Storage_Returned_By_An_Async_Method_States_The_Result_Element() {
        this.Check("Review9", `using System.Threading.Tasks;
using ObLib;

public static class Use
{
    static async Task<string[]> Load(string p, bool flag)
    {
        await Task.Yield();
        string[] other = new string[1];
        other[0] = "x";
        if (flag) { return Node.Holes(p); }
        return other;
    }

    public static int Async(string p) { return Load(p, false).Result[0].Length + (Load(p, true).Result[1] == null ? 10 : 0); }
}`, []string{
                "private async func Load(p string, flag bool) []string? {",
                "let other []string? = [1]string?"
            }, []string{"Async", "11"})
    }

    /// Review of #5571: an awaited generic result reads the nullable position that the
    /// awaitable's argument gives it, so a dereference gets `!!` and a nil test does not.
    @Fact
    func An_Awaited_Generic_Result_Reads_A_Nullable_Element() {
        this.Check("Review10", `using System.Threading.Tasks;
using ObLib;

public static class Use
{
    static Task<T> AsTask<T>(T x) { return Task.FromResult(x); }
    static async Task<int> ReadAsync(string p) { string[] lines; lines = Node.Lines(p); return (await AsTask(lines[0])).Length; }
    static async Task<int> NilAsync(string p) { string[] lines; lines = Node.Holes(p); return (await AsTask(lines[1])) == null ? 1 : 0; }
    static async Task<int> ThrowsAsync(string p) { string[] lines; lines = Node.Holes(p); try { return (await AsTask(lines[1])).Length; } catch (System.NullReferenceException) { return -1; } }
    public static int Await(string p) { return ReadAsync(p).Result; }
    public static int AwaitNil(string p) { return NilAsync(p).Result; }
    public static int AwaitThrows(string p) { return ThrowsAsync(p).Result; }
}`, []string{
                "return (await AsTask(lines[0]))!!.Length",
                "return if (await AsTask(lines[1])) == nil { 1 } else { 0 }"
            }, []string{"Await", "2", "AwaitNil", "1", "AwaitThrows", "-1"})
    }

    /// Review of #5571: a configured awaitable (`ConfigureAwait(false)`) and a value task
    /// carry the result's nullable element through `GetAwaiter().GetResult()`.
    @Fact
    func A_Configured_Await_Keeps_The_Result_Element() {
        this.Check("Review11", `using System.Threading.Tasks;
using ObLib;

public static class Use
{
    static async Task<string[]> LoadAsync(string p) { await Task.Yield(); return Node.Holes(p); }
    static async ValueTask<string[]> LoadValueAsync(string p) { await Task.Yield(); return Node.Holes(p); }
    static async Task<int> CopyAsync(string p) { var copy = await LoadAsync(p).ConfigureAwait(false); return copy[0].Length + (copy[1] == null ? 10 : 0); }
    static async Task<int> ValueAsync(string p) { var copy = await LoadValueAsync(p).ConfigureAwait(false); return copy[0].Length; }
    public static int Configured(string p) { return CopyAsync(p).Result; }
    public static int Value(string p) { return ValueAsync(p).Result; }
}`, []string{
                "return copy[0]!!.Length + (if copy[1] == nil { 10 } else { 0 })"
            }, []string{"Configured", "12", "Value", "2"})
    }

    /// Review of #5571: an expanded `params T[]` argument for a type argument that the
    /// call binds to `T?` passes a nil element through.
    @Fact
    func An_Expanded_Generic_Params_Argument_Passes_A_Nil_Element() {
        this.Check("Review12", `using ObLib;

public static class Use
{
    static T[] Pack<T>(params T[] xs) { return xs; }
    public static int Stated(string p) { string[] lines; lines = Node.Holes(p); return Pack<string>(lines[1])[0] == null ? 1 : 0; }
    public static int Inferred(string p) { string[] lines; lines = Node.Holes(p); return Pack(lines[1])[0] == null ? 1 : 0; }
}`, []string{
                "return if Pack[string?](lines[1])[0] == nil { 1 } else { 0 }",
                "return if Pack(lines[1])[0] == nil { 1 } else { 0 }"
            }, []string{"Stated", "1", "Inferred", "1"})
    }

    /// Review of #5571: a construction that an `async` method returns states the task
    /// result's positions, so its collection initializer takes a nil element as it is.
    @Fact
    func An_Async_Return_Construction_Takes_A_Nil_Element() {
        this.Check("Review13", `using System.Collections.Generic;
using System.Threading.Tasks;
using ObLib;

public static class Use
{
    static async Task<List<string>> LoadAsync(string p, int k)
    {
        await Task.Yield();
        string[] lines; lines = Node.Holes(p);
        if (k == 0) { return new List<string>(Node.Holes(p)); }
        if (k == 1) { return new List<string>(); }
        return new List<string> { lines[1] };
    }
    static async Task<string[]> LoadArrayAsync(string p, int k)
    {
        await Task.Yield();
        string[] lines; lines = Node.Holes(p);
        if (k == 0) { return Node.Holes(p); }
        return new string[] { lines[1] };
    }
    public static int AsyncList(string p) { return LoadAsync(p, 2).Result[0] == null ? 1 : 0; }
    public static int AsyncEmpty(string p) { return LoadAsync(p, 1).Result.Count; }
    public static int AsyncArray(string p) { return LoadArrayAsync(p, 1).Result[0] == null ? 1 : 0; }
    public static int AsyncThrows(string p) { try { return LoadAsync(p, 2).Result[0].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "return List[string?](Node.Holes(p)!!)",
                "return List[string?]()",
                "return List[string?]{ lines[1] }",
                "return []string?{lines[1]}"
            }, []string{"AsyncList", "1", "AsyncEmpty", "0", "AsyncArray", "1", "AsyncThrows", "-1"})
    }

    /// Review of #5571: a construction assigned to a local that an earlier construction
    /// promoted states that local's positions, so a nil argument is passed through.
    @Fact
    func A_Reassigned_Construction_Takes_The_Local_Positions() {
        this.Check("Review14", `using ObLib;

public class Box<T> { public T Value; public Box(T value) { Value = value; } }

public static class Use
{
    public static int Reassigned(string p)
    {
        string[] lines; lines = Node.Holes(p);
        Box<string> b;
        b = new Box<string>(lines[0]);
        string? s = null;
        b = new Box<string>(s);
        return b.Value == null ? 1 : 0;
    }
}`, []string{"b = Box[string?](lines[0])", "b = Box[string?](s)"}, []string{"Reassigned", "1"})
    }

    /// Review of #5571: an array literal of a nullable element is a `[]T?`, so a lambda
    /// that wraps an element passes nil through.
    @Fact
    func An_Array_Literal_Holds_A_Nil_Element() {
        this.Check("Review15", `using System.Linq;
using ObLib;

public static class Use
{
    public static int Arrays(string p) { string[] lines; lines = Node.Holes(p); return lines.Select(l => new[] { l }).ToArray().Length + (lines.Select(l => new string[] { l }).ToArray()[1][0] == null ? 10 : 0); }
    public static int ArrayThrows(string p) { string[] lines; lines = Node.Holes(p); try { return lines.Select(l => new[] { l }).ToArray()[1][0].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{"lines.Select((l string?) -> []string?{l})"}, []string{"Arrays", "12", "ArrayThrows", "-1"})
    }

    /// Review of #5571: an `async` lambda's results give the task result of the delegate
    /// its positions, so returning a nil element does not assert it.
    @Fact
    func An_Async_Lambda_Returns_A_Nil_Element() {
        this.Check("Review16", `using System.Linq;
using System.Threading.Tasks;
using ObLib;

public static class Use
{
    public static int AsyncLambda(string p) { string[] lines; lines = Node.Holes(p); var all = Task.WhenAll(lines.Select(async l => { await Task.Yield(); return l; })).GetAwaiter().GetResult(); return all.Length + (all[1] == null ? 10 : 0); }
    public static int AsyncLambdaThrows(string p) { string[] lines; lines = Node.Holes(p); try { return Task.WhenAll(lines.Select(async l => { await Task.Yield(); return l; })).GetAwaiter().GetResult()[1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{"async (l string?) -> {", "return l\n"}, []string{"AsyncLambda", "12", "AsyncLambdaThrows", "-1"})
    }

    /// Review of #5571: a value that the analysis makes nullable keeps its `!!` only
    /// where its slot is proven non-null. An iterator's declared element is such a
    /// slot; a lambda result that a call binds is not, so it passes nil through.
    @Fact
    func Only_A_Proven_Slot_Asserts_A_Nullable_Value() {
        this.Check("Review17", `using System.Collections.Generic;
using System.Linq;
using ObLib;

public static class Use
{
    static IEnumerable<string> Iterate(string p) { string[] lines; lines = Node.Holes(p); yield return lines[0]; }
    public static int Iterator(string p) { return Iterate(p).First().Length; }
    public static int Bound(string p) { string[] lines; lines = Node.Holes(p); return lines.Select(l => new List<string> { l }).ToList()[1][0] == null ? 1 : 0; }
}`, []string{
                "yield lines[0]!!",
                "lines.Select((l string?) -> List[string?]{ l })"
            }, []string{"Iterator", "2", "Bound", "1"})
    }

    /// Review of #5571: an indexer's key and value slots are bound by the receiver's
    /// storage, as a method's parameters are. An unchanged `Dictionary<string, int>`
    /// keeps the key's `!!`; a promoted `List[string?]` takes a nil value.
    @Fact
    func An_Indexer_Slot_Is_Bound_By_Its_Receiver() {
        this.Check("Review18", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Get(string p) { string[] lines; lines = Node.Lines(p); Dictionary<string, int> table = new Dictionary<string, int> { ["ab"] = 3 }; return table[lines[0]]; }
    public static int Set(string p) { string[] lines; lines = Node.Lines(p); Dictionary<string, int> table = new Dictionary<string, int>(); table[lines[0]] = 4; return table["ab"]; }
    public static int Promoted(string p) { string[] lines; lines = Node.Holes(p); List<string> list = new List<string>(lines); list[0] = lines[1]; return list[0] == null ? 1 : 0; }
}`, []string{
                "return table[lines[0]!!]",
                "table[lines[0]!!] = 4",
                "list[0] = lines[1]\n"
            }, []string{"Get", "3", "Set", "4", "Promoted", "1"})
    }

    /// Review of #5571: a value returned from a property or indexer getter is stored
    /// in the property, so a construction there states the property's positions and
    /// takes a nil argument as it is.
    @Fact
    func A_Getter_Return_Is_Stored_In_Its_Property() {
        this.Check("Review19", `using ObLib;

public class Box<T> { public T Value; public Box(T value) { Value = value; } }
public class Holder
{
    public bool Flag;
    public string P = "";
    public Box<string> Prop { get { string[] lines; lines = Node.Holes(P); if (Flag) { return new Box<string>(lines[0]); } string? s = null; return new Box<string>(s); } }
    public Box<string> this[int i] { get { string[] lines; lines = Node.Holes(P); if (i == 0) { return new Box<string>(lines[1]); } string? s = null; return new Box<string>(s); } }
}
public static class Use
{
    public static int Getter(string p) { var h = new Holder { P = p }; return h.Prop.Value == null ? 1 : 0; }
    public static int GetterFlag(string p) { var h = new Holder { P = p, Flag = true }; return h.Prop.Value.Length; }
    public static int Indexer(string p) { var h = new Holder { P = p }; return (h[1].Value == null ? 1 : 0) + (h[0].Value == null ? 10 : 0); }
    public static int Throws(string p) { var h = new Holder { P = p }; try { return h[0].Value.Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "prop Prop Box[string?] {",
                "return Box[string?](s)\n"
            }, []string{"Getter", "1", "GetterFlag", "2", "Indexer", "11", "Throws", "-1"})
    }

    /// Review of #5571: an array literal or collection expression states the whole
    /// position subtree of its element, so `new[] { lines }` is `[][]string?{lines}`.
    @Fact
    func An_Array_Literal_States_Nested_Positions() {
        this.Check("Review20", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Implicit(string p) { string[] lines; lines = Node.Holes(p); var wrapped = new[] { lines }; return wrapped[0][0].Length + (wrapped[0][1] == null ? 10 : 0); }
    public static int Explicit(string p) { string[] lines; lines = Node.Holes(p); var wrapped = new string[][] { lines }; return wrapped[0][0].Length + (wrapped[0][1] == null ? 10 : 0); }
    public static int Collection(string p) { string[] lines; lines = Node.Holes(p); string[][] wrapped = [lines]; return wrapped[0][0].Length + (wrapped[0][1] == null ? 10 : 0); }
    public static int Listed(string p) { string[] lines; lines = Node.Holes(p); List<string[]> wrapped = [lines]; return wrapped[0][0].Length + (wrapped[0][1] == null ? 10 : 0); }
    public static int Throws(string p) { string[] lines; lines = Node.Holes(p); var wrapped = new[] { lines }; try { return wrapped[0][1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "let wrapped = [][]string?{lines}",
                "let wrapped [][]string? = [][]string?{lines}",
                "let wrapped List[[]string?] = List[[]string?]{ lines }",
                "return wrapped[0][0]!!.Length"
            }, []string{"Implicit", "12", "Explicit", "12", "Collection", "12", "Listed", "12", "Throws", "-1"})
    }

    /// Review of #5571: an object initializer's `[key] = value` and a conditional
    /// `table?[key]` bind the indexer through the construction and the conditional
    /// receiver, so an unchanged dictionary keeps the key's `!!` and a promoted
    /// construction takes a nil value.
    @Fact
    func An_Initializer_Or_Conditional_Indexer_Is_Bound_By_Its_Receiver() {
        this.Check("Review21", `using System.Collections.Generic;
using ObLib;

public class Bag<T> { private T item; public T this[int i] { get { return item; } set { item = value; } } }
public static class Use
{
    public static int Init(string p) { string[] lines; lines = Node.Lines(p); var table = new Dictionary<string, int> { [lines[0]] = 1 }; return table["ab"]; }
    public static int Cond(string p) { string[] lines; lines = Node.Lines(p); Dictionary<string, int>? table = new Dictionary<string, int> { ["ab"] = 5 }; return table?[lines[0]] ?? -1; }
    public static int PromotedInit(string p) { string[] lines; lines = Node.Holes(p); var bag = new Bag<string> { [0] = lines[1] }; return bag[0] == null ? 1 : 0; }
}`, []string{
                "Dictionary[string, int32]{ [lines[0]!!] = 1 }",
                "return table?[lines[0]!!] ?? -1",
                "Bag[string?]{ [0] = lines[1] }"
            }, []string{"Init", "1", "Cond", "5", "PromotedInit", "1"})
    }

    /// Final review of #5571: a tuple element goes into the slot of its target. A
    /// deconstruction into typed declarations is proven non-null and keeps `!!`. A
    /// tuple local is storage that states its elements' positions, so it takes a nil
    /// element as it is and its dereference asserts it; an implicitly typed
    /// deconstruction takes a nil element as it is and keeps the element's positions
    /// for dereferences and generic calls, in enabled and disabled regions alike.
    @Fact
    func A_Tuple_Element_Is_Asserted_Only_For_A_Declared_Target() {
        this.Check("Review22", `using ObLib;

public static class Use
{
    static T Id<T>(T x) => x;
    public static int Declared(string p) { string[] lines; lines = Node.Lines(p); (string a, string b) = (lines[0], lines[1]); return a.Length + b.Length; }
    public static int Local(string p) { string[] lines; lines = Node.Lines(p); (string a, string b) t = (lines[0], lines[1]); return t.b.Length; }
    public static int Inferred(string p) { string[] lines; lines = Node.Holes(p); var (a, b) = (lines[0], lines[1]); return a.Length + Id(a).Length + (Id(b) == null ? 10 : 0); }
    public static int InferredThrows(string p) { string[] lines; lines = Node.Holes(p); var (a, b) = (lines[0], lines[1]); try { return b.Length; } catch (System.NullReferenceException) { return -1; } }
    public static int Natural(string p) { string[] lines; lines = Node.Holes(p); var t = (lines[0], lines[1]); return t.Item1.Length + (t.Item2 == null ? 10 : 0); }
    public static int Disabled(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
#nullable disable
        var (a, b) = (lines[0], lines[1]);
        return a.Length + (b == null ? 10 : 0);
#nullable restore
    }
}`, []string{
                "let (a, b) = (lines[0]!!, lines[1]!!)",
                "let t (a string?, b string?) = (lines[0], lines[1])",
                "return t.b!!.Length",
                "let (a, b) = (lines[0], lines[1])",
                "return a!!.Length + Id(a)!!.Length + (if Id(b) == nil { 10 } else { 0 })",
                "return b!!.Length",
                "let t = (lines[0], lines[1])",
                "return t.Item1!!.Length + (if t.Item2 == nil { 10 } else { 0 })",
                "return a!!.Length + (if b == nil { 10 } else { 0 })"
            }, []string{
                "Declared",
                "4",
                "Local",
                "2",
                "Inferred",
                "14",
                "InferredThrows",
                "-1",
                "Natural",
                "12",
                "Disabled",
                "12"
            })
    }

    /// Final review of #5571: a conditional access, a slice and a tuple literal carry
    /// the positions of what they hold, so each dereference asserts exactly the
    /// nullable element: `?.` keeps the bound member's nested positions, `[..]` keeps
    /// the array's element and is itself non-null, and a tuple keeps each element's
    /// positions in a local.
    @Fact
    func Conditional_Access_Slice_And_Tuple_Carry_Nested_Positions() {
        this.Check("Review23", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    static T Id<T>(T x) => x;
    public static int Conditional(string p) { return (new List<string>(Node.Lines(p))?.GetRange(0, 1))![0].Length; }
    public static int ConditionalNil(string p) { return (new List<string>(Node.Holes(p))?.GetRange(1, 1))![0] == null ? 1 : 0; }
    public static int Slice(string p) { string[] lines; lines = Node.Holes(p); var s = Id(lines)[..]; return Id(lines)[..].Length + s[0].Length + (s[1] == null ? 10 : 0); }
    public static int Tuple(string p) { string[] lines; lines = Node.Lines(p); var t = (lines[0], lines[1]); var n = (a: lines[0], b: lines[1]); return t.Item1.Length + n.b.Length; }
    public static int TupleThrows(string p) { string[] lines; lines = Node.Holes(p); var t = (lines[0], lines[1]); try { return t.Item2.Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "?.GetRange(0, 1))!![0]!!.Length",
                "return Id(lines)[..].Length + s[0]!!.Length",
                "return t.Item1!!.Length + n.Item2!!.Length",
                "return t.Item2!!.Length"
            }, []string{"Conditional", "2", "ConditionalNil", "1", "Slice", "14", "Tuple", "4", "TupleThrows", "-1"})
    }

    /// Final review of #5571: a `foreach` variable stored as a whole in promoted
    /// container storage gives its collection those element positions, so the
    /// collection and its nested literals state `[]string?` and the loop variable's
    /// element dereference needs `!!` without GS0536.
    @Fact
    func A_ForEach_Binding_Assigned_To_Storage_Promotes_Its_Collection() {
        this.Check("Review24", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    public static int Array(string p) { string[] lines; lines = Node.Holes(p); var rows = new[] { new[] { "x" } }; int n = 0; foreach (var row in rows) { lines = row; n += row[0].Length; } return n + lines[0].Length; }
    public static int Listed(string p) { string[] lines; lines = Node.Holes(p); var rows = new List<string[]> { new[] { "x" } }; int n = 0; foreach (var row in rows) { lines = row; n += row[0].Length; } return n + lines[0].Length; }
    public static int Inline(string p) { string[] lines; lines = Node.Holes(p); int n = 0; foreach (var row in new[] { new[] { "x" } }) { lines = row; n += row[0].Length; } return n + lines[0].Length; }
    public static int Throws(string p) { string[] lines; lines = Node.Holes(p); var rows = new[] { new[] { "x" } }; foreach (var row in rows) { if (p.Length == 0) { lines = row; } } try { return lines[1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "let rows [][]string? = [][]string?{[]string?{\"x\"}}",
                "let rows List[[]string?] = List[[]string?]{ []string?{\"x\"} }",
                "for row in [][]string?{[]string?{\"x\"}}",
                "n += row[0]!!.Length"
            }, []string{"Array", "2", "Listed", "2", "Inline", "2", "Throws", "-1"})
    }

    /// Review of 286a895b5 (#5571): a lambda parameter of a constructor call takes
    /// the effective positions of the construction, including those of the storage
    /// that receives it, so a reassigned construction with a lambda states the
    /// promoted parameter type.
    @Fact
    func A_Constructor_Lambda_Parameter_Takes_The_Sink_Positions() {
        this.Check("Review25", `using ObLib;

public class Box<T>
{
    public T Value;
    public System.Func<T, int> Score;
    public Box(T value) { Value = value; }
    public Box(System.Func<T, int> score) { Score = score; }
    public int Eval(T item) => Score(item);
}

public static class Use
{
    public static int Jagged(string p)
    {
        string[][] j;
        j = Node.Jagged(p);
        Box<string[]> b;
        b = new Box<string[]>(j[0]);
        var sample = b.Value;
        b = new Box<string[]>(a => a == null ? 0 : 10);
        int n = b.Eval(sample);
        b = new Box<string[]>(a => a[0].Length);
        return n + b.Eval(sample);
    }
    public static int Scalar(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        Box<string> b;
        b = new Box<string>(lines[0]);
        var sample = b.Value;
        b = new Box<string>(s => s == null ? 10 : 0);
        int n = b.Eval(lines[1]);
        b = new Box<string>(s => s.Length);
        return n + b.Eval(sample);
    }
}`, []string{
                "b = Box[[]?string?]((a []?string?) -> if a == nil { 0 } else { 10 })",
                "b = Box[[]?string?]((a []?string?) -> a!![0]!!.Length)",
                "b = Box[string?]((s string?) -> if s == nil { 10 } else { 0 })",
                "b = Box[string?]((s string?) -> s!!.Length)"
            }, []string{"Jagged", "12", "Scalar", "12"})
    }

    /// Review of 286a895b5 and e2069117b (#5571): the implicit `value` parameter of a
    /// property or indexer setter shares the property's positions, while an indexer's
    /// key parameters map to their own parameter declarations rather than the
    /// property's value storage.
    @Fact
    func A_Property_Or_Indexer_Setter_Value_Shares_The_Property_Positions() {
        this.Check("Review26", `using ObLib;

public class Holder
{
    public int N;
    private string[] backing = new[] { "x" };
    public string[] P { get => Node.Lines("ab"); set { N = value[0].Length; backing = value; } }
    public string[] Forward { get => backing; set { backing = value; N += value[0].Length; } }
    public string[] this[int i] { get => Node.Holes("ab"); set { N = value[0].Length + (value[1] == null ? 10 : 0); } }
    public string[] this[string[] key] { get => Node.Holes(key[0]); set { N = key[0].Length + value[0].Length; } }
    public string[] this[string[] key, int tag] { get => Node.Lines("ab"); set { N = key[0].Length + value[0].Length + tag; } }
    public string[] Check { get => Node.Holes("ab"); set { N = value[1].Length; } }
}

public static class Use
{
    public static int Prop(string p) { var h = new Holder(); h.P = Node.Lines(p); h.Forward = Node.Lines(p); return h.N + h.Forward[0].Length; }
    public static int Indexer(string p) { var h = new Holder(); h[0] = Node.Holes(p); return h.N; }
    public static int Keyed(string p) { var h = new Holder(); var k = new[] { "abc" }; h[k] = Node.Holes(p); return h.N + h[k][0].Length; }
    public static int PromotedKey(string p) { var h = new Holder(); h[Node.Holes(p), 5] = Node.Lines(p); return h.N; }
    public static int Throws(string p) { var h = new Holder(); try { h.Check = Node.Holes(p); return h.N; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "N = value[0]!!.Length",
                "N += value[0]!!.Length",
                "N = value[0]!!.Length + (if value[1] == nil { 10 } else { 0 })",
                "N = key[0].Length + value[0]!!.Length",
                "N = key[0]!!.Length + value[0]!!.Length + tag",
                "N = value[1]!!.Length"
            }, []string{"Prop", "6", "Indexer", "12", "Keyed", "8", "PromotedKey", "9", "Throws", "-1"})
    }

    /// Review of 286a895b5 and e2069117b (#5571): nested deconstruction designations
    /// and tuple targets carry their dotted element prefix, nested typed declarations
    /// assert their leaf elements, and tuples with eight or more elements map
    /// positions through the CLR `Rest` chain.
    @Fact
    func Nested_Deconstructions_And_Long_Tuples_Carry_Positions() {
        this.Check("Review27", `using ObLib;

public static class Use
{
    public static int Nested(string p) { string[] lines; lines = Node.Holes(p); var ((a, b), n) = ((lines[0], lines[1]), 3); ((var c, var d), var m) = ((lines[0], lines[1]), 4); return a.Length + c.Length + (b == null ? 10 : 0) + (d == null ? 100 : 0) + n + m; }
    public static int NestedTyped(string p) { string[] lines; lines = Node.Lines(p); ((string a, string b), int n) = ((lines[0], lines[1]), 3); string c; string d; int m; ((c, d), m) = ((lines[0], lines[1]), 4); return a.Length + b.Length + c.Length + d.Length + n + m; }
    public static int NestedTypedThrows(string p) { string[] lines; lines = Node.Holes(p); try { ((string a, string b), int n) = ((lines[0], lines[1]), 3); return a.Length + b.Length + n; } catch (System.NullReferenceException) { return -1; } }
    public static int NestedDisabled(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
#nullable disable
        var ((a, b), n) = ((lines[0], lines[1]), 5);
        return a.Length + (b == null ? 10 : 0) + n;
#nullable restore
    }
    public static int LongDeclared(string p) { string[] lines; lines = Node.Holes(p); (string a, int b, int c, int d, int e, int f, int g, string h) t = (lines[0], 1, 2, 3, 4, 5, 6, lines[1]); return t.a.Length + (t.h == null ? 10 : 0) + t.g; }
    public static int LongInferred(string p) { string[] lines; lines = Node.Holes(p); var t = (1, 2, 3, 4, 5, 6, lines[1], lines[0]); var n = (a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: lines[1], h: lines[0]); return t.Item8.Length + n.h.Length + (t.Item7 == null ? 10 : 0); }
    public static int LongDeconstructed(string p) { string[] lines; lines = Node.Holes(p); var (x1, x2, x3, x4, x5, x6, x7, x8) = (1, 2, 3, 4, 5, 6, lines[1], lines[0]); return x8.Length + (x7 == null ? 10 : 0) + x1; }
    public static int LongThrows(string p) { string[] lines; lines = Node.Holes(p); var t = (1, 2, 3, 4, 5, 6, 7, lines[1]); try { return t.Item8.Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "return a!!.Length + c!!.Length",
                "((lines[0]!!, lines[1]!!), 3)",
                "return a.Length + b.Length + c.Length + d.Length + n + m",
                "return a!!.Length + (if b == nil { 10 } else { 0 }) + n",
                "let t (a string?, b int32, c int32, d int32, e int32, f int32, g int32, h string?) = (lines[0], 1, 2, 3, 4, 5, 6, lines[1])",
                "return t.a!!.Length + (if t.h == nil { 10 } else { 0 }) + t.g",
                "return t.Item8!!.Length + n.Item8!!.Length + (if t.Item7 == nil { 10 } else { 0 })",
                "return x8!!.Length + (if x7 == nil { 10 } else { 0 }) + x1",
                "return t.Item8!!.Length"
            }, []string{
                "Nested",
                "121",
                "NestedTyped",
                "15",
                "NestedTypedThrows",
                "-1",
                "NestedDisabled",
                "17",
                "LongDeclared",
                "18",
                "LongInferred",
                "14",
                "LongDeconstructed",
                "13",
                "LongThrows",
                "-1"
            })
    }

    /// Review of e2069117b (#5571): a `foreach` binding with a non-identity conversion
    /// records its nested declared positions, a rectangular array initializer flattens
    /// its leaf elements for both flow and emission, and a promoted collection
    /// expression coerces its elements against its promoted element contract.
    @Fact
    func Typed_ForEach_Range_Rectangular_Arrays_And_Collection_Coercion_Carry_Positions() {
        this.Check("Review28", `using System.Collections.Generic;
using System.Linq;
using ObLib;

public static class Use
{
    public static int ForEachRange(string p) { string[] lines; lines = Node.Holes(p); int n = 0; foreach (IEnumerable<string> row in new[] { lines }) { n += row.First().Length + (row.Last() == null ? 10 : 0); } return n; }
    public static int GridInferred(string p) { string[] lines; lines = Node.Holes(p); var grid = new string[,] { { lines[0], lines[1] } }; var imp = new[,] { { lines[0], lines[1] } }; return grid[0, 0].Length + imp[0, 0].Length + (grid[0, 1] == null ? 10 : 0); }
    public static int GridDeclared(string p) { string[] lines; lines = Node.Holes(p); string[,] grid; grid = new string[,] { { lines[0], lines[1] } }; return grid[0, 0].Length + (grid[0, 1] == null ? 10 : 0); }
    public static int GridThrows(string p) { string[] lines; lines = Node.Holes(p); var grid = new string[,] { { lines[0], lines[1] } }; try { return grid[0, 1].Length; } catch (System.NullReferenceException) { return -1; } }
    public static int CollectionCoercion(string p) { string[] lines; lines = Node.Holes(p); string? s = null; List<string> copy = [lines[0], s]; return copy[0].Length + (copy[1] == null ? 10 : 0); }
}`, []string{
                "for row IEnumerable[string?] in [][]string?{lines}",
                "row.First()!!.Length",
                "let grid = [1, 2]string?{lines[0], lines[1]}",
                "return grid[0, 0]!!.Length + imp[0, 0]!!.Length + (if grid[0, 1] == nil { 10 } else { 0 })",
                "var grid [,]string?",
                "grid = [1, 2]string?{lines[0], lines[1]}",
                "let copy List[string?] = List[string?]{ lines[0], s }"
            }, []string{
                "ForEachRange",
                "12",
                "GridInferred",
                "14",
                "GridDeclared",
                "12",
                "GridThrows",
                "-1",
                "CollectionCoercion",
                "12"
            })
    }

    /// Review of 98fce67c7 (#5571): nested nullable positions on a local or `foreach`
    /// variable do not make a nullable top-level container non-null, so `lines!.Length`
    /// on `string[]? lines` and dereferences of nullable `foreach` bindings with
    /// promoted elements keep their top-level `!!`.
    @Fact
    func Nullable_Containers_And_ForEach_Bindings_With_Promoted_Elements_Keep_Top_Level_Assertions() {
        this.Check("Review29", `using System.Collections.Generic;
using System.Linq;
using ObLib;

public static class Use
{
    public static int Local(string p) { bool flag = p.Length > 0; string[]? lines = flag ? Node.Holes(p) : null; return lines!.Length; }
    public static int LocalElement(string p) { bool flag = p.Length > 0; string[]? lines = flag ? Node.Holes(p) : null; return lines![0].Length; }
    public static int LocalThrows(string p) { bool flag = p.Length == 0; string[]? lines = flag ? Node.Holes(p) : null; try { return lines!.Length; } catch (System.NullReferenceException) { return -1; } }
    public static int ForEachAnnotated(string p) { string[] lines; lines = Node.Holes(p); var rows = new string[]?[] { lines }; int n = 0; foreach (string[]? row in rows) { n += row![0].Length; } foreach (var row in rows) { n += row!.Length; } foreach (IEnumerable<string>? seq in rows) { n += seq!.First().Length; } return n; }
    public static int ForEachAnnotatedThrows(string p) { string[] lines; lines = Node.Holes(p); var rows = new string[]?[] { null, lines }; try { foreach (var row in rows) { return row!.Length; } return 0; } catch (System.NullReferenceException) { return -1; } }
    public static int ForEachWidenedArray(string p) { string[] lines; lines = Node.Holes(p); var rows = new string[2][]; rows[0] = lines; rows[1] = null!; foreach (var row in rows) { if (p.Length == 0) { lines = row; } return row[0].Length; } return 0; }
    public static int ForEachJagged(string p) { string[][] j; j = Node.Jagged(p); int n = 0; foreach (var row in j) { n += row[0].Length; } return n; }
}`, []string{
                "return lines!!.Length",
                "return lines!![0]!!.Length",
                "n += row!![0]!!.Length",
                "n += row!!.Length",
                "n += seq!!.First()!!.Length",
                "return row!![0]!!.Length"
            }, []string{
                "Local",
                "2",
                "LocalElement",
                "2",
                "LocalThrows",
                "-1",
                "ForEachAnnotated",
                "6",
                "ForEachAnnotatedThrows",
                "-1",
                "ForEachWidenedArray",
                "2",
                "ForEachJagged",
                "2"
            })
    }

    /// Review of 125d853ab (#5571): an element that flows through a user-defined
    /// conversion operator obeys the operator's input parameter contract and keeps
    /// its operand positions separate from the converted result, and parenthesized
    /// tuple literals in typed deconstructions still assert their leaf elements.
    @Fact
    func User_Defined_Conversions_And_Parenthesized_Tuple_Deconstructions_Keep_Leaf_Assertions() {
        this.Check("Review30", `using System.Collections.Generic;
using ObLib;

public class Box
{
    public int N;
    public Box(string s) { N = s.Length; }
    public static implicit operator Box(string s) => new Box(s);
}

public static class Use
{
    public static int ConvertedInit(string p) { string[] lines; lines = Node.Holes(p); var list = new List<Box> { lines[0] }; list.Add(lines[0]); return list[0].N + list[1].N; }
    public static int ConvertedNullableSink(string p) { string[] lines; lines = Node.Holes(p); var list = new List<Box?> { lines[0], null }; list.Add(lines[0]); Box? b = lines[0]; return list[0]!.N + list[2]!.N + b!.N + (list[1] == null ? 10 : 0); }
    public static int ConvertedThrows(string p) { string[] lines; lines = Node.Holes(p); try { var list = new List<Box> { lines[1] }; return list[0].N; } catch (System.NullReferenceException) { return -1; } }
    public static int ParenthesizedTuple(string p) { string[] lines; lines = Node.Lines(p); (string a, string b) = ((lines[0], lines[1])); ((string c, string d), int n) = (((lines[0], lines[1])), 3); return a.Length + b.Length + c.Length + d.Length + n; }
    public static int ParenthesizedTupleThrows(string p) { string[] lines; lines = Node.Holes(p); try { (string a, string b) = ((lines[0], lines[1])); return a.Length + b.Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "let list = List[Box]{ lines[0]!! }",
                "let list = List[Box?]{ lines[0]!!, nil }",
                "list.Add(lines[0]!!)",
                "let b Box? = lines[0]!!",
                "let (a, b) = ((lines[0]!!, lines[1]!!))",
                "return a.Length + b.Length + c.Length + d.Length + n"
            }, []string{
                "ConvertedInit",
                "4",
                "ConvertedNullableSink",
                "16",
                "ConvertedThrows",
                "-1",
                "ParenthesizedTuple",
                "11",
                "ParenthesizedTupleThrows",
                "-1"
            })
    }

    /// Issue #5566: a source override or interface implementation of a metadata
    /// member states the nullable element positions that flow into it, which
    /// gsc's conformance check accepts across reference nullability.
    @Fact
    func Metadata_Overrides_And_Implementations_Promote_Source_Members() {
        this.Check("Issue5566", `using ObLib;

public class Impl : Source { public override string[] Get(string p) { return Node.Holes(p); } }
public class Fetcher : ISource { public string[] Fetch(string p) { return Node.Lines(p); } }
public class EnabledImpl : EnabledSource { public override string[] Get(string p) { return new[] { p }; } }

public static class Use
{
    public static int Direct(string p) { var impl = new Impl(); var f = new Fetcher(); var e = new EnabledImpl(); return impl.Get(p)[0].Length + f.Fetch(p)[0].Length + e.Get(p)[0].Length + (impl.Get(p)[1] == null ? 10 : 0); }
    public static int ThroughBase(string p) { Source s = new Impl(); ISource f = new Fetcher(); EnabledSource e = new EnabledImpl(); return s.Get(p)[0].Length + f.Fetch(p)[0].Length + e.Get(p)[0].Length + (s.Get(p)[1] == null ? 10 : 0); }
    public static int Throws(string p) { var impl = new Impl(); try { return impl.Get(p)[1].Length; } catch (System.NullReferenceException) { return -1; } }
}`, []string{
                "open override func Get(p string) []string? {\n        return Node.Holes(p)!!\n    }",
                "func Fetch(p string) []string? {\n        return Node.Lines(p)!!\n    }",
                "open class EnabledImpl : EnabledSource {\n    open override func Get(p string) []string {"
            }, []string{"Direct", "16", "ThroughBase", "16", "Throws", "-1"})
        let libraryPath = Path.Combine(this.directory, "Lib5541Issue5566.dll")
        let reference = MetadataReference.CreateFromFile(libraryPath)
        let enabledOverrideTree = CSharpSyntaxTree.ParseText(
            `using ObLib; public class DirectEnabledImpl : EnabledSource { public override string[] Get(string p) { return Node.Holes(p); } }`,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "EnabledOverride.cs"
        )
        let enabledOverrideComp = CSharpCompilation.Create(
            "Use5541EnabledOverride",
            []SyntaxTree{enabledOverrideTree},
            CSharpProjectLoader.RuntimeReferences().Append(reference).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let enabledOverrideModel = enabledOverrideComp.GetSemanticModel(enabledOverrideTree)
        let enabledOverridePrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("EnabledOverride.cs", enabledOverrideTree, enabledOverrideModel),
                    TranslationContext(enabledOverrideComp, enabledOverrideModel, "EnabledOverride.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("open override func Get(p string) []string {", enabledOverridePrinted, StringComparison.Ordinal)
        Assert.DoesNotContain("[]string?", enabledOverridePrinted, StringComparison.Ordinal)
    }

    /// Issue #5584: nested types of generic types, generic call return aliases,
    /// deconstructed tuple call results, multi-assignment tuple deconstructions into
    /// existing storage, and classes derived from metadata generic collections.
    @Fact
    func Nested_Generic_Constructions_Generic_Return_Aliases_Tuples_And_Derived_Collections() {
        this.Check("Issue5584", `using System.Collections.Generic;
using ObLib;

public class Outer<T>
{
    public class Inner
    {
        public T Value;
        public Inner(T value) { Value = value; }
    }
}

public class MyList : List<string> { }

public class Holder { public string Name = ""; }

public static class Use
{
    static T Id<T>(T x) => x;

    static T Keep<T>(T x) where T : class => x;

    static T[] KeepElement<T>(T[] x) where T : class => x;

    static string[] Pick(string p, bool flag)
    {
        string[] other = new string[] { "a", "b" };
        if (flag) { return Node.Holes(p); }
        return Id(other);
    }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] kept = new string[] { "c" };
        if (flag) { return Node.Holes(p); }
        return Keep(kept);
    }

    static IReadOnlyList<string> PickConstrainedView(string p, bool flag, string[] fixedElem)
    {
        if (flag) { return Node.Holes(p); }
        if (p.Length == 0) { return KeepElement(fixedElem); }
        return KeepElement(fixedElem);
    }

    static (string[], int) Pair(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        return (lines, 2);
    }

    public static int Nested(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        return new Outer<string>.Inner(lines[0]).Value.Length + (new Outer<string>.Inner(lines[1]).Value == null ? 10 : 0);
    }

    public static int NestedThrows(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        try { return new Outer<string>.Inner(lines[1]).Value.Length; } catch (System.NullReferenceException) { return -1; }
    }

    public static int Indirect(string p)
    {
        string[] fixedElem = new string[] { "d" };
        var view = PickConstrainedView("", false, fixedElem);
        int sameAlias = object.ReferenceEquals(view, fixedElem) ? 1 : 0;
        return Pick(p, false).Length + (Pick(p, true)[1] == null ? 10 : 0) + PickConstrained(p, false).Length + sameAlias;
    }

    public static int TupleCall(string p)
    {
        var (x, n) = Pair(p);
        return (x[1] == null ? n : 0) + x[0].Length;
    }

    public static int TupleCallThrows(string p)
    {
        var (x, _) = Pair(p);
        try { return x[1].Length; } catch (System.NullReferenceException) { return -1; }
    }

    public static int MultiAssign(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        string[] arr = new string[1];
        string a = "";
        var h = new Holder();
        var list = new List<string> { "" };
        var promoted = new List<string>(lines);
        int i;
        (arr[0], i) = (lines[0], 1);
        (a, i) = (lines[0], 2);
        (h.Name, i) = (lines[0], 3);
        (list[0], i) = (lines[0], 4);
        (promoted[0], i) = (lines[1], 5);
        return arr[0].Length + a.Length + h.Name.Length + list[0].Length + (promoted[0] == null ? 10 : 0) + i;
    }

    public static int MultiAssignThrows(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        string a = "";
        int i;
        try { (a, i) = (lines[1], 1); return a.Length + i; } catch (System.NullReferenceException) { return -1; }
    }

    public static int DerivedList(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        var l = new MyList();
        l.Add(lines[0]);
        l[0] = lines[0];
        return l[0].Length;
    }

    public static int DerivedListThrows(string p)
    {
        string[] lines;
        lines = Node.Holes(p);
        var l = new MyList();
        try { l.Add(lines[1]); return l[0].Length; } catch (System.NullReferenceException) { return -1; }
    }
}`, []string{
                "Outer[string?].Inner(lines[0]).Value!!.Length",
                "Outer[string?].Inner(lines[1]).Value == nil",
                "let other []string? = []string?{\"a\", \"b\"}",
                "let kept []string? = []string?{\"c\"}",
                "let fixedElem = []string{\"d\"}",
                "private func Pair(p string) ([]string?, int32)",
                "let (x, n) = Pair(p)",
                "return (if x[1] == nil { n } else { 0 }) + x[0]!!.Length",
                "arr[0], i = lines[0]!!, 1",
                "a, i = lines[0]!!, 2",
                "h.Name, i = lines[0]!!, 3",
                "list[0], i = lines[0]!!, 4",
                "promoted[0], i = lines[1], 5",
                "l.Add(lines[0]!!)",
                "l[0] = lines[0]!!",
                "return l[0].Length"
            }, []string{
                "Nested",
                "12",
                "NestedThrows",
                "-1",
                "Indirect",
                "14",
                "TupleCall",
                "4",
                "TupleCallThrows",
                "-1",
                "MultiAssign",
                "23",
                "MultiAssignThrows",
                "-1",
                "DerivedList",
                "2",
                "DerivedListThrows",
                "-1"
            })
    }

    /// Issue #6264: a private compilation-local generic helper (`KeepElement<T> where T : class`)
    /// whose body never dereferences `T` as non-null safely relaxes `class` -> `class?` so
    /// `KeepElement(fixedElem)` compiles cleanly and preserves exact C# alias identity.
    /// An exported `public` helper (`PublicKeepElement`) and a private helper whose body
    /// dereferences `T` (`DerefElement`) remain signature-preserving and report explicit `GS0155`.
    @Fact
    func Constrained_Generic_Array_Return_Into_Promoted_Slice_Relaxes_Private_Helper_And_Preserves_Public_Contract() {
        this.Check("ConstrainedPrivateRelax", `using ObLib;

public static class Use
{
    static T Keep<T>(T x) where T : class => x;
    static T[] KeepElement<T>(T[] x) where T : class => x;

    static string[] PickConstrained(string p, bool flag)
    {
        string[] kept = new string[] { "c" };
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        if (p.Length == 0) { return KeepElement(fixedElem); }
        return Keep(kept);
    }

    public static int Run(string p)
    {
        string[] fixedElem = new string[] { p };
        var aliased = KeepElement(fixedElem);
        int sameAlias = object.ReferenceEquals(aliased, fixedElem) ? 1 : 0;
        return PickConstrained("", false)[0].Length + (PickConstrained(p, true)[1] == null ? 10 : 0) + PickConstrained(p, false)[0].Length + sameAlias;
    }
}`, []string{
                "private func Keep[T class](x T) T",
                "private func KeepElement[T class?](x []T) []T",
                "let kept []string? = []string?{\"c\"}",
                "let fixedElem []string? = []string?{\"d\"}",
                "return KeepElement[string?](fixedElem)"
            }, []string{"Run", "13"})

        // Exported `public` generic helper and dereferencing private helper keep `where T : class`
        // and report explicit `GS0155`.
        Directory.CreateDirectory(this.directory)
        let libraryPath = Path.Combine(this.directory, "Lib5541ConstrainedAlias.dll")
        let library = CSharpCompilation.Create(
            "Lib5541ConstrainedAlias",
            []SyntaxTree{CSharpSyntaxTree.ParseText(LibrarySource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let libraryEmit = library.Emit(libraryPath)
        Assert.True(libraryEmit.Success, string.Join(Environment.NewLine, libraryEmit.Diagnostics))

        for source in[]string{`using ObLib;

public static class Use
{
    public static T[] PublicKeepElement<T>(T[] x) where T : class => x;

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return PublicKeepElement(fixedElem);
    }
}`, `using ObLib;

public static class Use
{
    static T[] DerefElement<T>(T[] x) where T : class { _ = x[0].ToString(); return x; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return DerefElement(fixedElem);
    }
}`, `using ObLib;

public static class Use
{
    static T[] ForEachConvertElement<T>(T[] xs) where T : class { foreach (object x in xs) _ = x.ToString(); return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return ForEachConvertElement(fixedElem);
    }
}`, `using ObLib;

public static class Use
{
    sealed class NeedsClass<U> where U : class { }

    static T[] TypeOfConstrained<T>(T[] xs) where T : class { _ = typeof(NeedsClass<T>); return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return TypeOfConstrained(fixedElem);
    }
}`, `using System;
using ObLib;

public static class Use
{
    static void NeedsClass<U>(U value) where U : class { _ = value.ToString(); }

    static T[] MethodGroupConstrained<T>(T[] xs) where T : class { Action<T> f = NeedsClass<T>; _ = f; return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return MethodGroupConstrained(fixedElem);
    }
}`, `using System.Collections.Generic;
using ObLib;

public static class Use
{
    static T[] CovariantObjectView<T>(T[] xs) where T : class { IEnumerable<object> view = xs; _ = view; return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return CovariantObjectView(fixedElem);
    }
}`, `using System;
using ObLib;

public static class Use
{
    static T[] MixedFuncView<T>(T[] xs) where T : class { Func<T, T> id = x => x; Func<T, object> view = id; _ = view; return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return MixedFuncView(fixedElem);
    }
}`, `using System;
using ObLib;

public static class Use
{
    static T[] ContravariantAction<T>(T[] xs) where T : class { Action<object> a = _ => { }; Action<T> b = a; _ = b; return xs; }

    static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return ContravariantAction(fixedElem);
    }
}`, `using ObLib;

public static class Use
{
    sealed class NeedsClass<U> where U : class { }

    unsafe static T[] FnPtrConstrained<T>(T[] xs, delegate*<NeedsClass<T>, void> unused) where T : class => xs;

    unsafe static string[] PickConstrained(string p, bool flag)
    {
        string[] fixedElem = new string[] { "d" };
        if (flag) { return Node.Holes(p); }
        return FnPtrConstrained(fixedElem, null);
    }
}`} {
            let tree = CSharpSyntaxTree.ParseText(
                source,
                CSharpParseOptions(LanguageVersion.Latest),
                path: "Snippet.cs"
            )
            let consumer = CSharpCompilation.Create(
                "Use5541ConstrainedAlias",
                []SyntaxTree{tree},
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromFile(libraryPath))
                    .ToImmutableArray(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
                    .WithNullableContextOptions(NullableContextOptions.Enable)
                    .WithAllowUnsafe(true)
            )
            let model = consumer.GetSemanticModel(tree)
            let document = LoadedDocument("Snippet.cs", tree, model)
            let printed = GSharpPrinter
                .Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        document,
                        TranslationContext(consumer, model, document.FilePath)
                    )
                )
                .Replace("\r\n", "\n")
            Assert.DoesNotContain("class?", printed, StringComparison.Ordinal)
            Assert.Contains("let fixedElem = []string{\"d\"}", printed, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            let compilation = GCompilation(resolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(printed))})
            compilation.IsLibrary = true
            using let peStream = MemoryStream()
            let emit = compilation.Emit(
                peStream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "Use5541ConstrainedAlias"
            )
            Assert.False(emit.Success)
            Assert.Contains(
                emit.Diagnostics,
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0155" && d.Message.Contains(
                    "[]string",
                    StringComparison.Ordinal
                ) &&
                    d.Message.Contains("[]string?", StringComparison.Ordinal)
            )
        }
    }

    /// Issue #6264: a compilation-local private helper returning `List<string[]>` whose
    /// callers all accept `List[[]string?]` (including covariant `IEnumerable<string?[]>`
    /// sinks and conditional/switch arms) widens its return type and initializer cleanly
    /// while preserving reference aliasing. Public helpers and helpers with strict
    /// non-null callers remain signature-preserving and report explicit `GS0155`.
    @Fact
    func Private_Helper_Return_Widens_For_Covariant_Nested_Invariance_While_Public_And_Strict_Callers_Stay_Preserved() {
        this.Check("Issue6264Rows", `using System.Collections.Generic;
using System.Linq;

public static class Use
{
    static int Count(IEnumerable<string?[]> xs)
    {
        int total = 0;
        foreach (var row in xs) { row[0] = null; total += row.Length + (row[0] == null ? 10 : 0); }
        return total;
    }

    static List<string[]> Rows(string p) => new List<string[]> { new[] { p } };

    public static int DirectMethod(string p) { IEnumerable<string?[]> xs = Rows(p); return Count(xs); }
    public static int DirectArg(string p) => Count(Rows(p));
    public static int MethodResult(string p) { IEnumerable<string?[]> xs = p.Length > 0 ? Rows(p) : Enumerable.Empty<string[]>(); return Count(xs); }
    public static int MethodResultEmpty(string p) { IEnumerable<string?[]> xs = p.Length == 0 ? Rows(p) : Enumerable.Empty<string[]>(); return Count(xs) + 100; }
    public static int SwitchResult(string p) { IEnumerable<string?[]> xs = p.Length switch { 0 => Enumerable.Empty<string[]>(), _ => Rows(p) }; return Count(xs); }
}`, []string{
                "private func Rows(p string) List[[]string?]",
                "List[[]string?]{ []string?{p} }",
                "let xs IEnumerable[[]string?] = Rows(p)"
            }, []string{
                "DirectMethod",
                "11",
                "DirectArg",
                "11",
                "MethodResult",
                "11",
                "MethodResultEmpty",
                "100",
                "SwitchResult",
                "11"
            })

        // Public helper and private helper with a strict exported caller remain unwidened
        // and report explicit `GS0155`.
        for source in[]string{`using System.Collections.Generic;

public static class Use
{
    public static List<string[]> PublicRows(string p) => new List<string[]> { new[] { p } };
    public static IEnumerable<string?[]> ReadPublic(string p) => PublicRows(p);
}`, `using System.Collections.Generic;

public static class Use
{
    static List<string[]> SharedRows(string p) => new List<string[]> { new[] { p } };
    public static List<string[]> ExportStrict(string p) => SharedRows(p);
    public static IEnumerable<string?[]> AlsoCovariant(string p) => SharedRows(p);
}`, `using System.Collections.Generic;

public static class Use
{
    public static List<string[]> PublicRows(string p) => new List<string[]> { new[] { p } };
    static List<string[]> WrapPublic(string p) => PublicRows(p);
    public static IEnumerable<string?[]> UseWrap(string p) => WrapPublic(p);
}`, `using System.Collections.Generic;

public static class ListExt
{
    public static int Count(this List<string[]> xs) => xs.Count;
}

public static class Use
{
    static List<string[]> ExtRows(string p) => new List<string[]> { new[] { p } };
    public static int UseExt(string p) => ExtRows(p).Count();
    public static IEnumerable<string?[]> AlsoCovariant(string p) => ExtRows(p);
}`} {
            let tree = CSharpSyntaxTree.ParseText(
                source,
                CSharpParseOptions(LanguageVersion.Latest),
                path: "Snippet.cs"
            )
            let consumer = CSharpCompilation.Create(
                "Use6264RowsBoundary",
                []SyntaxTree{tree},
                CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let model = consumer.GetSemanticModel(tree)
            let document = LoadedDocument("Snippet.cs", tree, model)
            let printed = GSharpPrinter
                .Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        document,
                        TranslationContext(consumer, model, document.FilePath)
                    )
                )
                .Replace("\r\n", "\n")
            using let resolver = ReferenceResolver.WithReferences([]string{})
            let compilation = GCompilation(resolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(printed))})
            compilation.IsLibrary = true
            using let peStream = MemoryStream()
            let emit = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: "Use6264RowsBoundary")
            Assert.False(emit.Success)
            Assert.Contains(
                emit.Diagnostics,
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0155" && d.Message.Contains(
                    "List[[]string]",
                    StringComparison.Ordinal
                ) &&
                    d.Message.Contains("IEnumerable[[]string?]", StringComparison.Ordinal)
            )
        }

        // A private `List<string>` helper with an `IEnumerable<object>` caller must stay
        // `List[string]` rather than widening to `List[string?]` and breaking `IEnumerable[object]`.
        const objCallerSource = `using System.Collections.Generic;

public static class Use
{
    static List<string> Items() => new List<string> { "x" };
    public static IEnumerable<object> AsObjects() => Items();
    public static List<string?> AsNullableList() => Items();
}`
        let objTree = CSharpSyntaxTree.ParseText(
            objCallerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "ObjCaller.cs"
        )
        let objComp = CSharpCompilation.Create(
            "Use6264ObjCaller",
            []SyntaxTree{objTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let objModel = objComp.GetSemanticModel(objTree)
        let objDoc = LoadedDocument("ObjCaller.cs", objTree, objModel)
        let objPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    objDoc,
                    TranslationContext(objComp, objModel, objDoc.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("private func Items() List[string]", objPrinted, StringComparison.Ordinal)
        using let objResolver = ReferenceResolver.WithReferences([]string{})
        let objGComp = GCompilation(objResolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(objPrinted))})
        objGComp.IsLibrary = true
        using let objPe = MemoryStream()
        let objEmit = objGComp.Emit(objPe, pdbStream: nil, refStream: nil, assemblyName: "Use6264ObjCaller")
        Assert.False(objEmit.Success)
        Assert.Contains(
            objEmit.Diagnostics,
            (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0155" && d.Message.Contains(
                "List[string]",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("List[string?]", StringComparison.Ordinal)
        )

        // Nested dictionary value initialized from an external strict `string[]` method must
        // not widen `Rows()` (the dictionary value at position `0.1.0` cannot be adapted).
        const dictStrictSource = `using System.Collections.Generic;

public static class External
{
    public static string[] Strict() => new[] { "x" };
}

public static class Use
{
    static List<Dictionary<int, string[]>> Rows() => new List<Dictionary<int, string[]>> { new Dictionary<int, string[]> { { 1, External.Strict() } } };
    public static IEnumerable<Dictionary<int, string?[]>> View() => Rows();
}`
        let dictTree = CSharpSyntaxTree.ParseText(
            dictStrictSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "DictStrict.cs"
        )
        let dictComp = CSharpCompilation.Create(
            "Use6264DictStrict",
            []SyntaxTree{dictTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let dictModel = dictComp.GetSemanticModel(dictTree)
        let dictDoc = LoadedDocument("DictStrict.cs", dictTree, dictModel)
        let dictPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    dictDoc,
                    TranslationContext(dictComp, dictModel, dictDoc.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("private func Rows() List[Dictionary[int32, []string]]", dictPrinted, StringComparison.Ordinal)
        using let dictResolver = ReferenceResolver.WithReferences([]string{})
        let dictGComp = GCompilation(dictResolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(dictPrinted))})
        dictGComp.IsLibrary = true
        using let dictPe = MemoryStream()
        let dictEmit = dictGComp.Emit(dictPe, pdbStream: nil, refStream: nil, assemblyName: "Use6264DictStrict")
        Assert.False(dictEmit.Success)
        Assert.Contains(dictEmit.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0155")

        // A non-scalar `.Count` property (`Box<T>.Count` returning `T`) must not take the
        // scalar-property shortcut and widen `Rows()` when a strict caller consumes `Rows().Count`.
        const nonScalarCountSource = `public sealed class Box<T>
{
    public T Count { get; }
    public Box(T value) { Count = value; }
}

public static class External
{
    public static int Take(string[] xs) => xs.Length;
}

public static class Use
{
    static Box<string[]> Rows() => new Box<string[]>(new[] { "x" });
    public static int ReadStrict() => External.Take(Rows().Count);
    public static Box<string?[]> AsWidened() => Rows();
}`
        let boxTree = CSharpSyntaxTree.ParseText(
            nonScalarCountSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "NonScalarCount.cs"
        )
        let boxComp = CSharpCompilation.Create(
            "Use6264NonScalarCount",
            []SyntaxTree{boxTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let boxModel = boxComp.GetSemanticModel(boxTree)
        let boxDoc = LoadedDocument("NonScalarCount.cs", boxTree, boxModel)
        let boxPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    boxDoc,
                    TranslationContext(boxComp, boxModel, boxDoc.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("private func Rows() Box[[]string]", boxPrinted, StringComparison.Ordinal)
        using let boxResolver = ReferenceResolver.WithReferences([]string{})
        let boxGComp = GCompilation(boxResolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(boxPrinted))})
        boxGComp.IsLibrary = true
        using let boxPe = MemoryStream()
        let boxEmit = boxGComp.Emit(boxPe, pdbStream: nil, refStream: nil, assemblyName: "Use6264NonScalarCount")
        Assert.False(boxEmit.Success)
        Assert.Contains(
            boxEmit.Diagnostics,
            (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError &&
                (d.Id == "GS0155" || d.Id == "GS0490") &&
                d.Message.Contains("Box[[]string]", StringComparison.Ordinal) && d.Message.Contains(
                "Box[[]string?]",
                StringComparison.Ordinal
            )
        )

        // A private generic helper called with a local initialized from an external strict
        // `string[]` method must neither relax `where T : class` nor promote `xs` to `[]string?`.
        const unadaptableArgSource = `public static class External
{
    public static string[] Strict() => new[] { "x" };
}

public static class Use
{
    static T[] Keep<T>(T[] xs) where T : class => xs;

    public static string?[] Run()
    {
        string[] xs = External.Strict();
        string?[] ys = Keep(xs);
        return ys;
    }
}`
        let argTree = CSharpSyntaxTree.ParseText(
            unadaptableArgSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "UnadaptableArg.cs"
        )
        let argComp = CSharpCompilation.Create(
            "Use6264UnadaptableArg",
            []SyntaxTree{argTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let argModel = argComp.GetSemanticModel(argTree)
        let argDoc = LoadedDocument("UnadaptableArg.cs", argTree, argModel)
        let argPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    argDoc,
                    TranslationContext(argComp, argModel, argDoc.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.DoesNotContain("class?", argPrinted, StringComparison.Ordinal)
        Assert.Contains("let xs = External.Strict()", argPrinted, StringComparison.Ordinal)

        // A returned local mutated via `xs.Add(External.Strict())` cannot adapt its added element,
        // so `Rows()` must remain `List[[]string]`.
        const mutatedLocalSource = `using System.Collections.Generic;

public static class External
{
    public static string[] Strict() => new[] { "x" };
}

public static class Use
{
    static List<string[]> Rows()
    {
        var xs = new List<string[]>();
        xs.Add(External.Strict());
        return xs;
    }

    public static IEnumerable<string?[]> View() => Rows();
}`
        let mutTree = CSharpSyntaxTree.ParseText(
            mutatedLocalSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "MutatedLocal.cs"
        )
        let mutComp = CSharpCompilation.Create(
            "Use6264MutatedLocal",
            []SyntaxTree{mutTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let mutModel = mutComp.GetSemanticModel(mutTree)
        let mutDoc = LoadedDocument("MutatedLocal.cs", mutTree, mutModel)
        let mutPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    mutDoc,
                    TranslationContext(mutComp, mutModel, mutDoc.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("private func Rows() List[[]string]", mutPrinted, StringComparison.Ordinal)

        // Derived list subclass (`class RowsList : List<string[]> {}`), nested-lambda return
        // capture, extension `Add` method, and named-argument `Insert`/`Dictionary.Add` must all
        // stay unwidened.
        for source in[]string{`using System.Collections.Generic;

public sealed class RowsList : List<string[]> { }

public static class Use
{
    static List<string[]> Rows() => new RowsList();
    public static IEnumerable<string?[]> View() => Rows();
}`, `using System;
using System.Collections.Generic;

public static class Use
{
    static Func<List<string[]>>? Saved;

    static List<string[]> Rows()
    {
        var xs = new List<string[]>();
        Saved = () => { return xs; };
        return xs;
    }

    public static IEnumerable<string?[]> View() => Rows();
}`, `using System.Collections.Generic;

public static class ArrayExt
{
    public static void Add(this string[][] xs, string[] row) { }
}

public static class Use
{
    static string[][] Rows()
    {
        var xs = new string[][] { new[] { "a" } };
        xs.Add(new[] { "b" });
        return xs;
    }

    public static IEnumerable<string?[]> View() => Rows();
}`, `using System.Collections.Generic;

public static class External
{
    public static string[] Strict() => new[] { "x" };
}

public static class Use
{
    static List<string[]> Rows()
    {
        var xs = new List<string[]>();
        xs.Insert(item: External.Strict(), index: 0);
        return xs;
    }

    public static IEnumerable<string?[]> View() => Rows();
}`, `using System.Collections.Generic;

public static class External
{
    public static string[] Strict() => new[] { "x" };
}

public static class Use
{
    static Dictionary<int, string[]> Rows()
    {
        var xs = new Dictionary<int, string[]>();
        xs.Add(value: External.Strict(), key: 1);
        return xs;
    }

    public static Dictionary<int, string?[]> View() => Rows();
}`} {
            let guardTree = CSharpSyntaxTree.ParseText(
                source,
                CSharpParseOptions(LanguageVersion.Latest),
                path: "GuardSnippet.cs"
            )
            let guardComp = CSharpCompilation.Create(
                "Use6264Guards",
                []SyntaxTree{guardTree},
                CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let guardModel = guardComp.GetSemanticModel(guardTree)
            let guardDoc = LoadedDocument("GuardSnippet.cs", guardTree, guardModel)
            let guardPrinted = GSharpPrinter
                .Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        guardDoc,
                        TranslationContext(guardComp, guardModel, guardDoc.FilePath)
                    )
                )
                .Replace("\r\n", "\n")
            Assert.DoesNotContain("private func Rows() List[[]string?]", guardPrinted, StringComparison.Ordinal)
            Assert.DoesNotContain("private func Rows() [][]string?", guardPrinted, StringComparison.Ordinal)
            Assert.DoesNotContain(
                "private func Rows() Dictionary[int32, []string?]",
                guardPrinted,
                StringComparison.Ordinal
            )
        }
    }

    /// PR #6265 review (Copilot 3): by-ref type-parameter detection uses
    /// symbol-aware `MentionsTypeParameter`, not `ToDisplayString().Contains(tp.Name)`,
    /// so `ref Task<U>` does not suppress promotion of an unrelated `T` (`Make<T, U>`),
    /// while a real `ref T` parameter remains protected and renaming `T` to `TT`
    /// behaves identically.
    @Fact
    func Generic_Call_With_Unrelated_ByRef_Type_Parameter_Promotes_NonByRef_Type_Parameter() {
        this.Check("ReviewByRefSymbol", `using System.Threading.Tasks;
using ObLib;

public static class Use
{
    static T[] Make<T, U>(T value, ref Task<U> pending) => new T[] { value };
    static TT[] MakeRenamed<TT, U>(TT value, ref Task<U> pending) => new TT[] { value };
    static T ReadRef<T>(ref T slot) => slot;

    public static int Run(string p)
    {
        Task<int> pending = Task.FromResult(1);
        string[] lines = Node.Holes(p);
        string[] a = Make("a", ref pending);
        string[] b = MakeRenamed("b", ref pending);
        lines = a;
        lines = b;
        string[] nonNullSlot = new string[] { "c" };
        string[] same = ReadRef(ref nonNullSlot);
        return lines[0].Length + same[0].Length + pending.Result;
    }
}`, []string{
                "Make[string?, int32](\"a\", &pending)",
                "MakeRenamed[string?, int32](\"b\", &pending)",
                "let same = ReadRef(&nonNullSlot)"
            }, []string{"Run", "3"})
    }

    /// PR #6265 round-3 review (Copilot 2 & 3): explicit generic call return-sink
    /// inference respects `where T : class` (keeps `Make[string]` while still allowing
    /// nested `Keep[[]string?]`), and an unreassigned `var` local initialized by an
    /// explicit nullable cast `(string?[]?)obj` preserves its outer `?`.
    @Fact
    func Explicit_Constrained_TypeArg_And_NullableCast_InferredContainerLocal_PreserveContracts() {
        this.Check("ReviewRound3Contracts", `using System.Collections.Generic;
using ObLib;

public static class Use
{
    static T Keep<T>(T value) where T : class => value;
    static IReadOnlyList<T> MakeView<T>(T value) where T : class => new T[] { value };

    public static int Run(string p)
    {
        string[] lines = Node.Holes(p);
        string[] kept = Keep<string[]>(new string[] { "a" });
        lines = kept;
        IReadOnlyList<string?> view = MakeView<string>("b");
        object? boxed = p.Length == 0 ? null : lines;
        var maybeLines = (string?[]?)boxed;
        int len = maybeLines == null ? 0 : (maybeLines[0] ?? "").Length;
        return len + view.Count;
    }

    public static int RunNull(string p)
    {
        object? boxed = null;
        var maybeLines = (string?[]?)boxed;
        return maybeLines == null ? 1 : (maybeLines[0] ?? "").Length;
    }
}`, []string{
                "Keep[[]string?]([]string?{\"a\"})",
                "MakeView[string](\"b\")",
                "let maybeLines []?string? ="
            }, []string{"Run", "2", "RunNull", "1"})
    }

    /// PR #6265 round-4 review (01f30c4c & Copilot TxJ_): generic method return-sink
    /// promotion validates dependent type-parameter bounds against the complete
    /// substituted candidate vector (including enclosing type parameters and sibling
    /// method parameters), suppressing `TOp?` when the actual bounding argument is
    /// non-null while preserving legal nullable bounds and jointly promoted pairs.
    @Fact
    func Dependent_Method_Bounds_Validate_Complete_Candidate_Vector_Against_Imported_Metadata() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
using System.Collections.Generic;

namespace DepApi;

public class Base
{
    public string Tag = "";
}

public class Derived : Base { }

public static class Api
{
    public static IEnumerable<TOp> View<TBase, TOp>(TOp value)
        where TBase : class?
        where TOp : TBase
        => new[] { value };

    public static IList<TOp> MakeList<TBase, TOp>(TOp value)
        where TBase : class?
        where TOp : TBase
        => new List<TOp> { value };

    public static IEnumerable<TOp> StrictView<TBase, TOp>(TOp value)
        where TBase : class
        where TOp : TBase
        => new[] { value };

    public static (TBase, IList<TOp>) MakePair<TBase, TOp>(TBase b, TOp op)
        where TBase : class?
        where TOp : TBase
        => (b, new List<TOp> { op });

    public static TOp[] MakeArray<TBase, TOp>(TBase key, TOp value)
        where TBase : class?
        where TOp : TBase
        => new[] { value };
}

public class GenericBox<TBase> where TBase : class?
{
    public IEnumerable<TOp> View<TOp>(TOp value) where TOp : TBase => new[] { value };
}
`
        let producerPath = Path.Combine(this.directory, "DepApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "DepApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using DepApi;

public static class Use
{
    static IEnumerable<Derived?> RunView(Derived value) => Api.View<Base, Derived>(value);
    static IList<Derived?> RunNullableBoundList(Derived value) => Api.MakeList<Base?, Derived>(value);
    static IEnumerable<Derived?> RunStrictView(Derived value) => Api.StrictView<Base, Derived>(value);
    static (Base?, IList<Derived?>) RunJointPair(Base b, Derived d) => Api.MakePair<Base, Derived>(b, d);
    static IEnumerable<Derived?> RunBoxView(GenericBox<Base> box, Derived value) => box.View<Derived>(value);
    static Derived?[] RunInferredNullableBound(Base? key, Derived value) => Api.MakeArray(key, value);

    public static int Verify(string p)
    {
        var d = new Derived { Tag = p };
        var v = RunView(d).First();
        var list = RunNullableBoundList(d);
        list.Add(null);
        var strict = RunStrictView(d).First();
        var pair = RunJointPair(d, d);
        var box = new GenericBox<Base>();
        var boxed = RunBoxView(box, d).First();
        var arr = RunInferredNullableBound(d, d);
        int same = (object.ReferenceEquals(v, d) ? 1 : 0)
            + (object.ReferenceEquals(list[0], d) ? 1 : 0)
            + (list[1] == null ? 1 : 0)
            + (object.ReferenceEquals(strict, d) ? 1 : 0)
            + (object.ReferenceEquals(pair.Item1, d) ? 1 : 0)
            + (object.ReferenceEquals(pair.Item2[0], d) ? 1 : 0)
            + (object.ReferenceEquals(boxed, d) ? 1 : 0)
            + (object.ReferenceEquals(arr[0], d) ? 1 : 0);
        return same * 10 + v!.Tag.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseDepApiCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseDepApiCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("Api.View[Base, Derived](value)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Api.View[Base, Derived?]", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeList[Base?, Derived?](value)", printed, StringComparison.Ordinal)
        Assert.Contains("Api.StrictView[Base, Derived](value)", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakePair[Base?, Derived?](b, d)", printed, StringComparison.Ordinal)
        Assert.Contains("box.View[Derived](value)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("box.View[Derived?]", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeArray[Base?, Derived?](key, value)", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseDepApiGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Verify")
        Assert.Equal("82", expected)
        Assert.Equal(expected, Invoke(translated, "Verify"))

        // Inferred non-null sibling bound control (Copilot TxJ_): `Make<TBase, T>(TBase key, T value)
        // where T : TBase` returning `T[]` into `string?[]` with non-null `object` key must NOT emit
        // constraint-violating `Make[object, string?]`.
        const inferredNonNullBoundSource = `public static class UseInferred
{
    static T[] Make<TBase, T>(TBase key, T value) where T : TBase => new[] { value };
    static string?[] Run(object key, string value) => Make(key, value);
}`
        let inferredTree = CSharpSyntaxTree.ParseText(
            inferredNonNullBoundSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "InferredBound.cs"
        )
        let inferredComp = CSharpCompilation.Create(
            "UseInferredBound",
            []SyntaxTree{inferredTree},
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let inferredModel = inferredComp.GetSemanticModel(inferredTree)
        let inferredPrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("InferredBound.cs", inferredTree, inferredModel),
                    TranslationContext(inferredComp, inferredModel, "InferredBound.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.DoesNotContain("Make[object, string?]", inferredPrinted, StringComparison.Ordinal)
    }

    /// PR #6265 round-4 review (Copilot TxKI): outer covariant interface return types
    /// (`IEnumerable<List<T>>`, `IEnumerable<T[]>`) must retain inferred return-sink
    /// promotion when the nullable sink position crosses a nested invariant container,
    /// while direct covariant `IEnumerable<T>` returns still skip unnecessary promotion.
    @Fact
    func Covariant_Interface_Wrapping_Nested_Mutable_Container_Retains_Inferred_Return_Sink_Promotion() {
        this.Check("ReviewRound4CovariantNested", `using System.Collections.Generic;
using System.Linq;
using ObLib;

public static class Use
{
    static IEnumerable<List<T>> MakeLists<T>(T x) => new[] { new List<T> { x } };
    static IEnumerable<T[]> MakeArrays<T>(T x) => new[] { new[] { x } };
    static IEnumerable<T> MakeSeq<T>(T x) => new[] { x };
    static IEnumerable<string?> MakeView(string p) => MakeSeq(p);

    public static int Run(string p)
    {
        IEnumerable<List<string?>> lists = MakeLists(p);
        lists.First().Add(null);
        IEnumerable<string?[]> arrays = MakeArrays(p);
        arrays.First()[0] = null;
        var seq = MakeView(p);
        return lists.First().Count + (lists.First()[1] == null ? 10 : 0) + (arrays.First()[0] == null ? 100 : 0) + seq.First()!.Length;
    }
}`, []string{"MakeLists[string?](p)", "MakeArrays[string?](p)", "-> MakeSeq(p)"}, []string{"Run", "114"})
    }

    /// PR #6265 round-4 review (Copilot TxKQ): source-declared `where T : class?`
    /// preserves nullable-reference eligibility when owner-aware promotion runs, so
    /// `new Holder<string>(...)` promotes to `Holder[string?]` for nullable returns
    /// and oblivious container storage.
    @Fact
    func Source_Nullable_Reference_Constraint_Allows_Holder_Promotion() {
        this.Check("ReviewRound4SourceClassNullable", `using ObLib;

public class Holder<T> where T : class?
{
    public T Value;
    public Holder(T value) { Value = value; }
}

public static class Use
{
    static Holder<string?> Wrap(string value) => new Holder<string>(value);

    static Holder<string> Pick(string p, bool flag)
    {
        string[] lines;
        lines = Node.Holes(p);
        if (flag) { return new Holder<string>(lines[1]); }
        return new Holder<string>(p);
    }

    public static int Run(string p)
    {
        var w = Wrap(p);
        var h1 = Pick(p, true);
        var h2 = Pick(p, false);
        return w.Value!.Length + (h1.Value == null ? 10 : 0) + h2.Value.Length;
    }
}`, []string{"class Holder[T class?]", "-> Holder[string?](value)", "return Holder[string?](p)"}, []string{"Run", "14"})
    }

    /// PR #6265 round-7 review (PRRT_kwDOCzQNb869U0BN): a nested generic collection
    /// initializer (`Outer<T>.Inner<U>` with `U = List<(string, int)>`) resolves `U`'s
    /// enclosing-inclusive index (`1`, not local `0`) via `TryGetEffectiveTypeParameterIndex`
    /// and `EffectiveTypeArguments`, recording tuple-leaf null evidence at `1.0.0`.
    @Fact
    func Nested_Generic_Collection_Initializer_Uses_Enclosing_Inclusive_Tuple_Slot_Index() {
        this.Check("ReviewRound7NestedOuterInnerTuple", `#nullable disable
using System.Collections;
using System.Collections.Generic;
using ObLib;

public class Outer<T>
{
    public class Inner<U> : IEnumerable<U>
    {
        public readonly List<U> Items = new();
        public void Add(U item) => Items.Add(item);
        public IEnumerator<U> GetEnumerator() => Items.GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => Items.GetEnumerator();
    }
}

public static class Use
{
    public static int Run(string p)
    {
        Outer<int>.Inner<List<(string, int)>> bag = new Outer<int>.Inner<List<(string, int)>>
        {
new List<(string, int)> { (null, 1), (p, 2) }
        };
        return (bag.Items[0][0].Item1 == null ? 10 : 0) + (bag.Items[0][1].Item1 ?? "").Length + bag.Items[0][1].Item2;
    }
}`, []string{
                "Outer[int32].Inner[List[(string?, int32)]]",
                "List[(string?, int32)]{ (nil, 1), (p, 2) }"
            }, []string{"Run", "14"})
    }

    /// PR #6265 round-7 review (duck 168743df4): constructed generic constraints
    /// (`where U : Base<T>?` with `Derived : Base<string>`) are validated against the
    /// complete substituted candidate vector in both anonymous-shape normalization and
    /// container/call promotions, suppressing `T -> string?` when `Derived` projects
    /// invariant `Base<string>` while allowing `DerivedNullable : Base<string?>` and
    /// covariant `IOutBase<out T>`.
    @Fact
    func Constructed_Generic_Constraint_Validates_Projected_Base_In_Candidate_Vector() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
namespace ConstructedBoundApi;

public class Base<T> { }
public class Derived : Base<string> { }
public class DerivedNullable : Base<string?> { }
public interface IOutBase<out T> { }
public class DerivedOut : IOutBase<string> { }
public interface IPair<A, B> { }
public class BothPairs : IPair<int, string>, IPair<string, string?> { }

public class Holder<T, U>
    where T : class?
    where U : Base<T>?
{
    public T? Key;
    public U? Value;
}

public class StrictHolder<T, U>
    where T : class?
    where U : Base<T>
{
    public T? Key;
    public U? Value;
}

public class OutHolder<T, U>
    where T : class?
    where U : IOutBase<T>?
{
    public T? Key;
    public U? Value;
}

public static class SiblingApi
{
    public static System.Collections.Generic.IEnumerable<T> View<T, U>(T value, U items)
        where U : System.Collections.Generic.IList<T>
        => new[] { value };

    public static System.Collections.Generic.IEnumerable<T> ViewNested<T, U>(T value, U items)
        where U : System.Collections.Generic.IEnumerable<System.Collections.Generic.IList<T>>
        => new[] { value };

    public static System.Collections.Generic.IEnumerable<T> PairView<T, U>(T value, U pair)
        where U : IPair<int, T>
        => new[] { value };
}
`
        let producerPath = Path.Combine(this.directory, "ConstructedBoundApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "ConstructedBoundApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable disable
using System.Collections.Generic;
using System.Linq;
using ConstructedBoundApi;

public static class Use
{
#nullable enable
    static IEnumerable<string?> RunView(string value, List<string> items) =>
        SiblingApi.View<string, List<string>>(value, items);

    static IEnumerable<string?> RunViewNested(string value, List<List<string>> items) =>
        SiblingApi.ViewNested<string, List<List<string>>>(value, items);

    static IEnumerable<string?> RunViewNullable(string value, List<string?> items) =>
        SiblingApi.View<string, List<string?>>(value, items);

    static IEnumerable<string?> RunViewForwarded<V>(string value, V items)
        where V : IList<string> =>
        SiblingApi.View<string, V>(value, items);

    static IEnumerable<string?> RunPairView(string value, BothPairs pair) =>
        SiblingApi.PairView<string, BothPairs>(value, pair);

#nullable disable

    public static int Run(string p)
    {
        var d = new Derived();
        var dn = new DerivedNullable();
        var dout = new DerivedOut();
        var both = new BothPairs();
        var shape = new
        {
Item = new Holder<string, Derived> { Key = p, Value = d },
Strict = new StrictHolder<string, Derived> { Key = p, Value = d },
NullableBase = new Holder<string, DerivedNullable> { Key = p, Value = dn },
OutItem = new OutHolder<string, DerivedOut> { Key = p, Value = dout }
        };
        var items = new List<string> { p };
        var nestedItems = new List<List<string>> { items };
        var nullableItems = new List<string?> { p, null };
        var v1 = RunView(p, items).First();
        var v2 = RunViewNested(p, nestedItems).First();
        var v3 = RunViewNullable(p, nullableItems).First();
        var v4 = RunViewForwarded(p, items).First();
        var v5 = RunPairView(p, both).First();
        int same = (object.ReferenceEquals(shape.Item.Value, d) ? 1 : 0)
+ (object.ReferenceEquals(shape.Strict.Value, d) ? 1 : 0)
+ (object.ReferenceEquals(shape.NullableBase.Value, dn) ? 1 : 0)
+ (object.ReferenceEquals(shape.OutItem.Value, dout) ? 1 : 0)
+ (object.ReferenceEquals(v1, p) ? 1 : 0)
+ (object.ReferenceEquals(v2, p) ? 1 : 0)
+ (object.ReferenceEquals(v3, p) ? 1 : 0)
+ (object.ReferenceEquals(v4, p) ? 1 : 0)
+ (object.ReferenceEquals(v5, p) ? 1 : 0);
        return same * 10 + shape.Item.Key.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseConstructedBoundCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseConstructedBoundCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("Holder[string, Derived?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Holder[string?, Derived?]", printed, StringComparison.Ordinal)
        Assert.Contains("StrictHolder[string, Derived]", printed, StringComparison.Ordinal)
        Assert.Contains("Holder[string?, DerivedNullable?]", printed, StringComparison.Ordinal)
        Assert.Contains("OutHolder[string?, DerivedOut?]", printed, StringComparison.Ordinal)
        Assert.Contains("SiblingApi.View[string, List[string]](value, items)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("SiblingApi.View[string?, List[string]]", printed, StringComparison.Ordinal)
        Assert.Contains(
            "SiblingApi.ViewNested[string, List[List[string]]](value, items)",
            printed,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("SiblingApi.ViewNested[string?, List[List[string]]]", printed, StringComparison.Ordinal)
        Assert.Contains("SiblingApi.View[string?, List[string?]](value, items)", printed, StringComparison.Ordinal)
        Assert.Contains("SiblingApi.View[string, V](value, items)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("SiblingApi.View[string?, V]", printed, StringComparison.Ordinal)
        Assert.Contains("SiblingApi.PairView[string, BothPairs](value, pair)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("SiblingApi.PairView[string?, BothPairs]", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseConstructedBoundGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("92", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))
    }

    /// PR #6265 review (PRRT_kwDOCzQNb869WQQY, PRRT_kwDOCzQNb869rNBG): validates full
    /// proposed nested argument shapes on both sides of generic constraints, rolling back
    /// incompatible nested promotions across anonymous storage, container promotions,
    /// enclosing type arguments, fixed nominal bounds, arrays, and nested generics while
    /// preserving legal joint nullable promotions and covariant outer / invariant inner splits.
    @Fact
    func Full_Projected_Shape_Constraint_Validation_Rolls_Back_Incompatible_Nested_Promotions() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
using System.Collections.Generic;
namespace FullShapeBoundApi;

public class Base<T> { }
public class DerivedList : Base<List<string>> { }
public class DerivedArray : Base<string[]> { }
public class DerivedNullableListElem : Base<List<string?>> { }
public interface IOutBase<out T> { }
public class DerivedOutList : IOutBase<List<string>> { }

public class Holder<T, U>
    where T : class?
    where U : Base<T>?
{
    public T? Key;
    public U? Value;
}

public class OutHolder<T, U>
    where T : class?
    where U : IOutBase<T>?
{
    public T? Key;
    public U? Value;
}

public class ListHolder<T, U>
    where T : class?
    where U : IList<T>?
{
    public T Key = default!;
    public U? Items;
}

public class StrictKeyListHolder<T, U>
    where T : class
    where U : IList<T>?
{
    public T? Key;
    public U? Items;
}

public class DirectListBound<U>
    where U : IList<string>?
{
    public U? Items;
}

public class OuterBound<T>
    where T : class?
{
    public class Inner<U>
        where U : Base<T>?
    {
        public T? Key;
        public U? Value;
    }
}

public interface IReadOnlyOuter<T> { }

public class OuterPair<A, B> : IReadOnlyOuter<A>
    where A : class?
    where B : IList<A>?
{
    public A? Key;
    public B? Items;
}

public class FixedOuterWrapper<X>
    where X : IReadOnlyOuter<string>?
{
    public X? Value;
}

public static class MethodApi
{
    public static IEnumerable<T> HoldBase<T, U>(T value, U box)
        where T : class?
        where U : Base<T>
        => new[] { value };
}

#nullable disable
public class ObliviousTextBox
{
    public List<string> Lines;
    public ObliviousTextBox(string text) { Lines = new List<string> { text }; }
}
`
        let producerPath = Path.Combine(this.directory, "FullShapeBoundApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "FullShapeBoundApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable disable
using System.Collections.Generic;
using System.Linq;
using FullShapeBoundApi;

public static class Use
{
#nullable enable
    static IEnumerable<List<string>?> RunHoldBase(List<string> items, DerivedList box) =>
        MethodApi.HoldBase<List<string>, DerivedList>(items, box);

    static ListHolder<string, List<string>> MakeJointHolder(ObliviousTextBox box) =>
        new ListHolder<string, List<string>> { Key = box.Lines[0], Items = box.Lines };
#nullable disable

    public static int Run(string p)
    {
        var items = new List<string> { p };
        var arr = new string[] { p };
        var dList = new DerivedList();
        var dArr = new DerivedArray();
        var dNullElem = new DerivedNullableListElem();
        var dOutList = new DerivedOutList();
        var shape = new
        {
JointList = new ListHolder<string, List<string>> { Key = p, Items = new List<string> { p } },
StrictList = new StrictKeyListHolder<string, List<string>> { Key = p, Items = items },
NestedBase = new Holder<List<string>, DerivedList> { Key = items, Value = dList },
NestedArray = new Holder<string[], DerivedArray> { Key = arr, Value = dArr },
NullableElemBase = new Holder<List<string>, DerivedNullableListElem>
{
    Key = new List<string> { p },
    Value = dNullElem
},
OutList = new OutHolder<List<string>, DerivedOutList> { Key = items, Value = dOutList },
FixedBound = new DirectListBound<List<string>> { Items = items },
Enclosing = new OuterBound<List<string>>.Inner<DerivedList> { Key = items, Value = dList },
NestedReval = new FixedOuterWrapper<OuterPair<string, List<string>>>
{
    Value = new OuterPair<string, List<string>> { Key = p, Items = items }
}
        };
        var jointLocal = MakeJointHolder(new ObliviousTextBox(p));
        var held = RunHoldBase(items, dList).First();
        int same = (object.ReferenceEquals(shape.JointList.Items[0], p) ? 1 : 0)
+ (object.ReferenceEquals(shape.StrictList.Items, items) ? 1 : 0)
+ (object.ReferenceEquals(shape.NestedBase.Key, items) ? 1 : 0)
+ (object.ReferenceEquals(shape.NestedArray.Key, arr) ? 1 : 0)
+ (object.ReferenceEquals(shape.NullableElemBase.Key[0], p) ? 1 : 0)
+ (object.ReferenceEquals(shape.OutList.Key, items) ? 1 : 0)
+ (object.ReferenceEquals(shape.FixedBound.Items, items) ? 1 : 0)
+ (object.ReferenceEquals(shape.Enclosing.Key, items) ? 1 : 0)
+ (object.ReferenceEquals(shape.NestedReval.Value.Items, items) ? 1 : 0)
+ (object.ReferenceEquals(held, items) ? 1 : 0)
+ (object.ReferenceEquals(jointLocal.Key, p) && object.ReferenceEquals(jointLocal.Items[0], p) ? 1 : 0);
        return same * 10 + shape.StrictList.Key.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseFullShapeBoundCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseFullShapeBoundCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("ListHolder[string?, List[string?]?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("ListHolder[string, List[string?]?]", printed, StringComparison.Ordinal)
        Assert.Contains("StrictKeyListHolder[string, List[string]?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("StrictKeyListHolder[string, List[string?]?]", printed, StringComparison.Ordinal)
        Assert.Contains("Holder[List[string], DerivedList?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Holder[List[string?], DerivedList?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Holder[List[string?]?, DerivedList?]", printed, StringComparison.Ordinal)
        Assert.Contains("Holder[[]string, DerivedArray?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Holder[[]string?, DerivedArray?]", printed, StringComparison.Ordinal)
        Assert.Contains("Holder[List[string?], DerivedNullableListElem?]", printed, StringComparison.Ordinal)
        Assert.Contains("OutHolder[List[string]?, DerivedOutList?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("OutHolder[List[string?]?, DerivedOutList?]", printed, StringComparison.Ordinal)
        Assert.Contains("DirectListBound[List[string]?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("DirectListBound[List[string?]?]", printed, StringComparison.Ordinal)
        Assert.Contains("OuterBound[List[string]].Inner[DerivedList?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("OuterBound[List[string?]].Inner[DerivedList?]", printed, StringComparison.Ordinal)
        Assert.Contains("FixedOuterWrapper[OuterPair[string, List[string]?]?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain(
            "FixedOuterWrapper[OuterPair[string, List[string?]?]?]",
            printed,
            StringComparison.Ordinal
        )
        Assert.True(printed.Contains("ListHolder[string?, List[string?]]", StringComparison.Ordinal), printed)
        Assert.Contains("MethodApi.HoldBase[List[string], DerivedList](items, box)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("MethodApi.HoldBase[List[string]?, DerivedList]", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseFullShapeBoundGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("112", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))
    }

    /// PR #6265 review (909ee1595): finite deep nested generic bounds (34 levels of
    /// invariant `IBox<T>`) and long class inheritance chains (>64 base classes) must
    /// traverse completely to the leaf without depth-cutoff false compatibility.
    @Fact
    func Deep_Nested_And_Long_Base_Chain_Constructed_Constraints_Roll_Back_Incompatible_Promotions() {
        Directory.CreateDirectory(this.directory)
        let wrapBox = (leaf string, levels int32) -> {
            let sb = System.Text.StringBuilder()
            for var i = 0; i < levels; i++ {
                sb.Append("IBox<")
            }
            sb.Append(leaf)
            for var i = 0; i < levels; i++ {
                sb.Append('>')
            }
            return sb.ToString()
        }
        let deepString = wrapBox("string", 34)
        let deepNullableString = wrapBox("string?", 34)
        let deepParam = wrapBox("T", 34)
        let producerBuilder = System.Text.StringBuilder()
        producerBuilder.AppendLine("#nullable enable")
        producerBuilder.AppendLine("using System.Collections.Generic;")
        producerBuilder.AppendLine("namespace DeepBoundApi;")
        producerBuilder.AppendLine("public interface IBox<T> { }")
        producerBuilder.AppendLine("public class DeepBox : $deepString { }")
        producerBuilder.AppendLine("public class DeepNullableBox : $deepNullableString { }")
        producerBuilder.AppendLine("public class ChainBase<T> { }")
        producerBuilder.AppendLine("public class DerivedDeepBox : ChainBase<$deepString> { }")
        producerBuilder.AppendLine(
            "public class DeepBoxHolder<T, U> where T : class? where U : ChainBase<$deepParam>? { public T? Key; public U? Value; }"
        )
        producerBuilder.AppendLine("public class Chain0 : ChainBase<string> { }")
        for var i = 1; i < 70; i++ {
            producerBuilder.AppendLine("public class Chain$i : Chain${i - 1} { }")
        }
        producerBuilder.AppendLine("public class ChainNullable0 : ChainBase<string?> { }")
        for var i = 1; i < 70; i++ {
            producerBuilder.AppendLine("public class ChainNullable$i : ChainNullable${i - 1} { }")
        }
        producerBuilder.AppendLine(
            `public class ChainHolder<T, U> where T : class? where U : ChainBase<T>? { public T? Key; public U? Value; }`
        )
        producerBuilder.AppendLine("public static class DeepApi {")
        producerBuilder.AppendLine(
            "    public static IEnumerable<T> View<T, U>(T value, U box) where U : $deepParam => new[] { value };"
        )
        producerBuilder.AppendLine(
            "    public static IEnumerable<T> ChainView<T, U>(T value, U item) where U : ChainBase<T> => new[] { value };"
        )
        producerBuilder.AppendLine("}")
        let producerPath = Path.Combine(this.directory, "DeepBoundApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "DeepBoundApi5541",
            []SyntaxTree{
                CSharpSyntaxTree.ParseText(producerBuilder.ToString(), CSharpParseOptions(LanguageVersion.Latest))
            },
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable disable
using System.Collections.Generic;
using System.Linq;
using DeepBoundApi;

public static class Use
{
#nullable enable
    static IEnumerable<string?> RunDeep(string value, DeepBox box) =>
        DeepApi.View<string, DeepBox>(value, box);

    static IEnumerable<string?> RunDeepNullable(string value, DeepNullableBox box) =>
        DeepApi.View<string, DeepNullableBox>(value, box);

    static IEnumerable<string?> RunLongChain(string value, Chain69 item) =>
        DeepApi.ChainView<string, Chain69>(value, item);
#nullable disable

    public static int Run(string p)
    {
        var deep = new DeepBox();
        var deepNull = new DeepNullableBox();
        var derivedDeep = new DerivedDeepBox();
        var c69 = new Chain69();
        var cn69 = new ChainNullable69();
        var shape = new
        {
DeepAnon = new DeepBoxHolder<string, DerivedDeepBox> { Key = p, Value = derivedDeep },
LongChain = new ChainHolder<string, Chain69> { Key = p, Value = c69 },
LongChainNullable = new ChainHolder<string, ChainNullable69> { Key = p, Value = cn69 }
        };
        var v1 = RunDeep(p, deep).First();
        var v2 = RunDeepNullable(p, deepNull).First();
        var v3 = RunLongChain(p, c69).First();
        int same = (object.ReferenceEquals(shape.DeepAnon.Value, derivedDeep) ? 1 : 0)
+ (object.ReferenceEquals(shape.LongChain.Value, c69) ? 1 : 0)
+ (object.ReferenceEquals(shape.LongChainNullable.Value, cn69) ? 1 : 0)
+ (object.ReferenceEquals(v1, p) ? 1 : 0)
+ (object.ReferenceEquals(v2, p) ? 1 : 0)
+ (object.ReferenceEquals(v3, p) ? 1 : 0);
        return same * 10 + shape.LongChain.Key.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseDeepBoundCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseDeepBoundCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("DeepApi.View[string, DeepBox](value, box)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("DeepApi.View[string?, DeepBox]", printed, StringComparison.Ordinal)
        Assert.Contains("DeepApi.View[string?, DeepNullableBox](value, box)", printed, StringComparison.Ordinal)
        Assert.Contains("DeepApi.ChainView[string, Chain69](value, item)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("DeepApi.ChainView[string?, Chain69]", printed, StringComparison.Ordinal)
        Assert.Contains("DeepBoxHolder[string, DerivedDeepBox?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("DeepBoxHolder[string?, DerivedDeepBox?]", printed, StringComparison.Ordinal)
        Assert.Contains("ChainHolder[string, Chain69?]", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("ChainHolder[string?, Chain69?]", printed, StringComparison.Ordinal)
        Assert.Contains("ChainHolder[string?, ChainNullable69?]", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseDeepBoundGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("62", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))
    }

    /// PR #6265 review (5e1689d3c): contravariant projection cycle tracking must measure
    /// structural progress so finite nested `Box<Box<T>> -> IOut<IOut<string?>>` retains
    /// valid nullable promotion while genuinely cyclic bounds still terminate and roll back.
    @Fact
    func Contravariant_Nested_Projection_Progress_Retains_Valid_Nullable_Promotion_And_Terminates_On_Cycle() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
using System.Collections.Generic;
namespace ContraProgressApi;

public interface IOut<out T> { }
public interface IIn<in T> { }
public class Box<T> : IOut<T> { }
public class ProofOne : IIn<IOut<string?>> { }
public class ProofTwo : IIn<IOut<IOut<string?>>> { }
public interface ICycIn<in T> { }
public class CycBox<T> : ICycIn<CycBox<T>> { }
public interface IMutualIn<in T> { }
public class MutualNode : IMutualIn<MutualNode> { }

public static class Api
{
    public static IList<T> MakeOne<T, U>(T value, U proof)
        where T : class?
        where U : IIn<Box<T>>
        => new List<T> { value };

    public static IList<T> MakeTwo<T, U>(T value, U proof)
        where T : class?
        where U : IIn<Box<Box<T>>>
        => new List<T> { value };

    public static IEnumerable<T> CycView<T, U>(T value, U box)
        where T : class?
        where U : ICycIn<CycBox<T>>
        => new[] { value };

    public static IEnumerable<T> MutualView<T, U>(T value, U node)
        where T : class?
        where U : IMutualIn<MutualNode>
        => new[] { value };
}
`
        let producerPath = Path.Combine(this.directory, "ContraProgressApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "ContraProgressApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using ContraProgressApi;

public static class Use
{
    static IList<string?> RunOne(string value, ProofOne proof) =>
        Api.MakeOne<string, ProofOne>(value, proof);

    static IList<string?> RunTwo(string value, ProofTwo proof) =>
        Api.MakeTwo<string, ProofTwo>(value, proof);

    static IEnumerable<string?> RunCyc(string value, CycBox<string> box) =>
        Api.CycView<string, CycBox<string>>(value, box);

    static IEnumerable<string?> RunMutual(string value, MutualNode node) =>
        Api.MutualView<string, MutualNode>(value, node);

    public static int Run(string p)
    {
        var l1 = RunOne(p, new ProofOne());
        l1.Add(null);
        var l2 = RunTwo(p, new ProofTwo());
        l2.Add(null);
        var v3 = RunCyc(p, new CycBox<string>()).First();
        var v4 = RunMutual(p, new MutualNode()).First();
        int same = (object.ReferenceEquals(l1[0], p) && l1[1] == null ? 1 : 0)
+ (object.ReferenceEquals(l2[0], p) && l2[1] == null ? 1 : 0)
+ (object.ReferenceEquals(v3, p) ? 1 : 0)
+ (object.ReferenceEquals(v4, p) ? 1 : 0);
        return same * 10 + p.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseContraProgressCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseContraProgressCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("Api.MakeOne[string?, ProofOne](value, proof)", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeTwo[string?, ProofTwo](value, proof)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Api.MakeTwo[string, ProofTwo]", printed, StringComparison.Ordinal)
        Assert.Contains("Api.CycView[string, CycBox[string]](value, box)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Api.CycView[string?, CycBox[string]]", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseContraProgressGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("42", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))
    }

    /// PR #6265 ROOT1: contravariant projection cycle guard must inspect the whole
    /// instantiated comparison pair so finite Flip/FlipPair/Fan proofs retain valid
    /// nullable promotion while expanding/oscillating polymorphic cycles terminate.
    @Fact
    func Contravariant_Flip_And_Structural_Progress_Retains_Finite_Promotions_And_Terminates_On_Expanding_Cycles() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
using System.Collections.Generic;
namespace FlipProgressApi;

public interface IIn<in T> { }
public interface IIn2<in T, in U> { }
public class Big<T> { }
public class Flip<T> : IIn<IIn<T>> { }
public class Proof : IIn<IIn<Flip<string?>>> { }
public class ProofDeep : IIn<IIn<Flip<Flip<string?>>>> { }
public class FlipPair<T, U> : IIn2<IIn2<T, U>, U> { }
public class ProofBig : IIn2<
    IIn2<FlipPair<string?, Big<Big<Big<Big<string>>>>>, Big<Big<Big<Big<string>>>>>,
    Big<Big<Big<Big<string>>>>> { }
public class Fan<T> : IIn2<IIn2<T, T>, IIn2<T, T>> { }
public class ProofFan : IIn2<IIn2<Fan<string?>, Fan<string?>>, IIn2<Fan<string?>, Fan<string?>>> { }

public static class Api
{
    public static IList<T> Make<T, U>(T value, U proof)
        where T : class?
        where U : IIn<Flip<IIn<T>>>
        => new List<T> { value };

    public static IList<T> MakeDeep<T, U>(T value, U proof)
        where T : class?
        where U : IIn<Flip<Flip<IIn<T>>>>
        => new List<T> { value };

    public static IList<T> MakeBig<T, U>(T value, U proof)
        where T : class?
        where U : IIn2<FlipPair<IIn2<T, Big<Big<Big<Big<string>>>>>, Big<Big<Big<Big<string>>>>>, Big<Big<Big<Big<string>>>>>
        => new List<T> { value };

    public static IList<T> MakeFan<T, U>(T value, U proof)
        where T : class?
        where U : IIn2<Fan<IIn2<T, T>>, Fan<IIn2<T, T>>>
        => new List<T> { value };
}
`
        let producerPath = Path.Combine(this.directory, "FlipProgressApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "FlipProgressApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable enable
using System.Collections.Generic;
using FlipProgressApi;

public static class Use
{
    static IList<string?> RunFlip(string value, Proof proof) =>
        Api.Make<string, Proof>(value, proof);

    static IList<string?> RunDeep(string value, ProofDeep proof) =>
        Api.MakeDeep<string, ProofDeep>(value, proof);

    static IList<string?> RunBig(string value, ProofBig proof) =>
        Api.MakeBig<string, ProofBig>(value, proof);

    static IList<string?> RunFan(string value, ProofFan proof) =>
        Api.MakeFan<string, ProofFan>(value, proof);

    public static int Run(string p)
    {
        var l1 = RunFlip(p, new Proof());
        l1.Add(null);
        var l2 = RunDeep(p, new ProofDeep());
        l2.Add(null);
        var l3 = RunBig(p, new ProofBig());
        l3.Add(null);
        var l4 = RunFan(p, new ProofFan());
        l4.Add(null);
        int same = (object.ReferenceEquals(l1[0], p) && l1[1] == null ? 1 : 0)
            + (object.ReferenceEquals(l2[0], p) && l2[1] == null ? 1 : 0)
            + (object.ReferenceEquals(l3[0], p) && l3[1] == null ? 1 : 0)
            + (object.ReferenceEquals(l4[0], p) && l4[1] == null ? 1 : 0);
        return same * 10 + p.Length;
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let tree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseFlipProgressCSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseFlipProgressCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumerComp.GetSemanticModel(tree)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("Consumer.cs", tree, model),
                    TranslationContext(consumerComp, model, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("Api.Make[string?, Proof](value, proof)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Api.Make[string, Proof]", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeDeep[string?, ProofDeep](value, proof)", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeBig[string?, ProofBig](value, proof)", printed, StringComparison.Ordinal)
        Assert.Contains("Api.MakeFan[string?, ProofFan](value, proof)", printed, StringComparison.Ordinal)
        let translated = this.CompileVerifyAndLoad(printed, producerPath, "UseFlipProgressGSharp")
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("42", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))

        // Expanding and mutually oscillating contravariant interface cycles (`Grow`, `OscA`/`OscB`)
        // live in their own metadata assembly because CoreCLR rejects recursive generic definitions
        // at load time; verify both cs2gs termination/rollback and gsc Conversion.Classify termination.
        const cycleApiSource = `#nullable enable
using System.Collections.Generic;
namespace CycleProgressApi;

public interface IIn<in T> { }
public class Big<T> { }
public class Grow<T> : IIn<IIn<Grow<Big<T>>>>, IIn<Grow<T>> { }
public class OscA<T> : IIn<IIn<OscB<Big<T>>>>, IIn<OscB<T>> { }
public class OscB<T> : IIn<IIn<OscA<Big<T>>>> { }

public static class CycleApi
{
    public static IEnumerable<T> GrowView<T, U>(T value, U grow)
        where T : class?
        where U : IIn<Grow<T>>
        => new[] { value };

    public static IEnumerable<T> OscView<T, U>(T value, U osc)
        where T : class?
        where U : IIn<OscB<T>>
        => new[] { value };
}
`
        let cycleApiPath = Path.Combine(this.directory, "CycleProgressApi5541.dll")
        let cycleApiComp = CSharpCompilation.Create(
            "CycleProgressApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(cycleApiSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let cycleApiEmit = cycleApiComp.Emit(cycleApiPath)
        Assert.True(cycleApiEmit.Success, string.Join(Environment.NewLine, cycleApiEmit.Diagnostics))
        const cycleSource = `#nullable enable
using System.Collections.Generic;
using CycleProgressApi;

public static class CycleUse
{
    static IEnumerable<string?> RunGrow(string value, Grow<string> grow) =>
        CycleApi.GrowView<string, Grow<string>>(value, grow);

    static IEnumerable<string?> RunOsc(string value, OscA<string> osc) =>
        CycleApi.OscView<string, OscA<string>>(value, osc);
}
`
        let cycleTree = CSharpSyntaxTree.ParseText(
            cycleSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "CycleUse.cs"
        )
        let cycleComp = CSharpCompilation.Create(
            "UseFlipCycleCSharp",
            []SyntaxTree{cycleTree},
            CSharpProjectLoader
                .RuntimeReferences()
                .Append(MetadataReference.CreateFromFile(cycleApiPath))
                .ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let cycleModel = cycleComp.GetSemanticModel(cycleTree)
        let cyclePrinted = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument("CycleUse.cs", cycleTree, cycleModel),
                    TranslationContext(cycleComp, cycleModel, "CycleUse.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("CycleApi.GrowView[string, Grow[string]](value, grow)", cyclePrinted, StringComparison.Ordinal)
        Assert.DoesNotContain("CycleApi.GrowView[string?, Grow[string]]", cyclePrinted, StringComparison.Ordinal)
        Assert.Contains("CycleApi.OscView[string, OscA[string]](value, osc)", cyclePrinted, StringComparison.Ordinal)
        Assert.DoesNotContain("CycleApi.OscView[string?, OscA[string]]", cyclePrinted, StringComparison.Ordinal)
        using let cycleResolver = ReferenceResolver.WithReferences([]string{cycleApiPath})
        let cycleGComp = GCompilation(cycleResolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(cyclePrinted))})
        cycleGComp.IsLibrary = true
        using let cyclePe = MemoryStream()
        let cycleEmit = cycleGComp.Emit(cyclePe, pdbStream: nil, refStream: nil, assemblyName: "UseFlipCycleGSharp")
        using let cycleDiag = StringWriter()
        GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(cycleDiag, cycleEmit.Diagnostics)
        Assert.True(cycleEmit.Success && cycleEmit.Diagnostics.IsEmpty, cyclePrinted + "\n" + cycleDiag.ToString())
    }

    /// PR #6265 ROOT3 (PRRT_kwDOCzQNb869wk-A): array and collection literal null seeding
    /// must verify complete expressions with the active semantic model, excluding boxed
    /// non-nullable value defaults and user-defined conversions returning non-null while
    /// retaining true null and nullable-value defaults across trees.
    @Fact
    func ArrayAndCollectionLiteralNullSeeding_ExcludesBoxingAndUserDefinedConversions() {
        Directory.CreateDirectory(this.directory)
        const producerSource = `#nullable enable
namespace ArraySeedApi;

public struct BoxStruct
{
    public int Code;
}

public sealed class Source
{
    public int Value;
}

public sealed class Target
{
    public int Tag;
    public static int Calls;

    public static explicit operator Target(string? s)
    {
        Calls++;
        return new Target { Tag = s == null ? 7 : s.Length };
    }

    public static implicit operator Target(Source? s)
    {
        Calls++;
        return new Target { Tag = s == null ? 9 : s.Value };
    }
}

public static class Api
{
    public static int AcceptObjects(object[] items) =>
        items.Length * 100 + (items[0] is int n ? n + 10 : items[0] is BoxStruct s ? s.Code + 20 : items[0] is Target t ? t.Tag + 30 : 1);

    public static int AcceptTargets(Target[] items) =>
        items.Length * 100 + items[0].Tag;

    public static int AcceptNullableObjects(object?[] items) =>
        items.Length * 10 + (items[0] == null ? 1 : 2);
}
`
        let producerPath = Path.Combine(this.directory, "ArraySeedApi5541.dll")
        let producerComp = CSharpCompilation.Create(
            "ArraySeedApi5541",
            []SyntaxTree{CSharpSyntaxTree.ParseText(producerSource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let producerEmit = producerComp.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))

        const consumerSource = `#nullable enable
using ArraySeedApi;

public static class Use
{
    static int BoxStructGeneric<T>() where T : struct =>
        Api.AcceptObjects(new object[] { (object)default(T) });

    static int BoxRefGeneric<T>() where T : class =>
        Api.AcceptNullableObjects(new object[] { (object)default(T) });

    static int BoxUnconstrainedGeneric<T>() =>
        Api.AcceptNullableObjects(new object[] { (object?)default(T) });

    public static int Run(string p)
    {
        Target.Calls = 0;
        int a = Api.AcceptObjects(new object[] { (object)default(int) });
        int b = Api.AcceptObjects(new object[] { default(int) });
        int c = Api.AcceptObjects(new object[] { (object)default(BoxStruct) });
        int d = Api.AcceptObjects(new object[] { (object)(int?)default(int) });
        int e = BoxStructGeneric<int>();
        int f = Api.AcceptTargets(new Target[] { (Target)(string?)null });
        int g = Api.AcceptObjects(new object[] { (Target)(string?)null });
        int h = Api.AcceptTargets(new Target[] { (Source?)null });
        int n1 = Api.AcceptNullableObjects(new object[] { (object)default(int?) });
        int n2 = Api.AcceptNullableObjects(new object[] { (object)default(string) });
        int n3 = Api.AcceptNullableObjects(new object[] { (object?)null });
        int n4 = BoxRefGeneric<string>();
        int n5 = BoxUnconstrainedGeneric<string>();
        int n6 = Foreign.RunCollection();
        int n7 = Foreign.RunNullCollection();
        return a + b + c + d + e + f + g + h + n1 + n2 + n3 + n4 + n5 + n6 + n7 + Target.Calls * 10000 + p.Length;
    }
}
`
        const foreignSource = `#nullable disable
using ArraySeedApi;

public static class Foreign
{
    public static int RunCollection()
    {
        object[] items = [(object)default(int)];
        return Api.AcceptObjects(items);
    }

    public static int RunNullCollection()
    {
        object[] items = [(object)default(int?)];
        return Api.AcceptNullableObjects(items);
    }
}
`
        let producerRef = MetadataReference.CreateFromFile(producerPath)
        let consumerTree = CSharpSyntaxTree.ParseText(
            consumerSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Consumer.cs"
        )
        let foreignTree = CSharpSyntaxTree.ParseText(
            foreignSource,
            CSharpParseOptions(LanguageVersion.Latest),
            path: "Foreign.cs"
        )
        let consumerComp = CSharpCompilation.Create(
            "UseArraySeedCSharp",
            []SyntaxTree{consumerTree, foreignTree},
            CSharpProjectLoader.RuntimeReferences().Append(producerRef).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let oraclePath = Path.Combine(this.directory, "UseArraySeedCSharp.dll")
        let oracleEmit = consumerComp.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let consumerModel = consumerComp.GetSemanticModel(consumerTree)
        let foreignModel = consumerComp.GetSemanticModel(foreignTree)
        let translator = CSharpToGSharpTranslator()
        let consumerPrinted = GSharpPrinter
            .Print(
                translator.TranslateDocument(
                    LoadedDocument("Consumer.cs", consumerTree, consumerModel),
                    TranslationContext(consumerComp, consumerModel, "Consumer.cs")
                )
            )
            .Replace("\r\n", "\n")
        let foreignPrinted = GSharpPrinter
            .Print(
                translator.TranslateDocument(
                    LoadedDocument("Foreign.cs", foreignTree, foreignModel),
                    TranslationContext(consumerComp, foreignModel, "Foreign.cs")
                )
            )
            .Replace("\r\n", "\n")
        Assert.Contains("Api.AcceptObjects([]object{", consumerPrinted, StringComparison.Ordinal)
        Assert.Contains("Api.AcceptTargets([]Target{", consumerPrinted, StringComparison.Ordinal)
        Assert.Contains("let items []object =", foreignPrinted, StringComparison.Ordinal)
        Assert.Contains("let items []object? =", foreignPrinted, StringComparison.Ordinal)
        let path = Path.Combine(this.directory, "UseArraySeedGSharp.dll")
        using let resolver = ReferenceResolver.WithReferences([]string{producerPath})
        let compilation = GCompilation(
            resolver,
            []GSyntaxTree{
                GSyntaxTree.Parse(GSourceText.From(consumerPrinted)),
                GSyntaxTree.Parse(GSourceText.From(foreignPrinted))
            }
        )
        compilation.IsLibrary = true
        {
            using let peStream = File.Create(path)
            let emit = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: "UseArraySeedGSharp")
            using let diagnostics = StringWriter()
            GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagnostics, emit.Diagnostics)
            Assert.True(
                emit.Success && emit.Diagnostics.IsEmpty,
                consumerPrinted + "\n---\n" + foreignPrinted + "\n" + diagnostics.ToString()
            )
        }
        let verification = IlVerifyRunner().Verify(path, []string{producerPath})
        Assert.True(verification.Status == IlVerifyStatus.Passed, verification.Output)
        Assert.Empty(verification.Errors)
        let translated = EmittedFixture.Load(path)
        let oracle = EmittedFixture.Load(oraclePath)
        let expected = Invoke(oracle, "Run")
        Assert.Equal("31091", expected)
        Assert.Equal(expected, Invoke(translated, "Run"))
    }

    @Fact
    func Transitive_Constructed_Constraint_Preserves_Arguments_With_Compiler_Gap_6296() {
        Directory.CreateDirectory(this.directory)
        let producerPath = Path.Combine(this.directory, "TransitiveBound5541.dll")
        let references = CSharpProjectLoader.RuntimeReferences()
        let producer = CSharpCompilation.Create("TransitiveBound5541", []SyntaxTree{CSharpSyntaxTree.ParseText(`
#nullable enable
using System.Collections.Generic;
namespace TransitiveBound;
public static class Api
{
    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };
}
`)}, references, CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
        let producerEmit = producer.Emit(producerPath)
        Assert.True(producerEmit.Success, string.Join(Environment.NewLine, producerEmit.Diagnostics))
        let tree = CSharpSyntaxTree.ParseText(`
#nullable enable
using System.Collections.Generic;
using System.Linq;
using TransitiveBound;
public static class Use
{
    static IEnumerable<string?> Forward<V, W>(string value, W items)
        where V : IList<string>
        where W : V => Api.View<string, W>(value, items);
    public static int Run(string value)
    {
        var items = new List<string> { value };
        return object.ReferenceEquals(Forward<List<string>, List<string>>(value, items).First(), value)
            ? value.Length : 0;
    }
}
`, path: "Consumer.cs")
        let consumer = CSharpCompilation.Create(
            "TransitiveBoundConsumer5541",
            []SyntaxTree{tree},
            references.Append(MetadataReference.CreateFromFile(producerPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let oraclePath = Path.Combine(this.directory, "TransitiveBoundConsumer5541.dll")
        let oracleEmit = consumer.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumer.GetSemanticModel(tree)
        let context = TranslationContext(consumer, model, "Consumer.cs")
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(LoadedDocument("Consumer.cs", tree, model), context)
        )
        Assert.Empty(
            context.Diagnostics.Where(
                (diagnostic TranslationDiagnostic) -> diagnostic.Severity != TranslationSeverity.Info
            )
        )
        Assert.Contains("Api.View[string, W](value, items)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Api.View[string?, W]", printed, StringComparison.Ordinal)
        Assert.Equal("2", Invoke(EmittedFixture.Load(oraclePath), "Run"))
        // G# execution remains blocked by #6296, reproduced with the published compiler and this PR.

    }

    /// Issue #5567: a coalesce whose right operand is a platform-typed element
    /// read (`Node.Holes(p)[1] ?? Node.Lines(p)[0]`, nested jagged or generic
    /// collection indexer reads) is already typed non-null by `gsc`, so cs2gs
    /// omits the redundant outer `!!` (GS0536).
    @Fact
    func Coalesce_With_Platform_Typed_Element_Read_Omits_Redundant_Outer_Assertion() {
        this.Check("Issue5567", `using ObLib;

public static class Use
{
    public static int CoalStr(string p) { string s; s = Node.Holes(p)[1] ?? Node.Lines(p)[0]; return s.Length; }
    public static int CoalJagged(string p) { string s; s = Node.Jagged(p)[0][1] ?? Node.Jagged(p)[0][0]; return s.Length; }
    public static int CoalNested(string p) { string s; s = Node.Nested(p)[0][1] ?? Node.Nested(p)[0][0]; return s.Length; }
}`, []string{
                "s = Node.Holes(p)!![1] ?? Node.Lines(p)!![0]\n",
                "s = Node.Jagged(p)!![0]!![1] ?? Node.Jagged(p)!![0]!![0]\n",
                "s = Node.Nested(p)!![0]!![1] ?? Node.Nested(p)!![0]!![0]\n"
            }, []string{"CoalStr", "2", "CoalJagged", "2", "CoalNested", "2"})
    }

    // Translates the C#, checks the printed form, compiles and verifies the G#, and
    // compares each named method with the C# oracle and the expected result.
    private func Check(name string, source string, printedFragments []string, expectations []string) {
        Directory.CreateDirectory(this.directory)
        let libraryPath = Path.Combine(this.directory, "Lib5541" + name + ".dll")
        let library = CSharpCompilation.Create(
            "Lib5541" + name,
            []SyntaxTree{CSharpSyntaxTree.ParseText(LibrarySource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let libraryEmit = library.Emit(libraryPath)
        Assert.True(libraryEmit.Success, string.Join(Environment.NewLine, libraryEmit.Diagnostics))
        let reference = MetadataReference.CreateFromFile(libraryPath)
        let tree = CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Latest), path: "Snippet.cs")
        let consumer = CSharpCompilation.Create(
            "Use5541" + name + "CSharp",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences().Append(reference).ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        let oraclePath = Path.Combine(this.directory, "Use5541" + name + "CSharp.dll")
        let oracleEmit = consumer.Emit(oraclePath)
        Assert.True(oracleEmit.Success, string.Join(Environment.NewLine, oracleEmit.Diagnostics))
        let model = consumer.GetSemanticModel(tree)
        let document = LoadedDocument("Snippet.cs", tree, model)
        let printed = GSharpPrinter
            .Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    document,
                    TranslationContext(consumer, model, document.FilePath)
                )
            )
            .Replace("\r\n", "\n")
        for fragment in printedFragments {
            Assert.Contains(fragment, printed, StringComparison.Ordinal)
        }
        let translated = this.CompileVerifyAndLoad(printed, libraryPath, "Use5541" + name)
        let oracle = EmittedFixture.Load(oraclePath)
        for var i = 0; i < expectations.Length; i += 2 {
            let expected = Invoke(oracle, expectations[i])
            Assert.Equal(expectations[i + 1], expected)
            Assert.Equal(expected, Invoke(translated, expectations[i]))
        }
    }

    // Compiles the translation as a library with no diagnostics, verifies it with the
    // repository ilverify before it runs, and loads it. A skipped verification fails.
    private func CompileVerifyAndLoad(printed string, libraryPath string, assemblyName string) Assembly {
        let path = Path.Combine(this.directory, assemblyName + ".dll")
        using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
        let compilation = GCompilation(resolver, []GSyntaxTree{GSyntaxTree.Parse(GSourceText.From(printed))})
        compilation.IsLibrary = true
        {
            using let peStream = File.Create(path)
            let emit = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
            using let diagnostics = StringWriter()
            GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagnostics, emit.Diagnostics)
            Assert.True(emit.Success && emit.Diagnostics.IsEmpty, printed + "\n" + diagnostics.ToString())
        }
        let verification = IlVerifyRunner().Verify(path, []string{libraryPath})
        Assert.True(verification.Status == IlVerifyStatus.Passed, verification.Output)
        Assert.Empty(verification.Errors)
        return EmittedFixture.Load(path)
    }

    shared {
        private const LibrarySource string = `namespace ObLib;

public static class Node
{
    public static string[] Lines(string p) { return new[] { p, p }; }
    public static string[] Holes(string p) { return new[] { p, null }; }
    public static string[][] Jagged(string p) { return new[] { new[] { p, null } }; }
    public static System.Collections.Generic.List<System.Collections.Generic.List<string>> Nested(string p) { return new() { new() { p, null } }; }
    public static System.Collections.Generic.Dictionary<string, string> Map(string p) { return new() { { "k", p } }; }
    public static System.Collections.Generic.IEnumerable<string> Seq(string p) { return new[] { p, null }; }
    public static T OId<T>(T x) { return x; }
}

public abstract class Source { public abstract string[] Get(string p); }
public interface ISource { string[] Fetch(string p); }
#nullable enable
public abstract class EnabledSource { public abstract string[] Get(string p); }
#nullable restore`

        // The result of a public static `Use` method called with "ab": its value, or
        // the type of the exception it throws.
        private func Invoke(consumer Assembly, method string) string {
            let use = consumer.GetTypes().Single((type Type) -> type.Name == "Use")
            try {
                let value = use.GetMethod(method)!!.Invoke(nil, []object? {"ab"})
                return if value == nil {
                    "null"
                } else {
                    value.ToString() ?? "null"
                }
            } catch (exception TargetInvocationException) {
                return "throw:" + (exception.InnerException?.GetType().Name ?? "?")
            }
        }
    }
}
