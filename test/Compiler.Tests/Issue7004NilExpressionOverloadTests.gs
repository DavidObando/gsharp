// <copyright file="Issue7004NilExpressionOverloadTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Text
import Xunit

class Issue7004NilExpressionOverloadTests {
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
