// <copyright file="Issue4612GenericStoreBridgeTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

/// Issue #4612 (option 1): cs2gs keeps its fail-fast `!!` when a maybe-null
/// value reaches non-nullable type-parameter or array-element storage, and reports each such site
/// as `CS2GS-GENERIC-STORE-BRIDGE`, so the runtime change is visible at
/// translate time. Explicit nullable storage can supply a complete inferred method argument without a bridge.
/// @remarks Discrimination witness (ADR-0154): with `ReportStoreBridge` returning
/// before it reports, every test that expects a site fails, and the output
/// assertions still pass, which shows the report does not change the code.
open class Issue4612GenericStoreBridgeTests {
    @Fact
    func ExplicitNullableCapture_PublicMigration_PreservesCompleteInferredArgument() {
        let directory = Path.Combine(AppContext.BaseDirectory, "nullable-inference", Guid.NewGuid().ToString("N"))
        let sourceRoot = Path.Combine(directory, "source")
        Directory.CreateDirectory(sourceRoot)
        try {
            GsharpTestProjectRunner.WriteIsolationBoundary(sourceRoot)
            File.WriteAllText(
                Path.Combine(sourceRoot, "Probe.csproj"),
                `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>`
            )
            File.WriteAllText(Path.Combine(sourceRoot, "Input.cs"), ExplicitNullableCapture)
            AssertProcess(ProcessRunner.Run("git", []string{"init", "--quiet"}, sourceRoot))
            let native = CSharpProjectLoader.LoadInMemory(
                [](string, string){
                    ("Input.cs", ExplicitNullableCapture),
                    ("Entry.cs", `class Entry { static void Main() => System.Console.WriteLine(Demo.P.Run("value")); }`)
                },
                outputKind: OutputKind.ConsoleApplication
            )
            Assert.Empty(
                native
                    .Compilation
                    .GetDiagnostics()
                    .Where(
                        (diagnostic Diagnostic) -> diagnostic.Severity is DiagnosticSeverity.Error or
                            DiagnosticSeverity.Warning
                    )
            )
            let tree = native.Compilation.SyntaxTrees.Single((candidate SyntaxTree) -> candidate.FilePath == "Input.cs")
            let model = native.Compilation.GetSemanticModel(tree)
            let call = tree
                .GetRoot()
                .DescendantNodes()
                .OfType[InvocationExpressionSyntax]()
                .Single((candidate InvocationExpressionSyntax) -> candidate.Expression.ToString() == "IsNull")
            let method = Assert.IsAssignableFrom[IMethodSymbol](model.GetSymbolInfo(call).Symbol)
            let captured = Assert.IsAssignableFrom[ILocalSymbol](
                model.GetSymbolInfo(call.ArgumentList.Arguments[0].Expression).Symbol
            )
            Assert.Equal(NullableAnnotation.Annotated, captured.Type.NullableAnnotation)
            Assert.Equal(NullableAnnotation.NotAnnotated, method.TypeArgumentNullableAnnotations[0])
            Assert.True(SymbolEqualityComparer.Default.Equals(captured.Type, method.TypeArguments[0]))
            let nativePath = Path.Combine(directory, "Native.dll")
            {
                using let stream = File.Create(nativePath)
                let emitted = native.Compilation.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
                Assert.Empty(emitted.Diagnostics)
            }
            File.WriteAllText(
                Path.Combine(directory, "Native.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            AssertStrictIl(nativePath)
            let expected = Encoding.UTF8.GetBytes("True" + Environment.NewLine)
            Assert.Equal(expected, RunOutputBytes(nativePath))
            let compiler = GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)
            Assert.NotNull(compiler)
            using let global = JsonDocument.Parse(
                File.ReadAllText(Path.Combine(IlVerifyRunner().RepoRoot, "global.json"))
            )
            let sdk = global.RootElement.GetProperty("msbuild-sdks").GetProperty("Gsharp.NET.Sdk").GetString()
            let translated = Path.Combine(directory, "translated")
            let artifacts = Path.Combine(directory, "artifacts")
            let migration = ProcessRunner.Run(
                "dotnet",
                []string{
                    typeof(Cs2Gs.Cli.Program).Assembly.Location,
                    "migrate",
                    "--corpus",
                    sourceRoot,
                    "--out",
                    translated,
                    "--artifacts",
                    artifacts,
                    "--sdk-version",
                    sdk!!,
                    "--sdk-pin",
                    "global-json",
                    "--stop-after",
                    "translate",
                    "--gsc",
                    compiler!!
                },
                sourceRoot
            )
            AssertProcess(migration)
            let generated = Path.Combine(translated, "Input.gs")
            let printed = File.ReadAllText(generated)
            Assert.Contains("IsNull(captured)", printed)
            Assert.DoesNotContain("IsNull(captured!!)", printed)
            Assert.DoesNotContain(CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId, migration.Output)
            let entry = Path.Combine(directory, "Entry.gs")
            File.WriteAllText(entry, `System.Console.WriteLine(Demo.P.Run[string]("value"))`)
            let target = Path.Combine(directory, "Target.dll")
            let compiled = GscInvoker(compiler!!).Compile(
                []string{generated, entry},
                target,
                TargetKind.Exe,
                Array.Empty[string]()
            )
            Assert.True(compiled.ExitCode == 0, compiled.Output)
            Assert.Contains("GS0536", compiled.Output)
            AssertStrictIl(target)
            Assert.Equal(expected, RunOutputBytes(target))
        } finally {
            DeleteDirectory(directory)
        }
    }

    @Fact
    func ExplicitNullableCapture_PreservesGetterValueAndDelegateEvaluationCounts() {
        let source = `#nullable enable
using System;
class Box<T> where T : class {
    public T? Current;
    public int Reads;
    public T? Value { get { Reads++; return Current; } }
}
static class P {
    static int calls;
    static string Observe<U>(U value) { calls++; return (value is null).ToString(); }
    static string Run<T>(T replacement) where T : class {
        var box = new Box<T> { Current = replacement };
        (T?, int) pair = (replacement, 0);
        string result = "";
        int callbacks = 0;
        var (callback, _) = ((Action)(() => {
            callbacks++;
            var (captured, _) = pair;
            result = Observe(captured) + "|" + Observe(box.Value);
        }), 0);
        pair = (default(T), 0);
        box.Current = default(T);
        callback();
        return result + "|" + callbacks + "|" + box.Reads + "|" + calls;
    }
    public static void Main() => Console.Write(Run("value"));
}`
        let native = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", source)},
            outputKind: OutputKind.ConsoleApplication
        )
        Assert.Empty(
            native
                .Compilation
                .GetDiagnostics()
                .Where(
                    (diagnostic Diagnostic) -> diagnostic.Severity is DiagnosticSeverity.Error or
                        DiagnosticSeverity.Warning
                )
        )
        let (printed, sites) = Translate(source)
        Assert.Contains("Observe(captured)", printed)
        Assert.Empty(sites)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (raw string) -> Assert.Equal(printed, raw),
            verifyAssembly: (assembly string) -> {
                AssertStrictIl(assembly)
                Assert.Equal(Encoding.UTF8.GetBytes("True|True|1|1|2"), RunOutputBytes(assembly))
            }
        )
    }

    @Fact
    func SynthesizedTypeArguments_KeepRequiredGenericInputAssertionAndOverload() {
        let source = ExplicitNullableCapture
            .Replace("public static class P", "public sealed class Marker { }\n    public static class P")
            .Replace(
                "static string IsNull<T>(T value) => (value is null).ToString();",
                `static string IsNull<A, B>(A value, System.Collections.Generic.List<B> marker) =>
            "generic:" + (value is null).ToString();
        static string IsNull(object value, System.Collections.Generic.List<object> marker) => "wrong";`
            )
            .Replace("IsNull(captured)", "IsNull(captured, new System.Collections.Generic.List<Marker>())")
            .Replace("pair = (default(T), 0);", "")
            .Replace("public static string Run<T>", `public static void Main() => System.Console.Write(Run("value"));
        public static string Run<T>`)
        let native = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", source)},
            outputKind: OutputKind.ConsoleApplication
        )
        Assert.Empty(
            native
                .Compilation
                .GetDiagnostics()
                .Where(
                    (diagnostic Diagnostic) -> diagnostic.Severity is DiagnosticSeverity.Error or
                        DiagnosticSeverity.Warning
                )
        )
        let (printed, sites) = Translate(source)
        Assert.Contains("IsNull[T, Marker](captured!!,", printed)
        Assert.Single(sites)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (raw string) -> Assert.Equal(printed, raw),
            verifyAssembly: (assembly string) -> {
                AssertStrictIl(assembly)
                Assert.Equal(Encoding.UTF8.GetBytes("generic:False"), RunOutputBytes(assembly))
            }
        )
    }

    @Fact
    func SiblingTypeParameterConstraints_KeepRequiredGenericInputAssertion() {
        let source = ExplicitNullableCapture
            .Replace(
                "static string IsNull<T>(T value) => (value is null).ToString();",
                `static string IsNull<A, B>(A value, B marker) where B : System.Collections.Generic.List<A> =>
            (value is null).ToString();`
            )
            .Replace("IsNull(captured)", "IsNull(captured, new System.Collections.Generic.List<T>())")
            .Replace("pair = (default(T), 0);", "")
            .Replace("public static string Run<T>", `public static void Main() => System.Console.Write(Run("value"));
        public static string Run<T>`)
        let native = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", source)},
            outputKind: OutputKind.ConsoleApplication
        )
        Assert.Empty(
            native
                .Compilation
                .GetDiagnostics()
                .Where(
                    (diagnostic Diagnostic) -> diagnostic.Severity is DiagnosticSeverity.Error or
                        DiagnosticSeverity.Warning
                )
        )
        let (printed, sites) = Translate(source)
        Assert.Contains("IsNull(captured!!,", printed)
        Assert.Single(sites)
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (raw string) -> Assert.Equal(printed, raw),
            verifyAssembly: (assembly string) -> {
                AssertStrictIl(assembly)
                Assert.Equal(Encoding.UTF8.GetBytes("False"), RunOutputBytes(assembly))
            }
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func OuterMethodTypeParameters_AreNotCalleeInferenceSlots(genericLocal bool) {
        let outerArguments = if genericLocal { "A, T" } else { "T" }
        let localArguments = if genericLocal { "<U>" } else { "" }
        let markerParameter = if genericLocal { ", U marker" } else { "" }
        let markerArgument = if genericLocal { ", 0" } else { "" }
        let typeArguments = if genericLocal { "int, string" } else { "string" }
        let source = `#nullable enable
static class P {
    static void Run<OUTER>(T? value) where T : class? {
        void SinkLOCAL(T xMARKER) { System.Console.Write(x is null); }
        if (value is not null) Sink(valueARGUMENT);
    }
    public static void Main() => Run<TYPES>("value");
}`
            .Replace("OUTER", outerArguments)
            .Replace("LOCAL", localArguments)
            .Replace("MARKER", markerParameter)
            .Replace("ARGUMENT", markerArgument)
            .Replace("TYPES", typeArguments)
        let native = CSharpProjectLoader.LoadInMemory(
            [](string, string){("Probe.cs", source)},
            outputKind: OutputKind.ConsoleApplication
        )
        Assert.Empty(
            native
                .Compilation
                .GetDiagnostics()
                .Where(
                    (diagnostic Diagnostic) -> diagnostic.Severity is DiagnosticSeverity.Error or
                        DiagnosticSeverity.Warning
                )
        )
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyAssembly: (assembly string) -> {
                AssertStrictIl(assembly)
                Assert.Equal(Encoding.UTF8.GetBytes("False"), RunOutputBytes(assembly))
            }
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NestedAssignments_KeepTheirOwnFixedStorageContract(recursive bool) {
        let callee = if recursive { "Run" } else { "Consume" }
        let source = `#nullable enable
static class P {
    static void Consume<U>(U value) { }
    static void Run<T>(T slot) where T : class? {
        T? value = default;
        CALL(slot = value);
    }
}`.Replace("CALL", callee)
        let (printed, sites) = Translate(source)
        Assert.Contains("value!!", printed)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "value);"), Position(site))
    }

    @Fact
    func ExplicitNullableInference_KeepsFixedResultOwnerConstraintAndForgivenContracts() {
        let (printed, sites) = Translate(`#nullable enable
class Box<T> where T : class { public void Store(T value) { } }
static class P {
    static int Observe<U>(U value) => 0;
    static U Identity<U>(U value) => value;
    static int Constrained<U>(U value) where U : class => 0;
    static int Fixed(string value) => 0;
    static void Run<T>(T? value, Box<T> box, string? text) where T : class {
        _ = Observe(value);
        _ = Observe(value!);
        _ = Identity<T>(value);
        _ = Constrained(value);
        box.Store(value);
        _ = Fixed(text);
    }
}`)
        Assert.Contains("Observe(value)", printed)
        Assert.Contains("Observe(value!!)", printed)
        Assert.Contains("Identity[T](value!!)", printed)
        Assert.Contains("Constrained(value!!)", printed)
        Assert.Contains("box.Store(value!!)", printed)
        Assert.Contains("Fixed(text!!)", printed)
        Assert.NotEmpty(sites)
        Assert.All(sites, (site TranslationDiagnostic) -> Assert.Equal(TranslationSeverity.Warning, site.Severity))
        Assert.Equal(4, sites.Count)
        let dependent = ExplicitNullableCapture
            .Replace(
                "static string IsNull<T>(T value) => (value is null).ToString();",
                "static T Identity<T>(T value) => value;"
            )
            .Replace("IsNull(captured)", "(Identity(captured) is null).ToString()")
        let (dependentPrinted, dependentSites) = Translate(dependent)
        Assert.Contains("Identity(captured!!)", dependentPrinted)
        Assert.Contains("result-depends-on-slot=yes", Assert.Single(dependentSites).Message)
        let fixedByOtherInput = ExplicitNullableCapture
            .Replace("IsNull<T>(T value)", "IsNull<T>(T value, System.Collections.Generic.List<T> fixedValues)")
            .Replace("IsNull(captured)", "IsNull(captured, new System.Collections.Generic.List<T>())")
        let (fixedPrinted, fixedSites) = Translate(fixedByOtherInput)
        Assert.Contains("IsNull(captured!!,", fixedPrinted)
        Assert.Contains("result-depends-on-slot=no", Assert.Single(fixedSites).Message)
    }

    @Fact
    func DeconstructionStores_ReportOnlyGenericSlots_WithoutChangingOutput() {
        let source = `using System.Collections.Generic;
public class Node { }
public record Entry(Node Item, int Id);
public record GenericEntry<T>(T Item, int Id) where T : class;
public class Holder<T>
{
    public T Field;
    public T Property { get; set; }
}
public class Concrete
{
    public Node Field;
    public Node this[int index] { get => new Node(); set { } }
}
public class ConcreteBox
{
    public static implicit operator ConcreteBox(Node node) => new ConcreteBox();
}
public class GenericBox<T>
{
    public static implicit operator GenericBox<T>(T value) => new GenericBox<T>();
}
public static class C
{
    public static Entry Empty() => new Entry(null, 0);
    public static GenericEntry<Node> GenericEmpty() => new GenericEntry<Node>(null, 0);
    public static void Store(Entry entry, Node[] array, List<Node> list, Holder<Node> holder,
        Concrete concrete, ConcreteBox[] converted, GenericBox<Node>[] genericConverted)
    {
        int id;
        Node local;
        (array[0], id) = entry;
        (list[0], id) = entry;
        (holder.Field, id) = entry;
        (holder.Property, id) = entry;
        (local, id) = entry;
        (concrete.Field, id) = entry;
        (concrete[0], id) = entry;
        (converted[0], id) = entry;
        (genericConverted[0], id) = entry;
    }
    public static void GenericLocal<T>(GenericEntry<T> entry) where T : class
    {
        T copy;
        int id;
        (copy, id) = entry;
    }
#nullable enable
    public static void NullableStores(Entry entry, Node?[] array, List<Node?> list, Holder<Node?> holder)
    {
        Node? local;
        int id;
        (array[0], id) = entry;
        (list[0], id) = entry;
        (holder.Field, id) = entry;
        (local, id) = entry;
    }
}`
        let (printed, sites) = Translate(source)
        GoldenFile.AssertMatches(
            Path.Combine(AppContext.BaseDirectory, "Fixtures", "Issue5942DeconstructionStores.golden"),
            printed
        )
        Assert.Equal(
            []string{
                "array[0] | kind=array-element",
                "list[0] | kind=constructed-generic-member",
                "holder.Field | kind=constructed-generic-member",
                "holder.Property | kind=constructed-generic-member",
                "genericConverted[0] | kind=constructed-generic-member",
                "copy | kind=type-parameter-local"
            },
            sites.Select(
                (site TranslationDiagnostic) -> source.Substring(
                    site.Location!!.SourceSpan.Start,
                    site.Location!!.SourceSpan.Length
                ) +
                    " | " +
                    site.Message!!.Split(" | ", StringSplitOptions.None)[0]
            )
        )
        Assert.All(
            sites,
            func(site TranslationDiagnostic) {
                let target = source.Substring(site.Location!!.SourceSpan.Start, site.Location!!.SourceSpan.Length)
                Assert.Equal(Expected(source, target + ","), Position(site))
                Assert.Equal(TranslationSeverity.Warning, site.Severity)
                Assert.EndsWith("| value=" + target, site.Message, StringComparison.Ordinal)
            }
        )
        Assert.Contains("parameter 'value' | slot-type=Node", sites[4].Message, StringComparison.Ordinal)
        Assert.Contains("| result-depends-on-slot=yes |", sites[4].Message, StringComparison.Ordinal)
    }

    @Fact
    func ImportedNonNullBridge_UsesEffectiveParamsAndConvertedValue() {
        let librarySource = `#nullable enable
using System.Collections;
using System.Runtime.CompilerServices;
[InterpolatedStringHandler]
public struct SafeBoxHandler
{
    public SafeBoxHandler(int literalLength, int formattedCount, SafeBox value) { }
    public void AppendLiteral(string value) { }
}
[InterpolatedStringHandler]
public struct BoxHandler
{
    public BoxHandler(int literalLength, int formattedCount, Box value) { }
    public void AppendLiteral(string value) { }
}
[InterpolatedStringHandler]
public struct Handler
{
    public Handler(int literalLength, int formattedCount, string value) { }
    public void AppendLiteral(string value) { }
}
public sealed class ParamsCollection : IEnumerable
{
    public void Add(params string[]? values) { }
    public IEnumerator GetEnumerator() => System.Array.Empty<object>().GetEnumerator();
}
public sealed class GenericParams<T> where T : class
{
    public void Add(params T[]? values) { }
}
public sealed class NullableGenericParams<T> where T : class
{
    public void Add(params T?[]? values) { }
}
public sealed class Box
{
    public static implicit operator Box?(string value) => null;
}
public sealed class SafeBox
{
    public static implicit operator SafeBox(string value) => new();
}
public sealed class NullableInputBox
{
    public static implicit operator NullableInputBox(string? value) => new();
}
public static class Api
{
    public static void Expanded(params string[]? values) { }
    public static void NullableElements(params string?[]? values) { }
    public static void RequiredArray(params string[] values) { }
    public static void Converted(Box value) { }
    public static void SafeConversion(SafeBox value) { }
    public static void NullableInput(NullableInputBox value) { }
    public static void Write(string? value, [InterpolatedStringHandlerArgument("value")] Handler handler) { }
    public static void WriteBox(Box? value, [InterpolatedStringHandlerArgument("value")] BoxHandler handler) { }
    public static void WriteRequired(Box value, [InterpolatedStringHandlerArgument("value")] BoxHandler handler) { }
    public static void WriteSafe(SafeBox? value, [InterpolatedStringHandlerArgument("value")] SafeBoxHandler handler) { }
    public static void AcceptObject(object value) { }
    public static bool Check(string value) => true;
    public static bool CheckObject(object value) => true;
}
`
        let library = CSharpCompilation.Create(
            "Issue6604EffectiveValue",
            []SyntaxTree{CSharpSyntaxTree.ParseText(librarySource, CSharpParseOptions(LanguageVersion.Latest))},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        using let image = MemoryStream()
        let emitted = library.Emit(image)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let references = CSharpProjectLoader
            .RuntimeReferences()
            .Append(MetadataReference.CreateFromImage(image.ToArray()))
            .ToList()
        let source = `#nullable enable
public sealed class ConversionTrap
{
    public static implicit operator int(ConversionTrap? value) => 1;
}
public sealed class Holder { public ConversionTrap? Item => null; }
public sealed class SourceBox
{
    public static implicit operator SourceBox(string value) => new();
}
public static class C
{
    private static Holder? HolderValue() => null;
    private static string? ExpandedValue() => null;
    private static string? CollectionValue() => null;
    private static string? GenericValue() => null;
    private static string[]? ArrayValue() => null;
    private static string[]? RequiredArrayValue() => null;
    private static void SourceSink(string value) { }
    private static void SourceBoxSink(SourceBox value) { }
#nullable disable
    public static void Run()
    {
        Api.Expanded("safe", ExpandedValue());
        var collection = new ParamsCollection { { "safe", CollectionValue() } };
        new GenericParams<string>().Add("safe", GenericValue());
        new NullableGenericParams<string>().Add("safe", GenericValue());
        Api.Expanded(ArrayValue());
        var directArrayCollection = new ParamsCollection { { ArrayValue() } };
        Api.Expanded(ExpandedValue()!);
        Api.NullableElements(ExpandedValue());
        Api.RequiredArray(RequiredArrayValue());
        Api.Converted("nil");
        Api.Converted("asserted operand"!);
        Api.SafeConversion("safe");
        Api.SafeConversion(ExpandedValue());
        Api.NullableInput(ExpandedValue());
        SourceBoxSink(ExpandedValue());
        SourceSink(ExpandedValue());
        var guarded = ExpandedValue();
        if (guarded != null) Api.Expanded("safe", guarded);
        if (guarded?.Length == 1 && Api.Check(guarded)) { }
        var nullCheck = ExpandedValue();
        if (nullCheck?.Length == null && Api.Check(nullCheck)) { }
        var changed = ExpandedValue();
        if (changed?.Length == 1 && ((changed = null) == null) && Api.Check(changed)) { }
        var victim = HolderValue();
        if (victim?.Item == 1 && Api.CheckObject(victim)) { }
    }
#nullable enable
    public static void HandlerTest(string? input)
    {
#nullable disable
        Api.Write(ExpandedValue(), $"hello");
        Api.Write(input, $"hello");
        Api.WriteBox("nil", $"hello");
        Api.WriteBox("asserted"!, $"hello");
        Api.WriteBox(ExpandedValue()!, $"hello");
        Api.WriteRequired("required"!, $"hello");
        Api.WriteSafe("safe", $"hello");
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)}, references)
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        let sites = context
            .Diagnostics
            .Where((diagnostic TranslationDiagnostic) -> diagnostic.DiagnosticId == "CS2GS-IMPORTED-NONNULL-BRIDGE")
            .ToList()
        Assert.Equal(
            []string{
                "ExpandedValue()",
                "CollectionValue()",
                "GenericValue()",
                "RequiredArrayValue()",
                "\"nil\"",
                "\"asserted operand\"!",
                "ExpandedValue()",
                "nullCheck",
                "changed",
                "victim",
                "ExpandedValue()",
                "input",
                "\"nil\"",
                "\"asserted\"!",
                "ExpandedValue()!",
                "\"required\"!"
            },
            sites.Select(
                (site TranslationDiagnostic) -> source.Substring(
                    site.Location!!.SourceSpan.Start,
                    site.Location!!.SourceSpan.Length
                )
            )
        )
        Assert.Equal(
            []string{
                Expected(source, "ExpandedValue());"),
                Expected(source, "CollectionValue() }"),
                Expected(source, "GenericValue());"),
                Expected(source, "RequiredArrayValue());"),
                Expected(source, "\"nil\""),
                Expected(source, "\"asserted operand\"!"),
                Expected(source, "ExpandedValue());\n        Api.NullableInput"),
                Expected(source, "nullCheck))"),
                Expected(source, "changed))"),
                Expected(source, "victim))"),
                Expected(source, "ExpandedValue(), $\"hello\""),
                Expected(source, "input, $\"hello\""),
                Expected(source, "\"nil\", $\"hello\""),
                Expected(source, "\"asserted\"!, $\"hello\""),
                Expected(source, "ExpandedValue()!, $\"hello\""),
                Expected(source, "\"required\"!, $\"hello\"")
            },
            sites.Select((site TranslationDiagnostic) -> Position(site))
        )
        Assert.Contains("parameter 'values'", sites[0].Message, StringComparison.Ordinal)
        Assert.Contains("parameter 'value'", sites[4].Message, StringComparison.Ordinal)
        Assert.Contains("SafeBox", sites[6].Message, StringComparison.Ordinal)
        Assert.Contains("parameter 'value'", sites[6].Message, StringComparison.Ordinal)
        Assert.Contains("Handler", sites[10].Message, StringComparison.Ordinal)
        Assert.Contains("parameter 'value'", sites[10].Message, StringComparison.Ordinal)
        Assert.Contains("Handler", sites[11].Message, StringComparison.Ordinal)
        Assert.Contains("BoxHandler", sites[12].Message, StringComparison.Ordinal)
        Assert.Contains("ExpandedValue()!!", printed)
        Assert.Contains("CollectionValue()!!", printed)
        Assert.Contains("GenericValue()!!", printed)
        Assert.Contains("Handler(5, 0, __handler0!!)", printed)
        Assert.Contains("Handler(5, 0, __handler2!!)", printed)
        Assert.Contains("BoxHandler(5, 0, __handler4!!)", printed)
        Assert.Contains("BoxHandler(5, 0, __handler6!!)", printed)
        Assert.Contains("BoxHandler(5, 0, __handler8!!)", printed)
        Assert.DoesNotContain("BoxHandler(5, 0, __handler10!!)", printed)
        Assert.Contains("WriteRequired", sites[15].Message, StringComparison.Ordinal)
        Assert.Contains("if guarded?.Length == 1 && Api.Check(guarded!!) {", printed)
        Assert.All(sites, (site TranslationDiagnostic) -> Assert.Equal(TranslationSeverity.Warning, site.Severity))
        let quietProject = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)}, references)
        let quietDocument = Assert.Single(quietProject.Documents)
        let quietContext = TranslationContext(
            quietProject.Compilation,
            quietDocument.SemanticModel,
            quietDocument.FilePath
        )
        {
            using let suppressed = quietContext.SuspendDiagnostics()
            let quietPrinted = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(quietDocument, quietContext)
            )
            Assert.Equal(Encoding.UTF8.GetBytes(printed), Encoding.UTF8.GetBytes(quietPrinted))
        }
    }

    @Fact
    func ObliviousConstructedTypeParameterSlot_PassesNullWithoutBridge() {
        let directory = Path.Combine(AppContext.BaseDirectory, "issue4612-oblivious-slot", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let librarySource = `namespace Imports
{
    public sealed class Store<T>
    {
        public bool WasNull;
        public void Add(T value) => WasNull = value is null;
    }
    public class Base<T> : System.Collections.IEnumerable
    {
        public void Add(T value) { }
        public System.Collections.IEnumerator GetEnumerator() => System.Array.Empty<object>().GetEnumerator();
    }
    public sealed class PairStore<TNode, TValue>
    {
        public void Add(TValue value) { }
    }
    public class Outer<TNode>
    {
        public sealed class Store<TValue>
        {
            public void Add(TNode value) { }
        }
    }
}
#nullable enable
namespace Imports
{
    public class NonNullBase<T> : System.Collections.IEnumerable where T : class
    {
        public bool WasNull;
        public void Add(T value) => WasNull = value is null;
        public System.Collections.IEnumerator GetEnumerator() => System.Array.Empty<object>().GetEnumerator();
    }
    public sealed class NonNullDerived<T> : NonNullBase<T> where T : class { }
    public sealed class Inner { public NonNullDerived<string> Items { get; } = new(); }
    public sealed class Outer : System.Collections.IEnumerable
    {
        public void Add(Inner value) { }
        public System.Collections.IEnumerator GetEnumerator() => System.Array.Empty<object>().GetEnumerator();
    }
    public static class Api
    {
        public static Store<string> Fixed { get; } = new Store<string>();
        public static void Accept(string value) { }
    }
}
`
            let libraryTree = CSharpSyntaxTree.ParseText(librarySource, CSharpParseOptions(LanguageVersion.Latest))
            let library = CSharpCompilation.Create(
                "Issue4612ObliviousStore",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let libraryPath = Path.Combine(directory, "Issue4612ObliviousStore.dll")
            {
                using let stream = File.Create(libraryPath)
                let emitted = library.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            let source = `#nullable enable
using System;
using System.Collections.Generic;
using Imports;
namespace Demo;
public sealed class Node { }
public sealed class Derived<U> : Base<Node> { }
public sealed class GenericDerived<U> : Base<U> { }
public sealed class GenericDerivedHolder
{
    public GenericDerived<string> Collection { get; } = new();
}
public sealed class AnnotatedDerivedHolder
{
    public NonNullDerived<string> Collection { get; } = new();
}
public static class P
{
    private static string? Get() => null;
    private static string? GetConditional() => null;
    private static string? GetDirect() => null;
    private static string? GetCollection() => null;
    private static string? GetTargetTyped() => null;
    private static string? GetNestedCollection() => null;
    private static string? GetAnnotatedNested() => "nested";
    private static string? GetConcrete() => null;
    private static string? GetComplex() => null;
    private static string? guarded;
    private static Node? GetNode() => null;
    private static string[]? GetArray() => null;
    private static List<string?>? GetList() => null;
    public static T? GetGeneric<T>() where T : class => null;
    public static void EnabledControls(NonNullDerived<string> store, string? value)
    {
        if (value != null) store.Add(value);
        store.Add("safe");
    }
#nullable disable
    public static void ForgivenControl(NonNullDerived<string> store) => store.Add(GetAnnotatedNested()!);
    public static bool Run()
    {
        var store = new Store<string>();
        store.Add(Get());
        return store.WasNull;
    }
    public static void FixedReceiver() => Api.Fixed.Add(Get());
    public static void ConditionalInheritedReceiver() => new GenericDerived<string>()?.Add(GetConditional());
    public static void DirectInheritedReceiver() => new GenericDerived<string>().Add(GetDirect());
    public static void InheritedCollectionInitializer()
    {
        var collection = new GenericDerived<string> { GetCollection() };
        GenericDerived<string> targetTyped = new() { GetTargetTyped() };
        var holder = new GenericDerivedHolder { Collection = { GetNestedCollection() } };
    }
    public static bool NestedAnnotatedSlot()
    {
        var holder = new AnnotatedDerivedHolder { Collection = { GetAnnotatedNested() } };
        return holder.Collection.WasNull;
    }
    public static void Complex() { var value = new Outer { { new Inner { Items = { GetComplex() } } } }; }
    public static void Concrete() => Api.Accept(GetConcrete());
    public static void Guarded() { if (guarded != null) Api.Accept(guarded); }
    public static void SourceDefinedReceiver()
    {
        var nodeStore = new Store<Node>();
        nodeStore.Add(GetNode());
        var arrayStore = new Store<string[]>();
        arrayStore.Add(GetArray());
        var listStore = new Store<List<string?>>();
        listStore.Add(GetList());
        var pairStore = new PairStore<Node, string>();
        pairStore.Add(Get());
        var nestedStore = new Outer<Node>.Store<string>();
        nestedStore.Add(GetNode());
        var inheritedStore = new Derived<string>();
        inheritedStore.Add(GetNode());
    }
    public static void Main() => Console.WriteLine(Run() + " " + NestedAnnotatedSlot());
}
public sealed class LocalDerived<T> : NonNullBase<T> where T : class
{
    public void AddUnqualified() => Add(P.GetGeneric<T>());
}`
            let references = CSharpProjectLoader
                .RuntimeReferences()
                .Append(MetadataReference.CreateFromFile(libraryPath))
                .ToList()
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("Probe.cs", source)},
                references,
                outputKind: OutputKind.ConsoleApplication
            )
            let importedStore = project.Compilation.GetTypeByMetadataName("Imports.Store`1")!!
            let add = importedStore.GetMembers("Add").OfType[IMethodSymbol]().Single()
            let slotType = Assert.IsAssignableFrom[ITypeParameterSymbol](add.Parameters[0].Type)
            Assert.Equal(NullableAnnotation.None, slotType.NullableAnnotation)
            let annotatedBase = project.Compilation.GetTypeByMetadataName("Imports.NonNullBase`1")!!
            let annotatedAdd = annotatedBase.GetMembers("Add").OfType[IMethodSymbol]().Single()
            Assert.Equal(NullableAnnotation.NotAnnotated, annotatedAdd.Parameters[0].Type.NullableAnnotation)
            let diagnostics = project.Compilation.GetDiagnostics()
            Assert.True(
                !diagnostics.Any((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error),
                string.Join(
                    Environment.NewLine,
                    diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id + ": " + diagnostic.GetMessage())
                )
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            Assert.Contains("store.Add(Get())", printed)
            Assert.Contains("Api.Fixed.Add(Get()!!)", printed)
            Assert.Contains("GetConditional()!!", printed)
            Assert.Contains("GetDirect()!!", printed)
            Assert.Contains("GetCollection()!!", printed)
            Assert.Contains("GetTargetTyped()!!", printed)
            Assert.Contains("GetNestedCollection()!!", printed)
            Assert.Contains("GetAnnotatedNested()!!", printed)
            Assert.Contains("GetComplex()!!", printed)
            Assert.Contains("Add(P.GetGeneric[T]()!!)", printed)
            let bridgeSites = context
                .Diagnostics
                .Where((diagnostic TranslationDiagnostic) -> diagnostic.DiagnosticId == "CS2GS-IMPORTED-NONNULL-BRIDGE")
                .ToList()
            Assert.Equal(4, bridgeSites.Count)
            Assert.Equal(Expected(source, "GetAnnotatedNested() }"), Position(bridgeSites[0]))
            Assert.Equal(Expected(source, "GetComplex() }"), Position(bridgeSites[1]))
            Assert.Equal(Expected(source, "GetConcrete());"), Position(bridgeSites[2]))
            Assert.Equal(Expected(source, "P.GetGeneric<T>()"), Position(bridgeSites[3]))
            Assert.All(
                bridgeSites,
                (site TranslationDiagnostic) -> Assert.Equal(TranslationSeverity.Warning, site.Severity)
            )
            Assert.All(bridgeSites, (site TranslationDiagnostic) -> Assert.Contains("parameter 'value'", site.Message))
            Assert.Contains("GetAnnotatedNested()", bridgeSites[0].Message)
            Assert.Contains("GetComplex()", bridgeSites[1].Message)
            Assert.Contains("GetConcrete()", bridgeSites[2].Message)
            Assert.Contains("P.GetGeneric<T>()", bridgeSites[3].Message)
            let quietContext = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            {
                using let suppressed = quietContext.SuspendDiagnostics()
                let quietPrinted = GSharpPrinter.Print(
                    CSharpToGSharpTranslator().TranslateDocument(document, quietContext)
                )
                Assert.Equal(Encoding.UTF8.GetBytes(printed), Encoding.UTF8.GetBytes(quietPrinted))
            }
            Assert.Contains("nodeStore.Add(GetNode()!!)", printed)
            Assert.Contains("arrayStore.Add(GetArray()!!)", printed)
            Assert.Contains("listStore.Add(GetList()!!)", printed)
            Assert.Contains("pairStore.Add(Get()!!)", printed)
            Assert.Contains("nestedStore.Add(GetNode()!!)", printed)
            Assert.Contains("inheritedStore.Add(GetNode()!!)", printed)
            let nativePath = Path.Combine(directory, "Native.dll")
            {
                using let stream = File.Create(nativePath)
                let emitted = project.Compilation.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            File.WriteAllText(
                Path.Combine(directory, "Native.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let expected = Encoding.UTF8.GetBytes("True False" + Environment.NewLine)
            Assert.Equal(expected, RunOutputBytes(nativePath))
            let translatedSource = Path.Combine(directory, "Translated.gs")
            let translatedPath = Path.Combine(directory, "Translated.dll")
            File.WriteAllText(translatedSource, printed)
            File.WriteAllText(
                Path.Combine(directory, "Translated.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let compiler = GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)
            Assert.NotNull(compiler)
            let compiled = GscInvoker(compiler!!).Compile(
                []string{translatedSource},
                translatedPath,
                TargetKind.Exe,
                []string{libraryPath}
            )
            Assert.True(compiled.ExitCode == 0, compiled.Output)
            Assert.Equal(expected, RunOutputBytes(translatedPath))
            let withoutBridge = EmittedOracle.Evaluate(
                []string{printed.Replace("GetAnnotatedNested()!!", "GetAnnotatedNested()", StringComparison.Ordinal)},
                EmittedOracleOptions{References: []string{libraryPath}}
            )
            Assert.NotEqual(0, withoutBridge.ExitCode)
            Assert.Contains(
                withoutBridge.Diagnostics,
                (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == "GS0155"
            )
            let libraryRoot = Path.Combine(directory, "library")
            Directory.CreateDirectory(libraryRoot)
            GsharpTestProjectRunner.WriteIsolationBoundary(libraryRoot)
            File.WriteAllText(
                Path.Combine(libraryRoot, "Issue4612ObliviousStore.csproj"),
                `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>`
            )
            File.WriteAllText(Path.Combine(libraryRoot, "Library.cs"), librarySource)
            AssertProcess(ProcessRunner.Run("dotnet", []string{"build", "--configuration", "Release"}, libraryRoot))
            let sourceRoot = Path.Combine(directory, "source")
            Directory.CreateDirectory(sourceRoot)
            GsharpTestProjectRunner.WriteIsolationBoundary(sourceRoot)
            File.WriteAllText(
                Path.Combine(sourceRoot, "Probe.csproj"),
                `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><Reference Include="Issue4612ObliviousStore"><HintPath>../library/bin/Release/net10.0/Issue4612ObliviousStore.dll</HintPath></Reference></ItemGroup></Project>`
            )
            File.WriteAllText(Path.Combine(sourceRoot, "Probe.cs"), source)
            AssertProcess(ProcessRunner.Run("dotnet", []string{"build", "--configuration", "Release"}, sourceRoot))
            AssertProcess(ProcessRunner.Run("git", []string{"init", "--quiet"}, sourceRoot))
            using let global = JsonDocument.Parse(
                File.ReadAllText(Path.Combine(IlVerifyRunner().RepoRoot, "global.json"))
            )
            let sdk = global.RootElement.GetProperty("msbuild-sdks").GetProperty("Gsharp.NET.Sdk").GetString()
            let artifacts = Path.Combine(directory, "artifacts")
            let migration = ProcessRunner.Run(
                "dotnet",
                []string{
                    typeof(Cs2Gs.Cli.Program).Assembly.Location,
                    "migrate",
                    "--corpus",
                    sourceRoot,
                    "--out",
                    Path.Combine(directory, "migrated"),
                    "--artifacts",
                    artifacts,
                    "--sdk-version",
                    sdk!!,
                    "--sdk-pin",
                    "global-json",
                    "--translate-only",
                    "--gsc",
                    compiler!!
                },
                sourceRoot
            )
            AssertProcess(migration)
            let id = CSharpToGSharpTranslator.ImportedNonNullBridgeDiagnosticId
            Assert.True(Regex.Matches(migration.Output, Regex.Escape(id + " (non-fatal)")).Count == 4, migration.Output)
            let logs = Directory.GetFiles(artifacts, "translate.log", SearchOption.AllDirectories)
            let log = File.ReadAllText(Assert.Single(logs))
            Assert.Equal(4, Regex.Matches(log, Regex.Escape(id + " (non-fatal)")).Count)
            for site in bridgeSites {
                let position = Position(site).Replace(":", ",", StringComparison.Ordinal)
                Assert.Contains("Probe.cs($position)", log)
            }
            Assert.Contains("parameter 'value'", log)
        } finally {
            DeleteDirectory(directory)
        }
    }

    @Fact
    func InferredMethodTypeParameter_Append_IsReported() {
        let (printed, sites) = Translate(`using System.Linq;

public static class C
{
    public static int Appended(string[] items) =>
        items.Append(Branch("x")).Where(s => s != null).Count();
` + MaybeNullHelper + "\n}")
        Assert.Contains(".Append(Branch(\"x\")!!)", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(TranslationSeverity.Warning, site.Severity)
        Assert.Equal("6:22", Position(site))
        Assert.StartsWith("kind=inferred-method-type-parameter | target=", site.Message, StringComparison.Ordinal)
        Assert.Contains("| result-depends-on-slot=yes | value=Branch(\"x\")", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ConstructedGenericMember_ListAdd_IsReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;

public static class C
{
    public static int Added()
    {
        var list = new List<string>();
        list.Add(Branch("x"));
        return list.Count;
    }
` + MaybeNullHelper + "\n}")
        Assert.Contains(".Add(Branch(\"x\")!!)", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal("8:18", Position(site))
        Assert.StartsWith(
            "kind=constructed-generic-member | target=List<string>.Add(string)",
            site.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("| result-depends-on-slot=no |", site.Message, StringComparison.Ordinal)
    }

    /// Issue #6702: a `!!` that cs2gs inserts where the C# has no `!` is also reported, once, at
    /// the value; the emitted code is unchanged.
    @Fact
    func InsertedNullAssertion_IsReportedAtTheValue() {
        let (printed, sites) = Translate(`using System.Collections.Generic;

public static class C
{
    public static int Added()
    {
        var list = new List<string>();
        list.Add(Branch("x"));
        return list.Count;
    }
` + MaybeNullHelper + "\n}", diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains(".Add(Branch(\"x\")!!)", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal("8:18", Position(site))
        Assert.Equal(TranslationSeverity.Warning, site.Severity)
    }

    /// Issue #6884: a lambda result decides a generic method's type argument, and the generic
    /// result initializes a local that is passed to a widened (nullable) parameter AND dereferenced.
    /// The parameter evidence does not cover the dereference, so the `!!` stays and the translation
    /// binds; without it the local is `T?` and `mapped.IsNullable` reports GS0158.
    @Fact
    func Issue6884_LambdaResultFeedingDereferencedLocal_KeepsAssertion() {
        let (printed, _) = Translate(`using System;

public class GT { public bool IsNullable; }

public class C
{
    public GT Map(Type type) => type == null ? null : new GT();

    internal T W<T>(Func<T> map) => map();

    private static GT WithNullable(GT reference, bool isNullable) => reference == null ? null : new GT { IsNullable = isNullable };

    public GT F(Type type)
    {
        GT mapped = this.W(() => this.Map(type));
        if (!mapped.IsNullable)
        {
            return mapped;
        }
        return WithNullable(mapped, false);
    }
}`)
        Assert.Contains("this.W(() -> this.Map(type)!!)", printed, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(printed)
    }

    /// Issue #6702: a later assignment to a local declared without an initializer is not an
    /// initializer, so the inferred-local check must not read the absent initializer. The
    /// declared `string` local keeps its asserted store, which is reported.
    @Fact
    func InsertedNullAssertion_AssignmentToUninitializedLocal_Translates() {
        let (printed, sites) = Translate(`public static class C
{
    public static bool Run(string? value)
    {
        string copy;
        copy = value;
        return Consume(copy);
    }

    private static bool Consume(string? value) => value == null;
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains("copy = value!!", printed, StringComparison.Ordinal)
        Assert.Equal("6:16", Position(Assert.Single(sites)))
    }

    /// Issue #6702: C# flow proves a `[NotNullWhen(true)]`-guarded value non-null, so a `!!` that
    /// bridges it is not reported; a value with no proof still is.
    @Fact
    func InsertedNullAssertion_FlowProvenGuard_IsNotReported() {
        let (_, sites) = Translate(`using System.Diagnostics.CodeAnalysis;

public static class C
{
    private static bool Present([NotNullWhen(true)] string? value) => value is not null;

    private static int Length(string value) => value.Length;

    public static int Direct(string? value)
    {
        if (value is null)
            return 0;
        return Length(value);
    }

    public static int Attributed(string? value)
    {
        if (!Present(value))
            return 0;
        return Length(value);
    }

    public static int Unproven(string? value) => Length(value);
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Equal("23:57", Position(Assert.Single(sites)))
    }

    /// Issue #6702: the input of a nullable-result user-defined conversion is classified by its own
    /// flow state, not by the conversion result. A `Box?` slot needs no result assertion, so the
    /// flow-proven input is not reported; a `Box` slot reports only the result assertion.
    @Fact
    func InsertedNullAssertion_GuardedConversionInput_ReportsOnlyTheResult() {
        let (printed, sites) = Translate(`using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

public sealed class Box
{
    public static implicit operator Box?(string value) => null;
}

public static class C
{
    private static bool Present([NotNullWhen(true)] string? value) => value is not null;

    public static int Run(List<Box?> accepting, List<Box> list, string? value)
    {
        if (!Present(value))
            return 0;
        accepting.Add(value);
        list.Add(value);
        return list.Count;
    }
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains("accepting.Add(value!!)", printed, StringComparison.Ordinal)
        Assert.Contains("list.Add(Box?(value!!)!!)", printed, StringComparison.Ordinal)
        Assert.Equal("18:18", Position(Assert.Single(sites)))
    }

    /// Issue #6702: a `[return: NotNull]` postcondition proves a `Box?` conversion result non-null,
    /// so the `!!` on that result is not reported.
    @Fact
    func InsertedNullAssertion_NotNullReturnConversion_IsNotReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

public sealed class Box
{
    [return: NotNull]
    public static implicit operator Box?(string value) => new Box();
}

public static class C
{
    public static int Run(List<Box> list, string value)
    {
        list.Add(value);
        return list.Count;
    }
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains("list.Add(Box?(value)!!)", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    /// Issue #6702: with a `string?` operand the `!!` still asserts the conversion result, which
    /// `[return: NotNull]` proves non-null, at a field store and at a generic store alike.
    @Fact
    func InsertedNullAssertion_NotNullReturnConversionOfNullableOperand_IsNotReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

public sealed class Box
{
    [return: NotNull]
    public static implicit operator Box?(string? value) => new Box();
}

public sealed class Holder
{
    public Box F = new Box();
}

public static class C
{
    public static int Run(Holder h, List<Box> list, string? value)
    {
        h.F = value;
        list.Add(value);
        return list.Count;
    }
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains("list.Add(Box?(value)!!)", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    /// Issue #6702: a tuple leaf is classified by its own nullability, so the `Item1` of a
    /// `(string?, int)` stored into a `(string, int)` slot is reported.
    @Fact
    func InsertedNullAssertion_NullableTupleLeaf_IsReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;

public static class C
{
    public static int Run(List<(string, int)> list, (string?, int) pair)
    {
        list.Add(pair);
        return list.Count;
    }
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.Contains("(tupleValue.Item1!!, tupleValue.Item2)", printed, StringComparison.Ordinal)
        Assert.Equal("7:18", Position(Assert.Single(sites)))
    }

    /// Issue #6702: an oblivious tuple element carries no null evidence: it is neither asserted
    /// nor reported.
    @Fact
    func InsertedNullAssertion_ObliviousTupleLeaf_IsNotReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;

public static class C
{
#nullable disable
    public static (string, int) Get() => ("x", 1);
#nullable enable
    public static int Run(List<(string, int)> list)
    {
        list.Add(Get());
        return list.Count;
    }
}`, nullableContext: NullableContextOptions.Enable, diagnosticId: CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId)
        Assert.DoesNotContain("Item1!!", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    @Fact
    func DelegateInvoke_IsReported() {
        let (printed, sites) = Translate(`using System;

public static class C
{
    public static void Called(Action<string> callback) => callback(Branch("x"));
` + MaybeNullHelper + "\n}")
        Assert.Contains("callback(Branch(\"x\")!!)", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.StartsWith(
            "kind=delegate-invoke | target=Action<string>.Invoke(string)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ExplicitTypeArgument_IsReportedWithItsOwnKind() {
        let (printed, sites) = Translate(`public static class C
{
    public static T Identity<T>(T value) => value;

    public static string Explicit() => Identity<string>(Branch("x"));
` + MaybeNullHelper + "\n}")
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.StartsWith("kind=explicit-type-argument | target=", site.Message, StringComparison.Ordinal)
        Assert.Contains("| result-depends-on-slot=yes |", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ConcreteImportedParameter_KeepsItsBridge_AndIsNotReported() {
        let (printed, sites) = Translate(`public static class C
{
    public static System.Uri Concrete() => new System.Uri(Branch("x"));
` + MaybeNullHelper + "\n}")
        Assert.Contains("Uri(Branch(\"x\")!!)", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    @Fact
    func IndexerAssignment_IntoTypeParameterSlot_IsReported() {
        let (printed, sites) = Translate(`using System.Collections.Generic;

public static class C
{
    public static int Stored()
    {
        var map = new Dictionary<string, string>();
        map["k"] = Branch("x");
        return map.Count;
    }
` + MaybeNullHelper + "\n}")
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.StartsWith(
            "kind=constructed-generic-member | target=Dictionary<string, string>.this[string]",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func CollectionExpressionElement_IntoAGenericCollection_IsReported() {
        let (printed, sites) = Translate(`#nullable enable
using System.Collections;
using System.Collections.Generic;

public class Bag<T> : IEnumerable<T>
{
    public void Add(T item) { }
    public IEnumerator<T> GetEnumerator() => throw new System.NotImplementedException();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}

public static class C
{
    public static Bag<string> Make(string? x)
    {
        Bag<string> b = [x];
        return b;
    }
}`)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.StartsWith(
            "kind=collection-expression-element | target=Bag<string> | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ArrayInitializerElement_FilteredByOfType_IsReported() {
        // The #4628 shape: C# stores the null in the array and OfType drops it.
        let (printed, sites) = Translate(`using System.Linq;

public static class C
{
    public static int Kept() => new[] { Branch("x"), Branch("yy") }.OfType<string>().Count();
` + MaybeNullHelper + "\n}")
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        Assert.Equal(2, sites.Count)
        Assert.All(
            sites,
            (site TranslationDiagnostic) -> Assert.StartsWith(
                "kind=array-element | target=string[] | slot-type=string",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.Equal("5:41", Position(sites[0]))
    }

    /// The #4681 shape (Gsharp.Runtime.Channels): C# writes `value!` on an
    /// unconstrained `T` that may hold null. C# erases the operator; the
    /// migrated `value!!` throws for a channel of a nullable reference type.
    @Fact
    func ForgivenUnconstrainedTypeParameterValue_IsReported() {
        let (printed, sites) = Translate(`#nullable enable
using System.Threading.Tasks;

public sealed class Chan<T>
{
    private T? value;

    public ValueTask<T> ReceiveValueAsync() => new ValueTask<T>(this.value!);
}`)
        Assert.Contains("value!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal("8:65", Position(site))
        Assert.StartsWith("kind=forgiven-type-parameter-value | target=", site.Message, StringComparison.Ordinal)
        Assert.Contains("| slot-type=T", site.Message, StringComparison.Ordinal)
        Assert.Contains("| result-depends-on-slot=yes |", site.Message, StringComparison.Ordinal)
        Assert.EndsWith("| value=this.value!", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ConstructorTupleSlot_ResultDependsOnContainingType() {
        let source = `#nullable enable
public class Box<T>
{
    public Box((T, string) pair) { }
}
public static class C
{
    public static Box<string> Create(string? maybe) => new Box<string>((maybe!, ""));
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "maybe!"), Position(site))
        Assert.StartsWith("kind=forgiven,type-parameter-tuple-element | ", site.Message, StringComparison.Ordinal)
        Assert.Contains(
            "| slot-type=string (NotAnnotated) | result-depends-on-slot=yes |",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ChainedElementAssignments_ReportRetainedBridgeAgainstImmediateGenericStore() {
        let source = `using System.Collections.Generic;
public static class C
{
    public static void Stores(string[] array, List<string> list, Dictionary<int, string> dictionary)
    {
        array[0] = list[0] = dictionary[0] = Maybe();
    }
#nullable enable
    private static string? Maybe() => null;
}`
        let (printed, sites) = Translate(source)
        Assert.Equal(1, printed.Split("!!", StringSplitOptions.None).Length - 1)
        Assert.Contains("dictionary[0] = Maybe()!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Maybe();"), Position(site))
        Assert.StartsWith(
            "kind=constructed-generic-member | target=Dictionary<int, string>.this[int]",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func DelegateResult_SelectLambdaResult_IsReported() {
        let source = `using System.Linq;

public static class C
{
    public static string[] Mapped(string[] items) => items.Select(item => Branch(item)).ToArray();
` + MaybeNullHelper + "\n}"
        let (printed, sites) = Translate(source)
        Assert.Contains("Branch(item)!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Branch(item)"), Position(site))
        Assert.StartsWith(
            "kind=delegate-result | target=Func<string, string>.Invoke(string) | slot-type=string (None) | result-depends-on-slot=no",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func DelegateResult_BlockLambdaReturn_IsReported() {
        let source = `using System;

public static class C
{
    public static Func<string> Make() => () => { return Branch("x"); };
` + MaybeNullHelper + "\n}"
        let (printed, sites) = Translate(source)
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Branch(\"x\")"), Position(site))
        Assert.StartsWith(
            "kind=delegate-result | target=lambda expression | slot-type=string (None)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BlockLambdaTupleLeaf_UsesTheDeclaredDelegateContract(isAsync bool) {
        let returnType = if isAsync { "System.Threading.Tasks.Task<((T, int), string)>" } else { "((T, int), string)" }
        let asyncModifier = if isAsync { "async " } else { string.Empty }
        let awaited = if isAsync { "await System.Threading.Tasks.Task.Yield();" } else { string.Empty }
        let source = (`#nullable enable
public delegate ` + "$returnType" + ` Factory<T>();
public static class C
{
    public static Factory<string> Make(string? maybe) => ` + "$asyncModifier" + `() =>
    {
        ` + "$awaited" + `
        return ((maybe!, 1), "tail");
    };
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "maybe!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,type-parameter-tuple-element | target=lambda expression | slot-type=string (NotAnnotated)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func UnresolvedTarget_IsReportedAsUnknownTarget() {
        let source = `#nullable enable
public static class C
{
    public static int Length(string? x)
    {
        var tfm = string.IsNullOrEmpty(x) ? "d" : x;
        return tfm.Length;
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("else { x!! }", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "x;"), Position(site))
        Assert.Equal("kind=unknown-target | target=? | slot-type=? | result-depends-on-slot=no | value=x", site.Message)
    }

    @Fact
    func ForgivenValue_IntoAGenericMember_IsReportedWithTheForgivenPrefix() {
        let source = `#nullable enable
using System.Collections.Generic;

public sealed class HintBar
{
    private readonly List<(string Key, string Action)> hints = new();

    public HintBar Add(string key, string? action)
    {
        if (!string.IsNullOrWhiteSpace(action))
        {
            hints.Add((key, action!));
        }

        return this;
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("hints.Add((key, action!!))", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "action!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,constructed-generic-member | target=List<(string Key, string Action)>.Add((string Key, string Action)) parameter 'item'",
            site.Message,
            StringComparison.Ordinal
        )
        Assert.EndsWith("| value=action!", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ForgivenValue_IntoADelegateResult_IsReportedWithTheForgivenPrefix() {
        let source = `using System.Linq;

public static class C
{
    public static string[] Kept() => Items().Select(x => x!).ToArray();

#nullable enable
    private static string?[] Items() => new string?[] { "a" };
#nullable restore
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("-> x!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "x!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,delegate-result | target=Func<string, string>.Invoke(string) | slot-type=string (None)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func InferredParamsElement_FromAnObliviousImport_IsReported() {
        let library = CSharpCompilation.Create(
            "ObliviousLibrary",
            []SyntaxTree{
                CSharpSyntaxTree.ParseText("public static class Lib { public static string Make(string v) => v; }")
            },
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        let source = `using System.Collections.Generic;

public static class C
{
    public static List<T> Of<T>(params T[] items) => new List<T>(items);

    public static List<string> Built() => Of(Lib.Make("x"), "y");
}`
        let (printed, sites) = Translate(
            source,
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromImage(image.ToArray())).ToList()
        )
        Assert.Contains("Of(Lib.Make(\"x\")!!, \"y\")", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Lib.Make"), Position(site))
        Assert.StartsWith(
            "kind=inferred-method-type-parameter,params-element | target=C.Of<string>(params string[]) parameter 'items' | slot-type=string (None) | result-depends-on-slot=yes",
            site.Message,
            StringComparison.Ordinal
        )
    }

    /// An explicit-type-argument params bridge appears in the corpus only through
    /// cross-project promotion state (GNodeSamples' `List<GExpression>(...)`
    /// over Cs2Gs.CodeModel), which no self-contained translation reproduces.
    /// The classifier itself is pinned here on both params variants.
    @Fact
    func ParamsElement_ClassifiesExpandedElementsOnly() {
        const source = `using System;
using System.Collections.Generic;

public static class C
{
    public static List<T> Of<T>(params T[] items) => new List<T>(items);

    public static int Span<T>(params ReadOnlySpan<T> items) => items.Length;

    public static List<string> Explicit(string s) => Of<string>(s, "y");

    public static List<string> Inferred(string s) => Of(s, "y");

    public static int Collection(string s) => Span(s, "y");

    public static List<string> Direct(string[] s) => Of(s);
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Probe.cs", source)})
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let arguments = document
            .GetRoot()
            .DescendantNodes()
            .OfType[ArgumentSyntax]()
            .Where((argument ArgumentSyntax) -> argument.Expression.ToString() == "s")
            .ToList()
        Assert.Equal(4, arguments.Count)
        let kinds = List[string]()
        for argument in arguments {
            // An expanded params argument has no argument operation of its
            // own; its slot is the invoked method's params parameter.
            let expanded = !(document.SemanticModel.GetOperation(argument) is IArgumentOperation)
            let invocation InvocationExpressionSyntax? = cast[InvocationExpressionSyntax](argument.Parent!!.Parent)
            let method IMethodSymbol? = cast[IMethodSymbol](document.SemanticModel.GetSymbolInfo(invocation!!).Symbol)
            let kind string? = CSharpToGSharpTranslator.ClassifyParameterSlotForTests(
                method!!.Parameters[0],
                argument.Expression,
                expanded,
                out var slotType,
                out var resultDependsOnSlot
            )
            kinds.Add(
                (kind ?? "not-reported") + " " + slotType.ToDisplayString() + " " + resultDependsOnSlot.ToString()
            )
        }
        Assert.Equal(
            []string{
                "explicit-type-argument,params-element string True",
                "inferred-method-type-parameter,params-element string True",
                "inferred-method-type-parameter,params-element string False",
                "not-reported string[] False"
            },
            kinds
        )
    }

    @Theory
    @InlineData("((T, int), string)[]")
    @InlineData("System.Collections.Generic.List<((T, int), string)>")
    func ExpandedParamsTupleLeaf_RetainsDeclaredTypeParameterAndResultDependency(carrierType string) {
        let source = (`#nullable enable
public static class C
{
    public static T Pick<T>(params ` + "$carrierType" + ` values) => values[0].Item1.Item1;
    public static string Result(string? maybe) => Pick<string>(((maybe!, 1), "tail"));
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "maybe!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,explicit-type-argument,params-element | target=C.Pick<string>(params ",
            site.Message,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "| slot-type=string (NotAnnotated) | result-depends-on-slot=yes | value=maybe!",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func AsyncLambdaResult_ReportsTheValueInsideTheTask() {
        let source = `using System;
using System.Threading.Tasks;

public static class C
{
    public static Func<Task<string>> Make() => async () => { await Task.Yield(); return Branch("x"); };
` + MaybeNullHelper + "\n}"
        let (printed, sites) = Translate(source)
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Branch(\"x\")"), Position(site))
        Assert.StartsWith(
            "kind=delegate-result | target=lambda expression | slot-type=string (None)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func CollectionExpressionElement_UsesTheResolvedElementType() {
        let source = `#nullable enable
using System.Collections;
using System.Collections.Generic;

public class Bag<T> : IEnumerable<string>
{
    public void Add(string item) { }
    public IEnumerator<string> GetEnumerator() => throw new System.NotImplementedException();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}

public static class C
{
    public static Bag<int> Make(string? x)
    {
        Bag<int> b = [x];
        return b;
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "x];"), Position(site))
        Assert.StartsWith(
            "kind=collection-expression-element | target=Bag<int> | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ResultDependsOnSlot_IsComputedForDelegateAndTypeOwners() {
        let source = `public delegate T Echo<T>(T value);

public sealed class Box<T>
{
    public T Store(T value) => value;
}

public static class C
{
    public static string Both(Echo<string> echo, Box<string> box) => echo(Branch("x")) + box.Store(Branch("y"));
` + MaybeNullHelper + "\n}"
        let (_, sites) = Translate(source)
        Assert.Equal(
            []string{
                "kind=delegate-invoke | target=Echo<string>.Invoke(string) parameter 'value' | slot-type=string (None) | result-depends-on-slot=yes",
                "kind=constructed-generic-member | target=Box<string>.Store(string) parameter 'value' | slot-type=string (None) | result-depends-on-slot=yes"
            },
            sites.Select(
                (site TranslationDiagnostic) -> site.Message!!.Substring(
                    0,
                    site.Message!!.IndexOf(" | value=", StringComparison.Ordinal)
                )
            )
        )
    }

    @Fact
    func ResultDependsOnSlot_SeesTheContainingTypesTypeParameter() {
        let source = `public sealed class Box<T>
{
    public sealed class Result { }

    public Result Store(T value) => new Result();
}

public static class C
{
    public static object Stored(Box<string> box) => box.Store(Branch("x"));
` + MaybeNullHelper + "\n}"
        let (_, sites) = Translate(source)
        let site = Assert.Single(sites)
        Assert.StartsWith(
            "kind=constructed-generic-member | target=Box<string>.Store(string) parameter 'value' | slot-type=string (None) | result-depends-on-slot=yes",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func BareArrayInitializerElement_IsReportedAsAnArrayElement() {
        let source = `using System.Linq;

public static class C
{
    public static int Kept()
    {
        string[] items = { Branch("x"), Branch("yy") };
        return items.OfType<string>().Count();
    }
` + MaybeNullHelper + "\n}"
        let (printed, sites) = Translate(source)
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        Assert.Equal(2, sites.Count)
        Assert.All(
            sites,
            (site TranslationDiagnostic) -> Assert.StartsWith(
                "kind=array-element | target=string[] | slot-type=string",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.Equal(Expected(source, "Branch(\"x\")"), Position(sites[0]))
    }

    @Fact
    func ForgivenValue_InsideATupleArgument_SeesTheExplicitTypeArgument() {
        let source = `#nullable enable
public static class C
{
    public static T Identity<T>(T value) => value;

    public static (string, string) Pair(string key, string? action) =>
        Identity<(string, string)>((key, action!));
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("action!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "action!"), Position(site))
        Assert.StartsWith("kind=forgiven,explicit-type-argument | target=", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ValueNestedInAConditional_IntoExpandedParams_IsAParamsElement() {
        // Not the direct argument, so the fail-safe treats it as an expanded
        // element instead of classifying it against the whole `T[]`.
        let source = `#nullable enable
using System.Collections.Generic;

public static class C
{
    public static List<T> Of<T>(params T[] items) => new List<T>(items);

    public static List<string> Pick(bool flag, string? action) => Of(flag ? action! : "z", "y");
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("action!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "action!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,inferred-method-type-parameter,params-element | target=C.Of<string>(params string[]) parameter 'items' | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ForgivenConcreteValue_IntoElementStores_IsReported() {
        let source = `#nullable enable
using System.Collections.Generic;

public static class C
{
    public static string[] Created(string? a) => new[] { a! };

    public static void Written(string[] items, string? b) { items[0] = b!; }

    public static List<string> Collected(string? c) => [c!];
}`
        let (printed, sites) = Translate(source)
        Assert.Equal(
            []string{
                Expected(source, "a!") + " kind=forgiven,array-element | target=string[] | slot-type=string",
                Expected(source, "b!") + " kind=forgiven,array-element | target=string[] | slot-type=string",
                Expected(source, "c!") +
                    " kind=forgiven,collection-expression-element | target=List<string> | slot-type=string"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
        Assert.Contains("a!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func ForgivenValue_ThroughSwitchArmsAndCasts_ResolvesItsElementStore() {
        let source = `#nullable enable
public static class C
{
    public static object[] Made(bool flag, string? x) => new object[] { (object)(flag switch { true => x!, false => "ok" }) };
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "x!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,array-element | target=object[] | slot-type=object",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ForgivenCollectionElement_UsesTheBoundElementType() {
        let source = `#nullable enable
using System.Collections;
using System.Collections.Generic;

public class Bag<T> : IEnumerable<string>
{
    public void Add(string item) { }
    public IEnumerator<string> GetEnumerator() => throw new System.NotImplementedException();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}

public static class C
{
    public static Bag<int> Make(string? x) => [x!];
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "x!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,collection-expression-element | target=Bag<int> | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func DirectParamsArray_InsideAConditional_IsNotAnElement() {
        let source = `#nullable enable
public static class C
{
    public static int Count<T>(params T[] items) => items.Length;

    public static int Counted(bool flag, string[]? items, string[] other) => Count(flag ? items! : other);
}`
        let (_, sites) = Translate(source)
        Assert.DoesNotContain(
            sites,
            (site TranslationDiagnostic) -> site.Message!!.Contains("params-element", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData("T[]", "string[]")
    @InlineData("System.Collections.Generic.List<T>", "System.Collections.Generic.List<string>")
    func DirectParamsIndexerCarriers_AreNotReportedAsExpandedElements(parameterType string, carrierType string) {
        let source = (`#nullable enable
public class Bag<T>
{
    public int this[params ` + "$parameterType" + ` items] => 0;
}

public static class C
{
    public static int Direct(Bag<string> bag, ` + "$carrierType" + `? items) => bag[items!];
    public static int Conditional(Bag<string> bag, bool flag, ` + "$carrierType" + `? items, ` + "$carrierType" + ` other) =>
        bag[flag ? items! : other];
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("bag[items!!]", printed, StringComparison.Ordinal)
        Assert.Equal(2, printed.Split("items!!", StringSplitOptions.None).Length - 1)
        Assert.Empty(sites)
    }

    @Fact
    func RankThreeArrayInitializerElements_AreArrayElements() {
        let source = `#nullable enable
public static class C
{
    public static string[,,] Cube(string? x, string? y) => new string[,,] { { { Branch2(x), y! } } };

    private static string? Branch2(string? value) => value;
}`
        let (printed, sites) = Translate(source)
        Assert.Equal(
            []string{
                Expected(source, "Branch2(x)") + " kind=array-element | target=string[*,*,*]",
                Expected(source, "y!") + " kind=forgiven,array-element | target=string[*,*,*]"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" | slot-type", StringComparison.Ordinal))
            )
        )
        Assert.Contains("y!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func TypeParameterLocalAndReturn_AreReported() {
        let source = `#nullable enable
public static class C
{
    public static T Pick<T>(T? maybe)
        where T : class
    {
        T copy = maybe;
        return maybe;
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Equal(
            []string{
                Expected(source, "maybe;") + " kind=type-parameter-local | target=copy | slot-type=T",
                Expected(source, "maybe;\n    }") + " kind=type-parameter-return | target=C.Pick<T>(T?) | slot-type=T"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func ExpandedConcreteParamsElement_IsReported_AndADirectArrayIsNot() {
        let source = `public static class C
{
    public static string Joined(string[] parts) => System.IO.Path.Combine(Branch("x"), "a", "b", "c", "d") + System.IO.Path.Combine(parts);
` + MaybeNullHelper + "\n}"
        let (printed, sites) = Translate(source)
        Assert.Contains("Branch(\"x\")!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "Branch(\"x\")"), Position(site))
        // .NET binds the params overload (an array or a ReadOnlySpan<string>,
        // depending on the runtime); either way the element slot is `string`.
        Assert.StartsWith("kind=params-element | target=Path.Combine(params ", site.Message, StringComparison.Ordinal)
        Assert.Contains("| slot-type=string (", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func ForgivenCollectionInitializerArguments_ResolveTheirAddParameters() {
        let source = `#nullable enable
using System.Collections;
using System.Collections.Generic;

public class Rows<T> : IEnumerable
{
    public void Add(int key, T value, bool enabled) { }
    public IEnumerator GetEnumerator() => throw new System.NotImplementedException();
}

public static class C
{
    public static List<string> List(string? a) => new List<string> { a! };
    public static Dictionary<string, string> Map(string? b, string? c) =>
        new Dictionary<string, string> { { b!, c! } };
    public static Rows<string> Row(bool flag, string? d) =>
        new Rows<string> { { 1, flag ? d! : "ok", true } };
}`
        let (printed, sites) = Translate(source)
        Assert.Equal(
            []string{
                Expected(source, "a!") +
                    " kind=forgiven,constructed-generic-member | target=List<string>.Add(string) parameter 'item'",
                Expected(source, "b!") +
                    " kind=forgiven,constructed-generic-member | target=Dictionary<string, string>.Add(string, string) parameter 'key'",
                Expected(source, "c!") +
                    " kind=forgiven,constructed-generic-member | target=Dictionary<string, string>.Add(string, string) parameter 'value'",
                Expected(source, "d!") +
                    " kind=forgiven,constructed-generic-member | target=Rows<string>.Add(int, string, bool) parameter 'value'"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" | slot-type", StringComparison.Ordinal))
            )
        )
        for value in[]string{"a", "b", "c", "d"} {
            Assert.Contains(value + "!!", printed, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("IEnumerable<string>", "", "")
    @InlineData("IEnumerator<string>", "", "")
    @InlineData("IAsyncEnumerable<string>", "async ", "await System.Threading.Tasks.Task.Yield();")
    @InlineData("IAsyncEnumerator<string>", "async ", "await System.Threading.Tasks.Task.Yield();")
    func ForgivenIteratorElementBridges_AreReported(returnType string, modifier string, awaitStatement string) {
        let source = (`#nullable enable
using System.Collections.Generic;

public static class C
{
    public static ` + "$modifier" + "$returnType" + ` Read(string? forgiven)
    {
        ` + "$awaitStatement" + `
        yield return forgiven!;
    }
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("yield forgiven!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "forgiven!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,iterator-element | target=C.Read(string?) | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Theory
    @InlineData("IEnumerable<(string, bool)>", "", "")
    @InlineData("IEnumerator<(string, bool)>", "", "")
    @InlineData("IAsyncEnumerable<(string, bool)>", "async ", "await System.Threading.Tasks.Task.Yield();")
    @InlineData("IAsyncEnumerator<(string, bool)>", "async ", "await System.Threading.Tasks.Task.Yield();")
    func TupleIteratorElementBridges_ReportTheBridgedElementType(
        returnType string,
        modifier string,
        awaitStatement string
    ) {
        let source = (`#nullable enable
using System.Collections.Generic;

public static class C
{
    public static ` + "$modifier" + "$returnType" + ` Read(string? line)
    {
        ` + "$awaitStatement" + `
        yield return (line, true);
    }
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("yield (line!!, true)", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "line, true"), Position(site))
        Assert.StartsWith(
            "kind=iterator-element | target=C.Read(string?) | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ForgivenCollectionInitializerParams_OnlyExpandedValuesAreElements() {
        let source = `#nullable enable
using System.Collections;

public class Bag<T> : IEnumerable
{
    public void Add(int key, params T[] values) { }
    public IEnumerator GetEnumerator() => throw new System.NotImplementedException();
}

public static class C
{
    public static Bag<string> Make(string? a, string? b, string[]? items) =>
        new Bag<string> { { 1, a!, b! }, { 2, items! } };
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("a!!", printed, StringComparison.Ordinal)
        Assert.Contains("b!!", printed, StringComparison.Ordinal)
        Assert.Contains("items!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "a!") +
                    " kind=forgiven,constructed-generic-member,params-element | target=Bag<string>.Add(int, params string[]) parameter 'values' | slot-type=string",
                Expected(source, "b!") +
                    " kind=forgiven,constructed-generic-member,params-element | target=Bag<string>.Add(int, params string[]) parameter 'values' | slot-type=string"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func ForgivenValues_ThroughNullPreservingOperators_ReachNullableArrayElements() {
        let source = `#nullable enable
public static class C
{
    public static string?[] Cast(object? cast) => new string?[] { cast! as string };
    public static object?[] Coalesce(object? coalesced) => new object?[] { coalesced! ?? null };
    public static string?[] Fallback(string? fallback) => new string?[] { null ?? fallback! };
    public static string?[] Checked(string? checkedValue) => new string?[] { checked(checkedValue!) };
    public static string?[] Unchecked(string? uncheckedValue) => new string?[] { unchecked(uncheckedValue!) };
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("cast!!", printed, StringComparison.Ordinal)
        Assert.Contains("coalesced!!", printed, StringComparison.Ordinal)
        Assert.Contains("fallback!!", printed, StringComparison.Ordinal)
        Assert.Contains("checkedValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("uncheckedValue!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "cast!") + " kind=forgiven,array-element | target=string?[] | slot-type=string?",
                Expected(source, "coalesced!") + " kind=forgiven,array-element | target=object?[] | slot-type=object?",
                Expected(source, "fallback!") + " kind=forgiven,array-element | target=string?[] | slot-type=string?",
                Expected(source, "checkedValue!") +
                    " kind=forgiven,array-element | target=string?[] | slot-type=string?",
                Expected(source, "uncheckedValue!") +
                    " kind=forgiven,array-element | target=string?[] | slot-type=string?"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func ForgivenWrappedIteratorValues_ReportTheirDestinationSlots() {
        let source = `#nullable enable
using System.Collections.Generic;

public static class C
{
    public static IEnumerable<string?> Scalar(object? x) { yield return x! as string; }
    public static IEnumerable<(string?, bool)> Tuple(object? y) { yield return (y! as string, true); }
    public static IEnumerable<object?> Cast(string? z) { yield return (object?)z!; }
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        Assert.Contains("y!!", printed, StringComparison.Ordinal)
        Assert.Contains("z!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "x!") +
                    " kind=forgiven,iterator-element | target=C.Scalar(object?) | slot-type=string?",
                Expected(source, "y!") +
                    " kind=forgiven,iterator-element | target=C.Tuple(object?) | slot-type=string?",
                Expected(source, "z!") + " kind=forgiven,iterator-element | target=C.Cast(string?) | slot-type=object?"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func CollectionInitializerDirectParamsCarrier_IsNotReportedAsAnElement() {
        let source = `#nullable enable
using System.Collections;

public class Bag<T> : IEnumerable
{
    public void Add(int key, params T[] values) { }
    public IEnumerator GetEnumerator() => throw new System.NotImplementedException();
}

public static class C
{
    public static Bag<string> Make() => new Bag<string> { { 1, MaybeArray() } };
    private static string[]? MaybeArray() => null;
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("MaybeArray()!!", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    @Fact
    func ParameterClassification_DependencyWalkIncludesPointersAndFunctionPointers() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", `public static unsafe class C
{
    public static T* Pointer<T>(T value) where T : unmanaged => null;
    public static delegate*<T, void> Parameter<T>(T value) => null;
    public static delegate*<int, T> Return<T>(T value) => null;
    public static delegate*<int, int> Independent<T>(T value) => null;
}`)})
        let compilation = project.Compilation.WithOptions(project.Compilation.Options.WithAllowUnsafe(true))
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
        let tree = Assert.Single(compilation.SyntaxTrees)
        let model = compilation.GetSemanticModel(tree)
        let dependencies = List[bool]()
        for methodSyntax in tree.GetRoot().DescendantNodes().OfType[MethodDeclarationSyntax]() {
            let method IMethodSymbol? = cast[IMethodSymbol](model.GetDeclaredSymbol(methodSyntax))
            let kind = CSharpToGSharpTranslator.ClassifyParameterSlotForTests(
                method!!.Parameters[0],
                SyntaxFactory.IdentifierName("value"),
                expandedParams: false,
                out _,
                out var resultDependsOnSlot
            )!!
            Assert.Equal("inferred-method-type-parameter", kind)
            dependencies.Add(resultDependsOnSlot)
        }
        Assert.Equal([]bool{true, true, true, false}, dependencies)
    }

    @Fact
    func ForgivenNullableSpanAndBuilderElements_AreReportedBeforeTheFastPath() {
        let source = `#nullable enable
using System;
using System.Collections.Immutable;

public static class C
{
    public static int Count(object? x, object? y, object? z, object? unasserted)
    {
        ReadOnlySpan<string?> readOnly = [x! as string];
        Span<string?> writable = [y! as string];
        ImmutableArray<string?> built = [z! as string];
        ReadOnlySpan<string?> safe = [unasserted as string];
        return readOnly.Length + writable.Length + built.Length + safe.Length;
    }
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        Assert.Contains("y!!", printed, StringComparison.Ordinal)
        Assert.Contains("z!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("unasserted!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "x!") +
                    " kind=forgiven,collection-expression-element | target=ReadOnlySpan<string?> | slot-type=string?",
                Expected(source, "y!") +
                    " kind=forgiven,collection-expression-element | target=Span<string?> | slot-type=string?",
                Expected(source, "z!") +
                    " kind=forgiven,collection-expression-element | target=ImmutableArray<string?> | slot-type=string?"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func ForgivenNullConditionalReceiver_ResolvesTheNullableElementStore() {
        let source = `#nullable enable
public static class C
{
    public static object?[] Values(string? value) => new object?[] { value!?.Length };
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("value!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "value!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,array-element | target=object?[] | slot-type=object?",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func ForgivenAssignmentResults_ResolveTheirFinalGenericStores() {
        let source = `#nullable enable
public static class C
{
    private static T Id<T>(T value) => value;
    public static string Argument(string? x)
    {
        string tmp;
        return Id<string>(tmp = x!);
    }

    public static string?[] Array(string? y)
    {
        string tmp;
        return new string?[] { tmp = y! };
    }

    public static string Coalesced(string tmp, string? z) => Id<string>(tmp ??= z!);

    public static System.Uri Intermediate(System.Collections.Generic.Dictionary<string, string> map, string? inner) =>
        new System.Uri(map["key"] = inner!);

    public static System.Uri Concrete(string? negative)
    {
        string tmp;
        return new System.Uri(tmp = negative!);
    }
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("x!!", printed, StringComparison.Ordinal)
        Assert.Contains("y!!", printed, StringComparison.Ordinal)
        Assert.Contains("z!!", printed, StringComparison.Ordinal)
        Assert.Contains("inner!!", printed, StringComparison.Ordinal)
        Assert.Contains("negative!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "x!") +
                    " kind=forgiven,explicit-type-argument | target=C.Id<string>(string) parameter 'value' | slot-type=string",
                Expected(source, "y!") + " kind=forgiven,array-element | target=string?[] | slot-type=string?",
                Expected(source, "z!") +
                    " kind=forgiven,explicit-type-argument | target=C.Id<string>(string) parameter 'value' | slot-type=string",
                Expected(source, "inner!") +
                    " kind=forgiven,constructed-generic-member | target=Dictionary<string, string>.this[string] | slot-type=string"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Theory
    @InlineData("new string?[] { slot = value }")
    @InlineData("new string?[] { true ? slot = value : \"safe\" }")
    @InlineData("new string?[] { 0 switch { _ => slot = value } }")
    func NestedAssignment_PreservesTheIntermediateNonNullContract(expression string) {
        let source = `#nullable enable
public static class C
{
    public static void Store(string? value, string safe)
    {
        string slot = "";
        var result = ` + expression + `;
        string? nullableSlot = "";
        var controls = new string?[] { nullableSlot = value, slot = safe };
    }
}`
        let (printed, _) = Translate(source, nullableContext: NullableContextOptions.Enable)
        TranslationTestValidation.AssertBinds(printed)
        Assert.Contains("slot = value!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("nullableSlot = value!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("safe!!", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("=")
    @InlineData("??=")
    func OrdinaryAssignmentResults_ResolveOuterGenericStoresAndPreserveConcreteControls(assignment string) {
        // Coalescing locals widen to nullable; a fixed CLR property keeps the inner bridge real.
        let target = if assignment == "=" { "tmp" } else { "holder.Path" }
        let declaration = if assignment == "=" { "string tmp = \"\";" } else { "var holder = new System.UriBuilder();" }
        let Store = func(target string, value string) string {
            return if assignment == "=" { "$target = $value" } else { "$target ??= ($target = $value)" }
        }
        let source = (`#nullable enable
public static class C
{
    private static T Id<T>(T value) => value;
    public static string Argument()
    {
        ` + "$declaration" + `
        return Id<string>(` + "${Store(target, "MaybeArgument()")}" + `);
    }

    public static string?[] Array()
    {
        ` + "$declaration" + `
        return new string?[] { ` + "${Store(target, "MaybeArray()")}" + ` };
    }

    public static System.Uri Intermediate(System.Collections.Generic.Dictionary<string, string> map) =>
        new System.Uri(` + "${Store("map[\"key\"]", "MaybeIntermediate()")}" + `);

    public static System.Uri Concrete()
    {
        ` + "$declaration" + `
        return new System.Uri(` + "${Store(target, "MaybeNegative()")}" + `);
    }

    public static string NonNull()
    {
        ` + "$declaration" + `
        return Id<string>(` + "${Store(target, "\"safe\"")}" + `);
    }

    private static string? MaybeArgument() => null;
    private static string? MaybeArray() => null;
    private static string? MaybeIntermediate() => null;
    private static string? MaybeNegative() => null;
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.True(printed.Contains("MaybeArgument()!!", StringComparison.Ordinal), printed)
        Assert.Contains("MaybeArray()!!", printed, StringComparison.Ordinal)
        Assert.Contains("MaybeIntermediate()!!", printed, StringComparison.Ordinal)
        Assert.Contains("MaybeNegative()!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("\"safe\"!!", printed, StringComparison.Ordinal)
        let expected = List[string]{
            Expected(source, "MaybeArgument()") +
                " kind=explicit-type-argument | target=C.Id<string>(string) parameter 'value' | slot-type=string",
            Expected(source, "MaybeArray()") + " kind=array-element | target=string?[] | slot-type=string?",
            Expected(source, "MaybeIntermediate()") +
                " kind=constructed-generic-member | target=Dictionary<string, string>.this[string] | slot-type=string"
        }
        Assert.Equal(
            expected,
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
        let argumentSites = 1
        Assert.All(
            sites.Take(argumentSites),
            (site TranslationDiagnostic) -> Assert.Contains(
                "result-depends-on-slot=yes",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.All(
            sites.Skip(argumentSites),
            (site TranslationDiagnostic) -> Assert.Contains(
                "result-depends-on-slot=no",
                site.Message,
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func WholeParamsVariableAssignments_AreNotExpandedElementStores() {
        let source = `#nullable enable
public static class C
{
    public static void Concrete(string[]? concrete, params string[] items) => items = concrete!;
    public static void Generic<T>(T[]? generic, params T[] items) => items = generic!;
    public static void Collection(System.Collections.Generic.List<string>? collection, params System.Collections.Generic.List<string> items) =>
        items = collection!;
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("concrete!!", printed, StringComparison.Ordinal)
        Assert.Contains("generic!!", printed, StringComparison.Ordinal)
        Assert.Contains("collection!!", printed, StringComparison.Ordinal)
        Assert.Empty(sites)
    }

    @Theory
    @InlineData("(copy, id) = entry;")
    @InlineData("((copy, id), outer) = (entry, 0);")
    func DeconstructionParameterAssignments_UseAssignmentMetadata(assignment string) {
        let source = `public class Node { }
public record Entry<T>(T Item, int Id) where T : class;
public static class C
{
    public static Entry<Node> Empty() => new Entry<Node>(null, 0);
    public static T Store<T>(T copy, Entry<T> entry) where T : class
    {
        int id, outer;
        ` + assignment + `
        return copy;
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("copy = copyValue!!\n", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "copy, id"), Position(site))
        Assert.Equal("copy", source.Substring(site.Location!!.SourceSpan.Start, site.Location!!.SourceSpan.Length))
        Assert.StartsWith(
            "kind=type-parameter-assignment | target=C.Store<T>(T, Entry<T>) parameter 'copy' | slot-type=T",
            site.Message,
            StringComparison.Ordinal
        )
        Assert.Contains("| result-depends-on-slot=no | value=copy", site.Message, StringComparison.Ordinal)
    }

    @Fact
    func GenericParameterVariableAssignments_UseAssignmentMetadataAndPreserveFinalArguments() {
        let source = `#nullable enable
public static class C
{
    private static T Id<T>(T value) => value;
    public static T Method<T>(T copy, T? maybe) where T : class
    {
        copy = maybe;
        return copy;
    }

    public static string[] Result(string[]? source, params string[] items) => Id<string[]>(items = source!);
}

public class Box<T> where T : class
{
    public T Member(T copy, T? other)
    {
        copy = other;
        return copy;
    }
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
        Assert.Contains("other!!", printed, StringComparison.Ordinal)
        Assert.Contains("source!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "maybe;") +
                    " kind=type-parameter-assignment | target=C.Method<T>(T, T?) parameter 'copy' | slot-type=T",
                Expected(source, "source!") +
                    " kind=forgiven,explicit-type-argument | target=C.Id<string[]>(string[]) parameter 'value' | slot-type=string[]",
                Expected(source, "other;") +
                    " kind=type-parameter-assignment | target=Box<T>.Member(T, T?) parameter 'copy' | slot-type=T"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
        Assert.All(
            sites.Where(
                (site TranslationDiagnostic) -> site.Message!!.StartsWith(
                    "kind=type-parameter-assignment",
                    StringComparison.Ordinal
                )
            ),
            (site TranslationDiagnostic) -> Assert.Contains(
                "result-depends-on-slot=no",
                site.Message,
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func WrappedForgivenValues_ResolveNullableDeclarationAndResultStores() {
        let source = `#nullable enable
public class Box<T> where T : class
{
    private static string? FieldSource;
    private static string? PropertySource;
    private static string? ArrowSource;
    public static T? Field = FieldSource! as T;
    public static T? Initialized { get; } = PropertySource! as T;
    public static T? Property => ArrowSource! as T;
    public static T? Local(string? localValue)
    {
        T? result = localValue! as T;
        return result;
    }

    public static T? Block(string? blockValue) { return blockValue! as T; }
    public static T? Arrow(string? arrowValue) => arrowValue! as T;
    public static System.Func<T?> Lambda(string? lambdaValue) => () => lambdaValue! as T;
    public static System.Func<T?> BlockLambda(string? blockLambdaValue) => () => { return blockLambdaValue! as T; };
    public static async System.Threading.Tasks.Task<T?> Async(string? asyncValue)
    {
        await System.Threading.Tasks.Task.Yield();
        return asyncValue! as T;
    }

    public static System.Func<System.Threading.Tasks.Task<T?>> AsyncLambda(string? asyncLambdaValue) => async () =>
    {
        await System.Threading.Tasks.Task.Yield();
        return asyncLambdaValue! as T;
    };
    public static System.Func<System.Threading.Tasks.Task<T?>> AsyncExpression(string? expressionValue) => async () => expressionValue! as T;
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("FieldSource!!", printed, StringComparison.Ordinal)
        Assert.Contains("PropertySource!!", printed, StringComparison.Ordinal)
        Assert.Contains("ArrowSource!!", printed, StringComparison.Ordinal)
        Assert.Contains("localValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("blockValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("arrowValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("lambdaValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("blockLambdaValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("asyncValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("asyncLambdaValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("expressionValue!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "FieldSource!") + " kind=forgiven,constructed-generic-member | slot-type=T?",
                Expected(source, "PropertySource!") + " kind=forgiven,constructed-generic-member | slot-type=T?",
                Expected(source, "ArrowSource!") + " kind=forgiven,constructed-generic-member | slot-type=T?",
                Expected(source, "localValue!") + " kind=forgiven,type-parameter-local | slot-type=T?",
                Expected(source, "blockValue!") + " kind=forgiven,type-parameter-return | slot-type=T?",
                Expected(source, "arrowValue!") + " kind=forgiven,type-parameter-return | slot-type=T?",
                Expected(source, "lambdaValue!") + " kind=forgiven,delegate-result | slot-type=T?",
                Expected(source, "blockLambdaValue!") + " kind=forgiven,delegate-result | slot-type=T?",
                Expected(source, "asyncValue!") + " kind=forgiven,type-parameter-return | slot-type=T?",
                Expected(source, "asyncLambdaValue!") + " kind=forgiven,delegate-result | slot-type=T?",
                Expected(source, "expressionValue!") + " kind=forgiven,delegate-result | slot-type=T?"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" | target=", StringComparison.Ordinal)) +
                    site
                        .Message!!
                        .Substring(site.Message!!.IndexOf(" | slot-type=", StringComparison.Ordinal))
                        .Split(" (")[0]
            )
        )
    }

    @Fact
    func TypeParameterTupleLeaves_AreReportedForDeclarationsReturnsAndArguments() {
        let source = `#nullable enable
public class Box<T> where T : class
{
    private static T? FieldSource;
    private static T? PropertySource;
    public static ((T, int), string) Field = ((FieldSource, 1), "");
    public static (T, string) Property => (PropertySource, "");
    public static (T, string) Result(T? returned) => (returned, "");
    public static (T, string) Local(T? localValue)
    {
        (T, string) local = (localValue, "");
        return local;
    }
    private static U Echo<U>((U, string) pair) => pair.Item1;
    public static T Argument(T? argument) => Echo<T>((argument, ""));
    public static string Closed(string? closed) => Echo<string>((closed, ""));
    public static (string, string) Concrete(string? negative) => (negative, "");
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("FieldSource!!", printed, StringComparison.Ordinal)
        Assert.Contains("PropertySource!!", printed, StringComparison.Ordinal)
        Assert.Contains("returned!!", printed, StringComparison.Ordinal)
        Assert.Contains("localValue!!", printed, StringComparison.Ordinal)
        Assert.Contains("argument!!", printed, StringComparison.Ordinal)
        Assert.Contains("closed!!", printed, StringComparison.Ordinal)
        Assert.Contains("negative!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "FieldSource,") +
                    " kind=type-parameter-tuple-element | target=Box<T>.Field | slot-type=T",
                Expected(source, "PropertySource,") +
                    " kind=type-parameter-tuple-element | target=Box<T>.Property | slot-type=T",
                Expected(source, "returned,") +
                    " kind=type-parameter-tuple-element | target=Box<T>.Result(T?) | slot-type=T",
                Expected(source, "localValue,") + " kind=type-parameter-tuple-element | target=local | slot-type=T",
                Expected(source, "argument,") +
                    " kind=type-parameter-tuple-element | target=Box<T>.Echo<T>((T, string)) parameter 'pair' | slot-type=T",
                Expected(source, "closed,") +
                    " kind=type-parameter-tuple-element | target=Box<T>.Echo<string>((string, string)) parameter 'pair' | slot-type=string"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
        Assert.All(
            sites.Take(5),
            (site TranslationDiagnostic) -> Assert.Contains(
                " | slot-type=T (NotAnnotated)",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.Contains("result-depends-on-slot=yes", sites[4].Message, StringComparison.Ordinal)
        Assert.Contains("result-depends-on-slot=yes", sites[5].Message, StringComparison.Ordinal)
    }

    @Fact
    func WrappedForgivenTupleLeaf_ReportsItsNullableTypeParameterDestination() {
        let source = `#nullable enable
public static class C
{
    public static (T?, string) Result<T>(string? value) where T : class => (value! as T, "");
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("value!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "value!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,type-parameter-tuple-element | target=C.Result<T>(string?) | slot-type=T? (Annotated)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NullableTupleDestinations_ProjectEachDeclaredAndConstructedLeaf(nested bool) {
        let Tuple = func(name string) string {
            return if nested { "(($name!, 1), \"\")" } else { "($name!, \"\")" }
        }
        let declaredTuple = if nested { "((T, int)?, string)?" } else { "(T, string)?" }
        let closedTuple = declaredTuple.Replace("T", "string", StringComparison.Ordinal)
        let source = (`#nullable enable
using System.Collections.Generic;
using System.Threading.Tasks;
public class Box<T>
{
    public ` + "$declaredTuple" + ` Field;
    public ` + "$declaredTuple" + ` Property { get; set; }
}
public delegate ` + "$declaredTuple" + ` Factory<T>();
public delegate Task<` + "$declaredTuple" + `> AsyncFactory<T>();
public delegate ` + "$closedTuple" + ` ConcreteFactory();
public static class C
{
    private static T Echo<T>(` + "$declaredTuple" + ` pair, T fallback) => fallback;
    private static T Pick<T>(T fallback, params ` + "$declaredTuple" + `[] values) => fallback;
    public static void Stores(
        string? field, string? property, string? argument, string? expanded, string? array,
        string? expression, string? block, string? asynchronous, string? concrete,
        string safe)
    {
        var box = new Box<string>();
        box.Field = ` + "${Tuple("field")}" + `;
        box.Property = ` + "${Tuple("property")}" + `;
        Echo<string>(` + "${Tuple("argument")}" + `, "");
        Pick<string>("", ` + "${Tuple("expanded")}" + `);
        var values = new ` + "$closedTuple" + `[] { ` + "${Tuple("array")}" + ` };
        Factory<string> callback = () => ` + "${Tuple("expression")}" + `;
        Factory<string> blocked = () => { return ` + "${Tuple("block")}" + `; };
        AsyncFactory<string> awaited = async () =>
        {
            await Task.Yield();
            return ` + "${Tuple("asynchronous")}" + `;
        };
        ConcreteFactory ignored = () => ` + "${Tuple("concrete")}" + `;
        box.Field = ` + "${(if nested { "((safe, 1), \"\")" } else { "(safe, \"\")" })}" + `;
    }
    public static IEnumerable<` + "$closedTuple" + `> Values(string? iterator)
    {
        yield return ` + "${Tuple("iterator")}" + `;
    }
}`)
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        let reported []string = []string{
            "argument",
            "expanded",
            "array",
            "expression",
            "block",
            "asynchronous",
            "iterator"
        }
        for name in reported.Append("concrete") {
            Assert.Contains(name + "!!", printed, StringComparison.Ordinal)
        }
        Assert.DoesNotContain("field!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("property!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("safe!!", printed, StringComparison.Ordinal)
        Assert.Equal(reported.Select((name string) -> Expected(source, name + "!")), sites.Select(Position))
        Assert.All(
            sites,
            (site TranslationDiagnostic) -> Assert.Contains(
                " | slot-type=string (NotAnnotated) | ",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.All(
            sites.Take(1).Concat(sites.Skip(3).Take(3)),
            (site TranslationDiagnostic) -> Assert.StartsWith(
                "kind=forgiven,type-parameter-tuple-element | ",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.StartsWith(
            "kind=forgiven,explicit-type-argument,params-element | ",
            sites[1].Message,
            StringComparison.Ordinal
        )
        Assert.StartsWith("kind=forgiven,array-element | ", sites[2].Message, StringComparison.Ordinal)
        Assert.StartsWith("kind=forgiven,iterator-element | ", sites[6].Message, StringComparison.Ordinal)
        Assert.All(
            sites.Take(2),
            (site TranslationDiagnostic) -> Assert.Contains(
                " | result-depends-on-slot=yes | ",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.All(
            sites.Skip(2),
            (site TranslationDiagnostic) -> Assert.Contains(
                " | result-depends-on-slot=no | ",
                site.Message,
                StringComparison.Ordinal
            )
        )
        Assert.DoesNotContain(
            sites,
            (site TranslationDiagnostic) -> site.Message!!.Contains("value=concrete!", StringComparison.Ordinal)
        )
    }

    @Fact
    func TupleLeaves_InSubstitutedParameterFieldAndDelegateSlots_ReportLeafMetadata() {
        let source = `#nullable enable
public class Box<T> { public T Value; }
public static class C
{
    private static T Id<T>(T value) => value;
    public static void Stores(string key, string? argument, string? field, string? result)
    {
        Id<(string, string)>((key, argument!));
        var box = new Box<(string, string)>();
        box.Value = (key, field!);
        System.Func<(string, string)> callback = () => (key, result!);
    }
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("argument!!", printed, StringComparison.Ordinal)
        Assert.Contains("field!!", printed, StringComparison.Ordinal)
        Assert.Contains("result!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "argument!") +
                    " kind=forgiven,explicit-type-argument | target=C.Id<(string, string)>((string, string)) parameter 'value' | slot-type=string",
                Expected(source, "field!") +
                    " kind=forgiven,constructed-generic-member | target=Box<(string, string)>.Value | slot-type=string",
                Expected(source, "result!") +
                    " kind=forgiven,delegate-result | target=Func<(string, string)>.Invoke() | slot-type=string"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" (", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func ForgivenTypeParameterValues_PreserveTheirCallResultDependency() {
        let source = `#nullable enable
public static class C
{
    private static T Id<T>(T value) => value;
    private static void Consume<T>(T value) { }
    public static T Result<T>(T through) => Id<T>(through!);
    public static void Ignored<T>(T ignored) => Consume<T>(ignored!);
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("through!!", printed, StringComparison.Ordinal)
        Assert.Contains("ignored!!", printed, StringComparison.Ordinal)
        Assert.Equal(
            []string{
                Expected(source, "through!") +
                    " kind=forgiven-type-parameter-value | target=C.Id<T>(T) parameter 'value' | slot-type=T (NotAnnotated) | result-depends-on-slot=yes",
                Expected(source, "ignored!") +
                    " kind=forgiven-type-parameter-value | target=C.Consume<T>(T) parameter 'value' | slot-type=T (NotAnnotated) | result-depends-on-slot=no"
            },
            sites.Select(
                (site TranslationDiagnostic) -> Position(site) +
                    " " +
                    site.Message!!.Substring(0, site.Message!!.IndexOf(" | value=", StringComparison.Ordinal))
            )
        )
    }

    @Fact
    func RebuiltTupleIndexKey_ReportsTheBoundSyntheticLeafSlot() {
        let source = `using System.Collections.Generic;
public class Node { }
public static class C
{
    private static string Branch() => null;
    public static bool Lookup(Node node)
    {
        var key = (Branch(), node);
        return new Dictionary<(string, Node), bool>()[key];
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("key.Item1!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "key];"), Position(site))
        Assert.StartsWith(
            "kind=constructed-generic-member | target=Dictionary<(string, Node), bool>.this[(string, Node)] parameter 'key' | slot-type=string",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func BoxedNestedTupleBridge_RetainsTheResolvedObjectDestination() {
        let source = `#nullable enable
public static class C
{
    private static T Id<T>(T value) => value;
    public static object Result(string? maybe) => Id<(object, object)>(((maybe!, "nested"), "tail"));
}`
        let (printed, sites) = Translate(source, nullableContext: NullableContextOptions.Enable)
        Assert.Contains("maybe!!", printed, StringComparison.Ordinal)
        let site = Assert.Single(sites)
        Assert.Equal(Expected(source, "maybe!"), Position(site))
        Assert.StartsWith(
            "kind=forgiven,explicit-type-argument | target=C.Id<(object, object)>((object, object)) parameter 'value' | slot-type=object (NotAnnotated)",
            site.Message,
            StringComparison.Ordinal
        )
    }

    @Fact
    func RebuiltTupleIndexKey_ReportsEachDistinctAssertedLeaf() {
        let source = `using System.Collections.Generic;
public static class C
{
    private static string Branch() => null;
    public static bool Lookup()
    {
        var key = (Branch(), Branch());
        return new Dictionary<(string, string), bool>()[key];
    }
}`
        let (printed, sites) = Translate(source)
        Assert.Contains("key.Item1!!", printed, StringComparison.Ordinal)
        Assert.Contains("key.Item2!!", printed, StringComparison.Ordinal)
        Assert.Equal(2, sites.Count)
        Assert.All(sites, (site TranslationDiagnostic) -> Assert.Equal(Expected(source, "key];"), Position(site)))
        Assert.Equal(
            []string{"key.Item1", "key.Item2"},
            sites.Select(
                (site TranslationDiagnostic) -> site.Message!!.Substring(
                    site.Message!!.IndexOf(" | value=", StringComparison.Ordinal) + " | value=".Length
                )
            )
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TruncatedTupleIndexKeys_RetainEachAssertedLeaf(multiline bool) {
        let keyName = String('k', 180)
        let keyExpression = if multiline { "C.\n" + keyName } else { "C." + keyName }
        let source = (`using System.Collections.Generic;
public static class C
{
    private static readonly (string, string) ` + "$keyName" + ` = (Branch(), Branch());
    private static string Branch() => null;
    public static bool Lookup()
    {
        return new Dictionary<(string, string), bool>()[` + "$keyExpression" + `];
    }
}`)
        let (printed, sites) = Translate(source)
        Assert.Contains(".Item1!!", printed, StringComparison.Ordinal)
        Assert.Contains(".Item2!!", printed, StringComparison.Ordinal)
        Assert.Equal(2, sites.Count)
        Assert.All(
            sites,
            (site TranslationDiagnostic) -> Assert.Equal(Expected(source, keyExpression + "];"), Position(site))
        )
        let prefix = if multiline { "C...." } else { "C." + String('k', 149) + "..." }
        Assert.Equal(
            []string{prefix + ".Item1", prefix + ".Item2"},
            sites.Select(
                (site TranslationDiagnostic) -> site.Message!!.Substring(
                    site.Message!!.IndexOf(" | value=", StringComparison.Ordinal) + " | value=".Length
                )
            )
        )
    }

    @Fact
    func ReportOnce_GenericStoresRetainDistinctMessagesAndProjections() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", "class C { }")})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let location = document.GetRoot().GetLocation()
        let id = CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "first store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            }
        )
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "second store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            }
        )
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "first store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            }
        )
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "leaf store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            },
            ".Item1"
        )
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "leaf store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            },
            ".Item2"
        )
        context.ReportOnce(
            TranslationDiagnostic("GenericStoreBridge", "leaf store", location, TranslationSeverity.Warning){
                DiagnosticId = id
            },
            ".Item1"
        )
        Assert.Equal(
            []string{"first store", "second store", "leaf store", "leaf store"},
            context.Diagnostics.Select((site TranslationDiagnostic) -> site.Message)
        )
    }

    @Fact
    func ReportOnce_DistinguishesSyntheticLeavesAndCollapsesRepeatedLeaves() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", "class C { }")})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let location = document.GetRoot().GetLocation()
        context.ReportOnce(
            TranslationDiagnostic("k", "first", location, TranslationSeverity.Warning){DiagnosticId = "X"},
            ".Item1"
        )
        context.ReportOnce(
            TranslationDiagnostic("k", "repeat", location, TranslationSeverity.Warning){DiagnosticId = "X"},
            ".Item1"
        )
        context.ReportOnce(
            TranslationDiagnostic("k", "second", location, TranslationSeverity.Warning){DiagnosticId = "X"},
            ".Item2"
        )
        Assert.Equal(
            []string{"first", "second"},
            context.Diagnostics.Select((diagnostic TranslationDiagnostic) -> diagnostic.Message)
        )
    }

    @Fact
    func ReportOnce_KeepsOneDiagnosticPerIdAndPosition() {
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", "class C { }")})
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let location = document.GetRoot().GetLocation()
        context.ReportOnce(
            TranslationDiagnostic("k", "first", location, TranslationSeverity.Warning){DiagnosticId = "X"}
        )
        context.ReportOnce(
            TranslationDiagnostic("k", "again", location, TranslationSeverity.Warning){DiagnosticId = "X"}
        )
        context.ReportOnce(
            TranslationDiagnostic("k", "other id", location, TranslationSeverity.Warning){DiagnosticId = "Y"}
        )
        // Without a source location or an id there is nothing to compare, so
        // nothing is deduplicated.
        context.ReportOnce(TranslationDiagnostic("k", "no id 1", location, TranslationSeverity.Warning))
        context.ReportOnce(TranslationDiagnostic("k", "no id 2", location, TranslationSeverity.Warning))
        context.ReportOnce(
            TranslationDiagnostic("k", "no location 1", nil, TranslationSeverity.Warning){DiagnosticId = "X"}
        )
        context.ReportOnce(
            TranslationDiagnostic("k", "no location 2", nil, TranslationSeverity.Warning){DiagnosticId = "X"}
        )
        Assert.Equal(
            []string{"first", "other id", "no id 1", "no id 2", "no location 1", "no location 2"},
            context.Diagnostics.Select((d TranslationDiagnostic) -> d.Message)
        )
    }

    @Fact
    async func TranslateStage_WritesEverySiteToTranslateLog_AndTheAppPasses() {
        let projectDir = Path.Combine(
            AppContext.BaseDirectory,
            "loader-tests",
            "typeparam-slot-bridge",
            Guid.NewGuid().ToString("N")
        )
        let outRoot = Path.Combine(
            AppContext.BaseDirectory,
            "pipeline-tests",
            "typeparam-slot-bridge",
            Guid.NewGuid().ToString("N")
        )
        try {
            Directory.CreateDirectory(projectDir)
            File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
            let projectPath = Path.Combine(projectDir, "Bridges.csproj")
            File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup>
        <OutputType>Library</OutputType>
        <TargetFramework>net10.0</TargetFramework>
      </PropertyGroup>
    </Project>
    `)
            File.WriteAllText(Path.Combine(projectDir, "Probe.cs"), `using System.Collections.Generic;

public static class C
{
    public static int Added(List<string> list)
    {
        list.Add(Branch("x"));
        return list.Count;
    }

#nullable enable
    private static string? Branch(string value) => value.Length > 1 ? value : null;
#nullable restore
}`)
            Directory.CreateDirectory(outRoot)
            let pipeline = MigrationPipeline(PipelineOptions{OutputRoot: outRoot}, []IMigrationStage{TranslateStage()})
            let result = await pipeline.RunAsync(
                []CorpusApp{CorpusApp("test/TypeParamSlotBridge", projectPath, TargetKind.Library)}
            )
            let app = Assert.Single(result.Apps)
            Assert.True(app.Succeeded, app.FailureCategory)
            let translateLog = File.ReadAllText(
                Assert.Single(Directory.GetFiles(outRoot, "translate.log", SearchOption.AllDirectories))
            )
            Assert.Contains(
                CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId + " (non-fatal): ",
                translateLog,
                StringComparison.Ordinal
            )
            Assert.Contains(
                "Probe.cs(7,18): GenericStoreBridge: kind=constructed-generic-member",
                translateLog,
                StringComparison.Ordinal
            )
        } finally {
            DeleteDirectory(projectDir)
            DeleteDirectory(outRoot)
        }
    }

    @Fact
    async func TranslateStage_AppSummaryAggregatesOwnDocumentsWithoutChargingReferencedProjects() {
        let root = Path.Combine(
            AppContext.BaseDirectory,
            "loader-tests",
            "generic-store-app-summary",
            Guid.NewGuid().ToString("N")
        )
        let projectDir = Path.Combine(root, "App")
        let siblingDir = Path.Combine(root, "Sibling")
        let outRoot = Path.Combine(root, "migration")
        try {
            Directory.CreateDirectory(projectDir)
            Directory.CreateDirectory(siblingDir)
            File.WriteAllText(Path.Combine(root, "Directory.Build.props"), "<Project />")
            let projectPath = Path.Combine(projectDir, "App.csproj")
            File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <ItemGroup><ProjectReference Include="../Sibling/Sibling.csproj" /></ItemGroup>
</Project>`)
            File.WriteAllText(Path.Combine(siblingDir, "Sibling.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
</Project>`)
            File.WriteAllText(Path.Combine(projectDir, "AppProbe.cs"), `#nullable enable
using System.Collections.Generic;
public static class AppBridge
{
    public static void Add(List<string> values)
    {
        values.Add(Maybe());
        SiblingBridge.Add(values);
        values.Add("safe");
    }
    private static string? Maybe() => null;
}`)
            File.WriteAllText(Path.Combine(siblingDir, "SiblingProbe.cs"), `#nullable enable
using System.Collections.Generic;
public static class SiblingBridge
{
    public static void Add(List<string> values)
    {
        values.Add(Maybe());
        values.Add(Maybe());
        values.Add("safe");
    }
    private static string? Maybe() => null;
}`)
            File.WriteAllText(Path.Combine(projectDir, "ExtraProbe.cs"), `#nullable enable
using System.Collections.Generic;
public static class ExtraBridge
{
    public static void Add(List<string> values)
    {
        values.Add(Maybe());
        values.Add(Maybe());
        values.Add("safe");
    }
    private static string? Maybe() => null;
}`)
            let pipeline = MigrationPipeline(
                PipelineOptions{OutputRoot: outRoot, CompileViaSdk: false},
                []IMigrationStage{TranslateStage()}
            )
            let originalError = Console.Error
            using let capturedError = StringWriter()
            var result RunResult
            Console.SetError(capturedError)
            try {
                result = await pipeline.RunAsync(
                    []CorpusApp{CorpusApp("test/AppWideBridges", projectPath, TargetKind.Library)}
                )
            } finally {
                Console.SetError(originalError)
            }
            let app = Assert.Single(result.Apps)
            Assert.True(app.Succeeded, app.FailureCategory)
            let emitted = Directory.GetFiles(outRoot, "*.gs", SearchOption.AllDirectories)
            Assert.Equal(3, emitted.Length)
            Assert.Equal(5, emitted.Sum((path string) -> Regex.Matches(File.ReadAllText(path), "Maybe\\(\\)!!").Count))
            let log = File.ReadAllText(
                Assert.Single(Directory.GetFiles(outRoot, "translate.log", SearchOption.AllDirectories))
            )
            let id = CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId
            let sites = log
                .Split('\n')
                .Where((line string) -> line.StartsWith(id + " (non-fatal): ", StringComparison.Ordinal))
                .ToArray()
            Assert.Equal(3, sites.Length)
            Assert.Equal(3, sites.Distinct(StringComparer.Ordinal).Count())
            Assert.Single(sites, (site string) -> site.Contains("AppProbe.cs(", StringComparison.Ordinal))
            Assert.Equal(2, sites.Count((site string) -> site.Contains("ExtraProbe.cs(", StringComparison.Ordinal)))
            Assert.DoesNotContain(sites, (site string) -> site.Contains("SiblingProbe.cs(", StringComparison.Ordinal))
            let summary = Assert.Single(
                capturedError.ToString().Split('\n'),
                (line string) -> line.Contains(id, StringComparison.Ordinal)
            )
            Assert.Contains("test/AppWideBridges: 3 " + id + " site(s):", summary, StringComparison.Ordinal)
        } finally {
            DeleteDirectory(root)
        }
    }

    shared {
        private const ExplicitNullableCapture string = `
#nullable enable
namespace Demo
{
    public static class P
    {
        static string IsNull<T>(T value) => (value is null).ToString();
        public static string Run<T>(T replacement) where T : class
        {
            (T?, int) pair = (replacement, 0);
            string result = "";
            var (callback, _) = ((System.Action)(() =>
            {
                var (captured, _) = pair;
                result = IsNull(captured);
            }), 0);
            pair = (default(T), 0);
            callback();
            return result;
        }
    }
}`

        private func AssertProcess(result ProcessRunResult) {
            Assert.False(result.TimedOut, result.Output)
            Assert.True(result.ExitCode == 0, result.Output)
        }

        private func AssertStrictIl(assembly string) {
            let arguments = List[string]{"tool", "run", "ilverify", assembly, "-s", "System.Private.CoreLib"}
            let references = Directory
                .EnumerateFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
                .ToArray()
            Assert.NotEmpty(references)
            for reference in references {
                arguments.Add("-r")
                arguments.Add(reference)
            }
            AssertProcess(ProcessRunner.Run("dotnet", arguments, IlVerifyRunner().RepoRoot))
        }

        private func RunOutputBytes(assembly string) []uint8 {
            let start = System
                .Diagnostics
                .ProcessStartInfo("dotnet"){
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                }
            start.ArgumentList.Add(assembly)
            using let process = System.Diagnostics.Process.Start(start) ??
                throw InvalidOperationException("Could not start dotnet.")
            using let bytes = MemoryStream()
            let output = process.StandardOutput.BaseStream.CopyToAsync(bytes)
            let error = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(120000) {
                process.Kill(entireProcessTree: true)
                process.WaitForExit()
                Assert.Fail("dotnet timed out.")
            }
            output.GetAwaiter().GetResult()
            Assert.Equal(string.Empty, error.GetAwaiter().GetResult())
            Assert.Equal(0, process.ExitCode)
            return bytes.ToArray()
        }

        private const MaybeNullHelper string = `#nullable enable
    private static string? Branch(string value) => value.Length > 1 ? value : null;
#nullable restore`

        private func Translate(
            source string,
            references IReadOnlyList[MetadataReference]? = nil,
            nullableContext NullableContextOptions = NullableContextOptions.Disable,
            diagnosticId string = CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId
        )(Printed string, Sites List[TranslationDiagnostic]) {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Probe.cs", source)}, references)
            Assert.True(
                project.BoundWithoutErrors,
                "Source should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let originalDocument = Assert.Single(project.Documents)
            let compilation = project.Compilation.WithOptions(
                project.Compilation.Options.WithNullableContextOptions(nullableContext)
            )
            let document = LoadedDocument(
                originalDocument.FilePath,
                originalDocument.SyntaxTree,
                compilation.GetSemanticModel(originalDocument.SyntaxTree)
            )
            let context = TranslationContext(compilation, document.SemanticModel, document.FilePath)
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            let sites = context.Diagnostics.Where((d TranslationDiagnostic) -> d.DiagnosticId == diagnosticId).ToList()
            return (printed, sites)
        }

        private func DeleteDirectory(path string) {
            try {
                if Directory.Exists(path) {
                    Directory.Delete(path, recursive: true)
                }
            } catch (exception Exception) when exception is IOException || exception is UnauthorizedAccessException {
                // Best effort: a locked or protected file must not fail the test.
                // DirectoryNotFoundException and PathTooLongException are IOExceptions.
            }
        }

        // The 1-based line:column of the first occurrence of `marker` in `source`.
        private func Expected(source string, marker string) string {
            let offset = source.IndexOf(marker, StringComparison.Ordinal)
            Assert.True(offset >= 0, marker)
            let before = source.Substring(0, offset)
            let line = before.Count((c char) -> c == '\n') + 1
            let column = offset - (before.LastIndexOf('\n') + 1) + 1
            return "$line:$column"
        }

        private func Position(diagnostic TranslationDiagnostic) string {
            let span = diagnostic.Location!!.GetLineSpan()
            return "${span.StartLinePosition.Line + 1}:${span.StartLinePosition.Character + 1}"
        }
    }
}
