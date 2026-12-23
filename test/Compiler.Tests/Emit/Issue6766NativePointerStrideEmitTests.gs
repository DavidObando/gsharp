// <copyright file="Issue6766NativePointerStrideEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #6766: pointer arithmetic over a pointer-sized pointee (`*nint`, `*nuint`, `**T`) scaled by the
/// compiler process pointer size (`nint.Size`, 8 on a 64-bit host) as a literal. A 32-bit target has 4-byte
/// pointers, so every element past index 0 silently used the wrong address. The stride must come from the CIL
/// `sizeof` opcode, as in Roslyn, so that the runtime gives the size for the target.
open class Issue6766NativePointerStrideEmitTests {
    /// Each pointer-sized pointee, and a struct that contains one, must scale by `sizeof` over the expected
    /// type token and never by the `ldc.i4.8; conv.i` literal stride.
    @Theory
    @InlineData("NintStride", "IntPtr")
    @InlineData("NuintStride", "UIntPtr")
    @InlineData("PointerStride", "*uint8")
    @InlineData("GenericPointerStride", "*!!0")
    @InlineData("BoxStride", "Box")
    func NativeSizedPointee_EmitsSizeOfOpcode(methodName string, expectedToken string) {
        let source = `package Probe

struct Box {
    var Value nint
}

unsafe func NintStride(p *nint, n int32) *nint -> p + n
unsafe func NuintStride(p *nuint, n int32) *nuint -> p + n
unsafe func PointerStride(p **uint8, n int32) **uint8 -> p + n
unsafe func GenericPointerStride[T unmanaged](p **T, n int32) **T -> p + n
unsafe func BoxStride(p *Box, n int32) *Box -> p + n`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue6766_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            CompileOrThrow(srcPath, outPath, "library")
            using let pe = PEReader(File.OpenRead(outPath))
            let md = pe.GetMetadataReader()
            let il = GetMethodIl(pe, md, methodName)
            // ECMA-335 III.4.25: `sizeof` is 0xFE 0x1C followed by a 4-byte type token.
            let sizeOfAt = IndexOfSequence(il, uint8(0xFE), uint8(0x1C))
            Assert.True(sizeOfAt >= 0, "$methodName must scale by the `sizeof` opcode: ${BitConverter.ToString(il)}")
            let token = BitConverter.ToInt32(il, sizeOfAt + 2)
            Assert.Equal(expectedToken, DescribeTypeToken(md, MetadataTokens.EntityHandle(token)))
            // `ldc.i4.8; conv.i` was the host-sized literal stride.
            Assert.True(
                IndexOfSequence(il, uint8(0x1E), uint8(0xD3)) < 0,
                "$methodName must not use a literal 8-byte stride: ${BitConverter.ToString(il)}"
            )
        } finally {
            TryDeleteDir(tempDir)
        }
    }

    /// The fixed-size primitives keep their constant stride (no `sizeof`), so the change is limited to
    /// pointees whose size depends on the target.
    @Fact
    func FixedSizePointee_KeepsConstantStride() {
        let source = `package Probe

unsafe func Int64Stride(p *int64, n int32) *int64 -> p + n`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue6766_").FullName
        try {
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            CompileOrThrow(srcPath, outPath, "library")
            using let pe = PEReader(File.OpenRead(outPath))
            let md = pe.GetMetadataReader()
            let il = GetMethodIl(pe, md, "Int64Stride")
            Assert.True(IndexOfSequence(il, uint8(0xFE), uint8(0x1C)) < 0, BitConverter.ToString(il))
            Assert.True(IndexOfSequence(il, uint8(0x1E), uint8(0xD3)) >= 0, BitConverter.ToString(il))
        } finally {
            TryDeleteDir(tempDir)
        }
    }

    /// Runs every consumer of the stride (offset, element store, `++`, `+=`, `-=`, `--` and pointer
    /// difference) and compares each address with `nint.Size`, so the expected values are correct for the
    /// pointer size of the process that runs the test.
    @Fact
    func NativeSizedPointee_RuntimeStridesMatchPointerSize() {
        let source = `package Probe

import System
import System.Runtime.InteropServices

struct Box {
    var Value nint
}

func run() {
    unsafe {
        let memory = Marshal.AllocHGlobal(256)
        for var i = 0; i < 32; i++ {
            Marshal.WriteInt64(memory, i * 8, 0L)
        }
        let size = nint(nint.Size)
        Console.WriteLine(nint(*nint(memory) + 1) - memory == size)
        Console.WriteLine(nint(*nuint(memory) + 1) - memory == size)
        Console.WriteLine(nint(cast[**uint8](memory) + 1) - memory == size)
        Console.WriteLine(nint(*Box(memory) + 1) - memory == size)
        let slots = *nint(memory)
        for var i = 0; i < 4; i++ {
            slots[i] = nint(i + 1)
        }
        for var i = 0; i < 4; i++ {
            Console.WriteLine(Marshal.ReadIntPtr(memory, i * nint.Size))
        }
        var q = *nuint(memory)
        q++
        q += 2
        Console.WriteLine(nint(q) - memory == 3 * size)
        q -= 1
        q--
        Console.WriteLine(nint(q) - memory == size)
        Console.WriteLine((*nint(memory) + 3) - *nint(memory))
        Marshal.FreeHGlobal(memory)
    }
}

run()`
        let output = CompileAndRun(source, UnsafeIlVerifyIgnored)
        let nl = Environment.NewLine
        Assert.Equal("True${nl}True${nl}True${nl}True${nl}1${nl}2${nl}3${nl}4${nl}True${nl}True${nl}3${nl}", output)
    }

    shared {
        // Raw-pointer code is unverifiable by design; only these codes are tolerated, as in
        // Issue2838GenericPointerStrideEmitTests.
        private let UnsafeIlVerifyIgnored []string = []string{
            "Unverifiable",
            "UnmanagedPointer",
            "StackUnexpected",
            "StackByRef",
            "ExpectedPtr",
            "StackUnexpectedArrayType",
            "ExpectedNumericType"
        }

        private func DescribeTypeToken(md MetadataReader, handle EntityHandle) string {
            if handle.Kind == HandleKind.TypeReference {
                return md.GetString(md.GetTypeReference(TypeReferenceHandle(handle)).Name)
            }
            if handle.Kind == HandleKind.TypeDefinition {
                return md.GetString(md.GetTypeDefinition(TypeDefinitionHandle(handle)).Name)
            }
            Assert.Equal(HandleKind.TypeSpecification, handle.Kind)
            let blob = md.GetBlobBytes(md.GetTypeSpecification(TypeSpecificationHandle(handle)).Signature)
            // ECMA-335 II.23.1.16: PTR (0x0F) U1 (0x05) and PTR (0x0F) MVAR (0x1E) 0.
            if blob.Length == 2 && blob[0] == uint8(0x0F) && blob[1] == uint8(0x05) {
                return "*uint8"
            }
            if blob.Length == 3 && blob[0] == uint8(0x0F) && blob[1] == uint8(0x1E) && blob[2] == uint8(0x00) {
                return "*!!0"
            }
            return "TypeSpec ${BitConverter.ToString(blob)}"
        }

        private func GetMethodIl(pe PEReader, md MetadataReader, methodName string) []uint8 {
            for mh in md.MethodDefinitions {
                let mdef = md.GetMethodDefinition(mh)
                if md.GetString(mdef.Name) != methodName || mdef.RelativeVirtualAddress == 0 {
                    continue
                }
                return pe.GetMethodBody(mdef.RelativeVirtualAddress).GetILBytes() ??
                    throw InvalidOperationException("method '$methodName' has no IL body")
            }
            throw InvalidOperationException("method '$methodName' not found in emitted metadata")
        }

        private func IndexOfSequence(haystack []uint8, needle ...uint8) int32 {
            for var i = 0; i + needle.Length <= haystack.Length; i++ {
                var match = true
                for var j = 0; j < needle.Length; j++ {
                    if haystack[i + j] != needle[j] {
                        match = false
                        break
                    }
                }
                if match {
                    return i
                }
            }
            return -1
        }

        private func CompileOrThrow(srcPath string, outPath string, target string = "exe") {
            let args = []string{"/out:" + outPath, "/target:" + target, "/targetframework:net10.0", srcPath}
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(compileExit == 0, "gsc failed:\nstdout:\n$compileOut\nstderr:\n$compileErr")
        }

        private func CompileAndRun(source string, ignoredIlVerifyCodes []string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue6766_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                CompileOrThrow(srcPath, outPath)
                IlVerifier.Verify(outPath, nil, ignoredIlVerifyCodes)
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
                Assert.True(proc.ExitCode == 0, "exited ${proc.ExitCode}\nstdout:\n$stdout\nstderr:\n$stderr")
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                TryDeleteDir(tempDir)
            }
        }

        private func TryDeleteDir(dir string) {
            try {
                Directory.Delete(dir, recursive: true)
            } catch {
                // ignored

            }
        }
    }
}
