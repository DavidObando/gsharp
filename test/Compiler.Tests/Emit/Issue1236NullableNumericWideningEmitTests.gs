// <copyright file="Issue1236NullableNumericWideningEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import Xunit

/// Issue #1236: a lifted (nullable) binary operator honours the same implicit
/// lossless integer-widening lattice and constant-integer-literal adaptation as
/// its non-nullable counterpart. The binder converts both operands to a common
/// `Nullable<underlying>` so the lifted operator is homogeneous; the new
/// machinery is a lifted `Nullable<T1> → Nullable<T2>` numeric-widening
/// conversion (null stays null, present values convert through the underlying
/// numeric type). Null semantics match the existing same-underlying lifted
/// operators.
///
/// Each test compiles via `gsc`, IL-verifies the produced PE, then executes
/// it under `dotnet exec` and asserts on captured stdout.
open class Issue1236NullableNumericWideningEmitTests {
    @Fact
    func LiftedLiteralEquality_Present_IsTrue() {
        let source = `package P

import System

func Eq(b uint8?) bool { return b == 11 }

let v uint8 = 11
let b uint8? = v
Console.WriteLine(Eq(b))
Console.WriteLine(Eq(nil))`
        // present 11 == 11 -> True; nil == 11 -> False (lifted equality).
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LiftedDirectionalWideningEquality_Present_IsTrue() {
        let source = `package P

import System

func Eq(a uint8?, b int32?) bool { return a == b }

let av uint8 = 3
let a uint8? = av
let bv int32 = 3
let b int32? = bv
Console.WriteLine(Eq(a, b))
Console.WriteLine(Eq(a, nil))`
        // uint8? 3 == int32? 3 -> True; uint8? 3 == nil -> False.
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LiftedArithmeticWidening_Present_AddsThroughUnderlying() {
        let source = `package P

import System

func Add(a int64?, b int32?) int64? { return a + b }

let av int64 = 5
let a int64? = av
let bv int32 = 11
let b int32? = bv
Console.WriteLine(Add(a, b).ToString())
Console.WriteLine(Add(a, nil) == nil)`
        // 5 + 11 -> 16; 5 + nil -> nil (null-propagation).
        Assert.Equal("16${Environment.NewLine}True${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LiftedLiteralArithmetic_AdaptsLiteralToUnderlying() {
        let source = `package P

import System

func Add(b int64?) int64? { return b + 11 }

let v int64 = 5
let b int64? = v
Console.WriteLine(Add(b).ToString())
Console.WriteLine(Add(nil) == nil)`
        Assert.Equal("16${Environment.NewLine}True${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LiftedOrderingWidening_Present_ComparesThroughUnderlying() {
        let source = `package P

import System

func Lt(a uint8?, b int32?) bool { return a < b }

let av uint8 = 3
let a uint8? = av
let bv int32 = 10
let b int32? = bv
Console.WriteLine(Lt(a, b))
Console.WriteLine(Lt(a, nil))`
        // 3 < 10 -> True; 3 < nil -> False (lifted ordering with a null operand).
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", CompileAndRun(source))
    }

    /// Issue #6847: a lifted conversion that is also a call receiver or a `!!` operand
    /// used to reuse that `Nullable<T2>` slot as its `Nullable<T1>` source, which threw
    /// InvalidProgramException. An empty `nilOutput` skips the nil call (`!!` throws there).
    @Theory
    @InlineData("bool", "cast[int64?](a).HasValue", "True", "False")
    @InlineData("int64", "cast[int64?](a).GetValueOrDefault()", "7", "0")
    @InlineData("int64", "cast[int64?](a)!!", "7", "")
    @InlineData("bool", "cast[double?](a).HasValue", "True", "False")
    @InlineData("double", "cast[double?](a).GetValueOrDefault()", "7", "0")
    @InlineData("double", "cast[double?](a)!!", "7", "")
    @InlineData("bool", "cast[decimal?](a).HasValue", "True", "False")
    @InlineData("decimal", "cast[decimal?](a).GetValueOrDefault()", "7", "0")
    @InlineData("decimal", "cast[decimal?](a)!!", "7", "")
    @InlineData("string", "cast[int64?](a)?.ToString() ?? \"nil\"", "7", "nil")
    func LiftedConversion_AsReceiverOrNullAssertionOperand_VerifiesAndRuns(
        resultType string,
        body string,
        presentOutput string,
        nilOutput string
    ) {
        var source = "package P\n\nimport System\n\nfunc F(a int32?) ${resultType} -> ${body}\n\nConsole.WriteLine(F(7))\n"
        var expected = presentOutput + Environment.NewLine
        if nilOutput != "" {
            source += "Console.WriteLine(F(nil))\n"
            expected += nilOutput + Environment.NewLine
        }
        Assert.Equal(expected, CompileAndRun(source))
    }

    shared {
        private func CompileAndRun(source string) string {
            let (exitCode, stdout, stderr) = CompileAndRunRaw(source)
            Assert.True(exitCode == 0, (`exited ` + "$exitCode" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
            return stdout
        }

        private func CompileAndRunRaw(source string)(ExitCode int32, Stdout string, Stderr string) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue1236_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", "/nowarn:GS9100"}
                for bcl in HostRuntime.SystemAssemblies() {
                    args.Add("/r:" + bcl)
                }
                args.Add(srcPath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
                IlVerifier.Verify(outPath)
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(Path.ChangeExtension(outPath, ".runtimeconfig.json"))
                psi.ArgumentList.Add(outPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                return (
                    proc.ExitCode,
                    stdout.ReplaceLineEndings(Environment.NewLine),
                    stderr.ReplaceLineEndings(Environment.NewLine)
                )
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
