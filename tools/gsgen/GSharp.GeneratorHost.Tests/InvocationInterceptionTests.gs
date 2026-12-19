package GSharp.GeneratorHost.Tests

import Cs2Gs.Translator.Loading
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GSharp.GeneratorHost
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
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(false, false, true)
    @InlineData(true, false, true)
    @InlineData(false, true, true)
    func InvocationGenerator_ProjectsMapsAndReplacesTheOriginalCall(stale bool, wrongSignature bool, handles bool) {
        using let mode = MetadataModel.Override(
            if handles {
                MetadataModelMode.Handles
            } else {
                MetadataModelMode.Mlc
            }
        )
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
            []IIncrementalGenerator{ProbeGenerator()}
        )
        Assert.Empty(result.Failures)
        Assert.Empty(result.HostDiagnostics)
        Assert.NotEmpty(result.GeneratedGsFiles)
        let generated = result.GeneratedGsFiles.Select(
            (file(HintName string, GSharpSource string)) -> GsSyntaxTree.Parse(
                SourceText.From(
                    if wrongSignature {
                        file.GSharpSource.Replace("a string, b string", "a int32, b string").Replace("b + a", "b")
                    } else {
                        file.GSharpSource
                    },
                    file.HintName
                )
            )
        )
        let finalUser = if stale {
            GsSyntaxTree.Parse(SourceText.From("\n" + source, "Input.gs"))
        } else {
            user
        }
        using let combined = GsCompilation(references, []GsSyntaxTree{finalUser}.Concat(generated).ToArray()){
            IsLibrary = true
        }
        using let image = MemoryStream()
        let emitted = combined.Emit(image)
        if stale || wrongSignature {
            let diagnostic = Assert.Single(
                emitted.Diagnostics.Where(
                    (item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0649" && item.IsError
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

    @Fact
    func InterceptionIdentity_IsIndependentOfSourceDirectory() {
        Assert.Equal[uint8](CompileAt("first/Input.gs"), CompileAt("second/Input.gs"))
    }

    private func CompileAt(path string)[]uint8 {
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
            emitted.Diagnostics.Where((item GSharp.Core.CodeAnalysis.Diagnostic) -> item.Id == "GS0649" && item.IsError)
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

    private func VerifyIl(image[]uint8) {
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

    private class ProbeGenerator : IIncrementalGenerator {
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
                                "namespace System.Runtime.CompilerServices { [System.AttributeUsage(System.AttributeTargets.Method, AllowMultiple = true)] internal sealed class InterceptsLocationAttribute : System.Attribute { public InterceptsLocationAttribute(int version, string data) {} } } namespace Generated { internal static class Interceptors { [System.Runtime.CompilerServices.InterceptsLocation(1, " +
                                    SymbolDisplay.FormatLiteral(location.Data, true) +
                                    ")] public static string Replace(string a, string b) => b + a; } }"
                            )
                        }
                    }
                }
            )
        }
    }
}
