// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Text.RegularExpressions
import Xunit

class Issue5581ExpandedParamsNullElementsTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func Issue6687_NestedInitializers_ProjectTheActualElementSlot(wrapped bool) {
        let inner = if wrapped { "(new List<string> { \"x\" })" } else { "new List<string> { \"x\" }" }
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<List<string>> Create() => new List<List<string>> { null!, ` + inner + ` };
    public static void Main() {
        var values = Create();
        Console.Write((values[0] == null) + "|" + values.Count);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "True|2"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "True|2")
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    @InlineData(3)
    @InlineData(4)
    func Issue6687_NormalParamsBranches_WidenEveryProducer(shape int32) {
        // Shapes 3 and 4 (issue #6725): `??` removes the null leaf before the call.
        let input = switch shape {
            case 0: "flag ? Empty() : Empty()"
            case 1: "flag switch { true => Empty(), _ => Empty() }"
            case 3: "(flag ? null : Empty()) ?? Empty()"
            case 4: "(flag ? default : Empty()) ?? Empty()"
            default: "Empty() ?? Empty()"
        }
        WithTranslation(`
#nullable enable
using System;
public static class P {
    static string[] Empty() => new string[0];
    static int Count(params string[] values) => values.Length;
    static int Run(bool flag) => Count(null!, "x") + Count(` + input + `);
    public static void Main() => Console.Write(Run(true) + Run(false));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "4"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "4")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Issue6687_NullCollectionReference_IsNotAnUnsafeProducer(useDefault bool) {
        let empty = if useDefault { "default" } else { "null" }
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string>? Create(bool missing) {
        if (missing) return ` + empty + `;
        return new List<string> { null! };
    }
    public static void Main() { Create(true); Create(false); Console.Write("ok"); }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            Assert.Contains(
                "List[string?]?",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Fact
    func Issue6687_CollectionInitializerArgument_WidensBoundParameter() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Count(List<string> values) => values.Count;
    public static void Main() => Console.Write(Count(new List<string> { null! }));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1")
    }

    @Fact
    func Issue6687_NullWrite_WidensWriteOnlyStorage() {
        WithTranslation(`
#nullable enable
using System;
public class Node { }
public class Holder {
    private Node Stored = new Node();
    public void Clear() { Stored = null!; }
}
public static class P { public static void Main() { new Holder().Clear(); Console.Write("ok"); } }
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            let loaded = CSharpProjectLoader
                .LoadProjectAsync(Path.Combine(directory, "native", "Probe.csproj"), configuration: "Release")
                .GetAwaiter()
                .GetResult()
            let compilation = loaded.Compilation
            let stored = compilation
                .GetTypeByMetadataName("Holder")!!
                .GetMembers("Stored")
                .OfType[IFieldSymbol]()
                .Single()
            Assert.True(
                ObliviousNullabilityAnalyzer.IsNullArgumentTarget(compilation, stored, []CSharpCompilation{compilation})
            )
            Assert.Contains(
                "Stored Node?",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Fact
    func Issue6687_NullInitializerAndIncomingParameter_WidenTogether() {
        WithTranslation(`
#nullable enable
using System;
public class Holder {
    private string Stored = null!;
    public Holder(string value) { Stored = value; }
}
public static class P { public static void Main() { new Holder(null!); Console.Write("ok"); } }
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func Issue6687_BranchedParamsHandoff_WidensTheProducer(shape int32) {
        let input = switch shape {
            case 0: "flag ? xs : xs"
            case 1: "flag switch { true => xs, _ => xs }"
            default: "xs ?? xs"
        }
        WithTranslation(`
#nullable enable
using System;
public static class P {
    static int Count(params string[] values) => values.Length;
    static int Relay(bool flag, params string[] xs) => Count(` + input + `);
    static int Run(bool flag) => Count(null!, "x") + Relay(flag, null!, "y");
    public static void Main() => Console.Write(Run(true) + Run(false));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "8"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "8")
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func Issue6687_BranchedConstructionArgument_WidensTheParameter(shape int32) {
        let input = switch shape {
            case 0: "flag ? new List<string> { null! } : new List<string>()"
            case 1: "flag switch { true => new List<string> { null! }, _ => new List<string>() }"
            default: "(flag ? null : new List<string>()) ?? new List<string> { null! }"
        }
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Count(List<string> values) => values.Count;
    static int Run(bool flag) => Count(` + input + `);
    public static void Main() => Console.Write(Run(true) + "|" + Run(false));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "values List[string?]",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1|0"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1|0")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Issue6687_UserDefinedBranchConversion_PinsTheNullLeaf(coalesce bool) {
        // Issue #6725: under `??` the converted carrier is still a conversion boundary, because
        // the conversion runs before the coalesce.
        let value = "outer ? (inner ? default(Carrier) : default(Carrier)) : new List<string>()"
        let returned = if coalesce { "($value) ?? new List<string>()" } else { value }
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public sealed class Carrier {
    public static implicit operator List<string>(Carrier? carrier) => new List<string> { "c" };
}
public static class P {
    static List<string> Create(bool outer, bool inner) {
        if (!outer && inner) return new List<string> { null! };
        return ` + returned + `;
    }
    public static void Main() => Console.Write(Create(true, true).Count + "|" + Create(false, true).Count);
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            // Issue #6702: the C# return has no `!`, so no assertion is inserted.
            Assert.DoesNotContain(
                "!!",
                printed
            )
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            // Issue #6746: the pinned `null!` element lowers to a typed default, so the
            // translation compiles and stores null as C# does.
            Assert.Contains(
                "List[string]{default(string)}",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1|1"
            )
        }, "1|1")
    }

    /// Issue #6725: a typed default on the left of `??` still records its widened lowering
    /// contract, so both operands take the widened element type.
    @Fact
    func Issue6725_CoalescedTypedDefault_UsesTheWidenedElement() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string> Create() => default(List<string>) ?? new List<string> { null! };
    public static void Main() => Console.Write(Create().Count);
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "default(List[string])",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
        }, "1")
    }

    /// Issue #6725: a normal-form params argument is ordinary container storage, so a typed
    /// default on the left of `??` records the widened params contract like any other parameter.
    @Fact
    func Issue6725_CoalescedTypedDefault_NormalFormParams_UsesTheWidenedElement() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Count(params List<string> xs) => xs.Count;
    static List<string> Empty() => new List<string>();
    public static void Main() => Console.Write(Count(null!, "x") + "|" + Count(default(List<string>) ?? Empty()));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "default(List[string])",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "2|0"
            )
        }, "2|0")
    }

    /// Issue #6725: virtual methods and interface carriers share the params eligibility rule, so
    /// the typed default records the widened contract wherever the parameter widens.
    @Theory
    @InlineData("public class C { public virtual int Count(params List<string> xs) => xs.Count; }", "List<string>")
    @InlineData(
        "public class C { public int Count(params IEnumerable<string> xs) => xs.Count(); }",
        "IEnumerable<string>"
    )
    func Issue6725_CoalescedTypedDefault_NormalFormParams_SharesTheParamsRule(declaration string, carrier string) {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
` + declaration + `
public static class P {
    static List<string> Empty() => new List<string>();
    public static void Main() {
        var c = new C();
        Console.Write(c.Count(null!, "x") + "|" + c.Count(default(` + carrier + `) ?? Empty()));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "default(List[string])",
                printed
            )
            Assert.DoesNotContain(
                "default(IEnumerable[string])",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "2|0"
            )
        }, "2|0")
    }

    /// Issue #6725: an `IList<string>` params carrier is not an allowed container, so the
    /// argument pins the parameter and the typed default and its fallback keep one element type.
    @Fact
    func Issue6725_CoalescedTypedDefault_IListNormalFormParams_PinsTheParameter() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class C { public int Count(params IList<string> xs) => xs.Count; }
public static class P {
    static List<string> Empty() => new List<string>();
    public static void Main() {
        var c = new C();
        Console.Write(c.Count(null!, "x") + "|" + c.Count(default(IList<string>) ?? Empty()));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "string?",
                printed
            )
            Assert.Contains(
                "default(IList[string]) ?? Empty()",
                printed
            )
            // The pinned contract keeps C#'s authored `null!` element as an explicit error (#6746).
            Assert.NotEqual(
                0,
                compiled.ExitCode
            )
            Assert.DoesNotContain(
                "GS0155",
                compiled.Output
            )
        }, "2|0")
    }

    /// Issue #6725: with an overload, a normal-form params typed default is rejected, and the
    /// rejection pins the parameter, so the default and the fallback keep one element type.
    @Fact
    func Issue6725_CoalescedTypedDefault_OverloadedNormalFormParams_PinsTheParameter() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Count(int x) => x;
    static int Count(params List<string> xs) => xs.Count;
    static List<string> Empty() => new List<string>();
    public static void Main() {
        int seeded = Count(null!, "x");
        Console.Write(seeded + "|" + Count(default(List<string>) ?? Empty()) + "|" + Count(7));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "Count(xs ...List[string])",
                printed
            )
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            // The pinned contract keeps C#'s authored `null!` element as an explicit error (#6746);
            // the typed default and its fallback share the pinned element type, so `??` resolves.
            Assert.NotEqual(
                0,
                compiled.ExitCode
            )
            Assert.Contains(
                "default(List[string]) ?? Empty()",
                printed
            )
            Assert.DoesNotContain(
                "GS0267",
                compiled.Output
            )
            Assert
                .Contains(
                    "error GS0154: Parameter 'xs' requires a value of type 'string' but was given a value of type 'nil'",
                    compiled.Output
                )
        })
    }

    /// Issue #6702: every branch converts through a source operator with a non-null result, so
    /// the return needs no `!!` (gsc would report it redundant).
    @Fact
    func Issue6702_UserDefinedBranchConversion_InsertsNoAssertion() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public sealed class Carrier {
    public static implicit operator List<string>(Carrier? carrier) => new List<string> { "c" };
}
public static class P {
    static List<string> Create(bool outer, bool inner) =>
        outer ? (inner ? default(Carrier) : default(Carrier)) : new List<string>();
    public static void Main() => Console.Write(Create(true, true).Count + "|" + Create(false, true).Count);
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1|0"
            )
        }, "1|0")
    }

    // Issue #6746: the conversion boundary pins `List[string]`, so the authored `null!` element lowers
    // like `default(string)!`: a typed default that stores null without a G# check, as C# does.
    @Theory
    @InlineData("default(Carrier)")
    @InlineData("outer ? (List<string>)default(Carrier) : new List<string>()")
    @InlineData("(outer ? (inner ? default(Carrier) : default(Carrier)) : new List<string>()) ?? new List<string>()")
    func Issue6746_PinnedNullForgivenElement_LowersToTypedDefault(fallback string) {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public sealed class Carrier {
    public static implicit operator List<string>(Carrier? carrier) => new List<string> { "c" };
}
public static class P {
    static List<string> Create(bool outer, bool inner) {
        if (!outer && inner) return new List<string> { null! };
        return ` + fallback + `;
    }
    public static void Main() {
        Console.Write(Create(true, true).Count + "|" + Create(false, true).Count);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            Assert.Contains(
                "List[string]{default(string)}",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1|1"
            )
        }, "1|1")
    }

    // Issue #6746: the pinned slot is found through wrappers around the top-level element and is the
    // parameter type of the `Add` Roslyn selected, already substituted for the collection type
    // (`Bag<TPrefix,TValue>` inherits `List<TValue>.Add`, so the slot is `TValue`, not `TPrefix`;
    // `Names` inherits `List<string>.Add`; `OwnNames` declares a concrete `Add(string)`).
    @Theory
    @InlineData("List<string>", "(null!)", "List[string]{(default(string))}")
    @InlineData("List<string>", "inner ? null! : \"x\"", "default(string)")
    @InlineData("Bag<int, string>", "null!", "Bag[int32, string]{default(string)}")
    @InlineData("Names", "null!", "Names(){default(string)}")
    @InlineData("OwnNames", "null!", "OwnNames(){default(string)}")
    func Issue6746_PinnedNullForgivenElement_FindsTheSlotThroughWrappersAndBases(
        collection string,
        element string,
        expected string
    ) {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public sealed class Bag<TPrefix, TValue> : List<TValue> { }
public sealed class Names : List<string> { }
public sealed class OwnNames : List<string> {
    public new void Add(string name) => base.Add(name);
}
public sealed class Carrier {
    public static implicit operator List<string>(Carrier? carrier) => new List<string> { "c" };
}
public static class P {
    static List<string> Create(bool outer, bool inner) {
        if (!outer) return new ` + collection + ` { ` + element + ` };
        return default(Carrier);
    }
    public static void Main() {
        Console.Write(Create(true, true).Count + "|" + Create(false, true).Count + "|" + (Create(false, true)[0] == null));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                expected,
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1|1|True"
            )
        }, "1|1|True")
    }

    // Issue #6746: in a complex element initializer the slot is the selected `Add` parameter at the
    // argument's ordinal (dictionary key and value, a custom two-parameter `Add`), and an argument in
    // an expanded `params` tail takes the params element type.
    @Fact
    func Issue6746_PinnedNullForgivenElement_UsesTheArgumentOrdinalSlot() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
public sealed class Pairs : IEnumerable {
    readonly List<string> items = new List<string>();
    public void Add(int count, string name) => items.Add(count + ":" + (name ?? "null"));
    public IEnumerator GetEnumerator() => items.GetEnumerator();
    public override string ToString() => string.Join(",", items);
}
public sealed class Groups : IEnumerable {
    readonly List<string> items = new List<string>();
    public void Add(int key, params string[] names) {
        foreach (var name in names) items.Add(key + ":" + (name ?? "null"));
    }
    public IEnumerator GetEnumerator() => items.GetEnumerator();
    public override string ToString() => string.Join(",", items);
}
public static class P {
    public static void Main() {
        string key;
        try {
            var keyed = new Dictionary<string, int> { { null!, 1 } };
            key = keyed.Count.ToString();
        } catch (ArgumentNullException) {
            key = "ANE";
        }
        var valued = new Dictionary<string, string> { { "a", null! } };
        var pairs = new Pairs { { 1, null! } };
        var groups = new Groups { { 2, "x", null! } };
        Console.Write(key + "|" + (valued["a"] == null) + "|" + pairs + "|" + groups);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "!!",
                printed
            )
            Assert.Equal(
                4,
                printed.Split("default(string)").Length - 1
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ANE|True|1:null|2:x,2:null"
            )
        }, "ANE|True|1:null|2:x,2:null")
    }

    // Issue #6746: an extension `Add` binds the collection as its receiver, so the element
    // arguments map from its second parameter, for source and referenced-library extensions.
    // gsc rejects extension-`Add` initializers (GS0369), so this asserts the translated text.
    @Theory
    @InlineData(false)
    @InlineData(true)
    func Issue6746_PinnedNullForgivenElement_ReducesAnExtensionAdd(fromLibrary bool) {
        let extensions = `
public static class BagExtensions {
    public static void Add(this Bag bag, int count, string name) { }
    public static void Add(this Solo solo, string name) { }
}`
        let types = `
public sealed class Bag : System.Collections.IEnumerable {
    public System.Collections.IEnumerator GetEnumerator() => new int[0].GetEnumerator();
}
public sealed class Solo : System.Collections.IEnumerable {
    public System.Collections.IEnumerator GetEnumerator() => new int[0].GetEnumerator();
}`
        let consumer = `
#nullable enable
public static class P {
    public static void Main() {
        var bag = new Bag { { 1, null! } };
        var solo = new Solo { null! };
    }
}`
        let library = `#nullable enable
` + types + extensions
        let references = if fromLibrary {
            let tree = CSharpSyntaxTree.ParseText(library, CSharpParseOptions(LanguageVersion.Latest))
            let compilation = CSharpCompilation.Create(
                "Issue6746ExtensionAddLibrary",
                []SyntaxTree{tree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let stream = MemoryStream()
            let emitted = compilation.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            stream.Position = 0
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromStream(stream)).ToList()
        } else {
            default(List[MetadataReference]?)
        }
        let source = if fromLibrary { consumer } else { consumer + library.Replace("#nullable enable", "") }
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Snippet.cs", source)}, references)
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Equal(2, printed.Split("default(string)").Length - 1)
        Assert.DoesNotContain("default(int32)", printed)
        Assert.DoesNotContain("default(Solo)", printed)
        Assert.DoesNotContain("default(GlobalSolo)", printed)
    }

    // Issue #6746: a composed slot (`Nested<T> : List<List<T>>`) is the substituted `List<int>`.
    @Fact
    func Issue6746_PinnedNullForgivenElement_UsesTheComposedSlot() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public sealed class Nested<T> : List<List<T>> { }
public static class P {
    public static void Main() {
        var nested = new Nested<int> { null!, new List<int> { 1 } };
        Console.Write(nested.Count + "|" + (nested[0] == null) + "|" + nested[1].Count);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "default(List[int32])",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "2|True|1"
            )
        }, "2|True|1")
    }

    @Fact
    func Issue6687_TypedDefaultReturn_UsesTheWidenedElement() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string>? Create(bool missing) {
        if (missing) return default(List<string>);
        return new List<string> { null! };
    }
    public static void Main() { Create(true); Create(false); Console.Write("True|1"); }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "List[string?]?",
                printed
            )
            Assert.DoesNotContain(
                "default(List[string])",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "True|1"
            )
        }, "True|1")
    }

    @Theory
    @InlineData("string")
    @InlineData("List<string>")
    func Issue6687_TypedArrayDefaultReturn_UsesTheWidenedElement(element string) {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static ` + element + `[]? Create(bool missing) {
        if (missing) return default(` + element + `[]);
        return new ` + element + `[] { null! };
    }
    public static void Main() { Create(true); Create(false); Console.Write("ok"); }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Theory
    @InlineData("if (missing) return default(Strings); return new List<string> { null! };")
    @InlineData("return missing ? default(Strings) : new List<string> { null! };")
    func Issue6687_DerivedTypedDefaultReturn_UsesTheWidenedContract(body string) {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Strings : List<string> {}
public static class P {
    static List<string>? Create(bool missing) {
        ` + body + `
    }
    public static void Main() { Create(true); Create(false); Console.Write("ok"); }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Fact
    func Issue6687_DerivedTypedDefaultArgument_UsesTheWidenedParameter() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Strings : List<string> {}
public static class P {
    static void Count(List<string>? xs) { }
    public static void Main() {
        Count(default(Strings));
        Count(new List<string> { null! });
        Console.Write("ok");
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "ok"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "ok")
    }

    @Fact
    func Issue6687_ObjectInitializerMemberWrite_UsesTheWidenedMember() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Holder {
    public List<string> Items { get; set; } = new List<string>();
}
public static class P {
    public static void Main() {
        var empty = new Holder { Items = new List<string>() };
        var filled = new Holder { Items = new List<string> { null! } };
        Console.Write(empty.Items.Count + filled.Items.Count);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1")
    }

    @Fact
    func Issue6687_ListConstrainedTypeParameterDefaultReturn_UsesTheWidenedReturn() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string>? Create<T>(bool missing) where T : List<string> {
        if (missing) return default(T);
        return new List<string> { null! };
    }
    public static void Main() {
        object? missing = Create<List<string>>(true);
        object? present = Create<List<string>>(false);
        Console.Write(missing is null ? "null" : "value");
        Console.Write(present is null ? "null" : "value");
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "nullvalue"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "nullvalue")
    }

    @Fact
    func Issue6687_OverloadedTypedDefaultArgument_Pins() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Strings : List<string> { }
public static class P {
    static string Count(List<string>? xs) => "list";
    static string Count(object? o) => "object";
    public static void Main() {
        Console.Write(Count(default(Strings)));
        Console.Write(Count(new List<string> { null! }));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            Assert.Contains(
                "default(Strings)",
                printed
            )
        })
    }

    @Fact
    func Issue6687_TypeParameterDefaultReturn_KeepsTheStructValue() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
public struct Empty : IEnumerable<string> {
    public IEnumerator<string> GetEnumerator() => new List<string>().GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}
public static class P {
    static IEnumerable<string>? Create<T>(bool missing) where T : IEnumerable<string> {
        if (missing) return default(T);
        return new List<string> { null! };
    }
    public static void Main() {
        object? structDefault = Create<Empty>(true);
        object? classDefault = Create<List<string>>(true);
        Create<Empty>(false);
        Console.Write(structDefault is null ? "null" : "value");
        Console.Write("|");
        Console.Write(classDefault is null ? "null" : "value");
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "value|null"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "value|null")
    }

    @Fact
    func Issue6687_ArrayElementConstruction_KeepsTheArrayElementContract() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Count(params List<string>[] values) => values.Length;
    static int Run() => Count(null!, new List<string>()) + Count(new List<string>?[] { new List<string> { "x" } });
    public static void Main() => Console.Write(Run());
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "3"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "3")
    }

    @Theory
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    func BranchedContainerInputs_WidenEverySourceProducer(shape int32) {
        let input = switch shape {
            case 0: "flag ? Empty() : Empty()"
            case 1: "flag switch { true => Empty(), _ => Empty() }"
            default: "Empty() ?? Empty()"
        }
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string> Nulls() => new List<string> { null! };
    static List<string> Empty() => new List<string>();
    static int Count(List<string> values) => values.Count;
    static int Run(bool flag) => Count(Nulls()) + Count(` + input + `);
    public static void Main() => Console.Write(Run(true) + Run(false));
}`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.True(
                printed.Contains("Empty() List[string?]"),
                printed
            )
            Assert.Contains(
                "values List[string?]",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "2"
            )
        }, "2")
    }

    @Fact
    func BranchedContainerInputs_PinEverySourceAtAFixedConsumer() {
        let input = "flag ? Empty() : Empty()"
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Sink : System.Collections.Generic.IComparer<string> { public int Compare(string x, string y) => 0; public virtual string Take(string value) { Compare(value, value); return "taken"; } }
public static class P {
    static List<string> Nulls() => new List<string> { default(string)! };
    static List<string> Empty() => new List<string> { default(string)! };
    static int Count(List<string> values) => values.Count;
    static int Run(bool flag) => Count(Nulls()) + Count(` + input + `) + new Sink().Take(Empty()[0]).Length;
    public static void Main() => Console.Write(Run(true) + Run(false));
}`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.DoesNotContain(
                "List[string?]",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "14"
            )
        }, "14")
    }

    @Fact
    func SourceIndexerElements_UseTheSharedApprovedPositions() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Holder {
    public List<string> this[int index] => new List<string> { null! };
}
public static class P { public static void Main() => Console.Write(new Holder()[0].Count); }
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "List[string?]",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
        }, "1")
    }

    @Fact
    func SuppressedInitializerElements_JoinTheSameWideningClosure() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Node { }
public static class P {
    static List<Node> Create(Node value) => new List<Node> { ((value!)) };
    public static void Main() => Console.Write(Create(null!).Count);
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
            Assert.Contains(
                "Create(value Node?) List[Node?]",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1")
    }

    @Fact
    func NullableCollectionReference_WidensOnlyItsElementAndAssertsAtDereference() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Node { public int Read() => 1; }
public static class P {
    static List<Node>? Create(Node value) => new List<Node> { value };
    public static void Main() {
        try { Console.Write(Create(null!)![0].Read()); }
        catch (NullReferenceException) { Console.Write("nre"); }
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "nre"
            )
            Assert.Contains(
                "Create(value Node?) List[Node?]?",
                printed
            )
            Assert.Contains(
                "[0]!!.Read()",
                printed
            )
        }, "nre")
    }

    @Fact
    func CollectionElementDereference_MatchesTheCSharpThrow() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public class Node { public int Read() => 1; }
public static class P {
    static List<Node> Create() => new List<Node> { null! };
    public static void Main() {
        try { Console.Write(Create()[0].Read()); }
        catch (NullReferenceException) { Console.Write("nre"); }
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "nre"
            )
            Assert.Contains(
                "Create() List[Node?]",
                printed
            )
            Assert.Contains(
                "[0]!!.Read()",
                printed
            )
        }, "nre")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func SameRunReferencePacking_UsesTheEmittedElementContract(inferred bool) {
        let calls = if inferred {
            `Counter.Generic(null!, "x") + "|" + Counter.Generic("x") + "|" +
            Counter.Generic(null!, Pick(1), Pick(2)) + "|" +
            Counter.Nullable(null, "x") + "|" + Counter.Strict("ok") + "|" + trace`
        } else {
            `Counter.Count(null!, "x") + "|" + Counter.CountE(null!, "x") + "|" +
            Counter.CountA(null!, "x") + "|" + Counter.Count() + "|" +
            Counter.Count("x") + "|" + Counter.Count(null!, Pick(1), Pick(2)) + "|" +
            Counter.Nullable(null, "x") + "|" + Counter.Strict("ok") + "|" +
            Counter.Count(new List<string?> { null, "x" }) + "|" + trace`
        }
        let source = `
#nullable enable
using System.Collections.Generic;
namespace Demo {
    public static class P {
        static int trace;
        static string Pick(int n) { trace = trace * 10 + n; return "x"; }
        public static void Main() => System.Console.Write(` + calls + `);
    }
}
`
        let expected = if inferred { "2|1|3|2|2|12" } else { "2|2|2|0|1|3|2|2|2|12" }
        WithTranslation(
            source,
            (directory string, printed string, compiled ProcessRunResult) -> {
                let library = Path.Combine(directory, "Library.dll")
                AssertSuccessfulTarget(directory, compiled, expected, library)
                AssertStrictIl(library)
                let compact = Regex.Replace(printed, `\s+`, string.Empty)
                Assert.Contains("Counter.Strict(List[string]{\"ok\"})", compact)
                Assert.Contains("Counter.Nullable(cast[IEnumerable[string?]](List[string?]{nil,\"x\"}))", compact)
                Assert.DoesNotContain("!!", printed)
                let contract = CSharpCompilation
                    .Create(
                        "ContractProbe",
                        references: CSharpProjectLoader
                            .RuntimeReferences()
                            .Concat(
                                []MetadataReference{
                                    MetadataReference.CreateFromFile(Path.Combine(directory, "Library.ref.dll"))
                                }
                            )
                    )
                    .GetTypeByMetadataName("Demo.Counter")!!
                let strict = cast[INamedTypeSymbol](
                    cast[IMethodSymbol](contract.GetMembers("Strict").Single()).Parameters[0].Type
                )
                Assert.Equal(NullableAnnotation.NotAnnotated, strict.TypeArguments[0].NullableAnnotation)
                if inferred {
                    Assert.Contains("Counter.Generic(List[string?]{default(string),\"x\"})", compact)
                } else {
                    for name in[]string{"Count", "CountE", "CountA"} {
                        let parameter = cast[IMethodSymbol](contract.GetMembers(name).Single()).Parameters[0]
                        Assert.Equal(NullableAnnotation.NotAnnotated, parameter.Type.NullableAnnotation)
                        let element = if parameter.Type is IArrayTypeSymbol array {
                            array.ElementType
                        } else {
                            cast[INamedTypeSymbol](parameter.Type).TypeArguments[0]
                        }
                        Assert.Equal(NullableAnnotation.Annotated, element.NullableAnnotation)
                    }
                    Assert.Contains("Counter.Count(List[string?]{nil,\"x\"})", compact)
                    Assert.Contains("Counter.Count(List[string?]())", compact)
                    Assert.Contains("Counter.Count(List[string?]{\"x\"})", compact)
                }
            },
            expected,
            `
#nullable enable
using System.Collections.Generic;
using System.Linq;
namespace Demo {
    public static class Counter {
        public static int Count(params List<string> items) => items.Count;
        public static int CountE(params IEnumerable<string> items) => items.Count();
        public static int CountA(params string[] items) => items.Length;
        public static int Generic<T>(params List<T> items) => items.Count;
        public static int Nullable(params IEnumerable<string?> items) => items.Count();
        public static int Strict(params List<string> items) => items[0].Length;
    }
}
`
        )
    }

    @Fact
    func ExpandedNullElements_PreserveTheIssueOutputThroughThePublicDrivers() {
        WithTranslation(`
#nullable enable
using System.Collections.Generic;
using System.Linq;
namespace Demo {
    public static class P {
        public static int Count(params List<string> items) => items.Count;
        public static int Forward(string value) => Count(value);
        public static int CountE(params IEnumerable<string> items) => items.Count();
        public static int ForwardE(string value) => CountE(value);
        public static string Run() => Forward(null!) + " " + ForwardE(null!);
        public static void Main() => System.Console.Write(Run());
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1 1"
            )
            Assert.Contains(
                "items ...List[string?]",
                printed
            )
            Assert.Contains(
                "items ...IEnumerable[string?]",
                printed
            )
            Assert.Contains(
                "Forward(value string?)",
                printed
            )
            Assert.Contains(
                "ForwardE(value string?)",
                printed
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1 1")
    }

    @Fact
    func ElementContracts_KeepCardinalityForwardingOrderAndNormalFormSeparate() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
public class Bag<T> : List<string?> { }
public static class P {
    static int trace;
    static int Count(params List<string> items) => items.Count;
    static int CountE(params IEnumerable<string> items) => Enumerable.Count(items);
    static int CountA(params string[] items) => items.Length;
    static int CountR(params IReadOnlyList<string> items) => items.Count;
    static int Forward(string value) => Count("x", value, value);
    static int ForwardE(string value) => CountE(value);
    static int ForwardA(string value) => CountA(value);
    static int ForwardR(string value) => CountR(value);
    static int Relay(params List<string> items) => Count(items);
    static int ForwardRelay(string value) => Relay(value);
    static int Recursive(int depth, params IEnumerable<string> items) =>
        depth == 0 ? items.Count() : Recursive(depth - 1, items);
    static int ForwardRecursive(string value) => Recursive(2, value);
    static int Normal(params List<string> items) => items.Count;
    static int Nullable(params List<string?> items) => items.Count;
    static int Nonnull(params List<string> items) => items.Count;
    static string? Pick(int digit) { trace = trace * 10 + digit; return digit == 2 ? null : "x"; }
    public static void Main() {
        Console.Write(Count() + " " + Count("a", "b") + " " + Forward(null!) + " " +
            ForwardE(null!) + " " + ForwardA(null!) + " " + ForwardRelay(null!) + " " +
            ForwardRecursive(null!) + " " + Normal(new List<string> { "x" }) + " " +
            Nullable(null, "x") + " " + Nonnull("x") + " " + Count(Pick(1)!, Pick(2)!, Pick(3)!) + " " +
            Count(new List<string?> { null, "x" }) + " " + CountA(new string?[] { null }) + " " + ForwardR(null!) +
            " " + Count(new Bag<int>()));
        _ = Count(Pick(4)!);
        Console.Write("|" + trace);
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "0 2 3 1 1 1 1 1 2 1 3 2 1 1 0|1234"
            )
            Assert.Contains(
                "CountA(items ...string?)",
                printed
            )
            Assert.Contains(
                "Relay(items ...List[string?])",
                printed
            )
            Assert.Contains(
                "Recursive(depth int32, items ...IEnumerable[string?])",
                printed
            )
            Assert.Contains(
                "Normal(items ...List[string])",
                printed
            )
            Assert.Contains(
                "Nonnull(items ...List[string])",
                printed
            )
            Assert.DoesNotContain(
                "Pick(2)!!",
                printed
            )
        }, "0 2 3 1 1 1 1 1 2 1 3 2 1 1 0|1234")
    }

    @Fact
    func NullableImportedParamsCarrier_PreservesWholeCollectionNullForwarding() {
        WithTranslation(`
#nullable enable
using System;
public class Node { public int Value = 7; }
public static class P {
    static object Make(object?[] args) => Activator.CreateInstance(typeof(Node), args)!;
    public static void Main() => Console.Write(((Node)Make(null!)).Value);
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "7"
            )
            Assert.Contains(
                "Make(nil)",
                printed
            )
            Assert.DoesNotContain(
                "args!!",
                printed
            )
        }, "7")
    }

    @Fact
    func UnsafeReadsAndUnchangedCollectionIdentities_KeepAuthoredNilRejected() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static int Open(params List<string> items) => items.Count;
    static int ForwardOpen(string value) => Open(value);
    static int Read(params List<string> items) => items[0].Length;
    static int ForwardRead(string value) => Read(value);
    static int Escape(params List<string> items) { GC.KeepAlive(items); return 0; }
    static int ForwardEscape(string value) => Escape(value);
    static T Id<T>(T value) => value;
    static int Generic(params List<string> items) => Id(items).Count;
    static int ForwardGeneric(string value) => Generic(value);
    static int OpenGeneric<T>(params List<T> items) => items.Count;
    static int ForwardOpenGeneric(string value) => OpenGeneric<string>(value);
    static int Mixed(params List<string> items) => items.Count;
    static int ForwardMixed(string value) => Mixed(value);
    static int Normal() => Mixed(new List<string> { "x" });
    static int Collection(params List<string> items) => items.Count;
    static int ForwardCollection(List<string> value) => Collection(value);
    static int Reassigned(params List<string> items) { items = new List<string> { "x" }; return items.Count; }
    static int ForwardReassigned(string value) => Reassigned(value);
    static int Explicit(params IEnumerable<string> items) => System.Linq.Enumerable.Count<string>(items);
    static int ForwardExplicit(string value) => Explicit(value);
    static int Carrier(params List<string> items) => items.Count;
    static int ForwardCarrier(string value) => Carrier(value);
    static int NormalCarrier() => Carrier(new Bag<string?>());
    public static void Main() {
        ForwardOpen(null!);
        ForwardRead(null!);
        ForwardEscape(null!);
        ForwardGeneric(null!);
        ForwardOpenGeneric(null!);
        ForwardMixed(null!);
        ForwardCollection(null!);
        ForwardReassigned(null!);
        ForwardExplicit(null!);
        ForwardCarrier(null!);
    }
}
public class Bag<T> : List<string> { }
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.False(
                compiled.TimedOut,
                compiled.Output
            )
            Assert.NotEqual(
                0,
                compiled.ExitCode
            )
            Assert.False(
                File.Exists(Path.Combine(directory, "Target.dll"))
            )
            let diagnostics = Regex
                .Matches(compiled.Output, `\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
                .Select(
                    (match_ Match) -> string.Join(
                        ",",
                        Enumerable.Range(1, 5).Select((index int32) -> match_.Groups[index].Value)
                    )
                )
                .ToArray()
            let expected = []string{
                "ForwardRead",
                "ForwardEscape",
                "ForwardGeneric",
                "ForwardOpenGeneric",
                "ForwardMixed",
                "ForwardCollection",
                "ForwardReassigned",
                "ForwardExplicit",
                "ForwardCarrier"
            }
                .Select((method string) -> NilRange(printed, method))
                .ToArray()
            Assert.NotEmpty(
                diagnostics
            )
            Assert.Equal(
                expected,
                diagnostics
            )
            Assert.Contains(
                "Open(items ...List[string?])",
                printed
            )
            Assert.Contains(
                "Read(items ...List[string])",
                printed
            )
            Assert.Contains(
                "Mixed(items ...List[string])",
                printed
            )
        })
    }

    @Fact
    func NormalFormCollectionElement_NullFlowWidensTheSourceDeclaration() {
        WithTranslation(`
#nullable enable
using System.Collections.Generic;
public static class P {
    static List<string> Create(string value) => new List<string> { value };
    static int Count(params List<string> items) => items.Count;
    static int Forward(string value) => Count(Create(value));
    public static void Main() => System.Console.Write(Forward(null!));
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "Create(value string?) List[string?]",
                printed
            )
            Assert.Contains(
                "Count(items ...List[string?])",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1"
            )
            Assert.DoesNotContain(
                "!!",
                printed
            )
        }, "1")
    }

    @Fact
    func NormalFormCollectionIdentity_WidensTheTranslatedCollectionWithoutCopying() {
        WithTranslation(`
#nullable enable
using System;
using System.Collections.Generic;
public static class P {
    static List<string> Pick(List<string> items) => items;
    static int Count(params List<string> items) => items.Count;
    static int Forward(string value) => Count(value);
    public static void Main() {
        var items = new List<string> { "x" };
        System.Console.Write(Count(Pick(items)) + " " + Forward(null!) + " " +
            Object.ReferenceEquals(items, Pick(items)));
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            Assert.Contains(
                "Pick(items List[string?]) List[string?]",
                printed
            )
            Assert.Contains(
                "Count(items ...List[string?])",
                printed
            )
            Assert.DoesNotContain(
                "Pick(List[string]",
                printed
            )
            AssertSuccessfulTarget(
                directory,
                compiled,
                "1 1 True"
            )
        }, "1 1 True")
    }

    @Fact
    func PositionalRecordNullArgument_PreservesEqualityAndDeconstructionRuntime() {
        WithTranslation(`
#nullable enable
public sealed class Node { public int Read() => 1; }
public record Entry(Node Item, int Id);
public static class P {
    static Entry Create() => new Entry(null!, 0);
    public static void Main() {
        var entry = Create();
        var (item, id) = entry;
        System.Console.Write(entry.Equals(new Entry(null!, 0)) + "|" +
            (item == null ? "nil" : "node") + "|" + id + "|");
        try { _ = item.Read(); System.Console.Write("ok"); }
        catch (System.NullReferenceException) { System.Console.Write("nre"); }
    }
}
`, (
            directory string,
            printed string,
            compiled ProcessRunResult
        ) -> {
            AssertSuccessfulTarget(
                directory,
                compiled,
                "True|nil|0|nre"
            )
            Assert.Contains(
                "Entry(Item Node?",
                printed
            )
            Assert.Contains(
                "Entry(nil, 0)",
                printed
            )
            Assert.DoesNotContain(
                "Item!!",
                printed
            )
        }, "True|nil|0|nre")
    }

    shared {
        internal func WithTranslation(
            source string,
            verify Action[string, string, ProcessRunResult],
            nativeExpected string? = nil,
            librarySource string? = nil,
            referenceTypeName string = "Demo.Counter",
            referenceMemberName string = "Count"
        ) {
            let directory = Path.Combine(AppContext.BaseDirectory, "issue-5581", Guid.NewGuid().ToString("N"))
            let native = Path.Combine(directory, "native")
            Directory.CreateDirectory(native)
            try {
                GsharpTestProjectRunner.WriteIsolationBoundary(native)
                let app = if librarySource == nil { native } else { Path.Combine(native, "App") }
                Directory.CreateDirectory(app)
                if librarySource != nil {
                    let library = Path.Combine(native, "Library")
                    Directory.CreateDirectory(library)
                    File.WriteAllText(Path.Combine(library, "Library.cs"), librarySource)
                    File.WriteAllText(
                        Path.Combine(library, "Library.csproj"),
                        `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>`
                    )
                }
                File.WriteAllText(Path.Combine(app, "Probe.cs"), source)
                let reference = if librarySource == nil {
                    string.Empty
                } else {
                    `<ItemGroup><ProjectReference Include="../Library/Library.csproj" /></ItemGroup>`
                }
                File.WriteAllText(
                    Path.Combine(app, "Probe.csproj"),
                    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><Nullable>enable</Nullable></PropertyGroup>` +
                        reference +
                        `</Project>`
                )
                AssertProcess(ProcessRunner.Run("git", []string{"init", "--quiet"}, native))
                let nativeBuild = ProcessRunner.Run(
                    "dotnet",
                    []string{"build", "Probe.csproj", "-c", "Release", "--nologo"},
                    app
                )
                AssertProcess(nativeBuild)
                if nativeExpected != nil {
                    AssertOutput(
                        ProcessRunner.Run(
                            "dotnet",
                            []string{Path.Combine(app, "bin", "Release", "net10.0", "Probe.dll")}
                        ),
                        nativeExpected
                    )
                }
                if librarySource != nil {
                    let loaded = CSharpProjectLoader
                        .LoadProjectAsync(Path.Combine(app, "Probe.csproj"), configuration: "Release")
                        .GetAwaiter()
                        .GetResult()
                    let counter = loaded.Compilation.GetTypeByMetadataName(referenceTypeName)!!
                    Assert.Empty(counter.GetMembers(referenceMemberName).Single().DeclaringSyntaxReferences)
                    let reference = loaded
                        .Compilation
                        .References
                        .OfType[PortableExecutableReference]()
                        .Single(
                            (candidate PortableExecutableReference) ->
                            loaded.Compilation.GetAssemblyOrModuleSymbol(candidate)?.Name == "Library"
                        )
                    Assert.EndsWith(Path.Combine("ref", "Library.dll"), reference.FilePath)
                    let tree = loaded
                        .Compilation
                        .SyntaxTrees
                        .Single((candidate SyntaxTree) -> Path.GetFileName(candidate.FilePath) == "Probe.cs")
                    let model = loaded.Compilation.GetSemanticModel(tree)
                    for call in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                        if model.GetSymbolInfo(call).Symbol is IMethodSymbol{Name: "Generic"} generic {
                            Assert.Empty(generic.DeclaringSyntaxReferences)
                            Assert.Equal(NullableAnnotation.NotAnnotated, generic.TypeArguments[0].NullableAnnotation)
                        }
                    }
                }
                let compiler = GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)
                Assert.NotNull(compiler)
                using let global = JsonDocument.Parse(
                    File.ReadAllText(Path.Combine(IlVerifyRunner().RepoRoot, "global.json"))
                )
                let sdk = global.RootElement.GetProperty("msbuild-sdks").GetProperty("Gsharp.NET.Sdk").GetString()
                let translated = Path.Combine(directory, "translated")
                AssertProcess(
                    ProcessRunner.Run(
                        "dotnet",
                        []string{
                            typeof(Cs2Gs.Cli.Program).Assembly.Location,
                            "migrate",
                            "--corpus",
                            native,
                            "--out",
                            translated,
                            "--artifacts",
                            Path.Combine(directory, "artifacts"),
                            "--sdk-version",
                            sdk!!,
                            "--sdk-pin",
                            "global-json",
                            "--translate-only",
                            "--gsc",
                            compiler!!
                        },
                        native
                    )
                )
                let compileArguments = List[string]{
                    compiler!!,
                    "/target:exe",
                    "/out:" + Path.Combine(directory, "Target.dll")
                }
                if librarySource != nil {
                    let library = Path.Combine(directory, "Library.dll")
                    let reference = Path.Combine(directory, "Library.ref.dll")
                    AssertProcess(
                        ProcessRunner.Run(
                            "dotnet",
                            []string{
                                compiler!!,
                                "/target:library",
                                "/assemblyname:Library",
                                "/out:" + library,
                                "/refout:" + reference,
                                Path.Combine(translated, "Library", "Library.gs")
                            }
                        )
                    )
                    compileArguments.Add("/reference:" + reference)
                }
                let gs = if librarySource == nil {
                    Path.Combine(translated, "Probe.gs")
                } else {
                    Path.Combine(translated, "App", "Probe.gs")
                }
                compileArguments.Add(gs)
                let compiled = ProcessRunner.Run("dotnet", compileArguments)
                verify(directory, File.ReadAllText(gs), compiled)
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }

        internal func AssertSuccessfulTarget(
            directory string,
            compiled ProcessRunResult,
            expected string,
            references ...string
        ) {
            AssertProcess(compiled)
            Assert.DoesNotContain(": warning ", compiled.Output)
            let assembly = Path.Combine(directory, "Target.dll")
            AssertOutput(ProcessRunner.Run("dotnet", []string{assembly}), expected)
            AssertStrictIl(assembly, references)
        }

        internal func AssertStrictIl(assembly string, additionalReferences ...string) {
            let arguments = List[string]{"tool", "run", "ilverify", assembly, "-s", "System.Private.CoreLib"}
            let references = Directory
                .EnumerateFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
                .ToArray()
            Assert.NotEmpty(references)
            for reference in references.Concat(additionalReferences) {
                arguments.Add("-r")
                arguments.Add(reference)
            }
            AssertProcess(ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot))
        }

        internal func AssertOutput(result ProcessRunResult, expected string) {
            AssertProcess(result)
            Assert.Equal(string.Empty, result.Stderr)
            Assert.Equal(Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(result.Stdout))
        }

        internal func AssertProcess(result ProcessRunResult) {
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }

        private func NilRange(printed string, method string) string {
            let call = method + "(nil)"
            let start = printed.IndexOf(call, StringComparison.Ordinal)
            Assert.True(start >= 0, printed)
            let offset = start + method.Length + 1
            let before = printed.Substring(0, offset)
            let line = before.Count((value char) -> value == '\n') + 1
            let column = offset - before.LastIndexOf('\n')
            return "$line,$column,$line,${column + 3},GS0154"
        }
    }
}
