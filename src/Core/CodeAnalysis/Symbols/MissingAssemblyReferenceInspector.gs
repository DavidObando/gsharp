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
    /// Inspects consumer-accessible matching declared members (and for calls, argument applicability)
    /// first, then falls back to [`type`](paramref)'s type hierarchy (#6425).
    internal func TryFindMissingMemberReference(
        type Type?,
        memberName string,
        isStatic bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        canAccessInternalsOf((Type?) -> bool)? = nil,
        argumentTypes IReadOnlyList[Type?]? = nil,
        argumentNames IReadOnlyList[string?]? = nil,
        explicitTypeArgs IReadOnlyList[Type]? = nil,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil || string.IsNullOrEmpty(memberName) {
            return false
        }
        let visited = HashSet[Type](ReferenceEqualityComparer.Instance)
        var current Type? = type
        while current != nil && visited.Add(current) {
            let ownerTypeArgs[]?Type = if current.IsConstructedGenericType {
                current.GetGenericArguments()
            } else {
                default([]?Type)
            }
            let lookupType = UnwrapDefinition(current)
            let allowInternal = canAccessInternalsOf?(current) ?? false
            if TryFindMissingDeclaredMemberReference(
                lookupType,
                ownerTypeArgs,
                memberName,
                isStatic,
                allowInternal,
                references,
                argumentTypes,
                argumentNames,
                explicitTypeArgs,
                argIsNullLiteral,
                out info
            ) {
                return true
            }
            current = ClrTypeUtilities.SafeGetBaseType(current)
        }
        if !isStatic {
            for iface in ClrTypeUtilities.SafeGetInterfaces(type) {
                if !visited.Add(iface) {
                    continue
                }
                let ownerTypeArgs[]?Type = if iface.IsConstructedGenericType {
                    iface.GetGenericArguments()
                } else {
                    default([]?Type)
                }
                let lookupIface = UnwrapDefinition(iface)
                let allowInternal = canAccessInternalsOf?(iface) ?? false
                if TryFindMissingDeclaredMemberReference(
                    lookupIface,
                    ownerTypeArgs,
                    memberName,
                    false,
                    allowInternal,
                    references,
                    argumentTypes,
                    argumentNames,
                    explicitTypeArgs,
                    argIsNullLiteral,
                    out info
                ) {
                    return true
                }
            }
        }
        return TryFindMissingHierarchyReference(type, references, out info)
    }

    /// Finds a missing assembly reference on a consumer-accessible unavailable instance
    /// indexer of [`clrType`](paramref) whose index parameter types match [`indexArgTypes`](paramref)
    /// under G# implicit conversions so extension indexers cannot silently hijack the call (#6425).
    internal func TryFindMissingApplicableInstanceIndexer(
        clrType Type?,
        indexArgTypes IReadOnlyList[Type?],
        argIsNullLiteral IReadOnlyList[bool]?,
        canAccessInternalsOf((Type?) -> bool)?,
        fromDerivedType bool,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if clrType == nil || indexArgTypes.Count == 0 {
            return false
        }
        let levels = CollectHierarchyLevels(clrType, includeInterfaces: true)
        let scanner = MissingTypeSignatureScanner(references)
        for level in levels {
            let allowInternal = canAccessInternalsOf?(level) ?? false
            let flags = ClrMemberVisibility.Widen(
                BindingFlags.Public | BindingFlags.Instance,
                allowInternal || fromDerivedType
            )
            let unavailable = ClrTypeUtilities.GetUnavailableDeclaredProperties(level, flags)
            if unavailable.Length == 0 {
                continue
            }
            var hasVisible = false
            for up in unavailable {
                let isVisible = if fromDerivedType {
                    ClrMemberVisibility.GetDerivedVisibleGetter(up, allowInternal) != nil ||
                        ClrMemberVisibility.GetDerivedVisibleSetter(up, allowInternal) != nil
                } else {
                    ClrMemberVisibility.IsVisible(up, allowInternal)
                }
                if isVisible {
                    hasVisible = true
                    break
                }
            }
            if !hasVisible {
                continue
            }
            let ownerTypeArgs[]?Type = if level.IsConstructedGenericType {
                level.GetGenericArguments()
            } else {
                default([]?Type)
            }
            let def = UnwrapDefinition(level)
            if !TryOpenTypeDefinition(def, out var peReader, out var reader, out _) {
                continue
            }
            let paramDecoder = ExtensionReceiverDecoder(def.Assembly, references, ownerTypeArgs)
            using let owned = peReader
            for up in unavailable {
                let isVisible = if fromDerivedType {
                    ClrMemberVisibility.GetDerivedVisibleGetter(up, allowInternal) != nil ||
                        ClrMemberVisibility.GetDerivedVisibleSetter(up, allowInternal) != nil
                } else {
                    ClrMemberVisibility.IsVisible(up, allowInternal)
                }
                if !isVisible {
                    continue
                }
                try {
                    let token = up.MetadataToken
                    let row = token & 0x00FFFFFF
                    if (token & 0xFF000000) != 0x17000000 || row <= 0 || row > reader.PropertyDefinitions.Count {
                        continue
                    }
                    let propDef = reader.GetPropertyDefinition(MetadataTokens.PropertyDefinitionHandle(token))
                    if !PropertyMatchesStatic(reader, propDef, false) {
                        continue
                    }
                    let missingSig = propDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                    if missingSig.ParameterTypes.Length == 0 || !TryFirstMissing(missingSig, out var missingInProp) {
                        continue
                    }
                    let paramSig = propDef.DecodeSignature[ExtensionReceiverShape, int32](paramDecoder, 0)
                    if paramSig.ParameterTypes.Length != indexArgTypes.Count {
                        continue
                    }
                    let emptyBindings = Dictionary[int32, Type]()
                    var allMatch = true
                    for var i = 0; i < indexArgTypes.Count; i++ {
                        let argClr = indexArgTypes[i]
                        let expectedShape = paramSig.ParameterTypes[i]
                        if expectedShape.Kind == ExtensionReceiverKind.Unresolved {
                            continue
                        }
                        if !TryConstructShapeType(expectedShape, emptyBindings, out var expectedClr) {
                            continue
                        }
                        if argClr == nil {
                            let isNull = argIsNullLiteral != nil && i < argIsNullLiteral.Count && argIsNullLiteral[i]
                            if isNull && ClrOverloadResolution.ClassifyImplicit(expectedClr, nil) ==
                            ClrOverloadResolution.ImplicitConversionKind.None {
                                allMatch = false
                                break
                            }
                            continue
                        }
                        if ClrOverloadResolution.ClassifyImplicit(expectedClr, argClr) ==
                        ClrOverloadResolution.ImplicitConversionKind.None {
                            allMatch = false
                            break
                        }
                    }
                    if allMatch {
                        info = missingInProp
                        return true
                    }
                } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
            }
        }
        return false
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

    /// Finds a missing assembly reference in the generic type-parameter constraints of
    /// [`method`](paramref) (#6425).
    internal func TryFindMissingGenericConstraintReference(
        method MethodInfo?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        let declaringType = method?.DeclaringType
        if method == nil || declaringType == nil {
            return false
        }
        let def = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(def, out var peReader, out var reader, out _) {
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
            for gpHandle in methodDef.GetGenericParameters() {
                let gp = reader.GetGenericParameter(gpHandle)
                for constraintHandle in gp.GetConstraints() {
                    let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                    if TryInspectEntityHandle(reader, constraint.Type, references, out info) {
                        return true
                    }
                }
            }
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
        return false
    }

    /// Checks whether [`method`](paramref)'s parameter mapping and argument conversions
    /// are applicable to the call's arguments (skipping generic constraint validation
    /// because the caller is probing a method whose constraints failed to load) (#6425).
    internal func IsMethodArgumentsApplicable(
        method MethodInfo?,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        explicitTypeArgs IReadOnlyList[Type]?,
        references ReferenceResolver?,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        let declaringType = method?.DeclaringType
        if method == nil || declaringType == nil {
            return false
        }
        let ownerTypeArgs[]?Type = if declaringType.IsConstructedGenericType {
            declaringType.GetGenericArguments()
        } else {
            default([]?Type)
        }
        let def = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(def, out var peReader, out var reader, out _) {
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
            let paramDecoder = ExtensionReceiverDecoder(def.Assembly, references, ownerTypeArgs)
            let paramSig = methodDef.DecodeSignature[ExtensionReceiverShape, int32](paramDecoder, 0)
            let genericParams = methodDef.GetGenericParameters()
            let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
            if explicitTypeArgCount > 0 && genericParams.Count != explicitTypeArgCount {
                return false
            }
            let bindings = Dictionary[int32, Type]()
            if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                for var i = 0; i < explicitTypeArgCount; i++ {
                    bindings[i] = explicitTypeArgs[i]
                }
            }
            return MetadataCallArgumentsMatch(
                reader,
                methodDef,
                paramSig.ParameterTypes,
                parameterOffset: 0,
                argumentTypes,
                argumentNames,
                genericParams,
                def.Assembly,
                references,
                bindings,
                allowBinding: explicitTypeArgCount == 0,
                skipConstraints: true,
                argIsNullLiteral: argIsNullLiteral
            )
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    /// Checks whether [`ownerType`](paramref) (or its hierarchy for instance calls) declares
    /// an accessible unavailable overload named [`methodName`](paramref) whose signature is
    /// applicable to the call and at least as specific / better-converting than
    /// [`chosenMethod`](paramref), so a missing dependency does not silently fall back to a
    /// worse overload (e.g. `M(object)` when `MissingToken M(string)` exists) (#6425).
    internal func TryFindBetterOrEqualUnavailableOverload(
        ownerType Type?,
        methodName string,
        isStatic bool,
        chosenMethod MethodInfo,
        chosenIsExpanded bool,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        explicitTypeArgs IReadOnlyList[Type]?,
        canAccessInternalsOf((Type?) -> bool)?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if ownerType == nil || string.IsNullOrEmpty(methodName) {
            return false
        }
        // Static lookup stops at the nearest declaring level (ImportedClassSymbol.FindNearestNamedMemberLevel),
        // so only unavailable static overloads on chosenMethod's own declaring level can compete (#6425).
        let levels = if isStatic {
            let single = List[Type](1)
            single.Add(chosenMethod.DeclaringType ?? ownerType)
            single
        } else {
            CollectHierarchyLevels(ownerType, includeInterfaces: ownerType.IsInterface)
        }
        let memberKindFlag = if isStatic {
            BindingFlags.Static
        } else {
            BindingFlags.Instance
        }
        var anyUnavailable = false
        for level in levels {
            let levelIncludeInternal = canAccessInternalsOf?(level) ?? false
            let flags = ClrMemberVisibility.Widen(BindingFlags.Public | memberKindFlag, levelIncludeInternal)
            for m in ClrTypeUtilities.GetUnavailableDeclaredMethods(level, flags) {
                if ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) && ClrMemberVisibility.IsVisible(
                    m,
                    levelIncludeInternal
                ) {
                    anyUnavailable = true
                    break
                }
            }
            if anyUnavailable {
                break
            }
        }
        if !anyUnavailable {
            return false
        }
        var chosenParams[]ParameterInfo
        try {
            chosenParams = chosenMethod.GetParameters()
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        let chosenParamTypes = MapChosenMethodArgumentParamTypes(
            chosenParams,
            chosenIsExpanded,
            argumentTypes.Count,
            argumentNames
        )
        if chosenParamTypes == nil {
            return false
        }
        let scanner = MissingTypeSignatureScanner(references)
        let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
        for level in levels {
            let levelIncludeInternal = canAccessInternalsOf?(level) ?? false
            let flags = ClrMemberVisibility.Widen(BindingFlags.Public | memberKindFlag, levelIncludeInternal)
            let unavailable = ClrTypeUtilities.GetUnavailableDeclaredMethods(level, flags)
            if unavailable.Length == 0 {
                continue
            }
            let ownerTypeArgs[]?Type = if level.IsConstructedGenericType {
                level.GetGenericArguments()
            } else {
                default([]?Type)
            }
            let def = UnwrapDefinition(level)
            if !TryOpenTypeDefinition(def, out var peReader, out var reader, out _) {
                continue
            }
            let paramDecoder = ExtensionReceiverDecoder(def.Assembly, references, ownerTypeArgs)
            using let owned = peReader
            for m in unavailable {
                if !ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) || !ClrMemberVisibility.IsVisible(
                    m,
                    levelIncludeInternal
                ) {
                    continue
                }
                try {
                    let token = m.MetadataToken
                    let row = token & 0x00FFFFFF
                    if (token & 0xFF000000) != 0x06000000 || row <= 0 || row > reader.MethodDefinitions.Count {
                        continue
                    }
                    let methodDef = reader.GetMethodDefinition(MetadataTokens.MethodDefinitionHandle(token))
                    if ((methodDef.Attributes & MethodAttributes.Static) != 0) != isStatic {
                        continue
                    }
                    var missingInSig MissingAssemblyReferenceInfo = default(MissingAssemblyReferenceInfo)
                    let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                    var foundMissing = TryFirstMissing(sig, out missingInSig)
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
                    let paramSig = methodDef.DecodeSignature[ExtensionReceiverShape, int32](paramDecoder, 0)
                    let genericParams = methodDef.GetGenericParameters()
                    if explicitTypeArgCount > 0 && genericParams.Count != explicitTypeArgCount {
                        continue
                    }
                    let bindings = Dictionary[int32, Type]()
                    if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                        for var i = 0; i < explicitTypeArgCount; i++ {
                            bindings[i] = explicitTypeArgs[i]
                        }
                    }
                    let unavailConcreteParams = List[Type?](argumentTypes.Count)
                    var unavailIsExpanded = false
                    if !MetadataCallArgumentsMatchCore(
                        reader,
                        methodDef,
                        paramSig.ParameterTypes,
                        parameterOffset: 0,
                        argumentTypes,
                        argumentNames,
                        genericParams,
                        def.Assembly,
                        references,
                        bindings,
                        allowBinding: explicitTypeArgCount == 0,
                        skipConstraints: false,
                        outMappedParamTypes: unavailConcreteParams,
                        outIsExpanded: out unavailIsExpanded,
                        argIsNullLiteral: argIsNullLiteral
                    ) {
                        continue
                    }
                    if IsUnavailableOverloadBetterOrEqual(
                        argumentTypes,
                        chosenParamTypes,
                        chosenParams.Length,
                        chosenMethod.IsGenericMethod,
                        chosenIsExpanded,
                        unavailConcreteParams,
                        paramSig.ParameterTypes.Length,
                        genericParams.Count > 0,
                        unavailIsExpanded
                    ) {
                        info = missingInSig
                        return true
                    }
                } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
            }
        }
        return false
    }

    private func MapChosenMethodArgumentParamTypes(
        chosenParams[]ParameterInfo,
        chosenIsExpanded bool,
        argCount int32,
        argumentNames IReadOnlyList[string?]?
    )[]?Type? {
        let mapped = [argCount]Type?
        let paramsSlot = chosenParams.Length - 1
        for var a = 0; a < argCount; a++ {
            let argName = if argumentNames != nil && a < argumentNames.Count {
                argumentNames[a]
            } else {
                default(string?)
            }
            if !string.IsNullOrEmpty(argName) {
                var found Type? = nil
                for p in chosenParams {
                    if string.Equals(p.Name, argName, StringComparison.Ordinal) {
                        found = p.ParameterType
                        break
                    }
                }
                if found == nil {
                    return nil
                }
                mapped[a] = found
            } else if chosenIsExpanded && paramsSlot >= 0 && a >= paramsSlot {
                mapped[a] = chosenParams[paramsSlot].ParameterType.GetElementType()
            } else if a < chosenParams.Length {
                mapped[a] = chosenParams[a].ParameterType
            } else {
                return nil
            }
        }
        return mapped
    }

    private func IsUnavailableOverloadBetterOrEqual(
        argumentTypes IReadOnlyList[Type?],
        chosenParamTypes[]Type?,
        chosenDeclaredParamCount int32,
        chosenIsGeneric bool,
        chosenIsExpanded bool,
        unavailParamTypes List[Type?],
        unavailDeclaredParamCount int32,
        unavailIsGeneric bool,
        unavailIsExpanded bool
    ) bool {
        if unavailParamTypes.Count != argumentTypes.Count || chosenParamTypes.Length != argumentTypes.Count {
            return false
        }
        var unavailBetter = false
        var chosenBetter = false
        for var i = 0; i < argumentTypes.Count; i++ {
            let argClr = argumentTypes[i]
            let chosenParam = chosenParamTypes[i]
            let unavailParam = unavailParamTypes[i]
            if chosenParam == nil || unavailParam == nil {
                continue
            }
            if ClrTypeUtilities.AreSame(chosenParam, unavailParam) {
                continue
            }
            let chosenConv = ClrOverloadResolution.ClassifyImplicit(chosenParam, argClr)
            let unavailConv = ClrOverloadResolution.ClassifyImplicit(unavailParam, argClr)
            if unavailConv == ClrOverloadResolution.ImplicitConversionKind.Identity &&
                chosenConv != ClrOverloadResolution.ImplicitConversionKind.Identity {
                unavailBetter = true
            } else if chosenConv == ClrOverloadResolution.ImplicitConversionKind.Identity &&
                unavailConv != ClrOverloadResolution.ImplicitConversionKind.Identity {
                chosenBetter = true
            } else {
                let uToC = ClrOverloadResolution.ClassifyImplicit(chosenParam, unavailParam) !=
                ClrOverloadResolution.ImplicitConversionKind.None
                let cToU = ClrOverloadResolution.ClassifyImplicit(unavailParam, chosenParam) !=
                ClrOverloadResolution.ImplicitConversionKind.None
                if uToC && !cToU {
                    unavailBetter = true
                } else if cToU && !uToC {
                    chosenBetter = true
                }
            }
        }
        // Phase 1 (C# §12.6.4.3 / RankApplicable): the healthy overload strictly wins
        // only if it is better on at least one argument and worse on none. An ambiguous
        // split (both chosenBetter and unavailBetter) does NOT let the healthy overload win.
        if chosenBetter && !unavailBetter {
            return false
        }
        if unavailBetter {
            return true
        }
        // Phase 2 tie-breakers (in RankApplicable order): fewer declared parameters
        // (omitted optional parameters), non-expanded over expanded params, non-generic
        // over generic. If still tied (ambiguous), report GS0647 rather than picking silently.
        if chosenDeclaredParamCount < unavailDeclaredParamCount {
            return false
        }
        if unavailDeclaredParamCount < chosenDeclaredParamCount {
            return true
        }
        if !chosenIsExpanded && unavailIsExpanded {
            return false
        }
        if !unavailIsExpanded && chosenIsExpanded {
            return true
        }
        if !chosenIsGeneric && unavailIsGeneric {
            return false
        }
        if !unavailIsGeneric && chosenIsGeneric {
            return true
        }
        return true
    }

    private func CollectHierarchyLevels(ownerType Type, includeInterfaces bool) List[Type] {
        let visited = HashSet[Type](ReferenceEqualityComparer.Instance)
        let levels = List[Type]()
        for var cur Type? = ownerType; cur != nil; cur = ClrTypeUtilities.SafeGetBaseType(cur) {
            if visited.Add(cur) {
                levels.Add(cur)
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

    /// Finds a missing assembly reference on an unavailable visible instance method of
    /// [`clrType`](paramref) (or its reachable hierarchy) matching [`methodName`](paramref),
    /// parameter mapping, G# implicit argument conversions, and generic constraints so
    /// extension fallbacks do not silently hijack a shadowed or broken instance call (#6425).
    internal func TryFindMissingApplicableInstanceMethod(
        clrType Type?,
        methodName string,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        explicitTypeArgs IReadOnlyList[Type]?,
        canAccessInternalsOf((Type?) -> bool)?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if clrType == nil || string.IsNullOrEmpty(methodName) {
            return false
        }
        let levels = CollectHierarchyLevels(clrType, includeInterfaces: clrType.IsInterface)
        let scanner = MissingTypeSignatureScanner(references)
        let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
        for level in levels {
            let levelIncludeInternal = canAccessInternalsOf?(level) ?? false
            let flags = ClrMemberVisibility.Widen(BindingFlags.Public | BindingFlags.Instance, levelIncludeInternal)
            let unavailable = ClrTypeUtilities.GetUnavailableDeclaredMethods(level, flags)
            if unavailable.Length == 0 {
                continue
            }
            var hasCandidate = false
            for m in unavailable {
                if ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) && ClrMemberVisibility.IsVisible(
                    m,
                    levelIncludeInternal
                ) {
                    hasCandidate = true
                    break
                }
            }
            if !hasCandidate {
                continue
            }
            let ownerTypeArgs[]?Type = if level.IsConstructedGenericType {
                level.GetGenericArguments()
            } else {
                default([]?Type)
            }
            let def = UnwrapDefinition(level)
            if !TryOpenTypeDefinition(def, out var peReader, out var reader, out _) {
                continue
            }
            let paramDecoder = ExtensionReceiverDecoder(def.Assembly, references, ownerTypeArgs)
            using let owned = peReader
            for m in unavailable {
                if !ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) || !ClrMemberVisibility.IsVisible(
                    m,
                    levelIncludeInternal
                ) {
                    continue
                }
                try {
                    let token = m.MetadataToken
                    let row = token & 0x00FFFFFF
                    if (token & 0xFF000000) != 0x06000000 || row <= 0 || row > reader.MethodDefinitions.Count {
                        continue
                    }
                    let methodDef = reader.GetMethodDefinition(MetadataTokens.MethodDefinitionHandle(token))
                    if (methodDef.Attributes & MethodAttributes.Static) != 0 {
                        continue
                    }
                    var missingInSig MissingAssemblyReferenceInfo = default(MissingAssemblyReferenceInfo)
                    let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                    var foundMissing = TryFirstMissing(sig, out missingInSig)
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
                    let paramSig = methodDef.DecodeSignature[ExtensionReceiverShape, int32](paramDecoder, 0)
                    let genericParams = methodDef.GetGenericParameters()
                    if explicitTypeArgCount > 0 && genericParams.Count != explicitTypeArgCount {
                        continue
                    }
                    let bindings = Dictionary[int32, Type]()
                    if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                        for var i = 0; i < explicitTypeArgCount; i++ {
                            bindings[i] = explicitTypeArgs[i]
                        }
                    }
                    if MetadataCallArgumentsMatch(
                        reader,
                        methodDef,
                        paramSig.ParameterTypes,
                        parameterOffset: 0,
                        argumentTypes,
                        argumentNames,
                        genericParams,
                        def.Assembly,
                        references,
                        bindings,
                        allowBinding: explicitTypeArgCount == 0,
                        argIsNullLiteral: argIsNullLiteral
                    ) {
                        info = missingInSig
                        return true
                    }
                } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
            }
        }
        return false
    }

    /// Validates non-receiver call arguments against decoded metadata parameter shapes using
    /// named/positional parameter mapping, expanded `params` matching, G# implicit conversions
    /// via (cref:ClrOverloadResolution.ClassifyImplicit), generic inference, and constraint
    /// validation (#6425).
    private func MetadataCallArgumentsMatch(
        reader MetadataReader,
        methodDef MethodDefinition,
        paramShapes ImmutableArray[ExtensionReceiverShape],
        parameterOffset int32,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        genericParams GenericParameterHandleCollection,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type],
        allowBinding bool,
        skipConstraints bool = false,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool -> MetadataCallArgumentsMatchCore(
        reader,
        methodDef,
        paramShapes,
        parameterOffset,
        argumentTypes,
        argumentNames,
        genericParams,
        owningAssembly,
        references,
        bindings,
        allowBinding,
        skipConstraints,
        outMappedParamTypes: nil,
        outIsExpanded: out _,
        argIsNullLiteral: argIsNullLiteral
    )

    private func MetadataCallArgumentsMatchCore(
        reader MetadataReader,
        methodDef MethodDefinition,
        paramShapes ImmutableArray[ExtensionReceiverShape],
        parameterOffset int32,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        genericParams GenericParameterHandleCollection,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type],
        allowBinding bool,
        skipConstraints bool,
        outMappedParamTypes List[Type?]?,
        out outIsExpanded bool,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        outIsExpanded = false
        let totalParams = paramShapes.Length
        if totalParams < parameterOffset {
            return false
        }
        let callableParamCount = totalParams - parameterOffset
        let paramNames = [callableParamCount]string?
        let paramHasDefault = [callableParamCount]bool
        let paramIsIn = [callableParamCount]bool
        var hasParams = false
        for paramHandle in methodDef.GetParameters() {
            let param = reader.GetParameter(paramHandle)
            let seq = param.SequenceNumber
            if seq <= parameterOffset || seq > totalParams {
                continue
            }
            let slot = seq - 1 - parameterOffset
            paramNames[slot] = reader.GetString(param.Name)
            paramHasDefault[slot] = (param.Attributes & ParameterAttributes.HasDefault) != 0
            paramIsIn[slot] = (param.Attributes & ParameterAttributes.In) != 0 &&
                (param.Attributes & ParameterAttributes.Out) == 0
            if seq == totalParams &&
                paramShapes[totalParams - 1].Kind == ExtensionReceiverKind.SZArray &&
                HasParamArrayAttributeInMetadata(reader, param.GetCustomAttributes()) {
                hasParams = true
            }
        }
        if TryMatchMappedArguments(
            paramShapes,
            parameterOffset,
            paramNames,
            paramHasDefault,
            paramIsIn,
            hasParams: false,
            argumentTypes,
            argumentNames,
            genericParams,
            reader,
            owningAssembly,
            references,
            bindings,
            allowBinding,
            skipConstraints,
            outMappedParamTypes,
            argIsNullLiteral
        ) {
            outIsExpanded = false
            return true
        }
        if hasParams {
            let expandedBindings = Dictionary[int32, Type](bindings)
            outMappedParamTypes?.Clear()
            if TryMatchMappedArguments(
                paramShapes,
                parameterOffset,
                paramNames,
                paramHasDefault,
                paramIsIn,
                hasParams: true,
                argumentTypes,
                argumentNames,
                genericParams,
                reader,
                owningAssembly,
                references,
                expandedBindings,
                allowBinding,
                skipConstraints,
                outMappedParamTypes,
                argIsNullLiteral
            ) {
                bindings.Clear()
                for kv in expandedBindings {
                    bindings[kv.Key] = kv.Value
                }
                outIsExpanded = true
                return true
            }
        }
        return false
    }

    private func TryMatchMappedArguments(
        paramShapes ImmutableArray[ExtensionReceiverShape],
        parameterOffset int32,
        paramNames[]string?,
        paramHasDefault[]bool,
        paramIsIn[]bool,
        hasParams bool,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        genericParams GenericParameterHandleCollection,
        reader MetadataReader,
        owningAssembly Assembly,
        references ReferenceResolver?,
        bindings Dictionary[int32, Type],
        allowBinding bool,
        skipConstraints bool,
        outMappedParamTypes List[Type?]?,
        argIsNullLiteral IReadOnlyList[bool]?
    ) bool {
        let callableParamCount = paramNames.Length
        let argCount = argumentTypes.Count
        if !hasParams && argCount > callableParamCount {
            return false
        }
        let assigned = [callableParamCount]bool
        let mappedPairs = List[(ArgIndex int32, ArgClr Type?, Shape ExtensionReceiverShape, IsIn bool)](argCount)
        let paramsSlot = callableParamCount - 1
        var seenNamed = false
        for var a = 0; a < argCount; a++ {
            let argName = if argumentNames != nil && a < argumentNames.Count {
                argumentNames[a]
            } else {
                default(string?)
            }
            if !string.IsNullOrEmpty(argName) {
                seenNamed = true
                var targetSlot = -1
                for var s = 0; s < callableParamCount; s++ {
                    if string.Equals(paramNames[s], argName, StringComparison.Ordinal) {
                        targetSlot = s
                        break
                    }
                }
                if targetSlot < 0 || assigned[targetSlot] {
                    return false
                }
                if hasParams && targetSlot == paramsSlot {
                    return false
                }
                assigned[targetSlot] = true
                mappedPairs.Add((a, argumentTypes[a], paramShapes[parameterOffset + targetSlot], paramIsIn[targetSlot]))
            } else {
                if seenNamed {
                    return false
                }
                if hasParams && a >= paramsSlot {
                    let paramsShape = paramShapes[parameterOffset + paramsSlot]
                    if paramsShape.TypeArguments.IsDefaultOrEmpty {
                        return false
                    }
                    assigned[paramsSlot] = true
                    mappedPairs.Add((a, argumentTypes[a], paramsShape.TypeArguments[0], false))
                } else {
                    if a >= callableParamCount || assigned[a] {
                        return false
                    }
                    assigned[a] = true
                    mappedPairs.Add((a, argumentTypes[a], paramShapes[parameterOffset + a], paramIsIn[a]))
                }
            }
        }
        for var s = 0; s < callableParamCount; s++ {
            if !assigned[s] && !paramHasDefault[s] && !(hasParams && s == paramsSlot) {
                return false
            }
        }
        let candidateBindings = Dictionary[int32, Type](bindings)
        for pair in mappedPairs {
            let argClr = pair.ArgClr
            let expectedShape = pair.Shape
            if expectedShape.Kind == ExtensionReceiverKind.Unresolved {
                continue
            }
            if argClr == nil {
                let isNull = argIsNullLiteral != nil &&
                    pair.ArgIndex < argIsNullLiteral.Count &&
                    argIsNullLiteral[pair.ArgIndex]
                if isNull && TryConstructShapeType(expectedShape, candidateBindings, out var nullTargetClr) {
                    if ClrOverloadResolution.ClassifyImplicit(nullTargetClr, nil) ==
                    ClrOverloadResolution.ImplicitConversionKind.None {
                        return false
                    }
                }
                continue
            }
            if TryConstructShapeType(expectedShape, candidateBindings, out var expectedClr) {
                var conv = ClrOverloadResolution.ClassifyImplicit(expectedClr, argClr)
                if conv == ClrOverloadResolution.ImplicitConversionKind.None &&
                    pair.IsIn &&
                    expectedClr.IsByRef &&
                    !argClr.IsByRef &&
                    expectedClr.GetElementType() is {} inElem {
                    conv = ClrOverloadResolution.ClassifyImplicit(inElem, argClr)
                }
                if conv == ClrOverloadResolution.ImplicitConversionKind.None {
                    return false
                }
            } else if !ExtensionReceiverMatches(
                expectedShape,
                argClr,
                genericParams,
                reader,
                owningAssembly,
                references,
                candidateBindings,
                ReceiverMatchDirection.Covariant,
                allowBinding: allowBinding
            ) {
                return false
            }
        }
        if candidateBindings.Count != genericParams.Count {
            return false
        }
        if !skipConstraints &&
            !AllMetadataGenericConstraintsSatisfied(
            candidateBindings,
            genericParams,
            reader,
            owningAssembly,
            references
        ) {
            return false
        }
        if outMappedParamTypes != nil {
            outMappedParamTypes.Clear()
            for pair in mappedPairs {
                if TryConstructShapeType(pair.Shape, candidateBindings, out var constructedParam) {
                    outMappedParamTypes.Add(constructedParam)
                } else {
                    outMappedParamTypes.Add(nil)
                }
            }
        }
        bindings.Clear()
        for kv in candidateBindings {
            bindings[kv.Key] = kv.Value
        }
        return true
    }

    private func HasParamArrayAttributeInMetadata(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection
    ) bool {
        for attrHandle in attributes {
            let attr = reader.GetCustomAttribute(attrHandle)
            if attr.Constructor.Kind == HandleKind.MemberReference {
                let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                if memberRef.Parent.Kind == HandleKind.TypeReference {
                    let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                    if reader.StringComparer.Equals(typeRef.Name, "ParamArrayAttribute") &&
                        reader.StringComparer.Equals(typeRef.Namespace, "System") {
                        return true
                    }
                }
            }
        }
        return false
    }

    /// Checks whether an imported `[Extension]` holder declares a visible unavailable
    /// extension overload named [`methodName`](paramref) that is applicable to the call and
    /// at least as specific / better-converting than [`chosenMethod`](paramref) (#6425).
    internal func TryFindBetterOrEqualMissingExtensionOverload(
        holderType Type?,
        methodName string,
        receiverClrType Type?,
        chosenMethod MethodInfo,
        chosenIsExpanded bool,
        argumentTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        explicitTypeArgs IReadOnlyList[Type]?,
        references ReferenceResolver?,
        consumerAssemblyName string?,
        out info MissingAssemblyReferenceInfo,
        argIsNullLiteral IReadOnlyList[bool]? = nil
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if holderType == nil || string.IsNullOrEmpty(methodName) || receiverClrType == nil {
            return false
        }
        let canAccessInternals = references?.CanAccessInternalMembers(holderType.Assembly, consumerAssemblyName) == true
        let flags = ClrMemberVisibility.Widen(BindingFlags.Public | BindingFlags.Static, canAccessInternals)
        var anyUnavailable = false
        for m in ClrTypeUtilities.GetUnavailableDeclaredMethods(holderType, flags) {
            if ClrTypeUtilities.EmittedMemberNameMatches(m, methodName) && ClrMemberVisibility.IsVisible(
                m,
                canAccessInternals
            ) {
                anyUnavailable = true
                break
            }
        }
        if !anyUnavailable {
            return false
        }
        var chosenParams[]ParameterInfo
        try {
            chosenParams = chosenMethod.GetParameters()
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        if chosenParams.Length == 0 {
            return false
        }
        let chosenNonReceiverParams = [chosenParams.Length - 1]ParameterInfo
        for var i = 1; i < chosenParams.Length; i++ {
            chosenNonReceiverParams[i - 1] = chosenParams[i]
        }
        let chosenArgParamTypes = MapChosenMethodArgumentParamTypes(
            chosenNonReceiverParams,
            chosenIsExpanded,
            argumentTypes.Count,
            argumentNames
        )
        if chosenArgParamTypes == nil {
            return false
        }
        let fullArgTypes = [1 + argumentTypes.Count]Type?
        fullArgTypes[0] = receiverClrType
        for var i = 0; i < argumentTypes.Count; i++ {
            fullArgTypes[1 + i] = argumentTypes[i]
        }
        let fullChosenParamTypes = [1 + chosenArgParamTypes.Length]Type?
        fullChosenParamTypes[0] = chosenParams[0].ParameterType
        for var i = 0; i < chosenArgParamTypes.Length; i++ {
            fullChosenParamTypes[1 + i] = chosenArgParamTypes[i]
        }
        let definition = UnwrapDefinition(holderType)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let scanner = MissingTypeSignatureScanner(references)
        let receiverDecoder = ExtensionReceiverDecoder(definition.Assembly, references)
        let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
        for methodHandle in typeDef.GetMethods() {
            let methodDef = reader.GetMethodDefinition(methodHandle)
            if (methodDef.Attributes & MethodAttributes.Static) == 0 || !reader.StringComparer.Equals(
                methodDef.Name,
                methodName
            ) {
                continue
            }
            let access = methodDef.Attributes & MethodAttributes.MemberAccessMask
            let visible = access == MethodAttributes.Public ||
                (canAccessInternals && (access == MethodAttributes.Assembly || access == MethodAttributes.FamORAssem))
            if !visible || !HasExtensionAttributeInMetadata(reader, methodDef.GetCustomAttributes()) {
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
                if explicitTypeArgCount > 0 && genericParams.Count != explicitTypeArgCount {
                    continue
                }
                let bindings = Dictionary[int32, Type]()
                if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                    for var i = 0; i < explicitTypeArgCount; i++ {
                        bindings[i] = explicitTypeArgs[i]
                    }
                }
                let allowBinding = explicitTypeArgCount == 0
                if !ExtensionReceiverMatches(
                    receiverSig.ParameterTypes[0],
                    receiverClrType,
                    genericParams,
                    reader,
                    definition.Assembly,
                    references,
                    bindings,
                    ReceiverMatchDirection.Covariant,
                    allowBinding: allowBinding
                ) {
                    continue
                }
                let unavailArgParams = List[Type?](argumentTypes.Count)
                var unavailIsExpanded = false
                if !MetadataCallArgumentsMatchCore(
                    reader,
                    methodDef,
                    receiverSig.ParameterTypes,
                    parameterOffset: 1,
                    argumentTypes,
                    argumentNames,
                    genericParams,
                    definition.Assembly,
                    references,
                    bindings,
                    allowBinding: allowBinding,
                    skipConstraints: false,
                    outMappedParamTypes: unavailArgParams,
                    outIsExpanded: out unavailIsExpanded,
                    argIsNullLiteral: argIsNullLiteral
                ) {
                    continue
                }
                let fullUnavailParams = List[Type?](1 + unavailArgParams.Count)
                if TryConstructShapeType(receiverSig.ParameterTypes[0], bindings, out var unavailRecvClr) {
                    fullUnavailParams.Add(unavailRecvClr)
                } else {
                    fullUnavailParams.Add(nil)
                }
                fullUnavailParams.AddRange(unavailArgParams)
                if IsUnavailableOverloadBetterOrEqual(
                    fullArgTypes,
                    fullChosenParamTypes,
                    chosenParams.Length,
                    chosenMethod.IsGenericMethod,
                    chosenIsExpanded,
                    fullUnavailParams,
                    receiverSig.ParameterTypes.Length,
                    genericParams.Count > 0,
                    unavailIsExpanded
                ) {
                    info = missingInSig
                    return true
                }
            } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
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
        out info MissingAssemblyReferenceInfo,
        argumentTypes IReadOnlyList[Type?]? = nil,
        argumentNames IReadOnlyList[string?]? = nil,
        explicitTypeArgs IReadOnlyList[Type]? = nil,
        argIsNullLiteral IReadOnlyList[bool]? = nil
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
        let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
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
                let genericParamCount = genericParams.Count
                if explicitTypeArgCount > 0 && genericParamCount != explicitTypeArgCount {
                    continue
                }
                let bindings = Dictionary[int32, Type]()
                if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                    for var i = 0; i < explicitTypeArgCount; i++ {
                        bindings[i] = explicitTypeArgs[i]
                    }
                }
                let allowBinding = explicitTypeArgCount == 0
                if !ExtensionReceiverMatches(
                    receiverSig.ParameterTypes[0],
                    receiverClrType,
                    genericParams,
                    reader,
                    definition.Assembly,
                    references,
                    bindings,
                    ReceiverMatchDirection.Covariant,
                    allowBinding: allowBinding
                ) {
                    continue
                }
                if MetadataCallArgumentsMatch(
                    reader,
                    methodDef,
                    receiverSig.ParameterTypes,
                    parameterOffset: 1,
                    argumentTypes ?? Array.Empty[Type?](),
                    argumentNames,
                    genericParams,
                    definition.Assembly,
                    references,
                    bindings,
                    allowBinding: allowBinding,
                    argIsNullLiteral: argIsNullLiteral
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

    private func IsMethodVisibleInMetadata(attrs MethodAttributes, allowInternal bool) bool {
        let access = attrs & MethodAttributes.MemberAccessMask
        return access == MethodAttributes.Public ||
            (allowInternal && (access == MethodAttributes.Assembly || access == MethodAttributes.FamORAssem))
    }

    private func IsFieldVisibleInMetadata(attrs FieldAttributes, allowInternal bool) bool {
        let access = attrs & FieldAttributes.FieldAccessMask
        return access == FieldAttributes.Public ||
            (allowInternal && (access == FieldAttributes.Assembly || access == FieldAttributes.FamORAssem))
    }

    private func IsPropertyVisibleInMetadata(
        reader MetadataReader,
        propDef PropertyDefinition,
        allowInternal bool
    ) bool {
        let accessors = propDef.GetAccessors()
        if !accessors.Getter.IsNil &&
            IsMethodVisibleInMetadata(reader.GetMethodDefinition(accessors.Getter).Attributes, allowInternal) {
            return true
        }
        if !accessors.Setter.IsNil &&
            IsMethodVisibleInMetadata(reader.GetMethodDefinition(accessors.Setter).Attributes, allowInternal) {
            return true
        }
        return false
    }

    private func IsEventVisibleInMetadata(reader MetadataReader, eventDef EventDefinition, allowInternal bool) bool {
        let accessors = eventDef.GetAccessors()
        if !accessors.Adder.IsNil &&
            IsMethodVisibleInMetadata(reader.GetMethodDefinition(accessors.Adder).Attributes, allowInternal) {
            return true
        }
        if !accessors.Remover.IsNil &&
            IsMethodVisibleInMetadata(reader.GetMethodDefinition(accessors.Remover).Attributes, allowInternal) {
            return true
        }
        return false
    }

    private func TryFindMissingDeclaredMemberReference(
        definition Type,
        ownerTypeArgs[]?Type,
        memberName string,
        isStatic bool,
        allowInternal bool,
        references ReferenceResolver?,
        argumentTypes IReadOnlyList[Type?]?,
        argumentNames IReadOnlyList[string?]?,
        explicitTypeArgs IReadOnlyList[Type]?,
        argIsNullLiteral IReadOnlyList[bool]?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if !TryOpenTypeDefinition(definition, out var peReader, out var reader, out var typeDef) {
            return false
        }
        using let owned = peReader
        let scanner = MissingTypeSignatureScanner(references)
        let paramDecoder = if argumentTypes != nil {
            ExtensionReceiverDecoder(definition.Assembly, references, ownerTypeArgs)
        } else {
            default(ExtensionReceiverDecoder?)
        }
        let explicitTypeArgCount = explicitTypeArgs?.Count ?? 0
        try {
            if argumentTypes == nil {
                for propHandle in typeDef.GetProperties() {
                    let propDef = reader.GetPropertyDefinition(propHandle)
                    if !reader.StringComparer.Equals(propDef.Name, memberName) {
                        continue
                    }
                    if !PropertyMatchesStatic(reader, propDef, isStatic) ||
                        !IsPropertyVisibleInMetadata(reader, propDef, allowInternal) {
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
                    if fieldIsStatic != isStatic || !IsFieldVisibleInMetadata(fieldDef.Attributes, allowInternal) {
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
                    } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
                }
            }
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                if !reader.StringComparer.Equals(methodDef.Name, memberName) {
                    continue
                }
                let methodIsStatic = (methodDef.Attributes & MethodAttributes.Static) != 0
                if methodIsStatic != isStatic || !IsMethodVisibleInMetadata(methodDef.Attributes, allowInternal) {
                    continue
                }
                var missingInMethod MissingAssemblyReferenceInfo = default(MissingAssemblyReferenceInfo)
                var foundMissing = false
                try {
                    let sig = methodDef.DecodeSignature[MissingAssemblyReferenceInfo?, int32](scanner, 0)
                    foundMissing = TryFirstMissing(sig, out missingInMethod)
                } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException { }
                if !foundMissing {
                    for gpHandle in methodDef.GetGenericParameters() {
                        let gp = reader.GetGenericParameter(gpHandle)
                        for constraintHandle in gp.GetConstraints() {
                            let constraint = reader.GetGenericParameterConstraint(constraintHandle)
                            if TryInspectEntityHandle(reader, constraint.Type, references, out missingInMethod) {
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
                if argumentTypes != nil && paramDecoder != nil {
                    try {
                        let paramSig = methodDef.DecodeSignature[ExtensionReceiverShape, int32](paramDecoder, 0)
                        let genericParams = methodDef.GetGenericParameters()
                        if explicitTypeArgCount > 0 && genericParams.Count != explicitTypeArgCount {
                            continue
                        }
                        let bindings = Dictionary[int32, Type]()
                        if explicitTypeArgs != nil && explicitTypeArgCount > 0 {
                            for var i = 0; i < explicitTypeArgCount; i++ {
                                bindings[i] = explicitTypeArgs[i]
                            }
                        }
                        if !MetadataCallArgumentsMatch(
                            reader,
                            methodDef,
                            paramSig.ParameterTypes,
                            parameterOffset: 0,
                            argumentTypes,
                            argumentNames,
                            genericParams,
                            definition.Assembly,
                            references,
                            bindings,
                            allowBinding: explicitTypeArgCount == 0,
                            skipConstraints: true,
                            argIsNullLiteral: argIsNullLiteral
                        ) {
                            continue
                        }
                    } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
                        continue
                    }
                }
                info = missingInMethod
                return true
            }
            if argumentTypes == nil {
                for eventHandle in typeDef.GetEvents() {
                    let eventDef = reader.GetEventDefinition(eventHandle)
                    if !reader.StringComparer.Equals(eventDef.Name, memberName) {
                        continue
                    }
                    if !EventMatchesStatic(reader, eventDef, isStatic) ||
                        !IsEventVisibleInMetadata(reader, eventDef, allowInternal) {
                        continue
                    }
                    if TryInspectEntityHandle(reader, eventDef.Type, references, out info) {
                        return true
                    }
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
        let ownerTypeArgs[]?Type = if declaringType.IsConstructedGenericType {
            declaringType.GetGenericArguments()
        } else {
            default([]?Type)
        }
        let defType = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(defType, out var peReader, out var reader, out _) {
            return false
        }
        let _ = ReferenceResolver.TryGetResolverForAssembly(defType.Assembly, out var resolver)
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
                if !MetadataParamMatchesCandidateType(expected, actualType, ownerTypeArgs, resolver) {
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
        let ownerTypeArgs[]?Type = if declaringType.IsConstructedGenericType {
            declaringType.GetGenericArguments()
        } else {
            default([]?Type)
        }
        let defType = UnwrapDefinition(declaringType)
        if !TryOpenTypeDefinition(defType, out var peReader, out var reader, out _) {
            return false
        }
        let _ = ReferenceResolver.TryGetResolverForAssembly(defType.Assembly, out var resolver)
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
                if !MetadataParamMatchesCandidateType(
                    sig.ParameterTypes[i],
                    candidateIndexParams[i].ParameterType,
                    ownerTypeArgs,
                    resolver
                ) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            return false
        }
    }

    private func MetadataParamAssemblyMatches(
        expectedAsmName string?,
        fullName string,
        actualAsmName string?,
        references ReferenceResolver?
    ) bool {
        if string.IsNullOrEmpty(expectedAsmName) {
            return IsCoreOrBclAssemblyName(actualAsmName)
        }
        if string.Equals(actualAsmName, expectedAsmName, StringComparison.OrdinalIgnoreCase) {
            return true
        }
        if IsCoreFacadeAssemblyName(expectedAsmName) && IsCoreOrBclAssemblyName(actualAsmName) {
            return true
        }
        if references != nil &&
            TryFollowExportedTypeForwarder(expectedAsmName, fullName, references, out var forwardedIdentity) {
            return string.Equals(actualAsmName, forwardedIdentity.Name, StringComparison.OrdinalIgnoreCase) ||
                (IsCoreFacadeAssemblyName(forwardedIdentity.Name) && IsCoreOrBclAssemblyName(actualAsmName))
        }
        return false
    }

    private func MetadataParamMatchesCandidateType(
        shape MetadataParamShape,
        actualType Type,
        ownerTypeArgs[]?Type,
        references ReferenceResolver?
    ) bool {
        switch shape.Kind {
            case ParamSigKind.NamedType {
                if shape.FullName is not{} shapeFullName || shapeFullName.Length == 0 {
                    return false
                }
                if actualType.HasElementType || actualType.IsGenericParameter || actualType.IsConstructedGenericType {
                    return false
                }
                if !string.Equals(actualType.FullName, shapeFullName, StringComparison.Ordinal) {
                    return false
                }
                return MetadataParamAssemblyMatches(
                    shape.AssemblyName,
                    shapeFullName,
                    actualType.Assembly.GetName().Name,
                    references
                )
            }
            case ParamSigKind.ByRef {
                let elem = actualType.GetElementType()
                return actualType.IsByRef &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem, ownerTypeArgs, references)
            }
            case ParamSigKind.Pointer {
                let elem = actualType.GetElementType()
                return actualType.IsPointer &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem, ownerTypeArgs, references)
            }
            case ParamSigKind.SZArray {
                let elem = actualType.GetElementType()
                return actualType.IsSZArray &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem, ownerTypeArgs, references)
            }
            case ParamSigKind.MultiDimArray {
                let elem = actualType.GetElementType()
                return actualType.IsArray && !actualType.IsSZArray && actualType.GetArrayRank() == shape.ArrayRank &&
                    elem != nil &&
                    !shape.TypeArguments.IsDefaultOrEmpty &&
                    MetadataParamMatchesCandidateType(shape.TypeArguments[0], elem, ownerTypeArgs, references)
            }
            case ParamSigKind.GenericInstantiation {
                if !actualType.IsGenericType ||
                    actualType.IsGenericTypeDefinition ||
                    shape.TypeArguments.IsDefault ||
                    shape.FullName is not{} shapeFullName ||
                    shapeFullName.Length == 0 {
                    return false
                }
                let openDef = actualType.GetGenericTypeDefinition()
                if !string.Equals(openDef.FullName, shapeFullName, StringComparison.Ordinal) {
                    return false
                }
                if !MetadataParamAssemblyMatches(
                    shape.AssemblyName,
                    shapeFullName,
                    openDef.Assembly.GetName().Name,
                    references
                ) {
                    return false
                }
                let actualArgs = actualType.GetGenericArguments()
                if actualArgs.Length != shape.TypeArguments.Length {
                    return false
                }
                for var i = 0; i < actualArgs.Length; i++ {
                    if !MetadataParamMatchesCandidateType(
                        shape.TypeArguments[i],
                        actualArgs[i],
                        ownerTypeArgs,
                        references
                    ) {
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
                if ownerTypeArgs != nil &&
                    shape.GenericParameterIndex >= 0 &&
                    shape.GenericParameterIndex < ownerTypeArgs.Length {
                    return ClrTypeUtilities.AreSame(ownerTypeArgs[shape.GenericParameterIndex], actualType)
                }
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
            case ExtensionReceiverKind.ByRef {
                if shape.TypeArguments.IsDefaultOrEmpty {
                    return false
                }
                if receiverClrType.IsByRef {
                    let elem = receiverClrType.GetElementType()
                    return elem != nil &&
                        ExtensionReceiverMatches(
                        shape.TypeArguments[0],
                        elem,
                        methodGenericParams,
                        reader,
                        owningAssembly,
                        references,
                        bindings,
                        ReceiverMatchDirection.Exact,
                        allowBinding
                    )
                }
                // Extension `this ref S` / `this in S` on a value-type receiver passes `S` as receiverClrType.
                if ClrTypeUtilities.SafeIsValueType(receiverClrType) {
                    return ExtensionReceiverMatches(
                        shape.TypeArguments[0],
                        receiverClrType,
                        methodGenericParams,
                        reader,
                        owningAssembly,
                        references,
                        bindings,
                        ReceiverMatchDirection.Exact,
                        allowBinding
                    )
                }
                return false
            }
            case ExtensionReceiverKind.SZArray {
                // G# disallows implicit slice covariance (`[]T` is invariant, Conversion.gs:2041-2060).
                if shape.TypeArguments.IsDefaultOrEmpty {
                    return false
                }
                if !receiverClrType.IsSZArray {
                    if direction == ReceiverMatchDirection.Contravariant &&
                        TryConstructShapeType(shape, bindings, out var expectedArray) {
                        return MatchesConcreteType(expectedArray, receiverClrType, ReceiverMatchDirection.Contravariant)
                    }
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
                if shape.TypeArguments.IsDefaultOrEmpty {
                    return false
                }
                if !receiverClrType.IsArray || receiverClrType.IsSZArray || receiverClrType.GetArrayRank() != shape
                    .ArrayRank {
                    if direction == ReceiverMatchDirection.Contravariant &&
                        TryConstructShapeType(shape, bindings, out var expectedGrid) {
                        return MatchesConcreteType(expectedGrid, receiverClrType, ReceiverMatchDirection.Contravariant)
                    }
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
                if direction == ReceiverMatchDirection.Contravariant {
                    if TryConstructShapeType(shape, bindings, out var expectedConstructed) {
                        return MatchesConcreteType(
                            expectedConstructed,
                            receiverClrType,
                            ReceiverMatchDirection.Contravariant
                        )
                    }
                    return false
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

    private func TryConstructShapeType(
        shape ExtensionReceiverShape,
        bindings Dictionary[int32, Type],
        @NotNullWhen(true) out constructed Type?
    ) bool {
        constructed = nil
        switch shape.Kind {
            case ExtensionReceiverKind.ConcreteType {
                constructed = shape.ResolvedType
                return constructed != nil
            }
            case ExtensionReceiverKind.GenericMethodParameter {
                return bindings.TryGetValue(shape.GenericParameterIndex, out constructed)
            }
            case ExtensionReceiverKind.ByRef {
                if shape.TypeArguments.IsDefaultOrEmpty ||
                    !TryConstructShapeType(shape.TypeArguments[0], bindings, out var elem) {
                    return false
                }
                try {
                    constructed = elem.MakeByRefType()
                    return true
                } catch (Exception) {
                    return false
                }
            }
            case ExtensionReceiverKind.SZArray {
                if shape.TypeArguments.IsDefaultOrEmpty ||
                    !TryConstructShapeType(shape.TypeArguments[0], bindings, out var elem) {
                    return false
                }
                try {
                    constructed = elem.MakeArrayType()
                    return true
                } catch (Exception) {
                    return false
                }
            }
            case ExtensionReceiverKind.MultiDimArray {
                if shape.TypeArguments.IsDefaultOrEmpty ||
                    !TryConstructShapeType(shape.TypeArguments[0], bindings, out var elem) {
                    return false
                }
                try {
                    constructed = elem.MakeArrayType(shape.ArrayRank)
                    return true
                } catch (Exception) {
                    return false
                }
            }
            case ExtensionReceiverKind.GenericInstantiation {
                if shape.ResolvedType is not{} resolvedGeneric || shape.TypeArguments.IsDefault {
                    return false
                }
                let args = [shape.TypeArguments.Length]Type
                for var i = 0; i < shape.TypeArguments.Length; i++ {
                    if !TryConstructShapeType(shape.TypeArguments[i], bindings, out var argType) {
                        return false
                    }
                    args[i] = argType
                }
                try {
                    constructed = resolvedGeneric.MakeGenericType(args)
                    return true
                } catch (Exception) {
                    return false
                }
            }
            default {
                return false
            }
        }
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
        let visited = HashSet[string](StringComparer.OrdinalIgnoreCase)
        var currentAsmName = startAssemblySimpleName
        visited.Add(currentAsmName)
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
                        let exportedFull = if string.IsNullOrEmpty(ns) {
                            name
                        } else {
                            ns + "." + name
                        }
                        if string.Equals(exportedFull, fullName, StringComparison.Ordinal) || string.Equals(
                            exportedFull,
                            topLevelName,
                            StringComparison.Ordinal
                        ) {
                            let targetRef = asmReader.GetAssemblyReference(
                                cast[AssemblyReferenceHandle](exported.Implementation)
                            )
                            nextIdentity = AssemblyIdentity.FromReference(targetRef)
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
        var identity = AssemblyIdentity.FromReference(asmRef)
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
        ByRef,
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
        private let ownerTypeArgs[]?Type

        init(owningAssembly Assembly, references ReferenceResolver?, ownerTypeArgs[]?Type = nil) {
            this.owningAssembly = owningAssembly
            this.references = references
            this.ownerTypeArgs = ownerTypeArgs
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

        func GetByReferenceType(elementType ExtensionReceiverShape) ExtensionReceiverShape {
            if elementType.Kind == ExtensionReceiverKind.Unresolved {
                return ExtensionReceiverShape(ExtensionReceiverKind.Unresolved, nil)
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.ByRef, nil, ImmutableArray.Create(elementType))
        }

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

        func GetGenericTypeParameter(genericContext int32, index int32) ExtensionReceiverShape {
            if ownerTypeArgs != nil && index >= 0 && index < ownerTypeArgs.Length {
                return ExtensionReceiverShape(ExtensionReceiverKind.ConcreteType, ownerTypeArgs[index])
            }
            return ExtensionReceiverShape(ExtensionReceiverKind.AnyGenericParameter, nil)
        }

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
