package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7133InheritedStaticCallTests {
    @Fact
    func ApplicableSourceInstanceHidesImportedStaticInSharedContext() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Imported { public static string F() => "imported"; }
}
`, "BareLookup")
        let (code, output) = fixture.TryCompile(`import BareLookup
open class SourceBase : Imported { func F() string -> "instance" }
class Derived : SourceBase {
    shared { func Go() string -> F() }
}
`, "MissingReceiver", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0130", output)
    }

    @Fact
    func BareLookupPreservesApplicableOverloadsAndLexicalPrecedence() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Mixed {
    public static string F(object x) => "static";
    public string F(int x) => "instance";
    public static string O(string s, out int x) { x = 9; return "out"; }
    public string O(string s) => "ordinary";
    public static string Label(object x) => "imported";
    public string Label(int x) => "instance";
}
public class Optional {
    public string F(int x = 7) => "optional";
    public static string F(params int[] xs) => "params";
}
public class HidesOptional : Optional {
    public new string F(int x) => "required";
}
public class HideRoot { public string F() => "instance"; }
public class HideMiddle : HideRoot { public new static string F() => "middle"; }
public class HideLeaf : HideMiddle { public static string F(string a, object b) => "leaf"; }
public class VirtualBase {
    public virtual string F(object x) => "base";
    public static string F(int x, int y) => "static";
}
public class VirtualMiddle : VirtualBase { public override string F(object x) => "override"; }
}
`, "BareLookup")
        let program = fixture.Compile(`import System
import System.IO
import BareLookup
func Label(x int32) string -> "package"
class FromStatic : Mixed {
    shared {
        func Go() string -> F(5)
        func Closure() string {
            let f = () -> F(5)
            return f()
        }
    }
}
class FromInitializer : Mixed { var Result string = F(5) }
class FromOut : Mixed {
    func Go() string {
        let result = O("s", out var q)
        return result + q.ToString() + O("s", out _)
    }
    func Package() string -> Label(1)
}
class FromOptional : HidesOptional { func Go() string -> F() }
class FromHidden : HideLeaf { func Go() string -> F("a", 1) }
class FromOverride : VirtualMiddle { func Go() string -> F("a") }
open class SourceBase : MemoryStream {
    shared {
        func Equals(a string, b string) bool -> true
        func Write(s string) string -> "W" + s
    }
}
class SourceDerived : SourceBase {
    func Go() bool -> Equals("a", "b")
    func WriteIt() string -> Write("a")
    func Group() bool {
        let f (string, string) -> bool = Equals
        return f("a", "b")
    }
}
class Outer {
    shared { func Equals(a string, b string) bool -> false }
    class Inner : MemoryStream { func Go() bool -> Equals("a", "a") }
}
Console.WriteLine(FromStatic.Go() + "/" + FromStatic.Closure() + "/" + FromInitializer().Result)
Console.WriteLine(FromOut().Go() + "/" + FromOut().Package())
Console.WriteLine(FromOptional().Go() + "/" + FromHidden().Go())
Console.WriteLine(SourceDerived().Go() && SourceDerived().Group())
Console.WriteLine(SourceDerived().WriteIt())
Console.WriteLine(Outer.Inner().Go())
Console.WriteLine(FromOverride().Go())
`, "BareLookupReview", true, "/r:" + api)
        IlVerifier.Verify(program, []string{api})
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "static/static/static\nout9out/package\noptional/leaf\nTrue\nWa\nFalse\noverride\n".ReplaceLineEndings(
                    Environment.NewLine
                )
            ),
            fixture.RunBytes(program)
        )
    }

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
