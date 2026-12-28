// <copyright file="Issue7080SharedGenericLambdaInferenceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

class Issue7080SharedGenericLambdaInferenceTests {
    @Theory
    @InlineData("nil")
    @InlineData("1")
    @InlineData("{ }")
    @InlineData("Console.WriteLine()")
    func ContextualLambdaDoesNotFixTheMethodsOwnInputType(body string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
class Q { shared { func M[T](f Action[T]) string -> "action" } }
Console.WriteLine(Q.M(x -> ` + body + `))
`, "Unfixed7080", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,21,3,22): error GS0151:", output, StringComparison.Ordinal)
    }

    @Fact
    func SharedCallsCanStillUseExplicitInferredAndLexicallyScopedArguments() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
class Q { shared {
    func M[T](f Action[T]) string -> "action"
    func With[T](x T, f Action[T]) string {
        f(x)
        return "called"
    }
} }
func Through[T](x T) string -> Q.With(x, (y T) -> Console.WriteLine(y))
Console.WriteLine(Q.M[int32](x -> { }))
Console.WriteLine(Through(7))
`, "Fixed7080", true)
        Assert.Equal("action\n7\ncalled\n", fixture.Run(program))
    }
}
