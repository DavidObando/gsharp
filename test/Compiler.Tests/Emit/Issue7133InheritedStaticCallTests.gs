package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7133InheritedStaticCallTests {
    @Fact
    func BareCallsRankStaticAndInstanceCandidatesTogether() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace InheritedCalls {
public abstract class Root {
    protected static string Pick(int a, int b = 8) => $"static:{a + b}";
    public static string Match(int n) => "static";
    public static string Pack(params int[] elements) => $"count:{elements.Length}";
    public static string Only(int a, int b) => $"root:{a + b}";
}
public abstract class Middle : Root {
    public string Pick(string x) => "instance:" + x;
    public string Match(string s) => "instance";
    public string Pack(string s) => "instance";
    public static string Only(string s) => "near-static";
    public static string Same(int x) => "same-static";
    public string Same(object x) => "same-instance";
}
public abstract class Top : Middle {}
public abstract class GenericBase<T> {
    public static string Pick(T x, int n) => typeof(T).Name;
    public string Pick(string x) => "instance";
}
}
`, "InheritedCalls")
        let program = fixture.Compile(`import System
import System.IO
import InheritedCalls
class Derived : Top {
    shared { func StaticCall() string -> Pick(1, 2) }
    func M() string {
        let later = () -> Pick(b: 2, a: 3)
        let group (int32, int32) -> string = Pick
        let instanceGroup (string) -> string = Pick
        return later() + "/" + instanceGroup("x") + "/" + Match(1) + "/" + Match("x") + "/" +
            Pack(1, 2, 3) + "/" + group(1, 4) + "/" + Same(1) + "/" + Same("x") + "/" + Only(1, 2)
    }
}
class Stream : MemoryStream {
    func Check(x object?) bool -> Equals(x, "r")
}
open class SourceBetween : Top {
    func Match(x bool) string -> "source"
}
class ThroughSource : SourceBetween {
    func M() string -> Match(1) + "/" + Match(true)
}
class Item {}
class ThroughGeneric : GenericBase[Item] {
    func M() string {
        let group (Item, int32) -> string = Pick
        return Pick(Item(), 1) + "/" + group(Item(), 2)
    }
}
Console.WriteLine(Derived().M())
Console.WriteLine(Derived.StaticCall())
Console.WriteLine(Stream().Check("r"))
Console.WriteLine(ThroughSource().M())
Console.WriteLine(ThroughGeneric().M())
`, "InheritedStaticCalls", true, "/r:" + api)
        IlVerifier.Verify(program, []string{api})
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "static:5/instance:x/static/instance/count:3/static:5/same-static/same-instance/root:3\nstatic:3\nTrue\nstatic/source\nItem/Item\n"
                    .ReplaceLineEndings(Environment.NewLine)
            ),
            fixture.RunBytes(program)
        )
        let (code, output) = fixture.TryCompile(`import InheritedCalls
class Derived : Top {
    func M() string -> this.Match(1)
}
`, "ExplicitReceiver", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0154", output)
    }
}
