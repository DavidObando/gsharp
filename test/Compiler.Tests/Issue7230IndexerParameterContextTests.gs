// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import Xunit

class Issue7230IndexerParameterContextTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func IndexParametersUseTheirAccessorContext(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let library = Path.Combine(fixture.Directory, "ContextLibrary.dll")
        let contract = CSharpCompilation
            .Create("ContextLibrary", []SyntaxTree{CSharpSyntaxTree.ParseText(`
#nullable enable
namespace ContextLibrary;
public class PlainMap {
    public string A = "";
    public string B = "";
    public string C { get; set; } = "";
    public string this[string? first, string? second] => second is null ? "plain" : "";
}
public class Map<T> where T : class {
    public string A = "";
    public string B = "";
    public string C { get; set; } = "";
    public string this[T? key] => key is null ? "one" : "";
    public string this[string? first, T? second] => second is null ? "two" : "";
}
public class Sink {
    public string A = "";
    public string B = "";
    public string C { get; private set; } = "";
    public string this[string? key] { set => C = key ?? value; }
}
`)}, pack.Select(
                (path string) -> MetadataReference.CreateFromFile(path)
            ), CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .Emit(library)
        Assert.True(contract.Success, string.Join("\n", contract.Diagnostics))
        let refs = pack.Select(path -> "/r:" + path).Append("/r:" + library).ToArray()
        let exe = fixture.Compile(`import System
import ContextLibrary
let plain = PlainMap()
Console.WriteLine(plain["a", nil])
let lookup = Map[string]()
Console.WriteLine(lookup[nil])
Console.WriteLine(lookup["a", nil])
let sink = Sink()
sink[nil] = "set"
Console.WriteLine(sink.C)
`, "accessor-context", true, refs)
        Assert.Equal("plain\none\ntwo\nset\n", fixture.Run(exe))
    }
}
