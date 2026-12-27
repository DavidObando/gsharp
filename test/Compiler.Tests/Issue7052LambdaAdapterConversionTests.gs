// <copyright file="Issue7052LambdaAdapterConversionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import Xunit

class Issue7052LambdaAdapterConversionTests {
    @Fact
    func GenericInstanceLiteralsDoNotCastTheirResultsOrParameters() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
class Q {
    func B[T, U](x T, f Func[T, U], g Func[U, bool]) bool -> g(f(x))
    func I[T](x T, f Func[T, int32]) int32 -> f(x)
    func A[T](x T, f(T) -> int32) int32 -> f(x)
}
Q().B(3, (x int32) -> x + 1, (u int32) -> 7)
Q().I(3, (x int32) -> int64(x) + 5000000000L)
Q().A(3, (x int32) -> 1.5)
Q().I[int64](3, (x int32) -> x)
Q().A[object]("s", (x Q) -> 3)
`, "Invalid7052", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(7,43,7,44): error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains("(8,23,8,45): error GS0156:", output, StringComparison.Ordinal)
        Assert.Contains("(9,23,9,26): error GS0156:", output, StringComparison.Ordinal)
        Assert.Contains("(10,18,10,19): error GS0156:", output, StringComparison.Ordinal)
        Assert.Contains("(11,21,11,22): error GS0156:", output, StringComparison.Ordinal)
    }

    @Fact
    func GenericInstanceLiteralsStillUseImplicitResultConversions() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading.Tasks
data struct Value(Number int32)
class Q {
    func W[T](x T, f Func[T, int64]) int64 -> f(x)
    func C[T](x T, f Func[T, uint8]) uint8 -> f(x)
    func B[T](x T, f Func[T, object]) object -> f(x)
    func S[T](x T, f(T) -> object) object -> f(x)
    func N[T](x T, f Func[T, string?]) bool -> f(x) == nil
    func V[T](x T, f Func[T, int32?]) bool -> f(x) == nil
    func A[T](x T, f Func[T, Task[int64]]) int64 -> f(x).GetAwaiter().GetResult()
}
Console.WriteLine(Q().W(3, (x int32) -> x))
Console.WriteLine(Q().C(3, (x int32) -> 255))
Console.WriteLine(Q().B(3, (x int32) -> x))
Console.WriteLine(Q().S(3, (x int32) -> Value(x)))
Console.WriteLine(Q().N(3, (x int32) -> nil))
Console.WriteLine(Q().V(3, (x int32) -> nil))
Console.WriteLine(Q().A(3, async (x int32) -> x - 4))
`, "Implicit7052", true)
        Assert.Equal("3\n255\n3\nValue { Number = 3 }\nTrue\nTrue\n-1\n", fixture.Run(program))
    }
}
