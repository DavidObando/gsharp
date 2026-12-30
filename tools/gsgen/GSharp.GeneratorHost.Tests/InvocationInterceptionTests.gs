package GSharp.GeneratorHost.Tests

import Cs2Gs.Translator.Loading
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GSharp.GeneratorHost
import GsCallExpressionSyntax = GSharp.Core.CodeAnalysis.Syntax.CallExpressionSyntax
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

open class InvocationInterceptionTests {
    @Theory
    @InlineData(false, false, false, false)
    @InlineData(true, false, false, false)
    @InlineData(false, true, false, false)
    @InlineData(false, false, true, false)
    @InlineData(true, false, true, false)
    @InlineData(false, true, true, false)
    @InlineData(false, false, false, true)
    @InlineData(false, false, true, true)
    func InvocationGenerator_ProjectsMapsAndReplacesTheOriginalCall(
        stale bool,
        wrongSignature bool,
        handles bool,
        constants bool
    ) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        let source = `package App
import System
shared class Program {
    private var count int32
    private func Next() string {
        count++
        return count.ToString()
    }
    public func Run() string {
        return string.Concat(Next(), Next()) + ":" + count.ToString()
    }
}`
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{ProbeGenerator(constants)}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                SourceText.From(
                    if wrongSignature {
                        file
                            .GSharpSource
                            .Replace("a string?", "a int32")
                            .Replace("a string", "a int32")
                            .Replace("b + a", "string.Empty")
                    } else {
                        file.GSharpSource
                    },
                    file.HintName
                )
            )
        )
        let finalUser = if stale { GsSyntaxTree.Parse(SourceText.From("\n" + source, "Input.gs")) } else { user }
        using let combined = GsCompilation(references, []GsSyntaxTree{finalUser}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        if stale || wrongSignature {
            let diagnostic = Assert.Single(
                emitted.Diagnostics.Where(
                    (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0650" && item.IsError
                )
            )
            Assert.Contains(
                "InterceptsLocation",
                diagnostic.Location.Text!!.ToString(diagnostic.Location.Span),
                StringComparison.Ordinal
            )
            Assert.Equal(0, image.Length)
            return
        }
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        VerifyIl(image.ToArray())
        let context = AssemblyLoadContext("interceptor-test", isCollectible: true)
        try {
            image.Position = 0
            let assembly = context.LoadFromStream(image)
            Assert.Equal("21:2", assembly.GetType("App.Program")!!.GetMethod("Run")!!.Invoke(nil, nil))
        } finally {
            context.Unload()
        }
    }

    @Theory
    @InlineData("instance-field", false, false)
    @InlineData("instance-field", true, false)
    @InlineData("instance-field", false, true)
    @InlineData("static-field", false, false)
    @InlineData("static-field", true, false)
    @InlineData("static-block", false, false)
    @InlineData("static-block", true, false)
    @InlineData("base-constructor-argument", false, false)
    @InlineData("base-constructor-argument", true, false)
    @InlineData("base-constructor-argument", false, true)
    @InlineData("primary-constructor-field", false, false)
    @InlineData("primary-constructor-field", true, false)
    @InlineData("lambda-in-initializer", false, false)
    @InlineData("lambda-in-initializer", true, false)
    func InitializerCalls_AreProjectedAndIntercepted(shape string, handles bool, stale bool) {
        // #6631: every initializer kind lives in the program's initialization plans, so the one
        // bound-root enumeration the projection and the interceptor pass share must reach it.
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        let body = switch shape {
            case "instance-field": `class Holder {
    public let Value string = string.Concat("a", "b")
}
shared class Program { public func Run() string -> Holder().Value }`
            case "static-field": `class Holder {
    shared {
        public let Value string = string.Concat("a", "b")
    }
}
shared class Program { public func Run() string -> Holder.Value }`
            case "static-block": `class Holder {
    shared {
        public var Value string = ""
        init {
            Value = string.Concat("a", "b")
        }
    }
}
shared class Program { public func Run() string -> Holder.Value }`
            case "base-constructor-argument": `open class Base {
    public let Value string
    init(value string) {
        Value = value
    }
}
class Derived : Base {
    init() : base(string.Concat("a", "b")) {
    }
}
shared class Program { public func Run() string -> Derived().Value }`
            case "primary-constructor-field": `class Holder(suffix string) {
    public let Value string = string.Concat("a", "b")
    public func Read() string -> Value + suffix
}
shared class Program { public func Run() string -> Holder("").Read() }`
            default: `class Holder {
    public let Make Func[string] = () -> string.Concat("a", "b")
}
shared class Program { public func Run() string -> Holder().Make() }`
        }
        let source = "package App\nimport System\n" + body
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{ProbeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        // The witness only exists when the initializer's call was projected, so an unprojected
        // initializer kind fails here rather than silently running the original call.
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                SourceText.From(file.GSharpSource, file.HintName)
            )
        )
        let finalUser = if stale { GsSyntaxTree.Parse(SourceText.From("\n" + source, "Input.gs")) } else { user }
        using let combined = GsCompilation(references, []GsSyntaxTree{finalUser}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        if stale {
            let diagnostic = Assert.Single(
                emitted.Diagnostics.Where(
                    (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0650" && item.IsError
                )
            )
            Assert.Contains(
                "InterceptsLocation",
                diagnostic.Location.Text!!.ToString(diagnostic.Location.Span),
                StringComparison.Ordinal
            )
            Assert.Equal(0, image.Length)
            return
        }
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        VerifyIl(image.ToArray())
        let context = AssemblyLoadContext("interceptor-initializer-test", isCollectible: true)
        try {
            image.Position = 0
            let assembly = context.LoadFromStream(image)
            Assert.Equal("ba", assembly.GetType("App.Program")!!.GetMethod("Run")!!.Invoke(nil, nil))
        } finally {
            context.Unload()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func BodyOnlyEditOfAFileWithAnInterceptedInitializer_MatchesAFreshCompilation(handles bool) {
        // PR #6864 review: a call-site key hashes the whole file text, so editing any
        // body in a file retargets the interceptor. The in-place body-only re-point of
        // ReplaceSyntaxTree kept the initializer trees of the type symbols pointing at
        // the old text, where the stale `@InterceptsLocation` still matched, so the
        // successor silently intercepted a call a fresh compilation rejects. Both
        // incremental paths now take the same decision.
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        let source = `package App
import System
class Holder {
    shared {
        public let Value string = string.Concat("a", "b")
    }
}
shared class Program {
    public func Run() string -> Holder.Value
    public func Other() int32 {
        return 1
    }
}`
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{ProbeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result
            .GeneratedGsFiles
            .Select(
                (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                    SourceText.From(file.GSharpSource, file.HintName)
                )
            )
            .ToArray()
        using let combined = GsCompilation(references, []GsSyntaxTree{user}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        Assert.DoesNotContain(combined.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError)
        // A body-only edit: only the body of `Other` changes, the initializer call does not.
        let edited = GsSyntaxTree.Parse(
            SourceText.From(source.Replace("return 1", "return 2", StringComparison.Ordinal), "Input.gs")
        )
        using let successor = combined.ReplaceSyntaxTree(user, edited)
        using let fresh = GsCompilation(references, []GsSyntaxTree{edited}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        let freshStale = fresh
            .GetDiagnostics()
            .Count((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0650" && d.IsError)
        Assert.Equal(1, freshStale)
        Assert.Equal(
            freshStale,
            successor.GetDiagnostics().Count((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0650" && d.IsError)
        )
        using let image = MemoryStream()
        Assert.False(successor.Emit(image).Success)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ImportedGenericOwner_InterceptorUsesSubstitutedParameter(wrongSignature bool, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        let user = GsSyntaxTree.Parse(SourceText.From(`package App
import Fixture
public struct Payload {}
shared class Program { public func Run() int32 -> Api[Payload].Consume(Payload{}) }`, "Input.gs"))
        let call = Assert.Single(user.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]())
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let parameter = if wrongSignature { "object?" } else { "App.Payload" }
        let interceptor = GsSyntaxTree.Parse(
            SourceText.From(
                "package Generated\nshared class Interceptor {\n" +
                    "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
                    key +
                    "\")\n" +
                    "public func Replace(value " +
                    parameter +
                    ") int32 -> 42\n}",
                "Interceptor.gs"
            )
        )
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path}
        )
        using let compilation = GsCompilation(references, user, declaration, interceptor){IsLibrary = true}
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        if wrongSignature {
            Assert.Contains(
                result.Diagnostics,
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0650" && d.IsError
            )
            Assert.Equal(0, image.Length)
        } else {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            let context = AssemblyLoadContext("generic-interceptor-test", isCollectible: true)
            try {
                image.Position = 0
                let assembly = context.LoadFromStream(image)
                Assert.Equal(42, assembly.GetType("App.Program")!!.GetMethod("Run")!!.Invoke(nil, nil))
            } finally {
                context.Unload()
            }
        }
    }

    /// Issue #6722: a generator that classifies `receiver.Name(lambda)` by syntax, like the
    /// OpenAPI XML comment generator, must see the reduced extension call with a lambda
    /// argument, not the static form whose extra argument selects a different overload.
    @Theory
    @InlineData(false)
    @InlineData(true)
    func ReducedExtensionCallWithLambda_KeepsSyntaxShapeForGenerators(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path}
        )
        let user = GsSyntaxTree.Parse(SourceText.From(`package App
import Fixture
import System.Text
class Holder {
    prop Builder StringBuilder -> StringBuilder()
}
shared class Program {
    public func Run() int32 -> Holder().Builder.Configure((builder StringBuilder) -> {
        let _ = builder.Append("x")
    })
}`, "Input.gs"))
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromFile(fixture.Path)).ToList(),
            []IIncrementalGenerator{SyntaxShapeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                SourceText.From(file.GSharpSource, file.HintName)
            )
        )
        using let combined = GsCompilation(references, []GsSyntaxTree{user}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        VerifyIl(image.ToArray())
        let context = AssemblyLoadContext("syntax-shape-test", isCollectible: true)
        try {
            image.Position = 0
            let assembly = context.LoadFromStream(image)
            Assert.Equal(42, assembly.GetType("App.Program")!!.GetMethod("Run")!!.Invoke(nil, nil))
        } finally {
            context.Unload()
        }
    }

    /// A generator that reads the constant value of a reduced-call receiver, like a regex
    /// generator reading `"pattern".Compile()`, must see the string literal G# was given.
    @Theory
    @InlineData(false)
    @InlineData(true)
    func ReducedExtensionCallWithLiteralReceiver_KeepsConstantForGenerators(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path}
        )
        let user = GsSyntaxTree.Parse(SourceText.From(`package App
import Fixture
shared class Program {
    public func Run() int32 -> "pattern".Compile()
}`, "Input.gs"))
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromFile(fixture.Path)).ToList(),
            []IIncrementalGenerator{ConstantReceiverGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                SourceText.From(file.GSharpSource, file.HintName)
            )
        )
        using let combined = GsCompilation(references, []GsSyntaxTree{user}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        VerifyIl(image.ToArray())
        let context = AssemblyLoadContext("constant-receiver-test", isCollectible: true)
        try {
            image.Position = 0
            let assembly = context.LoadFromStream(image)
            Assert.Equal(7, assembly.GetType("App.Program")!!.GetMethod("Run")!!.Invoke(nil, nil))
        } finally {
            context.Unload()
        }
    }

    /// Every projected witness must resolve, in Roslyn, to the method that G# bound; otherwise
    /// a semantic generator intercepts a different method (or none) than the one G# calls.
    @Theory
    @InlineData("concat", false)
    @InlineData("concat", true)
    @InlineData("abs", false)
    @InlineData("risky", false)
    @InlineData("route", false)
    @InlineData("route", true)
    @InlineData("keyword", false)
    @InlineData("always", false)
    @InlineData("configure", false)
    @InlineData("configure", true)
    @InlineData("add-openapi", false)
    @InlineData("add-openapi", true)
    @InlineData("add-openapi-class-receiver", false)
    @InlineData("typed-lambda", false)
    @InlineData("typed-lambda", true)
    @InlineData("lambda-return", false)
    @InlineData("lambda-receiver", false)
    @InlineData("lambda-receiver", true)
    @InlineData("explicit-interface", false)
    @InlineData("explicit-interface", true)
    @InlineData("cast-receiver", false)
    @InlineData("cast-receiver", true)
    @InlineData("same-signature-delegates", false)
    @InlineData("same-signature-delegates", true)
    @InlineData("widened-receiver", false)
    @InlineData("widened-receiver", true)
    @InlineData("nested-parameter", false)
    @InlineData("nested-parameter", true)
    func ProjectedWitnesses_ResolveToTheBoundMethod(shape string, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        let body = switch shape {
            case "concat": "func Run() string -> string.Concat(\"a\", \"b\")"
            case "abs": "func Run() int32 -> System.Math.Abs(-2)"
            case "risky": "func Run() int32 -> InvocationOverloads.Risky(2)"
            case "route": "func Run() {\n    let handler Func[string] = () -> \"ok\"\n    InvocationOverloads.Route(cast[Delegate](handler))\n}"
            case "keyword": `func Run() string -> $event.$class("ok")`
            case "always": "func Run() { ScopedApi.Always() }"
            case "configure": "class Holder { prop Builder StringBuilder -> StringBuilder() }\nfunc Run() int32 -> Holder().Builder.Configure((builder StringBuilder) -> { let _ = builder.Append(\"x\") })"
            case "add-openapi": "func Run() int32 {\n    let services IServices = Services()\n    return services.AddOpenApi((options OpenApiOptions) -> { })\n}"
            case "add-openapi-class-receiver": "func Run() int32 -> Services().AddOpenApi(\"v1\", (options OpenApiOptions) -> { })"
            case "typed-lambda": "func Run() int32 -> Overloads.Use((value int32) -> { })"
            case "lambda-return": "func Run() int32 -> Overloads.Make(() -> \"ok\")"
            case "lambda-receiver": "func Run() int32 -> ((value int32) -> { }).Tap()"
            case "explicit-interface": "func Run() int32 -> Pinger().Ping()"
            case "cast-receiver": "func Run() int32 -> cast[System.Collections.Generic.IEnumerable[int32]](System.Collections.Generic.List[int32]()).Measure()"
            case "same-signature-delegates": "func Run() int32 -> Overloads.Start(cast[Action](() -> { }))"
            case "widened-receiver": "func Run() int32 {\n    let value int32 = 3\n    return value.Mark()\n}"
            case "nested-parameter": "func Run() int32 -> Overloads.Count(System.Collections.Generic.Dictionary[string, int32]().Keys)"
            default: throw ArgumentOutOfRangeException(nameof(shape))
        }
        let source = "package App\nimport System\nimport System.Text\nimport Fixture\nimport GSharp.GeneratorHost.Tests\n" +
            body
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let checked_ = AssertWitnessesResolveToBoundMethods(
            compilation,
            []MetadataReference{
                MetadataReference.CreateFromFile(fixture.Path),
                MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location)
            }
        )
        Assert.Equal(1, checked_)
    }

    /// A call that no C# form resolves to the bound method gets no witness and a GS9211 note:
    /// the generator compilation sees the internal `Gauge.Size()` (through `InternalsVisibleTo`)
    /// and prefers it to the extension that G# bound.
    @Theory
    @InlineData(false)
    @InlineData(true)
    func ProjectedWitnesses_WithoutResolvingForm_AreOmitted(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        let source = "package App\nimport Fixture\nfunc Run() int32 -> Gauge().Size()"
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let projection = GsToCSharpProjection.ProjectToCSharp(
            compilation,
            CSharpProjectLoader.RuntimeReferences().Append(MetadataReference.CreateFromFile(fixture.Path)).ToList(),
            out _,
            out var notes
        )
        Assert.DoesNotContain("__GsgenInvocations", projection, StringComparison.Ordinal)
        let note = Assert.Single(notes)
        Assert.Equal("GS9211", note.Id)
        Assert.Equal(Microsoft.CodeAnalysis.DiagnosticSeverity.Info, note.Severity)
        Assert.Equal("Input.gs", note.Location.FileName)
    }

    private func AssertWitnessesResolveToBoundMethods(
        compilation GsCompilation,
        extraReferences IEnumerable[MetadataReference]
    ) int32 {
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        let type = typeof(GsToCSharpProjection).Assembly.GetType("GSharp.GeneratorHost.InvocationProjection")!!
        let targetsMethod = type.GetMethod(
            "BoundTargets",
            BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
        )!!
        let targets = cast[Dictionary[string, MethodInfo]](targetsMethod.Invoke(nil, []object? {compilation}))
        let tree = CSharpSyntaxTree.ParseText(projection, CSharpParseOptions(LanguageVersion.Latest))
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(tree)
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
            .AddReferences(extraReferences)
        let model = roslyn.GetSemanticModel(tree)
        var count = 0
        for invocation in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
            let comment = invocation
                .Expression
                .GetLastToken()
                .TrailingTrivia
                .FirstOrDefault((trivia SyntaxTrivia) -> trivia.IsKind(SyntaxKind.MultiLineCommentTrivia))
            let text = comment.ToString()
            if text.Length < 4 {
                continue
            }
            let key = text.Substring(2, text.Length - 4)
            Assert.True(targets.TryGetValue(key, out var expected), "No bound call for witness key " + key)
            if model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol resolved {
                Assert.Fail("Witness did not resolve: " + invocation.ToString())
                continue
            }
            let target IMethodSymbol = if resolved.ReducedFrom is {} from { from } else { resolved }
            let actual = target.OriginalDefinition.GetDocumentationCommentId()
            Assert.True(
                DocumentationIdProvider.GetDocumentationId(expected) == actual,
                invocation.ToString() +
                    " resolved to " +
                    actual +
                    ", but G# bound " +
                    DocumentationIdProvider.GetDocumentationId(expected)
            )
            count++
        }
        return count
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Projection_OmitsElidedConditionalCalls(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        let source = GsSyntaxTree.Parse(SourceText.From(`package App
import Fixture
func Run() {
    ScopedApi.Conditional()
    ScopedApi.Always()
}`, "Input.gs"))
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, fixture.Path}
        )
        using let compilation = GsCompilation(references, source){IsLibrary = true}
        Assert.DoesNotContain(compilation.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError)
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.DoesNotContain("ScopedApi.Conditional", projection, StringComparison.Ordinal)
        Assert.Contains("ScopedApi.Always", projection, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("async", false)
    @InlineData("interface", false)
    @InlineData("bodyless-interface", false)
    @InlineData("unmanaged", false)
    @InlineData("async-original", false)
    @InlineData("ref-original", false)
    @InlineData("scope-local", false)
    @InlineData("scope-imported", false)
    @InlineData("scope-same", false)
    @InlineData("scope-local", true)
    @InlineData("scope-imported", true)
    @InlineData("scope-same", true)
    @InlineData("nullable-return", false)
    @InlineData("nullable-return", true)
    @InlineData("nullable-parameter", false)
    @InlineData("nullable-parameter", true)
    @InlineData("nested-return", false)
    @InlineData("nested-return", true)
    @InlineData("nested-parameter", false)
    @InlineData("nested-parameter", true)
    @InlineData("nullable-safe", false)
    @InlineData("nullable-safe", true)
    @InlineData("conditional-contract", false)
    @InlineData("conditional-contract", true)
    @InlineData("conditional-imported", false)
    @InlineData("conditional-imported", true)
    @InlineData("conditional-target", false)
    @InlineData("conditional-target", true)
    func UnsupportedInterceptorSignatures_AreRejected(kind string, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let fixture = ScopedFixture()
        let source = if kind == "async-original" {
            `package App
shared class Origin { public async func Original(value int32) int32 -> value }
func Run() -> Origin.Original(2)`
        } else if kind == "scope-local" || kind == "scope-same" {
            `package App
import System
shared class Origin { public func Original(scoped value Span[int32]) int32 -> value.Length }
func Run(value Span[int32]) int32 -> Origin.Original(value)`
        } else if kind == "scope-imported" {
            `package App
import System
import Fixture
func Run(value Span[int32]) int32 -> ScopedApi.Scoped(value)`
        } else if kind == "nullable-return" {
            `package App
shared class Origin { public func Original() string -> "ok" }
func Run() string -> Origin.Original()`
        } else if kind == "nullable-parameter" {
            `package App
shared class Origin { public func Original(value string?) int32 -> 1 }
func Run() int32 -> Origin.Original(nil)`
        } else if kind == "conditional-contract" {
            `package App
shared class Origin {
    public func Original(@System.Diagnostics.CodeAnalysis.NotNullWhen(true) value string?) bool -> value != nil
}
func Run(value string?) int32 {
    if Origin.Original(value) { return value.Length }
    return 0
}`
        } else if kind == "conditional-imported" {
            `package App
import Fixture
func Run(value string?) int32 {
    if ScopedApi.Flow(value) { return value.Length }
    return 0
}`
        } else if kind == "conditional-target" {
            `package App
shared class Origin { public func Original(value string?) bool -> value != nil }
func Run(value string?) bool -> Origin.Original(value)`
        } else if kind == "nullable-safe" {
            `package App
shared class Origin { public func Original(value string) string? -> value }
func Run(value string) string? -> Origin.Original(value)`
        } else if kind == "nested-return" {
            `package App
import System.Collections.Generic
shared class Origin { public func Original(value List[string]) List[string] -> value }
func Run(value List[string]) List[string] -> Origin.Original(value)`
        } else if kind == "nested-parameter" {
            `package App
import System.Collections.Generic
shared class Origin { public func Original(value List[string?]) int32 -> 1 }
func Run(value List[string?]) int32 -> Origin.Original(value)`
        } else if kind == "ref-original" {
            `package App
shared class Origin {
    private var item int32
    public func Original(value int32) ref int32 { return ref item }
}
func Run() int32 -> Origin.Original(2)`
        } else {
            `package App
func Run() int32 -> System.Math.Abs(-2)`
        }
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = Assert.Single(user.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]())
        let key = InvocationInterception.Key(call)!!
        let attribute = "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n"
        let method = switch kind {
            case "async": "public async func Replace(value int32) int32 -> value"
            case "unmanaged": "@System.Runtime.InteropServices.UnmanagedCallersOnly\npublic func Replace(value int32) int32 -> value"
            case "interface": "func Replace(value int32) int32 { return value }"
            case "bodyless-interface": "func Replace(value int32) int32;"
            case "scope-local" or
                "scope-imported": "public func Replace(value System.Span[int32]) int32 -> value.Length"
            case "scope-same": "public func Replace(scoped value System.Span[int32]) int32 -> value.Length"
            case "nullable-return": "public func Replace() string? -> nil"
            case "nullable-parameter": "public func Replace(value string) int32 -> value.Length"
            case "conditional-contract" or "conditional-imported": "public func Replace(value string?) bool -> true"
            case "conditional-target": "public func Replace(@System.Diagnostics.CodeAnalysis.NotNullWhen(true) value string?) bool -> value != nil"
            case "nullable-safe": "public func Replace(value string?) string -> value ?? \"fallback\""
            case "nested-return": "public func Replace(value System.Collections.Generic.List[string]) System.Collections.Generic.List[string?] -> System.Collections.Generic.List[string?]()"
            case "nested-parameter": "public func Replace(value System.Collections.Generic.List[string]) int32 -> 1"
            default: "public func Replace(value int32) int32 -> value"
        }
        let interceptor = if kind == "interface" || kind == "bodyless-interface" {
            "package Generated\ninterface Interceptor[T] {\nshared {\n" + attribute + method + "\n}\n}"
        } else {
            "package Generated\nshared class Interceptor { " + attribute + method + " }"
        }
        let declaration = `package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute {
    init(version int32, data string) {}
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location, fixture.Path}
        )
        using let compilation = GsCompilation(
            references,
            user,
            GsSyntaxTree.Parse(SourceText.From(declaration, "Attribute.gs")),
            GsSyntaxTree.Parse(SourceText.From(interceptor, "Interceptor.gs"))
        ){IsLibrary = true}
        // #6696: the diagnostics query reports GS0650 without emitting, and Emit reports the same ones once.
        let queriedDiagnostics = compilation
            .GetDiagnostics()
            .Where((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == "GS0650")
            .ToArray()
        let queried = queriedDiagnostics
            .Select((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.ToString())
            .ToArray()
        // The query returns them stamped as the lowering phase, and Emit does not change that result.
        AssertEmitPhase(queriedDiagnostics)
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        AssertEmitPhase(queriedDiagnostics)
        Assert.Equal(
            queried,
            result
                .Diagnostics
                .Where((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == "GS0650")
                .Select((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.ToString())
                .ToArray()
        )
        if kind == "scope-same" || kind == "nullable-safe" {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            VerifyIl(image.ToArray())
            return
        }
        Assert.True(
            result.Diagnostics.Any((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == "GS0650"),
            string.Join("\n", result.Diagnostics)
        )
        if kind.StartsWith("nullable-", StringComparison.Ordinal) ||
            kind.StartsWith("nested-", StringComparison.Ordinal) {
            Assert.DoesNotContain(
                result.Diagnostics,
                (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError && diagnostic.Id != "GS0650"
            )
        }
        Assert.Equal(0, image.Length)
        if kind == "bodyless-interface" {
            Assert.Single(
                result.Diagnostics.Where((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == "GS0650")
            )
        }
    }

    private func AssertEmitPhase(diagnostics []GSharp.Core.CodeAnalysis.Diagnostic) {
        for diagnostic in diagnostics {
            Assert.Equal(GSharp.Core.CodeAnalysis.DiagnosticPhase.Emit, diagnostic.Phase)
        }
    }

    @Theory
    @InlineData("safe", false)
    @InlineData("safe", true)
    @InlineData("safe-top-level", false)
    @InlineData("safe-top-level", true)
    @InlineData("safe-imported", false)
    @InlineData("safe-imported", true)
    @InlineData("absent-imported", false)
    @InlineData("unsafe-imported", false)
    @InlineData("absent", false)
    @InlineData("unsafe", false)
    @InlineData("target-risky", false)
    @InlineData("target-risky-clean-imported", false)
    @InlineData("target-risky-clean-imported", true)
    @InlineData("both-risky", false)
    func RequiresDiagnostics_FollowTheEffectiveTarget(kind string, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let attributes = `@System.Diagnostics.CodeAnalysis.RequiresUnreferencedCode("trim")
@System.Diagnostics.CodeAnalysis.RequiresDynamicCode("aot")
@System.Diagnostics.CodeAnalysis.RequiresAssemblyFiles("files")
`
        let originalAttributes = if kind == "target-risky" { "" } else { attributes }
        let targetAttributes = if kind.StartsWith("target-risky", StringComparison.Ordinal) || kind == "both-risky" {
            attributes
        } else {
            ""
        }
        let imported = kind.EndsWith("-imported", StringComparison.Ordinal)
        let source = if kind == "target-risky-clean-imported" {
            "package App\nfunc Run() int32 -> System.Math.Abs(2)"
        } else if imported {
            "package App\nimport GSharp.GeneratorHost.Tests\nfunc Run() int32 -> InvocationOverloads.Risky(2)"
        } else {
            "package App\nshared class Origin {\n" +
                originalAttributes +
                "public func Original(value int32) int32 -> value\n}\nfunc Run() int32 -> Origin.Original(2)"
        }
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = Assert.Single(user.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]())
        let key = InvocationInterception.Key(call)!!
        let declaration = `package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute {
    init(version int32, data string) {}
}`
        let targetParameter = if kind.StartsWith("unsafe", StringComparison.Ordinal) {
            "value string"
        } else {
            "value int32"
        }
        let targetBody = if kind.StartsWith("unsafe", StringComparison.Ordinal) { "0" } else { "value" }
        let interceptor = "package Generated\nshared class Interceptor {\n" +
            "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
            key +
            "\")\n" +
            targetAttributes +
            "public func Replace(" +
            targetParameter +
            ") int32 -> " +
            targetBody +
            "\n}"
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        let trees = if kind.StartsWith("absent", StringComparison.Ordinal) {
            []GsSyntaxTree{user}
        } else {
            []GsSyntaxTree{
                user,
                GsSyntaxTree.Parse(SourceText.From(declaration, "Attribute.gs")),
                GsSyntaxTree.Parse(SourceText.From(interceptor, "Interceptor.gs"))
            }
        }
        using let compilation = GsCompilation(references, trees){
            IsLibrary = kind != "safe-top-level",
            EnableTrimAnalyzer = true,
            EnableAotAnalyzer = true,
            EnableSingleFileAnalyzer = true,
            SeverityOptions = GSharp.Core.CodeAnalysis.DiagnosticSeverityOptions().WithTreatWarningsAsErrors(true)
        }
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        if kind.StartsWith("safe", StringComparison.Ordinal) {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            VerifyIl(image.ToArray())
        } else {
            for id in[]string{"IL2026", "IL3050", "IL3002"} {
                Assert.Contains(
                    result.Diagnostics,
                    (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id == id && diagnostic.IsError
                )
            }
            Assert.False(result.Success)
        }
    }

    @Theory
    @InlineData("global", false)
    @InlineData("global", true)
    @InlineData("condition", false)
    @InlineData("condition", true)
    @InlineData("static", false)
    @InlineData("static", true)
    @InlineData("instance", false)
    @InlineData("instance", true)
    @InlineData("captured", false)
    @InlineData("captured", true)
    @InlineData("loop", false)
    @InlineData("loop", true)
    func InterceptedCall_InvalidatesReachableNarrowing(kind string, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = switch kind {
            case "global": `package App
var text string? = nil
func Run() int32 {
    text = "ok"
    let n = System.Math.Abs(-1)
    return text.Length + n
}
func Main() { let _ = Run() }`
            case "condition": `package App
var text string? = nil
func Run() bool {
    text = "ok"
    return System.Math.Abs(-1) > 0 && text.Length > 0
}
func Main() { let _ = Run() }`
            case "static": `package App
shared class State { public var Text string? = "ok" }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    let n = System.Math.Abs(-1)
    return text.Length + n
}
func Use() int32 -> Run(ref State.Text)`
            case "loop": `package App
shared class State { public var Text string? = "ok" }
shared class Calls { public func Touch(value int32) int32 -> value }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    var result int32 = 0
    for var i = 0; i < 2; i++ {
        let n = text.Length
        result = result + n
        let ignored = Calls.Touch(-1)
    }
    return result
}
func Use() int32 -> Run(ref State.Text)`
            case "captured": `package App
import System
shared class State { public var Callback Action? = nil }
func Run() int32 {
    var text string? = "ok"
    State.Callback = func() { text = nil }
    if text == nil { return 0 }
    let n = Math.Abs(-1)
    return text.Length + n
}`
            default: `package App
class Box { public var Item string? = nil }
shared class State { public var Box Box = Box{} }
func Run(ref text string?) int32 {
    if text == nil { return 0 }
    let n = System.Math.Abs(-1)
    return text.Length + n
}
func Use() int32 -> Run(ref State.Box.Item)`
        }
        let assignment = switch kind {
            case "global", "condition": "text = nil"
            case "static", "loop": "State.Text = nil"
            case "captured": "if State.Callback is {} callback { callback() }"
            default: "State.Box.Item = nil"
        }
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .First(
                (node GsCallExpressionSyntax) -> node
                    .Identifier
                    .ValueText == (if kind == "loop" { "Touch" } else { "Abs" })
            )
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let prefix = "package App\nshared class Interceptor {\n"
        let method = "public func Replace(value int32) int32 { " + assignment + "\n return value }\n}"
        let before = GsSyntaxTree.Parse(SourceText.From(prefix + method, "Interceptor.gs"))
        let interceptor = GsSyntaxTree.Parse(
            SourceText.From(
                prefix + "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n" + method,
                "Interceptor.gs"
            )
        )
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let original = GsCompilation(references, caller, declaration, before){
            IsLibrary = kind != "global" && kind != "condition"
        }
        using let originalImage = MemoryStream()
        let originalResult = original.Emit(originalImage)
        if kind == "captured" {
            Assert.Contains(originalResult.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
        } else {
            Assert.True(originalResult.Success, kind + ": " + string.Join("\n", originalResult.Diagnostics))
            VerifyIl(originalImage.ToArray())
        }
        using let changed = GsCompilation(references, caller, declaration, interceptor){
            IsLibrary = kind != "global" && kind != "condition"
        }
        using let image = MemoryStream()
        let result = changed.Emit(image)
        Assert.False(result.Success, kind + ": " + string.Join("\n", result.Diagnostics))
        let expected = result.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.Single(expected)
        Assert.Single(result.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError))
        Assert.Equal(0, image.Length)
        using let fork = original.Fork(before, interceptor)
        let actual = fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.Equal(
            expected.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start),
            actual.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start)
        )
        using let removed = fork.Fork(interceptor, before)
        let removedErrors = removed
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
            .ToArray()
        Assert.Equal(if kind == "captured" { 1 } else { 0 }, removedErrors.Length)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func FieldInitializerLambda_SeesInterceptedTransitiveEffects(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
class Box { public var Item string? = "ok" }
delegate Reader(ref text string?, box Box) int32;
shared class Calls { public func Touch(box Box) int32 -> 1 }
func Wrapper(box Box) int32 -> Calls.Touch(box)
class Holder {
    public var Read Reader = func(ref text string?, box Box) int32 {
        if text == nil { return 0 }
        Wrapper(box)
        return text.Length
    }
}
func Run(box Box) int32 -> Holder{}.Read(ref box.Item, box)`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .Single((node GsCallExpressionSyntax) -> node.Identifier.ValueText == "Touch")
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let method = "public func Replace(box Box) int32 { box.Item = nil\n return 1 }\n}"
        let before = GsSyntaxTree.Parse(
            SourceText.From("package App\nshared class Interceptor {\n" + method, "Interceptor.gs")
        )
        let after = GsSyntaxTree.Parse(
            SourceText.From(
                "package App\nshared class Interceptor {\n" +
                    "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
                    key +
                    "\")\n" +
                    method,
                "Interceptor.gs"
            )
        )
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let original = GsCompilation(references, caller, declaration, before){IsLibrary = true}
        using let originalImage = MemoryStream()
        let control = original.Emit(originalImage)
        Assert.True(control.Success, string.Join("\n", control.Diagnostics))
        using let changed = GsCompilation(references, caller, declaration, after){IsLibrary = true}
        using let image = MemoryStream()
        let result = changed.Emit(image)
        Assert.Contains(result.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158" && d.IsError)
        Assert.False(result.Success, string.Join("\n", result.Diagnostics))
        Assert.Equal(0, image.Length)
        using let fork = original.Fork(before, after)
        let forkDiagnostics = fork.GetDiagnostics()
        Assert.True(
            forkDiagnostics.Any((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158" && d.IsError),
            "Reuse: " +
                fork.IncrementalReuse?.Kind.ToString() +
                "/" +
                fork.IncrementalReuse?.MissDetail +
                "; diagnostics: " +
                string.Join("\n", forkDiagnostics)
        )
        using let removed = changed.Fork(after, before)
        Assert.DoesNotContain(
            removed.GetDiagnostics(),
            (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158" && d.IsError
        )
    }

    @Theory
    @InlineData("default")
    @InlineData("const")
    @InlineData("attribute")
    func MalformedConstantPosition_DoesNotBindBodyBeforeInterceptorDiscovery(kind string) {
        let body = `func(ref text string?, box Box) int32 {
            if text == nil { return 0 }
            Calls.Touch(box)
            return text.Length
        }`
        let declaration = switch kind {
            case "default": "class Holder { public func Method(read Reader = " + body + ") {} }"
            case "const": "shared class Holder { const Value int32 = " + body + " }"
            default: "@Marker(" + body + ") class Holder {}"
        }
        let source = `package App
import System
@Obsolete class Marked {}
class MarkerAttribute : Attribute { init(value object) {} }
class Box { public var Item string? = "ok" }
delegate Reader(ref text string?, box Box) int32;
shared class Calls { public func Touch(box Box) int32 -> 1 }
` + declaration
        let tree = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let compilation = GsCompilation(references, tree){IsLibrary = true}
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        Assert.False(result.Success)
        Assert.Contains(result.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError)
        Assert.DoesNotContain(result.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS9998")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func InterceptedCall_PreservesUnreachableLocalNarrowing(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
shared class State { public var Text string? = nil }
func Run(value string?) int32 {
    var local = value
    if local == nil { return 0 }
    let n = System.Math.Abs(-1)
    return local.Length + n
}`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .First((node GsCallExpressionSyntax) -> node.Identifier.ValueText == "Abs")
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let interceptor = GsSyntaxTree.Parse(
            SourceText.From(
                "package App\nshared class Interceptor {\n" +
                    "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
                    key +
                    "\")\n" +
                    "public func Replace(value int32) int32 { State.Text = nil\n return value }\n}",
                "Interceptor.gs"
            )
        )
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let compilation = GsCompilation(references, caller, declaration, interceptor){IsLibrary = true}
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        Assert.True(result.Success, string.Join("\n", result.Diagnostics))
        VerifyIl(image.ToArray())
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func InterceptedCall_InvalidatesRefAliasNarrowing(transitive bool, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
class Box { public var Item string? = "ok" }
shared class Calls { public func Touch(b Box) int32 -> 1 }
func Wrapper(b Box) int32 -> Calls.Touch(b)
func Run(ref s string?, b Box) int32 {
    if s == nil { return 0 }
    ` + (if transitive { "Wrapper(b)" } else { "Calls.Touch(b)" }) + `
    return s.Length
}`
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let touches = user
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .Where((call GsCallExpressionSyntax) -> call.Identifier.ValueText == "Touch")
            .ToArray()
        let touch = if transitive { touches[0] } else { touches[touches.Length - 1] }
        let key = InvocationInterception.Key(touch)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let interceptor = GsSyntaxTree.Parse(
            SourceText.From(
                "package App\nshared class Interceptor {\n" +
                    "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
                    key +
                    "\")\n" +
                    "public func Replace(b Box) int32 { b.Item = nil\n return 1 }\n}",
                "Interceptor.gs"
            )
        )
        using let original = GsCompilation([]GsSyntaxTree{user, declaration}){IsLibrary = true}
        using let originalImage = MemoryStream()
        let originalResult = original.Emit(originalImage)
        Assert.True(originalResult.Success, string.Join("\n", originalResult.Diagnostics))
        VerifyIl(originalImage.ToArray())
        using let changed = GsCompilation([]GsSyntaxTree{user, declaration, interceptor}){IsLibrary = true}
        using let image = MemoryStream()
        let result = changed.Emit(image)
        Assert.False(result.Success, string.Join("\n", result.Diagnostics))
        let errors = result.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.True(errors.Length == 1, string.Join("\n", result.Diagnostics))
        let error = errors[0]
        Assert.Equal("Length", error.Location.Text!!.ToString(error.Location.Span))
        Assert.Equal(0, image.Length)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TopLevelInterceptor_InvalidatesRefAliasNarrowing(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
class Box { public var Item string? = "ok" }
shared class Calls { public func Touch(b Box) int32 -> 1 }
let f = func(ref s string?, b Box) int32 {
    if s == nil { return 0 }
    Calls.Touch(b)
    return s.Length
}`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .First((node GsCallExpressionSyntax) -> node.Identifier.ValueText == "Touch")
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let prefix = "package App\nshared class Interceptor {\n"
        let method = "public func Replace(b Box) int32 { b.Item = nil\n return 1 }\n}"
        let before = GsSyntaxTree.Parse(SourceText.From(prefix + method, "Interceptor.gs"))
        let after = GsSyntaxTree.Parse(
            SourceText.From(
                prefix + "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n" + method,
                "Interceptor.gs"
            )
        )
        using let original = GsCompilation([]GsSyntaxTree{caller, declaration, before})
        using let image = MemoryStream()
        let baseline = original.Emit(image)
        Assert.True(baseline.Success, string.Join("\n", baseline.Diagnostics))
        using let fork = original.Fork(before, after)
        using let fresh = GsCompilation([]GsSyntaxTree{caller, declaration, after})
        let expected = fresh
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
            .ToArray()
        let actual = fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.True(expected.Length == 1, string.Join("\n", fresh.GetDiagnostics()))
        Assert.Equal(
            expected.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start),
            actual.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start)
        )
        using let removed = fork.Fork(after, before)
        Assert.DoesNotContain(removed.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func IncrementalInterceptorMapping_RefreshesTransitiveNarrowing(handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
class Box { public var Item string? = "ok" }
shared class Calls { public func Touch(b Box) int32 -> 1 }
func Wrapper(b Box) int32 -> Calls.Touch(b)
func Run(ref s string?, b Box) int32 {
    if s == nil { return 0 }
    Wrapper(b)
    return s.Length
}`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller
            .Root
            .DescendantNodesAndSelf()
            .OfType[GsCallExpressionSyntax]()
            .First((node GsCallExpressionSyntax) -> node.Identifier.ValueText == "Touch")
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let method = "public func Replace(b Box) int32 { b.Item = nil\n return 1 }\n}"
        let prefix = "package App\nshared class Interceptor {\n"
        let before = GsSyntaxTree.Parse(SourceText.From(prefix + method, "Interceptor.gs"))
        let after = GsSyntaxTree.Parse(
            SourceText.From(
                prefix + "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n" + method,
                "Interceptor.gs"
            )
        )
        using let original = GsCompilation([]GsSyntaxTree{caller, declaration, before}){IsLibrary = true}
        Assert.DoesNotContain(original.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
        using let fork = original.Fork(before, after)
        using let fresh = GsCompilation([]GsSyntaxTree{caller, declaration, after}){IsLibrary = true}
        let expected = fresh
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
            .ToArray()
        let actual = fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158").ToArray()
        Assert.Single(expected)
        Assert.Equal(
            expected.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start),
            actual.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start)
        )
        using let removed = fork.Fork(after, before)
        Assert.DoesNotContain(removed.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "GS0158")
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func ConvertedCall_UsesInterceptorForRequiresDiagnostics(riskyTarget bool, handles bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let risk = "@System.Diagnostics.CodeAnalysis.RequiresDynamicCode(\"aot\")\n"
        let source = "package App\nshared class Origin {\n" +
            (if riskyTarget { "" } else { risk }) +
            "public func Original() int32 -> 1\n}\nfunc Run(flag bool) int64 { return if flag { Origin.Original() } else { 0 } }"
        let user = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let key = InvocationInterception.Key(
            Assert.Single(user.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]())
        )!!
        let declaration = `package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`
        let interceptor = "package Generated\nshared class Interceptor {\n" +
            "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
            key +
            "\")\n" +
            (if riskyTarget { risk } else { "" }) +
            "public func Replace() int32 -> 2\n}"
        using let compilation = GsCompilation(
            []GsSyntaxTree{
                user,
                GsSyntaxTree.Parse(SourceText.From(declaration, "Attribute.gs")),
                GsSyntaxTree.Parse(SourceText.From(interceptor, "Interceptor.gs"))
            }
        ){
            IsLibrary = true,
            EnableAotAnalyzer = true,
            SeverityOptions = GSharp.Core.CodeAnalysis.DiagnosticSeverityOptions().WithTreatWarningsAsErrors(true)
        }
        using let image = MemoryStream()
        let result = compilation.Emit(image)
        let warnings = result.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050").ToArray()
        if riskyTarget {
            Assert.False(result.Success)
            Assert.Single(warnings)
            Assert.True(warnings[0].IsError)
            Assert.All(
                result.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError),
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> Assert.Equal("IL3050", d.Id)
            )
        } else {
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            Assert.Empty(warnings)
            VerifyIl(image.ToArray())
        }
    }

    @Theory
    @InlineData("ref")
    @InlineData("out")
    @InlineData("in")
    func ProjectedDelegateArgument_PreservesParameterModifiers(modifier string) {
        let source = "package App\nimport System\nimport GSharp.GeneratorHost.Tests\n" +
            "delegate Handler(" +
            modifier +
            " slot int32);\n" +
            "func Run() {\n    let handler Handler = (" +
            modifier +
            " id int32) -> { " +
            (if modifier == "out" { "id = 1" } else { "let _ = id" }) +
            " }\n    InvocationOverloads.Route(cast[Delegate](handler))\n}"
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.Contains("InvocationOverloads.Route", projection, StringComparison.Ordinal)
        Assert.Contains(modifier + " int id", projection, StringComparison.Ordinal)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(CSharpSyntaxTree.ParseText(projection))
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
            .AddReferences(MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location))
        Assert.DoesNotContain(
            roslyn.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
    }

    @Theory
    @InlineData("xs ...int32", "xs.Length", "int32")
    @InlineData("scoped ref value int32", "{ value = 1 }", "")
    func ProjectedDelegateArgument_OmitsUnsupportedParameterContracts(parameters string, body string, result string) {
        let source = "package App\nimport System\nimport GSharp.GeneratorHost.Tests\n" +
            "delegate Handler(" +
            parameters +
            ") " +
            result +
            ";\n" +
            "func Run() {\n    let handler Handler = (" +
            parameters +
            ") -> " +
            body +
            "\n    InvocationOverloads.Route(cast[Delegate](handler))\n}"
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.DoesNotContain("InvocationOverloads.Route", projection, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("edit")
    @InlineData("add")
    @InlineData("remove")
    @InlineData("retarget")
    @InlineData("duplicate")
    @InlineData("signature")
    func IncrementalInterceptorEdit_RefreshesCallerDiagnostics(kind string) {
        let source = `package App
shared class Origin { public func Original(value int32) int32 -> value }
func First() int32 -> Origin.Original(1)
func Second() int32 -> Origin.Original(2)`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let calls = caller.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]().ToArray()
        let first = InvocationInterception.Key(calls[0])!!
        let second = InvocationInterception.Key(calls[1])!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let location = (key string) -> "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n"
        let risk = "@System.Diagnostics.CodeAnalysis.RequiresDynamicCode(\"aot\")\n"
        let beforeAttributes = switch kind {
            case "edit": location(first)
            case "add": risk
            case "remove", "duplicate", "signature": location(first) + risk
            default: location(second) + risk
        }
        let afterAttributes = switch kind {
            case "edit": location(first) + risk
            case "add": location(first) + risk
            case "remove": risk
            default: location(first) + risk
        }
        let wrap = (attributes string) -> "package Generated\nshared class Interceptor {\n" +
            attributes +
            "public func Replace(value int32) int32 -> value\n}"
        let before = GsSyntaxTree.Parse(SourceText.From(wrap(beforeAttributes), "Interceptor.gs"))
        var afterSource = wrap(afterAttributes)
        if kind == "duplicate" {
            afterSource = afterSource.Replace(
                "\n}",
                "\n" + location(first) + "public func Other(value int32) int32 -> value\n}"
            )
        } else if kind == "signature" {
            afterSource = afterSource.Replace("value int32) int32 -> value", "value string) int32 -> 0")
        }
        let after = GsSyntaxTree.Parse(SourceText.From(afterSource, "Interceptor.gs"))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let original = GsCompilation(references, caller, declaration, before){
            IsLibrary = true,
            EnableAotAnalyzer = true,
            SeverityOptions = GSharp.Core.CodeAnalysis.DiagnosticSeverityOptions().WithTreatWarningsAsErrors(true)
        }
        let beforeDiagnostics = original
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
            .ToArray()
        Assert.Equal(
            if kind == "remove" || kind == "retarget" || kind == "duplicate" || kind == "signature" { 1 } else { 0 },
            beforeDiagnostics.Length
        )
        using let fork = original.Fork(before, after)
        let actual = fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050").ToArray()
        Assert.Equal(
            GSharp.Core.CodeAnalysis.Compilation.IncrementalReuseKind.MemberLevelReuse,
            fork.IncrementalReuse!!.Kind
        )
        Assert.True(fork.IncrementalReuse!!.DependentBodyCount > 0)
        using let fresh = GsCompilation(references, caller, declaration, after){
            IsLibrary = true,
            EnableAotAnalyzer = true,
            SeverityOptions = GSharp.Core.CodeAnalysis.DiagnosticSeverityOptions().WithTreatWarningsAsErrors(true)
        }
        let expected = fresh
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
            .ToArray()
        Assert.Equal(
            if kind == "remove" || kind == "duplicate" || kind == "signature" { 0 } else { 1 },
            expected.Length
        )
        Assert.Equal(
            expected.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start),
            actual.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start)
        )
        Assert.All(actual, (d GSharp.Core.CodeAnalysis.Diagnostic) -> Assert.True(d.IsError))
        if kind == "add" {
            let removed = GsSyntaxTree.Parse(SourceText.From(wrap(risk), "Interceptor.gs"))
            using let secondFork = fork.Fork(after, removed)
            Assert.DoesNotContain(
                secondFork.GetDiagnostics(),
                (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050"
            )
        }
    }

    @Fact
    func IncrementalInterceptorEdit_RebindsDeclarationInitializers() {
        let source = `package App
shared class Origin { public func Original(value int32) int32 -> value }
var result = Origin.Original(1)`
        let caller = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let call = caller.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]().Single()
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let risk = "@System.Diagnostics.CodeAnalysis.RequiresDynamicCode(\"aot\")\n"
        let location = "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" + key + "\")\n"
        let wrap = (attributes string) -> "package Generated\nshared class Interceptor {\n" +
            attributes +
            "public func Replace(value int32) int32 -> value\n}"
        let before = GsSyntaxTree.Parse(SourceText.From(wrap(risk), "Interceptor.gs"))
        let after = GsSyntaxTree.Parse(SourceText.From(wrap(location + risk), "Interceptor.gs"))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let original = GsCompilation(references, caller, declaration, before){
            IsLibrary = true,
            EnableAotAnalyzer = true
        }
        Assert.DoesNotContain(original.GetDiagnostics(), (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
        using let fork = original.Fork(before, after)
        using let fresh = GsCompilation(references, caller, declaration, after){
            IsLibrary = true,
            EnableAotAnalyzer = true
        }
        let expected = Assert.Single(
            fresh.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
        )
        let actual = Assert.Single(
            fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
        )
        Assert.Equal(expected.Location.Span.Start, actual.Location.Span.Start)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func IncrementalCallerFileEdit_RefreshesLocationIdentity(targetNewFile bool) {
        let source = `package App
shared class Origin { public func Original(value int32) int32 -> value }
func First() int32 -> Origin.Original(1)
func Other() int32 -> 0`
        let before = GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))
        let after = GsSyntaxTree.Parse(SourceText.From(source.Replace("-> 0", "-> 1"), "Input.gs"))
        let targetTree = if targetNewFile { after } else { before }
        let call = targetTree.Root.DescendantNodesAndSelf().OfType[GsCallExpressionSyntax]().Single()
        let key = InvocationInterception.Key(call)!!
        let declaration = GsSyntaxTree.Parse(SourceText.From(`package System.Runtime.CompilerServices
import System
class InterceptsLocationAttribute : Attribute { init(version int32, data string) {} }`, "Attribute.gs"))
        let interceptor = GsSyntaxTree.Parse(
            SourceText.From(
                "package Generated\nshared class Interceptor {\n" +
                    "@System.Runtime.CompilerServices.InterceptsLocation(1, \"" +
                    key +
                    "\")\n" +
                    "@System.Diagnostics.CodeAnalysis.RequiresDynamicCode(\"aot\")\n" +
                    "public func Replace(value int32) int32 -> value\n}",
                "Interceptor.gs"
            )
        )
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let original = GsCompilation(references, before, declaration, interceptor){
            IsLibrary = true,
            EnableAotAnalyzer = true
        }
        let originalDiagnostics = original
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
            .ToArray()
        Assert.Equal(if targetNewFile { 0 } else { 1 }, originalDiagnostics.Length)
        using let fork = original.Fork(before, after)
        let actual = fork.GetDiagnostics().Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050").ToArray()
        using let fresh = GsCompilation(references, after, declaration, interceptor){
            IsLibrary = true,
            EnableAotAnalyzer = true
        }
        let expected = fresh
            .GetDiagnostics()
            .Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Id == "IL3050")
            .ToArray()
        Assert.Equal(if targetNewFile { 1 } else { 0 }, expected.Length)
        Assert.Equal(
            expected.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start),
            actual.Select((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.Location.Span.Start)
        )
    }

    @Fact
    func ProjectedDelegateArgument_ResolvesTheBoundOverload() {
        let source = `package App
import System
import GSharp.GeneratorHost.Tests
func Run() {
    let handler Func[string] = () -> "ok"
    InvocationOverloads.Route(cast[Delegate](handler))
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        let tree = CSharpSyntaxTree.ParseText(projection)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .AddSyntaxTrees(tree)
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
            .AddReferences(MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location))
        let call = Assert.Single(
            tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax](),
            (invocation InvocationExpressionSyntax) -> invocation
                .Expression
                .ToString()
                .Contains("InvocationOverloads.Route")
        )
        let method = Assert.IsAssignableFrom[IMethodSymbol](roslyn.GetSemanticModel(tree).GetSymbolInfo(call).Symbol)
        Assert.Equal("System.Delegate", method.Parameters[0].Type.ToDisplayString())
    }

    @Fact
    func VariantDelegateAlias_ProjectsTheDeclaredDelegateType() {
        let source = `package App
import System
import GSharp.GeneratorHost.Tests
func Run() {
    let handler Func[object, string] = (value object) -> "ok"
    let variant Func[string, string] = handler
    InvocationOverloads.Route(cast[Delegate](variant))
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.Contains("InvocationOverloads.Route", projection, StringComparison.Ordinal)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(CSharpSyntaxTree.ParseText(projection))
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
            .AddReferences(MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location))
        Assert.DoesNotContain(
            roslyn.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
    }

    @Fact
    func ExplicitVariantDelegateCast_PreservesTheInnerType() {
        let source = `package App
import System
import GSharp.GeneratorHost.Tests
func Run() {
    let handler Func[object, string] = (value object) -> "ok"
    InvocationOverloads.Route(cast[Delegate](cast[Func[string, string]](handler)))
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        let tree = CSharpSyntaxTree.ParseText(projection)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(tree)
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
            .AddReferences(MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location))
        Assert.DoesNotContain(
            roslyn.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
        let call = Assert.Single(
            tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax](),
            (invocation InvocationExpressionSyntax) -> invocation
                .Expression
                .ToString()
                .Contains("InvocationOverloads.Route")
        )
        let cast_ = Assert.Single(
            call.DescendantNodes().OfType[CastExpressionSyntax](),
            (expression CastExpressionSyntax) -> expression.Type.ToString().Contains("Func")
        )
        Assert.Equal(
            "System.Func<string, string>",
            roslyn.GetSemanticModel(tree).GetTypeInfo(cast_.Type).Type!!.ToDisplayString()
        )
    }

    @Fact
    func Projection_AvoidsUserNamespaceCollision() {
        let first = GsSyntaxTree.Parse(SourceText.From(`package __GsgenInvocations
class User {}`, "First.gs"))
        let second = GsSyntaxTree.Parse(SourceText.From(`package App
import System
func Run() string -> string.Concat("a", "b")`, "Second.gs"))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let compilation = GsCompilation(references, first, second){IsLibrary = true}
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.Equal(projection, GsToCSharpProjection.ProjectToCSharp(compilation))
        Assert.Contains("System.String.Concat", projection, StringComparison.Ordinal)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(CSharpSyntaxTree.ParseText(projection))
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
        Assert.DoesNotContain(
            roslyn.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
    }

    @Fact
    func Projection_AvoidsUserTypeAndQualifiedNamespaceCollisions() {
        let source = GsSyntaxTree.Parse(SourceText.From(`package App
import System
func Run() string -> string.Concat("a", "b")`, "Input.gs"))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let compilation = GsCompilation(references, source){IsLibrary = true}
        let stub = "internal class __GsgenInvocations {}\nnamespace __GsgenInvocations1.Inner {}\n"
        let type = typeof(GsToCSharpProjection).Assembly.GetType("GSharp.GeneratorHost.InvocationProjection")!!
        let append = type.GetMethod(
            "Append",
            BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic,
            []Type{typeof(GsCompilation), typeof(string)}
        )!!
        let projection = cast[string](append.Invoke(nil, []object? {compilation, stub}))
        Assert.Contains("namespace __GsgenInvocations2.Site0", projection, StringComparison.Ordinal)
        let roslyn = CSharpCompilation
            .Create("Projection")
            .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .AddSyntaxTrees(CSharpSyntaxTree.ParseText(projection))
            .AddReferences(CSharpProjectLoader.RuntimeReferences())
        Assert.DoesNotContain(
            roslyn.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
        )
    }

    @Fact
    func PointerArguments_AreNotProjectedIntoSafeCSharp() {
        let source = `package App
import GSharp.GeneratorHost.Tests
unsafe func Run(value *int32) int32 -> InvocationOverloads.Pointer(value)`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        Assert.DoesNotContain(
            compilation.GetDiagnostics(),
            (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
        )
        Assert.DoesNotContain(
            "InvocationOverloads.Pointer",
            GsToCSharpProjection.ProjectToCSharp(compilation),
            StringComparison.Ordinal
        )
    }

    @Fact
    func HandlerParameterAttributes_AreNotProjectedAsAnUnannotatedLambda() {
        let source = `package App
import System
import System.ComponentModel
import GSharp.GeneratorHost.Tests
func Handler(@Description("metadata") value string) string -> value
func Run() {
    let handler Func[string, string] = Handler
    InvocationOverloads.Route(cast[Delegate](handler))
}`
        using let references = ReferenceResolver.WithReferences(
            []string{
                typeof(string).Assembly.Location,
                typeof(System.ComponentModel.DescriptionAttribute).Assembly.Location,
                typeof(InvocationOverloads).Assembly.Location
            }
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.DoesNotContain("InvocationOverloads.Route", projection, StringComparison.Ordinal)
        let optional = source.Replace("@Description(\"metadata\") value string", "value string = \"fallback\"")
        using let optionalCompilation = GsCompilation(
            references,
            GsSyntaxTree.Parse(SourceText.From(optional, "Input.gs"))
        ){IsLibrary = true}
        Assert.DoesNotContain(
            "InvocationOverloads.Route",
            GsToCSharpProjection.ProjectToCSharp(optionalCompilation),
            StringComparison.Ordinal
        )
        let plain = source
            .Replace("@Description(\"metadata\") ", "")
            .Replace(
                "let handler Func[string, string] = Handler",
                "let handler Func[string, string] = (value string) -> value"
            )
        using let plainCompilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(plain, "Input.gs"))){
            IsLibrary = true
        }
        Assert.Contains(
            "InvocationOverloads.Route",
            GsToCSharpProjection.ProjectToCSharp(plainCompilation),
            StringComparison.Ordinal
        )
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func Projection_OmitsInaccessibleNestedDelegateArguments(handles bool, privateContainer bool) {
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        let source = `package App
import System
import GSharp.GeneratorHost.Tests
class Container {
    private class Payload { }
    func Run() {
        let handler Func[Payload] = () -> Payload()
        InvocationOverloads.Route(cast[Delegate](handler))
    }
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        for accessible in[]bool{false, true} {
            let nested = if privateContainer {
                source
                    .Replace("private class Payload { }", "private class Hidden { public class Payload { } }")
                    .Replace("Func[Payload]", "Func[Hidden.Payload]")
                    .Replace("-> Payload()", "-> Hidden.Payload()")
            } else {
                source
            }
            let input = if accessible {
                nested
                    .Replace("private class Payload", "public class Payload")
                    .Replace("private class Hidden", "public class Hidden")
            } else {
                nested
            }
            using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(input, "Input.gs"))){
                IsLibrary = true
            }
            Assert.DoesNotContain(
                compilation.GetDiagnostics(),
                (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError
            )
            let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
            if accessible {
                Assert.Contains("InvocationOverloads.Route", projection, StringComparison.Ordinal)
            } else {
                Assert.DoesNotContain("InvocationOverloads.Route", projection, StringComparison.Ordinal)
            }
            let roslyn = CSharpCompilation
                .Create("Projection")
                .WithOptions(CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
                .AddSyntaxTrees(CSharpSyntaxTree.ParseText(projection))
                .AddReferences(CSharpProjectLoader.RuntimeReferences())
                .AddReferences(MetadataReference.CreateFromFile(typeof(InvocationOverloads).Assembly.Location))
            Assert.DoesNotContain(
                roslyn.GetDiagnostics(),
                (diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error
            )
        }
    }

    @Fact
    func Projection_OmitsOpenDelegateTypesAndMethodGroups() {
        let source = `package App
import System
import GSharp.GeneratorHost.Tests
func Handler(value object) string -> value.ToString()
func Generic[T](value T) {
    let handler Func[T] = () -> value
    Delegate.Combine(handler, handler)
}
func MismatchedGroup() {
    let handler Func[string, string] = Handler
    InvocationOverloads.Route(cast[Delegate](handler))
}`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.DoesNotContain("System.Delegate.Combine", projection, StringComparison.Ordinal)
        Assert.DoesNotContain("InvocationOverloads.Route", projection, StringComparison.Ordinal)
        let closed = source
            .Replace("func Generic[T](value T)", "func Generic(value string)")
            .Replace("Func[T]", "Func[string]")
        using let closedCompilation = GsCompilation(
            references,
            GsSyntaxTree.Parse(SourceText.From(closed, "Input.gs"))
        ){IsLibrary = true}
        Assert.Contains(
            "System.Delegate.Combine",
            GsToCSharpProjection.ProjectToCSharp(closedCompilation),
            StringComparison.Ordinal
        )
    }

    @Fact
    func Projection_EscapesKeywordMethodNames() {
        let source = `package App
import GSharp.GeneratorHost.Tests
func Run() string -> $event.$class("ok")`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.Contains("@event.@class", projection, StringComparison.Ordinal)
        Assert.Empty(
            CSharpSyntaxTree
                .ParseText(projection)
                .GetDiagnostics()
                .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
        )
    }

    @Fact
    func Projection_OmitsUnparseableTypeWitnesses() {
        let source = `package App
import GSharp.GeneratorHost.Tests
func Run(value $event) int32 -> InvocationOverloads.TypeArg(value)`
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(InvocationOverloads).Assembly.Location}
        )
        using let compilation = GsCompilation(references, GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){
            IsLibrary = true
        }
        let diagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(diagnostics, (diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.IsError)
        let projection = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.DoesNotContain("InvocationOverloads.TypeArg", projection, StringComparison.Ordinal)
        Assert.Empty(
            CSharpSyntaxTree
                .ParseText(projection)
                .GetDiagnostics()
                .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
        )
    }

    @Fact
    func UnmappedLocation_DoesNotDiscardFollowingGeneratedDocuments() {
        let result = GeneratorRunner.Run(
            "",
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{UnmappedGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Single(result.GeneratorDiagnostics.Where((diagnostic Diagnostic) -> diagnostic.Id == "GS9210"))
        Assert.Equal("Good.g.cs", Assert.Single(result.Documents).HintName)
    }

    @Fact
    func InterceptionIdentity_IsIndependentOfSourceDirectory() {
        Assert.Equal[uint8](CompileAt("first/Input.gs"), CompileAt("second/Input.gs"))
    }

    private func CompileAt(path string) []uint8 {
        let source = `package App
import System
shared class Program {
    public func Run() string -> string.Concat("a", "b")
}`
        let user = GsSyntaxTree.Parse(SourceText.From(source, path))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let input = GsCompilation(references, user){IsLibrary = true}
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{ProbeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) ->
            GsSyntaxTree.Parse(SourceText.From(file.GSharpSource, file.HintName))
        )
        using let combined = GsCompilation(references, []GsSyntaxTree{user}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        combined.DebugInformation = DebugInformationOptions{Deterministic: true}
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        return image.ToArray()
    }

    @Fact
    func InvocationProjection_OrderIsIndependentOfSourceDirectories() {
        Assert.Equal(ProjectionAt("z/A.gs", "a/B.gs"), ProjectionAt("a/A.gs", "z/B.gs"))
    }

    private func ProjectionAt(firstPath string, secondPath string) string {
        let first = GsSyntaxTree.Parse(SourceText.From(`package A
import System
func Run() string -> string.Concat("a", "b")`, firstPath))
        let second = GsSyntaxTree.Parse(SourceText.From(`package B
import System
func Run() string -> string.Concat("c", "d")`, secondPath))
        using let references = ReferenceResolver.WithReferences([]string{typeof(string).Assembly.Location})
        using let compilation = GsCompilation(references, first, second){IsLibrary = true}
        return GsToCSharpProjection.ProjectToCSharp(compilation)
    }

    @Fact
    func AmbiguousLocation_FailsInsteadOfInterceptingBothCalls() {
        let source = `package App
import System
Console.WriteLine(string.Concat(Console.ReadLine(), Console.ReadLine()))
`
        let first = GsSyntaxTree.Parse(SourceText.From(source, "first/Input.gs"))
        let second = GsSyntaxTree.Parse(SourceText.From(source, "second/Input.gs"))
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(string).Assembly.Location, typeof(Console).Assembly.Location}
        )
        using let input = GsCompilation(references, first, second)
        let result = GeneratorHostRunner.Run(
            input,
            CSharpProjectLoader.RuntimeReferences(),
            []IIncrementalGenerator{ProbeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) ->
            GsSyntaxTree.Parse(SourceText.From(file.GSharpSource, file.HintName))
        )
        using let single = GsCompilation(references, []GsSyntaxTree{first}.Concat(generated).ToArray())
        using let singleImage = MemoryStream()
        let singleResult = single.Emit(singleImage)
        Assert.True(singleResult.Success, string.Join("\n", singleResult.Diagnostics))
        using let combined = GsCompilation(references, []GsSyntaxTree{first, second}.Concat(generated).ToArray())
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        let error = Assert.Single(
            emitted.Diagnostics.Where((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0650" && item.IsError)
        )
        Assert.Contains("more than one call", error.Message, StringComparison.Ordinal)
        Assert.Equal(0, image.Length)
    }

    @Fact
    func Projection_SkipsGenericDeclaringTypes() {
        let source = `package App
import System
import System.Collections.Generic
func Run() string {
    let comparison Comparison[string] = (left string, right string) -> 0
    let comparer = Comparer[string].Create(comparison)
    return string.Concat("a", "b")
}`
        using let compilation = GsCompilation(GsSyntaxTree.Parse(SourceText.From(source, "Input.gs"))){IsLibrary = true}
        let projected = GsToCSharpProjection.ProjectToCSharp(compilation)
        Assert.Contains("global::System.String.Concat", projected, StringComparison.Ordinal)
        let errors = CSharpSyntaxTree
            .ParseText(projected)
            .GetDiagnostics()
            .Where(
                (diagnostic Diagnostic) ->
                diagnostic.Severity == DiagnosticSeverity.Error
            )
            .ToArray()
        Assert.Empty(errors)
    }

    private func VerifyIl(image []uint8) {
        var root DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
        while root != nil && !File.Exists(Path.Combine(root.FullName, ".config", "dotnet-tools.json")) {
            root = root.Parent
        }
        Assert.NotNull(root)
        let directory = Directory.CreateTempSubdirectory("gs_interceptor_").FullName
        try {
            let assembly = Path.Combine(directory, "interceptor.dll")
            File.WriteAllBytes(assembly, image)
            let psi = ProcessStartInfo("dotnet"){
                WorkingDirectory = root!!.FullName,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            psi.ArgumentList.Add("ilverify")
            psi.ArgumentList.Add(assembly)
            psi.ArgumentList.Add("-s")
            psi.ArgumentList.Add("System.Private.CoreLib")
            for reference in Directory.EnumerateFiles(
                Path.GetDirectoryName(typeof(object).Assembly.Location)!!,
                "*.dll"
            ) {
                psi.ArgumentList.Add("-r")
                psi.ArgumentList.Add(reference)
            }
            using let process = Process.Start(psi)!!
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            if !process.WaitForExit(30_000) {
                process.Kill(entireProcessTree: true)
                throw TimeoutException("ILVerify did not finish in 30 seconds.")
            }
            Assert.True(process.ExitCode == 0, stdout.Result + stderr.Result)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    private class ScopedFixture : IDisposable {
        private let directory string = Directory.CreateTempSubdirectory("gs_scoped_").FullName

        init() {
            let tree = CSharpSyntaxTree.ParseText(
                "#nullable enable\n[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"GsgenStubs\")]\nnamespace Fixture { public static class ScopedApi { public static int Scoped(scoped System.Span<int> value) => value.Length; public static bool Flow([System.Diagnostics.CodeAnalysis.NotNullWhen(true)] string? value) => value != null; [System.Diagnostics.Conditional(\"NEVER_DEFINED_GSGEN\")] public static void Conditional() {} public static void Always() {} } public class Api<T> { public static int Consume(T value) => 0; } public static class Setup { public static int Configure(this System.Text.StringBuilder target, string name) => 1; public static int Configure(this System.Text.StringBuilder target, System.Action<System.Text.StringBuilder> configure) => 2; public static int Configure(this System.Text.StringBuilder target, string name, System.Action<System.Text.StringBuilder> configure) => 3; } public static class Overloads { public static int Use(System.Action<int> handler) => 1; public static int Use(System.Action<string> handler) => 2; public static int Make(System.Func<int> factory) => 1; public static int Make(System.Func<string> factory) => 2; public static int Tap(this System.Action<int> handler) => 3; public static int Measure(this System.Collections.Generic.List<int> values) => 1; public static int Measure(this System.Collections.Generic.IEnumerable<int> values) => 2; public static int Start(System.Action handler) => 1; public static int Start(System.Threading.ThreadStart handler) => 2; public static int Mark(this long value) => 3; public static int Compile(this string pattern) => -1; public static int Count(System.Collections.Generic.Dictionary<string, int>.KeyCollection keys) => keys.Count; } public class Gauge { internal int Size() => 1; } public static class GaugeExtensions { public static int Size(this Gauge gauge) => 2; } public interface IPing { int Ping(); } public class Pinger : IPing { int IPing.Ping() => 1; } public static class PingExtensions { public static int Ping(this IPing target) => 2; } public interface IServices {} public class Services : IServices {} public class OpenApiOptions {} public static class OpenApi { public static int AddOpenApi(this IServices services) => 1; public static int AddOpenApi(this IServices services, string documentName) => 2; public static int AddOpenApi(this IServices services, System.Action<OpenApiOptions> configureOptions) => 3; public static int AddOpenApi(this IServices services, string documentName, System.Action<OpenApiOptions> configureOptions) => 4; } }"
            )
            let compilation = CSharpCompilation.Create(
                "ScopedFixture",
                []Microsoft.CodeAnalysis.SyntaxTree{tree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            File.WriteAllBytes(Path, image.ToArray())
        }

        prop Path string -> System.IO.Path.Combine(directory, "ScopedFixture.dll")

        func Dispose() {
            Directory.Delete(directory, recursive: true)
        }
    }

    private class UnmappedGenerator : IIncrementalGenerator {
        func Initialize(context IncrementalGeneratorInitializationContext) {
            context.RegisterPostInitializationOutput(
                (output IncrementalGeneratorPostInitializationContext) -> {
                    output.AddSource(
                        "Bad.g.cs",
                        `namespace System.Runtime.CompilerServices { [System.AttributeUsage(System.AttributeTargets.Method)] internal class InterceptsLocationAttribute : System.Attribute { public InterceptsLocationAttribute(int version, string data) {} } }
internal class Bad { [System.Runtime.CompilerServices.InterceptsLocation(1, "unmapped")] public static void Method() {} }`
                    )
                    output.AddSource("Good.g.cs", "internal class Good {}")
                }
            )
        }
    }

    /// Classifies `Configure` calls by syntax only, as the OpenAPI XML comment generator does.
    private class SyntaxShapeGenerator : IIncrementalGenerator {
        func Initialize(context IncrementalGeneratorInitializationContext) {
            context.RegisterSourceOutput(
                context.CompilationProvider,
                (output SourceProductionContext, compilation Microsoft.CodeAnalysis.Compilation) -> {
                    for tree in compilation.SyntaxTrees {
                        let model = compilation.GetSemanticModel(tree)
                        for invocation in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                            if invocation.Expression is not MemberAccessExpressionSyntax access ||
                                access.Name.Identifier.ValueText != "Configure" {
                                continue
                            }
                            let location = model.GetInterceptableLocation(invocation)!!
                            let arguments = invocation.ArgumentList.Arguments
                            let signature = if arguments.Count == 2 {
                                "string name, System.Action<System.Text.StringBuilder> configure"
                            } else if arguments.Count == 1 && arguments[0].Expression is LambdaExpressionSyntax {
                                "System.Action<System.Text.StringBuilder> configure"
                            } else {
                                continue
                            }
                            output.AddSource(
                                "Configure.g.cs",
                                "namespace System.Runtime.CompilerServices { [System.AttributeUsage(System.AttributeTargets.Method, AllowMultiple = true)] internal sealed class InterceptsLocationAttribute : System.Attribute { public InterceptsLocationAttribute(int version, string data) {} } } namespace Generated { internal static class Interceptors { [System.Runtime.CompilerServices.InterceptsLocation(1, " +
                                    SymbolDisplay.FormatLiteral(location.Data, true) +
                                    ")] public static int Configure(this System.Text.StringBuilder target, " +
                                    signature +
                                    ") => 42; } }"
                            )
                        }
                    }
                }
            )
        }
    }

    /// Intercepts `receiver.Compile()` only when the receiver has a constant string value, and
    /// returns that constant's length.
    private class ConstantReceiverGenerator : IIncrementalGenerator {
        func Initialize(context IncrementalGeneratorInitializationContext) {
            context.RegisterSourceOutput(
                context.CompilationProvider,
                (output SourceProductionContext, compilation Microsoft.CodeAnalysis.Compilation) -> {
                    for tree in compilation.SyntaxTrees {
                        let model = compilation.GetSemanticModel(tree)
                        for invocation in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                            if invocation.Expression is not MemberAccessExpressionSyntax access ||
                                access.Name.Identifier.ValueText != "Compile" {
                                continue
                            }
                            let constant = model.GetConstantValue(access.Expression)
                            if !constant.HasValue || constant.Value is not string pattern {
                                continue
                            }
                            let location = model.GetInterceptableLocation(invocation)!!
                            output.AddSource(
                                "Compile.g.cs",
                                "namespace System.Runtime.CompilerServices { [System.AttributeUsage(System.AttributeTargets.Method, AllowMultiple = true)] internal sealed class InterceptsLocationAttribute : System.Attribute { public InterceptsLocationAttribute(int version, string data) {} } } namespace Generated { internal static class Interceptors { [System.Runtime.CompilerServices.InterceptsLocation(1, " +
                                    SymbolDisplay.FormatLiteral(location.Data, true) +
                                    ")] public static int Compile(this string pattern) => " +
                                    pattern.Length.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                                    "; } }"
                            )
                        }
                    }
                }
            )
        }
    }

    private class ProbeGenerator : IIncrementalGenerator {
        private let useConstants bool

        init(useConstants bool = false) {
            this.useConstants = useConstants
        }

        func Initialize(context IncrementalGeneratorInitializationContext) {
            context.RegisterSourceOutput(
                context.CompilationProvider,
                (output SourceProductionContext, compilation Microsoft.CodeAnalysis.Compilation) -> {
                    for tree in compilation.SyntaxTrees {
                        let model = compilation.GetSemanticModel(tree)
                        for invocation in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                            if model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method ||
                                method.Name != "Concat" {
                                continue
                            }
                            let location = model.GetInterceptableLocation(invocation)!!
                            output.AddSource(
                                "Interceptors.g.cs",
                                "namespace System.Runtime.CompilerServices { [System.AttributeUsage(System.AttributeTargets.Method, AllowMultiple = true)] internal sealed class InterceptsLocationAttribute : System.Attribute { public InterceptsLocationAttribute(int version, string data) {} } } namespace Generated { internal static class Interceptors { " +
                                    (
                                        if useConstants {
                                            "const int Version = 1; const string LocationData = " +
                                                SymbolDisplay.FormatLiteral(location.Data, true) +
                                                "; [System.Runtime.CompilerServices.InterceptsLocation(Version, LocationData)]"
                                        } else {
                                            "[System.Runtime.CompilerServices.InterceptsLocation(1, " +
                                                SymbolDisplay.FormatLiteral(location.Data, true) +
                                                ")]"
                                        }
                                    ) +
                                    " public static string Replace(string? a, string? b) => b + a; } }"
                            )
                        }
                    }
                }
            )
        }
    }
}

public unsafe class InvocationOverloads {
    shared {
        public func Route(handler Delegate) int32 -> 1

        public func Route(handler Func[string]) int32 -> 2

        public func TypeArg(value $event) int32 -> 1

        public func Pointer(value *int32) int32 -> 1

        @System.Diagnostics.CodeAnalysis.RequiresUnreferencedCode("trim")
        @System.Diagnostics.CodeAnalysis.RequiresDynamicCode("aot")
        @System.Diagnostics.CodeAnalysis.RequiresAssemblyFiles("files")
        public func Risky(value int32) int32 -> value
    }
}

public class $event {
    shared {
        public func $class(value string) string -> value
    }
}
