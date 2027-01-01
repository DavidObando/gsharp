package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Linq
import Xunit

class Issue6994DeclaringTierReviewTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func ApplicableSourceMethodsAndExtensionsKeepTheirPrecedence(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`using System;
namespace TierReview {
    public class B1 { public string M(Func<object> f) => "base"; }
    public class B2 { public string M(Func<long> f) => "base"; }
    public class B3 { public string M(object value) => "base"; }
}`, "TierReview")
        let program = fixture.Compile(`import System
import TierReview
class D1 : B1 {
    func M(f () -> int32, x object? = nil) string -> "source int"
    func M(f () -> int64, x int32 = 0) string -> "source long"
}
class D2 : B2 { func M(f () -> uint8) string -> "source byte" }
struct Point { var X int32 }
func (p Point) ToString() string -> "extension ToString"
class Node { }
func (n Node) Equals(other Node) string -> "extension Equals"
Console.WriteLine(D1().M(() -> 5))
Console.WriteLine(D2().M(() -> 5))
Console.WriteLine(Point{X: 1}.ToString())
Console.WriteLine(Node().Equals(Node()))
`, "TierReviewSource", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal("source int\nsource byte\nextension ToString\nextension Equals\n", fixture.Run(program))
        let (code, diagnostics) = fixture.TryCompile(`import System
import System.Collections.Generic
import TierReview
class D3 : B3 {
    func M(value IComparable) string -> "comparable"
    func M(value IEnumerable[char]) string -> "enumerable"
}
Console.WriteLine(D3().M("a"))
`, "TierReviewAmbiguous", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray())
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0160", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func AValueLambdaCannotHideAnApplicableBaseWithAStatementOrObjectTarget(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`using System;
using System.Threading.Tasks;
namespace TierReview {
    public class Base {
        public string Sync(Func<int> f) => "imported int";
        public string Async(Func<Task<int>> f) => "imported task";
        public string Pack(Func<int, long> f) => "imported func";
    }
    public class Derived : Base {
        public string Sync(Action f) => "void";
        public string Async(Func<Task> f) => "task";
        public string Pack(params ReadOnlySpan<object> values) => "params";
    }
}`, "TierReview")
        let program = fixture.Compile(`import System
import System.Threading.Tasks
import TierReview
open class SourceBase {
    func Sync(f () -> int32) string -> "source int"
    func Async(f () -> Task[int32]) string -> "source task"
}
class SourceDerived : SourceBase {
    func Sync(f () -> void) string -> "void"
    func Async(f () -> Task) string -> "task"
}
Console.WriteLine(SourceDerived().Sync(() -> 5))
Console.WriteLine(SourceDerived().Async(async () -> 5))
Console.WriteLine(Derived().Sync(() -> 5))
Console.WriteLine(Derived().Async(async () -> 5))
Console.WriteLine(Derived().Pack(x -> x))
Console.WriteLine(Derived().Sync(() -> { return 5 }))
Console.WriteLine(Derived().Sync(() -> {
    if true { return 1 }
    return 5
}))
var number = 1
Console.WriteLine(Derived().Sync(() -> (Math.Abs(number))))
Console.WriteLine(SourceDerived().Sync(() -> (Math.Abs(number))))
`, "TierReviewLambda", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal(
            "source int\nsource task\nimported int\nimported task\nimported func\nimported int\nimported int\n" +
                "imported int\nsource int\n",
            fixture.Run(program)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func AValueLambdaKeepsItsOnlyViableImportedTarget(mode MetadataModelMode, explicitReferences bool) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`using System;
namespace TierReview {
    public class Base {
        public string Sync(int x) => "int";
        public string Pack(int x) => "int";
        public string Branch(Func<int> f) => "func";
        public string Typed(int x) => "int";
        public string Both(Action<object> f) => "base object";
        public string Other(object o) => "object";
        public string this[int x] => "int";
    }
    public class Derived : Base {
        public string Sync(Action f) => "action";
        public string Pack(params Action[] f) => "params action";
        public string Branch(Action f) => "action";
        public string Typed(Action<int> f) => "typed action";
        public string Both(Action<string> f) => "derived string";
        public string Other(Action f) => "other action";
        public string this[Action f] => "index action";
    }
}`, "TierReview")
        let program = fixture.Compile(`import System
import TierReview
func Count() int32 -> 1
var flag = true
Console.WriteLine(Derived().Sync(() -> 5))
Console.WriteLine(Derived().Pack(() -> 5))
Console.WriteLine(Derived()[() -> 5])
Console.WriteLine(Derived().Sync(() -> { if flag { Count() } else { Count() } }))
Console.WriteLine(Derived().Sync(() -> { switch 1 { case 1 { Count() } default { Count() } } }))
Console.WriteLine(Derived().Branch(() -> { if flag { Console.Write("") } else { Console.Write("") } }))
Console.WriteLine(Derived().Typed(x -> x + 1))
Console.WriteLine(Derived().Both(x -> 5))
Console.WriteLine(Derived().Other(() -> { if flag { Console.Write("") } else { Console.Write("") } }))
Console.WriteLine(Derived().Branch(() -> { if flag { Count() } else { Count() } }))
Console.WriteLine(Derived().Branch(() -> { if flag { 1 } else { 2 } }))
`, "TierOnlyViableLambda", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal(
            "action\nparams action\nindex action\naction\naction\naction\ntyped action\n" +
                "base object\nother action\naction\nfunc\n",
            fixture.Run(program)
        )
    }

    @Fact
    func ConstructedGenericBaseSlotsAreLowerThanDerivedMethodsAndIndexers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
open class Base[T] {
    func M(value T) string -> "base"
    prop this[value T] string -> "base index"
}
class Closed : Base[string] { func M(value object) string -> "closed" }
class Open[T] : Base[T] {
    func M(value object) string -> "open"
    prop this[value object] string -> "derived index"
}
Console.WriteLine(Closed().M("a"))
Console.WriteLine(Open[int32]().M(5))
Console.WriteLine(Open[int32]()[5])
`, "TierReviewGeneric", true)
        IlVerifier.Verify(program)
        Assert.Equal("closed\nopen\nderived index\n", fixture.Run(program))
    }

    @Fact
    func AConstrainedCallKeepsItsAmbiguityWhenTheSurvivingTypeStillHasPeers() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostics) = fixture.TryCompile(`import System
import System.Collections.Generic
interface A {
    func M[T](first []T, second object, extra object? = nil) string;
    func M[T](first T, second Array) string;
}
interface B : A {
    func M[T](first object, second T) string;
    func M(first []object, second ICollection[int32]) string;
}
class C : B {
    func M[T](first []T, second object, extra object? = nil) string -> "base array"
    func M[T](first T, second Array) string -> "base value"
    func M[T](first object, second T) string -> "derived value"
    func M(first []object, second ICollection[int32]) string -> "derived array"
}
func Pick[T B](value T) string -> value.M([]string{"a"}, []int32{1})
Console.WriteLine(Pick(C()))
`, "TierConstrainedAmbiguity", true)
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0160", diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func UntypedLambdaDoesNotInferAnExpandedGenericSlotThatHidesTheBase(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
interface A {
    func M(f Func[int32, int32], extra ...float64) string;
    func M(f Func[int32, int32]) string;
}
interface B : A {
    func M[T](values ...T) string;
    func M(values ...int32?) string;
}
class C : B {
    func M(f Func[int32, int32], extra ...float64) string -> "base params"
    func M(f Func[int32, int32]) string -> "base"
    func M[T](values ...T) string -> "generic"
    func M(values ...int32?) string -> "nullable"
}
let receiver B = C()
Console.WriteLine(receiver.M(x -> x))
`, "TierInferredParams", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("base\n", fixture.Run(program))
    }

    @Fact
    func ConstrainedReceiverKeepsTheSameTierLambdaPreference() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
interface A {
    func M(first (int64, object), f Func[int32, int64], text string = "d") string;
    func M(first (int32, string), in f Func[int32, int32]) string;
    func M[T](first (int32, T), f Func[int32, int32]) string;
}
interface B : A {
    func M[T](first object, f Func[int32, int64], values ...T) string;
}
class C : B {
    func M(first (int64, object), f Func[int32, int64], text string = "d") string -> "long"
    func M(first (int32, string), in f Func[int32, int32]) string -> "in"
    func M[T](first (int32, T), f Func[int32, int32]) string -> "generic"
    func M[T](first object, f Func[int32, int64], values ...T) string -> "params"
}
func Pick[T B](value T) string -> value.M((1, "a"), x -> x)
Console.WriteLine(Pick(C()))
`, "TierConstrainedSameLevel", true)
        IlVerifier.Verify(program)
        Assert.Equal("in\n", fixture.Run(program))
    }

    @Fact
    func NestedIndexerTrialsReuseTheChosenLambdaBody() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        var expression = "1"
        for var depth = 0; depth < 10; depth++ {
            expression = "d[() -> ${expression}]"
        }
        let program = fixture.Compile(`import System
open class A { prop this[f () -> object] int32 -> 0 }
class D : A {
    prop this[f () -> int32] int32 -> f() + 1
    prop this[f () -> int64] int32 -> 0
}
let d = D()
` + "Console.WriteLine(${expression})\n", "TierNestedIndexers", true)
        IlVerifier.Verify(program)
        Assert.Equal("11\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TypedTaskContinuationsDoNotDiscardAValueExpression(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let imports = `import System
import System.Threading
import System.Threading.Tasks
`
        let refs = fixture.ReferencePackArguments(explicitReferences)
        for call in[]string{"t -> t.Result", "t -> t.Result, CancellationToken.None"} {
            let (code, diagnostics) = fixture.TryCompile(
                imports + "let next = Task.FromResult(1).ContinueWith(${call})\n",
                "TierRejectedValueContinuation",
                true,
                refs
            )
            Assert.NotEqual(0, code)
            Assert.Contains("error GS0159", diagnostics, StringComparison.Ordinal)
        }
        let program = fixture.Compile(imports + `
Task.FromResult(1).ContinueWith(t -> { }).Wait()
Task.FromResult(2).ContinueWith(t -> Console.WriteLine(t.Result)).Wait()
Console.WriteLine("completed")
`, "TierTaskContinuation", true, refs)
        IlVerifier.Verify(program)
        Assert.Equal("2\ncompleted\n", fixture.Run(program))
    }
}
