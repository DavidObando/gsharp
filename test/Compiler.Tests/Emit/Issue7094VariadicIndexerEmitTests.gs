package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7094VariadicIndexerEmitTests {
    @Fact
    func SourceIndexerPacksAndForwardsArgumentsForReadsAndWrites() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
interface IView {
    prop this[p ...int32] int32 { get; set; }
}
open class Base {
    open prop this[p ...int32] int32 -> p.Length
}
class Derived : Base {
    override prop this[p ...int32] int32 -> 10 + p.Length
}
class Box : IView {
    var Last int32 = 0
    prop this[p ...int32] int32 {
        get -> p.Length
        set { Last = p.Length * 10 + value }
    }
}
class Overloads {
    prop this[a object, b object, tag int32 = 0] string -> "normal"
    prop this[a object, b ...object] string -> "expanded"
}
class WithHead {
    prop this[x int32, p ...List[int32]] int32 -> x * 10 + p.Count
}
func Read[T IView](view T) int32 -> view[7]
let box = Box()
let view IView = box
let basis Base = Derived()
let a = []int32{1, 2}
Console.WriteLine(view[7])
Console.WriteLine(box[1, 2, 3])
Console.WriteLine(box[a])
view[1, 2, 3] = 7
Console.WriteLine(box.Last)
box[7] = 9
Console.WriteLine(box.Last)
Console.WriteLine(basis[1, 2])
Console.WriteLine(Overloads()[1, 2])
Console.WriteLine(Read(box))
Console.WriteLine(WithHead()[1])
Console.WriteLine(WithHead()[1, 2, 3])
`, "SourceVariadicIndexer", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes("1\n3\n2\n37\n19\n12\nnormal\n1\n10\n12\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func VariadicIndexersExposeParamArrayToClrConsumers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.Compile(`package IndexerApi
public class Box {
    public var Last int32 = 0
    public prop this[p ...int32] int32 {
        get -> p.Length
        set { Last = p.Length * 10 + value }
    }
}
`, "IndexerApi", false)
        let program = fixture.Compile(`import System
import IndexerApi
let box = Box()
box[1, 2] = 5
Console.WriteLine(box.Last)
Console.WriteLine(box[1, 2, 3])
`, "UseImportedVariadicIndexer", true, "/r:" + library)
        let client = fixture.CompileCSharp(`public static class Client {
    public static int ReadAndWrite() {
        var box = new IndexerApi.Box();
        box[1, 2] = 5;
        return box.Last + box[1, 2, 3];
    }
}
`, "VariadicIndexerCsConsumer", library)
        IlVerifier.Verify(library)
        IlVerifier.Verify(program, additionalReferences: []string{library})
        IlVerifier.Verify(client, additionalReferences: []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("25\n3\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
