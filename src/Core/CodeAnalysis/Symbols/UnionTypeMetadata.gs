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

/// Reads C# 15 union metadata (`[Union]`, `IUnion`, `IUnionMembers`) across reflection and handle models (#6366, ADR-0209).
internal shared class UnionTypeMetadata {
    internal const AttributeNamespace string = "System.Runtime.CompilerServices"
    internal const AttributeName string = "UnionAttribute"
    internal const AttributeFullName string = "System.Runtime.CompilerServices.UnionAttribute"
    internal const UnionInterfaceNamespace string = "System.Runtime.CompilerServices"
    internal const UnionInterfaceName string = "IUnion"
    internal const UnionInterfaceFullName string = "System.Runtime.CompilerServices.IUnion"
    internal const MemberProviderInterfaceName string = "IUnionMembers"
    internal const ValuePropertyName string = "Value"
    internal const HasValuePropertyName string = "HasValue"
    internal const TryGetValueMethodName string = "TryGetValue"
    internal const CreateMethodName string = "Create"
    private const IsReadOnlyAttributeNamespace string = "System.Runtime.CompilerServices"
    private const IsReadOnlyAttributeName string = "IsReadOnlyAttribute"
    private const IsReadOnlyAttributeFullName string = "System.Runtime.CompilerServices.IsReadOnlyAttribute"

    internal class ReflectionUnionCreationMember(
        member MethodBase,
        declaringType Type,
        parameter ParameterInfo,
        isInParameter bool,
        parameterTypeKey string
    ) {
        internal prop Member MethodBase -> member
        internal prop DeclaringType Type -> declaringType
        internal prop Parameter ParameterInfo -> parameter
        internal prop IsInParameter bool -> isInParameter
        internal prop ParameterTypeKey string -> parameterTypeKey
    }

    internal class ReflectionUnionTryGetMethod(
        method MethodInfo,
        declaringType Type,
        declaringInterface Type?,
        outParameter ParameterInfo,
        outPointeeTypeKey string
    ) {
        internal prop Method MethodInfo -> method
        internal prop DeclaringType Type -> declaringType
        internal prop DeclaringInterface Type? -> declaringInterface
        internal prop OutParameter ParameterInfo -> outParameter
        internal prop OutPointeeTypeKey string -> outPointeeTypeKey
    }

    internal class ReflectionUnionInfo(
        isUnion bool,
        unionDefinition Type,
        isValueType bool,
        usesMemberProvider bool,
        memberProviderDefinition Type?,
        valueProperty PropertyInfo?,
        valueGetter MethodInfo?,
        valueGetterDeclaringType Type?,
        valueGetterDeclaringInterface Type?,
        hasValueProperty PropertyInfo?,
        hasValueGetter MethodInfo?,
        hasValueGetterDeclaringType Type?,
        hasValueGetterDeclaringInterface Type?,
        creationMembers ImmutableArray[ReflectionUnionCreationMember],
        tryGetValueMethods ImmutableArray[ReflectionUnionTryGetMethod]
    ) {
        internal prop IsUnion bool -> isUnion
        internal prop UnionDefinition Type -> unionDefinition
        internal prop IsValueType bool -> isValueType
        internal prop UsesMemberProvider bool -> usesMemberProvider
        internal prop MemberProviderDefinition Type? -> memberProviderDefinition
        internal prop ValueProperty PropertyInfo? -> valueProperty
        internal prop ValueGetter MethodInfo? -> valueGetter
        internal prop ValueGetterDeclaringType Type? -> valueGetterDeclaringType
        internal prop ValueGetterDeclaringInterface Type? -> valueGetterDeclaringInterface
        internal prop HasValueProperty PropertyInfo? -> hasValueProperty
        internal prop HasValueGetter MethodInfo? -> hasValueGetter
        internal prop HasValueGetterDeclaringType Type? -> hasValueGetterDeclaringType
        internal prop HasValueGetterDeclaringInterface Type? -> hasValueGetterDeclaringInterface
        internal prop CreationMembers ImmutableArray[ReflectionUnionCreationMember] -> creationMembers
        internal prop TryGetValueMethods ImmutableArray[ReflectionUnionTryGetMethod] -> tryGetValueMethods
    }

    internal class MetadataUnionCreationMember(
        method MetadataMethodSymbol,
        isInParameter bool,
        parameterTypeKey string
    ) {
        internal prop Method MetadataMethodSymbol -> method
        internal prop IsInParameter bool -> isInParameter
        internal prop ParameterTypeKey string -> parameterTypeKey
    }

    internal class MetadataUnionTryGetMethod(
        method MetadataMethodSymbol,
        declaringInterface MetadataTypeSymbol?,
        outPointeeTypeKey string
    ) {
        internal prop Method MetadataMethodSymbol -> method
        internal prop DeclaringInterface MetadataTypeSymbol? -> declaringInterface
        internal prop OutPointeeTypeKey string -> outPointeeTypeKey
    }

    internal class MetadataUnionInfo(
        isUnion bool,
        unionDefinition MetadataTypeSymbol,
        isValueType bool,
        usesMemberProvider bool,
        memberProviderDefinition MetadataTypeSymbol?,
        hasValueProperty bool,
        creationMembers ImmutableArray[MetadataUnionCreationMember],
        tryGetValueMethods ImmutableArray[MetadataUnionTryGetMethod]
    ) {
        internal prop IsUnion bool -> isUnion
        internal prop UnionDefinition MetadataTypeSymbol -> unionDefinition
        internal prop IsValueType bool -> isValueType
        internal prop UsesMemberProvider bool -> usesMemberProvider
        internal prop MemberProviderDefinition MetadataTypeSymbol? -> memberProviderDefinition
        internal prop HasValueProperty bool -> hasValueProperty
        internal prop CreationMembers ImmutableArray[MetadataUnionCreationMember] -> creationMembers
        internal prop TryGetValueMethods ImmutableArray[MetadataUnionTryGetMethod] -> tryGetValueMethods
    }

    // Weak caches avoid pinning MetadataLoadContext assemblies across compilations (#2269).
    private let reflectionCache ConditionalWeakTable[Type, ReflectionUnionInfo] = ConditionalWeakTable[
        Type,
        ReflectionUnionInfo
    ]()
    private let metadataCache ConditionalWeakTable[MetadataTypeSymbol, MetadataUnionInfo] = ConditionalWeakTable[
        MetadataTypeSymbol,
        MetadataUnionInfo
    ]()

    /// Reports whether the reflection type definition is a valid C# 15 union type.
    internal func IsUnionType(type Type?) bool -> TryGetUnionInfo(type, out _)

    /// Reads union metadata for a reflection type definition.
    internal func TryGetUnionInfo(type Type?, out info ReflectionUnionInfo) bool {
        if TryResolveUnionDefinition(type) is not{} definition {
            info = EmptyReflectionInfo(typeof(object))
            return false
        }
        info = reflectionCache.GetValue(definition, ReadReflectionUnionInfo)
        return info.IsUnion
    }

    /// Reports whether the handle-backed type definition is a valid C# 15 union type (ADR-0209).
    internal func IsUnionType(type MetadataTypeSymbol?) bool -> TryGetUnionInfo(type, out _)

    /// Reads union metadata for a handle-backed type definition (ADR-0209).
    internal func TryGetUnionInfo(type MetadataTypeSymbol?, out info MetadataUnionInfo) bool {
        if type == nil || type.IsInterface || type.Kinds.IsEnum || type.Kinds.IsDelegate {
            info = EmptyMetadataInfo(type)
            return false
        }
        info = metadataCache.GetValue(type, ReadMetadataUnionInfo)
        return info.IsUnion
    }

    private func EmptyReflectionInfo(definition Type) ReflectionUnionInfo -> ReflectionUnionInfo(
        isUnion: false,
        definition,
        isValueType: false,
        usesMemberProvider: false,
        memberProviderDefinition: nil,
        valueProperty: nil,
        valueGetter: nil,
        valueGetterDeclaringType: nil,
        valueGetterDeclaringInterface: nil,
        hasValueProperty: nil,
        hasValueGetter: nil,
        hasValueGetterDeclaringType: nil,
        hasValueGetterDeclaringInterface: nil,
        ImmutableArray[ReflectionUnionCreationMember].Empty,
        ImmutableArray[ReflectionUnionTryGetMethod].Empty
    )

    private func EmptyMetadataInfo(definition MetadataTypeSymbol?) MetadataUnionInfo -> MetadataUnionInfo(
        isUnion: false,
        definition!!,
        isValueType: false,
        usesMemberProvider: false,
        memberProviderDefinition: nil,
        hasValueProperty: false,
        ImmutableArray[MetadataUnionCreationMember].Empty,
        ImmutableArray[MetadataUnionTryGetMethod].Empty
    )

    private func TryResolveUnionDefinition(type Type?) Type? {
        if type == nil || type is System.Reflection.Emit.TypeBuilder {
            return nil
        }
        try {
            // Unwrap constructed generics before inspecting IsEnum / IsDelegateType so TypeBuilderInstantiation
            // never raises first-chance NotSupportedException (#5157, #6366).
            if type.IsByRef || type.IsPointer || type.IsArray || type.IsGenericParameter {
                return nil
            }
            let definition = if type.IsGenericType && !type.IsGenericTypeDefinition {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
            if definition is System.Reflection.Emit.TypeBuilder || ClrTypeUtilities.IsTypeBuilderInstantiation(
                definition
            ) {
                return nil
            }
            if definition.IsInterface ||
                definition.IsGenericParameter ||
                definition.HasElementType ||
                definition.IsEnum ||
                ClrTypeUtilities.IsDelegateType(definition) ||
                definition.FullName == "System.Object" ||
                definition.FullName == "System.ValueType" ||
                definition.FullName == "System.Enum" ||
                definition.FullName == "System.Delegate" ||
                definition.FullName == "System.MulticastDelegate" ||
                definition.FullName == "System.Nullable`1" {
                return nil
            }
            return definition
        } catch (exception Exception) when IsMetadataException(exception) {
            return nil
        }
    }

    private func ReadReflectionUnionInfo(definition Type) ReflectionUnionInfo {
        if !HasReflectionUnionAttribute(definition) {
            return EmptyReflectionInfo(definition)
        }
        try {
            let isValueType = definition.IsValueType
            let unionArity = if definition.IsGenericTypeDefinition {
                definition.GetGenericArguments().Length
            } else {
                0
            }
            var usesMemberProvider = false
            var providerDef Type? = nil
            let nestedFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            for nested in definition.GetNestedTypes(nestedFlags) {
                if nested.Name == MemberProviderInterfaceName {
                    if !nested.IsInterface || !nested.IsNestedPublic {
                        return EmptyReflectionInfo(definition)
                    }
                    let nestedArity = if nested.IsGenericTypeDefinition {
                        nested.GetGenericArguments().Length
                    } else {
                        0
                    }
                    if nestedArity != unionArity || !ReflectionImplementsInterfaceDefinition(definition, nested) {
                        return EmptyReflectionInfo(definition)
                    }
                    usesMemberProvider = true
                    providerDef = nested
                    break
                }
            }
            let definingType = providerDef ?? definition
            let resolvedValueGetter = FindReflectionBoolOrObjectPropertyGetter(
                definingType,
                ValuePropertyName,
                expectBool: false,
                out var resolvedValueProperty,
                out var resolvedValueDeclaringType,
                out var resolvedValueIface
            )
            if resolvedValueGetter == nil {
                return EmptyReflectionInfo(definition)
            }
            let creations = if usesMemberProvider {
                CollectReflectionFactoryMethods(definition, providerDef!!)
            } else {
                CollectReflectionUnionConstructors(definition)
            }
            if creations.IsDefaultOrEmpty {
                return EmptyReflectionInfo(definition)
            }
            let hasValueGetter = FindReflectionBoolOrObjectPropertyGetter(
                definingType,
                HasValuePropertyName,
                expectBool: true,
                out var hasValueProperty,
                out var hasValueDeclaringType,
                out var hasValueIface
            )
            let tryGetMethods = CollectReflectionTryGetValueMethods(definingType)
            return ReflectionUnionInfo(
                isUnion: true,
                definition,
                isValueType,
                usesMemberProvider,
                providerDef,
                resolvedValueProperty,
                resolvedValueGetter,
                resolvedValueDeclaringType,
                resolvedValueIface,
                hasValueProperty,
                hasValueGetter,
                hasValueDeclaringType,
                hasValueIface,
                creations,
                tryGetMethods
            )
        } catch (exception Exception) when IsMetadataException(exception) {
            return EmptyReflectionInfo(definition)
        }
    }

    private func HasReflectionUnionAttribute(definition Type) bool {
        try {
            for attribute in definition.GetCustomAttributesData() {
                if attribute.AttributeType?.FullName == AttributeFullName {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
        return false
    }

    private func ReflectionImplementsInterfaceDefinition(unionDef Type, ifaceDef Type) bool {
        try {
            let unionArity = if unionDef.IsGenericTypeDefinition {
                unionDef.GetGenericArguments().Length
            } else {
                0
            }
            for implemented in unionDef.GetInterfaces() {
                let implDef = if implemented.IsGenericType && !implemented.IsGenericTypeDefinition {
                    implemented.GetGenericTypeDefinition()
                } else {
                    implemented
                }
                if !ClrTypeUtilities.AreSame(implDef, ifaceDef) {
                    continue
                }
                if unionArity == 0 {
                    return true
                }
                if !implemented.IsGenericType {
                    continue
                }
                let args = implemented.GetGenericArguments()
                if args.Length != unionArity {
                    continue
                }
                var allIdentity = true
                for var i = 0; i < unionArity; i++ {
                    if !args[i].IsGenericParameter ||
                        args[i].DeclaringMethod != nil ||
                        args[i].GenericParameterPosition != i {
                        allIdentity = false
                        break
                    }
                }
                if allIdentity {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
        return false
    }

    private func FindReflectionBoolOrObjectPropertyGetter(
        definingType Type,
        propertyName string,
        expectBool bool,
        out propertyInfo PropertyInfo?,
        out declaringType Type?,
        out declaringIface Type?
    ) MethodInfo? {
        propertyInfo = nil
        declaringType = nil
        declaringIface = nil
        let flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        if definingType.IsInterface {
            let queue = Queue[Type]()
            let visited = HashSet[string](StringComparer.Ordinal)
            queue.Enqueue(definingType)
            visited.Add(MetadataTypeKeys.Of(definingType))
            while queue.Count > 0 {
                let current = queue.Dequeue()
                let currentDef = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericTypeDefinition()
                } else {
                    current
                }
                let currentArgs = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericArguments()
                } else {
                    Type.EmptyTypes
                }
                if TryGetReflectionPropertyGetterOnType(
                    currentDef,
                    currentArgs,
                    propertyName,
                    expectBool,
                    flags,
                    out var matchedProp
                ) is {} getter {
                    propertyInfo = matchedProp
                    declaringType = current
                    declaringIface = current
                    return getter
                }
                for parent in currentDef.GetInterfaces() {
                    let substParent = SubstituteReflectionTypeInUnionContext(parent, currentArgs)
                    let key = MetadataTypeKeys.Of(substParent)
                    if visited.Add(key) {
                        queue.Enqueue(substParent)
                    }
                }
            }
            return nil
        }
        var current Type? = definingType
        while current != nil && current.FullName != "System.Object" && current.FullName != "System.ValueType" {
            let currentDef = if current.IsGenericType && !current.IsGenericTypeDefinition {
                current.GetGenericTypeDefinition()
            } else {
                current
            }
            let currentArgs = if current.IsGenericType && !current.IsGenericTypeDefinition {
                current.GetGenericArguments()
            } else {
                Type.EmptyTypes
            }
            if TryGetReflectionPropertyGetterOnType(
                currentDef,
                currentArgs,
                propertyName,
                expectBool,
                flags,
                out var matchedProp
            ) is {} getter {
                propertyInfo = matchedProp
                declaringType = current
                return getter
            }
            current = if currentDef.BaseType is {} rawBase {
                SubstituteReflectionTypeInUnionContext(rawBase, currentArgs)
            } else {
                nil
            }
        }
        return nil
    }

    private func TryGetReflectionPropertyGetterOnType(
        owner Type,
        ownerArgs[]Type,
        propertyName string,
        expectBool bool,
        flags BindingFlags,
        out propertyInfo PropertyInfo?
    ) MethodInfo? {
        propertyInfo = nil
        for prop in owner.GetProperties(flags) {
            if prop.Name != propertyName || prop.GetIndexParameters().Length != 0 {
                continue
            }
            let getter = prop.GetGetMethod(nonPublic: false)
            if getter == nil || !getter.IsPublic || getter.IsStatic || getter.GetParameters().Length != 0 {
                continue
            }
            if IsBadReflectionMember(getter) {
                continue
            }
            let returnType = SubstituteReflectionTypeInUnionContext(getter.ReturnType, ownerArgs)
            let matchesType = if expectBool {
                IsSystemBooleanReflectionType(returnType)
            } else {
                IsSystemObjectReflectionType(returnType)
            }
            if matchesType {
                propertyInfo = prop
                return getter
            }
        }
        return nil
    }

    private func CollectReflectionUnionConstructors(definition Type) ImmutableArray[ReflectionUnionCreationMember] {
        let collected = List[ReflectionUnionCreationMember]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        for ctor in definition.GetConstructors(flags) {
            if !ctor.IsPublic || ctor.IsStatic || IsBadReflectionMember(ctor) {
                continue
            }
            let parameters = ctor.GetParameters()
            if parameters.Length != 1 {
                continue
            }
            let param = parameters[0]
            if !IsValidReflectionUnionCreationParameter(param, out var isIn, out var pointeeType) {
                continue
            }
            let key = MetadataTypeKeys.Of(pointeeType)
            let dedupKey = key +
                "|" +
                (
                if isIn {
                    "in"
                } else {
                    "val"
                }
            )
            if seen.Add(dedupKey) {
                collected.Add(ReflectionUnionCreationMember(ctor, definition, param, isIn, key))
            }
        }
        SortReflectionCreationMembers(collected)
        return collected.ToImmutableArray()
    }

    private func CollectReflectionFactoryMethods(unionDef Type, providerDef Type) ImmutableArray[
        ReflectionUnionCreationMember
    ] {
        let collected = List[ReflectionUnionCreationMember]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let flags = BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly
        let unionArity = if unionDef.IsGenericTypeDefinition {
            unionDef.GetGenericArguments().Length
        } else {
            0
        }
        let queue = Queue[Type]()
        let visited = HashSet[string](StringComparer.Ordinal)
        queue.Enqueue(providerDef)
        visited.Add(MetadataTypeKeys.Of(providerDef))
        while queue.Count > 0 {
            let current = queue.Dequeue()
            let currentDef = if current.IsGenericType && !current.IsGenericTypeDefinition {
                current.GetGenericTypeDefinition()
            } else {
                current
            }
            let currentArgs = if current.IsGenericType && !current.IsGenericTypeDefinition {
                current.GetGenericArguments()
            } else {
                Type.EmptyTypes
            }
            for method in currentDef.GetMethods(flags) {
                if method.Name != CreateMethodName ||
                    !method.IsPublic ||
                    !method.IsStatic ||
                    method.IsGenericMethod ||
                    method.IsGenericMethodDefinition ||
                    IsBadReflectionMember(method) {
                    continue
                }
                let substReturn = SubstituteReflectionTypeInUnionContext(method.ReturnType, currentArgs)
                if !IsReflectionIdentityToUnionDefinition(substReturn, unionDef, unionArity) {
                    continue
                }
                let parameters = method.GetParameters()
                if parameters.Length != 1 {
                    continue
                }
                let param = parameters[0]
                if !IsValidReflectionUnionCreationParameter(param, out var isIn, out var pointeeType) {
                    continue
                }
                let substPointee = SubstituteReflectionTypeInUnionContext(pointeeType, currentArgs)
                let key = MetadataTypeKeys.Of(substPointee)
                let dedupKey = key +
                    "|" +
                    (
                    if isIn {
                        "in"
                    } else {
                        "val"
                    }
                )
                if seen.Add(dedupKey) {
                    collected.Add(ReflectionUnionCreationMember(method, current, param, isIn, key))
                }
            }
            for parent in currentDef.GetInterfaces() {
                let substParent = SubstituteReflectionTypeInUnionContext(parent, currentArgs)
                let pKey = MetadataTypeKeys.Of(substParent)
                if visited.Add(pKey) {
                    queue.Enqueue(substParent)
                }
            }
        }
        SortReflectionCreationMembers(collected)
        return collected.ToImmutableArray()
    }

    private func CollectReflectionTryGetValueMethods(definingType Type) ImmutableArray[ReflectionUnionTryGetMethod] {
        let collected = List[ReflectionUnionTryGetMethod]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        if definingType.IsInterface {
            let queue = Queue[Type]()
            let visited = HashSet[string](StringComparer.Ordinal)
            queue.Enqueue(definingType)
            visited.Add(MetadataTypeKeys.Of(definingType))
            while queue.Count > 0 {
                let current = queue.Dequeue()
                let currentDef = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericTypeDefinition()
                } else {
                    current
                }
                let currentArgs = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericArguments()
                } else {
                    Type.EmptyTypes
                }
                AddReflectionTryGetValueMethodsFromOwner(
                    currentDef,
                    current,
                    current,
                    currentArgs,
                    flags,
                    seen,
                    collected
                )
                for parent in currentDef.GetInterfaces() {
                    let substParent = SubstituteReflectionTypeInUnionContext(parent, currentArgs)
                    let pKey = MetadataTypeKeys.Of(substParent)
                    if visited.Add(pKey) {
                        queue.Enqueue(substParent)
                    }
                }
            }
        } else {
            var current Type? = definingType
            while current != nil && current.FullName != "System.Object" && current.FullName != "System.ValueType" {
                let currentDef = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericTypeDefinition()
                } else {
                    current
                }
                let currentArgs = if current.IsGenericType && !current.IsGenericTypeDefinition {
                    current.GetGenericArguments()
                } else {
                    Type.EmptyTypes
                }
                AddReflectionTryGetValueMethodsFromOwner(currentDef, current, nil, currentArgs, flags, seen, collected)
                current = if currentDef.BaseType is {} rawBase {
                    SubstituteReflectionTypeInUnionContext(rawBase, currentArgs)
                } else {
                    nil
                }
            }
        }
        collected.Sort(
            (left ReflectionUnionTryGetMethod, right ReflectionUnionTryGetMethod) -> string.CompareOrdinal(
                left.OutPointeeTypeKey,
                right.OutPointeeTypeKey
            )
        )
        return collected.ToImmutableArray()
    }

    private func AddReflectionTryGetValueMethodsFromOwner(
        ownerDef Type,
        constructedOwner Type,
        declaringIface Type?,
        ownerArgs[]Type,
        flags BindingFlags,
        seen HashSet[string],
        collected List[ReflectionUnionTryGetMethod]
    ) {
        for method in ownerDef.GetMethods(flags) {
            if method.Name != TryGetValueMethodName ||
                !method.IsPublic ||
                method.IsStatic ||
                method.IsGenericMethod ||
                method.IsGenericMethodDefinition ||
                IsBadReflectionMember(method) {
                continue
            }
            if !IsSystemBooleanReflectionType(method.ReturnType) {
                continue
            }
            let parameters = method.GetParameters()
            if parameters.Length != 1 {
                continue
            }
            let param = parameters[0]
            if !param.ParameterType.IsByRef || !param.IsOut || param.IsIn {
                continue
            }
            if param.ParameterType.GetElementType() is not{} pointeeType {
                continue
            }
            let substPointee = SubstituteReflectionTypeInUnionContext(pointeeType, ownerArgs)
            let key = MetadataTypeKeys.Of(substPointee)
            if seen.Add(key) {
                collected.Add(ReflectionUnionTryGetMethod(method, constructedOwner, declaringIface, param, key))
            }
        }
    }

    private func SubstituteReflectionTypeInUnionContext(type Type, ownerArgs[]Type) Type {
        if ownerArgs.Length == 0 {
            return type
        }
        if type.IsGenericParameter && type.DeclaringMethod == nil {
            let pos = type.GenericParameterPosition
            return if pos >= 0 && pos < ownerArgs.Length {
                ownerArgs[pos]
            } else {
                type
            }
        }
        if type.IsByRef {
            return SubstituteReflectionTypeInUnionContext(type.GetElementType()!!, ownerArgs).MakeByRefType()
        }
        if type.IsPointer {
            return SubstituteReflectionTypeInUnionContext(type.GetElementType()!!, ownerArgs).MakePointerType()
        }
        if type.IsArray {
            let elem = SubstituteReflectionTypeInUnionContext(type.GetElementType()!!, ownerArgs)
            return if type.IsSZArray {
                elem.MakeArrayType()
            } else {
                elem.MakeArrayType(type.GetArrayRank())
            }
        }
        if type.IsGenericType {
            let def = if type.IsGenericTypeDefinition {
                type
            } else {
                type.GetGenericTypeDefinition()
            }
            let rawArgs = type.GetGenericArguments()
            let mapped = [rawArgs.Length]Type
            var changed = false
            for var i = 0; i < rawArgs.Length; i++ {
                mapped[i] = SubstituteReflectionTypeInUnionContext(rawArgs[i], ownerArgs)
                if !object.ReferenceEquals(mapped[i], rawArgs[i]) {
                    changed = true
                }
            }
            if !changed {
                return type
            }
            try {
                return def.MakeGenericType(mapped)
            } catch (Exception) {
                return type
            }
        }
        return type
    }

    private func IsValidReflectionUnionCreationParameter(
        parameter ParameterInfo,
        out isIn bool,
        out pointeeType Type
    ) bool {
        isIn = false
        let paramType = parameter.ParameterType
        if !paramType.IsByRef {
            pointeeType = paramType
            return !parameter.IsOut
        }
        if parameter.IsOut || !HasReflectionIsReadOnlyAttribute(parameter) {
            pointeeType = typeof(object)
            return false
        }
        if paramType.GetElementType() is not{} elem {
            pointeeType = typeof(object)
            return false
        }
        isIn = true
        pointeeType = elem
        return true
    }

    private func HasReflectionIsReadOnlyAttribute(parameter ParameterInfo) bool {
        try {
            for attr in parameter.GetCustomAttributesData() {
                if attr.AttributeType?.FullName == IsReadOnlyAttributeFullName {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
        return false
    }

    private func IsBadReflectionMember(member MemberInfo) bool {
        try {
            for attr in member.GetCustomAttributesData() {
                if attr.AttributeType?.FullName == "System.ObsoleteAttribute" &&
                    attr.ConstructorArguments.Count >= 2 &&
                    attr.ConstructorArguments[1].Value is bool isError &&
                    isError {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
        return false
    }

    private func IsReflectionIdentityToUnionDefinition(candidate Type, unionDef Type, unionArity int32) bool {
        if unionArity == 0 {
            return !candidate.IsGenericType && ClrTypeUtilities.AreSame(candidate, unionDef)
        }
        if !candidate.IsGenericType || candidate.IsGenericTypeDefinition {
            return false
        }
        if !ClrTypeUtilities.AreSame(candidate.GetGenericTypeDefinition(), unionDef) {
            return false
        }
        let args = candidate.GetGenericArguments()
        if args.Length != unionArity {
            return false
        }
        for var i = 0; i < unionArity; i++ {
            if !args[i].IsGenericParameter || args[i].DeclaringMethod != nil || args[i].GenericParameterPosition != i {
                return false
            }
        }
        return true
    }

    private func IsSystemObjectReflectionType(type Type) bool -> !type.IsByRef &&
        !type.IsPointer &&
        !type.IsArray &&
        !type.IsGenericParameter &&
        type.FullName == "System.Object"

    private func IsSystemBooleanReflectionType(type Type) bool -> !type.IsByRef &&
        !type.IsPointer &&
        !type.IsArray &&
        !type.IsGenericParameter &&
        type.FullName == "System.Boolean"

    private func SortReflectionCreationMembers(members List[ReflectionUnionCreationMember]) {
        members.Sort(
            (left ReflectionUnionCreationMember, right ReflectionUnionCreationMember) -> {
                let cmp = string.CompareOrdinal(left.ParameterTypeKey, right.ParameterTypeKey)
                if cmp != 0 {
                    return cmp
                }
                let leftIn = if left.IsInParameter {
                    1
                } else {
                    0
                }
                let rightIn = if right.IsInParameter {
                    1
                } else {
                    0
                }
                return leftIn.CompareTo(rightIn)
            }
        )
    }

    // ---- Handle-backed metadata reader (ADR-0209 parity) ----

    private func ReadMetadataUnionInfo(type MetadataTypeSymbol) MetadataUnionInfo {
        if !HasMetadataAttribute(
            type.Module.Reader,
            type.Module.Reader.GetCustomAttributes(type.Handle),
            AttributeNamespace,
            AttributeName
        ) {
            return EmptyMetadataInfo(type)
        }
        if type.FullName == "System.Object" ||
            type.FullName == "System.ValueType" ||
            type.FullName == "System.Enum" ||
            type.FullName == "System.Delegate" ||
            type.FullName == "System.MulticastDelegate" ||
            type.FullName == "System.Nullable`1" {
            return EmptyMetadataInfo(type)
        }
        let isValueType = type.Kinds.IsValueType
        let unionArity = type.GenericParameters.Length
        var usesMemberProvider = false
        var providerDef MetadataTypeSymbol? = nil
        let reader = type.Module.Reader
        for nestedHandle in reader.GetTypeDefinition(type.Handle).GetNestedTypes() {
            let nested = type.Module.GetTypeSymbol(nestedHandle)
            if nested.Name == MemberProviderInterfaceName {
                let visibility = nested.Attributes & TypeAttributes.VisibilityMask
                if !nested.IsInterface || visibility != TypeAttributes.NestedPublic {
                    return EmptyMetadataInfo(type)
                }
                if nested.GenericParameters.Length != unionArity ||
                    !MetadataImplementsInterfaceDefinition(type, nested) {
                    return EmptyMetadataInfo(type)
                }
                usesMemberProvider = true
                providerDef = nested
                break
            }
        }
        let definingType = providerDef ?? type
        let hasValueGetter = FindMetadataBoolOrObjectPropertyGetter(definingType, ValuePropertyName, expectBool: false)
        if !hasValueGetter {
            return EmptyMetadataInfo(type)
        }
        let creations = if usesMemberProvider {
            CollectMetadataFactoryMethods(type, providerDef!!)
        } else {
            CollectMetadataUnionConstructors(type)
        }
        if creations.IsDefaultOrEmpty {
            return EmptyMetadataInfo(type)
        }
        let hasHasValue = FindMetadataBoolOrObjectPropertyGetter(definingType, HasValuePropertyName, expectBool: true)
        let tryGetMethods = CollectMetadataTryGetValueMethods(definingType)
        return MetadataUnionInfo(
            isUnion: true,
            type,
            isValueType,
            usesMemberProvider,
            providerDef,
            hasHasValue,
            creations,
            tryGetMethods
        )
    }

    private func MetadataImplementsInterfaceDefinition(unionDef MetadataTypeSymbol, ifaceDef MetadataTypeSymbol) bool {
        let unionArity = unionDef.GenericParameters.Length
        let queue = Queue[MetadataTypeSymbol]()
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        queue.Enqueue(unionDef)
        visited.Add(unionDef)
        while queue.Count > 0 {
            let current = queue.Dequeue()
            let reader = current.Module.Reader
            let context = MetadataGenericContext(
                MetadataTypeParameters.CastUp(current.TypeParameters),
                ImmutableArray[TypeSymbol].Empty
            )
            for implHandle in reader.GetTypeDefinition(current.Handle).GetInterfaceImplementations() {
                let impl = reader.GetInterfaceImplementation(implHandle)
                let decoded = current.Module.Decoder.Decode(impl.Interface, context)
                if object.ReferenceEquals(current, unionDef) &&
                    MatchesMetadataInterfaceDefinition(decoded, ifaceDef, unionArity) {
                    return true
                }
                if !object.ReferenceEquals(current, unionDef) &&
                    unionArity == 0 &&
                    MatchesMetadataInterfaceDefinition(decoded, ifaceDef, 0) {
                    return true
                }
                if TryUnwrapMetadataTypeSymbol(decoded) is {} ifaceSym && visited.Add(ifaceSym) {
                    queue.Enqueue(ifaceSym)
                }
            }
            if !current.IsInterface && current.BaseDefinition is {} resolvedBase && resolvedBase.IsResolved {
                if current.Module.Set.GetTypeSymbol(resolvedBase) is {} baseSym && visited.Add(baseSym) {
                    queue.Enqueue(baseSym)
                }
            }
        }
        return false
    }

    private func MatchesMetadataInterfaceDefinition(
        decoded TypeSymbol,
        ifaceDef MetadataTypeSymbol,
        unionArity int32
    ) bool {
        if unionArity == 0 {
            return decoded is MetadataTypeSymbol sym && object.ReferenceEquals(sym, ifaceDef)
        }
        if decoded is ConstructedMetadataTypeSymbol constructed && object.ReferenceEquals(
            constructed.Definition,
            ifaceDef
        ) &&
            constructed.TypeArguments.Length == unionArity {
            for var i = 0; i < unionArity; i++ {
                if constructed.TypeArguments[i] is not TypeParameterSymbol tp ||
                    tp.IsMethodTypeParameter ||
                    tp.Ordinal != i {
                    return false
                }
            }
            return true
        }
        return false
    }

    private func FindMetadataBoolOrObjectPropertyGetter(
        definingType MetadataTypeSymbol,
        propertyName string,
        expectBool bool
    ) bool {
        if definingType.IsInterface {
            let queue = Queue[(Owner MetadataTypeSymbol, TypeArgs ImmutableArray[TypeSymbol])]()
            let visited = HashSet[string](StringComparer.Ordinal)
            queue.Enqueue((definingType, ImmutableArray[TypeSymbol].Empty))
            visited.Add(MetadataTypeKeys.Of(definingType))
            while queue.Count > 0 {
                let (current, currentArgs) = queue.Dequeue()
                if HasMetadataPropertyGetterOnType(current, currentArgs, propertyName, expectBool) {
                    return true
                }
                for (parentDef, parentArgs, parentKey) in GetDirectMetadataInterfacesWithArgs(current, currentArgs) {
                    if visited.Add(parentKey) {
                        queue.Enqueue((parentDef, parentArgs))
                    }
                }
            }
            return false
        }
        var current MetadataTypeSymbol? = definingType
        var currentArgs = ImmutableArray[TypeSymbol].Empty
        let visited = HashSet[string](StringComparer.Ordinal)
        while current is {} currentSym {
            let visitKey = if currentArgs.IsDefaultOrEmpty {
                MetadataTypeKeys.Of(currentSym)
            } else {
                MetadataTypeKeys.Of(ConstructedMetadataTypeSymbol(currentSym, currentArgs))
            }
            if !visited.Add(visitKey) {
                break
            }
            if currentSym.FullName == "System.Object" || currentSym.FullName == "System.ValueType" {
                break
            }
            if HasMetadataPropertyGetterOnType(currentSym, currentArgs, propertyName, expectBool) {
                return true
            }
            if TryGetDirectMetadataBaseWithArgs(currentSym, currentArgs, out var baseDef, out var baseArgs) {
                current = baseDef
                currentArgs = baseArgs
            } else {
                current = nil
            }
        }
        return false
    }

    private func HasMetadataPropertyGetterOnType(
        owner MetadataTypeSymbol,
        ownerArgs ImmutableArray[TypeSymbol],
        propertyName string,
        expectBool bool
    ) bool {
        for prop in owner.Properties {
            if prop.Name != propertyName || prop.Signature.Parameters.Length != 0 || prop.Getter.IsNil {
                continue
            }
            let getter = owner.Module.GetMethodSymbol(prop.Getter)
            if !IsMetadataPublicInstanceMethod(getter) || getter.Signature.Parameters.Length != 0 {
                continue
            }
            if IsBadMetadataMethod(getter) {
                continue
            }
            let substReturn = SubstituteMetadataType(getter.Signature.ReturnType, ownerArgs)
            let returnKey = MetadataTypeKeys.Of(substReturn)
            let matches = if expectBool {
                returnKey == "System.Boolean"
            } else {
                returnKey == "System.Object"
            }
            if matches {
                return true
            }
        }
        return false
    }

    private func CollectMetadataUnionConstructors(type MetadataTypeSymbol) ImmutableArray[MetadataUnionCreationMember] {
        let collected = List[MetadataUnionCreationMember]()
        let seen = HashSet[string](StringComparer.Ordinal)
        for method in type.Methods {
            if method.Name != ".ctor" || !IsMetadataPublicInstanceMethod(method) || IsBadMetadataMethod(method) {
                continue
            }
            let sig = method.Signature
            if sig.Parameters.Length != 1 {
                continue
            }
            if !IsValidMetadataUnionCreationParameter(method, sig.Parameters[0], out var isIn, out var pointeeType) {
                continue
            }
            let key = MetadataTypeKeys.Of(pointeeType)
            let dedupKey = key +
                "|" +
                (
                if isIn {
                    "in"
                } else {
                    "val"
                }
            )
            if seen.Add(dedupKey) {
                collected.Add(MetadataUnionCreationMember(method, isIn, key))
            }
        }
        SortMetadataCreationMembers(collected)
        return collected.ToImmutableArray()
    }

    private func CollectMetadataFactoryMethods(
        unionDef MetadataTypeSymbol,
        providerDef MetadataTypeSymbol
    ) ImmutableArray[MetadataUnionCreationMember] {
        let collected = List[MetadataUnionCreationMember]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let unionArity = unionDef.GenericParameters.Length
        let queue = Queue[(Owner MetadataTypeSymbol, TypeArgs ImmutableArray[TypeSymbol])]()
        let visited = HashSet[string](StringComparer.Ordinal)
        queue.Enqueue((providerDef, ImmutableArray[TypeSymbol].Empty))
        visited.Add(MetadataTypeKeys.Of(providerDef))
        while queue.Count > 0 {
            let (current, currentArgs) = queue.Dequeue()
            for method in current.Methods {
                if method.Name != CreateMethodName ||
                    !IsMetadataPublicStaticMethod(method) ||
                    method.GenericParameters.Parameters.Length != 0 ||
                    IsBadMetadataMethod(method) {
                    continue
                }
                let sig = method.Signature
                if sig.Parameters.Length != 1 {
                    continue
                }
                let substReturn = SubstituteMetadataType(sig.ReturnType, currentArgs)
                if !IsMetadataIdentityToUnionDefinition(substReturn, unionDef, unionArity) {
                    continue
                }
                if !IsValidMetadataUnionCreationParameter(
                    method,
                    sig.Parameters[0],
                    out var isIn,
                    out var pointeeType
                ) {
                    continue
                }
                let substPointee = SubstituteMetadataType(pointeeType, currentArgs)
                let key = MetadataTypeKeys.Of(substPointee)
                let dedupKey = key +
                    "|" +
                    (
                    if isIn {
                        "in"
                    } else {
                        "val"
                    }
                )
                if seen.Add(dedupKey) {
                    collected.Add(MetadataUnionCreationMember(method, isIn, key))
                }
            }
            for (parentDef, parentArgs, parentKey) in GetDirectMetadataInterfacesWithArgs(current, currentArgs) {
                if visited.Add(parentKey) {
                    queue.Enqueue((parentDef, parentArgs))
                }
            }
        }
        SortMetadataCreationMembers(collected)
        return collected.ToImmutableArray()
    }

    private func CollectMetadataTryGetValueMethods(definingType MetadataTypeSymbol) ImmutableArray[
        MetadataUnionTryGetMethod
    ] {
        let collected = List[MetadataUnionTryGetMethod]()
        let seen = HashSet[string](StringComparer.Ordinal)
        if definingType.IsInterface {
            let queue = Queue[(Owner MetadataTypeSymbol, TypeArgs ImmutableArray[TypeSymbol])]()
            let visited = HashSet[string](StringComparer.Ordinal)
            queue.Enqueue((definingType, ImmutableArray[TypeSymbol].Empty))
            visited.Add(MetadataTypeKeys.Of(definingType))
            while queue.Count > 0 {
                let (current, currentArgs) = queue.Dequeue()
                AddMetadataTryGetValueMethodsFromOwner(current, current, currentArgs, seen, collected)
                for (parentDef, parentArgs, parentKey) in GetDirectMetadataInterfacesWithArgs(current, currentArgs) {
                    if visited.Add(parentKey) {
                        queue.Enqueue((parentDef, parentArgs))
                    }
                }
            }
        } else {
            var current MetadataTypeSymbol? = definingType
            var currentArgs = ImmutableArray[TypeSymbol].Empty
            let visited = HashSet[string](StringComparer.Ordinal)
            while current is {} currentSym {
                let visitKey = if currentArgs.IsDefaultOrEmpty {
                    MetadataTypeKeys.Of(currentSym)
                } else {
                    MetadataTypeKeys.Of(ConstructedMetadataTypeSymbol(currentSym, currentArgs))
                }
                if !visited.Add(visitKey) {
                    break
                }
                if currentSym.FullName == "System.Object" || currentSym.FullName == "System.ValueType" {
                    break
                }
                AddMetadataTryGetValueMethodsFromOwner(currentSym, nil, currentArgs, seen, collected)
                if TryGetDirectMetadataBaseWithArgs(currentSym, currentArgs, out var baseDef, out var baseArgs) {
                    current = baseDef
                    currentArgs = baseArgs
                } else {
                    current = nil
                }
            }
        }
        collected.Sort(
            (left MetadataUnionTryGetMethod, right MetadataUnionTryGetMethod) -> string.CompareOrdinal(
                left.OutPointeeTypeKey,
                right.OutPointeeTypeKey
            )
        )
        return collected.ToImmutableArray()
    }

    private func AddMetadataTryGetValueMethodsFromOwner(
        owner MetadataTypeSymbol,
        declaringIface MetadataTypeSymbol?,
        ownerArgs ImmutableArray[TypeSymbol],
        seen HashSet[string],
        collected List[MetadataUnionTryGetMethod]
    ) {
        for method in owner.Methods {
            if method.Name != TryGetValueMethodName ||
                !IsMetadataPublicInstanceMethod(method) ||
                method.GenericParameters.Parameters.Length != 0 ||
                IsBadMetadataMethod(method) {
                continue
            }
            let sig = method.Signature
            if sig.Parameters.Length != 1 || MetadataTypeKeys.Of(sig.ReturnType) != "System.Boolean" {
                continue
            }
            let param = sig.Parameters[0]
            let isOut = (param.Attributes & ParameterAttributes.Out) != 0
            let isIn = (param.Attributes & ParameterAttributes.In) != 0
            let unwrappedType = UnwrapMetadataModifiers(param.Type)
            if unwrappedType is not ByRefTypeSymbol byRef || !isOut || isIn {
                continue
            }
            let substPointee = SubstituteMetadataType(byRef.PointeeType, ownerArgs)
            let key = MetadataTypeKeys.Of(substPointee)
            if seen.Add(key) {
                collected.Add(MetadataUnionTryGetMethod(method, declaringIface, key))
            }
        }
    }

    private func GetDirectMetadataInterfacesWithArgs(
        type MetadataTypeSymbol,
        ownerArgs ImmutableArray[TypeSymbol]
    ) List[(Def MetadataTypeSymbol, Args ImmutableArray[TypeSymbol], Key string)] {
        let result = List[(Def MetadataTypeSymbol, Args ImmutableArray[TypeSymbol], Key string)]()
        let reader = type.Module.Reader
        let contextArgs = if ownerArgs.IsDefaultOrEmpty {
            MetadataTypeParameters.CastUp(type.TypeParameters)
        } else {
            ownerArgs
        }
        let context = MetadataGenericContext(contextArgs, ImmutableArray[TypeSymbol].Empty)
        for implHandle in reader.GetTypeDefinition(type.Handle).GetInterfaceImplementations() {
            let impl = reader.GetInterfaceImplementation(implHandle)
            let decoded = UnwrapMetadataModifiers(type.Module.Decoder.Decode(impl.Interface, context))
            if decoded is ConstructedMetadataTypeSymbol constructed {
                result.Add((constructed.Definition, constructed.TypeArguments, MetadataTypeKeys.Of(decoded)))
            } else if decoded is MetadataTypeSymbol sym {
                result.Add((sym, ImmutableArray[TypeSymbol].Empty, MetadataTypeKeys.Of(decoded)))
            }
        }
        return result
    }

    private func TryGetDirectMetadataBaseWithArgs(
        type MetadataTypeSymbol,
        ownerArgs ImmutableArray[TypeSymbol],
        out baseDef MetadataTypeSymbol?,
        out baseArgs ImmutableArray[TypeSymbol]
    ) bool {
        baseDef = nil
        baseArgs = ImmutableArray[TypeSymbol].Empty
        let baseHandle = type.Module.Reader.GetTypeDefinition(type.Handle).BaseType
        if baseHandle.IsNil {
            return false
        }
        let contextArgs = if ownerArgs.IsDefaultOrEmpty {
            MetadataTypeParameters.CastUp(type.TypeParameters)
        } else {
            ownerArgs
        }
        let context = MetadataGenericContext(contextArgs, ImmutableArray[TypeSymbol].Empty)
        let decoded = UnwrapMetadataModifiers(type.Module.Decoder.Decode(baseHandle, context))
        if decoded is ConstructedMetadataTypeSymbol constructed {
            baseDef = constructed.Definition
            baseArgs = constructed.TypeArguments
            return true
        }
        if decoded is MetadataTypeSymbol sym {
            baseDef = sym
            return true
        }
        return false
    }

    private func SubstituteMetadataType(type TypeSymbol, ownerArgs ImmutableArray[TypeSymbol]) TypeSymbol {
        let unwrapped = UnwrapMetadataModifiers(type)
        if ownerArgs.IsDefaultOrEmpty {
            return unwrapped
        }
        if unwrapped is TypeParameterSymbol tp && !tp.IsMethodTypeParameter {
            return if tp.Ordinal >= 0 && tp.Ordinal < ownerArgs.Length {
                ownerArgs[tp.Ordinal]
            } else {
                unwrapped
            }
        }
        if unwrapped is NullableTypeSymbol nullable {
            let inner = SubstituteMetadataType(nullable.UnderlyingType, ownerArgs)
            return if object.ReferenceEquals(inner, nullable.UnderlyingType) {
                unwrapped
            } else {
                NullableTypeSymbol.Get(inner)
            }
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            var changed = false
            for arg in constructed.TypeArguments {
                let mapped = SubstituteMetadataType(arg, ownerArgs)
                if !object.ReferenceEquals(mapped, arg) {
                    changed = true
                }
                builder.Add(mapped)
            }
            return if changed {
                ConstructedMetadataTypeSymbol(constructed.Definition, builder.MoveToImmutable())
            } else {
                unwrapped
            }
        }
        if unwrapped is MetadataArrayTypeSymbol array {
            let elem = SubstituteMetadataType(array.ElementType, ownerArgs)
            return if object.ReferenceEquals(elem, array.ElementType) {
                unwrapped
            } else {
                MetadataArrayTypeSymbol(elem, array.IsVector)
            }
        }
        if unwrapped is RectangularArrayTypeSymbol rect {
            let elem = SubstituteMetadataType(rect.ElementType, ownerArgs)
            return if object.ReferenceEquals(elem, rect.ElementType) {
                unwrapped
            } else {
                RectangularArrayTypeSymbol.Get(elem, rect.Rank)
            }
        }
        if unwrapped is PointerTypeSymbol ptr {
            let pointee = SubstituteMetadataType(ptr.PointeeType, ownerArgs)
            return if object.ReferenceEquals(pointee, ptr.PointeeType) {
                unwrapped
            } else {
                PointerTypeSymbol.Get(pointee)
            }
        }
        if unwrapped is ByRefTypeSymbol byRef {
            let pointee = SubstituteMetadataType(byRef.PointeeType, ownerArgs)
            return if object.ReferenceEquals(pointee, byRef.PointeeType) {
                unwrapped
            } else {
                ByRefTypeSymbol.Get(pointee)
            }
        }
        return unwrapped
    }

    private func IsValidMetadataUnionCreationParameter(
        method MetadataMethodSymbol,
        param MetadataParameter,
        out isIn bool,
        out pointeeType TypeSymbol
    ) bool {
        isIn = false
        let isOut = (param.Attributes & ParameterAttributes.Out) != 0
        let unwrappedType = UnwrapMetadataModifiers(param.Type)
        if unwrappedType is not ByRefTypeSymbol byRef {
            pointeeType = unwrappedType
            return !isOut
        }
        if isOut || !HasMetadataParameterIsReadOnlyAttribute(method, param.Ordinal + 1) {
            pointeeType = TypeSymbol.Object
            return false
        }
        isIn = true
        pointeeType = UnwrapMetadataModifiers(byRef.PointeeType)
        return true
    }

    private func HasMetadataParameterIsReadOnlyAttribute(method MetadataMethodSymbol, sequenceNumber int32) bool {
        let reader = method.Owner.Module.Reader
        for paramHandle in reader.GetMethodDefinition(method.Handle).GetParameters() {
            let paramRow = reader.GetParameter(paramHandle)
            if paramRow.SequenceNumber == sequenceNumber {
                return HasMetadataAttribute(
                    reader,
                    reader.GetCustomAttributes(paramHandle),
                    IsReadOnlyAttributeNamespace,
                    IsReadOnlyAttributeName
                )
            }
        }
        return false
    }

    private func IsBadMetadataMethod(method MetadataMethodSymbol) bool {
        let reader = method.Owner.Module.Reader
        for attrHandle in reader.GetCustomAttributes(method.Handle) {
            let attr = reader.GetCustomAttribute(attrHandle)
            if !IsMetadataAttributeName(reader, attr, "System", "ObsoleteAttribute") {
                continue
            }
            if !HasTwoArgumentAttributeCtor(reader, attr) {
                continue
            }
            let blob = reader.GetBlobBytes(attr.Value)
            if IsObsoleteErrorBlob(blob) {
                return true
            }
        }
        return false
    }

    private func HasTwoArgumentAttributeCtor(reader MetadataReader, attribute CustomAttribute) bool {
        var sigHandle = default(BlobHandle)
        if attribute.Constructor.Kind == HandleKind.MemberReference {
            sigHandle = reader.GetMemberReference(cast[MemberReferenceHandle](attribute.Constructor)).Signature
        } else if attribute.Constructor.Kind == HandleKind.MethodDefinition {
            sigHandle = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attribute.Constructor)).Signature
        } else {
            return false
        }
        let sigReader = reader.GetBlobReader(sigHandle)
        if sigReader.RemainingBytes < 2 {
            return false
        }
        let callingConvention = sigReader.ReadByte()
        if (callingConvention & 0x10) != 0 {
            let _ = sigReader.ReadCompressedInteger()
        }
        return sigReader.ReadCompressedInteger() == 2
    }

    private func IsObsoleteErrorBlob(blob[]uint8) bool {
        if blob.Length < 5 || blob[0] != 1 || blob[1] != 0 {
            return false
        }
        var pos = 2
        if !SkipSerString(blob, &pos) {
            return false
        }
        return pos < blob.Length && blob[pos] != 0
    }

    private func SkipSerString(blob[]uint8, ref pos int32) bool {
        if pos >= blob.Length {
            return false
        }
        if blob[pos] == 0xFF {
            pos++
            return true
        }
        let first = blob[pos]
        var len int32 = 0
        if (first & 0x80) == 0 {
            len = int32(first)
            pos++
        } else if (first & 0xC0) == 0x80 {
            if pos + 2 > blob.Length {
                return false
            }
            len = (int32(first & 0x3F) << 8) | int32(blob[pos + 1])
            pos += 2
        } else if (first & 0xE0) == 0xC0 {
            if pos + 4 > blob.Length {
                return false
            }
            len = (int32(first & 0x1F) << 24) |
            (int32(blob[pos + 1]) << 16) |
            (int32(blob[pos + 2]) << 8) |
            int32(blob[pos + 3])
            pos += 4
        } else {
            return false
        }
        if pos + len > blob.Length {
            return false
        }
        pos += len
        return true
    }

    private func IsMetadataIdentityToUnionDefinition(
        candidate TypeSymbol,
        unionDef MetadataTypeSymbol,
        unionArity int32
    ) bool {
        let unwrapped = UnwrapMetadataModifiers(candidate)
        if unionArity == 0 {
            return unwrapped is MetadataTypeSymbol sym && object.ReferenceEquals(sym, unionDef)
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed && object.ReferenceEquals(
            constructed.Definition,
            unionDef
        ) &&
            constructed.TypeArguments.Length == unionArity {
            for var i = 0; i < unionArity; i++ {
                if constructed.TypeArguments[i] is not TypeParameterSymbol tp ||
                    tp.IsMethodTypeParameter ||
                    tp.Ordinal != i {
                    return false
                }
            }
            return true
        }
        return false
    }

    private func TryUnwrapMetadataTypeSymbol(type TypeSymbol) MetadataTypeSymbol? {
        let unwrapped = UnwrapMetadataModifiers(type)
        if unwrapped is MetadataTypeSymbol sym {
            return sym
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition
        }
        return nil
    }

    private func UnwrapMetadataModifiers(type TypeSymbol) TypeSymbol {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            current = modified.Unmodified
        }
        return current
    }

    private func IsMetadataPublicInstanceMethod(method MetadataMethodSymbol) bool -> (
        method.Flags & MethodAttributes.MemberAccessMask
    ) == MethodAttributes.Public &&
        (method.Flags & MethodAttributes.Static) == 0

    private func IsMetadataPublicStaticMethod(method MetadataMethodSymbol) bool -> (
        method.Flags & MethodAttributes.MemberAccessMask
    ) == MethodAttributes.Public &&
        (method.Flags & MethodAttributes.Static) != 0

    private func HasMetadataAttribute(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection,
        expectedNamespace string,
        expectedName string
    ) bool {
        for handle in attributes {
            let attr = reader.GetCustomAttribute(handle)
            if IsMetadataAttributeName(reader, attr, expectedNamespace, expectedName) {
                return true
            }
        }
        return false
    }

    private func IsMetadataAttributeName(
        reader MetadataReader,
        attribute CustomAttribute,
        expectedNamespace string,
        expectedName string
    ) bool {
        if attribute.Constructor.Kind == HandleKind.MemberReference {
            let ctor = reader.GetMemberReference(cast[MemberReferenceHandle](attribute.Constructor))
            if ctor.Parent.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(cast[TypeReferenceHandle](ctor.Parent))
                return reader.GetString(tr.Namespace) == expectedNamespace && reader.GetString(tr.Name) == expectedName
            }
            if ctor.Parent.Kind == HandleKind.TypeDefinition {
                let td = reader.GetTypeDefinition(cast[TypeDefinitionHandle](ctor.Parent))
                return reader.GetString(td.Namespace) == expectedNamespace && reader.GetString(td.Name) == expectedName
            }
            return false
        }
        if attribute.Constructor.Kind == HandleKind.MethodDefinition {
            let md = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attribute.Constructor))
            let td = reader.GetTypeDefinition(md.GetDeclaringType())
            return reader.GetString(td.Namespace) == expectedNamespace && reader.GetString(td.Name) == expectedName
        }
        return false
    }

    private func SortMetadataCreationMembers(members List[MetadataUnionCreationMember]) {
        members.Sort(
            (left MetadataUnionCreationMember, right MetadataUnionCreationMember) -> {
                let cmp = string.CompareOrdinal(left.ParameterTypeKey, right.ParameterTypeKey)
                if cmp != 0 {
                    return cmp
                }
                let leftIn = if left.IsInParameter {
                    1
                } else {
                    0
                }
                let rightIn = if right.IsInParameter {
                    1
                } else {
                    0
                }
                return leftIn.CompareTo(rightIn)
            }
        )
    }

    private func IsMetadataException(exception Exception) bool -> exception is FileNotFoundException ||
        exception is FileLoadException ||
        exception is BadImageFormatException ||
        exception is TypeLoadException ||
        exception is NotSupportedException ||
        exception is InvalidOperationException
}
