// <copyright file="Issue6980ExpressionOverloadTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Text
import Xunit

class Issue6980ExpressionOverloadTests {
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
