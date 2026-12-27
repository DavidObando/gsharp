// <copyright file="Issue2329CatchCaptureBoxingEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #2329 — a lambda nested inside an enclosing `catch` block that
/// captures the catch-clause variable crashed emit with `GS9998:
/// InvalidOperationException: Variable '...' has no local slot or parameter
/// index in the current method.`
///
/// Root cause: `LambdaBinder.CapturedVariableCollector` correctly records
/// the catch variable as captured (this is the inverse of #1437, where the
/// catch sits *inside* the lambda body — here the catch is in the enclosing
/// function and a nested lambda captures its variable). But
/// (cref:GSharp.Core.CodeAnalysis.Lowering.CaptureBoxingRewriter) only
/// allocated a capture-box at a `BoundVariableDeclaration` (for `var n =
/// e`) or at an inline `out var x` address-of site (#1453). A catch
/// variable's runtime value is written directly into its ordinary local slot
/// by `MethodBodyEmitter.EmitCatchClauses`'s `stloc` — there is no
/// declaration node anywhere in the tree — so the box was never constructed
/// or seeded, leaving the box local itself without an IL slot.
///
/// The fix generalizes box allocation: when a catch-clause variable is
/// captured, `CaptureBoxingRewriter` now constructs its box and seeds
/// it from the (still normally-slotted) catch variable at the very start of
/// the (rewritten) catch body, mirroring the existing captured-parameter
/// prologue pattern but scoped to the catch handler instead of function
/// entry. The same gap and fix apply to two structurally identical
/// "declaration-less" locals discovered while auditing adjacent
/// local-introducing constructs per the issue's request: a pattern-switch /
/// switch-expression type-pattern variable (`case s is string: ...`) and
/// a `select` receive-bind arm variable (`case let v = <-ch { ... }`)
/// — both store the runtime value directly into the pattern/arm variable's
/// ordinary slot via specialized emit dispatch, exactly like a catch clause.
///
/// A `for i in a...b` loop variable is also declaration-backed before
/// capture boxing. When captured, ellipsis lowering now separates the hidden
/// counting variable from a fresh per-iteration `i` declaration, so the
/// existing `RewriteVariableDeclaration` box path allocates one cell per
/// iteration, matching G# collection `for-in` semantics. An unsafe
/// `fixed` pointer/pinned local capture was
/// also audited: rather than box a raw unmanaged pointer past the lifetime of
/// its pin (unsafe — the pin is released when the enclosing `fixed`
/// block exits), the fix rejects the escape at binding time with a dedicated
/// diagnostic (GS9008); see
/// `Issue2329FixedPointerCaptureEscapeTests` in Core.Tests for the
/// focused binder-level coverage, and
/// (cref:EndToEnd_FixedPointerCapturedInLambda_ReportsGS9008NotGS9998)
/// / (cref:EndToEnd_FixedNonCapturingUsageStillCompilesAndRuns) below
/// for full-pipeline (`gsc` CLI) coverage.
///
/// Each test compiles, IL-verifies (inside (cref:CompileAndRun)), and
/// runs. Every package name is unique so the process-wide
/// `FunctionTypeSymbol` cache cannot alias across in-process tests.
open class Issue2329CatchCaptureBoxingEmitTests {
    @Fact
    func EndToEnd_MinimalCatchCaptureMemberAccess_Runs() {
        // The exact minimal repro from the issue body.
        let source = `package Probe2329Min
import System
func DoWork() {
    try { throw Exception("x") } catch (exc Exception) {
        let log = () -> Console.WriteLine(exc.Message)
        log()
    }
}

func Main() {
    DoWork()
}`
        Assert.Equal("x${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_LambdaReadsCaughtVariable_FromFreeFunction_Runs() {
        // The catch/lambda pair lives in a plain (non-Main) free function
        // invoked from Main — the shape closest to a real library call site.
        let source = `package Probe2329Free
import System

func RunIt() {
    try {
        throw Exception("free-func")
    } catch (exc Exception) {
        let log = () -> Console.WriteLine(exc.Message)
        log()
    }
}

func Main() {
    RunIt()
}`
        Assert.Equal("free-func${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_LambdaReadsCaughtVariable_FromInstanceMethod_Runs() {
        // The catch/lambda pair lives inside a class instance method.
        let source = `package Probe2329Inst
import System

open class Worker {
    func Run() {
        try {
            throw Exception("inst-method")
        } catch (exc Exception) {
            let log = () -> Console.WriteLine(exc.Message)
            log()
        }
    }
}

func Main() {
    let w = Worker()
    w.Run()
}`
        Assert.Equal("inst-method${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_LambdaReadAndDerivedWriteOfCaughtVariable_Runs() {
        // "Read/write" of the caught variable: the catch variable itself is
        // read-only (like C#'s implicitly-read-only exception variable), so
        // the write half is expressed as writing a value *derived from* the
        // captured variable's read into another captured local — exercising
        // both a box read (exc.Message) and a box write (total) sharing the
        // same catch-entry-seeded box in one lambda body.
        let source = `package Probe2329RW
import System

func Main() {
    var total = 0
    try {
        throw Exception("rw")
    } catch (exc Exception) {
        let record = () -> {
            total = total + exc.Message.Length
        }
        record()
        record()
    }
    Console.WriteLine(total)
}`
        // "rw".Length == 2, invoked twice via the same shared box: 4.
        Assert.Equal("4${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_TwoLambdasShareCaughtVariableBox_Runs() {
        // Two distinct lambdas captured from the same catch clause must
        // observe the same underlying box (shared-cell semantics), not two
        // independently-snapshotted copies.
        let source = `package Probe2329Shared
import System

func Main() {
    try {
        throw Exception("shared")
    } catch (exc Exception) {
        let a = () -> exc.Message
        let b = () -> exc.Message.Length
        Console.WriteLine(a())
        Console.WriteLine(b())
    }
}`
        Assert.Equal("shared${Environment.NewLine}6${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_OahuLoggingLogShape_Runs() {
        // The exact real-world Oahu shape from the issue:
        //   catch (Exception exc) { Logging.Log(1, this, () => exc.Summary()); }
        // Modeled with a local Log helper (same argument shape: a level, a
        // `this`-typed source, and a trailing closure capturing `exc`) since
        // Oahu itself must not be modified/referenced from this repo.
        let source = `package Probe2329Oahu
import System

func Log(level int32, source object, f (() -> string)) {
    Console.WriteLine(level.ToString() + ":" + source.ToString() + ":" + f())
}

open class Worker {
    func Run() {
        try {
            throw Exception("oahu-shape")
        } catch (exc Exception) {
            Log(1, this, () -> exc.Message)
        }
    }
}

func Main() {
    let w = Worker()
    w.Run()
}`
        Assert.Equal("1:Probe2329Oahu.Worker:oahu-shape${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_Issue1437ScenarioRemainsGreen_Runs() {
        // #1437 fixed the inverse shape: a try/catch declared *inside* a
        // lambda body. That capture-analysis fix must remain unaffected by
        // this issue's CaptureBoxingRewriter generalization.
        let source = `package Probe2329Regress1437
import System

func Main() {
    let f = func () {
        try {
            throw Exception("boom1437regress")
        } catch (ex Exception) {
            Console.WriteLine("caught: " + ex.Message)
        }
    }
    f()
}`
        Assert.Equal("caught: boom1437regress${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_PatternSwitchStatementArmVariableCapturedByLambda_Runs() {
        // Audit finding: a pattern-switch *statement* arm's type-pattern
        // variable has the identical declaration-less-capture gap as a catch
        // variable — its value is written directly into its ordinary slot by
        // EmitTypePattern, with no BoundVariableDeclaration anywhere.
        let source = `package Probe2329PatternStmt
import System

func Classify(o object) {
    switch o {
        case s is string {
            let log = () -> Console.WriteLine("str:" + s)
            log()
        }
        default {
            Console.WriteLine("other")
        }
    }
}

func Main() {
    Classify("hello2329")
}`
        Assert.Equal("str:hello2329${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_SwitchExpressionArmVariableCapturedByReturnedLambda_Runs() {
        // Audit finding: a switch-*expression* arm's type-pattern variable
        // captured by a lambda that is itself the arm's result (returned out
        // of the enclosing function) — the arm has no statement body to seed
        // a box into, only a Result expression, so the fix wraps it in a
        // BoundBlockExpression.
        let source = `package Probe2329PatternExpr
import System

func Classify(o object) (() -> string) {
    return switch o {
        case s is string: () -> "str:" + s
        default: () -> "other"
    }
}

func Main() {
    let f = Classify("hello2329b")
    Console.WriteLine(f())
}`
        Assert.Equal("str:hello2329b${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_FixedPointerCapturedInLambda_ReportsGS9008NotGS9998() {
        // Completes the deferred audit item: a nested lambda capturing a
        // `fixed`-pinned pointer variable is a reachable "declaration-less
        // capture" gap identical in shape to the catch/pattern-switch/select
        // gaps fixed above (CaptureBoxingRewriter has no allocation/seed path
        // for a BoundFixedStatement pointer variable). Unlike those, boxing a
        // raw unmanaged pointer past its pin's lifetime would be unsafe, so
        // the fix rejects the escape at binding time (GS9008) instead of
        // lowering/emitting it. Verifies the FULL gsc CLI pipeline: no
        // GS9998, no unhandled exception, and a nonzero exit with exactly
        // the expected diagnostic.
        let source = `package Probe2329FixedEscape
import System

unsafe func run() {
    var buf = []uint8{uint8(1), uint8(2), uint8(3)}
    fixed pD *uint8 = buf {
        let log = () -> Console.WriteLine(int32(pD[0]))
        log()
    }
}

func Main() {
    run()
}`
        let (exitCode, stdout, _) = CompileOnly(source)
        Assert.NotEqual(0, exitCode)
        Assert.Contains("GS9008", stdout)
        Assert.DoesNotContain("GS9998", stdout)
        Assert.DoesNotContain("InvalidOperationException", stdout)
    }

    @Fact
    func EndToEnd_FixedNonCapturingUsageStillCompilesAndRuns() {
        // The allowed case must remain unaffected by the escape check: using
        // the fixed pointer only within the fixed block itself (not from a
        // nested closure) compiles and runs exactly as before.
        let source = `package Probe2329FixedOk
import System

unsafe func run() {
    var buf = []uint8{uint8(65), uint8(66), uint8(67)}
    fixed pD *uint8 = buf {
        pD[0] = uint8(90)
    }
    Console.WriteLine(int32(buf[0]))
}

func Main() {
    run()
}`
        Assert.Equal("90${Environment.NewLine}", CompileAndRun(source, FixedIlVerifyIgnored))
    }

    @Fact
    func EndToEnd_LambdaInsideFixedCapturesOtherOuterVariable_Runs() {
        // A lambda declared inside a `fixed` block that captures a
        // *different*, ordinary (non-pointer) outer local must still box
        // normally — GS9008 is specific to the fixed-pointer variable, not
        // to every capture that happens to occur inside a `fixed` block.
        let source = `package Probe2329FixedOtherCap
import System

unsafe func run() {
    var buf = []uint8{uint8(1), uint8(2), uint8(3)}
    var total = 0
    fixed pD *uint8 = buf {
        pD[0] = uint8(9)
        let log = () -> {
            total = total + 1
        }
        log()
        log()
    }
    Console.WriteLine(total)
}

func Main() {
    run()
}`
        Assert.Equal("2${Environment.NewLine}", CompileAndRun(source, FixedIlVerifyIgnored))
    }

    @Fact
    func EndToEnd_SelectReceiveBindVariableCapturedByLambda_Runs() {
        // Audit finding: a `select` receive-bind arm variable has the same
        // gap — its value is written into its ordinary slot via the
        // channel's TryRead out-argument, with no declaration node.
        let source = `package Probe2329Select
import System

func Main() {
    let ch = chan[int32](1)
    ch <- 7
    select {
    case let v = <-ch {
        let log = () -> Console.WriteLine(v)
        log()
    }
    }
}`
        Assert.Equal("7${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func EndToEnd_Issue5380_CapturedUsingLocalAndCatchVariableInExceptionFilter_Runs() {
        let source = `package Probe5380Filter
import System
import System.Collections.Generic
import System.Threading.Tasks

class Handle : IDisposable {
    public var Id int32 = 42
    public var HasExited bool = true
    public var Disposed bool = false

    public func Kill(entireProcessTree bool = false) {
        if entireProcessTree {
            throw InvalidOperationException("killed")
        }
    }

    public func Dispose() {
        Disposed = true
    }
}

class Api {
    shared {
        public func Run() string {
            var disposedAfter = false
            var filterResult = ""
            {
                using let process = Handle{}
                let read = Task.Run(() -> process.Id)
                try {
                    process.Kill(entireProcessTree: true)
                } catch (ex InvalidOperationException) when process.HasExited && ex.Message == "killed" {
                    let msgReader = () -> ex.Message + ":" + read.GetAwaiter().GetResult().ToString()
                    filterResult = msgReader()
                }
                disposedAfter = process.Disposed
            }
            return filterResult + ":" + disposedAfter.ToString()
        }

        async func RunAsync() Task[string] {
            using let process = Handle{}
            let read = Task.Run(() -> process.Id)
            var first = ""
            try {
                await Task.Yield()
                process.Kill(entireProcessTree: true)
            } catch (ex InvalidOperationException) when true {
                let msgReader = () -> ex.Message
                first = msgReader()
            }
            var second = ""
            try {
                await Task.Yield()
                process.Kill(entireProcessTree: true)
            } catch (ex InvalidOperationException) when process.HasExited && (() -> ex.Message)() == "killed" {
                let id = await read
                let msgReader = () -> ex.Message + ":" + id.ToString()
                second = msgReader()
            }
            return first + ":" + second
        }

        async func StreamAsync() IAsyncEnumerable[string] {
            using let process = Handle{}
            var caught = ""
            try {
                await Task.Yield()
                process.Kill(entireProcessTree: true)
            } catch (ex InvalidOperationException) when process.HasExited && (() -> ex.Message)() == "killed" {
                let msgReader = () -> ex.Message
                caught = msgReader()
            }
            yield caught
        }

        async func DrainAsync() Task[string] {
            var result = ""
            await for item in StreamAsync() {
                result += item
            }
            return result
        }
    }
}

func Main() {
    Console.WriteLine(Api.Run())
    Console.WriteLine(Api.RunAsync().GetAwaiter().GetResult())
    Console.WriteLine(Api.DrainAsync().GetAwaiter().GetResult())
}`
        Assert.Equal(
            "killed:42:False${Environment.NewLine}killed:killed:42${Environment.NewLine}killed${Environment.NewLine}",
            CompileAndRun(source)
        )
    }

    shared {
        /// Compiles source that is expected to fail binding (a diagnostic, not a
        /// crash) and returns the process exit code plus captured stdout/stderr,
        /// without running the (nonexistent) output assembly.
        private func CompileOnly(source string)(ExitCode int32, Stdout string, Stderr string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_2329_fail_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                return (compileExit, stdoutWriter.ToString(), stderrWriter.ToString())
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        // Issue #1026 / ADR-0125: pinning a buffer and dereferencing an unmanaged
        // pointer is unverifiable by design. Reused here (rather than duplicated)
        // for the two `fixed`-statement tests above, which need the same
        // ignoredErrorCodes as Issue1026FixedEmitTests.
        private let FixedIlVerifyIgnored []string = []string{
            "Unverifiable",
            "UnmanagedPointer",
            "StackUnexpected",
            "StackByRef",
            "ExpectedPtr",
            "StackUnexpectedArrayType",
            "ExpectedNumericType"
        }

        private func CompileAndRun(source string, ilVerifyIgnoredErrorCodes []?string = nil) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_2329_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                IlVerifier.Verify(dllPath, nil, ilVerifyIgnoredErrorCodes)
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc.ExitCode == 0, (`exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }
    }
}
