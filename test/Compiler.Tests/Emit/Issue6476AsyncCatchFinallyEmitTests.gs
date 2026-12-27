// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #6476: async `try/catch/finally` must execute `finally` on every
/// catch exit (`rethrow`, `throw`, `return`, `break`, `continue`, callee throw,
/// and awaited handlers) before and after suspension.
open class Issue6476AsyncCatchFinallyEmitTests {
    @Fact
    func AllIssue6476ReproCases_RunFinallyAcrossAllCatchExits() {
        const Source = `package Issue6476Repro
import System
import System.Threading.Tasks

var log = ""

class Probe : IDisposable {
    private let name string

    init(name string) {
        this.name = name
    }

    func Dispose() {
        log += "[${this.name} disposed]"
    }
}

async func ReturnFromCatch() Task[bool] {
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        return false
    } finally {
        log += "[catch-return]"
    }
}

async func RethrowFromCatch() Task[bool] {
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        rethrow
    } finally {
        log += "[catch-rethrow]"
    }
}

async func ThrowNewFromCatch() Task[bool] {
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        throw ArgumentException("y")
    } finally {
        log += "[catch-throw-new]"
    }
}

async func FallThroughCatch() Task[bool] {
    var r = true
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        r = false
    } finally {
        log += "[catch-fallthrough]"
    }
    return r
}

async func NoAwaitBeforeThrow() Task[bool] {
    try {
        throw InvalidOperationException("x")
    } catch (e Exception) {
        return false
    } finally {
        log += "[catch-return-noawait]"
    }
}

async func UsingThenReturnFromCatch() Task[bool] {
    using let p = Probe("using")
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        return false
    }
}

async func NestedOuterFinally() Task[bool] {
    try {
        try {
            await Task.Yield()
            throw InvalidOperationException("x")
        } catch (e Exception) {
            return false
        }
    } finally {
        log += "[outer-finally]"
    }
}

async func ReturnFromCatchVoid() Task {
    try {
        await Task.Yield()
        throw InvalidOperationException("x")
    } catch (e Exception) {
        return
    } finally {
        log += "[catch-return-void]"
    }
}

async func RunAll() Task {
    let r1 = await ReturnFromCatch()
    Console.WriteLine("r1=${r1}")
    try {
        let _ = await RethrowFromCatch()
        Console.WriteLine("r2=unexpected")
    } catch (e InvalidOperationException) {
        Console.WriteLine("r2=${e.Message}")
    }
    try {
        let _ = await ThrowNewFromCatch()
        Console.WriteLine("r3=unexpected")
    } catch (e ArgumentException) {
        Console.WriteLine("r3=${e.Message}")
    }
    let r4 = await FallThroughCatch()
    Console.WriteLine("r4=${r4}")
    let r5 = await NoAwaitBeforeThrow()
    Console.WriteLine("r5=${r5}")
    let r6 = await UsingThenReturnFromCatch()
    Console.WriteLine("r6=${r6}")
    let r7 = await NestedOuterFinally()
    Console.WriteLine("r7=${r7}")
    await ReturnFromCatchVoid()
    Console.WriteLine("log=${log}")
}

RunAll().GetAwaiter().GetResult()
`
        let output = CompileVerifyAndRun(Source)
        let expected = `r1=False
r2=x
r3=y
r4=False
r5=False
r6=False
r7=False
log=[catch-return][catch-rethrow][catch-throw-new][catch-fallthrough][catch-return-noawait][using disposed][outer-finally][catch-return-void]
`.ReplaceLineEndings(Environment.NewLine)
        Assert.Equal(expected, output)
    }

    @Fact
    func AsyncCatchRethrowAndThrow_PreserveStackTraceNestingAndFinallyOverride() {
        const Source = `package Issue6476StackAndNesting
import System
import System.Threading.Tasks

var log = ""

func DeepThrow(depth int32) {
    if depth > 0 {
        DeepThrow(depth - 1)
        return
    }
    throw InvalidOperationException("deep-boom")
}

func HelperThatThrows() {
    throw FormatException("helper-boom")
}

async func RethrowPreservesStackTrace() Task {
    try {
        await Task.Yield()
        DeepThrow(2)
    } catch (e Exception) {
        rethrow
    } finally {
        log += "[rethrow-trace-fin]"
    }
}

async func NestedTryCatchFinallyRethrow() Task {
    try {
        try {
            await Task.Yield()
            throw InvalidOperationException("nested-x")
        } catch (e Exception) {
            rethrow
        } finally {
            log += "[inner-fin]"
        }
    } finally {
        log += "[outer-fin]"
    }
}

async func FinallyThrowsOverridesCatchRethrow() Task {
    try {
        await Task.Yield()
        throw InvalidOperationException("from-try")
    } catch (e Exception) {
        rethrow
    } finally {
        log += "[override-fin]"
        throw ApplicationException("from-finally")
    }
}

async func CalleeThrowsInsideCatch() Task {
    try {
        await Task.Yield()
        throw InvalidOperationException("orig")
    } catch (e Exception) {
        HelperThatThrows()
    } finally {
        log += "[callee-fin]"
    }
}

async func BareCatchAndWhenFilter(matchFilter bool) Task {
    try {
        await Task.Yield()
        throw InvalidOperationException(if matchFilter { "hit" } else { "miss" })
    } catch (e InvalidOperationException) when (e.Message == "hit") {
        log += "[filter-hit]"
        rethrow
    } catch {
        log += "[bare-catch]"
        rethrow
    } finally {
        log += "[filter-fin]"
    }
}

async func RunAll() Task {
    try {
        await RethrowPreservesStackTrace()
    } catch (e InvalidOperationException) {
        let trace = e.StackTrace ?? ""
        Console.WriteLine("trace-has-deep=" + trace.Contains("DeepThrow").ToString())
    }
    try {
        await NestedTryCatchFinallyRethrow()
    } catch (e InvalidOperationException) {
        Console.WriteLine("nested=" + e.Message)
    }
    try {
        await FinallyThrowsOverridesCatchRethrow()
    } catch (e ApplicationException) {
        Console.WriteLine("override=" + e.Message)
    }
    try {
        await CalleeThrowsInsideCatch()
    } catch (e FormatException) {
        Console.WriteLine("callee=" + e.Message)
    }
    try {
        await BareCatchAndWhenFilter(true)
    } catch (e InvalidOperationException) {
        Console.WriteLine("f1=" + e.Message)
    }
    try {
        await BareCatchAndWhenFilter(false)
    } catch (e InvalidOperationException) {
        Console.WriteLine("f2=" + e.Message)
    }
    Console.WriteLine("log=" + log)
}

RunAll().GetAwaiter().GetResult()
`
        let output = CompileVerifyAndRun(Source)
        let expected = `trace-has-deep=True
nested=nested-x
override=from-finally
callee=helper-boom
f1=hit
f2=miss
log=[rethrow-trace-fin][inner-fin][outer-fin][override-fin][callee-fin][filter-hit][filter-fin][bare-catch][filter-fin]
`.ReplaceLineEndings(Environment.NewLine)
        Assert.Equal(expected, output)
    }

    @Fact
    func AsyncCatchFinally_AwaitedHandlersLoopsUsingAndAsyncVariants() {
        const Source = `package Issue6476Siblings
import System
import System.Collections.Generic
import System.Threading.Tasks

shared class Trace {
    var Log string = ""
}

class SyncProbe : IDisposable {
    private let name string
    init(name string) { this.name = name }
    func Dispose() { Trace.Log += "[dispose:${this.name}]" }
}

class AsyncProbe : IAsyncDisposable {
    private let name string
    init(name string) { this.name = name }
    async func DisposeAsync() ValueTask {
        await Task.Yield()
        Trace.Log += "[adispose:${this.name}]"
    }
}

async func AwaitOnlyInCatch_SyncFinally(mode int32) Task[int32] {
    try {
        throw InvalidOperationException("c")
    } catch (e Exception) {
        await Task.Yield()
        Trace.Log += "[acatch-${mode}]"
        if mode == 0 {
            return 10
        }
        if mode == 1 {
            rethrow
        }
        throw ArgumentException("a")
    } finally {
        Trace.Log += "[sfin-${mode}]"
    }
}

async func AwaitedFinally_SyncCatchRethrowAndThrow(doRethrow bool) Task {
    try {
        await Task.Yield()
        throw InvalidOperationException("af")
    } catch (e Exception) {
        if doRethrow {
            rethrow
        }
        throw ArgumentException("af-new")
    } finally {
        await Task.Yield()
        Trace.Log += "[afin-${doRethrow}]"
    }
}

async func LoopBreakContinueRethrow() Task {
    for var i = 0; i < 3; i++ {
        try {
            await Task.Yield()
            throw InvalidOperationException("iter-${i}")
        } catch (e Exception) {
            if i == 0 {
                continue
            }
            if i == 1 {
                break
            }
            rethrow
        } finally {
            Trace.Log += "[loop-${i}]"
        }
    }
}

async func UsingAndAwaitUsingRethrow() ValueTask[int32] {
    using let s = SyncProbe("s")
    await using let a = AsyncProbe("a")
    try {
        await Task.Yield()
        throw InvalidOperationException("u")
    } catch (e Exception) {
        rethrow
    } finally {
        Trace.Log += "[u-fin]"
    }
}

async func ValueTaskVoidThrowNew() ValueTask {
    try {
        await Task.Yield()
        throw InvalidOperationException("vt")
    } catch (e Exception) {
        throw ArgumentException("vt-new")
    } finally {
        Trace.Log += "[vt-fin]"
    }
}

async func AsyncIteratorRethrow(awaitInFinally bool) IAsyncEnumerable[int32] {
    yield 1
    try {
        await Task.Yield()
        throw InvalidOperationException("iter-boom")
    } catch (e Exception) {
        rethrow
    } finally {
        if awaitInFinally {
            await Task.Yield()
        }
        Trace.Log += "[iter-fin-${awaitInFinally}]"
    }
}

async func RunAll() Task {
    let r0 = await AwaitOnlyInCatch_SyncFinally(0)
    Console.WriteLine("m0=${r0}")
    try {
        let _ = await AwaitOnlyInCatch_SyncFinally(1)
    } catch (e InvalidOperationException) {
        Console.WriteLine("m1=${e.Message}")
    }
    try {
        let _ = await AwaitOnlyInCatch_SyncFinally(2)
    } catch (e ArgumentException) {
        Console.WriteLine("m2=${e.Message}")
    }
    try {
        await AwaitedFinally_SyncCatchRethrowAndThrow(true)
    } catch (e InvalidOperationException) {
        Console.WriteLine("af1=${e.Message}")
    }
    try {
        await AwaitedFinally_SyncCatchRethrowAndThrow(false)
    } catch (e ArgumentException) {
        Console.WriteLine("af2=${e.Message}")
    }
    await LoopBreakContinueRethrow()
    try {
        let _ = await UsingAndAwaitUsingRethrow()
    } catch (e InvalidOperationException) {
        Console.WriteLine("u=${e.Message}")
    }
    try {
        await ValueTaskVoidThrowNew()
    } catch (e ArgumentException) {
        Console.WriteLine("vt=${e.Message}")
    }
    let lambda Func[Task] = async func () Task {
        try {
            await Task.Yield()
            throw InvalidOperationException("lam")
        } catch (e Exception) {
            rethrow
        } finally {
            Trace.Log += "[lam-fin]"
        }
    }
    try {
        await lambda()
    } catch (e InvalidOperationException) {
        Console.WriteLine("lam=${e.Message}")
    }
    try {
        await for item in AsyncIteratorRethrow(false) {
            Console.WriteLine("it0=${item}")
        }
    } catch (e InvalidOperationException) {
        Console.WriteLine("it0-ex=${e.Message}")
    }
    try {
        await for item in AsyncIteratorRethrow(true) {
            Console.WriteLine("it1=${item}")
        }
    } catch (e InvalidOperationException) {
        Console.WriteLine("it1-ex=${e.Message}")
    }
    Console.WriteLine("log=" + Trace.Log)
}

RunAll().GetAwaiter().GetResult()
`
        let output = CompileVerifyAndRun(Source)
        let expected = `m0=10
m1=c
m2=a
af1=af
af2=af-new
u=u
vt=vt-new
lam=lam
it0=1
it0-ex=iter-boom
it1=1
it1-ex=iter-boom
log=[acatch-0][sfin-0][acatch-1][sfin-1][acatch-2][sfin-2][afin-True][afin-False][loop-0][loop-1][u-fin][adispose:a][dispose:s][vt-fin][lam-fin][iter-fin-False][iter-fin-True]
`.ReplaceLineEndings(Environment.NewLine)
        Assert.Equal(expected, output)
    }

    @Fact
    func AwaitOnlyInCatch_SyncFinally_PreservesOuterWhenFilterOrder() {
        const Source = `package Issue6476OuterFilterOrder
import System
import System.Threading.Tasks

shared class Trace {
    var Log string = ""
    var InnerFinallyRan bool = false
}

func RecordFilter(tag string) bool {
    let sawFinally = Trace.InnerFinallyRan
    Trace.Log += "[filter:${tag}:finally=${sawFinally}]"
    return !sawFinally
}

async func UnmatchedException() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            throw ArgumentException("unmatched")
        } catch (e InvalidOperationException) {
            await Task.Yield()
            Trace.Log += "[unexpected-inner-catch]"
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e ArgumentException) when (RecordFilter("unmatched")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e ArgumentException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func MatchedAwaitedCatchRethrow() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            throw InvalidOperationException("rethrown")
        } catch (e InvalidOperationException) {
            await Task.Yield()
            Trace.Log += "[acatch]"
            rethrow
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e InvalidOperationException) when (RecordFilter("rethrown")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e InvalidOperationException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func MatchedAwaitedCatchReturn() Task[int32] {
    Trace.InnerFinallyRan = false
    try {
        throw InvalidOperationException("handled")
    } catch (e InvalidOperationException) {
        await Task.Yield()
        Trace.Log += "[acatch-ret]"
        return 42
    } finally {
        Trace.InnerFinallyRan = true
        Trace.Log += "[inner-finally]"
    }
}

async func RunAll() Task {
    await UnmatchedException()
    await MatchedAwaitedCatchRethrow()
    let r = await MatchedAwaitedCatchReturn()
    Console.WriteLine("r=${r}")
    Console.WriteLine("log=" + Trace.Log)
}

RunAll().GetAwaiter().GetResult()
`
        let output = CompileVerifyAndRun(Source)
        let expected = `r=42
log=[filter:unmatched:finally=False][inner-finally][outer-catch:unmatched][acatch][filter:rethrown:finally=False][inner-finally][outer-catch:rethrown][acatch-ret][inner-finally]
`.ReplaceLineEndings(Environment.NewLine)
        Assert.Equal(expected, output)
    }

    @Fact
    func AwaitInTry_SyncCatchFinally_PreservesOuterWhenFilterOrder() {
        const Source = `package Issue6476AwaitInTryOuterFilterOrder
import System
import System.Threading.Tasks

shared class Trace {
    var Log string = ""
    var InnerFinallyRan bool = false
}

func RecordFilter(tag string) bool {
    let sawFinally = Trace.InnerFinallyRan
    Trace.Log += "[filter:${tag}:finally=${sawFinally}]"
    return !sawFinally
}

func HelperThatThrows() {
    throw FormatException("from-callee")
}

async func RethrowFromSyncCatch() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            await Task.Yield()
            throw InvalidOperationException("rethrow-x")
        } catch (e InvalidOperationException) {
            rethrow
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e InvalidOperationException) when (RecordFilter("rethrow")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e InvalidOperationException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func ThrowNewFromSyncCatch() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            await Task.Yield()
            throw InvalidOperationException("orig")
        } catch (e InvalidOperationException) {
            throw ArgumentException("new-y")
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e ArgumentException) when (RecordFilter("throw-new")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e ArgumentException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func CalleeThrowFromSyncCatch() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            await Task.Yield()
            throw InvalidOperationException("orig")
        } catch (e InvalidOperationException) {
            HelperThatThrows()
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e FormatException) when (RecordFilter("callee")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e FormatException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func UnmatchedAfterAwait() Task {
    Trace.InnerFinallyRan = false
    try {
        try {
            await Task.Yield()
            throw ArgumentException("unmatched")
        } catch (e InvalidOperationException) {
            Trace.Log += "[unexpected-inner-catch]"
        } finally {
            Trace.InnerFinallyRan = true
            Trace.Log += "[inner-finally]"
        }
    } catch (e ArgumentException) when (RecordFilter("unmatched")) {
        Trace.Log += "[outer-catch:" + e.Message + "]"
    } catch (e ArgumentException) {
        Trace.Log += "[wrong-fallback]"
    }
}

async func RunAll() Task {
    await RethrowFromSyncCatch()
    await ThrowNewFromSyncCatch()
    await CalleeThrowFromSyncCatch()
    await UnmatchedAfterAwait()
    Console.WriteLine("log=" + Trace.Log)
}

RunAll().GetAwaiter().GetResult()
`
        let output = CompileVerifyAndRun(Source)
        let expected = `log=[filter:rethrow:finally=False][inner-finally][outer-catch:rethrow-x][filter:throw-new:finally=False][inner-finally][outer-catch:new-y][filter:callee:finally=False][inner-finally][outer-catch:from-callee][filter:unmatched:finally=False][inner-finally][outer-catch:unmatched]
`.ReplaceLineEndings(Environment.NewLine)
        Assert.Equal(expected, output)
    }

    shared {
        private func CompileVerifyAndRun(source string) string {
            let directory = Path.Combine(AppContext.BaseDirectory, "Issue6476Emit_" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory)
            try {
                let sourcePath = Path.Combine(directory, "test.gs")
                let outputPath = Path.Combine(directory, "test.dll")
                File.WriteAllText(sourcePath, source)
                using let stdout = StringWriter()
                using let stderr = StringWriter()
                let previousOut = Console.Out
                let previousError = Console.Error
                Console.SetOut(stdout)
                Console.SetError(stderr)
                try {
                    let exitCode = Program.Main(
                        []string{"/out:" + outputPath, "/target:exe", "/targetframework:net10.0", sourcePath}
                    )
                    Assert.True(exitCode == 0, (`compile failed (` + "$exitCode" + `):
` + "$stdout" + `
` + "$stderr"))
                } finally {
                    Console.SetOut(previousOut)
                    Console.SetError(previousError)
                }
                IlVerifier.Verify(outputPath)
                let rtConfig = Path.ChangeExtension(outputPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let startInfo = ProcessStartInfo("dotnet"){
                    ArgumentList = {"exec", "--runtimeconfig", rtConfig, outputPath},
                    WorkingDirectory = directory,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                }
                let (runExit, output, error) = IlVerifier.RunProcess(startInfo, outputPath, 300_000)
                Assert.True(runExit == 0, (`exited ` + "$runExit" + `
stdout:
` + "$output" + `
stderr:
` + "$error"))
                return output.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(directory, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
