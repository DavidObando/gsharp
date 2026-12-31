// <copyright file="Issue5508NullArgumentPromotionTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #5508: a C# `null!` (or `null`) ARGUMENT is the author saying "null
/// goes here". Before #4316 gsc accepted `nil` at a non-nullable class
/// parameter, so cs2gs could keep the parameter `Frame`; after #4316 that is
/// GS0155/GS0154 and, through constructor resolution, GS0214.
///
/// The shared decision is `ShouldPromoteToNullableReference` consulting
/// `ObliviousNullabilityAnalyzer.IsNullArgumentTarget`. Contract, one row per
/// shape (old output -> new output):
///
/// | # | C# (nullable enabled) | old | new |
/// | - | --- | --- | --- |
/// | 1 | `: base(header, null!)` into `Frame(Header, Frame parent)` | `parent Frame` | `parent Frame?` |
/// | 2 | `M(null)` into `M(Frame parent)` | `parent Frame` | `parent Frame?` |
/// | 3 | `Parent = parent;` after row 1/2 | `Parent Frame` | `Parent Frame?` (a bare `!!` would throw on the stored null) |
/// | 4 | `Sub(h, Frame p) : base(h, p)` + `new Sub(h, null!)` | both `Frame` | both `Frame?` |
/// | 5 | no call passes null | `parent Frame` | unchanged (discrimination) |
/// | 6 | `Parent = parent!;` (author asserts non-null) | unchanged | unchanged: no forwarding |
/// | 7 | `virtual M(Frame parent)` called with `null!` | `parent Frame` | `parent Frame?` across the source hierarchy (#5524) |
/// | 8 | `null!` passed from a SIBLING project | `parent Frame` | `parent Frame?` |
/// | 10 | `nameof(parameter)` beside a `null` argument | translator crash (default argument array) | unchanged output |
/// | 11 | `return null;` in a generated override of `Payload Read()` | `return nil` (GS0155) | `return default(Payload)` |
/// | 12 | `Uri.EscapeDataString(null)` in a generated file (imported non-null parameter) | `nil` (GS0154) | `default(string)` |
/// | 13 | `string.IsNullOrEmpty(null)` (`string?` parameter), a widened parameter, and `null` / `null!` into a non-null slot in hand-authored code | `nil` | unchanged: `nil` |
/// | 14 | `i.Filter = null;` in a generated file into a property #3676 widens | `nil` | unchanged: `nil` |
/// | 15 | `Collect(Node? model)` called with `model: null`, and a `when model != null` call of `Follow(Node model)` | `Follow(model Node)` | unchanged: `Follow(model Node)` (an annotated source is not a forward) |
/// | 16 | `return null;` in a generated override of `Payload[] Read()` | `return nil` (GS0155) | `return default([]Payload)` |
/// | 17 | `record Key(string Value) : IKey` + `new Key(null!)` (interface fixes the property) | unchanged | unchanged: the positional parameter keeps the property's contract |
/// | 18 | `Box<T>(T value)` + `new Box<string>(null!)` | unchanged | unchanged: eligibility is read off the declaration, not the substituted `string` |
/// | 19 | `null!` passed from a sibling project bound through its EMITTED reference assembly | `parent Frame` | `parent Frame?` |
/// | 20 | two unrelated projects declare the same `Demo.Frame(Header, Frame)`; only one passes `null!` | both widen | only the calling project's declaration widens |
/// | 21 | `static Node Identity(Node node) => node;` + `Identity(null!)` | `node Node` and `Node` (a `node!!` return bridge throws) | `node Node?` and `Node?` |
/// | 22 | `Run(Node n, Node value) => n.Keep(value)` (extension) + `Run(n, null!)` | `Keep`'s `value` stays `Node`; `value!!` throws | `Keep`'s `value Node?` |
/// | 23 | `Task<Node> Pass(Task<Node> task) => task;` + `Pass(null!)` | unchanged | unchanged: a task reference has no widened spelling in the return rendering |
/// | 24 | `set => stored = value;` behind a widened constructor store | field `stored Node` | field and property `Node?` |
/// | 25 | two versions of assembly `Lib` declare the same `Demo.Frame(Header, Frame)`; only v2 is called with `null!` | v1 widens too | only v2 widens (full assembly identity in the key) |
/// | 26 | `M(default(int))` into `M(object value)` | would widen `value` | unchanged: a value-type default is no null |
/// | 27 | `Library.Sink(p)` from a consumer whose `p` receives `null!`; `Sink` is bound through the emitted reference assembly | `Sink(p!!)` throws | `Sink(p)` |
/// | 28 | `set => Sink(value);` behind a widened constructor store | `Sink(Node value)` stays non-null, the setter passes a `Node?` | `Sink` widens (the setter's `value` is the property) |
/// | 29 | linked `Frame.cs` compiled by A and B; C passes `null!` through B's emitted reference assembly | A and B translate the linked file differently | A, B and C agree: `parent Frame?` |
/// | 30 | linked `Forward(Node p) => Sink(p)` compiled by A and B with `Sink` in different files; C passes `null!` to A's `Forward` through A's emitted reference | A emits `Sink(p)`, B emits `Sink(p!!)` | A and B emit the same linked file |
/// | 31 | generated `override Payload Read(string text) => null;` and a block-bodied generated getter `return null;` | `nil` (GS0155) | `default(Payload)` |
/// | 32 | generated `Enum.Parse(value: null, enumType: typeof(DayOfWeek))` (named argument) | `nil` (GS0154) | `default(string)` |
/// | 33 | A and B link `Sink.cs`; only B gets null evidence; a consumer queries A's emitted-reference parameter | consumer bridges `p!!` | no bridge (the assembly key resolves back to the source aliases) |
/// | 34 | `Node Run() => Identity(null!)` and `Node Read() => stored` after a null-seeded store | returns assert `!!` | the returns widen |
/// | 35 | `Run(Node p) => p.Ignore()` (extension, no arguments) + `Run(null!)` | `p!!` receiver throws | `Ignore`'s `this` parameter widens |
/// | 36 | generated override `T Read()` of `Base<T> where T : class` returning `null` | `nil` | `default(T)` |
/// | 37 | A and B link `State.cs`, only B stores null; C's `Node Read() => State.Stored` through A's emitted reference | `Stored!!` throws | the return widens (alias at every step) |
/// | 38 | `get => stored` / `get { return stored; }` / `Node Value => stored` behind a widened store | getter asserts `stored!!` | getter and property widen |
/// | 39 | `record Entry(Node Item)` + `new Entry(null!)` + `Read(Entry e) => e.Item` | `e.Item!!` throws | `Read` widens |
/// | 40 | emitted-reference `record Key(string Value) : IKey`; a consumer forwards a widened parameter into `new Key(p)` | no bridge | bridged: the fixed property keeps the parameter non-null |
/// | 42 | unreachable `return null;` after a `[DoesNotReturn]` helper into a non-nullable class return (`SpillSequenceSpiller`) | `return nil` (GS0155) | `return default(BoundSpillSequenceExpression)` |
/// | 43 | reachable `return null;` and `return null!;` into a non-nullable class return in hand-authored code | `return nil` (GS0155) | unchanged: `return nil` (GS0155) |
/// | 9 | `Parent = parent;` into a `virtual` property | `Parent Node` | unchanged: overrides keep the base type |
open class Issue5508NullArgumentPromotionTests {
    private const FrameSource string = `
namespace Demo
{
    public class Header { }
    public abstract class Frame
    {
        public Frame(Header header, Frame parent) { Header = header; Parent = parent; }
        public Header Header { get; }
        public virtual int Version => Parent.Version.GetHashCode();
        protected Frame Parent { get; }
    }
}`

    /// Row 1 (Oahu `Id3Tag.cs:8`).
    @Fact
    func NullForgivenConstructorArgument_PromotesParameter() {
        let printed = TranslateEnabled(("Frame.cs", FrameSource), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
        public static Tag Create(Header header) => new Tag(header);
    }
}`))
        Assert.Contains("parent Frame?", printed[0])
        Assert.Contains("base(header, nil)", printed[1])
    }

    /// Row 3: the stored slot must follow, or the bridge would throw.
    @Fact
    func PromotedParameter_StoredIntoProperty_PromotesProperty() {
        let printed = TranslateEnabled(("Frame.cs", FrameSource), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`))
        Assert.Contains("prop Parent Frame?", printed[0].Replace("  ", " "))
    }

    /// Row 2.
    @Fact
    func PlainNullMethodArgument_PromotesParameter() {
        let printed = TranslateEnabled(("Walker.cs", `
namespace Demo
{
    public class Node { }
    public static class Walker
    {
        public static int Depth(Node start, Node parent) => start == parent ? 0 : 1;
        public static int Run(Node n) => Depth(n, null);
    }
}`))
        Assert.Contains("parent Node?", printed[0])
        Assert.DoesNotContain("start Node?", printed[0])
    }

    /// Row 4: forwarding through a subclass constructor.
    @Fact
    func ForwardedParameter_PromotesCalleeParameter() {
        let printed = TranslateEnabled(("Frame.cs", FrameSource), ("Sub.cs", `
namespace Demo
{
    public class Sub : Frame
    {
        public Sub(Header h, Frame p) : base(h, p) { }
    }
    public static class Make
    {
        public static Sub Root(Header h) => new Sub(h, null!);
    }
}`))
        Assert.Contains("parent Frame?", printed[0])
        Assert.Contains("p Frame?", printed[1])
    }

    /// Row 5: evidence-driven, not a blanket widening.
    @Fact
    func NoNullArgument_StaysNonNullable() {
        let printed = TranslateEnabled(("Frame.cs", FrameSource), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        public Tag(Header header, Frame parent) : base(header, parent) { }
    }
}`))
        Assert.Contains("parent Frame", printed[0])
        Assert.DoesNotContain("parent Frame?", printed[0])
        Assert.DoesNotContain("Parent Frame?", printed[0])
    }

    /// Suppression is erased when the source destination joins the widening closure.
    @Fact
    func NullForgivenForward_PromotesTheStoredSlotWithoutThrowing() {
        let printed = TranslateEnabled(("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Holder
    {
        public Holder(Node node) { Stored = node!; }
        public Node Stored { get; }
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("node Node?", printed[0])
        Assert.Contains("Stored Node?", printed[0].Replace("  ", " "))
        Assert.DoesNotContain("node!!", printed[0])
    }

    /// #5524: source overrides and forwarding storage share one decision.
    @Fact
    func VirtualHierarchy_WidensTogetherAndPreservesRuntimeBehavior() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public class Node { }
public class Base {
    public Node Stored = new Node();
    public virtual bool Accept(Node parent) { Stored = parent; return ReferenceEquals(parent, null); }
}
public class Derived : Base {
    public override bool Accept(Node child) { return ReferenceEquals(child, null); }
}
public static class Demo {
    public static string Run() {
        var b = new Base();
        Base d = new Derived();
        return b.Accept(null!) + "|" + ReferenceEquals(b.Stored, null) + "|" + d.Accept(null!);
    }
}
`, strictIl: true, expectedOutput: "True|True|True")
        Assert.Contains("parent Node?", printed, StringComparison.Ordinal)
        Assert.Contains("child Node?", printed, StringComparison.Ordinal)
        Assert.Contains("Stored Node?", printed, StringComparison.Ordinal)
    }

    /// #5524: the issue's own example. A call through the base passes `null!`, so the base
    /// parameter and the override's parameter widen together, and the direct-read `var`
    /// aliases read them as nullable.
    @Fact
    func Issue5524_WalkerExample_WidensTheHierarchy() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public class Node { }
public class Walker {
    public virtual int Depth(Node parent) { var p = parent; return p == null ? 0 : 1; }
    public int Go() => Depth(null!);
}
public class Deep : Walker { public override int Depth(Node child) { var c = child; return c == null ? 10 : 11; } }
public static class Demo { public static string Run() => new Walker().Go() + "|" + new Deep().Go(); }
`, strictIl: true, expectedOutput: "0|10")
        Assert.Contains("parent Node?", printed, StringComparison.Ordinal)
        Assert.Contains("child Node?", printed, StringComparison.Ordinal)
    }

    /// #5524: a `var` alias is unannotated inferred storage, so it forwards a widened
    /// constructor parameter into the field it is stored in.
    @Fact
    func Issue5524_VarAliasConstructorForwarding_WidensTheField() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public class Node { }
public class Holder {
    public Node Parent = new Node();
    public Holder(Node parent) { var local = parent; Parent = local; }
}
public static class Demo { public static string Run() => ReferenceEquals(new Holder(null!).Parent, null).ToString(); }
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("parent Node?", printed, StringComparison.Ordinal)
        Assert.Contains("Parent Node?", printed, StringComparison.Ordinal)
    }

    /// #5524/#6643: a `var` alias of an override's widened parameter forwards into an interface
    /// property, which widens with its implementation (an output property of a closed hierarchy).
    @Fact
    func Issue5524_VarAliasThroughHierarchy_WidensTheInterfaceProperty() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public class Node { }
public interface IStore { Node Value { get; set; } }
public class Store : IStore { public virtual Node Value { get; set; } = new Node(); }
public class Base { public virtual bool Accept(Node first, IStore s) => first == null; }
public class Derived : Base {
    public override bool Accept(Node second, IStore s) { var copy = second; s.Value = copy; return copy == null; }
}
public static class Demo {
    public static string Run() { IStore s = new Store(); Base b = new Derived(); return b.Accept(null!, s) + "|" + (s.Value == null); }
}
`, strictIl: true, expectedOutput: "True|True")
        Assert.Contains("first Node?", printed, StringComparison.Ordinal)
        Assert.Contains("second Node?", printed, StringComparison.Ordinal)
        Assert.Contains("Value Node?", printed, StringComparison.Ordinal)
    }

    @Fact
    func NullAssignedToOverrideParameter_WidensTheHierarchy() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public class Base { public virtual bool Accept(string parent) => true; }
public class Derived : Base {
    public override bool Accept(string child) { child = null!; return child == null; }
}
public static class Demo {
    public static string Run() { Base value = new Derived(); return value.Accept("hello").ToString(); }
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("parent string?", printed, StringComparison.Ordinal)
        Assert.Contains("child string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func NullableBaseInput_PropagatesNullToItsOverride() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public class Base { public virtual bool Accept(string? parent) => ReferenceEquals(parent, null); }
public class Derived : Base { public override bool Accept(string child) => ReferenceEquals(child, null); }
public static class Demo {
    public static string Run() { Base value = new Derived(); return value.Accept(null!).ToString(); }
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("parent string?", printed, StringComparison.Ordinal)
        Assert.Contains("child string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func NullableBaseInput_ForwardedNullWidensItsOverride() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public class Base { public virtual bool Accept(string? parent) => ReferenceEquals(parent, null); }
public class Derived : Base { public override bool Accept(string child) => ReferenceEquals(child, null); }
public static class Demo {
    static bool Forward(Base b, string value) => b.Accept(value);
    public static string Run() => Forward(new Derived(), null!).ToString();
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("value string?", printed, StringComparison.Ordinal)
        Assert.Contains("parent string?", printed, StringComparison.Ordinal)
        Assert.Contains("child string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func ParamsElementAndArrayReferenceHierarchy_ArePinnedTogether() {
        let compilation = Compile("Positions", NullableContextOptions.Enable, nil, ("Positions.cs", `
public class Base { public virtual int Count(params string[] values) => values.Length; }
public class Derived : Base { public override int Count(string[] values) => values.Length; }
public static class Demo { public static int Run() { Base b = new Derived(); return b.Count("a", null!); } }
`))
        let parent = compilation
            .GetTypeByMetadataName("Base")!!
            .GetMembers("Count")
            .OfType[IMethodSymbol]()
            .Single()
            .Parameters[0]
        let child = compilation
            .GetTypeByMetadataName("Derived")!!
            .GetMembers("Count")
            .OfType[IMethodSymbol]()
            .Single()
            .Parameters[0]
        Assert.True(parent.IsParams, "parent must be params")
        Assert.True(
            ObliviousNullabilityAnalyzer.IsNullArgumentHierarchyPinned(compilation, parent, nil),
            "parent must be pinned"
        )
        Assert.True(
            ObliviousNullabilityAnalyzer.IsNullArgumentHierarchyPinned(compilation, child, nil),
            "child must be pinned"
        )
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
public class Base { public virtual int Count(params string[] values) => values.Length; }
public class Derived : Base { public override int Count(string[] values) => values.Length; }
public static class Demo {
    public static string Run() { Base b = new Derived(); return b.Count("a", null!).ToString(); }
}
`, strictIl: true, expectedOutput: "2")
        Assert.DoesNotContain("values ...string?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("values []string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func PinnedParamsHierarchy_DeferredReceiverKeepsTypedDefaultInline() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Base { public virtual int Count(params string[] values) => values.Length; }
public class Derived : Base { public override int Count(string[] values) => values.Length; }
public static class Demo {
    private static int calls;
    private static string Mark() { calls++; return "x"; }
    public static string Run() {
        Base? b = new Derived();
        var count = b!.Count(Mark(), null!);
        return count.ToString() + "|" + calls;
    }
}
`, strictIl: true, expectedOutput: "2|1")
    }

    @Fact
    func NullableParamsArray_DoesNotBypassUnsafeElementReads() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using Library;
public class Base {
    public virtual string Accept(params string[]? data) => Api.Sink(data![0]);
}
public class Derived : Base {
    public override string Accept(params string[]? data) => Api.Sink(data![0]);
}
public static class Demo {
    public static string Run() {
        Base first = new Base(), second = new Derived();
        return first.Accept(null!, "x") + "|" + second.Accept(null!, "x");
    }
}
`, `
#nullable enable
namespace Library;
public static class Api { public static string Sink(string value) => value == null ? "null" : value; }
`, strictIl: true, expectedOutput: "null|null")
        Assert.DoesNotContain("data ...string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func InterfaceHierarchy_WidensBothImplementations() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public class Node { }
public interface IWalker { string Walk(Node contract); }
public class First : IWalker { public string Walk(Node first) => ReferenceEquals(first, null) ? "A" : "a"; }
public class Second : IWalker { public string Walk(Node second) => ReferenceEquals(second, null) ? "B" : "b"; }
public static class Demo {
    public static string Run() { IWalker a = new First(), b = new Second(); return a.Walk(null!) + b.Walk(null!); }
}
`, strictIl: true, expectedOutput: "AB")
        Assert.Contains("contract Node?", printed, StringComparison.Ordinal)
        Assert.Contains("first Node?", printed, StringComparison.Ordinal)
        Assert.Contains("second Node?", printed, StringComparison.Ordinal)
    }

    @Fact
    func IndexerInputHierarchy_WidensWithoutChangingItsOutput() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface ITable { bool this[string contract] { get; } }
public class First : ITable { public bool this[string first] => ReferenceEquals(first, null); }
public class Second : ITable { public bool this[string second] => ReferenceEquals(second, null); }
public static class Demo {
    public static string Run() { ITable a = new First(), b = new Second(); return a[null!] + "|" + b[null!]; }
}
`, strictIl: true, expectedOutput: "True|True")
        Assert.Contains("contract string?", printed, StringComparison.Ordinal)
        Assert.Contains("first string?", printed, StringComparison.Ordinal)
        Assert.Contains("second string?", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("bool?", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Accept(null!)")
    @InlineData("((Base)this).Accept(null!)")
    func ImportedBase_PinsTheWholeHierarchy(call string) {
        let external = Compile("External", NullableContextOptions.Enable, nil, ("Base.cs", `
public class Base { public virtual bool Accept(string value) => true; }
`))
        let image = System.IO.MemoryStream()
        Assert.True(external.Emit(image).Success)
        image.Position = 0
        let source = `
public class Derived : Base {
    public override bool Accept(string item) => item == null;
    public bool Run() => /*CALL*/;
}
`.Replace("/*CALL*/", call)
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Derived.cs", source)
        )
        let tree = consumer.SyntaxTrees.Single()
        let method = consumer.GetTypeByMetadataName("Derived")!!.GetMembers("Accept").OfType[IMethodSymbol]().Single()
        Assert.False(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(consumer, method.Parameters[0], nil))
        let context = TranslationContext(
            consumer,
            consumer.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{consumer}
        )
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, consumer.GetSemanticModel(tree)),
                context
            )
        )
        Assert.Contains("item string", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("item string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func CrossProjectMetadataReference_PromotesSourceOwnedBase() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Base.cs", `
public class Base { public virtual bool Accept(string parent) => true; }
`))
        let image = System.IO.MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Derived.cs", `
public class Derived : Base {
    public override bool Accept(string child) => true;
    public bool Run() => Accept(null!);
}
`)
        )
        let siblings = []CSharpCompilation{library, consumer}
        let baseParameter = library
            .GetTypeByMetadataName("Base")!!
            .GetMembers("Accept")
            .OfType[IMethodSymbol]()
            .Single()
            .Parameters[0]
        let childParameter = consumer
            .GetTypeByMetadataName("Derived")!!
            .GetMembers("Accept")
            .OfType[IMethodSymbol]()
            .Single()
            .Parameters[0]
        Assert.True(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(library, baseParameter, siblings))
        Assert.True(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(consumer, childParameter, siblings))
    }

    @Fact
    func ImportedNameofProperty_DoesNotPinSourceHierarchy() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Store.cs", `
public interface IStore { string Value { get; set; } }
public class Store : IStore {
    public string Value { get; set; } = "initial";
    public void Clear() { Value = null!; }
}`))
        let image = System.IO.MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Consumer.cs", `
public class Consumer { public string Name => nameof(IStore.Value); }
`)
        )
        let siblings = []CSharpCompilation{library, consumer}
        let property = library.GetTypeByMetadataName("IStore")!!.GetMembers("Value").OfType[IPropertySymbol]().Single()
        Assert.True(ObliviousNullabilityAnalyzer.IsNullArgumentTarget(library, property, siblings))
    }

    @Fact
    func LocalFunctionForwarding_WidensTheWholeHierarchy() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Node { }
public class Base { public virtual bool Accept(Node first) => first == null; }
public class Derived : Base {
    public override bool Accept(Node second) { bool Local(Node p) => true; return Local(second); }
    public bool Run() => Accept(null!);
}
public static class Demo { public static string Run() => new Derived().Run().ToString(); }
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("first Node?", printed, StringComparison.Ordinal)
        Assert.Contains("second Node?", printed, StringComparison.Ordinal)
        Assert.Contains("p Node?", printed, StringComparison.Ordinal)
    }

    @Fact
    func LocalFunctionForwarding_WidensSourceOnlyVirtualWithoutOverrides() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Node { }
public class Base { public virtual bool Accept(Node n) => n == null; }
public static class Demo {
    public static bool Forward(Node input) {
        bool Relay(Node value) => new Base().Accept(value);
        return Relay(input);
    }
    public static string Run() => Forward(null!).ToString();
}
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("input Node?", printed, StringComparison.Ordinal)
        Assert.Contains("value Node?", printed, StringComparison.Ordinal)
        Assert.Contains("n Node?", printed, StringComparison.Ordinal)
    }

    @Fact
    func LocalFunctionForwarding_ToImportedNonNullSink_PinsHierarchy() {
        let printed = TranslateEnabled("imported contract pins the hierarchy", ("Hierarchy.cs", `
#nullable enable
using System;
public class Base { public virtual bool Accept(string first) => true; }
public class Derived : Base {
    public override bool Accept(string second) {
        bool Local(string p) => new Uri(p).IsAbsoluteUri;
        return Local(second);
    }
    public bool Run() => Accept(null!);
}
`))
        Assert.DoesNotContain("first string?", printed[0], StringComparison.Ordinal)
        Assert.DoesNotContain("second string?", printed[0], StringComparison.Ordinal)
        Assert.DoesNotContain("p string?", printed[0], StringComparison.Ordinal)
    }

    @Fact
    func LocalStorageForwarding_WidensTheWholeClosure() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Node { }
public class Base { public virtual bool Accept(Node first) => first == null; }
public class Derived : Base {
    public override bool Accept(Node second) {
        Node copy = second;
        bool Local(Node p) => p == null;
        return Local(copy);
    }
    public bool Run() => Accept(null!);
}
public static class Demo { public static string Run() => new Derived().Run().ToString(); }
`, strictIl: true, expectedOutput: "True")
        Assert.Contains("first Node?", printed, StringComparison.Ordinal)
        Assert.Contains("second Node?", printed, StringComparison.Ordinal)
        Assert.Contains("p Node?", printed, StringComparison.Ordinal)
    }

    @Fact
    func PropertyHierarchy_WidensAcrossInterfaceAndOverride() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface IStore { string Value { get; set; } }
public class Store : IStore { public virtual string Value { get; set; } = "initial"; }
public class Derived : Store { public override string Value { get; set; } = "initial"; }
public static class Demo {
    static void Set(IStore store, string value) { store.Value = value; }
    public static string Run() {
        IStore store = new Derived();
        Set(store, null!);
        return store.Value == null ? "null" : "wrong";
    }
}
`, strictIl: true, expectedOutput: "null")
        Assert.Equal(3, System.Text.RegularExpressions.Regex.Matches(printed, "Value string\\?").Count)
        Assert.Contains("value string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func DirectNullPropertyWrite_WidensTheHierarchy() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface IStore { string Value { get; set; } }
public class Store : IStore { public virtual string Value { get; set; } = "initial"; }
public class Derived : Store { public override string Value { get; set; } = "initial"; }
public static class Demo {
    public static string Run() { IStore store = new Derived(); store.Value = null!; return store.Value == null ? "null" : "wrong"; }
}
`, strictIl: true, expectedOutput: "null")
        Assert.Equal(3, System.Text.RegularExpressions.Regex.Matches(printed, "Value string\\?").Count)
    }

    @Fact
    func NullWrittenToField_WidensForwardingPropertyHierarchy() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface IStore { string Value { get; } }
public class Store : IStore {
    public string Field = "initial";
    public virtual string Value => Field;
}
public class Derived : Store { public override string Value => Field; }
public static class Demo {
    public static string Run() {
        var store = new Derived();
        store.Field = null!;
        return store.Value == null ? "null" : "wrong";
    }
}
`, strictIl: true, expectedOutput: "null")
        Assert.Contains("Field string?", printed, StringComparison.Ordinal)
        Assert.Equal(3, System.Text.RegularExpressions.Regex.Matches(printed, "Value string\\?").Count)
    }

    @Fact
    func NullableInterfaceProperty_PropagatesNullToImplementations() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface IStore { string? Value { get; set; } }
public class Store : IStore { public virtual string Value { get; set; } = "initial"; }
public class Derived : Store { public override string Value { get; set; } = "initial"; }
public static class Demo {
    public static string Run() { IStore store = new Derived(); store.Value = null!; return store.Value == null ? "null" : "wrong"; }
}
`, strictIl: true, expectedOutput: "null")
        Assert.Equal(3, System.Text.RegularExpressions.Regex.Matches(printed, "Value string\\?").Count)
    }

    @Fact
    func NullableInterfaceProperty_ForwardedNullWidensImplementations() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
#nullable disable warnings
using System;
public interface IStore { string? Value { get; set; } }
public class Store : IStore { public virtual string Value { get; set; } = "initial"; }
public class Derived : Store { public override string Value { get; set; } = "initial"; }
public static class Demo {
    static void Set(IStore store, string value) { store.Value = value; }
    public static string Run() {
        IStore store = new Derived();
        Set(store, null!);
        return store.Value == null ? "null" : "wrong";
    }
}
`, strictIl: true, expectedOutput: "null")
        Assert.Equal(3, System.Text.RegularExpressions.Regex.Matches(printed, "Value string\\?").Count)
        Assert.Contains("value string?", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("\"initial\"")
    @InlineData("null")
    @InlineData("null!")
    func ImportedBaseProperty_PinsTheWholeHierarchy(initializer string) {
        let external = Compile("PropertyExternal", NullableContextOptions.Enable, nil, ("Base.cs", `
public class Base { public virtual string Value { get; set; } = "initial"; }
`))
        let image = System.IO.MemoryStream()
        Assert.True(external.Emit(image).Success)
        image.Position = 0
        let source = `
public class Derived : Base {
    public override string Value { get; set; } = /*INITIALIZER*/;
    public void Set() { Value = null!; }
}
`.Replace("/*INITIALIZER*/", initializer)
        let consumer = Compile(
            "PropertyConsumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Derived.cs", source)
        )
        let tree = consumer.SyntaxTrees.Single()
        let context = TranslationContext(consumer, consumer.GetSemanticModel(tree), tree.FilePath)
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, consumer.GetSemanticModel(tree)),
                context
            )
        )
        Assert.Contains("Value string", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("Value string?", printed, StringComparison.Ordinal)
    }

    @Fact
    func NameofOfParameter_BesideNullArgument_DoesNotCrash() {
        let printed = TranslateEnabled(("Holder.cs", `
using System;
namespace Demo
{
    public class Node { }
    public class Holder
    {
        public Holder(Node node) { Name = nameof(node); Stored = node; }
        public string Name { get; }
        public Node Stored { get; }
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("node Node?", printed[0])
    }

    /// Row 11 (`Issue3676GeneratedCodeNullabilityTests.
    /// GeneratedFileOverride_ReturningNull_KeepsBaseSignature`): the override
    /// cannot become `Payload?`, so the null goes in as `default(Payload)`.
    @Fact
    func GeneratedOverride_ReturningNull_EmitsDefaultOfDeclaredType() {
        let printed = TranslateEnabled(("Base.cs", `
namespace Demo
{
    public sealed class Payload { }
    public abstract class Converter
    {
        public abstract Payload Read(string text);
    }
}`), ("Derived.cs", `// <auto-generated/>
namespace Demo
{
    public sealed class PayloadConverter : Converter
    {
        public override Payload Read(string text)
        {
            return null;
        }
    }
}`))
        Assert.Contains("override func Read(text string) Payload", printed[1])
        Assert.DoesNotContain("Payload?", printed[1])
        Assert.Contains("return default(Payload)", printed[1])
        Assert.DoesNotContain("return nil", printed[1])
    }

    /// Row 12: a call into an imported parameter the metadata declares non-null.
    @Fact
    func NullArgumentToImportedNonNullParameter_EmitsDefaultOfParameterType() {
        let printed = TranslateEnabled(("Caller.cs", `// <auto-generated/>
using System;
namespace Demo
{
    public static class Caller
    {
        public static string Run() => Uri.EscapeDataString(null);
    }
}`))
        Assert.Contains("default(string)", printed[0])
    }

    /// Row 15 (Adr0169 GSA0005 parity, `RewriterClonePreservationAnalyzer`): a
    /// parameter that is ALREADY `T?` is neither a seed nor a forwarding source.
    @Fact
    func AnnotatedParameter_PassedNull_DoesNotWidenWhatItForwardsTo() {
        let printed = TranslateEnabled(("Walker.cs", `
namespace Demo
{
    public class Node { public int Id { get; } }
    public static class Walker
    {
        public static int Collect(Node? model, int depth)
        {
            if (model != null)
            {
                return Follow(model, depth);
            }
            return depth;
        }

        public static int Follow(Node model, int depth) => model.Id + depth;

        public static int Start() => Collect(model: null, depth: 0);
    }
}`))
        Assert.Contains("Follow(model Node, depth int32)", printed[0])
        Assert.DoesNotContain("model Node?, depth int32) int32 -> model", printed[0])
    }

    /// Row 14: a slot that a promotion widens keeps `nil` even in a generated file.
    @Fact
    func GeneratedFile_NullIntoWidenedSlot_StaysNil() {
        let printed = TranslateEnabled(("Item.cs", `// <auto-generated/>
namespace Demo
{
    public class Item
    {
        public string Filter { get; set; }
    }
    public static class Maker
    {
        public static Item Make()
        {
            var item = new Item();
            item.Filter = null;
            return item;
        }
    }
}`))
        Assert.Contains("Filter string?", printed[0])
        Assert.Contains("item.Filter = nil", printed[0])
        Assert.DoesNotContain("default(", printed[0])
    }

    /// Row 13: the discriminators. A `string?` parameter and a parameter this
    /// change widened both accept `nil`, so the literal stays `nil`.
    @Fact
    func NullArgumentToNullableSlot_StaysNil() {
        let printed = TranslateEnabled(
            "Round-trip only: the plain null into an imported non-null parameter is an explicit error by design.",
            ("Caller.cs", `
using System;
namespace Demo
{
    public class Node { }
    public static class Caller
    {
        public static int Depth(Node start, Node parent) => start == parent ? 0 : 1;
        public static bool Run(Node n) => string.IsNullOrEmpty(null) && Depth(n, null) == 0;
        public static string Plain() => Uri.EscapeDataString(null);
        public static string Forgiven() => Uri.EscapeDataString(null!);
    }
}`)
        )
        Assert.Contains("string.IsNullOrEmpty(nil)", printed[0])
        Assert.Contains("Depth(n, nil)", printed[0])

        Assert.Contains("EscapeDataString(nil)", printed[0])
        Assert.DoesNotContain("default(", printed[0])
    }

    /// Row 16: every non-nullable mapped shape takes the typed default.
    @Fact
    func GeneratedOverride_ReturningNullArray_EmitsDefaultOfArrayType() {
        let printed = TranslateEnabled(("Base.cs", `
namespace Demo
{
    public sealed class Payload { }
    public abstract class Converter
    {
        public abstract Payload[] Read(string text);
    }
}`), ("Derived.cs", `// <auto-generated/>
namespace Demo
{
    public sealed class PayloadConverter : Converter
    {
        public override Payload[] Read(string text)
        {
            return null;
        }
    }
}`))
        Assert.Contains("return default([]Payload)", printed[1])
    }

    /// Row 17: the positional parameter and its synthesized property are one declaration.
    @Fact
    func PositionalRecordParameterAndInterfaceProperty_WidenTogether() {
        let printed = TranslateEnabled(("Key.cs", `
namespace Demo
{
    public interface IKey { string Value { get; } }
    public record Key(string Value) : IKey;
    public static class Make
    {
        public static Key Empty() => new Key(null!);
    }
}`))
        Assert.Equal(2, System.Text.RegularExpressions.Regex.Matches(printed[0], "Value string\\?").Count)
    }

    /// Row 18: `Box<string>(string)` is a constructed view of a bare `T` parameter.
    @Fact
    func GenericConstructorParameter_BareTypeParameter_IsNotPromotedThroughTheSubstitution() {
        let printed = TranslateEnabled(("Box.cs", `
namespace Demo
{
    public class Box<T>
    {
        public Box(T value) { Value = value; }
        public T Value { get; }
    }
    public static class Make
    {
        public static Box<string> Empty() => new Box<string>(null!);
    }
}`))
        Assert.DoesNotContain("value T?", printed[0])
        Assert.DoesNotContain("Value T?", printed[0])
    }

    /// Row 19: the call is bound through the library's EMITTED reference assembly.
    @Fact
    func NullArgumentThroughEmittedReferenceAssembly_PromotesDeclaringProjectParameter() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Frame.cs", FrameSource))
        let image = System.IO.MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`)
        )
        let tree = library.SyntaxTrees.Single()
        let context = TranslationContext(
            library,
            library.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{library, consumer}
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(
            LoadedDocument(tree.FilePath, tree, library.GetSemanticModel(tree)),
            context
        )
        Assert.Contains("parent Frame?", GSharpPrinter.Print(unit))
    }

    /// Row 20: an unrelated project with the same fully qualified declaration is not evidence.
    @Fact
    func SameDocumentationId_InUnrelatedProject_DoesNotWidenThisProjectsDeclaration() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Frame.cs", FrameSource))
        let other = Compile("Other", NullableContextOptions.Enable, nil, ("OtherFrame.cs", FrameSource), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`))
        let tree = library.SyntaxTrees.Single()
        let context = TranslationContext(
            library,
            library.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{library, other}
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(
            LoadedDocument(tree.FilePath, tree, library.GetSemanticModel(tree)),
            context
        )
        Assert.DoesNotContain("parent Frame?", GSharpPrinter.Print(unit))
    }

    /// Row 21: the returned parameter widens the return, so the bridge does not throw.
    @Fact
    func ReturnedPromotedParameter_PromotesTheReturn() {
        let printed = TranslateEnabled(("Pass.cs", `
namespace Demo
{
    public class Node { }
    public static class Pass
    {
        public static Node Identity(Node node) => node;
        public static Node Run() => Identity(null!);
    }
}`))
        Assert.Contains("func Identity(node Node?) Node?", printed[0])
        Assert.DoesNotContain("node!!", printed[0])
    }

    /// Row 22: a reduced extension call maps its parameters back to the declaration.
    @Fact
    func ForwardedIntoReducedExtensionParameter_PromotesTheExtensionParameter() {
        let printed = TranslateEnabled(("Relay.cs", `
namespace Demo
{
    public class Node { }
    public static class Ext
    {
        public static void Keep(this Node receiver, Node value) { }
    }
    public static class Relay
    {
        public static void Run(Node n, Node value) => n.Keep(value);
        public static void Go(Node n) => Run(n, null!);
    }
}`))
        Assert.Contains("value Node?", printed[0])
        Assert.DoesNotContain("value!!", printed[0])
        Assert.DoesNotContain("Keep(n, value)!!", printed[0])
    }

    /// Row 23.
    @Fact
    func TaskReferenceParameter_PassedNull_IsNotPromoted() {
        let printed = TranslateEnabled(
            "Round-trip only: a task reference has no widened spelling here, so the null stays an explicit error.",
            ("Pass.cs", `
using System.Threading.Tasks;
namespace Demo
{
    public class Node { }
    public static class Pass
    {
        public static Task<Node> Through(Task<Node> task) => task;
        public static Task<Node> Run() => Through(null!);
    }
}`)
        )
        Assert.DoesNotContain("Task[Node]?", printed[0])
    }

    /// Row 24.
    @Fact
    func CustomSetterStore_FollowsThePromotedProperty() {
        let printed = TranslateEnabled(("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Holder
    {
        private Node stored;
        public Holder(Node node) { Stored = node; }
        public Node Stored { get => stored; set => stored = value; }
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("Stored Node?", printed[0])
        Assert.Contains("stored Node?", printed[0])
        Assert.DoesNotContain("value!!", printed[0])
    }

    /// Row 25.
    @Fact
    func SameNamedAssemblyOfAnotherVersion_IsNotTheDeclaringProject() {
        let version1 = Compile(
            "Lib",
            NullableContextOptions.Enable,
            nil,
            ("Frame.cs", FrameSource),
            ("V.cs", "[assembly: System.Reflection.AssemblyVersion(\"1.0.0.0\")]")
        )
        let version2 = Compile(
            "Lib",
            NullableContextOptions.Enable,
            nil,
            ("Frame2.cs", FrameSource),
            ("V.cs", "[assembly: System.Reflection.AssemblyVersion(\"2.0.0.0\")]"),
            ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`)
        )
        let tree = version1.SyntaxTrees.First()
        let context = TranslationContext(
            version1,
            version1.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{version1, version2}
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(
            LoadedDocument(tree.FilePath, tree, version1.GetSemanticModel(tree)),
            context
        )
        Assert.DoesNotContain("parent Frame?", GSharpPrinter.Print(unit))
    }

    /// Row 26.
    @Fact
    func BoxedValueTypeDefault_IsNotNullEvidence() {
        let printed = TranslateEnabled(("Boxer.cs", `
namespace Demo
{
    public static class Boxer
    {
        public static int Count(object value) => value.GetHashCode();
        public static int Run() => Count(default(int));
    }
}`))
        Assert.DoesNotContain("value object?", printed[0])
    }

    /// Row 27.
    @Fact
    func ForwardIntoSiblingEmittedReferenceAssembly_DoesNotBridgeWithAThrowingAssertion() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Sink.cs", `
namespace Demo
{
    public class Node { }
    public static class Library
    {
        public static void Sink(Node value) { }
        public static void Feed() => Sink(null!);
    }
}`))
        let image = System.IO.MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Forward.cs", `
namespace Demo
{
    public static class Forwarder
    {
        public static void Forward(Node p) { Library.Sink(p); }
        public static void Go() => Forward(null!);
    }
}`)
        )
        let tree = consumer.SyntaxTrees.Single()
        let context = TranslationContext(
            consumer,
            consumer.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{library, consumer}
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(
            LoadedDocument(tree.FilePath, tree, consumer.GetSemanticModel(tree)),
            context
        )
        let printed = GSharpPrinter.Print(unit)
        Assert.Contains("Forward(p Node?)", printed)
        Assert.DoesNotContain("p!!", printed)
    }

    /// Row 28.
    @Fact
    func CustomSetterCall_FollowsThePromotedProperty() {
        let printed = TranslateEnabled(("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Holder
    {
        public Holder(Node node) { Stored = node; }
        public Node Stored { get; set => Sink(value); }
        private static void Sink(Node target) { }
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("Sink(target Node?)", printed[0])
        Assert.DoesNotContain("value!!", printed[0])
    }

    /// Row 29: the three-project linked-source case.
    @Fact
    func LinkedSourceCompiledByTwoProjects_NullThroughOneEmittedReference_DecidesTheSameInBoth() {
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Frame.cs", FrameSource))
        let b = Compile("B", NullableContextOptions.Enable, nil, ("Frame.cs", FrameSource))
        let image = System.IO.MemoryStream()
        Assert.True(b.Emit(image).Success)
        image.Position = 0
        let c = Compile("C", NullableContextOptions.Enable, MetadataReference.CreateFromStream(image), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`))
        let siblings = []CSharpCompilation{a, b, c}
        let printed = List[string]()
        for compilation in[]CSharpCompilation{a, b} {
            let tree = compilation.SyntaxTrees.Single()
            let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), tree.FilePath, siblings)
            printed.Add(
                GSharpPrinter.Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)),
                        context
                    )
                )
            )
        }
        Assert.Contains("parent Frame?", printed[0])
        Assert.Equal(printed[0], printed[1])
    }

    /// Row 30: an alias is followed at every step of a chain, not only at its end.
    @Fact
    func LinkedForwarder_WithSeparatelyDeclaredSinks_DecidesTheSameInBoth() {
        let forward = `
namespace Demo
{
    public class Node { }
    public static class Forwarder
    {
        public static void Forward(Node p) => Sinks.Sink(p);
    }
}`
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Forward.cs", forward), ("SinkA.cs", `
namespace Demo
{
    public static class Sinks { public static void Sink(Node value) { } }
}`))
        let b = Compile("B", NullableContextOptions.Enable, nil, ("Forward.cs", forward), ("SinkB.cs", `
namespace Demo
{
    public static class Sinks { public static void Sink(Node value) { } }
}`))
        let image = System.IO.MemoryStream()
        Assert.True(a.Emit(image).Success)
        image.Position = 0
        let c = Compile("C", NullableContextOptions.Enable, MetadataReference.CreateFromStream(image), ("Go.cs", `
namespace Demo
{
    public static class Go { public static void Run() => Forwarder.Forward(null!); }
}`))
        let siblings = []CSharpCompilation{a, b, c}
        let printed = List[string]()
        for compilation in[]CSharpCompilation{a, b} {
            let tree = compilation.SyntaxTrees.First((t SyntaxTree) -> t.FilePath == "Forward.cs")
            let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), tree.FilePath, siblings)
            printed.Add(
                GSharpPrinter.Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)),
                        context
                    )
                )
            )
        }
        Assert.Contains("Forward(p Node?)", printed[0])
        Assert.Equal(printed[0], printed[1])
    }

    @Fact
    func LinkedLocalFunction_UnsafeSinkInSiblingPinsBothProjects() {
        let source = `
public static class Forwarder {
    public static bool Forward(string input) {
        bool Local(string value) => Sinks.Check(value);
        return Local(input);
    }
}`
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Forward.cs", source), ("SinkA.cs", `
public static class Sinks { public static bool Check(string value) => true; }
`))
        let b = Compile("B", NullableContextOptions.Enable, nil, ("Forward.cs", source), ("SinkB.cs", `
public static class Sinks { public static bool Check(string value) => new System.Uri(value).IsAbsoluteUri; }
`))
        let c = Compile("C", NullableContextOptions.Enable, nil, ("Call.cs", `
public static class Caller { public static bool Run() => Forwarder.Forward(null!); }
`), ("Forward.cs", source), ("SinkC.cs", `
public static class Sinks { public static bool Check(string value) => true; }
`))
        let siblings = []CSharpCompilation{a, b, c}
        let printed = List[string]()
        for compilation in[]CSharpCompilation{a, b} {
            let tree = compilation.SyntaxTrees.First((t SyntaxTree) -> t.FilePath == "Forward.cs")
            let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), tree.FilePath, siblings)
            printed.Add(
                GSharpPrinter.Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)),
                        context
                    )
                )
            )
        }
        Assert.DoesNotContain("input string?", printed[0], StringComparison.Ordinal)
        Assert.DoesNotContain("value string?", printed[0], StringComparison.Ordinal)
        Assert.Equal(printed[0], printed[1])
    }

    @Fact
    func LinkedLocal_SeededInOneProject_PinsThroughSiblingImportedSink() {
        let reader = `
public static class Reader {
    public static bool Read() {
        string copy = Storage.Value;
        return Sinks.Check(copy);
    }
}`
        let imported = Compile("S", NullableContextOptions.Enable, nil, ("Sinks.cs", `
public static class Sinks { public static bool Check(string value) => value.Length == 0; }
`))
        let image = System.IO.MemoryStream()
        Assert.True(imported.Emit(image).Success)
        image.Position = 0
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Reader.cs", reader), ("StorageA.cs", `
public static class Storage {
    public static string Value = "";
    public static void Set(string value) => Value = value;
    public static void Clear() => Set(null!);
}
public static class Sinks { public static bool Check(string value) => value == null; }
`))
        let b = Compile(
            "B",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Reader.cs", reader),
            ("StorageB.cs", `
public static class Storage { public static string Value = ""; }
`)
        )
        let siblings = []CSharpCompilation{a, b}
        let reported = List[string?]()
        let Translate = func(compilation CSharpCompilation, path string) string {
            let tree = compilation.SyntaxTrees.First((t SyntaxTree) -> t.FilePath == path)
            let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), tree.FilePath, siblings)
            return GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)),
                    context
                )
            )
        }
        let readerA = Translate(a, "Reader.cs")
        let readerB = Translate(b, "Reader.cs")
        Assert.Equal(readerA, readerB)
        Assert.DoesNotContain("string?", readerA, StringComparison.Ordinal)
        let storage = Translate(a, "StorageA.cs")
        Assert.Contains("var Value string =", storage, StringComparison.Ordinal)
        Assert.Contains("Set(value string)", storage, StringComparison.Ordinal)
    }

    @Fact
    func Issue6702_LinkedLocal_DirectNullSeed_InsertsNoAssertion() {
        let reader = `
public static class Reader {
    public static bool Read() {
        string copy = Storage.Value;
        return Sinks.Check(copy);
    }
}`
        let imported = Compile("S", NullableContextOptions.Enable, nil, ("Sinks.cs", `
public static class Sinks { public static bool Check(string value) => value == null; }
`))
        let image = System.IO.MemoryStream()
        Assert.True(imported.Emit(image).Success)
        image.Position = 0
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Reader.cs", reader), ("StorageA.cs", `
public static class Storage {
    public static string Value = "";
    public static void Clear() => Value = null!;
}
public static class Sinks { public static bool Check(string value) => value == null; }
`))
        let b = Compile(
            "B",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Reader.cs", reader),
            ("StorageB.cs", `
public static class Storage { public static string Value = ""; }
`)
        )
        let siblings = []CSharpCompilation{a, b}
        let reported = List[string?]()
        let Translate = func(compilation CSharpCompilation, path string) string {
            let tree = compilation.SyntaxTrees.First((t SyntaxTree) -> t.FilePath == path)
            let context = TranslationContext(compilation, compilation.GetSemanticModel(tree), tree.FilePath, siblings)
            let text = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)),
                    context
                )
            )
            reported.AddRange(context.Diagnostics.Select((d TranslationDiagnostic) -> d.DiagnosticId))
            return text
        }
        let readerA = Translate(a, "Reader.cs")
        let readerB = Translate(b, "Reader.cs")
        let storage = Translate(a, "StorageA.cs")
        Assert.DoesNotContain("!!", readerA, StringComparison.Ordinal)
        Assert.DoesNotContain("!!", readerB, StringComparison.Ordinal)
        Assert.DoesNotContain("!!", storage, StringComparison.Ordinal)
        Assert.DoesNotContain(CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId, reported)
    }

    /// Row 31.
    @Fact
    func GeneratedArrowAndGetterReturningNull_EmitDefault() {
        let printed = TranslateEnabled(("Base.cs", `
namespace Demo
{
    public sealed class Payload { }
    public abstract class Converter
    {
        public abstract Payload Read(string text);
        public abstract Payload Item { get; }
    }
}`), ("Derived.cs", `// <auto-generated/>
namespace Demo
{
    public sealed class PayloadConverter : Converter
    {
        public override Payload Read(string text) => null;
        public override Payload Item { get { return null; } }
    }
}`))
        Assert.Contains("default(Payload)", printed[1])
        Assert.DoesNotContain("nil", printed[1])
    }

    /// Row 32.
    @Fact
    func GeneratedNamedNullArgument_EmitsDefaultOfParameterType() {
        let printed = TranslateEnabled(("Caller.cs", `// <auto-generated/>
using System;
namespace Demo
{
    public static class Caller
    {
        public static object Run() => Enum.Parse(value: null, enumType: typeof(DayOfWeek));
    }
}`))
        Assert.Contains("default(string)", printed[0])
    }

    /// Row 33.
    @Fact
    func EmittedReferenceQuery_ResolvesToLinkedSourceAliases() {
        let sink = `
namespace Demo
{
    public class Node { }
    public static class Library { public static void Sink(Node value) { } }
}`
        let a = Compile("A", NullableContextOptions.Enable, nil, ("Sink.cs", sink))
        let b = Compile("B", NullableContextOptions.Enable, nil, ("Sink.cs", sink), ("Feed.cs", `
namespace Demo
{
    public static class Feed { public static void Run() => Library.Sink(null!); }
}`))
        let image = System.IO.MemoryStream()
        Assert.True(a.Emit(image).Success)
        image.Position = 0
        let c = Compile("C", NullableContextOptions.Enable, MetadataReference.CreateFromStream(image), ("Forward.cs", `
namespace Demo
{
    public static class Forwarder
    {
        public static void Forward(Node? p) { Library.Sink(p); }
    }
}`))
        let tree = c.SyntaxTrees.Single()
        let context = TranslationContext(c, c.GetSemanticModel(tree), tree.FilePath, []CSharpCompilation{a, b, c})
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, c.GetSemanticModel(tree)),
                context
            )
        )
        Assert.DoesNotContain("p!!", printed)
    }

    /// Row 34.
    @Fact
    func CallResultAndStorageRead_FollowThePromotedValue() {
        let printed = TranslateEnabled(("Pass.cs", `
namespace Demo
{
    public class Node { }
    public class Holder
    {
        private Node stored;
        public Holder(Node node) { stored = node; }
        public Node Read() => stored;
        public static Node Identity(Node node) => node;
        public static Node Run() => Identity(null!);
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("func Run() Node?", printed[0])
        Assert.Contains("func Read() Node?", printed[0])
    }

    /// Row 35.
    @Fact
    func ReducedExtensionReceiverWithoutArguments_PromotesTheThisParameter() {
        let printed = TranslateEnabled(("Relay.cs", `
namespace Demo
{
    public class Node { }
    public static class Ext
    {
        public static int Ignore(this Node receiver) => 0;
    }
    public static class Relay
    {
        public static int Run(Node p) => p.Ignore();
        public static int Go() => Run(null!);
    }
}`))
        Assert.DoesNotContain("p!!", printed[0])
        Assert.Contains("receiver Node?", printed[0])
    }

    /// Row 36.
    @Fact
    func GeneratedOverrideOfClassConstrainedTypeParameter_ReturningNull_EmitsDefaultOfT() {
        let printed = TranslateEnabled(("Base.cs", `
namespace Demo
{
    public abstract class Converter<T> where T : class
    {
        public abstract T Read(string text);
    }
}`), ("Derived.cs", `// <auto-generated/>
namespace Demo
{
    public sealed class PayloadConverter<T> : Converter<T> where T : class
    {
        public override T Read(string text) => null;
    }
}`))
        Assert.Contains("default(T)", printed[1])
    }

    /// Row 37.
    @Fact
    func PrebuiltReference_DoesNotForwardThroughLinkedSource() {
        let state = `
namespace Demo
{
    public class Node { }
    public static class State
    {
        public static Node Stored;
        public static void Set(Node n) { Stored = n; }
    }
}`
        let a = Compile("A", NullableContextOptions.Enable, nil, ("State.cs", state))
        let b = Compile("B", NullableContextOptions.Enable, nil, ("State.cs", state), ("Feed.cs", `
namespace Demo
{
    public static class Feed { public static void Run() => State.Set(null!); }
}`))
        let image = System.IO.MemoryStream()
        Assert.True(a.Emit(image).Success)
        image.Position = 0
        let c = Compile("C", NullableContextOptions.Enable, MetadataReference.CreateFromStream(image), ("Read.cs", `
namespace Demo
{
    public static class Reader { public static Node Read() => State.Stored; }
}`))
        let tree = c.SyntaxTrees.Single()
        let context = TranslationContext(c, c.GetSemanticModel(tree), tree.FilePath, []CSharpCompilation{a, b, c})
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, c.GetSemanticModel(tree)),
                context
            )
        )
        Assert.DoesNotContain("Stored!!", printed)
        Assert.Contains("func Read() Node -> State.Stored", printed)
    }

    /// Row 38.
    @Fact
    func GettersAndExpressionBodiedProperties_FollowThePromotedStore() {
        let printed = TranslateEnabled(("Holder.cs", `
namespace Demo
{
    public class Node { }
    public class Holder
    {
        private Node stored;
        public Holder(Node node) { stored = node; }
        public Node Value => stored;
        public Node Block { get { return stored; } }
        public Node Arrow { get => stored; }
        public static Holder Make() => new Holder(null!);
    }
}`))
        Assert.Contains("Value Node?", printed[0])
        Assert.Contains("Block Node?", printed[0])
        Assert.Contains("Arrow Node?", printed[0])
        Assert.DoesNotContain("stored!!", printed[0])
    }

    /// Row 39.
    @Fact
    func PositionalRecordProperty_ReadThroughAnotherMember_FollowsTheParameter() {
        let printed = TranslateEnabled(("Entry.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item);
    public static class Use
    {
        public static Entry Make() => new Entry(null!);
        public static Node Read(Entry e) => e.Item;
    }
}`))
        Assert.Contains("func Read(e Entry) Node?", printed[0])
        Assert.DoesNotContain("e.Item!!", printed[0])
    }

    /// Row 41: a deconstructed local follows the nullable positional property; its later dereference
    /// retains the C# null failure.
    @Fact
    func DeconstructedLocalOfPromotedPositionalMember_IsAssertedOnDereference() {
        let printed = TranslateEnabled(
            "the positional declaration and source consumer widen together; only dereferences assert",
            ("Entry.cs", `
namespace Demo
{
    public class Node { }
    public record Entry(Node Item, int Id);
    public static class Use
    {
        public static Entry Make() => new Entry(null!, 0);
        public static int Hash(Entry entry)
        {
            var (item, _) = entry;
            return item.GetHashCode();
        }
        public static int HashTyped(Entry entry)
        {
            (Node item, int id) = entry;
            return item.GetHashCode() + id;
        }
        public static int HashAll(System.Collections.Generic.List<Entry> entries)
        {
            var sum = 0;
            foreach ((Node item, int id) in entries)
            {
                sum += Take(item) + id;
            }
            return sum;
        }
        private static int Take(Node node) => node.GetHashCode();
    }
}`)
        )
        Assert.Contains("Item Node?", printed[0])
        Assert.Contains("Take(item)", printed[0])
        Assert.Contains("Take(node Node?)", printed[0])
        Assert.Contains("node!!.GetHashCode()", printed[0])
    }

    /// Issue #4316 (SpillSequenceSpiller.cs:1087): an unreachable `return null;`
    /// after a `[DoesNotReturn]` helper has `NullableFlowState.NotNull` in
    /// Roslyn, so C# reports no CS8603 and the return slot stays non-nullable.
    /// `TranslateNullLiteral` emits `default(T)` so #4316's gsc accepts it.
    @Fact
    func UnreachableReturnNull_AfterDoesNotReturn_EmitsDefaultOfDeclaredType() {
        let printed = TranslateEnabled(("Spiller.cs", `
using System;
using System.Diagnostics.CodeAnalysis;
namespace Demo
{
    public sealed class BoundSpillSequenceExpression { }
    public static class EmitDiagnosticException
    {
        [DoesNotReturn]
        public static void Throw(string message) => throw new InvalidOperationException(message);
    }
    public static class SpillSequenceSpiller
    {
        public static BoundSpillSequenceExpression SpillExpression(int kind)
        {
            switch (kind)
            {
                case 0:
                    return new BoundSpillSequenceExpression();
                default:
                    EmitDiagnosticException.Throw("unhandled");
                    return null;
            }
        }
    }
}`))
        Assert.Contains("func SpillExpression(kind int32) BoundSpillSequenceExpression", printed[0])
        Assert.DoesNotContain("BoundSpillSequenceExpression?", printed[0])
        Assert.Contains("return default(BoundSpillSequenceExpression)", printed[0])
        Assert.DoesNotContain("return nil", printed[0])
    }

    /// Issue #4316 (Issue2523Fixtures.cs:322): a suppressed `return null!;` or
    /// `=> null!;` into a return slot that stays non-nullable emits `default(T)`
    /// so the non-nullable return signature compiles under #4316's gsc, while a
    /// reachable unsuppressed `return null;` in hand-authored code stays `return nil`
    /// and is rejected with GS0155.
    @Fact
    func SuppressedReturnNull_EmitsDefaultWhileUnsuppressedReturnNull_StaysNil() {
        let suppressed = TranslateEnabled(("Stubs.cs", `
using System;
using System.Threading.Tasks;
namespace Demo
{
    public interface IChain<out TEntity, out TProperty> { }
    public sealed class BoundSpillSequenceExpression { }
    public sealed class Wrapped
    {
        public static int Calls;
        public string Value { get; }
        public Wrapped(string? s) { Calls++; Value = s ?? "<null>"; }
        public static implicit operator Wrapped(string? s) => new Wrapped(s);
    }
    public sealed class TupleHolder
    {
        public (BoundSpillSequenceExpression, int) Prop => (null!, 1);
        public (BoundSpillSequenceExpression, int) this[int i] => (null!, i);
    }
    public static class QueryExtensions
    {
        public static IChain<TEntity, TProperty> Include<TEntity, TProperty>() => null!;
        public static BoundSpillSequenceExpression Forgiven(int kind)
        {
            if (kind == 0)
            {
                return new BoundSpillSequenceExpression();
            }
            return null!;
        }
        public static BoundSpillSequenceExpression Conditional(bool c) =>
            c ? new BoundSpillSequenceExpression() : null!;
        public static BoundSpillSequenceExpression Switched(int i) =>
            i switch { 0 => new BoundSpillSequenceExpression(), _ => null! };
        public static BoundSpillSequenceExpression Coalesced(BoundSpillSequenceExpression? x) =>
            x ?? null!;
        public static Wrapped ConvertedConditional(bool c) => c ? null! : "x";
        public static BoundSpillSequenceExpression Lambdas()
        {
            Func<BoundSpillSequenceExpression> f = () => null!;
            Func<BoundSpillSequenceExpression> g = () => { return null!; };
            Func<(BoundSpillSequenceExpression, int)> h = () => (null!, 1);
            Func<ValueTask<BoundSpillSequenceExpression>> vt = async () =>
            {
                await Task.Yield();
                return null!;
            };
            _ = vt;
            return f() ?? g() ?? h().Item1;
        }
        public static (BoundSpillSequenceExpression, int) TupleForgiven() => (null!, 1);
        public static (BoundSpillSequenceExpression, int)? NullableTupleForgiven() => (null!, 1);
        public static ((BoundSpillSequenceExpression, int)?, int) NestedNullableTupleForgiven() => ((null!, 1), 2);
        public static BoundSpillSequenceExpression? NullableReturn() => null!;
    }
}`))
        Assert.Contains("-> default(IChain[TEntity, TProperty])", suppressed[0])
        Assert.Contains("return default(BoundSpillSequenceExpression)", suppressed[0])
        Assert.Contains("() -> default(BoundSpillSequenceExpression)", suppressed[0])
        Assert.Contains("(default(BoundSpillSequenceExpression), 1)", suppressed[0])
        Assert.Contains("((default(BoundSpillSequenceExpression), 1), 2)", suppressed[0])
        Assert.Contains("(default(BoundSpillSequenceExpression), i)", suppressed[0])
        Assert.DoesNotContain("default(Wrapped)", suppressed[0])
        Assert.Contains("func NullableReturn() BoundSpillSequenceExpression? -> nil", suppressed[0])

        let plain = TranslateEnabled(
            "Round-trip only: reachable unsuppressed `return null` and property tuple assignment `(null!, 1)` in hand-authored code stay `nil` so gsc rejects the non-null sink with GS0155 (#4316).",
            ("Spiller.cs", `
namespace Demo
{
    public sealed class BoundSpillSequenceExpression { }
    public static class SpillSequenceSpiller
    {
        public static (BoundSpillSequenceExpression, int) Stored { get; set; }
        public static BoundSpillSequenceExpression Plain(int kind)
        {
            Stored = (null!, 1);
            if (kind == 0)
            {
                return new BoundSpillSequenceExpression();
            }
            return null;
        }
    }
}`)
        )
        Assert.Contains("Stored = (nil, 1)", plain[0])
        Assert.Contains("return nil", plain[0])
        Assert.DoesNotContain("default(BoundSpillSequenceExpression)", plain[0])
        let ex = Assert.ThrowsAny[Exception](() -> TranslationTestValidation.AssertBinds(plain[0]))
        Assert.Contains("Cannot convert type 'nil' to 'BoundSpillSequenceExpression'.", ex.Message)
    }

    /// Row 40. A record parameter and its interface property share the cross-project decision.
    @Fact
    func EmittedReferencePositionalRecord_WidensWithItsInterface() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Key.cs", `
namespace Demo
{
    public interface IKey { string Value { get; } }
    public record Key(string Value) : IKey;
}`))
        let image = System.IO.MemoryStream()
        Assert.True(library.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Enable,
            MetadataReference.CreateFromStream(image),
            ("Make.cs", `
namespace Demo
{
    public static class Make
    {
        public static Key Build(string p) => new Key(p);
        public static Key Go() => Build(null!);
    }
}`)
        )
        let tree = consumer.SyntaxTrees.Single()
        let context = TranslationContext(
            consumer,
            consumer.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{library, consumer}
        )
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, consumer.GetSemanticModel(tree)),
                context
            )
        )
        Assert.DoesNotContain("p!!", printed)
        Assert.Contains("p string?", printed)
        let libraryTree = library.SyntaxTrees.Single()
        let libraryContext = TranslationContext(
            library,
            library.GetSemanticModel(libraryTree),
            libraryTree.FilePath,
            []CSharpCompilation{library, consumer}
        )
        let libraryPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(libraryTree.FilePath, libraryTree, library.GetSemanticModel(libraryTree)),
                libraryContext
            )
        )
        Assert.Equal(2, System.Text.RegularExpressions.Regex.Matches(libraryPrinted, "Value string\\?").Count)
    }

    /// Row 8: the null argument lives in another project of the run.
    @Fact
    func NullArgumentFromSiblingProject_PromotesDeclaringProjectParameter() {
        let library = Compile("Library", NullableContextOptions.Enable, nil, ("Frame.cs", FrameSource))
        let consumer = Compile("Consumer", NullableContextOptions.Enable, library.ToMetadataReference(), ("Tag.cs", `
namespace Demo
{
    public class Tag : Frame
    {
        private Tag(Header header) : base(header, null!) { }
    }
}`))
        let tree = library.SyntaxTrees.Single()
        let context = TranslationContext(
            library,
            library.GetSemanticModel(tree),
            tree.FilePath,
            []CSharpCompilation{library, consumer}
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(
            LoadedDocument(tree.FilePath, tree, library.GetSemanticModel(tree)),
            context
        )
        Assert.Contains("parent Frame?", GSharpPrinter.Print(unit))
    }

    @Fact
    func MetadataReferenceToMigratedInterface_DoesNotPinNullableProperty() {
        let contracts = Compile("Contracts", NullableContextOptions.Disable, nil, ("Contracts.cs", `
public interface IBookMeta { string Author { get; } }
`))
        using let image = System.IO.MemoryStream()
        Assert.True(contracts.Emit(image).Success)
        image.Position = 0
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Disable,
            MetadataReference.CreateFromStream(image),
            ("Entities.cs", `
public class Book : IBookMeta {
    public Book Meta { get; set; }
    public string Author => Meta?.Author;
}
public static class Usage {
    public static string Read(IBookMeta value) => value.Author;
    public static string Run() => Read(null);
}
`)
        )
        Assert.DoesNotContain(
            consumer.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
        let tree = consumer.SyntaxTrees.Single()
        let model = consumer.GetSemanticModel(tree)
        let context = TranslationContext(consumer, model, tree.FilePath, []CSharpCompilation{contracts, consumer})
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, model), context)
        )
        Assert.Contains("prop Author string? -> Meta?.Author", printed)
        let importedContext = TranslationContext(consumer, model, tree.FilePath)
        let imported = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, model), importedContext)
        )
        Assert.Contains("prop Author string -> cast[string](string?(Meta?.Author))", imported)
    }

    /// Oahu `BookLibrary.cs:631`: null written from a sibling project into an
    /// emitted-reference property that implements a get-only interface property.
    @Fact
    func NullWrittenThroughEmittedReference_WidensSourceOwnedPropertyHierarchy() {
        let data = Compile("Data", NullableContextOptions.Disable, nil, ("Entities.cs", `
namespace Microsoft.EntityFrameworkCore { public class DbSet<T> { } }
public interface IConversion { string DownloadFileName { get; } }
public class Conversion : IConversion { public string DownloadFileName { get; set; } }
public class Context { public Microsoft.EntityFrameworkCore.DbSet<Conversion> Conversions { get; set; } }
`))
        using let image = System.IO.MemoryStream()
        Assert.True(data.Emit(image).Success)
        image.Position = 0
        let core = Compile(
            "Core",
            NullableContextOptions.Disable,
            MetadataReference.CreateFromStream(image),
            ("Library.cs", `
public static class Library {
    public static void Reset(Conversion conv) { conv.DownloadFileName = null; }
    public static int Length(Conversion conv) => conv.DownloadFileName.Length;
}
`)
        )
        let siblings = []CSharpCompilation{data, core}
        let Translate = func(compilation CSharpCompilation) string {
            let tree = compilation.SyntaxTrees.Single()
            let model = compilation.GetSemanticModel(tree)
            return GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    LoadedDocument(tree.FilePath, tree, model),
                    TranslationContext(compilation, model, tree.FilePath, siblings)
                )
            )
        }
        let dataPrinted = Translate(data)
        let corePrinted = Translate(core)
        Assert.True(
            System.Text.RegularExpressions.Regex.Matches(dataPrinted, "DownloadFileName string\\?").Count == 2,
            dataPrinted + "\n----\n" + corePrinted
        )
        Assert.Contains("conv.DownloadFileName = nil", corePrinted)
    }

    /// Core.Tests `OverloadResolutionPropertyTests`: a maybe-null value from a
    /// nullable-enabled sibling reaches a source parameter that implements an
    /// imported interface member; the C# has no `!`, so none is emitted. A
    /// value-type construction of the same imported interface must not pin it.
    @Fact
    func MaybeNullIntoImportedInterfaceImplementation_DoesNotAssert() {
        let producer = Compile("Producer", NullableContextOptions.Enable, nil, ("Producer.cs", `
using System.Reflection;
using System.Collections.Immutable;
public readonly struct Result<T> where T : MethodBase {
    private Result(T? best, ImmutableArray<T> ambiguous) { Best = best; Ambiguous = ambiguous; }
    public T? Best { get; }
    public ImmutableArray<T> Ambiguous { get; }
    internal static Result<T> None() => new(default, ImmutableArray<T>.Empty);
    internal static Result<T> Single(T best) => new(best, ImmutableArray<T>.Empty);
}
public static class Resolver {
    public static Result<T> Resolve<T>(System.Collections.Generic.IEnumerable<T> candidates) where T : MethodBase
        => System.Linq.Enumerable.FirstOrDefault(candidates) is { } best ? Result<T>.Single(best) : Result<T>.None();
}
`))
        let consumer = Compile(
            "Consumer",
            NullableContextOptions.Disable,
            producer.ToMetadataReference(),
            ("Comparer.cs", `
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
internal sealed class Comparer : IEqualityComparer<MethodInfo> {
    public static readonly Comparer Instance = new();
    private Comparer() { }
    public bool Equals(MethodInfo x, MethodInfo y) => x is null ? y is null : y is not null && x.MetadataToken == y.MetadataToken;
    public int GetHashCode(MethodInfo obj) => obj.MetadataToken;
}
public struct Key { public int Value; }
internal sealed class KeyComparer : IEqualityComparer<Key> {
    public bool Equals(Key x, Key y) => x.Value == y.Value;
    public int GetHashCode(Key obj) => obj.Value;
}
`),
            ("Use.cs", `
using System.Linq;
using System.Reflection;
public static class Use {
    public static bool Same() {
        var first = Resolver.Resolve(new MethodInfo[0]);
        var second = Resolver.Resolve(new MethodInfo[0]);
        return Comparer.Instance.Equals(first.Best, second.Best)
            && first.Ambiguous.SequenceEqual(second.Ambiguous, Comparer.Instance);
    }
    public static bool Exact(MethodInfo exact, MethodInfo[] distractors) {
        var candidates = new[] { exact }
            .Concat(distractors.Where(m => !Comparer.Instance.Equals(m, exact)))
            .Distinct(Comparer.Instance)
            .ToArray();
        var result = Resolver.Resolve(candidates);
        return Contains(candidates, result.Best) && Comparer.Instance.Equals(exact, result.Best);
    }
    private static bool Contains(MethodInfo[] candidates, MethodInfo method)
        => candidates.Any(candidate => Comparer.Instance.Equals(candidate, method));
    public static void Seed() => Sink(null);
    private static void Sink(string text) { }
}
`)
        )
        let siblings = []CSharpCompilation{producer, consumer}
        let tree = consumer.SyntaxTrees.Single((t SyntaxTree) -> t.FilePath == "Use.cs")
        let model = consumer.GetSemanticModel(tree)
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(tree.FilePath, tree, model),
                TranslationContext(consumer, model, tree.FilePath, siblings)
            )
        )
        Assert.False(printed.Contains("!!"), printed)
    }

    private func Compile(
        name string,
        nullable NullableContextOptions,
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
        return CSharpCompilation.Create(
            name,
            trees,
            references,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(nullable)
        )
    }

    private func TranslateEnabled(sources ...(Path string, Source string)) []string -> TranslateEnabled(
        roundTripOnlyReason: nil,
        sources
    )

    private func TranslateEnabled(roundTripOnlyReason string?, sources ...(Path string, Source string)) []string {
        let trees = sources
            .Select(
                (source(Path string, Source string)) -> CSharpSyntaxTree.ParseText(
                    source.Source,
                    CSharpParseOptions(LanguageVersion.Latest),
                    path: source.Path
                )
            )
            .ToArray()
        let compilation = CSharpCompilation.Create(
            "Snippet",
            trees,
            CSharpProjectLoader.RuntimeReferences().ToImmutableArray(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
        let documents = trees
            .Select((tree SyntaxTree) -> LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree)))
            .ToArray()
        let printed = List[string]()
        for document in documents {
            let context = TranslationContext(
                compilation,
                document.SemanticModel,
                document.FilePath,
                []CSharpCompilation{compilation}
            )
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            printed.Add(GSharpPrinter.Print(unit))
        }
        let result RoundTripResult? = if roundTripOnlyReason == nil {
            TranslationTestValidation.AssertBinds(printed.ToArray())
        } else {
            TranslationTestValidation.ValidateRoundTripOnly(printed[0], roundTripOnlyReason)
        }
        Assert.True(result!!.Success, "Translated G# must bind. Errors:\n" + string.Join("\n", result!!.Errors) + `

Printed:
` + string.Join(`
----
`, printed))
        return printed.ToArray()
    }
}
