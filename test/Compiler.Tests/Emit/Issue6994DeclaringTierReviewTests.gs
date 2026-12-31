package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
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
`, "TierReviewLambda", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + producer).ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal("source int\nsource task\nimported int\nimported task\nimported func\n", fixture.Run(program))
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

    @Theory
    @InlineData(false)
    @InlineData(true)
    func TypedTaskContinuationsUseTheDerivedDelegate(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading
import System.Threading.Tasks
Task.FromResult(1).ContinueWith(t -> t.Result).Wait()
Task.FromResult(2).ContinueWith(t -> t.Result, CancellationToken.None).Wait()
Console.WriteLine("completed")
`, "TierTaskContinuation", true, fixture.ReferencePackArguments(explicitReferences))
        IlVerifier.Verify(program)
        Assert.Equal("completed\n", fixture.Run(program))
    }
}
