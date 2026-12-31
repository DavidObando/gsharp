package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System.Linq
import Xunit

class Issue6994DeclaringTierOverloadTests {
    @Fact
    func ASpanThatCannotCrossSuspensionDoesNotHideTheArrayOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`using System;
namespace SpanTier6994;
public class A { public string F(int[] a, int n) => "base"; }
public class B : A { public string F(ReadOnlySpan<int> a, int n) => "derived"; }
public static class Witness { public static string Sync() => new B().F(new int[] { 1 }, 1); }
`, "SpanTier6994")
        let program = fixture.Compile(`import System
import System.Threading.Tasks
import SpanTier6994
async func Suspended() string {
    let a = []int32{1}
    return B().F(a, await Task.FromResult(1))
}
Console.WriteLine(Witness.Sync())
Console.WriteLine(B().F([]int32{1}, 1))
Console.WriteLine(Suspended().Result)
`, "SpanTiers", true, "/r:" + api)
        IlVerifier.Verify(program, []string{api})
        Assert.Equal("derived\nderived\nbase\n", fixture.Run(program))
    }

    @Fact
    func SourceCallsMatchCSharp() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(CSharpHierarchy, "Tier6994")
        let program = fixture.Compile(
            "import System\n" + SourceHierarchy + Calls + Witness,
            "SourceTiers",
            true,
            "/r:" + api
        )
        AssertWitness(fixture, program, api)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func ImportedAndMixedCallsMatchCSharp(mode MetadataModelMode, explicitReferences bool) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(CSharpHierarchy, "Tier6994")
        let refs = fixture.ReferencePackArguments(explicitReferences).Append("/r:" + api).ToArray()
        let program = fixture.Compile("import System\nimport Tier6994\n" + Calls + Witness, "ImportedTiers", true, refs)
        AssertWitness(fixture, program, api)
        let mixed = fixture.Compile(`import System
import Tier6994
class Local : Mid {
    override func Slot(x string) string -> "override"
    override prop this[x string] string {
        get -> "override index"
        set -> Written = "override setter"
    }
}
class AddedLocal : Mid {
    override func Slot(x string) string -> "override"
    func Slot(x bool) string -> "not applicable"
}
class NewLocal : Mid {
    override func Slot(x string) string -> "override"
    func Slot(x object) string -> "local"
}
class IndexLocal : IndexMid {
    override prop this[x IComparable] string -> "override comparable"
    override prop this[x IFormattable] string -> "override formattable"
}
class ProtectedLocal : ProtectedMid {
    override prop this[x string] string {
        get -> "override protected test"
        set -> Written = "override protected test"
    }
    func Run() string -> this["x"]
}
func (value Local) MixedExtension(x int32) string -> "not an extension"
func (value Local) MixedUnavailable(x int32) string -> "inaccessible fallback"
Console.WriteLine(Local().Slot("x"))
Console.WriteLine(Local().Slot())
Console.WriteLine(AddedLocal().Slot("x"))
Console.WriteLine(NewLocal().Slot("x"))
Console.WriteLine(Local().MixedExtension(1))
Console.WriteLine(Local().MixedUnavailable(1))
let indexed = Local()
Console.WriteLine(indexed["x"])
indexed["x"] = "value"
Console.WriteLine(indexed.Written)
Console.WriteLine(IndexLocal()[1])
Console.WriteLine(ProtectedLocal().Run())
Console.WriteLine(ProtectedLocal()["x"])
for line in Witness.Mixed() { Console.WriteLine(line) }
`, "MixedTiers", true, refs)
        IlVerifier.Verify(mixed, []string{api})
        let expected =
        "middle\nroot optional\nmiddle\nlocal\ninherited method\ninaccessible fallback\nmiddle index\nmiddle setter\n" +
            "closer index\nprotected index\noverride protected test\n"
        Assert.Equal(expected.Replace("inherited method", "not an extension") + expected, fixture.Run(mixed))
    }

    private func AssertWitness(fixture NativeSliceLanguageTests.Fixture, program string, api string) {
        IlVerifier.Verify(program, []string{api})
        let lines = "numeric\noperator conversion\ngeneric\noptional\nvariadic\npublic base\nlambda base\n" +
            "middle\nroot optional\nhidden\nstatic derived\nouter\nindex derived\nset derived\ninterface derived\n" +
            "method\nextension\noperator exact\n"
        Assert.Equal(lines + lines, fixture.Run(program))
    }

    shared {
        private let Calls string = `
let d = D()
Console.WriteLine(d.Numeric(1))
Console.WriteLine(d.Converted("x"))
Console.WriteLine(d.Generic(1))
Console.WriteLine(d.Optional(x: 1))
Console.WriteLine(d.Variadic(1))
Console.WriteLine(d.PrivatePick("x"))
Console.WriteLine(d.Lambda(x -> x.Length))
Console.WriteLine(Last().Slot("x"))
Console.WriteLine(Last().Slot())
Console.WriteLine(d.Hidden("x"))
Console.WriteLine(D.StaticPick(1))
Console.WriteLine(Outer.Inner().Run())
Console.WriteLine(d[1])
d[1] = "x"
Console.WriteLine(d.Written)
let i IChild = Implementation()
Console.WriteLine(i.Dim("x"))
Console.WriteLine(d.Member("x"))
Console.WriteLine(d.ExtensionFallback("x"))
Console.WriteLine((Ops() + 1).Text)
`
        private let Witness string = `
for line in Tier6994.Witness.Run() { Console.WriteLine(line) }
`
        private let SourceHierarchy string = `
class Token {
    func operator implicit(x string) Token -> Token()
}
open class Base {
    var Written string = ""
    func Numeric(x int32) string -> "base"
    func Converted(x string) string -> "base"
    func Generic(x int32) string -> "base"
    func Optional(x int32) string -> "base"
    func Variadic(x int32) string -> "base"
    func PrivatePick(x object) string -> "public base"
    func Lambda(f Func[string, int32]) string -> "lambda base"
    func Hidden(x string) string -> "base"
    func ExtensionFallback(x bool) string -> "base"
    shared { func StaticPick(x int32) string -> "base" }
    prop this[x int32] string {
        get -> "base"
        set -> Written = "base"
    }
}
class D : Base {
    func Numeric(x int64) string -> "numeric"
    func Converted(x Token) string -> "operator conversion"
    func Generic[T](x T) string -> "generic"
    func Optional(x int64, extra int32 = 0) string -> "optional"
    func Variadic(x ...int64) string -> "variadic"
    private func PrivatePick(x string) string -> "private"
    func Lambda(f Func[int32, int32]) string -> "bad lambda"
    func Hidden(x string) string -> "hidden"
    func Member(x object) string -> "method"
    shared { func StaticPick(x int64) string -> "static derived" }
    prop this[x int64] string {
        get -> "index derived"
        set -> Written = "set derived"
    }
}
open class Root {
    open func Slot(x string) string -> "root"
    func Slot() string -> "root optional"
}
open class Mid : Root { func Slot(x object) string -> "middle" }
class Last : Mid { override func Slot(x string) string -> "override" }
class Outer {
    shared { func Pick(x int32) string -> "outer" }
    class Inner { func Run() string -> Pick(1) }
}
interface IParent { func Dim(x string) string { return "base" } }
interface IChild : IParent { func Dim(x object) string { return "interface derived" } }
class Implementation : IChild {}
func (d D) Member(x string) string -> "not an extension"
func (d D) ExtensionFallback(x string) string -> "extension"
class Ops {
    var Text string = ""
    shared {
        func operator +(x Ops, y int32) Ops -> Ops{Text: "operator exact"}
        func operator +(x Ops, y int64) Ops -> Ops{Text: "operator wide"}
    }
}
`
        private let CSharpHierarchy string = `#nullable enable
using System;
namespace Tier6994;
public class Token {
    public static implicit operator Token(string x) => new();
}
public class Base {
    public string Written = "";
    public string Numeric(int x) => "base";
    public string Converted(string x) => "base";
    public string Generic(int x) => "base";
    public string Optional(int x) => "base";
    public string Variadic(int x) => "base";
    public string PrivatePick(object x) => "public base";
    public string Lambda(Func<string, int> f) => "lambda base";
    public string Hidden(string x) => "base";
    public string ExtensionFallback(bool x) => "base";
    public static string StaticPick(int x) => "base";
    public string this[int x] { get => "base"; set => Written = "base"; }
}
public class D : Base {
    public string Numeric(long x) => "numeric";
    public string Converted(Token x) => "operator conversion";
    public string Generic<T>(T x) => "generic";
    public string Optional(long x, int extra = 0) => "optional";
    public string Variadic(params long[] x) => "variadic";
    private string PrivatePick(string x) => "private";
    public string Lambda(Func<int, int> f) => "bad lambda";
    public new string Hidden(string x) => "hidden";
    public string Member(object x) => "method";
    public static string StaticPick(long x) => "static derived";
    public string this[long x] { get => "index derived"; set => Written = "set derived"; }
}
public class Root {
    public string Written = "";
    public virtual string Slot(string x) => "root";
    public string Slot() => "root optional";
    public virtual string this[string x] { get => "root index"; set => Written = "root setter"; }
}
public class Mid : Root {
    public string Slot(object x) => "middle";
    public string MixedExtension(long x) => "inherited method";
    protected string MixedUnavailable(int x) => "protected";
    public string this[object x] { get => "middle index"; set => Written = "middle setter"; }
}
public class Last : Mid {
    public override string Slot(string x) => "override";
    public override string this[string x] { get => "override index"; set => Written = "override setter"; }
}
public class Added : Mid {
    public override string Slot(string x) => "override";
    public string Slot(bool x) => "not applicable";
}
public class New : Mid {
    public override string Slot(string x) => "override";
    public new string Slot(object x) => "local";
}
public class IndexRoot {
    public virtual string this[IComparable x] => "root comparable";
    public virtual string this[IFormattable x] => "root formattable";
}
public class IndexMid : IndexRoot { public string this[object x] => "closer index"; }
public class IndexLast : IndexMid {
    public override string this[IComparable x] => "override comparable";
    public override string this[IFormattable x] => "override formattable";
}
public class ProtectedMid : Root { protected string this[object x] => "protected index"; }
public class ProtectedLast : ProtectedMid {
    public override string this[string x] { get => "override protected test"; set { } }
    public string Run() => this["x"];
}
public class Outer {
    public static string Pick(int x) => "outer";
    public class Inner { public string Run() => Pick(1); }
}
public interface IParent { string Dim(string x) => "base"; }
public interface IChild : IParent { string Dim(object x) => "interface derived"; }
public class Implementation : IChild {}
public static class Extensions {
    public static string Member(this D d, string x) => "not an extension";
    public static string ExtensionFallback(this D d, string x) => "extension";
    public static string MixedExtension(this Last value, int x) => "not an extension";
    public static string MixedUnavailable(this Last value, int x) => "inaccessible fallback";
}
public class Ops {
    public string Text = "";
    public static Ops operator +(Ops x, int y) => new Ops { Text = "operator exact" };
    public static Ops operator +(Ops x, long y) => new Ops { Text = "operator wide" };
}
public static class Witness {
    public static string[] Mixed() {
        var indexed = new Last();
        var value = indexed["x"];
        indexed["x"] = "value";
        return new[] {
            new Last().Slot("x"), new Last().Slot(), new Added().Slot("x"),
            new New().Slot("x"), new Last().MixedExtension(1), new Last().MixedUnavailable(1),
            value, indexed.Written, new IndexLast()[1], new ProtectedLast().Run(), new ProtectedLast()["x"]
        };
    }
    public static string[] Run() {
        var d = new D();
        var index = d[1];
        d[1] = "x";
        IChild i = new Implementation();
        return new[] {
            d.Numeric(1), d.Converted("x"), d.Generic(1), d.Optional(x: 1), d.Variadic(1),
            d.PrivatePick("x"), d.Lambda(x => x.Length), new Last().Slot("x"), new Last().Slot(),
            d.Hidden("x"), D.StaticPick(1), new Outer.Inner().Run(), index, d.Written,
            i.Dim("x"), d.Member("x"), d.ExtensionFallback("x"), (new Ops() + 1).Text
        };
    }
}
`
    }
}
