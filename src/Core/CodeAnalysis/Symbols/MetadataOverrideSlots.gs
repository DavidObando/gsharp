// <copyright file="MetadataOverrideSlots.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// A decoded PE `MethodImpl` row resolved to handle-backed symbols (ADR-0209 Q11).
internal class MetadataMethodImplRow {
    internal init(
        declaringType TypeSymbol,
        body MetadataMethodSymbol,
        declarationOwner TypeSymbol,
        declaration MetadataMethodSymbol
    ) {
        DeclaringType = declaringType
        Body = body
        DeclarationOwner = declarationOwner
        Declaration = declaration
    }

    /// Gets the type (open definition or constructed generic) that declares the `MethodImpl` row.
    internal prop DeclaringType TypeSymbol

    /// Gets the implementing body method symbol (`MethodImpl.MethodBody`).
    internal prop Body MetadataMethodSymbol

    /// Gets the resolved owner type of the overridden base or interface method, with generic arguments substituted.
    internal prop DeclarationOwner TypeSymbol

    /// Gets the overridden base virtual or interface method symbol (`MethodImpl.MethodDeclaration`).
    internal prop Declaration MetadataMethodSymbol
}

/// Pairs a handle-backed method definition with its open or constructed declaring type (ADR-0209 Q11, Q29).
internal class MetadataMethodInType {
    internal init(declaringType TypeSymbol, method MetadataMethodSymbol) {
        DeclaringType = declaringType
        Method = method
    }

    /// Gets the open or constructed declaring type supplying any generic type arguments.
    internal prop DeclaringType TypeSymbol

    /// Gets the method definition symbol.
    internal prop Method MetadataMethodSymbol

    /// Gets the generic type arguments of (cref:DeclaringType), or empty when open or non-generic.
    internal prop DeclaringTypeArguments ImmutableArray[TypeSymbol] {
        get {
            let unwrapped = MetadataModifiers.Strip(DeclaringType)
            if unwrapped is ConstructedMetadataTypeSymbol constructed {
                return constructed.TypeArguments
            }
            return ImmutableArray[TypeSymbol].Empty
        }
    }

    /// Returns the signature of (cref:Method) substituted with (cref:DeclaringTypeArguments) and optional method arguments.
    internal func GetSubstitutedSignature(
        set ReferenceImageSet,
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) MetadataMethodSignature -> MetadataTypeSubstitution.SubstituteMethodSignature(
            set,
            Method,
            DeclaringTypeArguments,
            methodTypeArguments,
            context
        )
}

/// Handle-backed equivalent of `System.Reflection.InterfaceMapping` (ADR-0209 Q5, Q11).
internal class MetadataInterfaceMapping {
    internal init(
        targetType TypeSymbol,
        interfaceType TypeSymbol,
        interfaceMethods ImmutableArray[MetadataMethodSymbol],
        targetMethods ImmutableArray[MetadataMethodSymbol?],
        isExplicit ImmutableArray[bool],
        isDefaultInterfaceImplementation ImmutableArray[bool]
    ) {
        TargetType = targetType
        InterfaceType = interfaceType
        InterfaceMethods = interfaceMethods
        TargetMethods = targetMethods
        IsExplicit = isExplicit
        IsDefaultInterfaceImplementation = isDefaultInterfaceImplementation
    }

    /// Gets the class or struct type whose interface map was computed.
    internal prop TargetType TypeSymbol

    /// Gets the implemented interface type (with its substituted generic arguments).
    internal prop InterfaceType TypeSymbol

    /// Gets the interface's instance virtual methods, in metadata table order.
    internal prop InterfaceMethods ImmutableArray[MetadataMethodSymbol]

    /// Gets the resolved implementing method for each entry in (cref:InterfaceMethods), or `null` when unimplemented.
    internal prop TargetMethods ImmutableArray[MetadataMethodSymbol?]

    /// Gets whether each slot was bound by an explicit PE `MethodImpl` row.
    internal prop IsExplicit ImmutableArray[bool]

    /// Gets whether each slot fell back to a default interface implementation.
    internal prop IsDefaultInterfaceImplementation ImmutableArray[bool]
}

/// Identifies why an override or interface-slot verification failed (ADR-0209 Q29).
internal enum MetadataOverrideVerificationFailureKind {
    None,
    TargetNotVirtual,
    TargetSealed,
    AccessibilityMismatch,
    GenericArityMismatch,
    SignatureMismatch,
    ReturnTypeMismatch,
    ReturnRefKindMismatch,
    ParameterRefKindMismatch,
    CustomModifierMismatch,
    ConstraintMismatch,
    MissingTypeInSignature
}

/// The outcome of verifying a candidate override or interface implementation (ADR-0209 Q29).
internal class MetadataOverrideVerificationResult {
    internal init(succeeded bool, failureKind MetadataOverrideVerificationFailureKind, detail string? = nil) {
        Succeeded = succeeded
        FailureKind = failureKind
        Detail = detail
    }

    internal prop Succeeded bool

    internal prop FailureKind MetadataOverrideVerificationFailureKind

    internal prop Detail string?

    shared {
        internal let Success MetadataOverrideVerificationResult = MetadataOverrideVerificationResult(
            true,
            MetadataOverrideVerificationFailureKind.None,
            nil
        )

        internal func Fail(
            kind MetadataOverrideVerificationFailureKind,
            detail string? = nil
        ) MetadataOverrideVerificationResult -> MetadataOverrideVerificationResult(false, kind, detail)
    }
}

/// Summarizes interface implementation completeness for one or more interfaces (ADR-0209 Q29).
internal class MetadataInterfaceCompletenessResult {
    internal init(
        unimplementedMembers ImmutableArray[MetadataMethodInType],
        defaultImplementedMembers ImmutableArray[MetadataMethodInType]
    ) {
        UnimplementedMembers = unimplementedMembers
        DefaultImplementedMembers = defaultImplementedMembers
    }

    /// Gets whether every required interface method slot has a concrete implementation.
    internal prop IsComplete bool -> UnimplementedMembers.IsEmpty

    /// Gets the interface method slots that lack a concrete implementation.
    internal prop UnimplementedMembers ImmutableArray[MetadataMethodInType]

    /// Gets the interface method slots satisfied by a default interface implementation.
    internal prop DefaultImplementedMembers ImmutableArray[MetadataMethodInType]
}

/// Summarizes concrete-type completeness across inherited abstract slots and implemented interfaces (ADR-0209 Q29).
internal class MetadataConcreteTypeCompletenessResult {
    internal init(
        unimplementedAbstractSlots ImmutableArray[MetadataMethodInType],
        interfaceCompleteness MetadataInterfaceCompletenessResult
    ) {
        UnimplementedAbstractSlots = unimplementedAbstractSlots
        InterfaceCompleteness = interfaceCompleteness
    }

    /// Gets whether the type has no remaining unimplemented abstract base slots or interface slots.
    internal prop IsComplete bool -> UnimplementedAbstractSlots.IsEmpty && InterfaceCompleteness.IsComplete

    /// Gets the effective inherited abstract base class slots still unimplemented on this type.
    internal prop UnimplementedAbstractSlots ImmutableArray[MetadataMethodInType]

    /// Gets the interface implementation completeness summary.
    internal prop InterfaceCompleteness MetadataInterfaceCompletenessResult
}

/// Handle-backed Q11 (override & interface slot identity, PE `MethodImpl` decoding, effective abstract slots,
/// interface mapping) and Q29 (override & interface completeness verification) without reflection (ADR-0209 §7).
/// @remarks Matches CoreCLR-verified `#5174` rules: `NewSlot` introduces a fresh primary slot, reuse-slot matches
/// by exact modified signature with last-match in metadata-token order, `MethodImpl` rows decode both `MethodDef`
/// and `MemberRef` targets with generic substitution, and interface re-implementation supersedes ancestor bindings.
internal shared class MetadataOverrideSlots {
    private const InAttributeFullName string = "System.Runtime.InteropServices.InAttribute"

    // -------------------------------------------------------------------------
    // Q11: PE MethodImpl decoding
    // -------------------------------------------------------------------------

    /// Reads all PE `MethodImpl` rows declared directly on [`type`](paramref) in metadata table order (ADR-0209 Q11).
    /// @param hasUnresolved Receives `true` when any `MethodImpl` row could not be resolved (for example, missing assembly).
    internal func GetMethodImplRows(
        set ReferenceImageSet,
        type TypeSymbol,
        out hasUnresolved bool,
        context CompilationImportContext? = nil
    ) ImmutableArray[MetadataMethodImplRow] {
        hasUnresolved = false
        if !TryUnwrapDefinitionAndArgs(set, type, out var definition, out var declaringArgs, context) ||
            definition == nil {
            return ImmutableArray[MetadataMethodImplRow].Empty
        }
        let module = definition.Module
        let reader = module.Reader
        let methodImpls = reader.GetTypeDefinition(definition.Handle).GetMethodImplementations()
        if methodImpls.Count == 0 {
            return ImmutableArray[MetadataMethodImplRow].Empty
        }
        let result = ImmutableArray.CreateBuilder[MetadataMethodImplRow](methodImpls.Count)
        for handle in methodImpls {
            let impl = reader.GetMethodImplementation(handle)
            if !TryResolveMethodImplHandle(
                set,
                module,
                impl.MethodBody,
                type,
                definition,
                declaringArgs,
                context,
                out _,
                out var bodyMethod
            ) ||
                bodyMethod == nil {
                hasUnresolved = true
                continue
            }
            if !TryResolveMethodImplHandle(
                set,
                module,
                impl.MethodDeclaration,
                type,
                definition,
                declaringArgs,
                context,
                out var declOwner,
                out var declMethod
            ) ||
                declOwner == nil ||
                declMethod == nil {
                hasUnresolved = true
                continue
            }
            result.Add(MetadataMethodImplRow(type, bodyMethod, declOwner, declMethod))
        }
        return result.ToImmutable()
    }

    /// Reads all PE `MethodImpl` rows declared directly on [`type`](paramref) in metadata table order.
    internal func GetMethodImplRows(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[MetadataMethodImplRow] -> GetMethodImplRows(set, type, out _, context)

    // -------------------------------------------------------------------------
    // Q11: Virtual base slot identity
    // -------------------------------------------------------------------------

    /// Resolves [`method`](paramref) to the root virtual method that introduced its primary CLR slot (ADR-0209 Q11).
    /// @remarks Follows only reuse-slot (`Virtual` + `!NewSlot`) overrides up the base chain with generic
    /// substitutions preserved. A `NewSlot` method always introduces its own primary slot regardless of `MethodImpl`
    /// rows (#5174). Cycle-guarded and zero reflection.
    internal func GetVirtualBaseSlot(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        context CompilationImportContext? = nil
    ) MetadataMethodSymbol {
        var current = method
        var visited HashSet[MetadataMethodSymbol]? = nil
        var first MetadataMethodSymbol? = nil
        while true {
            let flags = current.Flags
            if (flags & MethodAttributes.Static) != 0 ||
                (flags & MethodAttributes.Virtual) == 0 ||
                (flags & MethodAttributes.NewSlot) != 0 ||
                current.Owner.IsInterface {
                break
            }
            if first == nil {
                first = current
            } else {
                if visited == nil {
                    visited = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance){first}
                }
                if !visited.Add(current) {
                    break
                }
            }
            let reuseBase = FindBaseReuseSlotMethod(set, current, context)
            if reuseBase == nil {
                break
            }
            current = reuseBase
        }
        return current
    }

    /// Tells whether [`left`](paramref) and [`right`](paramref) occupy the same primary CLR virtual slot (ADR-0209 Q11).
    /// @param useLegacyTokenIdentity When `true`, compares only method-definition identity without walking base slots
    /// (ADR-0209 §7 Q11 parity switch). Default `false` applies the `#5174` virtual-slot base walk.
    internal func SameVirtualSlot(
        set ReferenceImageSet,
        left MetadataMethodSymbol,
        right MetadataMethodSymbol,
        context CompilationImportContext? = nil,
        useLegacyTokenIdentity bool = false
    ) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if useLegacyTokenIdentity {
            return object.ReferenceEquals(left.Owner.Module, right.Owner.Module) && left.Handle == right.Handle
        }
        let leftBase = GetVirtualBaseSlot(set, left, context)
        let rightBase = GetVirtualBaseSlot(set, right, context)
        return object.ReferenceEquals(leftBase, rightBase)
    }

    // -------------------------------------------------------------------------
    // Q11: Effective abstract slots
    // -------------------------------------------------------------------------

    /// Computes the effective inherited and declared abstract virtual slots of [`type`](paramref) (ADR-0209 Q11, Q29).
    /// @remarks Reconstructs CLR virtual slots base-first, applying ordinary reuse-slot overrides first and explicit
    /// PE `MethodImpl` rows second with upward delegation propagation (#5174).
    internal func GetEffectiveAbstractSlots(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[MetadataMethodInType] {
        let hierarchy = BuildBaseFirstHierarchy(set, type, context)
        if hierarchy.Count == 0 {
            return ImmutableArray[MetadataMethodInType].Empty
        }
        let slots = List[
            (PrimarySlot MetadataMethodSymbol, Current MetadataMethodInType, DelegatedBodySlot MetadataMethodSymbol?)
        ]()
        for currentType in hierarchy {
            if !TryUnwrapDefinitionAndArgs(set, currentType, out var currentDef, out var currentArgs, context) ||
                currentDef == nil {
                continue
            }
            // Pass 1: ordinary newslot introductions and reuse-slot overrides.
            for method in currentDef.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 || (flags & MethodAttributes.Virtual) == 0 {
                    continue
                }
                let entry = MetadataMethodInType(currentType, method)
                if (flags & MethodAttributes.NewSlot) == 0 {
                    let baseSlot = GetVirtualBaseSlot(set, method, context)
                    let resolvedBase = !object.ReferenceEquals(baseSlot, method)
                    var overriddenIndex = -1
                    for var i = slots.Count - 1; i >= 0; i-- {
                        if resolvedBase {
                            if object.ReferenceEquals(slots[i].PrimarySlot, baseSlot) {
                                overriddenIndex = i
                                break
                            }
                        } else if !object.ReferenceEquals(slots[i].Current.Method, method) &&
                            MethodInTypeSignaturesMatch(set, entry, slots[i].Current, context) {
                            overriddenIndex = i
                            break
                        }
                    }
                    if overriddenIndex >= 0 {
                        UpdateSlotAndPropagate(slots, overriddenIndex, entry, newDelegatedBody: nil)
                        continue
                    }
                    slots.Add((baseSlot, entry, nil))
                } else {
                    slots.Add((method, entry, nil))
                }
            }
            // Pass 2: explicit PE MethodImpl mappings declared on currentType (non-interface targets).
            let implRows = GetMethodImplRows(set, currentType, context)
            for row in implRows {
                if row.Declaration.Owner.IsInterface {
                    continue
                }
                let targetPrimary = GetVirtualBaseSlot(set, row.Declaration, context)
                let bodyPrimary = GetVirtualBaseSlot(set, row.Body, context)
                let delegated MetadataMethodSymbol? = if !object.ReferenceEquals(bodyPrimary, targetPrimary) {
                    bodyPrimary
                } else {
                    nil
                }
                let bodyEntry = MetadataMethodInType(
                    if object.ReferenceEquals(row.Body.Owner, currentDef) {
                        currentType
                    } else {
                        FindOwnerTypeInHierarchy(set, hierarchy, row.Body.Owner, context) ?? row.Body.Owner
                    },
                    row.Body
                )
                for var i = slots.Count - 1; i >= 0; i-- {
                    if object.ReferenceEquals(slots[i].PrimarySlot, targetPrimary) {
                        UpdateSlotAndPropagate(slots, i, bodyEntry, newDelegatedBody: delegated)
                        break
                    }
                }
            }
        }
        let abstractSlots = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let seen = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance)
        for slot in slots {
            if (slot.Current.Method.Flags & MethodAttributes.Abstract) == 0 {
                continue
            }
            if seen.Add(slot.Current.Method) {
                abstractSlots.Add(slot.Current)
            }
        }
        return abstractSlots.ToImmutable()
    }

    // -------------------------------------------------------------------------
    // Q11: Interface mapping & explicit interface implementation queries
    // -------------------------------------------------------------------------

    /// Computes the handle-backed interface mapping for [`targetType`](paramref) implementing [`interfaceType`](paramref)
    /// (ADR-0209 Q5, Q11). Exact handle-backed equivalent of `Type.GetInterfaceMap` plus default interface methods.
    internal func TryResolveInterfaceMapping(
        set ReferenceImageSet,
        targetType TypeSymbol,
        interfaceType TypeSymbol,
        out mapping MetadataInterfaceMapping?,
        context CompilationImportContext? = nil
    ) bool {
        mapping = nil
        let normTarget = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, targetType, context)
        )
        let normIface = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, interfaceType, context)
        )
        if MetadataAssignability.IsInterfaceType(normTarget) || !MetadataAssignability.IsInterfaceType(normIface) {
            return false
        }
        if !TryUnwrapDefinitionAndArgs(set, normIface, out var ifaceDef, out var ifaceArgs, context) ||
            ifaceDef == nil ||
            !ifaceDef.IsInterface {
            return false
        }
        // Verify targetType implements interfaceType and normalize to the exact interface instance in its closure.
        let allInterfaces = MetadataAssignability.GetAllInterfaces(set, normTarget, context)
        var matchedIface TypeSymbol? = nil
        for candidate in allInterfaces {
            if MetadataAssignability.AreStructurallyEqual(set, candidate, normIface, context) {
                matchedIface = candidate
                break
            }
        }
        if matchedIface == nil {
            return false
        }
        let hierarchy = BuildBaseFirstHierarchy(set, normTarget, context)
        if hierarchy.Count == 0 {
            return false
        }

        // Collect all instance virtual methods declared on the interface in metadata table order,
        // excluding private/explicit MethodImpl bodies that override or re-abstract an inherited interface slot.
        let inheritedOverrideBodies = GetInheritedInterfaceOverrideBodies(set, matchedIface, ifaceDef, context)
        let ifaceMethodsBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
        for method in ifaceDef.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) == 0 &&
                (flags & MethodAttributes.Virtual) != 0 &&
                !inheritedOverrideBodies.Contains(method) {
                ifaceMethodsBuilder.Add(method)
            }
        }
        let ifaceMethods = ifaceMethodsBuilder.ToImmutable()
        let slotCount = ifaceMethods.Length
        if slotCount == 0 {
            mapping = MetadataInterfaceMapping(
                normTarget,
                matchedIface,
                ifaceMethods,
                ImmutableArray[MetadataMethodSymbol?].Empty,
                ImmutableArray[bool].Empty,
                ImmutableArray[bool].Empty
            )
            return true
        }

        let ifaceSigs = [slotCount]MetadataMethodSignature
        for var k = 0; k < slotCount; k++ {
            ifaceSigs[k] = MetadataTypeSubstitution.SubstituteMethodSignature(
                set,
                ifaceMethods[k],
                ifaceArgs,
                context: context
            )
        }

        // Track class virtual slots base-first so overrides in subclasses update inherited interface bindings.
        let classSlots = List[
            (PrimarySlot MetadataMethodSymbol, Current MetadataMethodInType, DelegatedBodySlot MetadataMethodSymbol?)
        ]()
        let boundBody = [slotCount]MetadataMethodSymbol?
        let boundPrimary = [slotCount]MetadataMethodSymbol?
        let boundExplicit = [slotCount]bool
        let boundDefault = [slotCount]bool
        var hasBoundAtLeastOnce = false

        for var level = 0; level < hierarchy.Count; level++ {
            let currentType = hierarchy[level]
            if !TryUnwrapDefinitionAndArgs(set, currentType, out var currentDef, out _, context) || currentDef == nil {
                continue
            }
            let implRows = GetMethodImplRows(set, currentType, context)

            // Update class virtual slot table for currentType (Pass 1 + Pass 2).
            for method in currentDef.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) != 0 || (flags & MethodAttributes.Virtual) == 0 {
                    continue
                }
                let entry = MetadataMethodInType(currentType, method)
                if (flags & MethodAttributes.NewSlot) == 0 {
                    let baseSlot = GetVirtualBaseSlot(set, method, context)
                    let resolvedBase = !object.ReferenceEquals(baseSlot, method)
                    var overriddenIndex = -1
                    for var i = classSlots.Count - 1; i >= 0; i-- {
                        if resolvedBase {
                            if object.ReferenceEquals(classSlots[i].PrimarySlot, baseSlot) {
                                overriddenIndex = i
                                break
                            }
                        } else if !object.ReferenceEquals(classSlots[i].Current.Method, method) &&
                            MethodInTypeSignaturesMatch(set, entry, classSlots[i].Current, context) {
                            overriddenIndex = i
                            break
                        }
                    }
                    if overriddenIndex >= 0 {
                        UpdateSlotAndPropagate(classSlots, overriddenIndex, entry, newDelegatedBody: nil)
                    } else {
                        classSlots.Add((baseSlot, entry, nil))
                    }
                } else {
                    classSlots.Add((method, entry, nil))
                }
            }
            for row in implRows {
                if row.Declaration.Owner.IsInterface {
                    continue
                }
                let targetPrimary = GetVirtualBaseSlot(set, row.Declaration, context)
                let bodyPrimary = GetVirtualBaseSlot(set, row.Body, context)
                let delegated MetadataMethodSymbol? = if !object.ReferenceEquals(bodyPrimary, targetPrimary) {
                    bodyPrimary
                } else {
                    nil
                }
                let bodyEntry = MetadataMethodInType(
                    if object.ReferenceEquals(row.Body.Owner, currentDef) {
                        currentType
                    } else {
                        FindOwnerTypeInHierarchy(set, hierarchy, row.Body.Owner, context) ?? row.Body.Owner
                    },
                    row.Body
                )
                for var i = classSlots.Count - 1; i >= 0; i-- {
                    if object.ReferenceEquals(classSlots[i].PrimarySlot, targetPrimary) {
                        UpdateSlotAndPropagate(classSlots, i, bodyEntry, newDelegatedBody: delegated)
                        break
                    }
                }
            }

            let reimplements = DirectlyDeclaresInterfaceOrDerived(set, currentType, matchedIface, context)
            if reimplements {
                let previousBody = [slotCount]MetadataMethodSymbol?
                let previousPrimary = [slotCount]MetadataMethodSymbol?
                let previousExplicit = [slotCount]bool
                if hasBoundAtLeastOnce {
                    for var k = 0; k < slotCount; k++ {
                        var inheritedBody = boundBody[k]
                        if boundPrimary[k] is {} prevPrimary {
                            for var i = classSlots.Count - 1; i >= 0; i-- {
                                if object.ReferenceEquals(classSlots[i].PrimarySlot, prevPrimary) {
                                    inheritedBody = classSlots[i].Current.Method
                                    break
                                }
                            }
                        }
                        previousBody[k] = inheritedBody
                        previousPrimary[k] = boundPrimary[k]
                        previousExplicit[k] = boundExplicit[k]
                    }
                }
                hasBoundAtLeastOnce = true
                for var k = 0; k < slotCount; k++ {
                    boundBody[k] = nil
                    boundPrimary[k] = nil
                    boundExplicit[k] = false
                    boundDefault[k] = false
                }
                // 1. Explicit MethodImpl rows declared on currentType targeting matchedIface.
                for row in implRows {
                    if !MetadataAssignability.AreStructurallyEqual(set, row.DeclarationOwner, matchedIface, context) {
                        continue
                    }
                    for var k = 0; k < slotCount; k++ {
                        if object.ReferenceEquals(row.Declaration, ifaceMethods[k]) {
                            boundBody[k] = row.Body
                            boundPrimary[k] = GetVirtualBaseSlot(set, row.Body, context)
                            boundExplicit[k] = true
                            break
                        }
                    }
                }
                // 2. Implicit public virtual method matches walking from currentType up to Object.
                for var k = 0; k < slotCount; k++ {
                    if boundBody[k] != nil {
                        continue
                    }
                    let implicitBody = FindImplicitInterfaceMatch(
                        set,
                        hierarchy,
                        level,
                        ifaceMethods[k],
                        ifaceSigs[k],
                        context
                    )
                    if implicitBody != nil {
                        let primary = GetVirtualBaseSlot(set, implicitBody, context)
                        var effectiveBody = implicitBody
                        for var i = classSlots.Count - 1; i >= 0; i-- {
                            if object.ReferenceEquals(classSlots[i].PrimarySlot, primary) {
                                effectiveBody = classSlots[i].Current.Method
                                break
                            }
                        }
                        boundBody[k] = effectiveBody
                        boundPrimary[k] = primary
                        boundExplicit[k] = false
                    } else if previousBody[k] != nil {
                        // 3. Retain inherited binding (e.g., ancestor explicit MethodImpl) if not rebound.
                        boundBody[k] = previousBody[k]
                        boundPrimary[k] = previousPrimary[k]
                        boundExplicit[k] = previousExplicit[k]
                    }
                }
            } else if hasBoundAtLeastOnce {
                // Propagate virtual overrides from classSlots into inherited interface bindings.
                for var k = 0; k < slotCount; k++ {
                    if boundPrimary[k] is {} primary {
                        for var i = classSlots.Count - 1; i >= 0; i-- {
                            if object.ReferenceEquals(classSlots[i].PrimarySlot, primary) {
                                boundBody[k] = classSlots[i].Current.Method
                                break
                            }
                        }
                    }
                }
                // Apply any explicit MethodImpl on currentType directly targeting matchedIface.
                for row in implRows {
                    if !MetadataAssignability.AreStructurallyEqual(set, row.DeclarationOwner, matchedIface, context) {
                        continue
                    }
                    for var k = 0; k < slotCount; k++ {
                        if object.ReferenceEquals(row.Declaration, ifaceMethods[k]) {
                            boundBody[k] = row.Body
                            boundPrimary[k] = GetVirtualBaseSlot(set, row.Body, context)
                            boundExplicit[k] = true
                            break
                        }
                    }
                }
            }
        }

        // 3. Default interface methods (DIMs) for any still-unbound slot.
        for var k = 0; k < slotCount; k++ {
            if boundBody[k] != nil {
                continue
            }
            let dimBody = TryResolveDefaultInterfaceImplementation(
                set,
                allInterfaces,
                matchedIface,
                ifaceMethods[k],
                context
            )
            if dimBody != nil {
                boundBody[k] = dimBody
                boundDefault[k] = true
            }
        }

        mapping = MetadataInterfaceMapping(
            normTarget,
            matchedIface,
            ifaceMethods,
            ImmutableArray.CreateRange(boundBody),
            ImmutableArray.CreateRange(boundExplicit),
            ImmutableArray.CreateRange(boundDefault)
        )
        return true
    }

    /// Tells whether [`receiverType`](paramref) (or an ancestor) binds [`interfaceMethod`](paramref) of
    /// [`interfaceType`](paramref) via an explicit PE `MethodImpl` to a method other than [`selected`](paramref)
    /// (ADR-0209 Q11, `#5174`).
    internal func HasExplicitInterfaceImplementation(
        set ReferenceImageSet,
        receiverType TypeSymbol,
        selected MetadataMethodSymbol,
        interfaceType TypeSymbol,
        interfaceMethod MetadataMethodSymbol,
        context CompilationImportContext? = nil
    ) bool {
        // Fail closed when any class in the hierarchy has unresolved MethodImpl rows.
        let hierarchy = BuildBaseFirstHierarchy(set, receiverType, context)
        for var i = hierarchy.Count - 1; i >= 0; i-- {
            let _ = GetMethodImplRows(set, hierarchy[i], out var hasUnresolved, context)
            if hasUnresolved {
                return true
            }
        }
        // Single source of truth: consult TryResolveInterfaceMapping so empty interface re-declarations
        // that retain an inherited explicit MethodImpl report true consistently.
        if !TryResolveInterfaceMapping(set, receiverType, interfaceType, out var mapping, context) || mapping == nil {
            return false
        }
        for var k = 0; k < mapping.InterfaceMethods.Length; k++ {
            if object.ReferenceEquals(mapping.InterfaceMethods[k], interfaceMethod) {
                return mapping.IsExplicit[k] && !object.ReferenceEquals(mapping.TargetMethods[k], selected)
            }
        }
        return false
    }

    /// Tells whether [`type`](paramref) directly declares [`targetInterface`](paramref) or a sub-interface extending it
    /// in its `InterfaceImpl` rows (ADR-0209 Q5, Q11).
    internal func DirectlyDeclaresInterfaceOrDerived(
        set ReferenceImageSet,
        type TypeSymbol,
        targetInterface TypeSymbol,
        context CompilationImportContext? = nil
    ) bool {
        let direct = MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(set, type, context)
        for iface in direct {
            if MetadataAssignability.AreStructurallyEqual(set, iface, targetInterface, context) {
                return true
            }
            for inherited in MetadataAssignability.GetAllInterfaces(set, iface, context) {
                if MetadataAssignability.AreStructurallyEqual(set, inherited, targetInterface, context) {
                    return true
                }
            }
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Q29: Override and interface verification
    // -------------------------------------------------------------------------

    /// Verifies whether a candidate overriding method [`derivedMethod`](paramref) (declared on [`derivedType`](paramref))
    /// validly overrides [`baseMethod`](paramref) (on [`baseType`](paramref)) (ADR-0209 Q29).
    internal func VerifyOverride(
        set ReferenceImageSet,
        baseType TypeSymbol,
        baseMethod MetadataMethodSymbol,
        derivedType TypeSymbol,
        derivedMethod MetadataMethodSymbol,
        context CompilationImportContext? = nil,
        canAccessBaseInternals bool = false,
        allowCovariantReturn bool = true
    ) MetadataOverrideVerificationResult {
        let derivedFlags = derivedMethod.Flags
        if (derivedFlags & MethodAttributes.Static) != 0 {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.SignatureMismatch,
                "Static method '${derivedMethod.Name}' cannot override virtual instance method '${baseMethod.Name}'."
            )
        }
        if !CallingConventionMatches(baseMethod.Signature.Header, derivedMethod.Signature.Header) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.SignatureMismatch,
                "Method '${derivedMethod.Name}' calling convention does not match base method '${baseMethod.Name}'."
            )
        }
        let baseAccess = baseMethod.Flags & MethodAttributes.MemberAccessMask
        let derivedAccess = derivedFlags & MethodAttributes.MemberAccessMask
        // Imported-on-imported FamANDAssem (private protected) requires matching FamANDAssem with internal access.
        let allowFamAndAssem = baseAccess == MethodAttributes.FamANDAssem &&
            derivedAccess == MethodAttributes.FamANDAssem &&
            canAccessBaseInternals
        let derivedAccessibility = AccessibilityFromMethodFlags(derivedFlags)
        let derivedArity = derivedMethod.GenericParameters.Parameters.Length
        let effectiveContext = if derivedArity > 0 {
            CompilationImportContext(set, context?.ConsumerAssemblyName)
        } else {
            context
        }
        let canonicalMethodArgs = BuildCanonicalMethodTypeParameters(
            set,
            baseType,
            baseMethod,
            derivedArity,
            effectiveContext
        )
        let derivedEntry = MetadataMethodInType(derivedType, derivedMethod)
        let derivedSig = derivedEntry.GetSubstitutedSignature(set, canonicalMethodArgs, effectiveContext)
        let derivedParamRefKinds = ExtractParameterRefKinds(set, derivedSig.Parameters)
        let derivedReturnRefKind = ExtractReturnRefKind(set, derivedSig.ReturnType)
        let baseResult = VerifyOverrideSignature(
            set,
            baseType,
            baseMethod,
            derivedSig.ReturnType,
            derivedReturnRefKind,
            derivedSig.Parameters,
            derivedParamRefKinds,
            derivedArity,
            derivedAccessibility,
            effectiveContext,
            canAccessBaseInternals,
            allowCovariantReturn,
            checkCustomModifiers: true,
            allowImportedFamAndAssem: allowFamAndAssem,
            canonicalMethodTypeParameters: canonicalMethodArgs
        )
        if !baseResult.Succeeded {
            return baseResult
        }
        if derivedArity > 0 {
            return VerifyGenericOverrideConstraints(
                set,
                baseType,
                baseMethod,
                derivedType,
                derivedMethod,
                canonicalMethodArgs,
                effectiveContext
            )
        }
        return MetadataOverrideVerificationResult.Success
    }

    /// Verifies whether a candidate signature (for example from a source declaration or an imported method)
    /// validly overrides [`baseMethod`](paramref) on [`baseType`](paramref) (ADR-0209 Q29).
    internal func VerifyOverrideSignature(
        set ReferenceImageSet,
        baseType TypeSymbol,
        baseMethod MetadataMethodSymbol,
        derivedReturnType TypeSymbol,
        derivedReturnRefKind RefKind,
        derivedParameters ImmutableArray[MetadataParameter],
        derivedParamRefKinds ImmutableArray[RefKind],
        derivedGenericArity int32,
        derivedAccessibility Accessibility,
        context CompilationImportContext? = nil,
        canAccessBaseInternals bool = false,
        allowCovariantReturn bool = true,
        checkCustomModifiers bool = false,
        allowImportedFamAndAssem bool = false,
        canonicalMethodTypeParameters ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) MetadataOverrideVerificationResult {
        let baseFlags = baseMethod.Flags
        if (baseFlags & MethodAttributes.Static) != 0 || (baseFlags & MethodAttributes.Virtual) == 0 {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.TargetNotVirtual,
                "Base method '${baseMethod.Name}' is not virtual."
            )
        }
        if (baseFlags & MethodAttributes.Final) != 0 {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.TargetSealed,
                "Base method '${baseMethod.Name}' is sealed."
            )
        }
        if !allowImportedFamAndAssem &&
            !IsOverrideAccessibilityCompatible(baseFlags, derivedAccessibility, canAccessBaseInternals) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.AccessibilityMismatch,
                "Derived accessibility '${derivedAccessibility}' does not match base method '${baseMethod.Name}'."
            )
        }
        let baseArity = baseMethod.GenericParameters.Parameters.Length
        if baseArity != derivedGenericArity {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.GenericArityMismatch,
                "Expected ${baseArity} generic parameter(s), got ${derivedGenericArity}."
            )
        }
        let hasProvidedCanonical = !canonicalMethodTypeParameters.IsDefault &&
            canonicalMethodTypeParameters.Length == baseArity
        // Keep ephemeral canonical method parameters and their substituted composites out of ReferenceImageSet's
        // shared intern tables by routing generic verification through a transient CompilationImportContext.
        let effectiveContext = if baseArity > 0 && !hasProvidedCanonical {
            CompilationImportContext(set, context?.ConsumerAssemblyName)
        } else {
            context
        }
        let canonicalMethodArgs = if hasProvidedCanonical {
            canonicalMethodTypeParameters
        } else {
            BuildCanonicalMethodTypeParameters(set, baseType, baseMethod, baseArity, effectiveContext)
        }
        let baseEntry = MetadataMethodInType(baseType, baseMethod)
        let baseSig = baseEntry.GetSubstitutedSignature(set, canonicalMethodArgs, effectiveContext)
        // Normalize candidate generic method parameters into the same canonical space (preserving base constraints for covariance).
        let derivedMethodMap = if baseArity > 0 {
            MetadataTypeMap.Positional(ImmutableArray[TypeSymbol].Empty, canonicalMethodArgs)
        } else {
            MetadataTypeMap.Empty
        }
        let normalizedDerivedReturnType = if derivedMethodMap.IsEmpty {
            derivedReturnType
        } else {
            MetadataTypeSubstitution.Substitute(set, derivedReturnType, derivedMethodMap, effectiveContext)
        }
        if baseSig.ContainsMissing || MetadataTypeKeys.ContainsMissing(normalizedDerivedReturnType) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.MissingTypeInSignature,
                "Signature contains an unresolvable type."
            )
        }
        for p in derivedParameters {
            if MetadataTypeKeys.ContainsMissing(p.Type) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.MissingTypeInSignature,
                    "Derived parameter '${p.Name}' contains an unresolvable type."
                )
            }
        }
        if baseSig.Parameters.Length != derivedParameters.Length {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.SignatureMismatch,
                "Expected ${baseSig.Parameters.Length} parameter(s), got ${derivedParameters.Length}."
            )
        }
        for var i = 0; i < baseSig.Parameters.Length; i++ {
            let baseParam = baseSig.Parameters[i]
            let derivedParam = derivedParameters[i]
            let normalizedDerivedParamType = if derivedMethodMap.IsEmpty {
                derivedParam.Type
            } else {
                MetadataTypeSubstitution.Substitute(set, derivedParam.Type, derivedMethodMap, effectiveContext)
            }
            let baseRefKind = ExtractParameterRefKind(set, baseParam)
            let derivedRefKind = if !derivedParamRefKinds.IsDefault && i < derivedParamRefKinds.Length {
                derivedParamRefKinds[i]
            } else {
                ExtractParameterRefKind(set, derivedParam)
            }
            if baseRefKind != derivedRefKind {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.ParameterRefKindMismatch,
                    "Parameter ${i} ref kind mismatch: expected ${baseRefKind}, got ${derivedRefKind}."
                )
            }
            let baseCore = PeelByRef(MetadataModifiers.Strip(baseParam.Type))
            let derivedCore = PeelByRef(MetadataModifiers.Strip(normalizedDerivedParamType))
            if !MetadataAssignability.AreStructurallyEqual(set, baseCore, derivedCore, effectiveContext) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.SignatureMismatch,
                    "Parameter ${i} type mismatch."
                )
            }
            if checkCustomModifiers &&
                !SameModifiersDeep(set, baseParam.Type, normalizedDerivedParamType, effectiveContext) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
                    "Parameter ${i} custom modifiers differ."
                )
            }
        }
        let baseReturnRefKind = ExtractReturnRefKind(set, baseSig.ReturnType)
        if baseReturnRefKind != derivedReturnRefKind {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.ReturnRefKindMismatch,
                "Return ref kind mismatch: expected ${baseReturnRefKind}, got ${derivedReturnRefKind}."
            )
        }
        // Check outer return-position modifiers before choosing between exact equality and covariance.
        if checkCustomModifiers &&
            !SameCustomModifiers(set, baseSig.ReturnType, normalizedDerivedReturnType, effectiveContext) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
                "Return type custom modifiers differ."
            )
        }
        let baseReturnCore = PeelByRef(MetadataModifiers.Strip(baseSig.ReturnType))
        let derivedReturnCore = PeelByRef(MetadataModifiers.Strip(normalizedDerivedReturnType))
        if MetadataAssignability.AreStructurallyEqual(set, baseReturnCore, derivedReturnCore, effectiveContext) {
            if checkCustomModifiers &&
                !SameModifiersDeep(set, baseSig.ReturnType, normalizedDerivedReturnType, effectiveContext) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
                    "Return type custom modifiers differ."
                )
            }
            return MetadataOverrideVerificationResult.Success
        }
        if allowCovariantReturn &&
            derivedReturnRefKind == RefKind.None &&
            MetadataAssignability.IsReferenceTypeForVariance(set, baseReturnCore, effectiveContext) &&
            MetadataAssignability.IsReferenceTypeForVariance(set, derivedReturnCore, effectiveContext) &&
            MetadataAssignability.IsAssignableTo(
                set,
                derivedReturnCore,
                baseReturnCore,
                effectiveContext,
                allowNullableLift: false
            ) {
            if checkCustomModifiers &&
                !SameCovariantReturnModifiers(set, baseSig.ReturnType, normalizedDerivedReturnType, effectiveContext) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.CustomModifierMismatch,
                    "Covariant return type custom modifiers differ."
                )
            }
            return MetadataOverrideVerificationResult.Success
        }
        return MetadataOverrideVerificationResult.Fail(
            MetadataOverrideVerificationFailureKind.ReturnTypeMismatch,
            "Return type is not compatible with base method '${baseMethod.Name}'."
        )
    }

    /// Verifies whether a candidate method satisfies an interface method slot (implicitly or explicitly) (ADR-0209 Q29).
    internal func VerifyInterfaceSlotImplementation(
        set ReferenceImageSet,
        interfaceType TypeSymbol,
        interfaceMethod MetadataMethodSymbol,
        candidateType TypeSymbol,
        candidateMethod MetadataMethodSymbol,
        isExplicit bool,
        context CompilationImportContext? = nil
    ) MetadataOverrideVerificationResult {
        let ifaceIsStatic = (interfaceMethod.Flags & MethodAttributes.Static) != 0
        let candidateFlags = candidateMethod.Flags
        let candidateIsStatic = (candidateFlags & MethodAttributes.Static) != 0
        if ifaceIsStatic != candidateIsStatic {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.SignatureMismatch,
                "Candidate '${candidateMethod.Name}' staticness does not match interface slot '${interfaceMethod.Name}'."
            )
        }
        if !isExplicit {
            let vis = candidateFlags & MethodAttributes.MemberAccessMask
            if vis != MethodAttributes.Public {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.AccessibilityMismatch,
                    "Implicit interface implementation '${candidateMethod.Name}' must be public."
                )
            }
            // Implicit implementations of static-virtual/static-abstract interface slots are `public static` (non-virtual).
            if !ifaceIsStatic && (candidateFlags & MethodAttributes.Virtual) == 0 {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.TargetNotVirtual,
                    "Interface implementation '${candidateMethod.Name}' must be virtual."
                )
            }
        }
        let ifaceArity = interfaceMethod.GenericParameters.Parameters.Length
        let candArity = candidateMethod.GenericParameters.Parameters.Length
        if ifaceArity != candArity {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.GenericArityMismatch,
                "Expected ${ifaceArity} generic parameter(s), got ${candArity}."
            )
        }
        let effectiveContext = if ifaceArity > 0 {
            CompilationImportContext(set, context?.ConsumerAssemblyName)
        } else {
            context
        }
        let canonicalArgs = BuildCanonicalMethodTypeParameters(
            set,
            interfaceType,
            interfaceMethod,
            ifaceArity,
            effectiveContext
        )
        let ifaceSig = MetadataMethodInType(interfaceType, interfaceMethod).GetSubstitutedSignature(
            set,
            canonicalArgs,
            effectiveContext
        )
        let candSig = MetadataMethodInType(candidateType, candidateMethod).GetSubstitutedSignature(
            set,
            canonicalArgs,
            effectiveContext
        )
        if ifaceSig.ContainsMissing || candSig.ContainsMissing {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.MissingTypeInSignature,
                "Signature contains an unresolvable type."
            )
        }
        if !SignaturesMatchExact(set, ifaceSig, candSig, effectiveContext) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.SignatureMismatch,
                "Candidate '${candidateMethod.Name}' does not match interface slot '${interfaceMethod.Name}'."
            )
        }
        for var i = 0; i < ifaceSig.Parameters.Length; i++ {
            if ExtractParameterRefKind(set, ifaceSig.Parameters[i]) != ExtractParameterRefKind(
                set,
                candSig.Parameters[i]
            ) {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.ParameterRefKindMismatch,
                    "Parameter ${i} ref kind does not match interface slot."
                )
            }
        }
        if ExtractReturnRefKind(set, ifaceSig.ReturnType) != ExtractReturnRefKind(set, candSig.ReturnType) {
            return MetadataOverrideVerificationResult.Fail(
                MetadataOverrideVerificationFailureKind.ReturnRefKindMismatch,
                "Return ref kind does not match interface slot."
            )
        }
        if ifaceArity > 0 {
            return VerifyGenericOverrideConstraints(
                set,
                interfaceType,
                interfaceMethod,
                candidateType,
                candidateMethod,
                canonicalArgs,
                effectiveContext
            )
        }
        return MetadataOverrideVerificationResult.Success
    }

    /// Checks whether [`targetType`](paramref) completely implements [`interfaceType`](paramref) (ADR-0209 Q29).
    internal func VerifyInterfaceImplementationCompleteness(
        set ReferenceImageSet,
        targetType TypeSymbol,
        interfaceType TypeSymbol,
        context CompilationImportContext? = nil
    ) MetadataInterfaceCompletenessResult {
        // Runtime SZArrayHelper supplies IList<T>/ICollection<T>/IEnumerable<T>/IReadOnlyList<T>/IReadOnlyCollection<T>
        // directly on SZ-arrays without PE MethodImpl rows on System.Array.
        if IsRuntimeProvidedSzArrayInterface(set, targetType, interfaceType, context) {
            return MetadataInterfaceCompletenessResult(
                ImmutableArray[MetadataMethodInType].Empty,
                ImmutableArray[MetadataMethodInType].Empty
            )
        }
        if !TryResolveInterfaceMapping(set, targetType, interfaceType, out var mapping, context) || mapping == nil {
            let unimpl = ImmutableArray.CreateBuilder[MetadataMethodInType]()
            if TryUnwrapDefinitionAndArgs(set, interfaceType, out var ifaceDef, out _, context) &&
                ifaceDef != nil &&
                ifaceDef.IsInterface {
                let inheritedOverrideBodies = GetInheritedInterfaceOverrideBodies(set, interfaceType, ifaceDef, context)
                for method in ifaceDef.Methods {
                    let flags = method.Flags
                    if (flags & MethodAttributes.Virtual) != 0 && !inheritedOverrideBodies.Contains(method) {
                        unimpl.Add(MetadataMethodInType(interfaceType, method))
                    }
                }
            }
            return MetadataInterfaceCompletenessResult(unimpl.ToImmutable(), ImmutableArray[MetadataMethodInType].Empty)
        }
        let unimplemented = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let defaultImplemented = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        for var i = 0; i < mapping.InterfaceMethods.Length; i++ {
            let ifaceMethod = mapping.InterfaceMethods[i]
            let targetMethod = mapping.TargetMethods[i]
            if targetMethod == nil || (targetMethod.Flags & MethodAttributes.Abstract) != 0 {
                unimplemented.Add(MetadataMethodInType(mapping.InterfaceType, ifaceMethod))
            } else if mapping.IsDefaultInterfaceImplementation[i] {
                defaultImplemented.Add(MetadataMethodInType(mapping.InterfaceType, ifaceMethod))
            }
        }
        // Supplement instance interface map with static-virtual / static-abstract interface slots.
        VerifyStaticVirtualInterfaceSlots(
            set,
            mapping.TargetType,
            mapping.InterfaceType,
            unimplemented,
            defaultImplemented,
            context
        )
        return MetadataInterfaceCompletenessResult(unimplemented.ToImmutable(), defaultImplemented.ToImmutable())
    }

    private func VerifyStaticVirtualInterfaceSlots(
        set ReferenceImageSet,
        targetType TypeSymbol,
        interfaceType TypeSymbol,
        unimplemented ImmutableArray[MetadataMethodInType].Builder,
        defaultImplemented ImmutableArray[MetadataMethodInType].Builder,
        context CompilationImportContext?
    ) {
        if !TryUnwrapDefinitionAndArgs(set, interfaceType, out var ifaceDef, out var ifaceArgs, context) ||
            ifaceDef == nil ||
            !ifaceDef.IsInterface {
            return
        }
        let inheritedOverrideBodies = GetInheritedInterfaceOverrideBodies(set, interfaceType, ifaceDef, context)
        let staticSlots = List[MetadataMethodSymbol]()
        for method in ifaceDef.Methods {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) != 0 &&
                (flags & MethodAttributes.Virtual) != 0 &&
                !inheritedOverrideBodies.Contains(method) {
                staticSlots.Add(method)
            }
        }
        if staticSlots.Count == 0 {
            return
        }
        let hierarchy = BuildBaseFirstHierarchy(set, targetType, context)
        let allInterfaces = MetadataAssignability.GetAllInterfaces(set, targetType, context)
        for slot in staticSlots {
            let slotArity = slot.GenericParameters.Parameters.Length
            let slotContext = if slotArity > 0 {
                CompilationImportContext(set, context?.ConsumerAssemblyName)
            } else {
                context
            }
            let canonicalArgs = BuildCanonicalMethodTypeParameters(set, interfaceType, slot, slotArity, slotContext)
            let slotSig = MetadataTypeSubstitution.SubstituteMethodSignature(
                set,
                slot,
                ifaceArgs,
                canonicalArgs,
                slotContext
            )
            var resolvedBody MetadataMethodSymbol? = nil
            var foundExplicit = false
            // Walk most-derived to base for explicit MethodImpl rows targeting this static virtual slot.
            for var level = hierarchy.Count - 1; level >= 0; level-- {
                let currentType = hierarchy[level]
                for row in GetMethodImplRows(set, currentType, context) {
                    if object.ReferenceEquals(row.Declaration, slot) && MetadataAssignability.AreStructurallyEqual(
                        set,
                        row.DeclarationOwner,
                        interfaceType,
                        context
                    ) &&
                        (row.Body.Flags & MethodAttributes.Static) != 0 {
                        resolvedBody = row.Body
                        foundExplicit = true
                        break
                    }
                }
                if foundExplicit {
                    break
                }
            }
            // Otherwise search for an implicit public static implementation in targetType's hierarchy.
            if resolvedBody == nil {
                for var level = hierarchy.Count - 1; level >= 0; level-- {
                    let currentType = hierarchy[level]
                    if !TryUnwrapDefinitionAndArgs(
                        set,
                        currentType,
                        out var currentDef,
                        out var currentArgs,
                        context
                    ) ||
                        currentDef == nil {
                        continue
                    }
                    for candidate in currentDef.Methods {
                        let cFlags = candidate.Flags
                        if (cFlags & MethodAttributes.Static) == 0 ||
                            (cFlags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                            !string.Equals(candidate.Name, slot.Name, StringComparison.Ordinal) ||
                            candidate.GenericParameters.Parameters.Length != slotArity {
                            continue
                        }
                        let candSig = MetadataTypeSubstitution.SubstituteMethodSignature(
                            set,
                            candidate,
                            currentArgs,
                            canonicalArgs,
                            slotContext
                        )
                        if SignaturesMatchExact(set, slotSig, candSig, slotContext) &&
                            (
                                slotArity == 0 ||
                                    VerifyGenericOverrideConstraints(
                                        set,
                                        interfaceType,
                                        slot,
                                        currentType,
                                        candidate,
                                        canonicalArgs,
                                        slotContext
                                    ).Succeeded
                            ) {
                            resolvedBody = candidate
                            break
                        }
                    }
                    if resolvedBody != nil {
                        break
                    }
                }
            }
            if resolvedBody != nil {
                if (resolvedBody.Flags & MethodAttributes.Abstract) != 0 {
                    unimplemented.Add(MetadataMethodInType(interfaceType, slot))
                }
                continue
            }
            // Fall back to static default interface implementation (with ancestry dominance & re-abstraction).
            let dimBody = TryResolveDefaultInterfaceImplementation(set, allInterfaces, interfaceType, slot, context)
            if dimBody != nil && (dimBody.Flags & MethodAttributes.Abstract) == 0 {
                defaultImplemented.Add(MetadataMethodInType(interfaceType, slot))
            } else {
                unimplemented.Add(MetadataMethodInType(interfaceType, slot))
            }
        }
    }

    /// Checks interface implementation completeness across every interface implemented by [`targetType`](paramref) (ADR-0209 Q29).
    internal func VerifyAllInterfaceImplementations(
        set ReferenceImageSet,
        targetType TypeSymbol,
        context CompilationImportContext? = nil
    ) MetadataInterfaceCompletenessResult {
        let allInterfaces = MetadataAssignability.GetAllInterfaces(set, targetType, context)
        if allInterfaces.IsEmpty {
            return MetadataInterfaceCompletenessResult(
                ImmutableArray[MetadataMethodInType].Empty,
                ImmutableArray[MetadataMethodInType].Empty
            )
        }
        let unimplemented = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        let defaultImplemented = ImmutableArray.CreateBuilder[MetadataMethodInType]()
        for iface in allInterfaces {
            let single = VerifyInterfaceImplementationCompleteness(set, targetType, iface, context)
            unimplemented.AddRange(single.UnimplementedMembers)
            defaultImplemented.AddRange(single.DefaultImplementedMembers)
        }
        return MetadataInterfaceCompletenessResult(unimplemented.ToImmutable(), defaultImplemented.ToImmutable())
    }

    /// Checks both inherited abstract base slots and implemented interface slots on [`targetType`](paramref) (ADR-0209 Q29).
    internal func VerifyConcreteTypeCompleteness(
        set ReferenceImageSet,
        targetType TypeSymbol,
        context CompilationImportContext? = nil
    ) MetadataConcreteTypeCompletenessResult -> MetadataConcreteTypeCompletenessResult(
        GetEffectiveAbstractSlots(set, targetType, context),
        VerifyAllInterfaceImplementations(set, targetType, context)
    )

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    /// Returns the set of method definitions declared on [`ifaceDef`](paramref) that serve as PE `MethodImpl`
    /// bodies overriding or re-abstracting an inherited interface member rather than introducing an independent slot.
    private func GetInheritedInterfaceOverrideBodies(
        set ReferenceImageSet,
        interfaceType TypeSymbol,
        ifaceDef MetadataTypeSymbol,
        context CompilationImportContext?
    ) HashSet[MetadataMethodSymbol] {
        let bodies = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance)
        let rows = GetMethodImplRows(set, interfaceType, context)
        for row in rows {
            if object.ReferenceEquals(row.Body.Owner, ifaceDef) && !object.ReferenceEquals(row.Declaration, row.Body) {
                bodies.Add(row.Body)
            }
        }
        return bodies
    }

    private func TryUnwrapDefinitionAndArgs(
        set ReferenceImageSet,
        type TypeSymbol,
        out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        let unwrapped = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        if unwrapped is MetadataTypeSymbol defSym {
            definition = defSym
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return true
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            definition = constructed.Definition
            typeArguments = constructed.TypeArguments
            return true
        }
        if MetadataTypeSubstitution.TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            definition = builtInDef
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        return false
    }

    private func BuildBaseFirstHierarchy(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext?
    ) List[TypeSymbol] {
        let reversed = List[TypeSymbol]()
        let visitedDefs = HashSet[(MetadataModule, TypeDefinitionHandle)]()
        let visitedSymbols = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context)
        )
        while current != nil && !(current is MissingTypeSymbol) {
            if !visitedSymbols.Add(current) {
                break
            }
            if TryUnwrapDefinitionAndArgs(set, current, out var defSym, out _, context) && defSym != nil {
                if !visitedDefs.Add((defSym.Module, defSym.Handle)) {
                    break
                }
                reversed.Add(current)
            }
            // Advance through GetSubstitutedBaseType even for shapes without a TypeDef (e.g., arrays -> System.Array).
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current, context)
        }
        reversed.Reverse()
        return reversed
    }

    private func FindOwnerTypeInHierarchy(
        set ReferenceImageSet,
        hierarchy List[TypeSymbol],
        ownerDef MetadataTypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        for level in hierarchy {
            if TryUnwrapDefinitionAndArgs(set, level, out var levelDef, out _, context) && object.ReferenceEquals(
                levelDef,
                ownerDef
            ) {
                return level
            }
        }
        return nil
    }

    private func TryResolveMethodImplHandle(
        set ReferenceImageSet,
        originModule MetadataModule,
        handle EntityHandle,
        declaringType TypeSymbol,
        declaringDef MetadataTypeSymbol,
        declaringArgs ImmutableArray[TypeSymbol],
        context CompilationImportContext?,
        out ownerType TypeSymbol?,
        out resolvedMethod MetadataMethodSymbol?
    ) bool {
        ownerType = nil
        resolvedMethod = nil
        switch handle.Kind {
            case HandleKind.MethodDefinition {
                let method = originModule.GetMethodSymbol(cast[MethodDefinitionHandle](handle))
                resolvedMethod = method
                if object.ReferenceEquals(method.Owner, declaringDef) {
                    ownerType = declaringType
                    return true
                }
                if method.Owner.IsInterface {
                    for iface in MetadataAssignability.GetAllInterfaces(set, declaringType, context) {
                        if TryUnwrapDefinitionAndArgs(set, iface, out var ifaceDef, out _, context) &&
                            object.ReferenceEquals(ifaceDef, method.Owner) {
                            ownerType = iface
                            return true
                        }
                    }
                } else {
                    let hierarchy = BuildBaseFirstHierarchy(set, declaringType, context)
                    if FindOwnerTypeInHierarchy(set, hierarchy, method.Owner, context) is {} foundOwner {
                        ownerType = foundOwner
                        return true
                    }
                }
                ownerType = method.Owner
                return true
            }
            case HandleKind.MemberReference {
                return TryResolveMemberRefMethod(
                    set,
                    originModule,
                    cast[MemberReferenceHandle](handle),
                    declaringDef,
                    declaringArgs,
                    context,
                    out ownerType,
                    out resolvedMethod
                )
            }
            default {
                return false
            }
        }
    }

    private func TryResolveMemberRefMethod(
        set ReferenceImageSet,
        originModule MetadataModule,
        memberRefHandle MemberReferenceHandle,
        declaringDef MetadataTypeSymbol,
        declaringArgs ImmutableArray[TypeSymbol],
        context CompilationImportContext?,
        out ownerType TypeSymbol?,
        out resolvedMethod MetadataMethodSymbol?
    ) bool {
        ownerType = nil
        resolvedMethod = nil
        let reader = originModule.Reader
        let memberRef = reader.GetMemberReference(memberRefHandle)
        let memberName = reader.GetString(memberRef.Name)

        // Decode parent in declaringDef's own generic parameter space, then substitute declaringArgs.
        let declContext = MetadataGenericContext(
            MetadataTypeParameters.CastUp(declaringDef.TypeParameters),
            ImmutableArray[TypeSymbol].Empty
        )
        let openParent = originModule.Decoder.Decode(memberRef.Parent, declContext)
        if MetadataTypeKeys.ContainsMissing(openParent) {
            return false
        }
        let closedParent = if declaringArgs.IsEmpty {
            openParent
        } else {
            MetadataTypeSubstitution.Substitute(
                set,
                openParent,
                MetadataTypeMap.ForType(declaringDef, declaringArgs),
                context
            )
        }
        if !TryUnwrapDefinitionAndArgs(set, openParent, out var parentDef, out _, context) || parentDef == nil {
            return false
        }

        // Walk the referenced parent and its base chain, matching CoreCLR MemberRef resolution (#5174).
        let visited = HashSet[(MetadataModule, TypeDefinitionHandle)]()
        var currentOpen TypeSymbol? = parentDef
        var currentClosed TypeSymbol? = closedParent
        while currentOpen != nil && currentClosed != nil {
            if !TryUnwrapDefinitionAndArgs(set, currentOpen, out var currentDef, out var currentOpenArgs, context) ||
                currentDef == nil {
                break
            }
            if !visited.Add((currentDef.Module, currentDef.Handle)) {
                break
            }
            for candidate in currentDef.Methods {
                if !string.Equals(candidate.Name, memberName, StringComparison.Ordinal) {
                    continue
                }
                let refContext = MetadataGenericContext(
                    MetadataTypeParameters.CastUp(parentDef.TypeParameters),
                    MetadataTypeParameters.CastUp(candidate.GenericParameters.Parameters)
                )
                let decodedRef = memberRef.DecodeMethodSignature[TypeSymbol, MetadataGenericContext](
                    originModule.Decoder,
                    refContext
                )
                if !CallingConventionMatches(decodedRef.Header, candidate.Signature.Header) {
                    continue
                }
                let candidateArity = candidate.GenericParameters.Parameters.Length
                if decodedRef.GenericParameterCount != candidateArity {
                    continue
                }
                let candidateSig = if currentOpenArgs.IsEmpty {
                    candidate.Signature
                } else {
                    MetadataTypeSubstitution.SubstituteMethodSignature(
                        set,
                        candidate,
                        currentOpenArgs,
                        context: context
                    )
                }
                if decodedRef.ParameterTypes.Length != candidateSig.Parameters.Length {
                    continue
                }
                if !SameSlotSignatureType(set, decodedRef.ReturnType, candidateSig.ReturnType, context) {
                    continue
                }
                var allParamsMatch = true
                for var i = 0; i < candidateSig.Parameters.Length; i++ {
                    if !SameSlotSignatureType(
                        set,
                        decodedRef.ParameterTypes[i],
                        candidateSig.Parameters[i].Type,
                        context
                    ) {
                        allParamsMatch = false
                        break
                    }
                }
                if allParamsMatch {
                    ownerType = currentClosed
                    resolvedMethod = candidate
                    return true
                }
            }
            currentOpen = MetadataTypeSubstitution.GetSubstitutedBaseType(set, currentOpen, context)
            currentClosed = MetadataTypeSubstitution.GetSubstitutedBaseType(set, currentClosed, context)
            if currentOpen is MissingTypeSymbol || currentClosed is MissingTypeSymbol {
                break
            }
        }
        return false
    }

    private func FindBaseReuseSlotMethod(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        context CompilationImportContext?
    ) MetadataMethodSymbol? {
        let methodSig = method.Signature
        if methodSig.ContainsMissing {
            return nil
        }
        let methodArity = method.GenericParameters.Parameters.Length
        let visited = HashSet[(MetadataModule, TypeDefinitionHandle)]()
        visited.Add((method.Owner.Module, method.Owner.Handle))
        var baseType = MetadataTypeSubstitution.GetSubstitutedBaseType(set, method.Owner, context)
        while baseType != nil && !(baseType is MissingTypeSymbol) {
            if !TryUnwrapDefinitionAndArgs(set, baseType, out var baseDef, out var baseArgs, context) ||
                baseDef == nil {
                break
            }
            if !visited.Add((baseDef.Module, baseDef.Handle)) {
                break
            }
            var matchedCandidate MetadataMethodSymbol? = nil
            var matchedRow int32 = -1
            for candidate in baseDef.Methods {
                let flags = candidate.Flags
                if (flags & MethodAttributes.Static) != 0 || (flags & MethodAttributes.Virtual) == 0 || !string.Equals(
                    candidate.Name,
                    method.Name,
                    StringComparison.Ordinal
                ) {
                    continue
                }
                if candidate.GenericParameters.Parameters.Length != methodArity {
                    continue
                }
                let candidateSig = if baseArgs.IsEmpty {
                    candidate.Signature
                } else {
                    MetadataTypeSubstitution.SubstituteMethodSignature(set, candidate, baseArgs, context: context)
                }
                if candidateSig.ContainsMissing ||
                    !CallingConventionMatches(methodSig.Header, candidateSig.Header) ||
                    candidateSig.Parameters.Length != methodSig.Parameters.Length {
                    continue
                }
                if !SameSlotSignatureType(set, methodSig.ReturnType, candidateSig.ReturnType, context) {
                    continue
                }
                var allMatch = true
                for var i = 0; i < methodSig.Parameters.Length; i++ {
                    if !SameSlotSignatureType(
                        set,
                        methodSig.Parameters[i].Type,
                        candidateSig.Parameters[i].Type,
                        context
                    ) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    // CoreCLR last-match virtual-slot lookup in metadata-token order (#5174).
                    let row = MetadataTokens.GetRowNumber(candidate.Handle)
                    if matchedCandidate == nil || row > matchedRow {
                        matchedCandidate = candidate
                        matchedRow = row
                    }
                }
            }
            if matchedCandidate != nil {
                return matchedCandidate
            }
            baseType = MetadataTypeSubstitution.GetSubstitutedBaseType(set, baseType, context)
        }
        return nil
    }

    private func FindImplicitInterfaceMatch(
        set ReferenceImageSet,
        hierarchy List[TypeSymbol],
        startLevel int32,
        ifaceMethod MetadataMethodSymbol,
        ifaceSig MetadataMethodSignature,
        context CompilationImportContext?
    ) MetadataMethodSymbol? {
        let ifaceArity = ifaceMethod.GenericParameters.Parameters.Length
        for var level = startLevel; level >= 0; level-- {
            let currentType = hierarchy[level]
            if !TryUnwrapDefinitionAndArgs(set, currentType, out var currentDef, out var currentArgs, context) ||
                currentDef == nil {
                continue
            }
            var matched MetadataMethodSymbol? = nil
            var matchedRow int32 = -1
            for candidate in currentDef.Methods {
                let flags = candidate.Flags
                if (flags & MethodAttributes.Static) != 0 ||
                    (flags & MethodAttributes.Virtual) == 0 ||
                    (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    !string.Equals(candidate.Name, ifaceMethod.Name, StringComparison.Ordinal) {
                    continue
                }
                if candidate.GenericParameters.Parameters.Length != ifaceArity {
                    continue
                }
                let candidateSig = if currentArgs.IsEmpty {
                    candidate.Signature
                } else {
                    MetadataTypeSubstitution.SubstituteMethodSignature(set, candidate, currentArgs, context: context)
                }
                if !CallingConventionMatches(ifaceSig.Header, candidateSig.Header) ||
                    !SignaturesMatchExact(set, ifaceSig, candidateSig, context) {
                    continue
                }
                let row = MetadataTokens.GetRowNumber(candidate.Handle)
                if matched == nil || row > matchedRow {
                    matched = candidate
                    matchedRow = row
                }
            }
            if matched != nil {
                return matched
            }
        }
        return nil
    }

    private func TryResolveDefaultInterfaceImplementation(
        set ReferenceImageSet,
        allInterfaces ImmutableArray[TypeSymbol],
        targetInterface TypeSymbol,
        ifaceMethod MetadataMethodSymbol,
        context CompilationImportContext?
    ) MetadataMethodSymbol? {
        // Collect all sub-interface MethodImpl overrides (both concrete and re-abstracting) regardless of BFS order.
        let candidates = List[(Owner TypeSymbol, Body MetadataMethodSymbol, IsAbstract bool)]()
        for iface in allInterfaces {
            if MetadataAssignability.AreStructurallyEqual(set, iface, targetInterface, context) {
                continue
            }
            for row in GetMethodImplRows(set, iface, context) {
                if object.ReferenceEquals(row.Declaration, ifaceMethod) && MetadataAssignability.AreStructurallyEqual(
                    set,
                    row.DeclarationOwner,
                    targetInterface,
                    context
                ) {
                    candidates.Add((iface, row.Body, (row.Body.Flags & MethodAttributes.Abstract) != 0))
                }
            }
        }
        if candidates.Count == 0 {
            return if (ifaceMethod.Flags & MethodAttributes.Abstract) == 0 {
                ifaceMethod
            } else {
                nil
            }
        }
        // Keep only maximal (most-specific) overrides by interface ancestry: A dominates B when A extends B.
        let mostSpecific = List[(Owner TypeSymbol, Body MetadataMethodSymbol, IsAbstract bool)]()
        for var i = 0; i < candidates.Count; i++ {
            let current = candidates[i]
            var dominated = false
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                let other = candidates[j]
                if !MetadataAssignability.AreStructurallyEqual(set, other.Owner, current.Owner, context) &&
                    InterfaceExtends(set, other.Owner, current.Owner, context) {
                    dominated = true
                    break
                }
            }
            if !dominated {
                mostSpecific.Add(current)
            }
        }
        // Only a unique maximal non-abstract candidate resolves; re-abstracted or incomparable diamond overrides remain unresolved.
        if mostSpecific.Count != 1 || mostSpecific[0].IsAbstract {
            return nil
        }
        return mostSpecific[0].Body
    }

    private func InterfaceExtends(
        set ReferenceImageSet,
        derivedInterface TypeSymbol,
        ancestorInterface TypeSymbol,
        context CompilationImportContext?
    ) bool {
        for inherited in MetadataAssignability.GetAllInterfaces(set, derivedInterface, context) {
            if MetadataAssignability.AreStructurallyEqual(set, inherited, ancestorInterface, context) {
                return true
            }
        }
        return false
    }

    private func UpdateSlotAndPropagate(
        slots List[
            (PrimarySlot MetadataMethodSymbol, Current MetadataMethodInType, DelegatedBodySlot MetadataMethodSymbol?)
        ],
        slotIndex int32,
        newBody MetadataMethodInType,
        newDelegatedBody MetadataMethodSymbol?
    ) {
        let rootPrimary = slots[slotIndex].PrimarySlot
        slots[slotIndex] = (rootPrimary, newBody, newDelegatedBody)
        let queue = Queue[MetadataMethodSymbol]()
        let seen = HashSet[MetadataMethodSymbol](ReferenceEqualityComparer.Instance){rootPrimary}
        queue.Enqueue(rootPrimary)
        while queue.Count > 0 {
            let updatedPrimary = queue.Dequeue()
            for var i = 0; i < slots.Count; i++ {
                if slots[i].DelegatedBodySlot is not{} linkedFrom || !object.ReferenceEquals(
                    linkedFrom,
                    updatedPrimary
                ) {
                    continue
                }
                slots[i] = (slots[i].PrimarySlot, newBody, linkedFrom)
                if seen.Add(slots[i].PrimarySlot) {
                    queue.Enqueue(slots[i].PrimarySlot)
                }
            }
        }
    }

    private func MethodInTypeSignaturesMatch(
        set ReferenceImageSet,
        left MetadataMethodInType,
        right MetadataMethodInType,
        context CompilationImportContext?
    ) bool {
        if !string.Equals(left.Method.Name, right.Method.Name, StringComparison.Ordinal) ||
            left.Method.GenericParameters.Parameters.Length != right.Method.GenericParameters.Parameters.Length {
            return false
        }
        let leftSig = left.GetSubstitutedSignature(set, context: context)
        let rightSig = right.GetSubstitutedSignature(set, context: context)
        return CallingConventionMatches(leftSig.Header, rightSig.Header) &&
            SignaturesMatchExact(set, leftSig, rightSig, context)
    }

    private func SignaturesMatchExact(
        set ReferenceImageSet,
        left MetadataMethodSignature,
        right MetadataMethodSignature,
        context CompilationImportContext?
    ) bool {
        if !CallingConventionMatches(left.Header, right.Header) || left.Parameters.Length != right.Parameters.Length {
            return false
        }
        if !SameSlotSignatureType(set, left.ReturnType, right.ReturnType, context) {
            return false
        }
        for var i = 0; i < left.Parameters.Length; i++ {
            if !SameSlotSignatureType(set, left.Parameters[i].Type, right.Parameters[i].Type, context) {
                return false
            }
        }
        return true
    }

    private func CallingConventionMatches(left SignatureHeader, right SignatureHeader) bool {
        if left.IsInstance != right.IsInstance || left.HasExplicitThis != right.HasExplicitThis {
            return false
        }
        let leftVarArgs = left.CallingConvention == SignatureCallingConvention.VarArgs
        let rightVarArgs = right.CallingConvention == SignatureCallingConvention.VarArgs
        return leftVarArgs == rightVarArgs
    }

    /// Compares two signature position types preserving custom modifiers, nominal definition identity,
    /// and method-generic parameter ordinal equivalence (ADR-0209 Q11, `#5174`).
    internal func SameSlotSignatureType(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext? = nil
    ) bool {
        if !SameCustomModifiers(set, left, right, context) {
            return false
        }
        let a = MetadataModifiers.Strip(left)
        let b = MetadataModifiers.Strip(right)
        if object.ReferenceEquals(a, b) {
            return !(a is MissingTypeSymbol)
        }
        if a is MissingTypeSymbol || b is MissingTypeSymbol {
            return false
        }
        if a is ByRefTypeSymbol refA || b is ByRefTypeSymbol refB {
            return a is ByRefTypeSymbol ra &&
                b is ByRefTypeSymbol rb &&
                SameSlotSignatureType(set, ra.PointeeType, rb.PointeeType, context)
        }
        if a is PointerTypeSymbol ptrA || b is PointerTypeSymbol ptrB {
            return a is PointerTypeSymbol pa &&
                b is PointerTypeSymbol pb &&
                SameSlotSignatureType(set, pa.PointeeType, pb.PointeeType, context)
        }
        if a is MetadataArrayTypeSymbol arrA || b is MetadataArrayTypeSymbol arrB {
            return a is MetadataArrayTypeSymbol aa &&
                b is MetadataArrayTypeSymbol ab &&
                aa.IsVector == ab.IsVector &&
                SameSlotSignatureType(set, aa.ElementType, ab.ElementType, context)
        }
        if a is RectangularArrayTypeSymbol rectA || b is RectangularArrayTypeSymbol rectB {
            return a is RectangularArrayTypeSymbol ra &&
                b is RectangularArrayTypeSymbol rb &&
                ra.Rank == rb.Rank &&
                SameSlotSignatureType(set, ra.ElementType, rb.ElementType, context)
        }
        if a is MetadataFunctionPointerTypeSymbol fpA || b is MetadataFunctionPointerTypeSymbol fpB {
            if a is not MetadataFunctionPointerTypeSymbol fa || b is not MetadataFunctionPointerTypeSymbol fb {
                return false
            }
            if fa.Header.RawValue != fb.Header.RawValue ||
                fa.RequiredParameterCount != fb.RequiredParameterCount ||
                fa.ParameterTypes.Length != fb.ParameterTypes.Length {
                return false
            }
            let convA = fa.UnmanagedConventions
            let convB = fb.UnmanagedConventions
            if convA.Length != convB.Length {
                return false
            }
            for var i = 0; i < convA.Length; i++ {
                if !SameSlotSignatureType(set, convA[i], convB[i], context) {
                    return false
                }
            }
            if !SameSlotSignatureType(set, fa.ReturnType, fb.ReturnType, context) {
                return false
            }
            for var i = 0; i < fa.ParameterTypes.Length; i++ {
                if !SameSlotSignatureType(set, fa.ParameterTypes[i], fb.ParameterTypes[i], context) {
                    return false
                }
            }
            return true
        }
        if a is TypeParameterSymbol tpA || b is TypeParameterSymbol tpB {
            if a is not TypeParameterSymbol pa || b is not TypeParameterSymbol pb {
                return false
            }
            if pa.IsMethodTypeParameter != pb.IsMethodTypeParameter {
                return false
            }
            if pa.IsMethodTypeParameter {
                return pa.Ordinal == pb.Ordinal
            }
            return object.ReferenceEquals(pa, pb)
        }
        let aIsNull = MetadataAssignability.TryGetValueNullableUnderlying(set, a, out var innerA)
        let bIsNull = MetadataAssignability.TryGetValueNullableUnderlying(set, b, out var innerB)
        if aIsNull || bIsNull {
            return aIsNull && bIsNull && SameSlotSignatureType(set, innerA!!, innerB!!, context)
        }
        if a is ConstructedMetadataTypeSymbol conA || b is ConstructedMetadataTypeSymbol conB {
            if a is not ConstructedMetadataTypeSymbol ca || b is not ConstructedMetadataTypeSymbol cb {
                return false
            }
            if !SameSlotSignatureType(set, ca.Definition, cb.Definition, context) ||
                ca.TypeArguments.Length != cb.TypeArguments.Length {
                return false
            }
            for var i = 0; i < ca.TypeArguments.Length; i++ {
                if !SameSlotSignatureType(set, ca.TypeArguments[i], cb.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        return MetadataAssignability.AreStructurallyEqual(set, a, b, context)
    }

    private func SameCustomModifiers(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext?
    ) bool {
        let leftMods = MetadataModifiers.Of(left)
        let rightMods = MetadataModifiers.Of(right)
        if leftMods.IsEmpty && rightMods.IsEmpty {
            return true
        }
        let leftReq = List[TypeSymbol]()
        let leftOpt = List[TypeSymbol]()
        for m in leftMods {
            if m.IsRequired {
                leftReq.Add(m.Type)
            } else {
                leftOpt.Add(m.Type)
            }
        }
        let rightReq = List[TypeSymbol]()
        let rightOpt = List[TypeSymbol]()
        for m in rightMods {
            if m.IsRequired {
                rightReq.Add(m.Type)
            } else {
                rightOpt.Add(m.Type)
            }
        }
        if leftReq.Count != rightReq.Count || leftOpt.Count != rightOpt.Count {
            return false
        }
        for var i = 0; i < leftReq.Count; i++ {
            if !SameSlotSignatureType(set, leftReq[i], rightReq[i], context) {
                return false
            }
        }
        for var i = 0; i < leftOpt.Count; i++ {
            if !SameSlotSignatureType(set, leftOpt[i], rightOpt[i], context) {
                return false
            }
        }
        return true
    }

    private func VerifyGenericOverrideConstraints(
        set ReferenceImageSet,
        baseType TypeSymbol,
        baseMethod MetadataMethodSymbol,
        derivedType TypeSymbol,
        derivedMethod MetadataMethodSymbol,
        canonicalArgs ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) MetadataOverrideVerificationResult {
        let baseParams = baseMethod.GenericParameters
        let derivedParams = derivedMethod.GenericParameters
        let baseArgs = MetadataMethodInType(baseType, baseMethod).DeclaringTypeArguments
        let derivedArgs = MetadataMethodInType(derivedType, derivedMethod).DeclaringTypeArguments
        let baseMap = MetadataTypeMap.ForMethod(baseMethod, baseArgs, canonicalArgs)
        let derivedMap = MetadataTypeMap.ForMethod(derivedMethod, derivedArgs, canonicalArgs)

        for var i = 0; i < baseParams.Parameters.Length; i++ {
            // Keep raw GenericParameterAttributes because SpecialConstraintMask (0x1C) excludes AllowByRefLike (0x20).
            let baseAttr = baseParams.Attributes[i]
            let derivedAttr = derivedParams.Attributes[i]
            // A derived generic override may not introduce stricter special constraints than its base slot.
            // A base reference-class bound (e.g. `where T : Stream`) already proves reference type, so derived `where T : class` is not stricter.
            let baseProvesReference = (baseAttr & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                (
                    i < canonicalArgs.Length && MetadataAssignability.IsReferenceTypeForVariance(
                        set,
                        canonicalArgs[i],
                        context
                    )
                )
            let baseGpHandle = FindMethodGenericParameterHandle(baseMethod, i)
            let derivedGpHandle = FindMethodGenericParameterHandle(derivedMethod, i)
            let baseProvesNotNull = MethodParameterProvesNotNull(
                set,
                baseMethod,
                baseGpHandle,
                i,
                baseAttr,
                baseParams.Constraints[i],
                context
            )
            let baseAllowsObliviousNonNullClass = MethodParameterAllowsObliviousNonNullClass(
                set,
                baseMethod,
                baseGpHandle,
                baseAttr,
                baseParams.Constraints[i],
                context
            )
            let derivedState = GetGenericParameterNullabilityState(set, derivedMethod, derivedGpHandle)
            let derivedHasNotNull = HasNotNullMethodConstraint(
                set,
                derivedMethod,
                derivedGpHandle,
                derivedAttr,
                derivedParams.Constraints[i]
            )
            let derivedHasClass = (derivedAttr & GenericParameterAttributes.ReferenceTypeConstraint) != 0
            let derivedRequiresNonNullClass = derivedHasClass && derivedState == ClrNullabilityState.NotAnnotated
            let baseSatisfiesNonNullClass = baseProvesNotNull || baseAllowsObliviousNonNullClass
            let addedClass = derivedHasClass &&
                (!baseProvesReference || (derivedRequiresNonNullClass && !baseSatisfiesNonNullClass))
            let addedNotNull = derivedHasNotNull && !baseProvesNotNull
            let addedStruct = (derivedAttr & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
                (baseAttr & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0
            let addedUnmanaged = HasUnmanagedMethodConstraint(derivedMethod, i) &&
                !HasUnmanagedMethodConstraint(baseMethod, i)
            let addedNew = (derivedAttr & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                (baseAttr & GenericParameterAttributes.DefaultConstructorConstraint) == 0 &&
                (baseAttr & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0
            let revokedByRefLike = (baseAttr & GenericParameterAttributes.AllowByRefLike) != 0 &&
                (derivedAttr & GenericParameterAttributes.AllowByRefLike) == 0
            if addedClass || addedNotNull || addedStruct || addedUnmanaged || addedNew || revokedByRefLike {
                return MetadataOverrideVerificationResult.Fail(
                    MetadataOverrideVerificationFailureKind.ConstraintMismatch,
                    "Generic parameter ${i} has incompatible special constraints."
                )
            }
            // Every non-ValueType type bound declared on the derived method must already be implied by the base bounds,
            // preserving constraint-row nullability annotations (matching DeclarationBinder.InterfaceVerification.gs).
            let baseBoundEntries = ReadSubstitutedConstraintBoundsWithFlags(
                set,
                baseMethod,
                baseGpHandle,
                baseParams.Constraints[i],
                baseMap,
                context
            )
            let derivedBoundEntries = ReadSubstitutedConstraintBoundsWithFlags(
                set,
                derivedMethod,
                derivedGpHandle,
                derivedParams.Constraints[i],
                derivedMap,
                context
            )
            for derivedBoundEntry in derivedBoundEntries {
                let subDerivedBound = derivedBoundEntry.Bound
                if MetadataTypeSubstitution.TryGetSpecialType(set, subDerivedBound) == SpecialType.ValueType {
                    continue
                }
                let derivedTopState = ClassifyFlagAt(set, derivedBoundEntry.Flags, 0)
                if MetadataTypeSubstitution.TryGetSpecialType(set, subDerivedBound) == SpecialType.Object {
                    if derivedTopState == ClrNullabilityState.NotAnnotated && !baseProvesNotNull {
                        return MetadataOverrideVerificationResult.Fail(
                            MetadataOverrideVerificationFailureKind.ConstraintMismatch,
                            "Generic parameter ${i} adds a non-null object bound not implied by the base slot."
                        )
                    }
                    continue
                }
                var implied = false
                for baseBoundEntry in baseBoundEntries {
                    if ConstraintBoundSatisfiesWithNullability(
                        set,
                        baseBoundEntry.Bound,
                        baseBoundEntry.Flags,
                        subDerivedBound,
                        derivedBoundEntry.Flags,
                        baseProvesNotNull,
                        baseMethod,
                        baseMap,
                        context
                    ) {
                        implied = true
                        break
                    }
                }
                if !implied {
                    return MetadataOverrideVerificationResult.Fail(
                        MetadataOverrideVerificationFailureKind.ConstraintMismatch,
                        "Generic parameter ${i} adds a type bound not implied by the base slot."
                    )
                }
            }
        }
        return MetadataOverrideVerificationResult.Success
    }

    /// Tells whether generic method parameter [`ordinal`](paramref) of [`method`](paramref) carries the `unmanaged`
    /// constraint (`modreq(System.Runtime.InteropServices.UnmanagedType)` on a constraint row or `[IsUnmanagedAttribute]`).
    private func HasUnmanagedMethodConstraint(method MetadataMethodSymbol, ordinal int32) bool {
        let paramSet = method.GenericParameters
        if ordinal < 0 || ordinal >= paramSet.Constraints.Length {
            return false
        }
        for constraint in paramSet.Constraints[ordinal] {
            for modifier in MetadataModifiers.Of(constraint) {
                if modifier.IsRequired && IsFullName(modifier.Type, "System.Runtime.InteropServices.UnmanagedType") {
                    return true
                }
            }
        }
        let reader = method.Owner.Module.Reader
        for gpHandle in reader.GetMethodDefinition(method.Handle).GetGenericParameters() {
            if reader.GetGenericParameter(gpHandle).Index == ordinal {
                return MetadataAttributes.HasAttribute(
                    reader,
                    gpHandle,
                    MetadataAttributes.CompilerServicesNamespace,
                    "IsUnmanagedAttribute"
                )
            }
        }
        return false
    }

    private func FindMethodGenericParameterHandle(method MetadataMethodSymbol, ordinal int32) GenericParameterHandle {
        let reader = method.Owner.Module.Reader
        for gpHandle in reader.GetMethodDefinition(method.Handle).GetGenericParameters() {
            if reader.GetGenericParameter(gpHandle).Index == ordinal {
                return gpHandle
            }
        }
        return default(GenericParameterHandle)
    }

    private func GetGenericParameterNullabilityState(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        gpHandle GenericParameterHandle
    ) ClrNullabilityState {
        if gpHandle.IsNil {
            return ClrNullabilityState.Oblivious
        }
        let module = method.Owner.Module
        let holders = MetadataNullability.ContextHolders(module, method.Handle, method.Owner.Handle)
        let flags = MetadataNullability.ReadFlags(module, gpHandle, holders)
        return MetadataNullability.ApplyPosition(set, TypeSymbol.Object, flags).State
    }

    /// Tells whether generic method parameter [`gpHandle`](paramref) carries the C# `notnull` constraint,
    /// mirroring `ClrNullability.HasNotNullConstraint` through the ADR-0193 `MetadataNullability` funnel.
    private func HasNotNullMethodConstraint(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        gpHandle GenericParameterHandle,
        attrs GenericParameterAttributes,
        rawConstraints ImmutableArray[TypeSymbol]
    ) bool {
        if gpHandle.IsNil {
            return false
        }
        if (
            attrs & (
                GenericParameterAttributes.ReferenceTypeConstraint |
                GenericParameterAttributes.NotNullableValueTypeConstraint
            )
        ) != 0 {
            return false
        }
        let module = method.Owner.Module
        let ownFlags = MetadataNullability.ReadFlags(module, gpHandle, Array.Empty[EntityHandle]())
        if !ownFlags.IsEmpty {
            return MetadataNullability.ApplyPosition(set, TypeSymbol.Object, ownFlags).State ==
            ClrNullabilityState.NotAnnotated
        }
        if !rawConstraints.IsEmpty {
            return false
        }
        let holders = MetadataNullability.ContextHolders(module, method.Handle, method.Owner.Handle)
        let contextFlags = MetadataNullability.ReadFlags(module, default(EntityHandle), holders)
        return !contextFlags.IsEmpty && MetadataNullability.ApplyPosition(set, TypeSymbol.Object, contextFlags).State ==
        ClrNullabilityState.NotAnnotated
    }

    /// Tells whether the base generic method parameter proves non-nullability (matching `ClrParameterProvesNotNull`).
    private func MethodParameterProvesNotNull(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        gpHandle GenericParameterHandle,
        ordinal int32,
        attrs GenericParameterAttributes,
        rawConstraints ImmutableArray[TypeSymbol],
        context CompilationImportContext?,
        visitedOrdinals HashSet[int32]? = nil
    ) bool {
        if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 ||
            HasUnmanagedMethodConstraint(method, ordinal) ||
            HasNotNullMethodConstraint(set, method, gpHandle, attrs, rawConstraints) {
            return true
        }
        if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
            GetGenericParameterNullabilityState(set, method, gpHandle) == ClrNullabilityState.NotAnnotated {
            return true
        }
        if gpHandle.IsNil || rawConstraints.IsEmpty {
            return false
        }
        let module = method.Owner.Module
        let holders = MetadataNullability.ContextHolders(module, method.Handle, method.Owner.Handle)
        var idx = 0
        for constraintHandle in module.Reader.GetGenericParameter(gpHandle).GetConstraints() {
            if idx < rawConstraints.Length {
                let bound = MetadataModifiers.Strip(rawConstraints[idx])
                if MetadataTypeSubstitution.TryGetSpecialType(set, bound) != SpecialType.ValueType {
                    let rowState = MetadataNullability
                        .ApplyPosition(
                            set,
                            TypeSymbol.Object,
                            MetadataNullability.ReadFlags(module, constraintHandle, holders)
                        )
                        .State
                    // For dependent type-parameter bounds (`where U : T`), skip explicitly nullable bounds (`where U : T?`),
                    // and otherwise follow the referenced parameter's own constraint evidence (cycle-guarded).
                    if bound is TypeParameterSymbol depTp {
                        if rowState == ClrNullabilityState.Annotated {
                            idx++
                            continue
                        }
                        if depTp.IsMethodTypeParameter {
                            let depOrdinal = depTp.Ordinal
                            let methodParams = method.GenericParameters
                            if depOrdinal >= 0 && depOrdinal < methodParams.Parameters.Length {
                                let seen = visitedOrdinals ?? HashSet[int32](){ordinal}
                                if seen.Add(depOrdinal) &&
                                    MethodParameterProvesNotNull(
                                        set,
                                        method,
                                        FindMethodGenericParameterHandle(method, depOrdinal),
                                        depOrdinal,
                                        methodParams.Attributes[depOrdinal],
                                        methodParams.Constraints[depOrdinal],
                                        context,
                                        seen
                                    ) {
                                    return true
                                }
                            }
                        } else if depTp.HasValueTypeConstraint || depTp.ProvesNotNullConstraint {
                            return true
                        }
                    } else if MetadataAssignability.IsNonNullableValueType(set, bound) {
                        return true
                    } else if rowState == ClrNullabilityState.NotAnnotated {
                        return true
                    }
                }
            }
            idx++
        }
        return false
    }

    private func ReadSubstitutedConstraintBoundsWithFlags(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        gpHandle GenericParameterHandle,
        rawConstraints ImmutableArray[TypeSymbol],
        typeMap MetadataTypeMap,
        context CompilationImportContext?
    ) List[(Bound TypeSymbol, Flags ImmutableArray[uint8])] {
        let entries = List[(Bound TypeSymbol, Flags ImmutableArray[uint8])](rawConstraints.Length)
        let module = method.Owner.Module
        let holders = MetadataNullability.ContextHolders(module, method.Handle, method.Owner.Handle)
        let handleList = List[GenericParameterConstraintHandle]()
        if !gpHandle.IsNil {
            for ch in module.Reader.GetGenericParameter(gpHandle).GetConstraints() {
                handleList.Add(ch)
            }
        }
        for var i = 0; i < rawConstraints.Length; i++ {
            let subBound = MetadataTypeSubstitution.Substitute(set, rawConstraints[i], typeMap, context)
            let flags = if i < handleList.Count {
                MetadataNullability.ReadFlags(module, handleList[i], holders)
            } else {
                ImmutableArray[uint8].Empty
            }
            entries.Add((subBound, flags))
        }
        return entries
    }

    private func ClassifyFlagAt(set ReferenceImageSet, flags ImmutableArray[uint8], index int32) ClrNullabilityState {
        if flags.IsDefaultOrEmpty {
            return ClrNullabilityState.Oblivious
        }
        let flagByte = if flags.Length == 1 {
            flags[0]
        } else if index >= 0 && index < flags.Length {
            flags[index]
        } else {
            uint8(0)
        }
        return MetadataNullability.ApplyPosition(set, TypeSymbol.Object, ImmutableArray.Create(flagByte)).State
    }

    private class AnnotatedConstraintNode {
        internal init(
            type TypeSymbol,
            state ClrNullabilityState,
            consumesSlot bool,
            children ImmutableArray[AnnotatedConstraintNode]
        ) {
            Type = type
            State = state
            ConsumesSlot = consumesSlot
            Children = children
        }

        internal prop Type TypeSymbol
        internal prop State ClrNullabilityState
        internal prop ConsumesSlot bool
        internal prop Children ImmutableArray[AnnotatedConstraintNode]
    }

    private func ConstraintBoundSatisfiesWithNullability(
        set ReferenceImageSet,
        baseBound TypeSymbol,
        baseFlags ImmutableArray[uint8],
        derivedBound TypeSymbol,
        derivedFlags ImmutableArray[uint8],
        baseProvesNotNull bool,
        baseMethod MetadataMethodSymbol,
        baseMap MetadataTypeMap,
        context CompilationImportContext?
    ) bool {
        if !MetadataAssignability.IsAssignableTo(set, baseBound, derivedBound, context, allowNullableLift: false) {
            return false
        }
        let baseTop = ClassifyFlagAt(set, baseFlags, 0)
        let derivedTop = ClassifyFlagAt(set, derivedFlags, 0)
        if derivedTop == ClrNullabilityState.NotAnnotated &&
            baseTop == ClrNullabilityState.Annotated &&
            !baseProvesNotNull {
            return false
        }
        var baseIdx = 0
        let baseTree = BuildAnnotatedConstraintTree(set, baseBound, baseFlags, ref baseIdx)
        var derivedIdx = 0
        let derivedTree = BuildAnnotatedConstraintTree(set, derivedBound, derivedFlags, ref derivedIdx)
        return AnnotatedConstraintSatisfies(
            set,
            baseTree,
            derivedTree,
            variance: GenericParameterAttributes.Covariant,
            isTopLevel: true,
            baseMethod: baseMethod,
            baseMap: baseMap,
            visitedBaseParams: nil,
            context: context
        )
    }

    /// Parses `(type, nullableFlags)` into a pre-order tree matching `NullableFlagsBuilder` verbatim:
    /// `Nullable<T>` is transparent (0 slots, recurses on `T`), closed generic structs and type parameters consume
    /// 1 slot before any arguments, reference types/arrays consume 1 slot, and non-generic value types consume 0 slots.
    private func BuildAnnotatedConstraintTree(
        set ReferenceImageSet,
        type TypeSymbol,
        flags ImmutableArray[uint8],
        ref index int32
    ) AnnotatedConstraintNode {
        let core = MetadataModifiers.Strip(type)
        // Nullable<V> is metadata-transparent: consumes 0 slots and recurses on V.
        if MetadataAssignability.TryGetValueNullableUnderlying(set, core, out var nullableInner) &&
            nullableInner != nil {
            let innerNode = BuildAnnotatedConstraintTree(set, nullableInner, flags, ref index)
            return AnnotatedConstraintNode(core, ClrNullabilityState.Oblivious, false, ImmutableArray.Create(innerNode))
        }
        let consumes = ConsumesNullablePosition(set, core)
        let state = if consumes {
            let s = ClassifyFlagAt(set, flags, index)
            index++
            s
        } else {
            ClrNullabilityState.Oblivious
        }
        if core is ConstructedMetadataTypeSymbol constructed {
            let children = ImmutableArray.CreateBuilder[AnnotatedConstraintNode](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                children.Add(BuildAnnotatedConstraintTree(set, arg, flags, ref index))
            }
            return AnnotatedConstraintNode(core, state, consumes, children.MoveToImmutable())
        }
        if TryGetVectorElementType(core, out var vecElem) && vecElem != nil {
            let elemNode = BuildAnnotatedConstraintTree(set, vecElem, flags, ref index)
            return AnnotatedConstraintNode(core, state, consumes, ImmutableArray.Create(elemNode))
        }
        if core is MetadataArrayTypeSymbol arr {
            let elemNode = BuildAnnotatedConstraintTree(set, arr.ElementType, flags, ref index)
            return AnnotatedConstraintNode(core, state, consumes, ImmutableArray.Create(elemNode))
        }
        if core is RectangularArrayTypeSymbol rect {
            let elemNode = BuildAnnotatedConstraintTree(set, rect.ElementType, flags, ref index)
            return AnnotatedConstraintNode(core, state, consumes, ImmutableArray.Create(elemNode))
        }
        return AnnotatedConstraintNode(core, state, consumes, ImmutableArray[AnnotatedConstraintNode].Empty)
    }

    private func AnnotatedConstraintSatisfies(
        set ReferenceImageSet,
        baseNode AnnotatedConstraintNode,
        derivedNode AnnotatedConstraintNode,
        variance GenericParameterAttributes,
        isTopLevel bool,
        baseMethod MetadataMethodSymbol,
        baseMap MetadataTypeMap,
        visitedBaseParams HashSet[int32]?,
        context CompilationImportContext?
    ) bool {
        // Normalize contravariant positions by swapping operands into covariant direction before projecting ancestors.
        if variance == GenericParameterAttributes.Contravariant {
            return AnnotatedConstraintSatisfies(
                set,
                derivedNode,
                baseNode,
                variance: GenericParameterAttributes.Covariant,
                isTopLevel: isTopLevel,
                baseMethod: baseMethod,
                baseMap: baseMap,
                visitedBaseParams: visitedBaseParams,
                context: context
            )
        }
        if !isTopLevel && baseNode.ConsumesSlot && derivedNode.ConsumesSlot && !MetadataAssignability.IsValueType(
            set,
            baseNode.Type
        ) &&
            !MetadataAssignability.IsValueType(set, derivedNode.Type) &&
            baseNode.State != ClrNullabilityState.Oblivious &&
            derivedNode.State != ClrNullabilityState.Oblivious {
            if variance == GenericParameterAttributes.None {
                if baseNode.State != derivedNode.State {
                    return false
                }
            } else if variance == GenericParameterAttributes.Covariant {
                if baseNode.State == ClrNullabilityState.Annotated &&
                    derivedNode.State == ClrNullabilityState.NotAnnotated {
                    return false
                }
            }
        }
        let a = baseNode.Type
        let b = derivedNode.Type
        // For a dependent type-parameter bound (`where T : IBox<string?> where U : T`), traverse the referenced
        // parameter's preserved annotated bounds (cycle-guarded) instead of falling through to true.
        if a is TypeParameterSymbol depTp && depTp.IsMethodTypeParameter && !MetadataAssignability.AreStructurallyEqual(
            set,
            a,
            b,
            context
        ) {
            let depOrdinal = depTp.Ordinal
            let baseParams = baseMethod.GenericParameters
            if depOrdinal >= 0 && depOrdinal < baseParams.Parameters.Length {
                let seen = if visitedBaseParams != nil {
                    HashSet[int32](visitedBaseParams)
                } else {
                    HashSet[int32]()
                }
                if !seen.Add(depOrdinal) {
                    return false
                }
                let depEntries = ReadSubstitutedConstraintBoundsWithFlags(
                    set,
                    baseMethod,
                    FindMethodGenericParameterHandle(baseMethod, depOrdinal),
                    baseParams.Constraints[depOrdinal],
                    baseMap,
                    context
                )
                for depEntry in depEntries {
                    if !MetadataAssignability.IsAssignableTo(
                        set,
                        depEntry.Bound,
                        b,
                        context,
                        allowNullableLift: false
                    ) {
                        continue
                    }
                    var depIdx = 0
                    let depTree = BuildAnnotatedConstraintTree(set, depEntry.Bound, depEntry.Flags, ref depIdx)
                    if AnnotatedConstraintSatisfies(
                        set,
                        depTree,
                        derivedNode,
                        variance,
                        isTopLevel,
                        baseMethod,
                        baseMap,
                        seen,
                        context
                    ) {
                        return true
                    }
                }
                return false
            }
        }
        if a is ConstructedMetadataTypeSymbol ca && b is ConstructedMetadataTypeSymbol cb {
            if ca.TypeArguments.Length == cb.TypeArguments.Length && MetadataAssignability.AreStructurallyEqual(
                set,
                ca.Definition,
                cb.Definition,
                context
            ) {
                return CompareConstructedAnnotatedArguments(
                    set,
                    ca.Definition,
                    baseNode.Children,
                    derivedNode.Children,
                    variance,
                    baseMethod,
                    baseMap,
                    visitedBaseParams,
                    context
                )
            }
            // Project baseNode onto cb.Definition through annotated base-class and interface relationships
            // (matching DeclarationBinder.InterfaceVerification.gs:4730-4777).
            return ProjectAnnotatedNodeAndCompare(
                set,
                baseNode,
                cb.Definition,
                derivedNode.Children,
                variance,
                baseMethod,
                baseMap,
                visitedBaseParams,
                context
            )
        }
        if b is ConstructedMetadataTypeSymbol targetCon &&
            (a is MetadataTypeSymbol || TryGetVectorElementType(a, out _)) {
            return ProjectAnnotatedNodeAndCompare(
                set,
                baseNode,
                targetCon.Definition,
                derivedNode.Children,
                variance,
                baseMethod,
                baseMap,
                visitedBaseParams,
                context
            )
        }
        if baseNode.Children.Length == 1 &&
            derivedNode.Children.Length == 1 &&
            (
                (TryGetVectorElementType(a, out _) && TryGetVectorElementType(b, out _)) ||
                    (
                        a is RectangularArrayTypeSymbol rra &&
                            b is RectangularArrayTypeSymbol rrb &&
                            rra.Rank == rrb.Rank
                    ) ||
                    (
                        MetadataAssignability.TryGetValueNullableUnderlying(set, a, out _) &&
                            MetadataAssignability.TryGetValueNullableUnderlying(set, b, out _)
                    )
            ) {
            return AnnotatedConstraintSatisfies(
                set,
                baseNode.Children[0],
                derivedNode.Children[0],
                CombineVariance(variance, GenericParameterAttributes.Covariant),
                isTopLevel: false,
                baseMethod: baseMethod,
                baseMap: baseMap,
                visitedBaseParams: visitedBaseParams,
                context: context
            )
        }
        return true
    }

    private func CompareConstructedAnnotatedArguments(
        set ReferenceImageSet,
        definition MetadataTypeSymbol,
        baseArgs ImmutableArray[AnnotatedConstraintNode],
        derivedArgs ImmutableArray[AnnotatedConstraintNode],
        variance GenericParameterAttributes,
        baseMethod MetadataMethodSymbol,
        baseMap MetadataTypeMap,
        visitedBaseParams HashSet[int32]?,
        context CompilationImportContext?
    ) bool {
        if baseArgs.Length != derivedArgs.Length {
            return false
        }
        let gpList = definition.GenericParameters
        for var k = 0; k < baseArgs.Length; k++ {
            let posVariance = if k < gpList.Length {
                gpList[k].Variance
            } else {
                GenericParameterAttributes.None
            }
            let effectiveVariance = CombineVariance(variance, posVariance)
            if !AnnotatedConstraintSatisfies(
                set,
                baseArgs[k],
                derivedArgs[k],
                effectiveVariance,
                isTopLevel: false,
                baseMethod: baseMethod,
                baseMap: baseMap,
                visitedBaseParams: visitedBaseParams,
                context: context
            ) {
                return false
            }
        }
        return true
    }

    private func ProjectAnnotatedNodeAndCompare(
        set ReferenceImageSet,
        startNode AnnotatedConstraintNode,
        targetDefinition MetadataTypeSymbol,
        targetArgs ImmutableArray[AnnotatedConstraintNode],
        variance GenericParameterAttributes,
        baseMethod MetadataMethodSymbol,
        baseMap MetadataTypeMap,
        visitedBaseParams HashSet[int32]?,
        context CompilationImportContext?
    ) bool {
        let queue = Queue[AnnotatedConstraintNode]()
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        queue.Enqueue(startNode)
        visited.Add(startNode.Type)
        while queue.Count > 0 {
            let current = queue.Dequeue()
            for rel in GetDirectAnnotatedRelationships(set, current, context) {
                if rel.Type is ConstructedMetadataTypeSymbol relCon && MetadataAssignability.AreStructurallyEqual(
                    set,
                    relCon.Definition,
                    targetDefinition,
                    context
                ) {
                    if CompareConstructedAnnotatedArguments(
                        set,
                        targetDefinition,
                        rel.Children,
                        targetArgs,
                        variance,
                        baseMethod,
                        baseMap,
                        visitedBaseParams,
                        context
                    ) {
                        return true
                    }
                }
                if visited.Add(rel.Type) {
                    queue.Enqueue(rel)
                }
            }
        }
        return false
    }

    private func GetDirectAnnotatedRelationships(
        set ReferenceImageSet,
        node AnnotatedConstraintNode,
        context CompilationImportContext?
    ) List[AnnotatedConstraintNode] {
        let rels = List[AnnotatedConstraintNode]()
        if !TryUnwrapDefinitionAndArgs(set, node.Type, out var defSym, out var typeArgs, context) || defSym == nil {
            return rels
        }
        let module = defSym.Module
        let reader = module.Reader
        let typeDef = reader.GetTypeDefinition(defSym.Handle)
        let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), defSym.Handle)
        let typeMap = MetadataTypeMap.ForType(defSym, typeArgs)

        // Direct base type (if non-Object): base-class [Nullable] annotations live on the declaring TypeDef.
        if defSym.BaseType is {} rawBase &&
            !(rawBase is MissingTypeSymbol) &&
            MetadataTypeSubstitution.TryGetSpecialType(set, rawBase) != SpecialType.Object {
            let baseFlags = MetadataNullability.ReadFlags(module, defSym.Handle, holders)
            var idx = 0
            let rawTree = BuildAnnotatedConstraintTree(set, rawBase, baseFlags, ref idx)
            rels.Add(SubstituteAnnotatedConstraintTree(set, rawTree, defSym, node.Children, typeMap, context))
        }

        // Direct InterfaceImpl rows with each row's own [Nullable] / [NullableContext] flags.
        let ifaceImplHandles = typeDef.GetInterfaceImplementations()
        let decodedIfaces = defSym.Interfaces
        var rowIdx = 0
        for implHandle in ifaceImplHandles {
            if rowIdx < decodedIfaces.Length {
                let rawIface = decodedIfaces[rowIdx]
                if !(rawIface is MissingTypeSymbol) {
                    let rowFlags = MetadataNullability.ReadFlags(module, implHandle, holders)
                    var idx = 0
                    let rawTree = BuildAnnotatedConstraintTree(set, rawIface, rowFlags, ref idx)
                    rels.Add(SubstituteAnnotatedConstraintTree(set, rawTree, defSym, node.Children, typeMap, context))
                }
            }
            rowIdx++
        }
        return rels
    }

    private func SubstituteAnnotatedConstraintTree(
        set ReferenceImageSet,
        tree AnnotatedConstraintNode,
        ownerDef MetadataTypeSymbol,
        ownerArgTrees ImmutableArray[AnnotatedConstraintNode],
        typeMap MetadataTypeMap,
        context CompilationImportContext?
    ) AnnotatedConstraintNode {
        if tree.Type is TypeParameterSymbol tp &&
            !tp.IsMethodTypeParameter &&
            tp.Ordinal >= 0 &&
            tp.Ordinal < ownerArgTrees.Length &&
            tp.Ordinal < ownerDef.TypeParameters.Length &&
            object.ReferenceEquals(ownerDef.TypeParameters[tp.Ordinal], tp) {
            let replacement = ownerArgTrees[tp.Ordinal]
            // If the open relationship slot explicitly annotated `T?` (Annotated), preserve Annotated on reference arguments.
            if tree.State == ClrNullabilityState.Annotated &&
                replacement.ConsumesSlot &&
                !MetadataAssignability.IsValueType(set, replacement.Type) {
                return AnnotatedConstraintNode(
                    replacement.Type,
                    ClrNullabilityState.Annotated,
                    replacement.ConsumesSlot,
                    replacement.Children
                )
            }
            return replacement
        }
        let subType = if typeMap.IsEmpty {
            tree.Type
        } else {
            MetadataTypeSubstitution.Substitute(set, tree.Type, typeMap, context)
        }
        if tree.Children.IsEmpty {
            return AnnotatedConstraintNode(subType, tree.State, tree.ConsumesSlot, tree.Children)
        }
        let subChildren = ImmutableArray.CreateBuilder[AnnotatedConstraintNode](tree.Children.Length)
        for child in tree.Children {
            subChildren.Add(SubstituteAnnotatedConstraintTree(set, child, ownerDef, ownerArgTrees, typeMap, context))
        }
        return AnnotatedConstraintNode(subType, tree.State, tree.ConsumesSlot, subChildren.MoveToImmutable())
    }

    /// Matches `NullableFlagsBuilder.gs:23-28`: reference types, arrays, type parameters (including struct-constrained),
    /// and closed generic value types (other than metadata-transparent `Nullable<T>`) each consume one flag byte.
    private func ConsumesNullablePosition(set ReferenceImageSet, type TypeSymbol) bool {
        let core = MetadataModifiers.Strip(type)
        if MetadataAssignability.TryGetValueNullableUnderlying(set, core, out _) {
            return false
        }
        if core is TypeParameterSymbol {
            return true
        }
        if core is ConstructedMetadataTypeSymbol {
            return true
        }
        if core is PointerTypeSymbol || core is ByRefTypeSymbol {
            return false
        }
        if MetadataTypeSubstitution.TryGetSpecialType(set, core) == SpecialType.Void {
            return false
        }
        return !MetadataAssignability.IsValueType(set, core)
    }

    private func CombineVariance(
        outer GenericParameterAttributes,
        inner GenericParameterAttributes
    ) GenericParameterAttributes {
        if outer == GenericParameterAttributes.None || inner == GenericParameterAttributes.None {
            return GenericParameterAttributes.None
        }
        return if outer == inner {
            GenericParameterAttributes.Covariant
        } else {
            GenericParameterAttributes.Contravariant
        }
    }

    /// Tells whether an oblivious base constraint allows an overriding non-null `where T : class`
    /// (matching `ClrParameterAllowsObliviousNonNullClass`).
    private func MethodParameterAllowsObliviousNonNullClass(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        gpHandle GenericParameterHandle,
        attrs GenericParameterAttributes,
        rawConstraints ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
            GetGenericParameterNullabilityState(set, method, gpHandle) == ClrNullabilityState.Oblivious {
            return true
        }
        if gpHandle.IsNil || rawConstraints.IsEmpty {
            return false
        }
        let module = method.Owner.Module
        let holders = MetadataNullability.ContextHolders(module, method.Handle, method.Owner.Handle)
        var idx = 0
        for constraintHandle in module.Reader.GetGenericParameter(gpHandle).GetConstraints() {
            if idx < rawConstraints.Length {
                let bound = MetadataModifiers.Strip(rawConstraints[idx])
                if MetadataTypeSubstitution.TryGetSpecialType(set, bound) != SpecialType.ValueType &&
                    MetadataTypeSubstitution.TryGetSpecialType(set, bound) != SpecialType.Object &&
                    !MetadataAssignability.IsInterfaceType(bound) && MetadataAssignability.IsReferenceTypeForVariance(
                    set,
                    bound,
                    context
                ) {
                    let state = MetadataNullability
                        .ApplyPosition(
                            set,
                            TypeSymbol.Object,
                            MetadataNullability.ReadFlags(module, constraintHandle, holders)
                        )
                        .State
                    if state == ClrNullabilityState.Oblivious {
                        return true
                    }
                }
            }
            idx++
        }
        return false
    }

    private func IsRuntimeProvidedSzArrayInterface(
        set ReferenceImageSet,
        targetType TypeSymbol,
        interfaceType TypeSymbol,
        context CompilationImportContext?
    ) bool {
        let normTarget = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, targetType, context)
        )
        let isSzArray = (normTarget is MetadataArrayTypeSymbol arr && arr.IsVector) || normTarget is SliceTypeSymbol
        if !isSzArray {
            return false
        }
        let normIface = MetadataAssignability.UnwrapStructural(
            set,
            MetadataTypeSubstitution.NormalizeSourceLinkedType(set, interfaceType, context)
        )
        if normIface is not ConstructedMetadataTypeSymbol constructed || constructed.TypeArguments.Length != 1 {
            return false
        }
        let name = constructed.Definition.FullName
        let isKnownSzArrayIface = string.Equals(name, "System.Collections.Generic.IList`1", StringComparison.Ordinal) ||
            string.Equals(name, "System.Collections.Generic.ICollection`1", StringComparison.Ordinal) || string.Equals(
            name,
            "System.Collections.Generic.IEnumerable`1",
            StringComparison.Ordinal
        ) ||
            string.Equals(name, "System.Collections.Generic.IReadOnlyList`1", StringComparison.Ordinal) ||
            string.Equals(name, "System.Collections.Generic.IReadOnlyCollection`1", StringComparison.Ordinal)
        if !isKnownSzArrayIface {
            return false
        }
        for candidate in MetadataAssignability.GetAllInterfaces(set, normTarget, context) {
            if MetadataAssignability.AreStructurallyEqual(set, candidate, normIface, context) {
                return true
            }
        }
        return false
    }

    /// Compares custom modifiers across corresponding nested structural positions on covariant returns
    /// (such as array elements, pointer targets, and same-definition constructed generic arguments).
    private func SameCovariantReturnModifiers(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext?
    ) bool {
        if !SameCustomModifiers(set, left, right, context) {
            return false
        }
        let a = MetadataModifiers.Strip(left)
        let b = MetadataModifiers.Strip(right)
        if TryGetVectorElementType(a, out var aVecElem) &&
            TryGetVectorElementType(b, out var bVecElem) &&
            aVecElem != nil &&
            bVecElem != nil {
            return SameCovariantReturnModifiers(set, aVecElem, bVecElem, context)
        }
        if a is MetadataArrayTypeSymbol aa && b is MetadataArrayTypeSymbol ab && aa.IsVector == ab.IsVector {
            return SameCovariantReturnModifiers(set, aa.ElementType, ab.ElementType, context)
        }
        if a is RectangularArrayTypeSymbol rra && b is RectangularArrayTypeSymbol rrb && rra.Rank == rrb.Rank {
            return SameCovariantReturnModifiers(set, rra.ElementType, rrb.ElementType, context)
        }
        if a is PointerTypeSymbol pa && b is PointerTypeSymbol pb {
            return SameCovariantReturnModifiers(set, pa.PointeeType, pb.PointeeType, context)
        }
        if a is ByRefTypeSymbol ra && b is ByRefTypeSymbol rb {
            return SameCovariantReturnModifiers(set, ra.PointeeType, rb.PointeeType, context)
        }
        if a is ConstructedMetadataTypeSymbol ca &&
            b is ConstructedMetadataTypeSymbol cb &&
            ca.TypeArguments.Length == cb.TypeArguments.Length &&
            MetadataAssignability.AreStructurallyEqual(set, ca.Definition, cb.Definition, context) {
            for var i = 0; i < ca.TypeArguments.Length; i++ {
                if !SameCovariantReturnModifiers(set, ca.TypeArguments[i], cb.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if a is MetadataFunctionPointerTypeSymbol fa &&
            b is MetadataFunctionPointerTypeSymbol fb &&
            fa.ParameterTypes.Length == fb.ParameterTypes.Length &&
            fa.UnmanagedConventions.Length == fb.UnmanagedConventions.Length {
            for var i = 0; i < fa.UnmanagedConventions.Length; i++ {
                if !SameCovariantReturnModifiers(set, fa.UnmanagedConventions[i], fb.UnmanagedConventions[i], context) {
                    return false
                }
            }
            if !SameCovariantReturnModifiers(set, fa.ReturnType, fb.ReturnType, context) {
                return false
            }
            for var i = 0; i < fa.ParameterTypes.Length; i++ {
                if !SameCovariantReturnModifiers(set, fa.ParameterTypes[i], fb.ParameterTypes[i], context) {
                    return false
                }
            }
            return true
        }
        return true
    }

    /// Compares custom modifiers recursively across all nested structural positions (pointers, by-refs, arrays,
    /// generic arguments, value-nullable, and function pointers).
    private func SameModifiersDeep(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext?
    ) bool {
        if !SameCustomModifiers(set, left, right, context) {
            return false
        }
        let a = MetadataModifiers.Strip(left)
        let b = MetadataModifiers.Strip(right)
        if a is ByRefTypeSymbol ra && b is ByRefTypeSymbol rb {
            return SameModifiersDeep(set, ra.PointeeType, rb.PointeeType, context)
        }
        if a is PointerTypeSymbol pa && b is PointerTypeSymbol pb {
            return SameModifiersDeep(set, pa.PointeeType, pb.PointeeType, context)
        }
        if TryGetVectorElementType(a, out var aVecElem) &&
            TryGetVectorElementType(b, out var bVecElem) &&
            aVecElem != nil &&
            bVecElem != nil {
            return SameModifiersDeep(set, aVecElem, bVecElem, context)
        }
        if a is MetadataArrayTypeSymbol aa && b is MetadataArrayTypeSymbol ab {
            return SameModifiersDeep(set, aa.ElementType, ab.ElementType, context)
        }
        if a is RectangularArrayTypeSymbol rra && b is RectangularArrayTypeSymbol rrb {
            return SameModifiersDeep(set, rra.ElementType, rrb.ElementType, context)
        }
        if a is ConstructedMetadataTypeSymbol ca &&
            b is ConstructedMetadataTypeSymbol cb &&
            ca.TypeArguments.Length == cb.TypeArguments.Length {
            for var i = 0; i < ca.TypeArguments.Length; i++ {
                if !SameModifiersDeep(set, ca.TypeArguments[i], cb.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if a is MetadataFunctionPointerTypeSymbol fa &&
            b is MetadataFunctionPointerTypeSymbol fb &&
            fa.ParameterTypes.Length == fb.ParameterTypes.Length &&
            fa.UnmanagedConventions.Length == fb.UnmanagedConventions.Length {
            for var i = 0; i < fa.UnmanagedConventions.Length; i++ {
                if !SameModifiersDeep(set, fa.UnmanagedConventions[i], fb.UnmanagedConventions[i], context) {
                    return false
                }
            }
            if !SameModifiersDeep(set, fa.ReturnType, fb.ReturnType, context) {
                return false
            }
            for var i = 0; i < fa.ParameterTypes.Length; i++ {
                if !SameModifiersDeep(set, fa.ParameterTypes[i], fb.ParameterTypes[i], context) {
                    return false
                }
            }
            return true
        }
        if MetadataAssignability.TryGetValueNullableUnderlying(set, a, out var innerA) &&
            MetadataAssignability.TryGetValueNullableUnderlying(set, b, out var innerB) &&
            innerA != nil &&
            innerB != nil {
            return SameModifiersDeep(set, innerA, innerB, context)
        }
        return true
    }

    private func TryGetVectorElementType(type TypeSymbol, out elementType TypeSymbol?) bool {
        if type is MetadataArrayTypeSymbol arr && arr.IsVector {
            elementType = arr.ElementType
            return true
        }
        if type is SliceTypeSymbol slice {
            elementType = slice.ElementType
            return true
        }
        elementType = nil
        return false
    }

    private func BuildCanonicalMethodTypeParameters(
        set ReferenceImageSet,
        baseType TypeSymbol,
        baseMethod MetadataMethodSymbol,
        arity int32,
        context CompilationImportContext?
    ) ImmutableArray[TypeSymbol] {
        if arity <= 0 {
            return ImmutableArray[TypeSymbol].Empty
        }
        let baseParams = baseMethod.GenericParameters
        let hasBaseParams = baseParams.Parameters.Length == arity
        let created = ImmutableArray.CreateBuilder[TypeParameterSymbol](arity)
        for var i = 0; i < arity; i++ {
            let attrs = if hasBaseParams && i < baseParams.Attributes.Length {
                baseParams.Attributes[i]
            } else {
                GenericParameterAttributes.None
            }
            let tp = MetadataTypeParameters.Create("!!${i}", i, attrs)
            tp.IsMethodTypeParameter = true
            // Keep OwnerImageSet nil so ephemeral canonical parameters never intern into ReferenceImageSet.
            created.Add(tp)
        }
        let tpArray = created.MoveToImmutable()
        let result = MetadataTypeParameters.CastUp(tpArray)
        if hasBaseParams {
            let baseDeclArgs = MetadataMethodInType(baseType, baseMethod).DeclaringTypeArguments
            let subMap = MetadataTypeMap.ForMethod(baseMethod, baseDeclArgs, result)
            for var i = 0; i < arity; i++ {
                let rawBounds = baseParams.Constraints[i]
                if rawBounds.IsEmpty {
                    continue
                }
                let subBounds = ImmutableArray.CreateBuilder[TypeSymbol](rawBounds.Length)
                for rawBound in rawBounds {
                    subBounds.Add(MetadataTypeSubstitution.Substitute(set, rawBound, subMap, context))
                }
                let resolvedBounds = subBounds.MoveToImmutable()
                tpArray[i].MetadataConstraintTypes = resolvedBounds
                MetadataTypeParameters.Apply(tpArray[i], resolvedBounds)
            }
        }
        return result
    }

    private func AccessibilityFromMethodFlags(flags MethodAttributes) Accessibility -> switch flags &
    MethodAttributes.MemberAccessMask {
        case MethodAttributes.Public: Accessibility.Public
        case MethodAttributes.Family: Accessibility.Protected
        case MethodAttributes.FamORAssem: Accessibility.Protected
        case MethodAttributes.Assembly: Accessibility.Internal
        default: Accessibility.Private
    }

    private func IsOverrideAccessibilityCompatible(
        baseFlags MethodAttributes,
        derivedAccessibility Accessibility,
        canAccessBaseInternals bool
    ) bool {
        switch baseFlags & MethodAttributes.MemberAccessMask {
            case MethodAttributes.Public {
                return derivedAccessibility == Accessibility.Public
            }
            case MethodAttributes.Family, MethodAttributes.FamORAssem {
                return derivedAccessibility == Accessibility.Protected
            }
            case MethodAttributes.Assembly {
                return derivedAccessibility == Accessibility.Internal && canAccessBaseInternals
            }
            default {
                // FamANDAssem requires private-protected visibility which G# cannot emit on source overrides.
                return false
            }
        }
    }

    private func ExtractParameterRefKinds(
        set ReferenceImageSet,
        parameters ImmutableArray[MetadataParameter]
    ) ImmutableArray[RefKind] {
        let builder = ImmutableArray.CreateBuilder[RefKind](parameters.Length)
        for p in parameters {
            builder.Add(ExtractParameterRefKind(set, p))
        }
        return builder.MoveToImmutable()
    }

    private func ExtractParameterRefKind(set ReferenceImageSet, parameter MetadataParameter) RefKind {
        let stripped = MetadataModifiers.Strip(parameter.Type)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        if parameter.IsOut {
            return RefKind.Out
        }
        if parameter.IsIn || HasInModifier(set, parameter.Type) {
            return RefKind.In
        }
        return RefKind.Ref
    }

    private func ExtractReturnRefKind(set ReferenceImageSet, returnType TypeSymbol) RefKind {
        let stripped = MetadataModifiers.Strip(returnType)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        return if HasInModifier(set, returnType) {
            RefKind.RefReadOnly
        } else {
            RefKind.Ref
        }
    }

    private func HasInModifier(set ReferenceImageSet, type TypeSymbol) bool {
        for modifier in MetadataModifiers.Of(type) {
            if modifier.IsRequired && IsFullName(modifier.Type, InAttributeFullName) {
                return true
            }
        }
        if MetadataModifiers.Strip(type) is ByRefTypeSymbol byRef {
            for modifier in MetadataModifiers.Of(byRef.PointeeType) {
                if modifier.IsRequired && IsFullName(modifier.Type, InAttributeFullName) {
                    return true
                }
            }
        }
        return false
    }

    private func IsFullName(type TypeSymbol, expectedFullName string) bool {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is MetadataTypeSymbol defSym {
            return string.Equals(defSym.FullName, expectedFullName, StringComparison.Ordinal)
        }
        let key = MetadataTypeKeys.Of(stripped)
        let sep = key.IndexOf('!')
        let fullName = if sep >= 0 {
            key.Substring(sep + 1)
        } else {
            key
        }
        return string.Equals(fullName, expectedFullName, StringComparison.Ordinal)
    }

    private func PeelByRef(type TypeSymbol) TypeSymbol -> if type is ByRefTypeSymbol byRef {
        MetadataModifiers.Strip(byRef.PointeeType)
    } else {
        type
    }
}
