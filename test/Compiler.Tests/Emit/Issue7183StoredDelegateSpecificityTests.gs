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
        public string RT(Action<List<T>> callback) => "string";
        public int RT(object callback) => -1;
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
        var oracleCode = `using System;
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
`
        for element in[]string{"string", "int", "object"} {
            oracleCode += `{
    var calls = 0;
    Action<IEnumerable<ELEMENT>> wide = _ => calls++;
    Action<List<ELEMENT>> narrow = _ => { };
    var slots = new Slots<ELEMENT>();
    Console.WriteLine(slots.Wide(wide));
    Console.WriteLine(calls);
    Console.WriteLine(slots.RT(wide));
    Console.WriteLine(slots.Negative(narrow));
    Console.WriteLine(slots.Named(wide));
}
`.Replace("ELEMENT", element)
        }
        let oracle = fixture.CompileCSharpExecutable(oracleCode + Slots, "StoredDelegateOracle")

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
        var consumerCode = `import System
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
`
        for element in[]string{"string", "int32", "object"} {
            consumerCode += `{
    var calls = 0
    let wide (IEnumerable[ELEMENT]) -> void = (_ IEnumerable[ELEMENT]) -> { calls++ }
    let narrow (List[ELEMENT]) -> void = (_ List[ELEMENT]) -> {}
    let slots = Slots[ELEMENT]()
    Console.WriteLine(slots.Wide(wide))
    Console.WriteLine(calls)
    Console.WriteLine(slots.RT(wide))
    Console.WriteLine(slots.Negative(narrow))
    Console.WriteLine(slots.Named(wide))
}
`.Replace("ELEMENT", element)
        }
        consumerCode += `let ambiguous (IEnumerable[string]) -> void = (_ IEnumerable[string]) -> {}
Console.WriteLine(Slots[string]().Ambiguous(ambiguous))
`
        let program = fixture.Compile(
            consumerCode,
            "StoredDelegateSpecificity",
            true,
            fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray()
        )
        IlVerifier.Verify(program, []string{producer})
        File.Copy(
            Path.ChangeExtension(program, ".runtimeconfig.json"),
            Path.ChangeExtension(oracle, ".runtimeconfig.json")
        )
        let expected = fixture.Run(oracle)
        let generic = "delegate\n1\nobject\nobject\n"
        let closed = "delegate\n1\nstring\nobject\nobject\n"
        let framework = closed + closed + closed
        Assert.Equal(generic + framework, expected)
        Assert.Equal(generic + "object\n" + framework + "object\n", fixture.Run(program))
    }
}
