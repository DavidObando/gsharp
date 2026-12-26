// <copyright file="Issue6893SuspendingDeferTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import System
import System.IO
import System.Text
import Xunit

class Issue6893SuspendingDeferTests {
    @Theory
    @InlineData("open func", "", "Runner().Run(fail)")
    @InlineData("func", "", "Runner().Run(fail)")
    @InlineData("suspend func", "", "Runner().Run(fail)")
    @InlineData("async func", " Task", "Runner().Run(fail).GetAwaiter().GetResult()")
    func CapturesOperandsBeforeTheBodyAndCompletesCallsInReverseOrder(
        declaration string,
        result string,
        invoke string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Threading.Tasks

suspend func Clean(label string) {
    Console.Write("start-" + label + ";")
    await Task.Delay(1)
    Console.Write("end-" + label + ";")
}

class Cleanup {
    suspend func Run(label string) { Clean(label) }
}

func Receiver() Cleanup {
    Console.Write("receiver;")
    return Cleanup()
}

func Argument(label string) string {
    Console.Write("arg-" + label + ";")
    return label
}

open class Runner {
    DECL Run(fail bool)RESULT {
        defer Clean(Argument("one"))
        defer Receiver().Run(Argument("two"))
        Console.Write("body;")
        if fail { throw Exception("failed") }
    }
}

func Main() {
    for fail in []bool{false, true} {
        try {
            INVOKE
            Console.Write("normal;")
        } catch (e Exception) {
            Console.Write(e.Message + ";")
        }
    }
}`.Replace("DECL", declaration).Replace("RESULT", result).Replace("INVOKE", invoke)
        let (code, log) = fixture.TryCompile(source, "defer_order", true)
        Assert.True(code == 0, log)
        if declaration == "open func" {
            Assert.Contains("defer_order.gs(26,15,26,37): warning GS0558: 'Clean'", log)
            Assert.Contains("defer_order.gs(27,26,27,46): warning GS0558: 'Run'", log)
            Assert.Equal(2, log.Split("warning GS0558", StringSplitOptions.None).Length - 1)
        } else {
            Assert.DoesNotContain("GS0558", log)
        }
        let trace = "arg-one;receiver;arg-two;body;start-two;end-two;start-one;end-one;"
        Assert.Equal(
            Encoding.UTF8.GetBytes(trace + "normal;" + trace + "failed;"),
            fixture.RunBytes(Path.Combine(fixture.Directory, "defer_order.dll"))
        )
    }

    @Fact
    func DeclaredCleanupCompletesAfterScopeCancellation() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let app = fixture.Compile(`import System

suspend func Cleanup(done chan[int32]) {
    done <- 7
    Console.Write("clean;")
}

suspend func Worker(ready chan[int32], empty in chan[int32], done chan[int32]) {
    defer Cleanup(done)
    Console.Write("body;")
    ready <- 1
    let unused = <-empty
}

func Fail(ready in chan[int32]) {
    let unused = <-ready
    throw Exception("child failed")
}

func Main() {
    let ready = chan[int32]()
    let empty = chan[int32]()
    let done = chan[int32](1)
    try {
        scope {
            go Worker(ready, empty, done)
            go Fail(ready)
        }
    } catch (e Exception) {
        Console.Write(e.GetType().Name + ";")
    }
    Console.Write(<-done)
}`, "defer_shield", true)
        Assert.Equal(Encoding.UTF8.GetBytes("body;clean;ScopeException;7"), fixture.RunBytes(app))
    }
}
