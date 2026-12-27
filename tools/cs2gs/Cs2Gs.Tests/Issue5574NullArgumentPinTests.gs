// <copyright file="Issue5574NullArgumentPinTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #5574: two gsharp-csharp self-migration failures after #5525, from the pinned C# shapes.
///
/// 1. `TypeSymbol.ContainsTypeParameter(null)` (Core.Tests) widened `type` to `TypeSymbol?`, but
/// the value goes on unchanged to a local function whose parameter stays non-null, so the
/// translation bridged it with `type!!` and threw where C# returns `false`. A declaration whose
/// value reaches a slot that keeps a non-null contract is now PINNED: it is not widened, and no
/// value is widened through it.
/// 2. `Slice<string>.FromArray(null)` (Compiler.Tests) widened the migrated `Gsharp.Runtime.Values`
/// declaration, but `slice[string].FromArray` binds to the SDK's copy, so the call's `nil` was
/// GS0155. A declaration of an SDK runtime assembly is not a null-argument candidate, and the call
/// keeps `default([]string)` as before #5525.
/// @remarks Mutation witnesses (ADR-0154): with `IsPinnedNonNull` always `false`, the
/// `ContainsTypeParameter` rows emit `type!!` and the translated program throws
/// `NullReferenceException`; with `IsSdkRuntimeDeclaration` always `false`, the slice row emits
/// `FromArray(nil)` and fails binding with GS0155. Both rows also fail on 9e0dbaecb, before this fix.
open class Issue5574NullArgumentPinTests {
    /// The pinned `ContainsTypeParameter` shape: a null into a parameter that forwards its value to a
    /// local function keeps the parameter non-null, and the translation returns `false` as C# does.
    /// @remarks The pinned corpus is nullable-oblivious. In a two-project oblivious snippet the #2113
    /// taint (not this rule) also widens `ContainsTypeParameter`, so this row runs nullable-enabled,
    /// where only the null-argument rule decides; the oblivious corpus shape is covered by the
    /// gsharp-csharp leg's `Core.Tests` test-parity.
    @Fact
    func NullForwardedIntoALocalFunction_IsNotWidenedAndDoesNotThrow() {
        let (core, image) = Compile(`
namespace Demo
{
    public class TypeSymbol
    {
        public static readonly TypeSymbol Int32 = new TypeSymbol();

        public static bool ContainsTypeParameter(TypeSymbol type) => AnyTypeParameter(type, t => true);

        public static bool AnyTypeParameter(TypeSymbol type, System.Func<TypeSymbol, bool> match)
        {
            return AnyTypeParameter(type, match);

            bool AnyTypeParameter(TypeSymbol type, System.Func<TypeSymbol, bool> match)
            {
                switch (type)
                {
                    case null:
                        return false;
                    default:
                        return type != Int32 && match(type);
                }
            }
        }
    }

}`, "Core", NullableContextOptions.Enable, Array.Empty[MetadataReference]())
        let (tests, _) = Compile(`
namespace Demo.Tests
{
    public static class Probe
    {
        public static string Run() =>
            Demo.TypeSymbol.ContainsTypeParameter(Demo.TypeSymbol.Int32) + " " +
            Demo.TypeSymbol.ContainsTypeParameter(default(Demo.TypeSymbol)!);
    }
}`, "Core.Tests", NullableContextOptions.Enable, []MetadataReference{image})
        let repository = []CSharpCompilation{core, tests}
        let printed = Translate(core, repository)
        Assert.Equal(
            "False False",
            CompileAndRun([]string{printed, Translate(tests, repository)}, "Demo.Tests.Probe.Run()").Trim()
        )
        Assert.False(printed.Contains("AnyTypeParameter(type!!", StringComparison.Ordinal), printed)
        Assert.False(printed.Contains("ContainsTypeParameter(type TypeSymbol?)", StringComparison.Ordinal), printed)
    }

    /// The pinned `Slice<string>.FromArray(null)` shape: the call binds to the SDK's
    /// `Gsharp.Runtime.Values`, so the null keeps the typed default and the SDK's argument check
    /// still runs.
    @Fact
    func NullIntoAnSdkRuntimeDeclaration_KeepsTheTypedDefault() {
        let (values, image) = Compile(`
namespace Gsharp.Values
{
    public readonly struct Slice<T>
    {
        private readonly T[] array;

        private Slice(T[] array) { this.array = array; }

        public static Slice<T> FromArray(T[] array)
        {
            if (array == null) { throw new System.ArgumentNullException(nameof(array)); }
            return new Slice<T>(array);
        }
    }
}`, "Gsharp.Runtime.Values", NullableContextOptions.Enable, Array.Empty[MetadataReference]())
        let (consumer, _) = Compile(`
namespace Demo
{
    public static class Probe
    {
        public static string Run()
        {
            try
            {
                Gsharp.Values.Slice<string>.FromArray(null);
                return "none";
            }
            catch (System.ArgumentNullException)
            {
                return "ANE";
            }
        }
    }
}`, "Compiler.Tests", NullableContextOptions.Disable, []MetadataReference{image})
        let repository = []CSharpCompilation{values, consumer}
        let printed = Translate(consumer, repository)
        Assert.Equal("ANE", CompileAndRun([]string{printed}, "Demo.Probe.Run()").Trim())
        Assert.Contains("FromArray(default([]string))", printed)
    }

    /// Pinning is reachability, so the order of the declarations cannot change it: `A` forwards to
    /// a sink pinned by an opaque local-function capture and to `B`, `B` forwards back to `A`, both store into `Stored`, and
    /// only `B` receives the null. Both parameters are pinned and `Stored` is not widened.
    /// @param aFirst Whether `A` is declared before `B`.
    @Theory
    @InlineData(true)
    @InlineData(false)
    func ACycleThroughAFixedSink_PinsEveryMemberWhateverTheOrder(aFirst bool) {
        let a = "public void A(Node a, Sink s, int depth) { if (depth > 0) { B(a, s, depth - 1); } Stored = a; s.Take(a); }"
        let b = "public void B(Node b, Sink s, int depth) { Stored = b; if (depth > 0) { A(b, s, depth - 1); } }"
        let printed = TranslateBound(("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual void Take(Node n) { void Local() { _ = object.ReferenceEquals(n, null); } Local(); } }
    public class Holder
    {
        public Node Stored = new Node();
        ` + (if aFirst { a + "\n        " + b } else { b + "\n        " + a }) + `
        public static void Go(Holder h, Sink s) => h.B(default(Node)!, s, 1);
    }
}`))
        Assert.DoesNotContain("Stored Node?", printed)
        Assert.DoesNotContain("a Node?", printed)
        Assert.DoesNotContain("b Node?", printed)
        Assert.DoesNotContain("a!!", printed)
        Assert.DoesNotContain("b!!", printed)
    }

    /// A slot that an attribute contract widens (`[AllowNull]`) takes the null, so it does not pin
    /// the parameter that forwards into it.
    @Fact
    func AForwardIntoAnAllowNullSlot_DoesNotPin() {
        let printed = TranslateBound(("Sink.cs", `
using System.Diagnostics.CodeAnalysis;
namespace Demo
{
    public class Node { }
    public class Sink
    {
        public virtual void Take([AllowNull] Node n) { }
        public void Forward(Node p) => Take(p);
        public void Go() => Forward(null!);
    }
}`))
        Assert.Contains("Forward(p Node?)", printed)
        Assert.DoesNotContain("p!!", printed)
    }

    /// A `nameof` operand reads no value, so a parameter or property named only there is not
    /// pinned even when the name is handed to a fixed slot.
    @Fact
    func ANameofOnlyUse_DoesNotPin() {
        let printed = TranslateBound(("Sink.cs", `
namespace Demo
{
    public class Node { }
    public class Sink
    {
        public Node Stored { get; set; }
        public virtual string Take(string s) => s;
        public string Name(Node p) => Take(nameof(p));
        public string Prop() => Take(nameof(this.Stored));
        public void Go() { Name(null!); Stored = null!; }
    }
}`))
        Assert.Contains("Name(p Node?)", printed)
        Assert.Contains("Stored Node?", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// A generic slot is read as the call binds it. `Sink<Node>(p)` names `Node`, and an inferred
    /// `Sink(q)` binds `Node` too: the translator asserts a value C# proved non-null even where G#
    /// infers the type argument (#5254), so both forwards pin.
    @Fact
    func AGenericSlot_PinsWhetherItsTypeArgumentIsNamedOrInferred() {
        let printed = TranslateBound(("Sinks.cs", `
namespace Demo
{
    public class Node { }
    public static class Sinks
    {
        public static void Sink<T>(T value) { }
        public static void Named(Node p) => Sink<Node>(p);
        public static void Inferred(Node q) => Sink(q);
        public static void Go() { Named(default(Node)!); Inferred(default(Node)!); }
    }
}`))
        Assert.Contains("Named(p Node)", printed)
        Assert.DoesNotContain("p!!", printed)
        Assert.Contains("Inferred(q Node)", printed)
        Assert.DoesNotContain("q!!", printed)
    }

    /// A linked source file is one declaration in every project that compiles it. `Forward.cs` is
    /// linked into A, whose sink can be widened, and into B, whose sink is pinned by an opaque local-function capture. The parameter is
    /// pinned in both translations and for a consumer that sees it through A's emitted reference,
    /// which therefore bridges its own maybe-null argument instead of passing a `Node?` to `Node`.
    @Fact
    func ALinkedForwarder_IsPinnedThroughEveryAlias() {
        let forward = `
namespace Demo
{
    public class Node { }
    public static class Forwarder
    {
        public static void Forward(Node p, Sinks s) => s.Sink(p);
    }
}`
        let a = CompileFiles("A", nil, ("Forward.cs", forward), ("SinkA.cs", `
namespace Demo
{
    public class Sinks { public void Sink(Node value) { } }
}`))
        let b = CompileFiles("B", nil, ("Forward.cs", forward), ("SinkB.cs", `
namespace Demo
{
    public class Sinks { public virtual void Sink(Node value) { void Local() { _ = object.ReferenceEquals(value, null); } Local(); } }
}`))
        let image = MemoryStream()
        Assert.True(a.Emit(image).Success)
        image.Position = 0
        let c = CompileFiles("C", MetadataReference.CreateFromStream(image), ("Go.cs", `
namespace Demo
{
    public static class Go
    {
        public static void Run(Node? maybe)
        {
            Forwarder.Forward(null!, new Sinks());
            Forwarder.Forward(maybe, new Sinks());
        }
    }
}`))
        let siblings = []CSharpCompilation{a, b, c}
        let forwardA = TranslateFile(a, "Forward.cs", siblings)
        Assert.Contains("Forward(p Node, s Sinks)", forwardA)
        Assert.Equal(forwardA, TranslateFile(b, "Forward.cs", siblings))
        Assert.Contains("Forward(maybe!!", TranslateFile(c, "Go.cs", siblings))
    }

    /// A sibling project's `[AllowNull]` slot seen through its emitted reference assembly takes the
    /// null: the sibling's translation emits it `T?`, and this translation stores a `Node?` into it
    /// without a bridge (#5577). So it does not pin the parameter stored into it.
    @Fact
    func AnAllowNullSlotThroughAnEmittedReference_DoesNotPin() {
        let library = CompileFiles("Lib", nil, ("Holder.cs", `
using System.Diagnostics.CodeAnalysis;
namespace Demo
{
    public class Node { }
    public class Holder { [AllowNull] public virtual Node Stored { get; set; } = new Node(); }
}`))
        let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let app = CompileFiles("App", MetadataReference.CreateFromStream(image), ("Use.cs", `
namespace Demo
{
    public static class Use
    {
        public static void Put(Holder h, Node p) { h.Stored = p; }
        public static void Go(Holder h) => Put(h, null!);
        public static void Maybe(Holder h, Node? m) { h.Stored = m; }
    }
}`))
        let printed = TranslateFile(app, "Use.cs", []CSharpCompilation{library, app})
        Assert.Contains("Put(h Holder, p Node?)", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// An async result is the awaited value: a `Task<Node?>` result takes the null and does not
    /// pin, while a `Task<Node>` result keeps its non-null contract and does.
    @Fact
    func AnAsyncResult_PinsByItsAwaitedType() {
        let printed = TranslateBound(("Async.cs", `
using System.Threading.Tasks;
namespace Demo
{
    public class Node { }
    public static class Forwarders
    {
        public static async Task<Node?> Open(Node p) { await Task.Yield(); return p; }
        public static async Task<Node> Closed(Node q) { await Task.Yield(); return q; }
        public static void Go() { _ = Open(null!); _ = Closed(default(Node)!); }
    }
}`))
        Assert.Contains("Open(p Node?)", printed)
        Assert.Contains("Closed(q Node)", printed)
        Assert.DoesNotContain("q!!", printed)
    }

    /// A local function's result never widens, so returning a captured parameter from it pins the
    /// parameter, in both body forms, and the translation returns the null as C# does.
    @Fact
    func ACapturedParameterReturnedFromALocalFunction_IsPinned() {
        let compilation = CompileFiles("App", nil, ("Check.cs", `
namespace Demo
{
    public class Node { }
    public static class Checks
    {
        public static bool Arrow(Node p) { Node Local() => p; return Local() is null; }
        public static bool Block(Node q) { Node Local() { return q; } return Local() is null; }
        public static string Run() => Arrow(default(Node)!) + " " + Block(default(Node)!);
    }
}`))
        let printed = TranslateFile(compilation, "Check.cs", []CSharpCompilation{compilation})
        Assert.Equal("True True", CompileAndRun([]string{printed}, "Demo.Checks.Run()").Trim())
        Assert.DoesNotContain("p!!", printed)
        Assert.DoesNotContain("q!!", printed)
    }

    /// A widened field read as an argument to a slot that keeps a non-null contract pins the field
    /// and the parameter stored into it, and the translation passes the null on as C# does.
    @Fact
    func AStoredValueReadIntoAFixedSlot_PinsTheStoreAndItsParameter() {
        let compilation = CompileFiles("App", nil, ("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) { string Local() { _ = object.ReferenceEquals(n, null); return "taken"; } return Local(); } }
    public class Holder
    {
        private readonly Node stored;
        public Holder(Node node) { stored = node; }
        public string Run(Sink s) => s.Take(stored);
        public static string Probe() => new Holder(default(Node)!).Run(new Sink());
    }
}`))
        let printed = TranslateFile(compilation, "Holder.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Demo.Holder.Probe()").Trim())
        Assert.DoesNotContain("stored!!", printed)
        Assert.DoesNotContain("node Node?", printed)
    }

    /// A read handed to a slot that widens on its own (here `Sink`, which a call also passes `null`)
    /// takes the null, so it does not pin what it reads.
    @Fact
    func AReadIntoAnIndependentlyWidenedSlot_DoesNotPin() {
        let printed = TranslateBound(("Holder.cs", `
namespace Demo
{
    public class Holder
    {
        private readonly string stored;
        public Holder(string p) { stored = p; }
        public static void Sink(string s) { }
        public void Use() => Sink(stored);
        public static void Go() { new Holder(null!).Use(); Sink(null!); }
    }
}`))
        Assert.Contains("init(p string?)", printed)
        Assert.Contains("Sink(s string?)", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// Reads the earlier forward-edge collection missed — a positional record property, a lambda's
    /// result (both body forms), and an unqualified generic call's result — each handed to a slot
    /// that keeps a non-null contract. Every read is now classified, so each pins its source and
    /// the translation passes the null on as C# does.
    @Fact
    func EveryReadIntoAFixedSlot_Pins() {
        let compilation = CompileFiles("App", nil, ("Reads.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item);
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class Reads
    {
        public static Node Identity<T>(Node p) => p;
        public static bool Block(Node q) { System.Func<Node> f = () => { return q; }; return f() is null; }
        public static bool Arrow(Node r) { System.Func<Node> f = () => r; return f() is null; }
        public static string Run()
        {
            var sink = new Sink();
            return sink.Take(new Entry(default(Node)!).Item) + " " + sink.Take(Identity<int>(default(Node)!)) + " " +
                Block(default(Node)!) + " " + Arrow(default(Node)!);
        }
    }
}`))
        let printed = TranslateFile(compilation, "Reads.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken taken True True", CompileAndRun([]string{printed}, "Demo.Reads.Run()").Trim())
    }

    /// More reads into fixed slots: a setter's `value`, an indexer's result, and a user-defined
    /// conversion whose input stays non-null. Each pins what it reads, and the translation passes
    /// the nulls on as C# does.
    @Fact
    func SetterIndexerAndConversionReads_Pin() {
        let compilation = CompileFiles("App", nil, ("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Box { public static implicit operator Box(Node n) => new Box(); }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public class Holder
    {
        private readonly Sink sink = new Sink();
        private Node item = new Node();
        private Node second = new Node();
        public string Taken = "";
        public Box? Stored;
        public Holder(Node a, Node b, Node c) { Current = a; second = b; Stored = c; }
        public Node Current { get => item; set { Taken = sink.Take(value); item = value; } }
        public Node this[int i] => second;
        public string Run() => Taken + " " + sink.Take(this[0]) + " " + (Stored == null);
        public static string Probe() => new Holder(default(Node)!, default(Node)!, default(Node)!).Run();
    }
}`))
        let printed = TranslateFile(compilation, "Holder.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken taken False", CompileAndRun([]string{printed}, "Demo.Holder.Probe()").Trim())
    }

    /// A null argument that reaches a sibling project's parameter through its emitted reference is
    /// decided with the source's reads: `Forward` hands `p` to a fixed slot, so `p` is pinned.
    @Fact
    func ANullThroughAnEmittedReference_ReadsTheSourceDeclaration() {
        let library = CompileFiles("Lib", nil, ("Fwd.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) { string Local() { _ = object.ReferenceEquals(n, null); return "taken"; } return Local(); } }
    public static class Fwd { public static string Forward(Node p) => new Sink().Take(p); }
}`))
        let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let app = CompileFiles("App", MetadataReference.CreateFromStream(image), ("Probe.cs", `
namespace Demo.App
{
    public static class Probe { public static string Run() => Demo.Fwd.Forward(default(Demo.Node)!); }
}`))
        let repository = []CSharpCompilation{library, app}
        let libraryPrinted = TranslateFile(library, "Fwd.cs", repository)
        Assert.Equal(
            "taken",
            CompileAndRun(
                []string{libraryPrinted, TranslateFile(app, "Probe.cs", repository)},
                "Demo.App.Probe.Run()"
            ).Trim()
        )
        Assert.Contains("Forward(p Node)", libraryPrinted)
    }

    /// A discarded call result goes nowhere, so it does not pin the call's return or what it returns.
    @Fact
    func ADiscardedCallResult_DoesNotPin() {
        let printed = TranslateBound(("Identity.cs", `
namespace Demo
{
    public static class Calls
    {
        public static string Identity(string p) => p;
        public static void Go() { Identity(null!); }
    }
}`))
        Assert.Contains("Identity(p string?)", printed)
        Assert.DoesNotContain("!!", printed)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    func PositionalPatternCaptures_PinUntilEveryConsumerIsProven(nested bool, literal bool) {
        let pattern = if nested {
            "new Envelope(Empty()) is Envelope(Entry(var item, _))"
        } else {
            "Empty() is Entry(var item, _)"
        }
        let compilation = CompileFiles("App", nil, ("Patterns.cs", `
public class Node { }
public record Entry(Node Item, int Id);
public record Envelope(Entry Inner);
public class Sink { public virtual string Take(Node value) => "taken"; }
public static class Use {
    static Entry Empty() => new Entry(` + (if literal { "null!" } else { "default(Node)!" }) + `, 0);
    public static string Run() => ` + pattern + ` ? new Sink().Take(item) : "none";
}`))
        let printed = TranslateFile(compilation, "Patterns.cs", []CSharpCompilation{compilation})
        Assert.DoesNotContain("Item Node?", printed)
        Assert.DoesNotContain("!!", printed)
        if !literal {
            Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ForeachElements_PinUntilTheirConsumersAreProven(literal bool) {
        let compilation = CompileFiles("App", nil, ("Enumeration.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink { public virtual string Take(Node value) => "taken"; }
public static class Use {
    static List<Node> Create() => new List<Node> { ` + (if literal { "null!" } else { "default(Node)!" }) + ` };
    public static string Run() {
        string result = "";
        foreach (var item in Create()) result += new Sink().Take(item);
        return result;
    }
}`))
        let printed = TranslateFile(compilation, "Enumeration.cs", []CSharpCompilation{compilation})
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("!!", printed)
        // Issue #6746: the pinned `null!` element is a typed default, so it compiles too.
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func LocalContainerAliases_CannotBackPropagatePastAnUnapprovedClosure(initializer bool) {
        let alias = if initializer {
            "var items = Create(); items = new List<Node> { default(Node)! };"
        } else {
            "List<Node> items = new() { default(Node)! }; items = Create();"
        }
        let compilation = CompileFiles("App", nil, ("Aliases.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node value) { Compare(value, value); return "taken"; } }
public static class Use {
    static List<Node> Create() => new List<Node> { default(Node)! };
    public static string Run() {
        ` + alias + `
        _ = items.Count;
        return new Sink().Take(Create()[0]);
    }
}`))
        let printed = TranslateFile(compilation, "Aliases.cs", []CSharpCompilation{compilation})
        Assert.DoesNotContain("Create() List[Node?]", printed)
        Assert.DoesNotContain("[0]!!", printed)
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Fact
    func CustomCollectionRuntimeTypes_PinTheirInitializerInput() {
        let compilation = CompileFiles("App", nil, ("Bag.cs", `
using System.Collections.Generic;
public class Node { }
public class Bag<T> : List<T> {
    public new virtual void Add(T value) { }
}
public static class Use {
    static List<Node> Create(Node value) => new Bag<Node> { value };
    public static string Run() => Create(default(Node)!).Count.ToString();
}`))
        let repository = []CSharpCompilation{compilation}
        let create = compilation.GetTypeByMetadataName("Use")!!.GetMembers("Create").OfType[IMethodSymbol]().Single()
        Assert.False(
            ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(compilation, create, repository)
        )
        Assert.False(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(compilation, create.Parameters[0], repository))
        let printed = TranslateFile(compilation, "Bag.cs", repository)
        Assert.DoesNotContain("value Node?", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("0", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ImportedContainerIncoming_PinsTheSourceClosure(nullableEnabled bool) {
        let library = CompileFiles("IncomingLib", nil, ("Interop.cs", `
using System.Collections.Generic;
namespace Incoming { public static class Interop { public static List<string> Read() => new List<string> { "imported" }; } }
`))
        let path = Path.GetFullPath(
            "out/artifacts/null-widening-incoming-" + Guid.NewGuid().ToString("N") + "/IncomingLib.dll"
        )
        Directory.CreateDirectory(Path.GetDirectoryName(path)!!)
        try {
            {
                using let image = File.Create(path)
                Assert.True(library.Emit(image).Success)
            }
            let compilation = CompileFiles(
                "App",
                MetadataReference.CreateFromFile(path),
                ("Incoming.cs", (if nullableEnabled { "#nullable enable" } else { "#nullable disable" }) + `
using System.Collections.Generic;
using Incoming;
public static class Use {
    static List<string> Create(string value) => new List<string> { value };
    static int Count(List<string> items) => items.Count;
    public static int Run() => Count(Create(default(string)!)) + Count(Interop.Read());
}`)
            )
            let repository = []CSharpCompilation{compilation}
            let count = compilation.GetTypeByMetadataName("Use")!!.GetMembers("Count").OfType[IMethodSymbol]().Single()
            Assert.False(
                ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(
                    compilation,
                    count.Parameters[0],
                    repository
                )
            )
            let printed = TranslateFile(compilation, "Incoming.cs", repository)
            Assert.DoesNotContain("List[string?]", printed)
            Assert.DoesNotContain("!!", printed)
            let result = EmittedOracle.Evaluate(printed + "\nUse.Run()", []string{path})
            Assert.Empty(result.Diagnostics)
            Assert.Null(result.UnhandledException)
            Assert.Equal(2, result.Value)
        } finally {
            Directory.Delete(Path.GetDirectoryName(path)!!, recursive: true)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func UnboundSameNamedConsumers_PinScalarAndElementKeys(container bool) {
        let resultType = if container { "List<Node>" } else { "Node" }
        let returned = if container { "new List<Node> { value }" } else { "value" }
        let typedRead = if container {
            "_ = factory.Create(default(Node)!).Count;"
        } else {
            "_ = factory.Create(default(Node)!);"
        }
        let compilation = CompileFiles("App", nil, ("Unbound.cs", `
using System.Collections.Generic;
public class Node { }
public class Factory {
    public ` + resultType + ` Create(Node value) => ` + returned + `;
}
public static class Use {
    public static void Run() {
        var factory = new Factory();
        ` + typedRead + `
        dynamic unknown = factory;
        _ = unknown.Create(default(Node)!);
    }
}`))
        let create = compilation
            .GetTypeByMetadataName("Factory")!!
            .GetMembers("Create")
            .OfType[IMethodSymbol]()
            .Single()
        let repository = []CSharpCompilation{compilation}
        Assert.False(
            if container {
                ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(compilation, create, repository)
            } else {
                ObliviousNullabilityAnalyzer.IsNullArgumentTarget(compilation, create, repository)
            }
        )
    }

    @Theory
    @InlineData("setter")
    @InlineData("partial")
    func ElementDiscovery_CoversSetterAndPartialParameterAliases(scenario string) {
        let declaration = if scenario == "setter" {
            "public class Holder { public List<Node> Items { get => new List<Node>(); set { new Sink().Take(value[0]); } } }"
        } else {
            "public static partial class Use { public static partial string Count(List<Node> first); public static partial string Count(List<Node> second) => new Sink().Take(second[0]); }"
        }
        let body = if scenario == "setter" {
            "new Holder { Items = new List<Node> { default(Node)! } }; return \"taken\";"
        } else {
            "return Count(Create(default(Node)!));"
        }
        let compilation = CompileFiles("App", nil, ("Scopes.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node value) { Compare(value, value); return "taken"; } }
` + declaration + `
public static partial class Use { static List<Node> Create(Node value) => new List<Node> { value }; public static string Run() { ` + body + ` } }
`))
        let repository = []CSharpCompilation{compilation}
        let slot ISymbol = if scenario == "setter" {
            compilation.GetTypeByMetadataName("Holder")!!.GetMembers("Items").Single()
        } else {
            compilation
                .GetTypeByMetadataName("Use")!!
                .GetMembers("Count")
                .OfType[IMethodSymbol]()
                .Single()
                .Parameters[0]
        }
        Assert.False(ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(compilation, slot, repository))
        let printed = TranslateFile(compilation, "Scopes.cs", repository)
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Fact
    func DeconstructedCollectionElements_PinWithoutTheirOwnConsumerProof() {
        let compilation = CompileFiles("App", nil, ("CollectionDeconstruction.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink { public virtual string Take(Node value) => "taken"; }
public record Entry(List<Node> Items, int Id);
public static class Use {
    static List<Node> Create(Node value) => new List<Node> { value };
    static Entry Empty() => new Entry(Create(default(Node)!), 0);
    public static string Run() {
        var (items, id) = Empty();
        return new Sink().Take(items[0]);
    }
}`))
        let repository = []CSharpCompilation{compilation}
        let create = compilation.GetTypeByMetadataName("Use")!!.GetMembers("Create").OfType[IMethodSymbol]().Single()
        Assert.False(
            ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(compilation, create, repository)
        )
        let printed = TranslateFile(compilation, "CollectionDeconstruction.cs", repository)
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func InitializerConversions_UseTheOperatorsInputContract(suppressed bool) {
        let compilation = CompileFiles("App", nil, ("Conversion.cs", `
using System.Collections.Generic;
public class Node { }
public class Payload {
    public static implicit operator Node(Payload input) {
        new Sink().Take(input);
        return new Node();
    }
}
public class Sink { public virtual string Take(Payload value) => "taken"; }
public static class Use {
    static List<Node> Create(Payload value) => new List<Node> { ` + (
            if suppressed {
                "((value!))"
            } else {
                "value"
            }
        ) + ` };
    public static string Run() => Create(default(Payload)!).Count.ToString();
}`))
        let repository = []CSharpCompilation{compilation}
        let parameter = compilation
            .GetTypeByMetadataName("Use")!!
            .GetMembers("Create")
            .OfType[IMethodSymbol]()
            .Single()
            .Parameters[0]
        Assert.False(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(compilation, parameter, repository))
        let printed = TranslateFile(compilation, "Conversion.cs", repository)
        Assert.DoesNotContain("value Payload?", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("1", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData("lambda")
    @InlineData("linq")
    @InlineData("ref-local")
    @InlineData("pattern")
    @InlineData("generic")
    func UnclassifiedElementReads_PinTheWholeClosure(shape string) {
        let body = switch shape {
            case "lambda": "Func<List<Node>> make = () => Create(); return new Sink().Take(make()[0]);"
            case "linq": "return new Sink().Take(Create().First());"
            case "ref-local": "var list = Create(); ref var alias = ref list; return new Sink().Take(alias[0]);"
            case "pattern": "return Create() is [var item] ? new Sink().Take(item) : \"none\";"
            default: "return new Sink().Take(Identity(Create())[0]);"
        }
        let compilation = CompileFiles("App", nil, ("Unknown.cs", `
using System;
using System.Collections.Generic;
using System.Linq;
public class Node { }
public class Sink { public virtual string Take(Node value) => "taken"; }
public static class Use {
    static List<Node> Create() => new List<Node> { default(Node)! };
    static T Identity<T>(T value) => value;
    public static string Run() { ` + body + ` }
}`))
        let repository = []CSharpCompilation{compilation}
        let create = compilation.GetTypeByMetadataName("Use")!!.GetMembers("Create").OfType[IMethodSymbol]().Single()
        Assert.False(
            ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(compilation, create, repository)
        )
        let printed = TranslateFile(compilation, "Unknown.cs", repository)
        Assert.DoesNotContain("List[Node?]", printed)
    }

    @Fact
    func PositionalCollectionContract_DoesNotReenterItsConstructorParameter() {
        let compilation = CompileFiles("App", nil, ("Record.cs", `
using System.Collections.Generic;
public record Entry(List<string> Items);
public static class Use {
    static int Count(string value) => value == null ? 0 : 1;
    public static int Run() => new Entry(new List<string> { "x" }).Items.Count + Count(null!);
}`))
        let printed = TranslateFile(compilation, "Record.cs", []CSharpCompilation{compilation})
        Assert.Contains("Items List[string]", printed)
        Assert.Equal("1", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Fact
    func SuppressedSourceStore_WidensWithoutAddingARuntimeCheck() {
        let compilation = CompileFiles("App", nil, ("Holder.cs", `
public class Node { }
public class Holder {
    public Holder(Node value) { Stored = value!; }
    public Node Stored { get; }
}
public static class Use {
    public static string Run() => new Holder(default(Node)!).Stored == null ? "nil" : "value";
}`))
        let printed = TranslateFile(compilation, "Holder.cs", []CSharpCompilation{compilation})
        Assert.Contains("Stored Node?", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("nil", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Fact
    func ImportedFixedCollectionConsumer_KeepsSourceElementsAndConstructionPinned() {
        let library = CompileFiles("Library", nil, ("Library.cs", `
using System.Collections.Generic;
public class Node { }
public static class Sink {
    public static string Take(List<Node> items) => items[0] == null ? "nil" : "value";
}`))
        let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let app = CompileFiles("App", MetadataReference.CreateFromStream(image), ("Use.cs", `
using System.Collections.Generic;
public static class Use {
    static List<Node> Create(Node value) => new List<Node> { value };
    public static string Run() => Sink.Take(Create(default(Node)!));
}`))
        let printed = TranslateFile(app, "Use.cs", []CSharpCompilation{app})
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal(
            "nil",
            CompileAndRun(
                []string{TranslateFile(library, "Library.cs", []CSharpCompilation{library}), printed},
                "Use.Run()"
            ).Trim()
        )
    }

    @Theory
    @InlineData("field", true)
    @InlineData("property", true)
    @InlineData("virtual-property", true)
    @InlineData("parameter", true)
    @InlineData("indexer", true)
    @InlineData("virtual-parameter", true)
    func DeconstructionDestinations_JoinOrPinTheSharedClosure(kind string, widened bool) {
        let holder = switch kind {
            case "field": "public class Holder { public Node Value; }"
            case "property": "public class Holder { public Node Value { get; set; } }"
            case "virtual-property": "public class Holder { public virtual Node Value { get; set; } }"
            case "indexer": "public class Holder { public Node Value; public virtual Node this[int index] { get => Value; set => Value = value; } }"
            default: ""
        }
        let store = if kind is "parameter" or "virtual-parameter" {
            "public class Store { public " +
                (if kind == "virtual-parameter" { "virtual " } else { "" }) +
                "string Take(Node value) { int id; (value, id) = new Entry(default(Node)!, 0); return value == null ? \"nil\" : \"value\"; } }"
        } else {
            "public class Store { public string Take(Node ignored) { var holder = new Holder(); int id; (" +
                (if kind == "indexer" { "holder[0]" } else { "holder.Value" }) +
                ", id) = new Entry(default(Node)!, 0); return holder.Value == null ? \"nil\" : \"value\"; } }"
        }
        let compilation = CompileFiles(
            "App",
            nil,
            (
                "Destinations.cs",
                "public class Node {} public record Entry(Node Item, int Id); " +
                    holder +
                    store +
                    "public static class Use { public static string Run() => new Store().Take(new Node()); }"
            )
        )
        let printed = TranslateFile(compilation, "Destinations.cs", []CSharpCompilation{compilation})
        Assert.Equal(widened, printed.Contains("Item Node?", StringComparison.Ordinal))
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("nil", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func WrappedCollectionElementReadIntoAFixedConsumer_KeepsTheClosurePinned(suppressed bool) {
        let call = if suppressed { "(Create(default(Node)!)!)" } else { "((Create(default(Node)!)))" }
        let compilation = CompileFiles("App", nil, ("Elements.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node item) { Compare(item, item); return "taken"; } }
public static class Use {
    static List<Node> Create(Node value) => new List<Node> { value };
    public static string Run() => new Sink().Take(` + call + `[0]);
}`))
        let printed = TranslateFile(compilation, "Elements.cs", []CSharpCompilation{compilation})
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("[0]!!", printed)
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CollectionLocalsAtTheSameOffsetInDifferentTrees_DoNotShareWidening(pathless bool) {
        let first = `
using System.Collections.Generic;
public static class A {
    public static int Count(string value) { List<string> items = new List<string> { value }; return items.Count; }
    public static int Run() => Count(null!);
}`
        let second = `
using System.Collections.Generic;
public static class B {
    public static int Count(string value) { List<string> items = new List<string> { value }; return items.Count; }
    public static int Run() => Count("x");
}`
        let compilation = CompileFiles(
            "App",
            nil,
            (if pathless { "" } else { "A.cs" }, first),
            (if pathless { "" } else { "B.cs" }, second)
        )
        let printed = compilation
            .SyntaxTrees
            .Select(
                (tree SyntaxTree) -> {
                    let model = compilation.GetSemanticModel(tree)
                    return GSharpPrinter.Print(
                        CSharpToGSharpTranslator().TranslateDocument(
                            LoadedDocument(tree.FilePath, tree, model),
                            TranslationContext(
                                compilation,
                                model,
                                tree.FilePath,
                                repositoryCompilations: []CSharpCompilation{compilation}
                            )
                        )
                    )
                }
            )
            .ToArray()
        Assert.Contains("List[string?]", printed[0])
        Assert.DoesNotContain("List[string?]", printed[1])
        Assert.Equal("2", CompileAndRun(printed, "A.Run() + B.Run()").Trim())
    }

    @Fact
    func DeconstructedReadIntoASourceConsumer_WidensTheClosureWithoutThrowing() {
        let compilation = CompileFiles("App", nil, ("Entry.cs", `
public class Node { }
public record Entry(Node Item, int Id);
public static class Use {
    static Entry Empty() => new Entry(null!, 0);
    static string Take(Node item) => "taken";
    public static string Run() { var (item, id) = Empty(); return Take(item) + id; }
}`))
        let printed = TranslateFile(compilation, "Entry.cs", []CSharpCompilation{compilation})
        Assert.Contains("Item Node?", printed)
        Assert.Contains("Take(item Node?)", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("taken0", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    @Fact
    func CollectionElementReadIntoAPinnedConsumer_KeepsTheClosurePinned() {
        let compilation = CompileFiles("App", nil, ("Elements.cs", `
using System.Collections.Generic;
public class Node { }
public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node item) { Compare(item, item); return "taken"; } }
public static class Use {
    static List<Node> Create(Node value) => new List<Node> { value };
    public static string Run() => new Sink().Take(Create(default(Node)!)[0]);
}`))
        let printed = TranslateFile(compilation, "Elements.cs", []CSharpCompilation{compilation})
        Assert.DoesNotContain("List[Node?]", printed)
        Assert.DoesNotContain("!!", printed)
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Use.Run()").Trim())
    }

    /// A positional record property is also read by the record's synthesized `Deconstruct`, whose
    /// locals G# infers from the property and asserts at their later reads. A deconstruction
    /// therefore pins the positional parameter, and the program passes the null on as C# does.
    @Fact
    func ADeconstructedPositionalProperty_Pins() {
        let compilation = CompileFiles("App", nil, ("Entry.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
    public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node n) { Compare(n, n); return "taken"; } }
    public static class Use
    {
        public static Entry Null() => new Entry(default(Node)!, 0);
        public static string Run()
        {
            (Node item, int id) = Null();
            return new Sink().Take(item) + id;
        }
    }
}`))
        let printed = TranslateFile(compilation, "Entry.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken0", CompileAndRun([]string{printed}, "Demo.Use.Run()").Trim())
        Assert.DoesNotContain("Item Node?", printed)
    }

    /// A read that a null test guards never sees the null, so a fixed slot behind the guard does not
    /// pin: `Outer` and `OuterEarly` widen through the guarded `Inner` and `Early`, and `Outer(nil)`
    /// binds and runs as C# does.
    @Fact
    func AGuardedReadIntoAFixedSlot_DoesNotPin() {
        let compilation = CompileFiles("App", nil, ("Guards.cs", `
namespace Demo
{
    public static class P
    {
        public static int Inner(string s) { if (s != null) return int.Parse(s); return -1; }
        public static int Early(string s) { if (s == null) { return -2; } return int.Parse(s); }
        public static int Outer(string s) => Inner(s);
        public static int OuterEarly(string s) => Early(s);
        public static string Run() => Outer(null!) + " " + Outer("1") + " " + OuterEarly(null!) + " " + OuterEarly("2");
    }
}`))
        let printed = TranslateFile(compilation, "Guards.cs", []CSharpCompilation{compilation})
        Assert.Equal("-1 1 -2 2", CompileAndRun([]string{printed}, "Demo.P.Run()").Trim())
        Assert.Contains("Outer(s string?)", printed)
        Assert.Contains("OuterEarly(s string?)", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// A partial method's calls bind its defining part, which has no body; the implementing part,
    /// which can name the parameter differently, is where it is read.
    @Fact
    func APartialMethodImplementation_IsRead() {
        let compilation = CompileFiles("App", nil, ("Partial.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static partial class P
    {
        public static partial string Forward(Node p);
        public static partial string Forward(Node q) => new Sink().Take(q);
        public static string Run() => Forward(default(Node)!);
    }
}`))
        let printed = TranslateFile(compilation, "Partial.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Demo.P.Run()").Trim())
        Assert.DoesNotContain("!!", printed)
    }

    /// A record's synthesized `Deconstruct` seen through another project's emitted reference is not
    /// marked implicitly declared there; it is matched through the record's source declaration.
    @Fact
    func ADeconstructionThroughAnEmittedReference_Pins() {
        let library = CompileFiles("Lib", nil, ("Entry.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
    public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node n) { Compare(n, n); return "taken"; } }
    public static class Make { public static Entry Null() => new Entry(default(Node)!, 0); }
}`))
        let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let app = CompileFiles("App", MetadataReference.CreateFromStream(image), ("Use.cs", `
namespace Demo.App
{
    public static class Use
    {
        public static string Run()
        {
            (Demo.Node item, int id) = Demo.Make.Null();
            return new Demo.Sink().Take(item) + id;
        }
    }
}`))
        let repository = []CSharpCompilation{library, app}
        let libraryPrinted = TranslateFile(library, "Entry.cs", repository)
        Assert.Equal(
            "taken0",
            CompileAndRun(
                []string{libraryPrinted, TranslateFile(app, "Use.cs", repository)},
                "Demo.App.Use.Run()"
            ).Trim()
        )
        Assert.DoesNotContain("Item Node?", libraryPrinted)
    }

    /// A deconstruction nested in another reads the inner record's positional properties too.
    @Fact
    func ANestedDeconstruction_Pins() {
        let compilation = CompileFiles("App", nil, ("Nested.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
    public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node n) { Compare(n, n); return "taken"; } }
    public static class Use
    {
        public static Entry Null() => new Entry(default(Node)!, 0);
        public static string Run()
        {
            (int outer, (Node item, int id)) = (1, Null());
            return new Sink().Take(item) + id + outer;
        }
    }
}`))
        let printed = TranslateFile(compilation, "Nested.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken01", CompileAndRun([]string{printed}, "Demo.Use.Run()").Trim())
        Assert.DoesNotContain("Item Node?", printed)
    }

    /// A property pattern reads the property, and `var` captures its value, null included, into a
    /// local, so the property pins.
    @Fact
    func APropertyPatternCapture_Pins() {
        let compilation = CompileFiles("App", nil, ("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public class Holder
    {
        public Holder(Node stored) { Stored = stored; }
        public Node Stored { get; }
        public static string Run() => new Holder(default(Node)!) is { Stored: var captured } ? new Sink().Take(captured) : "none";
    }
}`))
        let printed = TranslateFile(compilation, "Holder.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Demo.Holder.Run()").Trim())
        Assert.DoesNotContain("Stored Node?", printed)
    }

    /// A user-defined `==` is a call: its operand is handed to the operator's parameter.
    @Fact
    func AUserDefinedEqualityOperand_IsHandedToTheOperator() {
        let compilation = CompileFiles("App", nil, ("Node.cs", `
namespace Demo
{
    public class Node
    {
        public static bool operator ==(Node a, Node b) => ReferenceEquals(a, b);
        public static bool operator !=(Node a, Node b) => !ReferenceEquals(a, b);
        public override bool Equals(object? obj) => ReferenceEquals(this, obj);
        public override int GetHashCode() => 0;
        public static bool Forward(Node p) => p == new Node();
        public static string Run() => Forward(default(Node)!).ToString();
    }
}`))
        let printed = TranslateFile(compilation, "Node.cs", []CSharpCompilation{compilation})
        Assert.Equal("False", CompileAndRun([]string{printed}, "Demo.Node.Run()").Trim())
        Assert.Contains("Forward(p Node)", printed)
    }

    /// A `var` pattern captures the value, null included, into a local: in `is`, in a switch
    /// expression and in a switch statement. Only `is` runs: the translator bridges a switch's `var`
    /// capture with `!!` whatever this rule decides (#5582).
    @Fact
    func AVarPatternCapture_Pins() {
        let compilation = CompileFiles("App", nil, ("Capture.cs", `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class P
    {
        public static string Is(Node p) => p is var captured ? new Sink().Take(captured) : "none";
        public static string Arm(Node q) => q switch { var c => new Sink().Take(c) };
        public static string Case(Node r)
        {
            switch (r)
            {
                case var c: return new Sink().Take(c);
            }
        }
        public static string Run() => Is(default(Node)!);
        public static string Others() => Arm(default(Node)!) + Case(default(Node)!);
    }
}`))
        let printed = TranslateFile(compilation, "Capture.cs", []CSharpCompilation{compilation})
        Assert.Equal("taken", CompileAndRun([]string{printed}, "Demo.P.Run()").Trim())
        Assert.Contains("Is(p Node)", printed)
        Assert.Contains("Arm(q Node)", printed)
        Assert.Contains("Case(r Node)", printed)
    }

    /// A record linked into A and B is one declaration. A seeds it with a null; C deconstructs B's
    /// copy through B's emitted reference, which is matched by the positional parameter's canonical
    /// key, so the read pins the record everywhere.
    @Fact
    func ADeconstructionOfALinkedRecordAlias_Pins() {
        let entry = `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
}`
        let a = CompileFiles("A", nil, ("Entry.cs", entry), ("SeedA.cs", `
namespace Demo
{
    public static class SeedA { public static Entry Null() => new Entry(null!, 0); }
}`))
        let b = CompileFiles("B", nil, ("Entry.cs", entry), ("SinkB.cs", `
namespace Demo
{
    public class Sink : System.Collections.Generic.IComparer<Node> { public int Compare(Node x, Node y) => 0; public virtual string Take(Node n) { Compare(n, n); return "taken"; } }
    public static class MakeB { public static Entry Make() => new Entry(new Node(), 1); }
}`))
        let image = MemoryStream()
        Assert.True(b.Emit(image).Success)
        image.Position = 0
        let c = CompileFiles("C", MetadataReference.CreateFromStream(image), ("Use.cs", `
namespace Demo.C
{
    public static class Use
    {
        public static string Run()
        {
            (Demo.Node item, int id) = Demo.MakeB.Make();
            return new Demo.Sink().Take(item) + id;
        }
    }
}`))
        let repository = []CSharpCompilation{a, b, c}
        let entryInA = TranslateFile(a, "Entry.cs", repository)
        let entryInB = TranslateFile(b, "Entry.cs", repository)
        Assert.DoesNotContain("Item Node?", entryInA)
        Assert.Equal(entryInA, entryInB)
        Assert.Equal(
            "taken1",
            CompileAndRun(
                []string{entryInB, TranslateFile(b, "SinkB.cs", repository), TranslateFile(c, "Use.cs", repository)},
                "Demo.C.Use.Run()"
            ).Trim()
        )
    }

    /// An expanded `params` element is stored in the collection, so a nullable element type takes
    /// the null and the forwarding parameter widens.
    @Fact
    func AnExpandedNullableParamsElement_DoesNotPin() {
        let compilation = CompileFiles("App", nil, ("Params.cs", `
using System.Collections.Generic;
using System.Linq;
namespace Demo
{
    public static class P
    {
        public static int Count(params string?[] values) => values.Length;
        public static int Forward(string s) => Count(s, "x");
        public static int CountE(params IEnumerable<string?> values) => values.Count();
        public static int ForwardE(string s) => CountE(s);
        public static string Run() => Forward(null!) + " " + ForwardE(null!);
    }
}`))
        let printed = TranslateFile(compilation, "Params.cs", []CSharpCompilation{compilation})
        Assert.Equal("2 1", CompileAndRun([]string{printed}, "Demo.P.Run()").Trim())
        Assert.Contains("Forward(s string?)", printed)
        Assert.Contains("ForwardE(s string?)", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// A generic slot pins: the receiver of a generic reduced extension (`this T x`, `this T x`
    /// with `T : class`, `this T? x` with and without `T : class`, a `T` result) and a parameter
    /// that forwards to one. The translation asserts an inferred `T` argument with `!!` whatever
    /// the slot's annotation, so a widened receiver would throw before the extension runs.
    @Fact
    func AGenericExtensionReceiver_Pins() {
        const source = `
namespace Demo
{
    public class Node { }
    public class Sink { public virtual string Take(Node n) => "taken"; }
    public static class Exts
    {
        public static string Ext<T>(this T x) => x == null ? "null" : "set";
        public static string ExtC<T>(this T x) where T : class => x == null ? "null" : "set";
        public static string ExtN<T>(this T? x) where T : class => x == null ? "null" : "set";
        public static string ExtU<T>(this T? x) => x == null ? "null" : "set";
        public static T Id<T>(this T x) => x;
    }
    public static class P
    {
        public static string A(Node p) => p.Ext();
        public static string B(Node p) => p.ExtC();
        public static string C(Node p) => p.ExtN();
        public static string D(Node p) => p.ExtU();
        public static string E(Node p) { var y = p.Id(); return y == null ? "null" : "set"; }
        public static string F(Node p) => Wrap(p);
        public static string Wrap(Node q) => q.Ext() + "/" + q.ExtC();
        public static string G(Node p) => p.Ext() + new Sink().Take(p);
        public static string Run() =>
            A(default(Node)!) + " " + B(default(Node)!) + " " + C(default(Node)!) + " " + D(default(Node)!) + " " +
            E(default(Node)!) + " " + F(default(Node)!) + " " + G(default(Node)!);
    }
}`
        let compilation = CompileFiles("App", nil, ("Exts.cs", source))
        let printed = TranslateFile(compilation, "Exts.cs", []CSharpCompilation{compilation})
        Assert.Contains("ExtU[T]() string", printed, StringComparison.Ordinal)
        Assert.Equal(
            "null null null null null null/null nulltaken",
            CompileAndRun([]string{printed}, "Demo.P.Run()").Trim()
        )
        let supportedCompilation = CompileFiles(
            "App",
            nil,
            ("Exts.cs", source.Replace("ExtU<T>(this T? x) =>", "ExtU<T>(this T? x) where T : class =>"))
        )
        let supported = TranslateFile(supportedCompilation, "Exts.cs", []CSharpCompilation{supportedCompilation})
        Assert.Contains("ExtU[T class]() string", supported, StringComparison.Ordinal)
        Assert.Equal(
            "null null null null null null/null nulltaken",
            CompileAndRun([]string{supported}, "Demo.P.Run()").Trim()
        )
        Assert.DoesNotContain("!!", printed)
        Assert.DoesNotContain("!!", supported)
    }

    /// A read through a switch expression, conditional or coalesce into an explicitly typed nullable
    /// reference local (`SyntaxNode? declaration = type switch { DelegateTypeSymbol d => d.Declaration, _ => null }`)
    /// takes the null, so `DelegateTypeSymbol(declaration: null!)` widens `declaration` and `Declaration`,
    /// the upcast arm emits `d.Declaration as SyntaxNode`, and the call `declaration: nil` compiles and
    /// runs. Control: a read through a switch arm into an inferred `var` local still pins.
    @Fact
    func AReadThroughASwitchOrConditionalIntoAnExplicitNullableLocal_DoesNotPin() {
        let compilation = CompileFiles("App", nil, ("Delegates.cs", `
namespace Demo
{
    public class SyntaxNode { public bool Implicit; }
    public sealed class DelegateDeclarationSyntax : SyntaxNode { }
    public abstract class TypeSymbol { }
    public sealed class DelegateTypeSymbol : TypeSymbol
    {
        public DelegateTypeSymbol(string name, DelegateDeclarationSyntax declaration)
        {
            Name = name;
            Declaration = declaration;
        }
        public string Name { get; }
        public DelegateDeclarationSyntax Declaration { get; }
    }
    public sealed class PinnedSymbol : TypeSymbol
    {
        public PinnedSymbol(DelegateDeclarationSyntax declaration) { Declaration = declaration; }
        public DelegateDeclarationSyntax Declaration { get; }
    }
    public class Sink { public virtual string Take(SyntaxNode n) => "taken"; }
    public static class BoundScope
    {
        public static bool IsImplicit(TypeSymbol type)
        {
            SyntaxNode? declaration = type switch
            {
                DelegateTypeSymbol d => d.Declaration,
                PinnedSymbol => new SyntaxNode(),
                _ => null,
            };
            return declaration != null && declaration.Implicit;
        }
        public static string PinnedRead(PinnedSymbol p)
        {
            var captured = p switch { PinnedSymbol x => x.Declaration };
            return new Sink().Take(captured);
        }
        public static string UnguardedNullableLocalPins(DelegateDeclarationSyntax p)
        {
            SyntaxNode? q = p;
            return new Sink().Take(q);
        }
        public static bool RepeatedSafeNullableLocalConsumerWidens(DelegateDeclarationSyntax p, bool c)
        {
            SyntaxNode? q = p;
            SyntaxNode? r = c ? q : q;
            SyntaxNode? s = c ? r : r;
            return s == null;
        }
        public static string Run()
        {
            if (false) UnguardedNullableLocalPins(default(DelegateDeclarationSyntax)!);
            var synth = new DelegateTypeSymbol("<>RefFunc0", declaration: null!);
            var real = new DelegateTypeSymbol("D", declaration: new DelegateDeclarationSyntax { Implicit = true });
            return IsImplicit(synth) + " " + IsImplicit(real) + " " +
                PinnedRead(new PinnedSymbol(default(DelegateDeclarationSyntax)!)) + " " +
                RepeatedSafeNullableLocalConsumerWidens(null!, true);
        }
    }
}`))
        let printed = TranslateFile(compilation, "Delegates.cs", []CSharpCompilation{compilation})
        Assert.Equal("False True taken True", CompileAndRun([]string{printed}, "Demo.BoundScope.Run()").Trim())
        Assert.Contains("declaration DelegateDeclarationSyntax?", printed)
        Assert.Contains("prop Declaration DelegateDeclarationSyntax?", printed)
        Assert.Contains("(d.Declaration as SyntaxNode)", printed)
        Assert.Contains("declaration: nil", printed)
        Assert.Contains("init(declaration DelegateDeclarationSyntax)", printed)
        Assert.Contains("UnguardedNullableLocalPins(p DelegateDeclarationSyntax)", printed)
        Assert.Contains("RepeatedSafeNullableLocalConsumerWidens(p DelegateDeclarationSyntax?, c bool)", printed)
    }

    /// Issue #5579: a parameter read through an inferred local (`var copy = node; return sinks.Accept(copy);`)
    /// or through a conditional expression (`sinks.Accept(b ? node : node)`) into a slot that cannot widen
    /// keeps the parameter at its declared non-null type and emits no throwing `!!`.
    @Fact
    func AParameterReadThroughALocalOrConditionalIntoAFixedSlot_IsPinnedAndDoesNotThrow() {
        let compilation = CompileFiles("App", nil, ("Flow.cs", `
namespace Demo
{
    public class Node { }
    public class Sinks { public virtual string Accept(Node node) { string Local() { _ = object.ReferenceEquals(node, null); return "virtual"; } return Local(); } }
    public static class Flow
    {
        public static string ThroughLocal(Sinks sinks, Node node) { var copy = node; return sinks.Accept(copy); }
        public static string ThroughConditional(Sinks sinks, Node node, bool b) => sinks.Accept(b ? node : node);
        public static string Run() =>
            ThroughLocal(new Sinks(), default(Node)!) + " " +
            ThroughConditional(new Sinks(), default(Node)!, true);
    }
}`))
        let printed = TranslateFile(compilation, "Flow.cs", []CSharpCompilation{compilation})
        Assert.Equal("virtual virtual", CompileAndRun([]string{printed}, "Demo.Flow.Run()").Trim())
        Assert.Contains("ThroughLocal(sinks Sinks, node Node) string", printed)
        Assert.Contains("ThroughConditional(sinks Sinks, node Node, b bool) string", printed)
        Assert.DoesNotContain("!!", printed)
    }

    /// Issue #6730: a value that reaches a sink rejecting null, directly, through
    /// another source forward, or through a generic, whole-params or expanded-params
    /// sink (imported or source), pins the forwarding hierarchy. A sink that accepts
    /// null lets it widen.
    @Theory
    @InlineData(
        "public static bool Accept(string x) => x == null;",
        "public interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => External.Accept(x); }",
        "string",
        "func Accept(x string?) bool -> x == nil",
        false
    )
    @InlineData(
        "public static bool Accept(string x) => x == null;",
        "public interface IInner { bool Accept(string x); }\npublic sealed class Inner : IInner { public bool Accept(string x) => External.Accept(x); }\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { private readonly IInner inner = new Inner(); public bool Check(string x) => inner.Accept(x); }",
        "string",
        "func Accept(x string?) bool -> x == nil",
        false
    )
    @InlineData(
        "public static bool Accept<T>(T x) where T : class => x == null;",
        "public interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => External.Accept<string>(x); }",
        "string",
        "func Accept[T class](x T?) bool -> x == nil",
        false
    )
    @InlineData(
        "public static bool Accept(params string[] xs) => xs == null;",
        "public interface ICheck { bool Check(string[] x); }\npublic sealed class Checker : ICheck { public bool Check(string[] x) => External.Accept(x); }",
        "string[]",
        nil,
        false
    )
    @InlineData(
        "public static bool Accept(string? x) => x == null;",
        "public interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => External.Accept(x); }",
        "string",
        "func Accept(x string?) bool -> x == nil",
        true
    )
    @InlineData(
        "public static bool Accept(params string[] xs) => xs[0] == null;",
        "public interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => External.Accept(x, \"sentinel\"); }",
        "string",
        "func Accept(xs ...string?) bool -> xs[0] == nil",
        false
    )
    @InlineData(
        "public static bool Accept(string? x) => x == null;",
        "public static class Sinks\n{\n#nullable enable\n    public static bool Accept<T>(T x) where T : class => x == null;\n#nullable restore\n}\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => Sinks.Accept<string>(x); }",
        "string",
        "func Accept(x string?) bool -> x == nil",
        false
    )
    func AForwardToAnImportedSink_FollowsTheSinkContract(
        sink string,
        types string,
        argumentType string,
        externalStandIn string?,
        widens bool
    ) {
        let (_, image) = Compile(
            "namespace Demo\n{\n    public static class External { " + sink + " }\n}",
            "External",
            NullableContextOptions.Enable,
            Array.Empty[MetadataReference]()
        )
        let (app, _) = Compile(
            "namespace Demo\n{\n" +
                types +
                "\n    public static class Probe\n    {\n        public static bool Run() => new Checker().Check(default(" +
                argumentType +
                "));\n    }\n}",
            "App",
            NullableContextOptions.Disable,
            []MetadataReference{image}
        )
        let printed = Translate(app, []CSharpCompilation{app})
        Assert.False(printed.Contains("!!", StringComparison.Ordinal), printed)
        Assert.Equal(widens, printed.Contains("Check(x string?)", StringComparison.Ordinal))
        if externalStandIn is {} standIn {
            let external = "package Demo\n\nclass External {\n    shared {\n        " + standIn + "\n    }\n}\n"
            Assert.Equal("True", CompileAndRun([]string{printed, external}, "Demo.Probe.Run()").Trim())
        }
    }

    /// Issue #6730: a hierarchy parameter handed to a fixed non-null slot through any
    /// flow position stays pinned, so the translation asserts nothing that C# lets
    /// through. Each row names its (cref:NullFlowPosition); the enumeration below
    /// keeps a new position from going untested. `External` is imported when given.
    @Theory
    @InlineData(
        "Argument",
        nil,
        "public static class Sinks\n{\n#nullable enable\n    public static bool Accept(string x) => x == null;\n#nullable restore\n}\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => Sinks.Accept(x); }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "Argument",
        nil,
        "public class Node { }\npublic static class Sinks { public static bool Accept(params Node[] xs) => xs == null; }\npublic interface ICheck { bool Check(Node[] x); }\npublic sealed class Checker : ICheck { public bool Check(Node[] x) => Sinks.Accept(x); }",
        "new Checker().Check(default(Node[]))"
    )
    @InlineData(
        "ExpandedParamsElement",
        nil,
        "public static class Sinks\n{\n#nullable enable\n    public static bool Accept(params string[] xs) => xs[0] == null;\n#nullable restore\n}\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => Sinks.Accept(x, \"sentinel\"); }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "ConversionOperand",
        nil,
        "#nullable enable\npublic sealed class Box\n{\n    public Box(bool empty) { Empty = empty; }\n    public bool Empty { get; }\n    public static implicit operator Box(string s) => new Box(s == null);\n}\n#nullable restore\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) { Box b = x; return b.Empty; } }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "OperatorOperand",
        nil,
        "#nullable enable\npublic sealed class Box\n{\n    public static bool operator +(Box b, string s) => s == null;\n}\n#nullable restore\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => new Box() + x; }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "ExtensionReceiver",
        nil,
        "public static class Sinks\n{\n#nullable enable\n    public static bool IsNil(this string s) => s == null;\n#nullable restore\n}\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) => x.IsNil(); }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "Return",
        "#nullable enable\n    public interface ICheck { string Check(string? x); }\n#nullable restore",
        "public sealed class Checker : ICheck { public string Check(string x) => x; }",
        "new Checker().Check(default(string)) == null"
    )
    @InlineData(
        "Return",
        nil,
        "#nullable enable\npublic interface ICheck { string Check(string? x); }\n#nullable restore\npublic sealed class Checker : ICheck { public string Check(string x) => x; }",
        "new Checker().Check(default(string)) == null"
    )
    @InlineData(
        "AssignmentTarget",
        nil,
        "#nullable enable\npublic sealed class Holder { public string Value = \"\"; }\n#nullable restore\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) { var h = new Holder(); h.Value = x; return h.Value == null; } }",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "Initializer",
        nil,
        "public interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck\n{\n    public bool Check(string x)\n    {\n#nullable enable\n        string y = x;\n#nullable restore\n        return y == null;\n    }\n}",
        "new Checker().Check(default(string))"
    )
    @InlineData(
        "Unmodelled",
        nil,
        "public static class Sinks\n{\n#nullable enable\n    public static bool Accept(string x) => x == null;\n#nullable restore\n}\npublic interface ICheck { bool Check(string x); }\npublic sealed class Checker : ICheck { public bool Check(string x) { System.Func<bool> f = () => Sinks.Accept(x); return f(); } }",
        "new Checker().Check(default(string))"
    )
    func AHierarchyValueInAnyFlowPositionIntoAFixedSlot_IsPinnedAndDoesNotThrow(
        position string,
        external string?,
        types string,
        probe string
    ) {
        Assert.Contains(position, Enum.GetNames[NullFlowPosition]())
        let references = List[MetadataReference]()
        if external is {} imported {
            let (_, image) = Compile(
                "namespace Demo\n{\n    " + imported + "\n}",
                "External",
                NullableContextOptions.Enable,
                Array.Empty[MetadataReference]()
            )
            references.Add(image)
        }
        let (app, _) = Compile(
            "namespace Demo\n{\n" +
                types +
                "\n    public static class Probe\n    {\n        public static bool Run() => " +
                probe +
                ";\n    }\n}",
            "App",
            NullableContextOptions.Disable,
            references.ToArray()
        )
        let printed = Translate(app, []CSharpCompilation{app})
        Assert.False(printed.Contains("!!", StringComparison.Ordinal), printed)
        if external == nil {
            Assert.Equal("True", CompileAndRun([]string{printed}, "Demo.Probe.Run()").Trim())
        }
    }

    @Fact
    func EveryNullFlowPosition_HasAFixedSlotRegression() {
        let theory = typeof(Issue5574NullArgumentPinTests).GetMethod(
            nameof(AHierarchyValueInAnyFlowPositionIntoAFixedSlot_IsPinnedAndDoesNotThrow)
        )!!
        let covered = theory
            .GetCustomAttributes(typeof(InlineDataAttribute), false)
            .Cast[InlineDataAttribute]()
            .SelectMany((data InlineDataAttribute) -> data.GetData(theory))
            .Select((row []object?) -> row[0] as string)
            .ToHashSet()
        for position in Enum.GetNames[NullFlowPosition]() {
            Assert.Contains(position, covered)
        }
    }

    /// Issue #6730: a dereference whose evaluation order G# cannot keep (`x.Value = Effect()`,
    /// `x[0] = Effect()`) is a fixed sink. Widening `x` would emit `x!!`, which throws before the
    /// effect that C# runs first, so the hierarchy stays pinned and the effect precedes the failure.
    @Theory
    @InlineData("Box", "x.Value = Log.Effect();")
    @InlineData("string[]", "x[0] = Log.Effect();")
    func AFailedDereferenceOrderProof_IsAFixedSinkAndRunsTheEffectFirst(parameterType string, body string) {
        let (app, _) = Compile(`namespace Demo
{
    public class Box { public string Value; }
    public static class Log { public static string Trace = ""; public static string Effect() { Trace += "effect"; return "v"; } }
    public interface ICheck { void Check(` + parameterType + ` x); }
    public sealed class Checker : ICheck { public void Check(` + parameterType + ` x) { ` + body + ` } }
    public static class Probe
    {
        public static string Run()
        {
            try { new Checker().Check(default(` + parameterType + `)); return "none"; }
            catch (System.Exception) { return Log.Trace + " threw"; }
        }
    }
}`, "App", NullableContextOptions.Disable, Array.Empty[MetadataReference]())
        let printed = Translate(app, []CSharpCompilation{app})
        Assert.False(printed.Contains("!!", StringComparison.Ordinal), printed)
        Assert.Equal("effect threw", CompileAndRun([]string{printed}, "Demo.Probe.Run()").Trim())
    }

    /// Issue #6730: a source-owned EF entity property read through a sibling's emitted reference is
    /// classified by its consumer, exactly as a read in its own project is. Handing it to an
    /// imported non-null `Accept(string x)` is a fixed sink, so the property hierarchy stays pinned
    /// rather than EF-promoted, and the read gets no `!!` that would throw where C# passes the null.
    @Theory
    @InlineData("conv.DownloadFileName = default(string);", "NotNull")
    @InlineData("conv.DownloadFileName = null;", "Unknown")
    @InlineData("conv.DownloadFileName = (null!);", "Unknown")
    func ASourceOwnedPropertyReadThroughAnEmittedReference_ClassifiesItsConsumer(store string, expectedState string) {
        let (data, image) = Compile(`namespace Microsoft.EntityFrameworkCore { public class DbSet<T> { } }
namespace Demo
{
    public interface IConversion { string DownloadFileName { get; } }
    public class Conversion : IConversion { public string DownloadFileName { get; set; } }
    public class Context { public Microsoft.EntityFrameworkCore.DbSet<Conversion> Conversions { get; set; } }
    public interface IStore { void Set(Conversion c, string v); }
    public sealed class Store : IStore { public void Set(Conversion c, string v) { c.DownloadFileName = v; } }
}`, "Data", NullableContextOptions.Disable, Array.Empty[MetadataReference]())
        let (_, external) = Compile(
            "namespace Demo { public static class External { public static bool Accept(string x) => x == null; } }",
            "External",
            NullableContextOptions.Enable,
            Array.Empty[MetadataReference]()
        )
        let (core, _) = Compile(`using System.Reflection;
namespace Demo.App
{
    public static class Probe
    {
        public static string Run()
        {
            var conv = new Demo.Conversion();
            ` + store + `
            var property = typeof(Demo.Conversion).GetProperty(nameof(Demo.Conversion.DownloadFileName));
            var readState = new NullabilityInfoContext().Create(property).ReadState;
            return $"{Demo.External.Accept(conv.DownloadFileName)}/{readState}";
        }
    }
}`, "Core", NullableContextOptions.Disable, []MetadataReference{image, external})
        let repository = []CSharpCompilation{data, core}
        let dataPrinted = Translate(data, repository)
        let corePrinted = Translate(core, repository)
        if expectedState == "Unknown" {
            let isolated = Translate(core, []CSharpCompilation{core})
            Assert.Contains(
                if store.Contains("null!", StringComparison.Ordinal) {
                    "conv.DownloadFileName = (nil)"
                } else {
                    "conv.DownloadFileName = nil"
                },
                isolated,
                StringComparison.Ordinal
            )
        }
        Assert.DoesNotContain("conv.DownloadFileName!!", corePrinted, StringComparison.Ordinal)
        Assert.Contains("prop DownloadFileName string\n", dataPrinted.ReplaceLineEndings("\n"))
        let standIn = "package Demo\n\nclass External {\n    shared {\n        func Accept(x string) bool -> object?(x) == nil\n    }\n}\n"
        Assert.Equal(
            "True/$expectedState" + Environment.NewLine,
            CompileAndRun([]string{dataPrinted, corePrinted, standIn}, "Demo.App.Probe.Run()")
        )
    }

    @Theory
    @InlineData("get { return p; } set { p = value; }", "enabled")
    @InlineData("get => p; set => p = value;", "warnings")
    @InlineData("get { return p; } set { p = value; }", "disabled")
    @InlineData("get => p; set => p = value;", "disabled")
    func PinnedObliviousPropertyPreservesStorageAndMetadata(accessors string, mode string) {
        let context = switch mode {
            case "enabled": NullableContextOptions.Enable
            case "warnings": NullableContextOptions.Warnings
            default: NullableContextOptions.Disable
        }
        let directives = if mode == "enabled" { "#nullable disable\n" } else { "" }
        let mappedEntity = if mode == "disabled" { "EntityBase" } else { "Entity" }
        let (compilation, _) = Compile(directives + `using System;
using System.Reflection;
using System.ComponentModel.DataAnnotations;
namespace Microsoft.EntityFrameworkCore
{
    public class DbSet<T> { }
    public interface IC { string P { get; } }
    public class EntityBase : IC
    {
        private string p;
        [Required]
        public virtual string P { ` + accessors + ` }
        public EntityBase(string initial) { P = initial; }
    }
    public class Entity : EntityBase { public Entity(string initial) : base(initial) { } }
    public class Override : EntityBase
    {
        public Override(string initial) : base(initial) { }
        public override string P { get => base.P; set => base.P = value; }
    }
    public class Context { public Microsoft.EntityFrameworkCore.DbSet<` + mappedEntity + `> Items { get; set; } }
    public static class Probe
    {
#nullable enable
        private static bool Accept(string text) => text is null;
#nullable restore
        private static T Forward<T>(T value) => value;
        public static string Run()
        {
            var entity = new Entity("before");
            var fromConstructor = entity.P;
            entity.P = null;
            var overridden = new Override("initial");
            overridden.P = null;
            var property = typeof(Entity).GetProperty(nameof(EntityBase.P));
            var required = property.IsDefined(typeof(RequiredAttribute), true);
            var state = new NullabilityInfoContext().Create(property).ReadState;
            return $"{fromConstructor}/{Accept(Forward<string>(entity.P))}/{Accept(overridden.P)}/{required}/{state}";
        }
    }
}`, "InheritedEntity", context, Array.Empty[MetadataReference]())
        let printed = Translate(compilation, []CSharpCompilation{compilation})
        Assert.Equal(
            "before/True/True/True/Unknown" + Environment.NewLine,
            CompileAndRun(
                []string{printed},
                "Microsoft.EntityFrameworkCore.Probe.Run()",
                "System.ComponentModel.Annotations.dll"
            )
        )
    }

    @Fact
    func PinnedObliviousPropertyDoesNotRewriteQuotedQueryMembers() {
        let (compilation, _) = Compile(`using System;
using System.Linq;
namespace Microsoft.EntityFrameworkCore { public class DbSet<T> { } }
namespace Demo
{
    public interface IRow { string P { get; } }
    public class Row : IRow { public string P { get; set; } }
    public class Context { public Microsoft.EntityFrameworkCore.DbSet<Row> Rows { get; set; } }
    public interface IStore { void Set(Row row, string v); }
    public class Store : IStore { public void Set(Row row, string v) { row.P = v; } }
    public static class Probe
    {
#nullable enable
        private static bool Accept(string text) => text is null;
#nullable restore
        public static bool Pin()
        {
            var row = new Row();
            row.P = null;
            return Accept(row.P);
        }

        public static string Run()
        {
            var rows = Enumerable.Empty<Row>().AsQueryable();
            var query = from r in rows
                        let property = r.P
                        where r.P == "a"
                        orderby r.P
                        select r.P;
            var grouped = from r in rows
                          join s in rows on r.P equals s.P
                          group r.P by s.P;
            return query.Expression.ToString() + grouped.Expression.ToString();
        }
    }
}`, "QuotedQuery", NullableContextOptions.Disable, Array.Empty[MetadataReference]())
        let printed = Translate(compilation, []CSharpCompilation{compilation})
        let query = printed[printed.IndexOf("func Run()", StringComparison.Ordinal) ..]
        Assert.Contains("-> r.P == ", query, StringComparison.Ordinal)
        Assert.DoesNotContain("??", query, StringComparison.Ordinal)
        Assert.DoesNotContain(
            "cast[string]",
            query[.. query.IndexOf("let grouped", StringComparison.Ordinal)],
            StringComparison.Ordinal
        )
    }

    @Fact
    func PinnedObliviousGroupKeyRetainsTheQueryProvider() {
        let external = CompileFixedStringSink()
        let (compilation, _) = Compile(`using System;
using System.Linq;
namespace Demo
{
    public interface IRow { string P { get; } }
    public class Row : IRow { public string P { get; set; } }
    public static class Probe
    {
        public static bool Pin()
        {
            var row = new Row();
            row.P = null;
            return FixedStringSink.Accept(row.P);
        }
        public static bool Run()
        {
            var rows = Queryable.AsQueryable(new Row[0]);
            var grouped = from r in rows group r by r.P into g select g.Key;
            return grouped.Expression.ToString().Contains(".GroupBy(") && grouped.Count() == 0;
        }
    }
}`, "PinnedGrouping", NullableContextOptions.Disable, []MetadataReference{external})
        let printed = Translate(compilation, []CSharpCompilation{compilation})
        Assert.Contains("-> cast[string](string?(r.P))", printed, StringComparison.Ordinal)
        Assert.Equal(
            "True" + Environment.NewLine,
            CompileAndRun([]string{printed, FixedStringSinkStandIn}, "Demo.Probe.Run()", "System.Linq.Queryable.dll")
        )
    }

    @Theory
    @InlineData(NullableContextOptions.Disable, "")
    @InlineData(NullableContextOptions.Warnings, "")
    @InlineData(NullableContextOptions.Enable, "#nullable disable\n")
    func PinnedObliviousReadsInQuotedNonNullSlots(mode NullableContextOptions, directive string) {
        let external = CompileFixedStringSink()
        let (compilation, _) = Compile(directive + `using System;
using System.Collections.Generic;
using System.Linq;
namespace Demo
{
    public interface IRow { string P { get; } string Inh { get; } }
    public class Row : IRow
    {
        public string P { get; set; }
        public string Inh { get; set; }
        public void Clear() { P = null; Inh = null; }
        public bool Pin() => FixedStringSink.Accept(P) && FixedStringSink.Accept(Inh);
    }
#nullable enable
    public class Dto
    {
        public string N { get; set; } = "";
    }
#nullable disable
    public static class Probe
    {
        private static bool Predicate()
        {
            var rows = Queryable.AsQueryable(new Row[] { new Row { P = "a", Inh = "abc" } });
            var names = new List<string> { "a" };
            var filtered = from r in rows where names.Contains(r.P) && r.Inh.Contains(r.P) select r;
            return filtered.Count() == 1;
        }
        private static string ProjectionAndCompositeKey()
        {
            var rows = Queryable.AsQueryable(new Row[] { new Row { P = "a", Inh = "abc" } });
            var names = new List<string> { "a" };
            var filtered = from r in rows where names.Contains(r.P) && r.Inh.Contains(r.P) select r;
            var anon = filtered.Select(r => new { r.P, r.Inh }).First();
            var groups = from r in filtered group r by new { r.P, r.Inh } into g select g.Key;
            return anon.P + ":" + groups.First().Inh;
        }
        private static void BindDtoInitializer()
        {
            var rows = Queryable.AsQueryable(new Row[0]);
            var dto = rows.Select(r => new Dto { N = r.P });
        }
        public static string Run() => Predicate() + "/" + ProjectionAndCompositeKey();
    }
}`, "PinnedQuotedSlots", mode, []MetadataReference{external})
        let printed = Translate(compilation, []CSharpCompilation{compilation})
        Assert.Equal(
            "True/a:abc" + Environment.NewLine,
            CompileAndRun([]string{printed, FixedStringSinkStandIn}, "Demo.Probe.Run()", "System.Linq.Queryable.dll")
        )
    }

    @Fact
    func PinnedPropertyWithOnlyTypedDefaultKeepsItsOriginalQueryContract() {
        let external = CompileFixedStringSink()
        let (compilation, _) = Compile(`using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
namespace Demo
{
    public interface IRow { string P { get; } }
    public class Row : IRow
    {
        public string P { get; set; }
        public void Clear() { P = default(string); }
        public bool Pin() => FixedStringSink.Accept(P);
    }
    public static class Extensions
    {
        public static string Ex(this string s) => s + "!";
    }
    public static class Probe
    {
        private static List<string> Names(IQueryable<Row> rows) => rows.Select(r => r.P).ToList();
        private static string MemberName(Expression<Func<Row, object>> e) => ((MemberExpression)e.Body).Member.Name;
        public static string Run()
        {
            var rows = Queryable.AsQueryable(new Row[] { new Row { P = "a" } });
            var q = rows.Select(r => r.P.Ex());
            var boxed = rows.Select(r => (object)r.P);
            return Names(rows)[0] + "/" + MemberName(r => r.P) + "/" + q.First() + "/" + boxed.First();
        }
    }
}`, "PinnedDefaultQuery", NullableContextOptions.Disable, []MetadataReference{external})
        let printed = Translate(compilation, []CSharpCompilation{compilation})
        Assert.Equal(
            "a/P/a!/a" + Environment.NewLine,
            CompileAndRun([]string{printed, FixedStringSinkStandIn}, "Demo.Probe.Run()", "System.Linq.Queryable.dll")
        )
    }

    @Fact
    func PinnedPropertyQuotedThroughASiblingKeepsWiderMemberSelectorShape() {
        let external = CompileFixedStringSink()
        let (library, image) = Compile(`namespace Demo
{
    public interface IHas { string P { get; } }
    public class Conv : IHas { public string P { get; set; } }
}`, "QuotedLibrary", NullableContextOptions.Disable, Array.Empty[MetadataReference]())
        let (writer, _) = Compile(`namespace Demo.Tests
{
    public static class Writer
    {
        public static bool Pin(Demo.Conv c) { c.P = null; return Demo.FixedStringSink.Accept(c.P); }
    }
}`, "QuotedWriter", NullableContextOptions.Disable, []MetadataReference{image, external})
        let (app, _) = Compile(`using System;
using System.Linq.Expressions;
namespace Demo.App
{
    public static class Probe
    {
        private static string Name<T>(Expression<Func<Demo.Conv, T>> e) => ((MemberExpression)e.Body).Member.Name;
        private static string ExplicitName(Expression<Func<Demo.Conv, object>> e)
        {
            var cast = (UnaryExpression)e.Body;
            return $"{cast.NodeType}:{((MemberExpression)cast.Operand).Member.Name}";
        }
        public static string Run() => Name<object>(c => c.P) + "/" + Name<IComparable>(c => c.P) +
            "/" + ExplicitName(c => (object)c.P);
    }
}`, "QuotedApp", NullableContextOptions.Disable, []MetadataReference{image})
        let repository = []CSharpCompilation{library, writer, app}
        let printed = repository.Select((compilation CSharpCompilation) -> Translate(compilation, repository)).ToList()
        printed.Add(FixedStringSinkStandIn)
        let trees = printed
            .Select(
                (source string, index int32) -> GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SyntaxTree
                    .Parse(GSharp.Core.CodeAnalysis.Text.SourceText.From(source, "Unit" + index.ToString()))
            )
            .ToImmutableArray()
        let scope_ = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, trees)
        let errors = scope_
            .Diagnostics
            .Concat(GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(scope_).Diagnostics)
            .Where((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.IsError)
            .OrderBy((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Location.Span.Start)
            .ToArray()
        Assert.Equal(3, errors.Length)
        var offset = 0
        for error in errors {
            let propertyStart = printed[2].IndexOf("c.P", offset, StringComparison.Ordinal)
            Assert.True(propertyStart >= 0, printed[2])
            Assert.Equal("GS0473", error.Id)
            Assert.Equal("Unit2", error.Location.FileName)
            Assert.Equal(propertyStart, error.Location.Span.Start)
            Assert.Equal("c.P".Length, error.Location.Span.Length)
            offset = propertyStart + "c.P".Length
        }
    }

    shared {
        private const FixedStringSinkStandIn string = "package Demo\n\nshared class FixedStringSink {\n    func Accept(s string) bool -> object?(s) == nil\n}\n"

        private func CompileFixedStringSink() MetadataReference {
            let (_, image) = Compile(
                "namespace Demo { public static class FixedStringSink { public static bool Accept(string s) => s == null; } }",
                "FixedStrings",
                NullableContextOptions.Enable,
                Array.Empty[MetadataReference]()
            )
            return image
        }

        private func TranslateBound(source(Path string, Source string)) string {
            let compilation = CompileFiles("Snippet", nil, source)
            let printed = TranslateFile(compilation, source.Path, []CSharpCompilation{compilation})
            TranslationTestValidation.AssertBinds(printed)
            return printed
        }

        private func TranslateFile(
            compilation CSharpCompilation,
            path string,
            repository IReadOnlyList[CSharpCompilation]
        ) string {
            let tree = compilation.SyntaxTrees.First((t SyntaxTree) -> t.FilePath == path)
            let model = compilation.GetSemanticModel(tree)
            let context = TranslationContext(
                compilation,
                model,
                tree.FilePath,
                siblingCompilations: repository,
                repositoryCompilations: repository
            )
            return GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, model), context)
            )
        }

        private func CompileFiles(
            name string,
            reference MetadataReference?,
            sources ...(Path string, Source string)
        ) CSharpCompilation {
            let trees = sources
                .Select(
                    (source(Path string, Source string)) -> CSharpSyntaxTree.ParseText(
                        source.Source,
                        CSharpParseOptions(LanguageVersion.Latest),
                        path: source.Path
                    )
                )
                .ToArray()
            var references = CSharpProjectLoader.RuntimeReferences().ToList()
            if reference != nil {
                references.Add(reference)
            }
            let compilation = CSharpCompilation.Create(
                name,
                trees,
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            Assert.DoesNotContain(
                compilation.GetDiagnostics(),
                (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
            )
            return compilation
        }

        private func Translate(compilation CSharpCompilation, repository IReadOnlyList[CSharpCompilation]) string {
            let tree = Assert.Single(compilation.SyntaxTrees)
            let model = compilation.GetSemanticModel(tree)
            let document = LoadedDocument(tree.FilePath, tree, model)
            let context = TranslationContext(
                compilation,
                model,
                document.FilePath,
                siblingCompilations: repository,
                repositoryCompilations: repository
            )
            return GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        }

        private func Compile(
            source string,
            assemblyName string,
            nullable NullableContextOptions,
            references IReadOnlyList[MetadataReference]
        )(Compilation CSharpCompilation, Image MetadataReference) {
            let tree = CSharpSyntaxTree.ParseText(
                source,
                CSharpParseOptions(LanguageVersion.Latest),
                path: assemblyName + ".cs"
            )
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{tree},
                // The snippet's own `Gsharp.Runtime.Values` stands in for the migrated project.
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Where(
                        (reference MetadataReference) -> !(reference.Display ?? "").EndsWith(
                            "Gsharp.Runtime.Values.dll",
                            StringComparison.Ordinal
                        )
                    )
                    .Concat(references),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(nullable)
            )
            using let peStream = MemoryStream()
            let emit = compilation.Emit(peStream)
            Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
            peStream.Position = 0
            return (compilation, MetadataReference.CreateFromStream(peStream))
        }

        private func CompileAndRun(
            printedFiles IReadOnlyList[string],
            callExpression string,
            referenceFileName string? = nil
        ) string {
            let compiler string? = FindCompiler()
            Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
            let workDir = Path.Combine(AppContext.BaseDirectory, "issue-5574-e2e", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDir)
            try {
                let dllPath = Path.Combine(workDir, "Snippet.dll")
                let arguments = List[string]{compiler!!, "/target:exe", "/out:$dllPath"}
                if referenceFileName != nil {
                    arguments.Add(
                        "/reference:" +
                            Path.Combine(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, referenceFileName)
                    )
                }
                for var i = 0; i < printedFiles.Count; i++ {
                    let gsPath = Path.Combine(workDir, "Unit$i.gs")
                    File.WriteAllText(gsPath, printedFiles[i])
                    arguments.Add(gsPath)
                }
                let entryPath = Path.Combine(workDir, "Main.gs")
                File.WriteAllText(
                    entryPath,
                    "import System${Environment.NewLine}${Environment.NewLine}Console.WriteLine($callExpression)${Environment.NewLine}"
                )
                arguments.Add(entryPath)
                let (compileExit, compileOutput) = RunDotnet(arguments.ToArray())
                Assert.True(
                    compileExit == 0 && !compileOutput.Contains("error", StringComparison.OrdinalIgnoreCase),
                    "gsc must compile the translated snippet with zero errors. Output:\n" + compileOutput + `

Translated G#:
` + string.Join(Environment.NewLine, printedFiles)
                )
                let (runExit, runOutput) = RunDotnet(dllPath)
                Assert.True(runExit == 0, "Translated snippet must run successfully. Output:\n" + runOutput)
                return runOutput
            } finally {
                Directory.Delete(workDir, recursive: true)
            }
        }

        private func RunDotnet(arguments ...string)(Exit int32, Output string) {
            let startInfo = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            for argument in arguments {
                startInfo.ArgumentList.Add(argument)
            }
            using let process Process? = Process.Start(startInfo)
            Assert.NotNull(process)
            let stdout = process!!.StandardOutput.ReadToEndAsync()
            let stderr = process!!.StandardError.ReadToEndAsync()
            if !process!!.WaitForExit(TimeSpan.FromMinutes(5)) {
                process!!.Kill(entireProcessTree: true)
                Assert.Fail("dotnet " + string.Join(' ', arguments) + " did not exit within 5 minutes.")
            }
            let output = StringBuilder()
            output.Append(stdout.GetAwaiter().GetResult())
            output.Append(stderr.GetAwaiter().GetResult())
            return (process!!.ExitCode, output.ToString())
        }

        private func FindCompiler() string? {
            var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while directory != nil {
                for configuration in[]string{"Release", "Debug"} {
                    let candidate = Path.Combine(directory.FullName, "out", "bin", configuration, "Compiler", "gsc.dll")
                    if File.Exists(candidate) {
                        return candidate
                    }
                }
                directory = directory.Parent
            }
            return nil
        }
    }
}
