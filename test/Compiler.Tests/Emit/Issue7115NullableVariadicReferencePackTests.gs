package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.IO
import System.Linq
import System.Text
import Xunit

class Issue7115NullableVariadicReferencePackTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ExplicitReferencesPreserveNullableImportedArrayElements(mode MetadataModelMode) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Path.Combine(AppContext.BaseDirectory, "net10-refpack", "ref", "net10.0")
        Assert.True(Directory.Exists(referenceDirectory), "Missing staged .NET 10 reference pack.")
        let references = Directory
            .EnumerateFiles(referenceDirectory, "*.dll")
            .OrderBy((path string) -> path, StringComparer.Ordinal)
            .Select((path string) -> "/reference:" + path)
            .ToArray()
        let program = fixture.Compile(`import System
func D(xs ...DateTime?) int32 -> xs.Length
func T(xs ...TimeSpan?) TimeSpan? -> xs[0]
func G(xs ...Guid?) Guid? -> xs[0]
let day = DateTime(2000, 1, 1)
let values = []DateTime?{nil, day}
Console.WriteLine(D() == 0 && D(day, nil) == 2 && D(values) == 2)
Console.WriteLine(values[0] == nil && values[1] == day)
Console.WriteLine(T(TimeSpan.FromSeconds(1)) == TimeSpan.FromSeconds(1) && T(default) == nil)
Console.WriteLine(G(Guid.Empty) == Guid.Empty && G(nil) == nil)
`, "NullableVariadicReferencePack", true, references)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
