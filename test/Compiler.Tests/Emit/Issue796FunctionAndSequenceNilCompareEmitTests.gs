// <copyright file="Issue796FunctionAndSequenceNilCompareEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #796 / ADR-0084 §L5 follow-up — end-to-end emit coverage for
/// `== nil` / `!= nil` on function-typed and sequence-typed
/// values. The binder change extends
/// (cref:GSharp.Core.CodeAnalysis.Binding.BoundBinaryOperator)'s
/// `IsNullCompare` arm; emit falls through to the generic
/// `ldnull; ceq` path because both shapes are managed references at
/// the CLR layer (delegate / `IEnumerable<T>`).
///
/// Each test compiles via in-process `gsc`, IL-verifies the emitted
/// PE (so any bad emit shape is caught here rather than only at JIT
/// time), and runs the assembly under `dotnet exec` asserting
/// captured stdout. The IL-pattern tests additionally walk the emitted
/// bytes to confirm a `ldnull; ceq` sequence is present in the
/// guard method body.
open class Issue796FunctionAndSequenceNilCompareEmitTests {
    @Fact
    func FunctionParameter_EqualsNil_GuardsAndRuns() {
        let source = `package Test
import System

func Guard(f () -> int32) string {
    if f == nil {
        return "nil"
    }
    return "bound"
}

var nilFn () -> int32 = default(() -> int32)
Console.WriteLine(Guard(() -> 42))
Console.WriteLine(Guard(nilFn))`
        let (output, ilBytes) = CompileRunAndCaptureMethodIl(source, methodName: "Guard")
        Assert.Equal("bound${Environment.NewLine}nil${Environment.NewLine}", output)
        Assert.True(
            ContainsSequence(ilBytes, ILOpCode.Ldnull, ILOpCode.Ceq),
            "Expected `ldnull; ceq` pattern in the Guard method body for a function-typed `== nil` comparison."
        )
    }

    @Fact
    func FunctionParameter_NotEqualNil_GuardsAndRuns() {
        let source = `package Test
import System

func IsBound(f () -> int32) bool {
    return f != nil
}

var nilFn () -> int32 = default(() -> int32)
Console.WriteLine(IsBound(() -> 1))
Console.WriteLine(IsBound(nilFn))`
        let output = CompileAndRun(source)
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", output)
    }

    @Fact
    func ConcreteArrowFunction_EqualsNil_GuardsAndRuns() {
        // Concrete `(int32) -> int32` parameter — the binder must
        // bind `f == nil` through the FunctionTypeSymbol shape and
        // emit must produce verifiable IL. (The open-generic
        // `(T) -> R` shape is covered by the binder tests; element-
        // type inference through arrow shapes is tracked separately.)
        let source = `package Test
import System

func Apply(x int32, f (int32) -> int32) bool {
    return f == nil
}

var nilFn (int32) -> int32 = default((int32) -> int32)
Console.WriteLine(Apply(1, nilFn))
Console.WriteLine(Apply(1, (n int32) -> n + 1))`
        let output = CompileAndRun(source)
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", output)
    }

    @Fact
    func SequenceInt32_EqualsNil_GuardsAndRuns() {
        let source = `package Test
import System

func Sum(xs sequence[int32]) int32 {
    if xs == nil {
        return -1
    }
    var total = 0
    for x in xs {
        total = total + x
    }
    return total
}

var nilSeq sequence[int32] = default(sequence[int32])
Console.WriteLine(Sum([]int32{1, 2, 3}))
Console.WriteLine(Sum(nilSeq))`
        let (output, ilBytes) = CompileRunAndCaptureMethodIl(source, methodName: "Sum")
        Assert.Equal("6${Environment.NewLine}-1${Environment.NewLine}", output)
        Assert.True(
            ContainsSequence(ilBytes, ILOpCode.Ldnull, ILOpCode.Ceq),
            "Expected `ldnull; ceq` pattern in the Sum method body for a sequence-typed `== nil` comparison."
        )
    }

    @Fact
    func GenericSequence_NotEqualNil_GuardsAndRuns() {
        // Element-typed sequence: `sequence[int32] != nil` over a
        // concrete element type. The generic-T form is covered by the
        // binder tests; element-level inference through `sequence[T]`
        // is a separate language gap tracked outside this issue.
        let source = `package Test
import System

func HasAny(xs sequence[int32]) bool {
    return xs != nil
}

var nilSeq sequence[int32] = default(sequence[int32])
Console.WriteLine(HasAny([]int32{}))
Console.WriteLine(HasAny(nilSeq))`
        let output = CompileAndRun(source)
        Assert.Equal("True${Environment.NewLine}False${Environment.NewLine}", output)
    }

    @Fact
    func NamedDelegateType_EqualsNil_GuardsAndRuns() {
        // ADR-0059 named delegate. Reference-typed at the CLR level
        // (sealed class deriving MulticastDelegate); must compile and
        // verify identically to the structural FunctionTypeSymbol path.
        let source = `package Test
import System

delegate Reducer(a int32, b int32) int32;

func Apply(seed int32, f Reducer) int32 {
    if f == nil {
        return -1
    }
    return f.Invoke(seed, 10)
}

var add Reducer = func(a int32, b int32) int32 { return a + b }
var nilReducer Reducer = default(Reducer)
Console.WriteLine(Apply(5, add))
Console.WriteLine(Apply(5, nilReducer))`
        let output = CompileAndRun(source)
        Assert.Equal("15${Environment.NewLine}-1${Environment.NewLine}", output)
    }

    @Fact
    func LegacyFuncForm_EqualsNil_GuardsAndRuns() {
        // The legacy `func(int32) int32` spelling lowers to the same
        // FunctionTypeSymbol as the arrow form. Cover both spellings.
        let source = `package Test
import System

func Guard(f func(int32) int32) string {
    if f == nil {
        return "nil"
    }
    return "bound"
}

var nilFn func(int32) int32 = default(func(int32) int32)
Console.WriteLine(Guard((x int32) -> x * 2))
Console.WriteLine(Guard(nilFn))`
        let output = CompileAndRun(source)
        Assert.Equal("bound${Environment.NewLine}nil${Environment.NewLine}", output)
    }

    shared {
        private func CompileAndRun(source string) string {
            let (output, _) = CompileRunAndCaptureMethodIl(source, methodName: nil)
            return output
        }

        private func CompileRunAndCaptureMethodIl(source string, methodName string?)(Output string, MethodIl[]uint8) {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue796_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{
                    "/out:" + outPath,
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/nowarn:GS9100",
                    srcPath
                }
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
                Assert.True(compileExit == 0, (`gsc failed (exit ` + "$compileExit" + `):
stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
                IlVerifier.Verify(outPath)
                let methodIl = if methodName != nil { ReadMethodIl(outPath, methodName) } else { Array.Empty[uint8]() }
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
                Assert.True(proc.ExitCode == 0, (`sample exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return (stdout.ReplaceLineEndings(Environment.NewLine), methodIl)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func ReadMethodIl(assemblyPath string, methodName string) []uint8 {
            using let stream = File.OpenRead(assemblyPath)
            using let peReader = PEReader(stream)
            let md = peReader.GetMetadataReader()
            for methodHandle in md.MethodDefinitions {
                let method = md.GetMethodDefinition(methodHandle)
                if md.GetString(method.Name) != methodName {
                    continue
                }
                if method.RelativeVirtualAddress == 0 {
                    continue
                }
                let body = peReader.GetMethodBody(method.RelativeVirtualAddress)
                return body.GetILBytes() ?? Array.Empty[uint8]()
            }
            throw InvalidOperationException("Method '$methodName' not found in '$assemblyPath'.")
        }

        // Lightweight opcode-sequence scan: walks the IL byte stream looking
        // for the requested 1- or 2-byte opcodes appearing back-to-back
        // (mirroring ECMA-335 §III.1.2.1 prefix rules: a 0xFE byte
        // introduces a 2-byte opcode; otherwise a single byte is the
        // opcode). Operands of intervening opcodes are skipped at a coarse
        // level — both `ldnull` (1 byte, no operand) and `ceq` (2 bytes,
        // 0xFE 0x01, no operand) have no operand bytes so the contiguity
        // test is straightforward.
        private func ContainsSequence(il []uint8, first ILOpCode, second ILOpCode) bool {
            let firstCode = uint16(first)
            let secondCode = uint16(second)
            var i = 0
            while i < il.Length {
                var firstSize int32
                var firstHere uint16
                if il[i] == uint8(0xFE) && i + 1 < il.Length {
                    firstHere = uint16((0xFE00 | int32(il[i + 1])))
                    firstSize = 2
                } else {
                    firstHere = il[i]
                    firstSize = 1
                }
                if firstHere == firstCode {
                    let j = i + firstSize
                    if j < il.Length {
                        var secondHere uint16
                        if il[j] == uint8(0xFE) && j + 1 < il.Length {
                            secondHere = uint16((0xFE00 | int32(il[j + 1])))
                        } else {
                            secondHere = il[j]
                        }
                        if secondHere == secondCode {
                            return true
                        }
                    }
                }
                i += firstSize
            }
            return false
        }
    }
}
