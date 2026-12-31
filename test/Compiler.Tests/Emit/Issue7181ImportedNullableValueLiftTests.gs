package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Linq
import Xunit

class Issue7181ImportedNullableValueLiftTests {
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
`, "ImportedTasks")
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
