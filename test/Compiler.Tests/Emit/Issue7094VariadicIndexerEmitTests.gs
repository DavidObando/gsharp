package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.IO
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
class OptionalHead {
    var Last int32 = 0
    prop this[x int32, y int32 = 5, p ...int32] int32 {
        get -> x * 100 + y * 10 + p.Length
        set { Last = x * 100 + y * 10 + p.Length + value }
    }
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
let optional = OptionalHead()
Console.WriteLine(optional[1])
optional[1] = 2
Console.WriteLine(optional.Last)
Console.WriteLine(optional[1, 2, 3])
`, "SourceVariadicIndexer", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "1\n3\n2\n37\n19\n12\nnormal\n1\n10\n12\n150\n152\n121\n".ReplaceLineEndings(Environment.NewLine)
            ),
            fixture.RunBytes(program)
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func VariadicIndexersExposeParamsToConsumers(useReference bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let referenceDirectory = Path.Combine(fixture.Directory, "ref")
        Directory.CreateDirectory(referenceDirectory)
        let reference = Path.Combine(referenceDirectory, "IndexerApi.dll")
        let library = fixture.Compile(`package IndexerApi
import System.Collections.Generic
public interface IView {
    prop this[p ...int32] int32 { get; set; }
}
public abstract class Base {
    public abstract prop this[p ...List[int32]] int32 { get; set; }
}
public class Box : IView {
    public var Last int32 = 0
    public prop this[p ...int32] int32 {
        get -> p.Length
        set { Last = p.Length * 10 + value }
    }
}
public class Derived : Base {
    public var Last int32 = 0
    public override prop this[p ...List[int32]] int32 {
        get -> p.Count
        set { Last = p.Count * 10 + value }
    }
}
`, "IndexerApi", false, "/refout:" + reference)
        let contract = if useReference { reference } else { library }
        let program = fixture.Compile(`import System
import IndexerApi
let box = Box()
box[1, 2] = 5
Console.WriteLine(box.Last)
Console.WriteLine(box[1, 2, 3])
let view IView = box
view[7] = 9
Console.WriteLine(box.Last)
Console.WriteLine(view[7])
let derived = Derived()
let basis Base = derived
basis[1, 2] = 5
Console.WriteLine(derived.Last)
Console.WriteLine(basis[1, 2, 3])
`, "UseImportedVariadicIndexer", true, "/r:" + contract)
        let client = fixture.CompileCSharp(`public static class Client {
    public static int ReadAndWrite() {
        var box = new IndexerApi.Box();
        box[1, 2] = 5;
        IndexerApi.IView view = box;
        view[7] = 9;
        var derived = new IndexerApi.Derived();
        IndexerApi.Base basis = derived;
        basis[1, 2] = 5;
        return box.Last + box[1, 2, 3] + view[7] + derived.Last + basis[1, 2, 3];
    }
}
`, "VariadicIndexerCsConsumer", contract)
        IlVerifier.Verify(library)
        IlVerifier.Verify(program, additionalReferences: []string{library})
        IlVerifier.Verify(client, additionalReferences: []string{library})
        Assert.Equal(
            Encoding.UTF8.GetBytes("25\n3\n19\n1\n25\n3\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
