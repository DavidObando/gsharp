// <copyright file="Issue6345UnmanagedConstraintIlVerifyTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.Loader
import Xunit
import Xunit.Sdk

/// #6345: `dotnet-ilverify 11.0.0` rejects the standard `where T : unmanaged`
/// `GenericParamConstraint` `TypeSpec` (`modreq(UnmanagedType) ValueType`)
/// with `BadTypeSpec` and aborts verification of the referencing method.
/// These tests verify that the narrow rule and shadow pass:
/// 1. accept valid source and imported `where T : unmanaged` assemblies
///    (including multi-module chaining),
/// 2. still report real IL defects inside the same aborted method body, and
/// 3. fail closed on non-unmanaged or IL-referenced `BadTypeSpec` rows.
open class Issue6345UnmanagedConstraintIlVerifyTests {
    @Fact
    func UnmanagedConstraint_SourceAndImported_CompileRunAndShadowVerify() {
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_both_").FullName
        try {
            using let fixture = CSharpFixture(`namespace ImportedUnmanaged {
    public static class CSharpBox<T> where T : unmanaged {
        public static int Read(T value) => 11;
    }
}`, assemblyName: "ImportedUnmanaged6345")
            let source = `package Probe6345
import System
import ImportedUnmanaged

func LocalUnmanaged[T unmanaged](x T) int32 -> 7

public class Runner {
    shared {
        public func Run() int32 -> LocalUnmanaged[int32](1) + CSharpBox[int32].Read(2)
    }
}
`
            let dll = CompileLibrary(dir, "Probe6345.dll", source, []string{fixture.AssemblyPath})
            IlVerifier.Verify(dll, []string{fixture.AssemblyPath})
            let alc = AssemblyLoadContext("issue6345-" + Guid.NewGuid().ToString("N"), isCollectible: true)
            try {
                alc.LoadFromStream(MemoryStream(File.ReadAllBytes(fixture.AssemblyPath)))
                let asm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(dll)))
                let runner = asm.GetType("Probe6345.Runner") ?? throw XunitException("Runner not emitted")
                let run = runner.GetMethod("Run") ?? throw XunitException("Run not emitted")
                Assert.Equal(18, cast[int32](run.Invoke(nil, nil)!!))
            } finally {
                alc.Unload()
            }
        } finally {
            TryDelete(dir)
        }
    }

    @Fact
    func RealIlDefectInSameMethodAsUnmanagedConstraint_IsStillReportedByShadowVerification() {
        if !IlVerifier.IsEnabled {
            return
        }
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_shadow_").FullName
        try {
            let source = `package Probe6345Shadow

func LocalUnmanaged[T unmanaged](x T) int32 -> 7

public class Runner {
    shared {
        public func Run() int32 {
            let a = LocalUnmanaged[int32](1)
            return a + 1
        }
    }
}
`
            let dll = CompileLibrary(dir, "Probe6345Shadow.dll", source, Array.Empty[string]())
            IlVerifier.Verify(dll)

            // Corrupt Run's first instruction (`ldc.i4.1` = 0x17) into `pop` (0x26):
            // a real StackUnderflow in the same method that triggers BadTypeSpec.
            let bytes = File.ReadAllBytes(dll)
            {
                using let pe = PEReader(MemoryStream(bytes, writable: false))
                let md = pe.GetMetadataReader()
                let run = md
                    .MethodDefinitions
                    .Select(md.GetMethodDefinition)
                    .Single((m MethodDefinition) -> md.GetString(m.Name) == "Run")
                let body = pe.GetMethodBody(run.RelativeVirtualAddress)
                let il = body.GetILBytes() ?? throw XunitException("Run has no IL body")
                Assert.Equal(uint8(0x17), il[0])
                let codeOffset = GetMethodCodeOffset(pe, bytes, run.RelativeVirtualAddress)
                Assert.True(codeOffset >= 0)
                bytes[codeOffset] = uint8(0x26)
            }
            File.WriteAllBytes(dll, bytes)

            let error = Assert.Throws[XunitException](() -> IlVerifier.Verify(dll))
            Assert.Contains("Stack underflow", error.Message, StringComparison.Ordinal)
        } finally {
            TryDelete(dir)
        }
    }

    @Fact
    func NonUnmanagedBadTypeSpec_AndMalformedLines_FailClosed() {
        if !IlVerifier.IsEnabled {
            return
        }
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_neg_").FullName
        try {
            let source = `package Probe6345Neg

public class Marker { }

public class Runner {
    shared {
        public func Run(o object) Marker -> cast[Marker](o)
    }
}
`
            let dll = CompileLibrary(dir, "Probe6345Neg.dll", source, Array.Empty[string]())
            IlVerifier.Verify(dll)

            // Validate parser rejects non-BadTypeSpec, non-zero offset, and non-TypeSpec tokens.
            Assert.False(
                IlVerifyUnmanagedConstraintRule.TryParse(
                    "[IL]: Error [StackUnderflow]: [a.dll : P::M()][offset 0x00000000] The TypeSpec signature encoding is invalid. ([P]0x1B000001)",
                    out _,
                    out _
                )
            )
            Assert.False(
                IlVerifyUnmanagedConstraintRule.TryParse(
                    "[IL]: Error [BadTypeSpec]: [a.dll : P::M()][offset 0x00000001] The TypeSpec signature encoding is invalid. ([P]0x1B000001)",
                    out _,
                    out _
                )
            )
            Assert.False(
                IlVerifyUnmanagedConstraintRule.TryParse(
                    "[IL]: Error [BadTypeSpec]: [a.dll : P::M()][offset 0x00000000] The TypeSpec signature encoding is invalid. ([P]0x02000001)",
                    out _,
                    out _
                )
            )
            Assert.False(
                IlVerifyUnmanagedConstraintRule.TryParse(
                    "[IL]: Error [BadTypeSpec]: [a.dll : P::M()][offset 0x00000000] A TypeSpec token is not valid as a custom modifier type. ([P]0x1B000001)",
                    out _,
                    out _
                )
            )

            // Even on an assembly with no unmanaged constraint, a forged BadTypeSpec line fails closed.
            let rule = IlVerifyUnmanagedConstraintRule.Load(dll)
            let forgedLine = "[IL]: Error [BadTypeSpec]: [$dll : Probe6345Neg.Runner::Run(object)][offset 0x00000000] The TypeSpec signature encoding is invalid. ([Probe6345Neg]0x1B000001)"
            Assert.False(rule.Matches("BadTypeSpec", forgedLine))
            let forgedStdout = forgedLine + Environment.NewLine + "1 Error(s) Verifying " + Path.GetFullPath(dll)
            Assert.False(IlVerifyFalsePositives.OnlyKnown(dll, forgedStdout, allowUnmanagedConstraint: true))
        } finally {
            TryDelete(dir)
        }
    }

    @Fact
    func UnmanagedTypeSpecReferencedByCastclassInIl_FailsClosed() {
        if !IlVerifier.IsEnabled {
            return
        }
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_ilref_").FullName
        try {
            let source = `package Probe6345IlRef

func LocalUnmanaged[T unmanaged](x T) int32 -> 7

public class Runner {
    shared {
        public func Cast(o object) Runner -> cast[Runner](o)
        public func Use() int32 -> LocalUnmanaged[int32](1)
    }
}
`
            let dll = CompileLibrary(dir, "Probe6345IlRef.dll", source, Array.Empty[string]())
            IlVerifier.Verify(dll)

            // Redirect Cast's castclass operand token to the unmanaged constraint TypeSpec token.
            let bytes = File.ReadAllBytes(dll)
            var unmanagedToken = 0
            {
                using let pe = PEReader(MemoryStream(bytes, writable: false))
                let md = pe.GetMetadataReader()
                let gpc = md.GetGenericParameterConstraint(MetadataTokens.GenericParameterConstraintHandle(1))
                unmanagedToken = MetadataTokens.GetToken(gpc.Type)
                Assert.Equal(HandleKind.TypeSpecification, gpc.Type.Kind)
                let castMethod = md
                    .MethodDefinitions
                    .Select(md.GetMethodDefinition)
                    .Single((m MethodDefinition) -> md.GetString(m.Name) == "Cast")
                let body = pe.GetMethodBody(castMethod.RelativeVirtualAddress)
                let il = body.GetILBytes()!!
                let instructions = IlInstructionReader.Read(il)
                let castInstr = Assert.Single(
                    instructions.Where((i IlInstruction) -> i.OpCode == System.Reflection.Emit.OpCodes.Castclass)
                )
                let codeOffset = GetMethodCodeOffset(pe, bytes, castMethod.RelativeVirtualAddress)
                Assert.True(codeOffset >= 0)
                let operandOffset = codeOffset + castInstr.Offset + 1
                bytes[operandOffset] = uint8(unmanagedToken & 0xFF)
                bytes[operandOffset + 1] = uint8((unmanagedToken >> 8) & 0xFF)
                bytes[operandOffset + 2] = uint8((unmanagedToken >> 16) & 0xFF)
                bytes[operandOffset + 3] = uint8((unmanagedToken >> 24) & 0xFF)
            }
            File.WriteAllBytes(dll, bytes)

            let rule = IlVerifyUnmanagedConstraintRule.Load(dll)
            let line = "[IL]: Error [BadTypeSpec]: [$dll : Probe6345IlRef.Runner::Cast(object)][offset 0x00000000] The TypeSpec signature encoding is invalid. ([Probe6345IlRef]0x${unmanagedToken:X8})"
            Assert.False(rule.Matches("BadTypeSpec", line))
            let error = Assert.Throws[XunitException](() -> IlVerifier.Verify(dll))
            Assert.Contains("[BadTypeSpec]", error.Message, StringComparison.Ordinal)
        } finally {
            TryDelete(dir)
        }
    }

    shared {
        private func CompileLibrary(dir string, fileName string, source string, references[]string) string {
            let srcPath = Path.Combine(dir, Path.ChangeExtension(fileName, ".gs"))
            let outPath = Path.Combine(dir, fileName)
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/target:library", "/targetframework:net10.0", "/nowarn:GS9100"}
            for reference in references {
                args.Add("/r:" + reference)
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
            Assert.True(compileExit == 0, "compile failed ($compileExit): $compileOut$compileErr")
            return outPath
        }

        private func GetMethodCodeOffset(pe PEReader, bytes[]uint8, rva int32) int32 {
            for section in pe.PEHeaders.SectionHeaders {
                if rva >= section.VirtualAddress && rva < section.VirtualAddress + section.SizeOfRawData {
                    let headerOffset = rva - section.VirtualAddress + section.PointerToRawData
                    let isTiny = (int32(bytes[headerOffset]) & 0x3) == 0x2
                    let headerSize = if isTiny {
                        1
                    } else {
                        (int32(bytes[headerOffset + 1]) >> 4) * 4
                    }
                    return headerOffset + headerSize
                }
            }
            return -1
        }

        private func TryDelete(dir string) {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }
}
