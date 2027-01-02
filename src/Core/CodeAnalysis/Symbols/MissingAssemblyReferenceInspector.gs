// <copyright file="MissingAssemblyReferenceInspector.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

/// Identifies a type and assembly referenced by imported metadata that is absent from the compilation's references (#6425).
internal data struct MissingAssemblyReferenceInfo(TypeName string, AssemblyName string) { }

/// Inspects imported CLR PE metadata to locate the exact missing type and assembly identity
/// when binding encounters an unreferenced transitive assembly (#6425).
internal shared class MissingAssemblyReferenceInspector {
    private const MaxHierarchyTraversalDepth int32 = 64

    internal func HasImplementationCoreSurface(reader MetadataReader, module MetadataModule?, allowInternal bool) bool {
        let scanner = MissingTypeSignatureScanner(nil, implementationCoreOnly: true)
        for handle in reader.TypeDefinitions {
            if !IsSurfaceType(reader, handle, allowInternal) {
                continue
            }
            let type = reader.GetTypeDefinition(handle)
            let derivable = (type.Attributes & TypeAttributes.Sealed) == 0
            if scanner.InspectEntity(reader, type.BaseType) ||
                HasCoreConstraints(reader, module, scanner, type.GetGenericParameters()) ||
                HasCoreAttributes(reader, module, scanner, type.GetCustomAttributes()) {
                return true
            }
            for ifaceHandle in type.GetInterfaceImplementations() {
                let iface = reader.GetInterfaceImplementation(ifaceHandle)
                if scanner.InspectEntity(reader, iface.Interface) ||
                    HasCoreAttributes(reader, module, scanner, iface.GetCustomAttributes()) {
                    return true
                }
            }
            for methodHandle in type.GetMethods() {
                let method = reader.GetMethodDefinition(methodHandle)
                if !IsMethodVisibleInMetadata(method.Attributes, allowInternal, derivable) {
                    continue
                }
                if TryFirstMissing(method.DecodeSignature(scanner, 0), out _) ||
                    HasCoreConstraints(reader, module, scanner, method.GetGenericParameters()) ||
                    HasCoreAttributes(reader, module, scanner, method.GetCustomAttributes()) {
                    return true
                }
                for parameter in method.GetParameters() {
                    if HasCoreAttributes(
                        reader,
                        module,
                        scanner,
                        reader.GetParameter(parameter).GetCustomAttributes()
                    ) {
                        return true
                    }
                }
            }
            for fieldHandle in type.GetFields() {
                let field = reader.GetFieldDefinition(fieldHandle)
                if IsFieldVisibleInMetadata(field.Attributes, allowInternal, derivable) &&
                    (
                        field.DecodeSignature(scanner, 0) != nil ||
                            HasCoreAttributes(reader, module, scanner, field.GetCustomAttributes())
                    ) {
                    return true
                }
            }
            for propertyHandle in type.GetProperties() {
                let property = reader.GetPropertyDefinition(propertyHandle)
                let access = property.GetAccessors()
                if AreAccessorsVisibleInMetadata(reader, access.Getter, access.Setter, allowInternal, derivable) &&
                    (
                        TryFirstMissing(property.DecodeSignature(scanner, 0), out _) ||
                            HasCoreAttributes(reader, module, scanner, property.GetCustomAttributes())
                    ) {
                    return true
                }
            }
            for eventHandle in type.GetEvents() {
                let event_ = reader.GetEventDefinition(eventHandle)
                let access = event_.GetAccessors()
                if AreAccessorsVisibleInMetadata(reader, access.Adder, access.Remover, allowInternal, derivable) &&
                    (
                        scanner.InspectEntity(reader, event_.Type) ||
                            HasCoreAttributes(reader, module, scanner, event_.GetCustomAttributes())
                    ) {
                    return true
                }
            }
        }
        return HasCoreAttributes(reader, module, scanner, reader.GetAssemblyDefinition().GetCustomAttributes()) ||
            HasCoreAttributes(reader, module, scanner, reader.GetModuleDefinition().GetCustomAttributes())
    }

    private func IsSurfaceType(reader MetadataReader, handle TypeDefinitionHandle, allowInternal bool) bool {
        var current = handle
        while !current.IsNil {
            let definition = reader.GetTypeDefinition(current)
            if reader.StringComparer.Equals(definition.Name, "<Module>") {
                return false
            }
            let visibility = definition.Attributes & TypeAttributes.VisibilityMask
            let parent = definition.GetDeclaringType()
            let derived = !parent.IsNil && (reader.GetTypeDefinition(parent).Attributes & TypeAttributes.Sealed) == 0
            if visibility != TypeAttributes.Public &&
                visibility != TypeAttributes.NestedPublic &&
                !(
                    derived &&
                        (visibility == TypeAttributes.NestedFamily || visibility == TypeAttributes.NestedFamORAssem)
                ) &&
                !(
                    allowInternal &&
                        (
                            visibility == TypeAttributes.NotPublic ||
                                visibility == TypeAttributes.NestedAssembly ||
                                visibility == TypeAttributes.NestedFamORAssem ||
                                (derived && visibility == TypeAttributes.NestedFamANDAssem)
                        )
                ) {
                return false
            }
            current = parent
        }
        return true
    }

    private func HasCoreConstraints(
        reader MetadataReader,
        module MetadataModule?,
        scanner MissingTypeSignatureScanner,
        parameters GenericParameterHandleCollection
    ) bool {
        for handle in parameters {
            let parameter = reader.GetGenericParameter(handle)
            if HasCoreAttributes(reader, module, scanner, parameter.GetCustomAttributes()) {
                return true
            }
            for constraintHandle in parameter.GetConstraints() {
                let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                if scanner.InspectEntity(reader, constraint.Type) ||
                    HasCoreAttributes(reader, module, scanner, constraint.GetCustomAttributes()) {
                    return true
                }
            }
        }
        return false
    }

    private func HasCoreAttributes(
        reader MetadataReader,
        module MetadataModule?,
        scanner MissingTypeSignatureScanner,
        attributes CustomAttributeHandleCollection
    ) bool {
        for handle in attributes {
            let attr = reader.GetCustomAttribute(handle)
            if attr.Constructor.Kind == HandleKind.MemberReference {
                let ctor = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                if scanner.InspectEntity(reader, ctor.Parent) ||
                    TryFirstMissing(ctor.DecodeMethodSignature(scanner, 0), out _) {
                    return true
                }
            } else if attr.Constructor.Kind == HandleKind.MethodDefinition {
                let ctor = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attr.Constructor))
                if TryFirstMissing(ctor.DecodeSignature(scanner, 0), out _) ||
                    HasCoreLocalBase(reader, scanner, ctor.GetDeclaringType()) {
                    return true
                }
            }
            if module != nil {
                var serializedCoreName = false
                try {
                    let value = attr.DecodeValue(
                        MetadataCustomAttributeTypeProvider(
                            module,
                            (name TypeName) -> {
                                if HasCoreSerializedName(name) {
                                    serializedCoreName = true
                                }
                            }
                        )
                    )
                    for arg in value.FixedArguments {
                        if IsCoreAttributeArgument(arg.Type, arg.Value) {
                            return true
                        }
                    }
                    for arg in value.NamedArguments {
                        if IsCoreAttributeArgument(arg.Type, arg.Value) {
                            return true
                        }
                    }
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) ||
                    ex is InvalidOperationException ||
                    ex is ArgumentException {
                    // Other unresolved dependencies are reported by their own use-site checks.
                }
                if serializedCoreName {
                    return true
                }
            }
        }
        return false
    }

    private func HasCoreLocalBase(
        reader MetadataReader,
        scanner MissingTypeSignatureScanner,
        owner TypeDefinitionHandle
    ) bool {
        var next EntityHandle = owner
        for var depth = 0;
            depth < MaxHierarchyTraversalDepth && next.Kind == HandleKind.TypeDefinition && !next.IsNil;
            depth++ {
            next = reader.GetTypeDefinition(cast[TypeDefinitionHandle](next)).BaseType
        }
        return scanner.InspectEntity(reader, next)
    }

    private func HasCoreSerializedName(root TypeName) bool {
        let work = Stack[TypeName]()
        work.Push(root)
        while work.Count > 0 {
            let name = work.Pop()
            if string.Equals(name.AssemblyName?.Name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) {
                return true
            }
            if name.IsConstructedGenericType {
                work.Push(name.GetGenericTypeDefinition())
                for argument in name.GetGenericArguments() {
                    work.Push(argument)
                }
            } else if name.IsPointer || name.IsByRef || name.IsSZArray || name.IsVariableBoundArrayType {
                work.Push(name.GetElementType())
            }
        }
        return false
    }

    private func IsCoreAttributeArgument(type TypeSymbol?, value object?) bool {
        if IsCoreAttributeType(type) || IsCoreAttributeType(value as TypeSymbol) {
            return true
        }
        if value is ImmutableArray[CustomAttributeTypedArgument[TypeSymbol?]]elements && !elements.IsDefault {
            for item in elements {
                if IsCoreAttributeArgument(item.Type, item.Value) {
                    return true
                }
            }
        }
        return false
    }

    private func IsCoreAttributeType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if type is MetadataTypeSymbol definition {
            return ReferenceResolver.IsImplementationCore(definition.Module.Identity)
        }
        if type is ConstructedMetadataTypeSymbol constructed &&
            ReferenceResolver.IsImplementationCore(constructed.Definition.Module.Identity) {
            return true
        }
        for part in MetadataTypeKeys.Parts(type) {
            if IsCoreAttributeType(part) {
                return true
            }
        }
        return false
    }

    /// Inspects an unloadable C# 14/15 extension-block skeleton member (method or property)
    /// against its declaring grouping type's PE metadata (#6425).
    internal func TryFindMissingExtensionBlockMemberReference(
        member ImportedUnavailableExtensionBlockMember,
        references ReferenceResolver?,
        callArgCount int32,
        explicitTypeArgCount int32,
        exactArityOnly bool,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !TryOpenTypeDefinition(UnwrapDefinition(member.GroupingType), out var peReader, out var reader, out _) {
            return false
        }
        using let _ = peReader
        let scanner = MissingTypeSignatureScanner(references)
        let row = member.MetadataToken & 0x00FFFFFF
        try {
            if member.IsProperty {
                if (member.MetadataToken & 0xFF000000) != 0x17000000 ||
                    row <= 0 ||
                    row > reader.GetTableRowCount(TableIndex.Property) {
                    return false
                }
                let propDef = reader.GetPropertyDefinition(MetadataTokens.PropertyDefinitionHandle(row))
                let sig = propDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                if callArgCount < 0 {
                    return sig.ParameterTypes.Length == 0 && TryFirstMissing(sig, out info)
                }
                if sig.ParameterTypes.Length > 0 &&
                    IndexerArityAcceptsCall(reader, propDef.GetAccessors(), sig.ParameterTypes.Length, callArgCount) &&
                    TryFirstMissing(sig, out info) {
                    return true
                }
                return false
            }
            if (member.MetadataToken & 0xFF000000) != 0x06000000 ||
                row <= 0 ||
                row > reader.GetTableRowCount(TableIndex.MethodDef) {
                return false
            }
            let methodDef = reader.GetMethodDefinition(MetadataTokens.MethodDefinitionHandle(row))
            return TryInspectMethodMissingAndArity(
                reader,
                methodDef,
                scanner,
                references,
                callArgCount,
                explicitTypeArgCount,
                parameterOffset: 0,
                exactArityOnly: exactArityOnly,
                out info
            )
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    /// Inspects raw PE metadata to determine whether [`property`](paramref) is an indexed
    /// property (parameter count > 0) without resolving parameter or return types (#6425).
    internal func IsIndexedPropertyInMetadata(property PropertyInfo?) bool {
        if property == nil || property.DeclaringType is not{} declaringType {
            return false
        }
        try {
            let token = property.MetadataToken
            if (token & 0xFF000000) != 0x17000000 {
                return false
            }
            if !TryOpenTypeDefinition(UnwrapDefinition(declaringType), out var peReader, out var reader, out _) {
                return false
            }
            using let _ = peReader
            let row = token & 0x00FFFFFF
            if row <= 0 || row > reader.GetTableRowCount(TableIndex.Property) {
                return false
            }
            let propDef = reader.GetPropertyDefinition(MetadataTokens.PropertyDefinitionHandle(row))
            let sig = propDef.DecodeSignature[string?, int32](SuspensionContextTypeNameProvider.Instance, 0)
            return sig.ParameterTypes.Length > 0
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is InvalidOperationException ||
            ex is NotSupportedException {
            return false
        }
    }

    /// Finds a missing assembly reference along [`type`](paramref)'s base-class chain,
    /// implemented interfaces, or generic arguments (memoized per resolver and type).
    internal func TryFindMissingHierarchyReference(
        type Type?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil {
            return false
        }
        if references != nil && references.MissingHierarchyCache.TryGetValue(type, out var cached) {
            if cached is {} foundCached {
                info = foundCached
                return true
            }
            return false
        }
        let found = TryFindMissingHierarchyReferenceCore(
            type,
            references,
            HashSet[Type](ReferenceEqualityComparer.Instance),
            HashSet[Type](ReferenceEqualityComparer.Instance),
            depth: 0,
            out info
        )
        if references != nil {
            references.MissingHierarchyCache.TryAdd(
                type,
                if found { info } else { default(MissingAssemblyReferenceInfo?) }
            )
        }
        return found
    }

    /// Finds a missing assembly reference for [`memberName`](paramref) on [`type`](paramref).
    /// When [`callArgCount`](paramref) is non-negative, inspects accessible unloadable methods
    /// (or `.ctor`) whose arity accepts the call (plus fields/properties when
    /// [`includeDataMembers`](paramref) is true); otherwise inspects accessible properties,
    /// fields, methods, and events. When [`maxLevel`](paramref) is non-null, stops after that level.
    internal func TryFindMissingMemberReference(
        type Type?,
        memberName string,
        isStatic bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        canAccessInternalsOf((Type?) -> bool)? = nil,
        canAccessProtectedOf((Type?) -> bool)? = nil,
        callArgCount int32 = -1,
        explicitTypeArgCount int32 = 0,
        checkHierarchy bool = true,
        maxLevel Type? = nil,
        exactArityOnly bool = false,
        includeDataMembers bool = false
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil || string.IsNullOrEmpty(memberName) {
            return false
        }
        let isConstructor = string.Equals(memberName, ".ctor", StringComparison.Ordinal)
        let effectiveMaxLevel = if isConstructor { type } else { maxLevel }
        let includeInterfaces = !isStatic &&
            !isConstructor &&
            (
                effectiveMaxLevel == nil ||
                    effectiveMaxLevel.IsInterface ||
                    (type.IsInterface && !ClrTypeUtilities.AreSame(type, effectiveMaxLevel))
            )
        for level in CollectHierarchyLevels(type, includeInterfaces, effectiveMaxLevel) {
            let allowInternal = canAccessInternalsOf?(level) ?? false
            let allowProtected = canAccessProtectedOf?(level) ?? false
            if TryFindMissingDeclaredMemberReference(
                level,
                memberName,
                isStatic,
                allowInternal,
                allowProtected,
                references,
                callArgCount,
                explicitTypeArgCount,
                exactArityOnly,
                includeDataMembers,
                out info
            ) {
                return true
            }
        }
        return checkHierarchy && TryFindMissingHierarchyReference(type, references, out info)
    }

    /// Finds a missing assembly reference on an accessible unloadable instance indexer of
    /// [`clrType`](paramref) whose arity accepts [`indexArgCount`](paramref) (#6425).
    internal func TryFindMissingIndexerReference(
        clrType Type?,
        indexArgCount int32,
        canAccessInternalsOf((Type?) -> bool)?,
        fromDerivedType bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        maxLevel Type? = nil
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if clrType == nil || indexArgCount <= 0 {
            return false
        }
        let includeInterfaces = maxLevel == nil || (clrType.IsInterface && !ClrTypeUtilities.AreSame(clrType, maxLevel))
        let scanner = MissingTypeSignatureScanner(references)
        for level in CollectHierarchyLevels(clrType, includeInterfaces, maxLevel) {
            let allowInternal = canAccessInternalsOf?(level) ?? false
            let flags = ClrMemberVisibility.Widen(
                BindingFlags.Public | BindingFlags.Instance,
                allowInternal || fromDerivedType
            )
            let unavailable = ClrTypeUtilities.GetUnavailableDeclaredProperties(level, flags)
            if unavailable.Length == 0 ||
                !TryOpenTypeDefinition(UnwrapDefinition(level), out var peReader, out var reader, out _) {
                continue
            }
            using let owned = peReader
            for up in unavailable {
                let visible = if fromDerivedType {
                    ClrMemberVisibility.GetDerivedVisibleGetter(up, allowInternal) != nil ||
                        ClrMemberVisibility.GetDerivedVisibleSetter(up, allowInternal) != nil
                } else {
                    ClrMemberVisibility.IsVisible(up, allowInternal)
                }
                if !visible {
                    continue
                }
                try {
                    let token = up.MetadataToken
                    let row = token & 0x00FFFFFF
                    if (token & 0xFF000000) != 0x17000000 || row <= 0 || row > reader.PropertyDefinitions.Count {
                        continue
                    }
                    let propDef = reader.GetPropertyDefinition(MetadataTokens.PropertyDefinitionHandle(token))
                    let accessors = propDef.GetAccessors()
                    if !AccessorsMatchStatic(reader, accessors.Getter, accessors.Setter, isStatic: false) {
                        continue
                    }
                    let sig = propDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                    if sig.ParameterTypes.Length == 0 || !TryFirstMissing(sig, out var missingInProp) {
                        continue
                    }
                    if IndexerArityAcceptsCall(reader, accessors, sig.ParameterTypes.Length, indexArgCount) {
                        info = missingInProp
                        return true
                    }
                } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                    /* Continue looking for a missing reference without this indexer signature. */
                }
            }
        }
        return false
    }

    /// Finds an accessible unloadable `[Extension]` method named [`methodName`](paramref) on
    /// [`holderType`](paramref) whose arity accepts [`callArgCount`](paramref) non-receiver arguments (#6425).
    internal func TryFindMissingExtensionMethodReference(
        holderType Type?,
        methodName string,
        receiverClrType Type?,
        callArgCount int32,
        explicitTypeArgCount int32,
        allowInternal bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        exactArityOnly bool = false
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if holderType == nil || string.IsNullOrEmpty(methodName) {
            return false
        }
        if !HasCachedUnavailableCallable(holderType, methodName, isStatic: true, allowInternal, allowProtected: false) {
            return false
        }
        let def = UnwrapDefinition(holderType)
        if !TryOpenTypeDefinition(def, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let scanner = MissingTypeSignatureScanner(references)
        let receiverResolver = ConcreteReceiverTypeResolver(def.Assembly, references)
        try {
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                if !MetadataMemberNameMatches(reader, holderType, methodDef.Name, methodName) ||
                    (methodDef.Attributes & MethodAttributes.Static) == 0 ||
                    !IsMethodVisibleInMetadata(methodDef.Attributes, allowInternal, allowProtected: false) ||
                    !HasAttributeInMetadata(
                        reader,
                        methodDef.GetCustomAttributes(),
                        "System.Runtime.CompilerServices",
                        "ExtensionAttribute"
                    ) {
                    continue
                }
                if !TryInspectMethodMissingAndArity(
                    reader,
                    methodDef,
                    scanner,
                    references,
                    callArgCount,
                    explicitTypeArgCount,
                    parameterOffset: 1,
                    exactArityOnly,
                    out var candidateInfo
                ) {
                    continue
                }
                if receiverClrType != nil &&
                    IsExtensionReceiverProvablyIncompatible(methodDef, receiverResolver, receiverClrType, references) {
                    continue
                }
                info = candidateInfo
                return true
            }
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            /* Continue looking for missing references in the remaining extension candidates. */
        }
        return false
    }

    private func IsExtensionReceiverProvablyIncompatible(
        methodDef MethodDefinition,
        receiverResolver ConcreteReceiverTypeResolver,
        receiverClrType Type,
        references ReferenceResolver?
    ) bool {
        if receiverClrType.ContainsGenericParameters || ClrTypeUtilities.AreSame(receiverClrType, typeof(object)) {
            return false
        }
        try {
            let sig = methodDef.DecodeSignature[Type?, int32](receiverResolver, 0)
            if sig.ParameterTypes.Length == 0 {
                return false
            }
            let param0 = sig.ParameterTypes[0]
            if param0 == nil || param0.ContainsGenericParameters || param0.IsGenericParameter || param0.IsInterface {
                return false
            }
            if ClrOverloadResolution.ClassifyImplicit(param0, receiverClrType) !=
            ClrOverloadResolution.ImplicitConversionKind.None {
                return false
            }
            return !TryFindMissingHierarchyReference(receiverClrType, references, out _)
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    /// Checks whether any generic parameter constraint on [`openDefinition`](paramref) requires a type
    /// from an unreferenced assembly, using a reflection fast path so healthy generics open no PE metadata (#6425).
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
                            if IsUnreferencedType(constraint, references) {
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
        if type == nil ||
            !TryOpenTypeDefinition(UnwrapDefinition(type), out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        return TryFindMissingConstraintInGenericParameters(reader, typeDef.GetGenericParameters(), references, out info)
    }

    /// Finds a missing assembly reference in the generic type-parameter constraints of [`method`](paramref).
    internal func TryFindMissingGenericConstraintReference(
        method MethodInfo?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        let declaringType = method?.DeclaringType
        if method == nil ||
            declaringType == nil ||
            !TryOpenTypeDefinition(UnwrapDefinition(declaringType), out var peReader, out var reader, out _) {
            return false
        }
        using let owned = peReader
        try {
            let token = method.MetadataToken
            let row = token & 0x00FFFFFF
            if (token & 0xFF000000) != 0x06000000 || row <= 0 || row > reader.MethodDefinitions.Count {
                return false
            }
            let methodDef = reader.GetMethodDefinition(MetadataTokens.MethodDefinitionHandle(token))
            return TryFindMissingConstraintInGenericParameters(
                reader,
                methodDef.GetGenericParameters(),
                references,
                out info
            )
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    internal func TryExtractAssemblyNameFromException(ex Exception, out assemblyName string) bool {
        assemblyName = string.Empty
        let message = ex.Message
        if !string.IsNullOrEmpty(message) {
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
        }
        if ex is FileNotFoundException fnf && fnf.FileName is {} fileName && !string.IsNullOrEmpty(fileName) {
            assemblyName = fileName
            return true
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
        if !TryReadTypeReferenceIdentity(reader, handle, out var fullName, out var asmRefHandle) {
            return false
        }
        var identity = AssemblyIdentity.FromReference(reader.GetAssemblyReference(asmRefHandle))
        if references != nil && references.TryResolveAssemblyTypeReference(identity.Name, fullName, out _) {
            return false
        }
        if references != nil &&
            TryFollowExportedTypeForwarder(identity.Name, fullName, references, out var forwardedIdentity) {
            identity = forwardedIdentity
        }
        info = MissingAssemblyReferenceInfo(fullName, identity.ToString())
        return true
    }

    private func IsUnreferencedType(type Type, references ReferenceResolver?) bool {
        if references == nil || !references.IsUnreferencedAssembly(type.Assembly) {
            return false
        }
        if references.IsHostFallback(type) && references.TargetsDownlevelFramework() {
            return false
        }
        let def = UnwrapDefinition(type)
        let fullName = def.FullName
        if string.IsNullOrEmpty(fullName) {
            return false
        }
        // Built-in TypeSymbol.ClrType values (e.g. typeof(int32)) are live-runtime types
        // from System.Private.CoreLib; treat them as referenced whenever the target
        // reference pack resolves the type (e.g. via System.Runtime) (#6425).
        if object.ReferenceEquals(def.Assembly, typeof(object).Assembly) &&
            references.TryResolveType(fullName, requireExternalVisibility: false, out _) {
            return false
        }
        if def.Assembly.GetName().Name is {} simpleName &&
            references.TryResolveAssemblyTypeReference(simpleName, fullName, out _) {
            return false
        }
        return true
    }

    private func CollectHierarchyLevels(ownerType Type, includeInterfaces bool, maxLevel Type? = nil) List[Type] {
        let levels = List[Type]()
        let visited = HashSet[Type](ReferenceEqualityComparer.Instance)
        for var cur Type? = ownerType; cur != nil && visited.Add(cur); cur = ClrTypeUtilities.SafeGetBaseType(cur) {
            levels.Add(cur)
            if maxLevel != nil && ClrTypeUtilities.AreSame(cur, maxLevel) {
                break
            }
        }
        if includeInterfaces {
            for iface in ClrTypeUtilities.SafeGetInterfaces(ownerType) {
                if visited.Add(iface) {
                    levels.Add(iface)
                }
            }
        }
        return levels
    }

    private func MetadataMemberNameMatches(
        reader MetadataReader,
        declaringType Type,
        rawHandle StringHandle,
        emittedName string
    ) bool -> reader
        .StringComparer
        .Equals(rawHandle, emittedName) ||
        ClrTypeUtilities.EmittedMemberNameMatchesRaw(declaringType, reader.GetString(rawHandle), emittedName)

    private func HasCachedUnavailableCallable(
        type Type,
        memberName string,
        isStatic bool,
        allowInternal bool,
        allowProtected bool
    ) bool {
        let flags = ClrMemberVisibility.Widen(
            BindingFlags.Public | (if isStatic { BindingFlags.Static } else { BindingFlags.Instance }),
            allowInternal || allowProtected
        )
        if string.Equals(memberName, ".ctor", StringComparison.Ordinal) {
            for c in ClrTypeUtilities.GetUnavailableDeclaredConstructors(type, flags) {
                if ClrMemberVisibility.IsVisible(c, allowInternal) ||
                    (allowProtected && ClrMemberVisibility.IsVisibleFromDerived(c, allowInternal)) {
                    return true
                }
            }
            return false
        }
        for m in ClrTypeUtilities.GetUnavailableDeclaredMethods(type, flags) {
            if ClrTypeUtilities.EmittedMemberNameMatches(m, memberName) &&
                (
                    ClrMemberVisibility.IsVisible(m, allowInternal) ||
                        (allowProtected && ClrMemberVisibility.IsVisibleFromDerived(m, allowInternal))
                ) {
                return true
            }
        }
        return false
    }

    private func HasCachedUnavailableMember(
        type Type,
        memberName string,
        isStatic bool,
        allowInternal bool,
        allowProtected bool,
        callArgCount int32,
        includeDataMembers bool
    ) bool {
        if HasCachedUnavailableCallable(type, memberName, isStatic, allowInternal, allowProtected) {
            return true
        }
        if callArgCount >= 0 && !includeDataMembers {
            return false
        }
        let flags = ClrMemberVisibility.Widen(
            BindingFlags.Public | (if isStatic { BindingFlags.Static } else { BindingFlags.Instance }),
            allowInternal || allowProtected
        )
        for p in ClrTypeUtilities.GetUnavailableDeclaredProperties(type, flags) {
            if ClrTypeUtilities.EmittedMemberNameMatches(p, memberName) &&
                (
                    ClrMemberVisibility.IsVisible(p, allowInternal) ||
                        (
                            allowProtected &&
                                (
                                    ClrMemberVisibility.GetDerivedVisibleGetter(p, allowInternal) != nil ||
                                        ClrMemberVisibility.GetDerivedVisibleSetter(p, allowInternal) != nil
                                )
                        )
                ) {
                return true
            }
        }
        for f in ClrTypeUtilities.GetUnavailableDeclaredFields(type, flags) {
            if ClrTypeUtilities.EmittedMemberNameMatches(f, memberName) &&
                (
                    ClrMemberVisibility.IsVisible(f, allowInternal) ||
                        (allowProtected && ClrMemberVisibility.IsVisibleFromDerived(f, allowInternal))
                ) {
                return true
            }
        }
        if callArgCount < 0 {
            for e in ClrTypeUtilities.GetUnavailableDeclaredEvents(type, flags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(e, memberName) &&
                    (
                        ClrMemberVisibility.IsVisible(e, allowInternal) ||
                            (allowProtected && ClrMemberVisibility.IsVisibleFromDerived(e, allowInternal))
                    ) {
                    return true
                }
            }
        }
        return false
    }

    private func TryFindMissingDeclaredMemberReference(
        level Type,
        memberName string,
        isStatic bool,
        allowInternal bool,
        allowProtected bool,
        references ReferenceResolver?,
        callArgCount int32,
        explicitTypeArgCount int32,
        exactArityOnly bool,
        includeDataMembers bool,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !HasCachedUnavailableMember(
            level,
            memberName,
            isStatic,
            allowInternal,
            allowProtected,
            callArgCount,
            includeDataMembers
        ) {
            return false
        }
        if !TryOpenTypeDefinition(UnwrapDefinition(level), out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let scanner = MissingTypeSignatureScanner(references)
        try {
            if callArgCount < 0 || includeDataMembers {
                for propHandle in typeDef.GetProperties() {
                    let propDef = reader.GetPropertyDefinition(propHandle)
                    let accessors = propDef.GetAccessors()
                    if !MetadataMemberNameMatches(reader, level, propDef.Name, memberName) ||
                        !AccessorsMatchStatic(reader, accessors.Getter, accessors.Setter, isStatic) ||
                        !AreAccessorsVisibleInMetadata(
                            reader,
                            accessors.Getter,
                            accessors.Setter,
                            allowInternal,
                            allowProtected
                        ) {
                        continue
                    }
                    try {
                        let sig = propDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                        if (callArgCount < 0 || sig.ParameterTypes.Length == 0) && TryFirstMissing(sig, out info) {
                            return true
                        }
                    } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                        /* An unreadable method signature does not identify a missing assembly. */
                    }
                }
                for fieldHandle in typeDef.GetFields() {
                    let fieldDef = reader.GetFieldDefinition(fieldHandle)
                    if !MetadataMemberNameMatches(reader, level, fieldDef.Name, memberName) ||
                        ((fieldDef.Attributes & FieldAttributes.Static) != 0) != isStatic ||
                        !IsFieldVisibleInMetadata(fieldDef.Attributes, allowInternal, allowProtected) {
                        continue
                    }
                    try {
                        if fieldDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](
                            scanner,
                            0
                        ) is {} missingField {
                            info = missingField
                            return true
                        }
                    } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                        /* An unreadable field signature does not identify a missing assembly. */
                    }
                }
            }
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                if !MetadataMemberNameMatches(reader, level, methodDef.Name, memberName) ||
                    ((methodDef.Attributes & MethodAttributes.Static) != 0) != isStatic ||
                    !IsMethodVisibleInMetadata(methodDef.Attributes, allowInternal, allowProtected) {
                    continue
                }
                if TryInspectMethodMissingAndArity(
                    reader,
                    methodDef,
                    scanner,
                    references,
                    callArgCount,
                    explicitTypeArgCount,
                    parameterOffset: 0,
                    exactArityOnly,
                    out info
                ) {
                    return true
                }
            }
            if callArgCount < 0 {
                for eventHandle in typeDef.GetEvents() {
                    let eventDef = reader.GetEventDefinition(eventHandle)
                    let accessors = eventDef.GetAccessors()
                    if !MetadataMemberNameMatches(reader, level, eventDef.Name, memberName) ||
                        !AccessorsMatchStatic(reader, accessors.Adder, accessors.Remover, isStatic) ||
                        !AreAccessorsVisibleInMetadata(
                            reader,
                            accessors.Adder,
                            accessors.Remover,
                            allowInternal,
                            allowProtected
                        ) {
                        continue
                    }
                    if TryInspectEntityHandle(reader, eventDef.Type, references, out info) {
                        return true
                    }
                }
            }
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            /* Continue looking for missing references in other members of the type. */
        }
        return false
    }

    private func TryInspectMethodMissingAndArity(
        reader MetadataReader,
        methodDef MethodDefinition,
        scanner MissingTypeSignatureScanner,
        references ReferenceResolver?,
        callArgCount int32,
        explicitTypeArgCount int32,
        parameterOffset int32,
        exactArityOnly bool,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        var missing MissingAssemblyReferenceInfo = default(MissingAssemblyReferenceInfo)
        var totalParamCount = 0
        var foundMissing = false
        try {
            let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
            totalParamCount = sig.ParameterTypes.Length
            foundMissing = TryFirstMissing(sig, out missing)
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
        if !foundMissing {
            foundMissing = TryFindMissingConstraintInGenericParameters(
                reader,
                methodDef.GetGenericParameters(),
                references,
                out missing
            )
        }
        if !foundMissing {
            return false
        }
        if callArgCount >= 0 {
            let hiddenTrailing = if HasHiddenSuspensionContextParameter(reader, methodDef, totalParamCount) {
                1
            } else {
                0
            }
            if !MethodArityAcceptsCall(
                reader,
                methodDef,
                totalParamCount,
                callArgCount,
                explicitTypeArgCount,
                parameterOffset,
                trailingIgnore: hiddenTrailing,
                exactArityOnly: exactArityOnly
            ) {
                return false
            }
        }
        info = missing
        return true
    }

    /// Mirrors `ImportedFunctionSymbol.HasHiddenContextParameter`: returns true when a
    /// `[Gsharp.Concurrency.Suspending]` method ends with the validated hidden
    /// `Gsharp.Concurrency.Context` parameter named `<>ctx` (#6425).
    private func HasHiddenSuspensionContextParameter(
        reader MetadataReader,
        methodDef MethodDefinition,
        totalParamCount int32
    ) bool {
        if totalParamCount <= 0 ||
            !HasAttributeInMetadata(
                reader,
                methodDef.GetCustomAttributes(),
                "Gsharp.Concurrency",
                "SuspendingAttribute"
            ) {
            return false
        }
        var lastParamHasHiddenName = false
        for paramHandle in methodDef.GetParameters() {
            let param = reader.GetParameter(paramHandle)
            if param.SequenceNumber == totalParamCount {
                lastParamHasHiddenName = reader.StringComparer.Equals(
                    param.Name,
                    FunctionSymbol.HiddenContextParameterName
                )
                break
            }
        }
        if !lastParamHasHiddenName {
            return false
        }
        try {
            let sig = methodDef.DecodeSignature[string?, int32](SuspensionContextTypeNameProvider.Instance, 0)
            return sig.ParameterTypes.Length == totalParamCount &&
                string.Equals(
                    sig.ParameterTypes[totalParamCount - 1],
                    "Gsharp.Concurrency.Context",
                    StringComparison.Ordinal
                )
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    private func TryFindMissingConstraintInGenericParameters(
        reader MetadataReader,
        genericParams GenericParameterHandleCollection,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        for gpHandle in genericParams {
            let gp = reader.GetGenericParameter(gpHandle)
            for constraintHandle in gp.GetConstraints() {
                if TryInspectEntityHandle(
                    reader,
                    reader.GetGenericParameterConstraint(constraintHandle).Type,
                    references,
                    out info
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func IndexerArityAcceptsCall(
        reader MetadataReader,
        accessors PropertyAccessors,
        indexParamCount int32,
        callArgCount int32
    ) bool {
        if !accessors.Getter.IsNil {
            return MethodArityAcceptsCall(
                reader,
                reader.GetMethodDefinition(accessors.Getter),
                indexParamCount,
                callArgCount,
                0
            )
        }
        if !accessors.Setter.IsNil {
            return MethodArityAcceptsCall(
                reader,
                reader.GetMethodDefinition(accessors.Setter),
                indexParamCount + 1,
                callArgCount,
                0,
                trailingIgnore: 1
            )
        }
        return indexParamCount == callArgCount
    }

    /// Pure-metadata arity check: verifies generic arity and `minRequired <= callArgCount <= maxArgs`
    /// using only parameter count, `Optional`/`HasDefault`, and `ParamArrayAttribute` (#6425).
    private func MethodArityAcceptsCall(
        reader MetadataReader,
        methodDef MethodDefinition,
        totalParamCount int32,
        callArgCount int32,
        explicitTypeArgCount int32,
        parameterOffset int32 = 0,
        trailingIgnore int32 = 0,
        exactArityOnly bool = false
    ) bool {
        if explicitTypeArgCount > 0 && methodDef.GetGenericParameters().Count != explicitTypeArgCount {
            return false
        }
        let effectiveCount = totalParamCount - parameterOffset - trailingIgnore
        if effectiveCount < 0 {
            return false
        }
        if exactArityOnly {
            return callArgCount == effectiveCount
        }
        var optionalCount = 0
        var hasParams = false
        var lastIsOptional = false
        for paramHandle in methodDef.GetParameters() {
            let param = reader.GetParameter(paramHandle)
            let idx = param.SequenceNumber - 1 - parameterOffset
            if param.SequenceNumber <= 0 || idx < 0 || idx >= effectiveCount {
                continue
            }
            if (param.Attributes & (ParameterAttributes.Optional | ParameterAttributes.HasDefault)) != 0 {
                optionalCount++
                if idx == effectiveCount - 1 {
                    lastIsOptional = true
                }
            }
            if idx == effectiveCount - 1 &&
                HasAttributeInMetadata(reader, param.GetCustomAttributes(), "System", "ParamArrayAttribute") {
                hasParams = true
            }
        }
        let minRequired = effectiveCount - optionalCount - (if hasParams && !lastIsOptional { 1 } else { 0 })
        let maxArgs = if hasParams { int32.MaxValue } else { effectiveCount }
        return callArgCount >= minRequired && callArgCount <= maxArgs
    }

    /// Tells whether [`type`](paramref) is or derives from the class [`target`](paramref), or has a base class in an
    /// assembly that was not supplied, so that this cannot be known. A missing type argument of a base class does not
    /// hide the rest of the chain, which goes on from the generic definition. O(d) for d base classes.
    internal func MayDeriveFrom(type Type, target Type, references ReferenceResolver?) bool {
        var current Type? = type
        while current is {} derived {
            if ClrTypeUtilities.AreSame(derived, target) {
                return true
            }
            try {
                current = derived.BaseType
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                // Reflection fails for a missing type argument too, so the metadata decides.
                if !TryResolveBaseDefinition(UnwrapDefinition(derived), references, out current) {
                    return true
                }
            }
        }
        return false
    }

    private func TryResolveBaseDefinition(definition Type, references ReferenceResolver?, out resolvedBase Type?) bool {
        resolvedBase = nil
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        return TryResolveEntityHandleToType(reader, typeDef.BaseType, definition.Assembly, references, out resolvedBase)
    }

    private func TryFindMissingHierarchyReferenceCore(
        type Type,
        references ReferenceResolver?,
        visited HashSet[Type],
        visitedHierarchyDefs HashSet[Type],
        depth int32,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if depth >= MaxHierarchyTraversalDepth {
            return false
        }
        var current Type? = type
        while current != nil && visited.Add(current) {
            if current.IsArray || current.IsByRef || current.IsPointer {
                return current.GetElementType() is {} elem &&
                    TryFindMissingHierarchyReferenceCore(
                        elem,
                        references,
                        visited,
                        visitedHierarchyDefs,
                        depth + 1,
                        out info
                    )
            }
            if current.IsGenericParameter {
                return false
            }
            if IsUnreferencedType(current, references) {
                info = MissingAssemblyReferenceInfo(
                    current.FullName ?? current.Name,
                    current.Assembly.GetName().FullName
                )
                return true
            }
            if current.IsConstructedGenericType {
                var args []Type = Array.Empty[Type]()
                try {
                    args = current.GetGenericArguments()
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    if TryExtractAssemblyNameFromException(ex, out var asmName) {
                        info = MissingAssemblyReferenceInfo(current.FullName ?? current.Name, asmName)
                        return true
                    }
                }
                for arg in args {
                    if TryFindMissingHierarchyReferenceCore(
                        arg,
                        references,
                        visited,
                        visitedHierarchyDefs,
                        depth + 1,
                        out info
                    ) {
                        return true
                    }
                }
            }
            let definition = UnwrapDefinition(current)
            // Expand each open type definition's base/interface closure at most once so
            // recursive generic metadata such as `class Node<T> : IMarker<Node<Node<T>>>`
            // terminates cleanly instead of expanding deeper constructed instantiations (#6425).
            if !visitedHierarchyDefs.Add(definition) {
                return false
            }
            var baseType Type? = nil
            try {
                baseType = current.BaseType
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                if TryInspectMissingHierarchyFromMetadata(
                    definition,
                    references,
                    HashSet[Type](ReferenceEqualityComparer.Instance),
                    false,
                    depth: 0,
                    out info
                ) {
                    return true
                }
                if TryExtractAssemblyNameFromException(ex, out var asmName) {
                    info = MissingAssemblyReferenceInfo(definition.FullName ?? definition.Name, asmName)
                    return true
                }
                return false
            }
            if baseType != nil && IsUnreferencedType(baseType, references) {
                info = MissingAssemblyReferenceInfo(
                    baseType.FullName ?? baseType.Name,
                    baseType.Assembly.GetName().FullName
                )
                return true
            }
            var interfaces []Type = Array.Empty[Type]()
            try {
                if !ClrTypeUtilities.IsTypeBuilderInstantiation(current) {
                    interfaces = current.GetInterfaces()
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                if TryInspectMissingHierarchyFromMetadata(
                    definition,
                    references,
                    HashSet[Type](ReferenceEqualityComparer.Instance),
                    true,
                    depth: 0,
                    out info
                ) {
                    return true
                }
                if TryExtractAssemblyNameFromException(ex, out var asmName) {
                    info = MissingAssemblyReferenceInfo(definition.FullName ?? definition.Name, asmName)
                    return true
                }
                return false
            }
            for iface in interfaces {
                if TryFindMissingHierarchyReferenceCore(
                    iface,
                    references,
                    visited,
                    visitedHierarchyDefs,
                    depth + 1,
                    out info
                ) {
                    return true
                }
            }
            current = baseType
        }
        return false
    }

    private func TryInspectMissingHierarchyFromMetadata(
        definition Type,
        references ReferenceResolver?,
        visited HashSet[Type],
        inspectInterfaces bool,
        depth int32,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if depth >= MaxHierarchyTraversalDepth ||
            !visited.Add(definition) ||
            !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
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
                    let ifaceHandle = reader.GetInterfaceImplementation(implHandle).Interface
                    if TryInspectEntityHandle(reader, ifaceHandle, references, out info) {
                        return true
                    }
                    if TryResolveEntityHandleToType(
                        reader,
                        ifaceHandle,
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
            if TryInspectMissingHierarchyFromMetadata(
                nextBase,
                references,
                visited,
                inspectInterfaces,
                depth + 1,
                out info
            ) {
                return true
            }
        }
        for nextIface in nextInterfaces {
            if TryInspectMissingHierarchyFromMetadata(
                nextIface,
                references,
                visited,
                inspectInterfaces: true,
                depth + 1,
                out info
            ) {
                return true
            }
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
            if !string.IsNullOrEmpty(fullName) {
                try {
                    resolved = owningAssembly.GetType(fullName)
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    /* Continue type resolution without this assembly's reflection result. */
                }
            }
            return resolved != nil
        }
        if handle.Kind == HandleKind.TypeReference {
            if references == nil ||
                !TryReadTypeReferenceIdentity(
                    reader,
                    cast[TypeReferenceHandle](handle),
                    out var fullName,
                    out var asmRefHandle
                ) {
                return false
            }
            let simpleName = reader.GetString(reader.GetAssemblyReference(asmRefHandle).Name)
            return references.TryResolveAssemblyTypeReference(simpleName, fullName, out resolved)
        }
        if handle.Kind == HandleKind.TypeSpecification {
            try {
                var blob = reader.GetBlobReader(
                    reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle)).Signature
                )
                if blob.RemainingBytes > 0 &&
                    blob.ReadSignatureTypeCode() == SignatureTypeCode.GenericTypeInstance &&
                    blob.RemainingBytes > 0 {
                    let _ = blob.ReadByte()
                    return TryResolveEntityHandleToType(
                        reader,
                        blob.ReadTypeHandle(),
                        owningAssembly,
                        references,
                        out resolved
                    )
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                /* An unreadable type specification does not resolve to an imported type. */
            }
        }
        return false
    }

    private func ReadTypeDefinitionFullName(reader MetadataReader, handle TypeDefinitionHandle) string {
        let segments = List[string]()
        var current = handle
        for var depth = 0; depth <= MetadataTypeNameReader.MaximumReferenceNesting; depth++ {
            let def = reader.GetTypeDefinition(current)
            let name = reader.GetString(def.Name)
            let enclosing = def.GetDeclaringType()
            if !enclosing.IsNil {
                segments.Add(name)
                current = enclosing
                continue
            }
            let ns = reader.GetString(def.Namespace)
            segments.Add(if string.IsNullOrEmpty(ns) { name } else { ns + "." + name })
            segments.Reverse()
            return string.Join("+", segments)
        }
        return string.Empty
    }

    private func TryReadTypeReferenceIdentity(
        reader MetadataReader,
        handle TypeReferenceHandle,
        out fullName string,
        out asmRefHandle AssemblyReferenceHandle
    ) bool {
        fullName = string.Empty
        asmRefHandle = default(AssemblyReferenceHandle)
        if MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
            return false
        }
        let segments = List[string]()
        var current = handle
        var rootScope EntityHandle = default(EntityHandle)
        while true {
            let typeRef = reader.GetTypeReference(current)
            let name = reader.GetString(typeRef.Name)
            if typeRef.ResolutionScope.Kind == HandleKind.TypeReference {
                segments.Add(name)
                current = cast[TypeReferenceHandle](typeRef.ResolutionScope)
                continue
            }
            let ns = reader.GetString(typeRef.Namespace)
            segments.Add(if string.IsNullOrEmpty(ns) { name } else { ns + "." + name })
            rootScope = typeRef.ResolutionScope
            break
        }
        if rootScope.Kind != HandleKind.AssemblyReference {
            return false
        }
        segments.Reverse()
        fullName = string.Join("+", segments)
        asmRefHandle = cast[AssemblyReferenceHandle](rootScope)
        return true
    }

    private func TryFollowExportedTypeForwarder(
        startAssemblySimpleName string,
        fullName string,
        references ReferenceResolver,
        out finalIdentity AssemblyIdentity
    ) bool {
        finalIdentity = default(AssemblyIdentity)
        if string.IsNullOrEmpty(startAssemblySimpleName) || string.IsNullOrEmpty(fullName) {
            return false
        }
        let topLevelName = if fullName.IndexOf('+') is {} plusIdx && plusIdx >= 0 {
            fullName.Substring(0, plusIdx)
        } else {
            fullName
        }
        let visited = HashSet[string](StringComparer.OrdinalIgnoreCase){startAssemblySimpleName}
        var currentAsmName = startAssemblySimpleName
        var followed = false
        for var hop = 0; hop < 32; hop++ {
            if !references.TryGetLoadedAssemblyBySimpleName(currentAsmName, out var loadedAsm) {
                break
            }
            let stream = ReferenceResolver.OpenAssemblyImage(loadedAsm)
            if stream == nil {
                break
            }
            var foundNext = false
            var nextIdentity = default(AssemblyIdentity)
            try {
                using let pe = PEReader(stream)
                if pe.HasMetadata {
                    let asmReader = pe.GetMetadataReader()
                    for exportedHandle in asmReader.ExportedTypes {
                        let exported = asmReader.GetExportedType(exportedHandle)
                        if exported.Implementation.Kind != HandleKind.AssemblyReference {
                            continue
                        }
                        let ns = asmReader.GetString(exported.Namespace)
                        let name = asmReader.GetString(exported.Name)
                        let exportedFull = if string.IsNullOrEmpty(ns) { name } else { ns + "." + name }
                        if string.Equals(exportedFull, fullName, StringComparison.Ordinal) ||
                            string.Equals(exportedFull, topLevelName, StringComparison.Ordinal) {
                            nextIdentity = AssemblyIdentity.FromReference(
                                asmReader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation))
                            )
                            foundNext = true
                            break
                        }
                    }
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                break
            }
            if !foundNext {
                break
            }
            followed = true
            finalIdentity = nextIdentity
            currentAsmName = nextIdentity.Name
            if !visited.Add(currentAsmName) {
                break
            }
        }
        return followed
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
        if definition.HasElementType ||
            definition.IsGenericParameter ||
            definition.IsFunctionPointer ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(definition) ||
            ClrTypeUtilities.IsUnfinishedEmitType(definition) {
            return false
        }
        var token int32
        try {
            token = definition.MetadataToken
        } catch (Exception) {
            return false
        }
        let handle = MetadataTokens.EntityHandle(token)
        let row = MetadataTokens.GetRowNumber(handle)
        if handle.Kind != HandleKind.TypeDefinition || row <= 0 {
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
            try {
                if reader
                    .GetTypeSpecification(cast[TypeSpecificationHandle](handle))
                    .DecodeSignature[MissingAssemblyReferenceInfo?, int32](
                        MissingTypeSignatureScanner(references),
                        0
                    ) is {} found {
                    info = found
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                /* An unreadable type specification does not identify a missing reference. */
            }
        }
        return false
    }

    private func IsMethodVisibleInMetadata(attrs MethodAttributes, allowInternal bool, allowProtected bool) bool {
        let access = attrs & MethodAttributes.MemberAccessMask
        return access == MethodAttributes.Public ||
            (allowInternal && (access == MethodAttributes.Assembly || access == MethodAttributes.FamORAssem)) ||
            (
                allowProtected &&
                    (
                        access == MethodAttributes.Family ||
                            access == MethodAttributes.FamORAssem ||
                            (allowInternal && access == MethodAttributes.FamANDAssem)
                    )
            )
    }

    private func IsFieldVisibleInMetadata(attrs FieldAttributes, allowInternal bool, allowProtected bool) bool {
        let access = attrs & FieldAttributes.FieldAccessMask
        return access == FieldAttributes.Public ||
            (allowInternal && (access == FieldAttributes.Assembly || access == FieldAttributes.FamORAssem)) ||
            (
                allowProtected &&
                    (
                        access == FieldAttributes.Family ||
                            access == FieldAttributes.FamORAssem ||
                            (allowInternal && access == FieldAttributes.FamANDAssem)
                    )
            )
    }

    private func AreAccessorsVisibleInMetadata(
        reader MetadataReader,
        first MethodDefinitionHandle,
        second MethodDefinitionHandle,
        allowInternal bool,
        allowProtected bool
    ) bool -> (
        !first.IsNil &&
            IsMethodVisibleInMetadata(reader.GetMethodDefinition(first).Attributes, allowInternal, allowProtected)
    ) ||
        (
            !second.IsNil &&
                IsMethodVisibleInMetadata(reader.GetMethodDefinition(second).Attributes, allowInternal, allowProtected)
        )

    private func AccessorsMatchStatic(
        reader MetadataReader,
        first MethodDefinitionHandle,
        second MethodDefinitionHandle,
        isStatic bool
    ) bool {
        if !first.IsNil {
            return ((reader.GetMethodDefinition(first).Attributes & MethodAttributes.Static) != 0) == isStatic
        }
        if !second.IsNil {
            return ((reader.GetMethodDefinition(second).Attributes & MethodAttributes.Static) != 0) == isStatic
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

    private func HasAttributeInMetadata(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection,
        expectedNamespace string,
        expectedName string
    ) bool {
        for attrHandle in attributes {
            let ctor = reader.GetCustomAttribute(attrHandle).Constructor
            if ctor.Kind == HandleKind.MemberReference {
                let parent = reader.GetMemberReference(cast[MemberReferenceHandle](ctor)).Parent
                if parent.Kind == HandleKind.TypeReference {
                    let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](parent))
                    if reader.StringComparer.Equals(typeRef.Name, expectedName) &&
                        reader.StringComparer.Equals(typeRef.Namespace, expectedNamespace) {
                        return true
                    }
                }
            } else if ctor.Kind == HandleKind.MethodDefinition {
                let declDef = reader.GetTypeDefinition(
                    reader.GetMethodDefinition(cast[MethodDefinitionHandle](ctor)).GetDeclaringType()
                )
                if reader.StringComparer.Equals(declDef.Name, expectedName) &&
                    reader.StringComparer.Equals(declDef.Namespace, expectedNamespace) {
                    return true
                }
            }
        }
        return false
    }

    private func UnwrapDefinition(type Type) Type -> if type.IsConstructedGenericType {
        type.GetGenericTypeDefinition()
    } else {
        type
    }

    private class MissingTypeSignatureScanner : ISignatureTypeProvider[MissingAssemblyReferenceInfo?, int32] {
        private let references ReferenceResolver?
        private let implementationCoreOnly bool

        init(references ReferenceResolver?, implementationCoreOnly bool = false) {
            this.references = references
            this.implementationCoreOnly = implementationCoreOnly
        }

        internal func InspectEntity(reader MetadataReader, handle EntityHandle) bool -> !handle.IsNil &&
            (
                if handle.Kind == HandleKind.TypeReference {
                    GetTypeFromReference(reader, cast[TypeReferenceHandle](handle), 0) != nil
                } else if handle.Kind == HandleKind.TypeSpecification {
                    GetTypeFromSpecification(reader, 0, cast[TypeSpecificationHandle](handle), 0) != nil
                } else {
                    false
                }
            )

        func GetArrayType(
            elementType MissingAssemblyReferenceInfo?,
            shape ArrayShape
        ) MissingAssemblyReferenceInfo? -> elementType

        func GetByReferenceType(elementType MissingAssemblyReferenceInfo?) MissingAssemblyReferenceInfo? -> elementType

        func GetFunctionPointerType(
            signature MethodSignature[MissingAssemblyReferenceInfo?]
        ) MissingAssemblyReferenceInfo? ->
        if MissingAssemblyReferenceInspector.TryFirstMissing(signature, out var found) {
            found
        } else {
            default(MissingAssemblyReferenceInfo?)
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
        ) MissingAssemblyReferenceInfo? ->
        unmodifiedType ?? modifier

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
            if implementationCoreOnly {
                if TryReadTypeReferenceIdentity(reader, handle, out var name, out var assemblyHandle) &&
                    ReferenceResolver.IsImplementationCore(
                        AssemblyIdentity.FromReference(reader.GetAssemblyReference(assemblyHandle))
                    ) {
                    return MissingAssemblyReferenceInfo(name, "System.Private.CoreLib")
                }
                return nil
            }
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
        ) MissingAssemblyReferenceInfo? ->
        reader.GetTypeSpecification(handle).DecodeSignature[MissingAssemblyReferenceInfo?, int32](this, genericContext)
    }

    /// Minimal non-generic receiver type resolver used only to skip extension methods whose
    /// `this` parameter is a concrete, resolved type provably incompatible with the receiver (#6425).
    private class ConcreteReceiverTypeResolver : ISignatureTypeProvider[Type?, int32] {
        private let owningAssembly Assembly
        private let references ReferenceResolver?

        init(owningAssembly Assembly, references ReferenceResolver?) {
            this.owningAssembly = owningAssembly
            this.references = references
        }

        func GetArrayType(elementType Type?, shape ArrayShape) Type? -> nil

        func GetByReferenceType(elementType Type?) Type? -> elementType

        func GetFunctionPointerType(signature MethodSignature[Type?]) Type? -> nil

        func GetGenericInstantiation(genericType Type?, typeArguments ImmutableArray[Type?]) Type? -> nil

        func GetGenericMethodParameter(genericContext int32, index int32) Type? -> nil

        func GetGenericTypeParameter(genericContext int32, index int32) Type? -> nil

        func GetModifiedType(modifier Type?, unmodifiedType Type?, isRequired bool) Type? -> unmodifiedType

        func GetPinnedType(elementType Type?) Type? -> elementType

        func GetPointerType(elementType Type?) Type? -> nil

        func GetPrimitiveType(typeCode PrimitiveTypeCode) Type? -> switch typeCode {
            case PrimitiveTypeCode.Boolean: typeof(bool)
            case PrimitiveTypeCode.Byte: typeof(uint8)
            case PrimitiveTypeCode.SByte: typeof(int8)
            case PrimitiveTypeCode.Char: typeof(char)
            case PrimitiveTypeCode.Int16: typeof(int16)
            case PrimitiveTypeCode.UInt16: typeof(uint16)
            case PrimitiveTypeCode.Int32: typeof(int32)
            case PrimitiveTypeCode.UInt32: typeof(uint32)
            case PrimitiveTypeCode.Int64: typeof(int64)
            case PrimitiveTypeCode.UInt64: typeof(uint64)
            case PrimitiveTypeCode.Single: typeof(float32)
            case PrimitiveTypeCode.Double: typeof(float64)
            case PrimitiveTypeCode.String: typeof(string)
            case PrimitiveTypeCode.Object: typeof(object)
            case PrimitiveTypeCode.IntPtr: typeof(int)
            case PrimitiveTypeCode.UIntPtr: typeof(uint)
            default: default(Type?)
        }

        func GetSZArrayType(elementType Type?) Type? -> nil

        func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) Type? ->
        if MissingAssemblyReferenceInspector.TryResolveEntityHandleToType(
            reader,
            handle,
            owningAssembly,
            references,
            out var resolved
        ) {
            resolved
        } else {
            default(Type?)
        }

        func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) Type? ->
        if MissingAssemblyReferenceInspector.TryResolveEntityHandleToType(
            reader,
            handle,
            owningAssembly,
            references,
            out var resolved
        ) {
            resolved
        } else {
            default(Type?)
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext int32,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) Type? -> nil
    }

    private class SuspensionContextTypeNameProvider : ISignatureTypeProvider[string?, int32] {
        shared {
            internal let Instance SuspensionContextTypeNameProvider = SuspensionContextTypeNameProvider()
        }

        func GetArrayType(elementType string?, shape ArrayShape) string? -> nil

        func GetByReferenceType(elementType string?) string? -> nil

        func GetFunctionPointerType(signature MethodSignature[string?]) string? -> nil

        func GetGenericInstantiation(genericType string?, typeArguments ImmutableArray[string?]) string? -> nil

        func GetGenericMethodParameter(genericContext int32, index int32) string? -> nil

        func GetGenericTypeParameter(genericContext int32, index int32) string? -> nil

        func GetModifiedType(modifier string?, unmodifiedType string?, isRequired bool) string? -> unmodifiedType

        func GetPinnedType(elementType string?) string? -> elementType

        func GetPointerType(elementType string?) string? -> nil

        func GetPrimitiveType(typeCode PrimitiveTypeCode) string? -> nil

        func GetSZArrayType(elementType string?) string? -> nil

        func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) string? {
            let td = reader.GetTypeDefinition(handle)
            if !td.GetDeclaringType().IsNil {
                return nil
            }
            let ns = reader.GetString(td.Namespace)
            let name = reader.GetString(td.Name)
            return if string.IsNullOrEmpty(ns) { name } else { ns + "." + name }
        }

        func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) string? {
            let tr = reader.GetTypeReference(handle)
            let ns = reader.GetString(tr.Namespace)
            let name = reader.GetString(tr.Name)
            return if string.IsNullOrEmpty(ns) { name } else { ns + "." + name }
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext int32,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) string? -> nil
    }
}
