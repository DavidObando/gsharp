package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import Xunit

class Issue7183StoredDelegateSpecificityTests {
    private const Slots string = `
namespace StoredDelegateRanking {
    using System;
    using System.Collections.Generic;
    public delegate void Consumer<in T>(T value);
    public sealed class Slots<T> {
        public string Wide(Action<List<T>> callback) {
            callback(new List<T>());
            return "delegate";
        }
        public string Wide(object callback) => "object";
        public string Named(Consumer<List<T>> callback) => "named";
        public string Named(object callback) => "object";
        public string Negative(Action<IEnumerable<T>> callback) => "delegate";
        public string Negative(object callback) => "object";
        public string Ambiguous(Action<List<T>> callback) => "list";
        public string Ambiguous(Action<HashSet<T>> callback) => "set";
        public string Ambiguous(object callback) => "object";
    }
}
`

    @Theory
    @InlineData(false)
    @InlineData(true)
    func OnlyTheProvenNaturalDelegateBeatsObject(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let oracle = fixture.CompileCSharpExecutable(`using System;
using System.Collections.Generic;
using StoredDelegateRanking;
static void Probe<T>() {
    var calls = 0;
    Action<IEnumerable<T>> wide = _ => calls++;
    Action<List<T>> narrow = _ => { };
    var slots = new Slots<T>();
    Console.WriteLine(slots.Wide(wide));
    Console.WriteLine(calls);
    Console.WriteLine(slots.Negative(narrow));
    Console.WriteLine(slots.Named(wide));
}
Probe<string>();
` + Slots, "StoredDelegateOracle")

        let producer = Path.Combine(fixture.Directory, "StoredDelegateRanking.dll")
        let compilation = CSharpCompilation.Create(
            "StoredDelegateRanking",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(Slots)},
            ReferenceClosure
                .RefPackAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let emitted = compilation.Emit(producer)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let ambiguous = compilation.AddSyntaxTrees(CSharpSyntaxTree.ParseText(`
using System;
using System.Collections.Generic;
using StoredDelegateRanking;
static class Probe {
    public static string Call<T>(Action<IEnumerable<T>> value) => new Slots<T>().Ambiguous(value);
}
`))
        Assert.Contains(ambiguous.GetDiagnostics(), diagnostic -> diagnostic.Id == "CS0121")
        let program = fixture.Compile(`import System
import System.Collections.Generic
import StoredDelegateRanking

func Probe[T](value T) {
    var calls = 0
    let wide (IEnumerable[T]) -> void = (_ IEnumerable[T]) -> { calls++ }
    let narrow (List[T]) -> void = (_ List[T]) -> {}
    let slots = Slots[T]()
    Console.WriteLine(slots.Wide(wide))
    Console.WriteLine(calls)
    Console.WriteLine(slots.Negative(narrow))
    Console.WriteLine(slots.Named(wide))
    Console.WriteLine(slots.Ambiguous(wide))
}
Probe("anchor")
`, "StoredDelegateSpecificity", true, fixture
            .ReferencePackArguments(explicitReferences)
            .Append("/r:" + producer)
            .ToArray())
        IlVerifier.Verify(program, []string{producer})
        File.Copy(
            Path.ChangeExtension(program, ".runtimeconfig.json"),
            Path.ChangeExtension(oracle, ".runtimeconfig.json")
        )
        let expected = fixture.Run(oracle)
        Assert.Equal("delegate\n1\nobject\nobject\n", expected)
        Assert.Equal(expected + "object\n", fixture.Run(program))
    }
}
