package Cs2Gs.Tests

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.Cli
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading.Tasks
import Xunit

class Issue5951SourceMaybeNullReturnTests {
    @Theory
    @InlineData("Task<int> value = Task.FromResult(1); ref Task<int> alias = ref value; alias = Empty();", "value")
    @InlineData(
        "var value = (Task.FromResult(1), 0); ref (Task<int>, int) alias = ref value; alias.Item1 = Empty();",
        "value.Item1"
    )
    @InlineData(
        "var value = (Task.FromResult(1), 0); ref Task<int> alias = ref value.Item1; alias = Empty();",
        "value.Item1"
    )
    @InlineData(
        "Task<int> value = Task.FromResult(1); ref Task<int> alias = ref Slot(ref value); alias = Empty();",
        "value"
    )
    @InlineData(
        "Task<int> value = Task.FromResult(1); ref Task<int> alias = ref GenericSlot(ref value); alias = Empty();",
        "value"
    )
    @InlineData(
        "Task<int> value = Task.FromResult(1), other = Task.FromResult(2); ref Task<int> alias = ref (calls == 0 ? ref value : ref other); alias = Empty();",
        "value"
    )
    func RefAliasWrites_PreserveNullableTaskStorage(write string, read string) {
        let source = `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() { calls++; return null; }
    static ref Task<int> Slot(ref Task<int> value) => ref value;
    static ref Task<T> GenericSlot<T>(ref Task<T> value) => ref value;
    static Task<int> Read()
    {
        ` + write + `
        return ` + read + `;
    }
    public static void Main() { Console.WriteLine(Read() == null); Console.WriteLine(calls); }
}`
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: string.Join(Environment.NewLine, []string{"True", "1", ""})
        )
    }

    @Theory
    @InlineData(
        "Task<(string, int)> value = Task.FromResult((\"ok\", 1)); ref Task<(string, int)> alias = ref value; alias = Empty();",
        "value"
    )
    @InlineData(
        "Task<(string, int)> value = Task.FromResult((\"ok\", 1)); ref Task<(string, int)> alias = ref Slot(ref value); alias = Empty();",
        "value"
    )
    func RefAliasWrites_PreserveNullableTupleTaskStorage(write string, read string) {
        let source = `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<(string, int)> Empty() { calls++; return null; }
    static ref Task<(string, int)> Slot(ref Task<(string, int)> value) => ref value;
    static Task<(string, int)> Read()
    {
        ` + write + `
        return ` + read + `;
    }
    public static void Main() { Console.WriteLine(Read() == null); Console.WriteLine(calls); }
}`
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (printed string) -> {
                Assert.Contains("func Read() Task[(string, int32)]?", printed)
                Assert.DoesNotContain("Empty()!!", printed)
                Assert.DoesNotContain("Task[(string?, int32)]", printed)
            },
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: string.Join(Environment.NewLine, []string{"True", "1", ""})
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TransitiveSourceOwners_IsolateReturnContractCatalogs(throughInterface bool) {
        let options = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
            NullableContextOptions.Disable
        )
        let Source = (empty bool) -> `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class C
{
    public static int Calls;
    ` + (
                if empty {
                    "[return: MaybeNull]"
                } else {
                    ""
                }
            ) + `
    public static Task<int> Empty() { Calls++; return ` + (
                if empty {
                    "null"
                } else {
                    "Task.FromResult(1)"
                }
            ) + `; }
    public static Task<int> Read()
    {
        ` + (
                if throughInterface {
                    "CReaderContract"
                } else {
                    "CReader"
                }
            ) + ` reader = new CReader();
        return reader.Read();
    }
}
public interface CReaderContract { Task<int> Read(); }
public sealed class CReader : CReaderContract
{
    public Task<int> Read()
    {
        var pair = (C.Empty(), 0);
        var alias = pair;
        var (task, unused) = alias;
        return task;
    }
}`
        let Build = (name string, source string, reference MetadataReference?) -> CSharpCompilation.Create(
            name,
            []SyntaxTree{CSharpSyntaxTree.ParseText(source, path: name + ".cs")},
            if reference != nil {
                CSharpProjectLoader.RuntimeReferences().Append(reference)
            } else {
                CSharpProjectLoader.RuntimeReferences()
            },
            options
        )
        let Image = (compilation CSharpCompilation) -> {
            using let stream = MemoryStream()
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return stream.ToArray()
        }
        let original = Build("C", Source(false), nil)
        let replacement = Build("C", Source(true), nil)
        let middle = Build("B", `
#nullable disable
using System.Threading.Tasks;
public static class B
{
    public static Task<int> Read() => C.Read();
    public static int Calls => C.Calls;
}`, MetadataReference.CreateFromImage(Image(original)))
        let root = Build("A", `
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static Task<int> Forward() => B.Read();
    public static void Main() { Console.WriteLine(Forward() == null); Console.WriteLine(B.Calls); }
}`, MetadataReference.CreateFromImage(Image(middle))).WithOptions(options.WithOutputKind(OutputKind.ConsoleApplication))
        let method = root.GetTypeByMetadataName("P")!!.GetMembers("Forward").OfType[IMethodSymbol]().Single()
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-5951-transitive", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            for empty in[]bool{false, true, false} {
                let owner = if empty {
                    replacement
                } else {
                    original
                }
                let catalog = []CSharpCompilation{root, middle, owner}
                let emitted = List[string]()
                for compilation in[]CSharpCompilation{owner, middle, root} {
                    let tree = Assert.Single(compilation.SyntaxTrees)
                    let model = compilation.GetSemanticModel(tree)
                    let context = TranslationContext(compilation, model, tree.FilePath, catalog, catalog)
                    using let analysis = ObliviousNullabilityAnalyzer.UseCatalogScope(context)
                    if object.ReferenceEquals(compilation, root) {
                        Assert.Equal(empty, ObliviousNullabilityAnalyzer.ReturnContractIsNullable(root, method))
                    }
                    emitted.Add(
                        GSharpPrinter.Print(
                            CSharpToGSharpTranslator().TranslateDocument(
                                LoadedDocument(tree.FilePath, tree, model),
                                context
                            )
                        )
                    )
                }
                let expected = Encoding.UTF8.GetBytes(
                    string.Join(
                        Environment.NewLine,
                        []string{
                            if empty {
                                "True"
                            } else {
                                "False"
                            },
                            "1",
                            ""
                        }
                    )
                )
                let names = []string{"C", "B", "A"}
                let native = []CSharpCompilation{owner, middle, root}
                for var index = 0; index < names.Length; index++ {
                    File.WriteAllBytes(Path.Combine(directory, names[index] + ".dll"), Image(native[index]))
                }
                let binary = Path.Combine(directory, "A.dll")
                File.WriteAllText(
                    Path.Combine(directory, "A.runtimeconfig.json"),
                    `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
                )
                Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{binary}))
                for var index = 0; index < names.Length; index++ {
                    let source = Path.Combine(directory, names[index] + ".gs")
                    File.WriteAllText(source, emitted[index])
                    let arguments = List[string]{
                        LiteralConstructionRuntimeParity.FindCompiler(),
                        if index == 2 {
                            "/target:exe"
                        } else {
                            "/target:library"
                        },
                        "/targetframework:net10.0",
                        "/assemblyname:" + names[index],
                        "/out:" + Path.Combine(directory, names[index] + ".dll"),
                        source
                    }
                    if index > 0 {
                        arguments.Add("/reference:" + Path.Combine(directory, names[index - 1] + ".dll"))
                    }
                    LiteralConstructionRuntimeParity.RunDotnet(arguments.ToArray(), emitted[index])
                }
                let verified = IlVerifyRunner().Verify(binary)
                Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
                Assert.Empty(verified.Errors)
                Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{binary}, emitted[2]))
            }
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func ReassignedTupleStorage_UsesTaskEnvelopeContracts() {
        const source = `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() { calls++; return null; }
    static async Task<string> Missing() { await Task.Yield(); return null; }
    public static void Main()
    {
        var pair = (Task.FromResult(1), 0);
        pair = (Empty(), 0);
        var alias = pair;
        var (task, unused) = alias;
        var present = (Missing(), 0);
        Console.WriteLine(pair.Item1 == null);
        Console.WriteLine(alias.Item1 == null);
        Console.WriteLine(task == null);
        Console.WriteLine(present.Item1 == null);
        Console.WriteLine(calls);
    }
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Tuple.cs", source)})
        let document = Assert.Single(project.Documents)
        let pair = document
            .SyntaxTree
            .GetRoot()
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((node VariableDeclaratorSyntax) -> node.Identifier.ValueText == "pair")
        Assert.True(
            ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                project.Compilation,
                document.SemanticModel.GetDeclaredSymbol(pair)!!,
                []int32{0},
                nil
            )
        )
        let present = document
            .SyntaxTree
            .GetRoot()
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((node VariableDeclaratorSyntax) -> node.Identifier.ValueText == "present")
        Assert.False(
            ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                project.Compilation,
                document.SemanticModel.GetDeclaredSymbol(present)!!,
                []int32{0},
                nil
            )
        )
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: string.Join(Environment.NewLine, []string{"True", "True", "True", "False", "1", ""})
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func FixedAsyncResults_DoNotImportNullableBodyContracts(useCall bool) {
        let source = `
#nullable enable
using System;
using System.Threading.Tasks;
public static class Producer
{
    static string? Identity(string? value) => value;
    public static async Task<string> Present(string? value)
    {
        await Task.Yield();
        return ` + (
                if useCall {
                    "Identity(value)"
                } else {
                    "value"
                }
            ) + `;
    }
    public static Task<string> Forward(Task<string> value) => value;
}
#nullable disable
public static class P
{
    static Task<string> Read()
    {
        Task<string> copy = Producer.Present("ok");
        return Producer.Forward(copy);
    }
    public static void Main() => Console.WriteLine(Read().GetAwaiter().GetResult());
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("FixedResult.cs", source)})
        let document = Assert.Single(project.Documents)
        let copy = document
            .SyntaxTree
            .GetRoot()
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((node VariableDeclaratorSyntax) -> node.Identifier.ValueText == "copy")
        Assert.False(
            ObliviousNullabilityAnalyzer.StoredAwaitedResultIsTainted(
                project.Compilation,
                document.SemanticModel.GetDeclaredSymbol(copy)!!,
                nil
            )
        )
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: "ok" + Environment.NewLine
        )
    }

    @Fact
    func IndexerReturns_PreserveNullableTaskValues() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public sealed class Box
{
    public static int Calls;
    [return: MaybeNull] static Task<int> Empty() { Calls++; return null; }
    public Task<int> this[int index] => Empty();
}
public static class P
{
    static Task<int> Forward(Box box) => box[0];
    public static void Main() { Console.WriteLine(Forward(new Box()) == null); Console.WriteLine(Box.Calls); }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "1", ""}
                ))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func SpeculativeReturnContracts_UseEffectiveBodies(replacementNull bool, specialFirst bool) {
        let Body = (returnsNull bool) -> "{ calls++; return " +
            (
                if returnsNull {
                    "Empty()"
                } else {
                    "Task.FromResult(1)"
                }
            ) +
            "; }"
        let Source = (returnsNull bool) -> `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() => null;
    static Task<int> Read() ` + Body(returnsNull) + `
    public static void Main() { Console.WriteLine(Read()?.Result ?? -1); Console.WriteLine(calls); }
}`
        let tree = CSharpSyntaxTree.ParseText(Source(!replacementNull), path: "Speculative.cs")
        let compilation = CSharpCompilation.Create(
            "Speculative5951",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        let normal = compilation.GetSemanticModel(tree)
        let original = tree
            .GetRoot()
            .DescendantNodes()
            .OfType[MethodDeclarationSyntax]()
            .Single((method MethodDeclarationSyntax) -> method.Identifier.ValueText == "Read")
        let replacement = Assert.IsAssignableFrom[BaseMethodDeclarationSyntax](
            SyntaxFactory.ParseMemberDeclaration("static Task<int> Read() " + Body(replacementNull))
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
                    out var speculative
                )
        )
        let supplied = speculative ?? throw InvalidOperationException("Speculative model missing.")
        for isSpecial in[]bool{specialFirst, !specialFirst, specialFirst} {
            let context = TranslationContext(
                compilation,
                if isSpecial {
                    supplied
                } else {
                    normal
                },
                tree.FilePath
            )
            let returnsNull = if isSpecial {
                replacementNull
            } else {
                !replacementNull
            }
            using let analysis = ObliviousNullabilityAnalyzer.UseCatalogScope(context)
            Assert.Equal(
                returnsNull,
                ObliviousNullabilityAnalyzer.ReturnContractIsNullable(compilation, normal.GetDeclaredSymbol(original)!!)
            )
            let printed = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(LoadedDocument(tree.FilePath, tree, normal), context)
            )
            LiteralConstructionRuntimeParity.AssertMatches(
                Source(returnsNull),
                emittedSource: printed,
                verifyIL: true,
                nullableContextOptions: NullableContextOptions.Disable,
                expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{
                        if returnsNull {
                            "-1"
                        } else {
                            "1"
                        },
                        "1",
                        ""
                    }
                )
            )
        }
    }

    @Fact
    func AllowNullStorage_PreservesTheEmittedWriteContract() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class Store
{
    [AllowNull] public static Task<int> Current = Task.FromResult(1);
    public static Task<int> Factory() => Task.FromResult(7);
}
#nullable disable
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() { calls++; return null; }
    static Task<int> Read() => Store.Current;
    public static void Main()
    {
        Store.Current = Empty();
        Console.WriteLine(Read() == null);
        Console.WriteLine(Store.Factory().Result);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "7", "1", ""}
                ))
    }

    @Fact
    func NarrowedAsyncResults_RetainEnabledProducerContracts() {
        const source = `
#nullable enable
using System;
using System.Threading.Tasks;
public static class Producer
{
    public static async Task<string> Present()
    {
        string? value = "ok";
        await Task.Yield();
        return value;
    }
    public static Task<string> Forward(Task<string> value) => value;
}
#nullable disable
public static class P
{
    static Task<string> Read()
    {
        Task<string> copy = Producer.Present();
        return Producer.Forward(copy);
    }
    public static void Main() => Console.WriteLine(Read().GetAwaiter().GetResult());
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Narrowed.cs", source)})
        let document = Assert.Single(project.Documents)
        let copy = document
            .SyntaxTree
            .GetRoot()
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((node VariableDeclaratorSyntax) -> node.Identifier.ValueText == "copy")
        Assert.False(
            ObliviousNullabilityAnalyzer.StoredAwaitedResultIsTainted(
                project.Compilation,
                document.SemanticModel.GetDeclaredSymbol(copy)!!,
                nil
            )
        )
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: "ok" + Environment.NewLine
        )
    }

    @Fact
    func StructuralTaskOperators_PreserveProjectedPayloadSources() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    [return: MaybeNull] static Task<string> Outer(bool empty)
    { calls++; return empty ? null : Missing(); }
    static Task<string> Coalesced(bool empty) => Outer(empty) ?? Task.FromResult("control");
    static Task<string> Suppressed(bool empty) => Outer(empty)!;
    static async Task Read()
    {
        Task<string> coalesced = Outer(false) ?? Task.FromResult("control");
        Task<string> suppressed = Outer(false)!;
        Console.WriteLine(await Coalesced(false) == null);
        Console.WriteLine(await Suppressed(false) == null);
        Console.WriteLine(await coalesced == null);
        Console.WriteLine(await suppressed == null);
        Console.WriteLine(await (Outer(false) ?? Task.FromResult("control")) == null);
        Console.WriteLine(await (Outer(false)!) == null);
        Console.WriteLine(await Coalesced(true));
        Console.WriteLine(Suppressed(true) == null);
        Console.WriteLine(calls);
    }
    public static void Main() => Read().GetAwaiter().GetResult();
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "True", "True", "True", "control", "True", "14", ""}
                ))
    }

    @Fact
    func AttributedDelegateInvoke_PreservesSourceReturnContract() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
[return: MaybeNull] public delegate string Reader();
[return: MaybeNull] public delegate Task<int> ContractOnly();
public static class P
{
    static int calls;
    [return: MaybeNull] static string Missing() { calls++; return null; }
    public static void Main()
    {
        Reader first = Missing;
        Reader second = () => { calls++; return null; };
        Console.WriteLine(first() == null);
        Console.WriteLine(second() == null);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> Assert.Contains(
                    "delegate ContractOnly() Task[int32]?",
                    printed
                ), verifyIL: true, expectedOutput: string.Join(Environment.NewLine, []string{"True", "True", "2", ""}))
    }

    @Fact
    func RefOutStorage_PreservesEnvelopeAndResultContracts() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() { calls++; return null; }
    static void Supply(out Task<int> task) { task = Empty(); }
    static Task<int> Forward() { Task<int> task; Supply(out task); return task; }
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    static void Replace(ref Task<string> task) { task = Missing(); }
    public static void Main()
    {
        Console.WriteLine(Forward() == null);
        Task<string> task = Task.FromResult("control");
        Replace(ref task);
        Console.WriteLine(task.GetAwaiter().GetResult() == null);
        var inferred = Task.FromResult("control");
        Replace(ref inferred);
        Console.WriteLine(inferred.GetAwaiter().GetResult() == null);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "3", ""}
                ))
    }

    @Fact
    func DeconstructedStorage_PreservesEnvelopeWrites() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull] static Task<int> Empty() { calls++; return null; }
    static Task<int> Assigned()
    {
        Task<int> task = Task.FromResult(1); int unused;
        (task, unused) = (Empty(), 0);
        return task;
    }
    static Task<int> Declared() { var (task, unused) = (Empty(), 0); return task; }
    static Task<int> StoredAssigned()
    {
        var pair = (Empty(), 0);
        Task<int> task = Task.FromResult(1); int unused;
        (task, unused) = pair;
        return task;
    }
    static Task<int> StoredDeclared()
    {
        var pair = (Empty(), 0);
        var alias = pair;
        var (task, unused) = alias;
        return task;
    }
    public static void Main()
    {
        Console.WriteLine(Assigned() == null);
        Console.WriteLine(Declared() == null);
        Console.WriteLine(StoredAssigned() == null);
        Console.WriteLine(StoredDeclared() == null);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "True", "4", ""}
                ))
    }

    @Fact
    func GuardedTaskFlows_PreservePayloadContracts() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    static async Task<string> Read(Task<string> value) => await value;
    public static void Main()
    {
        Task<string> copy = Task.FromResult("control");
        var task = Missing();
        if (task != null)
        {
            copy = task;
            Console.WriteLine(Read(task).GetAwaiter().GetResult() == null);
        }
        Console.WriteLine(copy.GetAwaiter().GetResult() == null);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "1", ""}
                ))
    }

    @Fact
    func NullableParameterGroups_SynchronizeStoredResults() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public interface I { Task<string> Read(Task<string>? value); }
public class Reader : I
{
    public Task<string> Read(Task<string>? value) => value;
}
public static class P
{
    static int calls;
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    public static void Main()
    {
        I reader = new Reader();
        Console.WriteLine(reader.Read(Missing()).GetAwaiter().GetResult() == null);
        Console.WriteLine(reader.Read(null) == null);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "1", ""}
                ))
    }

    @Fact
    func ConstructedDelegateReturn_PreservesBoundEnvelope() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static Task<int> Forward(Func<Task<int>?> reader) => reader();
    public static void Main()
    {
        Console.WriteLine(Forward(() => { calls++; return null; }) == null);
        Console.WriteLine(Forward(() => { calls++; return Task.FromResult(7); }).Result);
        Console.WriteLine(calls);
    }
}`, verifyIL: true, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "7", "2", ""}
                ))
    }

    @Fact
    func StoredAwaitProjection_DoesNotPromoteNestedPayload() {
        const source = `
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<Task<string>> Missing() { calls++; await Task.Yield(); return null; }
    static Task<string> Id(Task<string> value) => value;
    static async Task Read()
    {
        var saved = await Missing();
        Task<string> copy = saved;
        Console.WriteLine(copy == null);
        Console.WriteLine(Id(saved) == null);
        Console.WriteLine(calls);
    }
    public static void Main() => Read().GetAwaiter().GetResult();
}`
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)})
        let document = Assert.Single(project.Documents)
        let saved = Assert.Single(
            document
                .SyntaxTree
                .GetRoot()
                .DescendantNodes()
                .OfType[VariableDeclaratorSyntax]()
                .Where((node VariableDeclaratorSyntax) -> node.Identifier.ValueText == "saved")
        )
        let savedSymbol = document.SemanticModel.GetDeclaredSymbol(saved)!!
        Assert.False(ObliviousNullabilityAnalyzer.StoredAwaitedResultIsTainted(project.Compilation, savedSymbol, nil))
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyIL: true,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: string.Join(Environment.NewLine, []string{"True", "True", "1", ""})
        )
    }

    @Fact
    func LocalAsyncNestedTask_PreservesOuterEnvelope() {
        const source = `
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static Task<string> Id(Task<string> value) => value;
    static async Task Read()
    {
        async Task<Task<string>> Missing() { calls++; await Task.Yield(); return null; }
        var saved = await Missing();
        Task<string> copy = saved;
        Console.WriteLine(copy == null);
        Console.WriteLine(Id(saved) == null);
        Console.WriteLine(calls);
    }
    public static void Main() => Read().GetAwaiter().GetResult();
}`
        LiteralConstructionRuntimeParity.AssertMatches(
            source,
            verifyTranslation: (printed string) -> {
                Assert.Contains("let Missing = async func () Task[Task[string]?]", printed)
                Assert.DoesNotContain("Task[string?]", printed)
                Assert.DoesNotContain("Missing()!!", printed)
            },
            // The compiler emits `Func<Task<object>>` for async function literals with symbolic nullable returns.
            verifyIL: false,
            nullableContextOptions: NullableContextOptions.Disable,
            expectedOutput: string.Join(Environment.NewLine, []string{"True", "True", "1", ""})
        )
    }

    @Fact
    func SuspendNestedTask_KeepsLogicalTaskResult() {
        const source = `
using System.Threading.Tasks;
using Gsharp.Concurrency;
public static class P
{
    [Suspending]
    public static async ValueTask<Task<int>> Read()
    {
        await Task.Yield();
        return Task.FromResult(7);
    }
#nullable disable
    [Suspending]
    public static async ValueTask<Task<string>> Missing()
    {
        await Task.Yield();
        return null;
    }
}`
        let references = List[MetadataReference](
            CSharpProjectLoader.RuntimeReferences()
        ){MetadataReference.CreateFromFile(typeof(Gsharp.Concurrency.Chan[_]).Assembly.Location)}
        let project = CSharpProjectLoader.LoadInMemory([](string, string){("Probe.cs", source)}, references)
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, context))
        Assert.Contains("suspend func Read() Task[int32] {", printed, StringComparison.Ordinal)
        Assert.Contains("suspend func Missing() Task[string]? {", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("ValueTask[", printed, StringComparison.Ordinal)
        TranslationTestValidation.AssertBinds(printed)
    }

    @Fact
    func ReferencedSourceContract_PreservesEnvelopeAndLogicalResult() {
        let tree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class Lib
{
    public static int Calls;
    static async Task<string> Missing() { Calls++; await Task.Yield(); return null; }
    [return: MaybeNull] public static Task<string> Outer(bool empty)
    { Calls++; return empty ? null : Missing(); }
}`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{tree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        let consumer = CSharpProjectLoader.LoadInMemory([](string, string){("Consumer.cs", `
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static Task<string> Forward(bool empty) => Lib.Outer(empty);
    public static void Main()
    {
        Console.WriteLine(Forward(true) == null);
        Console.WriteLine(Forward(false).GetAwaiter().GetResult() == null);
        Console.WriteLine(Lib.Calls);
    }
}`)}, CSharpProjectLoader
                .RuntimeReferences()
                .Append(MetadataReference.CreateFromImage(image.ToArray()))
                .ToArray(), assemblyName: "Native", outputKind: OutputKind.ConsoleApplication)
        Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
        let compilations = []CSharpCompilation{library, consumer.Compilation}
        let libraryModel = library.GetSemanticModel(tree)
        let libraryPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument("Library.cs", tree, libraryModel),
                TranslationContext(library, libraryModel, "Library.cs", compilations, compilations)
            )
        )
        let document = Assert.Single(consumer.Documents)
        let printed = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                document,
                TranslationContext(
                    consumer.Compilation,
                    document.SemanticModel,
                    document.FilePath,
                    compilations,
                    compilations
                )
            )
        )
        let directory = Path.Combine(
            AppContext.BaseDirectory,
            "issue-5951-projected-owner",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(directory)
        try {
            let libraryPath = Path.Combine(directory, "Library.dll")
            File.WriteAllBytes(libraryPath, image.ToArray())
            let nativePath = Path.Combine(directory, "Native.dll")
            {
                using let native = File.Create(nativePath)
                Assert.True(consumer.Compilation.Emit(native).Success)
            }
            File.WriteAllText(
                Path.Combine(directory, "Native.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let expected = Encoding.UTF8.GetBytes(string.Join(Environment.NewLine, []string{"True", "True", "3", ""}))
            Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{nativePath}))
            let compiler = LiteralConstructionRuntimeParity.FindCompiler()
            let libraryGs = Path.Combine(directory, "Library.gs")
            File.WriteAllText(libraryGs, libraryPrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + libraryPath,
                    libraryGs
                },
                libraryPrinted
            )
            let source = Path.Combine(directory, "Translated.gs")
            let binary = Path.Combine(directory, "Translated.dll")
            File.WriteAllText(source, printed)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Translated",
                    "/reference:" + libraryPath,
                    "/out:" + binary,
                    source
                },
                printed
            )
            let verified = IlVerifyRunner().Verify(binary)
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{binary}, printed))
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func CrossProjectEnvelopeGroups_UseTheOwningContract(ownerAcceptsNull bool) {
        let annotation = if ownerAcceptsNull {
            "[return: MaybeNull]"
        } else {
            ""
        }
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
namespace Library
{
    public interface I { ` + annotation + ` Task<int> Read(); }
    public abstract class Base { ` + annotation + ` public abstract Task<int> Read(); }
}`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        Assert.True(library.Emit(image).Success)
        let consumer = CSharpProjectLoader.LoadInMemory([](string, Source string){("Consumer.cs", `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class Value : Base, I
{
    public static int Calls;
    [return: MaybeNull]
    public override Task<int> Read() { Calls++; return null; }
}
public static class P
{
    public static void Main()
    {
        I value = new Value();
        Base parent = new Value();
        Console.WriteLine(value.Read() == null);
        Console.WriteLine(parent.Read() == null);
        Console.WriteLine(Value.Calls);
    }
}`)}, CSharpProjectLoader
                .RuntimeReferences()
                .Append(MetadataReference.CreateFromImage(image.ToArray()))
                .ToArray(), assemblyName: "Native", outputKind: OutputKind.ConsoleApplication)
        Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
        let compilations = []CSharpCompilation{library, consumer.Compilation}
        let libraryModel = library.GetSemanticModel(libraryTree)
        let libraryContext = TranslationContext(library, libraryModel, "Library.cs", compilations, compilations)
        let libraryPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument("Library.cs", libraryTree, libraryModel),
                libraryContext
            )
        )
        Assert.Empty(libraryContext.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported))
        let document = Assert.Single(consumer.Documents)
        let consumerContext = TranslationContext(
            consumer.Compilation,
            document.SemanticModel,
            document.FilePath,
            compilations,
            compilations
        )
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(document, consumerContext))
        let contract = if ownerAcceptsNull {
            "Task[int32]?"
        } else {
            "Task[int32]"
        }
        Assert.Contains("func Read() " + contract, libraryPrinted)
        if !ownerAcceptsNull {
            Assert.DoesNotContain("func Read() Task[int32]?", libraryPrinted)
            Assert.DoesNotContain("func Read() Task[int32]?", printed)
            let unsupported = consumerContext.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported).ToList()
            let diagnostic = Assert.Single(unsupported)
            Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, diagnostic.DiagnosticId)
            Assert.NotNull(diagnostic.Location)
            Assert.True(diagnostic.Location!!.IsInSource)
            let lineSpan = diagnostic.Location!!.GetLineSpan()
            Assert.Equal("Consumer.cs", lineSpan.Path)
            Assert.True(lineSpan.StartLinePosition.Line >= 0)
            Assert.Contains("Value.Read", diagnostic.Message!!, StringComparison.Ordinal)
            Assert.Contains("'Library.Base.Read' in 'Library'", diagnostic.Message!!, StringComparison.Ordinal)
            Assert.Contains("'Library.I.Read' in 'Library'", diagnostic.Message!!, StringComparison.Ordinal)
            Assert.Contains("[return: MaybeNull]", diagnostic.Message!!, StringComparison.Ordinal)
        } else {
            Assert.Empty(consumerContext.Diagnostics.Where((d TranslationDiagnostic) -> d.IsUnsupported))
        }
        let directory = Path.Combine(AppContext.BaseDirectory, "issue-5951-owner", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        try {
            let libraryPath = Path.Combine(directory, "Library.dll")
            File.WriteAllBytes(libraryPath, image.ToArray())
            let nativePath = Path.Combine(directory, "Native.dll")
            {
                using let native = File.Create(nativePath)
                Assert.True(consumer.Compilation.Emit(native).Success)
            }
            File.WriteAllText(
                Path.Combine(directory, "Native.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let expected = LiteralConstructionRuntimeParity.RunDotnet([]string{nativePath})
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    string.Join(Environment.NewLine, []string{"True", "True", "2"}) + Environment.NewLine
                ),
                expected
            )
            let compiler = LiteralConstructionRuntimeParity.FindCompiler()
            let libraryGs = Path.Combine(directory, "Library.gs")
            File.WriteAllText(libraryGs, libraryPrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{compiler, "/target:library", "/targetframework:net10.0", "/out:" + libraryPath, libraryGs},
                libraryPrinted
            )
            let source = Path.Combine(directory, "Translated.gs")
            let binary = Path.Combine(directory, "Translated.dll")
            File.WriteAllText(source, printed)
            let arguments = []string{
                compiler,
                "/target:exe",
                "/targetframework:net10.0",
                "/reference:" + libraryPath,
                "/out:" + binary,
                source
            }
            if ownerAcceptsNull {
                LiteralConstructionRuntimeParity.RunDotnet(arguments, printed)
                let verified = IlVerifyRunner().Verify(binary)
                Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
                Assert.Empty(verified.Errors)
                Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{binary}, printed))
            } else {
                let start = ProcessStartInfo("dotnet"){
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                }
                for argument in arguments {
                    start.ArgumentList.Add(argument)
                }
                using let process = Process.Start(start) ?? throw InvalidOperationException("Could not start gsc.")
                let output = process.StandardOutput.ReadToEndAsync()
                let error = process.StandardError.ReadToEndAsync()
                if !process.WaitForExit(120000) {
                    process.Kill(entireProcessTree: true)
                    process.WaitForExit()
                    Assert.Fail("gsc process timed out.")
                }
                let diagnostics = output.GetAwaiter().GetResult() + error.GetAwaiter().GetResult()
                Assert.NotEqual(0, process.ExitCode)
                Assert.Contains("GS0155", diagnostics)
                Assert.DoesNotContain("GS0187", diagnostics)
                Assert.DoesNotContain("Read()!!", printed)
            }
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_CoversNullableEvidenceWithoutFalsePositives() {
        let librarySource = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public interface ITaskString { Task<string> Read(); }
    public interface IPlainTask { Task Run(); }
    public interface IValueTaskInt { ValueTask<int> Read(); }
    public interface IGeneric<T> { T Read(); }
    public interface ITaskProp { Task<int> Current { get; } }
    public abstract class PartiallyAnnotatedBase
    {
        [return: MaybeNull]
        public abstract Task<int> Read();
    }
}`
        let TranslatePair = (consumerSource string, includeSourceSibling bool) -> {
            let libraryTree = CSharpSyntaxTree.ParseText(librarySource, path: "Library.cs")
            let library = CSharpCompilation.Create(
                "Library",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            using let image = MemoryStream()
            let emit = library.Emit(image)
            Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromImage(image.ToArray()))
                    .ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = if includeSourceSibling {
                []CSharpCompilation{library, consumer.Compilation}
            } else {
                []CSharpCompilation{}
            }
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Positive diagnostics: non-attribute nullable evidence, explicit nullable return,
        // transitive same-project base, partial producer annotation, non-generic Task, property.
        let diagnosedSource = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class DirectNull : ITaskInt { public Task<int> Read() => null; }
public class ForwardedLocal : ITaskInt
{
    public Task<int> Read() { Task<int> t = null; return t; }
}
public class ForwardedProperty : ITaskInt
{
    Task<int> Backing => null;
    public Task<int> Read() => Backing;
}
public class ForwardedHelper : ITaskInt
{
    [return: MaybeNull] static Task<int> Empty() => null;
    public Task<int> Read() => Empty();
}
public abstract class LocalMid : ITaskInt { public abstract Task<int> Read(); }
public class TransitiveImpl : LocalMid
{
    [return: MaybeNull]
    public override Task<int> Read() => null;
}
public class PartialProducerImpl : PartiallyAnnotatedBase, ITaskInt
{
    [return: MaybeNull]
    public override Task<int> Read() => null;
}
public class PlainTaskImpl : IPlainTask { public Task Run() => null; }
public class TaskPropImpl : ITaskProp { public Task<int> Current => null; }
#nullable enable
public class ExplicitNullableReturn : ITaskInt { public Task<int>? Read() => Task.FromResult(1); }
`
        let diagnosed = TranslatePair(diagnosedSource, true)
        Assert.Equal(9, diagnosed.Count)
        Assert.NotEmpty(diagnosed)
        Assert.All(
            diagnosed,
            (d TranslationDiagnostic) -> {
                Assert.True(d.IsUnsupported)
                Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, d.DiagnosticId)
                Assert.NotNull(d.Location)
                Assert.Equal("Consumer.cs", d.Location!!.GetLineSpan().Path)
            }
        )
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("DirectNull.Read"))
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("ForwardedLocal.Read"))
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("ForwardedProperty.Read"))
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("ForwardedHelper.Read"))
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("TransitiveImpl.Read"))
        let partialDiag = Assert.Single(
            diagnosed,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PartialProducerImpl.Read")
        )
        Assert.Contains("'Library.ITaskInt.Read' in 'Library'", partialDiag.Message!!, StringComparison.Ordinal)
        Assert.DoesNotContain("PartiallyAnnotatedBase", partialDiag.Message!!, StringComparison.Ordinal)
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("PlainTaskImpl.Run"))
        let propDiag = Assert.Single(
            diagnosed,
            (d TranslationDiagnostic) -> d.Message!!.Contains("TaskPropImpl.Current")
        )
        Assert.Contains("nullable property type", propDiag.Message!!, StringComparison.Ordinal)
        Assert.Contains(diagnosed, (d TranslationDiagnostic) -> d.Message!!.Contains("ExplicitNullableReturn.Read"))

        // False-positive controls: nullable payload vs envelope, guarded locals, value types,
        // generic invariants, non-null overrides, same-project contracts, external metadata.
        let cleanSource = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class AsyncPayloadNull : ITaskString
{
    public async Task<string> Read() { await Task.Yield(); return null; }
}
public class SyncForwardPayloadNull : ITaskString
{
    static async Task<string> Inner() { await Task.Yield(); return null; }
    public Task<string> Read() { var task = Inner(); return task; }
}
public class NonNullPayloadNull : ITaskString
{
    public Task<string> Read() => Task.FromResult<string>(null);
}
public class GuardedLocal : ITaskInt
{
    [return: MaybeNull] static Task<int> Empty() => null;
    public Task<int> Read()
    {
        var t = Empty();
        if (t != null) return t;
        return t ?? Task.FromResult(1);
    }
}
public class NonNullOverride : ITaskInt
{
    public Task<int> Read() => Task.FromResult(1);
}
public class ValueTaskImpl : IValueTaskInt
{
    public ValueTask<int> Read() => default;
}
public class GenericInvariantImpl : IGeneric<Task<int>>
{
    [return: MaybeNull]
    public Task<int> Read() => null;
}
public interface ISameProject { Task<int> Read(); }
public class SameProjectImpl : ISameProject
{
    [return: MaybeNull]
    public Task<int> Read() => null;
}
`
        Assert.Empty(TranslatePair(cleanSource, true))
        Assert.Empty(TranslatePair(diagnosedSource, false))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_HandlesAllowNullConversionsCrossFileIndexersCoalesceAndAssignments() {
        let librarySource = `
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public interface ITaskProp { Task<int> Current { get; set; } }
    public interface ITaskPayloadProp { Task<string> Current { get; } }
}`
        let TranslateMultiFile = (consumerFiles [](Path string, Source string)) -> {
            let libraryTree = CSharpSyntaxTree.ParseText(librarySource, path: "Library.cs")
            let library = CSharpCompilation.Create(
                "Library",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            using let image = MemoryStream()
            let emit = library.Emit(image)
            Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
            let consumer = CSharpProjectLoader.LoadInMemory(
                consumerFiles,
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromImage(image.ToArray()))
                    .ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let reported = List[TranslationDiagnostic]()
            for document in consumer.Documents {
                let context = TranslationContext(
                    consumer.Compilation,
                    document.SemanticModel,
                    document.FilePath,
                    compilations,
                    compilations
                )
                CSharpToGSharpTranslator().TranslateDocument(document, context)
                reported.AddRange(
                    context.Diagnostics.Where(
                        (
                            d TranslationDiagnostic
                        ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                    )
                )
            }
            return reported
        }

        // Positive cases covering all 6 review findings:
        // 1. [AllowNull] property with non-null initializer.
        // 2. User-defined implicit and explicit conversions returning Task<int>?.
        // 3. Cross-file property and partial-class assignment in another source file.
        // 4. Indexer getter returning null (same-file and cross-file).
        // 5. Stale null guard after write and ref mutation before `t ?? null`.
        // 6. Assignment-valued return `=> current = null`.
        let positiveFiles = [](Path string, Source string){("Helper.cs", `
#nullable disable
using System.Threading.Tasks;
public static class CrossFileHelper
{
    public static Task<int> Backing => null;
}
public sealed class CrossFileBox
{
    public Task<int> this[int index] => null;
}
public static partial class PartialHolder
{
    public static Task<int> Shared { get; set; } = Task.FromResult(1);
}
`), ("PartialHolder.Part2.cs", `
#nullable disable
public static partial class PartialHolder
{
    public static void Clear() { Shared = null; }
}
`), ("Consumer.cs", `
#nullable enable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class AllowNullPropImpl : ITaskProp
{
    [AllowNull]
    public Task<int> Current { get; set; } = Task.FromResult(1);
}
public sealed class NullableImplicitBox
{
    public static implicit operator Task<int>?(NullableImplicitBox value) => null;
}
public sealed class NullableExplicitBox
{
    public static explicit operator Task<int>?(NullableExplicitBox value) => null;
}
public sealed class ImplicitNullableConversionImpl : ITaskInt
{
    public Task<int> Read() => new NullableImplicitBox()!;
}
public sealed class ImplicitNullableConversionDirectImpl : ITaskInt
{
    public Task<int> Read() => new NullableImplicitBox();
}
public sealed class ExplicitNullableConversionImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>?)new NullableExplicitBox();
}
#nullable disable
public sealed class CrossFileBackingImpl : ITaskInt
{
    public Task<int> Read() => CrossFileHelper.Backing;
}
public sealed class CrossFilePartialPropImpl : ITaskInt
{
    public Task<int> Read() => PartialHolder.Shared;
}
public sealed class CrossFileIndexerImpl : ITaskInt
{
    readonly CrossFileBox _box = new CrossFileBox();
    public Task<int> Read() => _box[0];
}
public sealed class StaleGuardWriteCoalesceImpl : ITaskInt
{
    [return: MaybeNull] static Task<int> Empty() => null;
    public Task<int> Read()
    {
        var t = Empty();
        if (t != null)
        {
            t = Empty();
            return t ?? null;
        }
        return Task.FromResult(1);
    }
}
public sealed class StaleGuardRefCoalesceImpl : ITaskInt
{
    [return: MaybeNull] static Task<int> Empty() => null;
    static void Reset(ref Task<int> slot) { slot = null; }
    public Task<int> Read()
    {
        var t = Empty();
        if (t != null)
        {
            Reset(ref t);
            return t ?? null;
        }
        return Task.FromResult(1);
    }
}
public sealed class AssignmentNullReturnImpl : ITaskInt
{
    Task<int> _current;
    public Task<int> Read() => _current = null;
}
`)}
        let positive = TranslateMultiFile(positiveFiles)
        Assert.NotEmpty(positive)
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("AllowNullPropImpl.Current"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ImplicitNullableConversionImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ImplicitNullableConversionDirectImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ExplicitNullableConversionImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CrossFileBackingImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CrossFilePartialPropImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CrossFileIndexerImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("StaleGuardWriteCoalesceImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("StaleGuardRefCoalesceImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("AssignmentNullReturnImpl.Read"))
        Assert.Equal(10, positive.Count)
        Assert.All(
            positive,
            (d TranslationDiagnostic) -> {
                Assert.True(d.IsUnsupported)
                Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, d.DiagnosticId)
                Assert.NotNull(d.Location)
                Assert.Equal("Consumer.cs", d.Location!!.GetLineSpan().Path)
            }
        )

        // Negative false-positive controls:
        // - Non-null explicit conversion from null operand: `(Task<int>)(NonNullBox?)null`.
        // - Guarded non-null left operand of `t ?? null`.
        // - Assignment-valued return of non-null task `=> _current = Task.FromResult(1)`.
        // - Non-null cross-file property and indexer.
        // - Payload-only nullability on a Task<string> property.
        let cleanFiles = [](Path string, Source string){("CleanHelper.cs", `
#nullable disable
using System.Threading.Tasks;
public static class CleanHelper
{
    public static Task<int> Backing => Task.FromResult(1);
}
public sealed class CleanBox
{
    public Task<int> this[int index] => Task.FromResult(index);
}
`), ("CleanConsumer.cs", `
#nullable enable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class NonNullExplicitBox
{
    public static explicit operator Task<int>(NonNullExplicitBox? value) => Task.FromResult(1);
}
public sealed class ExplicitNonNullConversionFromNullImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(NonNullExplicitBox?)null;
}
#nullable disable
public sealed class GuardedLeftCoalesceNullImpl : ITaskInt
{
    [return: MaybeNull] static Task<int> Empty() => null;
    public Task<int> Read()
    {
        var t = Empty();
        if (t != null)
        {
            return t ?? null;
        }
        return Task.FromResult(1);
    }
}
public sealed class AssignmentNonNullReturnImpl : ITaskInt
{
    Task<int> _current;
    public Task<int> Read() => _current = Task.FromResult(1);
}
public sealed class CleanCrossFileBackingImpl : ITaskInt
{
    readonly CleanBox _box = new CleanBox();
    public Task<int> Read() => CleanHelper.Backing;
    public Task<int> FromIndexer() => _box[0];
}
public sealed class CleanCrossFileIndexerImpl : ITaskInt
{
    readonly CleanBox _box = new CleanBox();
    public Task<int> Read() => _box[0];
}
public sealed class PayloadNullPropertyImpl : ITaskPayloadProp
{
    static async Task<string> Inner() { await Task.Yield(); return null; }
    public Task<string> Current => Inner();
}
`)}
        Assert.Empty(TranslateMultiFile(cleanFiles))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_HandlesAsyncBaseRootWritesAllowNullForwardingRepeatedPathsAndNonTaskProducers() {
        let librarySource = `
#nullable enable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public interface ITaskProp { Task<int> Current { get; set; } }
    public class AsyncAnnotatedBase
    {
        public virtual async Task<int>? Read()
        {
            await Task.Yield();
            return 1;
        }
    }
    public static class NonTaskHolder
    {
        public static object Value => Task.FromResult(1);
        public static object Field = Task.FromResult(1);
        public static object? NullableValue => null;
    }
    public sealed class GenericHolder<T>
    {
        public T Value { get; }
        public GenericHolder(T value) { Value = value; }
    }
}`
        let TranslateMultiFile = (consumerFiles [](Path string, Source string)) -> {
            let libraryTree = CSharpSyntaxTree.ParseText(librarySource, path: "Library.cs")
            let library = CSharpCompilation.Create(
                "Library",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            using let image = MemoryStream()
            let emit = library.Emit(image)
            Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
            let consumer = CSharpProjectLoader.LoadInMemory(
                consumerFiles,
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromImage(image.ToArray()))
                    .ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let reported = List[TranslationDiagnostic]()
            for document in consumer.Documents {
                let context = TranslationContext(
                    consumer.Compilation,
                    document.SemanticModel,
                    document.FilePath,
                    compilations,
                    compilations
                )
                CSharpToGSharpTranslator().TranslateDocument(document, context)
                reported.AddRange(
                    context.Diagnostics.Where(
                        (
                            d TranslationDiagnostic
                        ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                    )
                )
            }
            return reported
        }

        let positiveFiles = [](Path string, Source string){("RootPropPart2.cs", `
#nullable disable
public partial class RootPropertyLaterNullImpl
{
    public void Clear() { Current = null; }
}
`), ("Consumer.cs", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class SyncOverrideOfAnnotatedAsyncBase : AsyncAnnotatedBase
{
    public override Task<int> Read() => null;
}
public partial class RootPropertyLaterNullImpl : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
}
public sealed class RepeatedHelperCoalesceImpl : ITaskInt
{
    static Task<int> Empty() => null;
    public Task<int> Read() => Empty() ?? Empty();
}
public sealed class RepeatedPropertyCoalesceImpl : ITaskInt
{
    static Task<int> Backing => null;
    public Task<int> Read() => Backing ?? Backing;
}
public sealed class RepeatedStorageCoalesceAssignImpl : ITaskInt
{
    Task<int> _slot = null;
    public Task<int> Read() => _slot ??= _slot;
}
public sealed class NullableNonTaskCastImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)NonTaskHolder.NullableValue;
}
#nullable enable
public sealed class AllowNullHolder
{
    [AllowNull]
    public Task<int> Backing { get; set; } = Task.FromResult(1);
}
public sealed class ForwardAllowNullPropertyImpl : ITaskInt
{
    readonly AllowNullHolder _holder = new();
    public Task<int> Read() => _holder.Backing;
}
public sealed class ForwardAllowNullLocalImpl : ITaskInt
{
    readonly AllowNullHolder _holder = new();
    public Task<int> Read()
    {
        var b = _holder.Backing;
        return b;
    }
}
public sealed class NullableGenericSlotImpl : ITaskInt
{
    readonly GenericHolder<Task<int>?> _holder = new(null);
    public Task<int> Read() => _holder.Value;
}
`)}
        let positive = TranslateMultiFile(positiveFiles)
        Assert.NotEmpty(positive)
        let asyncBaseDiag = Assert.Single(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SyncOverrideOfAnnotatedAsyncBase.Read")
        )
        Assert.Contains("async producer method", asyncBaseDiag.Message!!, StringComparison.Ordinal)
        Assert.DoesNotContain("[return: MaybeNull]", asyncBaseDiag.Message!!, StringComparison.Ordinal)
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("RootPropertyLaterNullImpl.Current")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("RepeatedHelperCoalesceImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("RepeatedPropertyCoalesceImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("RepeatedStorageCoalesceAssignImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("NullableNonTaskCastImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ForwardAllowNullPropertyImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ForwardAllowNullLocalImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("NullableGenericSlotImpl.Read"))
        Assert.Equal(9, positive.Count)
        Assert.All(
            positive,
            (d TranslationDiagnostic) -> {
                Assert.True(d.IsUnsupported)
                Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, d.DiagnosticId)
                Assert.NotNull(d.Location)
                Assert.Equal("Consumer.cs", d.Location!!.GetLineSpan().Path)
            }
        )

        let cleanFiles = [](Path string, Source string){("CleanConsumer.cs", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class AsyncOverrideOfAnnotatedAsyncBase : AsyncAnnotatedBase
{
    public override async Task<int> Read()
    {
        await Task.Yield();
        return 2;
    }
}
public sealed class RootPropertyNonNullWriteImpl : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
    public void Update() { Current = Task.FromResult(2); }
}
public sealed class RepeatedHelperNonNullFallbackImpl : ITaskInt
{
    static Task<int> Empty() => null;
    public Task<int> Read() => Empty() ?? Task.FromResult(1);
}
public sealed class CyclicHelperImpl : ITaskInt
{
    static Task<int> A() => B();
    static Task<int> B() => A();
    public Task<int> Read() => A();
}
public sealed class NonNullObjectPropertyCastImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)NonTaskHolder.Value;
}
public sealed class NonNullObjectFieldCastImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)NonTaskHolder.Field;
}
public sealed class NonNullGenericSlotImpl : ITaskInt
{
    readonly GenericHolder<Task<int>> _holder = new GenericHolder<Task<int>>(Task.FromResult(1));
    public Task<int> Read() => _holder.Value;
}
#nullable enable
public sealed class CleanAllowNullHolder
{
    [AllowNull]
    public Task<int> Backing { get; set; } = Task.FromResult(1);
}
public sealed class GuardedAllowNullLocalImpl : ITaskInt
{
    readonly CleanAllowNullHolder _holder = new();
    public Task<int> Read()
    {
        var b = _holder.Backing;
        if (b != null)
        {
            return b;
        }
        return Task.FromResult(1);
    }
}
public sealed class EnabledVarNonNullLocalImpl : ITaskInt
{
    public Task<int> Read()
    {
        var task = Task.FromResult(1);
        return task;
    }
}
`)}
        Assert.Empty(TranslateMultiFile(cleanFiles))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_HandlesCoalesceValueConversionPostconditionsAndSharedGraphScaling() {
        let librarySource = `
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public interface ITaskProp { Task<int> Current { get; } }
}`
        let independentContracts = string.Join(
            "\n",
            Enumerable
                .Range(0, 32)
                .Select(
                    (i int32) ->
                    "namespace Library { public interface IIndependent$i { System.Threading.Tasks.Task<int> Current { get; } } }"
                )
        )
        let libraryTree = CSharpSyntaxTree.ParseText(librarySource + independentContracts, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())

        let TranslateConsumer = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            using let measurements = CompilationMeasurements.Start("issue-5964-dag")
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            let scans = measurements.GetCounter("translation.cross_project_envelope_symbol_scans")
            let nodeVisits = measurements.GetCounter("translation.cross_project_envelope_scope_node_visits")
            let compilationBuilds = measurements.GetCounter(
                "translation.cross_project_envelope_compilation_index_builds"
            )
            let compilationNodes = measurements.GetCounter(
                "translation.cross_project_envelope_compilation_index_node_visits"
            )
            let ownerSteps = measurements.GetCounter("translation.cross_project_envelope_array_owner_steps")
            let diagnostics = context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            return (
                Diagnostics: diagnostics,
                Scans: scans,
                NodeVisits: nodeVisits,
                CompilationBuilds: compilationBuilds,
                CompilationNodes: compilationNodes,
                OwnerSteps: ownerSteps
            )
        }

        // 1. Coalesce ValueConversion + NotNullIfNotNull + cycle-with-nullable-exit positive cases.
        let positiveSource = `
#nullable enable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class NullableBox
{
    public static implicit operator Task<int>?(NullableBox value) => null;
}
public static class PostconditionHelpers
{
    [return: NotNullIfNotNull(nameof(t))]
    public static Task<int>? Identity(Task<int>? t) => t;
}
public sealed class CoalesceValueConversionNewBoxImpl : ITaskInt
{
    public Task<int> Read() => new NullableBox() ?? Task.FromResult(1);
}
public sealed class CoalesceValueConversionMaybeBoxImpl : ITaskInt
{
    static NullableBox? MaybeBox() => new NullableBox();
    public Task<int> Read() => MaybeBox() ?? Task.FromResult(1);
}
public sealed class PostconditionNullArgImpl : ITaskInt
{
    public Task<int> Read() => PostconditionHelpers.Identity(null);
}
public sealed class PostconditionNullableConversionArgImpl : ITaskInt
{
    public Task<int> Read() => PostconditionHelpers.Identity(new NullableBox());
}
#nullable disable
public sealed class CycleWithNullableExitImpl : ITaskInt
{
    static Task<int> A(bool b) => b ? B(false) : C(false);
    static Task<int> B(bool b) => A(b);
    static Task<int> C(bool b) => b ? B(false) : null;
    public Task<int> Read() => A(true) ?? B(true);
}
public struct Token
{
    public static explicit operator Task<int>(Token value) => Task.FromResult(1);
}
public struct StructNullableBox
{
    public static implicit operator Task<int>?(StructNullableBox value) => null;
}
public sealed class LiftedStructMissingNullImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(Token?)null;
}
public sealed class CoalesceStructPresentConversionImpl : ITaskInt
{
    public Task<int> Read() => (StructNullableBox?)new StructNullableBox() ?? Task.FromResult(1);
}
public sealed class BoxedNullableDefaultImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)default(int?);
}
public sealed class BoxedGenericDefaultImpl<T> : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)default(T);
}
public sealed class WidenedArrayElementNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { null };
        return tasks[0];
    }
}
public sealed class CoalesceStructNewNullablePresentLeftImpl : ITaskInt
{
    public Task<int> Read() => new System.Nullable<StructNullableBox>(new StructNullableBox()) ?? Task.FromResult(1);
}
public sealed class SizedReferenceArrayDefaultNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        return tasks[0];
    }
}
public sealed class SizedReferenceArrayUnassignedSlotImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[2];
        tasks[0] = Task.FromResult(1);
        return tasks[1];
    }
}
public sealed class SizedReferenceArrayConditionalInitImpl : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        if (Flag) tasks[0] = Task.FromResult(1);
        return tasks[0];
    }
}
public sealed class SizedNullableValueArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        var vals = new int?[1];
        return (Task<int>)(object)vals[0];
    }
}
public sealed class ConditionalNullableArrayElementImpl : ITaskInt
{
    static bool Flag;
    public Task<int> Read() => (Flag ? new Task<int>[] { null } : new Task<int>[] { Task.FromResult(1) })[0];
}
public sealed class SwitchNullableArrayElementImpl : ITaskInt
{
    static int N;
    public Task<int> Read() => (N switch { 0 => new Task<int>[] { null }, _ => new Task<int>[] { Task.FromResult(1) } })[0];
}
public sealed class SizedArrayClearedAfterInitImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        System.Array.Clear(tasks, 0, 1);
        return tasks[0];
    }
}
public sealed class InitializerArrayClearedImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array.Clear(tasks, 0, 1);
        return tasks[0];
    }
}
public sealed class InitializerArrayAliasedMutationImpl : ITaskInt
{
    static void Wipe(Task<int>[] items) { items[0] = null; }
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var alias = tasks;
        Wipe(alias);
        return tasks[0];
    }
}
public sealed class SizedArrayAliasedBeforeInitializationImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        var alias = tasks;
        tasks[0] = Task.FromResult(1);
        System.Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
public sealed class CapturedArrayReplacementMutationImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = null;
        System.Action clear = () => System.Array.Clear(tasks, 0, 1);
        tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        clear();
        return tasks[0];
    }
}
public sealed class ArrayBaseAliasMutationImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias = tasks;
        System.Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
public sealed class ObjectArrayAliasMutationImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        object alias = tasks;
        System.Array.Clear((System.Array)alias, 0, 1);
        return tasks[0];
    }
}
public sealed class InterfaceArrayAliasMutationImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.ICloneable alias = tasks;
        System.Array.Clear((System.Array)alias, 0, 1);
        return tasks[0];
    }
}
public sealed class ErasedArrayHelperMutationImpl : ITaskInt
{
    static void Wipe(object value) { System.Array.Clear((System.Array)value, 0, 1); }
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        object alias = tasks;
        Wipe(alias);
        return tasks[0];
    }
}
public sealed class SizedArrayMutatedByHelperAfterInitImpl : ITaskInt
{
    static void Wipe(Task<int>[] items) { items[0] = null; }
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        Wipe(tasks);
        return tasks[0];
    }
}
public sealed class SizedArrayAliasedBeforeInitImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        var alias = tasks;
        tasks[0] = Task.FromResult(1);
        alias[0] = null;
        return tasks[0];
    }
}
public sealed class SizedArrayRootAliasIndirectNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = new Task<int>[1], alias = tasks;
        tasks[0] = Task.FromResult(1);
        alias[0] = (new Task<int>[1])[0];
        return tasks[0];
    }
}
public sealed class SizedArrayRefElementClearedImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        ref var slot = ref tasks[0];
        slot = null;
        return tasks[0];
    }
}
public sealed class SizedNullableIntArrayAliasedAfterInitImpl : ITaskInt
{
    public Task<int> Read()
    {
        var vals = new int?[1];
        vals[0] = 1;
        var alias = vals;
        alias[0] = null;
        return (Task<int>)(object)vals[0];
    }
}
public sealed class GenericDefaultNullableValueBoxImpl : ITaskInt
{
    static T Empty<T>() => default(T);
    public Task<int> Read() => (Task<int>)(object)Empty<int?>();
}
public sealed class MethodReturnedSizedArrayImpl : ITaskInt
{
    static Task<int>[] Make() => new Task<int>[1];
    public Task<int> Read() => Make()[0];
}
public sealed class PropertyReturnedSizedArrayImpl : ITaskInt
{
    static Task<int>[] Items => new Task<int>[1];
    public Task<int> Read() => Items[0];
}
public static class ExternalArrayFieldHolder
{
    public static Task<int>[] Tasks = new Task<int>[] { Task.FromResult(1) };
}
public static class ExternalArrayFieldMutator
{
    public static void Clear() { ExternalArrayFieldHolder.Tasks[0] = null; }
}
public sealed class ExternalArrayFieldReadImpl : ITaskInt
{
    public Task<int> Read() => ExternalArrayFieldHolder.Tasks[0];
}
public static class ExternalArrayPropHolder
{
    public static Task<int>[] Tasks { get; } = new Task<int>[] { Task.FromResult(1) };
}
public static class ExternalArrayPropMutator
{
    public static void Clear() { ExternalArrayPropHolder.Tasks[0] = null; }
}
public sealed class ExternalArrayPropReadImpl : ITaskInt
{
    public Task<int> Read() => ExternalArrayPropHolder.Tasks[0];
}
public sealed class TupleLeafNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        (Task<int>, int) pair = (null, 0);
        return pair.Item1;
    }
}
public sealed class RefWriteNullableValueImpl : ITaskInt
{
    static void Reset(ref int? value) { value = null; }
    public Task<int> Read()
    {
        int? v = 1;
        Reset(ref v);
        return (Task<int>)(object)v;
    }
}
public sealed class OutWriteNullableValueImpl : ITaskInt
{
    static void ResetOut(out int? value) { value = null; }
    public Task<int> Read()
    {
        int? v = 1;
        ResetOut(out v);
        return (Task<int>)(object)v;
    }
}
public sealed class RefAliasWriteNullableValueImpl : ITaskInt
{
    public Task<int> Read()
    {
        int? v = 1;
        ref int? alias = ref v;
        alias = null;
        return (Task<int>)(object)v;
    }
}
public sealed class ConditionalArrayClearEscapeImpl : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var other = new Task<int>[] { Task.FromResult(2) };
        System.Array.Clear(Flag ? tasks : other, 0, 1);
        return tasks[0];
    }
}
public sealed class CoalesceArrayClearEscapeImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Task<int>[] missing = null;
        System.Array.Clear(missing ?? tasks, 0, 1);
        return tasks[0];
    }
}
public sealed class SwitchArrayClearEscapeImpl : ITaskInt
{
    static int N;
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var other = new Task<int>[] { Task.FromResult(2) };
        System.Array.Clear(N switch { 0 => tasks, _ => other }, 0, 1);
        return tasks[0];
    }
}
public sealed class AssignedArrayAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias;
        alias = tasks;
        System.Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
public sealed class SizedArrayClearedNegativeImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        System.Array.Clear(tasks, 0, 1);
        return tasks[0];
    }
}
public sealed class SizedArrayMutableSpanViewImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        var span = System.MemoryExtensions.AsSpan(tasks);
        span[0] = null;
        return tasks[0];
    }
}
public sealed class ConditionalElementWriteNullImpl : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var other = new Task<int>[] { Task.FromResult(2) };
        (Flag ? tasks : other)[0] = null;
        return tasks[0];
    }
}
`
        let positive = TranslateConsumer(positiveSource).Diagnostics
        Assert.NotEmpty(positive)
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CoalesceValueConversionNewBoxImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CoalesceValueConversionMaybeBoxImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("PostconditionNullArgImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PostconditionNullableConversionArgImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CycleWithNullableExitImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("LiftedStructMissingNullImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CoalesceStructPresentConversionImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedNullableDefaultImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedGenericDefaultImpl<T>.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("WidenedArrayElementNullImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CoalesceStructNewNullablePresentLeftImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedReferenceArrayDefaultNullImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedReferenceArrayUnassignedSlotImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedReferenceArrayConditionalInitImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("SizedNullableValueArrayImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ConditionalNullableArrayElementImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SwitchNullableArrayElementImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayClearedAfterInitImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("InitializerArrayClearedImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("InitializerArrayAliasedMutationImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayAliasedBeforeInitializationImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CapturedArrayReplacementMutationImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ArrayBaseAliasMutationImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ObjectArrayAliasMutationImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("InterfaceArrayAliasMutationImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ErasedArrayHelperMutationImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayMutatedByHelperAfterInitImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayAliasedBeforeInitImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayRootAliasIndirectNullImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayRefElementClearedImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedNullableIntArrayAliasedAfterInitImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("GenericDefaultNullableValueBoxImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("MethodReturnedSizedArrayImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PropertyReturnedSizedArrayImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ExternalArrayFieldReadImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ExternalArrayPropReadImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("TupleLeafNullImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("RefWriteNullableValueImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("OutWriteNullableValueImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("RefAliasWriteNullableValueImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ConditionalArrayClearEscapeImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CoalesceArrayClearEscapeImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("SwitchArrayClearEscapeImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("AssignedArrayAliasClearImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayClearedNegativeImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SizedArrayMutableSpanViewImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ConditionalElementWriteNullImpl.Read")
        )
        Assert.Equal(47, positive.Count)
        Assert.All(
            positive,
            (d TranslationDiagnostic) -> {
                Assert.True(d.IsUnsupported)
                Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, d.DiagnosticId)
                Assert.NotNull(d.Location)
                Assert.Equal("Consumer.cs", d.Location!!.GetLineSpan().Path)
            }
        )

        // 2. Known-null-left ValueConversion, non-null ValueConversion, NotNullIfNotNull with
        // non-null arg & combined calls (proving no call-site cache leakage).
        let cleanSource = `
#nullable enable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class NullableBox
{
    public static implicit operator Task<int>?(NullableBox value) => null;
}
public sealed class NonNullBox
{
    public static implicit operator Task<int>(NonNullBox value) => Task.FromResult(2);
}
public static class PostconditionHelpers
{
    [return: NotNullIfNotNull(nameof(t))]
    public static Task<int>? Identity(Task<int>? t) => t;
    [return: NotNullIfNotNull(nameof(t))]
    public static Task<int> Create(Task<int>? t) => Task.FromResult(1);
}
public sealed class CoalesceKnownNullLeftImpl : ITaskInt
{
    public Task<int> Read() => (NullableBox?)null ?? Task.FromResult(1);
}
public sealed class CoalesceNonNullValueConversionImpl : ITaskInt
{
    public Task<int> Read() => new NonNullBox() ?? Task.FromResult(1);
}
public sealed class PostconditionNonNullArgImpl : ITaskInt
{
    public Task<int> Read() => PostconditionHelpers.Identity(Task.FromResult(1));
}
public sealed class PostconditionNonNullReturnWithNullArgImpl : ITaskInt
{
    public Task<int> Read() => PostconditionHelpers.Create(null);
}
public sealed class PostconditionCombinedCoalesceImpl : ITaskInt
{
    public Task<int> Read() => PostconditionHelpers.Identity(null) ?? PostconditionHelpers.Identity(Task.FromResult(1));
}
public struct CleanToken
{
    public static explicit operator Task<int>(CleanToken value) => Task.FromResult(1);
}
public struct CleanStructNullableBox
{
    public static implicit operator Task<int>?(CleanStructNullableBox value) => null;
}
public sealed class CoalesceStructDefaultNullLeftImpl : ITaskInt
{
    public Task<int> Read() => default(CleanStructNullableBox?) ?? Task.FromResult(1);
}
public sealed class CoalesceStructNewNullableLeftImpl : ITaskInt
{
    public Task<int> Read() => new System.Nullable<CleanStructNullableBox>() ?? Task.FromResult(1);
}
public sealed class LiftedStructPresentImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(CleanToken?)new CleanToken();
}
#nullable disable
public sealed class NonNullArrayElementImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        return tasks[0];
    }
}
public sealed class SizedArrayInitializedSlotClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        return tasks[0];
    }
}
public sealed class SizedArrayAllSlotsFilledClean : ITaskInt
{
    static int Index;
    public Task<int> Read()
    {
        var tasks = new Task<int>[2];
        tasks[0] = Task.FromResult(1);
        tasks[1] = Task.FromResult(2);
        return tasks[Index];
    }
}
public sealed class SizedNonNullIntArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        var ints = new int[1];
        return (Task<int>)(object)ints[0];
    }
}
public sealed class ConditionalNonNullArraysClean : ITaskInt
{
    static bool Flag;
    public Task<int> Read() => (Flag ? new Task<int>[] { Task.FromResult(1) } : new Task<int>[] { Task.FromResult(2) })[0];
}
public sealed class SwitchNonNullArraysClean : ITaskInt
{
    static int N;
    public Task<int> Read() => (N switch { 0 => new Task<int>[] { Task.FromResult(1) }, _ => new Task<int>[] { Task.FromResult(2) } })[0];
}
public sealed class TupleLeafPresentClean : ITaskInt
{
    public Task<int> Read()
    {
        (Task<int>, int) pair = (Task.FromResult(1), 0);
        return pair.Item1;
    }
}
public sealed class ReplacedRefilledArrayAfterClearClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array.Clear(tasks, 0, 1);
        tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(2);
        return tasks[0];
    }
}
public sealed class SizedArrayReferenceEqualsClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        _ = object.ReferenceEquals(tasks, tasks);
        return tasks[0];
    }
}
public sealed class PresentNullableValueReadOnlyInClean : ITaskInt
{
    static int ReadIn(in int? value) => value ?? 0;
    public Task<int> Read()
    {
        int? v = 1;
        _ = ReadIn(in v);
        return (Task<int>)(object)v;
    }
}
public sealed class ConditionalArrayReferenceEqualsClean : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        var other = new Task<int>[] { Task.FromResult(2) };
        _ = object.ReferenceEquals(Flag ? tasks : other, tasks);
        return tasks[0];
    }
}
public sealed class AssignedArrayAliasReferenceEqualsClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias;
        alias = tasks;
        _ = object.ReferenceEquals(alias, tasks);
        return tasks[0];
    }
}
public sealed class AssignedArrayAliasReplacedClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias;
        alias = tasks;
        System.Array.Clear(alias, 0, 1);
        tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(2);
        return tasks[0];
    }
}
`
        Assert.Empty(TranslateConsumer(cleanSource).Diagnostics)

        // 3. Shared diamond DAG scaling (17 helpers: 2^17-1 = 131,071 exponential walks vs linear
        // 17 scans with cycle-independent memoization) — both non-null and nullable-tail outcomes.
        let BuildDiamondDag = (levels int32, includeNullableBranch bool) -> {
            let sb = StringBuilder()
            sb.AppendLine("#nullable disable")
            sb.AppendLine("using System.Threading.Tasks;")
            sb.AppendLine("using Library;")
            sb.AppendLine("public sealed class DiamondDag : ITaskInt")
            sb.AppendLine("{")
            sb.AppendLine("    static Task<int> H0(bool b) => Task.FromResult(1);")
            for var i = 1; i <= levels; i++ {
                sb.AppendLine("    static Task<int> H$i(bool b) => b ? H${i - 1}(b) : H${i - 1}(b);")
            }
            if includeNullableBranch {
                sb.AppendLine("    static bool Flag;")
                sb.AppendLine("    static Task<int> Empty() => null;")
                sb.AppendLine("    public Task<int> Read() => Flag ? H$levels(true) : Empty();")
            } else {
                sb.AppendLine("    public Task<int> Read() => H$levels(true);")
            }
            sb.AppendLine("}")
            return sb.ToString()
        }
        let nonNullDag = TranslateConsumer(BuildDiamondDag(16, false))
        Assert.Empty(nonNullDag.Diagnostics)
        Assert.True(
            nonNullDag.Scans > 0 && nonNullDag.Scans <= 32,
            "Expected linear DAG scans, got ${nonNullDag.Scans}."
        )
        let nullableTailDag = TranslateConsumer(BuildDiamondDag(16, true))
        let dagDiag = Assert.Single(nullableTailDag.Diagnostics)
        Assert.Contains("DiamondDag.Read", dagDiag.Message!!, StringComparison.Ordinal)
        Assert.True(
            nullableTailDag.Scans > 0 && nullableTailDag.Scans <= 36,
            "Expected linear DAG scans with nullable branch, got ${nullableTailDag.Scans}."
        )

        // 4. Shared array-alias DAG scaling (17 aliases with init + reassignment: 2^17-1 = 131,071
        // exponential walks vs linear ~17 scans), opposite nullable-content/non-null outcomes,
        // array cycle with nullable exit, and present-array-ref with nullable element control.
        let BuildArrayAliasDag = (depth int32, nullableContent bool) -> {
            let sb = StringBuilder()
            sb.AppendLine("#nullable disable")
            sb.AppendLine("using System.Threading.Tasks;")
            sb.AppendLine("using Library;")
            sb.AppendLine("public sealed class ArrayAliasDag : ITaskInt")
            sb.AppendLine("{")
            sb.AppendLine("    public Task<int> Read()")
            sb.AppendLine("    {")
            sb.AppendLine(
                if nullableContent {
                    "        var a0 = new Task<int>[] { null };"
                } else {
                    "        var a0 = new Task<int>[] { Task.FromResult(1) };"
                }
            )
            for var i = 1; i <= depth; i++ {
                sb.AppendLine("        var a$i = a${i - 1};")
                sb.AppendLine("        a$i = a${i - 1};")
            }
            sb.AppendLine("        return a$depth[0];")
            sb.AppendLine("    }")
            sb.AppendLine("}")
            return sb.ToString()
        }
        let nonNullArrayDag = TranslateConsumer(BuildArrayAliasDag(16, false))
        Assert.Empty(nonNullArrayDag.Diagnostics)
        Assert.True(
            nonNullArrayDag.Scans > 0 && nonNullArrayDag.Scans <= 34,
            "Expected linear array-alias DAG scans, got ${nonNullArrayDag.Scans}."
        )
        Assert.True(
            nonNullArrayDag.NodeVisits > 0 && nonNullArrayDag.NodeVisits <= 40,
            "Expected O(N) candidate-node visits for 17-alias DAG (not O(N^2)), got ${nonNullArrayDag.NodeVisits}."
        )
        Assert.True(
            nonNullArrayDag.OwnerSteps > 0 && nonNullArrayDag.OwnerSteps <= 20,
            "Expected O(N) cached array storage owner steps for 17-alias DAG (not O(N^2)), got ${nonNullArrayDag.OwnerSteps}."
        )
        let largerArrayDag = TranslateConsumer(BuildArrayAliasDag(31, false))
        Assert.Empty(largerArrayDag.Diagnostics)
        Assert.True(
            largerArrayDag.Scans > 0 && largerArrayDag.Scans <= 64,
            "Expected linear 32-alias DAG scans, got ${largerArrayDag.Scans}."
        )
        Assert.True(
            largerArrayDag.NodeVisits > 0 && largerArrayDag.NodeVisits <= 72,
            "Expected O(N) candidate-node visits for 32-alias DAG (not O(N^2)), got ${largerArrayDag.NodeVisits}."
        )
        Assert.True(
            largerArrayDag.OwnerSteps > 0 && largerArrayDag.OwnerSteps <= 35,
            "Expected O(N) cached array storage owner steps for 32-alias DAG (not O(N^2)), got ${largerArrayDag.OwnerSteps}."
        )
        // The oblivious return promotion (#4321) can prove this method's own return nullable before the
        // envelope scans run, so only the linear upper bounds apply here.
        let nullableArrayDag = TranslateConsumer(BuildArrayAliasDag(16, true))
        let arrayDagDiag = Assert.Single(nullableArrayDag.Diagnostics)
        Assert.Contains("ArrayAliasDag.Read", arrayDagDiag.Message!!, StringComparison.Ordinal)
        Assert.True(
            nullableArrayDag.Scans <= 34,
            "Expected linear nullable array-alias DAG scans, got ${nullableArrayDag.Scans}."
        )
        Assert.True(
            nullableArrayDag.NodeVisits <= 40,
            "Expected O(N) candidate-node visits for nullable 17-alias DAG, got ${nullableArrayDag.NodeVisits}."
        )
        Assert.True(
            nullableArrayDag.OwnerSteps <= 20,
            "Expected O(N) cached array storage owner steps for nullable 17-alias DAG, got ${nullableArrayDag.OwnerSteps}."
        )

        let arrayCycleAndDomainSource = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ArrayCycleWithNullableExitImpl : ITaskInt
{
    public Task<int> Read()
    {
        var a = new Task<int>[] { Task.FromResult(1) };
        var b = a;
        a = b;
        b = new Task<int>[] { null };
        return b[0] ?? a[0];
    }
}
public sealed class PresentArrayRefNullableElementImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { null };
        if (tasks != null)
        {
            return tasks[0];
        }
        return Task.FromResult(1);
    }
}
`
        let arrayCycleDiags = TranslateConsumer(arrayCycleAndDomainSource).Diagnostics
        Assert.Contains(
            arrayCycleDiags,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ArrayCycleWithNullableExitImpl.Read")
        )
        Assert.Contains(
            arrayCycleDiags,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PresentArrayRefNullableElementImpl.Read")
        )
        Assert.Equal(2, arrayCycleDiags.Count)

        let BuildIndependentMembers = (count int32, nullableLast bool) -> {
            let source = StringBuilder("#nullable disable\nusing System.Threading.Tasks;\nusing Library;\n")
            for var i = 0; i < count; i++ {
                source.AppendLine(
                    "public sealed class Independent$i : IIndependent$i { public Task<int> Current { get; set; } = Task.FromResult(1); }"
                )
            }
            if nullableLast {
                source.AppendLine(
                    "public static class Writer { public static void Set(Independent${count - 1} value) { value.Current = null; } }"
                )
            }
            return source.ToString()
        }
        let smallMembers = TranslateConsumer(BuildIndependentMembers(16, false))
        let largeMembers = TranslateConsumer(BuildIndependentMembers(32, false))
        Assert.Empty(smallMembers.Diagnostics)
        Assert.Empty(largeMembers.Diagnostics)
        Assert.Equal(1L, smallMembers.CompilationBuilds)
        Assert.Equal(1L, largeMembers.CompilationBuilds)
        Assert.True(smallMembers.CompilationNodes > 0)
        Assert.InRange(largeMembers.CompilationNodes, smallMembers.CompilationNodes, smallMembers.CompilationNodes * 3)
        let nullableMembers = TranslateConsumer(BuildIndependentMembers(32, true))
        let memberDiagnostic = Assert.Single(nullableMembers.Diagnostics)
        Assert.Contains("Independent31.Current", memberDiagnostic.Message, StringComparison.Ordinal)
        Assert.Equal(1L, nullableMembers.CompilationBuilds)
        Assert.InRange(
            nullableMembers.CompilationNodes,
            largeMembers.CompilationNodes,
            largeMembers.CompilationNodes + 100
        )
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_HandlesInheritedImplementationsAwaiterResultsAndParameterDefaults() {
        let librarySource = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public interface INullableTaskInt { [return: MaybeNull] Task<int> Read(); }
    public interface ITaskProp { Task<int> Current { get; } }
#nullable enable
    public interface INullableTaskProp { Task<int>? Current { get; } }
#nullable disable
    public interface ITaskWithArg { Task<int> Read(Task<int> task); }
    public static class NullableValueHolder
    {
        public static int? NullProp => null;
        public static int? NullField = null;
        public static int? NullMethod() => null;
        public static int NonNullProp => 1;
        public static int NonNullField = 1;
        public static int NonNullMethod() => 1;
    }
    public sealed class ValueGenericHolder<T>
    {
        public T Value { get; }
        public ValueGenericHolder(T value) { Value = value; }
    }
}`
        let libraryTree = CSharpSyntaxTree.ParseText(librarySource, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())

        let TranslateConsumer = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Positive cases: inherited interface implementation (method + property, plus no duplicate
        // on subclass of already-implementing base), synchronous awaiter GetAwaiter().GetResult()
        // and ConfigureAwait(false), and parameter default null forwarding.
        let positiveSource = `
#nullable disable
using System.Threading.Tasks;
using Library;
public class NullableParent { public Task<int> Read() => null; }
public sealed class InheritedMethodImpl : NullableParent, ITaskInt { }
public class NullablePropParent { public Task<int> Current => null; }
public sealed class InheritedPropImpl : NullablePropParent, ITaskProp { }
public class DirectBase : ITaskInt { public Task<int> Read() => null; }
public sealed class SubclassOfDirectBase : DirectBase { }
public sealed class SyncAwaiterNullImpl : ITaskInt
{
    static async Task<Task<int>> Missing()
    {
        await Task.Yield();
        return null;
    }
    public Task<int> Read() => Missing().GetAwaiter().GetResult();
}
public sealed class SyncAwaiterConfigureAwaitNullImpl : ITaskInt
{
    static async Task<Task<int>> Missing()
    {
        await Task.Yield();
        return null;
    }
    public Task<int> Read() => Missing().ConfigureAwait(false).GetAwaiter().GetResult();
}
public sealed class ParameterDefaultNullImpl : ITaskWithArg
{
    public Task<int> Read(Task<int> task = null) => task;
}
public class ReimplMethodBase : ITaskInt { public Task<int> Read() => Task.FromResult(1); }
public class ReimplMethodMid : ReimplMethodBase { public new Task<int> Read() => null; }
public sealed class ReimplMethodValue : ReimplMethodMid, ITaskInt { }
public class ExplicitImplBase : ITaskInt
{
    Task<int> ITaskInt.Read() => Task.FromResult(1);
}
public class ExplicitImplMid : ExplicitImplBase
{
    public Task<int> Read() => null;
}
public sealed class ExplicitReimplValue : ExplicitImplMid, ITaskInt { }
public sealed class BoxedProducerNullablePropImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NullProp;
}
public sealed class BoxedProducerNullableFieldImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NullField;
}
public sealed class BoxedProducerNullableMethodImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NullMethod();
}
public sealed class BoxedProducerGenericNullableValueImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)new ValueGenericHolder<int?>(null).Value;
}
public sealed class BoxedNewNullableStructImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)new int?();
}
public sealed class BoxedNullableLocalAssignedNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        int? value = 1;
        value = null;
        return (Task<int>)(object)value;
    }
}
public sealed class BoxedSyncAwaiterNullableValueImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() => (Task<int>)(object)Missing().GetAwaiter().GetResult();
}
public sealed class BoxedSyncAwaiterConfigureAwaitNullableValueImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() => (Task<int>)(object)Missing().ConfigureAwait(false).GetAwaiter().GetResult();
}
public sealed class BoxedHasValueGuardMutatedImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            v = null;
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
public sealed class DefaultNullReadonlyFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public Task<int> Read() => _current;
}
public sealed class ParenthesizedHelperNullImpl : ITaskInt
{
    static Task<int> Empty() => null;
    public Task<int> Read() => ((Empty()));
}
public sealed class DefaultNullFieldBackedPropertyImpl : ITaskProp
{
    public Task<int> Current { get => field; set => field = value; }
}
public struct InitializedStructFieldNullImpl : ITaskInt
{
    readonly Task<int> _current = Task.FromResult(1);
    public InitializedStructFieldNullImpl() { }
    public Task<int> Read() => _current;
}
public struct InitializedStructPropertyNullImpl : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
    public InitializedStructPropertyNullImpl() { }
}
public sealed class DefaultNullMissingSecondCtorImpl : ITaskInt
{
    readonly Task<int> _current;
    public DefaultNullMissingSecondCtorImpl() { _current = Task.FromResult(1); }
    public DefaultNullMissingSecondCtorImpl(int x) { }
    public Task<int> Read() => _current;
}
public sealed class DefaultNullEarlyReturnCtorImpl : ITaskInt
{
    readonly Task<int> _current;
    public DefaultNullEarlyReturnCtorImpl(bool flag)
    {
        if (flag) return;
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
public sealed class DefaultNullPartialFinallyImpl : ITaskInt
{
    readonly Task<int> _current;
    public DefaultNullPartialFinallyImpl(bool flag)
    {
        try { }
        finally { if (flag) _current = Task.FromResult(1); }
    }
    public Task<int> Read() => _current;
}
public sealed class DefaultNullAutoPropImpl : ITaskProp
{
    public Task<int> Current { get; }
}
public sealed class ExternalWriteTargetProp : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
}
public static class ExternalPropWriter
{
    public static void Run() { _ = new ExternalWriteTargetProp { Current = null }; }
}
public sealed class ExternalWriteFieldHolder
{
    public Task<int> Slot = Task.FromResult(1);
}
public static class ExternalFieldWriter
{
    public static void Clear(ExternalWriteFieldHolder holder) { holder.Slot = null; }
}
public sealed class ExternalWriteFieldReaderImpl : ITaskInt
{
    readonly ExternalWriteFieldHolder _holder = new ExternalWriteFieldHolder();
    public Task<int> Read() => _holder.Slot;
}
public sealed class BoxedHasValueTupleWriteImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            (v, _) = ((int?)null, 0);
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
public sealed class BoxedHasValueRefAliasImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            ref var r = ref v;
            r = null;
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
public sealed class BoxedHasValueCallableBoundaryImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            Task<int> F() => (Task<int>)(object)v;
            v = null;
            return F();
        }
        return Task.FromResult(1);
    }
}
public sealed class BoxedHasValueConditionWriteImpl : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    static bool Reset(ref int? x) { x = null; return true; }
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue && Reset(ref v))
        {
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
public sealed class CtorCoalesceNullFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorCoalesceNullFieldImpl() { _current ??= null; }
    public Task<int> Read() => _current;
}
public sealed class CtorSelfAssignFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorSelfAssignFieldImpl() { _current = _current; }
    public Task<int> Read() => _current;
}
public sealed class CtorDirectNullFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorDirectNullFieldImpl() { _current = null; }
    public Task<int> Read() => _current;
}
public sealed class LocalTupleDeconstructNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        int? v = 1;
        (v, _) = ((int?)null, 0);
        return (Task<int>)(object)v;
    }
}
public sealed class ExternalTupleDeconstructPropTarget : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
}
public static class ExternalTupleDeconstructWriter
{
    public static void Run(ExternalTupleDeconstructPropTarget t) { (t.Current, _) = (null, 0); }
}
public record struct DefaultNullRecordStructImpl(Task<int> Current) : ITaskProp;
public record UninitializedRecordClassImpl : ITaskInt
{
    readonly Task<int> _current;
    public Task<int> Read() => _current;
}
public sealed class CtorDeconstructNullFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorDeconstructNullFieldImpl() { (_current, _) = (null, 0); }
    public Task<int> Read() => _current;
}
public sealed class CtorGotoBypassFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorGotoBypassFieldImpl(bool flag)
    {
        if (flag) goto done;
        _current = Task.FromResult(1);
    done:
        return;
    }
    public Task<int> Read() => _current;
}
public sealed class CtorNonExhaustiveSwitchFieldImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorNonExhaustiveSwitchFieldImpl(bool flag)
    {
        switch (flag)
        {
            case true:
                _current = Task.FromResult(1);
                break;
        }
    }
    public Task<int> Read() => _current;
}
`
        let positive = TranslateConsumer(positiveSource)
        Assert.NotEmpty(positive)
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("NullableParent.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("NullablePropParent.Current"))
        let directBaseDiag = Assert.Single(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DirectBase.Read")
        )
        Assert.Equal("MethodDeclaration", directBaseDiag.ConstructKind)
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("SyncAwaiterNullImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("SyncAwaiterConfigureAwaitNullImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ParameterDefaultNullImpl.Read"))
        let reimplMethodDiag = Assert.Single(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ReimplMethodMid.Read")
        )
        Assert.Equal("ClassDeclaration", reimplMethodDiag.ConstructKind)
        let explicitReimplDiag = Assert.Single(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ExplicitImplMid.Read")
        )
        Assert.Equal("ClassDeclaration", explicitReimplDiag.ConstructKind)
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedProducerNullablePropImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedProducerNullableFieldImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedProducerNullableMethodImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedProducerGenericNullableValueImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedNewNullableStructImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedNullableLocalAssignedNullImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedSyncAwaiterNullableValueImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedSyncAwaiterConfigureAwaitNullableValueImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedHasValueGuardMutatedImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullReadonlyFieldImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ParenthesizedHelperNullImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullFieldBackedPropertyImpl.Current")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("InitializedStructFieldNullImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("InitializedStructPropertyNullImpl.Current")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullMissingSecondCtorImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullEarlyReturnCtorImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullPartialFinallyImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullAutoPropImpl.Current"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("ExternalWriteTargetProp.Current"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ExternalWriteFieldReaderImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedHasValueTupleWriteImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedHasValueRefAliasImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedHasValueCallableBoundaryImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("BoxedHasValueConditionWriteImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CtorCoalesceNullFieldImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CtorSelfAssignFieldImpl.Read"))
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CtorDirectNullFieldImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("LocalTupleDeconstructNullImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ExternalTupleDeconstructPropTarget.Current")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("DefaultNullRecordStructImpl.Current")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("UninitializedRecordClassImpl.Read")
        )
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CtorDeconstructNullFieldImpl.Read")
        )
        Assert.Contains(positive, (d TranslationDiagnostic) -> d.Message!!.Contains("CtorGotoBypassFieldImpl.Read"))
        Assert.Contains(
            positive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("CtorNonExhaustiveSwitchFieldImpl.Read")
        )
        Assert.Equal(42, positive.Count)
        Assert.All(
            positive,
            (d TranslationDiagnostic) -> {
                Assert.True(d.IsUnsupported)
                Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, d.DiagnosticId)
                Assert.NotNull(d.Location)
                Assert.Equal("Consumer.cs", d.Location!!.GetLineSpan().Path)
            }
        )

        // Positional record properties (class, struct, default-null, and explicit body without duplicate).
        let recordPositiveSource = `
#nullable enable
using System.Threading.Tasks;
using Library;
public record PositionalRecordValue(Task<int>? Current) : ITaskProp;
public record struct PositionalRecordStructValue(Task<int>? Current) : ITaskProp;
public record ExplicitBodyRecordValue(Task<int>? Current) : ITaskProp
{
    public Task<int>? Current { get; init; } = Current;
}
#nullable disable
public record PositionalRecordDefaultNull(Task<int> Current = null) : ITaskProp;
`
        let recordPositive = TranslateConsumer(recordPositiveSource)
        Assert.Contains(
            recordPositive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PositionalRecordValue.Current")
        )
        Assert.Contains(
            recordPositive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PositionalRecordStructValue.Current")
        )
        let explicitBodyRecordDiag = Assert.Single(
            recordPositive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("ExplicitBodyRecordValue.Current")
        )
        Assert.Equal("PropertyDeclaration", explicitBodyRecordDiag.ConstructKind)
        Assert.Contains(
            recordPositive,
            (d TranslationDiagnostic) -> d.Message!!.Contains("PositionalRecordDefaultNull.Current")
        )
        Assert.Equal(4, recordPositive.Count)

        // 2-file partial class where parts[0] has no base list and parts[1] inherits the cross-project interface:
        // must report exactly once in BOTH merged-part mode (preservePartialParts: false) and preserve-parts mode (true).
        let TranslateTwoFilePartial = (preservePartialParts bool) -> {
            let consumer = CSharpProjectLoader.LoadInMemory([](string, Source string){("A.cs", `
#nullable disable
public partial class PartialInheritedValue { }
`), ("B.cs", `
#nullable disable
using System.Threading.Tasks;
using Library;
public class PartialNullableParent { public Task<int> Read() => null; }
public partial class PartialInheritedValue : PartialNullableParent, ITaskInt { }
`)}, CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(libraryRef)
                    .ToArray(), assemblyName: "Consumer", outputKind: OutputKind.DynamicallyLinkedLibrary)
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let translator = CSharpToGSharpTranslator(preservePartialParts: preservePartialParts)
            let diags = List[TranslationDiagnostic]()
            for doc in consumer.Documents {
                let context = TranslationContext(
                    consumer.Compilation,
                    doc.SemanticModel,
                    doc.FilePath,
                    compilations,
                    compilations
                )
                translator.TranslateDocument(doc, context)
                diags.AddRange(
                    context.Diagnostics.Where(
                        (d TranslationDiagnostic) ->
                        d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                    )
                )
            }
            return diags
        }
        let mergedPartialDiag = Assert.Single(TranslateTwoFilePartial(false))
        Assert.Contains("PartialNullableParent.Read", mergedPartialDiag.Message)
        Assert.Equal("A.cs", mergedPartialDiag.Location!!.GetLineSpan().Path)
        let preservedPartialDiag = Assert.Single(TranslateTwoFilePartial(true))
        Assert.Contains("PartialNullableParent.Read", preservedPartialDiag.Message)
        Assert.Equal("B.cs", preservedPartialDiag.Location!!.GetLineSpan().Path)

        // Equivalent property re-implementation binding change (separate compilation so
        // taint propagation across ITaskProp is isolated to this hierarchy).
        let reimplPropSource = `
#nullable disable
using System.Threading.Tasks;
using Library;
public class ReimplPropBase : ITaskProp { public Task<int> Current => Task.FromResult(1); }
public class ReimplPropMid : ReimplPropBase { public new Task<int> Current => null; }
public sealed class ReimplPropValue : ReimplPropMid, ITaskProp { }
`
        let reimplPropDiags = TranslateConsumer(reimplPropSource)
        let reimplPropDiag = Assert.Single(
            reimplPropDiags,
            (d TranslationDiagnostic) -> d.ConstructKind == "ClassDeclaration" && d.Message!!.Contains(
                "ReimplPropMid.Current"
            )
        )
        Assert.True(reimplPropDiag.IsUnsupported)
        Assert.Equal(CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId, reimplPropDiag.DiagnosticId)
        Assert.NotNull(reimplPropDiag.Location)
        Assert.Equal("Consumer.cs", reimplPropDiag.Location!!.GetLineSpan().Path)

        // Clean controls: non-null inherited method, nullable producer with inherited null method,
        // non-null synchronous awaiter result, guarded/coalesced parameter default, non-default parameter.
        let cleanSource = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class NonNullParent { public Task<int> Read() => Task.FromResult(1); }
public sealed class CleanInheritedImpl : NonNullParent, ITaskInt { }
public class NullableOwnerParent { [return: MaybeNull] public Task<int> Read() => null; }
public sealed class NullableProducerInheritedImpl : NullableOwnerParent, INullableTaskInt { }
public sealed class SyncAwaiterNonNullImpl : ITaskInt
{
    static async Task<Task<int>> Present()
    {
        await Task.Yield();
        return Task.FromResult(1);
    }
    public Task<int> Read() => Present().GetAwaiter().GetResult();
}
public sealed class ParameterDefaultCoalescedImpl : ITaskWithArg
{
    public Task<int> Read(Task<int> task = null) => task ?? Task.FromResult(1);
}
public sealed class ParameterDefaultGuardedImpl : ITaskWithArg
{
    public Task<int> Read(Task<int> task = null)
    {
        if (task != null)
        {
            return task;
        }
        return Task.FromResult(1);
    }
}
public sealed class ParameterNoDefaultImpl : ITaskWithArg
{
    public Task<int> Read(Task<int> task) => task;
}
public class CleanReimplBase : ITaskInt { public Task<int> Read() => Task.FromResult(1); }
public class CleanReimplNullMid : CleanReimplBase { public new Task<int> Read() => null; }
public sealed class UnchangedBindingWithoutReimpl : CleanReimplNullMid { }
public class CleanReimplNonNullMid : CleanReimplBase { public new Task<int> Read() => Task.FromResult(2); }
public sealed class NonNullChangedReimpl : CleanReimplNonNullMid, ITaskInt { }
public class CleanReimplPropBase : ITaskProp { public Task<int> Current => Task.FromResult(1); }
public class CleanReimplPropNullMid : CleanReimplPropBase { public new Task<int> Current => null; }
public sealed class UnchangedPropBindingWithoutReimpl : CleanReimplPropNullMid { }
public class CleanReimplPropNonNullMid : CleanReimplPropBase { public new Task<int> Current => Task.FromResult(2); }
public sealed class NonNullChangedPropReimpl : CleanReimplPropNonNullMid, ITaskProp { }
public class CleanExplicitBase : ITaskInt
{
    Task<int> ITaskInt.Read() => Task.FromResult(1);
    public Task<int> Read() => null;
}
public sealed class CleanSameClassExplicitReimpl : CleanExplicitBase, ITaskInt { }
public class CleanExplicitMidBase : ITaskInt
{
    Task<int> ITaskInt.Read() => Task.FromResult(1);
}
public class CleanExplicitMid : CleanExplicitMidBase
{
    public Task<int> Read() => null;
}
public sealed class CleanExplicitUnchanged : CleanExplicitMid { }
public record CleanPositionalRecord(Task<int> Current) : ITaskProp;
public record NullableProducerPositionalRecord(Task<int>? Current) : INullableTaskProp;
public sealed class BoxedNonNullPropClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NonNullProp;
}
public sealed class BoxedNonNullFieldClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NonNullField;
}
public sealed class BoxedNonNullMethodClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NonNullMethod();
}
public sealed class BoxedGenericNonNullValueClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)new ValueGenericHolder<int>(1).Value;
}
public sealed class BoxedPresentNullableLiteralClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)(int?)1;
}
public sealed class BoxedPresentNewNullableClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)new int?(1);
}
public sealed class BoxedCoalescedNullableClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)(NullableValueHolder.NullProp ?? 1);
}
public sealed class BoxedNullableValuePropClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)NullableValueHolder.NullProp.Value;
}
public sealed class BoxedUnboxedIntCastClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)(int)NullableValueHolder.NullProp;
}
public sealed class BoxedGuardedNullableLocalClean : ITaskInt
{
    public Task<int> Read()
    {
        int? maybe = NullableValueHolder.NullProp;
        if (maybe != null)
        {
            return (Task<int>)(object)maybe;
        }
        return Task.FromResult(1);
    }
}
public sealed class BoxedInitializedPresentLocalClean : ITaskInt
{
    public Task<int> Read()
    {
        int? present = 1;
        return (Task<int>)(object)present;
    }
}
public sealed class BoxedSyncAwaiterNonNullIntClean : ITaskInt
{
    static Task<int> Present() => Task.FromResult(1);
    public Task<int> Read() => (Task<int>)(object)Present().GetAwaiter().GetResult();
}
public sealed class BoxedSyncAwaiterCoalescedNullableValueClean : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() => (Task<int>)(object)(Missing().GetAwaiter().GetResult() ?? 1);
}
public sealed class BoxedSyncAwaiterHasValueGuardedClean : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
public sealed class BoxedSyncAwaiterEarlyExitHasValueGuardedClean : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (!v.HasValue)
        {
            return Task.FromResult(1);
        }
        return (Task<int>)(object)v;
    }
}
public sealed class BoxedSyncAwaiterValuePropertyClean : ITaskInt
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        return v.HasValue ? (Task<int>)(object)v.Value : Task.FromResult(1);
    }
}
public sealed class InitializedSingleCtorFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public InitializedSingleCtorFieldClean() { _current = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
public sealed class ParenthesizedHelperPresentClean : ITaskInt
{
    static Task<int> Present() => Task.FromResult(1);
    public Task<int> Read() => ((Present()));
}
public sealed class InitializedFieldBackedPropertyClean : ITaskProp
{
    public Task<int> Current { get => field; set => field = value; } = Task.FromResult(1);
}
public sealed class CoalescedFieldBackedPropertyClean : ITaskProp
{
    public Task<int> Current { get => field ?? Task.FromResult(1); set => field = value; }
}
public struct InitializedStaticStructFieldClean : ITaskInt
{
    static readonly Task<int> _current = Task.FromResult(1);
    public Task<int> Read() => _current;
}
public sealed class InitializedChainedCtorsFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public InitializedChainedCtorsFieldClean() { _current = Task.FromResult(1); }
    public InitializedChainedCtorsFieldClean(int x) : this() { }
    public Task<int> Read() => _current;
}
public sealed class InitializedThrowGuardCtorFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public InitializedThrowGuardCtorFieldClean(bool flag)
    {
        if (flag) throw new System.InvalidOperationException();
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
public sealed class InitializedIfElseCtorFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public InitializedIfElseCtorFieldClean(bool flag)
    {
        if (flag) { _current = Task.FromResult(1); }
        else { _current = Task.FromResult(2); }
    }
    public Task<int> Read() => _current;
}
public sealed class InitializedExhaustiveFinallyClean : ITaskInt
{
    readonly Task<int> _current;
    public InitializedExhaustiveFinallyClean(bool flag)
    {
        try { }
        finally
        {
            if (flag) _current = Task.FromResult(1);
            else _current = Task.FromResult(2);
        }
    }
    public Task<int> Read() => _current;
}
public sealed class CoalesceAssignNullPresentLocalClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int> cur = Task.FromResult(1);
        cur ??= null;
        return cur;
    }
}
public sealed class CtorCoalesceNonNullFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorCoalesceNonNullFieldClean() { _current ??= Task.FromResult(1); }
    public Task<int> Read() => _current;
}
public sealed class SizedArrayReadOnlyLengthClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        if (tasks != null && tasks.Length == 1)
        {
            _ = tasks[0];
        }
        return tasks[0];
    }
}
public sealed class InitializerArrayReadOnlyCallClean : ITaskInt
{
    static Task<int> Inspect(Task<int>[] items) => items[0];
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        _ = Inspect(tasks);
        _ = object.ReferenceEquals(tasks, tasks);
        return tasks[0];
    }
}
public sealed class InitializerArrayReadOnlyHelperClean : ITaskInt
{
    static Task<int> Inspect(Task<int>[] items) => items[0];
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        _ = Inspect(tasks);
        return tasks[0];
    }
}
public sealed class InitializerArrayReferenceIdentityClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        _ = object.ReferenceEquals(tasks, tasks);
        return tasks[0];
    }
}
public sealed class ReferenceUpcastArrayAliasClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias = tasks;
        object boxed = alias;
        _ = object.ReferenceEquals(alias, boxed);
        return tasks[0];
    }
}
public sealed class InterfaceUpcastArrayAliasClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.ICloneable alias = tasks;
        _ = object.ReferenceEquals(alias, tasks);
        return tasks[0];
    }
}
public sealed class LocalTupleDeconstructNonNullClean : ITaskInt
{
    public Task<int> Read()
    {
        int? v = 1;
        (v, _) = ((int?)2, 0);
        return (Task<int>)(object)v;
    }
}
public record CtorInitializedRecordClassClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorInitializedRecordClassClean() { _current = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
public sealed class CtorDeconstructInitFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorDeconstructInitFieldClean() { (_current, _) = (Task.FromResult(1), 0); }
    public Task<int> Read() => _current;
}
public sealed class GenericDefaultNonNullIntBoxClean : ITaskInt
{
    static T Empty<T>() => default(T);
    public Task<int> Read() => (Task<int>)(object)Empty<int>();
}
public sealed class MethodReturnedNonNullArrayClean : ITaskInt
{
    static Task<int>[] Make() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read() => Make()[0];
}
public sealed class PropertyReturnedNonNullArrayClean : ITaskInt
{
    static Task<int>[] Items => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read() => Items[0];
}
public sealed class CtorExhaustiveSwitchFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorExhaustiveSwitchFieldClean(bool flag)
    {
        switch (flag)
        {
            case true:
                _current = Task.FromResult(1);
                break;
            default:
                _current = Task.FromResult(2);
                break;
        }
    }
    public Task<int> Read() => _current;
}
public sealed class CtorGotoBothPathsInitFieldClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorGotoBothPathsInitFieldClean(bool flag)
    {
        if (flag)
        {
            _current = Task.FromResult(1);
            goto done;
        }
        _current = Task.FromResult(2);
    done:
        return;
    }
    public Task<int> Read() => _current;
}
`
        Assert.Empty(TranslateConsumer(cleanSource))

        // Separate compilation for `target.Current ??= null` on a present-initialized property so
        // pre-existing oblivious `??=` taint on ITaskProp doesn't cross-taint unrelated `#nullable disable` classes.
        let coalesceAssignPresentPropClean = `
#nullable enable
using System.Threading.Tasks;
using Library;
public sealed class CoalesceAssignNullPresentPropClean : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
}
public static class CoalesceAssignNullExternalTouch
{
    public static void Touch(CoalesceAssignNullPresentPropClean target) { target.Current ??= null; }
}
`
        Assert.Empty(TranslateConsumer(coalesceAssignPresentPropClean))

        // Standalone compilations without sibling ITaskProp null implementers so cross-taint cannot mask
        // implicit backing-field or struct-default property detection (ADR-0154).
        let standaloneFieldBackedDefault = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DefaultNullFieldBackedPropertyStandaloneImpl : ITaskProp
{
    public Task<int> Current { get => field; set => field = value; }
}
`
        let standaloneFieldBackedDiag = Assert.Single(TranslateConsumer(standaloneFieldBackedDefault))
        Assert.Contains("DefaultNullFieldBackedPropertyStandaloneImpl.Current", standaloneFieldBackedDiag.Message!!)

        let standaloneStructPropDefault = `
#nullable disable
using System.Threading.Tasks;
using Library;
public struct InitializedStructPropertyStandaloneImpl : ITaskProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1);
    public InitializedStructPropertyStandaloneImpl() { }
}
`
        let standaloneStructPropDiag = Assert.Single(TranslateConsumer(standaloneStructPropDefault))
        Assert.Contains("InitializedStructPropertyStandaloneImpl.Current", standaloneStructPropDiag.Message!!)

        let standaloneRequiredStructField = `
#nullable disable
using System.Threading.Tasks;
using Library;
public struct RequiredStructFieldNullStandaloneImpl : ITaskInt
{
    public required Task<int> Current;
    public Task<int> Read() => Current;
}
`
        let requiredStructFieldDiag = Assert.Single(TranslateConsumer(standaloneRequiredStructField))
        Assert.Contains("RequiredStructFieldNullStandaloneImpl.Read", requiredStructFieldDiag.Message!!)

        let standaloneRequiredStructProp = `
#nullable disable
using System.Threading.Tasks;
using Library;
public struct RequiredStructPropNullStandaloneImpl : ITaskProp
{
    public required Task<int> Current { get; set; }
}
`
        let requiredStructPropDiag = Assert.Single(TranslateConsumer(standaloneRequiredStructProp))
        Assert.Contains("RequiredStructPropNullStandaloneImpl.Current", requiredStructPropDiag.Message!!)

        let standaloneRequiredClassClean = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredClassFieldClean : ITaskInt
{
    public required Task<int> Current;
    public Task<int> Read() => Current;
}
public sealed class RequiredClassPropClean : ITaskProp
{
    public required Task<int> Current { get; set; }
}
`
        Assert.Empty(TranslateConsumer(standaloneRequiredClassClean))

        let standaloneNoOpSetterBacking = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NoOpSetterBackingFieldStandaloneImpl : ITaskProp
{
    public NoOpSetterBackingFieldStandaloneImpl() { Current = Task.FromResult(1); }
    public Task<int> Current { get => field; set { } }
}
`
        let noOpSetterDiag = Assert.Single(TranslateConsumer(standaloneNoOpSetterBacking))
        Assert.Contains("NoOpSetterBackingFieldStandaloneImpl.Current", noOpSetterDiag.Message!!)

        let standaloneConditionalSetterBacking = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ConditionalSetterBackingFieldStandaloneImpl : ITaskProp
{
    static bool Flag;
    public ConditionalSetterBackingFieldStandaloneImpl() { Current = Task.FromResult(1); }
    public Task<int> Current { get => field; set { if (Flag) field = value; } }
}
`
        let conditionalSetterDiag = Assert.Single(TranslateConsumer(standaloneConditionalSetterBacking))
        Assert.Contains("ConditionalSetterBackingFieldStandaloneImpl.Current", conditionalSetterDiag.Message!!)

        let standaloneRealSetterBackingClean = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorAssignedRealSetterBackingFieldClean : ITaskProp
{
    public CtorAssignedRealSetterBackingFieldClean() { Current = Task.FromResult(1); }
    public Task<int> Current { get => field; set => field = value; }
}
`
        Assert.Empty(TranslateConsumer(standaloneRealSetterBackingClean))

        let standaloneIgnoringSetterBacking = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IgnoringSetterBackingFieldStandaloneImpl : ITaskProp
{
    public IgnoringSetterBackingFieldStandaloneImpl() { Current = Task.FromResult(1); }
    public Task<int> Current { get => field; set { field = null; } }
}
`
        let ignoringSetterDiag = Assert.Single(TranslateConsumer(standaloneIgnoringSetterBacking))
        Assert.Contains("IgnoringSetterBackingFieldStandaloneImpl.Current", ignoringSetterDiag.Message!!)

        let standaloneNullInitSetterBacking = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NullInitSetterBackingFieldStandaloneImpl : ITaskProp
{
    public Task<int> Current { get => field; set { } } = null;
}
`
        let nullInitSetterDiag = Assert.Single(TranslateConsumer(standaloneNullInitSetterBacking))
        Assert.Contains("NullInitSetterBackingFieldStandaloneImpl.Current", nullInitSetterDiag.Message!!)

        let standaloneVirtualSetterBacking = `
#nullable disable
using System.Threading.Tasks;
using Library;
public class VirtualSetterBackingFieldStandaloneImpl : ITaskProp
{
    public VirtualSetterBackingFieldStandaloneImpl() { Current = Task.FromResult(1); }
    public virtual Task<int> Current { get => field; set => field = value; }
}
`
        let virtualSetterDiag = Assert.Single(TranslateConsumer(standaloneVirtualSetterBacking))
        Assert.Contains("VirtualSetterBackingFieldStandaloneImpl.Current", virtualSetterDiag.Message!!)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_HandlesReducedExtensionByRefReceivers() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Reduced extension receiver `value.Reset()` must reject identically to static `Extensions.Reset(ref value)`.
        let reducedExtDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class Extensions { public static void Reset(this ref int? value) => value = null; }
public sealed class ReducedExtensionRefWriteStandaloneImpl : ITaskInt
{
    public Task<int> Read()
    {
        int? value = 1;
        value.Reset();
        return (Task<int>)(object)value;
    }
}
`))
        Assert.True(reducedExtDiag.IsUnsupported)
        Assert.Contains("ReducedExtensionRefWriteStandaloneImpl.Read", reducedExtDiag.Message!!)

        let staticExtDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class Extensions { public static void Reset(this ref int? value) => value = null; }
public sealed class StaticExtensionRefWriteStandaloneImpl : ITaskInt
{
    public Task<int> Read()
    {
        int? value = 1;
        Extensions.Reset(ref value);
        return (Task<int>)(object)value;
    }
}
`))
        Assert.True(staticExtDiag.IsUnsupported)
        Assert.Contains("StaticExtensionRefWriteStandaloneImpl.Read", staticExtDiag.Message!!)

        // Reduced extension receiver on a field in another method exercises the compilation index.
        let fieldExtDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class Extensions { public static void Reset(this ref int? value) => value = null; }
public sealed class ReducedExtensionFieldRefWriteStandaloneImpl : ITaskInt
{
    static int? _value = 1;
    public static void Clear() => _value.Reset();
    public Task<int> Read() => (Task<int>)(object)_value;
}
`))
        Assert.True(fieldExtDiag.IsUnsupported)
        Assert.Contains("ReducedExtensionFieldRefWriteStandaloneImpl.Read", fieldExtDiag.Message!!)

        // Read-only `this in` extension receiver and known no-op `this ref` extension receiver stay clean.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class Extensions { public static int ReadIn(this in int? value) => value ?? 0; }
public sealed class ReadOnlyExtensionInReceiverClean : ITaskInt
{
    public Task<int> Read()
    {
        int? value = 1;
        _ = value.ReadIn();
        return (Task<int>)(object)value;
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class Extensions { public static void Touch(this ref int? value) { _ = value; } }
public sealed class NoOpExtensionRefReceiverClean : ITaskInt
{
    public Task<int> Read()
    {
        int? value = 1;
        value.Touch();
        return (Task<int>)(object)value;
    }
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_SeparatesRefAliasCreationAndNoOpRefCallsFromActualWrites() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Unused ref alias, known no-op ref call, non-null write through alias, and unused field alias stay clean.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class UnusedRefAliasTaskClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        ref Task<int> alias = ref task;
        return task;
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class KnownNoOpRefCallTaskClean : ITaskInt
{
    static void Touch(ref Task<int> value) { _ = value; }
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        Touch(ref task);
        return task;
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RefAliasNonNullWriteTaskClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        ref Task<int> alias = ref task;
        alias = Task.FromResult(2);
        return task;
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class UnusedFieldRefAliasTaskClean : ITaskInt
{
    static Task<int> _current = Task.FromResult(1);
    public static void Peek() { ref Task<int> alias = ref _current; _ = alias; }
    public Task<int> Read() => _current;
}
`))

        // Null write through ref alias (local + field) and unknown/interface ref call escape are rejected.
        let localAliasNullDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RefAliasNullWriteTaskStandaloneImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        ref Task<int> alias = ref task;
        alias = null;
        return task;
    }
}
`))
        Assert.True(localAliasNullDiag.IsUnsupported)
        Assert.Contains("RefAliasNullWriteTaskStandaloneImpl.Read", localAliasNullDiag.Message!!)

        let fieldAliasNullDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FieldRefAliasNullWriteTaskStandaloneImpl : ITaskInt
{
    static Task<int> _current = Task.FromResult(1);
    public static void Clear() { ref Task<int> alias = ref _current; alias = null; }
    public Task<int> Read() => _current;
}
`))
        Assert.True(fieldAliasNullDiag.IsUnsupported)
        Assert.Contains("FieldRefAliasNullWriteTaskStandaloneImpl.Read", fieldAliasNullDiag.Message!!)

        let unknownEscapeDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public interface IRefMutator { void Mutate(ref Task<int> value); }
public sealed class UnknownInterfaceRefCallTaskStandaloneImpl : ITaskInt
{
    static IRefMutator Mutator;
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        Mutator.Mutate(ref task);
        return task;
    }
}
`))
        Assert.True(unknownEscapeDiag.IsUnsupported)
        Assert.Contains("UnknownInterfaceRefCallTaskStandaloneImpl.Read", unknownEscapeDiag.Message!!)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_InspectsSpreadOperandElementNullability() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        let defaultSpreadDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DefaultArraySpreadImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Task<int>[1]];
        return tasks[0];
    }
}
`))
        Assert.Contains("DefaultArraySpreadImpl.Read", defaultSpreadDiag.Message!!)

        let nestedSpreadDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedArraySpreadImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. (Task<int>[])[.. new Task<int>[1]]];
        return tasks[0];
    }
}
`))
        Assert.Contains("NestedArraySpreadImpl.Read", nestedSpreadDiag.Message!!)

        let condSpreadDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ConditionalArraySpreadImpl : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. Flag ? new Task<int>[] { Task.FromResult(1) } : new Task<int>[1]];
        return tasks[0];
    }
}
`))
        Assert.Contains("ConditionalArraySpreadImpl.Read", condSpreadDiag.Message!!)

        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NonNullArraySpreadClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Task<int>[] { Task.FromResult(1) }];
        return tasks[0];
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NonNullConditionalArraySpreadClean : ITaskInt
{
    static bool Flag;
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. Flag ? new Task<int>[] { Task.FromResult(1) } : new Task<int>[] { Task.FromResult(2) }];
        return tasks[0];
    }
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ResolvesPartialTypeFieldInitializersAcrossFiles() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateFiles = (files [](string, Source string)) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                files,
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let diags = List[TranslationDiagnostic]()
            for doc in consumer.Documents {
                let context = TranslationContext(
                    consumer.Compilation,
                    doc.SemanticModel,
                    doc.FilePath,
                    compilations,
                    compilations
                )
                CSharpToGSharpTranslator().TranslateDocument(doc, context)
                for d in context.Diagnostics {
                    if d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId {
                        diags.Add(d)
                    }
                }
            }
            return diags
        }

        let partA = `
#nullable disable
using System.Threading.Tasks;
using Library;
public partial class PartialFieldArrayImpl : ITaskInt
{
    public Task<int> Read() => tasks[0];
}
`
        let partBNull = `
#nullable disable
using System.Threading.Tasks;
public partial class PartialFieldArrayImpl
{
    Task<int>[] tasks = new Task<int>[1];
}
`
        let partBClean = `
#nullable disable
using System.Threading.Tasks;
public partial class PartialFieldArrayImpl
{
    Task<int>[] tasks = new Task<int>[] { Task.FromResult(1) };
}
`
        let abNullDiag = Assert.Single(TranslateFiles([](string, Source string){("A.cs", partA), ("B.cs", partBNull)}))
        Assert.Contains("PartialFieldArrayImpl.Read", abNullDiag.Message!!)
        let baNullDiag = Assert.Single(TranslateFiles([](string, Source string){("B.cs", partBNull), ("A.cs", partA)}))
        Assert.Contains("PartialFieldArrayImpl.Read", baNullDiag.Message!!)
        Assert.Empty(TranslateFiles([](string, Source string){("A.cs", partA), ("B.cs", partBClean)}))
        Assert.Empty(TranslateFiles([](string, Source string){("B.cs", partBClean), ("A.cs", partA)}))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_TracksHelperAndGetterReturnedArrayAliases() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        let helperClearDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class HelperReturnedArrayClearedImpl : ITaskInt
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    Task<int>[] Items() => _items;
    public Task<int> Read()
    {
        Array.Clear(Items(), 0, 1);
        return _items[0];
    }
}
`))
        Assert.Contains("HelperReturnedArrayClearedImpl.Read", helperClearDiag.Message!!)

        let getterClearDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class GetterReturnedArrayClearedImpl : ITaskInt
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    Task<int>[] ItemsProp { get { return _items; } }
    public Task<int> Read()
    {
        Array.Clear(ItemsProp, 0, 1);
        return _items[0];
    }
}
`))
        Assert.Contains("GetterReturnedArrayClearedImpl.Read", getterClearDiag.Message!!)

        let helperElemWriteDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class HelperReturnedArrayElementWriteImpl : ITaskInt
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    Task<int>[] Items() => _items;
    public Task<int> Read()
    {
        Items()[0] = null;
        return _items[0];
    }
}
`))
        Assert.Contains("HelperReturnedArrayElementWriteImpl.Read", helperElemWriteDiag.Message!!)

        Assert.Empty(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class FreshArrayFactoryClearedClean : ITaskInt
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    static Task<int>[] Fresh() => new Task<int>[] { Task.FromResult(2) };
    public Task<int> Read()
    {
        Array.Clear(Fresh(), 0, 1);
        return _items[0];
    }
}
`))

        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class HelperReturnedArrayReferenceEqualsClean : ITaskInt
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    Task<int>[] Items() => _items;
    public Task<int> Read()
    {
        _ = object.ReferenceEquals(Items(), _items);
        return _items[0];
    }
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_PairsTupleDeconstructionArrayAliasesBySlot() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        let assignedTupleDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class TupleDeconstructArrayAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Array alias;
        int unused;
        (alias, unused) = (tasks, 0);
        Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
`))
        Assert.Contains("TupleDeconstructArrayAliasClearImpl.Read", assignedTupleDiag.Message!!)

        let varDeconstructDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class VarTupleDeconstructArrayAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var (alias, _) = ((Array)tasks, 0);
        Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
`))
        Assert.Contains("VarTupleDeconstructArrayAliasClearImpl.Read", varDeconstructDiag.Message!!)

        // Clearing an array bound from a DIFFERENT tuple slot must not taint `tasks`.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class TupleDeconstructOtherSlotClearedClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var other = new Task<int>[] { Task.FromResult(2) };
        Array a1;
        Array a2;
        (a1, a2) = (tasks, other);
        Array.Clear(a2, 0, 1);
        return tasks[0];
    }
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_BoundsAliasEdgeVisitsAcrossPureAndMutatingChains() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateMeasured = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            using let measurements = CompilationMeasurements.Start("issue-5964-alias-edges")
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            let edgeVisits = measurements.GetCounter("translation.cross_project_envelope_alias_edge_visits")
            let diags = context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            return (Diagnostics: diags, AliasEdgeVisits: edgeVisits)
        }

        let BuildChain = (links int32, mutateEachLink bool) -> {
            let sb = StringBuilder()
            sb.AppendLine("#nullable disable")
            sb.AppendLine("using System;")
            sb.AppendLine("using System.Threading.Tasks;")
            sb.AppendLine("using Library;")
            sb.AppendLine("public sealed class AliasChainCallScaling : ITaskInt")
            sb.AppendLine("{")
            sb.AppendLine("    public Task<int> Read()")
            sb.AppendLine("    {")
            sb.AppendLine("        var a0 = new Task<int>[] { Task.FromResult(1) };")
            for var i = 1; i <= links; i++ {
                sb.AppendLine("        var a$i = a${i - 1};")
            }
            for var i = 0; i <= links; i++ {
                if mutateEachLink {
                    sb.AppendLine("        Array.Clear(a$i, 0, 1);")
                } else {
                    sb.AppendLine("        _ = object.ReferenceEquals(a$i, a$i);")
                }
            }
            sb.AppendLine("        return a$links[0];")
            sb.AppendLine("    }")
            sb.AppendLine("}")
            return sb.ToString()
        }

        let pure16 = TranslateMeasured(BuildChain(16, false))
        Assert.Empty(pure16.Diagnostics)
        Assert.Equal(0L, pure16.AliasEdgeVisits)

        let pure32 = TranslateMeasured(BuildChain(32, false))
        Assert.Empty(pure32.Diagnostics)
        Assert.Equal(0L, pure32.AliasEdgeVisits)

        let clear16 = TranslateMeasured(BuildChain(16, true))
        let clear16Diag = Assert.Single(clear16.Diagnostics)
        Assert.Contains("AliasChainCallScaling.Read", clear16Diag.Message!!)
        Assert.True(
            clear16.AliasEdgeVisits > 0 && clear16.AliasEdgeVisits <= 40,
            "Expected O(N) alias edge visits for 17-link mutating chain (not O(N^2)), got ${clear16.AliasEdgeVisits}."
        )

        let clear32 = TranslateMeasured(BuildChain(32, true))
        let clear32Diag = Assert.Single(clear32.Diagnostics)
        Assert.Contains("AliasChainCallScaling.Read", clear32Diag.Message!!)
        Assert.True(
            clear32.AliasEdgeVisits > 0 && clear32.AliasEdgeVisits <= 72,
            "Expected O(N) alias edge visits for 33-link mutating chain (not O(N^2)), got ${clear32.AliasEdgeVisits}."
        )

        // Mutable-view call `AsSpan` must NOT be filtered as pure.
        let asSpanEscape = TranslateMeasured(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class LiteralArrayAsSpanMutatedImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var span = MemoryExtensions.AsSpan(tasks);
        span[0] = null;
        return tasks[0];
    }
}
`)
        let asSpanDiag = Assert.Single(asSpanEscape.Diagnostics)
        Assert.Contains("LiteralArrayAsSpanMutatedImpl.Read", asSpanDiag.Message!!)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RejectsFieldReadAndThisEscapeBeforeConstructorInit() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        let readBeforeInitDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class CtorReadBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorReadBeforeInitImpl()
    {
        Console.WriteLine(object.ReferenceEquals(Read(), null));
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorReadBeforeInitImpl.Read", readBeforeInitDiag.Message!!)

        let thisEscapeBeforeInitDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorThisEscapeBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    static void Inspect(ITaskInt value) { _ = value.Read(); }
    public CtorThisEscapeBeforeInitImpl()
    {
        Inspect(this);
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorThisEscapeBeforeInitImpl.Read", thisEscapeBeforeInitDiag.Message!!)

        let fieldReadBeforeInitDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorDirectFieldReadBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorDirectFieldReadBeforeInitImpl()
    {
        var prior = _current;
        _ = prior;
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorDirectFieldReadBeforeInitImpl.Read", fieldReadBeforeInitDiag.Message!!)

        // Clean controls: read AFTER init, and static/other-field work BEFORE init.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class CtorReadAfterInitClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorReadAfterInitClean()
    {
        _current = Task.FromResult(1);
        Console.WriteLine(object.ReferenceEquals(Read(), null));
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorOtherFieldAndStaticWorkBeforeInitClean : ITaskInt
{
    readonly int _other;
    readonly Task<int> _current;
    public CtorOtherFieldAndStaticWorkBeforeInitClean()
    {
        _other = 42;
        _current = Task.FromResult(_other);
    }
    public Task<int> Read() => _current;
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_AllowsHarmlessInstanceHelperCallsBeforeConstructorInit() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Known harmless source helpers (empty, other-field, transitive, custom other-field property) stay clean.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorNoOpHelperBeforeInitClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorNoOpHelperBeforeInitClean()
    {
        NoOp();
        _current = Task.FromResult(1);
    }
    void NoOp() { }
    public Task<int> Read() => _current;
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorOtherFieldHelperBeforeInitClean : ITaskInt
{
    int _other;
    readonly Task<int> _current;
    public CtorOtherFieldHelperBeforeInitClean()
    {
        InitOther();
        _current = Task.FromResult(_other);
    }
    void InitOther() => SetOther(7);
    void SetOther(int v) { _other = v; }
    public Task<int> Read() => _current;
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorHarmlessCustomPropBeforeInitClean : ITaskInt
{
    int _other;
    int Other { get => _other; set => _other = value; }
    readonly Task<int> _current;
    public CtorHarmlessCustomPropBeforeInitClean()
    {
        Other = 5;
        _current = Task.FromResult(Other);
    }
    public Task<int> Read() => _current;
}
`))

        // Helpers that read the member, publish `this`, or dispatch virtually must still reject.
        let helperReadsMemberDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorHelperReadsMemberBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorHelperReadsMemberBeforeInitImpl()
    {
        Log();
        _current = Task.FromResult(1);
    }
    void Log() { _ = Read(); }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorHelperReadsMemberBeforeInitImpl.Read", helperReadsMemberDiag.Message!!)

        let helperPublishesThisDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorHelperPublishesThisBeforeInitImpl : ITaskInt
{
    static object Sink;
    readonly Task<int> _current;
    public CtorHelperPublishesThisBeforeInitImpl()
    {
        Publish();
        _current = Task.FromResult(1);
    }
    void Publish() { Sink = this; }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorHelperPublishesThisBeforeInitImpl.Read", helperPublishesThisDiag.Message!!)

        let virtualHelperDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class CtorVirtualHelperBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorVirtualHelperBeforeInitImpl()
    {
        Hook();
        _current = Task.FromResult(1);
    }
    public virtual void Hook() { }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorVirtualHelperBeforeInitImpl.Read", virtualHelperDiag.Message!!)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_PreservesIncomingStateAcrossFinallyBlocksForExposureChecks() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Dominating assignment inside finally (and nested finally) protects subsequent reads in successor blocks.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorFinallyAssignedThenCondReadClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorFinallyAssignedThenCondReadClean(bool flag)
    {
        try { }
        finally
        {
            _current = Task.FromResult(1);
            if (flag) _ = _current;
        }
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorNestedFinallyAssignedThenReadClean : ITaskInt
{
    readonly Task<int> _current;
    public CtorNestedFinallyAssignedThenReadClean(bool flag)
    {
        try { }
        finally
        {
            try { _current = Task.FromResult(1); }
            finally { if (flag) _ = Read(); }
        }
    }
    public Task<int> Read() => _current;
}
`))

        // Genuinely uninitialized branch or pre-init read inside finally must reject.
        let condInitReadDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorFinallyConditionalInitThenReadImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorFinallyConditionalInitThenReadImpl(bool flag)
    {
        try { }
        finally
        {
            if (flag) _current = Task.FromResult(1);
            _ = Read();
            _current = Task.FromResult(2);
        }
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorFinallyConditionalInitThenReadImpl.Read", condInitReadDiag.Message!!)

        let preInitFinallyDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorFinallyReadBeforeInitImpl : ITaskInt
{
    readonly Task<int> _current;
    public CtorFinallyReadBeforeInitImpl()
    {
        try { }
        finally
        {
            _ = Read();
            _current = Task.FromResult(1);
        }
    }
    public Task<int> Read() => _current;
}
`))
        Assert.Contains("CtorFinallyReadBeforeInitImpl.Read", preInitFinallyDiag.Message!!)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_DistinguishesTrustedFrameworkViewsFromCustomAsSpanAndAsMemory() {
        let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
}
`, path: "Library.cs")
        let library = CSharpCompilation.Create(
            "Library",
            []SyntaxTree{libraryTree},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Disable
            )
        )
        using let image = MemoryStream()
        let emit = library.Emit(image)
        Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
        let libraryRef = MetadataReference.CreateFromImage(image.ToArray())
        let TranslateIsolated = (consumerSource string) -> {
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader.RuntimeReferences().Append(libraryRef).ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        // Custom AsSpan / AsMemory / extension AsSpan returning a default-filled array must reject.
        let customAsSpanDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
class Provider { public Task<int>[] AsSpan() => new Task<int>[1]; }
public sealed class CustomProviderAsSpanSpreadNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Provider().AsSpan()];
        return tasks[0];
    }
}
`))
        Assert.Contains("CustomProviderAsSpanSpreadNullImpl.Read", customAsSpanDiag.Message!!)

        let customAsMemoryDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
class Provider { public Task<int>[] AsMemory() => new Task<int>[1]; }
public sealed class CustomProviderAsMemorySpreadNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Provider().AsMemory()];
        return tasks[0];
    }
}
`))
        Assert.Contains("CustomProviderAsMemorySpreadNullImpl.Read", customAsMemoryDiag.Message!!)

        let customExtAsSpanDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
static class CustomViewExt { public static Task<int>[] AsSpan(this Task<int>[] source) => new Task<int>[1]; }
public sealed class CustomExtensionAsSpanSpreadNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var nonNull = new Task<int>[] { Task.FromResult(1) };
        Task<int>[] tasks = [.. CustomViewExt.AsSpan(nonNull)];
        return tasks[0];
    }
}
`))
        Assert.Contains("CustomExtensionAsSpanSpreadNullImpl.Read", customExtAsSpanDiag.Message!!)

        let frameworkDefaultSpanDiag = Assert.Single(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class FrameworkAsSpanDefaultArraySpreadNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. MemoryExtensions.AsSpan(new Task<int>[1])];
        return tasks[0];
    }
}
`))
        Assert.Contains("FrameworkAsSpanDefaultArraySpreadNullImpl.Read", frameworkDefaultSpanDiag.Message!!)

        // Real framework view over non-null array and custom non-null factory stay clean.
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class FrameworkAsSpanNonNullArraySpreadClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. MemoryExtensions.AsSpan(new Task<int>[] { Task.FromResult(1) })];
        return tasks[0];
    }
}
`))
        Assert.Empty(TranslateIsolated(`
#nullable disable
using System.Threading.Tasks;
using Library;
class NonNullProvider { public Task<int>[] AsSpan() => new Task<int>[] { Task.FromResult(1) }; }
public sealed class CustomProviderAsSpanNonNullFactorySpreadClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new NonNullProvider().AsSpan()];
        return tasks[0];
    }
}
`))
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ProvesSequenceContentsFromConstructorsInitializersAndSources() {
        // Constructor sequence contents and initializer additions both fill the spread source.
        AssertEnvelopeRejected("CtorContentDefaultSlotImpl", `
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class CtorContentDefaultSlotImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new List<Task<int>>(new Task<int>[1]) { Task.FromResult(1) }];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class EmptyCtorInitializerClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new List<Task<int>> { Task.FromResult(1) }];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class CapacityCtorInitializerClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new List<Task<int>>(4) { Task.FromResult(1) }];
        return tasks[0];
    }
}
`)
        // A non-array sequence from source code is proven by its returned contents only.
        AssertEnvelopeRejected("CustomSpanProviderDefaultImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
class SpanProvider { public Span<Task<int>> AsSpan() => new Task<int>[1]; }
public sealed class CustomSpanProviderDefaultImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new SpanProvider().AsSpan()];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
class SpanProvider { public Span<Task<int>> AsSpan() => new Task<int>[] { Task.FromResult(1) }; }
public sealed class CustomSpanProviderNonNullClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new SpanProvider().AsSpan()];
        return tasks[0];
    }
}
`)
        AssertEnvelopeRejected("ParameterArrayElementImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ParameterArrayElementImpl : ITaskInt
{
    static Task<int> First(Task<int>[] xs) => xs[0];
    public Task<int> Read() => First(new Task<int>[1]);
}
`)
        AssertEnvelopeRejected("UnknownLocalListSpreadImpl", `
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class UnknownLocalListSpreadImpl : ITaskInt
{
    public Task<int> Read()
    {
        var list = new List<Task<int>>();
        list.Add(null);
        Task<int>[] tasks = [.. list];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_BindsReturnedFormalAliasesToActualArguments() {
        AssertEnvelopeRejected("ReturnedFormalClearedImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedFormalClearedImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    public Task<int> Read()
    {
        System.Array.Clear(Pass(_items), 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("NestedReturnedFormalClearedImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedReturnedFormalClearedImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    static Task<int>[] Outer(Task<int>[] xs) => Pass(xs);
    public Task<int> Read()
    {
        System.Array.Clear(Outer(_items), 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("ReturnedFormalElementWriteImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedFormalElementWriteImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    public Task<int> Read()
    {
        Pass(_items)[0] = null;
        return _items[0];
    }
}
`)
        // Each call binds its own actuals: clearing `Pass(other)` leaves `Pass(_items)` intact.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SeparateCallActualsClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    public Task<int> Read()
    {
        var other = new Task<int>[1];
        var kept = Pass(_items);
        System.Array.Clear(Pass(other), 0, 1);
        _ = kept.Length;
        return _items[0];
    }
}
`)
        // Positions stay distinct, and a fresh result does not alias its argument.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class OtherPositionClearedClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Second(Task<int>[] first, Task<int>[] second) => second;
    public Task<int> Read()
    {
        var other = new Task<int>[1];
        System.Array.Clear(Second(_items, other), 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FreshFactoryClearedClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Copy(Task<int>[] xs) => new Task<int>[2];
    public Task<int> Read()
    {
        System.Array.Clear(Copy(_items), 0, 1);
        return _items[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_KeepsInvalidatingCallsAfterNonInvalidatingAliasCalls() {
        // A non-invalidating call must not hide a later invalidating call on the same alias.
        AssertEnvelopeRejected("ErasedInitializeThenClearImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ErasedInitializeThenClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array erased = tasks;
        erased.Initialize();
        System.Array.Clear(erased, 0, 1);
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ErasedInitializeOnlyClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array erased = tasks;
        erased.Initialize();
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_BindsCallbackEffectsPerCall() {
        // Callback bindings belong to each call: either order of a clearing callback rejects.
        AssertEnvelopeRejected("NoOpThenClearingCallbackImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class NoOpThenClearingCallbackImpl : ITaskInt
{
    static void Touch(Task<int>[] xs, Action<Task<int>[]> f) => f(xs);
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Touch(tasks, xs => { });
        Touch(tasks, xs => Array.Clear(xs, 0, 1));
        return tasks[0];
    }
}
`)
        AssertEnvelopeRejected("ClearingThenNoOpCallbackImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ClearingThenNoOpCallbackImpl : ITaskInt
{
    static void Touch(Task<int>[] xs, Action<Task<int>[]> f) => f(xs);
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Touch(tasks, xs => Array.Clear(xs, 0, 1));
        Touch(tasks, xs => { });
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class NoOpCallbacksClean : ITaskInt
{
    static void Touch(Task<int>[] xs, Action<Task<int>[]> f) => f(xs);
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Touch(tasks, xs => { });
        Touch(tasks, xs => { });
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ModelsOwnAccessorAndBaseConstructorEffectsBeforeInit() {
        // Read-write and deconstruction writes run the own setter, which reads the member.
        AssertEnvelopeRejected("CtorCompoundSetterReadsMemberImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorCompoundSetterReadsMemberImpl : ITaskInt
{
    readonly Task<int> _current;
    int _count;
    int Count { get => _count; set { _ = Read(); _count = value; } }
    public CtorCompoundSetterReadsMemberImpl()
    {
        Count += 1;
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("CtorDeconstructSetterReadsMemberImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorDeconstructSetterReadsMemberImpl : ITaskInt
{
    readonly Task<int> _current;
    int _count;
    int Count { get => _count; set { _ = Read(); _count = value; } }
    public CtorDeconstructSetterReadsMemberImpl()
    {
        (Count, _count) = (1, 2);
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorGetterOnlyAndDeconstructOtherClean : ITaskInt
{
    readonly Task<int> _current;
    int _count;
    int Other { get; }
    public CtorGetterOnlyAndDeconstructOtherClean()
    {
        Other = 5;
        (_count, _) = (Other, 0);
        _current = Task.FromResult(_count);
    }
    public Task<int> Read() => _current;
}
`)
        // An implicit base constructor over `object` has no effect; a source base hook does.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class PlainBase { }
public sealed class CtorPlainSourceBaseClean : PlainBase, ITaskInt
{
    readonly Task<int> _current;
    public CtorPlainSourceBaseClean() { _current = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("CtorHookingSourceBaseImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public abstract class HookingBase
{
    protected HookingBase() { Hook(); }
    protected abstract void Hook();
}
public sealed class CtorHookingSourceBaseImpl : HookingBase, ITaskInt
{
    readonly Task<int> _current;
    public CtorHookingSourceBaseImpl() { _current = Task.FromResult(1); }
    protected override void Hook() { _ = Read(); }
    public Task<int> Read() => _current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_TreatsOpenDispatchReturnsAsUnknownContents() {
        // An override can return other contents, so a virtual body proves nothing.
        AssertEnvelopeRejected("VirtualItemsImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public class VirtualItemsImpl : ITaskInt
{
    protected virtual Task<int>[] Items() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read() => Items()[0];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class NonVirtualItemsClean : ITaskInt
{
    Task<int>[] Items() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read() => Items()[0];
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_TreatsMutableSequencePropertiesAsUnknownContents() {
        AssertEnvelopeRejected("ReassignedListPropertyImpl", `
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class ReassignedListPropertyImpl : ITaskInt
{
    List<Task<int>> Items { get; set; } = new List<Task<int>> { Task.FromResult(1) };
    public void Reset() => Items = new List<Task<int>>(new Task<int>[1]);
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. Items];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_UsesEnumerableElementTypeForSpreadSources() {
        AssertEnvelopeRejected("GenericEnumerableSpreadImpl", `
#nullable disable
using System.Collections;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
class Items<T> : IEnumerable<Task<int>>
{
    public IEnumerator<Task<int>> GetEnumerator() { yield return null; }
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
}
public sealed class GenericEnumerableSpreadImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Items<int>()];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RejectsStaticInitializerReadsOfLaterStatics() {
        AssertEnvelopeRejected("StaticInitializerOrderImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StaticInitializerOrderImpl : ITaskInt
{
    static readonly Task<int> A = B;
    static readonly Task<int> B = Task.FromResult(1);
    public Task<int> Read() => A;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StaticInitializerEarlierReadClean : ITaskInt
{
    static readonly Task<int> B = Task.FromResult(1);
    static readonly Task<int> A = B;
    public Task<int> Read() => A;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RunsOwnMemberSetterEffectsBeforeInit() {
        AssertEnvelopeRejected("CtorMemberSetterReadsImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorMemberSetterReadsImpl : ITaskInt
{
    Task<int> _saved;
    Task<int> Current { get => field; set { _saved = Read(); field = value; } }
    public CtorMemberSetterReadsImpl() { Current = Task.FromResult(1); }
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorMemberSetterPlainClean : ITaskInt
{
    Task<int> Current { get => field; set { field = value; } }
    public CtorMemberSetterPlainClean() { Current = Task.FromResult(1); }
    public Task<int> Read() => Current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_KeepsFactoryResultsIndependentPerCall() {
        // Each factory call returns a new array; clearing one result leaves another intact.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IndependentFactoryResultsClean : ITaskInt
{
    static Task<int>[] Fresh() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read()
    {
        var kept = Fresh();
        System.Array.Clear(Fresh(), 0, 1);
        return kept[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FactoryIgnoringArgumentClean : ITaskInt
{
    static Task<int>[] Fresh(Task<int>[] seed) => new Task<int>[] { Task.FromResult(2) };
    public Task<int> Read()
    {
        var other = new Task<int>[1];
        var kept = Fresh(other);
        System.Array.Clear(Fresh(other), 0, 1);
        return kept[0];
    }
}
`)
        // A block-bodied factory local and a computed getter result are fresh for each call.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class BlockFactoryResultsClean : ITaskInt
{
    static Task<int>[] Fresh()
    {
        var items = new[] { Task.FromResult(1) };
        return items;
    }
    public Task<int> Read()
    {
        var kept = Fresh();
        System.Array.Clear(Fresh(), 0, 1);
        return kept[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ComputedGetterResultsClean : ITaskInt
{
    static Task<int>[] Fresh => new[] { Task.FromResult(1) };
    public Task<int> Read()
    {
        var kept = Fresh;
        System.Array.Clear(Fresh, 0, 1);
        return kept[0];
    }
}
`)
        // A factory local that a field also holds is shared between calls.
        AssertEnvelopeRejected("CachedFactoryLocalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CachedFactoryLocalImpl : ITaskInt
{
    static Task<int>[] s_cache = { Task.FromResult(1) };
    static Task<int>[] Fresh()
    {
        var items = s_cache;
        return items;
    }
    public Task<int> Read()
    {
        System.Array.Clear(Fresh(), 0, 1);
        return s_cache[0];
    }
}
`)
        AssertEnvelopeRejected("FieldHeldFactoryLocalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FieldHeldFactoryLocalImpl : ITaskInt
{
    static Task<int>[] s_last = { Task.FromResult(0) };
    static Task<int>[] Fresh()
    {
        var items = new[] { Task.FromResult(1) };
        s_last = items;
        return items;
    }
    public Task<int> Read()
    {
        System.Array.Clear(Fresh(), 0, 1);
        return s_last[0];
    }
}
`)
        // A write through one factory result, or a local-only alias chain inside the factory, does
        // not reach another call's array. A write through returned shared storage does.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FactoryResultElementWriteClean : ITaskInt
{
    static Task<int>[] Fresh()
    {
        var items = new[] { Task.FromResult(1) };
        return items;
    }
    public Task<int> Read()
    {
        var kept = Fresh();
        Fresh()[0] = null;
        return kept[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FactoryLocalAliasChainClean : ITaskInt
{
    static Task<int>[] Fresh()
    {
        var items = new[] { Task.FromResult(1) };
        var alias = items;
        return alias;
    }
    public Task<int> Read()
    {
        var kept = Fresh();
        System.Array.Clear(Fresh(), 0, 1);
        return kept[0];
    }
}
`)
        AssertEnvelopeRejected("SharedResultElementWriteImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SharedResultElementWriteImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    Task<int>[] Get() => _items;
    public Task<int> Read()
    {
        Get()[0] = null;
        return _items[0];
    }
}
`)
        // A deconstructed call result aliases the returned argument.
        AssertEnvelopeRejected("DeconstructedReturnedFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructedReturnedFormalImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    public Task<int> Read()
    {
        var (alias, unused) = (Pass(_items), 0);
        System.Array.Clear(alias, 0, 1);
        return _items[0];
    }
}
`)
        // An assignment through a computed property or a `ref` return is storage, not a fresh result.
        AssertEnvelopeRejected("AssignedComputedPropertyImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class AssignedComputedPropertyImpl : ITaskInt
{
    Task<int>[] _a = { Task.FromResult(1) };
    Task<int>[] Items { get => _a; set => _a = value; }
    public Task<int> Read()
    {
        var arr = new Task<int>[] { Task.FromResult(1) };
        Items = arr;
        System.Array.Clear(Items, 0, 1);
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("AssignedRefReturnImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class AssignedRefReturnImpl : ITaskInt
{
    Task<int>[] _slot = { Task.FromResult(1) };
    ref Task<int>[] Slot() => ref _slot;
    public Task<int> Read()
    {
        var arr = new Task<int>[] { Task.FromResult(1) };
        Slot() = arr;
        System.Array.Clear(Slot(), 0, 1);
        return arr[0];
    }
}
`)
        // Returned shared storage still escapes through each call.
        AssertEnvelopeRejected("SharedReturnedStorageImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SharedReturnedStorageImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    Task<int>[] Get() => _items;
    public Task<int> Read()
    {
        var kept = Get();
        System.Array.Clear(Get(), 0, 1);
        return kept[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ReadsSingleElementSpanConstructorContents() {
        // `Span<T>(ref T)` and `ReadOnlySpan<T>(ref readonly T)` hold their one argument as the element.
        AssertEnvelopeRejected("ReadOnlySpanSingleDefaultImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadOnlySpanSingleDefaultImpl : ITaskInt
{
    Task<int> _pending;
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new ReadOnlySpan<Task<int>>(in _pending)];
        return tasks[0];
    }
}
`)
        AssertEnvelopeRejected("SpanSingleDefaultImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanSingleDefaultImpl : ITaskInt
{
    Task<int> _pending;
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Span<Task<int>>(ref _pending)];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadOnlySpanSinglePresentClean : ITaskInt
{
    readonly Task<int> _pending = Task.FromResult(1);
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new ReadOnlySpan<Task<int>>(in _pending)];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RejectsStaticConstructorHelperReadsBeforeInit() {
        AssertEnvelopeRejected("StaticCtorHelperReadImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StaticCtorHelperReadImpl : ITaskInt
{
    static readonly Task<int> T;
    static readonly Task<int> Saved;
    static StaticCtorHelperReadImpl()
    {
        Saved = Peek();
        T = Task.FromResult(1);
    }
    static Task<int> Peek() => T;
    public Task<int> Read() => Saved;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StaticCtorHelperAfterInitClean : ITaskInt
{
    static readonly Task<int> T;
    static readonly Task<int> Saved;
    static int s_count;
    static StaticCtorHelperAfterInitClean()
    {
        Count();
        T = Task.FromResult(1);
        Saved = Peek();
    }
    static void Count() { s_count++; }
    static Task<int> Peek() => T;
    public Task<int> Read() => Saved;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_BindsReturnedAliasesThroughEveryDispatchSlot() {
        // A call through an interface slot reaches the implementation's returned storage.
        AssertEnvelopeRejected("InterfaceReturnedStorageImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
interface IItems { Task<int>[] Get(); }
public sealed class InterfaceReturnedStorageImpl : ITaskInt, IItems
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int>[] Get() => _items;
    public Task<int> Read()
    {
        IItems items = this;
        System.Array.Clear(items.Get(), 0, 1);
        return _items[0];
    }
}
`)
        // A base-typed call that can dispatch to a grandchild override escapes its array argument.
        AssertEnvelopeRejected("TransitiveOverrideFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
class PassBase { public virtual Task<int>[] Pass(Task<int>[] xs) => new Task<int>[1]; }
class PassMiddle : PassBase { public override Task<int>[] Pass(Task<int>[] xs) => new Task<int>[1]; }
sealed class PassLeaf : PassMiddle { public override Task<int>[] Pass(Task<int>[] xs) => xs; }
public sealed class TransitiveOverrideFormalImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        PassBase pass = new PassLeaf();
        System.Array.Clear(pass.Pass(_items), 0, 1);
        return _items[0];
    }
}
`)
        // A sealed receiver call that can return its argument also escapes that argument.
        AssertEnvelopeRejected("ExactTransitiveFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
class ExactPassBase { public virtual Task<int>[] Pass(Task<int>[] xs) => new Task<int>[1]; }
class ExactPassMiddle : ExactPassBase { public override Task<int>[] Pass(Task<int>[] xs) => new Task<int>[1]; }
sealed class ExactPassLeaf : ExactPassMiddle { public override Task<int>[] Pass(Task<int>[] xs) => xs; }
public sealed class ExactTransitiveFormalImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        ExactPassLeaf leaf = new ExactPassLeaf();
        System.Array.Clear(leaf.Pass(_items), 0, 1);
        return _items[0];
    }
}
`)
        // A grandchild override returns its storage through the base slot (transitive dispatch slots).
        AssertEnvelopeRejected("TransitiveReturnedStorageImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public class StorageBase { public virtual Task<int>[] Get() => new Task<int>[1]; }
public class StorageMiddle : StorageBase { public override Task<int>[] Get() => new Task<int>[1]; }
public sealed class TransitiveReturnedStorageImpl : StorageMiddle, ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public override Task<int>[] Get() => _items;
    public Task<int> Read()
    {
        StorageBase source = this;
        System.Array.Clear(source.Get(), 0, 1);
        return _items[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ReadsForeachVariablesFromTheirSequence() {
        AssertEnvelopeRejected("ForeachDefaultElementImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ForeachDefaultElementImpl : ITaskInt
{
    public Task<int> Read()
    {
        foreach (var task in new Task<int>[1]) return task;
        return Task.FromResult(1);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ForeachFilledElementClean : ITaskInt
{
    public Task<int> Read()
    {
        foreach (var task in new Task<int>[] { Task.FromResult(1) }) return task;
        return Task.FromResult(2);
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksCollectionExpressionConstruction() {
        AssertEnvelopeRejected("CustomCollectionConstructionImpl", `
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
class Bag : List<Task<int>> { public Bag() { Add(null); } }
public sealed class CustomCollectionConstructionImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. (Bag)[]];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class FrameworkCollectionConstructionClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. (List<Task<int>>)[Task.FromResult(1)]];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_TracesMemorySpanViewsToTheirReceiver() {
        AssertEnvelopeRejected("MemorySpanDefaultImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemorySpanDefaultImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Memory<Task<int>>(new Task<int>[1]).Span];
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemorySpanFilledClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Memory<Task<int>>(new Task<int>[] { Task.FromResult(1) }).Span];
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksFinallyExposureFromExceptionalTryStates() {
        AssertEnvelopeRejected("FinallyAfterThrowingTryImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FinallyAfterThrowingTryImpl : ITaskInt
{
    readonly Task<int> _current;
    static void FailIf(bool fail) { if (fail) throw new System.Exception(); }
    public FinallyAfterThrowingTryImpl(bool fail)
    {
        try
        {
            FailIf(fail);
            _current = Task.FromResult(1);
        }
        finally
        {
            System.Console.WriteLine(Read() == null);
        }
    }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FinallyAfterAssignedTryClean : ITaskInt
{
    readonly Task<int> _current;
    static void FailIf(bool fail) { if (fail) throw new System.Exception(); }
    public FinallyAfterAssignedTryClean(bool fail)
    {
        _current = Task.FromResult(1);
        try { FailIf(fail); }
        finally { System.Console.WriteLine(Read() == null); }
    }
    public Task<int> Read() => _current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RefinesMemberNullTestsInsideFinally() {
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FinallyCoalesceAssignClean : ITaskInt
{
    readonly Task<int> _current;
    public FinallyCoalesceAssignClean()
    {
        try { }
        finally { _current ??= Task.FromResult(1); }
    }
    public Task<int> Read() => _current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_AllowsExplicitObjectBaseInitializers() {
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class ExplicitObjectBase { public ExplicitObjectBase() : base() { } }
public sealed class ExplicitObjectBaseClean : ExplicitObjectBase, ITaskInt
{
    readonly Task<int> _current;
    public ExplicitObjectBaseClean() { _current = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_OrdersConstructorStateWithinOneOperation() {
        // Each constructor body runs in C# evaluation order inside one statement.
        let template = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NAME : ITaskInt
{
    readonly Task<int> _current;
    static void Accept(Task<int> a, Task<int> b) { }
    static Task<int> Wrap(Task<int> t) => t;
    void Use(Task<int> t) { System.Console.WriteLine(Read() == null); }
    int Count { get => 0; set { System.Console.WriteLine(Read() == null); } }
    public NAME(bool flag) { BODY }
    public Task<int> Read() => _current;
}
public sealed class HolderNAME
{
    public static HolderNAME Make(Task<int> t) => new HolderNAME();
    public void Take(Task<int> t) { }
}
`
        let Source = (name string, body string) -> template.Replace("NAME", name).Replace("BODY", body)
        AssertEnvelopeClean(Source("AssignThenReadArgumentClean", "Accept(_current = Task.FromResult(1), Read());"))
        AssertEnvelopeRejected(
            "ReadThenAssignArgumentImpl",
            Source("ReadThenAssignArgumentImpl", "Accept(Read(), _current = Task.FromResult(1));")
        )
        AssertEnvelopeRejected(
            "NamedReadThenAssignImpl",
            Source("NamedReadThenAssignImpl", "Accept(b: Read(), a: _current = Task.FromResult(1));")
        )
        AssertEnvelopeClean(Source("OwnCallAfterArgumentClean", "Use(_current = Task.FromResult(1));"))
        AssertEnvelopeRejected(
            "NullAssignThenReadImpl",
            Source("NullAssignThenReadImpl", "Accept(_current = null, Read()); _current = Task.FromResult(1);")
        )
        AssertEnvelopeClean(Source("NestedAssignThenReadClean", "Accept(Wrap(_current = Task.FromResult(1)), Read());"))
        AssertEnvelopeClean(
            Source(
                "ReceiverAssignThenReadClean",
                "HolderReceiverAssignThenReadClean.Make(_current = Task.FromResult(1)).Take(Read());"
            )
        )
        AssertEnvelopeRejected(
            "OneArmAssignThenReadImpl",
            Source(
                "OneArmAssignThenReadImpl",
                "Accept(flag ? (_current = Task.FromResult(1)) : null, Read()); _current = Task.FromResult(2);"
            )
        )
        AssertEnvelopeClean(
            Source(
                "BothArmsAssignThenReadClean",
                "Accept(flag ? (_current = Task.FromResult(1)) : (_current = Task.FromResult(2)), Read());"
            )
        )
        AssertEnvelopeClean(Source("CoalesceAssignThenReadClean", "Accept(_current ??= Task.FromResult(1), Read());"))
        // A compound write runs its setter after the right-hand side.
        AssertEnvelopeClean(Source("CompoundAssignThenSetterClean", "Count += (_current = Task.FromResult(1)).Result;"))
        AssertEnvelopeRejected(
            "CompoundSetterBeforeAssignImpl",
            Source("CompoundSetterBeforeAssignImpl", "Count += 1; _current = Task.FromResult(1);")
        )
        // A deconstruction writes its targets left to right.
        AssertEnvelopeClean(Source("DeconstructAssignThenSetterClean", "(_current, Count) = (Task.FromResult(1), 1);"))
        AssertEnvelopeRejected(
            "DeconstructSetterThenAssignImpl",
            Source("DeconstructSetterThenAssignImpl", "(Count, _current) = (1, Task.FromResult(1));")
        )
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ReadsOwnStaticsFromInstanceInitializers() {
        // Instance initializers run after static initialization, except during a construction
        // inside that static initialization.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CachedInstanceInitializerClean : ITaskInt
{
    static readonly Task<int> s_done = Task.FromResult(1);
    readonly Task<int> _t = s_done;
    public Task<int> Read() => _t;
}
`)
        AssertEnvelopeRejected("ReentrantInstanceInitializerImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReentrantInstanceInitializerImpl : ITaskInt
{
    static readonly ReentrantInstanceInitializerImpl Instance = new ReentrantInstanceInitializerImpl();
    static readonly Task<int> s_done = Task.FromResult(1);
    readonly Task<int> _t = s_done;
    public Task<int> Read() => _t;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PerInstanceInitializerClean : ITaskInt
{
    readonly Task<int> _t = Task.FromResult(1);
    public Task<int> Read() => _t;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksEarlierStaticInitializers() {
        // An earlier static initializer can call code that reads a later static member.
        AssertEnvelopeRejected("EarlierStaticInitializerImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class EarlierStaticInitializerImpl : ITaskInt
{
    static readonly Task<int> Saved = new EarlierStaticInitializerImpl().Read();
    static readonly Task<int> T = Task.FromResult(1);
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("EarlierStaticPropertyInitializerImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class EarlierStaticPropertyInitializerImpl : ITaskInt
{
    static readonly Task<int> Saved = new EarlierStaticPropertyInitializerImpl().Read();
    static Task<int> T { get; } = Task.FromResult(1);
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("StaticInitializerBeforeCtorImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StaticInitializerBeforeCtorImpl : ITaskInt
{
    static readonly Task<int> Saved = new StaticInitializerBeforeCtorImpl().Read();
    static readonly Task<int> T;
    static StaticInitializerBeforeCtorImpl() { T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LaterStaticInitializerClean : ITaskInt
{
    static readonly Task<int> T = Task.FromResult(1);
    static readonly Task<int> Saved = new LaterStaticInitializerClean().Read();
    public Task<int> Read() => T;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_FollowsDelegatesLocalFunctionsAndOperatorsBeforeInit() {
        let template = `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class HolderNAME { public HolderNAME(Task<int> t) { } public void Noop() { } }
public sealed class NAME : ITaskInt
{
    readonly Task<int> _current;
    static void Run(System.Action action) => action();
    public NAME() { BODY }
    public Task<int> Read() => _current;
}
`
        let Source = (name string, body string) -> template.Replace("NAME", name).Replace("BODY", body)
        AssertEnvelopeRejected(
            "LocalFunctionReadImpl",
            Source(
                "LocalFunctionReadImpl",
                "void Probe() { System.Console.WriteLine(Read() == null); } Probe(); _current = Task.FromResult(1);"
            )
        )
        AssertEnvelopeClean(
            Source(
                "LocalFunctionNoOpClean",
                "void Log() { System.Console.WriteLine(1); } Log(); _current = Task.FromResult(1);"
            )
        )
        AssertEnvelopeRejected(
            "LambdaReadImpl",
            Source(
                "LambdaReadImpl",
                "Run(() => System.Console.WriteLine(Read() == null)); _current = Task.FromResult(1);"
            )
        )
        AssertEnvelopeClean(
            Source("LambdaNoOpClean", "Run(() => System.Console.WriteLine(1)); _current = Task.FromResult(1);")
        )
        AssertEnvelopeRejected(
            "MethodReferenceReceiverImpl",
            Source(
                "MethodReferenceReceiverImpl",
                "System.Action a = new HolderMethodReferenceReceiverImpl(Read()).Noop; _current = Task.FromResult(1);"
            )
        )
        AssertEnvelopeRejected("ConversionCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ConversionProbe
{
    public static explicit operator int(ConversionProbe probe)
    {
        System.Console.WriteLine(new ConversionCallbackImpl().Read() == null);
        return 0;
    }
}
public sealed class ConversionCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static ConversionCallbackImpl() { _ = (int)new ConversionProbe(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NoOpConversionProbe
{
    public static explicit operator int(NoOpConversionProbe probe) => 0;
}
public sealed class NoOpConversionClean : ITaskInt
{
    static readonly Task<int> T;
    static NoOpConversionClean() { _ = (int)new NoOpConversionProbe(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("EventAccessorCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public static class EventHost
{
    public static event System.Action Changed
    {
        add { System.Console.WriteLine(new EventAccessorCallbackImpl().Read() == null); }
        remove { }
    }
}
public sealed class EventAccessorCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static void Noop() { }
    static EventAccessorCallbackImpl() { EventHost.Changed += Noop; T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ForeachEnumeratorCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ProbeSequence
{
    public ProbeEnumerator GetEnumerator()
    {
        System.Console.WriteLine(new ForeachEnumeratorCallbackImpl().Read() == null);
        return new ProbeEnumerator();
    }
}
public sealed class ProbeEnumerator { public int Current => 0; public bool MoveNext() => false; }
public sealed class ForeachEnumeratorCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static void Walk() { foreach (var item in new ProbeSequence()) { } }
    static ForeachEnumeratorCallbackImpl() { Walk(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("StaticDelegateInvokeImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public static class Hooks
{
    public static System.Func<Task<int>> Hook = () => Task.FromResult(0);
    public static void Install() { Hook = () => new StaticDelegateInvokeImpl().Read(); }
}
public sealed class StaticDelegateInvokeImpl : ITaskInt
{
    static readonly Task<int> T;
    static StaticDelegateInvokeImpl() { _ = Hooks.Hook(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public static class LateHooks { public static System.Func<Task<int>> Hook = () => Task.FromResult(0); }
public sealed class StaticDelegateAfterInitClean : ITaskInt
{
    static readonly Task<int> T;
    static StaticDelegateAfterInitClean() { T = Task.FromResult(1); _ = LateHooks.Hook(); }
    public Task<int> Read() => T;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_AppliesWritesToRefIterationVariables() {
        AssertEnvelopeRejected("RefIterationNullImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class RefIterationNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] items = { Task.FromResult(1) };
        foreach (ref Task<int> t in items.AsSpan()) { t = null; return t; }
        return Task.FromResult(0);
    }
}
`)
        AssertEnvelopeRejected("RefIterationSpanNullImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class RefIterationSpanNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        Span<Task<int>> span = [Task.FromResult(1)];
        foreach (ref Task<int> t in span) { t = null; return t; }
        return Task.FromResult(0);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PlainIterationClean : ITaskInt
{
    public Task<int> Read()
    {
        Task<int>[] items = { Task.FromResult(1) };
        foreach (Task<int> t in items) { return t; }
        return Task.FromResult(0);
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ReachesStaticMembersThroughAnySourceCode() {
        // Instance helpers, constructors, instance field initializers, and other type
        // initializers can read a static member before its type initializer sets it.
        AssertEnvelopeRejected("StaticInstanceHelperImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PeekHelper { public Task<int> Peek() => StaticInstanceHelperImpl.T; }
public sealed class StaticInstanceHelperImpl : ITaskInt
{
    internal static readonly Task<int> T;
    static readonly Task<int> Saved;
    static StaticInstanceHelperImpl() { Saved = new PeekHelper().Peek(); T = Task.FromResult(1); }
    public Task<int> Read() => Saved;
}
`)
        AssertEnvelopeRejected("StaticInitializerHelperImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LaterPeekHelper { public Task<int> Peek() => StaticInitializerHelperImpl.B; }
public sealed class StaticInitializerHelperImpl : ITaskInt
{
    static readonly Task<int> A = new LaterPeekHelper().Peek();
    internal static readonly Task<int> B = Task.FromResult(1);
    public Task<int> Read() => A;
}
`)
        AssertEnvelopeRejected("StaticCtorHelperBodyImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorPeekHelper
{
    readonly Task<int> _seen;
    public CtorPeekHelper() { _seen = StaticCtorHelperBodyImpl.T; }
    public Task<int> Peek() => _seen;
}
public sealed class StaticCtorHelperBodyImpl : ITaskInt
{
    internal static readonly Task<int> T;
    static StaticCtorHelperBodyImpl() { new CtorPeekHelper(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("StaticFieldInitHelperImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FieldPeekHelper { public readonly Task<int> Seen = StaticFieldInitHelperImpl.T; }
public sealed class StaticFieldInitHelperImpl : ITaskInt
{
    internal static readonly Task<int> T;
    static StaticFieldInitHelperImpl() { new FieldPeekHelper(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("CrossTypeInitializerImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public static class OtherInitializer { public static readonly Task<int> X = CrossTypeInitializerImpl.B; }
public sealed class CrossTypeInitializerImpl : ITaskInt
{
    static readonly Task<int> A = OtherInitializer.X;
    internal static readonly Task<int> B = Task.FromResult(1);
    public Task<int> Read() => A;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NoOpHelper { public NoOpHelper() { } public Task<int> Make() => Task.FromResult(2); }
public sealed class StaticNoOpHelperClean : ITaskInt
{
    internal static readonly Task<int> T;
    static readonly Task<int> Saved;
    static StaticNoOpHelperClean() { Saved = new NoOpHelper().Make(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class AfterPeekHelper { public Task<int> Peek() => StaticPeekAfterInitClean.T; }
public sealed class StaticPeekAfterInitClean : ITaskInt
{
    internal static readonly Task<int> T;
    static readonly Task<int> Saved;
    static StaticPeekAfterInitClean() { T = Task.FromResult(1); Saved = new AfterPeekHelper().Peek(); }
    public Task<int> Read() => Saved;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class InitNoOpHelper { public Task<int> Make() => Task.FromResult(2); }
public sealed class StaticInitializerNoOpClean : ITaskInt
{
    static readonly Task<int> A = new InitNoOpHelper().Make();
    internal static readonly Task<int> B = Task.FromResult(1);
    public Task<int> Read() => A;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_RecordsReturnedStorageOfExpressionBodiedIndexers() {
        AssertEnvelopeRejected("IndexerReturnedStorageImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IndexerReturnedStorageImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    Task<int>[] this[int i] => _items;
    public Task<int> Read()
    {
        System.Array.Clear(this[0], 0, 1);
        return _items[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_AppliesElementWritesThroughLocalAliases() {
        AssertEnvelopeRejected("LocalAliasElementNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LocalAliasElementNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new[] { Task.FromResult(1) };
        var alias = tasks;
        alias[0] = (new Task<int>[1])[0];
        return tasks[0];
    }
}
`)
        AssertEnvelopeRejected("LocalAliasDeconstructNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LocalAliasDeconstructNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new[] { Task.FromResult(1) };
        var alias = tasks;
        (alias[0], var count) = ((new Task<int>[1])[0], 1);
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LocalAliasElementNonNullClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new[] { Task.FromResult(1) };
        var alias = tasks;
        alias[0] = Task.FromResult(2);
        return tasks[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksConstructorReadsOfRequiredMembers() {
        // The object initializer sets a required member after the constructor runs.
        AssertEnvelopeRejected("RequiredReadInCtorImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredReadInCtorImpl : ITaskInt
{
    public required Task<int> Current { get; init; }
    public RequiredReadInCtorImpl() { System.Console.WriteLine(Read() == null); }
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeRejected("RequiredFieldReadInCtorImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredFieldReadInCtorImpl : ITaskInt
{
    public required Task<int> _current;
    public RequiredFieldReadInCtorImpl() { System.Console.WriteLine(Read() == null); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("SetsRequiredWithoutAssignImpl", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class SetsRequiredWithoutAssignImpl : ITaskInt
{
    public required Task<int> Current { get; init; }
    [SetsRequiredMembers]
    public SetsRequiredWithoutAssignImpl() { }
    public Task<int> Read() => Current;
}
`)
        // An implicit constructor runs its base constructor, which can call a hook.
        AssertEnvelopeRejected("RequiredBaseHookImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public abstract class HookBase
{
    protected HookBase() { Hook(); }
    protected abstract void Hook();
}
public sealed class RequiredBaseHookImpl : HookBase, ITaskInt
{
    public required Task<int> Current { get; init; }
    protected override void Hook() { System.Console.WriteLine(Read() == null); }
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class PlainRequiredBase { public PlainRequiredBase() { System.Console.WriteLine(1); } }
public sealed class RequiredPlainBaseClean : PlainRequiredBase, ITaskInt
{
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
}
`)
        // A derived constructor runs before the object initializer of an inherited required member.
        AssertEnvelopeRejected("DerivedSetsRequiredWithoutAssignImpl", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class RequiredBase { public required Task<int> Value { get; init; } }
public sealed class DerivedSetsRequiredWithoutAssignImpl : RequiredBase, ITaskInt
{
    [SetsRequiredMembers]
    public DerivedSetsRequiredWithoutAssignImpl() { }
    public Task<int> Read() => Value;
}
`)
        AssertEnvelopeRejected("DerivedReadsRequiredImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public class RequiredBase { public required Task<int> Value { get; init; } }
public sealed class DerivedReadsRequiredImpl : RequiredBase, ITaskInt
{
    public DerivedReadsRequiredImpl() { System.Console.WriteLine(Read() == null); }
    public Task<int> Read() => Value;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class RequiredBase { public required Task<int> Value { get; init; } }
public sealed class DerivedSetsRequiredClean : RequiredBase, ITaskInt
{
    [SetsRequiredMembers]
    public DerivedSetsRequiredClean() { Value = Task.FromResult(1); }
    public Task<int> Read() => Value;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class RequiredBase { public required Task<int> Value { get; init; } }
public sealed class DerivedRequiredClean : RequiredBase, ITaskInt
{
    public DerivedRequiredClean() { System.Console.WriteLine(1); }
    public Task<int> Read() => Value;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredNoCtorReadClean : ITaskInt
{
    public required Task<int> Current { get; init; }
    public RequiredNoCtorReadClean() { System.Console.WriteLine(1); }
    public Task<int> Read() => Current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ProvesAutomaticGettersThroughTheirSetters() {
        AssertEnvelopeRejected("ConditionalSetterImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ConditionalSetterImpl : ITaskInt
{
    static bool Store;
    Task<int> Current { get; set { if (Store) field = value; } }
    public ConditionalSetterImpl() { Current = Task.FromResult(1); }
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class UnconditionalSetterClean : ITaskInt
{
    static int Writes;
    Task<int> Current { get; set { Writes++; field = value; } }
    public UnconditionalSetterClean() { Current = Task.FromResult(1); }
    public Task<int> Read() => Current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ComposesCallResultsWithTheirActuals() {
        // A source callee that returns a formal returns the actual of each call.
        AssertEnvelopeRejected("ReturnedFormalDefaultImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedFormalDefaultImpl : ITaskInt
{
    static Task<int> Pass(Task<int> t) => t;
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("NestedReturnedFormalDefaultImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedReturnedFormalDefaultImpl : ITaskInt
{
    static Task<int> Pass(Task<int> t) => t;
    static Task<int> Outer(Task<int> t) { return Pass(t); }
    public Task<int> Read() => Outer((new Task<int>[1])[0]);
}
`)
        // An indexer getter that returns its parameter returns the argument of each access.
        AssertEnvelopeRejected("IndexerFormalDefaultImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IndexerFormalDefaultImpl : ITaskInt
{
    Task<int> this[Task<int> t] => t;
    public Task<int> Read() => this[(new Task<int>[1])[0]];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IndexerFormalPresentClean : ITaskInt
{
    Task<int> this[Task<int> t] => t;
    public Task<int> Read() => this[Task.FromResult(1)];
}
`)
        // A returned local returns each value that the body stores in it.
        AssertEnvelopeRejected("ReturnedLocalFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedLocalFormalImpl : ITaskInt
{
    static Task<int> Pass(Task<int> t) { var copy = t; return copy; }
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedLocalOtherClean : ITaskInt
{
    static Task<int> Pass(Task<int> t) { var copy = Task.FromResult(1); return copy; }
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        // A deconstructed local returns the paired value, not every formal.
        AssertEnvelopeRejected("DeconstructedLocalFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructedLocalFormalImpl : ITaskInt
{
    static Task<int> First(Task<int> t, Task<int> u) { var (a, b) = (t, u); return a; }
    public Task<int> Read() => First((new Task<int>[1])[0], Task.FromResult(1));
}
`)
        AssertEnvelopeRejected("DeconstructAssignedLocalFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructAssignedLocalFormalImpl : ITaskInt
{
    static Task<int> First(Task<int> t, int n)
    {
        Task<int> a;
        int count;
        (a, count) = (t, n);
        return a;
    }
    public Task<int> Read() => First((new Task<int>[1])[0], 0);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructedOtherSlotClean : ITaskInt
{
    static Task<int> Second(Task<int> t, Task<int> u) { var (a, b) = (t, u); return b; }
    public Task<int> Read() => Second((new Task<int>[1])[0], Task.FromResult(1));
}
`)
        // A type pattern binds a non-null value; a `var` pattern binds its input; later writes still apply.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class TypePatternOrDefaultClean : ITaskInt
{
    static Task<int> OrDefault(Task<int> t) => t is Task<int> c ? c : Task.FromResult(0);
    public Task<int> Read() => OrDefault((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SwitchTypePatternClean : ITaskInt
{
    static Task<int> OrDefault(Task<int> t)
    {
        switch (t)
        {
            case Task<int> c: return c;
            default: return Task.FromResult(0);
        }
    }
    public Task<int> Read() => OrDefault((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Box { public Task<int> Value = Task.FromResult(1); }
public sealed class PatternUnrelatedFormalClean : ITaskInt
{
    static Task<int> Pick(Box box, string label)
    {
        if (box is { Value: Task<int> c }) return c;
        return Task.FromResult(0);
    }
    public Task<int> Read() => Pick(new Box(), null);
}
`)
        AssertEnvelopeRejected("VarPatternFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class VarPatternFormalImpl : ITaskInt
{
    static Task<int> Same(Task<int> t) => t is var c ? c : Task.FromResult(0);
    public Task<int> Read() => Same((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("PatternReassignedFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternReassignedFormalImpl : ITaskInt
{
    static Task<int> Swap(Task<int> t, Task<int> u)
    {
        if (t is Task<int> c) { c = u; return c; }
        return Task.FromResult(0);
    }
    public Task<int> Read() => Swap(Task.FromResult(1), (new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("PatternReassignedNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternReassignedNullImpl : ITaskInt
{
    static Task<int> Clear(Task<int> t)
    {
        if (t is Task<int> c) { c = null; return c; }
        return Task.FromResult(0);
    }
    public Task<int> Read() => Clear(Task.FromResult(1));
}
`)
        // Recursive and mutually recursive callees reach the least fixed point of returned formals.
        AssertEnvelopeRejected("RecursiveSwapImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RecursiveSwapImpl : ITaskInt
{
    static Task<int> Pick(Task<int> a, Task<int> b, int n) => n > 0 ? Pick(b, a, n - 1) : b;
    public Task<int> Read() => Pick((new Task<int>[1])[0], Task.FromResult(1), 1);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RecursiveKeepClean : ITaskInt
{
    static Task<int> Pick(Task<int> a, Task<int> b, int n) => n > 0 ? Pick(a, b, n - 1) : b;
    public Task<int> Read() => Pick((new Task<int>[1])[0], Task.FromResult(1), 1);
}
`)
        AssertEnvelopeRejected("MutualSwapImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class MutualSwapImpl : ITaskInt
{
    static Task<int> Even(Task<int> a, Task<int> b, int n) => n > 0 ? Odd(b, a, n - 1) : b;
    static Task<int> Odd(Task<int> a, Task<int> b, int n) => n > 0 ? Even(b, a, n - 1) : b;
    public Task<int> Read() => Even((new Task<int>[1])[0], Task.FromResult(1), 1);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ReturnedFormalPresentClean : ITaskInt
{
    static Task<int> First(Task<int> a, Task<int> b) => a;
    public Task<int> Read() => First(Task.FromResult(1), (new Task<int>[1])[0]);
}
`)
        // `Task<T>.Result` projects its receiver payload like `GetAwaiter().GetResult()`.
        AssertEnvelopeRejected("TaskResultNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class TaskResultNullImpl : ITaskInt
{
    static async Task<Task<int>> Missing()
    {
        await Task.Yield();
        return null;
    }
    public Task<int> Read() => Missing().Result;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class TaskResultPresentClean : ITaskInt
{
    static Task<Task<int>> Present() => Task.FromResult(Task.FromResult(1));
    public Task<int> Read() => Present().Result;
}
`)
        // User-defined operators return their source result and bind their operands.
        AssertEnvelopeRejected("BinaryOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Box { public static Task<int> operator +(Box a, Box b) => null; }
public sealed class BinaryOperatorNullImpl : ITaskInt
{
    public Task<int> Read() => new Box() + new Box();
}
`)
        AssertEnvelopeRejected("UnaryOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Box { public static Task<int> operator -(Box a) => null; }
public sealed class UnaryOperatorNullImpl : ITaskInt
{
    public Task<int> Read() => -new Box();
}
`)
        AssertEnvelopeRejected("OperatorOperandNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Box { public static Task<int> operator +(Task<int> a, Box b) => a; }
public sealed class OperatorOperandNullImpl : ITaskInt
{
    public Task<int> Read() => (new Task<int>[1])[0] + new Box();
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Box { public static Task<int> operator +(Box a, Box b) => Task.FromResult(1); }
public sealed class BinaryOperatorPresentClean : ITaskInt
{
    public Task<int> Read() => new Box() + new Box();
}
`)
        // A compound write stores its operator result.
        AssertEnvelopeRejected("CompoundOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Reset { public static Task<int> operator +(Task<int> a, Reset b) => null; }
public sealed class CompoundOperatorNullImpl : ITaskInt
{
    Task<int> _current = Task.FromResult(1);
    public void Clear() { _current += new Reset(); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("CompoundLocalOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Reset { public static Task<int> operator +(Task<int> a, Reset b) => null; }
public sealed class CompoundLocalOperatorNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var current = Task.FromResult(1);
        current += new Reset();
        return current;
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Keep { public static Task<int> operator +(Task<int> a, Keep b) => Task.FromResult(2); }
public sealed class CompoundOperatorPresentClean : ITaskInt
{
    Task<int> _current = Task.FromResult(1);
    public void Bump() { _current += new Keep(); }
    public Task<int> Read() => _current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_KeepsStorageIdentityAcrossGenericsNestingAndHarmlessRefs() {
        // Each closed generic type has its own static storage.
        AssertEnvelopeRejected("GenericStaticImpl<T>", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class GenericStaticImpl<T> : ITaskInt
{
    static Task<int> current;
    static GenericStaticImpl() { GenericStaticImpl<int>.current = Task.FromResult(1); }
    public Task<int> Read() => current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class GenericStaticOwnClean<T> : ITaskInt
{
    static readonly Task<int> current;
    static GenericStaticOwnClean() { current = Task.FromResult(1); }
    public Task<int> Read() => current;
}
`)
        // An array of arrays holds its element arrays.
        AssertEnvelopeRejected("NestedArrayClearImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedArrayClearImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var nested = new[] { _items };
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedOtherArrayClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var other = new[] { Task.FromResult(2) };
        var nested = new[] { other };
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        // Every insertion form makes the container hold the array: element writes, collection
        // expressions, and spreads.
        AssertEnvelopeRejected("NestedElementInsertImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedElementInsertImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var nested = new Task<int>[1][];
        nested[0] = _items;
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("NestedCollectionExpressionImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedCollectionExpressionImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        Task<int>[][] nested = [_items];
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("NestedSpreadImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedSpreadImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        Task<int>[][] outer = [_items];
        Task<int>[][] nested = [.. outer];
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedElementInsertOtherClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var other = new[] { Task.FromResult(2) };
        var nested = new Task<int>[1][];
        nested[0] = other;
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("NestedDeconstructInsertImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedDeconstructInsertImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var nested = new Task<int>[1][];
        (nested[0], _) = (_items, 0);
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedDeconstructOtherSlotClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    public Task<int> Read()
    {
        var other = new[] { Task.FromResult(2) };
        var nested = new Task<int>[1][];
        Task<int>[] kept;
        (nested[0], kept) = (other, _items);
        System.Array.Clear(nested[0], 0, 1);
        return _items[0];
    }
}
`)
        // A by-reference call that cannot write keeps the constructor state.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class HarmlessRefAfterInitClean : ITaskInt
{
    readonly Task<int> _current;
    static void Touch(ref Task<int> t) { }
    public HarmlessRefAfterInitClean() { _current = Task.FromResult(1); Touch(ref _current); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("WritingRefAfterInitImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class WritingRefAfterInitImpl : ITaskInt
{
    readonly Task<int> _current;
    static void Reset(ref Task<int> t) { t = null; }
    public WritingRefAfterInitImpl() { _current = Task.FromResult(1); Reset(ref _current); }
    public Task<int> Read() => _current;
}
`)
        // A constant does not run the initializer of its declaring type.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public static class SeedHost
{
    public const int Seed = 1;
    static SeedHost() { System.Console.WriteLine(new ConstantReadClean().Read() == null); }
}
public sealed class ConstantReadClean : ITaskInt
{
    static readonly Task<int> current = Task.FromResult(SeedHost.Seed);
    public Task<int> Read() => current;
}
`)
        AssertEnvelopeRejected("StaticReadonlySeedImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public static class ReadonlySeedHost
{
    public static readonly int Seed = 1;
    static ReadonlySeedHost() { System.Console.WriteLine(new StaticReadonlySeedImpl().Read() == null); }
}
public sealed class StaticReadonlySeedImpl : ITaskInt
{
    static readonly Task<int> current = Task.FromResult(ReadonlySeedHost.Seed);
    public Task<int> Read() => current;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksConstructionLifetimeCallbacks() {
        // An object initializer setter before the required member store can read its default.
        AssertEnvelopeRejected("RequiredInitializerCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredInitializerCallbackImpl : ITaskInt
{
    public required Task<int> Current { get; init; }
    public int Trigger { set { System.Console.WriteLine(Read() == null); } }
    public Task<int> Read() => Current;
    public static RequiredInitializerCallbackImpl Make() => new RequiredInitializerCallbackImpl { Trigger = 0, Current = Task.FromResult(1) };
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredInitializerOrderClean : ITaskInt
{
    public required Task<int> Current { get; init; }
    public int Trigger { set { System.Console.WriteLine(Read() == null); } }
    public Task<int> Read() => Current;
    public static RequiredInitializerOrderClean Make() => new RequiredInitializerOrderClean { Current = Task.FromResult(1), Trigger = 0 };
}
`)
        // A `[SetsRequiredMembers]` chain credits a base constructor that assigns the member.
        AssertEnvelopeClean(`
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class AssigningBase
{
    public required Task<int> Value { get; init; }
    [SetsRequiredMembers]
    public AssigningBase() { Value = Task.FromResult(1); }
}
public sealed class BaseChainSetsRequiredClean : AssigningBase, ITaskInt
{
    [SetsRequiredMembers]
    public BaseChainSetsRequiredClean() : base() { }
    public Task<int> Read() => Value;
}
`)
        // The required member store runs its own setter first.
        AssertEnvelopeRejected("RequiredSetterReadsFirstImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredSetterReadsFirstImpl : ITaskInt
{
    public required Task<int> Current { get; init { System.Console.WriteLine(Read() == null); field = value; } }
    public Task<int> Read() => Current;
    public static RequiredSetterReadsFirstImpl Make() => new RequiredSetterReadsFirstImpl { Current = Task.FromResult(1) };
}
`)
        // One accessor graph summary decides a setter that stores and then reads.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredSetterStoresThenReadsClean : ITaskInt
{
    public required Task<int> Current { get => field; init { field = value; System.Console.WriteLine(Read().Id); } }
    public Task<int> Read() => Current;
    public static RequiredSetterStoresThenReadsClean Make() => new RequiredSetterStoresThenReadsClean { Current = Task.FromResult(1) };
}
`)
        AssertEnvelopeRejected("RequiredSetterConditionalStoreImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredSetterConditionalStoreImpl : ITaskInt
{
    static bool Store;
    public required Task<int> Current { get => field; init { if (Store) field = value; System.Console.WriteLine(Read() == null); } }
    public Task<int> Read() => Current;
    public static RequiredSetterConditionalStoreImpl Make() => new RequiredSetterConditionalStoreImpl { Current = Task.FromResult(1) };
}
`)
        AssertEnvelopeRejected("RequiredSetterNullValueImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredSetterNullValueImpl : ITaskInt
{
    public required Task<int> Current { get => field; init { field = value; System.Console.WriteLine(Read() == null); } }
    public Task<int> Read() => Current;
    public static RequiredSetterNullValueImpl Make() => new RequiredSetterNullValueImpl { Current = null };
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CtorSetterStoresThenReadsClean : ITaskInt
{
    Task<int> Current { get => field; set { field = value; System.Console.WriteLine(Read().Id); } }
    public CtorSetterStoresThenReadsClean() { Current = Task.FromResult(1); }
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredPlainSetterClean : ITaskInt
{
    static int s_writes;
    public required Task<int> Current { get; init { s_writes++; field = value; } }
    public Task<int> Read() => Current;
    public static RequiredPlainSetterClean Make() => new RequiredPlainSetterClean { Current = Task.FromResult(1) };
}
`)
        // An overloaded equality operator is a call, not a null test.
        AssertEnvelopeRejected("OverloadedNotEqualsImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class OddTask : Task<int>
{
    public OddTask() : base(() => 1) { }
    public static bool operator ==(OddTask a, OddTask b) => false;
    public static bool operator !=(OddTask a, OddTask b) => true;
    public override bool Equals(object obj) => false;
    public override int GetHashCode() => 0;
}
public sealed class OverloadedNotEqualsImpl : ITaskInt
{
    readonly OddTask _current;
    public OverloadedNotEqualsImpl()
    {
        if (_current != null) return;
        _current = new OddTask();
    }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class BuiltInNotEqualsClean : ITaskInt
{
    readonly Task<int> _current;
    public BuiltInNotEqualsClean()
    {
        if (_current != null) return;
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current;
}
`)
        // A chained constructor summary keeps the base constructor's own read order.
        AssertEnvelopeClean(`
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class AssignThenReadBase
{
    public required Task<int> Value { get; init; }
    [SetsRequiredMembers]
    public AssignThenReadBase() { Value = Task.FromResult(1); System.Console.WriteLine(Value.Id); }
}
public sealed class BaseChainAssignThenReadClean : AssignThenReadBase, ITaskInt
{
    [SetsRequiredMembers]
    public BaseChainAssignThenReadClean() : base() { }
    public Task<int> Read() => Value;
}
`)
        AssertEnvelopeRejected("ReadThenAssignBase", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class ReadThenAssignBase : ITaskInt
{
    public required Task<int> Value { get; init; }
    [SetsRequiredMembers]
    public ReadThenAssignBase() { System.Console.WriteLine(Read() == null); Value = Task.FromResult(1); }
    public Task<int> Read() => Value;
}
public sealed class BaseChainReadBeforeAssignImpl : ReadThenAssignBase, ITaskInt
{
    [SetsRequiredMembers]
    public BaseChainReadBeforeAssignImpl() : base() { }
}
`)
        AssertEnvelopeRejected("BaseChainNoOpSetsRequiredImpl", `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public class NoOpBase
{
    public required Task<int> Value { get; init; }
    [SetsRequiredMembers]
    public NoOpBase() { }
}
public sealed class BaseChainNoOpSetsRequiredImpl : NoOpBase, ITaskInt
{
    [SetsRequiredMembers]
    public BaseChainNoOpSetsRequiredImpl() : base() { }
    public Task<int> Read() => Value;
}
`)
        // Metadata code can call back into a source override, and a callee body disposes its resources.
        AssertEnvelopeRejected("MetadataVirtualCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PrintProbe { public override string ToString() => (new MetadataVirtualCallbackImpl().Read() == null).ToString(); }
public sealed class MetadataVirtualCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static MetadataVirtualCallbackImpl() { System.Console.WriteLine(new PrintProbe()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        // A framework static type can hold a source subclass that overrides the called member.
        AssertEnvelopeRejected("FrameworkStaticTypeCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class WriterProbe : System.IO.StringWriter
{
    public override void Write(int value) { System.Console.WriteLine(new FrameworkStaticTypeCallbackImpl().Read() == null); }
}
public static class WriterHooks
{
    public static System.IO.TextWriter Writer = System.IO.TextWriter.Null;
    public static void Install() { Writer = new WriterProbe(); }
}
public sealed class FrameworkStaticTypeCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static FrameworkStaticTypeCallbackImpl()
    {
        WriterHooks.Writer.Write(1);
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class FrameworkCreatedValueClean : ITaskInt
{
    static readonly Task<int> T;
    static FrameworkCreatedValueClean()
    {
        System.IO.TextWriter writer = System.IO.TextWriter.Null;
        System.Console.WriteLine(new System.IO.StringWriter());
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LateWriterProbe : System.IO.StringWriter
{
    public override void Write(int value) { System.Console.WriteLine(new FrameworkCallbackAfterInitClean().Read() == null); }
}
public sealed class FrameworkCallbackAfterInitClean : ITaskInt
{
    static readonly Task<int> T;
    static FrameworkCallbackAfterInitClean()
    {
        T = Task.FromResult(1);
        System.IO.TextWriter writer = new LateWriterProbe();
        writer.Write(1);
    }
    public Task<int> Read() => T;
}
`)
        // A metadata result and a stored array can hold source objects whose overrides run.
        AssertEnvelopeRejected("MetadataResultCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class QueuedProbe { public override string ToString() => (new MetadataResultCallbackImpl().Read() == null).ToString(); }
public static class ProbeHolder
{
    public static readonly System.Collections.Generic.Queue<object> Queue = new System.Collections.Generic.Queue<object>();
    public static void Install() { Queue.Enqueue(new QueuedProbe()); }
}
public sealed class MetadataResultCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static MetadataResultCallbackImpl() { System.Console.WriteLine(ProbeHolder.Queue.Peek()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("StoredArrayCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class JoinProbe { public override string ToString() => (new StoredArrayCallbackImpl().Read() == null).ToString(); }
public sealed class StoredArrayCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static StoredArrayCallbackImpl()
    {
        var probes = new[] { new JoinProbe() };
        System.Console.WriteLine(string.Join<JoinProbe>(",", probes));
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class QuietJoinProbe { public override string ToString() => "probe"; }
public sealed class StoredArrayNoOpClean : ITaskInt
{
    static readonly Task<int> T;
    static StoredArrayNoOpClean()
    {
        var probes = new[] { new QuietJoinProbe() };
        System.Console.WriteLine(string.Join<QuietJoinProbe>(",", probes));
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class QuietProbe { public override string ToString() => "probe"; }
public sealed class MetadataVirtualNoOpClean : ITaskInt
{
    static readonly Task<int> T;
    static MetadataVirtualNoOpClean() { System.Console.WriteLine(new QuietProbe()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("UsingDisposeCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DisposeProbe : System.IDisposable
{
    public void Dispose() { System.Console.WriteLine(new UsingDisposeCallbackImpl().Read() == null); }
}
public sealed class UsingDisposeCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static void Work() { using (new DisposeProbe()) { } }
    static UsingDisposeCallbackImpl() { Work(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("UsingDeclarationDisposeCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DisposeProbe : System.IDisposable
{
    public void Dispose() { System.Console.WriteLine(new UsingDeclarationDisposeCallbackImpl().Read() == null); }
}
public sealed class UsingDeclarationDisposeCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static void Work() { using var probe = new DisposeProbe(); }
    static UsingDeclarationDisposeCallbackImpl() { Work(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class QuietDispose : System.IDisposable { public void Dispose() { } }
public sealed class UsingDisposeNoOpClean : ITaskInt
{
    static readonly Task<int> T;
    static void Work() { using (new QuietDispose()) { } }
    static UsingDisposeNoOpClean() { Work(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksNestedIndexersIncrementsAndMetadataAccessors() {
        AssertEnvelopeRejected("NestedIndexerFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NestedIndexerFormalImpl : ITaskInt
{
    Task<int> this[Task<int> t] => t;
    public Task<int> Read() => this[this[(new Task<int>[1])[0]]];
}
`)
        AssertEnvelopeRejected("IndexerThroughMethodImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class IndexerThroughMethodImpl : ITaskInt
{
    Task<int> this[Task<int> t] => t;
    Task<int> Pass(Task<int> t) => this[t];
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("IncrementLocalOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => null;
}
public sealed class IncrementLocalOperatorNullImpl : ITaskInt
{
    public Task<int> Read()
    {
        var current = new StepTask();
        current++;
        return current;
    }
}
`)
        AssertEnvelopeRejected("IncrementOperatorNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => null;
}
public sealed class IncrementOperatorNullImpl : ITaskInt
{
    StepTask _current = new StepTask();
    public void Bump() { _current++; }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => new StepTask();
}
public sealed class IncrementOperatorPresentClean : ITaskInt
{
    StepTask _current = new StepTask();
    public void Bump() { _current++; }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("MetadataAccessorCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class EncodingProbe : System.IO.StringWriter
{
    public override System.Text.Encoding Encoding
    {
        get { System.Console.WriteLine(new MetadataAccessorCallbackImpl().Read() == null); return base.Encoding; }
    }
}
public static class EncodingHooks
{
    public static System.IO.TextWriter Writer = System.IO.TextWriter.Null;
    public static void Install() { Writer = new EncodingProbe(); }
}
public sealed class MetadataAccessorCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static MetadataAccessorCallbackImpl() { System.Console.WriteLine(EncodingHooks.Writer.Encoding); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class QuietEncodingProbe : System.IO.StringWriter
{
    public override System.Text.Encoding Encoding => base.Encoding;
}
public static class QuietEncodingHooks
{
    public static System.IO.TextWriter Writer = System.IO.TextWriter.Null;
    public static void Install() { Writer = new QuietEncodingProbe(); }
}
public sealed class MetadataAccessorNoOpClean : ITaskInt
{
    static readonly Task<int> T;
    static MetadataAccessorNoOpClean() { System.Console.WriteLine(QuietEncodingHooks.Writer.Encoding); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksRectangularInitializersValueResultsLoopAliasesAndPatternAliases() {
        AssertEnvelopeRejected("RectangularInitializerImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RectangularInitializerImpl : ITaskInt
{
    public Task<int> Read() => (new Task<int>[,] { { (new Task<int>[1])[0] } })[0, 0];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RectangularInitializerClean : ITaskInt
{
    public Task<int> Read() => (new Task<int>[,] { { Task.FromResult(1) } })[0, 0];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CoalescingHelperClean : ITaskInt
{
    static Task<int> Ensure(Task<int> t) => t ?? Task.FromResult(1);
    public Task<int> Read() => Ensure((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class AssigningHelperClean : ITaskInt
{
    static Task<int> Pass(Task<int> t) => t = Task.FromResult(1);
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("CoalescingFallbackFormalImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class CoalescingFallbackFormalImpl : ITaskInt
{
    static Task<int> Keep(Task<int> t, Task<int> u) => t ?? u;
    public Task<int> Read() => Keep(Task.FromResult(1), (new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("LoopReboundRefAliasImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LoopReboundRefAliasImpl : ITaskInt
{
    Task<int> _current = Task.FromResult(1);
    static void Fill(ref Task<int> p)
    {
        Task<int> scratch = Task.FromResult(1);
        ref Task<int> a = ref scratch;
        for (int i = 0; i < 2; i++) { a = (new Task<int>[1])[0]; a = ref p; }
    }
    public void Bump() { Fill(ref _current); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class LoopLocalRefAliasClean : ITaskInt
{
    Task<int> _current = Task.FromResult(1);
    static void Fill(ref Task<int> p)
    {
        Task<int> scratch = Task.FromResult(1);
        ref Task<int> a = ref scratch;
        for (int i = 0; i < 2; i++) { a = (new Task<int>[1])[0]; }
    }
    public void Bump() { Fill(ref _current); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("PatternVarExpressionImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternVarExpressionImpl : ITaskInt
{
    public Task<int> Read() => (new Task<int>[1])[0] is var t ? t : Task.FromResult(1);
}
`)
        AssertEnvelopeRejected("PatternVarBlockImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternVarBlockImpl : ITaskInt
{
    public Task<int> Read()
    {
        var array = new Task<int>[1];
        if (array[0] is var t) return t;
        return Task.FromResult(1);
    }
}
`)
        AssertEnvelopeRejected("PatternWrittenNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternWrittenNullImpl : ITaskInt
{
    public Task<int> Read() => Task.FromResult(1) is Task<int> t && (t = null) == null ? t : Task.FromResult(2);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternTypeExpressionClean : ITaskInt
{
    public Task<int> Read() => (new Task<int>[1])[0] is Task<int> t ? t : Task.FromResult(1);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternVarNonNullClean : ITaskInt
{
    public Task<int> Read() => Task.FromResult(1) is var t ? t : Task.FromResult(2);
}
`)
        AssertEnvelopeRejected("ForEachNestedDefaultArrayImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ForEachNestedDefaultArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        foreach (var a in new[] { new Task<int>[1] }) return a[0];
        return Task.FromResult(1);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ForEachNestedFilledArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        foreach (var a in new[] { new[] { Task.FromResult(1) } }) return a[0];
        return Task.FromResult(2);
    }
}
`)
        AssertEnvelopeRejected("ForEachNestedClearedArrayImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ForEachNestedClearedArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        foreach (var a in new[] { new[] { Task.FromResult(1) } }) { Array.Clear(a, 0, 1); return a[0]; }
        return Task.FromResult(2);
    }
}
`)
        // Conservative coverage: a named array-of-arrays source is not resolved.
        AssertEnvelopeRejected("ForEachNamedNestedSourceImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ForEachNamedNestedSourceImpl : ITaskInt
{
    readonly Task<int>[][] _sets = { new[] { Task.FromResult(1) } };
    public Task<int> Read()
    {
        foreach (var a in _sets) return a[0];
        return Task.FromResult(2);
    }
}
`)
        AssertEnvelopeRejected("ReadOnlySpanIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadOnlySpanIndexImpl : ITaskInt
{
    public Task<int> Read()
    {
        return new ReadOnlySpan<Task<int>>(new Task<int>[1])[0];
    }
}
`)
        AssertEnvelopeRejected("SpanIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanIndexImpl : ITaskInt
{
    public Task<int> Read()
    {
        return new Span<Task<int>>(new Task<int>[1])[0];
    }
}
`)
        AssertEnvelopeRejected("ReadOnlySpanFromEndImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadOnlySpanFromEndImpl : ITaskInt
{
    public Task<int> Read()
    {
        return new ReadOnlySpan<Task<int>>(new Task<int>[1])[^1];
    }
}
`)
        AssertEnvelopeRejected("NamedSpanIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class NamedSpanIndexImpl : ITaskInt
{
    public Task<int> Read()
    {
        ReadOnlySpan<Task<int>> view = new Task<int>[1];
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("SlicedSpanIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SlicedSpanIndexImpl : ITaskInt
{
    public Task<int> Read()
    {
        return new ReadOnlySpan<Task<int>>(new Task<int>[2]).Slice(1)[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadOnlySpanFilledIndexClean : ITaskInt
{
    public Task<int> Read()
    {
        return new ReadOnlySpan<Task<int>>(new[] { Task.FromResult(1) })[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class NamedFilledSpanIndexClean : ITaskInt
{
    public Task<int> Read()
    {
        ReadOnlySpan<Task<int>> view = new[] { Task.FromResult(1) };
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("MemorySpanIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemorySpanIndexImpl : ITaskInt
{
    public Task<int> Read() => new Memory<Task<int>>(new Task<int>[1]).Span[0];
}
`)
        AssertEnvelopeRejected("ArraySegmentIndexImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ArraySegmentIndexImpl : ITaskInt
{
    public Task<int> Read() => new ArraySegment<Task<int>>(new Task<int>[1])[0];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SlicedFilledSpanIndexClean : ITaskInt
{
    public Task<int> Read() => new ReadOnlySpan<Task<int>>(new[] { Task.FromResult(1), Task.FromResult(2) }).Slice(1)[0];
}
`)
        AssertEnvelopeRejected("ForEachAliasClearImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ForEachAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        foreach (var alias in new[] { items }) Array.Clear(alias, 0, 1);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ForEachOtherArrayClearClean : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        var other = new[] { Task.FromResult(2) };
        foreach (var alias in new[] { other }) Array.Clear(alias, 0, 1);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed partial class PartialPropertyClean : ITaskInt
{
    partial Task<int> Current { get; }
    partial Task<int> Current => Task.FromResult(1);
    public Task<int> Read() => Current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SetterInitializesMemberClean : ITaskInt
{
    Task<int> _current;
    Task<int> Init { set { _current = value; } }
    public SetterInitializesMemberClean() { Init = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("SetterInitializesNullImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SetterInitializesNullImpl : ITaskInt
{
    Task<int> _current;
    Task<int> Init { set { _current = value; } }
    public SetterInitializesNullImpl() { Init = (new Task<int>[1])[0]; }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("MetadataSetterValueCallbackImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReaderValue
{
    public override string ToString() { Console.WriteLine(new MetadataSetterValueCallbackImpl().Read() == null); return "reader"; }
}
public sealed class MetadataSetterValueCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static MetadataSetterValueCallbackImpl()
    {
        var holder = new ObjectHolder();
        holder.Value = new ReaderValue();
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("DeconstructedDefaultArrayImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructedDefaultArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        var (xs, _) = (new Task<int>[1], 0);
        return xs[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class DeconstructedFilledArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        var (xs, _) = (new[] { Task.FromResult(1) }, 0);
        return xs[0];
    }
}
`)
        AssertEnvelopeRejected("PatternDefaultArrayImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternDefaultArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        return new Task<int>[1] is var xs ? xs[0] : Task.FromResult(1);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class PatternFilledArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        return new[] { Task.FromResult(1) } is var xs ? xs[0] : Task.FromResult(2);
    }
}
`)
        AssertEnvelopeRejected("TypePatternDefaultArrayImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class TypePatternDefaultArrayImpl : ITaskInt
{
    public Task<int> Read()
    {
        object boxed = new Task<int>[1];
        return boxed is Task<int>[] xs ? xs[0] : Task.FromResult(1);
    }
}
`)
        AssertEnvelopeRejected("ConditionalAccessReturnedArrayClearImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ConditionalAccessReturnedArrayClearImpl : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    Task<int>[] Items() => _items;
    public Task<int> Read()
    {
        Array.Clear(this?.Items(), 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ConditionalAccessOtherArrayClearClean : ITaskInt
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    readonly Task<int>[] _other = { Task.FromResult(2) };
    Task<int>[] Other() => _other;
    public Task<int> Read()
    {
        Array.Clear(this?.Other(), 0, 1);
        return _items[0];
    }
}
`)
        AssertEnvelopeRejected("WidenedObjectPatternArrayImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class WidenedObjectPatternArrayImpl : ITaskInt
{
    static Task<int> First(object o) => o is Task<int>[] arr ? arr[0] : Task.FromResult(0);
    public Task<int> Read() => First(new Task<int>[1]);
}
`)
        AssertEnvelopeRejected("WidenedFieldSwitchPatternArrayImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class WidenedFieldSwitchPatternArrayImpl : ITaskInt
{
    static object s_box = new Task<int>[1];
    static Task<int> First(object o) { switch (o) { case Task<int>[] arr: return arr[0]; default: return Task.FromResult(0); } }
    public Task<int> Read() => First(s_box);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class WidenedLocalPatternFilledClean : ITaskInt
{
    public Task<int> Read()
    {
        object boxed = new[] { Task.FromResult(1) };
        return boxed is Task<int>[] arr ? arr[0] : Task.FromResult(0);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class FilledSpanLocalClean : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        Span<Task<int>> view = filled.AsSpan();
        return view[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class FilledArraySegmentLocalClean : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        var segment = new ArraySegment<Task<int>>(filled);
        return segment[0];
    }
}
`)
        AssertEnvelopeRejected("SpanLocalClearedImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanLocalClearedImpl : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        Span<Task<int>> view = filled.AsSpan();
        view.Clear();
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("SpanLocalSliceClearedImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanLocalSliceClearedImpl : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1), Task.FromResult(2) };
        Span<Task<int>> view = filled.AsSpan();
        view.Slice(0, 1).Clear();
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("SpanLocalElementWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanLocalElementWriteImpl : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        Span<Task<int>> view = filled.AsSpan();
        view[0] = null;
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("SpanLocalUnderlyingWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanLocalUnderlyingWriteImpl : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        Span<Task<int>> view = filled.AsSpan();
        filled[0] = null;
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("SpanLocalUnderlyingClearImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanLocalUnderlyingClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var filled = new[] { Task.FromResult(1) };
        Span<Task<int>> view = filled.AsSpan();
        Array.Clear(filled, 0, 1);
        return view[0];
    }
}
`)
        AssertEnvelopeRejected("ConditionalExtensionAliasClearImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public static class ConditionalArrayExt
{
    public static T[] Alias<T>(this T[] a) => a;
    public static void Mutate(this Task<int>[] a) => a[0] = null;
}
public sealed class ConditionalExtensionAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Array.Clear(items?.Alias(), 0, 1);
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("ConditionalExtensionMutateImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public static class ConditionalArrayExt
{
    public static T[] Alias<T>(this T[] a) => a;
    public static void Mutate(this Task<int>[] a) => a[0] = null;
}
public sealed class ConditionalExtensionMutateImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        items?.Mutate();
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("NestedConditionalExtensionAliasImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public static class ConditionalArrayExt
{
    public static T[] Alias<T>(this T[] a) => a;
    public static void Mutate(this Task<int>[] a) => a[0] = null;
}
public sealed class NestedConditionalExtensionAliasImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Array.Clear(items?.Alias()?.Alias(), 0, 1);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public static class ConditionalArrayExt
{
    public static T[] Alias<T>(this T[] a) => a;
    public static void Mutate(this Task<int>[] a) => a[0] = null;
}
public sealed class ConditionalExtensionOtherArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        var other = new[] { Task.FromResult(2) };
        Array.Clear(other?.Alias(), 0, 1);
        other?.Mutate();
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("SpanDeconstructWriteImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class SpanDeconstructWriteImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var s = arr.AsSpan();
        (s[0], _) = (null, 0);
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("SpanDeconstructWriteViewReadImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class SpanDeconstructWriteViewReadImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var s = arr.AsSpan();
        (s[0], _) = (null, 0);
        return s[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class SpanDeconstructReadClean : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var s = arr.AsSpan();
        var (first, _) = (s[0], 0);
        return first ?? arr[0];
    }
}
`)
        AssertEnvelopeRejected("WideFrameworkOriginPatternImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class WideFrameworkOriginPatternImpl : ITaskInt
{
    static Task<int> First(List<object> items)
    {
        object o = items[0];
        return o is Task<int>[] arr ? arr[0] : Task.FromResult(0);
    }
    public Task<int> Read() => First(new List<object> { new Task<int>[1] });
}
`)
        AssertEnvelopeRejected("ViewLocalLaterAssignmentClearImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ViewLocalLaterAssignmentClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Span<Task<int>> view = default;
        view = items;
        view.Clear();
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("ViewLocalRefAliasWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ViewLocalRefAliasWriteImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        Span<Task<int>> s = default;
        ref Span<Task<int>> r = ref s;
        r = arr;
        s[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("ViewParameterReassignedWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ViewParameterReassignedWriteImpl : ITaskInt
{
    static Task<int> Via(Span<Task<int>> view)
    {
        var arr = new[] { Task.FromResult(1) };
        view = arr;
        view[0] = null;
        return arr[0];
    }
    public Task<int> Read() => Via(default);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ViewLocalRefAliasOtherArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var other = new[] { Task.FromResult(2) };
        Span<Task<int>> s = default;
        ref Span<Task<int>> r = ref s;
        r = other;
        s[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("BoxedViewCreationPatternWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class BoxedViewCreationPatternWriteImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        object o = new ArraySegment<Task<int>>(arr);
        if (o is ArraySegment<Task<int>> seg) seg[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("StaticViewFieldCreationWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class StaticViewFieldCreationWriteImpl : ITaskInt
{
    static readonly Task<int>[] items = { Task.FromResult(1) };
    static ArraySegment<Task<int>> view = new(items);
    public Task<int> Read()
    {
        view[0] = null;
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("StaticViewFieldConversionWriteImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class StaticViewFieldConversionWriteImpl : ITaskInt
{
    static readonly Task<int>[] items = { Task.FromResult(1) };
    static ArraySegment<Task<int>> view = items;
    public Task<int> Read()
    {
        view[0] = null;
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class BoxedViewOtherArrayClean : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var other = new[] { Task.FromResult(2) };
        object o = new ArraySegment<Task<int>>(other);
        if (o is ArraySegment<Task<int>> seg) seg[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanCountArgumentClean : ITaskInt
{
    static int Count(ReadOnlySpan<Task<int>> s) => s.Length;
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        _ = Count(arr);
        _ = Count((arr));
        return arr[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemoryLengthArgumentClean : ITaskInt
{
    static int Length(ReadOnlyMemory<Task<int>> m) => m.Length;
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        _ = Length(arr);
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("SpanWriterArgumentImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class SpanWriterArgumentImpl : ITaskInt
{
    static void Clear(Span<Task<int>> s) { s[0] = null; }
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        Clear(arr);
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("PassViewReturnImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class PassViewReturnImpl : ITaskInt
{
    static Span<Task<int>> Pass(Span<Task<int>> s) => s;
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var v = Pass(arr);
        v[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("MemoryHolderCaptureImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemoryHolder
{
    Memory<Task<int>> _m;
    public MemoryHolder(Memory<Task<int>> m) { _m = m; }
    public void Clear() { _m.Span[0] = null; }
}
public sealed class MemoryHolderCaptureImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var holder = new MemoryHolder(arr);
        holder.Clear();
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("ExtensionReceiverKeepImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public static class ViewExtensions
{
    public static Span<Task<int>> Keep(this Span<Task<int>> s) => s;
}
public sealed class ExtensionReceiverKeepImpl : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        var v = arr.Keep();
        v[0] = null;
        return arr[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public static class ViewExtensions
{
    public static int Len(this ReadOnlySpan<Task<int>> s) => s.Length;
}
public sealed class ExtensionReceiverLengthClean : ITaskInt
{
    public Task<int> Read()
    {
        var arr = new[] { Task.FromResult(1) };
        _ = arr.Len();
        return arr[0];
    }
}
`)
        AssertEnvelopeRejected("MemoryWriterArgumentImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class MemoryWriterArgumentImpl : ITaskInt
{
    static void Clear(Memory<Task<int>> m) { m.Span[0] = null; }
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Clear(items);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ScratchSetValueClean : ITaskInt
{
    static void Touch(Task<int>[] tasks) { var scratch = new int[1]; scratch.SetValue(1, 0); }
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Touch(items);
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("TypedReceiverSetValueImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class TypedReceiverSetValueImpl : ITaskInt
{
    static void Touch(Task<int>[] tasks) { tasks.SetValue(null, 0); }
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Touch(items);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class JaggedScratchSetValueClean : ITaskInt
{
    static void Touch(Task<int>[] tasks)
    {
        var scratch = new int[1][];
        scratch.SetValue(new int[0], 0);
        var deeper = new int[1][][];
        deeper.SetValue(new int[0][], 0);
    }
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        Touch(items);
        return items[0];
    }
}
`)
        AssertEnvelopeRejected("JaggedTaskSetValueImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class JaggedTaskSetValueImpl : ITaskInt
{
    static Task<int>[][] Make() => new[] { new[] { Task.FromResult(1) } };
    public Task<int> Read()
    {
        var outer = Make();
        outer.SetValue(new Task<int>[1], 0);
        return outer[0][0];
    }
}
`)
        AssertEnvelopeRejected("JaggedObjectSetValueImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class JaggedObjectSetValueImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        var outer = new object[][] { items };
        outer[0].SetValue(null, 0);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class IdentityReader
{
    public override string ToString() { Console.WriteLine(new ReferenceEqualsNoCallbackClean().Read() == null); return "r"; }
}
public sealed class ReferenceEqualsNoCallbackClean : ITaskInt
{
    static readonly Task<int> T;
    static ReferenceEqualsNoCallbackClean() { Console.WriteLine(object.ReferenceEquals(new IdentityReader(), null)); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ReferenceEqualsArgumentCtorReadsImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ReadingIdentity
{
    public ReadingIdentity() { Console.WriteLine(new ReferenceEqualsArgumentCtorReadsImpl().Read() == null); }
}
public sealed class ReferenceEqualsArgumentCtorReadsImpl : ITaskInt
{
    static readonly Task<int> T;
    static ReferenceEqualsArgumentCtorReadsImpl() { Console.WriteLine(object.ReferenceEquals(new ReadingIdentity(), null)); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("GenericCycleImpl<T>", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class GenericCycleImpl<T> : ITaskInt
{
    static Task<int> current = typeof(T) == typeof(int) ? GenericCycleImpl<string>.current : GenericCycleImpl<int>.current;
    public Task<int> Read() => current;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class GenericOwnConstructionClean<T> : ITaskInt
{
    static Task<int> current = Task.FromResult(1);
    static Task<int> copy = GenericOwnConstructionClean<T>.current;
    public Task<int> Read() => current;
}
`)
        AssertEnvelopeRejected("ArrayReceiverSetValueImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ArrayReceiverSetValueImpl : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new[] { Task.FromResult(1) };
        Array alias = tasks;
        alias.SetValue(null, 0);
        return tasks[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ArrayReceiverGetLengthClean : ITaskInt
{
    public Task<int> Read()
    {
        var tasks = new[] { Task.FromResult(1) };
        Array alias = tasks;
        var length = alias.GetLength(0);
        return tasks[0];
    }
}
`)
        AssertEnvelopeRejected("LocalFunctionCapturedFormalImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class LocalFunctionCapturedFormalImpl : ITaskInt
{
    static Task<int> Pass(Task<int> t)
    {
        Task<int> Local() => t;
        return Local();
    }
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class LocalFunctionCapturedFormalPresentClean : ITaskInt
{
    static Task<int> Pass(Task<int> t)
    {
        Task<int> Local() => t;
        return Local();
    }
    public Task<int> Read() => Pass(Task.FromResult(1));
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class LocalFunctionIgnoresFormalClean : ITaskInt
{
    static Task<int> Pass(Task<int> t)
    {
        Task<int> Local() => Task.FromResult(1);
        return Local();
    }
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeRejected("ArraySegmentNamedArgumentsImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ArraySegmentNamedArgumentsImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        var segment = new ArraySegment<Task<int>>(offset: 0, array: items, count: 1);
        segment[0] = null;
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SourceObjectFactoryCastClean : ITaskInt
{
    static object Make() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read() => ((Task<int>[])Make())[0];
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SourceObjectFactoryPatternClean : ITaskInt
{
    static object Make() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read()
    {
        if (Make() is Task<int>[] arr) return arr[0];
        return Task.FromResult(0);
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SourceObjectPropertyCastClean : ITaskInt
{
    static readonly Task<int>[] s_filled = { Task.FromResult(1) };
    static object Items => s_filled;
    public Task<int> Read() => ((Task<int>[])Items)[0];
}
`)
        AssertEnvelopeRejected("SourceObjectFactoryDefaultImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class SourceObjectFactoryDefaultImpl : ITaskInt
{
    static object Make() => new Task<int>[1];
    public Task<int> Read() => ((Task<int>[])Make())[0];
}
`)
        AssertEnvelopeRejected("PatternAliasClearImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class PatternAliasClearImpl : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        if (items is var alias) Array.Clear(alias, 0, 1);
        return items[0];
    }
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class PatternOtherArrayClearClean : ITaskInt
{
    public Task<int> Read()
    {
        var items = new[] { Task.FromResult(1) };
        var other = new[] { Task.FromResult(2) };
        if (other is var alias) Array.Clear(alias, 0, 1);
        return items[0];
    }
}
`)
    }

    @Fact
    func CrossProjectEnvelopeDiagnostic_ChecksNullTestOperandsLiftingAliasIncrementsAndCallbackValues() {
        AssertEnvelopeRejected("NullTestOperandSetterImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NullTestOperandSetterImpl : ITaskInt
{
    static readonly Task<int> T;
    static Task<int> Other { get => null; set { System.Console.WriteLine(new NullTestOperandSetterImpl().Read() == null); } }
    static bool Test() => T == (Other = null);
    static NullTestOperandSetterImpl() { System.Console.WriteLine(Test()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NullTestOperandQuietClean : ITaskInt
{
    static readonly Task<int> T;
    static Task<int> Other { get => null; set { } }
    static bool Test() => T == (Other = null);
    static NullTestOperandQuietClean() { System.Console.WriteLine(Test()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("LiftedBinaryOperatorImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public struct S { public static S operator +(S a, S b) => new S(); public static S operator -(S a) => new S(); }
public sealed class LiftedBinaryOperatorImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)((S?)null + (S?)null);
}
`)
        AssertEnvelopeRejected("LiftedUnaryOperatorImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public struct S { public static S operator +(S a, S b) => new S(); public static S operator -(S a) => new S(); }
public sealed class LiftedUnaryOperatorImpl : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)(-(S?)null);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public struct S { public static S operator +(S a, S b) => new S(); }
public sealed class UnliftedOperatorClean : ITaskInt
{
    public Task<int> Read() => (Task<int>)(object)(new S() + new S());
}
`)
        AssertEnvelopeRejected("OperatorForwardImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Token { public static Task<int> operator +(Token a, Task<int> t) => t; }
public sealed class OperatorForwardImpl : ITaskInt
{
    static Task<int> Pass(Task<int> t) => new Token() + t;
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Token { public static Task<int> operator +(Token a, Task<int> t) => Task.FromResult(1); }
public sealed class OperatorIgnoresFormalClean : ITaskInt
{
    static Task<int> Pass(Task<int> t) => new Token() + t;
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class Token { public static Task<int> operator +(Token a, Task<int> t) => t; }
public sealed class OperatorForwardPresentClean : ITaskInt
{
    static Task<int> Pass(Task<int> t) => new Token() + t;
    public Task<int> Read() => Pass(Task.FromResult(1));
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class RequiredEventArgsClean : System.EventArgs, ITaskInt
{
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
    public static RequiredEventArgsClean Make() => new RequiredEventArgsClean { Current = Task.FromResult(1) };
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class ExplicitEventArgsBaseClean : System.EventArgs, ITaskInt
{
    readonly Task<int> _current;
    public ExplicitEventArgsBaseClean() : base() { _current = Task.FromResult(1); }
    public Task<int> Read() => _current;
}
`)
        // `EventArgs()` runs no member of the new instance, so an override that reads stays clean.
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class EventArgsOverrideClean : System.EventArgs, ITaskInt
{
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
    public override string ToString() => Read().ToString();
    public static EventArgsOverrideClean Make() => new EventArgsOverrideClean { Current = Task.FromResult(1) };
}
`)
        // Conservative coverage, not a runtime witness: another framework constructor can run a
        // framework slot that the source type overrides.
        AssertEnvelopeRejected("OpaqueFrameworkBaseOverrideImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class OpaqueFrameworkBaseOverrideImpl : System.IO.StringWriter, ITaskInt
{
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
    public override System.Text.Encoding Encoding { get { System.GC.KeepAlive(Read()); return base.Encoding; } }
    public static OpaqueFrameworkBaseOverrideImpl Make() => new OpaqueFrameworkBaseOverrideImpl { Current = Task.FromResult(1) };
}
`)
        AssertEnvelopeRejected("RefAliasIncrementImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => null;
}
public sealed class RefAliasIncrementImpl : ITaskInt
{
    StepTask _current = new StepTask();
    public void Bump() { ref StepTask r = ref _current; r++; }
    public Task<int> Read() => _current;
}
`)
        AssertEnvelopeRejected("ArrayAliasIncrementImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => null;
}
public sealed class ArrayAliasIncrementImpl : ITaskInt
{
    readonly StepTask[] _items = { new StepTask() };
    public void Bump() { var alias = _items; alias[0]++; }
    public Task<int> Read() => _items[0];
}
`)
        AssertEnvelopeRejected("ReturnedArrayIncrementImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => null;
}
public sealed class ReturnedArrayIncrementImpl : ITaskInt
{
    readonly StepTask[] _items = { new StepTask() };
    StepTask[] Items() => _items;
    public void Bump() { Items()[0]++; }
    public Task<int> Read() => _items[0];
}
`)
        // Translator-level only: the migrate -> gsc witness needs G# `operator ++` declarations (#6318).
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class StepTask : Task<int>
{
    public StepTask() : base(() => 1) { }
    public static StepTask operator ++(StepTask t) => new StepTask();
}
public sealed class AliasIncrementPresentClean : ITaskInt
{
    StepTask _current = new StepTask();
    readonly StepTask[] _items = { new StepTask() };
    public void Bump() { ref StepTask r = ref _current; r++; var alias = _items; alias[0]++; }
    public Task<int> Read() => System.DateTime.Now.Second > 30 ? _current : _items[0];
}
`)
        AssertEnvelopeRejected("StoredDelegateCallbackImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public static class Hooks
{
    public static System.Action<int> Hook = _ => { };
    public static void Install() { Hook = _ => System.Console.WriteLine(new StoredDelegateCallbackImpl().Read() == null); }
}
public sealed class StoredDelegateCallbackImpl : ITaskInt
{
    static readonly Task<int> T;
    static StoredDelegateCallbackImpl() { System.Array.ForEach(new[] { 0 }, Hooks.Hook); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class ListAddStoredHookClean : ITaskInt
{
    static readonly List<Action> s_hooks = new();
    static readonly Action s_default = () => { };
    static readonly Task<int> T;
    static ListAddStoredHookClean() { s_hooks.Add(s_default); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class ListAddReadingHookClean : ITaskInt
{
    static readonly List<Action> s_hooks = new();
    static readonly Action s_reader = () => Console.WriteLine(new ListAddReadingHookClean().Read() == null);
    static readonly Task<int> T;
    static ListAddReadingHookClean()
    {
        s_hooks.Add(s_reader);
        s_hooks.Add(() => Console.WriteLine(new ListAddReadingHookClean().Read() == null));
        GC.KeepAlive(object.ReferenceEquals(s_reader, null));
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ForEachStoredReaderImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ForEachStoredReaderImpl : ITaskInt
{
    static readonly Action<int> s_reader = _ => Console.WriteLine(new ForEachStoredReaderImpl().Read() == null);
    static readonly Task<int> T;
    static ForEachStoredReaderImpl() { Array.ForEach(new[] { 0 }, s_reader); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ListHookInvokedImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class ListHookInvokedImpl : ITaskInt
{
    static readonly List<Action> s_hooks = new();
    static readonly Task<int> T;
    static ListHookInvokedImpl()
    {
        s_hooks.Add(() => Console.WriteLine(new ListHookInvokedImpl().Read() == null));
        s_hooks[0]();
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        // Conservative coverage: the effect model has no contract for `GC.KeepAlive(object)`, so the
        // stored reader may run there.
        AssertEnvelopeRejected("UnmodeledObjectParameterImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class UnmodeledObjectParameterImpl : ITaskInt
{
    static readonly Action s_reader = () => Console.WriteLine(new UnmodeledObjectParameterImpl().Read() == null);
    static readonly Task<int> T;
    static UnmodeledObjectParameterImpl() { GC.KeepAlive(s_reader); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ObjectFieldHookImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ObjectFieldHookImpl : ITaskInt
{
    static readonly object hook = (Action<int>)(_ => Console.WriteLine(new ObjectFieldHookImpl().Read() == null));
    static readonly Task<int> T;
    static ObjectFieldHookImpl() { Array.ForEach(new[] { 0 }, (Action<int>)hook); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ObjectContainerHookImpl", `
#nullable disable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
public sealed class ObjectContainerHookImpl : ITaskInt
{
    static readonly Task<int> T;
    static ObjectContainerHookImpl()
    {
        var hooks = new List<object>();
        hooks.Add((Action<int>)(_ => Console.WriteLine(new ObjectContainerHookImpl().Read() == null)));
        Array.ForEach(new[] { 0 }, (Action<int>)hooks[0]);
        T = Task.FromResult(1);
    }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ObjectFieldNoOpHookClean : ITaskInt
{
    static readonly object hook = (Action<int>)(_ => { });
    static readonly Task<int> T;
    static ObjectFieldNoOpHookClean() { Array.ForEach(new[] { 0 }, (Action<int>)hook); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ObjectReceiverToStringClean : ITaskInt
{
    public static object Tag = "x";
    static readonly Task<int> T;
    static ObjectReceiverToStringClean() { Console.WriteLine(Tag.ToString()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ObjectReceiverHashCodeClean : ITaskInt
{
    private static object s_name = string.Concat("a", "b");
    static readonly Task<int> T;
    static ObjectReceiverHashCodeClean() { GC.KeepAlive(s_name.GetHashCode()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ObjectReceiverSourceOverrideImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class LoudTag
{
    public override string ToString() { Console.WriteLine(new ObjectReceiverSourceOverrideImpl().Read() == null); return "loud"; }
}
public sealed class ObjectReceiverSourceOverrideImpl : ITaskInt
{
    public static object Tag = new LoudTag();
    static readonly Task<int> T;
    static ObjectReceiverSourceOverrideImpl() { Console.WriteLine(Tag.ToString()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed record PlainRecord(int X);
public sealed class ObjectReceiverWithRecordClean : ITaskInt
{
    public static object Tag = "x";
    static readonly Task<int> T;
    static ObjectReceiverWithRecordClean() { Console.WriteLine(Tag.ToString()); Console.WriteLine(new PlainRecord(1)); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("RecordPrintGetterImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed record ReaderRecord(int X)
{
    public Task<int> Peek => new RecordPrintGetterImpl().Read();
}
public sealed class RecordPrintGetterImpl : ITaskInt
{
    static readonly Task<int> T;
    static RecordPrintGetterImpl() { Console.WriteLine(new ReaderRecord(1)); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("DynamicInvokeReaderImpl", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class DynamicInvokeReaderImpl : ITaskInt
{
    static readonly Action s_reader = () => Console.WriteLine(new DynamicInvokeReaderImpl().Read() == null);
    static readonly Task<int> T;
    static DynamicInvokeReaderImpl() { s_reader.DynamicInvoke(); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class ForEachStoredNoOpClean : ITaskInt
{
    static readonly Action<int> s_noop = _ => { };
    static readonly Task<int> T;
    static ForEachStoredNoOpClean() { Array.ForEach(new[] { 0 }, s_noop); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public sealed class NewDelegateCallbackClean : ITaskInt
{
    static readonly Task<int> T;
    static NewDelegateCallbackClean() { System.Array.ForEach(new[] { 0 }, (int _) => { }); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeClean(`
#nullable disable
using System.Threading.Tasks;
using Library;
public class QuietBase { }
public sealed class LoudDerived : QuietBase
{
    public override string ToString() { System.Console.WriteLine(new ExactCreationClean().Read() == null); return ""; }
}
public sealed class ExactCreationClean : ITaskInt
{
    static readonly Task<int> T;
    static ExactCreationClean() { System.Console.WriteLine(new QuietBase()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
        AssertEnvelopeRejected("ExactCreationOverrideImpl", `
#nullable disable
using System.Threading.Tasks;
using Library;
public class QuietBase { }
public sealed class LoudDerived : QuietBase
{
    public override string ToString() { System.Console.WriteLine(new ExactCreationOverrideImpl().Read() == null); return ""; }
}
public sealed class ExactCreationOverrideImpl : ITaskInt
{
    static readonly Task<int> T;
    static ExactCreationOverrideImpl() { System.Console.WriteLine(new LoudDerived()); T = Task.FromResult(1); }
    public Task<int> Read() => T;
}
`)
    }

    @Fact
    async func MigrateDriver_CrossProjectMaybeNullTaskEnvelope_FailsTranslateAndPassesWhenOwnerAnnotated() {
        let compiler = LiteralConstructionRuntimeParity.FindCompiler()
        let root = Path.Combine(AppContext.BaseDirectory, "issue-5964-driver", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(root)
        try {
            let BuildFixture = (name string, producerAnnotation string) -> {
                let corpusRoot = Path.Combine(root, name)
                let libDir = Path.Combine(corpusRoot, "src", "Library")
                let consumerDir = Path.Combine(corpusRoot, "src", "Consumer")
                Directory.CreateDirectory(libDir)
                Directory.CreateDirectory(consumerDir)
                File.WriteAllText(Path.Combine(corpusRoot, "Directory.Build.props"), "<Project></Project>")
                let libCsproj = Path.Combine(libDir, "Library.csproj")
                File.WriteAllText(libCsproj, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>disable</Nullable>
  </PropertyGroup>
</Project>`)
                File.WriteAllText(Path.Combine(libDir, "Library.cs"), `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
namespace Library
{
    public interface I { ` + producerAnnotation + ` Task<int> Read(); }
    public abstract class Base { ` + producerAnnotation + ` public abstract Task<int> Read(); }
}
`)
                let consumerCsproj = Path.Combine(consumerDir, "Consumer.csproj")
                File.WriteAllText(consumerCsproj, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>disable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../Library/Library.csproj" />
  </ItemGroup>
</Project>`)
                File.WriteAllText(Path.Combine(consumerDir, "Consumer.cs"), `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
class Value : Base, I
{
    [return: MaybeNull]
    public override Task<int> Read() => null;
}
class P
{
    static void Main()
    {
        I value = new Value();
        Base parent = new Value();
        Console.WriteLine(value.Read() == null);
        Console.WriteLine(parent.Read() == null);
    }
}
`)
                let buildInfo = ProcessStartInfo("dotnet"){
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                }
                buildInfo.ArgumentList.Add("build")
                buildInfo.ArgumentList.Add(consumerCsproj)
                buildInfo.ArgumentList.Add("--nologo")
                buildInfo.ArgumentList.Add("--verbosity:quiet")
                using let buildProc = Process.Start(buildInfo) ??
                    throw InvalidOperationException("Could not start dotnet build.")
                let buildOut = buildProc.StandardOutput.ReadToEnd() + buildProc.StandardError.ReadToEnd()
                buildProc.WaitForExit()
                Assert.True(buildProc.ExitCode == 0, "Fixture C# build failed:\n" + buildOut)
                return (
                    CorpusRoot: corpusRoot,
                    LibDir: libDir,
                    ConsumerDir: consumerDir,
                    ConsumerCsproj: consumerCsproj
                )
            }
            let RunDriver = async (corpusRoot string, outRoot string, stopAfter string) -> {
                let originalOut = Console.Out
                let originalErr = Console.Error
                let capturedOut = StringWriter()
                let capturedErr = StringWriter()
                Console.SetOut(capturedOut)
                Console.SetError(capturedErr)
                var exitCode int32
                try {
                    exitCode = await Program.Main(
                        []string{
                            "migrate",
                            "--diagnostic-run",
                            "--corpus",
                            corpusRoot,
                            "--out",
                            outRoot,
                            "--gsc",
                            compiler,
                            "--config",
                            "Release",
                            "--stop-after",
                            stopAfter
                        }
                    )
                } finally {
                    Console.SetOut(originalOut)
                    Console.SetError(originalErr)
                }
                let runJsonPath = Directory.GetFiles(outRoot, "run.json", SearchOption.AllDirectories).Single()
                let runResult = JsonSerializer.Deserialize[RunResult](
                    File.ReadAllText(runJsonPath),
                    TriageSerialization.Options
                )
                return (
                    ExitCode: exitCode,
                    RunResult: runResult,
                    RunDir: Path.GetDirectoryName(runJsonPath)!!,
                    Output: capturedOut.ToString() + capturedErr.ToString()
                )
            }

            // 1. Unannotated producer: real cs2gs migrate fails consumer at translate with
            // CS2GS-CROSS-PROJECT-RETURN-CONTRACT, short-circuits before compile, and leaves
            // producer output unchanged.
            let unannotated = BuildFixture("unannotated", "")
            let nativeDll = Path.Combine(unannotated.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")
            let expectedStdout = LiteralConstructionRuntimeParity.RunDotnet([]string{nativeDll})
            Assert.Equal(
                Encoding.UTF8.GetBytes("True" + Environment.NewLine + "True" + Environment.NewLine),
                expectedStdout
            )

            let unannotatedOut = Path.Combine(root, "out-unannotated")
            let unannotatedRun = await RunDriver(unannotated.CorpusRoot, unannotatedOut, "compile")
            Assert.NotEqual(0, unannotatedRun.ExitCode)
            Assert.False(unannotatedRun.RunResult.Succeeded)
            let producerApp = Assert.Single(
                unannotatedRun.RunResult.Apps,
                (a AppResult) -> a.AppId.EndsWith("/Library", StringComparison.Ordinal)
            )
            let consumerApp = Assert.Single(
                unannotatedRun.RunResult.Apps,
                (a AppResult) -> a.AppId.EndsWith("/Consumer", StringComparison.Ordinal)
            )
            Assert.True(producerApp.Succeeded, "Independent producer must still succeed.")
            Assert.False(consumerApp.Succeeded, "Consumer must fail at translate.")
            Assert.Equal(
                []string{"translate=failed", "compile=skipped"},
                consumerApp.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
            )
            Assert.Equal("translation-unsupported", consumerApp.FailureCategory)

            let producerGsPath = Directory
                .GetFiles(unannotatedRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            let producerGsText = File.ReadAllText(producerGsPath)
            Assert.Contains("func Read() Task[int32]", producerGsText, StringComparison.Ordinal)
            Assert.DoesNotContain("func Read() Task[int32]?", producerGsText, StringComparison.Ordinal)
            let producerHash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(producerGsPath)))

            // Producer standalone translation hash must match (consumer reverse edge cannot mutate producer).
            let standaloneCorpus = Path.Combine(root, "standalone-producer")
            let standaloneLibDir = Path.Combine(standaloneCorpus, "src", "Library")
            Directory.CreateDirectory(standaloneLibDir)
            File.WriteAllText(Path.Combine(standaloneCorpus, "Directory.Build.props"), "<Project></Project>")
            File.Copy(
                Path.Combine(unannotated.LibDir, "Library.csproj"),
                Path.Combine(standaloneLibDir, "Library.csproj")
            )
            File.Copy(Path.Combine(unannotated.LibDir, "Library.cs"), Path.Combine(standaloneLibDir, "Library.cs"))
            let standaloneOut = Path.Combine(root, "out-standalone")
            let standaloneRun = await RunDriver(standaloneCorpus, standaloneOut, "translate")
            Assert.Equal(0, standaloneRun.ExitCode)
            let standaloneGsPath = Directory
                .GetFiles(standaloneRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            Assert.Equal(producerHash, Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(standaloneGsPath))))

            let consumerArtifactDir = Path.Combine(
                unannotatedRun.RunDir,
                MigrationPipeline.SanitizeAppId(consumerApp.AppId)
            )
            let artifactFiles = Directory
                .GetFiles(consumerArtifactDir, "translate-*.json", SearchOption.TopDirectoryOnly)
                .ToList()
            Assert.NotEmpty(artifactFiles)
            let triageArtifacts = artifactFiles
                .Select(
                    (p string) -> JsonSerializer.Deserialize[TriageArtifact](
                        File.ReadAllText(p),
                        TriageSerialization.Options
                    )
                )
                .Where(
                    (a TriageArtifact) -> a
                        .Diagnostic
                        ?.Id == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            let contractArtifact = Assert.Single(triageArtifacts)
            Assert.Equal("translate", contractArtifact.Stage)
            let diag = contractArtifact.Diagnostic!!
            let loc = contractArtifact.SourceLocation
            Assert.Equal("error", diag.Severity)
            Assert.NotNull(loc.CsFile)
            Assert.EndsWith("Consumer.cs", loc.CsFile, StringComparison.OrdinalIgnoreCase)
            Assert.True(loc.CsLine > 0)
            let diagMessage = diag.Message
            Assert.Contains("Value.Read", diagMessage, StringComparison.Ordinal)
            Assert.Contains("'Library.Base.Read' in 'Library'", diagMessage, StringComparison.Ordinal)
            Assert.Contains("'Library.I.Read' in 'Library'", diagMessage, StringComparison.Ordinal)

            // 2. ADR-0154 remedy witness: derive [return: MaybeNull] from the diagnostic message,
            // apply it to the owning producer declarations, and prove migrate + gsc + ILVerify + runtime parity.
            const expectedRemedy = "[return: MaybeNull]"
            let remedyIndex = diagMessage.IndexOf(expectedRemedy, StringComparison.Ordinal)
            Assert.True(remedyIndex >= 0, "Diagnostic message must name the [return: MaybeNull] remedy.")
            let derivedRemedy = diagMessage.Substring(remedyIndex, expectedRemedy.Length)
            let annotated = BuildFixture("annotated", derivedRemedy)
            let annotatedOut = Path.Combine(root, "out-annotated")
            let annotatedRun = await RunDriver(annotated.CorpusRoot, annotatedOut, "translate")
            Assert.Equal(0, annotatedRun.ExitCode)
            Assert.True(annotatedRun.RunResult.Succeeded)
            Assert.NotEmpty(annotatedRun.RunResult.Apps)
            Assert.All(annotatedRun.RunResult.Apps, (a AppResult) -> Assert.True(a.Succeeded))

            let annotatedProducerGs = Directory
                .GetFiles(annotatedRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            let annotatedConsumerGs = Directory
                .GetFiles(annotatedRun.RunDir, "Consumer.gs", SearchOption.AllDirectories)
                .Single()
            let gscOutDir = Path.Combine(root, "gsc-out")
            Directory.CreateDirectory(gscOutDir)
            let emittedLibDll = Path.Combine(gscOutDir, "Library.dll")
            let emittedConsumerDll = Path.Combine(gscOutDir, "Consumer.dll")
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + emittedLibDll,
                    annotatedProducerGs
                },
                File.ReadAllText(annotatedProducerGs)
            )
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Consumer",
                    "/reference:" + emittedLibDll,
                    "/out:" + emittedConsumerDll,
                    annotatedConsumerGs
                },
                File.ReadAllText(annotatedConsumerGs)
            )
            let verified = IlVerifyRunner().Verify(emittedConsumerDll)
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            Assert.Equal(
                expectedStdout,
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{emittedConsumerDll},
                    File.ReadAllText(annotatedConsumerGs)
                )
            )

            // 3. Review-revision driver witness: assignment-valued nil return fails translate
            // (compile=skipped) with CS2GS-CROSS-PROJECT-RETURN-CONTRACT, while non-null explicit
            // conversion from null operand, guarded-left coalesce, and non-null assignment pass
            // translate + gsc + strict ILVerify + native runtime byte parity.
            let BuildCustomConsumerFixture = (name string, consumerSource string) -> {
                let corpusRoot = Path.Combine(root, name)
                let libDir = Path.Combine(corpusRoot, "src", "Library")
                let consumerDir = Path.Combine(corpusRoot, "src", "Consumer")
                Directory.CreateDirectory(libDir)
                Directory.CreateDirectory(consumerDir)
                File.WriteAllText(Path.Combine(corpusRoot, "Directory.Build.props"), "<Project></Project>")
                File.Copy(Path.Combine(unannotated.LibDir, "Library.csproj"), Path.Combine(libDir, "Library.csproj"))
                File.Copy(Path.Combine(unannotated.LibDir, "Library.cs"), Path.Combine(libDir, "Library.cs"))
                let consumerCsproj = Path.Combine(consumerDir, "Consumer.csproj")
                File.Copy(unannotated.ConsumerCsproj, consumerCsproj)
                File.WriteAllText(Path.Combine(consumerDir, "Consumer.cs"), consumerSource)
                let buildInfo = ProcessStartInfo("dotnet"){
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                }
                buildInfo.ArgumentList.Add("build")
                buildInfo.ArgumentList.Add(consumerCsproj)
                buildInfo.ArgumentList.Add("--nologo")
                buildInfo.ArgumentList.Add("--verbosity:quiet")
                using let buildProc = Process.Start(buildInfo) ??
                    throw InvalidOperationException("Could not start dotnet build.")
                let buildOut = buildProc.StandardOutput.ReadToEnd() + buildProc.StandardError.ReadToEnd()
                buildProc.WaitForExit()
                Assert.True(buildProc.ExitCode == 0, "Fixture C# build failed:\n" + buildOut)
                return (CorpusRoot: corpusRoot, ConsumerDir: consumerDir)
            }

            let assignNil = BuildCustomConsumerFixture("assign-nil", `
#nullable disable
using System.Threading.Tasks;
using Library;
class Value : Base, I
{
    Task<int> _current;
    public override Task<int> Read() => _current = null;
}
class P { static void Main() { _ = new Value(); } }
`)
            let assignNilOut = Path.Combine(root, "out-assign-nil")
            let assignNilRun = await RunDriver(assignNil.CorpusRoot, assignNilOut, "compile")
            Assert.NotEqual(0, assignNilRun.ExitCode)
            let assignNilConsumer = Assert.Single(
                assignNilRun.RunResult.Apps,
                (a AppResult) -> a.AppId.EndsWith("/Consumer", StringComparison.Ordinal)
            )
            Assert.False(assignNilConsumer.Succeeded)
            Assert.Equal(
                []string{"translate=failed", "compile=skipped"},
                assignNilConsumer.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
            )
            let assignNilArtifacts = Directory
                .GetFiles(
                    Path.Combine(assignNilRun.RunDir, MigrationPipeline.SanitizeAppId(assignNilConsumer.AppId)),
                    "translate-*.json",
                    SearchOption.TopDirectoryOnly
                )
                .Select(
                    (p string) -> JsonSerializer.Deserialize[TriageArtifact](
                        File.ReadAllText(p),
                        TriageSerialization.Options
                    )
                )
                .Where(
                    (a TriageArtifact) -> a
                        .Diagnostic
                        ?.Id == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            let assignNilDiag = Assert.Single(assignNilArtifacts)
            Assert.Contains("Value.Read", assignNilDiag.Diagnostic!!.Message, StringComparison.Ordinal)

            let repeatedHelper = BuildCustomConsumerFixture("repeated-helper", `
#nullable disable
using System.Threading.Tasks;
using Library;
class Value : Base, I
{
    static Task<int> Empty() => null;
    public override Task<int> Read() => Empty() ?? Empty();
}
class P { static void Main() { _ = new Value(); } }
`)
            let repeatedHelperOut = Path.Combine(root, "out-repeated-helper")
            let repeatedHelperRun = await RunDriver(repeatedHelper.CorpusRoot, repeatedHelperOut, "compile")
            Assert.NotEqual(0, repeatedHelperRun.ExitCode)
            let repeatedHelperConsumer = Assert.Single(
                repeatedHelperRun.RunResult.Apps,
                (a AppResult) -> a.AppId.EndsWith("/Consumer", StringComparison.Ordinal)
            )
            Assert.False(repeatedHelperConsumer.Succeeded)
            Assert.Equal(
                []string{"translate=failed", "compile=skipped"},
                repeatedHelperConsumer.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
            )
            let repeatedHelperArtifacts = Directory
                .GetFiles(
                    Path.Combine(
                        repeatedHelperRun.RunDir,
                        MigrationPipeline.SanitizeAppId(repeatedHelperConsumer.AppId)
                    ),
                    "translate-*.json",
                    SearchOption.TopDirectoryOnly
                )
                .Select(
                    (p string) -> JsonSerializer.Deserialize[TriageArtifact](
                        File.ReadAllText(p),
                        TriageSerialization.Options
                    )
                )
                .Where(
                    (a TriageArtifact) -> a
                        .Diagnostic
                        ?.Id == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            let repeatedHelperDiag = Assert.Single(repeatedHelperArtifacts)
            Assert.Contains("Value.Read", repeatedHelperDiag.Diagnostic!!.Message, StringComparison.Ordinal)

            let coalesceUdc = BuildCustomConsumerFixture("coalesce-udc", `
#nullable enable
using System.Threading.Tasks;
using Library;
public sealed class Box
{
    public static implicit operator Task<int>?(Box value) => null;
}
class Value : Base, I
{
    public override Task<int> Read() => new Box() ?? Task.FromResult(1);
}
class P { static void Main() { _ = new Value(); } }
`)
            let coalesceUdcOut = Path.Combine(root, "out-coalesce-udc")
            let coalesceUdcRun = await RunDriver(coalesceUdc.CorpusRoot, coalesceUdcOut, "compile")
            Assert.NotEqual(0, coalesceUdcRun.ExitCode)
            let coalesceUdcConsumer = Assert.Single(
                coalesceUdcRun.RunResult.Apps,
                (a AppResult) -> a.AppId.EndsWith("/Consumer", StringComparison.Ordinal)
            )
            Assert.False(coalesceUdcConsumer.Succeeded)
            Assert.Equal(
                []string{"translate=failed", "compile=skipped"},
                coalesceUdcConsumer.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
            )
            let coalesceUdcArtifacts = Directory
                .GetFiles(
                    Path.Combine(coalesceUdcRun.RunDir, MigrationPipeline.SanitizeAppId(coalesceUdcConsumer.AppId)),
                    "translate-*.json",
                    SearchOption.TopDirectoryOnly
                )
                .Select(
                    (p string) -> JsonSerializer.Deserialize[TriageArtifact](
                        File.ReadAllText(p),
                        TriageSerialization.Options
                    )
                )
                .Where(
                    (a TriageArtifact) -> a
                        .Diagnostic
                        ?.Id == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
            let coalesceUdcDiag = Assert.Single(coalesceUdcArtifacts)
            Assert.Contains("Value.Read", coalesceUdcDiag.Diagnostic!!.Message, StringComparison.Ordinal)

            let postconditionClean = BuildCustomConsumerFixture("postcondition-clean", `
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public static class Helpers
{
    [return: NotNullIfNotNull(nameof(t))]
    public static Task<int>? Identity(Task<int>? t) => t;
    [return: NotNullIfNotNull(nameof(t))]
    public static Task<int> Create(Task<int>? t) => Task.FromResult(5);
}
public sealed class PostconditionValue : Base, I
{
    public override Task<int> Read() => Helpers.Identity(Task.FromResult(4));
}
public sealed class RedundantPostconditionValue : Base, I
{
    public override Task<int> Read() => Helpers.Create(null);
}
class P
{
    static void Main()
    {
        I iface = new PostconditionValue();
        Base parent = new PostconditionValue();
        I redundant = new RedundantPostconditionValue();
        Console.WriteLine(iface.Read().Result);
        Console.WriteLine(parent.Read().Result);
        Console.WriteLine(redundant.Read().Result);
    }
}
`)
            let postconditionNativeStdout = LiteralConstructionRuntimeParity.RunDotnet(
                []string{Path.Combine(postconditionClean.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")}
            )
            Assert.Equal(
                Encoding.UTF8.GetBytes(string.Join(Environment.NewLine, []string{"4", "4", "5"}) + Environment.NewLine),
                postconditionNativeStdout
            )
            let postconditionOut = Path.Combine(root, "out-postcondition-clean")
            let postconditionRun = await RunDriver(postconditionClean.CorpusRoot, postconditionOut, "translate")
            Assert.Equal(0, postconditionRun.ExitCode)
            Assert.True(postconditionRun.RunResult.Succeeded)
            Assert.NotEmpty(postconditionRun.RunResult.Apps)
            Assert.All(postconditionRun.RunResult.Apps, (a AppResult) -> Assert.True(a.Succeeded))
            let postconditionLibGs = Directory
                .GetFiles(postconditionRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            let postconditionConsumerGs = Directory
                .GetFiles(postconditionRun.RunDir, "Consumer.gs", SearchOption.AllDirectories)
                .Single()
            let postconditionGscDir = Path.Combine(root, "gsc-postcondition")
            Directory.CreateDirectory(postconditionGscDir)
            let postconditionLibDll = Path.Combine(postconditionGscDir, "Library.dll")
            let postconditionConsumerDll = Path.Combine(postconditionGscDir, "Consumer.dll")
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + postconditionLibDll,
                    postconditionLibGs
                },
                File.ReadAllText(postconditionLibGs)
            )
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Consumer",
                    "/reference:" + postconditionLibDll,
                    "/out:" + postconditionConsumerDll,
                    postconditionConsumerGs
                },
                File.ReadAllText(postconditionConsumerGs)
            )
            let postconditionVerified = IlVerifyRunner().Verify(postconditionConsumerDll)
            Assert.True(postconditionVerified.Status == IlVerifyStatus.Passed, postconditionVerified.Output)
            Assert.Empty(postconditionVerified.Errors)
            Assert.Equal(
                postconditionNativeStdout,
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{postconditionConsumerDll},
                    File.ReadAllText(postconditionConsumerGs)
                )
            )

            // 4. Real-driver checks for inherited implementation, synchronous awaiter projected
            // null result, and parameter default null forwarding (all translate=failed, compile=skipped)
            // plus their non-null clean runtime-parity counterparts against unchanged producer.
            let BuildWithCustomLibAndConsumer = (
                name string,
                libSource string,
                consumerSource string,
                extraName string? = nil,
                extraSource string? = nil
            ) -> {
                let corpusRoot = Path.Combine(root, name)
                let libDir = Path.Combine(corpusRoot, "src", "Library")
                let consumerDir = Path.Combine(corpusRoot, "src", "Consumer")
                Directory.CreateDirectory(libDir)
                Directory.CreateDirectory(consumerDir)
                File.WriteAllText(Path.Combine(corpusRoot, "Directory.Build.props"), "<Project></Project>")
                File.Copy(Path.Combine(unannotated.LibDir, "Library.csproj"), Path.Combine(libDir, "Library.csproj"))
                File.WriteAllText(Path.Combine(libDir, "Library.cs"), libSource)
                let consumerCsproj = Path.Combine(consumerDir, "Consumer.csproj")
                File.Copy(unannotated.ConsumerCsproj, consumerCsproj)
                File.WriteAllText(Path.Combine(consumerDir, "Consumer.cs"), consumerSource)
                if extraName != nil && extraSource != nil {
                    File.WriteAllText(Path.Combine(consumerDir, extraName), extraSource)
                }
                let buildInfo = ProcessStartInfo("dotnet"){
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                }
                buildInfo.ArgumentList.Add("build")
                buildInfo.ArgumentList.Add(consumerCsproj)
                buildInfo.ArgumentList.Add("--nologo")
                buildInfo.ArgumentList.Add("--verbosity:quiet")
                using let buildProc = Process.Start(buildInfo) ??
                    throw InvalidOperationException("Could not start dotnet build.")
                let buildOut = buildProc.StandardOutput.ReadToEnd() + buildProc.StandardError.ReadToEnd()
                buildProc.WaitForExit()
                Assert.True(buildProc.ExitCode == 0, "Fixture C# build failed:\n" + buildOut)
                return (CorpusRoot: corpusRoot, ConsumerDir: consumerDir)
            }
            let AssertDriverFailsAtTranslateBatch = async (
                fixtureName string,
                libSource string,
                consumerSource string,
                expectedMembers []string,
                extraName string? = nil,
                extraSource string? = nil,
                otherDiagnosticId string? = nil
            ) -> {
                let fixture = BuildWithCustomLibAndConsumer(
                    fixtureName,
                    libSource,
                    consumerSource,
                    extraName,
                    extraSource
                )
                let outDir = Path.Combine(root, "out-" + fixtureName)
                let run = await RunDriver(fixture.CorpusRoot, outDir, "compile")
                Assert.NotEqual(0, run.ExitCode)
                let app = Assert.Single(
                    run.RunResult.Apps,
                    (a AppResult) -> a.AppId.EndsWith("/Consumer", StringComparison.Ordinal)
                )
                Assert.False(app.Succeeded)
                Assert.Equal(
                    []string{"translate=failed", "compile=skipped"},
                    app.Stages.Select((s StageResult) -> s.Stage + "=" + s.Status).ToArray()
                )
                let artifacts = Directory
                    .GetFiles(
                        Path.Combine(run.RunDir, MigrationPipeline.SanitizeAppId(app.AppId)),
                        "translate-*.json",
                        SearchOption.TopDirectoryOnly
                    )
                    .Select(
                        (p string) -> JsonSerializer.Deserialize[TriageArtifact](
                            File.ReadAllText(p),
                            TriageSerialization.Options
                        )
                    )
                    .ToList()
                if otherDiagnosticId != nil {
                    Assert.Contains(artifacts, (a TriageArtifact) -> a.Diagnostic?.Id == otherDiagnosticId)
                }
                let diags = artifacts
                    .Where(
                        (a TriageArtifact) -> a
                            .Diagnostic
                            ?.Id == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                    )
                    .ToList()
                Assert.True(
                    expectedMembers.Length == diags.Count,
                    string.Join(Environment.NewLine, diags.Select((d TriageArtifact) -> d.Diagnostic!!.Message))
                )
                for expectedMember in expectedMembers {
                    Assert.Contains(
                        diags,
                        (d TriageArtifact) -> d.Diagnostic!!.Message.Contains(expectedMember, StringComparison.Ordinal)
                    )
                }
            }

            let extendedLib = `
#nullable disable
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
namespace Library
{
    public interface I { Task<int> Read(); }
    public interface IWithArg { Task<int> Read(Task<int> task); }
    public interface IProp { Task<int> Current { get; } }
    public interface INullableProp { [MaybeNull] Task<int> Current { get; } }
    public static class Holder
    {
        public static int? Value => null;
        public static int? Field = null;
        public static int? Get() => null;
        public static int NonNull => 1;
    }
}
`
            await AssertDriverFailsAtTranslateBatch("extended-negatives", extendedLib, `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
class InheritedNullParent { public Task<int> Read() => null; }
class InheritedNullValue : InheritedNullParent, I { } // [------]
class SyncAwaiterNullValue : I
{
    static async Task<Task<int>> Missing() { await Task.Yield(); return null; }
    public Task<int> Read() => Missing().GetAwaiter().GetResult(); // [-----+]
}
class ParamDefaultNullValue : IWithArg
{
    public Task<int> Read(Task<int> task = null) => task; // [----+-]
}
class ReimplBase : I { public Task<int> Read() => Task.FromResult(1); }
class ReimplMid : ReimplBase { public new Task<int> Read() => null; }
class ReimplChangedBindingNullValue : ReimplMid, I { } // [----++]
class ExplicitBase : I
{
    Task<int> I.Read() => Task.FromResult(1);
}
class ExplicitMid : ExplicitBase
{
    public Task<int> Read() => null;
}
class ExplicitBaseReimplNullValue : ExplicitMid, I { } // [---+--]
class BoxedNullableValuePropNullValue : I
{
    public Task<int> Read() => (Task<int>)(object)Holder.Value; // [---+-+]
}
class BoxedSyncAwaiterNullableValueNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() => (Task<int>)(object)Missing().GetAwaiter().GetResult(); // [---++-]
}
class BoxedSyncAwaiterConfigureAwaitNullableValueNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() => (Task<int>)(object)Missing().ConfigureAwait(false).GetAwaiter().GetResult(); // [---+++]
}
class SizedArrayDefaultNullValue : I
{
    public Task<int> Read() // [--+---]
    {
        var tasks = new Task<int>[1];
        return tasks[0];
    }
}
class ConditionalArrayNullValue : I
{
    static bool Flag;
    public Task<int> Read() => (Flag ? new Task<int>[] { null } : new Task<int>[] { Task.FromResult(1) })[0]; // [--+--+]
}
class DefaultNullReadonlyFieldValue : I
{
    readonly Task<int> _current;
    public Task<int> Read() => _current; // [--+-+-]
}
class ExternalObjectInitializerNullValue : IProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1); // [--+-++]
}
class HasValueTupleWriteNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() // [--++--]
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            (v, _) = ((int?)null, 0);
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
class HasValueRefAliasNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() // [--++-+]
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            ref var r = ref v;
            r = null;
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
class HasValueCallableBoundaryNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read() // [--+++-]
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            Task<int> F() => (Task<int>)(object)v;
            v = null;
            return F();
        }
        return Task.FromResult(1);
    }
}
class HasValueConditionWriteNullValue : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    static bool Reset(ref int? x) { x = null; return true; }
    public Task<int> Read() // [--++++]
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue && Reset(ref v))
        {
            return (Task<int>)(object)v;
        }
        return Task.FromResult(1);
    }
}
class CtorCoalesceNullFieldValue : I
{
    readonly Task<int> _current;
    public CtorCoalesceNullFieldValue() { _current ??= null; }
    public Task<int> Read() => _current; // [-+----]
}
class SizedArrayClearAfterInitValue : I
{
    public Task<int> Read() // [-+---+]
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        Array.Clear(tasks, 0, 1);
        return tasks[0];
    }
}
class SizedArrayHelperMutateAfterInitValue : I
{
    static void Wipe(Task<int>[] items) { items[0] = null; }
    public Task<int> Read() // [-+--+-]
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        Wipe(tasks);
        return tasks[0];
    }
}
class TupleDeconstructLocalNullValue : I
{
    public Task<int> Read() // [-+--++]
    {
        int? v = 1;
        (v, _) = ((int?)null, 0);
        return (Task<int>)(object)v;
    }
}
record struct RecordStructDefaultNullValue(Task<int> Current) : IProp; // [-+-+--]
class CtorGotoBypassFieldValue : I
{
    readonly Task<int> _current;
    public CtorGotoBypassFieldValue(bool flag)
    {
        if (flag) goto done;
        _current = Task.FromResult(1);
    done:
        return;
    }
    public Task<int> Read() => _current; // [-+-+-+]
}
class MethodReturnedSizedArrayNullValue : I
{
    static Task<int>[] Make() => new Task<int>[1];
    public Task<int> Read() => Make()[0]; // [-+-++-]
}
static class ArrayHolder { public static Task<int>[] Tasks = new Task<int>[] { Task.FromResult(1) }; }
class ExternalArrayElementWriteNullValue : I
{
    public Task<int> Read() => ArrayHolder.Tasks[0]; // [-+-+++]
}
class ParenthesizedHelperNullValue : I
{
    static Task<int> Empty() => null;
    public Task<int> Read() => ((Empty())); // [-++---]
}
class InitializerArrayClearedValue : I
{
    public Task<int> Read() // [-++--+]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array.Clear(tasks, 0, 1);
        return tasks[0];
    }
}
class CapturedArrayReallocatedValue : I
{
    public Task<int> Read() // [-++-+-]
    {
        Task<int>[] tasks = null;
        System.Action clear = () => { var alias = tasks; System.Array.Clear(alias, 0, 1); };
        tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(1);
        clear();
        return tasks[0];
    }
}
class ImplicitBackingFieldDefaultValue : IProp
{
    public Task<int> Current { get => field; set => field = value; } // [-++-++]
}
class ArrayBaseAliasClearedValue : I
{
    public Task<int> Read() // [-+++--]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias = tasks;
        System.Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
class ObjectArrayAliasClearedValue : I
{
    public Task<int> Read() // [-+++-+]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        object alias = tasks;
        System.Array.Clear((System.Array)alias, 0, 1);
        return tasks[0];
    }
}
class InterfaceArrayAliasClearedValue : I
{
    public Task<int> Read() // [-++++-]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.ICloneable alias = tasks;
        System.Array.Clear((System.Array)alias, 0, 1);
        return tasks[0];
    }
}
class TupleLeafNullValue : I
{
    public Task<int> Read() // [-+++++]
    {
        (Task<int>, int) pair = (null, 0);
        return pair.Item1;
    }
}
class RefWriteNullableValueDriverValue : I
{
    static void Reset(ref int? x) { x = null; }
    public Task<int> Read() // [+-----]
    {
        int? v = 1;
        Reset(ref v);
        return (Task<int>)(object)v;
    }
}
class ConditionalArrayClearEscapeDriverValue : I
{
    static bool Flag;
    public Task<int> Read() // [+----+]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        var other = new Task<int>[] { Task.FromResult(2) };
        System.Array.Clear(Flag ? tasks : other, 0, 1);
        return tasks[0];
    }
}
class AssignedArrayAliasClearDriverValue : I
{
    public Task<int> Read() // [+---+-]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array alias;
        alias = tasks;
        System.Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
struct RequiredStructFieldDefaultDriverValue : I
{
    public required Task<int> Current;
    public Task<int> Read() => Current; // [+---++]
}
class NoOpSetterBackingFieldDriverValue : IProp
{
    public NoOpSetterBackingFieldDriverValue() { Current = Task.FromResult(1); }
    public Task<int> Current { get => field; set { } } // [+--+--]
}
struct InitializedStructDefaultDriverValue : IProp
{
    public Task<int> Current { get; set; } = Task.FromResult(1); // [+--+-+]
    public InitializedStructDefaultDriverValue() { }
}
static class DriverRefExtensions { public static void Reset(this ref int? value) => value = null; }
class ReducedExtensionRefWriteDriverValue : I
{
    public Task<int> Read() // [+--++-]
    {
        int? value = 1;
        value.Reset();
        return (Task<int>)(object)value;
    }
}
class DefaultArraySpreadDriverValue : I
{
    public Task<int> Read() // [+--+++]
    {
        Task<int>[] tasks = [.. new Task<int>[1]];
        return tasks[0];
    }
}
class HelperReturnedArrayClearedDriverValue : I
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(1) };
    Task<int>[] Items() => _items;
    public Task<int> Read() // [+-+---]
    {
        Array.Clear(Items(), 0, 1);
        return _items[0];
    }
}
class TupleDeconstructArrayAliasClearDriverValue : I
{
    public Task<int> Read() // [+-+--+]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Array alias;
        int unused;
        (alias, unused) = (tasks, 0);
        Array.Clear(alias, 0, 1);
        return tasks[0];
    }
}
class CtorReadBeforeInitDriverValue : I
{
    readonly Task<int> _current;
    public CtorReadBeforeInitDriverValue()
    {
        Console.WriteLine(object.ReferenceEquals(Read(), null));
        _current = Task.FromResult(1);
    }
    public Task<int> Read() => _current; // [+-+-+-]
}
class CustomSpanProvider { public Task<int>[] AsSpan() => new Task<int>[1]; }
class CustomAsSpanSpreadDriverValue : I
{
    public Task<int> Read() // [+-++--]
    {
        Task<int>[] tasks = [.. new CustomSpanProvider().AsSpan()];
        return tasks[0];
    }
}
class CtorContentDefaultSlotDriverValue : I
{
    public Task<int> Read() // [+-++-+]
    {
        Task<int>[] tasks = [.. new System.Collections.Generic.List<Task<int>>(new Task<int>[1]) { Task.FromResult(1) }];
        return tasks[0];
    }
}
class ReturnedFormalClearedDriverValue : I
{
    readonly Task<int>[] _items = { Task.FromResult(1) };
    static Task<int>[] Pass(Task<int>[] xs) => xs;
    public Task<int> Read() // [+-+++-]
    {
        Array.Clear(Pass(_items), 0, 1);
        return _items[0];
    }
}
class ErasedInitializeThenClearDriverValue : I
{
    public Task<int> Read() // [+-++++]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Array erased = tasks;
        erased.Initialize();
        Array.Clear(erased, 0, 1);
        return tasks[0];
    }
}
class NoOpThenClearingCallbackDriverValue : I
{
    static void Touch(Task<int>[] xs, Action<Task<int>[]> f) => f(xs);
    public Task<int> Read() // [++----]
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        Touch(tasks, xs => { });
        Touch(tasks, xs => Array.Clear(xs, 0, 1));
        return tasks[0];
    }
}
class P
{
    static void Main()
    {
        _ = new ExternalObjectInitializerNullValue { Current = null };
        ArrayHolder.Tasks[0] = null;
        _ = ((I)default(RequiredStructFieldDefaultDriverValue)).Read();
        _ = default(InitializedStructDefaultDriverValue);
        _ = new PositionalRecordNullValue(null);
    }
}
`, []string{
                    "InheritedNullParent.Read",
                    "SyncAwaiterNullValue.Read",
                    "ParamDefaultNullValue.Read",
                    "ReimplMid.Read",
                    "ExplicitMid.Read",
                    "PositionalRecordNullValue.Current",
                    "BoxedNullableValuePropNullValue.Read",
                    "BoxedSyncAwaiterNullableValueNullValue.Read",
                    "BoxedSyncAwaiterConfigureAwaitNullableValueNullValue.Read",
                    "SizedArrayDefaultNullValue.Read",
                    "ConditionalArrayNullValue.Read",
                    "DefaultNullReadonlyFieldValue.Read",
                    "ExternalObjectInitializerNullValue.Current",
                    "HasValueTupleWriteNullValue.Read",
                    "HasValueRefAliasNullValue.Read",
                    "HasValueCallableBoundaryNullValue.Read",
                    "HasValueConditionWriteNullValue.Read",
                    "CtorCoalesceNullFieldValue.Read",
                    "SizedArrayClearAfterInitValue.Read",
                    "SizedArrayHelperMutateAfterInitValue.Read",
                    "TupleDeconstructLocalNullValue.Read",
                    "RecordStructDefaultNullValue.Current",
                    "CtorGotoBypassFieldValue.Read",
                    "MethodReturnedSizedArrayNullValue.Read",
                    "ExternalArrayElementWriteNullValue.Read",
                    "ParenthesizedHelperNullValue.Read",
                    "InitializerArrayClearedValue.Read",
                    "CapturedArrayReallocatedValue.Read",
                    "ImplicitBackingFieldDefaultValue.Current",
                    "ArrayBaseAliasClearedValue.Read",
                    "ObjectArrayAliasClearedValue.Read",
                    "InterfaceArrayAliasClearedValue.Read",
                    "TupleLeafNullValue.Read",
                    "RefWriteNullableValueDriverValue.Read",
                    "ConditionalArrayClearEscapeDriverValue.Read",
                    "AssignedArrayAliasClearDriverValue.Read",
                    "RequiredStructFieldDefaultDriverValue.Read",
                    "NoOpSetterBackingFieldDriverValue.Current",
                    "InitializedStructDefaultDriverValue.Current",
                    "ReducedExtensionRefWriteDriverValue.Read",
                    "DefaultArraySpreadDriverValue.Read",
                    "HelperReturnedArrayClearedDriverValue.Read",
                    "TupleDeconstructArrayAliasClearDriverValue.Read",
                    "CtorReadBeforeInitDriverValue.Read",
                    "CustomAsSpanSpreadDriverValue.Read",
                    "CtorContentDefaultSlotDriverValue.Read",
                    "ReturnedFormalClearedDriverValue.Read",
                    "ErasedInitializeThenClearDriverValue.Read",
                    "NoOpThenClearingCallbackDriverValue.Read"
                }, "NullableEnabled.cs", `
#nullable enable
using System.Threading.Tasks;
using Library;
record PositionalRecordNullValue(Task<int>? Current) : IProp;
`)

            // 2-file partial consumer through real cs2gs migrate driver (Consumer.cs has no base list; Z.cs adds : Parent, I; plus partial field initialized in Z.cs).
            await AssertDriverFailsAtTranslateBatch("partial-merged-inherited-null", extendedLib, `
#nullable disable
using System.Threading.Tasks;
using Library;
partial class Value { }
partial class PartialFieldValue : I
{
    public Task<int> Read() => tasks[0]; // [+-+-++]
}
class P { static void Main() { _ = new Value(); _ = new PartialFieldValue(); } }
`, []string{"Parent.Read", "PartialFieldValue.Read"}, "Z.cs", `
#nullable disable
using System.Threading.Tasks;
using Library;
class Parent { public Task<int> Read() => null; }
partial class Value : Parent, I { }
partial class PartialFieldValue
{
    Task<int>[] tasks = new Task<int>[1];
}
`)

            // Round 13 negatives: the native program observes each null, and the operator counters show
            // the lifted operator never runs and each increment runs once. Each `Read` body has a
            // different shape, because triage fingerprints merge snippets that differ only in names.
            await AssertDriverFailsAtTranslateBatch("round13-negatives", extendedLib, `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public struct LiftS
{
    public static int Calls;
    public static LiftS operator +(LiftS a, LiftS b) { Calls++; return new LiftS(); }
}
class LiftedOperatorDriverValue : I
{
    public Task<int> Read() => (Task<int>)(object)((LiftS?)null + (LiftS?)null);
}
public sealed class StepDriverTask : Task<int>
{
    public static int Calls;
    public StepDriverTask() : base(() => 1) { }
    public static StepDriverTask operator ++(StepDriverTask t) { Calls++; return null; }
}
class RefAliasIncrementDriverValue : I
{
    StepDriverTask _current = new StepDriverTask();
    public void Bump() { ref StepDriverTask r = ref _current; r++; }
    public Task<int> Read() => _current;
}
class ArrayAliasIncrementDriverValue : I
{
    readonly StepDriverTask[] _items = { new StepDriverTask() };
    public void Bump() { var alias = _items; alias[0]++; }
    public Task<int> Read() => _items[0];
}
public sealed class ForwardToken { public static Task<int> operator +(ForwardToken a, Task<int> t) => t; }
class OperatorForwardDriverValue : I
{
    static Task<int> Pass(Task<int> t) => new ForwardToken() + t;
    public Task<int> Read() => Pass((new Task<int>[1])[0]);
}
public static class DriverHooks
{
    public static Action<int> Hook = _ => { };
    public static void Install() { Hook = _ => Console.WriteLine(new StoredDelegateDriverValue().Read() == null); }
}
class StoredDelegateDriverValue : I
{
    static readonly Task<int> StoredHookTask;
    static StoredDelegateDriverValue() { Array.ForEach(new[] { 0 }, DriverHooks.Hook); StoredHookTask = Task.FromResult(1); }
    public Task<int> Read() { return StoredHookTask; }
}
public class QuietDriverBase { }
public sealed class LoudDriverDerived : QuietDriverBase
{
    public override string ToString() { Console.WriteLine(new ExactCreationOverrideDriverValue().Read() == null); return "loud"; }
}
class ExactCreationOverrideDriverValue : I
{
    static readonly Task<int> ExactCreationTask;
    static ExactCreationOverrideDriverValue() { Console.WriteLine(new LoudDriverDerived()); ExactCreationTask = Task.FromResult(1); }
    public Task<int> Read() => (ExactCreationTask);
}
class NullTestOperandSetterDriverValue : I
{
    static readonly Task<int> NullTestTask;
    static Task<int> Other { get => null; set { Console.WriteLine(new NullTestOperandSetterDriverValue().Read() == null); } }
    static bool Test() => NullTestTask == (Other = null);
    static NullTestOperandSetterDriverValue() { Console.WriteLine(Test()); NullTestTask = Task.FromResult(1); }
    public Task<int> Read() => (Task<int>)NullTestTask;
}
class ObjectFieldHookDriverValue : I
{
    static readonly object hook = (Action<int>)(_ => Console.WriteLine(new ObjectFieldHookDriverValue().Read() == null));
    static readonly Task<int> ObjectHookTask;
    static ObjectFieldHookDriverValue() { Array.ForEach(new[] { 0 }, (Action<int>)hook); ObjectHookTask = Task.FromResult(1); }
    public Task<int> Read() { var hooked = ObjectHookTask; return hooked; }
}
class ObjectContainerHookDriverValue : I
{
    static readonly Task<int> ContainerHookTask;
    static ObjectContainerHookDriverValue()
    {
        var hooks = new System.Collections.Generic.List<object>();
        hooks.Add((Action<int>)(_ => Console.WriteLine(new ObjectContainerHookDriverValue().Read() == null)));
        Array.ForEach(new[] { 0 }, (Action<int>)hooks[0]);
        ContainerHookTask = Task.FromResult(1);
    }
    public Task<int> Read() { Task<int> held = ContainerHookTask; return held; }
}
class PatternVarExpressionDriverValue : I
{
    public Task<int> Read() => (new Task<int>[1])[0] is var t ? t : Task.FromResult(1);
}
class PatternVarBlockDriverValue : I
{
    public Task<int> Read()
    {
        var array = new Task<int>[1];
        if (array[0] is var t) return t;
        return Task.FromResult(1);
    }
}
class ForEachNestedDefaultDriverValue : I
{
    public Task<int> Read() { foreach (var a in new[] { new Task<int>[1] }) return a[0]; return Task.FromResult(1); }
}
class ReadOnlySpanIndexDriverValue : I
{
    public Task<int> Read() => new ReadOnlySpan<Task<int>>(new Task<int>[1])[0];
}
class ForEachAliasClearDriverValue : I
{
    public Task<int> Read() { var items = new[] { Task.FromResult(1) }; foreach (var alias in new[] { items }) Array.Clear(alias, 0, 1); return items[0]; }
}
class PatternDefaultArrayDriverValue : I
{
    public Task<int> Read() => new Task<int>[1] is var xs ? xs[0] : Task.FromResult(1);
}
class DeconstructedDefaultArrayDriverValue : I
{
    public Task<int> Read() { var (xs, _) = (new Task<int>[1], 0); return xs[0]; }
}
class ConditionalAccessClearDriverValue : I
{
    readonly Task<int>[] _held = { Task.FromResult(1) };
    Task<int>[] Held() => _held;
    public Task<int> Read() { Array.Clear(this?.Held(), 0, 1); return _held[0]; }
}
class WidenedPatternArrayDriverValue : I
{
    static Task<int> FirstOf(object o) => o is Task<int>[] arr ? arr[0] : Task.FromResult(0);
    public Task<int> Read() => FirstOf(new Task<int>[1]);
}
class SpanLocalClearedDriverValue : I
{
    public Task<int> Read() { var filled = new[] { Task.FromResult(1) }; Span<Task<int>> view = filled.AsSpan(); view.Clear(); return view[0]; }
}
public static class DriverArrayExt
{
    public static void Mutate(this Task<int>[] a) => a[0] = null;
}
class ConditionalMutateDriverValue : I
{
    public Task<int> Read() { var items = new[] { Task.FromResult(1) }; items?.Mutate(); return items[0]; }
}
class SpanDeconstructWriteDriverValue : I
{
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; var s = arr.AsSpan(); (s[0], _) = (null, 0); return arr[0]; }
}
class WideFrameworkOriginDriverValue : I
{
    static Task<int> Pick(System.Collections.Generic.List<object> items) { object o = items[0]; return o is Task<int>[] arr ? arr[0] : Task.FromResult(0); }
    public Task<int> Read() => Pick(new System.Collections.Generic.List<object> { new Task<int>[1] });
}
class ViewLaterAssignmentDriverValue : I
{
    public Task<int> Read() { var items = new[] { Task.FromResult(1) }; Span<Task<int>> view = default; view = items; view.Clear(); return items[0]; }
}
class ViewRefAliasDriverValue : I
{
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; Span<Task<int>> s = default; ref Span<Task<int>> r = ref s; r = arr; s[0] = null; return arr[0]; }
}
class BoxedViewDriverValue : I
{
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; object o = new ArraySegment<Task<int>>(arr); if (o is ArraySegment<Task<int>> seg) seg[0] = null; return arr[0]; }
}
class StaticViewFieldDriverValue : I
{
    static readonly Task<int>[] items = { Task.FromResult(1) };
    static ArraySegment<Task<int>> view = new(items);
    public Task<int> Read() { view[0] = null; return items[0]; }
}
class SpanWriterArgumentDriverValue : I
{
    static void Clear(Span<Task<int>> s) { s[0] = null; }
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; Clear(arr); return arr[0]; }
}
class PassViewDriverValue : I
{
    static Span<Task<int>> Pass(Span<Task<int>> s) => s;
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; var v = Pass(arr); v[0] = null; return arr[0]; }
}
class MemoryHolderDriver
{
    Memory<Task<int>> _m;
    public MemoryHolderDriver(Memory<Task<int>> m) { _m = m; }
    public void Clear() { _m.Span[0] = null; }
}
class MemoryHolderDriverValue : I
{
    public Task<int> Read() { var arr = new[] { Task.FromResult(1) }; var holder = new MemoryHolderDriver(arr); holder.Clear(); return arr[0]; }
}
class GenericCycleDriverValue<T> : I
{
    static Task<int> current = typeof(T) == typeof(int) ? GenericCycleDriverValue<string>.current : GenericCycleDriverValue<int>.current;
    public Task<int> Read() => current ?? current;
}
class ArraySetValueDriverValue : I
{
    public Task<int> Read() { var tasks = new[] { Task.FromResult(1) }; Array alias = tasks; alias.SetValue(null, 0); return tasks[0]; }
}
class LocalFunctionFormalDriverValue : I
{
    static Task<int> Forward(Task<int> t, int unused) { Task<int> Local() => t; return Local(); }
    public Task<int> Read() => Forward((new Task<int>[1])[0], 0);
}
class SegmentNamedArgumentsDriverValue : I
{
    public Task<int> Read() { var items = new[] { Task.FromResult(1) }; var segment = new ArraySegment<Task<int>>(offset: 0, array: items, count: 1); segment[0] = null; return items[0]; }
}
class P
{
    static void Main()
    {
        Console.WriteLine(new LiftedOperatorDriverValue().Read() == null);
        Console.WriteLine(LiftS.Calls);
        var refAlias = new RefAliasIncrementDriverValue();
        refAlias.Bump();
        Console.WriteLine(refAlias.Read() == null);
        Console.WriteLine(StepDriverTask.Calls);
        var arrayAlias = new ArrayAliasIncrementDriverValue();
        arrayAlias.Bump();
        Console.WriteLine(arrayAlias.Read() == null);
        Console.WriteLine(StepDriverTask.Calls);
        Console.WriteLine(new OperatorForwardDriverValue().Read() == null);
        DriverHooks.Install();
        Console.WriteLine(new StoredDelegateDriverValue().Read().Result);
        Console.WriteLine(new ExactCreationOverrideDriverValue().Read().Result);
        Console.WriteLine(new NullTestOperandSetterDriverValue().Read().Result);
        Console.WriteLine(new ObjectFieldHookDriverValue().Read().Result);
        Console.WriteLine(new ObjectContainerHookDriverValue().Read().Result);
        Console.WriteLine(new PatternVarExpressionDriverValue().Read() == null);
        Console.WriteLine(new PatternVarBlockDriverValue().Read() == null);
        Console.WriteLine(new ForEachNestedDefaultDriverValue().Read() == null);
        Console.WriteLine(new ReadOnlySpanIndexDriverValue().Read() == null);
        Console.WriteLine(new ForEachAliasClearDriverValue().Read() == null);
        Console.WriteLine(new PatternDefaultArrayDriverValue().Read() == null);
        Console.WriteLine(new DeconstructedDefaultArrayDriverValue().Read() == null);
        Console.WriteLine(new ConditionalAccessClearDriverValue().Read() == null);
        Console.WriteLine(new WidenedPatternArrayDriverValue().Read() == null);
        Console.WriteLine(new SpanLocalClearedDriverValue().Read() == null);
        Console.WriteLine(new ConditionalMutateDriverValue().Read() == null);
        Console.WriteLine(new SpanDeconstructWriteDriverValue().Read() == null);
        Console.WriteLine(new WideFrameworkOriginDriverValue().Read() == null);
        Console.WriteLine(new ViewLaterAssignmentDriverValue().Read() == null);
        Console.WriteLine(new GenericCycleDriverValue<int>().Read() == null);
        Console.WriteLine(new ArraySetValueDriverValue().Read() == null);
        Console.WriteLine(new LocalFunctionFormalDriverValue().Read() == null);
        Console.WriteLine(new SegmentNamedArgumentsDriverValue().Read() == null);
        Console.WriteLine(new ViewRefAliasDriverValue().Read() == null);
        Console.WriteLine(new BoxedViewDriverValue().Read() == null);
        Console.WriteLine(new StaticViewFieldDriverValue().Read() == null);
        Console.WriteLine(new SpanWriterArgumentDriverValue().Read() == null);
        Console.WriteLine(new PassViewDriverValue().Read() == null);
        Console.WriteLine(new MemoryHolderDriverValue().Read() == null);
    }
}
`, []string{
                    "LiftedOperatorDriverValue.Read",
                    "RefAliasIncrementDriverValue.Read",
                    "ArrayAliasIncrementDriverValue.Read",
                    "OperatorForwardDriverValue.Read",
                    "StoredDelegateDriverValue.Read",
                    "ExactCreationOverrideDriverValue.Read",
                    "NullTestOperandSetterDriverValue.Read",
                    "ObjectFieldHookDriverValue.Read",
                    "ObjectContainerHookDriverValue.Read",
                    "PatternVarExpressionDriverValue.Read",
                    "PatternVarBlockDriverValue.Read",
                    "ForEachNestedDefaultDriverValue.Read",
                    "ReadOnlySpanIndexDriverValue.Read",
                    "ForEachAliasClearDriverValue.Read",
                    "PatternDefaultArrayDriverValue.Read",
                    "DeconstructedDefaultArrayDriverValue.Read",
                    "ConditionalAccessClearDriverValue.Read",
                    "WidenedPatternArrayDriverValue.Read",
                    "SpanLocalClearedDriverValue.Read",
                    "ConditionalMutateDriverValue.Read",
                    "SpanDeconstructWriteDriverValue.Read",
                    "WideFrameworkOriginDriverValue.Read",
                    "ViewLaterAssignmentDriverValue.Read",
                    "GenericCycleDriverValue<T>.Read",
                    "ArraySetValueDriverValue.Read",
                    "LocalFunctionFormalDriverValue.Read",
                    "SegmentNamedArgumentsDriverValue.Read",
                    "ViewRefAliasDriverValue.Read",
                    "BoxedViewDriverValue.Read",
                    "StaticViewFieldDriverValue.Read",
                    "SpanWriterArgumentDriverValue.Read",
                    "PassViewDriverValue.Read",
                    "MemoryHolderDriverValue.Read"
                })
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    string.Join(
                        Environment.NewLine,
                        []string{
                            "True",
                            "0",
                            "True",
                            "1",
                            "True",
                            "2",
                            "True",
                            "True",
                            "1",
                            "True",
                            "loud",
                            "1",
                            "True",
                            "True",
                            "1",
                            "True",
                            "1",
                            "True",
                            "1",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True",
                            "True"
                        }
                    ) +
                        Environment.NewLine
                ),
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{
                        Path.Combine(
                            root,
                            "round13-negatives",
                            "src",
                            "Consumer",
                            "bin",
                            "Debug",
                            "net10.0",
                            "Consumer.dll"
                        )
                    }
                )
            )

            let round6Clean = BuildWithCustomLibAndConsumer("round6-clean", extendedLib, `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
class NonNullParent { public Task<int> Read() => Task.FromResult(7); }
class InheritedClean : NonNullParent, I { }
class AwaiterClean : I
{
    static async Task<Task<int>> Present() { await Task.Yield(); return Task.FromResult(8); }
    public Task<int> Read() => Present().GetAwaiter().GetResult();
}
class ParamDefaultClean : IWithArg
{
    public Task<int> Read(Task<int> task = null) => task ?? Task.FromResult(9);
}
class ReimplBaseClean : I { public Task<int> Read() => Task.FromResult(10); }
class ReimplMidUnboundNull : ReimplBaseClean { [return: MaybeNull] public new Task<int> Read() => null; }
class UnchangedBindingClean : ReimplMidUnboundNull { }
class ReimplMidNonNull : ReimplBaseClean { public new Task<int> Read() => Task.FromResult(11); }
class ChangedNonNullReimplClean : ReimplMidNonNull, I { }
record CleanRecord(Task<int> Current) : IProp;
class CleanExplicitBase : I
{
    Task<int> I.Read() => Task.FromResult(13);
    [return: MaybeNull] public Task<int> Read() => null;
}
class CleanExplicitUnchanged : CleanExplicitBase { }
class GuardedNullableValueClean : I
{
    public Task<int> Read()
    {
        int? v = Holder.Value;
        if (v != null)
        {
            return (Task<int>)(object)v;
        }
        return Task.FromResult(Holder.NonNull + 13);
    }
}
class SyncAwaiterHasValueClean : I
{
    static Task<int?> Missing() => Task.FromResult<int?>(null);
    public Task<int> Read()
    {
        int? v = Missing().GetAwaiter().GetResult();
        if (v.HasValue)
        {
            return (Task<int>)(object)v;
        }
        return Task.FromResult(v ?? 15);
    }
}
class SyncAwaiterPresentProjectedClean : I
{
    static Task<int> Present() => Task.FromResult(16);
    public Task<int> Read() => Task.FromResult(Present().ConfigureAwait(false).GetAwaiter().GetResult());
}
class CtorInitializedFieldClean : I
{
    readonly Task<int> _current;
    public CtorInitializedFieldClean() { _current = Task.FromResult(17); }
    public Task<int> Read() => _current;
}
#nullable enable
class CoalesceAssignPresentPropClean : IProp
{
    public Task<int> Current { get; set; } = Task.FromResult(18);
}
#nullable disable
class SizedArrayFilledClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(19);
        if (tasks != null && tasks.Length == 1)
        {
            _ = tasks[0];
        }
        return tasks[0];
    }
}
class CtorCoalesceNonNullClean : I
{
    readonly Task<int> _current;
    public CtorCoalesceNonNullClean() { _current ??= Task.FromResult(20); }
    public Task<int> Read() => _current;
}
record CtorRecordClassClean : I
{
    readonly Task<int> _current;
    public CtorRecordClassClean() { _current = Task.FromResult(21); }
    public Task<int> Read() => _current;
}
class CtorDeconstructClean : I
{
    readonly Task<int> _current;
    public CtorDeconstructClean() { (_current, _) = (Task.FromResult(22), 0); }
    public Task<int> Read() => _current;
}
class CtorExhaustiveSwitchClean : I
{
    readonly Task<int> _current;
    public CtorExhaustiveSwitchClean(bool flag)
    {
        switch (flag)
        {
            case true:
                _current = Task.FromResult(23);
                break;
            default:
                _current = Task.FromResult(24);
                break;
        }
    }
    public Task<int> Read() => _current;
}
class MethodReturnedNonNullArrayDriverClean : I
{
    static Task<int>[] Make() => new Task<int>[] { Task.FromResult(25) };
    public Task<int> Read() => Make()[0];
}
class ParenthesizedHelperDriverClean : I
{
    static Task<int> Present() => Task.FromResult(26);
    public Task<int> Read() => ((Present()));
}
class InitializedBackingFieldDriverClean : IProp
{
    public Task<int> Current { get => field; set => field = value; } = Task.FromResult(27);
}
class CoalescedBackingFieldDriverClean : IProp
{
    public Task<int> Current { get => field ?? Task.FromResult(28); set => field = value; }
}
class ExhaustiveFinallyDriverClean : I
{
    readonly Task<int> _current;
    public ExhaustiveFinallyDriverClean(bool flag)
    {
        try { }
        finally
        {
            if (flag) _current = Task.FromResult(29);
            else _current = Task.FromResult(30);
        }
    }
    public Task<int> Read() => _current;
}
struct StaticStructStorageDriverClean : I
{
    static readonly Task<int> _current = Task.FromResult(31);
    public Task<int> Read() => _current;
}
class ReadOnlyArrayDriverClean : I
{
    static Task<int> Inspect(Task<int>[] items) => items[0];
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(32) };
        _ = Inspect(tasks);
        _ = object.ReferenceEquals(tasks, tasks);
        return tasks[0];
    }
}
class ReadOnlyUpcastArrayDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(33) };
        System.Array alias = tasks;
        object boxed = alias;
        _ = object.ReferenceEquals(alias, boxed);
        return tasks[0];
    }
}
class ReadOnlyInterfaceUpcastArrayDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(34) };
        System.ICloneable alias = tasks;
        _ = object.ReferenceEquals(alias, tasks);
        return tasks[0];
    }
}
class TupleLeafDriverClean : I
{
    public Task<int> Read()
    {
        (Task<int>, int) pair = (Task.FromResult(35), 0);
        return pair.Item1;
    }
}
class ReplacedRefilledArrayDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(1) };
        System.Array.Clear(tasks, 0, 1);
        tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(36);
        return tasks[0];
    }
}
class SizedArrayReferenceEqualsDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(37);
        _ = object.ReferenceEquals(tasks, tasks);
        return tasks[0];
    }
}
class ReadOnlyInTaskDriverClean : I
{
    static int ReadIn(in Task<int> value) => value.Result;
    public Task<int> Read()
    {
        Task<int> t = Task.FromResult(38);
        _ = ReadIn(in t);
        return t;
    }
}
class ConditionalArrayReferenceEqualsDriverClean : I
{
    static bool Flag;
    public Task<int> Read()
    {
        var tasks = new Task<int>[1];
        tasks[0] = Task.FromResult(39);
        var other = new Task<int>[] { Task.FromResult(1) };
        _ = object.ReferenceEquals(Flag ? tasks : other, tasks);
        return tasks[0];
    }
}
class CtorRealSetterBackingFieldDriverClean : IProp
{
    public CtorRealSetterBackingFieldDriverClean() { Current = Task.FromResult(40); }
    public Task<int> Current { get => field; set => field = value; }
}
static class CleanRefExtensions
{
    public static int ReadIn(this in int? value) => value ?? 0;
    public static void Touch(this ref int? value) { _ = value; }
}
class UnusedRefAliasDriverClean : I
{
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(41);
        ref Task<int> alias = ref task;
        return task;
    }
}
class NoOpRefCallDriverClean : I
{
    static void Touch(ref Task<int> value) { _ = value; }
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(42);
        Touch(ref task);
        return task;
    }
}
class NoOpRefExtensionDriverClean : I
{
    public Task<int> Read()
    {
        int? value = 43;
        value.Touch();
        return Task.FromResult(value.ReadIn());
    }
}
class RefAliasNonNullWriteDriverClean : I
{
    public Task<int> Read()
    {
        Task<int> task = Task.FromResult(1);
        ref Task<int> alias = ref task;
        alias = Task.FromResult(44);
        return task;
    }
}
class NonNullArraySpreadDriverClean : I
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new Task<int>[] { Task.FromResult(45) }];
        return tasks[0];
    }
}
class FreshArrayFactoryClearedDriverClean : I
{
    readonly Task<int>[] _items = new Task<int>[] { Task.FromResult(46) };
    static Task<int>[] Fresh() => new Task<int>[] { Task.FromResult(1) };
    public Task<int> Read()
    {
        Array.Clear(Fresh(), 0, 1);
        return _items[0];
    }
}
class TupleDeconstructOtherSlotClearedDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(47) };
        var other = new Task<int>[] { Task.FromResult(1) };
        Array a1;
        Array a2;
        (a1, a2) = (tasks, other);
        Array.Clear(a2, 0, 1);
        return tasks[0];
    }
}
class CtorReadAfterInitDriverClean : I
{
    readonly Task<int> _current;
    public CtorReadAfterInitDriverClean()
    {
        _current = Task.FromResult(48);
        _ = object.ReferenceEquals(Read(), null);
    }
    public Task<int> Read() => _current;
}
class CtorNoOpHelperBeforeInitDriverClean : I
{
    readonly Task<int> _current;
    public CtorNoOpHelperBeforeInitDriverClean()
    {
        NoOp();
        _current = Task.FromResult(49);
    }
    void NoOp() { }
    public Task<int> Read() => _current;
}
class CtorFinallyAssignedThenCondReadDriverClean : I
{
    readonly Task<int> _current;
    public CtorFinallyAssignedThenCondReadDriverClean(bool flag)
    {
        try { }
        finally
        {
            _current = Task.FromResult(50);
            if (flag) _ = _current;
        }
    }
    public Task<int> Read() => _current;
}
class FrameworkAsSpanNonNullSpreadDriverClean : I
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. MemoryExtensions.AsSpan(new Task<int>[] { Task.FromResult(51) })];
        return tasks[0];
    }
}
class CustomNonNullSpanProvider { public Task<int>[] AsSpan() => new Task<int>[] { Task.FromResult(52) }; }
class CustomAsSpanNonNullFactoryDriverClean : I
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new CustomNonNullSpanProvider().AsSpan()];
        return tasks[0];
    }
}
class EmptyCtorInitializerSpreadDriverClean : I
{
    public Task<int> Read()
    {
        Task<int>[] tasks = [.. new System.Collections.Generic.List<Task<int>> { Task.FromResult(53) }];
        return tasks[0];
    }
}
class OtherPositionClearedDriverClean : I
{
    readonly Task<int>[] _items = { Task.FromResult(54) };
    static Task<int>[] Second(Task<int>[] first, Task<int>[] second) => second;
    public Task<int> Read()
    {
        var other = new Task<int>[1];
        Array.Clear(Second(_items, other), 0, 1);
        return _items[0];
    }
}
class ErasedInitializeOnlyDriverClean : I
{
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(55) };
        Array erased = tasks;
        erased.Initialize();
        return tasks[0];
    }
}
class NoOpCallbacksDriverClean : I
{
    static void Touch(Task<int>[] xs, Action<Task<int>[]> f) => f(xs);
    public Task<int> Read()
    {
        var tasks = new Task<int>[] { Task.FromResult(56) };
        Touch(tasks, xs => { });
        Touch(tasks, xs => { });
        return tasks[0];
    }
}
class PlainSourceBase { }
class CtorPlainSourceBaseDriverClean : PlainSourceBase, I
{
    readonly Task<int> _current;
    public CtorPlainSourceBaseDriverClean() { _current = Task.FromResult(57); }
    public Task<int> Read() => _current;
}
class RequiredEventArgsDriverClean : EventArgs, I
{
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
}
class ExplicitEventArgsBaseDriverClean : EventArgs, I
{
    readonly Task<int> _current;
    public ExplicitEventArgsBaseDriverClean() : base() { _current = Task.FromResult(59); }
    public Task<int> Read() => _current;
}
public class QuietCleanBase { }
public sealed class LoudCleanDerived : QuietCleanBase
{
    public override string ToString() => new ExactCreationMutableStaticDriverClean().Read().Result.ToString();
}
class ExactCreationMutableStaticDriverClean : I
{
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> T;
    static ExactCreationMutableStaticDriverClean() { GC.KeepAlive(new QuietCleanBase()); T = Task.FromResult(60); }
    public Task<int> Read() => T;
}
public sealed class CleanForwardToken { public static Task<int> operator +(CleanForwardToken a, Task<int> t) => t; }
class OperatorForwardDriverClean : I
{
    static Task<int> Pass(Task<int> t) => new CleanForwardToken() + t;
    public Task<int> Read() => Pass(Task.FromResult(61));
}
class NewDelegateMutableStaticDriverClean : I
{
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> T;
    static NewDelegateMutableStaticDriverClean() { Array.ForEach(new[] { 0 }, (int _) => { }); T = Task.FromResult(62); }
    public Task<int> Read() => T;
}
class ObjectReceiverDriverClean : I
{
    public static object Tag = "x";
    private static object s_name = string.Concat("a", "b");
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> TagTask;
    static ObjectReceiverDriverClean() { Console.WriteLine(Tag.ToString()); GC.KeepAlive(s_name.GetHashCode()); TagTask = Task.FromResult(70); }
    public Task<int> Read() => TagTask;
}
class FilledSpanLocalDriverClean : I
{
    public Task<int> Read() { var filled = new[] { Task.FromResult(73) }; Span<Task<int>> view = filled.AsSpan(); return view[0]; }
}
class SpanCountArgumentDriverClean : I
{
    static int Count(ReadOnlySpan<Task<int>> s) => s.Length;
    public Task<int> Read() { var arr = new[] { Task.FromResult(74) }; _ = Count(arr); return arr[0]; }
}
class SetterInitDriverClean : I
{
    Task<int> _current;
    Task<int> Init { set { _current = value; } }
    public SetterInitDriverClean() { Init = Task.FromResult(72); }
    public Task<int> Read() => _current;
}
class ReadOnlySpanFilledDriverClean : I
{
    public Task<int> Read() => new ReadOnlySpan<Task<int>>(new[] { Task.FromResult(71) })[0];
}
class ForEachNestedFilledDriverClean : I
{
    public Task<int> Read()
    {
        foreach (var a in new[] { new[] { Task.FromResult(69) } }) return a[0];
        return Task.FromResult(2);
    }
}
class PatternTypeDriverClean : I
{
    public Task<int> Read() => (new Task<int>[] { Task.FromResult(66) })[0] is Task<int> t ? t : Task.FromResult(1);
}
class PatternVarNonNullDriverClean : I
{
    public Task<int> Read() => Task.FromResult(67) is var t ? t : Task.FromResult(2);
}
class ObjectFieldNoOpHookMutableStaticDriverClean : I
{
    static readonly object hook = (Action<int>)(_ => { });
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> HookTask;
    static ObjectFieldNoOpHookMutableStaticDriverClean() { Array.ForEach(new[] { 0 }, (Action<int>)hook); HookTask = Task.FromResult(68); }
    public Task<int> Read() => HookTask;
}
class EventArgsOverrideDriverClean : EventArgs, I
{
    public static int ToStringCalls;
    public required Task<int> Current { get; init; }
    public Task<int> Read() => Current;
    public override string ToString() { ToStringCalls++; return Read().Result.ToString(); }
}
class ListAddReadingHookMutableStaticDriverClean : I
{
    static readonly System.Collections.Generic.List<Action> s_hooks = new();
    static readonly Action s_reader = () => Console.WriteLine(new ListAddReadingHookMutableStaticDriverClean().Read() == null);
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> HookedTask;
    static ListAddReadingHookMutableStaticDriverClean() { s_hooks.Add(s_reader); HookedTask = Task.FromResult(65); }
    public Task<int> Read() => HookedTask;
}
class NullTestQuietMutableStaticDriverClean : I
{
    // Mutable static control; the static readonly original is verified end-to-end below (#6319).
    static Task<int> T;
    static Task<int> Other { get => null; set { } }
    static bool Test() => T == (Other = null);
    static NullTestQuietMutableStaticDriverClean() { GC.KeepAlive(Test()); T = Task.FromResult(63); }
    public Task<int> Read() => T;
}
class P
{
    static void Main()
    {
        I inherited = new InheritedClean();
        I awaited = new AwaiterClean();
        ParamDefaultClean withArg = new ParamDefaultClean();
        UnchangedBindingClean unchangedDirect = new UnchangedBindingClean();
        I unchanged = unchangedDirect;
        ChangedNonNullReimplClean reimplNonNull = new ChangedNonNullReimplClean();
        IProp rec = new CleanRecord(Task.FromResult(12));
        CleanExplicitUnchanged explicitDirect = new CleanExplicitUnchanged();
        I explicitIface = explicitDirect;
        I guardedBox = new GuardedNullableValueClean();
        I hasValueClean = new SyncAwaiterHasValueClean();
        I presentProjected = new SyncAwaiterPresentProjectedClean();
        I ctorField = new CtorInitializedFieldClean();
        var coalesceProp = new CoalesceAssignPresentPropClean();
        coalesceProp.Current ??= Task.FromResult(99);
        I sizedFilled = new SizedArrayFilledClean();
        I ctorCoalesce = new CtorCoalesceNonNullClean();
        I ctorRec = new CtorRecordClassClean();
        I ctorDeconstruct = new CtorDeconstructClean();
        I ctorSwitchTrue = new CtorExhaustiveSwitchClean(true);
        I ctorSwitchFalse = new CtorExhaustiveSwitchClean(false);
        I methodArrayClean = new MethodReturnedNonNullArrayDriverClean();
        Console.WriteLine(inherited.Read().Result);
        Console.WriteLine(awaited.Read().Result);
        Console.WriteLine(withArg.Read().Result);
        Console.WriteLine(unchanged.Read().Result);
        Console.WriteLine(unchangedDirect.Read() == null);
        Console.WriteLine(reimplNonNull.Read().Result);
        Console.WriteLine(rec.Current.Result);
        Console.WriteLine(explicitIface.Read().Result);
        Console.WriteLine(explicitDirect.Read() == null);
        Console.WriteLine(guardedBox.Read().Result);
        Console.WriteLine(hasValueClean.Read().Result);
        Console.WriteLine(presentProjected.Read().Result);
        Console.WriteLine(ctorField.Read().Result);
        Console.WriteLine(((IProp)coalesceProp).Current.Result);
        Console.WriteLine(sizedFilled.Read().Result);
        Console.WriteLine(ctorCoalesce.Read().Result);
        Console.WriteLine(ctorRec.Read().Result);
        Console.WriteLine(ctorDeconstruct.Read().Result);
        Console.WriteLine(ctorSwitchTrue.Read().Result);
        Console.WriteLine(ctorSwitchFalse.Read().Result);
        Console.WriteLine(methodArrayClean.Read().Result);
        Console.WriteLine(new ParenthesizedHelperDriverClean().Read().Result);
        Console.WriteLine(new InitializedBackingFieldDriverClean().Current.Result);
        Console.WriteLine(new CoalescedBackingFieldDriverClean().Current.Result);
        Console.WriteLine(new ExhaustiveFinallyDriverClean(true).Read().Result);
        Console.WriteLine(new ExhaustiveFinallyDriverClean(false).Read().Result);
        Console.WriteLine(default(StaticStructStorageDriverClean).Read().Result);
        Console.WriteLine(new ReadOnlyArrayDriverClean().Read().Result);
        Console.WriteLine(new ReadOnlyUpcastArrayDriverClean().Read().Result);
        Console.WriteLine(new ReadOnlyInterfaceUpcastArrayDriverClean().Read().Result);
        Console.WriteLine(new TupleLeafDriverClean().Read().Result);
        Console.WriteLine(new ReplacedRefilledArrayDriverClean().Read().Result);
        Console.WriteLine(new SizedArrayReferenceEqualsDriverClean().Read().Result);
        Console.WriteLine(new ReadOnlyInTaskDriverClean().Read().Result);
        Console.WriteLine(new ConditionalArrayReferenceEqualsDriverClean().Read().Result);
        Console.WriteLine(new CtorRealSetterBackingFieldDriverClean().Current.Result);
        Console.WriteLine(new UnusedRefAliasDriverClean().Read().Result);
        Console.WriteLine(new NoOpRefCallDriverClean().Read().Result);
        Console.WriteLine(new NoOpRefExtensionDriverClean().Read().Result);
        Console.WriteLine(new RefAliasNonNullWriteDriverClean().Read().Result);
        Console.WriteLine(new NonNullArraySpreadDriverClean().Read().Result);
        Console.WriteLine(new FreshArrayFactoryClearedDriverClean().Read().Result);
        Console.WriteLine(new TupleDeconstructOtherSlotClearedDriverClean().Read().Result);
        Console.WriteLine(new CtorReadAfterInitDriverClean().Read().Result);
        Console.WriteLine(new CtorNoOpHelperBeforeInitDriverClean().Read().Result);
        Console.WriteLine(new CtorFinallyAssignedThenCondReadDriverClean(true).Read().Result);
        Console.WriteLine(new FrameworkAsSpanNonNullSpreadDriverClean().Read().Result);
        Console.WriteLine(new CustomAsSpanNonNullFactoryDriverClean().Read().Result);
        Console.WriteLine(new EmptyCtorInitializerSpreadDriverClean().Read().Result);
        Console.WriteLine(new OtherPositionClearedDriverClean().Read().Result);
        Console.WriteLine(new ErasedInitializeOnlyDriverClean().Read().Result);
        Console.WriteLine(new NoOpCallbacksDriverClean().Read().Result);
        Console.WriteLine(new CtorPlainSourceBaseDriverClean().Read().Result);
        Console.WriteLine(new RequiredEventArgsDriverClean { Current = Task.FromResult(58) }.Read().Result);
        Console.WriteLine(new ExplicitEventArgsBaseDriverClean().Read().Result);
        Console.WriteLine(new ExactCreationMutableStaticDriverClean().Read().Result);
        Console.WriteLine(new OperatorForwardDriverClean().Read().Result);
        Console.WriteLine(new NewDelegateMutableStaticDriverClean().Read().Result);
        Console.WriteLine(new NullTestQuietMutableStaticDriverClean().Read().Result);
        Console.WriteLine(new EventArgsOverrideDriverClean { Current = Task.FromResult(64) }.Read().Result);
        Console.WriteLine(EventArgsOverrideDriverClean.ToStringCalls);
        Console.WriteLine(new ListAddReadingHookMutableStaticDriverClean().Read().Result);
        Console.WriteLine(new PatternTypeDriverClean().Read().Result);
        Console.WriteLine(new PatternVarNonNullDriverClean().Read().Result);
        Console.WriteLine(new ObjectFieldNoOpHookMutableStaticDriverClean().Read().Result);
        Console.WriteLine(new ForEachNestedFilledDriverClean().Read().Result);
        Console.WriteLine(new ObjectReceiverDriverClean().Read().Result);
        Console.WriteLine(new ReadOnlySpanFilledDriverClean().Read().Result);
        Console.WriteLine(new SetterInitDriverClean().Read().Result);
        Console.WriteLine(new FilledSpanLocalDriverClean().Read().Result);
        Console.WriteLine(new SpanCountArgumentDriverClean().Read().Result);
    }
}
`)
            let round6NativeStdout = LiteralConstructionRuntimeParity.RunDotnet(
                []string{Path.Combine(round6Clean.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")}
            )
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    string.Join(
                        Environment.NewLine,
                        []string{
                            "7",
                            "8",
                            "9",
                            "10",
                            "True",
                            "11",
                            "12",
                            "13",
                            "True",
                            "14",
                            "15",
                            "16",
                            "17",
                            "18",
                            "19",
                            "20",
                            "21",
                            "22",
                            "23",
                            "24",
                            "25",
                            "26",
                            "27",
                            "28",
                            "29",
                            "30",
                            "31",
                            "32",
                            "33",
                            "34",
                            "35",
                            "36",
                            "37",
                            "38",
                            "39",
                            "40",
                            "41",
                            "42",
                            "43",
                            "44",
                            "45",
                            "46",
                            "47",
                            "48",
                            "49",
                            "50",
                            "51",
                            "52",
                            "53",
                            "54",
                            "55",
                            "56",
                            "57",
                            "58",
                            "59",
                            "60",
                            "61",
                            "62",
                            "63",
                            "64",
                            "0",
                            "65",
                            "66",
                            "67",
                            "68",
                            "69",
                            "x",
                            "70",
                            "71",
                            "72",
                            "73",
                            "74"
                        }
                    ) +
                        Environment.NewLine
                ),
                round6NativeStdout
            )
            let round6Out = Path.Combine(root, "out-round6-clean")
            let round6Run = await RunDriver(round6Clean.CorpusRoot, round6Out, "translate")
            Assert.True(round6Run.ExitCode == 0, round6Run.Output)
            Assert.True(round6Run.RunResult.Succeeded)
            let round6LibGs = Directory.GetFiles(round6Run.RunDir, "Library.gs", SearchOption.AllDirectories).Single()
            let round6ConsumerGs = Directory
                .GetFiles(round6Run.RunDir, "Consumer.gs", SearchOption.AllDirectories)
                .Single()
            let round6GscDir = Path.Combine(root, "gsc-round6")
            Directory.CreateDirectory(round6GscDir)
            let round6LibDll = Path.Combine(round6GscDir, "Library.dll")
            let round6ConsumerDll = Path.Combine(round6GscDir, "Consumer.dll")
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + round6LibDll,
                    round6LibGs
                },
                File.ReadAllText(round6LibGs)
            )
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Consumer",
                    "/reference:" + round6LibDll,
                    "/out:" + round6ConsumerDll,
                    round6ConsumerGs
                },
                File.ReadAllText(round6ConsumerGs)
            )
            let round6Verified = IlVerifyRunner().Verify(round6ConsumerDll)
            Assert.True(round6Verified.Status == IlVerifyStatus.Passed, round6Verified.Output)
            Assert.Empty(round6Verified.Errors)
            Assert.Equal(
                round6NativeStdout,
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{round6ConsumerDll},
                    File.ReadAllText(round6ConsumerGs)
                )
            )

            // End-to-end `static readonly` + static constructor witness (#6319): translate, compile with
            // `gsc`, strictly ILVerify, and match native C# stdout while keeping `let` fields immutable.
            let readonlyOriginals = BuildWithCustomLibAndConsumer("round14-readonly-originals", extendedLib, `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public class QuietCleanBase { }
public sealed class LoudCleanDerived : QuietCleanBase
{
    public override string ToString() => new ExactCreationDriverClean().Read().Result.ToString();
}
class ExactCreationDriverClean : I
{
    static readonly Task<int> T;
    static ExactCreationDriverClean() { GC.KeepAlive(new QuietCleanBase()); T = Task.FromResult(60); }
    public Task<int> Read() => T;
}
class NewDelegateCallbackDriverClean : I
{
    static readonly Task<int> T;
    static NewDelegateCallbackDriverClean() { Array.ForEach(new[] { 0 }, (int _) => { }); T = Task.FromResult(62); }
    public Task<int> Read() => T;
}
class NullTestOperandQuietDriverClean : I
{
    static readonly Task<int> T;
    static Task<int> Other { get => null; set { } }
    static bool Test() => T == (Other = null);
    static NullTestOperandQuietDriverClean() { GC.KeepAlive(Test()); T = Task.FromResult(63); }
    public Task<int> Read() => T;
}
class ListAddReadingHookDriverClean : I
{
    static readonly System.Collections.Generic.List<Action> s_hooks = new();
    static readonly Action s_reader = () => Console.WriteLine(new ListAddReadingHookDriverClean().Read() == null);
    static readonly Task<int> HookedTask;
    static ListAddReadingHookDriverClean() { s_hooks.Add(s_reader); HookedTask = Task.FromResult(65); }
    public Task<int> Read() => HookedTask;
}
class ObjectFieldNoOpHookDriverClean : I
{
    static readonly object hook = (Action<int>)(_ => { });
    static readonly Task<int> HookTask;
    static ObjectFieldNoOpHookDriverClean() { Array.ForEach(new[] { 0 }, (Action<int>)hook); HookTask = Task.FromResult(68); }
    public Task<int> Read() => HookTask;
}
class ObjectReceiverReadonlyDriverClean : I
{
    public static object Tag = "x";
    private static object s_name = string.Concat("a", "b");
    static readonly Task<int> TagTask;
    static ObjectReceiverReadonlyDriverClean() { Console.WriteLine(Tag.ToString()); GC.KeepAlive(s_name.GetHashCode()); TagTask = Task.FromResult(70); }
    public Task<int> Read() => TagTask;
}
class P
{
    static void Main()
    {
        Console.WriteLine(new ExactCreationDriverClean().Read().Result);
        Console.WriteLine(new NewDelegateCallbackDriverClean().Read().Result);
        Console.WriteLine(new NullTestOperandQuietDriverClean().Read().Result);
        Console.WriteLine(new ListAddReadingHookDriverClean().Read().Result);
        Console.WriteLine(new ObjectFieldNoOpHookDriverClean().Read().Result);
        Console.WriteLine(new ObjectReceiverReadonlyDriverClean().Read().Result);
    }
}
`)
            let readonlyNativeStdout = LiteralConstructionRuntimeParity.RunDotnet(
                []string{Path.Combine(readonlyOriginals.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")}
            )
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    string.Join(Environment.NewLine, []string{"60", "62", "63", "65", "68", "x", "70"}) +
                        Environment.NewLine
                ),
                readonlyNativeStdout
            )
            let readonlyRun = await RunDriver(
                readonlyOriginals.CorpusRoot,
                Path.Combine(root, "out-round14-readonly-originals"),
                "translate"
            )
            Assert.True(readonlyRun.ExitCode == 0, readonlyRun.Output)
            let readonlyGscDir = Path.Combine(root, "gsc-round14-readonly")
            Directory.CreateDirectory(readonlyGscDir)
            let readonlyLibDll = Path.Combine(readonlyGscDir, "Library.dll")
            let readonlyConsumerDll = Path.Combine(readonlyGscDir, "Consumer.dll")
            let readonlyLibGs = Directory
                .GetFiles(readonlyRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            let readonlyConsumerGs = Directory
                .GetFiles(readonlyRun.RunDir, "Consumer.gs", SearchOption.AllDirectories)
                .Single()
            let readonlyConsumerText = File.ReadAllText(readonlyConsumerGs)
            Assert.Contains("let T Task[int32]", readonlyConsumerText, StringComparison.Ordinal)
            Assert.Contains("let HookedTask Task[int32]", readonlyConsumerText, StringComparison.Ordinal)
            Assert.Contains("let HookTask Task[int32]", readonlyConsumerText, StringComparison.Ordinal)
            Assert.Contains("let TagTask Task[int32]", readonlyConsumerText, StringComparison.Ordinal)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + readonlyLibDll,
                    readonlyLibGs
                },
                File.ReadAllText(readonlyLibGs)
            )
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Consumer",
                    "/reference:" + readonlyLibDll,
                    "/out:" + readonlyConsumerDll,
                    readonlyConsumerGs
                },
                readonlyConsumerText
            )
            let readonlyVerified = IlVerifyRunner().Verify(readonlyConsumerDll)
            Assert.True(readonlyVerified.Status == IlVerifyStatus.Passed, readonlyVerified.Output)
            Assert.Empty(readonlyVerified.Errors)
            Assert.Equal(
                readonlyNativeStdout,
                LiteralConstructionRuntimeParity.RunDotnet([]string{readonlyConsumerDll}, readonlyConsumerText)
            )
            // A user-defined `operator ++` declaration: CS2GS-UNSUPPORTED-OPERATOR (#6318). The envelope check
            // reports nothing.
            await AssertDriverFailsAtTranslateBatch("round14-increment-original", extendedLib, `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class StepCleanTask : Task<int>
{
    public StepCleanTask() : base(() => 1) { }
    public static StepCleanTask operator ++(StepCleanTask t) => new StepCleanTask();
}
class AliasIncrementDriverClean : I
{
    StepCleanTask _current = new StepCleanTask();
    readonly StepCleanTask[] _items = { new StepCleanTask() };
    public void Bump() { ref StepCleanTask r = ref _current; r++; var alias = _items; alias[0]++; }
    public Task<int> Read() => DateTime.Now.Ticks > 0 ? _current : _items[0];
}
class P
{
    static void Main()
    {
        var aliasIncrement = new AliasIncrementDriverClean();
        aliasIncrement.Bump();
        Console.WriteLine(aliasIncrement.Read() == null);
    }
}
`, Array.Empty[string](), otherDiagnosticId: CSharpToGSharpTranslator.UnsupportedOperatorDeclarationDiagnosticId)
            Assert.Equal(
                Encoding.UTF8.GetBytes("False" + Environment.NewLine),
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{
                        Path.Combine(
                            root,
                            "round14-increment-original",
                            "src",
                            "Consumer",
                            "bin",
                            "Debug",
                            "net10.0",
                            "Consumer.dll"
                        )
                    }
                )
            )

            let cleanControl = BuildCustomConsumerFixture("clean-control", `
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
using Library;
public sealed class Box
{
    public static explicit operator Task<int>(Box? value) => Task.FromResult(1);
}
public sealed class ConvertedValue : Base, I
{
    public override Task<int> Read() => (Task<int>)(Box?)null;
}
#nullable disable
public sealed class GuardedCoalesceValue : Base, I
{
    [return: MaybeNull] static Task<int> MaybeTask(bool present) => present ? Task.FromResult(2) : null;
    public override Task<int> Read()
    {
        var t = MaybeTask(true);
        if (t != null)
        {
            return t ?? null;
        }
        return Task.FromResult(0);
    }
}
public sealed class AssignNonNullValue : Base, I
{
    Task<int> _current;
    public override Task<int> Read() => _current = Task.FromResult(3);
}
class P
{
    static void Main()
    {
        Console.WriteLine(((I)new ConvertedValue()).Read().Result);
        Console.WriteLine(((I)new GuardedCoalesceValue()).Read().Result);
        Console.WriteLine(((Base)new AssignNonNullValue()).Read().Result);
    }
}
`)
            let cleanNativeStdout = LiteralConstructionRuntimeParity.RunDotnet(
                []string{Path.Combine(cleanControl.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")}
            )
            Assert.Equal(
                Encoding.UTF8.GetBytes(string.Join(Environment.NewLine, []string{"1", "2", "3"}) + Environment.NewLine),
                cleanNativeStdout
            )
            let cleanOut = Path.Combine(root, "out-clean-control")
            let cleanRun = await RunDriver(cleanControl.CorpusRoot, cleanOut, "translate")
            Assert.Equal(0, cleanRun.ExitCode)
            Assert.True(cleanRun.RunResult.Succeeded)
            Assert.NotEmpty(cleanRun.RunResult.Apps)
            Assert.All(cleanRun.RunResult.Apps, (a AppResult) -> Assert.True(a.Succeeded))

            let assignNonNullControl = BuildCustomConsumerFixture("assign-nonnull", `
#nullable disable
using System;
using System.Threading.Tasks;
using Library;
public sealed class AssignNonNullValue : Base, I
{
    Task<int> _current;
    public override Task<int> Read() => _current = Task.FromResult(3);
}
class P
{
    static void Main()
    {
        I iface = new AssignNonNullValue();
        Base parent = new AssignNonNullValue();
        Console.WriteLine(iface.Read().Result);
        Console.WriteLine(parent.Read().Result);
    }
}
`)
            let assignNonNullNativeStdout = LiteralConstructionRuntimeParity.RunDotnet(
                []string{Path.Combine(assignNonNullControl.ConsumerDir, "bin", "Debug", "net10.0", "Consumer.dll")}
            )
            Assert.Equal(
                Encoding.UTF8.GetBytes(string.Join(Environment.NewLine, []string{"3", "3"}) + Environment.NewLine),
                assignNonNullNativeStdout
            )
            let assignNonNullOut = Path.Combine(root, "out-assign-nonnull")
            let assignNonNullRun = await RunDriver(assignNonNullControl.CorpusRoot, assignNonNullOut, "translate")
            Assert.Equal(0, assignNonNullRun.ExitCode)
            Assert.True(assignNonNullRun.RunResult.Succeeded)
            Assert.NotEmpty(assignNonNullRun.RunResult.Apps)
            Assert.All(assignNonNullRun.RunResult.Apps, (a AppResult) -> Assert.True(a.Succeeded))
            let assignLibGs = Directory
                .GetFiles(assignNonNullRun.RunDir, "Library.gs", SearchOption.AllDirectories)
                .Single()
            let assignConsumerGs = Directory
                .GetFiles(assignNonNullRun.RunDir, "Consumer.gs", SearchOption.AllDirectories)
                .Single()
            let assignGscDir = Path.Combine(root, "gsc-assign-nonnull")
            Directory.CreateDirectory(assignGscDir)
            let assignLibDll = Path.Combine(assignGscDir, "Library.dll")
            let assignConsumerDll = Path.Combine(assignGscDir, "Consumer.dll")
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Library",
                    "/out:" + assignLibDll,
                    assignLibGs
                },
                File.ReadAllText(assignLibGs)
            )
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    compiler,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Consumer",
                    "/reference:" + assignLibDll,
                    "/out:" + assignConsumerDll,
                    assignConsumerGs
                },
                File.ReadAllText(assignConsumerGs)
            )
            let assignVerified = IlVerifyRunner().Verify(assignConsumerDll)
            Assert.True(assignVerified.Status == IlVerifyStatus.Passed, assignVerified.Output)
            Assert.Empty(assignVerified.Errors)
            Assert.Equal(
                assignNonNullNativeStdout,
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{assignConsumerDll},
                    File.ReadAllText(assignConsumerGs)
                )
            )
        } finally {
            Directory.Delete(root, recursive: true)
        }
    }

    @Fact
    func StoredAwaitOperands_UseTheDeclarationResultContract() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    static async Task<int> Read()
    {
        Task<string> task;
        task = Missing();
        return (await task).Length;
    }
    public static void Main()
    {
        try { Console.WriteLine(Read().GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"null", "1"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func StorageDeclarations_ComposeEnvelopeAndResultContracts() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static P() { }
    static async Task<string> Inner() { calls++; await Task.Yield(); return null; }
    [return: MaybeNull]
    static Task<string> Outer() { calls++; return Inner(); }
    static Task<string> Field = Outer();
    static Task<string> Pending => Outer();
    static async Task<int> Read(Task<string> value) => (await value).Length;
    public static void Main()
    {
        Console.WriteLine(Field.GetAwaiter().GetResult() == null);
        Console.WriteLine(Pending.GetAwaiter().GetResult() == null);
        try { Console.WriteLine(Read(Outer()).GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "null", "6"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func OwnedDelegateEnvelopes_PreserveMethodAndLambdaReturns() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
delegate Task<int> Reader();
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
    public static void Main()
    {
        Reader direct = Empty;
        Reader lambda = () => Empty();
#nullable enable annotations
        Func<Task<int>?> external = Empty;
#nullable disable annotations
        Console.WriteLine(direct() == null);
        Console.WriteLine(lambda() == null);
        Console.WriteLine(external() == null);
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "3"}
                ) +
                Environment.NewLine)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func ComposedAwaitedDeconstruction_RetainsResultDomain(useSwitch bool) {
        let operand = if useSwitch {
            "Choose(flag) switch { true => Missing(), _ => Missing() }"
        } else {
            "Choose(flag) ? Missing() : Missing()"
        }
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int choices;
    static int calls;
    static bool Choose(bool flag) { choices++; return flag; }
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    static async Task<int> Read(bool flag)
    {
        string text;
        int unused;
        (text, unused) = (await (` + operand + `), 0);
        return text.Length;
    }
    public static void Main()
    {
        try { Console.WriteLine(Read(true).GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        try { Console.WriteLine(Read(false).GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(choices + ":" + calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"null", "null", "2:2"}
                ) +
                Environment.NewLine)
    }

    @Theory
    @InlineData("assignment")
    @InlineData("delegate")
    @InlineData("argument")
    @InlineData("interface-argument")
    func ComposedValueFlows_ForwardNullWithoutAssertions(shape string) {
        let members = switch shape {
            case "assignment": "static Task<int> Forward() { var task = Task.FromResult(1); return task = Empty(); }"
            case "delegate": "static Task<int> Invoke(Reader reader) => reader(); static Task<int> Forward() => Invoke(Empty);"
            case "interface-argument":
            "interface I { Task<int> Id(Task<int> value); } sealed class Echo : I { public Task<int> Id(Task<int> value) => value; } static Task<int> Forward() { I echo = new Echo(); return echo.Id(Empty()); }"
            default: "static Task<int> Id(Task<int> value) => value; static Task<int> Forward() => Id(Empty());"
        }
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
delegate Task<int>? Reader();
#nullable disable
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
` + members + `
    public static void Main()
    {
        Console.WriteLine(Forward() == null);
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "1"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func StoredEnvelopeAndResult_PreserveIndependentContracts() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Inner() { calls++; await Task.Yield(); return null; }
    [return: MaybeNull]
    static Task<string> Outer() { calls++; return Inner(); }
    public static void Main()
    {
        var saved = Outer();
        var alias = saved;
        Console.WriteLine(alias.GetAwaiter().GetResult() == null);
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "2"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func PropertyValueFlows_PreserveNullEnvelopes() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static P() { }
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
    static Task<int> Pending => Empty();
    static Task<int> Initialized { get; } = Empty();
    static Task<int> Getter { get { return Empty(); } }
    static Task<int> Present => Task.FromResult(7);
    static Task<int> Forward() => Pending;
    static Task<int> ForwardInitialized() => Initialized;
    static Task<int> ForwardGetter() => Getter;
    public static void Main()
    {
        Console.WriteLine(Forward() == null);
        Console.WriteLine(ForwardInitialized() == null);
        Console.WriteLine(ForwardGetter() == null);
        Console.WriteLine(Present.Result);
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "7", "3"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func SourceEnvelopeContracts_SynchronizeInterfaceAndOverrideGroups() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
interface I { Task<int> Read(); }
sealed class Missing : I
{
    [return: MaybeNull]
    public Task<int> Read() { P.Calls++; return null; }
}
abstract class Base { public abstract Task<int> Read(); }
sealed class Derived : Base
{
    [return: MaybeNull]
    public override Task<int> Read() { P.Calls++; return null; }
}
sealed class Present : I { public Task<int> Read() => Task.FromResult(7); }
public static class P
{
    public static int Calls;
    public static void Main()
    {
        I missing = new Missing();
        Base derived = new Derived();
        I present = new Present();
        Console.WriteLine(missing.Read() == null);
        Console.WriteLine(derived.Read() == null);
        Console.WriteLine(present.Read().Result);
        Console.WriteLine(Calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "7", "2"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func AwaitedDeconstruction_UsesLogicalResultFlow() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Missing() { calls++; await Task.Yield(); return null; }
    static async Task<int> Declare()
    {
        var (text, _) = (await Missing(), 0);
        return text.Length;
    }
    static async Task<int> Assign()
    {
        string text;
        int unused;
        (text, unused) = (await Missing(), 0);
        return text.Length;
    }
    public static void Main()
    {
        try { Console.WriteLine(Declare().GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        try { Console.WriteLine(Assign().GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(calls);
    }
}`, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"null", "null", "2"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func NarrowedStorage_PreservesChangedReturnContracts() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
#nullable disable
    static Task<int> Forward() => Empty();
#nullable enable
    [return: MaybeNull]
    static Task<int> ThroughStorage()
    {
        Task<int>? task = Forward();
        var copy = task;
        return copy;
    }
    public static void Main()
    {
        Console.WriteLine(ThroughStorage() == null);
        Console.WriteLine(calls);
    }
}`, expectedOutput: string.Join(Environment.NewLine, []string{"True", "1"}) + Environment.NewLine)
    }

    @Fact
    func DeclaredDelegateReturns_StayDistinctFromAsyncEnvelopes() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Threading.Tasks;
public delegate string? Reader();
public static class P
{
    static int calls;
    static string? Value(bool missing) { calls++; return missing ? null : "abc"; }
    static async Task<string?> Payload() { calls++; await Task.Yield(); return null; }
#nullable disable
    static int Read(Reader reader) => reader().Length;
    public static void Main()
    {
        Reader missing = () => Value(true);
        Reader present = () => Value(false);
        try { Console.WriteLine(Read(missing)); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(Read(present));
        Console.WriteLine(Value(false).Length);
        try { Console.WriteLine(Value(true).Length); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(Payload().GetAwaiter().GetResult() == null);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Payload()!!",
                        printed
                    )
            }, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"null", "3", "3", "null", "True", "5"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func EnvelopeStorage_DoesNotBecomeAwaitedResultEvidence() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<string> Empty() { calls++; Task<string> task = null; return task; }
    static Task<string> Forward() => Empty();
    static async Task<string> Inner() { calls++; await Task.Yield(); return null; }
    [return: MaybeNull]
    static Task<string> Both() { var task = Inner(); return task; }
    static ValueTask<string?> StructResult() => ValueTask.FromResult<string?>(null);
    public static void Main()
    {
        Console.WriteLine(Forward() == null);
        Console.WriteLine(Both().GetAwaiter().GetResult() == null);
        Console.WriteLine(StructResult().Result == null);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "func Empty() Task[string]?",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Empty() Task[string?]?",
                        printed
                    )
                Assert.Contains(
                        "func Both() Task[string?]?",
                        printed
                    )
                Assert.DoesNotContain(
                        "ValueTask[string?]?",
                        printed
                    )
            }, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "2"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func LaterEnvelopeWrites_PromoteStorageAndForwardedReturns() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
    static Task<int> Forward()
    {
        var task = Task.FromResult(1);
        task = Empty();
        return task;
    }
    static Task<int> NonNull()
    {
        var task = Task.FromResult(1);
        task = Task.FromResult(2);
        return task;
    }
    public static void Main()
    {
        Console.WriteLine(Forward() == null);
        Console.WriteLine(NonNull().Result);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.DoesNotContain(
                        "Empty()!!",
                        printed
                    )
                Assert.DoesNotContain(
                        "func NonNull() Task[int32]?",
                        printed
                    )
            }, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "2", "1"}
                ) +
                Environment.NewLine)
    }

    shared {
        // Translates one consumer against an emitted `ITaskInt` producer and returns #5964 diagnostics.
        private func TranslateIsolatedEnvelope(consumerSource string) List[TranslationDiagnostic] {
            let libraryTree = CSharpSyntaxTree.ParseText(`
#nullable disable
using System.Threading.Tasks;
namespace Library
{
    public interface ITaskInt { Task<int> Read(); }
    public sealed class ObjectHolder
    {
        string _text;
        public object Value { set { _text = value?.ToString(); } }
    }
}
`, path: "Library.cs")
            let library = CSharpCompilation.Create(
                "Library",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            using let image = MemoryStream()
            let emit = library.Emit(image)
            Assert.True(emit.Success, string.Join(Environment.NewLine, emit.Diagnostics))
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromImage(image.ToArray()))
                    .ToArray(),
                assemblyName: "Consumer",
                outputKind: OutputKind.DynamicallyLinkedLibrary
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = []CSharpCompilation{library, consumer.Compilation}
            let context = TranslationContext(
                consumer.Compilation,
                document.SemanticModel,
                document.FilePath,
                compilations,
                compilations
            )
            CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context
                .Diagnostics
                .Where(
                    (
                        d TranslationDiagnostic
                    ) -> d.DiagnosticId == CSharpToGSharpTranslator.CrossProjectReturnContractDiagnosticId
                )
                .ToList()
        }

        private func AssertEnvelopeRejected(member string, consumerSource string) {
            let diagnostic = Assert.Single(TranslateIsolatedEnvelope(consumerSource))
            Assert.Contains(member + ".Read", diagnostic.Message!!)
        }

        private func AssertEnvelopeClean(consumerSource string) {
            Assert.Empty(TranslateIsolatedEnvelope(consumerSource))
        }

        private func AssertMetadataBoundary(knownSource bool, inheritedContract bool = false) {
            let librarySource = if inheritedContract {
                `
#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace Library
{
    public interface IValue { [return: MaybeNull] string Read(); }
    public abstract class Base { [return: MaybeNull] public abstract string Read(); }
}`
            } else {
                `
#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace Library
{
    public static class Lib
    {
        public static int Calls;
        [return: MaybeNull]
        public static string Value(bool missing) { Calls++; return missing ? null : "abc"; }
    }
}`
            }
            let libraryTree = CSharpSyntaxTree.ParseText(librarySource, path: "Library.cs")
            let library = CSharpCompilation.Create(
                "Library",
                []SyntaxTree{libraryTree},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            using let image = MemoryStream()
            let libraryEmit = library.Emit(image)
            Assert.True(libraryEmit.Success, string.Join(Environment.NewLine, libraryEmit.Diagnostics))
            let consumerSource = if inheritedContract {
                `
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using Library;
public class Value : Base, IValue
{
    public static int Calls;
    [return: MaybeNull]
    public override string Read() { Calls++; return null; }
}
public static class P
{
    public static void Main()
    {
        IValue value = new Value();
        Base parent = new Value();
        Console.WriteLine(value.Read() == null);
        Console.WriteLine(parent.Read() == null);
        Console.WriteLine(new Value().Read() == null);
        Console.WriteLine(Value.Calls);
    }
}`
            } else {
                `
#nullable disable
using System;
using Library;
public static class P
{
    static string? Read() => Lib.Value(true);
    public static void Main()
    {
        Console.WriteLine(Read() == null);
        Console.WriteLine(Lib.Value(false).Length);
        try { Console.WriteLine(Lib.Value(true).Length); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(Lib.Calls);
    }
}`
            }
            let consumer = CSharpProjectLoader.LoadInMemory(
                [](string, Source string){("Consumer.cs", consumerSource)},
                CSharpProjectLoader
                    .RuntimeReferences()
                    .Append(MetadataReference.CreateFromImage(image.ToArray()))
                    .ToArray(),
                assemblyName: "Native",
                outputKind: OutputKind.ConsoleApplication
            )
            Assert.True(consumer.BoundWithoutErrors, string.Join(Environment.NewLine, consumer.ErrorDiagnostics))
            let document = Assert.Single(consumer.Documents)
            let compilations = if knownSource {
                []CSharpCompilation{library, consumer.Compilation}
            } else {
                []CSharpCompilation{}
            }
            let printed = GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(
                    document,
                    TranslationContext(
                        consumer.Compilation,
                        document.SemanticModel,
                        document.FilePath,
                        compilations,
                        compilations
                    )
                )
            )
            let directory = Path.Combine(AppContext.BaseDirectory, "issue-5951-metadata", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            try {
                let libraryPath = Path.Combine(directory, "Library.dll")
                File.WriteAllBytes(libraryPath, image.ToArray())
                let nativePath = Path.Combine(directory, "Native.dll")
                {
                    using let native = File.Create(nativePath)
                    let result = consumer.Compilation.Emit(native)
                    Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
                }
                File.WriteAllText(
                    Path.Combine(directory, "Native.runtimeconfig.json"),
                    `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
                )
                let expected = LiteralConstructionRuntimeParity.RunDotnet([]string{nativePath})
                Assert.Equal(
                    Encoding.UTF8.GetBytes(
                        string.Join(
                            Environment.NewLine,
                            if inheritedContract {
                                []string{"True", "True", "True", "3"}
                            } else {
                                []string{"True", "3", "null", "3"}
                            }
                        ) +
                            Environment.NewLine
                    ),
                    expected
                )
                let compiler = LiteralConstructionRuntimeParity.FindCompiler()
                if knownSource {
                    let model = library.GetSemanticModel(libraryTree)
                    let libraryPrinted = GSharpPrinter.Print(
                        CSharpToGSharpTranslator().TranslateDocument(
                            LoadedDocument("Library.cs", libraryTree, model),
                            TranslationContext(library, model, "Library.cs", compilations, compilations)
                        )
                    )
                    let libraryGs = Path.Combine(directory, "Library.gs")
                    File.WriteAllText(libraryGs, libraryPrinted)
                    LiteralConstructionRuntimeParity.RunDotnet(
                        []string{
                            compiler,
                            "/target:library",
                            "/targetframework:net10.0",
                            "/out:" + libraryPath,
                            libraryGs
                        },
                        libraryPrinted
                    )
                }
                let gsPath = Path.Combine(directory, "Translated.gs")
                let translatedPath = Path.Combine(directory, "Translated.dll")
                File.WriteAllText(gsPath, printed)
                LiteralConstructionRuntimeParity.RunDotnet(
                    []string{
                        compiler,
                        "/target:exe",
                        "/targetframework:net10.0",
                        "/reference:" + libraryPath,
                        "/out:" + translatedPath,
                        gsPath
                    },
                    printed
                )
                Assert.Equal(expected, LiteralConstructionRuntimeParity.RunDotnet([]string{translatedPath}, printed))
                if inheritedContract {
                    Assert.Contains("func Read() string?", printed)
                    Assert.DoesNotContain("Read()!!", printed)
                } else if knownSource {
                    Assert.Contains("Lib.Value(false)!!.Length", printed)
                } else {
                    Assert.DoesNotContain("Lib.Value(false)!!", printed)
                }
                Assert.DoesNotContain("Lib.Value(true)!!\n", printed)
            } finally {
                Directory.Delete(directory, recursive: true)
            }
        }
    }

    @Fact
    func NullableEnvelopes_AreAssertedOnlyAtActualDereferences() {
        let source = `
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Value(bool missing) { calls++; return missing ? null : Task.FromResult(7); }
    [return: MaybeNull]
    static ValueTask<int> StructValue() => new ValueTask<int>(9);
    public static void Main()
    {
        Console.WriteLine(Value(false).Result);
        Console.WriteLine(Value(false).GetAwaiter().GetResult());
        try { Console.WriteLine(Value(true).Result); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        try { Console.WriteLine(Value(true).GetAwaiter().GetResult()); }
        catch (NullReferenceException) { Console.WriteLine("null"); }
        Console.WriteLine(StructValue().Result);
        var saved = Value(false);
        Console.WriteLine(saved.Result);
        Console.WriteLine(calls);
    }
}`
        for mode in[]NullableContextOptions{NullableContextOptions.Disable, NullableContextOptions.Enable} {
            LiteralConstructionRuntimeParity.AssertMatches(
                if mode == NullableContextOptions.Enable {
                    source.Replace("#nullable disable", "#nullable enable")
                } else {
                    source
                },
                nullableContextOptions: mode,
                expectedOutput: string.Join(Environment.NewLine, []string{"7", "7", "null", "null", "9", "7", "5"}) +
                    Environment.NewLine
            )
        }
    }

    @Fact
    func NullableEnvelopes_ForwardWithoutBorrowingAwaitedResultNullability() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Empty() { calls++; return null; }
    static Task<int> Forward() => Empty();
    static Task<int> Again() => Forward();
    static Task<int> Alias() { var task = Empty(); return task; }
    [return: MaybeNull]
    static Task<string> TextEmpty() => null;
    static Task<string> TextForward() => TextEmpty();
    [return: MaybeNull]
    static Task<T> GenericEmpty<T>() { calls++; return null; }
    static Task<T> GenericForward<T>() => GenericEmpty<T>();
    static Task<int> Fallback() => Empty() ?? Task.FromResult(9);
    public static void Main()
    {
        Console.WriteLine(Again() == null);
        Console.WriteLine(TextForward() == null);
        Console.WriteLine(GenericForward<int>() == null);
        Console.WriteLine(GenericForward<string>() == null);
        Console.WriteLine(Alias() == null);
        Console.WriteLine(Fallback().Result);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "func Forward() Task[int32]?",
                        printed
                    )
                Assert.Contains(
                        "func Again() Task[int32]?",
                        printed
                    )
                Assert.Contains(
                        "func TextForward() Task[string]?",
                        printed
                    )
                Assert.DoesNotContain(
                        "Task[string?]",
                        printed
                    )
                Assert.DoesNotContain(
                        "Empty()!!",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Fallback() Task[int32]?",
                        printed
                    )
            }, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "True", "True", "9", "5"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func KnownSiblingInheritedContracts_AreReadFromTheirSourceDeclarations() {
        AssertMetadataBoundary(knownSource: true, inheritedContract: true)
    }

    @Fact
    func DeclaredTaskEnvelopes_DoNotDependOnTheirResultKind() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public interface IValue
{
    [return: MaybeNull] Task<int> Value();
}
public class TaskValue : IValue
{
    [return: MaybeNull] public Task<int> Value() => null;
}
public static class P
{
    static int calls;
    [return: MaybeNull]
    static Task<int> Number() { calls++; return null; }
    [return: MaybeNull]
    static Task<(string, int)> Tuple() => null;
    [return: MaybeNull]
    static Task<T> Generic<T>() => null;
    [return: MaybeNull]
    static T Identity<T>(T value) => value;
    public static void Main()
    {
        IValue value = new TaskValue();
        Console.WriteLine(Number() == null);
        Console.WriteLine(Tuple() == null);
        Console.WriteLine(Generic<string>() == null);
        Console.WriteLine(Generic<int>() == null);
        Console.WriteLine(value.Value() == null);
        Console.WriteLine(Identity(7));
        Console.WriteLine(calls);
    }
}`, expectedOutput: string.Join(Environment.NewLine, []string{"True", "True", "True", "True", "True", "7", "1"}) +
                Environment.NewLine)
    }

    @Fact
    func TaskEnvelopeAndAwaitedResult_PromoteIndependently() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable disable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    static int calls;
    static async Task<string> Inner()
    {
        calls++;
        await Task.Yield();
        return null;
    }
    [return: MaybeNull]
    static Task<string> Outer() { calls++; return Inner(); }
    [return: MaybeNull]
    static Task<string> Empty() => null;
    static Task<string> ResultOnly() => Inner();
    static async Task<string> AsyncForward() => await Inner();
    public static void Main()
    {
        Console.WriteLine(Empty() == null);
        Console.WriteLine(Outer()!.GetAwaiter().GetResult() == null);
        Console.WriteLine(ResultOnly().GetAwaiter().GetResult() == null);
        Console.WriteLine(AsyncForward().GetAwaiter().GetResult() == null);
        Console.WriteLine(calls);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "func Empty() Task[string]?",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Empty() Task[string?]?",
                        printed
                    )
                Assert.Contains(
                        "func Outer() Task[string?]?",
                        printed
                    )
                Assert.Contains(
                        "func ResultOnly() Task[string?]",
                        printed
                    )
                Assert.DoesNotContain(
                        "func ResultOnly() Task[string?]?",
                        printed
                    )
            }, nullableContextOptions: NullableContextOptions.Disable, expectedOutput: string.Join(
                    Environment.NewLine,
                    []string{"True", "True", "True", "True", "4"}
                ) +
                Environment.NewLine)
    }

    @Fact
    func KnownSiblingMethods_UseSourceContracts_WhileExternalMetadataStaysFixed() {
        AssertMetadataBoundary(knownSource: true)
        AssertMetadataBoundary(knownSource: false)
    }

    @Fact
    func SourceReturnContract_PreservesNullAtNullableSinks() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
public static class P
{
    [return: MaybeNull]
    static string Value() => null;
    public static string? Read() => Value();
    static string? Forward(string? value) => value;
    public static void Main()
    {
        [return: MaybeNull]
        string Local() => null;
        Func<string?> reader = Value;
        string? local = Value();
        Console.WriteLine(Read() == null);
        Console.WriteLine(Forward(local) == null);
        Console.WriteLine(Forward(Value()) == null);
        Console.WriteLine(Local() == null);
        Console.WriteLine(reader() == null);
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "@return:MaybeNull",
                        printed
                    )
                Assert.DoesNotContain(
                        "Value()!!",
                        printed
                    )
            })
    }

    @Fact
    func SourceReturnContract_ChangesOnlyTheReferenceRoot() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
using System.Threading.Tasks;
public static class P
{
    [return: MaybeNull]
    static string[] Missing() => null;
    [return: MaybeNull]
    static string?[] Nested() => new string?[] { null };
    [return: MaybeNull]
    static int Number() => 7;
    [return: MaybeNull]
    static T Reference<T>() where T : class => null;
    [return: MaybeNull]
    static T Identity<T>(T value) => value;
    [return: MaybeNull]
    static T StructIdentity<T>(T value) where T : struct => value;
    [return: MaybeNull]
    static Task<string> Envelope() => null;
    static string Plain() => "plain";
    public static void Main()
    {
        Console.WriteLine(Missing() == null);
        Console.WriteLine(Nested()![0] == null);
        Console.WriteLine(Number());
        Console.WriteLine(Reference<string>() == null);
        Console.WriteLine(Identity(8));
        Console.WriteLine(Identity("value"));
        Console.WriteLine(StructIdentity(9));
        Console.WriteLine(Envelope() == null);
        Console.WriteLine(Plain());
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "func Missing() []?string",
                        printed
                    )
                Assert.Contains(
                        "func Nested() []?string?",
                        printed
                    )
                Assert.Contains(
                        "func Number() int32",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Number() int32?",
                        printed
                    )
                Assert.Contains(
                        "func Reference[T class]() T?",
                        printed
                    )
                Assert.Contains(
                        "func Identity[T](value T) T",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Identity[T](value T) T?",
                        printed
                    )
                Assert.Contains(
                        "func StructIdentity[T struct](value T) T",
                        printed
                    )
                Assert.Contains(
                        "func Envelope() Task[string]?",
                        printed
                    )
                Assert.DoesNotContain(
                        "Task[string?]",
                        printed
                    )
                Assert.Contains(
                        "func Plain() string",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Plain() string?",
                        printed
                    )
            })
    }

    @Fact
    func SourceReturnContract_StaysAlignedWithInheritedSourceSignatures() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;
public interface IValue
{
    [return: MaybeNull]
    string Read();
}
public abstract class Base
{
    [return: MaybeNull]
    public abstract string Read();
}
public class Value : Base, IValue
{
    [return: MaybeNull]
    public override string Read() => null;
}
public class InheritedValue : Base, IValue
{
    public override string Read() => "value";
}
public static class P
{
    public static void Main()
    {
        IValue contract = new Value();
        Base parent = new Value();
        Console.WriteLine(contract.Read() == null);
        Console.WriteLine(parent.Read() == null);
        Console.WriteLine(new Value().Read() == null);
        Console.WriteLine(new InheritedValue().Read());
    }
}`, verifyTranslation: (
                printed string
            ) -> {
                Assert.Contains(
                        "func Read() string?",
                        printed
                    )
                Assert.Contains(
                        "func Read() string? -> \"value\"",
                        printed
                    )
                Assert.DoesNotContain(
                        "Read()!!",
                        printed
                    )
            })
    }

    @Fact
    func SourceReturnContract_DoesNotRepaintImportedOrUnrelatedAttributes() {
        LiteralConstructionRuntimeParity.AssertMatches(`
#nullable enable
namespace Other
{
    public static class Source
    {
        [return: System.Diagnostics.CodeAnalysis.MaybeNull]
        public static string Value() => null;
    }
    public sealed class MaybeNullAttribute : System.Attribute { }
    public static class P
    {
        [return: MaybeNull]
        public static string Value() => "value";
        public static void Main()
        {
            System.Console.WriteLine(Source.Value() == null);
            System.Console.WriteLine(Value());
            Library.IRequired required = new ImportedContract();
            System.Console.WriteLine(required.Read());
            System.Console.WriteLine(new CovariantValue().Covariant());
        }

    }
    public class ImportedContract : Library.IRequired
    {
        [return: System.Diagnostics.CodeAnalysis.MaybeNull]
        public string Read() => "value";
    }
    public class CovariantValue : Library.RequiredBase
    {
        [return: System.Diagnostics.CodeAnalysis.MaybeNull]
        public override string Covariant() => "covariant";
    }
}
`, verifyTranslation: (
                printed string
            ) -> {
                if printed
                    .Contains(
                        "shared class Source"
                    ) {
                    Assert.Contains(
                            "func Value() string? -> nil",
                            printed
                        )
                    Assert.Contains(
                            "func Value() string -> \"value\"",
                            printed
                        )
                    Assert.Contains(
                            "func Covariant() string -> \"covariant\"",
                            printed
                        )
                }
                Assert.Contains(
                        "func Read() string",
                        printed
                    )
                Assert.DoesNotContain(
                        "func Read() string?",
                        printed
                    )
            }, librarySource: `
#nullable enable
namespace Library
{
    public interface IRequired { string Read(); }
    public class RequiredBase { public virtual object Covariant() => new object(); }
}
`)
    }
}
