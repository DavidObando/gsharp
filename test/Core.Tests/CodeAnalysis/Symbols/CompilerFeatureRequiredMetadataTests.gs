// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.Tests
import Roslyn = Microsoft.CodeAnalysis
import System
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Verifies reflection and handle-backed `CompilerFeatureRequiredAttribute` readers and binding diagnostics (#6331, ADR-0209).
class CompilerFeatureRequiredMetadataTests {
    @Fact
    func ReflectionAndHandleBackedReaders_AgreeAcrossTypesMembersAndOptionalFlags() {
        using let shim = CreateShimFixture()
        using let lib = CreateFeatureFixture(shim)
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{lib.AssemblyPath, shim.AssemblyPath})
        let imageSet = resolver.ImageSet!!

        let closedType = ResolveClrType(resolver, "MetaFeature6331.ClosedBase")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(closedType, out _))
        let closedCtor = closedType.GetConstructor(Type.EmptyTypes)!!
        Assert.True(CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(closedCtor, out var closedInfo))
        Assert.Equal("ClosedClasses", closedInfo.FeatureName)

        let closedMeta = ResolveMetadataType(imageSet, "MetaFeature6331.ClosedBase")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataTypeFeature(closedMeta, out _))
        let closedMetaCtor = closedMeta.Methods.Single((m MetadataMethodSymbol) -> m.Name == ".ctor")
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(
                closedMetaCtor,
                out var closedMetaInfo
            )
        )
        Assert.Equal("ClosedClasses", closedMetaInfo.FeatureName)

        let derivedMarked = ResolveClrType(resolver, "MetaFeature6331.PlainDerived")
        Assert.True(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(derivedMarked, out var derivedInfo))
        Assert.Equal("FutureType", derivedInfo.FeatureName)

        let derivedMeta = ResolveMetadataType(imageSet, "MetaFeature6331.PlainDerived")
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataTypeFeature(derivedMeta, out var derivedMetaInfo)
        )
        Assert.Equal("FutureType", derivedMetaInfo.FeatureName)

        let nested = ResolveClrType(resolver, "MetaFeature6331.MarkedOuter+Inner")
        Assert.True(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(nested, out var nestedInfo))
        Assert.Equal("FutureType", nestedInfo.FeatureName)

        let nestedMeta = ResolveMetadataType(imageSet, "MetaFeature6331.MarkedOuter+Inner")
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataTypeFeature(nestedMeta, out var nestedMetaInfo)
        )
        Assert.Equal("FutureType", nestedMetaInfo.FeatureName)

        let host = ResolveClrType(resolver, "MetaFeature6331.Host")
        let hostMeta = ResolveMetadataType(imageSet, "MetaFeature6331.Host")

        let getterOnlyProp = host.GetProperty("GetterMarked")!!
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                getterOnlyProp,
                true,
                false,
                out var getInfo
            )
        )
        Assert.Equal("FutureMember", getInfo.FeatureName)
        Assert.False(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(getterOnlyProp, false, true, out _)
        )

        let getterOnlyMetaProp = hostMeta.Properties.Single((p MetadataPropertySymbol) -> p.Name == "GetterMarked")
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataPropertyFeature(
                getterOnlyMetaProp,
                true,
                false,
                out var getMetaInfo
            )
        )
        Assert.Equal("FutureMember", getMetaInfo.FeatureName)
        Assert.False(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataPropertyFeature(
                getterOnlyMetaProp,
                false,
                true,
                out _
            )
        )

        let markedField = host.GetField("MarkedField")!!
        Assert.True(CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(markedField, out var fieldInfo))
        Assert.Equal("FutureMember", fieldInfo.FeatureName)
        let markedMetaField = hostMeta.Fields.Single((f MetadataFieldSymbol) -> f.Name == "MarkedField")
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataFieldFeature(
                markedMetaField,
                out var fieldMetaInfo
            )
        )
        Assert.Equal("FutureMember", fieldMetaInfo.FeatureName)

        let removeOnlyEvent = host.GetEvent("RemoveMarked")!!
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedEventFeature(removeOnlyEvent, true, false, out _))
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedEventFeature(
                removeOnlyEvent,
                false,
                true,
                out var removeInfo
            )
        )
        Assert.Equal("FutureMember", removeInfo.FeatureName)

        let removeOnlyMetaEvent = hostMeta.Events.Single((e MetadataEventSymbol) -> e.Name == "RemoveMarked")
        Assert.False(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataEventFeature(
                removeOnlyMetaEvent,
                true,
                false,
                out _
            )
        )
        Assert.True(
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataEventFeature(
                removeOnlyMetaEvent,
                false,
                true,
                out var removeMetaInfo
            )
        )
        Assert.Equal("FutureMember", removeMetaInfo.FeatureName)

        let optType = ResolveClrType(resolver, "MetaFeature6331.OptionalMarked")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(optType, out _))
        let optMeta = ResolveMetadataType(imageSet, "MetaFeature6331.OptionalMarked")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataTypeFeature(optMeta, out _))

        let refStruct = ResolveClrType(resolver, "MetaFeature6331.MyRefStruct")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(refStruct, out _))
        let refStructMeta = ResolveMetadataType(imageSet, "MetaFeature6331.MyRefStruct")
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataTypeFeature(refStructMeta, out _))
    }

    @Fact
    func GenericInstantiationAndClosedBaseDerivation_ReportSingleExactLocationGS0644() {
        using let shim = CreateShimFixture()
        using let lib = CreateFeatureFixture(shim)
        using let resolver = ReferenceResolver.WithReferences([]string{lib.AssemblyPath, shim.AssemblyPath})

        let tree = SyntaxTree.Parse(`import System.Collections.Generic
import MetaFeature6331
class Evil : ClosedBase {}
func Use() {
    let _ = List[MarkedBase]()
}
`)
        let compilation = Compilation(resolver, tree)
        let gs0644 = compilation
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.Id == "GS0644")
            .OrderBy((d Diagnostic) -> d.Location.StartLine)
            .ToArray()
        Assert.Equal(2, gs0644.Length)

        Assert.Equal(2, gs0644[0].Location.StartLine)
        Assert.Contains("ClosedClasses", gs0644[0].Message, StringComparison.Ordinal)

        Assert.Equal(4, gs0644[1].Location.StartLine)
        Assert.Contains("FutureType", gs0644[1].Message, StringComparison.Ordinal)
    }

    shared {
        private func ResolveClrType(resolver ReferenceResolver, fullName string) Type {
            Assert.True(resolver.TryResolveType(fullName, out var resolved))
            return resolved
        }

        private func ResolveMetadataType(imageSet ReferenceImageSet, fullName string) MetadataTypeSymbol {
            let resolved = imageSet.TryResolveVisibleName(fullName, requireCoreLibrary: false)
            Assert.NotNull(resolved)
            let found = resolved!!
            Assert.True(found.IsResolved)
            return found.Module!!.GetTypeSymbol(found.Handle)
        }

        private func CreateShimFixture() CSharpFixture -> CSharpFixture(`using System;
namespace MetaShim6331 {
    [AttributeUsage(AttributeTargets.All, AllowMultiple = true, Inherited = false)]
    public sealed class FeatureMarkerAttribute : Attribute {
        public FeatureMarkerAttribute(string featureName) { FeatureName = featureName; }
        public string FeatureName { get; }
        public bool IsOptional { get; set; }
    }
}`, assemblyName: "MetaShim6331")

        private func CreateFeatureFixture(shim CSharpFixture) CSharpFixture {
            let fixture = CSharpFixture(`using System;
using System.Runtime.CompilerServices;
using MetaShim6331;

namespace MetaFeature6331 {
    public static class BclAnchor {
        public static CompilerFeatureRequiredAttribute? Anchor => null;
    }

    public class ClosedBase {
        [FeatureMarker("ClosedClasses")]
        public ClosedBase() {}
    }

    [FeatureMarker("FutureType")]
    public class MarkedBase {}

    public class PlainDerived : MarkedBase {}

    [FeatureMarker("FutureType")]
    public class MarkedOuter {
        public class Inner {}
    }

    public class Host {
        [FeatureMarker("FutureMember")]
        public int MarkedField;

        public int GetterMarked {
            [FeatureMarker("FutureMember")]
            get => 1;
            set {}
        }

        public event Action? RemoveMarked {
            add {}
            [FeatureMarker("FutureMember")]
            remove {}
        }
    }

    [FeatureMarker("OptionalOnly", IsOptional = true)]
    public class OptionalMarked {}

    public ref struct MyRefStruct {
        public int Value;
    }
}`, additionalReferences: []Roslyn.MetadataReference{
                    Roslyn.MetadataReference.CreateFromFile(shim.AssemblyPath)
                }, assemblyName: "MetaFeature6331")
            PromoteShim(fixture.AssemblyPath)
            return fixture
        }

        private func PromoteShim(path string) {
            let bytes = File.ReadAllBytes(path)
            using let stream = MemoryStream(bytes)
            using let pe = PEReader(stream)
            let reader = pe.GetMetadataReader()
            let feature = reader.TypeReferences.Single(
                (handle TypeReferenceHandle) ->
                reader.GetString(reader.GetTypeReference(handle).Name) == "CompilerFeatureRequiredAttribute"
            )
            let constructor = reader.MemberReferences.Single(
                (handle MemberReferenceHandle) -> {
                    let member = reader.GetMemberReference(handle)
                    return member.Parent.Kind == HandleKind.TypeReference && reader.GetString(
                        reader.GetTypeReference(cast[TypeReferenceHandle](member.Parent)).Name
                    ) ==
                    "FeatureMarkerAttribute" && reader.GetString(member.Name) == ".ctor"
                }
            )
            let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
            let section = pe
                .PEHeaders
                .SectionHeaders
                .Single(
                (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
            )
            let rowSize = reader.GetTableRowSize(TableIndex.MemberRef)
            Assert.Equal(6, rowSize)
            let offset = section.PointerToRawData + rva - section.VirtualAddress + reader.GetTableMetadataOffset(
                TableIndex.MemberRef
            ) +
                (MetadataTokens.GetRowNumber(constructor) - 1) * rowSize
            let parent = (MetadataTokens.GetRowNumber(feature) << 3) | 1
            bytes[offset] = uint8(parent & 255)
            bytes[offset + 1] = uint8(parent >> 8)
            File.WriteAllBytes(path, bytes)
        }
    }
}
