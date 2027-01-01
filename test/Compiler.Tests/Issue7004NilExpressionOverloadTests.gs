// <copyright file="Issue7004NilExpressionOverloadTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Linq
import System.Text
import Xunit

class Issue7004NilExpressionOverloadTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    func GenericTreeProbesPreserveNullableAndPlatformResultArguments(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
namespace NilGeneric7081;
public static class Api {
    public static string Platform() => "a";
    public static string H<T>(T value, Expression<Func<T, T>> f) => "func";
    public static string H<T>(T value, Expression<Action<T>> f) => "action";
    public static string Plain<T>(T value, Func<T, T> f) => "func";
    public static string Plain<T>(T value, Action<T> f) => "action";
    public static string ArrayResult<T>(T value, Expression<Func<T, T[]>> f) => "func";
    public static string ArrayResult<T>(T value, Expression<Action<T>> f) => "action";
}
`, "NilGeneric7081", explicitReferences: explicitReferences)
        let program = fixture.Compile(`import System
import NilGeneric7081
Console.WriteLine(Api.H(Api.Platform(), x -> nil))
Console.WriteLine(Api.H[string?]("a", x -> nil))
Console.WriteLine(Api.H[string]("a", x -> nil))
Console.WriteLine(Api.H(1, x -> nil))
Console.WriteLine(Api.H([]int32{1}, x -> nil))
Console.WriteLine(Api.Plain(Api.Platform(), x -> nil))
let s string? = Api.Platform()
Console.WriteLine(Api.Plain(s, x -> nil))
Console.WriteLine(Api.Plain[string]("a", x -> nil))
Console.WriteLine(Api.ArrayResult(s, x -> x.ToString()))
`, "GenericNilTreeTargets", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + api).ToArray())
        IlVerifier.Verify(program, []string{api})
        Assert.Equal(
            "func\nfunc\nfunc\naction\naction\naction\naction\naction\naction\n".ReplaceLineEndings(
                Environment.NewLine
            ),
            fixture.Run(program)
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func GenericNilLambdaProbeDoesNotRequireRecoveredTypeArguments(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const contract = `#nullable disable
using System;
using System.Linq.Expressions;
namespace NilGeneric7091;
public static class Api {
    public static string H<T>(T value, Expression<Func<T, T>> f) => "func";
    public static string H<T>(T value, Expression<Action<T>> f) => "action";
}
`
        let api = if explicitReferences {
            fixture.CompileCSharpAgainst(contract, "NilGeneric7091", ReferenceClosure.RefPackAssemblies())
        } else {
            fixture.CompileCSharp(contract, "NilGeneric7091")
        }
        let program = fixture.Compile(`import System
import NilGeneric7091
func W[T](w T) string -> Api.H(w, x -> nil)
Console.WriteLine(W("a"))
`, "GenericNilLambdaProbe", true, fixture.ReferencePackArguments(explicitReferences).Append("/r:" + api).ToArray())
        IlVerifier.Verify(program, []string{api})
        Assert.Equal("action" + Environment.NewLine, fixture.Run(program))
    }

    @Fact
    func NestedDelegateResultsPreferAValueReturningDelegate() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
namespace NilNested7004;
public static class Api {
    public static string N(Expression<Func<Action>> f) => "tree";
    public static string N(Func<Func<string>> f) => f() == null ? "delegate nil" : "wrong";
    public static string Deep(Func<Func<Func<string>>> f) => f() == null ? "deep nil" : "wrong";
    public static string Deep(Expression<Func<Func<Action>>> f) => "tree";
    public static string Alone(Expression<Func<Action>> f) => f.Compile()() == null ? "tree nil" : "wrong";
    public static string Tie(Expression<Func<Func<string>>> f) => "tree";
    public static string Tie(Func<Func<string>> f) => "delegate";
}
`, "NilNested7004Api")
        let program = fixture.Compile(`import System
import NilNested7004
Console.WriteLine(Api.N(() -> nil))
Console.WriteLine(Api.Deep(() -> nil))
Console.WriteLine(Api.Alone(() -> nil))
`, "NilNested7004Consumer", true, "/r:" + api)
        Assert.Equal("delegate nil\ndeep nil\ntree nil\n", fixture.Run(program))
        let (code, output) = fixture.TryCompile(`import NilNested7004
let result = Api.Tie(() -> nil)
`, "NilNestedTie7004", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains(": error GS0160:", output, StringComparison.Ordinal)
    }

    @Fact
    func NilExpressionTreeAndPlainDelegateStayAmbiguous() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace NilMixed7004;
public static class Api {
    public static string TaskTree(Expression<Func<string, Task>> f) => "task tree";
    public static string TaskTree(Func<string, int?> f) => "delegate";
    public static string TextTree(Func<string, int?> f) => "delegate";
    public static string TextTree(Expression<Func<string, string>> f) => "text tree";
}
`, "NilMixed7004Api")
        let (code, output) = fixture.TryCompile(`import System
import NilMixed7004
Console.WriteLine(Api.TaskTree((x string) -> nil))
Console.WriteLine(Api.TextTree((x string) -> nil))
`, "NilMixed7004Consumer", true, "/r:" + api)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,23,3,50): error GS0160:", output, StringComparison.Ordinal)
        Assert.Contains("(4,23,4,50): error GS0160:", output, StringComparison.Ordinal)
    }

    @Fact
    func ImportedNilOnlyLambdaUsesTheTaskTreeInEitherOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`#nullable disable
using System;
using System.Linq.Expressions;
using System.Threading.Tasks;
namespace Nil7004;
public class Svc { }
public static class Api {
    public static string Enqueue<T>(Expression<Action<T>> f) => "action";
    public static string Enqueue<T>(Expression<Func<T, Task>> f) => f.Compile()(default) == null ? "nil task" : "task";
    public static string Reverse<T>(Expression<Func<T, Task>> f) => Enqueue(f);
    public static string Reverse<T>(Expression<Action<T>> f) => "action";
}
`, "Nil7004Api")
        let program = fixture.Compile(`import System
import Nil7004
Console.WriteLine(Api.Enqueue[Svc](x -> nil))
Console.WriteLine(Api.Reverse[Svc](x -> nil))
Console.WriteLine(Api.Enqueue[Svc]((x Svc) -> nil))
`, "Nil7004Consumer", true, "/r:" + api)
        Assert.Equal(
            Encoding.UTF8.GetBytes("nil task\nnil task\nnil task\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
