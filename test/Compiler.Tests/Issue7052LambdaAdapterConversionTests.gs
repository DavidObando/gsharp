// <copyright file="Issue7052LambdaAdapterConversionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.Linq
import Xunit

class Issue7052LambdaAdapterConversionTests {
    @Fact
    func AsyncVoidAdaptersPreserveTheExistingConversionBoundary() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, diagnostic) = fixture.TryCompile(`import System
import System.Threading.Tasks
let f Action[int32] = async (x int32) -> { await Task.Yield() }
`, "AsyncVoidRejection7052", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(3,23,3,64): error GS0155:", diagnostic, StringComparison.Ordinal)

        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
class Q { func Invoke[T](x T, f(T) -> void) { f(x) } }
let completed = TaskCompletionSource[int32]()
Q().Invoke(3, async (x int32) -> {
    await Task.Yield()
    completed.SetResult(x)
})
Console.WriteLine(completed.Task.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult())
let collected = TaskCompletionSource[int32]()
List[int32]{4}.ForEach(async (x int32) -> {
    await Task.Yield()
    collected.SetResult(x)
})
Console.WriteLine(collected.Task.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult())
let threaded = TaskCompletionSource[int32]()
let worker = Thread(async () -> {
    await Task.Yield()
    threaded.SetResult(5)
})
worker.Start()
worker.Join()
Console.WriteLine(threaded.Task.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult())
let task Task[int32] = Task.Run(async () -> {
    await Task.Yield()
    return 6
})
Console.WriteLine(task.GetAwaiter().GetResult())
`, "AsyncVoidExecution7052", true)
        IlVerifier.Verify(program)
        Assert.Equal("3\n4\n5\n6\n", fixture.Run(program))
    }

    @Fact
    func ExactDelegateParametersAreAdaptedToTheirWrittenType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
delegate First(x int32) int32;
delegate Second(x int32) int32;
class Q {
    func Named[T](value T, f Func[First, T]) T -> f((x int32) -> x + 1)
    func Nullable[T](value T, f Func[First?, T]) T -> f(nil)
    func Structural[T](value T, f Func[Func[int32, int32], T]) T -> f((x int32) -> x + 2)
}
Console.WriteLine(Q().Named(0, (f (int32) -> int32) -> f(3)))
Console.WriteLine(Q().Named(0, (f Second) -> f(3)))
Console.WriteLine(Q().Nullable(0, (f Second?) -> f?(3) ?? 5))
Console.WriteLine(Q().Structural(0, (f Second) -> f(3)))
`, "ExactDelegateParameters7052", true)
        Assert.Equal("4\n4\n5\n5\n", fixture.Run(program))
    }

    @Fact
    func VoidAndAsyncLiteralsCannotSupplyASynchronousValue() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
class Q {
    func A[T](x T, f(T) -> int32) int32 -> f(x)
    func B[T](x T, f Func[T, int32]) int32 -> f(x)
}
func Nothing() { }
Q().A(3, async (x int32) -> x)
Q().A(3, (x int32) -> { })
Q().B(3, (x int32) -> Nothing())
Q().B(3, async (x int32) -> x)
Q().B(3, (x int32, y int32) -> x)
`, "VoidAsync7052", true)
        Assert.NotEqual(0, code)
        for line in[]int32{7, 8, 9, 10, 11} {
            Assert.Single(
                output
                    .Split('\n')
                    .Where((message string) -> message.Contains("(${line},") && message.Contains(": error GS"))
            )
        }
    }

    @Fact
    func AsyncResultCanWidenToObjectAndParametersCanDifferInReferenceAnnotations() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq
import System.Threading.Tasks
class Q {
    func O[T](x T, f Func[T, object]) object -> f(x)
    func Visit[T](x T, f Func[string?, T]) T -> f("ok")
}
let task = cast[Task[int32]](Q().O(3, async (x int32) -> x + 1))
Console.WriteLine(task.GetAwaiter().GetResult())
let xs = []string?{"ok"}
xs.ToList().ForEach((s string) -> Console.WriteLine(s))
Array.ForEach(xs, (s string) -> Console.WriteLine(s))
Console.WriteLine(xs.Select((s string) -> s.Length).Single())
Console.WriteLine(Q().Visit(0, (s string) -> s.Length))
`, "AsyncObject7052", true, "/r:" + typeof(Enumerable).Assembly.Location)
        Assert.Equal("4\nok\nok\n2\n2\n", fixture.Run(program))
    }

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
