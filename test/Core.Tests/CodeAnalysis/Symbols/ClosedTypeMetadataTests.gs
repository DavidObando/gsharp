// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Verifies reflection and handle-backed `IsClosedTypeAttribute` readers and ADR-0209 parity (#6361).
class ClosedTypeMetadataTests {
    @Fact
    func ReflectionAndHandleBackedReaders_AgreeAcrossCSharp15ClosedHierarchies() {
        using let workspace = TempWorkspace("closed-meta-cs15")
        let libPath = workspace.CompileCSharp15(`using System;
namespace ClosedMeta6361 {
    public closed class GateState { }
    public sealed class Closed : GateState { }
    public class Open : GateState { }

    public closed class EmptyClosed { }

    public closed class NestedHost {
        public sealed class CaseA : NestedHost { }
        public sealed class CaseB : NestedHost { }
    }

    public closed class TransitiveBase { }
    public closed class MidClosed : TransitiveBase { }
    public sealed class LeafUnderMid : MidClosed { }
    public class OpenMid : TransitiveBase { }
    public sealed class LeafUnderOpen : OpenMid { }

    public closed class HasInternal { }
    public sealed class PubSub : HasInternal { }
    internal sealed class IntSub : HasInternal { }

    public closed class GenericClosed<T> { }
    public sealed class GenLeaf<U> : GenericClosed<U> { }
    public sealed class ArrLeaf<V> : GenericClosed<V[]> { }
    public sealed class IntLeaf : GenericClosed<int> { }

    public class RegularOpen { }
    public sealed class RegularSub : RegularOpen { }
}
`, "ClosedMeta6361")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{libPath}.Concat(workspace.Net11RefPaths).ToArray()
        )
        let imageSet = resolver.ImageSet!!

        // Full ADR-0209 comparison including Q2.closed-type parity.
        let disagreements = MetadataModelComparison.CompareFixture(resolver, imageSet)
        Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedMeta6361.GateState",
            []string{"ClosedMeta6361.Closed", "ClosedMeta6361.Open"}
        )
        AssertClosedPair(resolver, imageSet, "ClosedMeta6361.EmptyClosed", Array.Empty[string]())
        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedMeta6361.NestedHost",
            []string{"ClosedMeta6361.NestedHost+CaseA", "ClosedMeta6361.NestedHost+CaseB"}
        )
        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedMeta6361.TransitiveBase",
            []string{"ClosedMeta6361.MidClosed", "ClosedMeta6361.OpenMid"}
        )
        AssertClosedPair(resolver, imageSet, "ClosedMeta6361.MidClosed", []string{"ClosedMeta6361.LeafUnderMid"})
        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedMeta6361.HasInternal",
            []string{"ClosedMeta6361.IntSub", "ClosedMeta6361.PubSub"}
        )
        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedMeta6361.GenericClosed`1",
            []string{"ClosedMeta6361.ArrLeaf`1", "ClosedMeta6361.GenLeaf`1", "ClosedMeta6361.IntLeaf"}
        )

        // Open/regular types are not closed in either model.
        let regularClr = ResolveClrType(resolver, "ClosedMeta6361.RegularOpen")
        Assert.False(ClosedTypeMetadata.IsClosedType(regularClr))
        Assert.False(ClosedTypeMetadata.TryGetDirectDerivedTypes(regularClr, out _))
        let regularMeta = ResolveMetadataType(imageSet, "ClosedMeta6361.RegularOpen")
        Assert.False(ClosedTypeMetadata.IsClosedType(regularMeta))
        Assert.False(ClosedTypeMetadata.TryGetDirectDerivedTypes(regularMeta, out _))

        // Open intermediate subtype is not closed (non-transitivity).
        let openMidClr = ResolveClrType(resolver, "ClosedMeta6361.OpenMid")
        Assert.False(ClosedTypeMetadata.IsClosedType(openMidClr))
        let openMidMeta = ResolveMetadataType(imageSet, "ClosedMeta6361.OpenMid")
        Assert.False(ClosedTypeMetadata.IsClosedType(openMidMeta))

        // Constructed generic reflection type resolves its closed definition.
        let intType = ResolveClrType(resolver, "System.Int32")
        let genericClosedDef = ResolveClrType(resolver, "ClosedMeta6361.GenericClosed`1")
        let genericClosedOfInt = genericClosedDef.MakeGenericType(intType)
        Assert.True(ClosedTypeMetadata.IsClosedType(genericClosedOfInt))
        Assert.True(ClosedTypeMetadata.TryGetDirectDerivedTypes(genericClosedOfInt, out var genDerived))
        Assert.Equal(
            []string{"ClosedMeta6361.ArrLeaf`1", "ClosedMeta6361.GenLeaf`1", "ClosedMeta6361.IntLeaf"},
            genDerived.Select((t Type) -> t.FullName ?? t.Name).ToArray()
        )
    }

    @Fact
    func AttributeWithoutDerivedTypesProperty_FallsBackToAssemblyScanInBothModels() {
        using let workspace = TempWorkspace("closed-meta-fallback")
        let libPath = workspace.EmitClosedLibraryWithoutDerivedTypes("ClosedFallback6361")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{libPath}.Concat(workspace.Net11RefPaths).ToArray()
        )
        let imageSet = resolver.ImageSet!!

        let disagreements = MetadataModelComparison.CompareFixture(resolver, imageSet)
        Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

        AssertClosedPair(
            resolver,
            imageSet,
            "ClosedFallback6361.FallbackBase",
            []string{"ClosedFallback6361.SubA", "ClosedFallback6361.SubB"}
        )
    }

    @Fact
    func IncompleteSubtypeDiscovery_MissingDependency_MarksClosedTypeIncompleteInBothModels() {
        using let workspace = TempWorkspace("closed-meta-incomplete")
        let depPath = workspace.CompileCSharp15(`namespace Dep6361 {
    public sealed class DepType { }
}
`, "Dep6361")
        let closedPath = workspace.CompileCSharp15(`using Dep6361;
namespace Incomplete6361 {
    public closed class Root<T> { }
    public sealed class Any<T> : Root<T> { }
    public sealed class Special : Root<DepType> { }
}
`, "Incomplete6361", []string{depPath})

        // Load ONLY Incomplete6361.dll WITHOUT Dep6361.dll so Special's base type cannot be loaded.
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{closedPath}.Concat(workspace.Net11RefPaths).ToArray()
        )
        let imageSet = resolver.ImageSet!!

        let disagreements = MetadataModelComparison.CompareFixture(resolver, imageSet)
        Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

        let clrRoot = ResolveClrType(resolver, "Incomplete6361.Root`1")
        Assert.True(ClosedTypeMetadata.IsClosedType(clrRoot))
        Assert.True(ClosedTypeMetadata.TryGetDirectDerivedTypes(clrRoot, out var clrDerived, out var clrComplete))
        Assert.False(clrComplete)
        Assert.Equal([]string{"Incomplete6361.Any`1"}, clrDerived.Select((t Type) -> t.FullName ?? t.Name).ToArray())

        let metaRoot = ResolveMetadataType(imageSet, "Incomplete6361.Root`1")
        Assert.True(ClosedTypeMetadata.IsClosedType(metaRoot))
        Assert.True(ClosedTypeMetadata.TryGetDirectDerivedTypes(metaRoot, out var metaDerived, out var metaComplete))
        Assert.False(metaComplete)
        Assert.Equal(
            []string{"Incomplete6361.Any`1"},
            metaDerived.Select((t MetadataTypeSymbol) -> t.FullName).ToArray()
        )
    }

    @Fact
    func TryDecodeDerivedTypesBlob_HandlesEmptyAndPopulatedBlobs() {
        // Empty blob: prolog 0x0001, numNamed 0.
        let emptyBlob = []uint8{0x01, 0x00, 0x00, 0x00}
        Assert.True(ClosedTypeMetadata.TryDecodeDerivedTypesBlob(emptyBlob, out var hasEmpty, out var emptyNames))
        Assert.False(hasEmpty)
        Assert.Empty(emptyNames)

        // Populated blob: DerivedTypes = ["A.One", "A.Two"].
        let builder = BlobBuilder()
        builder.WriteUInt16(0x0001)
        builder.WriteUInt16(1)
        builder.WriteByte(0x54)
        builder.WriteByte(0x1D)
        builder.WriteByte(0x50)
        builder.WriteSerializedString("DerivedTypes")
        builder.WriteInt32(2)
        builder.WriteSerializedString("A.One")
        builder.WriteSerializedString("A.Two")
        Assert.True(
            ClosedTypeMetadata.TryDecodeDerivedTypesBlob(builder.ToArray(), out var hasPopulated, out var names)
        )
        Assert.True(hasPopulated)
        Assert.Equal([]string{"A.One", "A.Two"}, names.ToArray())
    }

    shared {
        private func AssertClosedPair(
            resolver ReferenceResolver,
            imageSet ReferenceImageSet,
            fullName string,
            expectedDerived []string
        ) {
            let clrType = ResolveClrType(resolver, fullName)
            Assert.True(ClosedTypeMetadata.IsClosedType(clrType))
            Assert.True(ClosedTypeMetadata.TryGetDirectDerivedTypes(clrType, out var clrDerived))
            Assert.Equal(expectedDerived, clrDerived.Select((t Type) -> t.FullName ?? t.Name).ToArray())

            let metaType = ResolveMetadataType(imageSet, fullName)
            Assert.True(ClosedTypeMetadata.IsClosedType(metaType))
            Assert.True(ClosedTypeMetadata.TryGetDirectDerivedTypes(metaType, out var metaDerived))
            Assert.Equal(expectedDerived, metaDerived.Select((t MetadataTypeSymbol) -> t.FullName).ToArray())
        }

        private func ResolveClrType(resolver ReferenceResolver, fullName string) Type {
            Assert.True(resolver.TryResolveType(fullName, requireExternalVisibility: false, out var type))
            Assert.NotNull(type)
            return type
        }

        private func ResolveMetadataType(imageSet ReferenceImageSet, fullName string) MetadataTypeSymbol {
            for module in imageSet.Modules {
                if module.TryGetDefinition(fullName, out var handle) {
                    return module.GetTypeSymbol(handle)
                }
            }
            throw InvalidOperationException("Type '$fullName' not found in handle image set.")
        }
    }

    private class TempWorkspace : IDisposable {
        internal init(prefix string) {
            DirectoryPath = Path.Combine(
                AppContext.BaseDirectory,
                "out",
                "test-artifacts",
                prefix + "-" + Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(DirectoryPath)
            Net11RefPaths = LocateNet11ReferencePaths()
            CscPath = LocateNet11CscDll()
        }

        internal prop DirectoryPath string
        internal prop Net11RefPaths []string
        internal prop CscPath string

        internal func CompileCSharp15(source string, assemblyName string, extraRefs []?string = nil) string {
            let sourcePath = Path.Combine(DirectoryPath, assemblyName + ".cs")
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            File.WriteAllText(sourcePath, source)
            let rspPath = Path.Combine(DirectoryPath, assemblyName + ".rsp")
            let lines = System
                .Collections
                .Generic
                .List[string]{
                    "-target:library",
                    "-langversion:15",
                    "-nullable:enable",
                    "-deterministic",
                    "-nostdlib+",
                    "-out:\"" + outputPath + "\""
                }
            for refPath in Net11RefPaths {
                lines.Add("-r:\"" + refPath + "\"")
            }
            if extraRefs is {} refs {
                for r in refs {
                    lines.Add("-r:\"" + r + "\"")
                }
            }
            lines.Add("\"" + sourcePath + "\"")
            File.WriteAllLines(rspPath, lines)
            RunDotnet("exec \"" + CscPath + "\" @\"" + rspPath + "\"")
            Assert.True(File.Exists(outputPath))
            return outputPath
        }

        internal func EmitClosedLibraryWithoutDerivedTypes(assemblyName string) string {
            // Compile a normal abstract hierarchy with a placeholder marker, then rewrite the attribute
            // TypeRef to System.Runtime.CompilerServices.IsClosedTypeAttribute with empty blob (no DerivedTypes).
            let rawDll = CompileCSharp15(`using System;
using System.Runtime.CompilerServices;
namespace ClosedFallback6361 {
    [AttributeUsage(AttributeTargets.Class, Inherited = false)]
    public sealed class PlaceholderClosedAttribute : Attribute { }

    public static class Anchor {
        public static IsClosedTypeAttribute? Keep => null;
    }

    [PlaceholderClosed]
    public abstract class FallbackBase { }
    public sealed class SubA : FallbackBase { }
    public sealed class SubB : FallbackBase { }
}
`, assemblyName + "_raw")
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            RewriteAttributeName(
                rawDll,
                outputPath,
                "ClosedFallback6361",
                "PlaceholderClosedAttribute",
                "System.Runtime.CompilerServices",
                "IsClosedTypeAttribute"
            )
            return outputPath
        }

        func Dispose() {
            try {
                if Directory.Exists(DirectoryPath) {
                    Directory.Delete(DirectoryPath, recursive: true)
                }
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        private func RunDotnet(arguments string) {
            let info = ProcessStartInfo("dotnet", arguments){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
            using let process = Process.Start(info)!!
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, "dotnet failed:\n" + stdout + "\n" + stderr)
        }

        shared {
            private func RewriteAttributeName(
                inputPath string,
                outputPath string,
                fromNs string,
                fromName string,
                toNs string,
                toName string
            ) {
                // Build a clean PE using MetadataBuilder with an empty [IsClosedTypeAttribute] blob (no DerivedTypes).
                let metadata = MetadataBuilder()
                let ilStream = BlobBuilder()
                metadata.AddModule(
                    0,
                    metadata.GetOrAddString(Path.GetFileName(outputPath)),
                    metadata.GetOrAddGuid(Guid.Parse("11111111-2222-3333-4444-555555555555")),
                    default(GuidHandle),
                    default(GuidHandle)
                )
                metadata.AddAssembly(
                    metadata.GetOrAddString(Path.GetFileNameWithoutExtension(outputPath)),
                    Version(1, 0, 0, 0),
                    default(StringHandle),
                    default(BlobHandle),
                    default(AssemblyFlags),
                    AssemblyHashAlgorithm.Sha1
                )
                let sysRuntimeRef = metadata.AddAssemblyReference(
                    metadata.GetOrAddString("System.Runtime"),
                    Version(11, 0, 0, 0),
                    default(StringHandle),
                    metadata.GetOrAddBlob([]uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}),
                    default(AssemblyFlags),
                    default(BlobHandle)
                )
                let objTypeRef = metadata.AddTypeReference(
                    sysRuntimeRef,
                    metadata.GetOrAddString("System"),
                    metadata.GetOrAddString("Object")
                )
                let isClosedTypeRef = metadata.AddTypeReference(
                    sysRuntimeRef,
                    metadata.GetOrAddString(toNs),
                    metadata.GetOrAddString(toName)
                )
                let voidCtorSig = BlobBuilder()
                BlobEncoder(voidCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                    0,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (_ ParametersEncoder) -> { }
                )
                let voidCtorSigHandle = metadata.GetOrAddBlob(voidCtorSig)
                let objCtorRef = metadata.AddMemberReference(
                    objTypeRef,
                    metadata.GetOrAddString(".ctor"),
                    voidCtorSigHandle
                )
                let isClosedCtorRef = metadata.AddMemberReference(
                    isClosedTypeRef,
                    metadata.GetOrAddString(".ctor"),
                    voidCtorSigHandle
                )
                let methodBodyEncoder = MethodBodyStreamEncoder(ilStream)
                let EmitChainingCtor = func(baseCtor EntityHandle) int32 {
                    let il = InstructionEncoder(BlobBuilder())
                    il.LoadArgument(0)
                    il.OpCode(ILOpCode.Call)
                    il.Token(baseCtor)
                    il.OpCode(ILOpCode.Ret)
                    return methodBodyEncoder.AddMethodBody(il, maxStack: 1)
                }

                // <Module>
                metadata.AddTypeDefinition(
                    default(TypeAttributes),
                    default(StringHandle),
                    metadata.GetOrAddString("<Module>"),
                    default(EntityHandle),
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                // FallbackBase
                let baseBody = EmitChainingCtor(objCtorRef)
                let baseCtorDef = metadata.AddMethodDefinition(
                    MethodAttributes.Family |
                        MethodAttributes.HideBySig |
                        MethodAttributes.SpecialName |
                        MethodAttributes.RTSpecialName,
                    MethodImplAttributes.IL | MethodImplAttributes.Managed,
                    metadata.GetOrAddString(".ctor"),
                    voidCtorSigHandle,
                    baseBody,
                    MetadataTokens.ParameterHandle(1)
                )
                let baseTypeDef = metadata.AddTypeDefinition(
                    TypeAttributes.Public |
                        TypeAttributes.Abstract |
                        TypeAttributes.Class |
                        TypeAttributes.BeforeFieldInit,
                    metadata.GetOrAddString(fromNs),
                    metadata.GetOrAddString("FallbackBase"),
                    objTypeRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    baseCtorDef
                )
                let emptyAttrBlob = BlobBuilder()
                emptyAttrBlob.WriteUInt16(0x0001)
                emptyAttrBlob.WriteUInt16(0)
                metadata.AddCustomAttribute(baseTypeDef, isClosedCtorRef, metadata.GetOrAddBlob(emptyAttrBlob))

                // SubA
                let subABody = EmitChainingCtor(baseCtorDef)
                let subACtorDef = metadata.AddMethodDefinition(
                    MethodAttributes.Public |
                        MethodAttributes.HideBySig |
                        MethodAttributes.SpecialName |
                        MethodAttributes.RTSpecialName,
                    MethodImplAttributes.IL | MethodImplAttributes.Managed,
                    metadata.GetOrAddString(".ctor"),
                    voidCtorSigHandle,
                    subABody,
                    MetadataTokens.ParameterHandle(1)
                )
                metadata.AddTypeDefinition(
                    TypeAttributes.Public |
                        TypeAttributes.Sealed |
                        TypeAttributes.Class |
                        TypeAttributes.BeforeFieldInit,
                    metadata.GetOrAddString(fromNs),
                    metadata.GetOrAddString("SubA"),
                    baseTypeDef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    subACtorDef
                )

                // SubB
                let subBBody = EmitChainingCtor(baseCtorDef)
                let subBCtorDef = metadata.AddMethodDefinition(
                    MethodAttributes.Public |
                        MethodAttributes.HideBySig |
                        MethodAttributes.SpecialName |
                        MethodAttributes.RTSpecialName,
                    MethodImplAttributes.IL | MethodImplAttributes.Managed,
                    metadata.GetOrAddString(".ctor"),
                    voidCtorSigHandle,
                    subBBody,
                    MetadataTokens.ParameterHandle(1)
                )
                metadata.AddTypeDefinition(
                    TypeAttributes.Public |
                        TypeAttributes.Sealed |
                        TypeAttributes.Class |
                        TypeAttributes.BeforeFieldInit,
                    metadata.GetOrAddString(fromNs),
                    metadata.GetOrAddString("SubB"),
                    baseTypeDef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    subBCtorDef
                )

                let peBuilder = ManagedPEBuilder(
                    PEHeaderBuilder.CreateLibraryHeader(),
                    MetadataRootBuilder(metadata),
                    ilStream
                )
                let peBlob = BlobBuilder()
                peBuilder.Serialize(peBlob)
                using let fs = File.Create(outputPath)
                peBlob.WriteContentTo(fs)
            }

            private func CandidateDotnetRoots() System.Collections.Generic.List[string] {
                let candidates = System.Collections.Generic.List[string]()
                let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
                if !string.IsNullOrEmpty(dotnetRoot) {
                    candidates.Add(dotnetRoot)
                }
                let processPath = Environment.ProcessPath
                if !string.IsNullOrEmpty(processPath) {
                    let processDir = Path.GetDirectoryName(processPath)
                    if !string.IsNullOrEmpty(processDir) {
                        candidates.Add(processDir)
                    }
                }
                candidates.Add("/usr/local/share/dotnet")
                candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
                candidates.Add("/usr/share/dotnet")
                return candidates
            }

            private func LocateNet11ReferencePaths() []string {
                for root in CandidateDotnetRoots() {
                    let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                    if !Directory.Exists(packRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(packRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let refDir = Path.Combine(dir, "ref", "net11.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
            }

            private func LocateNet11CscDll() string {
                for root in CandidateDotnetRoots() {
                    let sdkRoot = Path.Combine(root, "sdk")
                    if !Directory.Exists(sdkRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(sdkRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let csc = Path.Combine(dir, "Roslyn", "bincore", "csc.dll")
                        if File.Exists(csc) {
                            return csc
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 csc.dll.")
            }
        }
    }
}
