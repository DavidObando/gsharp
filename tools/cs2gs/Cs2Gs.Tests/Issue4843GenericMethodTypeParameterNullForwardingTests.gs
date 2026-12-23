// <copyright file="Issue4843GenericMethodTypeParameterNullForwardingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// Issue #4843: a parameter promoted to `T?` because its caller passes
/// `null`, then forwarded to an imported generic METHOD whose parameter
/// is declared as a method type parameter
/// (`DecodeSignature<TType, TGenericContext>(provider, TGenericContext)`),
/// must not be bridged with a runtime `!!`: gsc infers that type argument
/// from the argument, and the assertion turned a legal C# call into a
/// NullReferenceException (migrated test/Core.Tests CorePublicApiSnapshotTests).
open class Issue4843GenericMethodTypeParameterNullForwardingTests {
    @Fact
    func Oblivious_NullForwardedToImportedMethodTypeParameter_IsNotAsserted() {
        let printed = TranslateOblivious(`
using System.Reflection.Metadata;
namespace Demo
{
    public class P : ISignatureTypeProvider<string, object>
    {
        public string Describe(MetadataReader r, TypeSpecificationHandle h) => GetTypeFromSpecification(r, null, h, 0);
        public string GetTypeFromSpecification(MetadataReader reader, object genericContext, TypeSpecificationHandle handle, byte rawTypeKind) =>
            reader.GetTypeSpecification(handle).DecodeSignature(this, genericContext);
        public string GetPrimitiveType(PrimitiveTypeCode t) => "";
        public string GetGenericTypeParameter(object c, int i) => "";
        public string GetGenericMethodParameter(object c, int i) => "";
        public string GetTypeFromDefinition(MetadataReader r, TypeDefinitionHandle h, byte k) => "";
        public string GetTypeFromReference(MetadataReader r, TypeReferenceHandle h, byte k) => "";
        public string GetGenericInstantiation(string g, System.Collections.Immutable.ImmutableArray<string> a) => "";
        public string GetArrayType(string e, ArrayShape s) => "";
        public string GetByReferenceType(string e) => "";
        public string GetPointerType(string e) => "";
        public string GetSZArrayType(string e) => "";
        public string GetFunctionPointerType(MethodSignature<string> s) => "";
        public string GetModifiedType(string m, string u, bool b) => "";
        public string GetPinnedType(string e) => "";
    }
}`)
        let flat = Regex.Replace(printed, "\\s+", " ")
        Assert.Contains("open class P : ISignatureTypeProvider[string, object?]", flat, StringComparison.Ordinal)
        Assert.Contains("genericContext object?", flat, StringComparison.Ordinal)
        Assert.Contains("func GetGenericTypeParameter(c object?, i int32)", flat, StringComparison.Ordinal)
        Assert.Contains("func GetGenericMethodParameter(c object?, i int32)", flat, StringComparison.Ordinal)
        Assert.True(flat.Contains("DecodeSignature(this, genericContext)"), flat)
        Assert.DoesNotContain("genericContext!!", flat, StringComparison.Ordinal)
    }

    @Fact
    func Oblivious_ImplementedInterfaceSlotPromotion_ExecutesNullForwardingAndPreservesNonNullControl() {
        let root = Path.Combine(
            Directory.GetCurrentDirectory(),
            "out",
            "test-artifacts",
            "issue4843-iface-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            const libSource = `#nullable enable
namespace Iface4843;

public interface IProvider<TType, TContext>
{
    TType Resolve(TContext context);
    TType GetParam(TContext context, int index);
}

public sealed class Decoder
{
    public static int Calls;

    public TType Decode<TType, TContext>(
        IProvider<TType, TContext> provider,
        TContext context,
        bool invokeParam)
    {
        Calls++;
        return invokeParam ? provider.GetParam(context, 1) : provider.Resolve(context);
    }
}
`
            let libPath = Path.Combine(root, "Iface4843.dll")
            let libComp = CSharpCompilation.Create(
                "Iface4843",
                []SyntaxTree{CSharpSyntaxTree.ParseText(libSource, CSharpParseOptions(LanguageVersion.Latest))},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libEmit = libComp.Emit(libPath)
            Assert.True(libEmit.Success, string.Join(Environment.NewLine, libEmit.Diagnostics))

            const consumerSource = `using Iface4843;
namespace Demo
{
    public class NullProvider : IProvider<string, object>
    {
        public string RunNull(Decoder d) => d.Decode(this, null, false);
        public string Resolve(object context) => context == null ? "nil-ok" : "val";
        public string GetParam(object context, int index) => "p" + index;
    }

    public class NonNullProvider : IProvider<string, object>
    {
        public string RunValue(Decoder d, object ctx) => d.Decode(this, ctx, true);
        public string Resolve(object context) => "val";
        public string GetParam(object context, int index) => "v" + index;
    }

    public static class Driver
    {
        public static string Run()
        {
            Decoder.Calls = 0;
            var d = new Decoder();
            var a = new NullProvider().RunNull(d);
            var b = new NonNullProvider().RunValue(d, "v");
            return a + "|" + b + "|" + Decoder.Calls;
        }
    }
}
`
            let libRef = MetadataReference.CreateFromFile(libPath)
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libRef).ToList()
            )
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let doc = Assert.Single(project.Documents)
            let printed = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    doc,
                    TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
                )
            )
            let flat = Regex.Replace(printed, "\\s+", " ")
            Assert.Contains("class NullProvider : IProvider[string, object?]", flat, StringComparison.Ordinal)
            Assert.Contains("func GetParam(context object?, index int32)", flat, StringComparison.Ordinal)
            Assert.Contains("class NonNullProvider : IProvider[string, object]", flat, StringComparison.Ordinal)
            Assert.Contains("func GetParam(context object, index int32)", flat, StringComparison.Ordinal)

            let gsDll = Path.Combine(root, "Demo4843GSharp.dll")
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    []GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree{
                            GSharp
                                .Core
                                .CodeAnalysis
                                .Syntax
                                .SyntaxTree
                                .Parse(GSharp.Core.CodeAnalysis.Text.SourceText.From(printed))
                        }
                )
            compilation.IsLibrary = true
            {
                using let peStream = File.Create(gsDll)
                let emit = compilation.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: "Demo4843GSharp")
                using let diagWriter = StringWriter()
                GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagWriter, emit.Diagnostics)
                Assert.True(emit.Success && emit.Diagnostics.IsEmpty, printed + "\n" + diagWriter.ToString())
            }
            let verify = IlVerifyRunner().Verify(gsDll, []string{libPath})
            Assert.True(verify.Status == IlVerifyStatus.Passed, verify.Output)
            Assert.Empty(verify.Errors)
            let loaded = EmittedFixture.Load(gsDll)
            let driver = loaded.GetTypes().Single((t Type) -> t.Name == "Driver")
            let actual = cast[string](driver.GetMethod("Run")!!.Invoke(nil, nil))
            Assert.Equal("nil-ok|v1|2", actual)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    /// PR #6265 PRRT_kwDOCzQNb869zdIR + CODE nested-signature blocker:
    /// promoted implemented-interface contracts must feed returns, typed locals, explicit
    /// generic calls, and nested member signature positions (T[], List<T>, (T, int), return, property)
    /// while preserving non-null provider controls and outer-vs-element array nullability.
    @Fact
    func Oblivious_PromotedInterfaceProvider_FlowsThroughViewsStorageExplicitCallsAndNestedMemberPositions() {
        let root = Path.Combine(
            Directory.GetCurrentDirectory(),
            "out",
            "test-artifacts",
            "issue4843-flow-nested-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            const libSource = `#nullable enable
using System.Collections.Generic;
namespace IfaceFlow4843;

public interface IProvider<TType, TContext>
{
    TType Resolve(TContext context);
    int AcceptArray(TContext[] values);
    int AcceptList(List<TContext> values);
    int AcceptPair((TContext Item, int Tag) pair);
    TContext[] EchoArray(TContext value);
    List<TContext> Items { get; }
}

public sealed class Decoder
{
    public static int Calls;

    public TType Decode<TType, TContext>(
        IProvider<TType, TContext> provider,
        TContext context,
        bool checkNested)
    {
        Calls++;
        if (!checkNested)
        {
            return provider.Resolve(context);
        }
        int total = provider.AcceptArray(new[] { context })
            + provider.AcceptList(new List<TContext> { context })
            + provider.AcceptPair((context, 3))
            + provider.EchoArray(context).Length
            + provider.Items.Count;
        return provider.Resolve(context);
    }
}

public static class StaticApi
{
    public static int DecodeStatic<T>(IArrayProvider<T> provider, T value) =>
        provider.Accept(new[] { value });
}

public interface IArrayProvider<T>
{
    int Accept(T[] values);
}
`
            let libPath = Path.Combine(root, "IfaceFlow4843.dll")
            let libComp = CSharpCompilation.Create(
                "IfaceFlow4843",
                []SyntaxTree{CSharpSyntaxTree.ParseText(libSource, CSharpParseOptions(LanguageVersion.Latest))},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libEmit = libComp.Emit(libPath)
            Assert.True(libEmit.Success, string.Join(Environment.NewLine, libEmit.Diagnostics))

            const consumerSource = `using System.Collections.Generic;
using IfaceFlow4843;

namespace Demo
{
    public class NullProvider : IProvider<string, object>
    {
        private readonly List<object> _items = new List<object>();

        public string RunNull(Decoder d) => d.Decode(this, null, true);

        public IProvider<string, object> View() => this;

        public string RunTypedAndExplicit(Decoder d)
        {
            IProvider<string, object> local = this;
            IProvider<string, object> fromView = View();
            string a = d.Decode<string, object>(this, new object(), false);
            string b = d.Decode<string, object>(local, new object(), false);
            string c = d.Decode<string, object>(fromView, new object(), false);
            return a + ":" + b + ":" + c;
        }

        public string Resolve(object context) => context == null ? "nil" : "obj";
        public int AcceptArray(object[] values) => values.Length;
        public int AcceptList(List<object> values) => values.Count;
        public int AcceptPair((object Item, int Tag) pair) => pair.Tag;
        public object[] EchoArray(object value) => new object[] { value };
        public List<object> Items => _items;
    }

    public class NonNullProvider : IProvider<string, object>
    {
        private readonly List<object> _items = new List<object>();

        public IProvider<string, object> View() => this;

        public string RunValue(Decoder d, object ctx)
        {
            IProvider<string, object> local = this;
            return d.Decode<string, object>(local, ctx, true);
        }

        public string Resolve(object context) => "ok";
        public int AcceptArray(object[] values) => values.Length;
        public int AcceptList(List<object> values) => values.Count;
        public int AcceptPair((object Item, int Tag) pair) => pair.Tag;
        public object[] EchoArray(object value) => new object[] { value };
        public List<object> Items => _items;
    }

    public class ArrayProvider : IArrayProvider<object>
    {
        public int Accept(object[] values) => values.Length;
        public int Run() => StaticApi.DecodeStatic(this, null);
    }

    public static class Driver
    {
        public static string Run()
        {
            Decoder.Calls = 0;
            var d = new Decoder();
            var p = new NullProvider();
            var a = p.RunNull(d);
            var b = p.RunTypedAndExplicit(d);
            var c = new NonNullProvider().RunValue(d, "v");
            var n = new ArrayProvider().Run();
            return a + "|" + b + "|" + c + "|" + n + "|" + Decoder.Calls;
        }
    }
}
`
            let libRef = MetadataReference.CreateFromFile(libPath)
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libRef).ToList()
            )
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let doc = Assert.Single(project.Documents)
            let printed = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    doc,
                    TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
                )
            )
            let flat = Regex.Replace(printed, "\\s+", " ")
            Assert.Contains("open class NullProvider : IProvider[string, object?]", flat, StringComparison.Ordinal)
            Assert.Contains("func View() IProvider[string, object?] -> this", flat, StringComparison.Ordinal)
            Assert.Contains("let local IProvider[string, object?] = this", flat, StringComparison.Ordinal)
            Assert.Contains("d.Decode[string, object?](this,", flat, StringComparison.Ordinal)
            Assert.Contains("func AcceptArray(values []object?) int32", flat, StringComparison.Ordinal)
            Assert.DoesNotContain("func AcceptArray(values []?object", flat, StringComparison.Ordinal)
            Assert.Contains("func AcceptList(values List[object?]) int32", flat, StringComparison.Ordinal)
            Assert.Contains("func AcceptPair(pair (Item object?, Tag int32)) int32", flat, StringComparison.Ordinal)
            Assert.Contains("func EchoArray(value object?) []object?", flat, StringComparison.Ordinal)
            Assert.Contains("prop Items List[object?]", flat, StringComparison.Ordinal)
            Assert.Contains("open class NonNullProvider : IProvider[string, object]", flat, StringComparison.Ordinal)
            Assert.Contains("func View() IProvider[string, object] -> this", flat, StringComparison.Ordinal)
            Assert.Contains("let local IProvider[string, object] = this", flat, StringComparison.Ordinal)
            Assert.Contains("d.Decode[string, object](local,", flat, StringComparison.Ordinal)
            Assert.Contains("open class ArrayProvider : IArrayProvider[object?]", flat, StringComparison.Ordinal)
            Assert.Contains("func Accept(values []object?) int32", flat, StringComparison.Ordinal)

            let gsDll = Path.Combine(root, "Demo4843FlowGSharp.dll")
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let compilation = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    []GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree{
                            GSharp
                                .Core
                                .CodeAnalysis
                                .Syntax
                                .SyntaxTree
                                .Parse(GSharp.Core.CodeAnalysis.Text.SourceText.From(printed))
                        }
                )
            compilation.IsLibrary = true
            {
                using let peStream = File.Create(gsDll)
                let emit = compilation.Emit(
                    peStream,
                    pdbStream: nil,
                    refStream: nil,
                    assemblyName: "Demo4843FlowGSharp"
                )
                using let diagWriter = StringWriter()
                GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagWriter, emit.Diagnostics)
                Assert.True(emit.Success && emit.Diagnostics.IsEmpty, printed + "\n" + diagWriter.ToString())
            }
            let verify = IlVerifyRunner().Verify(gsDll, []string{libPath})
            Assert.True(verify.Status == IlVerifyStatus.Passed, verify.Output)
            Assert.Empty(verify.Errors)
            let loaded = EmittedFixture.Load(gsDll)
            let driver = loaded.GetTypes().Single((t Type) -> t.Name == "Driver")
            let actual = cast[string](driver.GetMethod("Run")!!.Invoke(nil, nil))
            Assert.Equal("nil|obj:obj:obj|ok|1|5", actual)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    /// PR #6265 PRRT_kwDOCzQNb869zdIt: when a provider source file is linked into two projects
    /// and only one project passes `null` to `Decode(p, null, ...)`, both projects must combine
    /// `RepositoryCompilations` evidence and emit byte-identical G# for the linked provider so
    /// repository translation does not diverge or throw in `TranslateStage.RegisterRepositoryTranslation`.
    @Fact
    func LinkedProviderSource_AgreesAcrossRepositoryProjectsAndCompiles() {
        let root = Path.Combine(
            Directory.GetCurrentDirectory(),
            "out",
            "test-artifacts",
            "issue4843-linked-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(root)
        try {
            const libSource = `#nullable enable
namespace IfaceLinked4843;

public interface IProvider<TType, TContext>
{
    TType Resolve(TContext context);
    int AcceptArray(TContext[] values);
}

public sealed class Decoder
{
    public static int Calls;

    public TType Decode<TType, TContext>(
        IProvider<TType, TContext> provider,
        TContext context)
    {
        Calls++;
        _ = provider.AcceptArray(new[] { context });
        return provider.Resolve(context);
    }
}
`
            let libPath = Path.Combine(root, "IfaceLinked4843.dll")
            let libComp = CSharpCompilation.Create(
                "IfaceLinked4843",
                []SyntaxTree{CSharpSyntaxTree.ParseText(libSource, CSharpParseOptions(LanguageVersion.Latest))},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libEmit = libComp.Emit(libPath)
            Assert.True(libEmit.Success, string.Join(Environment.NewLine, libEmit.Diagnostics))

            let sharedPath = Path.Combine(root, "SharedProvider.cs")
            const sharedSource = `using IfaceLinked4843;
namespace Demo
{
    public class SharedProvider : IProvider<string, object>
    {
        public IProvider<string, object> View() => this;
        public string Resolve(object context) => context == null ? "nil" : "val";
        public int AcceptArray(object[] values) => values.Length;
    }
}
`
            const appASource = `using IfaceLinked4843;
namespace Demo
{
    public static class AppA
    {
        public static string Run()
        {
            Decoder.Calls = 0;
            var d = new Decoder();
            var p = new SharedProvider();
            return d.Decode(p, null) + "|" + d.Decode<string, object>(p.View(), new object()) + "|" + Decoder.Calls;
        }
    }
}
`
            const appBSource = `using IfaceLinked4843;
namespace Demo
{
    public static class AppB
    {
        public static string Run()
        {
            Decoder.Calls = 0;
            var d = new Decoder();
            var p = new SharedProvider();
            return d.Decode(p, new object()) + "|" + d.Decode<string, object>(p.View(), new object()) + "|" + Decoder.Calls;
        }
    }
}
`
            let libRef = MetadataReference.CreateFromFile(libPath)
            let refs = CSharpProjectLoader.RuntimeReferences().Append(libRef).ToList()
            let projA = CSharpProjectLoader.LoadInMemory(
                [](string, string){(sharedPath, sharedSource), (Path.Combine(root, "AppA.cs"), appASource)},
                refs,
                assemblyName: "ProjA"
            )
            let projB = CSharpProjectLoader.LoadInMemory(
                [](string, string){(sharedPath, sharedSource), (Path.Combine(root, "AppB.cs"), appBSource)},
                refs,
                assemblyName: "ProjB"
            )
            Assert.True(projA.BoundWithoutErrors, string.Join(Environment.NewLine, projA.ErrorDiagnostics))
            Assert.True(projB.BoundWithoutErrors, string.Join(Environment.NewLine, projB.ErrorDiagnostics))
            let repository = []CSharpCompilation{projA.Compilation, projB.Compilation}
            let translator = CSharpToGSharpTranslator()
            let printedA = Dictionary[string, string](StringComparer.Ordinal)
            for doc in projA.Documents {
                let ctx = TranslationContext(
                    projA.Compilation,
                    doc.SemanticModel,
                    doc.FilePath,
                    repositoryCompilations: repository
                )
                printedA[doc.FilePath] = GSharpPrinter.Print(translator.TranslateDocument(doc, ctx))
            }
            let printedB = Dictionary[string, string](StringComparer.Ordinal)
            for doc in projB.Documents {
                let ctx = TranslationContext(
                    projB.Compilation,
                    doc.SemanticModel,
                    doc.FilePath,
                    repositoryCompilations: repository
                )
                printedB[doc.FilePath] = GSharpPrinter.Print(translator.TranslateDocument(doc, ctx))
            }
            Assert.Equal(printedA[sharedPath], printedB[sharedPath])
            let reverseRepository = []CSharpCompilation{projB.Compilation, projA.Compilation}
            let reverseDocB = projB.Documents.Single((d LoadedDocument) -> d.FilePath == sharedPath)
            let reversePrintedB = GSharpPrinter.Print(
                translator.TranslateDocument(
                    reverseDocB,
                    TranslationContext(
                        projB.Compilation,
                        reverseDocB.SemanticModel,
                        reverseDocB.FilePath,
                        repositoryCompilations: reverseRepository
                    )
                )
            )
            Assert.Equal(printedA[sharedPath], reversePrintedB)
            let flatShared = Regex.Replace(printedB[sharedPath], "\\s+", " ")
            Assert.Contains(
                "open class SharedProvider : IProvider[string, object?]",
                flatShared,
                StringComparison.Ordinal
            )
            Assert.Contains("func AcceptArray(values []object?) int32", flatShared, StringComparison.Ordinal)
            Assert.Contains("func View() IProvider[string, object?] -> this", flatShared, StringComparison.Ordinal)

            let gsDllB = Path.Combine(root, "ProjBGSharp.dll")
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let compilationB = GSharp
                .Core
                .CodeAnalysis
                .Compilation
                .Compilation(
                    resolver,
                    []GSharp
                        .Core
                        .CodeAnalysis
                        .Syntax
                        .SyntaxTree{
                            GSharp
                                .Core
                                .CodeAnalysis
                                .Syntax
                                .SyntaxTree
                                .Parse(GSharp.Core.CodeAnalysis.Text.SourceText.From(printedB[sharedPath])),
                            GSharp
                                .Core
                                .CodeAnalysis
                                .Syntax
                                .SyntaxTree
                                .Parse(
                                    GSharp
                                        .Core
                                        .CodeAnalysis
                                        .Text
                                        .SourceText
                                        .From(printedB[Path.Combine(root, "AppB.cs")])
                                )
                        }
                )
            compilationB.IsLibrary = true
            {
                using let peStream = File.Create(gsDllB)
                let emit = compilationB.Emit(peStream, pdbStream: nil, refStream: nil, assemblyName: "ProjBGSharp")
                using let diagWriter = StringWriter()
                GSharp.Core.IO.DiagnosticWriter.WriteDiagnostics(diagWriter, emit.Diagnostics)
                Assert.True(
                    emit.Success && emit.Diagnostics.IsEmpty,
                    printedB[sharedPath] +
                        "\n---\n" +
                        printedB[Path.Combine(root, "AppB.cs")] +
                        "\n" +
                        diagWriter.ToString()
                )
            }
            let verifyB = IlVerifyRunner().Verify(gsDllB, []string{libPath})
            Assert.True(verifyB.Status == IlVerifyStatus.Passed, verifyB.Output)
            Assert.Empty(verifyB.Errors)
            let loadedB = EmittedFixture.Load(gsDllB)
            let appB = loadedB.GetTypes().Single((t Type) -> t.Name == "AppB")
            Assert.Equal("val|val|2", cast[string](appB.GetMethod("Run")!!.Invoke(nil, nil)))
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    @Fact
    func Oblivious_NullForwardedToClassTypeParameterTarget_StillAsserted() {
        let printed = TranslateOblivious(`
using System;
using System.Collections.Generic;
namespace Demo
{
    public class C
    {
        private readonly List<string> items = new List<string>();
        public void Run() => Add(null);
        public void Add(string s) => items.Add(s);
        public int Count => items.Count;
    }
}`)
        // Control: a CLASS type parameter is fixed by the receiver before the
        // argument is seen, so the existing bridge (or equivalent widening)
        // must be untouched by the method-type-parameter exemption.
        Assert.True(printed.Contains("items.Add(s!!)") || printed.Contains("List[string?]"), printed)
    }

    @Fact
    func Oblivious_NullForwardedToImportedMethodTypeParameter_KeepsBridgeOnlyWhenConstrained() {
        // `Accept<T>(T) where T : class` rejects a nullable inferred type
        // argument, so its bridge must stay; the unconstrained, result-free
        // `Free<T>(T)` is the exempt shape.
        let tree = CSharpSyntaxTree.ParseText(
            "namespace Lib { public static class Sink { public static void Accept<T>(T value) where T : class { } public static void Free<T>(T value) { } } }"
        )
        let compilation = CSharpCompilation.Create(
            "Issue4843.Lib",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        using let stream = MemoryStream()
        let emitted = compilation.Emit(stream)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let reference = MetadataReference.CreateFromImage(stream.ToArray())
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Snippet.cs", `
using Lib;
namespace Demo
{
    public class C
    {
        public void Run() => Both(null);
        public void Both(string s) { Sink.Accept(s); Sink.Free(s); }
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("Sink.Accept(s!!)", printed, StringComparison.Ordinal)
        Assert.Contains("Sink.Free(s)", printed, StringComparison.Ordinal)
    }

    @Fact
    func Oblivious_NullForwardedToImportedParamsMethodTypeParameter_KeepsBridgeOnlyWhenConstrained() {
        // Issue #4857: an expanded `params T[]` call to an imported, oblivious,
        // result-free generic method (`Sink.Free<T>(params T[] values)`) must
        // extract the params element type `T` and omit the runtime `!!` bridge,
        // while a constrained `Sink.Accept<T>(params T[] values) where T : class`
        // keeps its bridge.
        let tree = CSharpSyntaxTree.ParseText(
            "namespace Lib { public static class Sink { public static void Accept<T>(params T[] values) where T : class { } public static void Free<T>(params T[] values) { } } }"
        )
        let compilation = CSharpCompilation.Create(
            "Issue4857.Lib",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        using let stream = MemoryStream()
        let emitted = compilation.Emit(stream)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let reference = MetadataReference.CreateFromImage(stream.ToArray())
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Snippet.cs", `
using Lib;
namespace Demo
{
    public class C
    {
        public void Run() => Both(null);
        public void Both(string s) { Sink.Accept(s); Sink.Free(s); }
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("Sink.Accept(s!!)", printed, StringComparison.Ordinal)
        Assert.Contains("Sink.Free(s)", printed, StringComparison.Ordinal)
    }

    @Fact
    func BarePrintedMetadataType_PinnedWithAliasImportWhenSynthesizedImportIntroducesHomonym() {
        // Issue #4602: `Runner.cs` prints `System.Threading.Timer` bare because
        // `CollectImportedNamespaceNames` sees only `System.Threading` and `Demo`.
        // Target-typed `new("desc")` (`ImplicitObjectCreationExpressionSyntax`) has
        // no `NameSyntax` node in `Runner.cs`, so `System.Timers` enters
        // `ShortenedNamespaces` only when `TranslateImplicitObjectCreation` maps
        // `System.Timers.TimersDescriptionAttribute`. Because `System.Timers` also
        // exports `System.Timers.Timer`, import assembly must emit
        // `import Timer = System.Threading.Timer` so gsc does not reject the bare
        // `Timer` with GS0547.
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static void Use(System.Timers.TimersDescriptionAttribute attr) { }
    }
}`), ("Runner.cs", `
using System.Threading;
namespace Demo
{
    public class Runner
    {
        public Timer Check(Timer timer)
        {
            Helper.Use(new("desc"));
            return timer;
        }
    }
}`)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let translator = CSharpToGSharpTranslator()
        let helperDoc = project.Documents[0]
        let runnerDoc = project.Documents[1]
        let helperPrinted = GSharpPrinter.Print(
            translator.TranslateDocument(
                helperDoc,
                TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
            )
        )
        let runnerPrinted = GSharpPrinter.Print(
            translator.TranslateDocument(
                runnerDoc,
                TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
            )
        )
        Assert.Contains("import System.Threading", runnerPrinted, StringComparison.Ordinal)
        Assert.Contains("import System.Timers", runnerPrinted, StringComparison.Ordinal)
        Assert.Contains("import Timer = System.Threading.Timer", runnerPrinted, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(runnerPrinted, helperPrinted)
    }

    @Fact
    func TwoTargetTypedSynthesizedMetadataHomonyms_PinFirstAndDisambiguateSecond() {
        // Issue #4602 review: when two target-typed constructions in the same file
        // reference distinct metadata types with the same simple name (`Alpha.Widget`
        // and `Beta.Widget`, whose helper signatures live in another file), the first
        // prints bare and is pinned by `import Widget = Alpha.Widget`, while the
        // second sees the competing bare type and prints qualified as `Beta.Widget`.
        let libTree = CSharpSyntaxTree.ParseText(
            "namespace Alpha { public class Widget { public int Kind => 1; } } namespace Beta { public class Widget { public int Kind => 2; } }"
        )
        let libCompilation = CSharpCompilation.Create(
            "Issue4602.HomonymLib",
            []SyntaxTree{libTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-4602-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let libraryPath = Path.Combine(root, "Issue4602.HomonymLib.dll")
            let emitted = libCompilation.Emit(libraryPath)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            let reference = MetadataReference.CreateFromFile(libraryPath)
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static int UseAlpha(Alpha.Widget w) => w.Kind;
        public static int UseBeta(Beta.Widget w) => w.Kind;
    }
}`), ("Runner.cs", `
namespace Demo
{
    public class Runner
    {
        public int Run() => Helper.UseAlpha(new()) + Helper.UseBeta(new());
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let translator = CSharpToGSharpTranslator()
            let helperDoc = project.Documents[0]
            let runnerDoc = project.Documents[1]
            let helperPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    helperDoc,
                    TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
                )
            )
            let runnerPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    runnerDoc,
                    TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
                )
            )
            Assert.Contains("import Alpha", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Beta", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Widget = Alpha.Widget", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseAlpha(Widget())", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseBeta(Beta.Widget())", runnerPrinted, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            TranslationTestValidation.AssertBinds(resolver, runnerPrinted, helperPrinted)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    @Fact
    func MixedAritySynthesizedMetadataHomonyms_PinFirstAndDisambiguateSecondAndBind() {
        // Issue #4602 review: when `Alpha.Widget` (arity 0) and `Beta.Widget<int>`
        // (arity 1) are constructed target-typed in the same file and a later
        // synthesized import (`Gamma`) introduces homonyms at both arities,
        // `Beta.Widget<int>` is treated as a competitor of `Alpha.Widget`
        // regardless of arity and prints qualified as `Beta.Widget[int32]`, while
        // `import Widget = Alpha.Widget` pins the bare `Widget`.
        let libTree = CSharpSyntaxTree.ParseText(`
namespace Alpha { public class Widget { public int Kind => 1; } }
namespace Beta { public class Widget<T> { public int Kind => 2; } }
namespace Gamma
{
    public class Widget { }
    public class Widget<T> { }
    public class Marker { public int Kind => 3; }
}`)
        let libCompilation = CSharpCompilation.Create(
            "Issue4602.MixedArityHomonymLib",
            []SyntaxTree{libTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-4602-arity-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let libraryPath = Path.Combine(root, "Issue4602.MixedArityHomonymLib.dll")
            let emitted = libCompilation.Emit(libraryPath)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            let reference = MetadataReference.CreateFromFile(libraryPath)
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static int UseAlpha(Alpha.Widget w) => w.Kind;
        public static int UseBeta(Beta.Widget<int> w) => w.Kind;
        public static int UseGamma(Gamma.Marker m) => m.Kind;
    }
}`), ("Runner.cs", `
namespace Demo
{
    public class Runner
    {
        public int Run() => Helper.UseAlpha(new()) + Helper.UseBeta(new()) + Helper.UseGamma(new());
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let translator = CSharpToGSharpTranslator()
            let helperDoc = project.Documents[0]
            let runnerDoc = project.Documents[1]
            let helperPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    helperDoc,
                    TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
                )
            )
            let runnerPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    runnerDoc,
                    TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
                )
            )
            Assert.Contains("import Alpha", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Beta", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Gamma", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Widget = Alpha.Widget", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseAlpha(Widget())", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseBeta(Beta.Widget[int32]())", runnerPrinted, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            TranslationTestValidation.AssertBinds(resolver, runnerPrinted, helperPrinted)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    @Fact
    func SameNamespaceMixedAritySynthesizedMetadataHomonyms_EmitAliasAndBind() {
        // Issue #4602 review: when target-typed constructions print both
        // `Alpha.Widget` (arity 0) and `Alpha.Widget<int>` (arity 1) from the
        // same namespace before a later synthesized import (`Gamma`) introduces
        // only `Gamma.Widget<T>` (arity 1), both Alpha arities are recorded in
        // `barePrintedMetadataTypes` so import collection emits
        // `import Widget = Alpha.Widget` and `Widget[int32]` binds without GS0547.
        let libTree = CSharpSyntaxTree.ParseText(`
namespace Alpha
{
    public class Widget { public int Kind => 1; }
    public class Widget<T> { public int Kind => 2; }
}
namespace Gamma
{
    public class Widget<T> { }
    public class Marker { public int Kind => 3; }
}`)
        let libCompilation = CSharpCompilation.Create(
            "Issue4602.SameNamespaceMixedArityLib",
            []SyntaxTree{libTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-4602-same-ns-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let libraryPath = Path.Combine(root, "Issue4602.SameNamespaceMixedArityLib.dll")
            let emitted = libCompilation.Emit(libraryPath)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            let reference = MetadataReference.CreateFromFile(libraryPath)
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static int UsePlain(Alpha.Widget w) => w.Kind;
        public static int UseGeneric(Alpha.Widget<int> w) => w.Kind;
        public static int UseGamma(Gamma.Marker m) => m.Kind;
    }
}`), ("Runner.cs", `
namespace Demo
{
    public class Runner
    {
        public int Run() => Helper.UsePlain(new()) + Helper.UseGeneric(new()) + Helper.UseGamma(new());
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let translator = CSharpToGSharpTranslator()
            let helperDoc = project.Documents[0]
            let runnerDoc = project.Documents[1]
            let helperPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    helperDoc,
                    TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
                )
            )
            let runnerPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    runnerDoc,
                    TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
                )
            )
            Assert.Contains("import Alpha", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Gamma", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Widget = Alpha.Widget", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UsePlain(Widget())", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseGeneric(Widget[int32]())", runnerPrinted, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            TranslationTestValidation.AssertBinds(resolver, runnerPrinted, helperPrinted)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    @Fact
    func AuthoredMixedArityMetadataHomonyms_WithSynthesizedImportConflict_DisambiguatesAndBinds() {
        // Issue #4602 review: when `using Alpha; using Beta;` are authored in
        // `Runner.cs` and target-typed constructions print `Alpha.Widget`
        // (arity 0) and `Beta.Widget<int>` (arity 1) before a later synthesized
        // import (`Gamma`) introduces homonyms at both arities, `Beta.Widget<int>`
        // must still be qualified as `Beta.Widget[int32]` while `import Widget = Alpha.Widget`
        // pins the bare `Widget`.
        let libTree = CSharpSyntaxTree.ParseText(`
namespace Alpha { public class Widget { public int Kind => 1; } }
namespace Beta { public class Widget<T> { public int Kind => 2; } }
namespace Gamma
{
    public class Widget { }
    public class Widget<T> { }
    public class Marker { public int Kind => 3; }
}`)
        let libCompilation = CSharpCompilation.Create(
            "Issue4602.AuthoredMixedArityHomonymLib",
            []SyntaxTree{libTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-4602-authored-arity-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let libraryPath = Path.Combine(root, "Issue4602.AuthoredMixedArityHomonymLib.dll")
            let emitted = libCompilation.Emit(libraryPath)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            let reference = MetadataReference.CreateFromFile(libraryPath)
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static int UseAlpha(Alpha.Widget w) => w.Kind;
        public static int UseBeta(Beta.Widget<int> w) => w.Kind;
        public static int UseGamma(Gamma.Marker m) => m.Kind;
    }
}`), ("Runner.cs", `
using Alpha;
using Beta;

namespace Demo
{
    public class Runner
    {
        public int Run() => Helper.UseAlpha(new()) + Helper.UseBeta(new()) + Helper.UseGamma(new());
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let translator = CSharpToGSharpTranslator()
            let helperDoc = project.Documents[0]
            let runnerDoc = project.Documents[1]
            let helperPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    helperDoc,
                    TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
                )
            )
            let runnerPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    runnerDoc,
                    TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
                )
            )
            Assert.Contains("import Alpha", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Beta", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Gamma", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Widget = Alpha.Widget", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseAlpha(Widget())", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseBeta(Beta.Widget[int32]())", runnerPrinted, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            TranslationTestValidation.AssertBinds(resolver, runnerPrinted, helperPrinted)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    @Fact
    func MergedPartialPartSiblingUsing_WithAuthoredMixedArityMetadataHomonyms_DisambiguatesAndBinds() {
        // Issue #4602 review: in merged-part mode (`preservePartialParts: false`),
        // the primary part can have `using Alpha; using Beta;` and construct
        // `Alpha.Widget` (arity 0) and `Beta.Widget<int>` (arity 1) target-typed
        // while a sibling partial part contributes `using Gamma;`, where `Gamma`
        // declares homonyms at both arities. Including `reservedImportedNamespaces`
        // in `GetPotentialSynthesizedNamespaceNames` ensures `Beta.Widget<int>`
        // prints qualified as `Beta.Widget[int32]` while `import Widget = Alpha.Widget`
        // pins the bare `Widget`.
        let libTree = CSharpSyntaxTree.ParseText(`
namespace Alpha { public class Widget { public int Kind => 1; } }
namespace Beta { public class Widget<T> { public int Kind => 2; } }
namespace Gamma
{
    public class Widget { }
    public class Widget<T> { }
    public class Marker { public int Kind => 3; }
}`)
        let libCompilation = CSharpCompilation.Create(
            "Issue4602.MergedPartMixedArityHomonymLib",
            []SyntaxTree{libTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let root = Path.Combine(Path.GetTempPath(), "cs2gs-4602-merged-part-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let libraryPath = Path.Combine(root, "Issue4602.MergedPartMixedArityHomonymLib.dll")
            let emitted = libCompilation.Emit(libraryPath)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            let reference = MetadataReference.CreateFromFile(libraryPath)
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("Helper.cs", `
namespace Demo
{
    public static class Helper
    {
        public static int UseAlpha(Alpha.Widget w) => w.Kind;
        public static int UseBeta(Beta.Widget<int> w) => w.Kind;
    }
}`), ("Runner.Part1.cs", `
using Alpha;
using Beta;

namespace Demo
{
    public partial class Runner
    {
        public int Run() => Helper.UseAlpha(new()) + Helper.UseBeta(new()) + Extra();
    }
}`), ("Runner.Part2.cs", `
using Gamma;

namespace Demo
{
    public partial class Runner
    {
        private int Extra() => new Marker().Kind;
    }
}`)}, CSharpProjectLoader.RuntimeReferences().Append(reference).ToList())
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let translator = CSharpToGSharpTranslator(preservePartialParts: false)
            let helperDoc = project.Documents[0]
            let runnerDoc = project.Documents[1]
            let helperPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    helperDoc,
                    TranslationContext(project.Compilation, helperDoc.SemanticModel, helperDoc.FilePath)
                )
            )
            let runnerPrinted = GSharpPrinter.Print(
                translator.TranslateDocument(
                    runnerDoc,
                    TranslationContext(project.Compilation, runnerDoc.SemanticModel, runnerDoc.FilePath)
                )
            )
            Assert.Contains("import Alpha", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Beta", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Gamma", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("import Widget = Alpha.Widget", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseAlpha(Widget())", runnerPrinted, StringComparison.Ordinal)
            Assert.Contains("Helper.UseBeta(Beta.Widget[int32]())", runnerPrinted, StringComparison.Ordinal)
            using let resolver = ReferenceResolver.WithReferences([]string{libraryPath})
            TranslationTestValidation.AssertBinds(resolver, runnerPrinted, helperPrinted)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        }
    }

    shared {
        private func TranslateOblivious(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            Assert.DoesNotContain(
                context.Diagnostics,
                (diagnostic TranslationDiagnostic) -> diagnostic.Severity == TranslationSeverity.Unsupported
            )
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
