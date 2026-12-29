package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Text
import Xunit

class Issue7133InheritedStaticCallTests {
    @Fact
    func PackageFunctionPrecedesAnImportedStaticDuringRecovery() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Imported { public string F(string s) => "instance"; public static string F(object a, object b) => "imported"; }
}
`, "BareLookup")
        let output = fixture.Compile(`import System
import BareLookup
func F(a string, b string) string -> "package"
class Derived : Imported { func Go() string -> F("a", "b") }
Console.WriteLine(Derived().Go())
`, "RecoveredPackageCall", true, "/r:" + api)
        Assert.Equal(Encoding.UTF8.GetBytes("package" + Environment.NewLine), fixture.RunBytes(output))
    }

    @Theory
    @InlineData("5")
    @InlineData("o")
    func ACallCannotRecoverAnotherCallsLambdaDiagnostic(argument string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        for baseClause in[]string{"", " : Exception"} {
            let (code, output) = fixture.TryCompile("import System\nclass W" + baseClause + `
 {
    func Len(s string) string -> s.Length.ToString()
    func Run(f (string) -> string) string -> f("s")
    func Go(o object) string -> Run((z) -> Len(` + argument + "))\n}\n", "BodyError", false)
            Assert.NotEqual(0, code)
            Assert.Equal(1, output.Split("error GS0154", StringSplitOptions.None).Length - 1)
            Assert.Contains("Len(" + argument + ")", output)
            Assert.DoesNotContain("GS9998", output)
        }
    }

    @Fact
    func RecoveryDoesNotReplaceAnUnboundLambdaBodyErrorWithAmbiguity() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`using System;
namespace BareLookup {
public class Imported {
    public string Pick(Func<string,string> f) => f("s");
    public string Pick(Func<int,string> f) => f(1);
}
}
`, "BareLookup")
        let (code, diagnostics) = fixture.TryCompile(`import BareLookup
class Derived : Imported {
    func Go() string -> Pick((z) -> Undefined(z))
}
`, "MissingLambdaBodyCall", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0130", diagnostics)
        Assert.DoesNotContain("error GS0160", diagnostics)
    }

    @Fact
    func NestedRecoveryUsesTheSelectedLambdaTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let output = fixture.Compile(`import System
import System.Text.RegularExpressions
class R : Regex {
    init() : base("a") {}
    func Go() string -> Replace("aab", "a", (m) -> Replace(m.Value, "a", "c"))
}
Console.WriteLine(R().Go())
`, "RecursiveRegexRecovery", true)
        IlVerifier.Verify(output)
        Assert.Equal(Encoding.UTF8.GetBytes("ccb" + Environment.NewLine), fixture.RunBytes(output))
    }

    @Fact
    func NestedRecoveryParticipatesInApplicableDelegateOverloads() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`using System;
namespace BareLookup {
public class B {
    public string G(string s) => "Gi:" + s;
    public static string G(int i) => "Gs:" + i;
    public string L(string s) => s;
    public static string L(Func<int,string> f, int k) => "Lg" + f(k);
    public string F(Func<int> f) => "value";
    public static string F(Action f) { f(); return "action"; }
}
public static class Q {
    public static string Op(Func<int,string> f) => "int>" + f(3);
    public static string Op(Func<string,string> f, int k = 1) => "str>" + f("s");
    public static string Pk(Func<int,string> f) => "int>" + f(3);
    public static string Pk(Func<string,string> f) => "str>" + f("s");
}
}
`, "BareLookup")
        let output = fixture.Compile(`import System
import BareLookup
class W : B {
    func Go() string -> Q.Op((x) -> G(x))
    func Nested() string -> L((x) -> G(x), 3)
    func Action() string -> F(() -> {})
}
Console.WriteLine(W().Go())
Console.WriteLine(W().Nested())
Console.WriteLine(W().Action())
`, "DelegateOverloads", true, "/r:" + api)
        IlVerifier.Verify(output, []string{api})
        Assert.Equal(
            Encoding.UTF8.GetBytes("int>Gs:3\nLgGs:3\naction\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(output)
        )
        let (code, diagnostics) = fixture.TryCompile(`import BareLookup
class W : B { func Go() string -> Q.Pk((x) -> G(x)) }
`, "DelegateAmbiguity", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Equal(1, diagnostics.Split("error GS0160", StringSplitOptions.None).Length - 1)
    }

    @Fact
    func BareLookupRecoversOnlyAfterAnInapplicableCall() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Mixed {
    public static string F(object x) => "static";
    public string F(int x) => "instance";
    public static string O(string s, out int x) { x = 9; return "out"; }
    public string O(string s) => "ordinary";
    public string G(long n) => "instance";
    public static string G<T>(System.Collections.Generic.List<T> values, int n) => typeof(T).Name;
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
public class ImportedInstance { public string F(object x, params object[] tail) => "imported"; }
}
`, "BareLookup")
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.IO
import BareLookup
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
    func Generic() string -> G[int32](List[int32](), 1)
}
class FromOptional : HidesOptional { func Go() string -> F() }
class FromHidden : HideLeaf { func Go() string -> F("a", 1) }
class FromOverride : VirtualMiddle { func Go() string -> F("a") }
open class SourceHider : ImportedInstance {
    protected func F(x int64) string -> "source instance"
    shared { func F(x string) string -> "source static" }
}
class FromSourceHider : SourceHider { func Go() string -> F(x: "s") }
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
Console.WriteLine(FromOut().Go())
Console.WriteLine(FromOut().Generic())
Console.WriteLine(FromOptional().Go() + "/" + FromHidden().Go())
Console.WriteLine(SourceDerived().Go() && SourceDerived().Group())
Console.WriteLine(SourceDerived().WriteIt())
Console.WriteLine(Outer.Inner().Go())
Console.WriteLine(FromOverride().Go())
Console.WriteLine(FromSourceHider().Go())
`, "BareLookupReview", true, "/r:" + api)
        IlVerifier.Verify(program, []string{api})
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "static/static/static\nout9out\nInt32\noptional/leaf\nTrue\nWa\nFalse\noverride\nsource static\n"
                    .ReplaceLineEndings(Environment.NewLine)
            ),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func BareCallsPreserveMainSelectionsAndRecoverUnconsideredMethods() {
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
                "static:5/instance:x/static/instance/count:3/static:5/same-instance/same-instance/root:3\nstatic:3\nTrue\nstatic/source\nItem/Item\n"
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

    @Fact
    func ExistingScopesAndOverrideSlotsDoNotChange() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let output = fixture.Compile(`import System
import System.IO
func Tag(x int32) string -> "package"
func SharedTag(x int32) string -> "package"
open class Base : Exception {
    open func Pick(x object) string -> "base.object"
    func Pick(x int32) string -> "base.int"
    func Tag(x int32) string -> "base"
    open func Select(x string) string -> "base.instance"
    shared { func Select(x object) string -> "base.static" }
}
class Derived : Base {
    override func Pick(x object) string -> "derived.object"
    override func Select(x string) string -> "derived.instance"
    func SharedTag(x int32) string -> "instance"
    func Picks() string -> Pick(1) + "/" + Tag(1)
    shared { func SharedPicks() string -> SharedTag(1) + "/" + Select("a") }
}
class Outer {
    shared { func WriteByte(x uint8) { Console.WriteLine("outer") } }
    class Inner : MemoryStream { func Go() { WriteByte(7) } }
}
let stream = Outer.Inner()
stream.Go()
Console.WriteLine(stream.Length)
Console.WriteLine(Derived().Picks())
Console.WriteLine(Derived.SharedPicks())
`, "ExistingLookup", true)
        IlVerifier.Verify(output)
        Assert.Equal(
            Encoding.UTF8.GetBytes("1\nbase.int/base\npackage/base.static\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(output)
        )
    }

    @Fact
    func DeferredLambdaRequiresADelegateParameter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Root { public static int F(string s, System.Func<string,int> f) => f(s); }
public class Base : Root { public static int F(params object[] args) => -1; }
}
`, "BareLookup")
        let output = fixture.Compile(`import System
import BareLookup
class Derived : Base { func Go() int32 -> F("abc", (x) -> x.Length) }
Console.WriteLine(Derived().Go())
`, "DelegateTargetOnly", true, "/r:" + api)
        IlVerifier.Verify(output, []string{api})
        Assert.Equal(Encoding.UTF8.GetBytes("3" + Environment.NewLine), fixture.RunBytes(output))
    }

    @Fact
    func NearerInstanceTierDoesNotExposeAFartherStatic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace BareLookup {
public class Root { public static string F(double x) => "static"; }
public class Middle : Root {}
public class Near : Middle { public string F(object x) => "instance"; }
public class Other : Middle { public string F(string x, int y) => "other"; }
}
`, "BareLookup")
        let (code, output) = fixture.TryCompile(`import BareLookup
class ImportedChild : Near { shared { func Go() string -> F(2.5) } }
class SourceChild : Other {
    func F(x object) string -> "instance"
    shared { func Go() string -> F(2.5) }
}
`, "UnavailableReceiver", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Equal(2, output.Split("error GS0130", StringSplitOptions.None).Length - 1)
    }

    @Fact
    func RecoveryDoesNotBypassTheNearerNullSafetyDiagnostic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable enable
namespace BareLookup {
public class Imported { public static string F(string? value) => "imported"; }
}
`, "BareLookup")
        let (code, output) = fixture.TryCompile(`import BareLookup
class Derived : Imported {
    func F() string -> "instance"
    shared { func F(value string, tail ...string) string -> "source" }
    func Go() string -> F(nil)
}
`, "UnsafeNullArgument", false, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0154", output)
    }
}
