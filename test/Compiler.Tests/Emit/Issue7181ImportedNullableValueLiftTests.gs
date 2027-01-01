package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import Xunit

class Issue7181ImportedNullableValueLiftTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func ObliviousValueLiftsMaterializeTheWrapperAtImportedCallSites(mode MetadataModelMode, explicitReferences bool) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = Path.Combine(fixture.Directory, "ObliviousLift.dll")
        let source = `#nullable disable
using System.Collections.Generic;
using System.Threading.Tasks;
namespace ObliviousLift;
public struct Box<T> { public T Value; public int Number; }
public static class Api {
    public static Box<string> Box() => new Box<string> { Value = "a", Number = 7 };
    public static ValueTask<string> Task() => new ValueTask<string>("task");
    public static KeyValuePair<string, string> Pair() => new KeyValuePair<string, string>("k", "pair");
}
`
        let compilation = CSharpCompilation.Create(
            "ObliviousLift",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
            ReferenceClosure
                .RefPackAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let emitted = compilation.Emit(producer)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let refs = fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray()
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Threading.Tasks
import ObliviousLift
let box Box[string]? = Api.Box()
let task ValueTask[string]? = Api.Task()
let boxes = List[Box[string]?]()
boxes.Add(Api.Box())
let pairs = Dictionary[int32, KeyValuePair[string, string]?]()
pairs[1] = Api.Pair()
pairs.Add(2, Api.Pair())
Console.WriteLine(box!!.Number)
Console.WriteLine(task!!.Result)
Console.WriteLine(boxes[0]!!.Number)
Console.WriteLine(pairs[1]!!.Value)
Console.WriteLine(pairs[2]!!.Value)
`, "ObliviousValueLifts", true, refs)
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal("7\ntask\n7\npair\npair\n".ReplaceLineEndings(Environment.NewLine), fixture.Run(program))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func LiftingAnImportedValuePreservesNestedNullability(mode MetadataModelMode, explicitReferences bool) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`#nullable enable
using System.Threading.Tasks;
namespace ImportedTasks;
public sealed class It { }
public static class Api {
    public static ValueTask<It?> Fetch() => default;
}
`, "ImportedTasks", explicitReferences: explicitReferences)
        let refs = fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray()
        let imports = `import System
import System.Threading.Tasks
import ImportedTasks
`
        let program = fixture.Compile(imports + `func Pass() ValueTask[It?]? -> Api.Fetch()
let direct ValueTask[It?]? = Api.Fetch()
let source ValueTask[It?] = Api.Fetch()
let stored ValueTask[It?]? = source
Console.WriteLine(direct != nil && stored != nil && Pass() != nil)
`, "ImportedNullableValueLift", true, refs)
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal("True" + Environment.NewLine, fixture.Run(program))

        let (code, diagnostics) = fixture.TryCompile(
            imports + "let wrong ValueTask[It]? = Api.Fetch()",
            "ImportedInvariantValueLift",
            true,
            refs
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0155", diagnostics)
        Assert.DoesNotContain("GS9998", diagnostics)
    }
}
