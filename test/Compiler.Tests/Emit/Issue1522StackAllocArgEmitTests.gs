// <copyright file="Issue1522StackAllocArgEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #1522 — a `stackalloc [n]T` used as a METHOD/CONSTRUCTOR ARGUMENT
/// (or any operand evaluated with a non-empty evaluation stack) emitted its CIL
/// `localloc` INLINE while the receiver and/or previously-evaluated
/// arguments were still on the stack. ECMA-335 III.3.47 requires the stack to be
/// empty (except the size item) at `localloc`, so ilverify reported
/// `LocallocStackNotEmpty` (plus a paired `Unverifiable` at the same
/// offset). The JIT accepted it, but the IL was invalid.
///
/// The fix spills every non-statement-root `stackalloc` to a pre-allocated
/// result local: the method-body planner reserves a result-typed slot
/// (`Span<T>` for the safe form, `T*`/`void*` for the
/// pointer form) and the emitter materialises the `localloc` into that
/// local at an empty-stack point (statement start, in source order) before
/// loading it at the original operand position.
///
/// Issue #6711: lowering now spills each such stackalloc, with the operands
/// evaluated before it, into a statement-root temp, so the allocation also
/// runs after an enclosing block's prefix statements and earlier arguments,
/// and only on the taken arm of a conditional.
///
/// A residual bare `Unverifiable` on the `localloc` instruction itself
/// is by-design (localloc is valid-but-never-verifiable, see ADR-0124) and is
/// the ONLY tolerated code — `LocallocStackNotEmpty` is NOT ignored, so a
/// regression re-fails the gate. Each test uses a UNIQUE package/type name
/// because the in-process `FunctionTypeSymbol` cache is name-keyed.
open class Issue1522StackAllocArgEmitTests {
    @Fact
    func InstanceMethodArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // The repro from the issue: an instance-method call whose receiver is on
        // the stack when the stackalloc argument is evaluated.
        const source = `package i1522instance
import System

class Sink1522Inst { func Take(s Span[uint8]) int32 -> s.Length }

func Use(sink Sink1522Inst) int32 { return sink.Take(stackalloc [2]uint8) }

func Main() { Console.WriteLine(Use(Sink1522Inst())) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("2${Environment.NewLine}", output)
    }

    @Fact
    func StaticMethodSecondArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // A static method's 2nd argument: the first argument (10) is already on
        // the stack when the stackalloc is evaluated.
        const source = `package i1522static
import System

func Foo1522(a int32, s Span[uint8]) int32 -> a + s.Length

func Use() int32 { return Foo1522(10, stackalloc [2]uint8) }

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("12${Environment.NewLine}", output)
    }

    @Fact
    func ConstructorArgument_SpillsStackAlloc_VerifiesAndRuns() {
        // A constructor argument (the newobj is pending on the eval stack).
        const source = `package i1522ctor
import System

class Thing1522 {
    var N int32 = 0
    init(s Span[uint8]) { N = s.Length }
}

func Use() int32 {
    var t = Thing1522(stackalloc [3]uint8)
    return t.N
}

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("3${Environment.NewLine}", output)
    }

    @Fact
    func StatementPositionStackAlloc_StillVerifiesAndRuns() {
        // Regression guard: a statement-root `var x = stackalloc …` is NOT
        // spilled (it already emits at an empty stack) and keeps working.
        const source = `package i1522stmt
import System

func Use() int32 {
    var buf = stackalloc [4]uint8
    buf[0] = uint8(1)
    buf[3] = uint8(9)
    return buf.Length + int32(buf[3])
}

func Main() { Console.WriteLine(Use()) }`
        let output = CompileAndRun(source, LocallocIlVerifyIgnored)
        Assert.Equal("13${Environment.NewLine}", output)
    }

    @Fact
    func BlockExpressionValue_AllocatesAfterPrefixStatements() {
        // Issue #6711: the count is read after the block's prefix statements run.
        const source = `package i6711block
import System

unsafe func Use() int32 {
    let p *int32 = {
        let n = 1
        stackalloc [n]int32
    }
    p[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func CastInBlockExpressionValue_AllocatesAfterPrefixStatements() {
        // Issue #6711: the cast-in-block form, which also uses #6721's
        // target-typed cast operand.
        const source = `package i6711castblock
import System

unsafe func Use() int32 {
    let p = {
        let n = 1
        cast[*int32](stackalloc [n]int32)
    }
    p[0] = 42
    return p[0]
}

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func ConditionalArms_AllocateOnlyTheTakenArm() {
        // Issue #6711: the untaken arm's negative count must not be evaluated.
        const source = `package i6711cond
import System

unsafe func Use(flag bool, n int32) int32 {
    let p *int32 = flag ? stackalloc [1]int32 : stackalloc [n]int32
    p[0] = 42
    return p[0]
}

func Main() {
    Console.WriteLine(Use(true, -1))
    Console.WriteLine(Use(false, 1))
}`
        Assert.Equal("42${Environment.NewLine}42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    @Fact
    func ArgumentCount_IsReadAfterEarlierArguments() {
        // Issue #6711: an earlier argument's side effect is visible to the count.
        const source = `package i6711order
import System

class Size6711 {
    shared {
        var Value int32 = 0
    }
}

func SetSize() int32 {
    Size6711.Value = 1
    return 1
}

func Take(a int32, s Span[int32]) int32 -> a + s.Length + 40

func Use() int32 { return Take(SetSize(), stackalloc [Size6711.Value]int32) }

func Main() { Console.WriteLine(Use()) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, LocallocIlVerifyIgnored))
    }

    @Fact
    func ExplicitCast_TargetTypesContextDependentOperands() {
        // Issue #6721: the cast target reaches a stackalloc and a default-only
        // conditional; a conditional with a natural type keeps it.
        const source = `package i6721cast
import System

unsafe func Use() int32 {
    let p = cast[*int32](stackalloc [1]int32)
    p[0] = 40
    return p[0]
}

func DefaultOnly(flag bool) string? -> cast[string?](flag ? default : default)

func Natural(flag bool) int32 -> cast[int32](flag ? 2.5 : 1.5)

func Main() { Console.WriteLine(Use() + Natural(true) + (DefaultOnly(true) == nil ? 0 : 100)) }`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source, PointerIlVerifyIgnored))
    }

    shared {
        // Only the inherent `localloc` Unverifiable is tolerated. LocallocStackNotEmpty
        // is deliberately NOT ignored so this gate still catches the original bug.
        private let LocallocIlVerifyIgnored []string = []string{"Unverifiable"}

        // The raw-pointer form also reads and writes through the unmanaged pointer.
        private let PointerIlVerifyIgnored []string = []string{"Unverifiable", "UnmanagedPointer", "StackByRef"}

        private func CompileAndRun(source string, ilVerifyIgnored []string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1522_exe_").FullName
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
                IlVerifier.Verify(dllPath, ignoredErrorCodes: ilVerifyIgnored, ignoredErrorScope: "<Program>\\.Use$$")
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
                } catch { }
            }
        }
    }
}
