// <copyright file="Issue7024PhasedLambdaInferenceTests.gs" company="GSharp">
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

class Issue7024PhasedLambdaInferenceTests {
    @Fact
    func QueryableSelectManyInfersTheCollectionBeforeTheResultSelector() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq
let xs = []int32{1, 2}
let ys = []int32{10, 20}
let query = xs.AsQueryable().SelectMany(t -> ys, (t, c) -> t * c)
let mixed = xs.AsQueryable().SelectMany(t -> ys, (t, c int32) -> t * c)
let plain = xs.SelectMany(t -> ys, (t, c) -> t * c)
let grouped = xs.AsQueryable().GroupBy(t -> t % 2, t -> t + 3, (key, group) -> key + group.Sum())
Console.WriteLine(string.Join(",", query.ToArray()))
Console.WriteLine(string.Join(",", mixed.ToArray()))
Console.WriteLine(string.Join(",", plain.ToArray()))
Console.WriteLine(string.Join(",", grouped.ToArray()))
`, "SelectMany7024", true, "/r:" + typeof(Queryable).Assembly.Location, "/r:" + typeof(Enumerable).Assembly.Location)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "10,20,20,40\n10,20,20,40\n10,20,20,40\n5,5\n".ReplaceLineEndings(Environment.NewLine)
            ),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func SourceAndImportedMethodsInferFromAnEarlierOrLaterLiteral() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let api = fixture.CompileCSharp(`using System;
using System.Linq.Expressions;
namespace Imported7024;
public static class ImportedApi {
    public static string F<T, U, R>(T x, Expression<Func<U, R>> g, Expression<Func<T, U>> f) => typeof(R).Name;
}
`, "Imported7024")
        let program = fixture.Compile(`import System
import System.Linq.Expressions
import Imported7024
class Api { shared {
    func F[T, U, R](x T, f Func[T, U], g Func[U, R]) string -> typeof(R).Name
} }
Console.WriteLine(Api.F(1, (x int32) -> x + 1, u -> u * 2))
Console.WriteLine(ImportedApi.F(1, u -> u * 2, x -> x + 1))
`, "Dependent7024", true, "/r:" + api)
        Assert.Equal("Int32\nInt32\n", fixture.Run(program))
    }

    @Fact
    func ADependentBodyErrorIsReportedAtTheCallInsideTheLambdaOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Linq
let ys = []int32{1, 2}
let xs = ys.AsQueryable()
let result = xs.SelectMany(t -> ys, (t, c) -> c.Nope())
`, "DependentError7024", true, "/r:" +
            typeof(Queryable).Assembly.Location, "/r:" + typeof(Enumerable).Assembly.Location)
        Assert.NotEqual(0, code)
        Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("error GS0159: Cannot find function Nope."))
        )
        Assert.Contains("(4,49,4,55): error GS0159:", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(2)
    @InlineData(4)
    @InlineData(6)
    func NestedDependentSelectorsBindTheirBodiesOnce(depth int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        var expression = "2"
        for var i = 0; i < depth; i++ {
            expression = "xs.SelectMany(t -> ys, (t, c) -> " + expression + ").Count()"
        }
        let path = Path.Combine(fixture.Directory, "NestedSelectMany7024.gs")
        var binds = 0
        LambdaBinder.LiteralBodyBound = (lambda LambdaExpressionSyntax) -> {
            if lambda.Location.FileName == path {
                binds++
            }
        }
        try {
            let program = fixture.Compile(
                "import System\nimport System.Linq\nlet ys = []int32{1, 2}\nlet xs = ys.AsQueryable()\nConsole.WriteLine(" +
                    expression +
                    ")\n",
                "NestedSelectMany7024",
                true,
                "/r:" + typeof(Queryable).Assembly.Location,
                "/r:" + typeof(Enumerable).Assembly.Location
            )
            Assert.Equal("4\n", fixture.Run(program))
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        Assert.Equal(2 * depth, binds)
    }
}
