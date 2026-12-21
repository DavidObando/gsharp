// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Emit
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Text.Json

internal class NativeProtocolAssemblyContract(
    protocols ImmutableArray[Type],
    error string?,
    manifest JsonElement = default(JsonElement)
) {
    internal prop Protocols ImmutableArray[Type] -> protocols
    internal prop Error string? -> error
    internal prop Manifest JsonElement -> manifest
}

internal shared class NativeProtocolMetadata {
    internal const Key string = "GSharp.NativeProtocols"
    internal const FeatureKey string = "GSharp.NativeProtocolFeature"
    internal const FeatureName string = "GSharp.NativeProtocols.v1"
    internal const StorageFeatureName string = "GSharp.NativeStorage.v1"
    internal const Schema string = "6b105e95-6860-496a-9acb-d81bc250a275/1"

    private let cache ConditionalWeakTable[Assembly, NativeProtocolAssemblyContract] =
    ConditionalWeakTable[Assembly, NativeProtocolAssemblyContract]()
    private let metadataProtocolNames ConditionalWeakTable[MetadataModule, ImmutableHashSet[string]] =
    ConditionalWeakTable[MetadataModule, ImmutableHashSet[string]]()
    private let nativeImages ConditionalWeakTable[Assembly, StrongBox[bool]] =
    ConditionalWeakTable[Assembly, StrongBox[bool]]()
    private let assemblyMetadataOwner AssemblyIdentity = IdentityOf(typeof(AssemblyMetadataAttribute).Assembly)
    private let compilerFeatureRequiredOwner AssemblyIdentity = IdentityOf(
        typeof(CompilerFeatureRequiredAttribute).Assembly
    )
    private let coreLibToken []uint8 = []uint8{0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E}
    private let systemRuntimeToken []uint8 = []uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}
    private let mscorlibToken []uint8 = []uint8{0xB7, 0x7A, 0x5C, 0x56, 0x19, 0x34, 0xE0, 0x89}
    private let netstandardToken []uint8 = []uint8{0xCC, 0x7B, 0x13, 0xFF, 0xCD, 0x2D, 0xDD, 0x51}

    private func IdentityOf(assembly Assembly) AssemblyIdentity {
        let name = assembly.GetName()
        let token = name.GetPublicKeyToken()
        return AssemblyIdentity(
            name.Name ?? string.Empty,
            name.Version ?? Version(0, 0, 0, 0),
            name.CultureName ?? string.Empty,
            if token == nil {
                ImmutableArray[uint8].Empty
            } else {
                ImmutableArray.Create(token)
            }
        )
    }

    internal func Read(assembly Assembly) NativeProtocolAssemblyContract -> cache.GetValue(assembly, ReadSafely)

    private func ReadSafely(assembly Assembly) NativeProtocolAssemblyContract {
        try {
            return ReadCore(assembly)
        } catch (error BadImageFormatException) {
            return NativeProtocolAssemblyContract(
                ImmutableArray[Type].Empty,
                "malformed native protocol attribute encoding: " + error.Message
            )
        } catch (error CustomAttributeFormatException) {
            return NativeProtocolAssemblyContract(
                ImmutableArray[Type].Empty,
                "malformed native protocol custom attribute: " + error.Message
            )
        } catch (error TypeLoadException) {
            return NativeProtocolAssemblyContract(
                ImmutableArray[Type].Empty,
                "unresolved native protocol attribute dependency: " + error.Message
            )
        }
    }

    internal func IsPublic(type TypeSymbol) bool -> if type is StructSymbol aggregate {
        aggregate.Accessibility == Accessibility.Public && aggregate.ContainingType == nil
    } else if type is InterfaceSymbol protocol {
        protocol.Accessibility == Accessibility.Public && protocol.ContainingType == nil
    } else if type is MetadataTypeSymbol metaType {
        metaType.Module.IsExternallyVisible(metaType.Handle)
    } else if type is ConstructedMetadataTypeSymbol conMeta {
        conMeta.Definition.Module.IsExternallyVisible(conMeta.Definition.Handle)
    } else {
        MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && clr.IsVisible
    }

    internal func TypeName(type TypeSymbol) string -> if type.ContainingType is {} parent {
        TypeName(parent) + "+" + type.Name
    } else {
        if string.IsNullOrEmpty(type.ContainingNamespace) {
            type.Name
        } else {
            type.ContainingNamespace + "." + type.Name
        }
    }

    internal func Identity(type TypeSymbol, localAssembly string) string -> if type is MetadataTypeSymbol metaType {
        metaType.Module.Identity.ToString() + "|" + metaType.FullName
    } else if type is ConstructedMetadataTypeSymbol conMeta {
        conMeta.Definition.Module.Identity.ToString() + "|" + conMeta.Definition.FullName
    } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) {
        imported.Assembly.FullName + "|" + imported.FullName
    } else {
        localAssembly + "|" + TypeName(type)
    }

    internal func Signature(method FunctionSymbol, localAssembly string) string ->
    method.Name +
        "(" +
        string.Join(
            ",",
            method.Parameters.Select(
                (parameter ParameterSymbol) -> parameter.RefKind.ToString() +
                    ":" +
                    TypeSignature(parameter.Type, localAssembly)
            )
        ) +
        ")->" +
        method.ReturnRefKind.ToString() +
        ":" +
        TypeSignature(method.Type, localAssembly)

    private func TypeSignature(type TypeSymbol, localAssembly string) string ->
    TypeShape(type, localAssembly) + "[" + string.Join(",", NullableFlagsBuilder.Build(type)) + "]"

    internal func TypesMatch(left TypeSymbol, right TypeSymbol) bool -> left == right ||
        MetadataTypeSymbolQueries.IsImportedOrBuiltInType(left) &&
        MetadataTypeSymbolQueries.IsImportedOrBuiltInType(right) &&
        TypeSignature(left, string.Empty) == TypeSignature(right, string.Empty)

    private func TypeShape(type TypeSymbol, localAssembly string) string {
        if type is MetadataModifiedTypeSymbol modified {
            return TypeShape(modified.Unmodified, localAssembly)
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TypeShape(annotatedBase, localAssembly)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TypeShape(platformUnderlying, localAssembly)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let shape = TypeShape(nullableUnderlying, localAssembly)
            return if nullableUnderlying.IsValueType {
                "nullable-value(" + shape + ")"
            } else {
                shape
            }
        }
        if type is ArrayTypeSymbol array {
            return "array[" + array.Length.ToString() + "](" + TypeShape(array.ElementType, localAssembly) + ")"
        }
        if type is SliceTypeSymbol slice {
            return "array[0](" + TypeShape(slice.ElementType, localAssembly) + ")"
        }
        if type is RectangularArrayTypeSymbol rectangular {
            return "rectangular[" +
                rectangular.Rank.ToString() +
                "](" +
                TypeShape(rectangular.ElementType, localAssembly) +
                ")"
        }
        if type is MetadataArrayTypeSymbol metaArray {
            return (
                if metaArray.IsVector {
                    "array[0]"
                } else {
                    "rectangular[1]"
                }
            ) +
                "(" +
                TypeShape(metaArray.ElementType, localAssembly) +
                ")"
        }
        if type is MetadataTypeSymbol metaType {
            return metaType.Module.Identity.ToString() + "|" + metaType.FullName
        }
        if type is ConstructedMetadataTypeSymbol conMeta {
            if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclTypePrefix(conMeta.Definition, "System.ValueTuple`") {
                let tuplePositions = if TupleTypeSymbol.TryGetTupleShape(conMeta, out var flattened) {
                    flattened
                } else {
                    conMeta.TypeArguments
                }
                return "tuple(" +
                    string.Join(
                        ",",
                        tuplePositions.Select((position TypeSymbol) -> TypeShape(position, localAssembly))
                    ) +
                    ")"
            }
            let positions = conMeta.TypeArguments
            let metaIdentity = conMeta.Definition.Module.Identity.ToString() + "|" + conMeta.Definition.FullName
            return metaIdentity +
                (
                    if positions.IsDefaultOrEmpty {
                        string.Empty
                    } else {
                        "<" +
                            string.Join(
                                ",",
                                positions.Select((position TypeSymbol) -> TypeShape(position, localAssembly))
                            ) +
                            ">"
                    }
                )
        }
        let clr = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(type)
        let definition = if clr is {IsGenericType: true} generic {
            generic.GetGenericTypeDefinition()
        } else {
            clr
        }
        let positions = type.GetElementPositions()
        if clr is {IsArray: true} importedArray {
            return (
                if importedArray.IsSZArray {
                    "array[0]"
                } else {
                    "rectangular[" + importedArray.GetArrayRank().ToString() + "]"
                }
            ) +
                "(" +
                TypeShape(positions.Single(), localAssembly) +
                ")"
        }
        if type is TupleTypeSymbol ||
            definition?.FullName is {} definitionName &&
            definitionName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
            return "tuple(" +
                string.Join(",", positions.Select((position TypeSymbol) -> TypeShape(position, localAssembly))) +
                ")"
        }
        let identity = if definition != nil {
            definition.Assembly.FullName + "|" + definition.FullName
        } else {
            Identity(type, localAssembly)
        }
        return identity +
            (
                if positions.IsDefaultOrEmpty {
                    string.Empty
                } else {
                    "<" +
                        string.Join(
                            ",",
                            positions.Select((position TypeSymbol) -> TypeShape(position, localAssembly))
                        ) +
                        ">"
                }
            )
    }

    internal func Require(element JsonElement, name string, kind JsonValueKind) JsonElement {
        if element.ValueKind != JsonValueKind.Object ||
            !element.TryGetProperty(name, out var value) ||
            value.ValueKind != kind {
            throw InvalidDataException("missing or malformed native protocol field '" + name + "'")
        }
        return value
    }

    internal func RequireFields(element JsonElement, fields ...string) {
        if element.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("native protocol record must be an object")
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for property in element.EnumerateObject() {
            if !fields.Contains(property.Name, StringComparer.Ordinal) || !seen.Add(property.Name) {
                throw InvalidDataException("unknown or duplicate native protocol field '" + property.Name + "'")
            }
        }
        if seen.Count != fields.Length {
            throw InvalidDataException("incomplete native protocol record")
        }
    }

    internal func IsProtocol(type TypeSymbol) bool {
        // Issue #5144: short-circuit non-interface types before reading nullability or metadata attributes.
        var current = type
        while true {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            break
        }
        if current is InterfaceSymbol source {
            return source.IsProtocol
        }
        if current is MetadataTypeSymbol metaType {
            if !metaType.IsInterface || !metaType.GenericParameters.IsEmpty {
                return false
            }
            if ReadMetadataProtocolNames(metaType.Module).Contains(metaType.FullName) {
                return true
            }
            return HasFeatureMarker(metaType) && !HasStorageMarker(metaType)
        }
        if current is not ImportedTypeSymbol {
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var imported) || !imported.IsInterface {
            return false
        }
        let protocols = Read(imported.Assembly).Protocols
        for candidate in protocols {
            if ClrTypeUtilities.AreSame(candidate, imported) {
                return true
            }
        }
        return HasFeatureMarker(imported) && !HasStorageMarker(imported)
    }

    private func ReadMetadataProtocolNames(module MetadataModule) ImmutableHashSet[
        string
    ] -> metadataProtocolNames.GetValue(module, ReadMetadataProtocolNamesCore)

    private func ReadMetadataProtocolNamesCore(module MetadataModule) ImmutableHashSet[string] {
        let reader = module.Reader
        var found = false
        var featureCount = 0
        var manifestPayload string? = nil
        var canonicalCtor = default(EntityHandle)
        var nonCanonicalCtor = default(EntityHandle)
        var checkedCtors Dictionary[EntityHandle, bool]? = nil
        for attrHandle in reader.GetCustomAttributes(EntityHandle.AssemblyDefinition) {
            let attr = reader.GetCustomAttribute(attrHandle)
            if attr.Value.IsNil {
                continue
            }
            let ctor = attr.Constructor
            var isCanonical = false
            if ctor == canonicalCtor {
                isCanonical = true
            } else if ctor == nonCanonicalCtor {
                isCanonical = false
            } else if checkedCtors != nil && checkedCtors.TryGetValue(ctor, out var cached) {
                isCanonical = cached
            } else {
                isCanonical = FixedArrayAbi.TryMatchCustomAttributeType(
                    reader,
                    ctor,
                    "System.Reflection",
                    "AssemblyMetadataAttribute",
                    out var sigHandle,
                    out var typeHandle
                ) &&
                    HasCanonicalAssemblyMetadataCtor(reader, sigHandle) &&
                    IsCanonicalMetadataAttributeType(
                        module,
                        typeHandle,
                        "System.Reflection",
                        "AssemblyMetadataAttribute",
                        assemblyMetadataOwner
                    )
                if isCanonical && canonicalCtor.IsNil {
                    canonicalCtor = ctor
                } else if !isCanonical && nonCanonicalCtor.IsNil {
                    nonCanonicalCtor = ctor
                } else {
                    checkedCtors ??= Dictionary[EntityHandle, bool]()
                    checkedCtors[ctor] = isCanonical
                }
            }
            if !isCanonical {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attr.Value)
                if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
                    return ImmutableHashSet[string].Empty
                }
                let keyStartOffset = blob.Offset
                if blob.RemainingBytes <= 0 {
                    return ImmutableHashSet[string].Empty
                }
                let firstByte = blob.ReadByte()
                if firstByte == 0xFF {
                    continue
                }
                blob.Offset = keyStartOffset
                let keyByteLen = blob.ReadCompressedInteger()
                if keyByteLen < 0 || keyByteLen > blob.RemainingBytes {
                    return ImmutableHashSet[string].Empty
                }
                if keyByteLen != Key.Length && keyByteLen != FeatureKey.Length {
                    blob.Offset = blob.Offset + keyByteLen
                    FixedArrayAbi.SkipSerializedString(ref blob)
                    if blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                        return ImmutableHashSet[string].Empty
                    }
                    continue
                }
                blob.Offset = keyStartOffset
                let key = blob.ReadSerializedString()
                if key == nil {
                    continue
                }
                let value = blob.ReadSerializedString()
                if blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                    return ImmutableHashSet[string].Empty
                }
                if key == FeatureKey {
                    featureCount++
                    if featureCount > 1 || value != Schema {
                        return ImmutableHashSet[string].Empty
                    }
                } else if key == Key {
                    if found {
                        return ImmutableHashSet[string].Empty
                    }
                    found = true
                    manifestPayload = value
                }
            } catch (BadImageFormatException) {
                return ImmutableHashSet[string].Empty
            }
        }
        if !found || featureCount != 1 || manifestPayload == nil {
            return ImmutableHashSet[string].Empty
        }
        let builder = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
        try {
            using let document = JsonDocument.Parse(manifestPayload)
            let root = document.RootElement
            RequireFields(root, "schema", "declarations", "entries")
            if Require(root, "schema", JsonValueKind.String).GetString() != Schema {
                return ImmutableHashSet[string].Empty
            }
            let declarations = Require(root, "declarations", JsonValueKind.Array)
            Require(root, "entries", JsonValueKind.Array)
            for declaration in declarations.EnumerateArray() {
                RequireFields(declaration, "type", "slots")
                let name = Require(declaration, "type", JsonValueKind.String).GetString()
                Require(declaration, "slots", JsonValueKind.Array)
                if name == nil || !builder.Add(name) {
                    return ImmutableHashSet[string].Empty
                }
                if !module.TryGetDefinition(name, out var defHandle) {
                    return ImmutableHashSet[string].Empty
                }
                let def = module.GetTypeSymbol(defHandle)
                if !def.IsInterface || !def.GenericParameters.IsEmpty {
                    return ImmutableHashSet[string].Empty
                }
            }
        } catch {
            return ImmutableHashSet[string].Empty
        }
        return builder.ToImmutable()
    }

    private func HasStorageMarker(type MetadataTypeSymbol) bool {
        let reader = type.Module.Reader
        for attrHandle in reader.GetCustomAttributes(type.Handle) {
            let attr = reader.GetCustomAttribute(attrHandle)
            if attr.Value.IsNil {
                continue
            }
            if !FixedArrayAbi.TryMatchCustomAttributeType(
                reader,
                attr.Constructor,
                "System.Runtime.CompilerServices",
                "CompilerFeatureRequiredAttribute",
                out var sigHandle,
                out var typeHandle
            ) ||
                !HasStringFirstParam(reader, sigHandle) ||
                !IsCanonicalMetadataAttributeType(
                    type.Module,
                    typeHandle,
                    "System.Runtime.CompilerServices",
                    "CompilerFeatureRequiredAttribute",
                    compilerFeatureRequiredOwner
                ) {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attr.Value)
                if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
                    continue
                }
                if blob.ReadSerializedString() == StorageFeatureName {
                    return true
                }
            } catch (BadImageFormatException) {
                continue
            }
        }
        return false
    }

    private func IsCanonicalMetadataAttributeType(
        module MetadataModule,
        typeHandle EntityHandle,
        expectedNs string,
        expectedName string,
        expectedOwner AssemblyIdentity
    ) bool {
        let reader = module.Reader
        if typeHandle.Kind == HandleKind.TypeDefinition {
            let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](typeHandle))
            if !td.GetDeclaringType().IsNil {
                return false
            }
            return MatchesFrameworkOwner(module.Identity, expectedOwner) ||
                (IsCanonicalCoreFrameworkIdentity(module.Identity) && module.IsCoreLibrary)
        }
        if typeHandle.Kind != HandleKind.TypeReference {
            return false
        }
        let trHandle = cast[TypeReferenceHandle](typeHandle)
        let tr = reader.GetTypeReference(trHandle)
        let resScope = tr.ResolutionScope
        if resScope.Kind == HandleKind.ModuleDefinition || resScope.IsNil {
            return MatchesFrameworkOwner(module.Identity, expectedOwner) ||
                (IsCanonicalCoreFrameworkIdentity(module.Identity) && module.IsCoreLibrary)
        }
        if resScope.Kind != HandleKind.AssemblyReference {
            return false
        }
        let refIdentity = AssemblyIdentity.FromReference(
            reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resScope))
        )
        if !MatchesFrameworkOwner(refIdentity, expectedOwner) && !IsCanonicalCoreFrameworkIdentity(refIdentity) {
            return false
        }
        let resolved = module.Set.ResolveTypeReference(module, trHandle)
        if !resolved.IsResolved {
            return false
        }
        if resolved.Module is not{} targetModule {
            return false
        }
        let targetDef = targetModule.Reader.GetTypeDefinition(resolved.Handle)
        if !targetDef.GetDeclaringType().IsNil ||
            targetModule.Reader.GetString(targetDef.Namespace) != expectedNs ||
            targetModule.Reader.GetString(targetDef.Name) != expectedName {
            return false
        }
        return MatchesFrameworkOwner(targetModule.Identity, expectedOwner) ||
            (IsCanonicalCoreFrameworkIdentity(targetModule.Identity) && targetModule.IsCoreLibrary)
    }

    private func HasStorageMarker(member MemberInfo) bool -> member
        .GetCustomAttributesData()
        .Any(
            (attribute CustomAttributeData) ->
            IsAttributeType(attribute, typeof(CompilerFeatureRequiredAttribute)) &&
                attribute.ConstructorArguments.Count == 1 &&
                attribute.ConstructorArguments[0].Value is string feature &&
                feature == StorageFeatureName
        )

    internal func HasFeatureMarker(member MemberInfo) bool -> HasNativeImage(member.Module.Assembly) &&
        member
            .GetCustomAttributesData()
            .Any(
                (attribute CustomAttributeData) ->
                IsAttributeType(attribute, typeof(CompilerFeatureRequiredAttribute)) &&
                    attribute.ConstructorArguments.Count == 1 &&
                    attribute.ConstructorArguments[0].Value is string feature &&
                    feature.StartsWith("GSharp.NativeProtocols.", StringComparison.Ordinal)
            )

    /// Handle-backed check for `[CompilerFeatureRequired("GSharp.NativeProtocols.*")]` on a
    /// (cref:MetadataTypeSymbol) (ADR-0209 PR 6b).
    internal func HasFeatureMarker(type MetadataTypeSymbol) bool {
        let reader = type.Module.Reader
        for attrHandle in reader.GetCustomAttributes(type.Handle) {
            let attr = reader.GetCustomAttribute(attrHandle)
            if attr.Value.IsNil {
                continue
            }
            if !FixedArrayAbi.TryMatchCustomAttributeType(
                reader,
                attr.Constructor,
                "System.Runtime.CompilerServices",
                "CompilerFeatureRequiredAttribute",
                out var sigHandle,
                out var typeHandle
            ) ||
                !HasStringFirstParam(reader, sigHandle) ||
                !IsCanonicalMetadataAttributeType(
                    type.Module,
                    typeHandle,
                    "System.Runtime.CompilerServices",
                    "CompilerFeatureRequiredAttribute",
                    compilerFeatureRequiredOwner
                ) {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attr.Value)
                if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
                    continue
                }
                let feature = blob.ReadSerializedString()
                if feature != nil && feature.StartsWith("GSharp.NativeProtocols.", StringComparison.Ordinal) {
                    return true
                }
            } catch (BadImageFormatException) {
                continue
            }
        }
        return false
    }

    internal func HasSupportedFeatureMarker(member MemberInfo) bool {
        if !HasNativeImage(member.Module.Assembly) {
            return false
        }
        let markers = member
            .GetCustomAttributesData()
            .Where(
                (attribute CustomAttributeData) ->
                IsAttributeType(attribute, typeof(CompilerFeatureRequiredAttribute)) &&
                    attribute.ConstructorArguments.Count == 1 &&
                    attribute.ConstructorArguments[0].Value is string feature &&
                    feature.StartsWith("GSharp.NativeProtocols.", StringComparison.Ordinal)
            )
            .ToArray()
        return markers.Length == 1 &&
            markers[0].ConstructorArguments[0].Value is string feature &&
            feature == FeatureName
    }

    private func ReadCore(assembly Assembly) NativeProtocolAssemblyContract {
        // Inspect assembly-level AssemblyMetadataAttribute entries directly before falling back
        // to full-image CompilerFeatureRequiredAttribute scanning (#5167).
        var entries List[(Key string, Value string?)]
        if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var metadata) {
            try {
                entries = metadata.Read[List[(Key string, Value string?)]](
                    (reader MetadataReader) -> ReadAssemblyMetadataEntriesFromReader(assembly, reader)
                )
            } catch (BadImageFormatException) {
                if !HasNativeImage(assembly) {
                    return NativeProtocolAssemblyContract(ImmutableArray[Type].Empty, nil)
                }
                rethrow
            }
        } else {
            if !HasNativeImage(assembly) {
                return NativeProtocolAssemblyContract(ImmutableArray[Type].Empty, nil)
            }
            entries = ReadAssemblyMetadataEntries(assembly)
        }
        let protocols = ImmutableArray.CreateBuilder[Type]()
        var found = false
        var featureCount = 0
        var manifest = default(JsonElement)
        for (key, value) in entries {
            if key == FeatureKey {
                featureCount++
                if featureCount > 1 || value is not string feature || feature != Schema {
                    return NativeProtocolAssemblyContract(
                        ImmutableArray[Type].Empty,
                        "unsupported or duplicate native protocol feature contract"
                    )
                }
                continue
            }
            if key != Key {
                continue
            }
            if found {
                return NativeProtocolAssemblyContract(ImmutableArray[Type].Empty, "duplicate native protocol manifests")
            }
            found = true
            if value is not string payload {
                return NativeProtocolAssemblyContract(ImmutableArray[Type].Empty, "malformed native protocol manifest")
            }
            try {
                using let document = JsonDocument.Parse(payload)
                let root = document.RootElement
                RequireFields(root, "schema", "declarations", "entries")
                if Require(root, "schema", JsonValueKind.String).GetString() != Schema {
                    throw InvalidDataException("unsupported native protocol schema")
                }
                let declarations = Require(root, "declarations", JsonValueKind.Array)
                Require(root, "entries", JsonValueKind.Array)
                let names = HashSet[string](StringComparer.Ordinal)
                for declaration in declarations.EnumerateArray() {
                    RequireFields(declaration, "type", "slots")
                    let name = Require(declaration, "type", JsonValueKind.String).GetString()
                    Require(declaration, "slots", JsonValueKind.Array)
                    if name == nil || !names.Add(name) {
                        throw InvalidDataException("malformed or duplicate protocol identity")
                    }
                    let type = assembly.GetType(name, throwOnError: false)
                    if type == nil || !type.IsInterface || type.IsGenericType {
                        throw InvalidDataException("stale or unsupported protocol identity")
                    }
                    protocols.Add(type)
                }
                manifest = root.Clone()
            } catch (error JsonException) {
                return NativeProtocolAssemblyContract(
                    ImmutableArray[Type].Empty,
                    "malformed native protocol JSON: " + error.Message
                )
            } catch (error InvalidDataException) {
                return NativeProtocolAssemblyContract(ImmutableArray[Type].Empty, error.Message)
            } catch (error ArgumentException) {
                return NativeProtocolAssemblyContract(
                    ImmutableArray[Type].Empty,
                    "malformed native protocol type identity: " + error.Message
                )
            } catch (error TypeLoadException) {
                return NativeProtocolAssemblyContract(
                    ImmutableArray[Type].Empty,
                    "stale native protocol type dependency: " + error.Message
                )
            } catch (error FileNotFoundException) {
                return NativeProtocolAssemblyContract(
                    ImmutableArray[Type].Empty,
                    "missing native protocol declaration dependency: " + error.Message
                )
            }
        }
        if found != (featureCount == 1) {
            return NativeProtocolAssemblyContract(
                ImmutableArray[Type].Empty,
                "missing native protocol manifest or required feature contract"
            )
        }
        return NativeProtocolAssemblyContract(protocols.ToImmutable(), nil, manifest)
    }

    private func ReadAssemblyMetadataEntries(assembly Assembly) List[(Key string, Value string?)] {
        if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out var metadata) {
            return metadata.Read[List[(Key string, Value string?)]](
                (reader MetadataReader) -> ReadAssemblyMetadataEntriesFromReader(assembly, reader)
            )
        }
        using let stream = ReferenceResolver.OpenAssemblyImage(assembly)
        if stream != nil {
            using let pe = PEReader(stream)
            return ReadAssemblyMetadataEntriesFromReader(assembly, pe.GetMetadataReader())
        }
        let entries = List[(Key string, Value string?)]()
        for attribute in assembly.GetCustomAttributesData() {
            if !IsAttributeType(attribute, typeof(AssemblyMetadataAttribute)) ||
                attribute.ConstructorArguments.Count != 2 ||
                attribute.ConstructorArguments[0].Value is not string key {
                continue
            }
            entries.Add((key, attribute.ConstructorArguments[1].Value as string))
        }
        return entries
    }

    private func ReadAssemblyMetadataEntriesFromReader(origin Assembly, reader MetadataReader) List[
        (Key string, Value string?)
    ] {
        let entries = List[(Key string, Value string?)]()
        var canonicalCtor = default(EntityHandle)
        var nonCanonicalCtor = default(EntityHandle)
        var checkedCtors Dictionary[EntityHandle, bool]? = nil
        for handle in reader.GetCustomAttributes(EntityHandle.AssemblyDefinition) {
            let attribute = reader.GetCustomAttribute(handle)
            if attribute.Value.IsNil {
                continue
            }
            let ctor = attribute.Constructor
            var isCanonical = false
            if ctor == canonicalCtor {
                isCanonical = true
            } else if ctor == nonCanonicalCtor {
                isCanonical = false
            } else if checkedCtors != nil && checkedCtors.TryGetValue(ctor, out var cached) {
                isCanonical = cached
            } else {
                isCanonical = FixedArrayAbi.TryMatchCustomAttributeType(
                    reader,
                    ctor,
                    "System.Reflection",
                    "AssemblyMetadataAttribute",
                    out var sigHandle,
                    out var typeHandle
                ) &&
                    HasCanonicalAssemblyMetadataCtor(reader, sigHandle) &&
                    IsCanonicalAttributeType(
                        origin,
                        reader,
                        typeHandle,
                        "System.Reflection",
                        "AssemblyMetadataAttribute",
                        assemblyMetadataOwner
                    )
                if isCanonical && canonicalCtor.IsNil {
                    canonicalCtor = ctor
                } else if !isCanonical && nonCanonicalCtor.IsNil {
                    nonCanonicalCtor = ctor
                } else {
                    checkedCtors ??= Dictionary[EntityHandle, bool]()
                    checkedCtors[ctor] = isCanonical
                }
            }
            if !isCanonical {
                continue
            }
            var blob = reader.GetBlobReader(attribute.Value)
            if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
                throw BadImageFormatException("invalid AssemblyMetadataAttribute prolog")
            }
            // Skip decoding key/value strings for unrelated AssemblyMetadataAttribute entries
            // (such as thousands of GSharp.TypeSemantics records) while still validating blob framing (#5167).
            let keyStartOffset = blob.Offset
            if blob.RemainingBytes <= 0 {
                throw BadImageFormatException("invalid AssemblyMetadataAttribute key")
            }
            let firstByte = blob.ReadByte()
            if firstByte == 0xFF {
                continue
            }
            blob.Offset = keyStartOffset
            let keyByteLen = blob.ReadCompressedInteger()
            if keyByteLen < 0 || keyByteLen > blob.RemainingBytes {
                throw BadImageFormatException("invalid AssemblyMetadataAttribute key length")
            }
            if keyByteLen != Key.Length && keyByteLen != FeatureKey.Length {
                blob.Offset = blob.Offset + keyByteLen
                FixedArrayAbi.SkipSerializedString(ref blob)
                if blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                    throw BadImageFormatException("invalid AssemblyMetadataAttribute trailing named arguments")
                }
                continue
            }
            blob.Offset = keyStartOffset
            let key = blob.ReadSerializedString()
            if key == nil {
                continue
            }
            let value = blob.ReadSerializedString()
            if blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                throw BadImageFormatException("invalid AssemblyMetadataAttribute trailing named arguments")
            }
            if key == Key || key == FeatureKey {
                entries.Add((key, value))
            }
        }
        return entries
    }

    private func HasNativeImage(assembly Assembly) bool -> nativeImages.GetValue(
        assembly,
        (image Assembly) -> {
            if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(image, out var metadata) {
                return StrongBox[bool](HasNativeMarkerInMetadata(image, metadata))
            }
            using let stream = ReferenceResolver.OpenAssemblyImage(image)
            if stream == nil {
                if ReferenceResolver.IsExternalMetadataLoadContextAssembly(image) {
                    return StrongBox[bool](false)
                }
                return StrongBox[bool](true)
            }
            using let pe = PEReader(stream)
            return StrongBox[bool](HasNativeMarkerInReader(image, pe.GetMetadataReader()))
        }
    )
        .Value

    private func HasNativeMarkerInMetadata(
        origin Assembly,
        metadata ReferenceResolver.AssemblyMetadataImage
    ) bool -> metadata.Read[bool]((reader MetadataReader) -> HasNativeMarkerInReader(origin, reader))

    private func HasNativeMarkerInReader(origin Assembly, reader MetadataReader) bool {
        // Check assembly-level AssemblyMetadataAttribute rows first without scanning the full CustomAttribute table.
        var canonicalAsmCtor = default(EntityHandle)
        var nonCanonicalAsmCtor = default(EntityHandle)
        var checkedAsmCtors Dictionary[EntityHandle, bool]? = nil
        for handle in reader.GetCustomAttributes(EntityHandle.AssemblyDefinition) {
            let attribute = reader.GetCustomAttribute(handle)
            if attribute.Value.IsNil {
                continue
            }
            let ctor = attribute.Constructor
            var isCanonical = false
            if ctor == canonicalAsmCtor {
                isCanonical = true
            } else if ctor == nonCanonicalAsmCtor {
                isCanonical = false
            } else if checkedAsmCtors != nil && checkedAsmCtors.TryGetValue(ctor, out var cached) {
                isCanonical = cached
            } else {
                isCanonical = FixedArrayAbi.TryMatchCustomAttributeType(
                    reader,
                    ctor,
                    "System.Reflection",
                    "AssemblyMetadataAttribute",
                    out var sigHandle,
                    out var typeHandle
                ) &&
                    HasCanonicalAssemblyMetadataCtor(reader, sigHandle) &&
                    IsCanonicalAttributeType(
                        origin,
                        reader,
                        typeHandle,
                        "System.Reflection",
                        "AssemblyMetadataAttribute",
                        assemblyMetadataOwner
                    )
                if isCanonical && canonicalAsmCtor.IsNil {
                    canonicalAsmCtor = ctor
                } else if !isCanonical && nonCanonicalAsmCtor.IsNil {
                    nonCanonicalAsmCtor = ctor
                } else {
                    checkedAsmCtors ??= Dictionary[EntityHandle, bool]()
                    checkedAsmCtors[ctor] = isCanonical
                }
            }
            if !isCanonical {
                continue
            }
            if HasNativeMarkerValue(reader, attribute.Value) {
                return true
            }
        }
        // Check whether CompilerFeatureRequiredAttribute even exists in this image before scanning CustomAttributes.
        var matchingFeatureTypes HashSet[EntityHandle]? = nil
        var matchingFeatureTypeDefs List[TypeDefinitionHandle]? = nil
        for trHandle in reader.TypeReferences {
            let tr = reader.GetTypeReference(trHandle)
            if reader.StringComparer.Equals(tr.Name, "CompilerFeatureRequiredAttribute") &&
                reader.StringComparer.Equals(tr.Namespace, "System.Runtime.CompilerServices") {
                matchingFeatureTypes ??= HashSet[EntityHandle]()
                matchingFeatureTypes.Add(trHandle)
            }
        }
        for tdHandle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(tdHandle)
            if reader.StringComparer.Equals(td.Name, "CompilerFeatureRequiredAttribute") &&
                reader.StringComparer.Equals(td.Namespace, "System.Runtime.CompilerServices") {
                matchingFeatureTypes ??= HashSet[EntityHandle]()
                matchingFeatureTypes.Add(tdHandle)
                matchingFeatureTypeDefs ??= List[TypeDefinitionHandle]()
                matchingFeatureTypeDefs.Add(tdHandle)
            }
        }
        if matchingFeatureTypes == nil {
            return false
        }
        // Resolve canonical CompilerFeatureRequiredAttribute constructors once instead of per CustomAttribute row.
        var singleCtor = default(EntityHandle)
        var extraCtors HashSet[EntityHandle]? = nil
        let RecordCtor = func(ctorHandle EntityHandle) {
            if singleCtor.IsNil {
                singleCtor = ctorHandle
            } else if ctorHandle != singleCtor {
                extraCtors ??= HashSet[EntityHandle]()
                extraCtors.Add(ctorHandle)
            }
        }
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            if !reader.StringComparer.Equals(mr.Name, ".ctor") {
                continue
            }
            var resolvedType = default(EntityHandle)
            if mr.Parent.Kind == HandleKind.TypeReference || mr.Parent.Kind == HandleKind.TypeDefinition {
                if !matchingFeatureTypes.Contains(mr.Parent) {
                    continue
                }
                resolvedType = mr.Parent
            } else if mr.Parent.Kind == HandleKind.TypeSpecification {
                if !FixedArrayAbi.TryMatchAttributeParent(
                    reader,
                    mr.Parent,
                    "System.Runtime.CompilerServices",
                    "CompilerFeatureRequiredAttribute",
                    out resolvedType
                ) {
                    continue
                }
            } else {
                continue
            }
            if HasStringFirstParam(reader, mr.Signature) &&
                IsCanonicalAttributeType(
                    origin,
                    reader,
                    resolvedType,
                    "System.Runtime.CompilerServices",
                    "CompilerFeatureRequiredAttribute",
                    compilerFeatureRequiredOwner
                ) {
                RecordCtor(mrHandle)
            }
        }
        if matchingFeatureTypeDefs != nil {
            for tdHandle in matchingFeatureTypeDefs {
                if !IsCanonicalAttributeType(
                    origin,
                    reader,
                    tdHandle,
                    "System.Runtime.CompilerServices",
                    "CompilerFeatureRequiredAttribute",
                    compilerFeatureRequiredOwner
                ) {
                    continue
                }
                for mdHandle in reader.GetTypeDefinition(tdHandle).GetMethods() {
                    let md = reader.GetMethodDefinition(mdHandle)
                    if HasStringFirstParam(reader, md.Signature) {
                        RecordCtor(mdHandle)
                    }
                }
            }
        }
        if singleCtor.IsNil {
            return false
        }
        for handle in reader.CustomAttributes {
            let attribute = reader.GetCustomAttribute(handle)
            let ctor = attribute.Constructor
            if ctor != singleCtor && (extraCtors == nil || !extraCtors.Contains(ctor)) {
                continue
            }
            if !attribute.Value.IsNil && HasNativeMarkerValue(reader, attribute.Value) {
                return true
            }
        }
        return false
    }

    private func HasNativeMarkerValue(reader MetadataReader, valueHandle BlobHandle) bool {
        var blob = reader.GetBlobReader(valueHandle)
        if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
            return false
        }
        try {
            let value = blob.ReadSerializedString()
            return value == Key ||
                value == FeatureKey ||
                value?.StartsWith("GSharp.NativeProtocols.", StringComparison.Ordinal) == true
        } catch (BadImageFormatException) {
            return false
        }
    }

    private func HasCanonicalAssemblyMetadataCtor(reader MetadataReader, sigHandle BlobHandle) bool {
        if sigHandle.IsNil {
            return false
        }
        var sig = reader.GetBlobReader(sigHandle)
        return sig.RemainingBytes == 5 &&
            sig.ReadByte() == 0x20 &&
            sig.ReadCompressedInteger() == 2 &&
            sig.ReadByte() == 0x01 &&
            sig.ReadByte() == 0x0E &&
            sig.ReadByte() == 0x0E &&
            sig.RemainingBytes == 0
    }

    private func IsCanonicalAttributeType(
        origin Assembly,
        reader MetadataReader,
        typeHandle EntityHandle,
        expectedNs string,
        expectedName string,
        expectedOwner AssemblyIdentity
    ) bool {
        if typeHandle.Kind == HandleKind.TypeDefinition {
            let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](typeHandle))
            if !td.GetDeclaringType().IsNil {
                return false
            }
            let originIdentity = IdentityOf(origin)
            return MatchesFrameworkOwner(originIdentity, expectedOwner) ||
                (IsCanonicalCoreFrameworkIdentity(originIdentity) && DefinesTopLevelType(reader, "System", "Object"))
        }
        if typeHandle.Kind != HandleKind.TypeReference {
            return false
        }
        let tr = reader.GetTypeReference(cast[TypeReferenceHandle](typeHandle))
        let resScope = tr.ResolutionScope
        if resScope.Kind == HandleKind.ModuleDefinition || resScope.IsNil {
            let originIdentity = IdentityOf(origin)
            return MatchesFrameworkOwner(originIdentity, expectedOwner) ||
                (IsCanonicalCoreFrameworkIdentity(originIdentity) && DefinesTopLevelType(reader, "System", "Object"))
        }
        if resScope.Kind != HandleKind.AssemblyReference {
            return false
        }
        var curOrigin = origin
        var curExpected = AssemblyIdentity.FromReference(
            reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resScope))
        )
        let visited = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for var hop = 0; hop < 32; hop++ {
            if !visited.Add(curExpected.ToString()) {
                return false
            }
            if !ReferenceResolver.TryCaptureReferencedAssemblyMetadata(
                curOrigin,
                curExpected.Name,
                out var nextMeta,
                out var nextOrigin
            ) {
                return false
            }
            let step = nextMeta.Read[(Done bool, Canonical bool, NextRef AssemblyIdentity?)](
                (targetReader MetadataReader) -> {
                    let actualIdentity = AssemblyIdentity.FromDefinition(targetReader)
                    if !IsCompatibleReferencedIdentity(actualIdentity, curExpected) {
                        return (true, false, default(AssemblyIdentity?))
                    }
                    if DefinesTopLevelType(targetReader, expectedNs, expectedName) {
                        let isCanonical = MatchesFrameworkOwner(actualIdentity, expectedOwner) ||
                            (
                                IsCanonicalCoreFrameworkIdentity(actualIdentity) &&
                                    DefinesTopLevelType(targetReader, "System", "Object")
                            )
                        return (true, isCanonical, default(AssemblyIdentity?))
                    }
                    for expHandle in targetReader.ExportedTypes {
                        let exported = targetReader.GetExportedType(expHandle)
                        if !exported.IsForwarder || exported.Implementation.Kind != HandleKind.AssemblyReference {
                            continue
                        }
                        if targetReader.StringComparer.Equals(exported.Name, expectedName) &&
                            targetReader.StringComparer.Equals(exported.Namespace, expectedNs) {
                            let targetRef = targetReader.GetAssemblyReference(
                                cast[AssemblyReferenceHandle](exported.Implementation)
                            )
                            return (false, false, AssemblyIdentity.FromReference(targetRef))
                        }
                    }
                    return (true, false, default(AssemblyIdentity?))
                }
            )
            if step.Done {
                return step.Canonical
            }
            if step.NextRef is not{} nextRef {
                return false
            }
            curExpected = nextRef
            if nextOrigin != nil {
                curOrigin = nextOrigin
            }
        }
        return false
    }

    private func DefinesTopLevelType(reader MetadataReader, expectedNs string, expectedName string) bool {
        for tdHandle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(tdHandle)
            if !td.GetDeclaringType().IsNil {
                continue
            }
            if reader.StringComparer.Equals(td.Name, expectedName) &&
                reader.StringComparer.Equals(td.Namespace, expectedNs) {
                return true
            }
        }
        return false
    }

    private func IsCanonicalCoreFrameworkIdentity(identity AssemblyIdentity) bool {
        if identity.CultureName.Length != 0 {
            return false
        }
        let token = identity.PublicKeyToken.AsSpan()
        if string.Equals(identity.Name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) {
            return token.SequenceEqual(coreLibToken.AsSpan())
        }
        if string.Equals(identity.Name, "System.Runtime", StringComparison.OrdinalIgnoreCase) {
            return token.SequenceEqual(systemRuntimeToken.AsSpan())
        }
        if string.Equals(identity.Name, "mscorlib", StringComparison.OrdinalIgnoreCase) {
            return token.SequenceEqual(mscorlibToken.AsSpan())
        }
        if string.Equals(identity.Name, "netstandard", StringComparison.OrdinalIgnoreCase) {
            return token.SequenceEqual(netstandardToken.AsSpan())
        }
        return false
    }

    private func IsCompatibleReferencedIdentity(actual AssemblyIdentity, expected AssemblyIdentity) bool ->
    string.Equals(actual.Name, expected.Name, StringComparison.OrdinalIgnoreCase) &&
        actual.Version >= expected.Version &&
        string.Equals(actual.CultureName, expected.CultureName, StringComparison.OrdinalIgnoreCase) &&
        actual.PublicKeyToken.AsSpan().SequenceEqual(expected.PublicKeyToken.AsSpan())

    private func MatchesFrameworkOwner(actual AssemblyIdentity, expected AssemblyIdentity) bool ->
    string.Equals(actual.Name, expected.Name, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(actual.CultureName, expected.CultureName, StringComparison.OrdinalIgnoreCase) &&
        actual.PublicKeyToken.AsSpan().SequenceEqual(expected.PublicKeyToken.AsSpan())

    private func HasStringFirstParam(reader MetadataReader, sigHandle BlobHandle) bool {
        if sigHandle.IsNil {
            return false
        }
        var sig = reader.GetBlobReader(sigHandle)
        if sig.RemainingBytes < 4 || sig.ReadByte() != 0x20 {
            return false
        }
        let paramCount = sig.ReadCompressedInteger()
        if paramCount < 1 || sig.RemainingBytes < 2 {
            return false
        }
        return sig.ReadByte() == 0x01 && sig.ReadByte() == 0x0E
    }

    private func IsAttributeType(attribute CustomAttributeData, expected Type) bool {
        if !ClrTypeUtilities.AreSame(attribute.AttributeType, expected) {
            return false
        }
        let actualAssembly = attribute.AttributeType.Assembly
        if actualAssembly.FullName == expected.Assembly.FullName {
            return true
        }
        return IsCanonicalCoreFrameworkIdentity(IdentityOf(actualAssembly)) &&
            actualAssembly.GetType("System.Object", throwOnError: false) != nil
    }
}
