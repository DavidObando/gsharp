// <copyright file="Issue6980ExpressionOverloadTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.IO
import System.Linq
import System.Text
import Xunit

class Issue6980ExpressionOverloadTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func InapplicableHistoricalQuotationDoesNotHideAnApplicableContextualCall(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
class Api { shared {
    func Pick(a Expression[Func[float64]], in b Expression[Func[int32, int32?]], c Func[int32, int32]) string -> "tree"
    func Pick(a Func[float64], b Expression[Func[int32, object]], c Func[int32, object]) string ->
        a().ToString() + ":" + b.Compile()(11).ToString() + ":" + c(19).ToString()
    func Late(a Expression[Func[int32, object]], b Func[int32]) string -> a.Compile()(11).ToString() + ":" + b().ToString()
    func Late(a Expression[Func[int32, int64]], b Expression[Func[object]]) string -> "tree"
} }
Console.WriteLine(Api.Pick(() -> 5, x -> x, x -> x))
Console.WriteLine(Api.Late((x) -> x, () -> 5))
`, "HistoricalContextualTree", true, fixture.ReferencePackArguments(explicitReferences))
        Assert.Equal("5:11:19\n11:5\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func HistoricalTreeChoiceCannotDependOnANewReturnConversion(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
func Pick[T](e Expression[Func[T]], tail ...Func[int32, int32]) string -> "natural"
func Pick(e Expression[Func[int64]], tail ...Func[int32, int32]) string -> "widened"
func Pack(e Expression[Func[int32, int64]], optional string = "d") string -> "fixed"
func Pack(tail ...Expression[Func[int32, int32]]) string -> "variadic"
class Api {
    func Nested(e Expression[Func[object]]) string -> "object"
    func Nested(e Expression[Func[Func[int64]]], tail ...float64) string -> "nested"
}
Console.WriteLine(Pick(e: () -> 5))
Console.WriteLine(Pack((x int32) -> x + 1))
Console.WriteLine(Api().Nested(e: () -> () -> 5))
`, "HistoricalTreeReturnConversion", true, fixture.ReferencePackArguments(explicitReferences))
        Assert.Equal("natural\nfixed\nnested\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func HistoricalInstanceTreeChoiceChecksTheActualAdaptedReturn(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
class Api[Owner] {
    func Pick(value object, e Expression[Func[int32]]) int32 -> -1
    func Pick(value ValueType, e Expression[Func[uint8]], optional int32? = nil, tail ...int64) uint8 -> e.Compile()()
}
Console.WriteLine(Api[int32]().Pick(3, () -> 5))
Console.WriteLine(Api[int32]().Pick(3, () -> 300))
`, "HistoricalInstanceTreeReturn", true, fixture.ReferencePackArguments(explicitReferences))
        Assert.Equal("5\n-1\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func GenericMethodRebindsThrowOnlyArgumentBeforeAdaptingItsDelegate(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq.Expressions
class Api[Owner] {
    func Pick(items IList[int32], f Func[int32], e Expression[Func[float64]], optional int32 = 7) int32 -> -1
    func Pick[T](items T, f Func[int32], e Expression[Func[int32?]]) int32? -> e.Compile()()
}
let items = []int32{ 1, 2 }
Console.WriteLine(Api[int32]().Pick(items, () -> { throw Exception() }, () -> 5))
`, "ThrowOnlyInstanceLambda", true, fixture.ReferencePackArguments(explicitReferences))
        Assert.Equal("5\n", fixture.Run(program))
    }

    @Fact
    func NarrowedInStorageDoesNotHideAValueReturningTreeOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
class Svc {
    func V(n int32) int32 -> n + 1
}
class Api { shared {
    func F(in n object?, f Expression[Action[Svc]]) int32 -> -1
    func F[R](in n object?, f Expression[Func[Svc, R]]) R -> f.Compile()(Svc())
} }
func Run(n object?) {
    if n is string {
        Console.WriteLine(Api.F(in n, x -> x.V(1)))
    }
}
Run("value")
`, "NarrowedInTree6980", true)
        Assert.Equal("2\n", fixture.Run(program))
    }

    @Theory
    @InlineData("int64")
    @InlineData("string")
    @InlineData("object")
    @InlineData("int32?")
    func ExplicitTreeLambdaInputsMustMatchBeforeOutputInference(parameterType string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Linq.Expressions
class Api {
    shared { func G[R](e Expression[Func[int32, R]]) string -> "value" }
}
Console.WriteLine(Api.G((q TYPE) -> q))
`.Replace("TYPE", parameterType)
        let (code, output) = fixture.TryCompile(source, "TypedTreeInput6980", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(6,23,6,24): error GS0151:", output, StringComparison.Ordinal)
    }

    @Fact
    func ExplicitTreeInputCannotUseANumericParameterAdapter() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
let e Expression[Func[int32, int64]] = (q int64) -> q
`, "TypedTreeConversion6980", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,40,3,54): error GS0155:", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("x -> x.V(), (x Svc) -> x.V()", false)
    @InlineData("(x Svc) -> x.V(), x -> x.V()", false)
    @InlineData("h: x -> x.V(), f: (x Svc) -> x.V()", false)
    @InlineData("f: (x Svc) -> x.V(), h: x -> x.V()", false)
    @InlineData("x -> x.V(), (x Svc) -> x.V()", true)
    @InlineData("h: x -> x.V(), f: (x Svc) -> x.V()", true)
    func TypedAndUntypedTreeLambdasRankTogether(arguments string, extraOverload bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
class Svc { func V() int32 -> 1 }
class Api { shared {
    func F[R](f Expression[Action[Svc]], h Expression[Func[Svc, R]]) string -> "af"
    func F[R](f Expression[Func[Svc, R]], h Expression[Action[Svc]]) string -> "fa"
` + (
            if extraOverload {
                "    func F(f Expression[Func[Svc, int32]], h Expression[Func[Svc, int32]], required int32) string -> \"other\"\n"
            } else {
                ""
            }
        ) + "} }\nConsole.WriteLine(Api.F(" + arguments + "))\n", "MixedTreePair6980", true)
        Assert.NotEqual(0, code)
        let line = if extraOverload { 9 } else { 8 }
        Assert.Contains("(${line},23,${line},24): error GS0160:", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("x.Nope()", "(5,32,5,38): error GS0159:")
    @InlineData("missing", "(5,30,5,37): error GS0125:")
    @InlineData("x.V(\"text\")", "(5,34,5,40): error GS0154:")
    @InlineData("x.V(x.Nope())", "(5,36,5,42): error GS0159:")
    func FailedTreeInferenceRetainsBodyDiagnostic(body string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
class Svc { func V(n int32) int32 -> n }
class Api { shared { func F[R](e Expression[Func[Svc, R]]) string -> "value" } }
Console.WriteLine(Api.F(x -> BODY))
`.Replace("BODY", body), "TreeInferenceDiagnostics6980", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(5,23,5,24): error GS0151:", output, StringComparison.Ordinal)
        Assert.Contains(diagnostic, output, StringComparison.Ordinal)
    }

    @Fact
    func MissingActionTreeBodyReportsTheUnresolvedMember() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
class Svc {}
let tree Expression[Action[Svc]] = x -> x.Nope()
`, "MissingTreeBody6980", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,43,4,49): error GS0159: Cannot find function Nope.", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func DifferentTreeInputsBindOnlyAgainstTheirOwnMembers(reverse bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let action = `func F(f Expression[Action[Svc]]) string -> "action"`
        let value = `func F(f Expression[Func[Child, int32]]) string -> "func"`
        let declarations = if reverse { value + "\n" + action } else { action + "\n" + value }
        let source = `import System
import System.Linq.Expressions
class Svc {}
class Child { func M() int32 -> 1 }
class Api { shared {
` + declarations + "\n} }\n"
        let program = fixture.Compile(source + "Console.WriteLine(Api.F(x -> x.M()))\n", "DifferentInputs6980", true)
        Assert.Equal("func\n", fixture.Run(program))
        let (code, output) = fixture.TryCompile(
            source + "Console.WriteLine(Api.F(x -> x.Nope()))\n",
            "MissingOverloadBody6980",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("(9,23,9,24): error GS0160:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func ImportedDifferentTreeInputsDoNotRebindTheFailedActionBody() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
namespace Inputs6980;
public class Service {}
public class Child { public int M() => 1; }
public static class Api {
    public static string F(Expression<Action<Service>> f) => "action";
    public static string F(Expression<Func<Child, int>> f) => "func";
}
`, "Inputs6980")
        let program = fixture.Compile(`import System
import Inputs6980
Console.WriteLine(Api.F(x -> x.M()))
`, "ImportedInputs6980", true, "/r:" + api)
        Assert.Equal("func\n", fixture.Run(program))
    }

    @Theory
    @InlineData(false, "x -> x.V(1), x -> x.V(1)")
    @InlineData(false, "f: x -> x.V(1), g: x -> x.V(1)")
    @InlineData(false, "g: x -> x.V(1), f: x -> x.V(1)")
    @InlineData(true, "x -> x.V(1), x -> x.V(1)")
    @InlineData(true, "f: x -> x.V(1), g: x -> x.V(1)")
    @InlineData(true, "g: x -> x.V(1), f: x -> x.V(1)")
    func OppositeTreePreferencesDoNotSelectEitherOverload(reverse bool, arguments string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let first = `func J(f Expression[Action[Svc]], g Expression[Func[Svc, int32]]) string -> "af"`
        let second = `func J(f Expression[Func[Svc, int32]], g Expression[Action[Svc]]) string -> "fa"`
        let declarations = if reverse { second + "\n" + first } else { first + "\n" + second }
        let (code, output) = fixture.TryCompile(`import System
import System.Linq.Expressions
class Svc { func V(n int32) int32 -> n }
class Api { shared {
` + declarations + "\n} }\nConsole.WriteLine(Api.J(" + arguments + "))\n", "OppositeTrees6980", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(8,23,", output, StringComparison.Ordinal)
        Assert.Contains("error GS0160:", output, StringComparison.Ordinal)
    }

    @Fact
    func WrongTreeParameterCountDoesNotReachTheTreeFactory() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions
class Svc {}
class Child {}
class Api { shared {
    func F(f Expression[Action[Svc]]) string -> "action"
    func F(f Expression[Func[Child, Child, int32]]) string -> "func"
} }
Console.WriteLine(Api.F(x -> 1))
`, "TreeArity6980", true)
        Assert.Equal("action\n", fixture.Run(program))
    }

    @Fact
    func ChainedRefReturningCallRemainsWritable() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
class Child {
    var value int32
    func At(index int32) ref int32 { return ref this.value }
}
class Root { public let C Child = Child() }
let r = Root()
r.C.At(0) = 5
r.C.At(0) += 2
r.C.At(0)++
Console.WriteLine(r.C.At(0))
`, "ChainedRef6980", true)
        Assert.Equal("8\n", fixture.Run(program))
    }

    @Fact
    func ImportedMixedOverloadsPreserveNullableTreeResults() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable enable
using System;
using System.Linq.Expressions;
namespace Nullable6980;
public class Service { public string? NS() => null; }
public static class Api {
    public static string A(Action<Service> f) => "action";
    public static string A(Expression<Func<Service, object>> f) => f.Compile()(new Service()) == null ? "nil" : "value";
    public static string F(Func<Service, int> f) => "delegate";
    public static string F(Expression<Func<Service, object>> f) => f.Compile()(new Service()) == null ? "nil" : "value";
}
`, "Nullable6980")
        let program = fixture.Compile(`import System
import Nullable6980
Console.WriteLine(Api.A((x Service) -> x.NS()))
Console.WriteLine(Api.F((x Service) -> x.NS()))
`, "NullableTreeConsumer6980", true, "/r:" + api)
        Assert.Equal("nil\nnil\n", fixture.Run(program))
    }

    @Fact
    func NestedInferredAndImportedCallsBuildValidTrees() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions
class S {
    public var L List[int32] = List[int32]{1, 2}
    public var Name string = "n"
}
class Api {
    shared {
        public func F[T, R](value T, f Expression[Func[T, R]]) R -> f.Compile()(value)
        func Each(f Expression[Func[S, IEnumerable[int32]]]) int32 -> f.Compile()(S()).Single()
        func H(f Expression[Func[S, string]]) string -> f.Compile()(S())
    }
}
Console.WriteLine(Api.F(3, q -> Api.F(q, r -> r)))
Console.WriteLine(Api.Each(x -> x.L.Where(y -> y > 1)))
Console.WriteLine(Api.H(x -> string.Concat(x.Name, "a")))
`, "NestedRuntime6980", true, "/r:" + typeof(Enumerable).Assembly.Location)
        Assert.Equal("3\n2\nna\n", fixture.Run(program))
    }

    @Fact
    func ImportedChainedCallsStillConvertToActionTrees() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Collections.Generic;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace Chains6980;
public class Service {
    public string Name => "name";
    public Child C { get; } = new Child();
    public List<int> L { get; } = new List<int> { 2 };
    public List<int> GL() => L;
}
public class Child { public string CN => "child"; }
public static class Api {
    public static string Verify(Expression<Action<Service>> f) { f.Compile()(new Service()); return "action"; }
    public static string Verify<R>(Expression<Func<Service, Task<R>>> f) => "task";
    public static string Enqueue(Expression<Action> f) { f.Compile()(); return "action"; }
    public static string Enqueue(Expression<Func<Task>> f) => "task";
}
`, "Chains6980")
        let program = fixture.Compile(`import System
import Chains6980
Console.WriteLine(Api.Verify(x -> x.Name.ToString()))
Console.WriteLine(Api.Verify(x -> x.L.Exists(y -> y > 1)))
Console.WriteLine(Api.Verify(x -> x.L[0].ToString()))
Console.WriteLine(Api.Verify(x -> x.GL().GetRange(0, 1).Count.ToString()))
let s = Service()
Console.WriteLine(Api.Enqueue(() -> s.C.CN.ToString()))
`, "ChainsConsumer6980", true, "/r:" + api)
        Assert.Equal("action\naction\naction\naction\naction\n", fixture.Run(program))
    }

    @Fact
    func ImportedVerifyRanksOnlyOverloadsThatCanTakeTheLambda() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace Verify6980;
public class Service {
    public int Value() => 1;
    public Task<int> Work() => Task.FromResult(2);
}
public class Api {
    public string Verify(Expression<Action<Service>> f) => "action";
    public string Verify(Expression<Action<Service>> f, string error) => "message";
    public string Verify<R>(Expression<Func<Service, R>> f) => "func";
    public string Verify<R>(Expression<Func<Service, Task<R>>> f) => "task";
}
`, "Verify6980")
        let program = fixture.Compile(`import System
import Verify6980
let api = Api()
Console.WriteLine(api.Verify(x -> x.Value()))
Console.WriteLine(api.Verify(x -> x.Work()))
Console.WriteLine(api.Verify((x Service) -> x.Value()))
Console.WriteLine(api.Verify((x Service) -> x.Work()))
`, "VerifyConsumer6980", true, "/r:" + api)
        Assert.Equal("func\ntask\nfunc\ntask\n", fixture.Run(program))
    }

    @Theory
    @InlineData(2, 0)
    @InlineData(4, 0)
    @InlineData(6, 0)
    @InlineData(8, 0)
    @InlineData(2, 1)
    @InlineData(4, 1)
    @InlineData(6, 1)
    @InlineData(8, 1)
    @InlineData(2, 2)
    @InlineData(4, 2)
    @InlineData(6, 2)
    @InlineData(8, 2)
    @InlineData(2, 3)
    @InlineData(8, 3)
    func NestedSourceLambdaOverloadsBindEachBodyOnce(depth int32, shape int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let overloads = switch shape {
            case 0: `func Pick(f Expression[Func[int64]]) int32 -> 2
func Pick(f Expression[Func[int32]]) int32 -> 1`
            case 1: `func Pick(f Expression[Action]) int32 -> 2
func Pick(f Expression[Func[int32]]) int32 -> 1`
            case 2: `func Pick[T](v T, f Expression[Action[T]]) int32 -> 2
func Pick[T, R](v T, f Expression[Func[T, R]]) int32 -> 1`
            default: `func Pick(f Action) int32 -> 2
func Pick(f Func[int32]) int32 -> 1`
        }
        var expression = "0"
        for var i = 0; i < depth; i++ {
            expression = if shape == 2 {
                "Api.Pick(0, q -> " + expression + ")"
            } else {
                "Api.Pick(() -> " + expression + ")"
            }
        }
        let path = Path.Combine(fixture.Directory, "Nested6980.gs")
        var binds = 0
        LambdaBinder.LiteralBodyBound = (lambda LambdaExpressionSyntax) -> {
            if lambda.Location.FileName == path {
                binds++
            }
        }
        try {
            let program = fixture.Compile(
                "import System\nimport System.Linq.Expressions\nclass Api { shared {\n" +
                    overloads +
                    "\n} }\nConsole.WriteLine(" +
                    expression +
                    ")\n",
                "Nested6980",
                true
            )
            Assert.Equal("1\n", fixture.Run(program))
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        Assert.Equal(depth, binds)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func NestedFailedSourceTrialsReuseLambdaBodies(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let depth = 12
        var expression = "missingName"
        for var i = 0; i < depth; i++ {
            expression = "Pick(x -> $expression)"
        }
        let path = Path.Combine(fixture.Directory, "FailedTrials.gs")
        var binds = 0
        LambdaBinder.LiteralBodyBound = (lambda LambdaExpressionSyntax) -> {
            if lambda.Location.FileName == path {
                binds++
            }
        }
        try {
            let (code, output) = fixture.TryCompile(`import System
func Pick(f Func[int32,int32]) int32 -> 1
func Pick(f Func[int32,object]) int32 -> 2
` + "Console.WriteLine($expression)\n", "FailedTrials", true, fixture.ReferencePackArguments(explicitReferences))
            Assert.NotEqual(0, code)
            Assert.Contains("(4,19,4,23): error GS0160:", output, StringComparison.Ordinal)
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        Assert.InRange(binds, depth, depth * 8)
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(false, true)
    func NestedMethodTrialsReuseLambdaBodies(sharedMethod bool, explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let depth = 12
        let overloads = `func Pick(x int32, f Action[int32]) int32 -> 2
func Pick[T](x int32, f Func[int32, T]) int32 -> 1`
        let receiver = if sharedMethod { "Api" } else { "api" }
        var expression = "0"
        for var i = 0; i < depth; i++ {
            expression = "$receiver.Pick(0, x -> ($expression) + x)"
        }
        let path = Path.Combine(fixture.Directory, "MethodTrials.gs")
        var binds = 0
        LambdaBinder.LiteralBodyBound = (lambda LambdaExpressionSyntax) -> {
            if lambda.Location.FileName == path {
                binds++
            }
        }
        try {
            let members = if sharedMethod { "shared {\n" + overloads + "\n}" } else { overloads }
            let program = fixture.Compile(
                "import System\nclass Api {\n" +
                    members +
                    "\n}\nlet api = Api()\nConsole.WriteLine(" +
                    expression +
                    ")\n",
                "MethodTrials",
                true,
                fixture.ReferencePackArguments(explicitReferences)
            )
            Assert.Equal(if sharedMethod { "2\n" } else { "1\n" }, fixture.Run(program))
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        Assert.InRange(binds, depth, depth * 4)
    }

    @Fact
    func ReducedExtensionDoesNotDiscardAnUnresolvedLambdaResult() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
namespace Extension6980;
public class Service { public int Value(int n) => n; }
public class Receiver {}
public static class Extensions {
    public static string Verify(this Receiver target, Expression<Action<Service, int>> f) => "action";
    public static string Verify<R>(this Receiver target, Expression<Func<Service, int, R>> f) => "func";
}
`, "Extension6980")
        let (code, output) = fixture.TryCompile(`import System
import Extension6980
Console.WriteLine(Receiver().Verify((s, n) -> s.Value(n)))
`, "Reduced6980", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,30,3,58): error GS0159:", output, StringComparison.Ordinal)
    }

    @Fact
    func SourceTreeOverloadsKeepTheNaturalReturnAndCloseGenericInputs() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq.Expressions

class S {
    init() { }
    func Value() int32 -> 3
    func Sink() { }
}
class Api {
    shared {
        func Verify[T](value T, f Expression[Action[T]]) string -> "action"
        func Verify[T, R](value T, f Expression[Func[T, R]]) string -> "func"
        func Closed(f Expression[Action[S]]) string -> "action"
        func Closed(f Expression[Func[S, object]]) string -> "func"
        func Describe[T, R](value T, f Expression[Func[T, R]]) string -> f.ToString()
    }
}
Console.WriteLine(Api.Verify(S(), (s S) -> s.Value()))
Console.WriteLine(Api.Verify(S(), s -> s.Value()))
Console.WriteLine(Api.Closed(s -> s.Sink()))
Console.WriteLine(Api.Describe(3, q -> q))
`, "Source6980", true)
        Assert.Equal(
            Encoding.UTF8.GetBytes("action\nfunc\naction\nq => q\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func ImportedActionTreeRunsTheSelectedValueDiscardingCall() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`using System;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace Imported6980;
public static class Api {
    static int count;
    public static int Value() => ++count;
    public static Task Work() => Task.CompletedTask;
    public static string Enqueue(Expression<Action> f) { f.Compile()(); return "action " + count; }
    public static string Enqueue(Expression<Func<Task>> f) { f.Compile()().GetAwaiter().GetResult(); return "task"; }
    public static string Run(Expression<Action> f) { f.Compile()(); return "action " + count; }
    public static string Run<R>(Expression<Func<Task<R>>> f) => "generic task";
}
`, "Imported6980")
        let program = fixture.Compile(`import System
import Imported6980
Console.WriteLine(Api.Enqueue(() -> Api.Value()))
Console.WriteLine(Api.Enqueue(() -> Api.Work()))
Console.WriteLine(Api.Run(() -> Api.Value()))
`, "Consumer6980", true, "/r:" + api)
        Assert.Equal(
            Encoding.UTF8.GetBytes("action 1\ntask\naction 2\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
