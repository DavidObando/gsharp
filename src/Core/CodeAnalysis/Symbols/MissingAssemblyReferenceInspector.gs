// <copyright file="MissingAssemblyReferenceInspector.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text

/// Identifies a type and assembly referenced by imported metadata that is absent from the compilation's references (#6425).
internal data struct MissingAssemblyReferenceInfo(TypeName string, AssemblyName string) { }

/// Inspects imported CLR metadata to locate the exact missing type and assembly identity
/// when binding encounters an unreferenced transitive assembly (#6425).
internal shared class MissingAssemblyReferenceInspector {
    /// Finds a missing assembly reference along [`type`](paramref)'s base-class chain,
    /// implemented interfaces, or generic arguments.
    internal func TryFindMissingHierarchyReference(
        type Type?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil {
            return false
        }
        let visited = HashSet[Type](ReferenceEqualityComparer.Instance)
        return TryFindMissingHierarchyReferenceCore(type, references, visited, out info)
    }

    /// Finds a missing assembly reference caused by looking up [`memberName`](paramref) on [`type`](paramref).
    /// Inspects matching declared members first, then falls back to [`type`](paramref)'s type hierarchy.
    internal func TryFindMissingMemberReference(
        type Type?,
        memberName string,
        isStatic bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil || string.IsNullOrEmpty(memberName) {
            return false
        }
        let visited = HashSet[Type](ReferenceEqualityComparer.Instance)
        var current Type? = type
        while current != nil && visited.Add(current) {
            let lookupType = UnwrapDefinition(current)
            if TryFindMissingDeclaredMemberReference(lookupType, memberName, isStatic, references, out info) {
                return true
            }
            current = ClrTypeUtilities.SafeGetBaseType(current)
        }
        if !isStatic {
            for iface in ClrTypeUtilities.SafeGetInterfaces(type) {
                if !visited.Add(iface) {
                    continue
                }
                let lookupIface = UnwrapDefinition(iface)
                if TryFindMissingDeclaredMemberReference(lookupIface, memberName, false, references, out info) {
                    return true
                }
            }
        }
        return TryFindMissingHierarchyReference(type, references, out info)
    }

    /// Finds a missing assembly reference in the generic parameter constraints of [`type`](paramref).
    internal func TryFindMissingGenericConstraintReference(
        type Type?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil {
            return false
        }
        let definition = UnwrapDefinition(type)
        if TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            using let owned = peReader
            for gpHandle in typeDef.GetGenericParameters() {
                let gp = reader.GetGenericParameter(gpHandle)
                for constraintHandle in gp.GetConstraints() {
                    let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                    if TryInspectEntityHandle(reader, constraint.Type, references, out info) {
                        return true
                    }
                }
            }
        }
        return false
    }

    /// Extracts a best-effort assembly name from a MetadataLoadContext load failure message.
    internal func TryExtractAssemblyNameFromException(ex Exception, out assemblyName string) bool {
        assemblyName = string.Empty
        let message = ex.Message
        if string.IsNullOrEmpty(message) {
            return false
        }
        const marker = "Could not find assembly '"
        let start = message.IndexOf(marker, StringComparison.Ordinal)
        if start >= 0 {
            let nameStart = start + marker.Length
            let end = message.IndexOf('\'', nameStart)
            if end > nameStart {
                assemblyName = message.Substring(nameStart, end - nameStart)
                return true
            }
        }
        if ex is FileNotFoundException fnf && fnf.FileName is {} fileName && !string.IsNullOrEmpty(fileName) {
            assemblyName = fileName
            return true
        }
        return false
    }

    private func TryFindMissingHierarchyReferenceCore(
        type Type,
        references ReferenceResolver?,
        visited HashSet[Type],
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        var current Type? = type
        while current != nil && visited.Add(current) {
            if current.IsArray || current.IsByRef || current.IsPointer {
                let element = current.GetElementType()
                if element != nil && TryFindMissingHierarchyReferenceCore(element, references, visited, out info) {
                    return true
                }
                return false
            }
            if current.IsGenericParameter {
                return false
            }
            if references != nil && references.IsUnreferencedAssembly(current.Assembly) &&
                !(references.IsHostFallback(current) && references.TargetsDownlevelFramework()) {
                info = MissingAssemblyReferenceInfo(
                    current.FullName ?? current.Name,
                    current.Assembly.GetName().FullName
                )
                return true
            }
            if current.IsConstructedGenericType {
                var args[]Type
                try {
                    args = current.GetGenericArguments()
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    if TryExtractAssemblyNameFromException(ex, out var asmName) {
                        info = MissingAssemblyReferenceInfo(current.FullName ?? current.Name, asmName)
                        return true
                    }
                    args = Array.Empty[Type]()
                }
                for arg in args {
                    if TryFindMissingHierarchyReferenceCore(arg, references, visited, out info) {
                        return true
                    }
                }
            }
            let definition = UnwrapDefinition(current)
            var baseType Type? = nil
            try {
                baseType = current.BaseType
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                if TryInspectMissingBaseTypeFromMetadata(definition, references, out info) {
                    return true
                }
                if TryExtractAssemblyNameFromException(ex, out var asmName) {
                    info = MissingAssemblyReferenceInfo(definition.FullName ?? definition.Name, asmName)
                    return true
                }
                return false
            }
            if baseType != nil && references != nil && references.IsUnreferencedAssembly(baseType.Assembly) &&
                !(references.IsHostFallback(baseType) && references.TargetsDownlevelFramework()) {
                info = MissingAssemblyReferenceInfo(
                    baseType.FullName ?? baseType.Name,
                    baseType.Assembly.GetName().FullName
                )
                return true
            }
            var interfaces[]Type = Array.Empty[Type]()
            try {
                if !ClrTypeUtilities.IsTypeBuilderInstantiation(current) {
                    interfaces = current.GetInterfaces()
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                if TryInspectMissingInterfaceFromMetadata(definition, references, out info) {
                    return true
                }
                if TryExtractAssemblyNameFromException(ex, out var asmName) {
                    info = MissingAssemblyReferenceInfo(definition.FullName ?? definition.Name, asmName)
                    return true
                }
                return false
            }
            for iface in interfaces {
                if TryFindMissingHierarchyReferenceCore(iface, references, visited, out info) {
                    return true
                }
            }
            current = baseType
        }
        return false
    }

    private func TryFindMissingDeclaredMemberReference(
        definition Type,
        memberName string,
        isStatic bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let scanner = MissingTypeSignatureScanner(references)
        for propHandle in typeDef.GetProperties() {
            let propDef = reader.GetPropertyDefinition(propHandle)
            if !reader.StringComparer.Equals(propDef.Name, memberName) {
                continue
            }
            if !PropertyMatchesStatic(reader, propDef, isStatic) {
                continue
            }
            try {
                let sig = propDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                if TryFirstMissing(sig, out info) {
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
        }
        for fieldHandle in typeDef.GetFields() {
            let fieldDef = reader.GetFieldDefinition(fieldHandle)
            if !reader.StringComparer.Equals(fieldDef.Name, memberName) {
                continue
            }
            let fieldIsStatic = (fieldDef.Attributes & FieldAttributes.Static) != 0
            if fieldIsStatic != isStatic {
                continue
            }
            try {
                if fieldDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0) is {} missingField {
                    info = missingField
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
        }
        for methodHandle in typeDef.GetMethods() {
            let methodDef = reader.GetMethodDefinition(methodHandle)
            if !reader.StringComparer.Equals(methodDef.Name, memberName) {
                continue
            }
            let methodIsStatic = (methodDef.Attributes & MethodAttributes.Static) != 0
            if methodIsStatic != isStatic {
                continue
            }
            try {
                let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                if TryFirstMissing(sig, out info) {
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
            for gpHandle in methodDef.GetGenericParameters() {
                let gp = reader.GetGenericParameter(gpHandle)
                for constraintHandle in gp.GetConstraints() {
                    let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                    if TryInspectEntityHandle(reader, constraint.Type, references, out info) {
                        return true
                    }
                }
            }
        }
        for eventHandle in typeDef.GetEvents() {
            let eventDef = reader.GetEventDefinition(eventHandle)
            if !reader.StringComparer.Equals(eventDef.Name, memberName) {
                continue
            }
            if !EventMatchesStatic(reader, eventDef, isStatic) {
                continue
            }
            if TryInspectEntityHandle(reader, eventDef.Type, references, out info) {
                return true
            }
        }
        return false
    }

    private func PropertyMatchesStatic(reader MetadataReader, propDef PropertyDefinition, isStatic bool) bool {
        let accessors = propDef.GetAccessors()
        if !accessors.Getter.IsNil {
            return (reader.GetMethodDefinition(accessors.Getter).Attributes & MethodAttributes.Static) != 0 == isStatic
        }
        if !accessors.Setter.IsNil {
            return (reader.GetMethodDefinition(accessors.Setter).Attributes & MethodAttributes.Static) != 0 == isStatic
        }
        return false
    }

    private func EventMatchesStatic(reader MetadataReader, eventDef EventDefinition, isStatic bool) bool {
        let accessors = eventDef.GetAccessors()
        if !accessors.Adder.IsNil {
            return (reader.GetMethodDefinition(accessors.Adder).Attributes & MethodAttributes.Static) != 0 == isStatic
        }
        if !accessors.Remover.IsNil {
            return (reader.GetMethodDefinition(accessors.Remover).Attributes & MethodAttributes.Static) != 0 == isStatic
        }
        return false
    }

    private func TryFirstMissing(
        signature MethodSignature[MissingAssemblyReferenceInfo?],
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if signature.ReturnType is {} ret {
            info = ret
            return true
        }
        for param in signature.ParameterTypes {
            if param is {} missingParam {
                info = missingParam
                return true
            }
        }
        return false
    }

    private func TryInspectMissingBaseTypeFromMetadata(
        definition Type,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        return !typeDef.BaseType.IsNil && TryInspectEntityHandle(reader, typeDef.BaseType, references, out info)
    }

    private func TryInspectMissingInterfaceFromMetadata(
        definition Type,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        for implHandle in typeDef.GetInterfaceImplementations() {
            let impl = reader.GetInterfaceImplementation(implHandle)
            if TryInspectEntityHandle(reader, impl.Interface, references, out info) {
                return true
            }
        }
        return false
    }

    private func TryOpenTypeDefinition(
        definition Type,
        out peReader PEReader?,
        out reader MetadataReader,
        out typeDef TypeDefinition
    ) bool {
        peReader = nil
        reader = default(MetadataReader)
        typeDef = default(TypeDefinition)
        var token int32
        try {
            token = definition.MetadataToken
        } catch (Exception) {
            return false
        }
        let handle = MetadataTokens.EntityHandle(token)
        if handle.Kind != HandleKind.TypeDefinition {
            return false
        }
        let stream = ReferenceResolver.OpenAssemblyImage(definition.Assembly)
        if stream == nil {
            return false
        }
        try {
            let pe = PEReader(stream)
            if !pe.HasMetadata {
                pe.Dispose()
                return false
            }
            reader = pe.GetMetadataReader()
            typeDef = reader.GetTypeDefinition(cast[TypeDefinitionHandle](handle))
            peReader = pe
            return true
        } catch (Exception) {
            stream.Dispose()
            return false
        }
    }

    private func TryInspectEntityHandle(
        reader MetadataReader,
        handle EntityHandle,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if handle.IsNil {
            return false
        }
        if handle.Kind == HandleKind.TypeReference {
            return TryInspectTypeReference(reader, cast[TypeReferenceHandle](handle), references, out info)
        }
        if handle.Kind == HandleKind.TypeSpecification {
            let scanner = MissingTypeSignatureScanner(references)
            try {
                if reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle))
                    .DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0) is {} found {
                    info = found
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
        }
        return false
    }

    internal func TryInspectTypeReference(
        reader MetadataReader,
        handle TypeReferenceHandle,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
            return false
        }
        let segments = List[string]()
        var current = handle
        var rootScope EntityHandle = default(EntityHandle)
        while true {
            let typeRef = reader.GetTypeReference(current)
            let name = reader.GetString(typeRef.Name)
            let resolutionScope = typeRef.ResolutionScope
            if resolutionScope.Kind == HandleKind.TypeReference {
                segments.Add(name)
                current = cast[TypeReferenceHandle](resolutionScope)
                continue
            }
            let ns = reader.GetString(typeRef.Namespace)
            segments.Add(
                if string.IsNullOrEmpty(ns) {
                    name
                } else {
                    ns + "." + name
                }
            )
            rootScope = resolutionScope
            break
        }
        if rootScope.Kind != HandleKind.AssemblyReference {
            return false
        }
        segments.Reverse()
        let fullName = string.Join("+", segments)
        let asmRef = reader.GetAssemblyReference(cast[AssemblyReferenceHandle](rootScope))
        let identity = AssemblyIdentity.FromReference(asmRef)
        if references != nil &&
            (
            references.HasAssemblySimpleName(identity.Name) || references.TryResolveType(
                fullName,
                requireExternalVisibility: false,
                out _
            )
        ) {
            return false
        }
        info = MissingAssemblyReferenceInfo(fullName, identity.ToString())
        return true
    }

    private func UnwrapDefinition(type Type) Type {
        if type.IsConstructedGenericType {
            return type.GetGenericTypeDefinition()
        }
        return type
    }

    private class MissingTypeSignatureScanner : ISignatureTypeProvider[MissingAssemblyReferenceInfo?, int32] {
        private let references ReferenceResolver?

        init(references ReferenceResolver?) {
            this.references = references
        }

        func GetArrayType(elementType MissingAssemblyReferenceInfo?, shape ArrayShape) MissingAssemblyReferenceInfo? ->
        elementType

        func GetByReferenceType(elementType MissingAssemblyReferenceInfo?) MissingAssemblyReferenceInfo? -> elementType

        func GetFunctionPointerType(
            signature MethodSignature[MissingAssemblyReferenceInfo?]
        ) MissingAssemblyReferenceInfo? {
            if signature.ReturnType != nil {
                return signature.ReturnType
            }
            for param in signature.ParameterTypes {
                if param != nil {
                    return param
                }
            }
            return nil
        }

        func GetGenericInstantiation(
            genericType MissingAssemblyReferenceInfo?,
            typeArguments ImmutableArray[MissingAssemblyReferenceInfo?]
        ) MissingAssemblyReferenceInfo? {
            if genericType != nil {
                return genericType
            }
            for arg in typeArguments {
                if arg != nil {
                    return arg
                }
            }
            return nil
        }

        func GetGenericMethodParameter(genericContext int32, index int32) MissingAssemblyReferenceInfo? -> nil

        func GetGenericTypeParameter(genericContext int32, index int32) MissingAssemblyReferenceInfo? -> nil

        func GetModifiedType(
            modifier MissingAssemblyReferenceInfo?,
            unmodifiedType MissingAssemblyReferenceInfo?,
            isRequired bool
        ) MissingAssemblyReferenceInfo? -> unmodifiedType ??
            modifier

        func GetPinnedType(elementType MissingAssemblyReferenceInfo?) MissingAssemblyReferenceInfo? -> elementType

        func GetPointerType(elementType MissingAssemblyReferenceInfo?) MissingAssemblyReferenceInfo? -> elementType

        func GetPrimitiveType(typeCode PrimitiveTypeCode) MissingAssemblyReferenceInfo? -> nil

        func GetSZArrayType(elementType MissingAssemblyReferenceInfo?) MissingAssemblyReferenceInfo? -> elementType

        func GetTypeFromDefinition(
            reader MetadataReader,
            handle TypeDefinitionHandle,
            rawTypeKind uint8
        ) MissingAssemblyReferenceInfo? -> nil

        func GetTypeFromReference(
            reader MetadataReader,
            handle TypeReferenceHandle,
            rawTypeKind uint8
        ) MissingAssemblyReferenceInfo? {
            return if MissingAssemblyReferenceInspector.TryInspectTypeReference(
                reader,
                handle,
                references,
                out var found
            ) {
                found
            } else {
                default(MissingAssemblyReferenceInfo?)
            }
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext int32,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) MissingAssemblyReferenceInfo? -> reader
            .GetTypeSpecification(handle).DecodeSignature[MissingAssemblyReferenceInfo?, int32](this, genericContext)
    }
}
