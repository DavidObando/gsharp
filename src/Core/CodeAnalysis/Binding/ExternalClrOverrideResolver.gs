// <copyright file="ExternalClrOverrideResolver.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection

/// Resolves override declarations against virtual members inherited from an
/// imported CLR base class.
internal shared class ExternalClrOverrideResolver {
    private enum SourceSlotStatus {
        Missing,
        Implemented,
        AbstractMethod,
        AbstractAccessor
    }

    private enum AccessorKind {
        Getter,
        Setter,
        Add,
        Remove,
        Raise
    }

    internal data struct UnimplementedAbstractMember(
        DeclaringTypeName string,
        MemberName string,
        ReportedBySourceAbstractMethod bool
    ) : IEquatable[UnimplementedAbstractMember] { }

    internal struct MatchResult[T MemberInfo] {
        init(member T?, containingType TypeSymbol?, sawName bool, isSealed bool) {
            Member = member
            ContainingType = containingType
            SawName = sawName
            IsSealed = isSealed
        }

        prop Member T? {
            get;
        }

        prop ContainingType TypeSymbol? {
            get;
        }

        prop SawName bool {
            get;
        }

        prop IsSealed bool {
            get;
        }
    }

    private data struct TypeArgumentSubstitution(
        OpenDefinition Type?,
        TypeArguments ImmutableArray[TypeSymbol]
    ) : IEquatable[TypeArgumentSubstitution] { }

    internal func FindMethod(
        derivedType StructSymbol,
        name string,
        parameters ImmutableArray[ParameterSymbol],
        returnType TypeSymbol,
        returnRefKind RefKind,
        typeParameters ImmutableArray[TypeParameterSymbol],
        accessibility Accessibility,
        isAsync bool,
        isAsyncVoid bool,
        isValueTask bool,
        isSuspending bool,
        references ReferenceResolver,
        consumerAssemblyName string? = nil
    ) MatchResult[MethodInfo] {
        var sawName = false
        let externalBase = FindExternalBaseType(derivedType)
        let reflectionBaseType = GetReflectionBaseType(externalBase, references)
        let typeSubstitutions = BuildTypeArgumentSubstitutions(externalBase, references)
        let methodTypeArguments = BuildMethodTypeArguments(typeParameters)
        for method in EnumerateMethods(reflectionBaseType, name) {
            if !IsAccessibleOverrideTarget(method, accessibility, references, consumerAssemblyName) {
                continue
            }
            sawName = true
            // Issue #4413 / ADR-0174: compare imported G# suspend methods by
            // their source signature, while retaining the physical MethodInfo
            // for the emitted MethodImpl.
            let methodParameters = ImportedFunctionSymbol.GetLogicalParameters(method, out var hasHiddenContext)
            let importedIsSuspending = ImportedFunctionSymbol.IsSuspendingMethod(method)
            if importedIsSuspending != isSuspending || (importedIsSuspending && !hasHiddenContext) {
                continue
            }
            if method.GetGenericArguments().Length != typeParameters.Length ||
                !ParametersMatch(methodParameters, parameters, typeSubstitutions, method, methodTypeArguments) ||
                !ReturnMatches(
                    ClrNullability.GetSignatureType(method.ReturnParameter),
                    returnType,
                    externalBase!!,
                    returnRefKind,
                    typeSubstitutions,
                    method,
                    methodTypeArguments,
                    isAsync || isSuspending,
                    isAsyncVoid,
                    isValueTask || isSuspending,
                    allowCovariantReturn: !isSuspending
                ) {
                continue
            }
            if !method.IsVirtual || method.IsFinal {
                return MatchResult[MethodInfo](nil, externalBase, sawName, isSealed: true)
            }
            return MatchResult[MethodInfo](method, externalBase, sawName, isSealed: false)
        }
        return MatchResult[MethodInfo](nil, externalBase, sawName, isSealed: false)
    }

    internal func FindProperty(
        derivedType StructSymbol,
        name string,
        indexParameters ImmutableArray[ParameterSymbol],
        propertyType TypeSymbol,
        hasGetter bool,
        hasSetter bool,
        isInitOnly bool,
        getterAccessibility Accessibility,
        setterAccessibility Accessibility,
        references ReferenceResolver,
        returnRefKind RefKind = RefKind.None,
        consumerAssemblyName string? = nil
    ) MatchResult[PropertyInfo] {
        var sawName = false
        let externalBase = FindExternalBaseType(derivedType)
        let reflectionBaseType = GetReflectionBaseType(externalBase, references)
        let typeSubstitutions = BuildTypeArgumentSubstitutions(externalBase, references)
        for property in EnumerateProperties(reflectionBaseType, name) {
            let getter MethodInfo? = property.GetGetMethod(nonPublic: true)
            let setter MethodInfo? = property.GetSetMethod(nonPublic: true)
            if getter == nil && setter == nil {
                continue
            }
            if (hasGetter && getter == nil) ||
                (hasSetter && setter == nil) ||
                (!hasGetter && getter != nil) ||
                (!hasSetter && setter != nil) ||
                (
                    getter != nil &&
                        !IsAccessibleOverrideTarget(getter, getterAccessibility, references, consumerAssemblyName)
                ) ||
                (
                    setter != nil &&
                        !IsAccessibleOverrideTarget(setter, setterAccessibility, references, consumerAssemblyName)
                ) {
                continue
            }
            sawName = true
            if setter != nil && ImportedTypeSymbol.IsInitOnlySetter(setter) != isInitOnly {
                continue
            }
            // Issue #3879: the by-ref return is part of the property signature,
            // not a decoration on it. A CLR by-ref property reports its type as
            // `T&`, so BOTH halves have to be compared against the G# side —
            // the ref-kind, and then the POINTEE against the declared type.
            // Without this an `override prop P ref T` silently matched a
            // by-value base slot (and a real override of an external `T&`
            // property could never match, because `T&` never equals `T`).
            // A mismatch falls through to the `sawName` arm below, which is the
            // signature-mismatch diagnostic rather than "no base to override".
            let signatureType = ClrNullability.GetSignatureType(property)
            let externalIsByRef = signatureType.IsByRef
            if RefCapabilities.GetReturnRefKind(property) != returnRefKind {
                continue
            }
            let comparablePropertyType = if externalIsByRef {
                signatureType.GetElementType()
            } else {
                signatureType
            }
            if !ParametersMatch(property.GetIndexParameters(), indexParameters, typeSubstitutions) ||
                !PropertyTypeMatches(comparablePropertyType, propertyType, hasSetter, typeSubstitutions) {
                continue
            }
            if (getter != nil && (!getter.IsVirtual || getter.IsFinal)) ||
                (setter != nil && (!setter.IsVirtual || setter.IsFinal)) {
                return MatchResult[PropertyInfo](nil, externalBase, sawName, isSealed: true)
            }
            return MatchResult[PropertyInfo](property, externalBase, sawName, isSealed: false)
        }
        return MatchResult[PropertyInfo](nil, externalBase, sawName, isSealed: false)
    }

    internal func FindEvent(
        derivedType StructSymbol,
        name string,
        handlerType TypeSymbol,
        accessibility Accessibility,
        references ReferenceResolver,
        consumerAssemblyName string? = nil
    ) MatchResult[EventInfo] {
        var sawName = false
        let externalBase = FindExternalBaseType(derivedType)
        let reflectionBaseType = GetReflectionBaseType(externalBase, references)
        let typeSubstitutions = BuildTypeArgumentSubstitutions(externalBase, references)
        for eventInfo in EnumerateEvents(reflectionBaseType, name) {
            let add MethodInfo? = eventInfo.GetAddMethod(nonPublic: true)
            let remove MethodInfo? = eventInfo.GetRemoveMethod(nonPublic: true)
            let raise MethodInfo? = eventInfo.GetRaiseMethod(nonPublic: true)
            if (add == nil && remove == nil) ||
                (add != nil && !IsAccessibleOverrideTarget(add, accessibility, references, consumerAssemblyName)) ||
                (
                    remove != nil &&
                        !IsAccessibleOverrideTarget(remove, accessibility, references, consumerAssemblyName)
                ) ||
                (raise != nil && !IsAccessibleOverrideTarget(raise, accessibility, references, consumerAssemblyName)) {
                continue
            }
            sawName = true
            if !TypeMatches(ClrNullability.GetSignatureType(eventInfo), handlerType, typeSubstitutions) {
                continue
            }
            if (add != nil && (!add.IsVirtual || add.IsFinal)) ||
                (remove != nil && (!remove.IsVirtual || remove.IsFinal)) {
                return MatchResult[EventInfo](nil, externalBase, sawName, isSealed: true)
            }
            return MatchResult[EventInfo](eventInfo, externalBase, sawName, isSealed: false)
        }
        return MatchResult[EventInfo](nil, externalBase, sawName, isSealed: false)
    }

    internal func GetUnimplementedAbstractMembers(
        derivedType StructSymbol,
        references ReferenceResolver? = nil
    ) ImmutableArray[UnimplementedAbstractMember] {
        let externalBase = FindDeclaredExternalBaseType(derivedType)
        if externalBase != nil && StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            externalBase,
            out var baseDef,
            out _,
            out var imageSet
        ) {
            if (baseDef.Attributes & TypeAttributes.Abstract) == 0 {
                return ImmutableArray[UnimplementedAbstractMember].Empty
            }
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, externalBase)
            var metaBuilder ImmutableArray[UnimplementedAbstractMember].Builder? = nil
            for slot in MetadataOverrideSlots.GetEffectiveAbstractSlots(imageSet, externalBase, context) {
                let sourceStatus = GetMetadataSourceSlotStatus(derivedType, slot.Method)
                if sourceStatus == SourceSlotStatus.Implemented {
                    continue
                }
                metaBuilder ??= ImmutableArray.CreateBuilder[UnimplementedAbstractMember]()
                metaBuilder.Add(
                    UnimplementedAbstractMember(
                        FormatDeclaringTypeDisplayName(slot.Method.Owner.Name),
                        FormatMemberDisplayName(slot.Method.Name),
                        sourceStatus == SourceSlotStatus.AbstractMethod
                    )
                )
            }
            return metaBuilder?.ToImmutable() ?? ImmutableArray[UnimplementedAbstractMember].Empty
        }
        let reflectionBaseType Type? = GetReflectionBaseType(externalBase, references)
        if reflectionBaseType == nil || !reflectionBaseType.IsAbstract {
            return ImmutableArray[UnimplementedAbstractMember].Empty
        }
        let typeSubstitutions = BuildTypeArgumentSubstitutions(externalBase, references)
        var builder ImmutableArray[UnimplementedAbstractMember].Builder? = nil
        for slot in GetEffectiveAbstractSlots(reflectionBaseType, typeSubstitutions) {
            let sourceStatus = GetSourceSlotStatus(derivedType, slot)
            if sourceStatus == SourceSlotStatus.Implemented {
                continue
            }
            builder ??= ImmutableArray.CreateBuilder[UnimplementedAbstractMember]()
            builder.Add(
                UnimplementedAbstractMember(
                    GetDeclaringTypeDisplayName(slot.DeclaringType),
                    GetMemberDisplayName(slot),
                    sourceStatus == SourceSlotStatus.AbstractMethod
                )
            )
        }
        return builder?.ToImmutable() ?? ImmutableArray[UnimplementedAbstractMember].Empty
    }

    internal func HasUnimplementedAbstractMembers(
        derivedType StructSymbol,
        references ReferenceResolver? = nil
    ) bool -> !GetUnimplementedAbstractMembers(derivedType, references).IsDefaultOrEmpty

    private func FindDeclaredExternalBaseType(type StructSymbol) TypeSymbol? {
        for current in GetStructHierarchy(type) {
            if current.ImportedBaseType != nil {
                return current.ImportedBaseType!!
            }
        }
        return nil
    }

    private func FindExternalBaseType(type StructSymbol?) TypeSymbol? {
        let declaredBase TypeSymbol? = FindDeclaredExternalBaseType(type!!)
        if declaredBase != nil {
            return declaredBase
        }
        for current in GetStructHierarchy(type!!) {
            if current.IsAttributeClass {
                // Attribute sugar emits System.Attribute rather than the CLR
                // implicit Object base handled by this fallback.
                return nil
            }
        }
        return if type != nil {
            TypeSymbol.Object
        } else {
            default(TypeSymbol?)
        }
    }

    private func GetEffectiveAbstractSlots(
        reflectionBaseType Type,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution]
    ) ImmutableArray[MethodInfo] {
        let hierarchy = GetTypeHierarchy(reflectionBaseType)
        hierarchy.Reverse()
        // Reconstruct effective CLR virtual slots base-first, keyed strictly by each
        // slot's primary introducing method (`PrimarySlot`), never by historical body
        // tokens. Every `newslot` method introduces its own independent primary slot.
        // For each type, apply ordinary slot updates first and explicit `MethodImpl`
        // rows second so explicit mappings take precedence regardless of declaration
        // order, propagating upward whenever a descendant overrides a `MethodImpl`
        // body's primary slot (#5174). Propagation is strictly upward (derived body
        // slot -> overridden ancestor slot): CoreCLR throws TypeLoadException if a
        // descendant targets an ancestor directly and leaves an abstract intermediate
        // slot unimplemented.
        let slots = List[(PrimarySlot MethodInfo, Current MethodInfo, DelegatedBodySlot MethodInfo?)]()
        for current in hierarchy {
            let hasMethodImpls = ClrSignatureMetadata.TryGetMethodImplRows(current, out var methodImplRows)
            let declaredMethods = ClrTypeUtilities.SafeGetMethods(
                current,
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            )
            // Pass 1: ordinary newslot introductions and reuse-slot overrides.
            for method in declaredMethods {
                if method.IsStatic || !method.IsVirtual {
                    continue
                }
                if ClrTypeUtilities.SafeIsOverride(method) {
                    let baseSlot = ClrSignatureMetadata.GetBaseSlotDefinition(method)
                    let canCompareTokens = !ClrTypeUtilities.IsUnfinishedEmitType(current) &&
                        !ClrTypeUtilities.IsTypeBuilderInstantiation(current) && !ClrTypeUtilities.IsUnfinishedEmitType(
                        baseSlot.DeclaringType
                    ) &&
                        !ClrTypeUtilities.IsTypeBuilderInstantiation(baseSlot.DeclaringType)
                    let resolvedBaseSlot = canCompareTokens &&
                        !(
                            baseSlot.MetadataToken == method.MetadataToken && object.ReferenceEquals(
                                baseSlot.Module,
                                method.Module
                            )
                        )
                    var overriddenSlot = -1
                    for var i = slots.Count - 1; i >= 0; i-- {
                        if resolvedBaseSlot {
                            if SamePrimarySlot(slots[i].PrimarySlot, baseSlot) {
                                overriddenSlot = i
                                break
                            }
                        } else if !object.ReferenceEquals(slots[i].Current, method) &&
                            SlotSignaturesMatch(method, slots[i].Current, typeSubstitutions) {
                            overriddenSlot = i
                            break
                        }
                    }
                    if overriddenSlot >= 0 {
                        UpdateSlotAndPropagate(slots, overriddenSlot, method, newDelegatedBody: nil)
                        continue
                    }
                    slots.Add((baseSlot, method, nil))
                } else {
                    slots.Add((ClrSignatureMetadata.GetBaseSlotDefinition(method), method, nil))
                }
            }
            // Pass 2: explicit PE MethodImpl mappings declared on `current`.
            if hasMethodImpls && !methodImplRows.IsDefaultOrEmpty {
                for row in methodImplRows {
                    if row.Target.DeclaringType is not{IsInterface: false} {
                        continue
                    }
                    let bodyMethod = FindMethodImplBodyMethod(declaredMethods, slots, row.BodyModule, row.BodyToken)
                    if bodyMethod == nil {
                        continue
                    }
                    let targetPrimary = ClrSignatureMetadata.GetBaseSlotDefinition(row.Target)
                    let bodyPrimary = ClrSignatureMetadata.GetBaseSlotDefinition(bodyMethod)
                    let delegatedLink MethodInfo? = if !SamePrimarySlot(bodyPrimary, targetPrimary) {
                        bodyPrimary
                    } else {
                        default(MethodInfo?)
                    }
                    for var i = slots.Count - 1; i >= 0; i-- {
                        if SamePrimarySlot(slots[i].PrimarySlot, targetPrimary) {
                            UpdateSlotAndPropagate(slots, i, bodyMethod, newDelegatedBody: delegatedLink)
                            break
                        }
                    }
                }
            }
        }
        let abstractSlots = ImmutableArray.CreateBuilder[MethodInfo]()
        let seenAbstract = HashSet[(Module, int32)]()
        for slot in slots {
            if !slot.Current.IsAbstract {
                continue
            }
            if !ClrTypeUtilities.IsUnfinishedEmitType(slot.Current.DeclaringType) &&
                !ClrTypeUtilities.IsTypeBuilderInstantiation(slot.Current.DeclaringType) && !seenAbstract.Add(
                (slot.Current.Module, slot.Current.MetadataToken)
            ) {
                continue
            }
            abstractSlots.Add(slot.Current)
        }
        return abstractSlots.ToImmutable()
    }

    private func UpdateSlotAndPropagate(
        slots List[(PrimarySlot MethodInfo, Current MethodInfo, DelegatedBodySlot MethodInfo?)],
        slotIndex int32,
        newBody MethodInfo,
        newDelegatedBody MethodInfo?
    ) {
        let rootPrimary = slots[slotIndex].PrimarySlot
        slots[slotIndex] = (rootPrimary, newBody, newDelegatedBody)
        let queue = Queue[MethodInfo]()
        let seen = HashSet[(Module, int32)]()
        queue.Enqueue(rootPrimary)
        if !ClrTypeUtilities.IsUnfinishedEmitType(rootPrimary.DeclaringType) &&
            !ClrTypeUtilities.IsTypeBuilderInstantiation(rootPrimary.DeclaringType) {
            seen.Add((rootPrimary.Module, rootPrimary.MetadataToken))
        }
        while queue.Count > 0 {
            let updatedPrimary = queue.Dequeue()
            for var i = 0; i < slots.Count; i++ {
                if slots[i].DelegatedBodySlot is not{} linkedFrom || !SamePrimarySlot(linkedFrom, updatedPrimary) {
                    continue
                }
                slots[i] = (slots[i].PrimarySlot, newBody, linkedFrom)
                let propagatedPrimary = slots[i].PrimarySlot
                if !ClrTypeUtilities.IsUnfinishedEmitType(propagatedPrimary.DeclaringType) &&
                    !ClrTypeUtilities.IsTypeBuilderInstantiation(propagatedPrimary.DeclaringType) && seen.Add(
                    (propagatedPrimary.Module, propagatedPrimary.MetadataToken)
                ) {
                    queue.Enqueue(propagatedPrimary)
                }
            }
        }
    }

    private func FindMethodImplBodyMethod(
        declaredMethods []MethodInfo,
        slots List[(PrimarySlot MethodInfo, Current MethodInfo, DelegatedBodySlot MethodInfo?)],
        bodyModule Module,
        bodyToken int32
    ) MethodInfo? {
        for candidate in declaredMethods {
            if !ClrTypeUtilities.IsUnfinishedEmitType(candidate.DeclaringType) &&
                candidate.MetadataToken == bodyToken &&
                object.ReferenceEquals(candidate.Module, bodyModule) {
                return candidate
            }
        }
        for slot in slots {
            let candidate = slot.Current
            if !ClrTypeUtilities.IsUnfinishedEmitType(candidate.DeclaringType) &&
                candidate.MetadataToken == bodyToken &&
                object.ReferenceEquals(candidate.Module, bodyModule) {
                return candidate
            }
        }
        return nil
    }

    private func SamePrimarySlot(left MethodInfo, right MethodInfo) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if ClrTypeUtilities.IsUnfinishedEmitType(left.DeclaringType) || ClrTypeUtilities.IsUnfinishedEmitType(
            right.DeclaringType
        ) {
            return false
        }
        return left.MetadataToken == right.MetadataToken && object.ReferenceEquals(left.Module, right.Module)
    }

    @NullabilityFunnel
    private func SlotSignaturesMatch(
        derived MethodInfo,
        baseMethod MethodInfo,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution]
    ) bool {
        var derived = derived
        var baseMethod = baseMethod
        derived = GetOpenDeclaringMethod(derived)
        baseMethod = GetOpenDeclaringMethod(baseMethod)
        if !string.Equals(derived.Name, baseMethod.Name, StringComparison.Ordinal) {
            return false
        }
        let derivedMethodArguments = derived.GetGenericArguments()
        let baseMethodArguments = baseMethod.GetGenericArguments()
        if derivedMethodArguments.Length != baseMethodArguments.Length {
            return false
        }
        let derivedParameters = derived.GetParameters()
        let baseParameters = baseMethod.GetParameters()
        if derivedParameters.Length != baseParameters.Length {
            return false
        }
        let canonicalMethodArguments = BuildCanonicalMethodTypeArguments(derivedMethodArguments.Length)
        let derivedSubstitution = FindTypeArgumentSubstitution(derived.DeclaringType, typeSubstitutions)
        let baseSubstitution = FindTypeArgumentSubstitution(baseMethod.DeclaringType, typeSubstitutions)
        for var i = 0; i < derivedParameters.Length; i++ {
            // ADR-0193 Phase 2: [NullabilityFunnel] on purpose. A CLR override
            // slot is matched by signature identity, which carries no
            // nullability — C# lets an override differ from its base in
            // annotations alone — so both sides are projected unmerged and
            // compared as shapes.
            let derivedType = MemberLookup.MapOpenClrTypeToSymbolic(
                ClrNullability.GetSignatureType(derivedParameters[i]),
                derivedSubstitution.OpenDefinition,
                derivedSubstitution.TypeArguments,
                derived,
                canonicalMethodArguments
            )
            let baseType = MemberLookup.MapOpenClrTypeToSymbolic(
                ClrNullability.GetSignatureType(baseParameters[i]),
                baseSubstitution.OpenDefinition,
                baseSubstitution.TypeArguments,
                baseMethod,
                canonicalMethodArguments
            )
            if !DeclarationBinder.ConformanceSignaturesEquivalent(derivedType, baseType) {
                return false
            }
        }
        return true
    }

    private func GetOpenDeclaringMethod(method MethodInfo) MethodInfo {
        let declaringType = method.DeclaringType
        if !(
            declaringType != nil &&
                declaringType.IsGenericType == true &&
                declaringType.IsGenericTypeDefinition == false
        ) {
            return method
        }
        try {
            let openDefinition = declaringType.GetGenericTypeDefinition()
            for candidate in ClrTypeUtilities.SafeGetMethods(
                openDefinition,
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            ) {
                if candidate.MetadataToken == method.MetadataToken && candidate.Module == method.Module {
                    return candidate
                }
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) { }
        return method
    }

    private func BuildCanonicalMethodTypeArguments(arity int32) ImmutableArray[TypeSymbol?] {
        if arity == 0 {
            return default(ImmutableArray[TypeSymbol?])
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol?](arity)
        for var i = 0; i < arity; i++ {
            builder.Add(
                TypeParameterSymbol("T$i", i, TypeParameterConstraint.Any, TypeParameterVariance.None){
                    IsMethodTypeParameter = true
                }
            )
        }
        return builder.MoveToImmutable()
    }

    private func FindTypeArgumentSubstitution(
        declaringType Type?,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution]
    ) TypeArgumentSubstitution {
        let declaringDefinition Type? = GetGenericDefinition(declaringType)
        if declaringDefinition == nil {
            return default(TypeArgumentSubstitution)
        }
        for substitution in typeSubstitutions {
            if ClrTypeUtilities.AreSame(GetGenericDefinition(substitution.OpenDefinition), declaringDefinition) {
                return substitution
            }
        }
        return default(TypeArgumentSubstitution)
    }

    private func GetGenericDefinition(type Type?) Type? -> if type?.IsGenericType == true {
        (
            if type.IsGenericTypeDefinition {
                type
            } else {
                type.GetGenericTypeDefinition()
            }
        )
    } else {
        type
    }

    // Issue #4164: this used to be its own unguarded copy of the hierarchy
    // walk, independently reachable (via FindMethod/FindProperty/FindEvent)
    // during declaration-time `override func`/`override prop`/`override
    // event` base-member lookup, before the post-bind cycle detector (#973)
    // has run. Forwards to StructSymbol's single guarded walk (fixed by
    // #4162) instead of keeping a second copy that can drift out of sync
    // with its fix again.
    private func GetStructHierarchy(type StructSymbol) List[StructSymbol] -> type.GetHierarchy()

    private func GetTypeHierarchy(type Type?) List[Type] {
        let hierarchy = List[Type]()
        var current Type? = type
        while current != nil {
            hierarchy.Add(current)
            current = current.BaseType
        }
        return hierarchy
    }

    private func GetSourceSlotStatus(derivedType StructSymbol, slot MethodInfo) SourceSlotStatus {
        for current in GetStructHierarchy(derivedType) {
            for method in current.Methods {
                if TargetsExternalSlot(method, slot) {
                    return if method.IsAbstract {
                        SourceSlotStatus.AbstractMethod
                    } else {
                        SourceSlotStatus.Implemented
                    }
                }
            }
            for property in current.Properties {
                if TryGetPropertyAccessorKind(property, slot, out var accessorKind) {
                    return if IsPropertyAccessorImplemented(property, accessorKind) {
                        SourceSlotStatus.Implemented
                    } else {
                        SourceSlotStatus.AbstractAccessor
                    }
                }
            }
            for eventSymbol in current.Events {
                if TryGetEventAccessorKind(eventSymbol, slot, out var accessorKind) {
                    return if IsEventAccessorImplemented(eventSymbol, accessorKind) {
                        SourceSlotStatus.Implemented
                    } else {
                        SourceSlotStatus.AbstractAccessor
                    }
                }
            }
        }
        return SourceSlotStatus.Missing
    }

    private func TargetsExternalSlot(method FunctionSymbol, slot MethodInfo) bool {
        var current FunctionSymbol? = method
        while current != nil {
            if SameMethod(current.ExternalOverriddenMethod, slot) {
                return true
            }
            current = current.OverriddenMethod
        }
        return false
    }

    private func TryGetPropertyAccessorKind(
        property PropertySymbol,
        slot MethodInfo,
        out accessorKind AccessorKind
    ) bool {
        var current PropertySymbol? = property
        while current != nil {
            if SameMethod(current.ExternalOverriddenGetter, slot) {
                accessorKind = AccessorKind.Getter
                return true
            }
            if SameMethod(current.ExternalOverriddenSetter, slot) {
                accessorKind = AccessorKind.Setter
                return true
            }
            current = current.OverriddenProperty
        }
        accessorKind = default(AccessorKind)
        return false
    }

    private func IsPropertyAccessorImplemented(
        property PropertySymbol,
        accessorKind AccessorKind
    ) bool -> switch accessorKind {
        case AccessorKind.Getter: property.HasGetter &&
            (
                property.IsAutoProperty ||
                    property.GetterBodySyntax != nil ||
                    property.GetterSymbol is {IsAbstract: false}
            )
        case AccessorKind.Setter: property.HasSetter &&
            (
                property.IsAutoProperty ||
                    property.SetterBodySyntax != nil ||
                    property.SetterSymbol is {IsAbstract: false}
            )
        default: false
    }

    private func TryGetEventAccessorKind(eventSymbol EventSymbol, slot MethodInfo, out accessorKind AccessorKind) bool {
        var current EventSymbol? = eventSymbol
        while current != nil {
            if SameMethod(current.ExternalOverriddenAddMethod, slot) {
                accessorKind = AccessorKind.Add
                return true
            }
            if SameMethod(current.ExternalOverriddenRemoveMethod, slot) {
                accessorKind = AccessorKind.Remove
                return true
            }
            if SameMethod(current.ExternalOverriddenRaiseMethod, slot) {
                accessorKind = AccessorKind.Raise
                return true
            }
            current = current.OverriddenEvent
        }
        accessorKind = default(AccessorKind)
        return false
    }

    private func IsEventAccessorImplemented(
        eventSymbol EventSymbol,
        accessorKind AccessorKind
    ) bool -> switch accessorKind {
        case AccessorKind.Add: eventSymbol.IsFieldLike || eventSymbol.AddBodySyntax != nil
        case AccessorKind.Remove: eventSymbol.IsFieldLike || eventSymbol.RemoveBodySyntax != nil
        case AccessorKind.Raise: eventSymbol.RaiseBodySyntax != nil
        default: false
    }

    private func SameMethod(left MethodInfo?, right MethodInfo) bool {
        if left == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        try {
            return left.MetadataToken == right.MetadataToken && ClrTypeUtilities.AreSame(
                left.DeclaringType,
                right.DeclaringType
            )
        } catch (Exception) {
            return false
        }
    }

    private func GetMetadataSourceSlotStatus(derivedType StructSymbol, slot MetadataMethodSymbol) SourceSlotStatus {
        for current in GetStructHierarchy(derivedType) {
            for method in current.Methods {
                if TargetsExternalMetadataSlot(method, slot) {
                    return if method.IsAbstract {
                        SourceSlotStatus.AbstractMethod
                    } else {
                        SourceSlotStatus.Implemented
                    }
                }
            }
            for property in current.Properties {
                if TryGetMetadataPropertyAccessorKind(property, slot, out var accessorKind) {
                    return if IsPropertyAccessorImplemented(property, accessorKind) {
                        SourceSlotStatus.Implemented
                    } else {
                        SourceSlotStatus.AbstractAccessor
                    }
                }
            }
            for eventSymbol in current.Events {
                if TryGetMetadataEventAccessorKind(eventSymbol, slot, out var accessorKind) {
                    return if IsEventAccessorImplemented(eventSymbol, accessorKind) {
                        SourceSlotStatus.Implemented
                    } else {
                        SourceSlotStatus.AbstractAccessor
                    }
                }
            }
        }
        return SourceSlotStatus.Missing
    }

    private func TargetsExternalMetadataSlot(method FunctionSymbol, slot MetadataMethodSymbol) bool {
        var current FunctionSymbol? = method
        while current != nil {
            if SameMetadataMethod(current.ExternalOverriddenMethod, slot) {
                return true
            }
            current = current.OverriddenMethod
        }
        return false
    }

    private func TryGetMetadataPropertyAccessorKind(
        property PropertySymbol,
        slot MetadataMethodSymbol,
        out accessorKind AccessorKind
    ) bool {
        var current PropertySymbol? = property
        while current != nil {
            if SameMetadataMethod(current.ExternalOverriddenGetter, slot) {
                accessorKind = AccessorKind.Getter
                return true
            }
            if SameMetadataMethod(current.ExternalOverriddenSetter, slot) {
                accessorKind = AccessorKind.Setter
                return true
            }
            current = current.OverriddenProperty
        }
        accessorKind = default(AccessorKind)
        return false
    }

    private func TryGetMetadataEventAccessorKind(
        eventSymbol EventSymbol,
        slot MetadataMethodSymbol,
        out accessorKind AccessorKind
    ) bool {
        var current EventSymbol? = eventSymbol
        while current != nil {
            if SameMetadataMethod(current.ExternalOverriddenAddMethod, slot) {
                accessorKind = AccessorKind.Add
                return true
            }
            if SameMetadataMethod(current.ExternalOverriddenRemoveMethod, slot) {
                accessorKind = AccessorKind.Remove
                return true
            }
            if SameMetadataMethod(current.ExternalOverriddenRaiseMethod, slot) {
                accessorKind = AccessorKind.Raise
                return true
            }
            current = current.OverriddenEvent
        }
        accessorKind = default(AccessorKind)
        return false
    }

    private func SameMetadataMethod(left MethodInfo?, right MetadataMethodSymbol) bool {
        if left == nil {
            return false
        }
        try {
            let rightToken = System.Reflection.Metadata.Ecma335.MetadataTokens.GetToken(right.Handle)
            return left.MetadataToken == rightToken &&
                MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(right.Owner, left.DeclaringType)
        } catch (Exception) {
            return false
        }
    }

    private func GetDeclaringTypeDisplayName(declaringType Type?) string ->
    FormatDeclaringTypeDisplayName(declaringType?.Name ?? "?")

    private func FormatDeclaringTypeDisplayName(name string) string {
        let arityMarker = name.IndexOf('`')
        return if arityMarker >= 0 {
            name[.. arityMarker]
        } else {
            name
        }
    }

    private func GetMemberDisplayName(slot MethodInfo) string -> FormatMemberDisplayName(slot.Name)

    private func FormatMemberDisplayName(name string) string {
        if name.StartsWith("get_", StringComparison.Ordinal) {
            return name[4 ..] + ".get"
        }
        if name.StartsWith("set_", StringComparison.Ordinal) {
            return name[4 ..] + ".set"
        }
        if name.StartsWith("add_", StringComparison.Ordinal) {
            return name[4 ..] + ".add"
        }
        if name.StartsWith("remove_", StringComparison.Ordinal) {
            return name[7 ..] + ".remove"
        }
        if name.StartsWith("raise_", StringComparison.Ordinal) {
            return name[6 ..] + ".raise"
        }
        return name
    }

    private func GetReflectionBaseType(importedBase TypeSymbol?, references ReferenceResolver? = nil) Type? {
        if importedBase is ImportedTypeSymbol{OpenDefinition: not nil} imported &&
            (imported.HasSubstitutableTypeArgument || TypeSymbol.ContainsFixedLengthArray(imported)) {
            return imported.OpenDefinition
        }
        if importedBase is ConstructedMetadataTypeSymbol constructed &&
            BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(constructed) {
            if MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                constructed.Definition,
                references,
                out var openClr
            ) {
                return openClr
            }
        }
        return BindingAuxHandleQueries.GetReflectionTypeOrNull(importedBase, references)
    }

    private func GetSymbolicTypeArguments(importedBase TypeSymbol?) ImmutableArray[
        TypeSymbol
    ] -> if importedBase is ImportedTypeSymbol{OpenDefinition: not nil} imported &&
        (imported.HasSubstitutableTypeArgument || TypeSymbol.ContainsFixedLengthArray(imported)) {
        imported.TypeArguments
    } else if importedBase is ConstructedMetadataTypeSymbol constructed && !constructed.TypeArguments.IsDefaultOrEmpty {
        constructed.TypeArguments
    } else {
        ImmutableArray[TypeSymbol].Empty
    }

    private func BuildTypeArgumentSubstitutions(
        externalBase TypeSymbol?,
        references ReferenceResolver? = nil
    ) ImmutableArray[TypeArgumentSubstitution] {
        let root = TypeArgumentSubstitution(
            GetReflectionBaseType(externalBase, references),
            GetSymbolicTypeArguments(externalBase)
        )
        if externalBase is ConstructedMetadataTypeSymbol constructed && !constructed.TypeArguments.IsDefaultOrEmpty {
            let substitutions = ImmutableArray.CreateBuilder[TypeArgumentSubstitution]()
            let imageSet = constructed.Definition.Module.Set
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, constructed)
            if MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                constructed.Definition,
                references,
                out var rootOpenClr
            ) {
                substitutions.Add(TypeArgumentSubstitution(rootOpenClr, constructed.TypeArguments))
            } else {
                substitutions.Add(root)
            }
            let seen = HashSet[MetadataTypeSymbol]()
            var curDef MetadataTypeSymbol? = constructed.Definition
            var curArgs = constructed.TypeArguments
            for var depth = 0; curDef != nil && depth < 64; depth++ {
                if !seen.Add(curDef) {
                    break
                }
                let baseSym = curDef.BaseType
                if baseSym == nil {
                    break
                }
                let substitutedBase = MetadataTypeSubstitution.Substitute(
                    imageSet,
                    baseSym,
                    MetadataTypeMap.ForType(curDef, curArgs),
                    context
                )
                let bareBase = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(substitutedBase)
                if bareBase is ConstructedMetadataTypeSymbol baseCon {
                    if !MetadataTypeSymbolQueries.AreSameDefinition(baseCon.Definition, constructed.Definition) &&
                        MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                            baseCon.Definition,
                            references,
                            out var baseOpenClr
                        ) {
                        substitutions.Add(TypeArgumentSubstitution(baseOpenClr, baseCon.TypeArguments))
                    }
                    curDef = baseCon.Definition
                    curArgs = baseCon.TypeArguments
                } else if bareBase is MetadataTypeSymbol baseMeta {
                    curDef = baseMeta
                    curArgs = ImmutableArray[TypeSymbol].Empty
                } else {
                    break
                }
            }
            return substitutions.ToImmutable()
        }
        if externalBase is not ImportedTypeSymbol{OpenDefinition: not nil} imported ||
            imported.TypeArguments.IsDefaultOrEmpty {
            return ImmutableArray.Create(root)
        }
        let substitutions = ImmutableArray.CreateBuilder[TypeArgumentSubstitution]()
        // Keep the open definition's full symbolic arguments so open-method slot comparisons
        // (such as GenericMid<U> : GenericRoot<List<U>> instantiated at int32) match (#5174).
        substitutions.Add(TypeArgumentSubstitution(imported.OpenDefinition, imported.TypeArguments))
        for current in GetTypeHierarchy(imported.OpenDefinition!!.BaseType) {
            if !current.IsGenericType {
                continue
            }
            let openDefinition = if current.IsGenericTypeDefinition {
                current
            } else {
                current.GetGenericTypeDefinition()
            }
            if ClrTypeUtilities.AreSame(openDefinition, imported.OpenDefinition) ||
                !MemberLookup.TryMapConstructedTypeArgumentsThroughHierarchy(
                    imported,
                    openDefinition,
                    out var mappedArguments
                ) {
                continue
            }
            substitutions.Add(TypeArgumentSubstitution(openDefinition, mappedArguments))
        }
        return substitutions.ToImmutable()
    }

    private func BuildMethodTypeArguments(typeParameters ImmutableArray[TypeParameterSymbol]) ImmutableArray[
        TypeSymbol?
    ] {
        if typeParameters.IsDefaultOrEmpty {
            return default(ImmutableArray[TypeSymbol?])
        }
        let typeArguments = ImmutableArray.CreateBuilder[TypeSymbol?](typeParameters.Length)
        for typeParameter in typeParameters {
            typeArguments.Add(typeParameter)
        }
        return typeArguments.MoveToImmutable()
    }

    private func EnumerateMethods(baseType Type?, name string) sequence[MethodInfo] {
        for var current Type? = baseType; current != nil; current = current!!.BaseType {
            var methods []MethodInfo
            try {
                methods = current.GetMethods(
                    BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
                )
            } catch (ex Exception) when ex is NotSupportedException || ex is InvalidOperationException {
                continue
            }
            for method in methods {
                if string.Equals(method.Name, name, StringComparison.Ordinal) {
                    yield method
                }
            }
        }
    }

    private func EnumerateProperties(baseType Type?, name string) sequence[PropertyInfo] {
        for var current Type? = baseType; current != nil; current = current!!.BaseType {
            var properties []PropertyInfo
            try {
                properties = current.GetProperties(
                    BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
                )
            } catch (ex Exception) when ex is NotSupportedException || ex is InvalidOperationException {
                continue
            }
            for property in properties {
                if string.Equals(property.Name, name, StringComparison.Ordinal) {
                    yield property
                }
            }
        }
    }

    private func EnumerateEvents(baseType Type?, name string) sequence[EventInfo] {
        for var current Type? = baseType; current != nil; current = current!!.BaseType {
            var events []EventInfo
            try {
                events = current.GetEvents(
                    BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
                )
            } catch (ex Exception) when ex is NotSupportedException || ex is InvalidOperationException {
                continue
            }
            for eventInfo in events {
                if string.Equals(eventInfo.Name, name, StringComparison.Ordinal) {
                    yield eventInfo
                }
            }
        }
    }

    private func ParametersMatch(
        clrParameters []ParameterInfo,
        parameters ImmutableArray[ParameterSymbol],
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution],
        openMethodDefinition MethodInfo? = nil,
        methodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) bool {
        if clrParameters.Length != parameters.Length {
            return false
        }
        for var i = 0; i < clrParameters.Length; i++ {
            let clrParameter = clrParameters[i]
            var clrType = ClrNullability.GetSignatureType(clrParameter)
            var clrRefKind = RefKind.None
            if clrType.IsByRef {
                clrRefKind = if clrParameter.IsOut {
                    RefKind.Out
                } else {
                    (
                        if clrParameter.IsIn {
                            RefKind.In
                        } else {
                            RefKind.Ref
                        }
                    )
                }
                clrType = clrType.GetElementType()!!
            }
            if clrRefKind != parameters[i].RefKind ||
                !TypeMatches(
                    clrType,
                    parameters[i].Type,
                    typeSubstitutions,
                    openMethodDefinition,
                    methodTypeArguments
                ) {
                return false
            }
        }
        return true
    }

    private func ReturnMatches(
        clrReturnType Type?,
        returnType TypeSymbol,
        containingType TypeSymbol,
        returnRefKind RefKind,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution],
        openMethodDefinition MethodInfo,
        methodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        isAsync bool = false,
        isAsyncVoid bool = false,
        isValueTask bool = false,
        allowCovariantReturn bool = true
    ) bool {
        var clrReturnType = clrReturnType
        if clrReturnType == nil {
            return false
        }
        let clrReturnsByRef = clrReturnType.IsByRef
        if (returnRefKind != RefKind.None) != clrReturnsByRef || RefCapabilities.GetReturnRefKind(
            openMethodDefinition
        ) != returnRefKind {
            return false
        }
        if clrReturnsByRef {
            clrReturnType = clrReturnType.GetElementType()
            if clrReturnType == nil {
                return false
            }
        }
        if isAsyncVoid {
            return returnRefKind == RefKind.None && clrReturnType.IsSameAs(typeof(Void)) && object.ReferenceEquals(
                returnType,
                TypeSymbol.Void
            )
        }
        if isAsync && IsClrNonGenericAsyncReturnType(clrReturnType, isValueTask) {
            return returnRefKind == RefKind.None && returnType == TypeSymbol.Void
        }
        if isAsync {
            if !TryUnwrapClrAsyncReturnType(clrReturnType, isValueTask, out var unwrappedReturnType) {
                return false
            }
            clrReturnType = unwrappedReturnType
        }
        var contract = MemberLookup.GetClrMethodReturnTypeSymbol(
            containingType,
            openMethodDefinition,
            methodTypeArguments
        )
        if isAsync {
            if !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(contract, out var awaitedContract) {
                return false
            }
            contract = awaitedContract
        }
        if TypeMatches(clrReturnType, returnType, typeSubstitutions, openMethodDefinition, methodTypeArguments) {
            return ReturnNullabilityConforms(contract, returnType) &&
                (returnRefKind != RefKind.Ref || ReturnNullabilityConforms(returnType, contract))
        }
        return allowCovariantReturn &&
            returnRefKind == RefKind.None &&
            IsCovariantReturn(clrReturnType, returnType) &&
            ReturnNullabilityConforms(contract, returnType)
    }

    private func TryUnwrapClrAsyncReturnType(
        clrReturnType Type,
        isValueTask bool,
        @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out awaitedType Type?
    ) bool {
        let expectedName = if isValueTask {
            "System.Threading.Tasks.ValueTask"
        } else {
            "System.Threading.Tasks.Task"
        }
        if !clrReturnType.IsGenericType {
            awaitedType = if string.Equals(clrReturnType.FullName, expectedName, StringComparison.Ordinal) {
                clrReturnType.Assembly.GetType("System.Void")
            } else {
                default(Type?)
            }
            return awaitedType != nil
        }
        let genericDefinition = clrReturnType.UnderlyingSystemType.GetGenericTypeDefinition()
        if string.Equals(genericDefinition.FullName, expectedName + "`1", StringComparison.Ordinal) {
            awaitedType = clrReturnType.GetGenericArguments()[0]
            return true
        }
        awaitedType = nil
        return false
    }

    private func IsClrNonGenericAsyncReturnType(type Type, isValueTask bool) bool {
        let expectedName = if isValueTask {
            "System.Threading.Tasks.ValueTask"
        } else {
            "System.Threading.Tasks.Task"
        }
        return !type.IsGenericType && string.Equals(type.FullName, expectedName, StringComparison.Ordinal)
    }

    private func ReturnNullabilityConforms(
        contract TypeSymbol,
        implementation TypeSymbol,
        invariant bool = false
    ) bool -> ReturnNullabilityConforms(
        contract,
        implementation,
        invariant,
        List[(Contract TypeSymbol, Implementation TypeSymbol, Invariant bool)]()
    )

    private func ReturnNullabilityConforms(
        contract TypeSymbol,
        implementation TypeSymbol,
        invariant bool,
        inProgress List[(Contract TypeSymbol, Implementation TypeSymbol, Invariant bool)]
    ) bool {
        if contract.ReferenceNullability == ReferenceNullabilityKind.NotNull &&
            implementation.ReferenceNullability == ReferenceNullabilityKind.Nullable ||
            (
                invariant &&
                    contract.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
                    implementation.ReferenceNullability == ReferenceNullabilityKind.NotNull
            ) {
            return false
        }
        let contractPositions = contract.GetElementPositions()
        if contractPositions.IsDefaultOrEmpty {
            return true
        }
        for active in inProgress {
            if active.Invariant == invariant && active.Contract == contract && active.Implementation == implementation {
                return true
            }
        }
        inProgress.Add((contract, implementation, invariant))
        try {
            let valueShape = GetReturnValueShape(contract)
            let isTask = AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(valueShape, out _, out _)
            let isTuple = TupleTypeSymbol.TryGetTupleShape(valueShape, out _)
            if !isTuple {
                let views = ImmutableArray.CreateBuilder[ImmutableArray[TypeSymbol]]()
                let _ = Conversion.TryProjectTypeArgumentsToSupertype(
                    implementation,
                    contract,
                    out _,
                    out _,
                    includeAllPositions: true,
                    acceptProjection: (positions ImmutableArray[TypeSymbol]) -> {
                        views.Add(positions)
                        return false
                    }
                )
                if views.Count > 0 {
                    // Exact interface implementations take precedence over variance-compatible views.
                    let exact = views.Any(
                        (positions ImmutableArray[TypeSymbol]) -> ReturnPositionsMatchRuntime(
                            valueShape,
                            contractPositions,
                            positions,
                            exact: true
                        )
                    )
                    var matched = false
                    for positions in views {
                        if !ReturnPositionsMatchRuntime(valueShape, contractPositions, positions, exact) {
                            continue
                        }
                        matched = true
                        if !ReturnPositionsNullabilityConforms(
                            valueShape,
                            contractPositions,
                            positions,
                            invariant,
                            isTask,
                            inProgress
                        ) {
                            return false
                        }
                    }
                    return matched
                }
            }
            let implementationPositions = if !isTuple {
                GetReturnTypeArgumentPositions(valueShape, implementation)
            } else {
                implementation.GetElementPositions()
            }
            return ReturnPositionsNullabilityConforms(
                valueShape,
                contractPositions,
                implementationPositions,
                invariant,
                isTask,
                inProgress
            )
        } finally {
            inProgress.RemoveAt(inProgress.Count - 1)
        }
    }

    private func ReturnPositionsMatchRuntime(
        shape TypeSymbol,
        contractPositions ImmutableArray[TypeSymbol],
        implementationPositions ImmutableArray[TypeSymbol],
        exact bool
    ) bool {
        if contractPositions.Length != implementationPositions.Length {
            return false
        }
        for var i = 0; i < contractPositions.Length; i++ {
            let contract = contractPositions[i]
            let implementation = implementationPositions[i]
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(contract, implementation) ||
                DeclarationBinder.ConformanceSignaturesEquivalent(contract, implementation) {
                continue
            }
            let variance = Conversion.GetPositionVariance(shape, i)
            if exact ||
                variance == TypeParameterVariance.None ||
                !(
                    if variance == TypeParameterVariance.In {
                        Conversion.ProvesNominalReference(contract, implementation)
                    } else {
                        Conversion.ProvesNominalReference(implementation, contract)
                    }
                ) {
                return false
            }
        }
        return true
    }

    private func ReturnPositionsNullabilityConforms(
        valueShape TypeSymbol,
        contractPositions ImmutableArray[TypeSymbol],
        implementationPositions ImmutableArray[TypeSymbol],
        invariant bool,
        isTask bool,
        inProgress List[(Contract TypeSymbol, Implementation TypeSymbol, Invariant bool)]
    ) bool {
        if contractPositions.Length != implementationPositions.Length {
            return false
        }
        for var i = 0; i < contractPositions.Length; i++ {
            // Mutable storage requires matching stated contracts; oblivious positions remain flexible.
            let variance = if invariant {
                TypeParameterVariance.None
            } else if isTask {
                TypeParameterVariance.Out
            } else {
                Conversion.GetPositionVariance(valueShape, i)
            }
            let compatible = if variance == TypeParameterVariance.In {
                ReturnNullabilityConforms(
                    implementationPositions[i],
                    contractPositions[i],
                    invariant: false,
                    inProgress: inProgress
                )
            } else {
                ReturnNullabilityConforms(
                    contractPositions[i],
                    implementationPositions[i],
                    invariant: variance == TypeParameterVariance.None,
                    inProgress: inProgress
                )
            }
            if !compatible {
                return false
            }
        }
        return true
    }

    private func GetReturnValueShape(type TypeSymbol) TypeSymbol {
        var shape = type.StripReferenceNullability(deep: false)
        while shape is ByRefTypeSymbol || shape.IsValueTypeNullable {
            shape = TypeSymbol.GetWrappedTypes(shape).Single().StripReferenceNullability(deep: false)
        }
        return shape
    }

    private func GetReturnTypeArgumentPositions(contractShape TypeSymbol, implementation TypeSymbol) ImmutableArray[
        TypeSymbol
    ] {
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            contractShape,
            out var contractMetaDef,
            out _,
            out _
        ) &&
            !contractMetaDef.GenericParameters.IsEmpty {
            let metaArgs = ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(
                implementation,
                contractMetaDef
            )
            if metaArgs.Count == 1 {
                return metaArgs[0]
            }
            return implementation.GetElementPositions()
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(contractShape, out var contractClr) ||
            !contractClr.IsGenericType {
            return implementation.GetElementPositions()
        }
        let imported = MemberLookup.GetProjectionReceiverImportedType(implementation)
        let definition = if contractClr.IsGenericTypeDefinition {
            contractClr
        } else {
            contractClr.GetGenericTypeDefinition()
        }
        return if imported != nil && MemberLookup.TryGetSymbolicDeclaringContext(
            imported,
            definition,
            out _,
            out var arguments
        ) {
            arguments
        } else {
            implementation.GetElementPositions()
        }
    }

    private func PropertyTypeMatches(
        clrPropertyType Type?,
        propertyType TypeSymbol,
        hasSetter bool,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution]
    ) bool -> TypeMatches(clrPropertyType, propertyType, typeSubstitutions) ||
        (!hasSetter && IsCovariantReturn(clrPropertyType, propertyType))

    @NullabilityFunnel
    private func TypeMatches(
        clrType Type?,
        type TypeSymbol,
        typeSubstitutions ImmutableArray[TypeArgumentSubstitution],
        openMethodDefinition MethodInfo? = nil,
        methodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) bool {
        var type = type.StripNullabilityAnnotation()
        for substitution in typeSubstitutions {
            // ADR-0193 Phase 2: [NullabilityFunnel] on purpose, for the same
            // reason as SlotSignaturesMatch: slot identity is nullability-free.
            let substituted = MemberLookup.MapOpenClrTypeToSymbolic(
                clrType,
                substitution.OpenDefinition,
                substitution.TypeArguments,
                openMethodDefinition,
                methodTypeArguments
            )
            if DeclarationBinder.ConformanceSignaturesEquivalent(substituted, type) {
                return true
            }
        }
        return false
    }

    private func IsCovariantReturn(baseReturnType Type?, derivedReturnType TypeSymbol) bool {
        if baseReturnType == nil {
            return false
        }
        let derivedClrType Type? = NullableLifting.GetEffectiveClrType(derivedReturnType)
        if derivedClrType != nil {
            return !baseReturnType.IsValueType && !derivedClrType.IsValueType && ClrTypeUtilities.IsAssignableByName(
                baseReturnType,
                derivedClrType
            )
        }
        if derivedReturnType is StructSymbol derivedStruct && derivedStruct.IsClass {
            for current in GetStructHierarchy(derivedStruct) {
                if current.ImportedBaseType is {} importedBase &&
                    BindingAuxHandleQueries.IsImportedBaseAssignableToReflectionType(importedBase, baseReturnType) {
                    return true
                }
            }
        }
        return false
    }

    private func IsAccessibleOverrideTarget(
        method MethodInfo,
        accessibility Accessibility,
        references ReferenceResolver,
        consumerAssemblyName string? = nil
    ) bool {
        if method.IsPublic {
            return accessibility == Accessibility.Public
        }
        if method.IsFamily || method.IsFamilyOrAssembly {
            return accessibility == Accessibility.Protected
        }
        if method.IsAssembly {
            return accessibility == Accessibility.Internal && references.CanAccessInternalMembers(
                method.DeclaringType?.Assembly,
                consumerAssemblyName ?? references.CurrentAssemblyName
            )
        }
        // FamANDAssem requires private-protected visibility. G# cannot emit
        // that combined accessibility, and Family would widen the override.
        return false
    }
}
