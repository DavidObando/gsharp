// <copyright file="Issue2085FieldLikeEventBareDeclarationEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #2085: simply declaring a field-like event of a user-declared named
/// delegate type (no assignment, no subscription) must emit add_X/remove_X
/// accessor bodies that verify cleanly. The CAS-loop's Delegate.Combine/Remove
/// call returns System.Delegate; the castclass back to the named delegate
/// type and the Interlocked.CompareExchange<T> instantiation must agree
/// with the locals' declared type, or ilverify reports StackUnexpected.
open class Issue2085FieldLikeEventBareDeclarationEmitTests {
    @Fact
    func BareNamedDelegateEventDeclaration_NoAssignment_Verifies() {
        let source = `package Issue2085Pkg
import System

delegate TickHandler(count int32) void;

class Clock {
    public event Ticked TickHandler
}

func Main() {
}`
        CompileAndVerify(source)
    }

    @Fact
    func NamedDelegateEvent_UsesTypeDefForNonGenericAndTypeSpecForGeneric() {
        let source = `package Issue2085Pkg
import System

delegate TickHandler(count int32) void;
delegate BoxHandler[T](item T) void;

class Clock {
    public event Ticked TickHandler
    public event Boxed BoxHandler[int32]
}

func Main() {
}`
        CompileAndVerify(
            source,
            inspect: (outPath string) -> {
                using let stream = File.OpenRead(outPath)
                using let pe = PEReader(stream)
                let md = pe.GetMetadataReader()
                var tickHandlerDef = default(TypeDefinitionHandle)
                for tdHandle in md.TypeDefinitions {
                    let td = md.GetTypeDefinition(tdHandle)
                    if md.GetString(td.Name) == "TickHandler" {
                        tickHandlerDef = tdHandle
                        break
                    }
                }
                Assert.False(tickHandlerDef.IsNil)
                var tickedEvent = default(EventDefinitionHandle)
                var boxedEvent = default(EventDefinitionHandle)
                for evHandle in md.EventDefinitions {
                    let ev = md.GetEventDefinition(evHandle)
                    let name = md.GetString(ev.Name)
                    if name == "Ticked" {
                        tickedEvent = evHandle
                    } else if name == "Boxed" {
                        boxedEvent = evHandle
                    }
                }
                Assert.False(tickedEvent.IsNil)
                Assert.False(boxedEvent.IsNil)
                // #6345: ECMA-335 II.23.2.14 forbids wrapping a bare TypeDef in a TypeSpec.
                let tickedType = md.GetEventDefinition(tickedEvent).Type
                Assert.Equal(HandleKind.TypeDefinition, tickedType.Kind)
                Assert.Equal(EntityHandle(tickHandlerDef), tickedType)
                let boxedType = md.GetEventDefinition(boxedEvent).Type
                Assert.Equal(HandleKind.TypeSpecification, boxedType.Kind)
                let boxedBlob = md.GetBlobBytes(md.GetTypeSpecification(TypeSpecificationHandle(boxedType)).Signature)
                Assert.NotEmpty(boxedBlob)
                Assert.Equal(uint8(SignatureTypeCode.GenericTypeInstance), boxedBlob[0])
                let typeSpecCount = md.GetTableRowCount(TableIndex.TypeSpec)
                for var i = 1; i <= typeSpecCount; i++ {
                    let blob = md.GetBlobBytes(
                        md.GetTypeSpecification(MetadataTokens.TypeSpecificationHandle(i)).Signature
                    )
                    Assert.NotEmpty(blob)
                    Assert.NotEqual(uint8(SignatureTypeKind.Class), blob[0])
                }
                let expectedTickToken = MetadataTokens.GetToken(tickHandlerDef)
                var checkedAccessors = 0
                for mh in md.MethodDefinitions {
                    let m = md.GetMethodDefinition(mh)
                    let name = md.GetString(m.Name)
                    if name != "add_Ticked" && name != "remove_Ticked" {
                        continue
                    }
                    checkedAccessors++
                    let il = pe.GetMethodBody(m.RelativeVirtualAddress).GetILBytes()!!
                    let instructions = IlInstructionReader.Read(il)
                    let castInstr = Assert.Single(
                        instructions.Where((i IlInstruction) -> i.OpCode == OpCodes.Castclass)
                    )
                    Assert.Equal(expectedTickToken, BitConverter.ToInt32(il, castInstr.Offset + 1))
                }
                Assert.Equal(2, checkedAccessors)
            }
        )
    }

    shared {
        private func CompileAndVerify(source string, inspect Action[string]? = nil) {
            let tempDir = Path.Combine(AppContext.BaseDirectory, "Issue2085_" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(tempDir)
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
                Assert.True(compileExit == 0, "compile failed ($compileExit): $compileOut$compileErr")
                if inspect != nil {
                    inspect(outPath)
                }
                IlVerifier.Verify(outPath)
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
