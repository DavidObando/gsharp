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
    func NestedSourceTreeOverloadsBindEachBodyOnce(depth int32, shape int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let overloads = switch shape {
            case 0: `func Pick(f Expression[Func[int64]]) int32 -> 2
func Pick(f Expression[Func[int32]]) int32 -> 1`
            case 1: `func Pick(f Expression[Action]) int32 -> 2
func Pick(f Expression[Func[int32]]) int32 -> 1`
            default: `func Pick[T](v T, f Expression[Action[T]]) int32 -> 2
func Pick[T, R](v T, f Expression[Func[T, R]]) int32 -> 1`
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
            Encoding.UTF8.GetBytes("func\nfunc\naction\nq => q\n".ReplaceLineEndings(Environment.NewLine)),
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
