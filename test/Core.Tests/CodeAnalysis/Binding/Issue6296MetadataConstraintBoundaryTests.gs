// <copyright file="Issue6296MetadataConstraintBoundaryTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.Tests.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

class Issue6296MetadataConstraintBoundaryTests {
    @Fact
    func UnreadableCandidateAssemblyImage_RecordsMetadataFailureAndDoesNotEscape() {
        using let targetFixture = CSharpFixture(TargetContract)
        using let resolver = ReferenceResolver.WithReferences([]string{targetFixture.AssemblyPath})
        Assert.True(resolver.TryResolveType("TargetContract.Api", out var apiType))
        let method = apiType.GetMethod("NeedStringList")!!
        let uParam = method.GetGenericArguments()[0]

        // Dynamically emitted assembly has no PE image on disk, so
        // `MemberLookup.GetClrRelationshipTypeSymbols` throws `InvalidDataException`.
        let dynamicAsm = AssemblyBuilder.DefineDynamicAssembly(
            AssemblyName("Issue6296DynamicNoImage"),
            AssemblyBuilderAccess.Run
        )
        let dynamicMod = dynamicAsm.DefineDynamicModule("Main")
        let ifaceBuilder = dynamicMod.DefineType(
            "Issue6296DynamicNoImage.IDynCarrier`1",
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract
        )
        let _ = ifaceBuilder.DefineGenericParameters("T")
        let dynDef = ifaceBuilder.CreateType()
        let dynClosed = dynDef.MakeGenericType(typeof(string))
        let dynSym = ImportedTypeSymbol.GetConstructed(dynClosed, dynDef, ImmutableArray.Create(TypeSymbol.String))
        let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClrInterfaceConstraint = dynSym
        }

        let siblings = method.GetGenericArguments()
        let rawConstraint = uParam.GetGenericParameterConstraints()[0]

        let evalMark = ClrNullability.MarkMetadataReadFailures()
        let decided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
            uParam,
            0,
            rawConstraint,
            siblings,
            Array.Empty[Type](),
            default(ImmutableArray[TypeSymbol?]),
            tp,
            out _
        )
        Assert.False(decided)
        Assert.True(ClrNullability.MetadataReadFailedSince(evalMark))

        let mark = ClrNullability.MarkMetadataReadFailures()
        let satisfied = ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(uParam, typeof(object), tp)
        Assert.True(ClrNullability.MetadataReadFailedSince(mark))
        Assert.False(satisfied)
    }

    @Fact
    func UnreadableTargetAssemblyImage_RecordsMetadataFailureAndReturnsIndeterminate() {
        // Dynamically emitted target method has no PE image on disk, so
        // `ClrNullability.GetGenericParameterConstraintTypeSymbols` throws `InvalidDataException`.
        let dynamicAsm = AssemblyBuilder.DefineDynamicAssembly(
            AssemblyName("Issue6296DynamicNoImageTarget"),
            AssemblyBuilderAccess.Run
        )
        let dynamicMod = dynamicAsm.DefineDynamicModule("Main")
        let hostBuilder = dynamicMod.DefineType(
            "Issue6296DynamicNoImageTarget.Api",
            TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed
        )
        let methodBuilder = hostBuilder.DefineMethod(
            "NeedStringList",
            MethodAttributes.Public | MethodAttributes.Static,
            typeof(Void),
            Array.Empty[Type]()
        )
        let genParams = methodBuilder.DefineGenericParameters("U")
        genParams[0].SetInterfaceConstraints(typeof(IList[string]))
        let il = methodBuilder.GetILGenerator()
        il.Emit(OpCodes.Ret)
        let hostType = hostBuilder.CreateType()
        let method = hostType.GetMethod("NeedStringList")!!
        let siblings = method.GetGenericArguments()
        let uParam = siblings[0]
        let rawConstraint = uParam.GetGenericParameterConstraints()[0]

        let candidateSym = ImportedTypeSymbol.GetConstructed(
            typeof(IList[string]),
            typeof(IList[string]).GetGenericTypeDefinition(),
            ImmutableArray.Create(TypeSymbol.String)
        )
        let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClrInterfaceConstraint = candidateSym
        }

        let evalMark = ClrNullability.MarkMetadataReadFailures()
        let decided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
            uParam,
            0,
            rawConstraint,
            siblings,
            Array.Empty[Type](),
            default(ImmutableArray[TypeSymbol?]),
            tp,
            out _
        )
        Assert.False(decided)
        Assert.True(ClrNullability.MetadataReadFailedSince(evalMark))

        let mark = ClrNullability.MarkMetadataReadFailures()
        let satisfied = ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(uParam, typeof(object), tp)
        Assert.True(ClrNullability.MetadataReadFailedSince(mark))
        Assert.False(satisfied)
    }

    @Fact
    func CyclicInterfaceHierarchy_TerminatesAndRecordsMetadataFailure() {
        using let targetFixture = CSharpFixture(TargetContract)
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_cycle_").FullName
        try {
            let cyclicPath = EmitCyclicInterfaceAssembly(tempDir, expanding: true)
            using let resolver = ReferenceResolver.WithReferences([]string{cyclicPath, targetFixture.AssemblyPath})
            Assert.True(resolver.TryResolveType("TargetContract.Api", out var apiType))
            Assert.True(resolver.TryResolveType("CyclicMeta.ILoop`1", out var loopDef))
            Assert.True(resolver.TryResolveType("System.String", out var mlcString))
            let method = apiType.GetMethod("NeedStringList")!!
            let uParam = method.GetGenericArguments()[0]

            let loopClosed = loopDef.MakeGenericType(mlcString)
            let loopSym = ImportedTypeSymbol.GetConstructed(
                loopClosed,
                loopDef,
                ImmutableArray.Create(TypeSymbol.String)
            )
            let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
                ClrInterfaceConstraint = loopSym
            }

            let siblings = method.GetGenericArguments()
            let rawConstraint = uParam.GetGenericParameterConstraints()[0]

            let evalMark = ClrNullability.MarkMetadataReadFailures()
            let decided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
                uParam,
                0,
                rawConstraint,
                siblings,
                Array.Empty[Type](),
                default(ImmutableArray[TypeSymbol?]),
                tp,
                out _
            )
            Assert.False(decided)
            Assert.True(ClrNullability.MetadataReadFailedSince(evalMark))

            let mark = ClrNullability.MarkMetadataReadFailures()
            let satisfied = ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(uParam, typeof(object), tp)
            Assert.True(ClrNullability.MetadataReadFailedSince(mark))
            Assert.False(satisfied)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func SelfCyclicInterfaceHierarchy_TerminatesAndRecordsMetadataFailure() {
        using let targetFixture = CSharpFixture(TargetContract)
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_selfcycle_").FullName
        try {
            let cyclicPath = EmitCyclicInterfaceAssembly(tempDir, expanding: false)
            using let resolver = ReferenceResolver.WithReferences([]string{cyclicPath, targetFixture.AssemblyPath})
            Assert.True(resolver.TryResolveType("TargetContract.Api", out var apiType))
            Assert.True(resolver.TryResolveType("CyclicMeta.ILoop`1", out var loopDef))
            Assert.True(resolver.TryResolveType("System.String", out var mlcString))
            let method = apiType.GetMethod("NeedStringList")!!
            let siblings = method.GetGenericArguments()
            let uParam = siblings[0]
            let rawConstraint = uParam.GetGenericParameterConstraints()[0]

            let loopClosed = loopDef.MakeGenericType(mlcString)
            let loopSym = ImportedTypeSymbol.GetConstructed(
                loopClosed,
                loopDef,
                ImmutableArray.Create(TypeSymbol.String)
            )
            let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
                ClrInterfaceConstraint = loopSym
            }

            let evalMark = ClrNullability.MarkMetadataReadFailures()
            let decided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
                uParam,
                0,
                rawConstraint,
                siblings,
                Array.Empty[Type](),
                default(ImmutableArray[TypeSymbol?]),
                tp,
                out _
            )
            Assert.False(decided)
            Assert.True(ClrNullability.MetadataReadFailedSince(evalMark))

            let mark = ClrNullability.MarkMetadataReadFailures()
            let satisfied = ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(uParam, typeof(object), tp)
            Assert.True(ClrNullability.MetadataReadFailedSince(mark))
            Assert.False(satisfied)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func AcyclicDiamondInterfaceHierarchy_DoesNotRecordMetadataFailure() {
        using let fixture = CSharpFixture(DiamondContract)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.TryResolveType("DiamondContract.Api", out var apiType))
        Assert.True(resolver.TryResolveType("DiamondContract.IDiamond`1", out var diamondDef))
        Assert.True(resolver.TryResolveType("System.String", out var mlcString))

        let diamondClosed = diamondDef.MakeGenericType(mlcString)
        let diamondSym = ImportedTypeSymbol.GetConstructed(
            diamondClosed,
            diamondDef,
            ImmutableArray.Create(TypeSymbol.String)
        )
        let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClrInterfaceConstraint = diamondSym
        }

        // Unsatisfied target forces full traversal of both diamond branches so
        // IBase<string> is reached twice via distinct paths; must NOT mark cycle/failure.
        let badMethod = apiType.GetMethod("NeedBaseInt")!!
        let badSiblings = badMethod.GetGenericArguments()
        let badParam = badSiblings[0]
        let badConstraint = badParam.GetGenericParameterConstraints()[0]
        let badMark = ClrNullability.MarkMetadataReadFailures()
        let badDecided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
            badParam,
            0,
            badConstraint,
            badSiblings,
            Array.Empty[Type](),
            default(ImmutableArray[TypeSymbol?]),
            tp,
            out var badSatisfied
        )
        Assert.True(badDecided)
        Assert.False(badSatisfied)
        Assert.False(ClrNullability.MetadataReadFailedSince(badMark))

        // Satisfied target on the same diamond hierarchy succeeds with zero failure mark.
        let goodMethod = apiType.GetMethod("NeedBase")!!
        let goodSiblings = goodMethod.GetGenericArguments()
        let goodParam = goodSiblings[0]
        let goodConstraint = goodParam.GetGenericParameterConstraints()[0]
        let goodMark = ClrNullability.MarkMetadataReadFailures()
        let goodDecided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
            goodParam,
            0,
            goodConstraint,
            goodSiblings,
            Array.Empty[Type](),
            default(ImmutableArray[TypeSymbol?]),
            tp,
            out var goodSatisfied
        )
        Assert.True(goodDecided)
        Assert.True(goodSatisfied)
        Assert.False(ClrNullability.MetadataReadFailedSince(goodMark))
    }

    @Fact
    func MutualCyclicInterfaceHierarchy_TerminatesAndRecordsMetadataFailure() {
        using let targetFixture = CSharpFixture(TargetContract)
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_mutualcycle_").FullName
        try {
            let cyclicPath = EmitMutualCyclicInterfaceAssembly(tempDir)
            using let resolver = ReferenceResolver.WithReferences([]string{cyclicPath, targetFixture.AssemblyPath})
            Assert.True(resolver.TryResolveType("TargetContract.Api", out var apiType))
            Assert.True(resolver.TryResolveType("CyclicMeta.IRoot`1", out var rootDef))
            Assert.True(resolver.TryResolveType("System.String", out var mlcString))
            let method = apiType.GetMethod("NeedStringList")!!
            let siblings = method.GetGenericArguments()
            let uParam = siblings[0]
            let rawConstraint = uParam.GetGenericParameterConstraints()[0]

            let rootClosed = rootDef.MakeGenericType(mlcString)
            let rootSym = ImportedTypeSymbol.GetConstructed(
                rootClosed,
                rootDef,
                ImmutableArray.Create(TypeSymbol.String)
            )
            let tp = TypeParameterSymbol("V", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
                ClrInterfaceConstraint = rootSym
            }

            let evalMark = ClrNullability.MarkMetadataReadFailures()
            let decided = ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
                uParam,
                0,
                rawConstraint,
                siblings,
                Array.Empty[Type](),
                default(ImmutableArray[TypeSymbol?]),
                tp,
                out _
            )
            Assert.False(decided)
            Assert.True(ClrNullability.MetadataReadFailedSince(evalMark))

            let mark = ClrNullability.MarkMetadataReadFailures()
            let satisfied = ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(uParam, typeof(object), tp)
            Assert.True(ClrNullability.MetadataReadFailedSince(mark))
            Assert.False(satisfied)
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const TargetContract string = `using System.Collections.Generic;
namespace TargetContract;
public static class Api
{
    public static void NeedStringList<U>() where U : IList<string> { }
}
`

        private const DiamondContract string = `#nullable enable
namespace DiamondContract;
public interface IBase<T> { }
public interface ILeft<T> : IBase<T> { }
public interface IRight<T> : IBase<T> { }
public interface IDiamond<T> : ILeft<T>, IRight<T> { }
public static class Api
{
    public static void NeedBase<U>() where U : IBase<string> { }
    public static void NeedBaseInt<U>() where U : IBase<int> { }
}
`

        /// Emits a minimal malformed PE containing either `public interface ILoop<T> : ILoop<List<T>> {}`
        /// (when `expanding` is true) or `public interface ILoop<T> : ILoop<T> {}` (when `expanding` is false).
        private func EmitCyclicInterfaceAssembly(tempDir string, expanding bool) string {
            let dllPath = Path.Combine(tempDir, "CyclicMeta.dll")
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("CyclicMeta.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("CyclicMeta"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let collectionsAsmRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listTypeRef = metadata.AddTypeReference(
                collectionsAsmRef,
                metadata.GetOrAddString("System.Collections.Generic"),
                metadata.GetOrAddString("List`1")
            )
            let loopTypeDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                metadata.GetOrAddString("CyclicMeta"),
                metadata.GetOrAddString("ILoop`1"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(loopTypeDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            let specBlob = BlobBuilder()
            let outerGi = BlobEncoder(specBlob).TypeSpecificationSignature().GenericInstantiation(
                loopTypeDef,
                1,
                isValueType: false
            )
            if expanding {
                let innerGi = outerGi.AddArgument().GenericInstantiation(listTypeRef, 1, isValueType: false)
                innerGi.AddArgument().GenericTypeParameter(0)
            } else {
                outerGi.AddArgument().GenericTypeParameter(0)
            }
            let loopOfListSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(specBlob))
            metadata.AddInterfaceImplementation(loopTypeDef, loopOfListSpec)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder(imageCharacteristics: Characteristics.ExecutableImage | Characteristics.Dll),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            using let fs = File.Create(dllPath)
            peBlob.WriteContentTo(fs)
            return dllPath
        }

        /// Emits a minimal malformed PE containing:
        /// `IRoot<T> : ILeft<T>, IRight<T>`, `ILeft<T> : IRight<T>`, `IRight<T> : ILeft<T>`.
        private func EmitMutualCyclicInterfaceAssembly(tempDir string) string {
            let dllPath = Path.Combine(tempDir, "MutualCyclicMeta.dll")
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("MutualCyclicMeta.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("MutualCyclicMeta"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let ifaceAttrs = TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract
            let rootDef = metadata.AddTypeDefinition(
                ifaceAttrs,
                metadata.GetOrAddString("CyclicMeta"),
                metadata.GetOrAddString("IRoot`1"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let leftDef = metadata.AddTypeDefinition(
                ifaceAttrs,
                metadata.GetOrAddString("CyclicMeta"),
                metadata.GetOrAddString("ILeft`1"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let rightDef = metadata.AddTypeDefinition(
                ifaceAttrs,
                metadata.GetOrAddString("CyclicMeta"),
                metadata.GetOrAddString("IRight`1"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(rootDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            metadata.AddGenericParameter(leftDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)
            metadata.AddGenericParameter(rightDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)

            let MakeSpec = func (targetDef TypeDefinitionHandle) TypeSpecificationHandle {
                let blob = BlobBuilder()
                let gi = BlobEncoder(blob).TypeSpecificationSignature().GenericInstantiation(
                    targetDef,
                    1,
                    isValueType: false
                )
                gi.AddArgument().GenericTypeParameter(0)
                return metadata.AddTypeSpecification(metadata.GetOrAddBlob(blob))
            }
            let leftSpec = MakeSpec(leftDef)
            let rightSpec = MakeSpec(rightDef)
            metadata.AddInterfaceImplementation(rootDef, leftSpec)
            metadata.AddInterfaceImplementation(rootDef, rightSpec)
            metadata.AddInterfaceImplementation(leftDef, rightSpec)
            metadata.AddInterfaceImplementation(rightDef, leftSpec)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder(imageCharacteristics: Characteristics.ExecutableImage | Characteristics.Dll),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            using let fs = File.Create(dllPath)
            peBlob.WriteContentTo(fs)
            return dllPath
        }
    }
}
