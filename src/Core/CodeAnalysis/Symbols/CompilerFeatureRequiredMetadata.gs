// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices

/// Names an imported symbol and the unsupported compiler feature it requires (#6331).
internal data struct UnsupportedCompilerFeature(SymbolName string, FeatureName string) : IEquatable[
    UnsupportedCompilerFeature
] { }

/// Reads `CompilerFeatureRequiredAttribute` from reflection and handle-backed CLR metadata (#6331, ADR-0209).
internal shared class CompilerFeatureRequiredMetadata {
    internal const AttributeNamespace string = "System.Runtime.CompilerServices"
    internal const AttributeName string = "CompilerFeatureRequiredAttribute"
    internal const AttributeFullName string = "System.Runtime.CompilerServices.CompilerFeatureRequiredAttribute"
    internal const RefStructsFeatureName string = "RefStructs"

    private class CachedString(value string?) {
        internal prop Value string? -> value
    }

    private class CachedResult(hasUnsupported bool, result UnsupportedCompilerFeature) {
        internal prop HasUnsupported bool -> hasUnsupported
        internal prop Result UnsupportedCompilerFeature -> result
    }

    // Weak caches avoid pinning MetadataLoadContext assemblies across compilations (#2269).
    private let directMemberCache ConditionalWeakTable[MemberInfo, CachedString] = ConditionalWeakTable[
        MemberInfo,
        CachedString
    ]()
    private let typeDefinitionCache ConditionalWeakTable[Type, CachedResult] = ConditionalWeakTable[
        Type,
        CachedResult
    ]()
    private let fullTypeCache ConditionalWeakTable[Type, CachedResult] = ConditionalWeakTable[Type, CachedResult]()

    /// Reports whether gsc implements and enforces the named compiler feature.
    internal func IsSupportedFeature(featureName string) bool -> featureName == RefStructsFeatureName ||
        featureName == NativeProtocolMetadata.FeatureName ||
        featureName == NativeProtocolMetadata.StorageFeatureName

    /// Reads the first unsupported non-optional required feature declared directly on a reflection member.
    internal func TryGetDirectUnsupportedFeature(member MemberInfo?, out featureName string) bool {
        featureName = string.Empty
        if member == nil {
            return false
        }
        let metadataMember = ResolveMetadataDefinition(member)
        if metadataMember == nil || IsUnfinishedOrGenericParameter(metadataMember) {
            return false
        }
        let cached = directMemberCache.GetValue(metadataMember, ReadDirectMemberFeature)
        if cached.Value is {} found {
            featureName = found
            return true
        }
        return false
    }

    /// Checks a type definition, its enclosing types, its base chain, and its interfaces.
    /// Generic type arguments are excluded because callers validate them at their own locations.
    internal func TryGetUnsupportedTypeDefinitionFeature(type Type?, out unsupported UnsupportedCompilerFeature) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if type == nil {
            return false
        }
        var current = type
        while current.HasElementType {
            if current.GetElementType() is not{} element {
                return false
            }
            current = element
        }
        if current.IsGenericParameter ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(current) ||
            ClrTypeUtilities.IsUnfinishedEmitType(current) {
            return false
        }
        let definition = if current.IsGenericType && !current.IsGenericTypeDefinition {
            current.GetGenericTypeDefinition()
        } else {
            current
        }
        let cached = typeDefinitionCache.GetValue(definition, ComputeTypeDefinitionFeature)
        if cached.HasUnsupported {
            unsupported = cached.Result
            return true
        }
        return false
    }

    /// Checks a reflection type recursively, including element types and generic type arguments.
    internal func TryGetUnsupportedTypeFeature(type Type?, out unsupported UnsupportedCompilerFeature) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if type == nil ||
            type.IsGenericParameter ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) ||
            ClrTypeUtilities.IsUnfinishedEmitType(type) {
            return false
        }
        let cached = fullTypeCache.GetValue(type, ComputeFullTypeFeature)
        if cached.HasUnsupported {
            unsupported = cached.Result
            return true
        }
        return false
    }

    /// Checks a type symbol recursively for unsupported imported required features.
    internal func TryGetUnsupportedTypeSymbolFeature(
        type TypeSymbol?,
        out unsupported UnsupportedCompilerFeature,
        includeTypeArguments bool = true
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if type == nil {
            return false
        }
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        return TryGetUnsupportedTypeSymbolFeatureCore(type, includeTypeArguments, visited, out unsupported)
    }

    /// Checks an imported constructor, its declaring type, and its parameter types.
    internal func TryGetUnsupportedConstructorFeature(
        constructor ConstructorInfo?,
        out unsupported UnsupportedCompilerFeature,
        checkDeclaringType bool = true,
        requiredMembersValidated bool = false
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if constructor == nil {
            return false
        }
        let direct = if requiredMembersValidated {
            ReadDirectMemberFeatureCore(
                ResolveMetadataDefinition(constructor) ?? constructor,
                ignoreRequiredMembers: true
            ).Value
        } else if TryGetDirectUnsupportedFeature(constructor, out var feature) {
            feature
        } else {
            default(string?)
        }
        if direct is {} feature {
            unsupported = UnsupportedCompilerFeature(FormatConstructorName(constructor), feature)
            return true
        }
        if checkDeclaringType && TryGetUnsupportedTypeFeature(constructor.DeclaringType, out unsupported) {
            return true
        }
        return TryCheckMethodParameters(constructor, out unsupported)
    }

    /// Checks an imported method, its generic arguments, its declaring type, and its signature types.
    internal func TryGetUnsupportedMethodFeature(
        method MethodInfo?,
        out unsupported UnsupportedCompilerFeature,
        checkDeclaringType bool = true
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if method == nil {
            return false
        }
        if TryGetDirectUnsupportedFeature(method, out var feature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(method), feature)
            return true
        }
        if method.IsGenericMethod && !method.IsGenericMethodDefinition {
            for arg in method.GetGenericArguments() {
                if TryGetUnsupportedTypeFeature(arg, out unsupported) {
                    return true
                }
            }
        }
        if checkDeclaringType && TryGetUnsupportedTypeFeature(method.DeclaringType, out unsupported) {
            return true
        }
        try {
            if TryGetUnsupportedTypeFeature(method.ReturnType, out unsupported) {
                return true
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* An unresolved return type cannot establish a required compiler feature. */
        }
        return TryCheckMethodParameters(method, out unsupported)
    }

    /// Checks an imported field, its declaring type, and its field type.
    internal func TryGetUnsupportedFieldFeature(
        field FieldInfo?,
        out unsupported UnsupportedCompilerFeature,
        checkDeclaringType bool = true
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if field == nil {
            return false
        }
        if TryGetDirectUnsupportedFeature(field, out var feature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(field), feature)
            return true
        }
        if checkDeclaringType && TryGetUnsupportedTypeFeature(field.DeclaringType, out unsupported) {
            return true
        }
        try {
            if TryGetUnsupportedTypeFeature(field.FieldType, out unsupported) {
                return true
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* An unresolved field type cannot establish a required compiler feature. */
        }
        return false
    }

    /// Checks an imported property or indexer and its requested accessors.
    internal func TryGetUnsupportedPropertyFeature(
        property PropertyInfo?,
        checkGetter bool,
        checkSetter bool,
        out unsupported UnsupportedCompilerFeature,
        checkDeclaringType bool = true
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if property == nil {
            return false
        }
        if TryGetDirectUnsupportedFeature(property, out var feature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(property), feature)
            return true
        }
        if checkGetter &&
            property.GetGetMethod(nonPublic: true) is {} getter &&
            TryGetDirectUnsupportedFeature(getter, out var getterFeature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(getter), getterFeature)
            return true
        }
        if checkSetter &&
            property.GetSetMethod(nonPublic: true) is {} setter &&
            TryGetDirectUnsupportedFeature(setter, out var setterFeature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(setter), setterFeature)
            return true
        }
        if checkDeclaringType && TryGetUnsupportedTypeFeature(property.DeclaringType, out unsupported) {
            return true
        }
        try {
            if TryGetUnsupportedTypeFeature(property.PropertyType, out unsupported) {
                return true
            }
            for param in property.GetIndexParameters() {
                if TryGetUnsupportedTypeFeature(param.ParameterType, out unsupported) {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Unresolved property signature types cannot establish a required feature. */
        }
        return false
    }

    /// Checks an imported event and its requested add or remove accessors.
    internal func TryGetUnsupportedEventFeature(
        eventInfo EventInfo?,
        checkAdd bool,
        checkRemove bool,
        out unsupported UnsupportedCompilerFeature,
        checkDeclaringType bool = true
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if eventInfo == nil {
            return false
        }
        if TryGetDirectUnsupportedFeature(eventInfo, out var feature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(eventInfo), feature)
            return true
        }
        if checkAdd &&
            eventInfo.GetAddMethod(nonPublic: true) is {} adder &&
            TryGetDirectUnsupportedFeature(adder, out var addFeature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(adder), addFeature)
            return true
        }
        if checkRemove &&
            eventInfo.GetRemoveMethod(nonPublic: true) is {} remover &&
            TryGetDirectUnsupportedFeature(remover, out var removeFeature) {
            unsupported = UnsupportedCompilerFeature(FormatMemberName(remover), removeFeature)
            return true
        }
        if checkDeclaringType && TryGetUnsupportedTypeFeature(eventInfo.DeclaringType, out unsupported) {
            return true
        }
        try {
            if TryGetUnsupportedTypeFeature(eventInfo.EventHandlerType, out unsupported) {
                return true
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* An unresolved handler type cannot establish a required compiler feature. */
        }
        return false
    }

    /// Reads the first unsupported non-optional required feature directly from a handle-backed entity (ADR-0209).
    internal func TryGetDirectUnsupportedFeature(
        module MetadataModule,
        entity EntityHandle,
        out featureName string
    ) bool {
        featureName = string.Empty
        if entity.IsNil {
            return false
        }
        let reader = module.Reader
        for attributeHandle in reader.GetCustomAttributes(entity) {
            let attribute = reader.GetCustomAttribute(attributeHandle)
            if !IsCompilerFeatureRequiredAttribute(reader, attribute) {
                continue
            }
            if TryDecodeBlob(reader.GetBlobBytes(attribute.Value), out var decodedFeature, out var isOptional) &&
                !isOptional &&
                !IsSupportedFeature(decodedFeature) {
                featureName = decodedFeature
                return true
            }
        }
        return false
    }

    /// Checks a handle-backed type definition, its enclosing types, its base chain, and its interfaces (ADR-0209).
    internal func TryGetUnsupportedMetadataTypeFeature(
        type MetadataTypeSymbol,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        return TryGetUnsupportedTypeSymbolFeatureCore(type, true, visited, out unsupported)
    }

    /// Checks a handle-backed method symbol, its declaring type, and its decoded signature types (ADR-0209).
    internal func TryGetUnsupportedMetadataMethodFeature(
        method MetadataMethodSymbol,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        if TryGetDirectUnsupportedFeature(method.Owner.Module, method.Handle, out var feature) {
            unsupported = UnsupportedCompilerFeature("${method.Owner.FullName}.${method.Name}", feature)
            return true
        }
        if TryGetUnsupportedMetadataTypeFeature(method.Owner, out unsupported) {
            return true
        }
        let signature = method.Signature
        if TryGetUnsupportedTypeSymbolFeature(signature.ReturnType, out unsupported) {
            return true
        }
        for parameter in signature.Parameters {
            if TryGetUnsupportedTypeSymbolFeature(parameter.Type, out unsupported) {
                return true
            }
        }
        return false
    }

    /// Checks a handle-backed field symbol, its declaring type, and its decoded field type (ADR-0209).
    internal func TryGetUnsupportedMetadataFieldFeature(
        field MetadataFieldSymbol,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        if TryGetDirectUnsupportedFeature(field.Owner.Module, field.Handle, out var feature) {
            unsupported = UnsupportedCompilerFeature("${field.Owner.FullName}.${field.Name}", feature)
            return true
        }
        if TryGetUnsupportedMetadataTypeFeature(field.Owner, out unsupported) {
            return true
        }
        return TryGetUnsupportedTypeSymbolFeature(field.FieldType, out unsupported)
    }

    /// Checks a handle-backed property symbol, its requested accessors, and its decoded signature types (ADR-0209).
    internal func TryGetUnsupportedMetadataPropertyFeature(
        property MetadataPropertySymbol,
        checkGetter bool,
        checkSetter bool,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        let module = property.Owner.Module
        if TryGetDirectUnsupportedFeature(module, property.Handle, out var feature) {
            unsupported = UnsupportedCompilerFeature("${property.Owner.FullName}.${property.Name}", feature)
            return true
        }
        if checkGetter &&
            !property.Getter.IsNil &&
            TryGetDirectUnsupportedFeature(module, property.Getter, out var getterFeature) {
            let name = module.Reader.GetString(module.Reader.GetMethodDefinition(property.Getter).Name)
            unsupported = UnsupportedCompilerFeature("${property.Owner.FullName}.$name", getterFeature)
            return true
        }
        if checkSetter &&
            !property.Setter.IsNil &&
            TryGetDirectUnsupportedFeature(module, property.Setter, out var setterFeature) {
            let name = module.Reader.GetString(module.Reader.GetMethodDefinition(property.Setter).Name)
            unsupported = UnsupportedCompilerFeature("${property.Owner.FullName}.$name", setterFeature)
            return true
        }
        if TryGetUnsupportedMetadataTypeFeature(property.Owner, out unsupported) {
            return true
        }
        let signature = property.Signature
        if TryGetUnsupportedTypeSymbolFeature(signature.ReturnType, out unsupported) {
            return true
        }
        for parameter in signature.Parameters {
            if TryGetUnsupportedTypeSymbolFeature(parameter.Type, out unsupported) {
                return true
            }
        }
        return false
    }

    /// Checks a handle-backed event symbol, its requested accessors, and its decoded handler type (ADR-0209).
    internal func TryGetUnsupportedMetadataEventFeature(
        eventSymbol MetadataEventSymbol,
        checkAdd bool,
        checkRemove bool,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        let module = eventSymbol.Owner.Module
        if TryGetDirectUnsupportedFeature(module, eventSymbol.Handle, out var feature) {
            unsupported = UnsupportedCompilerFeature("${eventSymbol.Owner.FullName}.${eventSymbol.Name}", feature)
            return true
        }
        if checkAdd &&
            !eventSymbol.Adder.IsNil &&
            TryGetDirectUnsupportedFeature(module, eventSymbol.Adder, out var addFeature) {
            let name = module.Reader.GetString(module.Reader.GetMethodDefinition(eventSymbol.Adder).Name)
            unsupported = UnsupportedCompilerFeature("${eventSymbol.Owner.FullName}.$name", addFeature)
            return true
        }
        if checkRemove &&
            !eventSymbol.Remover.IsNil &&
            TryGetDirectUnsupportedFeature(module, eventSymbol.Remover, out var removeFeature) {
            let name = module.Reader.GetString(module.Reader.GetMethodDefinition(eventSymbol.Remover).Name)
            unsupported = UnsupportedCompilerFeature("${eventSymbol.Owner.FullName}.$name", removeFeature)
            return true
        }
        if TryGetUnsupportedMetadataTypeFeature(eventSymbol.Owner, out unsupported) {
            return true
        }
        return TryGetUnsupportedTypeSymbolFeature(eventSymbol.HandlerType, out unsupported)
    }

    private func TryGetUnsupportedTypeSymbolFeatureCore(
        type TypeSymbol,
        includeTypeArguments bool,
        visited HashSet[TypeSymbol],
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if !visited.Add(type) {
            return false
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TryGetUnsupportedTypeSymbolFeatureCore(annotatedBase, includeTypeArguments, visited, out unsupported)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return TryGetUnsupportedTypeSymbolFeatureCore(
                nullableUnderlying,
                includeTypeArguments,
                visited,
                out unsupported
            )
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TryGetUnsupportedTypeSymbolFeatureCore(
                platformUnderlying,
                includeTypeArguments,
                visited,
                out unsupported
            )
        }
        switch type {
            case byRef is ByRefTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    byRef.PointeeType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case pointer is PointerTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    pointer.PointeeType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case arr is ArrayTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    arr.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case slice is SliceTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    slice.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case rect is RectangularArrayTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    rect.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case seq is SequenceTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    seq.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case aseq is AsyncSequenceTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    aseq.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case ch is ChannelTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    ch.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case mapType is MapTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    mapType.KeyType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                ) ||
                    TryGetUnsupportedTypeSymbolFeatureCore(
                        mapType.ValueType,
                        includeTypeArguments,
                        visited,
                        out unsupported
                    )
            }
            case tuple is TupleTypeSymbol {
                for element in tuple.ElementTypes {
                    if TryGetUnsupportedTypeSymbolFeatureCore(element, includeTypeArguments, visited, out unsupported) {
                        return true
                    }
                }
                return false
            }
            case fn is FunctionTypeSymbol {
                for param in fn.ParameterTypes {
                    if TryGetUnsupportedTypeSymbolFeatureCore(param, includeTypeArguments, visited, out unsupported) {
                        return true
                    }
                }
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    fn.ReturnType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case fp is FunctionPointerTypeSymbol {
                for param in fp.ParameterTypes {
                    if TryGetUnsupportedTypeSymbolFeatureCore(param, includeTypeArguments, visited, out unsupported) {
                        return true
                    }
                }
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    fp.ReturnType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case metaArray is MetadataArrayTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    metaArray.ElementType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case metaFnPtr is MetadataFunctionPointerTypeSymbol {
                for param in metaFnPtr.ParameterTypes {
                    if TryGetUnsupportedTypeSymbolFeatureCore(param, includeTypeArguments, visited, out unsupported) {
                        return true
                    }
                }
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    metaFnPtr.ReturnType,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case metaMod is MetadataModifiedTypeSymbol {
                return TryGetUnsupportedTypeSymbolFeatureCore(
                    metaMod.Unmodified,
                    includeTypeArguments,
                    visited,
                    out unsupported
                )
            }
            case metaType is MetadataTypeSymbol {
                return TryGetUnsupportedMetadataTypeFeatureCore(metaType, visited, out unsupported)
            }
            case constructedMeta is ConstructedMetadataTypeSymbol {
                if TryGetUnsupportedTypeSymbolFeatureCore(constructedMeta.Definition, true, visited, out unsupported) {
                    return true
                }
                if includeTypeArguments {
                    for arg in constructedMeta.TypeArguments {
                        if TryGetUnsupportedTypeSymbolFeatureCore(arg, true, visited, out unsupported) {
                            return true
                        }
                    }
                }
                return false
            }
            case imported is ImportedTypeSymbol {
                let definition = imported.OpenDefinition ?? imported.Type
                if TryGetUnsupportedTypeDefinitionFeature(definition, out unsupported) {
                    return true
                }
                if !includeTypeArguments {
                    return false
                }
                if !imported.TypeArguments.IsDefaultOrEmpty {
                    for arg in imported.TypeArguments {
                        if TryGetUnsupportedTypeSymbolFeatureCore(arg, true, visited, out unsupported) {
                            return true
                        }
                    }
                    return false
                }
                return TryGetUnsupportedTypeFeature(imported.Type, out unsupported)
            }
            default {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) {
                    return if includeTypeArguments {
                        TryGetUnsupportedTypeFeature(clrType, out unsupported)
                    } else {
                        TryGetUnsupportedTypeDefinitionFeature(clrType, out unsupported)
                    }
                }
                return false
            }
        }
    }

    private func ComputeTypeDefinitionFeature(definition Type) CachedResult {
        let visited = HashSet[Type]()
        if TryWalkTypeDefinition(definition, visited, out var unsupported) {
            return CachedResult(true, unsupported)
        }
        return CachedResult(false, default(UnsupportedCompilerFeature))
    }

    private func ComputeFullTypeFeature(type Type) CachedResult {
        var current = type
        while current.HasElementType {
            if current.GetElementType() is not{} element {
                return CachedResult(false, default(UnsupportedCompilerFeature))
            }
            current = element
        }
        if current.IsFunctionPointer {
            try {
                if TryGetUnsupportedTypeFeature(current.GetFunctionPointerReturnType(), out var fnReturnUnsupported) {
                    return CachedResult(true, fnReturnUnsupported)
                }
                for paramType in current.GetFunctionPointerParameterTypes() {
                    if TryGetUnsupportedTypeFeature(paramType, out var fnParamUnsupported) {
                        return CachedResult(true, fnParamUnsupported)
                    }
                }
            } catch (exception Exception) when IsMetadataException(exception) {
                /* Unresolved function-pointer signature types cannot establish a required feature. */
            }
            return CachedResult(false, default(UnsupportedCompilerFeature))
        }
        if TryGetUnsupportedTypeDefinitionFeature(current, out var unsupported) {
            return CachedResult(true, unsupported)
        }
        if current.IsGenericType && !current.IsGenericTypeDefinition {
            try {
                for arg in current.GetGenericArguments() {
                    if TryGetUnsupportedTypeFeature(arg, out unsupported) {
                        return CachedResult(true, unsupported)
                    }
                }
            } catch (exception Exception) when IsMetadataException(exception) {
                /* Unresolved type arguments cannot establish a required compiler feature. */
            }
        }
        return CachedResult(false, default(UnsupportedCompilerFeature))
    }

    private func TryWalkTypeDefinition(
        type Type,
        visited HashSet[Type],
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        var definition = type
        while definition.HasElementType {
            if definition.GetElementType() is not{} element {
                return false
            }
            definition = element
        }
        if definition.IsGenericParameter ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(definition) ||
            ClrTypeUtilities.IsUnfinishedEmitType(definition) {
            return false
        }
        if definition.IsGenericType && !definition.IsGenericTypeDefinition {
            definition = definition.GetGenericTypeDefinition()
        }
        if !visited.Add(definition) {
            return false
        }
        if TryGetDirectUnsupportedFeature(definition, out var ownFeature) {
            unsupported = UnsupportedCompilerFeature(FormatTypeName(definition), ownFeature)
            return true
        }
        try {
            if definition.DeclaringType is {} enclosing && TryWalkTypeDefinition(enclosing, visited, out unsupported) {
                return true
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Continue inspecting the type without an unresolved declaring type. */
        }
        try {
            if definition.BaseType is {} baseType && TryWalkTypeHierarchyTarget(baseType, visited, out unsupported) {
                return true
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Continue inspecting the type without an unresolved base type. */
        }
        try {
            var interfaces = ClrTypeUtilities.SafeGetInterfaces(definition)
            if interfaces.Length > 1 {
                // Copy before sorting so the shared SafeGetInterfaces cache array is never mutated (#6331).
                let sorted = [interfaces.Length]Type
                Array.Copy(interfaces, sorted, interfaces.Length)
                Array.Sort(
                    sorted,
                    (left Type, right Type) -> string.CompareOrdinal(
                        left.FullName ?? left.Name,
                        right.FullName ?? right.Name
                    )
                )
                interfaces = sorted
            }
            for iface in interfaces {
                if TryWalkTypeHierarchyTarget(iface, visited, out unsupported) {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Continue inspecting the type if its interface list is unavailable. */
        }
        return false
    }

    private func TryWalkTypeHierarchyTarget(
        type Type,
        visited HashSet[Type],
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        var current = type
        while current.HasElementType {
            if current.GetElementType() is not{} element {
                return false
            }
            current = element
        }
        if current.IsGenericParameter ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(current) ||
            ClrTypeUtilities.IsUnfinishedEmitType(current) {
            return false
        }
        if current.IsFunctionPointer {
            try {
                if TryWalkTypeHierarchyTarget(current.GetFunctionPointerReturnType(), visited, out unsupported) {
                    return true
                }
                for paramType in current.GetFunctionPointerParameterTypes() {
                    if TryWalkTypeHierarchyTarget(paramType, visited, out unsupported) {
                        return true
                    }
                }
            } catch (exception Exception) when IsMetadataException(exception) {
                /* Unresolved function-pointer signature types cannot identify a hierarchy feature. */
            }
            return false
        }
        if TryWalkTypeDefinition(current, visited, out unsupported) {
            return true
        }
        if current.IsGenericType && !current.IsGenericTypeDefinition {
            try {
                for arg in current.GetGenericArguments() {
                    if TryWalkTypeHierarchyTarget(arg, visited, out unsupported) {
                        return true
                    }
                }
            } catch (exception Exception) when IsMetadataException(exception) {
                /* Unresolved type arguments cannot identify a hierarchy feature. */
            }
        }
        return false
    }

    private func TryGetUnsupportedMetadataTypeFeatureCore(
        type MetadataTypeSymbol,
        visited HashSet[TypeSymbol],
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if TryGetDirectUnsupportedFeature(type.Module, type.Handle, out var ownFeature) {
            unsupported = UnsupportedCompilerFeature(type.FullName, ownFeature)
            return true
        }
        if type.EnclosingType is {} enclosing &&
            TryGetUnsupportedTypeSymbolFeatureCore(enclosing, true, visited, out unsupported) {
            return true
        }
        if type.BaseType is {} baseType &&
            TryGetUnsupportedTypeSymbolFeatureCore(baseType, true, visited, out unsupported) {
            return true
        }
        let reader = type.Module.Reader
        let implHandles = reader.GetTypeDefinition(type.Handle).GetInterfaceImplementations()
        if implHandles.Count > 0 {
            let context = MetadataGenericContext(
                MetadataTypeParameters.CastUp(type.TypeParameters),
                ImmutableArray[TypeSymbol].Empty
            )
            let decodedInterfaces = List[(Key string, Type TypeSymbol)](implHandles.Count)
            for implHandle in implHandles {
                let impl = reader.GetInterfaceImplementation(implHandle)
                let decoded = type.Module.Decoder.Decode(impl.Interface, context)
                decodedInterfaces.Add((MetadataTypeKeys.Of(decoded), decoded))
            }
            if decodedInterfaces.Count > 1 {
                decodedInterfaces.Sort(
                    (left(Key string, Type TypeSymbol), right(Key string, Type TypeSymbol)) -> string.CompareOrdinal(
                        left.Key,
                        right.Key
                    )
                )
            }
            for entry in decodedInterfaces {
                if TryGetUnsupportedTypeSymbolFeatureCore(entry.Type, true, visited, out unsupported) {
                    return true
                }
            }
        }
        return false
    }

    private func TryCheckMethodParameters(method MethodBase, out unsupported UnsupportedCompilerFeature) bool {
        unsupported = default(UnsupportedCompilerFeature)
        try {
            for param in method.GetParameters() {
                if TryGetUnsupportedTypeFeature(param.ParameterType, out unsupported) {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* Unresolved parameter types cannot establish a required compiler feature. */
        }
        return false
    }

    private func ResolveMetadataDefinition(member MemberInfo) MemberInfo? {
        if member is Type type {
            if type.IsGenericType && !type.IsGenericTypeDefinition {
                return type.GetGenericTypeDefinition()
            }
            return type
        }
        var current = member
        if current is MethodInfo mappedMethod &&
            ClrTypeUtilities.TryGetMappedOpenMethod(mappedMethod, out var mappedOpen) {
            current = mappedOpen
        }
        if current is MethodInfo genericMethod &&
            genericMethod.IsGenericMethod &&
            !genericMethod.IsGenericMethodDefinition {
            current = genericMethod.GetGenericMethodDefinition()
        }
        let declaringType Type? = current.DeclaringType
        if declaringType == nil || !declaringType.IsGenericType || declaringType.IsGenericTypeDefinition {
            return current
        }
        if ClrTypeUtilities.IsTypeBuilderInstantiation(declaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(declaringType) {
            return nil
        }
        try {
            const All = BindingFlags.Public |
                BindingFlags.NonPublic |
                BindingFlags.Instance |
                BindingFlags.Static |
                BindingFlags.DeclaredOnly
            return ClrTypeUtilities.FindMetadataDefinition(declaringType.GetGenericTypeDefinition(), current, All) ??
                current
        } catch (exception Exception) when IsMetadataException(exception) {
            return current
        }
    }

    private func IsUnfinishedOrGenericParameter(member MemberInfo) bool -> if member is Type type {
        type.IsGenericParameter ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) ||
            ClrTypeUtilities.IsUnfinishedEmitType(type)
    } else {
        ClrTypeUtilities.IsTypeBuilderInstantiation(member.DeclaringType) ||
            ClrTypeUtilities.IsUnfinishedEmitType(member.DeclaringType)
    }

    private func ReadDirectMemberFeature(member MemberInfo) CachedString ->
    ReadDirectMemberFeatureCore(member, ignoreRequiredMembers: false)

    private func ReadDirectMemberFeatureCore(member MemberInfo, ignoreRequiredMembers bool) CachedString {
        try {
            for attribute in member.GetCustomAttributesData() {
                if attribute.AttributeType?.FullName != AttributeFullName ||
                    attribute.ConstructorArguments.Count != 1 ||
                    attribute.ConstructorArguments[0].Value is not string featureName {
                    continue
                }
                var isOptional = false
                for named in attribute.NamedArguments {
                    if named.MemberName == "IsOptional" && named.TypedValue.Value is bool flag {
                        isOptional = flag
                        break
                    }
                }
                if !isOptional &&
                    !IsSupportedFeature(featureName) &&
                    !(ignoreRequiredMembers && featureName == "RequiredMembers") {
                    return CachedString(featureName)
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* An unreadable attribute cannot identify a required compiler feature. */
        }
        return CachedString(nil)
    }

    private func IsCompilerFeatureRequiredAttribute(reader MetadataReader, attribute CustomAttribute) bool {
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

    /// Decodes a `CompilerFeatureRequiredAttribute(string)` custom attribute blob, honoring `IsOptional`.
    internal func TryDecodeBlob(blob []uint8, out featureName string, out isOptional bool) bool {
        featureName = string.Empty
        isOptional = false
        if blob.Length < 4 || blob[0] != 1 || blob[1] != 0 {
            return false
        }
        try {
            var pos = 2
            if !TryReadSerString(blob, &pos, out var decodedFeature) || decodedFeature == nil {
                return false
            }
            featureName = decodedFeature
            if pos + 2 > blob.Length {
                return true
            }
            let namedCount = int32(blob[pos]) | (int32(blob[pos + 1]) << 8)
            pos += 2
            for var i = 0; i < namedCount; i++ {
                if pos + 2 > blob.Length {
                    break
                }
                // Skip field/property kind byte (0x53/0x54) and read element type.
                pos++
                let elemType = blob[pos]
                pos++
                if !TryReadSerString(blob, &pos, out var argName) {
                    break
                }
                if elemType == 0x02 {
                    if pos >= blob.Length {
                        break
                    }
                    let flag = blob[pos] != 0
                    pos++
                    if argName == "IsOptional" {
                        isOptional = flag
                    }
                } else if !TrySkipNamedArgumentValue(blob, elemType, &pos) {
                    break
                }
            }
            return true
        } catch (IndexOutOfRangeException) {
            return false
        }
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
        if !TryReadCompressedUInt(blob, &pos, out var byteLen) || pos + byteLen > blob.Length {
            return false
        }
        value = System.Text.Encoding.UTF8.GetString(blob, pos, byteLen)
        pos += byteLen
        return true
    }

    private func TryReadCompressedUInt(blob []uint8, ref pos int32, out value int32) bool {
        value = 0
        if pos >= blob.Length {
            return false
        }
        let first = int32(blob[pos])
        if (first & 0x80) == 0 {
            value = first
            pos++
            return true
        }
        if (first & 0xC0) == 0x80 {
            if pos + 2 > blob.Length {
                return false
            }
            value = ((first & 0x3F) << 8) | int32(blob[pos + 1])
            pos += 2
            return true
        }
        if (first & 0xE0) == 0xC0 {
            if pos + 4 > blob.Length {
                return false
            }
            value = ((first & 0x1F) << 24) |
                (int32(blob[pos + 1]) << 16) |
                (int32(blob[pos + 2]) << 8) |
                int32(blob[pos + 3])
            pos += 4
            return true
        }
        return false
    }

    private func TrySkipNamedArgumentValue(blob []uint8, elemType uint8, ref pos int32) bool {
        switch elemType {
            case 0x02, 0x04, 0x05 {
                if pos + 1 > blob.Length {
                    return false
                }
                pos += 1
                return true
            }
            case 0x03, 0x06, 0x07 {
                if pos + 2 > blob.Length {
                    return false
                }
                pos += 2
                return true
            }
            case 0x08, 0x09, 0x0C {
                if pos + 4 > blob.Length {
                    return false
                }
                pos += 4
                return true
            }
            case 0x0A, 0x0B, 0x0D {
                if pos + 8 > blob.Length {
                    return false
                }
                pos += 8
                return true
            }
            case 0x0E {
                return TryReadSerString(blob, &pos, out _)
            }
            default {
                return false
            }
        }
    }

    private func FormatTypeName(type Type) string -> type.FullName ?? type.Name

    private func FormatConstructorName(constructor ConstructorInfo) string ->
    if constructor.DeclaringType is {} owner { FormatTypeName(owner) } else { constructor.Name }

    private func FormatMemberName(member MemberInfo) string -> if member.DeclaringType is {} owner {
        "${FormatTypeName(owner)}.${member.Name}"
    } else {
        member.Name
    }

    private func IsMetadataException(exception Exception) bool -> exception is NotSupportedException ||
        exception is BadImageFormatException ||
        exception is CustomAttributeFormatException ||
        exception is TypeLoadException ||
        exception is FileNotFoundException ||
        exception is ArgumentException ||
        exception is InvalidOperationException
}
