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
import System.Reflection
import System.Reflection.Emit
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
            let b = 2
            return a + b
        }
    }
}
`
            let dll = CompileLibrary(dir, "Probe6345Shadow.dll", source, Array.Empty[string]())
            IlVerifier.Verify(dll)

            // Mutate the post-call `ldc.i4.2` (0x18, emitted after `call LocalUnmanaged<int32>` + `stloc`)
            // into `pop` (0x26): the initial ilverify pass aborts at the unmanaged call with BadTypeSpec
            // before reaching this instruction, and only the shadow pass catches the StackUnderflow.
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
                let instructions = IlInstructionReader.Read(il)
                let callInstr = Assert.Single(instructions.Where((i IlInstruction) -> i.OpCode == OpCodes.Call))
                let postCallLoadTwo = Assert.Single(
                    instructions.Where((i IlInstruction) -> i.Offset > callInstr.Offset && i.OpCode == OpCodes.Ldc_I4_2)
                )
                Assert.Equal(uint8(0x18), il[postCallLoadTwo.Offset])
                let codeOffset = GetMethodCodeOffset(pe, bytes, run.RelativeVirtualAddress)
                Assert.True(codeOffset >= 0)
                bytes[codeOffset + postCallLoadTwo.Offset] = uint8(0x26)
            }
            File.WriteAllBytes(dll, bytes)

            let reports = List[string]()
            let error = Assert.Throws[XunitException](
                () -> IlVerifier.Verify(dll, report: (details string) -> reports.Add(details))
            )
            Assert.Contains("Stack underflow", error.Message, StringComparison.Ordinal)
            Assert.Equal(2, reports.Count)
            Assert.Contains("[BadTypeSpec]", reports[0], StringComparison.Ordinal)
            Assert.DoesNotContain("Stack underflow", reports[0], StringComparison.Ordinal)
            Assert.Contains("Stack underflow", reports[1], StringComparison.Ordinal)
            Assert.DoesNotContain("[BadTypeSpec]", reports[1], StringComparison.Ordinal)
        } finally {
            TryDelete(dir)
        }
    }

    @Fact
    func SameModuleTwoUnmanagedTypeSpecs_BothPatchedAndShadowVerified() {
        if !IlVerifier.IsEnabled {
            return
        }
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_two_specs_").FullName
        try {
            let dll = Path.Combine(dir, "TwoUnmanagedSameModule.dll")
            WriteTwoUnmanagedTypeSpecsAssembly(dll)
            {
                using let pe = PEReader(File.OpenRead(dll))
                let md = pe.GetMetadataReader()
                Assert.Equal(2, md.GetTableRowCount(TableIndex.TypeSpec))
                Assert.Equal(2, md.GetTableRowCount(TableIndex.GenericParamConstraint))
                let gpc1 = md.GetGenericParameterConstraint(MetadataTokens.GenericParameterConstraintHandle(1)).Type
                let gpc2 = md.GetGenericParameterConstraint(MetadataTokens.GenericParameterConstraintHandle(2)).Type
                Assert.Equal(HandleKind.TypeSpecification, gpc1.Kind)
                Assert.Equal(HandleKind.TypeSpecification, gpc2.Kind)
                Assert.NotEqual(gpc1, gpc2)
            }
            let reports = List[string]()
            IlVerifier.Verify(dll, report: (details string) -> reports.Add(details))
            Assert.Equal(2, reports.Count)
            Assert.Contains("[BadTypeSpec]", reports[0], StringComparison.Ordinal)
            Assert.Contains("0x1B000001", reports[0], StringComparison.Ordinal)
            Assert.Contains("All Classes and Methods in", reports[1], StringComparison.Ordinal)
            Assert.Contains("Verified.", reports[1], StringComparison.Ordinal)
        } finally {
            TryDelete(dir)
        }
    }

    @Fact
    func CombinedFilterInFinallyAndUnmanagedConstraint_VerifiesInBothDiscoveryOrders() {
        if !IlVerifier.IsEnabled {
            return
        }
        let dir = Directory.CreateTempSubdirectory("gs_ilv_6345_combo_").FullName
        try {
            // Order 1: filter-in-finally triggers StackUnderflow first, hiding the unmanaged call in the filter body.
            let filterFirstSource = `package Probe6345FilterFirst
import System

func LocalUnmanaged[T unmanaged](x T) int32 -> 7

public class Runner {
    shared {
        public func Run() int32 {
            var res = 0
            try {
                res = 1
            } finally {
                try {
                    throw InvalidOperationException("x")
                } catch (ex InvalidOperationException) when ex.Message == "x" && LocalUnmanaged[int32](1) == 7 {
                    res = 2
                }
            }
            return res
        }
    }
}
`
            let filterFirstDll = CompileLibrary(
                dir,
                "Probe6345FilterFirst.dll",
                filterFirstSource,
                Array.Empty[string]()
            )
            let filterFirstReports = List[string]()
            IlVerifier.Verify(filterFirstDll, report: (details string) -> filterFirstReports.Add(details))
            Assert.Equal(3, filterFirstReports.Count)
            Assert.Contains("[StackUnderflow]", filterFirstReports[0], StringComparison.Ordinal)
            Assert.DoesNotContain("[BadTypeSpec]", filterFirstReports[0], StringComparison.Ordinal)
            Assert.Contains("[BadTypeSpec]", filterFirstReports[1], StringComparison.Ordinal)
            Assert.DoesNotContain("[StackUnderflow]", filterFirstReports[1], StringComparison.Ordinal)
            Assert.Contains("All Classes and Methods in", filterFirstReports[2], StringComparison.Ordinal)

            // Order 2: unmanaged call triggers BadTypeSpec first, hiding the filter-in-finally later in the method.
            let unmanagedFirstSource = `package Probe6345UnmanagedFirst
import System

func LocalUnmanaged[T unmanaged](x T) int32 -> 7

public class Runner {
    shared {
        public func Run() int32 {
            var res = LocalUnmanaged[int32](1)
            try {
                res = res + 1
            } finally {
                try {
                    throw InvalidOperationException("x")
                } catch (ex InvalidOperationException) when ex.Message == "x" {
                    res = res + 2
                }
            }
            return res
        }
    }
}
`
            let unmanagedFirstDll = CompileLibrary(
                dir,
                "Probe6345UnmanagedFirst.dll",
                unmanagedFirstSource,
                Array.Empty[string]()
            )
            let unmanagedFirstReports = List[string]()
            IlVerifier.Verify(unmanagedFirstDll, report: (details string) -> unmanagedFirstReports.Add(details))
            Assert.Equal(3, unmanagedFirstReports.Count)
            Assert.Contains("[BadTypeSpec]", unmanagedFirstReports[0], StringComparison.Ordinal)
            Assert.DoesNotContain("[StackUnderflow]", unmanagedFirstReports[0], StringComparison.Ordinal)
            Assert.Contains("[StackUnderflow]", unmanagedFirstReports[1], StringComparison.Ordinal)
            Assert.DoesNotContain("[BadTypeSpec]", unmanagedFirstReports[1], StringComparison.Ordinal)
            Assert.Contains("All Classes and Methods in", unmanagedFirstReports[2], StringComparison.Ordinal)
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
        private func CompileLibrary(dir string, fileName string, source string, references []string) string {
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

        private func GetMethodCodeOffset(pe PEReader, bytes []uint8, rva int32) int32 {
            for section in pe.PEHeaders.SectionHeaders {
                if rva >= section.VirtualAddress && rva < section.VirtualAddress + section.SizeOfRawData {
                    let headerOffset = rva - section.VirtualAddress + section.PointerToRawData
                    let isTiny = (int32(bytes[headerOffset]) & 0x3) == 0x2
                    let headerSize = if isTiny { 1 } else { (int32(bytes[headerOffset + 1]) >> 4) * 4 }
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
            } catch (IOException) {
                /* Failure to remove the scratch directory must not replace the test result. */
            } catch (UnauthorizedAccessException) {
                /* Keep the test result if permissions prevent removing its files. */
            }
        }

        private func WriteTwoUnmanagedTypeSpecsAssembly(outputPath string) {
            let md = MetadataBuilder()
            let ilStream = BlobBuilder()
            let methodBodies = MethodBodyStreamEncoder(ilStream)

            md.AddModule(
                generation: 0,
                moduleName: md.GetOrAddString("TwoUnmanagedSameModule.dll"),
                mvid: md.GetOrAddGuid(Guid("11111111-2222-3333-4444-555555555555")),
                encId: default(GuidHandle),
                encBaseId: default(GuidHandle)
            )
            md.AddAssembly(
                name: md.GetOrAddString("TwoUnmanagedSameModule"),
                version: Version(1, 0, 0, 0),
                culture: default(StringHandle),
                publicKey: default(BlobHandle),
                flags: default(AssemblyFlags),
                hashAlgorithm: AssemblyHashAlgorithm.Sha1
            )
            let corlibRef = md.AddAssemblyReference(
                name: md.GetOrAddString("System.Private.CoreLib"),
                version: Version(10, 0, 0, 0),
                culture: default(StringHandle),
                publicKeyOrToken: md.GetOrAddBlob([]uint8{0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E}),
                flags: default(AssemblyFlags),
                hashValue: default(BlobHandle)
            )
            let objectRef = md.AddTypeReference(corlibRef, md.GetOrAddString("System"), md.GetOrAddString("Object"))
            let valueTypeRef = md.AddTypeReference(
                corlibRef,
                md.GetOrAddString("System"),
                md.GetOrAddString("ValueType")
            )
            let unmanagedTypeRef = md.AddTypeReference(
                corlibRef,
                md.GetOrAddString("System.Runtime.InteropServices"),
                md.GetOrAddString("UnmanagedType")
            )

            // Emit TWO distinct TypeSpec rows encoding modreq(UnmanagedType) ValueType.
            let constraintBlob = BlobBuilder()
            constraintBlob.WriteByte(uint8(SignatureTypeCode.RequiredModifier))
            constraintBlob.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(unmanagedTypeRef))
            constraintBlob.WriteByte(uint8(SignatureTypeKind.Class))
            constraintBlob.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(valueTypeRef))
            let constraintSig = md.GetOrAddBlob(constraintBlob)
            let typeSpec1 = md.AddTypeSpecification(constraintSig)
            let typeSpec2 = md.AddTypeSpecification(constraintSig)

            // Module type + Runner type.
            md.AddTypeDefinition(
                attributes: default(TypeAttributes),
                namespace: default(StringHandle),
                name: md.GetOrAddString("<Module>"),
                baseType: default(EntityHandle),
                fieldList: MetadataTokens.FieldDefinitionHandle(1),
                methodList: MetadataTokens.MethodDefinitionHandle(1)
            )
            md.AddTypeDefinition(
                attributes: TypeAttributes.Public |
                    TypeAttributes.Abstract |
                    TypeAttributes.Sealed |
                    TypeAttributes.BeforeFieldInit,
                namespace: md.GetOrAddString("TwoUnmanaged"),
                name: md.GetOrAddString("Runner"),
                baseType: objectRef,
                fieldList: MetadataTokens.FieldDefinitionHandle(1),
                methodList: MetadataTokens.MethodDefinitionHandle(1)
            )

            let genericIntSigBlob = BlobBuilder()
            BlobEncoder(genericIntSigBlob)
                .MethodSignature(genericParameterCount: 1, isInstanceMethod: false)
                .Parameters(0, (r ReturnTypeEncoder) -> r.Type().Int32(), (_ ParametersEncoder) -> { })
            let genericIntSig = md.GetOrAddBlob(genericIntSigBlob)

            let firstIl = InstructionEncoder(BlobBuilder())
            firstIl.OpCode(ILOpCode.Ldc_i4_1)
            firstIl.OpCode(ILOpCode.Ret)
            let firstBody = methodBodies.AddMethodBody(firstIl, maxStack: 1)
            let firstMethod = md.AddMethodDefinition(
                attributes: MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                implAttributes: MethodImplAttributes.IL | MethodImplAttributes.Managed,
                name: md.GetOrAddString("First"),
                signature: genericIntSig,
                bodyOffset: firstBody,
                parameterList: MetadataTokens.ParameterHandle(1)
            )

            let secondIl = InstructionEncoder(BlobBuilder())
            secondIl.OpCode(ILOpCode.Ldc_i4_2)
            secondIl.OpCode(ILOpCode.Ret)
            let secondBody = methodBodies.AddMethodBody(secondIl, maxStack: 1)
            let secondMethod = md.AddMethodDefinition(
                attributes: MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                implAttributes: MethodImplAttributes.IL | MethodImplAttributes.Managed,
                name: md.GetOrAddString("Second"),
                signature: genericIntSig,
                bodyOffset: secondBody,
                parameterList: MetadataTokens.ParameterHandle(1)
            )

            let gp1 = md.AddGenericParameter(
                parent: firstMethod,
                attributes: GenericParameterAttributes.NotNullableValueTypeConstraint |
                    GenericParameterAttributes.DefaultConstructorConstraint,
                name: md.GetOrAddString("T"),
                index: 0
            )
            md.AddGenericParameterConstraint(gp1, typeSpec1)
            let gp2 = md.AddGenericParameter(
                parent: secondMethod,
                attributes: GenericParameterAttributes.NotNullableValueTypeConstraint |
                    GenericParameterAttributes.DefaultConstructorConstraint,
                name: md.GetOrAddString("T"),
                index: 0
            )
            md.AddGenericParameterConstraint(gp2, typeSpec2)

            let intArgSpecBlob = BlobBuilder()
            BlobEncoder(intArgSpecBlob).MethodSpecificationSignature(1).AddArgument().Int32()
            let intArgSpec = md.GetOrAddBlob(intArgSpecBlob)
            let firstSpec = md.AddMethodSpecification(firstMethod, intArgSpec)
            let secondSpec = md.AddMethodSpecification(secondMethod, intArgSpec)

            let runIl = InstructionEncoder(BlobBuilder())
            runIl.OpCode(ILOpCode.Call)
            runIl.Token(firstSpec)
            runIl.OpCode(ILOpCode.Call)
            runIl.Token(secondSpec)
            runIl.OpCode(ILOpCode.Add)
            runIl.OpCode(ILOpCode.Ret)
            let runBody = methodBodies.AddMethodBody(runIl, maxStack: 2)
            let runSigBlob = BlobBuilder()
            BlobEncoder(runSigBlob).MethodSignature(isInstanceMethod: false).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            md.AddMethodDefinition(
                attributes: MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                implAttributes: MethodImplAttributes.IL | MethodImplAttributes.Managed,
                name: md.GetOrAddString("Run"),
                signature: md.GetOrAddBlob(runSigBlob),
                bodyOffset: runBody,
                parameterList: MetadataTokens.ParameterHandle(1)
            )

            let peBuilder = ManagedPEBuilder(
                header: PEHeaderBuilder.CreateLibraryHeader(),
                metadataRootBuilder: MetadataRootBuilder(md),
                ilStream: ilStream,
                flags: CorFlags.ILOnly
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            using let outStream = File.Create(outputPath)
            peBlob.WriteContentTo(outStream)
        }
    }
}
