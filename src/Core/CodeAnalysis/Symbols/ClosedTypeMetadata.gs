// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices

/// Reads `IsClosedTypeAttribute` metadata from reflection and handle-backed CLR metadata (#6361, ADR-0209).
internal shared class ClosedTypeMetadata {
    internal const AttributeNamespace string = "System.Runtime.CompilerServices"
    internal const AttributeName string = "IsClosedTypeAttribute"
    internal const AttributeFullName string = "System.Runtime.CompilerServices.IsClosedTypeAttribute"
    internal const DerivedTypesPropertyName string = "DerivedTypes"
    internal const ClosedClassesFeatureName string = "ClosedClasses"

    private class CachedClosedInfo(isClosed bool, isComplete bool, derivedTypes ImmutableArray[Type]) {
        internal prop IsClosed bool -> isClosed
        internal prop IsComplete bool -> isComplete
        internal prop DerivedTypes ImmutableArray[Type] -> derivedTypes
    }

    private class CachedMetadataClosedInfo(
        isClosed bool,
        isComplete bool,
        derivedTypes ImmutableArray[MetadataTypeSymbol]
    ) {
        internal prop IsClosed bool -> isClosed
        internal prop IsComplete bool -> isComplete
        internal prop DerivedTypes ImmutableArray[MetadataTypeSymbol] -> derivedTypes
    }

    // Weak caches avoid pinning MetadataLoadContext assemblies across compilations (#2269).
    private let reflectionCache ConditionalWeakTable[Type, CachedClosedInfo] = ConditionalWeakTable[
        Type,
        CachedClosedInfo
    ]()
    private let metadataCache ConditionalWeakTable[MetadataTypeSymbol, CachedMetadataClosedInfo] = ConditionalWeakTable[
        MetadataTypeSymbol,
        CachedMetadataClosedInfo
    ]()

    /// Reports whether the reflection type definition carries `IsClosedTypeAttribute`.
    internal func IsClosedType(type Type?) bool {
        if TryResolveClosedDefinition(type) is not{} definition {
            return false
        }
        return reflectionCache.GetValue(definition, ReadReflectionClosedInfo).IsClosed
    }

    /// Reads direct same-assembly derived type definitions for a closed reflection type in deterministic order.
    internal func TryGetDirectDerivedTypes(type Type?, out derivedTypes ImmutableArray[Type]) bool ->
    TryGetDirectDerivedTypes(type, out derivedTypes, out _)

    /// Reads direct same-assembly derived type definitions and whether subtype discovery was complete (#6361).
    internal func TryGetDirectDerivedTypes(
        type Type?,
        out derivedTypes ImmutableArray[Type],
        out isComplete bool
    ) bool {
        derivedTypes = ImmutableArray[Type].Empty
        isComplete = false
        if TryResolveClosedDefinition(type) is not{} definition {
            return false
        }
        let info = reflectionCache.GetValue(definition, ReadReflectionClosedInfo)
        if !info.IsClosed {
            return false
        }
        derivedTypes = info.DerivedTypes
        isComplete = info.IsComplete
        return true
    }

    /// Reports whether the handle-backed type definition carries `IsClosedTypeAttribute` (ADR-0209).
    internal func IsClosedType(type MetadataTypeSymbol?) bool {
        if type == nil || type.IsInterface || type.Kinds.IsValueType {
            return false
        }
        return metadataCache.GetValue(type, ReadMetadataClosedInfo).IsClosed
    }

    /// Reads direct same-module derived type definitions for a closed handle-backed type in deterministic order (ADR-0209).
    internal func TryGetDirectDerivedTypes(
        type MetadataTypeSymbol?,
        out derivedTypes ImmutableArray[MetadataTypeSymbol]
    ) bool -> TryGetDirectDerivedTypes(type, out derivedTypes, out _)

    /// Reads direct same-module derived type definitions and whether subtype discovery was complete (ADR-0209, #6361).
    internal func TryGetDirectDerivedTypes(
        type MetadataTypeSymbol?,
        out derivedTypes ImmutableArray[MetadataTypeSymbol],
        out isComplete bool
    ) bool {
        derivedTypes = ImmutableArray[MetadataTypeSymbol].Empty
        isComplete = false
        if type == nil || type.IsInterface || type.Kinds.IsValueType {
            return false
        }
        let info = metadataCache.GetValue(type, ReadMetadataClosedInfo)
        if !info.IsClosed {
            return false
        }
        derivedTypes = info.DerivedTypes
        isComplete = info.IsComplete
        return true
    }

    /// Decodes an `IsClosedTypeAttribute` custom attribute blob and extracts `DerivedTypes` type names when present.
    internal func TryDecodeDerivedTypesBlob(
        blob []uint8,
        out hasDerivedTypesProperty bool,
        out derivedTypeNames ImmutableArray[string]
    ) bool {
        hasDerivedTypesProperty = false
        derivedTypeNames = ImmutableArray[string].Empty
        if blob.Length < 4 || blob[0] != 1 || blob[1] != 0 {
            return false
        }
        try {
            var pos = 2
            let namedCount = int32(blob[pos]) | (int32(blob[pos + 1]) << 8)
            pos += 2
            for var i = 0; i < namedCount; i++ {
                if pos + 2 > blob.Length {
                    break
                }
                let kind = blob[pos]
                pos++
                let elemType = blob[pos]
                pos++
                var arrayElemType uint8 = 0
                if elemType == 0x1D {
                    if pos >= blob.Length {
                        break
                    }
                    arrayElemType = blob[pos]
                    pos++
                }
                if !TryReadSerString(blob, &pos, out var argName) {
                    break
                }
                if kind == 0x54 && elemType == 0x1D && arrayElemType == 0x50 && argName == DerivedTypesPropertyName {
                    hasDerivedTypesProperty = true
                    if pos + 4 > blob.Length {
                        return false
                    }
                    let length = int32(blob[pos]) |
                        (int32(blob[pos + 1]) << 8) |
                        (int32(blob[pos + 2]) << 16) |
                        (int32(blob[pos + 3]) << 24)
                    pos += 4
                    if length <= 0 {
                        derivedTypeNames = ImmutableArray[string].Empty
                        return true
                    }
                    let builder = ImmutableArray.CreateBuilder[string](length)
                    for var j = 0; j < length; j++ {
                        if !TryReadSerString(blob, &pos, out var typeName) {
                            return false
                        }
                        if !string.IsNullOrEmpty(typeName) {
                            builder.Add(typeName)
                        }
                    }
                    derivedTypeNames = builder.ToImmutable()
                    return true
                }
                // Stop scanning unknown named arguments cleanly.
                break
            }
            return true
        } catch {
            return false
        }
    }

    private func TryResolveClosedDefinition(type Type?) Type? {
        if type == nil || type.HasElementType || type.IsGenericParameter || type.IsInterface {
            return nil
        }
        if ClrTypeUtilities.IsTypeBuilderInstantiation(type) || ClrTypeUtilities.IsUnfinishedEmitType(type) {
            return nil
        }
        let definition = if type.IsGenericType && !type.IsGenericTypeDefinition {
            type.GetGenericTypeDefinition()
        } else {
            type
        }
        try {
            if definition.IsValueTypeSafe() {
                return nil
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Continue type classification without the reflection value-type flag. */
        }
        return definition
    }

    private func ReadReflectionClosedInfo(definition Type) CachedClosedInfo {
        var foundAttribute CustomAttributeData? = nil
        try {
            for attribute in definition.GetCustomAttributesData() {
                if attribute.AttributeType?.FullName == AttributeFullName {
                    foundAttribute = attribute
                    break
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            return CachedClosedInfo(false, false, ImmutableArray[Type].Empty)
        }
        if foundAttribute == nil {
            return CachedClosedInfo(false, true, ImmutableArray[Type].Empty)
        }
        var hasDerivedTypesArg = false
        var isComplete = true
        let collected = List[Type]()
        let seen = HashSet[string](StringComparer.Ordinal)
        try {
            for named in foundAttribute.NamedArguments {
                if named.MemberName != DerivedTypesPropertyName {
                    continue
                }
                hasDerivedTypesArg = true
                if named.TypedValue.Value is IReadOnlyCollection[CustomAttributeTypedArgument]elements {
                    for element in elements {
                        if element.Value is Type candidate {
                            if !TryAddDirectDerivedReflectionType(definition, candidate, seen, collected) {
                                isComplete = false
                            }
                        } else {
                            isComplete = false
                        }
                    }
                } else {
                    isComplete = false
                }
                break
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            isComplete = false
        }
        if !hasDerivedTypesArg {
            let candidates = GetAssemblyTypesSafe(definition.Assembly, out var scanComplete)
            if !scanComplete {
                isComplete = false
            }
            for candidate in candidates {
                if !TryAddDirectDerivedReflectionType(definition, candidate, seen, collected) {
                    isComplete = false
                }
            }
        }
        collected.Sort(
            (left Type, right Type) -> string.CompareOrdinal(left.FullName ?? left.Name, right.FullName ?? right.Name)
        )
        return CachedClosedInfo(true, isComplete, collected.ToImmutableArray())
    }

    private func TryAddDirectDerivedReflectionType(
        baseDefinition Type,
        candidate Type,
        seen HashSet[string],
        collected List[Type]
    ) bool {
        try {
            if candidate.IsInterface || candidate.IsGenericParameter || candidate.HasElementType {
                return true
            }
            let derivedDef = if candidate.IsGenericType && !candidate.IsGenericTypeDefinition {
                candidate.GetGenericTypeDefinition()
            } else {
                candidate
            }
            if !object.ReferenceEquals(derivedDef.Assembly, baseDefinition.Assembly) ||
                !object.ReferenceEquals(derivedDef.Module, baseDefinition.Module) {
                return true
            }
            if derivedDef.BaseType is not{} directBase {
                return true
            }
            let directBaseDef = if directBase.IsGenericType && !directBase.IsGenericTypeDefinition {
                directBase.GetGenericTypeDefinition()
            } else {
                directBase
            }
            if !ClrTypeUtilities.AreSame(directBaseDef, baseDefinition) {
                return true
            }
            let key = derivedDef.FullName ?? derivedDef.Name
            if seen.Add(key) {
                collected.Add(derivedDef)
            }
            return true
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
    }

    private func GetAssemblyTypesSafe(assembly Assembly, out isComplete bool) []Type {
        isComplete = true
        try {
            return assembly.GetTypes()
        } catch (ex ReflectionTypeLoadException) {
            isComplete = false
            let valid = List[Type]()
            for t in ex.Types {
                if t != nil {
                    valid.Add(t)
                }
            }
            return valid.ToArray()
        } catch (exception Exception) when IsMetadataException(exception) {
            isComplete = false
            return Type.EmptyTypes
        }
    }

    private func ReadMetadataClosedInfo(type MetadataTypeSymbol) CachedMetadataClosedInfo {
        let reader = type.Module.Reader
        var foundAttribute CustomAttribute? = nil
        for attributeHandle in reader.GetCustomAttributes(type.Handle) {
            let attribute = reader.GetCustomAttribute(attributeHandle)
            if IsClosedTypeAttribute(reader, attribute) {
                foundAttribute = attribute
                break
            }
        }
        if foundAttribute is not{} closedAttr {
            return CachedMetadataClosedInfo(false, true, ImmutableArray[MetadataTypeSymbol].Empty)
        }
        let collected = List[MetadataTypeSymbol]()
        let seen = HashSet[string](StringComparer.Ordinal)
        var hasDerivedTypesProperty = false
        var derivedNames = ImmutableArray[string].Empty
        let decoded = TryDecodeDerivedTypesBlob(
            reader.GetBlobBytes(closedAttr.Value),
            out hasDerivedTypesProperty,
            out derivedNames
        )
        var isComplete = decoded
        if decoded && hasDerivedTypesProperty {
            for rawName in derivedNames {
                let normalized = StripAssemblyQualification(rawName)
                if type.Module.TryGetDefinition(normalized, out var candidateHandle) {
                    let candidate = type.Module.GetTypeSymbol(candidateHandle)
                    if !TryAddDirectDerivedMetadataType(type, candidate, seen, collected) {
                        isComplete = false
                    }
                } else {
                    isComplete = false
                }
            }
        } else {
            for fullName in type.Module.DefinedNames {
                if type.Module.TryGetDefinition(fullName, out var candidateHandle) {
                    let candidate = type.Module.GetTypeSymbol(candidateHandle)
                    if !TryAddDirectDerivedMetadataType(type, candidate, seen, collected) {
                        isComplete = false
                    }
                }
            }
        }
        collected.Sort(
            (left MetadataTypeSymbol, right MetadataTypeSymbol) -> string.CompareOrdinal(left.FullName, right.FullName)
        )
        return CachedMetadataClosedInfo(true, isComplete, collected.ToImmutableArray())
    }

    private func TryAddDirectDerivedMetadataType(
        baseSymbol MetadataTypeSymbol,
        candidate MetadataTypeSymbol,
        seen HashSet[string],
        collected List[MetadataTypeSymbol]
    ) bool {
        if candidate.IsInterface {
            return true
        }
        if candidate.BaseDefinition is not{} resolvedBase {
            return true
        }
        if !resolvedBase.IsResolved {
            return false
        }
        if !object.ReferenceEquals(resolvedBase.Module, baseSymbol.Module) || resolvedBase.Handle != baseSymbol.Handle {
            return true
        }
        if MetadataTypeKeys.ContainsMissing(candidate.BaseType) {
            return false
        }
        if seen.Add(candidate.FullName) {
            collected.Add(candidate)
        }
        return true
    }

    private func IsClosedTypeAttribute(reader MetadataReader, attribute CustomAttribute) bool {
        if attribute.Constructor.Kind == HandleKind.MemberReference {
            let ctor = reader.GetMemberReference(cast[MemberReferenceHandle](attribute.Constructor))
            if ctor.Parent.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(cast[TypeReferenceHandle](ctor.Parent))
                return reader.GetString(tr.Namespace) == AttributeNamespace &&
                    reader.GetString(tr.Name) == AttributeName
            }
            if ctor.Parent.Kind == HandleKind.TypeDefinition {
                let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](ctor.Parent))
                return reader.GetString(td.Namespace) == AttributeNamespace &&
                    reader.GetString(td.Name) == AttributeName
            }
            return false
        }
        if attribute.Constructor.Kind == HandleKind.MethodDefinition {
            let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attribute.Constructor))
            let td = reader.GetTypeDefinition(md.GetDeclaringType())
            return reader.GetString(td.Namespace) == AttributeNamespace && reader.GetString(td.Name) == AttributeName
        }
        return false
    }

    private func StripAssemblyQualification(typeName string) string {
        let comma = typeName.IndexOf(',')
        return if comma >= 0 { typeName.Substring(0, comma).Trim() } else { typeName.Trim() }
    }

    private func TryReadSerString(blob []uint8, ref pos int32, out value string?) bool {
        value = nil
        if pos >= blob.Length {
            return false
        }
        if blob[pos] == 0xFF {
            pos++
            return true
        }
        if !TryReadCompressedUInt32(blob, &pos, out var byteLength) {
            return false
        }
        if pos + int32(byteLength) > blob.Length {
            return false
        }
        value = System.Text.Encoding.UTF8.GetString(blob, pos, int32(byteLength))
        pos += int32(byteLength)
        return true
    }

    private func TryReadCompressedUInt32(blob []uint8, ref pos int32, out value uint32) bool {
        value = 0
        if pos >= blob.Length {
            return false
        }
        let first = blob[pos]
        if (first & 0x80) == 0 {
            value = uint32(first)
            pos++
            return true
        }
        if (first & 0xC0) == 0x80 {
            if pos + 2 > blob.Length {
                return false
            }
            value = (uint32(first & 0x3F) << 8) | uint32(blob[pos + 1])
            pos += 2
            return true
        }
        if (first & 0xE0) == 0xC0 {
            if pos + 4 > blob.Length {
                return false
            }
            value = (uint32(first & 0x1F) << 24) |
                (uint32(blob[pos + 1]) << 16) |
                (uint32(blob[pos + 2]) << 8) |
                uint32(blob[pos + 3])
            pos += 4
            return true
        }
        return false
    }

    private func IsMetadataException(exception Exception) bool -> exception is FileNotFoundException ||
        exception is FileLoadException ||
        exception is BadImageFormatException ||
        exception is TypeLoadException ||
        exception is NotSupportedException ||
        exception is InvalidOperationException
}
