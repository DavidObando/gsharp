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

    @Fact
    func NestedImportedNilLambdasReuseCandidateBinds() {
        let shallow = CountNestedNilBinds(4)
        let deep = CountNestedNilBinds(8)
        Assert.True(shallow >= 4 && deep >= 8 && deep <= 3 * shallow, "depth 4: $shallow, depth 8: $deep")
    }

    private func CountNestedNilBinds(depth int32) int32 {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(ReviewApi, "NilReview")
        var expression = "Api.Nominal(() -> nil)"
        for var i = 1; i < depth; i++ {
            expression = "Api.Nominal(() -> { $expression\n return nil })"
        }
        let path = Path.Combine(fixture.Directory, "NestedNil.gs")
        let binds = [1]int32
        LambdaBinder.LiteralBodyBound = (syntax LambdaExpressionSyntax) -> {
            if syntax.Location.FileName == path {
                Interlocked.Increment(&binds[0])
            }
        }
        try {
            let program = fixture.Compile(
                "import NilReview\nConsole.WriteLine(" + expression + ")",
                "NestedNil",
                true,
                "/r:" + api
            )
            Assert.Equal(Encoding.UTF8.GetBytes("func" + Environment.NewLine), fixture.RunBytes(program))
            return binds[0]
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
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
