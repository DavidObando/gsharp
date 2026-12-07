// <copyright file="MissingAssemblyReferenceInspector.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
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

    /// Checks whether any generic parameter constraint on [`openDefinition`](paramref)
    /// requires a type from an unreferenced assembly, using a reflection fast path so
    /// healthy generics open no PE metadata (#6425).
    internal func HasMissingGenericConstraint(
        openDefinition Type?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if openDefinition == nil || !openDefinition.IsGenericType {
            return false
        }
        let definition = UnwrapDefinition(openDefinition)
        var needsMetadataCheck = false
        try {
            for gp in definition.GetGenericArguments() {
                try {
                    let constraints = gp.GetGenericParameterConstraints()
                    if references != nil {
                        for constraint in constraints {
                            if references.IsUnreferencedAssembly(constraint.Assembly) &&
                                !(references.IsHostFallback(constraint) && references.TargetsDownlevelFramework()) {
                                needsMetadataCheck = true
                                break
                            }
                        }
                    }
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    needsMetadataCheck = true
                }
                if needsMetadataCheck {
                    break
                }
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            needsMetadataCheck = true
        }
        return needsMetadataCheck && TryFindMissingGenericConstraintReference(definition, references, out info)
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

    /// Finds a missing assembly reference in an imported `[Extension]` method named
    /// [`methodName`](paramref) declared on [`holderType`](paramref) whose `this` receiver
    /// parameter is compatible with [`receiverClrType`](paramref) (#6425).
    internal func TryFindMissingExtensionMethodReference(
        holderType Type?,
        methodName string,
        receiverClrType Type?,
        references ReferenceResolver?,
        consumerAssemblyName string?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if holderType == nil || string.IsNullOrEmpty(methodName) || receiverClrType == nil {
            return false
        }
        let definition = UnwrapDefinition(holderType)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let canAccessInternals = references?.CanAccessInternalMembers(definition.Assembly, consumerAssemblyName) == true
        let scanner = MissingTypeSignatureScanner(references)
        let receiverDecoder = ExtensionReceiverDecoder(definition.Assembly, references)
        for methodHandle in typeDef.GetMethods() {
            let methodDef = reader.GetMethodDefinition(methodHandle)
            if (methodDef.Attributes & MethodAttributes.Static) == 0 {
                continue
            }
            if !reader.StringComparer.Equals(methodDef.Name, methodName) {
                continue
            }
            let access = methodDef.Attributes & MethodAttributes.MemberAccessMask
            let visible = access == MethodAttributes.Public ||
                (canAccessInternals && (access == MethodAttributes.Assembly || access == MethodAttributes.FamORAssem))
            if !visible {
                continue
            }
            if !HasExtensionAttributeInMetadata(reader, methodDef.GetCustomAttributes()) {
                continue
            }
            var missingInSig MissingAssemblyReferenceInfo = default(MissingAssemblyReferenceInfo)
            var foundMissing = false
            try {
                let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                foundMissing = TryFirstMissing(sig, out missingInSig)
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                continue
            }
            if !foundMissing {
                for gpHandle in methodDef.GetGenericParameters() {
                    let gp = reader.GetGenericParameter(gpHandle)
                    for constraintHandle in gp.GetConstraints() {
                        let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                        if TryInspectEntityHandle(reader, constraint.Type, references, out missingInSig) {
                            foundMissing = true
                            break
                        }
                    }
                    if foundMissing {
                        break
                    }
                }
            }
            if !foundMissing {
                continue
            }
            try {
                let receiverSig = methodDef.DecodeSignature[ExtensionReceiverShape, int32](receiverDecoder, 0)
                if receiverSig.ParameterTypes.Length == 0 {
                    continue
                }
                let genericParams = methodDef.GetGenericParameters()
                let bindings = Dictionary[int32, Type]()
                if ExtensionReceiverMatches(
                    receiverSig.ParameterTypes[0],
                    receiverClrType,
                    genericParams,
                    reader,
                    definition.Assembly,
                    references,
                    bindings,
                    ReceiverMatchDirection.Covariant,
                    allowBinding: true
                ) &&
                    AllMetadataGenericConstraintsSatisfied(
                    bindings,
                    genericParams,
                    reader,
                    definition.Assembly,
                    references
                ) {
                    info = missingInSig
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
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
        try {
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
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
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
    ) bool -> TryInspectMissingHierarchyFromMetadata(
        definition,
        references,
        HashSet[Type](ReferenceEqualityComparer.Instance),
        inspectInterfaces: false,
        out info
    )

    private func TryInspectMissingInterfaceFromMetadata(
        definition Type,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool -> TryInspectMissingHierarchyFromMetadata(
        definition,
        references,
        HashSet[Type](ReferenceEqualityComparer.Instance),
        inspectInterfaces: true,
        out info
    )

    /// Traverses the reachable PE metadata hierarchy starting at [`definition`](paramref)
    /// (visited-guarded) to recover the exact transitive missing base type or interface (#6425).
    private func TryInspectMissingHierarchyFromMetadata(
        definition Type,
        references ReferenceResolver?,
        visited HashSet[Type],
        inspectInterfaces bool,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !visited.Add(definition) {
            return false
        }
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        let nextBaseTypes = List[Type]()
        let nextInterfaces = List[Type]()
        {
            using let owned = peReader
            if !typeDef.BaseType.IsNil {
                if TryInspectEntityHandle(reader, typeDef.BaseType, references, out info) {
                    return true
                }
                if TryResolveEntityHandleToType(
                    reader,
                    typeDef.BaseType,
                    definition.Assembly,
                    references,
                    out var resolvedBase
                ) {
                    nextBaseTypes.Add(UnwrapDefinition(resolvedBase))
                }
            }
            if inspectInterfaces {
                for implHandle in typeDef.GetInterfaceImplementations() {
                    let impl = reader.GetInterfaceImplementation(implHandle)
                    if TryInspectEntityHandle(reader, impl.Interface, references, out info) {
                        return true
                    }
                    if TryResolveEntityHandleToType(
                        reader,
                        impl.Interface,
                        definition.Assembly,
                        references,
                        out var resolvedIface
                    ) {
                        nextInterfaces.Add(UnwrapDefinition(resolvedIface))
                    }
                }
            }
        }
        for nextBase in nextBaseTypes {
            if TryInspectMissingHierarchyFromMetadata(nextBase, references, visited, inspectInterfaces, out info) {
                return true
            }
        }
        for nextIface in nextInterfaces {
            if TryInspectMissingHierarchyFromMetadata(nextIface, references, visited, true, out info) {
                return true
            }
        }
        return false
    }

    internal func IsHiddenByUnavailableDerivedMember(
        unavailableDerived IReadOnlyList[MemberInfo],
        candidate MemberInfo
    ) bool {
        if unavailableDerived.Count == 0 {
            return false
        }
        let candidateDeclaring = candidate.DeclaringType
        if candidate is FieldInfo || candidate is EventInfo {
            for existing in unavailableDerived {
                if !string.Equals(existing.Name, candidate.Name, StringComparison.Ordinal) {
                    continue
                }
                if !IsMoreDerivedDeclaration(existing.DeclaringType, candidateDeclaring) {
                    continue
                }
                return true
            }
            return false
        }
        if candidate is MethodInfo candidateMethod {
            var candidateGenericArity int32
            var candidateParams[]ParameterInfo
            try {
                candidateGenericArity = candidateMethod.GetGenericArguments().Length
                candidateParams = candidateMethod.GetParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
            for existing in unavailableDerived {
                if existing is not MethodInfo existingMethod || !string.Equals(
                    existingMethod.Name,
                    candidateMethod.Name,
                    StringComparison.Ordinal
                ) {
                    continue
                }
                if !IsMoreDerivedDeclaration(existingMethod.DeclaringType, candidateDeclaring) {
                    continue
                }
                if UnavailableMethodHidesCandidate(existingMethod, candidateGenericArity, candidateParams) {
                    return true
                }
            }
            return false
        }
        if candidate is PropertyInfo candidateProp {
            var candidateIndexParams[]ParameterInfo
            try {
                candidateIndexParams = candidateProp.GetIndexParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
            for existing in unavailableDerived {
                if existing is not PropertyInfo existingProp || !string.Equals(
                    existingProp.Name,
                    candidateProp.Name,
                    StringComparison.Ordinal
                ) {
                    continue
                }
                if !IsMoreDerivedDeclaration(existingProp.DeclaringType, candidateDeclaring) {
                    continue
                }
                if UnavailablePropertyHidesCandidate(existingProp, candidateIndexParams) {
                    return true
                }
            }
            return false
        }
        return false
    }

    private func IsMoreDerivedDeclaration(derivedDeclaring Type?, candidateDeclaring Type?) bool {
        if derivedDeclaring == nil || candidateDeclaring == nil {
            return true
        }
        if ClrTypeUtilities.AreSame(derivedDeclaring, candidateDeclaring) {
            return false
        }
        for var cur Type? = ClrTypeUtilities.SafeGetBaseType(derivedDeclaring);
            cur != nil;
            cur = ClrTypeUtilities.SafeGetBaseType(cur) {
            if ClrTypeUtilities.AreSame(cur, candidateDeclaring) {
                return true
            }
        }
        return false
    }

    private func UnavailableMethodHidesCandidate(
        unavailableMethod MethodInfo,
        candidateGenericArity int32,
        candidateParams[]ParameterInfo
    ) bool {
        let declaringType = unavailableMethod.DeclaringType
        if declaringType == nil {
            return false
        }
        let defType = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(defType, out var peReader, out var reader, out _) {
            return false
        }
        using let owned = peReader
        try {
            let token = unavailableMethod.MetadataToken
            let row = token & 0x00FFFFFF
            if (token & 0xFF000000) != 0x06000000 || row <= 0 || row > reader.MethodDefinitions.Count {
                return false
            }
            let methodHandle = MetadataTokens.MethodDefinitionHandle(token)
            let methodDef = reader.GetMethodDefinition(methodHandle)
            if (methodDef.Attributes & MethodAttributes.HideBySig) == 0 {
                return true
            }
            let decoder = MetadataParamSignatureDecoder(defType.Assembly)
            let sig = methodDef.DecodeSignature[MetadataParamShape, int32](decoder, 0)
            if sig.GenericParameterCount != candidateGenericArity ||
                sig.ParameterTypes.Length != candidateParams.Length {
                return false
            }
            for var i = 0; i < candidateParams.Length; i++ {
                let expected = sig.ParameterTypes[i]
                let actualType = candidateParams[i].ParameterType
                if !MetadataParamMatchesCandidateType(expected, actualType) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    private func UnavailablePropertyHidesCandidate(
        unavailableProperty PropertyInfo,
        candidateIndexParams[]ParameterInfo
    ) bool {
        let declaringType = unavailableProperty.DeclaringType
        if declaringType == nil {
            return false
        }
        let defType = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(defType, out var peReader, out var reader, out _) {
            return false
        }
        using let owned = peReader
        try {
            let token = unavailableProperty.MetadataToken
            let row = token & 0x00FFFFFF
            if (token & 0xFF000000) != 0x17000000 || row <= 0 || row > reader.PropertyDefinitions.Count {
                return false
            }
            let propDef = reader.GetPropertyDefinition(MetadataTokens.PropertyDefinitionHandle(token))
            let decoder = MetadataParamSignatureDecoder(defType.Assembly)
            let sig = propDef.DecodeSignature[MetadataParamShape, int32](decoder, 0)
            if sig.ParameterTypes.Length != candidateIndexParams.Length {
                return false
            }
            for var i = 0; i < candidateIndexParams.Length; i++ {
                if !MetadataParamMatchesCandidateType(sig.ParameterTypes[i], candidateIndexParams[i].ParameterType) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    private func MetadataParamMatchesCandidateType(shape MetadataParamShape, actualType Type) bool {
        switch shape.Kind {
            case ParamSigKind.NamedType {
                if string.IsNullOrEmpty(shape.FullName) {
                    return false
                }
                if actualType.HasElementType || actualType.IsGenericParameter || actualType.IsConstructedGenericType {
                    return false
                }
                if !string.Equals(actualType.FullName, shape.FullName, StringComparison.Ordinal) {
                    return false
                }
                let actualAsm = actualType.Assembly.GetName().Name
                if string.IsNullOrEmpty(shape.AssemblyName) {
                    return IsCoreOrBclAssemblyName(actualAsm)
                }
                if string.Equals(actualAsm, shape.AssemblyName, StringComparison.OrdinalIgnoreCase) {
                    return true
                }
                return IsCoreFacadeAssemblyName(shape.AssemblyName) && IsCoreOrBclAssemblyName(actualAsm)
            }
            case ParamSigKind.ByRef {
                let elem = actualType.GetElementType()
                return actualType.IsByRef &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem)
            }
            case ParamSigKind.Pointer {
                let elem = actualType.GetElementType()
                return actualType.IsPointer &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem)
            }
            case ParamSigKind.SZArray {
                let elem = actualType.GetElementType()
                return actualType.IsSZArray &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem)
            }
            case ParamSigKind.MultiDimArray {
                let elem = actualType.GetElementType()
                return actualType.IsArray && !actualType.IsSZArray && actualType.GetArrayRank() == shape.ArrayRank &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem)
            }
            case ParamSigKind.GenericInstantiation {
                if !actualType.IsGenericType || actualType.IsGenericTypeDefinition || shape.TypeArguments.IsDefault {
                    return false
                }
                let openDef = actualType.GetGenericTypeDefinition()
                if !string.Equals(openDef.FullName, shape.FullName, StringComparison.Ordinal) {
                    return false
                }
                let openAsm = openDef.Assembly.GetName().Name
                if !string.IsNullOrEmpty(shape.AssemblyName) && !string.Equals(
                    openAsm,
                    shape.AssemblyName,
                    StringComparison.OrdinalIgnoreCase
                ) &&
                    !(IsCoreFacadeAssemblyName(shape.AssemblyName) && IsCoreOrBclAssemblyName(openAsm)) {
                    return false
                }
                let actualArgs = actualType.GetGenericArguments()
                if actualArgs.Length != shape.TypeArguments.Length {
                    return false
                }
                for var i = 0; i < actualArgs.Length; i++ {
                    if !MetadataParamMatchesCandidateType(shape.TypeArguments[i], actualArgs[i]) {
                        return false
                    }
                }
                return true
            }
            case ParamSigKind.GenericMethodParameter {
                return actualType.IsGenericMethodParameter &&
                    actualType.GenericParameterPosition == shape.GenericParameterIndex
            }
            case ParamSigKind.GenericTypeParameter {
                return actualType.IsGenericTypeParameter &&
                    actualType.GenericParameterPosition == shape.GenericParameterIndex
            }
            default {
                return false
            }
        }
    }

    private func IsCoreFacadeAssemblyName(name string?) bool -> !string.IsNullOrEmpty(name) &&
        (
        string.Equals(name, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "mscorlib",
            StringComparison.OrdinalIgnoreCase
        ) ||
            string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "System.Private.CoreLib",
            StringComparison.OrdinalIgnoreCase
        )
    )

    private func IsCoreOrBclAssemblyName(name string?) bool -> !string.IsNullOrEmpty(name) &&
        (
        IsCoreFacadeAssemblyName(name) || name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, "System", StringComparison.OrdinalIgnoreCase)
    )

    private func TryDecodeEntityHandleToShape(
        reader MetadataReader,
        handle EntityHandle,
        owningAssembly Assembly,
        references ReferenceResolver?,
        out shape ExtensionReceiverShape
    ) bool {
        shape = ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
        if handle.IsNil {
            return false
        }
        if handle.Kind == HandleKind.TypeSpecification {
            let decoder = ExtensionReceiverDecoder(owningAssembly, references)
            try {
                shape = reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle))
                    .DecodeSignature[ExtensionReceiverShape, int32](decoder, 0)
                return shape.Kind != ExtensionReceiverKind.Unresolved
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                return false
            }
        }
        if TryResolveEntityHandleToType(reader, handle, owningAssembly, references, out var resolved) {
            shape = ExtensionReceiverShape(ExtensionReceiverKind.ConcreteType, resolved)
            return true
        }
        return false
    }

    private func TryResolveEntityHandleToType(
        reader MetadataReader,
        handle EntityHandle,
        owningAssembly Assembly,
        references ReferenceResolver?,
        @NotNullWhen(true) out resolved Type?
    ) bool {
        resolved = nil
        if handle.IsNil {
            return false
        }
        if handle.Kind == HandleKind.TypeDefinition {
            let fullName = ReadTypeDefinitionFullName(reader, cast[TypeDefinitionHandle](handle))
            if string.IsNullOrEmpty(fullName) {
                return false
            }
            try {
                resolved = owningAssembly.GetType(fullName)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                resolved = nil
            }
            return resolved != nil
        }
        if handle.Kind == HandleKind.TypeReference {
            return TryResolveTypeReferenceHandle(reader, cast[TypeReferenceHandle](handle), references, out resolved)
        }
        if handle.Kind == HandleKind.TypeSpecification {
            let decoder = ExtensionReceiverDecoder(owningAssembly, references)
            try {
                let shape = reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle))
                    .DecodeSignature[ExtensionReceiverShape, int32](decoder, 0)
                if shape.ResolvedType != nil {
                    resolved = shape.ResolvedType
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
        }
        return false
    }

    private func ReadTypeDefinitionFullName(reader MetadataReader, handle TypeDefinitionHandle) string {
        let segments = List[string]()
        var current = handle
        var depth = 0
        while depth <= MetadataTypeNameReader.MaximumReferenceNesting {
            depth++
            let def = reader.GetTypeDefinition(current)
            let name = reader.GetString(def.Name)
            let enclosing = def.GetDeclaringType()
            if !enclosing.IsNil {
                segments.Add(name)
                current = enclosing
                continue
            }
            let ns = reader.GetString(def.Namespace)
            segments.Add(
                if string.IsNullOrEmpty(ns) {
                    name
                } else {
                    ns + "." + name
                }
            )
            segments.Reverse()
            return string.Join("+", segments)
        }
        return string.Empty
    }

    private func TryResolveTypeReferenceHandle(
        reader MetadataReader,
        handle TypeReferenceHandle,
        references ReferenceResolver?,
        @NotNullWhen(true) out resolved Type?
    ) bool {
        resolved = nil
        if references == nil || MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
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
        let simpleName = reader.GetString(asmRef.Name)
        return references.TryResolveAssemblyTypeReference(simpleName, fullName, out resolved)
    }

    private func HasExtensionAttributeInMetadata(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection
    ) bool {
        for attrHandle in attributes {
            let attr = reader.GetCustomAttribute(attrHandle)
            if attr.Constructor.Kind == HandleKind.MemberReference {
                let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                if memberRef.Parent.Kind == HandleKind.TypeReference {
                    let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                    if reader.StringComparer.Equals(typeRef.Name, "ExtensionAttribute") && reader.StringComparer.Equals(
                        typeRef.Namespace,
                        "System.Runtime.CompilerServices"
                    ) {
                        return true
                    }
                }
            } else if attr.Constructor.Kind == HandleKind.MethodDefinition {
                let ctorDef = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attr.Constructor))
                let declDef = reader.GetTypeDefinition(ctorDef.GetDeclaringType())
                if reader.StringComparer.Equals(declDef.Name, "ExtensionAttribute") && reader.StringComparer.Equals(
                    declDef.Namespace,
                    "System.Runtime.CompilerServices"
                ) {
                    return true
                }
            }
        }
        return false
    }

    private enum ReceiverMatchDirection {
        Covariant,
        Exact,
        Contravariant
    }

    private func FlipDirection(direction ReceiverMatchDirection) ReceiverMatchDirection -> switch direction {
        case ReceiverMatchDirection.Covariant: ReceiverMatchDirection.Contravariant
        case ReceiverMatchDirection.Contravariant: ReceiverMatchDirection.Covariant
        default: ReceiverMatchDirection.Exact
    }

    private func MatchesConcreteType(
        expectedType Type,
        candidateType Type,
        direction ReceiverMatchDirection
    ) bool -> switch direction {
        case ReceiverMatchDirection.Exact: ClrTypeUtilities.AreSame(expectedType, candidateType)
        case ReceiverMatchDirection.Covariant: ClrTypeUtilities.IsAssignableByName(expectedType, candidateType)
        case ReceiverMatchDirection.Contravariant: !ClrTypeUtilities.SafeIsValueType(expectedType) &&
            !ClrTypeUtilities.SafeIsValueType(candidateType) && ClrTypeUtilities.IsAssignableByName(
            candidateType,
            expectedType
        )
        default: false
    }

    private func ExtensionReceiverMatches(
        shape ExtensionReceiverShape,
        receiverClrType Type,
        methodGenericParams GenericParameterHandleCollection,
        reader MetadataReader,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type],
        direction ReceiverMatchDirection,
        allowBinding bool
    ) bool {
        switch shape.Kind {
            case ExtensionReceiverKind.GenericMethodParameter {
                let index = shape.GenericParameterIndex
                if bindings.TryGetValue(index, out var bound) {
                    return if allowBinding {
                        ClrTypeUtilities.AreSame(bound, receiverClrType)
                    } else {
                        MatchesConcreteType(bound, receiverClrType, direction)
                    }
                }
                if !allowBinding {
                    return true
                }
                bindings[index] = receiverClrType
                return true
            }
            case ExtensionReceiverKind.AnyGenericParameter {
                return true
            }
            case ExtensionReceiverKind.ConcreteType {
                if shape.ResolvedType == nil {
                    return false
                }
                return MatchesConcreteType(shape.ResolvedType, receiverClrType, direction)
            }
            case ExtensionReceiverKind.SZArray {
                // G# disallows implicit slice covariance (`[]T` is invariant, Conversion.gs:2041-2060).
                if !receiverClrType.IsSZArray || shape.TypeArguments.IsDefaultOrEmpty {
                    return false
                }
                let element = receiverClrType.GetElementType()
                return element != nil &&
                    ExtensionReceiverMatches(
                    shape.TypeArguments[0],
                    element,
                    methodGenericParams,
                    reader,
                    owningAssembly,
                    references,
                    bindings,
                    ReceiverMatchDirection.Exact,
                    allowBinding
                )
            }
            case ExtensionReceiverKind.MultiDimArray {
                // G# allows rectangular-array reference-type covariance (Conversion.gs:2237-2262).
                if !receiverClrType.IsArray ||
                    receiverClrType.IsSZArray ||
                    receiverClrType.GetArrayRank() != shape.ArrayRank || shape.TypeArguments.IsDefaultOrEmpty {
                    return false
                }
                let element = receiverClrType.GetElementType()
                if element == nil {
                    return false
                }
                let elemDirection = if direction == ReceiverMatchDirection.Exact || ClrTypeUtilities.SafeIsValueType(
                    element
                ) {
                    ReceiverMatchDirection.Exact
                } else {
                    direction
                }
                return ExtensionReceiverMatches(
                    shape.TypeArguments[0],
                    element,
                    methodGenericParams,
                    reader,
                    owningAssembly,
                    references,
                    bindings,
                    elemDirection,
                    allowBinding
                )
            }
            case ExtensionReceiverKind.GenericInstantiation {
                if shape.ResolvedType == nil || shape.TypeArguments.IsDefault {
                    return false
                }
                let openDef = shape.ResolvedType
                if TryMatchGenericInstantiation(
                    openDef,
                    shape.TypeArguments,
                    receiverClrType,
                    methodGenericParams,
                    reader,
                    owningAssembly,
                    references,
                    bindings,
                    direction,
                    allowBinding
                ) {
                    return true
                }
                if direction != ReceiverMatchDirection.Covariant {
                    return false
                }
                for var current Type? = ClrTypeUtilities.SafeGetBaseType(receiverClrType);
                    current != nil;
                    current = ClrTypeUtilities
                    .SafeGetBaseType(current) {
                    if TryMatchGenericInstantiation(
                        openDef,
                        shape.TypeArguments,
                        current,
                        methodGenericParams,
                        reader,
                        owningAssembly,
                        references,
                        bindings,
                        ReceiverMatchDirection.Covariant,
                        allowBinding
                    ) {
                        return true
                    }
                }
                for iface in ClrTypeUtilities.SafeGetInterfaces(receiverClrType) {
                    if TryMatchGenericInstantiation(
                        openDef,
                        shape.TypeArguments,
                        iface,
                        methodGenericParams,
                        reader,
                        owningAssembly,
                        references,
                        bindings,
                        ReceiverMatchDirection.Covariant,
                        allowBinding
                    ) {
                        return true
                    }
                }
                return false
            }
            default {
                return false
            }
        }
    }

    private func TryMatchGenericInstantiation(
        openDef Type,
        expectedArgs ImmutableArray[ExtensionReceiverShape],
        candidate Type,
        methodGenericParams GenericParameterHandleCollection,
        reader MetadataReader,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type],
        direction ReceiverMatchDirection,
        allowBinding bool
    ) bool {
        if !candidate.IsGenericType || candidate.IsGenericTypeDefinition {
            return false
        }
        if !ClrTypeUtilities.AreSame(candidate.GetGenericTypeDefinition(), openDef) {
            return false
        }
        let actualArgs = candidate.GetGenericArguments()
        if actualArgs.Length != expectedArgs.Length {
            return false
        }
        let snapshot = Dictionary[int32, Type](bindings)
        var openParams[]?Type = nil
        try {
            openParams = openDef.GetGenericArguments()
        } catch (Exception) { }
        for var i = 0; i < expectedArgs.Length; i++ {
            let variance = if openParams != nil && i < openParams.Length {
                openParams[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            } else {
                GenericParameterAttributes.None
            }
            let slotDirection = if direction == ReceiverMatchDirection.Exact || ClrTypeUtilities.SafeIsValueType(
                actualArgs[i]
            ) {
                ReceiverMatchDirection.Exact
            } else if variance == GenericParameterAttributes.Covariant {
                direction
            } else if variance == GenericParameterAttributes.Contravariant {
                FlipDirection(direction)
            } else {
                ReceiverMatchDirection.Exact
            }
            if !ExtensionReceiverMatches(
                expectedArgs[i],
                actualArgs[i],
                methodGenericParams,
                reader,
                owningAssembly,
                references,
                snapshot,
                slotDirection,
                allowBinding
            ) {
                return false
            }
        }
        if allowBinding {
            bindings.Clear()
            for kv in snapshot {
                bindings[kv.Key] = kv.Value
            }
        }
        return true
    }

    private func AllMetadataGenericConstraintsSatisfied(
        bindings Dictionary[int32, Type],
        methodGenericParams GenericParameterHandleCollection,
        reader MetadataReader,
        owningAssembly Assembly,
        references ReferenceResolver?
    ) bool {
        if bindings.Count == 0 {
            return true
        }
        var idx = 0
        for gpHandle in methodGenericParams {
            if bindings.TryGetValue(idx, out var boundType) {
                if !SatisfiesMetadataGenericParameterConstraints(
                    gpHandle,
                    boundType,
                    methodGenericParams,
                    reader,
                    owningAssembly,
                    references,
                    bindings
                ) {
                    return false
                }
            }
            idx++
        }
        return true
    }

    private func SatisfiesMetadataGenericParameterConstraints(
        gpHandle GenericParameterHandle,
        candidate Type,
        methodGenericParams GenericParameterHandleCollection,
        reader MetadataReader,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type]
    ) bool {
        if gpHandle.IsNil {
            return true
        }
        let gp = reader.GetGenericParameter(gpHandle)
        let attrs = gp.Attributes
        let special = attrs & GenericParameterAttributes.SpecialConstraintMask
        let isValueType = ClrTypeUtilities.SafeIsValueType(candidate)
        if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
            if !isValueType || NullableLifting.IsValueTypeNullableClr(candidate) {
                return false
            }
        }
        if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
            if isValueType {
                return false
            }
        }
        if (special & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
            (special & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 &&
            !isValueType {
            if candidate.IsAbstract {
                return false
            }
            try {
                let ctor = candidate.GetConstructor(Type.EmptyTypes)
                if ctor == nil || !ctor.IsPublic {
                    return false
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) { }
        }
        for constraintHandle in gp.GetConstraints() {
            let constraint = reader.GetGenericParameterConstraint(constraintHandle)
            if TryDecodeEntityHandleToShape(
                reader,
                constraint.Type,
                owningAssembly,
                references,
                out var constraintShape
            ) {
                if !ExtensionReceiverMatches(
                    constraintShape,
                    candidate,
                    methodGenericParams,
                    reader,
                    owningAssembly,
                    references,
                    bindings,
                    ReceiverMatchDirection.Covariant,
                    allowBinding: false
                ) {
                    return false
                }
            }
        }
        return true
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
        // Compound/runtime-synthesized types (arrays, pointers, byrefs, generic parameters,
        // TypeBuilders) do not correspond to a TypeDef row in their assembly's PE metadata;
        // e.g. typeof(int[]).MetadataToken is 0x02000000 (row 0), which throws
        // BadImageFormatException if passed to GetTypeDefinition (#6425).
        if definition.HasElementType ||
            definition.IsGenericParameter ||
            definition.IsFunctionPointer ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(definition) || ClrTypeUtilities.IsUnfinishedEmitType(
            definition
        ) {
            return false
        }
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
        let row = MetadataTokens.GetRowNumber(handle)
        if row <= 0 {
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
            if row > reader.TypeDefinitions.Count {
                pe.Dispose()
                return false
            }
            let candidateDef = reader.GetTypeDefinition(cast[TypeDefinitionHandle](handle))
            if !reader.StringComparer.Equals(candidateDef.Name, definition.Name) {
                pe.Dispose()
                return false
            }
            typeDef = candidateDef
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
        if references != nil && references.TryResolveAssemblyTypeReference(identity.Name, fullName, out _) {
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

    private enum ExtensionReceiverKind {
        Unresolved,
        AnyGenericParameter,
        GenericMethodParameter,
        ConcreteType,
        GenericInstantiation,
        SZArray,
        MultiDimArray
    }

    private data struct ExtensionReceiverShape(
        Kind ExtensionReceiverKind,
        ResolvedType Type?,
        TypeArguments ImmutableArray[ExtensionReceiverShape] = default(ImmutableArray[ExtensionReceiverShape]),
        ArrayRank int32 = 0,
        GenericParameterIndex int32 = -1
    ) { }

    private class ExtensionReceiverDecoder : ISignatureTypeProvider[ExtensionReceiverShape, int32] {
        private let owningAssembly Assembly
        private let references ReferenceResolver?

        init(owningAssembly Assembly, references ReferenceResolver?) {
            this.owningAssembly = owningAssembly
            this.references = references
        }

        func GetArrayType(elementType ExtensionReceiverShape, shape ArrayShape) ExtensionReceiverShape {
            if elementType.Kind == ExtensionReceiverKind.Unresolved {
                return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
            }
            return ExtensionReceiverShape(
                ExtensionReceiverKind.MultiDimArray,
                nil,
                ImmutableArray.Create(elementType),
                shape.Rank
            )
        }

        func GetByReferenceType(elementType ExtensionReceiverShape) ExtensionReceiverShape -> elementType

        func GetFunctionPointerType(
            signature MethodSignature[ExtensionReceiverShape]
        ) ExtensionReceiverShape -> ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)

        func GetGenericInstantiation(
            genericType ExtensionReceiverShape,
            typeArguments ImmutableArray[ExtensionReceiverShape]
        ) ExtensionReceiverShape {
            let resolvedGeneric = genericType.ResolvedType
            if resolvedGeneric == nil {
                return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.GenericInstantiation, resolvedGeneric, typeArguments)
        }

        func GetGenericMethodParameter(
            genericContext int32,
            index int32
        ) ExtensionReceiverShape -> ExtensionReceiverShape(
            ExtensionReceiverKind.GenericMethodParameter,
            nil,
            GenericParameterIndex: index
        )

        func GetGenericTypeParameter(
            genericContext int32,
            index int32
        ) ExtensionReceiverShape -> ExtensionReceiverShape(ExtensionReceiverKind.AnyGenericParameter, nil)

        func GetModifiedType(
            modifier ExtensionReceiverShape,
            unmodifiedType ExtensionReceiverShape,
            isRequired bool
        ) ExtensionReceiverShape -> unmodifiedType

        func GetPinnedType(elementType ExtensionReceiverShape) ExtensionReceiverShape -> elementType

        func GetPointerType(elementType ExtensionReceiverShape) ExtensionReceiverShape {
            if elementType.Kind == ExtensionReceiverKind.ConcreteType && elementType.ResolvedType != nil {
                try {
                    return ExtensionReceiverShape(
                        ExtensionReceiverKind.ConcreteType,
                        elementType.ResolvedType.MakePointerType()
                    )
                } catch (Exception) { }
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
        }

        func GetPrimitiveType(typeCode PrimitiveTypeCode) ExtensionReceiverShape {
            let typeName = switch typeCode {
                case PrimitiveTypeCode.Boolean: "System.Boolean"
                case PrimitiveTypeCode.Char: "System.Char"
                case PrimitiveTypeCode.SByte: "System.SByte"
                case PrimitiveTypeCode.Byte: "System.Byte"
                case PrimitiveTypeCode.Int16: "System.Int16"
                case PrimitiveTypeCode.UInt16: "System.UInt16"
                case PrimitiveTypeCode.Int32: "System.Int32"
                case PrimitiveTypeCode.UInt32: "System.UInt32"
                case PrimitiveTypeCode.Int64: "System.Int64"
                case PrimitiveTypeCode.UInt64: "System.UInt64"
                case PrimitiveTypeCode.IntPtr: "System.IntPtr"
                case PrimitiveTypeCode.UIntPtr: "System.UIntPtr"
                case PrimitiveTypeCode.Single: "System.Single"
                case PrimitiveTypeCode.Double: "System.Double"
                case PrimitiveTypeCode.String: "System.String"
                case PrimitiveTypeCode.Object: "System.Object"
                case PrimitiveTypeCode.Void: "System.Void"
                default: string.Empty
            }
            if !string.IsNullOrEmpty(typeName) && references != nil && references.TryResolveType(
                typeName,
                requireExternalVisibility: false,
                out var resolved
            ) {
                return ExtensionReceiverShape(ExtensionReceiverKind.ConcreteType, resolved)
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
        }

        func GetSZArrayType(elementType ExtensionReceiverShape) ExtensionReceiverShape {
            if elementType.Kind == ExtensionReceiverKind.Unresolved {
                return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.SZArray, nil, ImmutableArray.Create(elementType), 1)
        }

        func GetTypeFromDefinition(
            reader MetadataReader,
            handle TypeDefinitionHandle,
            rawTypeKind uint8
        ) ExtensionReceiverShape {
            let fullName = MissingAssemblyReferenceInspector.ReadTypeDefinitionFullName(reader, handle)
            if !string.IsNullOrEmpty(fullName) {
                try {
                    if owningAssembly.GetType(fullName) is {} resolved {
                        return ExtensionReceiverShape(ExtensionReceiverKind.ConcreteType, resolved)
                    }
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) { }
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
        }

        func GetTypeFromReference(
            reader MetadataReader,
            handle TypeReferenceHandle,
            rawTypeKind uint8
        ) ExtensionReceiverShape {
            if MissingAssemblyReferenceInspector.TryResolveTypeReferenceHandle(
                reader,
                handle,
                references,
                out var resolved
            ) {
                return ExtensionReceiverShape(ExtensionReceiverKind.ConcreteType, resolved)
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext int32,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) ExtensionReceiverShape -> reader
            .GetTypeSpecification(handle).DecodeSignature[ExtensionReceiverShape, int32](this, genericContext)
    }

    private enum ParamSigKind {
        Unknown,
        NamedType,
        ByRef,
        Pointer,
        SZArray,
        MultiDimArray,
        GenericInstantiation,
        GenericMethodParameter,
        GenericTypeParameter
    }

    private data struct MetadataParamShape(
        Kind ParamSigKind,
        FullName string? = nil,
        AssemblyName string? = nil,
        TypeArguments ImmutableArray[MetadataParamShape] = default(ImmutableArray[MetadataParamShape]),
        ArrayRank int32 = 0,
        GenericParameterIndex int32 = -1
    ) { }

    private class MetadataParamSignatureDecoder : ISignatureTypeProvider[MetadataParamShape, int32] {
        private let owningAssembly Assembly

        init(owningAssembly Assembly) {
            this.owningAssembly = owningAssembly
        }

        func GetArrayType(elementType MetadataParamShape, shape ArrayShape) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.MultiDimArray,
            TypeArguments: ImmutableArray.Create(elementType),
            ArrayRank: shape.Rank
        )

        func GetByReferenceType(elementType MetadataParamShape) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.ByRef,
            TypeArguments: ImmutableArray.Create(elementType)
        )

        func GetFunctionPointerType(
            signature MethodSignature[MetadataParamShape]
        ) MetadataParamShape -> MetadataParamShape(ParamSigKind.Unknown)

        func GetGenericInstantiation(
            genericType MetadataParamShape,
            typeArguments ImmutableArray[MetadataParamShape]
        ) MetadataParamShape {
            if genericType.Kind != ParamSigKind.NamedType || string.IsNullOrEmpty(genericType.FullName) {
                return MetadataParamShape(ParamSigKind.Unknown)
            }
            return MetadataParamShape(
                ParamSigKind.GenericInstantiation,
                FullName: genericType.FullName,
                AssemblyName: genericType.AssemblyName,
                TypeArguments: typeArguments
            )
        }

        func GetGenericMethodParameter(genericContext int32, index int32) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.GenericMethodParameter,
            GenericParameterIndex: index
        )

        func GetGenericTypeParameter(genericContext int32, index int32) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.GenericTypeParameter,
            GenericParameterIndex: index
        )

        func GetModifiedType(
            modifier MetadataParamShape,
            unmodifiedType MetadataParamShape,
            isRequired bool
        ) MetadataParamShape -> unmodifiedType

        func GetPinnedType(elementType MetadataParamShape) MetadataParamShape -> elementType

        func GetPointerType(elementType MetadataParamShape) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.Pointer,
            TypeArguments: ImmutableArray.Create(elementType)
        )

        func GetPrimitiveType(typeCode PrimitiveTypeCode) MetadataParamShape {
            let typeName = switch typeCode {
                case PrimitiveTypeCode.Boolean: "System.Boolean"
                case PrimitiveTypeCode.Char: "System.Char"
                case PrimitiveTypeCode.SByte: "System.SByte"
                case PrimitiveTypeCode.Byte: "System.Byte"
                case PrimitiveTypeCode.Int16: "System.Int16"
                case PrimitiveTypeCode.UInt16: "System.UInt16"
                case PrimitiveTypeCode.Int32: "System.Int32"
                case PrimitiveTypeCode.UInt32: "System.UInt32"
                case PrimitiveTypeCode.Int64: "System.Int64"
                case PrimitiveTypeCode.UInt64: "System.UInt64"
                case PrimitiveTypeCode.IntPtr: "System.IntPtr"
                case PrimitiveTypeCode.UIntPtr: "System.UIntPtr"
                case PrimitiveTypeCode.Single: "System.Single"
                case PrimitiveTypeCode.Double: "System.Double"
                case PrimitiveTypeCode.String: "System.String"
                case PrimitiveTypeCode.Object: "System.Object"
                case PrimitiveTypeCode.Void: "System.Void"
                default: string.Empty
            }
            if string.IsNullOrEmpty(typeName) {
                return MetadataParamShape(ParamSigKind.Unknown)
            }
            return MetadataParamShape(ParamSigKind.NamedType, FullName: typeName, AssemblyName: nil)
        }

        func GetSZArrayType(elementType MetadataParamShape) MetadataParamShape -> MetadataParamShape(
            ParamSigKind.SZArray,
            TypeArguments: ImmutableArray.Create(elementType),
            ArrayRank: 1
        )

        func GetTypeFromDefinition(
            reader MetadataReader,
            handle TypeDefinitionHandle,
            rawTypeKind uint8
        ) MetadataParamShape {
            let fullName = MissingAssemblyReferenceInspector.ReadTypeDefinitionFullName(reader, handle)
            if string.IsNullOrEmpty(fullName) {
                return MetadataParamShape(ParamSigKind.Unknown)
            }
            return MetadataParamShape(
                ParamSigKind.NamedType,
                FullName: fullName,
                AssemblyName: owningAssembly.GetName().Name
            )
        }

        func GetTypeFromReference(
            reader MetadataReader,
            handle TypeReferenceHandle,
            rawTypeKind uint8
        ) MetadataParamShape {
            if MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
                return MetadataParamShape(ParamSigKind.Unknown)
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
                return MetadataParamShape(ParamSigKind.Unknown)
            }
            segments.Reverse()
            let fullName = string.Join("+", segments)
            let asmRef = reader.GetAssemblyReference(cast[AssemblyReferenceHandle](rootScope))
            let asmName = reader.GetString(asmRef.Name)
            return MetadataParamShape(ParamSigKind.NamedType, FullName: fullName, AssemblyName: asmName)
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext int32,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) MetadataParamShape -> reader
            .GetTypeSpecification(handle).DecodeSignature[MetadataParamShape, int32](this, genericContext)
    }
}
