// <copyright file="CSharpProjectLoaderDiagnosticsTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.Loader
import System.Threading.Tasks
import Xunit

/// Regression tests for issue #1742: (cref:CSharpProjectLoader) must not
/// silently swallow MSBuild workspace load failures, and must not exclude a
/// hand-written source file merely because its name matches a generated-file
/// pattern (it must check for an actual generated marker instead).
open class CSharpProjectLoaderDiagnosticsTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func SpeculativeBodyInventory_SupersedesOriginalBody(boolAddNull bool) {
        let originalWrite = if boolAddNull { "Value = \"safe\";" } else { "Value = null;" }
        let replacementWrite = if boolAddNull { "Value = null;" } else { "Value = \"safe\";" }
        let tree = CSharpSyntaxTree.ParseText(
            "public static class Store { public static string Value = \"safe\"; public static string Other = \"safe\"; public static void Change() { " +
                originalWrite +
                " } public static void Keep() { Other = null; } }",
            path: "SpeculativeInventory.cs"
        )
        let compilation = CSharpCompilation.Create(
            "SpeculativeInventory5326",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let normal = compilation.GetSemanticModel(tree)
        let original = tree
            .GetRoot()
            .DescendantNodes()
            .OfType[MethodDeclarationSyntax]()
            .Single((method MethodDeclarationSyntax) -> method.Identifier.ValueText == "Change")
        let replacement = Assert.IsAssignableFrom[BaseMethodDeclarationSyntax](
            SyntaxFactory.ParseMemberDeclaration("public static void Change() { " + replacementWrite + " }")
        )
        Assert.True(
            Microsoft
                .CodeAnalysis
                .CSharp
                .CSharpExtensions
                .TryGetSpeculativeSemanticModelForMethodBody(
                    normal,
                    original.Body!!.SpanStart,
                    replacement,
                    out var speculativeModel
                )
        )
        let supplied = speculativeModel ?? throw InvalidOperationException("Speculative model missing.")
        let context = TranslationContext(compilation, supplied, supplied.SyntaxTree.FilePath)
        let owner = compilation.GetTypeByMetadataName("Store") ?? throw InvalidOperationException("Store missing.")
        let value = Assert.IsAssignableFrom[IFieldSymbol](Assert.Single(owner.GetMembers("Value")))
        let other = Assert.IsAssignableFrom[IFieldSymbol](Assert.Single(owner.GetMembers("Other")))
        Assert.True(
            SymbolEqualityComparer.Default.Equals(
                normal.GetDeclaredSymbol(original),
                supplied.GetEnclosingSymbol(replacement.Body!!.SpanStart)
            )
        )
        using let analysis = ObliviousNullabilityAnalyzer.UseCatalogScope(context)
        Assert.Equal(boolAddNull, ObliviousNullabilityAnalyzer.IsTainted(compilation, value))
        Assert.True(ObliviousNullabilityAnalyzer.IsTainted(compilation, other))
        let foreign = compilation.WithAssemblyName("SharedTreeForeignInventory5326")
        let foreignOwner = foreign.GetTypeByMetadataName("Store") ??
            throw InvalidOperationException("Foreign Store missing.")
        let foreignValue = Assert.IsAssignableFrom[IFieldSymbol](Assert.Single(foreignOwner.GetMembers("Value")))
        Assert.Equal(!boolAddNull, ObliviousNullabilityAnalyzer.IsTainted(foreign, foreignValue))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ScopedEffectiveModelReader_PreservesBindingsAndRestoresNormalPeers(speculative bool) {
        let first = CSharpSyntaxTree.ParseText(
            "public class Hidden { private static int Value = 1; } public class Reader { public static int Read() { return Hidden.Value; } }",
            path: "ScopedModelA.cs"
        )
        let second = CSharpSyntaxTree.ParseText("public class Other {}", path: "ScopedModelB.cs")
        let compilation = CSharpCompilation.Create(
            "ScopedModel5326",
            []SyntaxTree{first, second},
            CSharpProjectLoader.RuntimeReferences()
        )
        var supplied = compilation.GetSemanticModel(first, ignoreAccessibility: true)
        var member = first.GetRoot().DescendantNodes().OfType[MemberAccessExpressionSyntax]().Single()
        if speculative {
            let original = first.GetRoot().DescendantNodes().OfType[MethodDeclarationSyntax]().Single()
            let replacement = Assert.IsAssignableFrom[BaseMethodDeclarationSyntax](
                SyntaxFactory.ParseMemberDeclaration("public static int Read() { return Hidden.Value + 1; }")
            )
            Assert.True(
                Microsoft
                    .CodeAnalysis
                    .CSharp
                    .CSharpExtensions
                    .TryGetSpeculativeSemanticModelForMethodBody(
                        supplied,
                        original.Body!!.SpanStart,
                        replacement,
                        out var speculativeModel
                    )
            )
            supplied = speculativeModel ?? throw InvalidOperationException("Speculative model missing.")
            member = replacement.DescendantNodes().OfType[MemberAccessExpressionSyntax]().Single()
            Assert.True(supplied.IsSpeculativeSemanticModel)
        }
        Assert.NotNull(supplied.GetSymbolInfo(member).Symbol)
        let context = TranslationContext(compilation, supplied, supplied.SyntaxTree.FilePath)
        let normalMember = first.GetRoot().DescendantNodes().OfType[MemberAccessExpressionSyntax]().Single()
        let peer = TranslationContext(compilation, compilation.GetSemanticModel(second), second.FilePath)
        {
            using let analysis = ObliviousNullabilityAnalyzer.UseCatalogScope(context)
            Assert.NotNull(
                TranslationContext
                    .GetEffectiveSemanticModel(compilation, supplied.SyntaxTree)
                    .GetSymbolInfo(member)
                    .Symbol
            )
            {
                using let treeScope = context.UseSemanticModelFor(second, compilation)
                Assert.NotNull(
                    TranslationContext
                        .GetEffectiveSemanticModel(compilation, supplied.SyntaxTree)
                        .GetSymbolInfo(member)
                        .Symbol
                )
                Assert.False(TranslationContext.GetEffectiveSemanticModel(compilation, second).IgnoresAccessibility)
            }
            {
                using let peerScope = ObliviousNullabilityAnalyzer.UseCatalogScope(peer)
                Assert.Null(
                    TranslationContext.GetEffectiveSemanticModel(compilation, first).GetSymbolInfo(normalMember).Symbol
                )
            }
            Assert.NotNull(
                TranslationContext
                    .GetEffectiveSemanticModel(compilation, supplied.SyntaxTree)
                    .GetSymbolInfo(member)
                    .Symbol
            )
            let other = compilation.WithAssemblyName("OtherScopedModelOwner5326")
            Assert.Null(TranslationContext.GetEffectiveSemanticModel(other, first).GetSymbolInfo(normalMember).Symbol)
        }
        Assert.Null(TranslationContext.GetSemanticModel(compilation, first).GetSymbolInfo(normalMember).Symbol)
    }

    @Fact
    func ImplicitSharedTreeScope_RetainsRootFallbackFromThirdCompilation() {
        let shared = CSharpSyntaxTree.ParseText(
            "public static class Shared { public static object Read() => Helper.Value; }",
            path: "SharedFallback.cs"
        )
        let rootHelper = CSharpSyntaxTree.ParseText(
            "internal static class Helper { public static string Value = \"root\"; }"
        )
        let producerHelper = CSharpSyntaxTree.ParseText("internal static class Helper { public static int Value = 7; }")
        let thirdTree = CSharpSyntaxTree.ParseText("public class Third {}")
        let references = CSharpProjectLoader.RuntimeReferences()
        let producer = CSharpCompilation.Create(
            "FallbackProducer5326",
            []SyntaxTree{shared, producerHelper},
            references
        )
        let root = CSharpCompilation.Create(
            "FallbackRoot5326",
            []SyntaxTree{shared, rootHelper},
            references.Append(cast[MetadataReference](producer.ToMetadataReference()))
        )
        let third = CSharpCompilation.Create("FallbackThird5326", []SyntaxTree{thirdTree}, references)
        let member = shared.GetRoot().DescendantNodes().OfType[MemberAccessExpressionSyntax]().Single()
        let supplied = root.GetSemanticModel(shared, ignoreAccessibility: true)
        let context = TranslationContext(root, supplied, shared.FilePath)
        {
            using let outer = context.UseSemanticModelFor(thirdTree, third)
            {
                using let implicitRoot = context.UseSemanticModelFor(shared)
                Assert.Equal(SpecialType.System_String, context.GetTypeInfo(member).Type!!.SpecialType)
                Assert.True(context.SemanticModel.IgnoresAccessibility)
                {
                    using let explicitProducer = context.UseSemanticModelFor(shared, producer)
                    Assert.Equal(SpecialType.System_Int32, context.GetTypeInfo(member).Type!!.SpecialType)
                }
                Assert.Equal(SpecialType.System_String, context.GetTypeInfo(member).Type!!.SpecialType)
            }
            Assert.Same(third, context.SemanticModel.Compilation)
        }
        Assert.Same(supplied, context.SemanticModel)
        let unknown = CSharpSyntaxTree.ParseText("public class Unknown {}")
        Assert.Throws[InvalidOperationException](() -> context.UseSemanticModelFor(unknown))
    }

    @Theory
    @InlineData("valid")
    @InlineData("missing")
    @InlineData("corrupt")
    async func OwnedSnapshots_PreserveLinkedModuleBindingAndDiagnostics(moduleState string) {
        let directory = Path.Combine(AppContext.BaseDirectory, "linked-modules5326", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let modulePath = Path.Combine(directory, "Linked5326.netmodule")
            let manifestPath = Path.Combine(directory, "Manifest5326.dll")
            let references = CSharpProjectLoader.RuntimeReferences()
            let module = CSharpCompilation.Create(
                "Linked5326",
                []SyntaxTree{
                    CSharpSyntaxTree.ParseText("public class OnlyLinked5326 { public static int Value() => 7; }")
                },
                references,
                CSharpCompilationOptions(OutputKind.NetModule)
            )
            let moduleResult = module.Emit(modulePath)
            Assert.True(moduleResult.Success, string.Join(Environment.NewLine, moduleResult.Diagnostics))
            let manifest = CSharpCompilation.Create(
                "Manifest5326",
                []SyntaxTree{CSharpSyntaxTree.ParseText("public class ManifestMarker5326 {}")},
                references.Append(
                    cast[MetadataReference](
                        MetadataReference.CreateFromFile(modulePath, properties: MetadataReferenceProperties.Module)
                    )
                ),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            let manifestResult = manifest.Emit(manifestPath)
            Assert.True(manifestResult.Success, string.Join(Environment.NewLine, manifestResult.Diagnostics))
            if moduleState == "missing" {
                File.Delete(modulePath)
            } else if moduleState == "corrupt" {
                File.WriteAllBytes(modulePath, []byte{0, 1, 2})
            }
            let properties = MetadataReferenceProperties.Assembly.WithAliases(ImmutableArray.Create("global", "Linked"))
            let original = MetadataReference.CreateFromFile(manifestPath, properties: properties)
            let tree = CSharpSyntaxTree.ParseText(
                "public static class Reader { public static int Read() => OnlyLinked5326.Value(); }",
                path: "ReadLinked.cs"
            )
            using let workspace = AdhocWorkspace()
            let id = ProjectId.CreateNewId()
            let solution = workspace
                .CurrentSolution
                .AddProject(
                    ProjectInfo.Create(
                        id,
                        VersionStamp.Create(),
                        "ModuleConsumer",
                        "ModuleConsumer",
                        LanguageNames.CSharp,
                        compilationOptions: CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary),
                        metadataReferences: references.Append(cast[MetadataReference](original))
                    )
                )
                .AddDocument(DocumentId.CreateNewId(id), "ReadLinked.cs", tree.GetText())
            let project = solution.GetProject(id)!!
            let before = Assert.IsType[CSharpCompilation](await project.GetCompilationAsync())
            let beforeErrors = before
                .GetDiagnostics()
                .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
                .Select((diagnostic Diagnostic) -> diagnostic.ToString())
                .ToArray()
            let images = Dictionary[string, PortableExecutableReference](StringComparer.Ordinal)
            let frozen = CSharpProjectLoader.SnapshotProjectGraph(
                project,
                images,
                fileInputs: HashSet[MetadataReference](ReferenceEqualityComparer.Instance){original}
            )
            let after = Assert.IsType[CSharpCompilation](await frozen.GetCompilationAsync())
            Assert.Equal(
                beforeErrors,
                after
                    .GetDiagnostics()
                    .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
                    .Select((diagnostic Diagnostic) -> diagnostic.ToString())
                    .ToArray()
            )
            if moduleState == "valid" {
                Assert.Empty(beforeErrors)
                let beforeType = before.GetTypeByMetadataName("OnlyLinked5326") ??
                    throw InvalidOperationException("The original reference lost its linked type.")
                let afterType = after.GetTypeByMetadataName("OnlyLinked5326") ??
                    throw InvalidOperationException("The snapshot lost its linked type.")
                Assert.Equal("Linked5326.netmodule", afterType.ContainingModule.Name)
                Assert.Equal(beforeType.ContainingAssembly.Identity, afterType.ContainingAssembly.Identity)
                Assert.Equal(
                    SpecialType.System_Int32,
                    Assert
                        .IsAssignableFrom[IMethodSymbol](Assert.Single(afterType.GetMembers("Value")))
                        .ReturnType
                        .SpecialType
                )
                let boundTree = Assert.Single(after.SyntaxTrees)
                let call = Assert.Single(boundTree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]())
                let selected = Assert.IsAssignableFrom[IMethodSymbol](
                    after.GetSemanticModel(boundTree).GetSymbolInfo(call).Symbol
                )
                Assert.True(SymbolEqualityComparer.Default.Equals(afterType, selected.ContainingType))
                Assert.Equal("Linked5326.netmodule", selected.ContainingModule.Name)
            } else {
                Assert.NotEmpty(beforeErrors)
                let errors = after
                    .GetDiagnostics()
                    .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
                    .ToArray()
                Assert.Contains(
                    errors,
                    (diagnostic Diagnostic) -> diagnostic.Id == if moduleState == "missing" {
                        "CS0006"
                    } else {
                        "CS0009"
                    }
                )
                Assert.Contains(
                    errors,
                    (diagnostic Diagnostic) -> diagnostic.Id == "CS0103" &&
                        diagnostic.Location.GetLineSpan().StartLinePosition.Line == 0 &&
                        diagnostic.Location.GetLineSpan().StartLinePosition.Character == 57
                )
            }
            Assert.Same(
                original,
                Assert.Single(
                    frozen
                        .MetadataReferences
                        .OfType[PortableExecutableReference]()
                        .Where((reference PortableExecutableReference) -> reference.FilePath == manifestPath)
                )
            )
            Assert.False(images.ContainsKey(Path.GetFullPath(manifestPath)))
            Assert.False(
                TranslationContext.HasTrustedEffectImage(original, manifest.Assembly.Identity.GetDisplayName())
            )
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func SuppliedAccessibilityModel_SurvivesNestedTreeScopesWithoutLeakingToPeers() {
        let first = CSharpSyntaxTree.ParseText(
            "public class Hidden { private static int Value = 1; } public class Reader { public static int Read() => Hidden.Value; }",
            path: "AccessibilityA.cs"
        )
        let second = CSharpSyntaxTree.ParseText("public class Other {}", path: "AccessibilityB.cs")
        let compilation = CSharpCompilation.Create(
            "AccessibilityScope5326",
            []SyntaxTree{first, second},
            CSharpProjectLoader.RuntimeReferences()
        )
        let member = first
            .GetRoot()
            .DescendantNodes()
            .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.MemberAccessExpressionSyntax]()
            .Single()
        let supplied = compilation.GetSemanticModel(first, ignoreAccessibility: true)
        Assert.NotNull(supplied.GetSymbolInfo(member).Symbol)
        Assert.Null(compilation.GetSemanticModel(first).GetSymbolInfo(member).Symbol)
        let context = TranslationContext(compilation, supplied, first.FilePath)
        {
            using let outer = context.UseSemanticModelFor(second)
            Assert.Same(second, context.SemanticModel.SyntaxTree)
            {
                using let inner = context.UseSemanticModelFor(first, compilation)
                Assert.NotNull(context.GetSymbolInfo(member).Symbol)
                Assert.True(context.SemanticModel.IgnoresAccessibility)
            }
            Assert.Same(second, context.SemanticModel.SyntaxTree)
        }
        Assert.Same(supplied, context.SemanticModel)
        let producer = CSharpCompilation.Create(
            "DifferentAccessibilityOwner5326",
            []SyntaxTree{first},
            CSharpProjectLoader.RuntimeReferences()
        )
        {
            using let producerScope = context.UseSemanticModelFor(first, producer)
            Assert.Null(context.GetSymbolInfo(member).Symbol)
            Assert.Same(producer, context.SemanticModel.Compilation)
        }
        Assert.NotNull(context.GetSymbolInfo(member).Symbol)
        let related = context.CreateRelatedContext(producer, producer.GetSemanticModel(first), first.FilePath)
        {
            using let originalOwner = related.UseSemanticModelFor(first, compilation)
            Assert.NotNull(related.GetSymbolInfo(member).Symbol)
            Assert.True(related.SemanticModel.IgnoresAccessibility)
        }
        let peer = TranslationContext(compilation, compilation.GetSemanticModel(second), second.FilePath)
        using let normal = peer.UseSemanticModelFor(first)
        Assert.Null(peer.GetSymbolInfo(member).Symbol)
        Assert.False(peer.SemanticModel.IgnoresAccessibility)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CompiledFiveArgumentContextConsumer_RetainsItsConstructorAbi(useScope bool) {
        let nativeAssembly = typeof(TranslationContext).Assembly
        let name = nativeAssembly.GetName()
        let references = CSharpProjectLoader
            .RuntimeReferences()
            .Where(
                (reference MetadataReference) ->
                (reference as PortableExecutableReference)?.FilePath != nativeAssembly.Location
            )
            .ToList()
        for assembly in[]System.Reflection.Assembly{typeof(CSharpCompilation).Assembly, typeof(Compilation).Assembly} {
            if !references
                .OfType[PortableExecutableReference]()
                .Any(
                    (reference PortableExecutableReference) ->
                    reference.FilePath == assembly.Location
                ) {
                references.Add(MetadataReference.CreateFromFile(assembly.Location))
            }
        }
        let Emit = func(assemblyName string, source string, metadata IEnumerable[MetadataReference]) []byte {
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                metadata,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            using let image = MemoryStream()
            let result = compilation.Emit(image)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return image.ToArray()
        }
        let contract = Emit(
            name.Name!!,
            "[assembly:System.Reflection.AssemblyVersion(\"${name.Version}\")] namespace Cs2Gs.Translator { public class TranslationContext { public TranslationContext(Microsoft.CodeAnalysis.CSharp.CSharpCompilation c, Microsoft.CodeAnalysis.SemanticModel m, string p, System.Collections.Generic.IReadOnlyList<Microsoft.CodeAnalysis.CSharp.CSharpCompilation> siblings, System.Collections.Generic.IReadOnlyList<Microsoft.CodeAnalysis.CSharp.CSharpCompilation> repository) {} public System.IDisposable UseSemanticModelFor(Microsoft.CodeAnalysis.SyntaxTree tree) => null; } }",
            references
        )
        let body = if useScope {
            "var context = new Cs2Gs.Translator.TranslationContext(c, m, \"Consumer.cs\", null, null); using(context.UseSemanticModelFor(m.SyntaxTree)) { return context; }"
        } else {
            "return new Cs2Gs.Translator.TranslationContext(c, m, \"Consumer.cs\", null, null);"
        }
        let consumer = Emit(
            "FiveArgumentContextConsumer5326",
            "public static class Consumer { public static object Create(Microsoft.CodeAnalysis.CSharp.CSharpCompilation c, Microsoft.CodeAnalysis.SemanticModel m) { $body } }",
            references.Append(cast[MetadataReference](MetadataReference.CreateFromImage(contract)))
        )
        let tree = CSharpSyntaxTree.ParseText("public class C {}", path: "Consumer.cs")
        let compilation = CSharpCompilation.Create(
            "OriginalContext5326",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences()
        )
        let model = compilation.GetSemanticModel(tree)
        let load = AssemblyLoadContext("FiveArgumentContextConsumer5326", isCollectible: true)
        try {
            let assembly = load.LoadFromStream(MemoryStream(consumer))
            let context = Assert.IsType[TranslationContext](
                assembly
                    .GetType("Consumer", throwOnError: true)!!
                    .GetMethod("Create")!!
                    .Invoke(nil, []object? {compilation, model})
            )
            Assert.Same(compilation, context.RootCompilation)
            Assert.Same(model, context.GetOwnedSemanticModel(tree))
        } finally {
            load.Unload()
        }
    }

    @Fact
    async func SnapshotGraph_DoesNotRebindMemoryImageToItsSuppliedDiskPath() {
        let source = CSharpCompilation.Create(
            "MemoryOnly5326",
            []SyntaxTree{
                CSharpSyntaxTree.ParseText(
                    "public static class MemoryOnly { public static string? Value; public static void Clear() { Value = null; } public static int Selected(int value) => value; }"
                )
            },
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
        )
        using let image = MemoryStream()
        let emitted = source.Emit(image)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let properties = MetadataReferenceProperties.Assembly.WithAliases(
            ImmutableArray.Create("global", "MemoryAlias")
        )
        let reference = MetadataReference.CreateFromImage(
            image.ToArray(),
            properties,
            filePath: typeof(Console).Assembly.Location
        )
        using let workspace = AdhocWorkspace()
        let id = ProjectId.CreateNewId()
        let references = CSharpProjectLoader
            .RuntimeReferences()
            .Where((item MetadataReference) -> (item as PortableExecutableReference)?.FilePath != reference.FilePath)
            .Append(cast[MetadataReference](reference))
        let solution = workspace
            .CurrentSolution
            .AddProject(
                ProjectInfo.Create(
                    id,
                    VersionStamp.Create(),
                    "Consumer",
                    "Consumer",
                    LanguageNames.CSharp,
                    compilationOptions: CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary),
                    metadataReferences: references
                )
            )
            .AddDocument(
                DocumentId.CreateNewId(id),
                "Consumer.cs",
                Microsoft
                    .CodeAnalysis
                    .Text
                    .SourceText
                    .From(
                        "using System; public static class Consumer { public static int Call() => MemoryOnly.Selected(1); public static int Guard(ref string? value) { if(value == null)return 0; MemoryOnly.Clear(); return value.Length; } public static string Run() { MemoryOnly.Value = \"safe\"; try { return Guard(ref MemoryOnly.Value).ToString(); } catch(NullReferenceException) { return \"cleared\"; } } }"
                    )
            )
        let project = solution.GetProject(id) ?? throw InvalidOperationException("project missing")
        let frozen = CSharpProjectLoader.SnapshotProjectGraph(
            project,
            Dictionary[string, PortableExecutableReference](StringComparer.Ordinal)
        )
        Assert.Contains(frozen.MetadataReferences, (item MetadataReference) -> object.ReferenceEquals(item, reference))
        Assert.Equal(properties, reference.Properties)
        Assert.False(TranslationContext.HasTrustedEffectImage(reference, typeof(Console).Assembly.FullName!!))
        let compilation = Assert.IsType[CSharpCompilation](await frozen.GetCompilationAsync())
        Assert.Empty(
            compilation
                .GetDiagnostics()
                .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
        )
        let memory = compilation.GetTypeByMetadataName("MemoryOnly") ??
            throw InvalidOperationException("original image type missing")
        Assert.Equal("MemoryOnly5326", memory.ContainingAssembly.Name)
        Assert.Equal(
            SpecialType.System_Int32,
            Assert.Single(memory.GetMembers("Selected").OfType[IMethodSymbol]()).Parameters[0].Type.SpecialType
        )
        let tree = compilation.SyntaxTrees.Single()
        let model = compilation.GetSemanticModel(tree)
        let document = LoadedDocument(tree.FilePath, tree, model)
        let context = TranslationContext(compilation, model, document.FilePath)
        Assert.Contains(
            "return value!!.Length",
            GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        )
        using let consumerImage = MemoryStream()
        let consumerEmitted = compilation.Emit(consumerImage)
        Assert.True(consumerEmitted.Success, string.Join(Environment.NewLine, consumerEmitted.Diagnostics))
        let load = AssemblyLoadContext("OriginalMemoryImage5326", isCollectible: true)
        try {
            image.Position = 0
            load.LoadFromStream(image)
            consumerImage.Position = 0
            let assembly = load.LoadFromStream(consumerImage)
            Assert.Equal(
                "cleared",
                cast[string](assembly.GetType("Consumer", throwOnError: true)!!.GetMethod("Run")!!.Invoke(nil, nil))
            )
        } finally {
            load.Unload()
        }
    }

    @Fact
    async func FileProjectIngestion_PreservesTrustedFrameworkPrecision() {
        let directory = Path.Combine(AppContext.BaseDirectory, "owned-file-inputs", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            File.WriteAllText(Path.Combine(directory, "Directory.Build.props"), "<Project />")
            let path = Path.Combine(directory, "Precision.csproj")
            File.WriteAllText(
                path,
                `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>`
            )
            File.WriteAllText(
                Path.Combine(directory, "Precision.cs"),
                "using System; public static class Precision { public static int Guard(ref string? value) { if(value == null)return 0; var same = object.ReferenceEquals(value, value); return value.Length; } }"
            )
            let loaded = await CSharpProjectLoader.LoadProjectAsync(path)
            Assert.Empty(loaded.ErrorDiagnostics)
            let document = loaded.Documents.Single()
            let context = TranslationContext(loaded.Compilation, document.SemanticModel, document.FilePath)
            let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
            Assert.Contains("return value.Length", printed)
            Assert.DoesNotContain("value!!.Length", printed)
            let core = loaded.Compilation.GetSpecialType(SpecialType.System_Object).ContainingAssembly
            let reference = loaded
                .Compilation
                .References
                .OfType[PortableExecutableReference]()
                .Single(
                    (item PortableExecutableReference) -> SymbolEqualityComparer.Default.Equals(
                        loaded.Compilation.GetAssemblyOrModuleSymbol(item),
                        core
                    )
                )
            Assert.True(TranslationContext.HasTrustedEffectImage(reference, core.Identity.GetDisplayName()))
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    async func OwnedSnapshots_ReachTheActualCompilationReferenceGraph() {
        let directory = Path.Combine(AppContext.BaseDirectory, "owned-reference-graph", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let path = Path.Combine(directory, "System.Console.dll")
            File.Copy(typeof(Console).Assembly.Location, path)
            let original = MetadataReference.CreateFromFile(path)
            let references = CSharpProjectLoader
                .RuntimeReferences()
                .Where(
                    (reference MetadataReference) -> (reference as PortableExecutableReference)?.FilePath != typeof(
                        Console
                    )
                        .Assembly
                        .Location
                )
                .Append(cast[MetadataReference](original))
                .ToArray()
            let producerProperties = original
                .Properties
                .WithAliases(ImmutableArray.Create("global", "ProducerAlias"))
                .WithEmbedInteropTypes(true)
            let producerReferences = references.Select(
                (reference MetadataReference) ->
                if object.ReferenceEquals(reference, original) {
                    cast[MetadataReference](original.WithProperties(producerProperties))
                } else {
                    reference
                }
            )
            using let workspace = AdhocWorkspace()
            let producerId = ProjectId.CreateNewId()
            let consumerId = ProjectId.CreateNewId()
            let options = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            let solution = workspace
                .CurrentSolution
                .AddProject(
                    ProjectInfo.Create(
                        producerId,
                        VersionStamp.Create(),
                        "Producer",
                        "Producer",
                        LanguageNames.CSharp,
                        compilationOptions: options,
                        metadataReferences: producerReferences
                    )
                )
                .AddProject(
                    ProjectInfo.Create(
                        consumerId,
                        VersionStamp.Create(),
                        "Consumer",
                        "Consumer",
                        LanguageNames.CSharp,
                        compilationOptions: options,
                        metadataReferences: references
                    )
                )
                .AddProjectReference(consumerId, ProjectReference(producerId))
            let root = solution.GetProject(consumerId) ?? throw InvalidOperationException("consumer missing")
            let images = Dictionary[string, PortableExecutableReference](StringComparer.Ordinal)
            let fileInputs = HashSet[MetadataReference](ReferenceEqualityComparer.Instance)
            for inputProject in[]Project{root, root.Solution.GetProject(producerId)!!} {
                fileInputs.UnionWith(
                    inputProject
                        .MetadataReferences
                        .OfType[PortableExecutableReference]()
                        .Where((reference PortableExecutableReference) -> reference.FilePath == path)
                )
            }
            Assert.Equal(2, fileInputs.Count)
            let frozen = CSharpProjectLoader.SnapshotProjectGraph(root, images, fileInputs: fileInputs)
            Assert.True(images.ContainsKey(Path.GetFullPath(path)))
            let snapshot = images[Path.GetFullPath(path)]
            Assert.NotSame(original, snapshot)
            Assert.Contains(
                frozen.MetadataReferences,
                (reference MetadataReference) -> object.ReferenceEquals(reference, snapshot)
            )
            let producerSnapshot = Assert.Single(
                frozen
                    .Solution
                    .GetProject(producerId)!!
                    .MetadataReferences
                    .OfType[PortableExecutableReference]()
                    .Where((reference PortableExecutableReference) -> reference.FilePath == path)
            )
            Assert.NotSame(
                Assert.Single(
                    fileInputs.Where(
                        (reference MetadataReference) ->
                        reference.Properties.EmbedInteropTypes
                    )
                ),
                producerSnapshot
            )
            Assert.Same(snapshot.GetMetadata().Id, producerSnapshot.GetMetadata().Id)
            File.WriteAllBytes(path, []byte{0})
            let consumer = Assert.IsType[CSharpCompilation](await frozen.GetCompilationAsync())
            let producer = Assert.IsType[CSharpCompilation](
                await frozen.Solution.GetProject(producerId)!!.GetCompilationAsync()
            )
            let actual = Assert.Single(consumer.References.OfType[CompilationReference]())
            Assert.Same(producer, actual.Compilation)
            let ownedRoot = Assert.Single(
                consumer
                    .References
                    .OfType[PortableExecutableReference]()
                    .Where((reference PortableExecutableReference) -> reference.FilePath == path)
            )
            let ownedProducer = Assert.Single(
                actual
                    .Compilation
                    .References
                    .OfType[PortableExecutableReference]()
                    .Where((reference PortableExecutableReference) -> reference.FilePath == path)
            )
            Assert.NotSame(original, ownedRoot)
            Assert.Same(ownedRoot.GetMetadata().Id, ownedProducer.GetMetadata().Id)
            Assert.Equal(original.Properties, ownedRoot.Properties)
            Assert.Equal(producerProperties, ownedProducer.Properties)
            Assert.True(TranslationContext.HasTrustedEffectImage(ownedProducer, typeof(Console).Assembly.FullName!!))
            Assert.True(TranslationContext.HasTrustedEffectImage(ownedRoot, typeof(Console).Assembly.FullName!!))
            Assert.Empty(
                consumer
                    .GetDiagnostics()
                    .Where((diagnostic Diagnostic) -> diagnostic.Severity == DiagnosticSeverity.Error)
            )
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    async func SnapshotIoFailure_PreservesUntrustedReferenceDiagnosticsAndHealthyImages() {
        using let workspace = AdhocWorkspace()
        let id = ProjectId.CreateNewId()
        let missing = Path.Combine(
            AppContext.BaseDirectory,
            "missing-reference-" + Guid.NewGuid().ToString("N") + ".dll"
        )
        let broken = FileInputReference(missing)
        let healthy = MetadataReference.CreateFromFile(typeof(Console).Assembly.Location)
        let references = CSharpProjectLoader
            .RuntimeReferences()
            .Where(
                (reference MetadataReference) -> (
                    reference as PortableExecutableReference
                )?.FilePath != healthy.FilePath
            )
            .Append(cast[MetadataReference](broken))
            .Append(cast[MetadataReference](healthy))
        let solution = workspace.CurrentSolution.AddProject(
            ProjectInfo.Create(
                id,
                VersionStamp.Create(),
                "Broken",
                "Broken",
                LanguageNames.CSharp,
                compilationOptions: CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary),
                metadataReferences: references
            )
        )
        let project = solution.GetProject(id) ?? throw InvalidOperationException("project missing")
        let images = Dictionary[string, PortableExecutableReference](StringComparer.Ordinal)
        let frozen = CSharpProjectLoader.SnapshotProjectGraph(
            project,
            images,
            fileInputs: HashSet[MetadataReference](ReferenceEqualityComparer.Instance){broken, healthy}
        )
        Assert.Contains(
            frozen.MetadataReferences,
            (reference MetadataReference) -> object.ReferenceEquals(reference, broken)
        )
        Assert.False(images.ContainsKey(missing))
        Assert.True(images.ContainsKey(Path.GetFullPath(healthy.FilePath!!)))
        Assert.False(TranslationContext.HasTrustedEffectImage(broken, typeof(Console).Assembly.FullName!!))
        let ownedHealthy = Assert.Single(
            frozen
                .MetadataReferences
                .OfType[PortableExecutableReference]()
                .Where((reference PortableExecutableReference) -> reference.FilePath == healthy.FilePath)
        )
        Assert.True(TranslationContext.HasTrustedEffectImage(ownedHealthy, typeof(Console).Assembly.FullName!!))
        let compilation = await frozen.GetCompilationAsync()
        Assert.NotNull(compilation)
        Assert.Contains(
            compilation!!.GetDiagnostics(),
            (diagnostic Diagnostic) -> diagnostic.Id == "CS0006" && diagnostic.Severity == DiagnosticSeverity.Error
        )
    }

    @Fact
    async func CorruptFileInput_PreservesRoslynDiagnosticAndContinuesHealthySnapshots() {
        let directory = Path.Combine(AppContext.BaseDirectory, "corrupt-file-input", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let path = Path.Combine(directory, "Corrupt.dll")
            File.WriteAllBytes(path, []byte{0, 1, 2, 3})
            let broken = FileInputReference(path)
            let healthy = MetadataReference.CreateFromFile(typeof(Console).Assembly.Location)
            using let workspace = AdhocWorkspace()
            let id = ProjectId.CreateNewId()
            let project = workspace
                .CurrentSolution
                .AddProject(
                    ProjectInfo.Create(
                        id,
                        VersionStamp.Create(),
                        "CorruptInput",
                        "CorruptInput",
                        LanguageNames.CSharp,
                        compilationOptions: CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary),
                        metadataReferences: CSharpProjectLoader
                            .RuntimeReferences()
                            .Where(
                                (reference MetadataReference) ->
                                (reference as PortableExecutableReference)?.FilePath != healthy.FilePath
                            )
                            .Concat([]MetadataReference{broken, healthy})
                    )
                )
                .GetProject(id)!!
            let images = Dictionary[string, PortableExecutableReference](StringComparer.Ordinal)
            let frozen = CSharpProjectLoader.SnapshotProjectGraph(
                project,
                images,
                fileInputs: HashSet[MetadataReference](ReferenceEqualityComparer.Instance){broken, healthy}
            )
            Assert.Contains(
                frozen.MetadataReferences,
                (reference MetadataReference) -> object.ReferenceEquals(reference, broken)
            )
            Assert.False(images.ContainsKey(path))
            Assert.True(images.ContainsKey(Path.GetFullPath(healthy.FilePath!!)))
            Assert.False(TranslationContext.HasTrustedEffectImage(broken, typeof(Console).Assembly.FullName!!))
            let compilation = await frozen.GetCompilationAsync()
            Assert.Contains(
                compilation!!.GetDiagnostics(),
                (diagnostic Diagnostic) ->
                diagnostic.Id == "CS0009" && diagnostic.Severity == DiagnosticSeverity.Error
            )
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    private class FileInputReference : PortableExecutableReference {
        init(path string, properties MetadataReferenceProperties = default(MetadataReferenceProperties))
        : base(properties, path) { }

        protected override func GetMetadataImpl() Metadata -> AssemblyMetadata.CreateFromFile(this.FilePath!!)

        protected override func CreateDocumentationProvider() DocumentationProvider -> DocumentationProvider.Default

        protected override func WithPropertiesImpl(
            properties MetadataReferenceProperties
        ) PortableExecutableReference ->
        FileInputReference(this.FilePath!!, properties)
    }

    /// A project whose `ProjectReference` points at a file that does not
    /// exist is a classic MSBuild "soft fail": `OpenProjectAsync` does not
    /// throw, but the workspace records a (cref:WorkspaceDiagnosticKind.Failure)
    /// diagnostic. That failure must be surfaced as an (cref:DiagnosticSeverity.Error)
    /// in (cref:LoadedCSharpProject.LoadDiagnostics) (and therefore fail
    /// (cref:LoadedCSharpProject.BoundWithoutErrors)) instead of being
    /// dropped on the floor.
    @Fact
    async func LoadProjectAsync_SurfacesMSBuildWorkspaceLoadFailure() {
        let projectDir = NewScratchDir("load-failure")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let projectPath = Path.Combine(projectDir, "Broken.csproj")
        File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="..\DoesNotExist\DoesNotExist.csproj" />
  </ItemGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(projectDir, "Program.cs"),
            "public class Program { public static void Main() { } }"
        )
        let project = await CSharpProjectLoader.LoadProjectAsync(projectPath)
        Assert.NotEmpty(project.LoadDiagnostics)
        Assert.Contains(project.LoadDiagnostics, (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
        Assert.False(
            project.BoundWithoutErrors,
            "A project with an unresolvable ProjectReference must not report BoundWithoutErrors=true."
        )
    }

    /// Issue #2321 (loader path 1 of 2): a project whose only MSBuild workspace
    /// failure is a NuGet audit vulnerability advisory (the NU1901-NU1904
    /// shape — here NU1903/high for the well-known
    /// `Newtonsoft.Json 12.0.1` advisory GHSA-5crp-9r3c-p9vr) must still
    /// bind: the advisory must not trip (cref:CSharpProjectLoader.WorkspaceLoadFailureDiagnosticId)
    /// (CS2GS0001), (cref:LoadedCSharpProject.WorkspaceLoadFailed), or
    /// (cref:LoadedCSharpProject.BoundWithoutErrors). The advisory
    /// remains visible as an informational
    /// (cref:CSharpProjectLoader.NuGetAuditAdvisoryDiagnosticId) (CS2GS0003)
    /// diagnostic instead of being dropped silently.
    @Fact
    async func LoadProjectAsync_NuGetAuditAdvisoryDoesNotFailWorkspaceLoad() {
        let projectDir = NewScratchDir("nuget-audit-advisory")
        WriteVulnerablePackageProject(projectDir, "Vulnerable.csproj")
        let project = await CSharpProjectLoader.LoadProjectAsync(Path.Combine(projectDir, "Vulnerable.csproj"))
        Assert.False(
            project.WorkspaceLoadFailed,
            "A benign NuGet audit vulnerability advisory (NU1901-NU1904 shape) must not trip CS2GS0001."
        )
        Assert.True(
            project.BoundWithoutErrors,
            "A benign NuGet audit vulnerability advisory must not report BoundWithoutErrors=false."
        )
        Assert.DoesNotContain(
            project.ErrorDiagnostics,
            (d Diagnostic) -> d.Id == CSharpProjectLoader.WorkspaceLoadFailureDiagnosticId
        )
        Assert.Contains(
            project.LoadDiagnostics,
            (d Diagnostic) -> d.Id == CSharpProjectLoader.NuGetAuditAdvisoryDiagnosticId &&
                d.Severity == DiagnosticSeverity.Info
        )
    }

    /// Issue #2321 (loader path 2 of 2): the same benign-advisory exemption
    /// applies to (cref:CSharpProjectLoader.LoadProjectWithReferencesAsync)
    /// — the second project-loading path that independently gates on MSBuild
    /// workspace load failures.
    @Fact
    async func LoadProjectWithReferencesAsync_NuGetAuditAdvisoryDoesNotFailWorkspaceLoad() {
        let projectDir = NewScratchDir("nuget-audit-advisory-with-refs")
        WriteVulnerablePackageProject(projectDir, "Vulnerable.csproj")
        let projects = await CSharpProjectLoader.LoadProjectWithReferencesAsync(
            Path.Combine(projectDir, "Vulnerable.csproj")
        )
        let project = Assert.Single(projects)
        Assert.False(
            project.WorkspaceLoadFailed,
            "A benign NuGet audit vulnerability advisory (NU1901-NU1904 shape) must not trip CS2GS0001."
        )
        Assert.True(project.BoundWithoutErrors)
        Assert.Contains(
            project.LoadDiagnostics,
            (d Diagnostic) -> d.Id == CSharpProjectLoader.NuGetAuditAdvisoryDiagnosticId &&
                d.Severity == DiagnosticSeverity.Info
        )
    }

    /// Issue #2321 regression guard: (cref:CSharpProjectLoader.LoadProjectWithReferencesAsync)
    /// must keep gating on a GENUINE workspace load failure exactly like
    /// (cref:LoadProjectAsync_SurfacesMSBuildWorkspaceLoadFailure) proves
    /// for (cref:CSharpProjectLoader.LoadProjectAsync) — the narrowed
    /// policy must not have weakened this second loading path.
    @Fact
    async func LoadProjectWithReferencesAsync_SurfacesMSBuildWorkspaceLoadFailure() {
        let projectDir = NewScratchDir("with-references-load-failure")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let projectPath = Path.Combine(projectDir, "Broken.csproj")
        File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="..\DoesNotExist\DoesNotExist.csproj" />
  </ItemGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(projectDir, "Program.cs"),
            "public class Program { public static void Main() { } }"
        )
        let projects = await CSharpProjectLoader.LoadProjectWithReferencesAsync(projectPath)
        let project = Assert.Single(projects)
        Assert.True(project.WorkspaceLoadFailed)
        Assert.False(
            project.BoundWithoutErrors,
            "A project with an unresolvable ProjectReference must not report BoundWithoutErrors=true."
        )
    }

    /// A hand-written file whose NAME matches a generated-file pattern
    /// (`*.Designer.cs`) but carries no `<auto-generated>` marker
    /// must still be translated — filename alone is not a generated-code signal.
    @Fact
    func LoadInMemory_IncludesHandWrittenFileNamedLikeGenerated() {
        const handWritten = `
namespace Sample
{
    public class Foo
    {
        public int Bar() => 42;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, handWritten string){("Foo.Designer.cs", handWritten)})
        let document = Assert.Single(project.Documents)
        Assert.Equal("Foo.Designer.cs", document.FilePath)
        Assert.DoesNotContain(project.LoadDiagnostics, (d Diagnostic) -> d.Descriptor.Id == "CS2GS0002")
    }

    /// A file carrying the standard `// <auto-generated>` header is a
    /// genuinely generated file and must still be excluded from translation,
    /// with an informational diagnostic recorded (not silent).
    @Fact
    func LoadInMemory_ExcludesGenuinelyGeneratedFile() {
        const generated = `//------------------------------------------------------------------------------
// <auto-generated>
//     This code was generated by a tool.
// </auto-generated>
//------------------------------------------------------------------------------
namespace Sample
{
    public class Foo
    {
        public int Bar() => 42;
    }
}
`
        let project = CSharpProjectLoader.LoadInMemory([](string, generated string){("Foo.Designer.cs", generated)})
        Assert.Empty(project.Documents)
        Assert.Contains(
            project.LoadDiagnostics,
            (d Diagnostic) -> d.Descriptor.Id == "CS2GS0002" && d.Severity == DiagnosticSeverity.Info
        )
    }

    /// N1/S2 (issue #1742 review follow-up): the project-directory-relative
    /// obj/bin exclusion in `IsGeneratedSource` is a path-boundary check —
    /// a file physically under `<projDir>/obj/` is excluded, but a
    /// hand-written file merely living in a folder whose name happens to START
    /// WITH `obj` (e.g. `src/obji/Foo.cs`, NOT the `obj` output
    /// dir) is not. The explicit `<Compile Include>` items below
    /// force both files into the compilation, bypassing the SDK's own default
    /// glob exclude for `obj/`/`bin/` so the loader's own boundary
    /// check is what is actually exercised.
    @Fact
    async func LoadProjectAsync_ObjBinExclusion_IsPathBoundaryNotPrefixMatch() {
        let projectDir = NewScratchDir("obj-boundary")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        Directory.CreateDirectory(Path.Combine(projectDir, "obj"))
        File.WriteAllText(
            Path.Combine(projectDir, "obj", "Manual.cs"),
            "public class ManualUnderObj { public int Bar() => 1; }"
        )
        Directory.CreateDirectory(Path.Combine(projectDir, "src", "obji"))
        File.WriteAllText(
            Path.Combine(projectDir, "src", "obji", "Foo.cs"),
            "public class HandWrittenInObjiFolder { public int Bar() => 2; }"
        )
        let projectPath = Path.Combine(projectDir, "ObjBoundary.csproj")
        File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <Compile Remove="obj/**/*.cs" />
    <Compile Include="obj/Manual.cs" />
    <Compile Include="src/obji/Foo.cs" />
  </ItemGroup>
</Project>
`)
        let project = await CSharpProjectLoader.LoadProjectAsync(projectPath)
        Assert.DoesNotContain(
            project.Documents,
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("obj/Manual.cs", StringComparison.Ordinal)
        )
        Assert.Contains(
            project.Documents,
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("src/obji/Foo.cs", StringComparison.Ordinal)
        )
    }

    /// Repository migration includes checked-in generated files while retaining
    /// the historical diagnostic-loader default that excludes them.
    @Fact
    async func LoadProjectAsync_IncludeAutoGenerated_KeepsCheckedInDesigner() {
        let projectDir = NewScratchDir("checked-in-generated")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let designerPath = Path.Combine(projectDir, "Resources.Designer.cs")
        File.WriteAllText(
            designerPath,
            "// <auto-generated />\npublic static class Resources { public static string Name => \"x\"; }"
        )
        let projectPath = Path.Combine(projectDir, "Generated.csproj")
        File.WriteAllText(
            projectPath,
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup>" +
                "<TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
        )
        let diagnostic = await CSharpProjectLoader.LoadProjectAsync(projectPath)
        let repository = await CSharpProjectLoader.LoadProjectAsync(projectPath, includeAutoGenerated: true)
        Assert.DoesNotContain(
            diagnostic.Documents,
            (document LoadedDocument) -> string.Equals(
                document.FilePath,
                designerPath,
                StringComparison.OrdinalIgnoreCase
            )
        )
        Assert.Contains(
            repository.Documents,
            (document LoadedDocument) -> string.Equals(
                document.FilePath,
                designerPath,
                StringComparison.OrdinalIgnoreCase
            )
        )
    }

    /// Issue #4301: repository migration must not translate a checked-in
    /// RegexGenerator output document. gsgen regenerates both its partial
    /// implementation and its helper types from the retained declaring part.
    @Fact
    async func LoadProjectAsync_IncludeAutoGenerated_RetainsExclusiveTrackedRegexGeneratorDocument() {
        let projectDir = NewScratchDir("checked-in-regex-generator")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let sourcePath = Path.Combine(projectDir, "P.cs")
        File.WriteAllText(sourcePath, `using System.Text.RegularExpressions;

namespace App;

partial class P
{
    [GeneratedRegex(@"\d+")]
    private static partial Regex Digits();
}`)
        let generatedPath = Path.Combine(projectDir, "Digits.RegexGenerator.g.cs")
        File.Copy(
            Path.Combine(
                AppContext.BaseDirectory,
                "Fixtures",
                "Adr0192GeneratedRegex",
                "Digits.RegexGenerator.g.cs.txt"
            ),
            generatedPath
        )
        let projectPath = Path.Combine(projectDir, "GeneratedRegex.csproj")
        File.WriteAllText(
            projectPath,
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup>" +
                "<TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
        )
        let project = await CSharpProjectLoader.LoadProjectAsync(
            projectPath,
            includeAutoGenerated: true,
            includedAutoGeneratedPaths: []string{sourcePath, generatedPath}
        )
        Assert.Contains(
            project.Documents,
            (document LoadedDocument) -> string.Equals(
                document.FilePath,
                sourcePath,
                StringComparison.OrdinalIgnoreCase
            )
        )
        Assert.Contains(
            project.Documents,
            (document LoadedDocument) -> string.Equals(
                document.FilePath,
                generatedPath,
                StringComparison.OrdinalIgnoreCase
            )
        )
    }

    /// Issue #4301: a generated document that mixes RegexGenerator output with
    /// unrelated declarations must remain in repository migration rather than
    /// silently dropping source that gsgen will not reproduce.
    @Fact
    async func LoadProjectAsync_IncludeAutoGenerated_FiltersRegexGeneratorDeclarationsFromMixedDocument() {
        let projectDir = NewScratchDir("mixed-regex-generator")
        File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
        let sourcePath = Path.Combine(projectDir, "P.cs")
        File.WriteAllText(sourcePath, `using System.Text.RegularExpressions;

namespace App;

partial class P
{
    [GeneratedRegex(@"\d+")]
    private static partial Regex Digits();

    [GeneratedRegex("[a-z]+")]
    private static partial Regex Letters { get; }
}`)
        let generatedPath = Path.Combine(projectDir, "Digits.RegexGenerator.g.cs")
        var generated = File.ReadAllText(
            Path.Combine(
                AppContext.BaseDirectory,
                "Fixtures",
                "Adr0192GeneratedRegex",
                "Digits.RegexGenerator.g.cs.txt"
            )
        )
        const implementationEnd = "global::System.Text.RegularExpressions.Generated.Digits_0.Instance;"
        let implementationEndIndex = generated.IndexOf(implementationEnd, StringComparison.Ordinal)
        Assert.True(implementationEndIndex >= 0, "Expected the fixture's generated method implementation.")
        generated = generated.Insert(implementationEndIndex + implementationEnd.Length, `
[global::System.CodeDom.Compiler.GeneratedCodeAttribute(
    "System.Text.RegularExpressions.Generator", "10.0.14.42308")]
private static partial global::System.Text.RegularExpressions.Regex Letters { get => null!; }

internal static string? Maybe => null;`)
        generated += `
namespace Extra { internal class RootKeep { } }
`
        File.WriteAllText(generatedPath, generated)
        let projectPath = Path.Combine(projectDir, "GeneratedRegex.csproj")
        File.WriteAllText(
            projectPath,
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup>" +
                "<TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
        )
        let project = await CSharpProjectLoader.LoadProjectAsync(
            projectPath,
            includeAutoGenerated: true,
            includedAutoGeneratedPaths: []string{sourcePath, generatedPath}
        )
        Assert.DoesNotContain(project.LoadDiagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "CS8795")
        Assert.All(
            project.Documents,
            (candidate LoadedDocument) -> Assert.Same(project.Compilation, candidate.SemanticModel.Compilation)
        )
        let document = Assert.Single(
            project.Documents,
            (candidate LoadedDocument) -> string.Equals(
                candidate.FilePath,
                generatedPath,
                StringComparison.OrdinalIgnoreCase
            )
        )
        let retainedSource = document.SyntaxTree.GetText().ToString()
        Assert.Contains("Maybe", retainedSource, StringComparison.Ordinal)
        Assert.Contains("RootKeep", retainedSource, StringComparison.Ordinal)
        Assert.Contains("Digits_0", retainedSource, StringComparison.Ordinal)
        Assert.Contains("Utilities", retainedSource, StringComparison.Ordinal)
        Assert.Contains("Digits() =>", retainedSource, StringComparison.Ordinal)
        Assert.Contains("Letters { get =>", retainedSource, StringComparison.Ordinal)
        let property = document
            .SyntaxTree
            .GetRoot()
            .DescendantNodes()
            .OfType[PropertyDeclarationSyntax]()
            .Single((candidate PropertyDeclarationSyntax) -> candidate.Identifier.ValueText == "Maybe")
        let propertySymbol = Assert.IsAssignableFrom[IPropertySymbol](
            document.SemanticModel.GetDeclaredSymbol(property)
        )
        Assert.Equal(NullableAnnotation.Annotated, propertySymbol.Type.NullableAnnotation)
        let translator = CSharpToGSharpTranslator()
        let contexts = project
            .Documents
            .Select(
                (candidate LoadedDocument) -> TranslationContext(
                    project.Compilation,
                    candidate.SemanticModel,
                    candidate.FilePath
                )
            )
            .ToArray()
        let translated = string.Join(
            Environment.NewLine,
            project.Documents.Select(
                (candidate LoadedDocument, index int32) -> GSharpPrinter.Print(
                    translator.TranslateDocument(candidate, contexts[index])
                )
            )
        )
        Assert.Contains("RootKeep", translated, StringComparison.Ordinal)
        Assert.Contains("Maybe", translated, StringComparison.Ordinal)
        Assert.DoesNotContain("Digits_0", translated, StringComparison.Ordinal)
        Assert.DoesNotContain("Utilities", translated, StringComparison.Ordinal)
        Assert.DoesNotContain("func Letters", translated, StringComparison.Ordinal)
        Assert.Contains(
            contexts.SelectMany(
                func(context TranslationContext) IEnumerable[TranslationDiagnostic] {
                    return context.Diagnostics
                }
            ),
            (diagnostic TranslationDiagnostic) -> diagnostic.Severity == TranslationSeverity.Unsupported &&
                diagnostic.Message!!.Contains("partial METHOD", StringComparison.Ordinal)
        )
    }

    /// Refs #914: an app that references a sibling class-library project must be
    /// loaded together with that sibling so the app's uses of sibling types can
    /// be resolved at the gsc compile stage.
    /// (cref:CSharpProjectLoader.LoadProjectWithReferencesAsync) returns
    /// the app first followed by its transitively referenced C# projects, so the
    /// sibling's source documents are available for translation.
    @Fact
    async func LoadProjectWithReferencesAsync_IncludesReferencedSiblingProject() {
        let root = NewScratchDir("with-references")
        File.WriteAllText(Path.Combine(root, "Directory.Build.props"), "<Project></Project>")
        let libDir = Path.Combine(root, "Lib")
        Directory.CreateDirectory(libDir)
        File.WriteAllText(Path.Combine(libDir, "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(libDir, "IWidget.cs"),
            "namespace Lib { public interface IWidget { int Value { get; } } }"
        )
        let appDir = Path.Combine(root, "App")
        Directory.CreateDirectory(appDir)
        File.WriteAllText(Path.Combine(appDir, "App.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="..\Lib\Lib.csproj" />
  </ItemGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(appDir, "Widget.cs"),
            "namespace App { public class Widget : Lib.IWidget { public int Value => 42; } }"
        )
        let projects = await CSharpProjectLoader.LoadProjectWithReferencesAsync(Path.Combine(appDir, "App.csproj"))
        Assert.True(projects.Count >= 2, "Expected the app project plus its referenced sibling.")
        Assert.Contains(
            projects[0].Documents,
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("App/Widget.cs", StringComparison.Ordinal)
        )
        Assert.Contains(
            projects.Skip(1).SelectMany(
                func(p LoadedCSharpProject) IEnumerable[LoadedDocument] {
                    return p.Documents
                }
            ),
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("Lib/IWidget.cs", StringComparison.Ordinal)
        )
    }

    /// Issue #2412 regression guard: on a fresh, never-restored/never-built
    /// sibling project (the shape (cref:LoadProjectWithReferencesAsync_IncludesReferencedSiblingProject)
    /// exercises), MSBuildWorkspace cannot resolve a prebuilt output assembly
    /// for the `ProjectReference`, so it always keeps the sibling as a
    /// source (cref:Project) in the solution regardless of the
    /// `LoadMetadataForReferencedProjects` setting — that test alone would
    /// NOT have caught this bug. Once the sibling has actually been restored
    /// and built (its real-world state — e.g. any already-built solution like
    /// Oahu.Core referencing Oahu.Data/Oahu.Foundation/Oahu.Decrypt), a
    /// prebuilt `bin/` output exists for MSBuildWorkspace to substitute,
    /// and setting `LoadMetadataForReferencedProjects = true` makes it
    /// collapse the sibling `ProjectReference` into a pure metadata
    /// reference — dropping it from `Solution.Projects` entirely and
    /// silently degrading (cref:CSharpProjectLoader.LoadProjectWithReferencesAsync)
    /// to returning only the primary project. This regressed cross-project
    /// oblivious-nullability taint analysis (Refs #914's sibling-source
    /// requirement) because the sibling's source was never available to
    /// analyze. (cref:CSharpProjectLoader.LoadProjectWithReferencesAsync)
    /// must not set that flag.
    @Fact
    async func LoadProjectWithReferencesAsync_IncludesReferencedSiblingProject_WhenSiblingIsPrebuilt() {
        let root = NewScratchDir("with-prebuilt-reference")
        File.WriteAllText(Path.Combine(root, "Directory.Build.props"), "<Project></Project>")
        let libDir = Path.Combine(root, "Lib")
        Directory.CreateDirectory(libDir)
        let libProjectPath = Path.Combine(libDir, "Lib.csproj")
        File.WriteAllText(libProjectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(libDir, "IWidget.cs"),
            "namespace Lib { public interface IWidget { int Value { get; } } }"
        )
        let appDir = Path.Combine(root, "App")
        Directory.CreateDirectory(appDir)
        File.WriteAllText(Path.Combine(appDir, "App.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="..\Lib\Lib.csproj" />
  </ItemGroup>
</Project>
`)
        File.WriteAllText(
            Path.Combine(appDir, "Widget.cs"),
            "namespace App { public class Widget : Lib.IWidget { public int Value => 42; } }"
        )
        // Reproduce the real-world precondition (Refs #2412): the sibling has
        // already been restored and built, so a prebuilt output assembly
        // exists on disk for MSBuildWorkspace to (incorrectly, if the buggy
        // flag were set) substitute in place of the source Project.
        RunDotnetBuild(libProjectPath)
        let projects = await CSharpProjectLoader.LoadProjectWithReferencesAsync(Path.Combine(appDir, "App.csproj"))
        Assert.True(
            projects.Count >= 2,
            "Expected the app project plus its prebuilt referenced sibling as a source project."
        )
        Assert.Contains(
            projects[0].Documents,
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("App/Widget.cs", StringComparison.Ordinal)
        )
        Assert.Contains(
            projects.Skip(1).SelectMany(
                func(p LoadedCSharpProject) IEnumerable[LoadedDocument] {
                    return p.Documents
                }
            ),
            (d LoadedDocument) -> d.FilePath.Replace('\\', '/').EndsWith("Lib/IWidget.cs", StringComparison.Ordinal)
        )
    }

    @Fact
    func RuntimeReferences_ReusesCachedMetadataReferencesAcrossCalls() {
        let first = CSharpProjectLoader.RuntimeReferences()
        let second = CSharpProjectLoader.RuntimeReferences()
        Assert.NotEmpty(first)
        Assert.Same(first, second)
        Assert.Same(first[0], second[0])
    }

    shared {
        private func RunDotnetBuild(projectPath string) {
            let startInfo = ProcessStartInfo("dotnet", "build \"$projectPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process Process? = Process.Start(startInfo)
            let stdout = process!!.StandardOutput.ReadToEnd()
            let stderr = process!!.StandardError.ReadToEnd()
            process!!.WaitForExit()
            Assert.True(
                process!!.ExitCode == 0,
                (
                    `Prerequisite ` +
                        "\u0060" +
                        `dotnet build` +
                        "\u0060" +
                        ` failed (exit ` +
                        "${process!!.ExitCode}" +
                        `); cannot exercise the prebuilt-sibling path.
stdout:
` +
                        "$stdout" +
                        `
stderr:
` +
                        "$stderr"
                )
            )
        }

        private func NewScratchDir(label string) string {
            let root = Path.Combine(AppContext.BaseDirectory, "loader-tests", label, Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(root)
            return root
        }

        /// Issue #2321: writes a buildable console project referencing
        /// `Newtonsoft.Json 12.0.1`, whose known high-severity vulnerability
        /// (GHSA-5crp-9r3c-p9vr) NuGet reports as warning NU1903 during restore —
        /// the exact benign advisory shape this policy must exempt. An empty
        /// `Directory.Build.props` override stops MSBuild's directory search
        /// from climbing to this repo's own root props (which sets
        /// `TreatWarningsAsErrors`), matching this file's other scratch
        /// projects and keeping the test independent of that repo-wide setting.
        private func WriteVulnerablePackageProject(projectDir string, projectFileName string) {
            File.WriteAllText(Path.Combine(projectDir, "Directory.Build.props"), "<Project></Project>")
            let projectPath = Path.Combine(projectDir, projectFileName)
            File.WriteAllText(projectPath, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Newtonsoft.Json" Version="12.0.1" />
  </ItemGroup>
</Project>
`)
            File.WriteAllText(
                Path.Combine(projectDir, "Program.cs"),
                "public class Program { public static void Main() { } }"
            )
            // Issue #2321: the advisory only surfaces through MSBuildWorkspace once
            // the project has an on-disk obj/project.assets.json to replay — same
            // as any already-restored/built app cs2gs is pointed at in practice (a
            // brand-new, never-restored project simply has no resolved package
            // assets for OpenProjectAsync to evaluate against). Run a real
            // `dotnet restore` here to reproduce that real-world precondition.
            RunDotnetRestore(projectPath)
        }

        private func RunDotnetRestore(projectPath string) {
            let startInfo = ProcessStartInfo("dotnet", "restore \"$projectPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let process Process? = Process.Start(startInfo)
            let stdout = process!!.StandardOutput.ReadToEnd()
            let stderr = process!!.StandardError.ReadToEnd()
            process!!.WaitForExit()
            // `dotnet restore` itself exits 0 here because the vulnerability is a
            // plain warning (not elevated) under the empty Directory.Build.props
            // override — a non-zero exit means something unrelated broke restore
            // (e.g. no network access to nuget.org), which every assertion below
            // would otherwise misattribute to the policy under test.
            Assert.True(
                process!!.ExitCode == 0,
                (
                    `Prerequisite ` +
                        "\u0060" +
                        `dotnet restore` +
                        "\u0060" +
                        ` failed (exit ` +
                        "${process!!.ExitCode}" +
                        `); cannot exercise the NuGet audit advisory path.
stdout:
` +
                        "$stdout" +
                        `
stderr:
` +
                        "$stderr"
                )
            )
        }
    }
}
