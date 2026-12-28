package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.IO
import System.Linq
import System.Text
import System.Threading
import Xunit

class Issue6947NilLambdaInferenceTests {
    const ReviewApi = `#nullable enable
using System;
using System.Threading.Tasks;
namespace NilReview {
    public delegate string? Named();
    public static class Api {
        public static string Block(Action f) => "action";
        public static string Block(Func<string?> f) => f() == null ? "func" : "wrong";
        public static Task<string?> Async(Func<Task<string?>> f) => f();
        public static string WithAction(Action f) => "action";
        public static string WithAction(Func<Task> f) { f().GetAwaiter().GetResult(); return "task"; }
        public static string WithValue(Func<string?> f) => "value";
        public static string WithValue(Func<Task> f) { f().GetAwaiter().GetResult(); return "task"; }
        public static string Broad(Delegate f) => "delegate";
        public static string Broad(Func<string?> f) => f() == null ? "func" : "wrong";
        public static string Multi(MulticastDelegate f) => "multicast";
        public static string Multi(Func<string?> f) => f() == null ? "func" : "wrong";
        public static string Input(string value, Delegate f) => "delegate";
        public static string Input(string value, Func<string, string?> f) => f(value) == null ? "func" : "wrong";
        public static string Optional(Delegate f) => "delegate";
        public static string Optional(Func<string?> f, int i = 0) => f() == null ? "func" : "wrong";
        public static string Nominal(Named f) => f() == null ? "named" : "wrong";
        public static string Nominal(Func<object?> f) => f() == null ? "func" : "wrong";
    }
    public class Box<T> {
        public string M(Action f) => "action";
        public string M(Func<T> f) => f() == null ? "func" : "wrong";
    }
    public static class O {
        public static string IS(Func<int, string?> f) => "int";
        public static string IS(Func<string, string?> f) => "string:" + (f(" x ") ?? "nil");
        public static string RunS(Func<string> f) => f();
        public static int RunI(Func<int> f) => f();
    }
}
`

    @Fact
    func AsyncNilExpressionsBindToPlainTaskTargets() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(ReviewApi, "NilReview")
        let program = fixture.Compile(`import System
import System.Threading
import System.Threading.Tasks
import NilReview

func Choose() bool {
    Console.WriteLine("condition")
    return true
}
Task.Run(async () -> nil).GetAwaiter().GetResult()
Task.Run(async () -> nil, CancellationToken.None).GetAwaiter().GetResult()
Task.Run(async () -> Choose() ? nil : nil).GetAwaiter().GetResult()
Console.WriteLine(Api.WithAction(async () -> nil))
Console.WriteLine(Api.WithValue(async () -> nil))
`, "AsyncNilExpressions", true, "/r:" + api)
        let expected = Encoding.UTF8.GetBytes("condition\ntask\ntask\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(program))
    }

    @Fact
    func ExplicitNilSwitchReturnWithoutAResultTypeReportsADiagnostic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Threading.Tasks
Task.Run(async () -> { return switch 1 { case 1: nil default: nil } })
`, "NilSwitchReturn", true)
        Assert.NotEqual(0, code)
        Assert.Contains(".gs(2,31,2,68): error GS0122", output)
        Assert.DoesNotContain("GS9998", output)
    }

    @Theory
    @InlineData(`O.IS((x) -> O.RunS(() -> x.Trim()))`, "string:x\n")
    @InlineData(`O.IS((x) -> {
    let y = x.Length
    Console.WriteLine(O.RunI(() -> y))
    return nil
})`, "3\nstring:nil\n")
    func NestedImportedLambdaBindsAgainstTheSelectedOuterCandidate(call string, expected string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(ReviewApi, "NilReview")
        let program = fixture.Compile(
            "import NilReview\nConsole.WriteLine(" + call + ")",
            "NestedImportedLambda",
            true,
            "/r:" + api
        )
        Assert.Equal(
            Encoding.UTF8.GetBytes(expected.ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func VoidOverloadTrialsDoNotChangeApplicableBlockLambdas() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(ReviewApi, "NilReview")
        let program = fixture.Compile(`import System
import System.Threading.Tasks
import NilReview

Console.WriteLine(Api.Block(() -> { return nil }))
Console.WriteLine(Box[string?]().M(() -> { return nil }))
Console.WriteLine(Api.Async(async () -> { return nil }).GetAwaiter().GetResult() == nil)
let first = Task.Run(async () -> {
    await Task.Yield()
    return nil
})
first.GetAwaiter().GetResult()
Console.WriteLine("ran")
var stop = true
let second = Task.Run(async () -> {
    if stop { return nil }
    await Task.Yield()
    return nil
})
second.GetAwaiter().GetResult()
let discarded Func[Task] = async () -> nil
discarded().GetAwaiter().GetResult()
Console.WriteLine("done")
`, "VoidOverloadTrials", true, "/r:" + api)
        let expected = Encoding.UTF8.GetBytes("func\nfunc\nTrue\nran\ndone\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(program))
    }

    @Fact
    func NilApplicabilityProbeDoesNotOverrideOverloadRanking() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(ReviewApi, "NilReview")
        let program = fixture.Compile(`import System
import NilReview

Console.WriteLine(Api.Broad(() -> nil))
Console.WriteLine(Api.Multi(() -> nil))
Console.WriteLine(Api.Input("s", (x string) -> nil))
Console.WriteLine(Api.Optional(() -> nil))
Console.WriteLine(Api.Nominal(() -> nil))
`, "NilOverloadRanking", true, "/r:" + api)
        let expected = Encoding.UTF8.GetBytes("func\nfunc\nfunc\nfunc\nfunc\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(program))
    }

    @Theory
    @InlineData(`let f Action = () -> { return nil }`, "GS0122", "(4,31,4,34)")
    @InlineData(`let f Func[Task] = async () -> { await Task.Yield()
 return nil }`, "GS0122", "(5,9,5,12)")
    @InlineData(`func G() Action -> () -> { return nil }
G()()`, "GS0122", "(4,35,4,38)")
    @InlineData(`Task.CompletedTask.ContinueWith((x) -> { return nil })`, "GS0159", "(4,20,4,55)")
    @InlineData(`Parallel.ForEach([1]int32{1}, (x) -> { return nil })`, "GS0122", "(4,47,4,50)")
    func VoidTargetsStillRejectExplicitNilReturns(statement string, diagnostic string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "import System\nimport System.Threading.Tasks\n\n" + statement,
            "VoidNilReturn",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains(".gs$span: error $diagnostic", output)
        Assert.DoesNotContain("GS9998", output)
    }

    @Fact
    func LinqJoinGetsKeyTypeFromOtherSelector() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let references = ReferenceClosure.RefPackAssemblies().Select((path string) -> "/r:" + path).ToArray()
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq

let values = [2]string{ "System.String", "missing" }
let q = values.AsQueryable()
let query IQueryable[string] = q.Join(q, (n) -> Type.GetType(n), (m) -> nil, (x, y) -> x)
let result IEnumerable[string] = values.Join(values, (n) -> Type.GetType(n), (m) -> nil, (x, y) -> x)
Console.WriteLine(query.Count())
Console.WriteLine(result.Count())
`, "NilJoin", true, references)
        Assert.Equal(
            Encoding.UTF8.GetBytes("0\n0\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func SourceInferenceUsesOtherReturnsAndKeepsTargetTyping() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
import System.Threading.Tasks

func Both[T](left Func[int32, T], right Func[int32, T]) T -> right(42)
func Expr[T](left Expression[Func[int32, T]], right Expression[Func[int32, T]]) T -> right.Compile()(42)
func Async[T](left Func[int32, Task[T]], right Func[int32, Task[T]]) Task[T] -> right(42)
func Id[T](value T) T -> value
class Keys {
    shared {
        public func Maybe(n int32) string? -> n == 0 ? nil : "text"
    }
}

Console.WriteLine(Both((n) -> Keys.Maybe(n), (n) -> nil) == nil)
Console.WriteLine(Expr((n) -> Keys.Maybe(n), (n) -> n == 0 ? nil : nil) == nil)
Console.WriteLine(Both((n) -> Keys.Maybe(n), (n) -> default) == nil)
Console.WriteLine(Id(Both((n) -> Keys.Maybe(n), (n) -> { if n > 0 { return nil } return "no" })) == nil)
Console.WriteLine(Async(async (n) -> Keys.Maybe(n), async (n) -> nil).GetAwaiter().GetResult() == nil)
`, "SourceNilSelectors", true)
        let expected = Encoding.UTF8.GetBytes("True\nTrue\nTrue\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(program))
    }

    @Fact
    func ImportedCallbacksUseTheFixedReturnType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable enable
using System;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace NilCallbacks {
    public static class Imported {
        public static T FuncInput<T>(T value, Func<int, T> right) => right(42);
        public static T Tree<T>(Expression<Func<int, T>> left, Expression<Func<int, T>> right) => right.Compile()(42);
        public static Task<T> Async<T>(Func<int, Task<T>> left, Func<int, Task<T>> right) => right(42);
        public static T Callback<T>(this string text, Func<int, T> left, Func<int, T> right) => right(42);
    }
}
`, "NilCallbacks")
        let program = fixture.Compile(`import System
import NilCallbacks

class Keys {
    shared {
        public func Maybe(n int32) string? -> n == 0 ? nil : "text"
    }
}

Console.WriteLine(Imported.FuncInput(Keys.Maybe(42), (n) -> default(string?)) == nil)
Console.WriteLine(Imported.Tree((n) -> Keys.Maybe(n), (n) -> n == 0 ? nil : nil) == nil)
Console.WriteLine(Imported.Async(async (n) -> Keys.Maybe(n), async (n) -> nil).GetAwaiter().GetResult() == nil)
Console.WriteLine("text".Callback((n) -> Keys.Maybe(n), (n) -> nil) == nil)
`, "ImportedNilSelectors", true, "/r:" + api)
        let expected = Encoding.UTF8.GetBytes("True\nTrue\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(program))
    }

    @Fact
    func NilOnlyLambdasDoNotFixUnboundGenericResults() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let references = ReferenceClosure.RefPackAssemblies().Select((path string) -> "/r:" + path).ToArray()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq

func Both[T](left Func[int32, T], right Func[int32, T]) T -> right(42)

let q = [2]string{ "a", "b" }.AsQueryable()
Console.WriteLine(Both((n) -> nil, (m) -> nil))
Console.WriteLine(q.Select((n) -> nil).Count())
`, "UnboundNilSelectors", true, references)
        Assert.NotEqual(0, code)
        Assert.Contains(".gs(7,19,7,23): error GS0151", output)
        Assert.Contains(".gs(8,21,8,39): error GS0159", output)
        Assert.DoesNotContain("GS9998", output)
    }

    @Theory
    @InlineData(`let f = () -> nil`, "(3,9,3,18)")
    @InlineData(`let f object = () -> { return nil }`, "(3,16,3,36)")
    @InlineData(`let _ = async () -> nil`, "(3,9,3,24)")
    @InlineData(`let f Delegate = () -> () -> nil`, "(3,24,3,33)")
    @InlineData(`let f = () -> true ? nil : nil`, "(3,9,3,31)")
    @InlineData(`let f = () -> switch 1 { case 1: nil default: nil }`, "(3,9,3,52)")
    @InlineData(`class C { let F object = () -> nil }`, "(3,26,3,35)")
    @InlineData(`func Id[T](x T) T -> x
let result = Id(() -> nil)`, "(4,17,4,26)")
    @InlineData(`func Id[T](x T) T -> x
let result = Id[object](() -> nil)`, "(4,25,4,34)")
    @InlineData(`let f = System.Threading.Tasks.Task.FromResult(() -> nil)`, "(3,48,3,57)")
    @InlineData(`func Accept(x object) {}
Accept(() -> () -> nil)`, "(4,14,4,23)")
    @InlineData(`func Accept(x bool) {}
Accept((() -> nil) != nil)`, "(4,9,4,18)")
    @InlineData(`func Accept(f () -> object) {}
Accept(() -> () -> nil)`, "(4,14,4,23)")
    @InlineData(`let f () -> object = () -> () -> nil`, "(3,28,3,37)")
    @InlineData(`var f () -> string? = () -> "a"
f += () -> nil`, "(4,6,4,15)")
    @InlineData(`let d = Dictionary[object, int32]()
d[() -> nil] = 3`, "(4,3,4,12)")
    @InlineData(`import System.Linq
let q = []int32{1}
let result = q.Select((x) -> () -> nil)`, "(5,30,5,39)")
    @InlineData(`let f = List[object]{ () -> nil }`, "(3,23,3,32)")
    func NilOnlyLambdaWithoutADelegateTypeReportsOneError(statement string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "import System\nimport System.Collections.Generic\n" + statement,
            "UntargetedNilLambda",
            true
        )
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs$span: error GS0362", line)
        Assert.DoesNotContain("GS9998", output)
    }

    @Theory
    @InlineData(`let f () -> string? = () -> nil
let r = f == (() -> nil)`, "(2,15,2,24)")
    @InlineData(`let o object = "a"
let r = o == (() -> nil)`, "(2,15,2,24)")
    func EqualityReportsOneErrorForTheNilLambda(source string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(source, "NilLambdaEquality", true)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs$span: error GS0362", line)
    }

    @Fact
    func UnresolvedParameterDoesNotAlsoReportAnUnresolvedResult() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile("let f = (x) -> nil", "UntypedNilLambda", true)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(1,10,1,11): error GS0304", line)
    }

    @Fact
    func NilLambdaInACollectionDoesNotHideAMissingMember() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            `"a".Missing(1, []object{ () -> nil })`,
            "MissingMemberWithNilLambda",
            true
        )
        Assert.NotEqual(0, code)
        let lines = output.Split('\n').Where((line string) -> line.Contains(": error ")).ToArray()
        Assert.Equal(2, lines.Length)
        Assert.Contains(lines, (line string) -> line.Contains("error GS0159: Cannot find function Missing."))
        Assert.Contains(lines, (line string) -> line.Contains(".gs(1,26,1,35): error GS0362"))
    }

    @Fact
    func MultipleNilOnlyLambdasInAnArrayReportOneErrorEach() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            `let fs = []object{ () -> nil, () -> nil }`,
            "UntargetedNilLambdas",
            true
        )
        Assert.NotEqual(0, code)
        let lines = output.Split('\n').Where((line string) -> line.Contains(": error ")).ToArray()
        Assert.Equal(2, lines.Length)
        Assert.Contains(".gs(1,20,1,29): error GS0362", lines[0])
        Assert.Contains(".gs(1,31,1,40): error GS0362", lines[1])
        Assert.DoesNotContain("GS9998", output)
    }

    @Fact
    func CandidateDelegateTypesReachNilOnlyLambdasInNestedAndConditionalArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System

func Pick(f () -> () -> int32) string -> "int"
func Pick(f () -> () -> string?) string -> if f()() == nil { "nested" } else { "wrong" }
func Accept(f () -> string?) bool -> f() == nil
var c = true
Console.WriteLine(Pick(() -> () -> nil))
Console.WriteLine(Accept(c ? (() -> nil) : (() -> nil)))
`, "ContextualNilLambdas", true)
        Assert.Equal(
            Encoding.UTF8.GetBytes("nested\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func IndexedArgumentsAndYieldOperandsCanReceiveDelegateTargets() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic

class Holder {
    public prop this[f () -> string?] bool { get -> f() == nil }
}
func Values() IEnumerable[Func[string?]] { yield () -> nil }

Console.WriteLine(Holder()[() -> { return nil }])
for f in Values() {
    Console.WriteLine(f() == nil)
}
var absent Func[string?]? = nil
let fallback = absent ?? (() -> nil)
let other Func[string?] = () -> "a"
var condition = false
let chosen = condition ? other : (() -> nil)
Console.WriteLine(fallback() == nil && chosen() == nil)
`, "DeferredNilLambdaTargets", true)
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func MissingNilLambdaTargetDoesNotHideAnotherArgumentError() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace NilOnlyTargets {
    public static class Api {
        public static void Call(object f, int i) {}
    }
}
`, "NilOnlyTargets")
        let (code, output) = fixture.TryCompile(`import NilOnlyTargets
Api.Call(() -> nil, "bad")
`, "IndependentNilLambdaArgumentError", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains(".gs(2,10,2,19): error GS0362", output)
        Assert.Contains(".gs(2,21,2,26): error GS0154", output)
    }

    @Fact
    func MixedVoidAndNilReturnsReportAtTheValue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`var c = true
let f = () -> { if c { return } return nil }
`, "MixedVoidAndNilReturns", true)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(2,40,2,43): error GS0122", line)
    }

    @Fact
    func TrailingNilInAsyncBlockUsesThePlainTaskTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading.Tasks

Task.Run(async () -> {
    await Task.Yield()
    Console.WriteLine("awaited")
    nil
}).GetAwaiter().GetResult()
`, "AsyncBlockTrailingNil", true)
        Assert.Equal(Encoding.UTF8.GetBytes("awaited" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Fact
    func ExplicitNilInAsyncBlockWithATailKeepsTheValueReturningTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading
import System.Threading.Tasks

var c = true
Task.Run(async () -> { if c { return nil } nil }).Wait()
Task.Run(async () -> {
    await Task.Yield()
    if c { return nil }
    c ? nil : nil
}, CancellationToken.None).Wait()
Console.WriteLine("done")
`, "AsyncExplicitNilWithATail", true)
        Assert.Equal(Encoding.UTF8.GetBytes("done" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Theory
    @InlineData(`let f Func[Task] = async () -> { if c { return nil } nil }`, "(5,48,5,51)")
    @InlineData(`let f Func[Task] = async () -> { if c { return } return nil }`, "(5,57,5,60)")
    @InlineData(`let f = () -> { if c { return } nil }`, "(5,33,5,36)")
    @InlineData(`let f = () -> { if c { return } return 1 }`, "(5,40,5,41)")
    @InlineData(`let f = () -> { if c { return } return default }`, "(5,40,5,47)")
    @InlineData(`AppDomain.CurrentDomain.ProcessExit += (s, e) -> { if c { return } return nil }`, "(5,75,5,78)")
    @InlineData(`Task.Run(async () -> { if c { return } return nil }).Wait()`, "(5,47,5,50)")
    @InlineData(`let r = []int32{1}.Select((x) -> { if c { return } return nil })`, "(5,59,5,62)")
    @InlineData(`func F(f () -> string?) {}
F(() -> { if c { return } return nil })`, "(6,34,6,37)")
    @InlineData(`Parallel.ForEach([]int32{1}, (x) -> { if c { return } return nil })`, "(5,62,5,65)")
    @InlineData(`let f Action = () -> { if c { return } return nil }`, "(5,47,5,50)")
    @InlineData(`var f Func[string?]? = nil
let r = f ?? (() -> { if c { return } return nil })`, "(6,46,6,49)")
    @InlineData(`let f Func[string?] = () -> nil
let r = c ? f : (() -> { if c { return } return nil })`, "(6,49,6,52)")
    func InvalidReturnShapesReportOnceAtTheValue(statement string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "import System\nimport System.Threading.Tasks\nimport System.Linq\nvar c = true\n" + statement,
            "InvalidReturnShape",
            true
        )
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs$span: error GS0122", line)
    }

    @Fact
    func ClosedGenericReceiverSuppliesTheInnerLambdaResultType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System

class B[T] { func R(f () -> T) T -> f() }
class C[T] { func M(f T) T -> f }
let b = B[Func[string?]]().R(() -> () -> nil)
let c = C[Func[Func[string?]]]().M(() -> () -> nil)
Console.WriteLine(b() == nil && c()() == nil)
`, "GenericReceiverNestedNil", true)
        Assert.Equal(Encoding.UTF8.GetBytes("True" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Fact
    func ContextualNestedNilDoesNotBindForEachImportedCandidate() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable enable
using System;
namespace ContextualNestedNil {
    public static class Api {
        public static string Pair(Func<Func<string?>> f) => f()() == null ? "string" : "wrong";
        public static string Pair(Func<Func<int>> f) => "wrong";
        public static string Many(Func<Func<string?>> f) => f()() == null ? "string" : "wrong";
        public static string Many(Func<Func<int>> f) => "wrong";
        public static string Many(Func<Func<long>> f) => "wrong";
        public static string Many(Func<Func<byte>> f) => "wrong";
        public static string Many(Func<Func<bool>> f) => "wrong";
    }
}
`, "ContextualNestedNil")
        let CountBinds = func(method string) int32 {
            let file = Path.Combine(fixture.Directory, method + ".gs")
            let binds = [1]int32
            LambdaBinder.LiteralBodyBound = (syntax LambdaExpressionSyntax) -> {
                if syntax.Location.FileName == file {
                    Interlocked.Increment(&binds[0])
                }
            }
            try {
                let program = fixture.Compile(
                    "import System\nimport ContextualNestedNil\nConsole.WriteLine(Api." + method + "(() -> () -> nil))",
                    method,
                    true,
                    "/r:" + api
                )
                Assert.Equal(Encoding.UTF8.GetBytes("string" + Environment.NewLine), fixture.RunBytes(program))
                return binds[0]
            } finally {
                LambdaBinder.LiteralBodyBound = nil
            }
        }
        let pair = CountBinds("Pair")
        let many = CountBinds("Many")
        Assert.InRange(pair, 2, 4)
        Assert.Equal(pair, many)
    }

    @Fact
    func ContextualNestedNilKeepsApplicableExpressionCandidates() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable enable
using System;
using System.Linq.Expressions;
namespace NestedNilTrees {
    public static class Api {
        public static string Best(Func<Func<object?>> f) => "wrong";
        public static string Best(Expression<Func<Func<string?>>> f) => f.Compile()()() == null ? "tree" : "wrong";
        public static string Tie(Func<Func<int?>> f) => "wrong";
        public static string Tie(Expression<Func<Func<string?>>> f) => "wrong";
    }
}
`, "NestedNilTrees")
        let program = fixture.Compile(`import System
import NestedNilTrees
Console.WriteLine(Api.Best(() -> () -> nil))
`, "NestedNilTreeBest", true, "/r:" + api)
        Assert.Equal(Encoding.UTF8.GetBytes("tree" + Environment.NewLine), fixture.RunBytes(program))
        let (code, output) = fixture.TryCompile(`import NestedNilTrees
Api.Tie(() -> () -> nil)
`, "NestedNilTreeTie", true, "/r:" + api)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(2,5,2,25): error GS0160", line)
    }

    @Theory
    @InlineData(`let f = () -> nil`, "(3,9,3,18)")
    @InlineData(`let f object = () -> { return nil }`, "(3,16,3,36)")
    @InlineData(`let _ = async () -> nil`, "(3,9,3,24)")
    @InlineData(`let f Delegate = () -> () -> nil`, "(3,24,3,33)")
    @InlineData(`let f = () -> true ? nil : nil`, "(3,9,3,31)")
    @InlineData(`let f = () -> switch 1 { case 1: nil default: nil }`, "(3,9,3,52)")
    @InlineData(`class C { let F object = () -> nil }`, "(3,26,3,35)")
    @InlineData(`func Id[T](x T) T -> x
let result = Id(() -> nil)`, "(4,17,4,26)")
    @InlineData(`func Id[T](x T) T -> x
let result = Id[object](() -> nil)`, "(4,25,4,34)")
    @InlineData(`let f = System.Threading.Tasks.Task.FromResult(() -> nil)`, "(3,48,3,57)")
    @InlineData(`func Accept(x object) {}
Accept(() -> () -> nil)`, "(4,14,4,23)")
    @InlineData(`func Accept(x bool) {}
Accept((() -> nil) != nil)`, "(4,9,4,18)")
    @InlineData(`func Accept(f () -> object) {}
Accept(() -> () -> nil)`, "(4,14,4,23)")
    @InlineData(`let f () -> object = () -> () -> nil`, "(3,28,3,37)")
    @InlineData(`var f () -> string? = () -> "a"
f += () -> nil`, "(4,6,4,15)")
    @InlineData(`let d = Dictionary[object, int32]()
d[() -> nil] = 3`, "(4,3,4,12)")
    @InlineData(`import System.Linq
let q = []int32{1}
let result = q.Select((x) -> () -> nil)`, "(5,30,5,39)")
    @InlineData(`let f = List[object]{ () -> nil }`, "(3,23,3,32)")
    func NilOnlyLambdaWithoutADelegateTypeReportsOneError(statement string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "import System\nimport System.Collections.Generic\n" + statement,
            "UntargetedNilLambda",
            true
        )
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs$span: error GS0362", line)
        Assert.DoesNotContain("GS9998", output)
    }

    @Theory
    @InlineData(`let f () -> string? = () -> nil
let r = f == (() -> nil)`, "(2,15,2,24)")
    @InlineData(`let o object = "a"
let r = o == (() -> nil)`, "(2,15,2,24)")
    func EqualityReportsOneErrorForTheNilLambda(source string, span string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(source, "NilLambdaEquality", true)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs$span: error GS0362", line)
    }

    @Fact
    func UnresolvedParameterDoesNotAlsoReportAnUnresolvedResult() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile("let f = (x) -> nil", "UntypedNilLambda", true)
        Assert.NotEqual(0, code)
        let line = Assert.Single(output.Split('\n').Where((line string) -> line.Contains(": error ")))
        Assert.Contains(".gs(1,10,1,11): error GS0304", line)
    }

    @Fact
    func NilLambdaInACollectionDoesNotHideAMissingMember() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            `"a".Missing(1, []object{ () -> nil })`,
            "MissingMemberWithNilLambda",
            true
        )
        Assert.NotEqual(0, code)
        let lines = output.Split('\n').Where((line string) -> line.Contains(": error ")).ToArray()
        Assert.Equal(2, lines.Length)
        Assert.Contains(lines, (line string) -> line.Contains("error GS0159: Cannot find function Missing."))
        Assert.Contains(lines, (line string) -> line.Contains(".gs(1,26,1,35): error GS0362"))
    }

    @Fact
    func MultipleNilOnlyLambdasInAnArrayReportOneErrorEach() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            `let fs = []object{ () -> nil, () -> nil }`,
            "UntargetedNilLambdas",
            true
        )
        Assert.NotEqual(0, code)
        let lines = output.Split('\n').Where((line string) -> line.Contains(": error ")).ToArray()
        Assert.Equal(2, lines.Length)
        Assert.Contains(".gs(1,20,1,29): error GS0362", lines[0])
        Assert.Contains(".gs(1,31,1,40): error GS0362", lines[1])
        Assert.DoesNotContain("GS9998", output)
    }

    @Fact
    func CandidateDelegateTypesReachNilOnlyLambdasInNestedAndConditionalArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System

func Pick(f () -> () -> int32) string -> "int"
func Pick(f () -> () -> string?) string -> if f()() == nil { "nested" } else { "wrong" }
func Accept(f () -> string?) bool -> f() == nil
var c = true
Console.WriteLine(Pick(() -> () -> nil))
Console.WriteLine(Accept(c ? (() -> nil) : (() -> nil)))
`, "ContextualNilLambdas", true)
        Assert.Equal(
            Encoding.UTF8.GetBytes("nested\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func IndexedArgumentsAndYieldOperandsCanReceiveDelegateTargets() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic

class Holder {
    public prop this[f () -> string?] bool { get -> f() == nil }
}
func Values() IEnumerable[Func[string?]] { yield () -> nil }

Console.WriteLine(Holder()[() -> { return nil }])
for f in Values() {
    Console.WriteLine(f() == nil)
}
var absent Func[string?]? = nil
let fallback = absent ?? (() -> nil)
let other Func[string?] = () -> "a"
var condition = false
let chosen = condition ? other : (() -> nil)
Console.WriteLine(fallback() == nil && chosen() == nil)
`, "DeferredNilLambdaTargets", true)
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func MissingNilLambdaTargetDoesNotHideAnotherArgumentError() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`namespace NilOnlyTargets {
    public static class Api {
        public static void Call(object f, int i) {}
    }
}
`, "NilOnlyTargets")
        let (code, output) = fixture.TryCompile(`import NilOnlyTargets
Api.Call(() -> nil, "bad")
`, "IndependentNilLambdaArgumentError", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains(".gs(2,10,2,19): error GS0362", output)
        Assert.Contains(".gs(2,21,2,26): error GS0154", output)
    }

    @Fact
    func NonNullExpressionReturnRejectsNil() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions

let tree Expression[Func[Type]] = () -> nil
Console.WriteLine(tree.Compile()())
`, "NonNullTree", true)
        Assert.NotEqual(0, code)
        Assert.Contains(".gs(4,41,4,44): error GS0155", output)
        Assert.DoesNotContain("GS9998", output)
    }
}
