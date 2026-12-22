// <copyright file="DeclarationBinder.InterfaceVerification.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System.Diagnostics.CodeAnalysis
import System.Text

internal partial class DeclarationBinder {
    internal func VerifyAbstractMethodImplementations() {
        // ADR-0225: a type that is open at the cut can still declare the missing members, and with
        // nothing after the cut, a later part of a partial type can too.
        for (syntax, structSymbol) in pendingAbstractImplementationChecks {
            Diagnostics.MissingMembersCanFollow = PrefixBindingContext.IsIncompleteType(syntax)
            if !structSymbol.IsDeclaredAbstract {
                for requirement in structSymbol.GetUnimplementedAbstractPropertyAccessors() {
                    // Keep the established open/get-only requirement syntax; explicit
                    // abstract contracts additionally require abstract derived owners.
                    if requirement.Property.Declaration?.AbstractModifier != nil {
                        Diagnostics.ReportAbstractMemberNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol.Name,
                            requirement.Owner.Name,
                            (
                                if requirement.IsGetter {
                                    "get_"
                                } else {
                                    "set_"
                                }
                            ) +
                                requirement.Property.Name
                        )
                    }
                }
            }
            // An `open` class is permitted to remain abstract — it need not
            // override inherited abstract members.
            if structSymbol.IsOpen {
                continue
            }
            let dataCloneAncestor = structSymbol.GetDataCloneAncestor()
            if !structSymbol.IsData && dataCloneAncestor?.IsAbstract == true {
                // Synthesized record clones are not FunctionSymbols, so the
                // ordinary abstract-member walk cannot see this slot.
                Diagnostics.ReportAbstractMemberNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol.Name,
                    dataCloneAncestor.Name,
                    "<Clone>$$"
                )
            }
            for abstractMethod in structSymbol.GetUnimplementedAbstractMethods() {
                // Skip abstract methods declared directly on this class — those
                // are reported via GS0388 (abstract member in a non-open class).
                // GS0387 is reserved for abstract members *inherited* from a base
                // class and left unimplemented by a concrete subclass.
                if object.ReferenceEquals(abstractMethod.ReceiverType, structSymbol) {
                    continue
                }
                Diagnostics.ReportAbstractMemberNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol.Name,
                    abstractMethod.ReceiverType?.Name ?? structSymbol.Name,
                    abstractMethod.Name
                )
            }
            for abstractMember in ExternalClrOverrideResolver.GetUnimplementedAbstractMembers(
                structSymbol,
                $scope.References
            ) {
                if abstractMember.ReportedBySourceAbstractMethod {
                    continue
                }
                Diagnostics.ReportAbstractMemberNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol.Name,
                    abstractMember.DeclaringTypeName,
                    abstractMember.MemberName
                )
            }
        }
        Diagnostics.MissingMembersCanFollow = false
    }

    /// Issue #1006: once interface base clauses have been bound, expand each
    /// implementer's interface set to include the transitive closure of base
    /// interfaces. A `class C : B` where `interface B : A` must
    /// implement (and metadata-declare) both `B` and `A`, matching
    /// C#. Base CLR interfaces of user interfaces are folded into the
    /// implementer's CLR interface set so dispatch through them works too.
    internal func ExpandStructInterfaceClosures() {
        for (_, structSymbol) in pendingInterfaceImplementationChecks {
            if structSymbol.Interfaces.IsDefaultOrEmpty {
                continue
            }
            let ordered = List[InterfaceSymbol]()
            let seen = HashSet[InterfaceSymbol]()
            let clrSeen = List[TypeSymbol]()
            let HasSeenClrInterface = func(candidate TypeSymbol) bool {
                for existing in clrSeen {
                    if TypeSignaturesEquivalent(existing, candidate) {
                        return true
                    }
                }
                clrSeen.Add(candidate)
                return false
            }
            let extraClr = ImmutableArray.CreateBuilder[TypeSymbol]()
            if !structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
                for existing in structSymbol.ImplementedClrInterfaces {
                    HasSeenClrInterface(existing)
                }
            }
            for direct in structSymbol.Interfaces {
                for iface in direct.SelfAndAllBaseInterfaces() {
                    if seen.Add(iface) {
                        ordered.Add(iface)
                    }
                    if !iface.BaseClrInterfaces.IsDefaultOrEmpty {
                        for clr in iface.BaseClrInterfaces {
                            if !HasSeenClrInterface(clr) {
                                extraClr.Add(clr)
                            }
                        }
                    }
                }
            }
            if ordered.Count != structSymbol.Interfaces.Length {
                structSymbol.SetInterfaces(ordered.ToImmutableArray())
            }
            if extraClr.Count > 0 {
                let merged = ImmutableArray.CreateBuilder[TypeSymbol]()
                if !structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
                    merged.AddRange(structSymbol.ImplementedClrInterfaces)
                }
                merged.AddRange(extraClr)
                structSymbol.SetImplementedClrInterfaces(merged.ToImmutable())
            }
        }
    }

    internal func RegisterPendingInterfaceCheck(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        pendingInterfaceImplementationChecks.Add((syntax, structSymbol))
    }

    internal func VerifyInterfaceImplementations() {
        // ADR-0225: a type that is open at the cut can still declare the missing members, and with
        // nothing after the cut, a later part of a partial type can too.
        for (syntax, structSymbol) in pendingInterfaceImplementationChecks {
            Diagnostics.MissingMembersCanFollow = PrefixBindingContext.IsIncompleteType(syntax)
            let ResolveExplicitClrInterfaceImplementations = func(structSymbol StructSymbol) {
                for method in structSymbol.Methods {
                    let rawTarget = method.ExplicitInterfaceClauseTarget
                    if !method.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitInstanceMethod(
                            syntax,
                            method,
                            target,
                            targetDef,
                            targetArgs,
                            imageSet
                        )
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    for slot in targetClr.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                        if !slot.IsSpecialName &&
                            slot.Name == method.Name &&
                            MemberLookup.MethodMatchesClrSignature(method, slot) {
                            method.ExplicitInterfaceSlot = slot
                            method.ExplicitInterfaceSlotContainingType = target
                            ReportUnsupportedClrInterfaceMethod(
                                method.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                slot
                            )
                            break
                        }
                    }
                    if method.ExplicitInterfaceSlot != nil {
                        continue
                    }
                    // Issue #3814: a clause naming an imported generic interface
                    // closed over a SYMBOLIC argument (`func (IEquatable[T])
                    // Equals(other T) bool` inside `class Value[T]`) never
                    // matches above: `targetClr` is the type-ERASED
                    // `IEquatable<object>`, so the slot reads `Equals(object)`
                    // while the declaration says `Equals(T)` (GS0494). Match
                    // against the OPEN definition with the interface's real
                    // symbolic arguments substituted — the same #949 machinery
                    // the interface-contract verification already uses — then
                    // record the erased slot, which is what the MethodImpl row's
                    // MemberRef is built from (its containing type carries the
                    // symbolic arguments).
                    if !MemberLookup.TryGetSymbolicClrGenericInterface(
                        target,
                        out var openInterface,
                        out var symbolicArgs
                    ) {
                        continue
                    }
                    for openSlot in openInterface.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                        if openSlot.IsSpecialName ||
                            openSlot.Name != method.Name ||
                            !MemberLookup.MethodMatchesSymbolicClrInterfaceSignature(method, openSlot, symbolicArgs) {
                            continue
                        }
                        let erasedSlot MethodInfo? = FindErasedSlotForOpenMethod(targetClr, openSlot)
                        if erasedSlot == nil {
                            continue
                        }
                        method.ExplicitInterfaceSlot = erasedSlot
                        method.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceMethod(
                            method.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            openSlot
                        )
                        break
                    }
                }
                for property in GetMembersIncludingInherited(structSymbol, (type StructSymbol) -> type.Properties) {
                    let rawTarget = property.ExplicitInterfaceClauseTarget
                    if !property.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitInstanceProperty(
                            syntax,
                            property,
                            target,
                            targetDef,
                            targetArgs,
                            imageSet
                        )
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    for slot in targetClr.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                        if !ExplicitClrPropertyMatches(property, target, slot) {
                            continue
                        }
                        property.ExplicitInterfaceGetterSlot = slot.GetMethod
                        property.ExplicitInterfaceSetterSlot = slot.SetMethod
                        property.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceProperty(
                            property.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            slot,
                            property.HasGetter,
                            property.HasSetter
                        )
                        break
                    }
                    if property.ExplicitInterfaceGetterSlot != nil ||
                        property.ExplicitInterfaceSetterSlot != nil ||
                        !MemberLookup.TryGetSymbolicClrGenericInterface(
                            target,
                            out var openInterface,
                            out var symbolicArgs
                        ) {
                        continue
                    }
                    for openSlot in openInterface.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                        if (openSlot.GetMethod != nil) != property.HasGetter ||
                            (openSlot.SetMethod != nil) != property.HasSetter ||
                            !MemberLookup.PropertyMatchesSymbolicClrInterfaceSignature(
                                property,
                                openSlot,
                                symbolicArgs
                            ) {
                            continue
                        }
                        let erasedGetter MethodInfo? = if openSlot.GetMethod == nil {
                            default(MethodInfo?)
                        } else {
                            FindErasedSlotForOpenMethod(targetClr, openSlot.GetMethod!!)
                        }
                        let erasedSetter MethodInfo? = if openSlot.SetMethod == nil {
                            default(MethodInfo?)
                        } else {
                            FindErasedSlotForOpenMethod(targetClr, openSlot.SetMethod!!)
                        }
                        if (openSlot.GetMethod != nil && erasedGetter == nil) ||
                            (openSlot.SetMethod != nil && erasedSetter == nil) {
                            continue
                        }
                        property.ExplicitInterfaceGetterSlot = erasedGetter
                        property.ExplicitInterfaceSetterSlot = erasedSetter
                        property.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceProperty(
                            property.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            openSlot,
                            property.HasGetter,
                            property.HasSetter
                        )
                        break
                    }
                }
                for eventSymbol in structSymbol.Events {
                    let rawTarget = eventSymbol.ExplicitInterfaceClauseTarget
                    if !eventSymbol.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitInstanceEvent(
                            syntax,
                            eventSymbol,
                            target,
                            targetDef,
                            targetArgs,
                            imageSet
                        )
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    for slot in targetClr.GetEvents(BindingFlags.Public | BindingFlags.Instance) {
                        if slot.Name != eventSymbol.Name ||
                            !ConformanceSignaturesEquivalent(
                                eventSymbol.Type,
                                MemberLookup.GetClrEventHandlerTypeSymbol(target, slot)
                            ) {
                            continue
                        }
                        eventSymbol.ExplicitInterfaceAddSlot = slot.AddMethod
                        eventSymbol.ExplicitInterfaceRemoveSlot = slot.RemoveMethod
                        eventSymbol.ExplicitInterfaceRaiseSlot = slot.RaiseMethod
                        eventSymbol.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceEvent(
                            eventSymbol.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            slot
                        )
                        break
                    }
                }
                for method in structSymbol.StaticMethods {
                    let rawTarget = method.ExplicitInterfaceClauseTarget
                    if !method.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitStaticMethod(syntax, method, target, targetDef, targetArgs, imageSet)
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    var openInterface Type? = nil
                    var symbolicArgs = default(ImmutableArray[TypeSymbol])
                    let isSymbolic = MemberLookup.TryGetSymbolicClrGenericInterface(
                        target,
                        out openInterface,
                        out symbolicArgs
                    )
                    for slot in ClrTypeUtilities.SafeGetMethods(
                        targetClr,
                        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                    ) {
                        if !slot.IsVirtual ||
                            IsClrStaticPropertyOrEventAccessor(targetClr, slot) ||
                            slot.Name != method.Name {
                            continue
                        }
                        let matches = if isSymbolic && openInterface != nil {
                            FindOpenStaticSlotForMethod(openInterface, slot) is {} openSlot &&
                                MemberLookup.MethodMatchesSymbolicClrInterfaceSignature(method, openSlot, symbolicArgs)
                        } else {
                            MemberLookup.MethodMatchesClrSignature(method, slot)
                        }
                        if matches {
                            method.ExplicitInterfaceSlot = slot
                            method.ExplicitInterfaceSlotContainingType = target
                            ReportUnsupportedClrInterfaceMethod(
                                method.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                slot
                            )
                            break
                        }
                    }
                }
                for property in GetMembersIncludingInherited(
                    structSymbol,
                    (type StructSymbol) -> type.StaticProperties
                ) {
                    let rawTarget = property.ExplicitInterfaceClauseTarget
                    if !property.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitStaticProperty(
                            syntax,
                            property,
                            target,
                            targetDef,
                            targetArgs,
                            imageSet
                        )
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    for slot in ClrTypeUtilities.SafeGetProperties(
                        targetClr,
                        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                    ) {
                        if (!property.HasGetter && !property.HasSetter) ||
                            (property.HasGetter && slot.GetMethod?.IsVirtual != true) ||
                            (property.HasSetter && slot.SetMethod?.IsVirtual != true) ||
                            !MemberLookup.PropertyMatchesClrInterfaceSignature(property, target, slot) {
                            continue
                        }
                        property.ExplicitInterfaceGetterSlot = if slot.GetMethod?.IsVirtual == true {
                            slot.GetMethod
                        } else {
                            default(MethodInfo?)
                        }
                        property.ExplicitInterfaceSetterSlot = if slot.SetMethod?.IsVirtual == true {
                            slot.SetMethod
                        } else {
                            default(MethodInfo?)
                        }
                        property.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceProperty(
                            property.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            slot,
                            property.HasGetter,
                            property.HasSetter
                        )
                        break
                    }
                }
                for eventSymbol in structSymbol.StaticEvents {
                    let rawTarget = eventSymbol.ExplicitInterfaceClauseTarget
                    if !eventSymbol.HasExplicitInterfaceClause ||
                        rawTarget is not{} target ||
                        target is InterfaceSymbol ||
                        !MetadataTypeSymbolQueries.IsImportedInterface(target) {
                        continue
                    }
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        target,
                        out var targetDef,
                        out var targetArgs,
                        out var imageSet
                    ) {
                        ResolveHandleBackedExplicitStaticEvent(
                            syntax,
                            eventSymbol,
                            target,
                            targetDef,
                            targetArgs,
                            imageSet
                        )
                        continue
                    }
                    if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
                        continue
                    }
                    for slot in ClrTypeUtilities.SafeGetEvents(
                        targetClr,
                        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                    ) {
                        if (slot.AddMethod?.IsVirtual != true && slot.RemoveMethod?.IsVirtual != true) ||
                            slot.Name != eventSymbol.Name ||
                            !ConformanceSignaturesEquivalent(
                                eventSymbol.Type,
                                MemberLookup.GetClrEventHandlerTypeSymbol(target, slot)
                            ) {
                            continue
                        }
                        eventSymbol.ExplicitInterfaceAddSlot = if slot.AddMethod?.IsVirtual == true {
                            slot.AddMethod
                        } else {
                            default(MethodInfo?)
                        }
                        eventSymbol.ExplicitInterfaceRemoveSlot = if slot.RemoveMethod?.IsVirtual == true {
                            slot.RemoveMethod
                        } else {
                            default(MethodInfo?)
                        }
                        eventSymbol.ExplicitInterfaceRaiseSlot = if slot.RaiseMethod?.IsVirtual == true {
                            slot.RaiseMethod
                        } else {
                            default(MethodInfo?)
                        }
                        eventSymbol.ExplicitInterfaceSlotContainingType = target
                        ReportUnsupportedClrInterfaceEvent(
                            eventSymbol.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            slot
                        )
                        break
                    }
                }
            }
            ResolveExplicitClrInterfaceImplementations(structSymbol)
            let inheritedDefaultsBySignature = Dictionary[string, (Method FunctionSymbol, Iface InterfaceSymbol)](
                StringComparer.Ordinal
            )
            let conflictsReported = HashSet[string](StringComparer.Ordinal)
            let positionalInterfaceProps = Dictionary[string, (Param ParameterSymbol, NeedsSetter bool)](
                StringComparer.Ordinal
            )
            for iface in structSymbol.Interfaces {
                VerifyInterfaceMethodImplementationsAndDefaultConflicts(
                    syntax,
                    structSymbol,
                    iface,
                    inheritedDefaultsBySignature,
                    conflictsReported
                )
                VerifyInterfacePropertyImplementationsAndCollectPositionalCandidates(
                    syntax,
                    structSymbol,
                    iface,
                    positionalInterfaceProps
                )
                VerifyInterfaceEventImplementations(syntax, structSymbol, iface)
            }
            SynthesizePositionalInterfaceProperties(structSymbol, positionalInterfaceProps)
            VerifyClrInterfaceImplementations(syntax, structSymbol)
            VerifyInheritedClrInterfaceSlots(syntax, structSymbol)
            VerifyReimplementedGenericMethodConstraints(syntax, structSymbol)
            VerifyClrStaticVirtualImplementations(syntax, structSymbol)
            VerifyStaticVirtualInterfaceImplementations(syntax, structSymbol)
            VerifyStaticVirtualInterfacePropertyImplementations(syntax, structSymbol)
            VerifyPrivateInterfaceHelpersNotOverridden(syntax, structSymbol)
            VerifyExplicitInterfaceClauseResolution(syntax, structSymbol)
        }
        Diagnostics.MissingMembersCanFollow = false
    }

    private func VerifyInterfaceMethodImplementationsAndDefaultConflicts(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        iface InterfaceSymbol,
        inheritedDefaultsBySignature Dictionary[string, (Method FunctionSymbol, Iface InterfaceSymbol)],
        conflictsReported HashSet[string]
    ) {
        // ADR-0085 / issue #726: collect every interface default-method
        // the implementer would inherit if it does not provide its own
        // method, keyed by signature (name + parameter shape). When two
        // unrelated interfaces both provide a default for the same
        // signature and the class does not declare an override, GS0318
        // fires. The mapping is "first-seen wins" for the diagnostic
        // message; conflicts are reported once per signature.
        for imethod in iface.Methods {
            // ADR-0149 (was issue #2010's mangled-name convention): an
            // explicit-interface-clause implementation
            // (`func (IFoo) M(...)`) satisfies this slot even though
            // its own declared name never needs to match `imethod`
            // via any string convention — it was already resolved and
            // linked to `imethod` by `ResolveExplicitInterfaceClauses`.
            // Skip the name-based lookup entirely once found; no
            // diagnostic, and the emitter binds the slot via
            // `FunctionSymbol.ExplicitInterfaceMember`.
            if TryResolveExplicitInterfaceImplementation(structSymbol, iface, imethod) is {} explicitImplementation {
                ValidateUnscopedRefContract(
                    explicitImplementation,
                    enforceContract: true,
                    imethod.HasUnscopedRef,
                    "implemented member '${iface.Name}.${imethod.Name}'"
                )
                ValidateUnscopedRefParameterContracts(
                    explicitImplementation,
                    imethod,
                    "implemented member '${iface.Name}.${imethod.Name}'"
                )
                continue
            }
            // ADR-0063 §8: implementing class may have multiple methods
            // with the same name; pick the one whose signature matches
            // this specific interface overload exactly.
            let signatureMatch FunctionSymbol? = FindImplicitInterfaceMethodImplementation(
                structSymbol,
                imethod,
                out var impl
            )
            if signatureMatch != nil {
                ValidateUnscopedRefContract(
                    signatureMatch,
                    enforceContract: true,
                    imethod.HasUnscopedRef,
                    "implemented member '${iface.Name}.${imethod.Name}'"
                )
                ValidateUnscopedRefParameterContracts(
                    signatureMatch,
                    imethod,
                    "implemented member '${iface.Name}.${imethod.Name}'"
                )
                // The class itself provides an implementation that exactly
                // matches the interface signature — no default needed and
                // any earlier-seen conflicting default is preempted.
                let sigKey = BuildInterfaceMethodSignatureKey(imethod)
                inheritedDefaultsBySignature.Remove(sigKey)
                conflictsReported.Add(sigKey)
                continue
            }
            if impl == nil {
                // ADR-0085: when the interface itself provides a default,
                // the implementer does not need to declare the method.
                // Track which default would be inherited so we can
                // diagnose diamond conflicts across multiple interfaces.
                if InterfaceSymbol.HasDefaultBody(imethod) {
                    let sigKey = BuildInterfaceMethodSignatureKey(imethod)
                    if inheritedDefaultsBySignature.TryGetValue(sigKey, out var prior) {
                        if !object.ReferenceEquals(prior.Method, imethod) && conflictsReported.Add(sigKey) {
                            Diagnostics.ReportConflictingInterfaceDefaults(
                                syntax.Identifier.Location,
                                structSymbol,
                                imethod.Name,
                                prior.Iface.Name,
                                iface.Name
                            )
                        }
                    } else {
                        inheritedDefaultsBySignature[sigKey] = (imethod, iface)
                    }
                    continue
                }
                // No impl, no default → original GS0187 channel for
                // missing implementations. GS0320 narrows it to "the
                // interface deliberately requires this method".
                if InterfaceHasAnyDefaultsExcept(iface, imethod) {
                    Diagnostics.ReportInterfaceAbstractMethodHasNoDefault(
                        syntax.Identifier.Location,
                        structSymbol,
                        iface.Name,
                        imethod.Name
                    )
                } else {
                    Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        iface.Name,
                        imethod.Name
                    )
                }
            } else if signatureMatch == nil {
                // ADR-0060 §9: distinguish a pure ref-kind mismatch (GS0240) from
                // an unrelated signature mismatch (the existing diagnostic).
                // Issue #490: also surface a dedicated diagnostic when only the
                // *return* ref-kind disagrees.
                if imethod.Type == impl.Type && imethod.ReturnRefKind != impl.ReturnRefKind {
                    Diagnostics.ReportOverrideReturnRefKindMismatch(
                        syntax.Identifier.Location,
                        imethod.Name,
                        RefCapabilities.DescribeReturn(imethod.ReturnRefKind),
                        RefCapabilities.DescribeReturn(impl.ReturnRefKind)
                    )
                } else {
                    let refMismatchIdx = FindRefKindMismatchIndex(imethod, GetCallableParameters(impl), impl.Type)
                    if refMismatchIdx >= 0 {
                        let implCallable = GetCallableParameters(impl)
                        let ifaceCallable = GetCallableParameters(imethod)
                        Diagnostics.ReportOverrideRefKindMismatch(
                            syntax.Identifier.Location,
                            imethod.Name,
                            ifaceCallable[refMismatchIdx].Name,
                            refKindToString(ifaceCallable[refMismatchIdx].RefKind),
                            refKindToString(implCallable[refMismatchIdx].RefKind)
                        )
                    } else {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            iface.Name,
                            imethod.Name
                        )
                    }
                }
            }
        }
    }

    private func VerifyInterfacePropertyImplementationsAndCollectPositionalCandidates(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        iface InterfaceSymbol,
        positionalInterfaceProps Dictionary[string, (Param ParameterSymbol, NeedsSetter bool)]
    ) {
        // Issue #2150: data-class positional parameters that satisfy an
        // interface property are materialized only as public fields, so the
        // CLR interface slot (get_/set_ accessor) would be missing and the
        // emitted type would fail to load. Collect the parameters that
        // satisfy an interface property here, then synthesize backing
        // auto-property accessor members below so the interface contract is
        // fulfilled at the IL level. Keyed by parameter name; the flag
        // tracks whether any satisfied interface property also requires a
        // setter.
        // Issue #2875 follow-up: constructed G# generic interfaces do not
        // populate iface.Properties. Verify their open definition's property
        // table with BuildInterfaceTypeParameterMap substitution, matching the
        // existing explicit-property and static-property paths.
        let propertyDefIface = iface.Definition ?? iface
        let typeParameterMap = BuildInterfaceTypeParameterMap(iface)
        // ADR-0051: verify property requirements.
        for iprop in propertyDefIface.Properties {
            // ADR-0089 / issue #1019: static-virtual interface
            // properties are verified separately (against the
            // implementer's static properties); skip them here so the
            // instance-property contract check doesn't misfire.
            if iprop.IsStatic {
                continue
            }
            // Issue #2362: a mangled-name explicit implementation
            // (`__explicit_<Interface>__<Member>`) satisfies this slot
            // even though its own name never matches `iprop.Name` —
            // regardless of its own metadata name. Resolve and link it here;
            // the emitter binds accessor MethodImpl rows via
            // `PropertySymbol.ExplicitInterfaceMember`. A set/init mismatch
            // still links the member so GS0502 is reported without cascading
            // GS0494.
            let explicitImplementation PropertySymbol? = TryResolveExplicitInterfacePropertyImplementation(
                structSymbol,
                iface,
                iprop,
                out var explicitSetterKindMismatch
            )
            if explicitImplementation != nil {
                ValidateUnscopedRefPropertyContract(
                    explicitImplementation,
                    iprop,
                    structSymbol,
                    "implemented property '${iface.Name}.${iprop.Name}'",
                    typeParameterMap,
                    enforceInterfaceContract: true
                )
                if explicitSetterKindMismatch {
                    ReportInterfacePropertySetterKindMismatch(
                        syntax,
                        structSymbol,
                        iface.Name,
                        iprop.Name,
                        iprop.IsInitOnly,
                        explicitImplementation
                    )
                }
                continue
            }
            // Issue #1066: an interface property may be satisfied by a
            // property implemented (or inherited) ANYWHERE in the base chain.
            var found = TryGetConstructedInterfacePropertyImplementation(
                structSymbol,
                iprop,
                typeParameterMap,
                out var implProp,
                out var typeMismatch,
                out var refKindMismatch
            )
            if !found &&
                TryFindMatchingImportedBaseProperty(
                    structSymbol,
                    iprop,
                    typeParameterMap,
                    out var importedProperty,
                    out var importedOwner
                ) {
                found = true
                if iprop.HasGetter {
                    let getter = Invariant.Required(
                        importedProperty.GetGetMethod(),
                        "a matching property has its required getter",
                        expression: "importedProperty.GetGetMethod()"
                    )
                    structSymbol.ImportedInterfaceAccessors.Add((iface, iprop, getter, importedOwner, false))
                }
                if iprop.HasSetter {
                    let setter = Invariant.Required(
                        importedProperty.GetSetMethod(),
                        "a matching property has its required setter",
                        expression: "importedProperty.GetSetMethod()"
                    )
                    structSymbol.ImportedInterfaceAccessors.Add((iface, iprop, setter, importedOwner, true))
                }
            }
            if found && implProp != nil {
                ValidateUnscopedRefPropertyContract(
                    implProp,
                    iprop,
                    structSymbol,
                    "implemented property '${iface.Name}.${iprop.Name}'",
                    typeParameterMap,
                    enforceInterfaceContract: true
                )
                if iprop.HasGetter && !implProp.HasGetter {
                    Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        iface.Name,
                        iprop.Name + " (getter)"
                    )
                }
                if iprop.HasSetter && !implProp.HasSetter {
                    Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        iface.Name,
                        iprop.Name + " (setter)"
                    )
                }
                // Positional data members now appear in Properties too. Route
                // them through the existing positional compatibility check
                // below; ordinary declared properties keep their established
                // interface-verification behavior.
                let isPositionalMember = implProp.Declaration == nil &&
                    HasBackingPositionalParameter(structSymbol, iprop.Name, out _)
                if isPositionalMember {
                    found = false
                } else if InterfacePropertySetterKindsMismatch(iprop, implProp) {
                    ReportInterfacePropertySetterKindMismatch(
                        syntax,
                        structSymbol,
                        iface.Name,
                        iprop.Name,
                        iprop.IsInitOnly,
                        implProp
                    )
                    continue
                }
            }
            // Issue #2150: a data-class positional (primary-constructor)
            // parameter may satisfy a matching get-only interface property.
            // Walk the
            // this-first BaseClass chain (mirroring `TryGetProperty` and
            // issue #1066) and treat a same-name, type-compatible
            // positional parameter as satisfying the property contract.
            if !found && HasBackingPositionalParameter(structSymbol, iprop.Name, out var positionalParam) {
                found = true
                // Issue #2150: get-only covariance permits T to satisfy T?
                // only when the nullable annotation is erased in metadata
                // (reference types and unconstrained type parameters).
                // Nullable<T> over a value type has a distinct CLR signature.
                // Settable properties remain invariant.
                if !IsInterfacePropertyTypeCompatible(
                    positionalParam.Type,
                    iprop.Type,
                    iprop.HasSetter,
                    typeParameterMap
                ) {
                    // Name matches but the type is incompatible: the
                    // positional parameter does not satisfy the contract.
                    // Fall through to the single GS0504 report below.
                    found = false
                } else {
                    // Issue #2875: positional data members are init-only.
                    // Their set_ accessor carries IsExternalInit and therefore
                    // cannot fill an ordinary settable interface slot.
                    if iprop.HasSetter && !iprop.IsInitOnly {
                        ReportInterfacePropertySetterKindMismatch(
                            syntax,
                            structSymbol,
                            iface.Name,
                            iprop.Name,
                            "positional member",
                            positionalParam.Name,
                            interfaceIsInitOnly: false,
                            implementationIsInitOnly: true
                        )
                        continue
                    }
                    // Record the positional parameter so a backing
                    // auto-property is synthesized below, filling the
                    // interface's getter (and, for an init-only interface,
                    // init accessor) slot.
                    let needsSetter = iprop.HasSetter
                    if positionalInterfaceProps.TryGetValue(iprop.Name, out var existing) {
                        positionalInterfaceProps[iprop.Name] = (existing.Param, existing.NeedsSetter || needsSetter)
                    } else {
                        positionalInterfaceProps[iprop.Name] = (positionalParam, needsSetter)
                    }
                }
            }
            if !found &&
                !iprop.IsIndexer &&
                TypeMemberModel.TryGetInheritedDataPositionalProperty(
                    structSymbol,
                    iprop.Name,
                    out var reusedProp,
                    out _
                ) &&
                reusedProp is {} resolvedReusedProp &&
                resolvedReusedProp.ImportedMember != nil &&
                resolvedReusedProp.Accessibility == Accessibility.Public &&
                (!iprop.HasGetter || resolvedReusedProp.GetterAccessibility == Accessibility.Public) {
                if !IsInterfacePropertyTypeCompatible(
                    resolvedReusedProp.Type,
                    iprop.Type,
                    iprop.HasSetter,
                    typeParameterMap
                ) {
                    typeMismatch ??= resolvedReusedProp
                } else if iprop.HasSetter &&
                    resolvedReusedProp.HasSetter &&
                    resolvedReusedProp.SetterAccessibility == Accessibility.Public &&
                    InterfacePropertySetterKindsMismatch(iprop, resolvedReusedProp) {
                    ReportInterfacePropertySetterKindMismatch(
                        syntax,
                        structSymbol,
                        iface.Name,
                        iprop.Name,
                        iprop.IsInitOnly,
                        resolvedReusedProp
                    )
                    continue
                }
            }
            if !found {
                // Issue #2293: an interface property whose required
                // accessors all carry a default (arrow/block) body is
                // satisfied by inheritance, exactly like a
                // default-interface method — no GS0187 needed.
                if PropertyHasDefaultBody(iprop) {
                    continue
                }
                if refKindMismatch != nil {
                    for var i = 0; i < iprop.Parameters.Length; i++ {
                        if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                            iprop.Parameters[i].RefKind,
                            refKindMismatch.Parameters[i].RefKind
                        ) {
                            Diagnostics.ReportOverrideRefKindMismatch(
                                syntax.Identifier.Location,
                                iprop.Name,
                                iprop.Parameters[i].Name,
                                refKindToString(iprop.Parameters[i].RefKind),
                                refKindToString(refKindMismatch.Parameters[i].RefKind)
                            )
                            break
                        }
                    }
                    continue
                }
                if typeMismatch != nil {
                    let expectedType = GetInterfacePropertyExpectedType(iprop.Type, typeParameterMap)
                    if string.Equals(expectedType.ToString(), typeMismatch.Type.ToString(), StringComparison.Ordinal) {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            iface.Name,
                            iprop.Name
                        )
                    } else {
                        Diagnostics.ReportInterfacePropertyTypeMismatch(
                            syntax.Identifier.Location,
                            structSymbol.Name,
                            typeMismatch.Name,
                            iface.Name,
                            iprop.Name,
                            expectedType,
                            typeMismatch.Type
                        )
                    }
                } else {
                    Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        iface.Name,
                        iprop.Name
                    )
                }
            }
        }
    }

    private func ReportInterfacePropertySetterKindMismatch(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceName string,
        propertyName string,
        interfaceIsInitOnly bool,
        implementation PropertySymbol
    ) {
        let isPositionalMember = implementation.Declaration == nil &&
            TypeMemberModel.TryGetPrimaryConstructorParameter(structSymbol, implementation.Name, out _)
        ReportInterfacePropertySetterKindMismatch(
            syntax,
            structSymbol,
            interfaceName,
            propertyName,
            if isPositionalMember {
                "positional member"
            } else {
                "property"
            },
            implementation.Name,
            interfaceIsInitOnly,
            implementation.IsInitOnly
        )
    }

    private func ReportInterfacePropertySetterKindMismatch(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceName string,
        propertyName string,
        memberKind string,
        memberName string,
        interfaceIsInitOnly bool,
        implementationIsInitOnly bool
    ) {
        let implementationAccessor = if implementationIsInitOnly {
            "init"
        } else {
            "set"
        }
        let requiredAccessor = if interfaceIsInitOnly {
            "init"
        } else {
            "set"
        }
        let requiredArticle = if interfaceIsInitOnly {
            "an"
        } else {
            "a"
        }
        let fix = if memberKind == "positional member" {
            "declare property '$memberName' explicitly with $requiredArticle '$requiredAccessor' accessor."
        } else {
            "change property '$memberName' to use accessor '$requiredAccessor'."
        }
        Diagnostics.ReportInterfacePropertySetterKindMismatch(
            syntax.Identifier.Location,
            structSymbol.Name,
            memberKind,
            memberName,
            interfaceName,
            propertyName,
            implementationAccessor,
            requiredAccessor,
            fix
        )
    }

    private func VerifyInterfaceEventImplementations(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        iface InterfaceSymbol
    ) {
        let eventDefIface = iface.Definition ?? iface
        if eventDefIface.Events.IsDefaultOrEmpty {
            return
        }
        for interfaceEvent in eventDefIface.Events {
            if TryResolveExplicitInterfaceEventImplementation(structSymbol, iface, interfaceEvent) != nil {
                continue
            }
            var implementation EventSymbol? = nil
            for type in structSymbol.GetHierarchy() {
                if implementation != nil {
                    break
                }
                for candidate in type.Events {
                    if candidate.HasExplicitInterfaceClause ||
                        candidate.Name != interfaceEvent.Name ||
                        (
                            !object.ReferenceEquals(type, structSymbol) &&
                                candidate.Accessibility != Accessibility.Public
                        ) ||
                        !InterfaceEventTypesEquivalent(iface, interfaceEvent, candidate, type) {
                        continue
                    }
                    implementation = candidate
                    break
                }
            }
            if implementation == nil &&
                (
                    interfaceEvent.AddMethodSymbol?.IsAbstract != false ||
                        interfaceEvent.RemoveMethodSymbol?.IsAbstract != false
                ) {
                Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    iface.Name,
                    interfaceEvent.Name
                )
            }
        }
    }

    // ADR-0149: sweep every explicit-interface qualifier clause that
    // successfully bound a target interface (via
    // ResolveExplicitInterfaceClauses) for two outstanding problems
    // the per-interface-member loops above cannot detect on their
    // own: (a) two members on the same type both explicitly claim
    // the same (interface, name) slot (GS0495), and (b) a clause
    // whose target interface has no member matching this
    // declaration's name/signature/accessor-shape at all (GS0494) —
    // the loops above only ever *consume* a clause-bearing candidate
    // when it matches; one that never matches anything is otherwise
    // silently accepted as an ordinary (non-conforming) member.
    /// ADR-0149: reports GS0495 for two explicit-interface-clause members on
    /// the same type that target the same (interface, member-name) slot, and
    /// GS0494 for a clause-bearing member whose target interface was
    /// resolved (by (cref:ResolveExplicitInterfaceClauses)) but which
    /// never matched any interface member during the per-interface-member
    /// loops above (i.e. its `ExplicitInterfaceMember` is still
    /// unset) — most commonly a signature or accessor-shape mismatch, or a
    /// name the target interface simply does not declare.
    private func VerifyExplicitInterfaceClauseResolution(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        let seenSlots = Dictionary[(Iface TypeSymbol, Name string), bool]()
        if !structSymbol.Methods.IsDefaultOrEmpty {
            for method in structSymbol.Methods {
                if !method.HasExplicitInterfaceClause || method.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = method.ExplicitInterfaceClauseTarget
                let slot = (target!!, method.Name)
                if seenSlots.ContainsKey(slot) {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                method.Declaration,
                                "an explicit interface method has a declaration",
                                expression: "method.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        method.Name
                    )
                    continue
                }
                seenSlots[slot] = true
                if method.ExplicitInterfaceMember == nil &&
                    method.ExplicitInterfaceSlot == nil &&
                    method.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                method.Declaration,
                                "an explicit interface method has a declaration",
                                expression: "method.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        method.Name
                    )
                }
            }
        }
        if !structSymbol.Properties.IsDefaultOrEmpty {
            let seenIndexers = List[PropertySymbol]()
            for prop in structSymbol.Properties {
                if !prop.HasExplicitInterfaceClause || prop.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = prop.ExplicitInterfaceClauseTarget
                var isDuplicate = false
                if prop.IsIndexer {
                    for seen in seenIndexers {
                        if ConformanceSignaturesEquivalent(seen.ExplicitInterfaceClauseTarget, target!!) &&
                            HaveSameIndexerSignature(seen.Parameters, prop.Parameters) {
                            isDuplicate = true
                            break
                        }
                    }
                    if !isDuplicate {
                        seenIndexers.Add(prop)
                    }
                } else {
                    let slot = (target!!, prop.Name)
                    if seenSlots.ContainsKey(slot) {
                        isDuplicate = true
                    } else {
                        seenSlots[slot] = true
                    }
                }
                if isDuplicate {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                prop.Declaration,
                                "an explicit interface property has a declaration",
                                expression: "prop.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        prop.Name
                    )
                    continue
                }
                if prop.ExplicitInterfaceMember == nil &&
                    prop.ExplicitInterfaceGetterSlot == nil &&
                    prop.ExplicitInterfaceSetterSlot == nil &&
                    prop.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                prop.Declaration,
                                "an explicit interface property has a declaration",
                                expression: "prop.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        prop.Name
                    )
                }
            }
        }
        // ADR-0149: generalizes the method/property sweep above to events —
        // the fourth and final explicit-implementable member kind (an
        // indexer reuses the property sweep above, since it IS a
        // PropertySymbol with IsIndexer=true).
        if !structSymbol.Events.IsDefaultOrEmpty {
            for evt in structSymbol.Events {
                if !evt.HasExplicitInterfaceClause || evt.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = evt.ExplicitInterfaceClauseTarget
                let slot = (target!!, evt.Name)
                if seenSlots.ContainsKey(slot) {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                evt.Declaration,
                                "an explicit interface event has a declaration",
                                expression: "evt.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        evt.Name
                    )
                    continue
                }
                seenSlots[slot] = true
                if evt.ExplicitInterfaceMember == nil &&
                    evt.ExplicitInterfaceAddSlot == nil &&
                    evt.ExplicitInterfaceRemoveSlot == nil &&
                    evt.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                evt.Declaration,
                                "an explicit interface event has a declaration",
                                expression: "evt.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        evt.Name
                    )
                }
            }
        }
        // ADR-0149 follow-up (issue #2370): STATIC methods/properties use a
        // SEPARATE slot-identity dictionary — a static-virtual member and an
        // instance member of the SAME interface/name occupy different vtable
        // spaces (distinct CLR MethodImpl targets: an instance method's
        // interfaceimpl slot vs. a static-virtual method's own, unrelated
        // slot introduced by ADR-0089/#755), so they must never collide with
        // (or be conflated with) the instance sweep above.
        let seenStaticSlots = Dictionary[(Iface TypeSymbol, Name string), bool]()
        if !structSymbol.StaticMethods.IsDefaultOrEmpty {
            for method in structSymbol.StaticMethods {
                if !method.HasExplicitInterfaceClause || method.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = method.ExplicitInterfaceClauseTarget
                let slot = (target!!, method.Name)
                if seenStaticSlots.ContainsKey(slot) {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                method.Declaration,
                                "an explicit interface method has a declaration",
                                expression: "method.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        method.Name
                    )
                    continue
                }
                seenStaticSlots[slot] = true
                if method.ExplicitInterfaceMember == nil &&
                    method.ExplicitInterfaceSlot == nil &&
                    method.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                method.Declaration,
                                "an explicit interface method has a declaration",
                                expression: "method.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        method.Name
                    )
                }
            }
        }
        if !structSymbol.StaticProperties.IsDefaultOrEmpty {
            for prop in structSymbol.StaticProperties {
                if !prop.HasExplicitInterfaceClause || prop.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = prop.ExplicitInterfaceClauseTarget
                let slot = (target!!, prop.Name)
                if seenStaticSlots.ContainsKey(slot) {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                prop.Declaration,
                                "an explicit interface property has a declaration",
                                expression: "prop.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        prop.Name
                    )
                    continue
                }
                seenStaticSlots[slot] = true
                if prop.ExplicitInterfaceMember == nil &&
                    prop.ExplicitInterfaceGetterSlot == nil &&
                    prop.ExplicitInterfaceSetterSlot == nil &&
                    prop.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                prop.Declaration,
                                "an explicit interface property has a declaration",
                                expression: "prop.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        prop.Name
                    )
                }
            }
        }
        if !structSymbol.StaticEvents.IsDefaultOrEmpty {
            for evt in structSymbol.StaticEvents {
                if !evt.HasExplicitInterfaceClause || evt.ExplicitInterfaceClauseTarget == nil {
                    continue
                }
                let target = evt.ExplicitInterfaceClauseTarget
                let slot = (target!!, evt.Name)
                if seenStaticSlots.ContainsKey(slot) {
                    Diagnostics.ReportDuplicateExplicitInterfaceImplementation(
                        Invariant
                            .Required(
                                evt.Declaration,
                                "an explicit interface event has a declaration",
                                expression: "evt.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        evt.Name
                    )
                    continue
                }
                seenStaticSlots[slot] = true
                if evt.ExplicitInterfaceMember == nil &&
                    evt.ExplicitInterfaceAddSlot == nil &&
                    evt.ExplicitInterfaceRemoveSlot == nil &&
                    evt.ExplicitInterfaceSlotContainingType == nil {
                    Diagnostics.ReportExplicitInterfaceClauseMemberNotFound(
                        Invariant
                            .Required(
                                evt.Declaration,
                                "an explicit interface event has a declaration",
                                expression: "evt.Declaration"
                            )
                            .Identifier
                            .Location,
                        target!!.Name,
                        evt.Name
                    )
                }
            }
        }
    }

    // ADR-0090 / issue #756: verify that the implementer does not
    // attempt to override a `private` interface helper. Private
    // helpers are part of the interface's own implementation and
    // are not part of the public contract; an implementer that
    // happens to declare a same-signature method clashes with the
    // helper at the implementation level.
    /// ADR-0090 / issue #756: rejects implementers that attempt to declare a
    /// method whose signature matches one of the private helpers on an
    /// implemented interface. Private interface helpers are not part of the
    /// public contract — implementers cannot see them — but a same-shape
    /// declaration would create an ambiguous v-table slot if we did not
    /// surface a diagnostic.
    /// @param syntax The implementer's declaring syntax (for location).
    /// @param structSymbol The class symbol whose interfaces are checked.
    private func VerifyPrivateInterfaceHelpersNotOverridden(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        for iface in structSymbol.Interfaces {
            if !iface.PrivateMethods.IsDefaultOrEmpty {
                for imethod in iface.PrivateMethods {
                    for candidate in structSymbol.GetMethodsIncludingInherited(imethod.Name) {
                        if SignaturesMatch(
                            imethod,
                            GetCallableParameters(candidate),
                            candidate.Type,
                            candidate.ReturnRefKind,
                            typeParamMap: nil,
                            candidate.IsAsync,
                            candidate.IsAsyncVoid
                        ) {
                            Diagnostics.ReportImplementerOverridesPrivateInterfaceMember(
                                syntax.Identifier.Location,
                                structSymbol.Name,
                                iface.Name,
                                imethod.Name
                            )
                            break
                        }
                    }
                }
            }
            if !iface.StaticPrivateMethods.IsDefaultOrEmpty {
                for imethod in iface.StaticPrivateMethods {
                    for candidate in structSymbol.GetStaticMethods(imethod.Name) {
                        if StaticVirtualSignaturesMatch(imethod, candidate) {
                            Diagnostics.ReportImplementerOverridesPrivateInterfaceMember(
                                syntax.Identifier.Location,
                                structSymbol.Name,
                                iface.Name,
                                imethod.Name
                            )
                            break
                        }
                    }
                }
            }
        }
    }

    // ADR-0089 / issue #755: verify static-virtual interface members.
    // For each declared interface, walk its StaticMethods. The
    // implementer must either (a) declare a matching static method
    // inside its `shared { ... }` block (ADR-0053) — recorded on
    // StructSymbol.StaticMethods — or (b) inherit a default body
    // from the interface itself (the interface method declaration
    // carries a body). If a same-named *instance* method exists but
    // no matching static method, GS0332 surfaces; otherwise GS0331.
    /// ADR-0089 / issue #755: enforces that every static-virtual interface
    /// member without a default body is matched by a same-signature static
    /// method on the implementer. A non-static implementer member with the
    /// same name produces GS0332; otherwise GS0331.
    private func VerifyStaticVirtualInterfaceImplementations(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol
    ) {
        for iface in structSymbol.Interfaces {
            if iface.StaticMethods.IsDefaultOrEmpty {
                continue
            }
            for imethod in iface.StaticMethods {
                // ADR-0149 follow-up (issue #2370): an explicit-interface-
                // clause static method (`func (IFoo) M(...)` inside a
                // `shared { }` block) satisfies this slot even though its
                // own declared name never needs to match `imethod` — already
                // resolved and linked by ResolveExplicitInterfaceClauses.
                // Skip the name-based lookup entirely once found; no
                // diagnostic, and the emitter binds the MethodImpl slot via
                // FunctionSymbol.ExplicitInterfaceMember.
                if TryResolveExplicitInterfaceStaticImplementation(structSymbol, iface, imethod) is {} explicitStatic {
                    ValidateUnscopedRefParameterContracts(
                        explicitStatic,
                        imethod,
                        "implemented member '${iface.Name}.${imethod.Name}'"
                    )
                    continue
                }
                let satisfiedByBase = SourceBaseImplementsInterface(structSymbol.BaseClass, iface)
                var sigMatch = false
                var hasStaticNameMatch = false
                for current in structSymbol.GetHierarchy() {
                    for candidate in current.GetStaticMethods(imethod.Name) {
                        // Issue #4614: an explicit-interface-clause member keeps the
                        // plain name but implements only the interface its clause
                        // names; it never satisfies another interface's slot by
                        // name. The emitter applies the same predicate, so a slot
                        // this check accepts always gets its MethodImpl.
                        if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                            (
                                !object.ReferenceEquals(current, structSymbol) &&
                                    candidate.Accessibility != Accessibility.Public
                            ) {
                            continue
                        }
                        hasStaticNameMatch = true
                        if StaticVirtualSignaturesMatch(imethod, SubstituteStaticMethodForOwner(current, candidate)) {
                            ValidateUnscopedRefParameterContracts(
                                candidate,
                                imethod,
                                "implemented member '${iface.Name}.${imethod.Name}'"
                            )
                            sigMatch = true
                            break
                        }
                    }
                    if sigMatch {
                        break
                    }
                }
                if sigMatch || satisfiedByBase {
                    continue
                }
                var reportedNonStatic = false
                if !hasStaticNameMatch {
                    // Detect a non-static instance candidate with the same
                    // name → GS0332 — instance member cannot satisfy a
                    // static-virtual slot.
                    for instCandidate in structSymbol.GetMethodsIncludingInherited(imethod.Name) {
                        if !instCandidate.IsStatic {
                            Diagnostics.ReportNonStaticMemberForStaticVirtualSlot(
                                syntax.Identifier.Location,
                                structSymbol,
                                iface.Name,
                                imethod.Name
                            )
                            reportedNonStatic = true
                            break
                        }
                    }
                }
                if reportedNonStatic || InterfaceSymbol.HasDefaultBody(imethod) {
                    continue
                }
                Diagnostics.ReportStaticVirtualInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    iface.Name,
                    imethod.Name
                )
            }
        }
    }

    // ADR-0089 / issue #1019: verify static-virtual interface
    // *properties*. The implementer must declare a matching static
    // property (same name and type, with at least the required
    // accessors) inside its `shared { ... }` block; otherwise GS0397.
    /// ADR-0089 / issue #1019: enforces that every static-virtual interface
    /// property (declared inside the interface `shared { … }` block) is
    /// matched by a same-name, same-type static property on the implementer
    /// providing at least the required accessors. Missing slots produce GS0397.
    private func VerifyStaticVirtualInterfacePropertyImplementations(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol
    ) {
        for iface in structSymbol.Interfaces {
            // Pre-existing bug found while generalizing #2370 to static
            // explicit members: InterfaceSymbol.Construct does NOT
            // substitute Properties onto a constructed generic instance
            // (see InterfaceSymbol.TryResolveMembers, and the identical
            // `iface.Definition ?? iface` fixes above for the instance
            // explicit-property/-event pre-passes) — `iface.Properties` is
            // empty for e.g. `IBox[int32]`, so a static-virtual property
            // requirement declared on a GENERIC interface was silently
            // never verified at all before this fix.
            let staticPropDefIface = iface.Definition ?? iface
            if staticPropDefIface.Properties.IsDefaultOrEmpty {
                continue
            }
            let satisfiedByBase = SourceBaseImplementsInterface(structSymbol.BaseClass, iface)
            for iprop in staticPropDefIface.Properties {
                if !iprop.IsStatic {
                    continue
                }
                // Issue #1030: a default-bodied static-virtual interface
                // property accessor (non-abstract) supplies its own body, so
                // an implementer is NOT required to provide it. Only abstract
                // accessors must be satisfied. Compute per-accessor whether an
                // abstract slot remains for the implementer to fill.
                let getterIsAbstract = iprop.HasGetter &&
                    (iprop.GetterSymbol == nil || iprop.GetterSymbol!!.IsAbstract) &&
                    !satisfiedByBase
                let setterIsAbstract = iprop.HasSetter &&
                    (iprop.SetterSymbol == nil || iprop.SetterSymbol!!.IsAbstract) &&
                    !satisfiedByBase
                if !getterIsAbstract && !setterIsAbstract {
                    // Fully default-bodied property: nothing the implementer
                    // must provide.
                    continue
                }
                // ADR-0149 follow-up (issue #2370): an explicit-interface-
                // clause static property (`prop (IFoo) P T` inside a
                // `shared { }` block) satisfies this slot regardless of its
                // own declared name — already resolved and linked by
                // ResolveExplicitInterfaceClauses. Skip the name-based
                // lookup entirely once found.
                if TryResolveExplicitInterfaceStaticPropertyImplementation(structSymbol, iface, iprop) != nil {
                    continue
                }
                if !TryFindImplicitStaticVirtualPropertyImplementation(
                    structSymbol,
                    iface,
                    iprop,
                    out var match,
                    out var declaringType
                ) {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        iface.Name,
                        iprop.Name,
                        "missing static property"
                    )
                    continue
                }
                let hasAccessibleGetter = match.HasGetter &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            match.GetterAccessibility == Accessibility.Public
                    )
                let hasAccessibleSetter = match.HasSetter &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            match.SetterAccessibility == Accessibility.Public
                    )
                if getterIsAbstract && !hasAccessibleGetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        iface.Name,
                        iprop.Name,
                        "getter"
                    )
                }
                if setterIsAbstract && !hasAccessibleSetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        iface.Name,
                        iprop.Name,
                        "setter"
                    )
                }
            }
        }
    }

    /// Issues #4618 / #4620: verifies that [`structSymbol`](paramref) satisfies
    /// every static-virtual method, property and event slot across the
    /// imported CLR interface closure, using the same resolution predicates as
    /// (cref:Emit.InterfaceImplEmitter.EmitClrStaticVirtualMethodImpls).
    private func VerifyClrStaticVirtualImplementations(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return
        }
        let closure = EnumerateClrInterfaceClosure(structSymbol).ToList()
        for (symbolicIface, concreteIface) in closure {
            var openIface Type? = nil
            var symbolicArgs = default(ImmutableArray[TypeSymbol])
            if symbolicIface != nil &&
                !MemberLookup.TryGetSymbolicClrGenericInterface(symbolicIface, out openIface, out symbolicArgs) {
                continue
            }
            let slotOwner Type? = if symbolicIface != nil {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(symbolicIface, out var symClr) {
                    symClr
                } else {
                    nil
                }
            } else {
                concreteIface
            }
            if slotOwner == nil {
                continue
            }
            let slotOwnerSymbol = symbolicIface ??
                TypeSymbol.FromClrTypeWithoutNullability(slotOwner, NullabilityFreeReason.TypeStructure)
            let interfaceName = if symbolicIface != nil {
                SymbolDisplay.ToTypeDisplayString(symbolicIface)
            } else {
                SymbolDisplay.ToTypeDisplayString(slotOwner)
            }
            let satisfiedByBase = BaseImplementsClrInterface(structSymbol, slotOwnerSymbol)
            for slot in ClrTypeUtilities.SafeGetMethods(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if !slot.IsVirtual || IsClrStaticPropertyOrEventAccessor(slotOwner, slot) {
                    continue
                }
                let openSlot = if openIface == nil {
                    default(MethodInfo?)
                } else {
                    FindOpenStaticSlotForMethod(openIface, slot)
                }
                if openIface != nil && openSlot == nil {
                    continue
                }
                let contractSlot = openSlot ?? slot
                if TryFindClrStaticVirtualMethodImplementation(
                    structSymbol,
                    slotOwnerSymbol,
                    slot,
                    openIface,
                    symbolicArgs,
                    out _,
                    out var effectiveImplementation,
                    out _,
                    out var hasStaticNameMatch
                ) {
                    if !effectiveImplementation.HasExplicitInterfaceClause {
                        ReportUnsupportedClrInterfaceMethod(
                            effectiveImplementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            contractSlot
                        )
                    }
                    ValidateUnscopedRefContract(
                        effectiveImplementation,
                        enforceContract: true,
                        RefCapabilities.HasUnscopedRef(contractSlot),
                        "implemented member '$interfaceName.${slot.Name}'"
                    )
                    ValidateUnscopedRefParameterContracts(
                        effectiveImplementation,
                        contractSlot,
                        "implemented member '$interfaceName.${slot.Name}'"
                    )
                    continue
                }
                if !IsClrInterfaceSlotAbstractInClosure(closure, slotOwnerSymbol, slotOwner, slot) || satisfiedByBase {
                    continue
                }
                var reportedNonStatic = false
                if !hasStaticNameMatch {
                    for instCandidate in structSymbol.GetMethodsIncludingInherited(slot.Name) {
                        if !instCandidate.IsStatic {
                            Diagnostics.ReportNonStaticMemberForStaticVirtualSlot(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                slot.Name
                            )
                            reportedNonStatic = true
                            break
                        }
                    }
                }
                if !reportedNonStatic {
                    Diagnostics.ReportStaticVirtualInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        interfaceName,
                        FormatClrMethodSignature(contractSlot)
                    )
                }
            }
            for slotProperty in ClrTypeUtilities.SafeGetProperties(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                let slotGetter MethodInfo? = if slotProperty.GetMethod is {IsVirtual: true} virtualGetter {
                    virtualGetter
                } else {
                    default(MethodInfo?)
                }
                let slotSetter MethodInfo? = if slotProperty.SetMethod is {IsVirtual: true} virtualSetter {
                    virtualSetter
                } else {
                    default(MethodInfo?)
                }
                if slotGetter == nil && slotSetter == nil {
                    continue
                }
                let requiresGetter = IsClrInterfaceSlotAbstractInClosure(
                    closure,
                    slotOwnerSymbol,
                    slotOwner,
                    slotGetter
                ) &&
                    !satisfiedByBase
                let requiresSetter = IsClrInterfaceSlotAbstractInClosure(
                    closure,
                    slotOwnerSymbol,
                    slotOwner,
                    slotSetter
                ) &&
                    !satisfiedByBase
                if !TryFindClrStaticVirtualPropertyImplementation(
                    structSymbol,
                    slotOwnerSymbol,
                    slotProperty,
                    out var implProp,
                    out var declaringType
                ) {
                    if requiresGetter || requiresSetter {
                        Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol.Name,
                            interfaceName,
                            slotProperty.Name,
                            "missing static property"
                        )
                    }
                    continue
                }
                if !implProp.HasExplicitInterfaceClause {
                    ReportUnsupportedClrInterfaceProperty(
                        implProp.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                        slotProperty,
                        implProp.HasGetter,
                        implProp.HasSetter
                    )
                }
                ValidateUnscopedRefPropertyContract(
                    implProp,
                    slotGetter,
                    slotSetter,
                    structSymbol,
                    "implemented property '$interfaceName.${slotProperty.Name}'",
                    enforceInterfaceContract: true
                )
                let hasAccessibleGetter = implProp.HasGetter &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implProp.GetterAccessibility == Accessibility.Public
                    )
                let hasAccessibleSetter = implProp.HasSetter &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implProp.SetterAccessibility == Accessibility.Public
                    )
                if requiresGetter && !hasAccessibleGetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        interfaceName,
                        slotProperty.Name,
                        "getter"
                    )
                }
                if requiresSetter && !hasAccessibleSetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        interfaceName,
                        slotProperty.Name,
                        "setter"
                    )
                } else if slotSetter != nil && hasAccessibleSetter {
                    ReportClrInterfacePropertySetterKindMismatchIfNeeded(
                        syntax,
                        structSymbol,
                        interfaceName,
                        slotProperty.Name,
                        slotSetter,
                        implProp
                    )
                }
            }
            for slotEvent in ClrTypeUtilities.SafeGetEvents(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                let slotAdd MethodInfo? = if slotEvent.AddMethod is {IsVirtual: true} virtualAdd {
                    virtualAdd
                } else {
                    default(MethodInfo?)
                }
                let slotRemove MethodInfo? = if slotEvent.RemoveMethod is {IsVirtual: true} virtualRemove {
                    virtualRemove
                } else {
                    default(MethodInfo?)
                }
                if slotAdd == nil && slotRemove == nil {
                    continue
                }
                let isRequired = (
                    IsClrInterfaceSlotAbstractInClosure(closure, slotOwnerSymbol, slotOwner, slotAdd) ||
                        IsClrInterfaceSlotAbstractInClosure(closure, slotOwnerSymbol, slotOwner, slotRemove)
                ) &&
                    !satisfiedByBase
                if !isRequired {
                    continue
                }
                if !TryFindClrStaticVirtualEventImplementation(
                    structSymbol,
                    slotOwnerSymbol,
                    slotEvent,
                    out var implEvent,
                    out _
                ) {
                    Diagnostics.ReportStaticVirtualInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        interfaceName,
                        slotEvent.Name
                    )
                } else if !implEvent.HasExplicitInterfaceClause {
                    ReportUnsupportedClrInterfaceEvent(
                        implEvent.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                        slotEvent
                    )
                }
            }
        }
    }

    /// ADR-0085 / issue #726: builds a stable signature key for an interface
    /// method (used to detect diamond conflicts across multiple interfaces).
    /// The key is "Name(P0, P1, …)" using the parameter type names from the
    /// callable shape (which strips the implicit `this`).
    private func BuildInterfaceMethodSignatureKey(method FunctionSymbol) string {
        let sb = StringBuilder()
        sb.Append(method.Name)
        sb.Append('(')
        let parameters = GetCallableParameters(method)
        for var i = 0; i < parameters.Length; i++ {
            if i > 0 {
                sb.Append(',')
            }
            sb.Append(parameters[i].Type?.Name ?? "?")
        }
        sb.Append(')')
        return sb.ToString()
    }

    // Issue #525: verify CLR interfaces declared in the base-type clause.
    // Walks each public member on the imported interface. Existing
    // implementations are contract-checked even for default members; only a
    // missing abstract member reports through the GS0187 channel.
    private func VerifyClrInterfaceImplementations(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return
        }
        VerifyHandleBackedStaticVirtualClrInterfaces(syntax, structSymbol)
        for ifaceSym in structSymbol.ImplementedClrInterfaces {
            let interfaceName = SymbolDisplay.ToTypeDisplayString(ifaceSym)
            if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                ifaceSym,
                out var ifaceDef,
                out var ifaceArgs,
                out var imageSet
            ) {
                VerifyHandleBackedClrInterface(
                    syntax,
                    structSymbol,
                    ifaceSym,
                    ifaceDef,
                    ifaceArgs,
                    imageSet,
                    interfaceName
                )
                continue
            }
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(ifaceSym, out var clrIface) {
                continue
            }
            // Issue #949: a CLR generic interface closed over a user-defined G#
            // type (e.g. the self-referential `class Shape : IEquatable[Shape]`)
            // is represented with a type-erased ClrType (`IEquatable<object>`)
            // but carries the real symbolic arguments. Verify against the OPEN
            // definition's members with those arguments substituted in, so the
            // contract demands `Equals(Shape)` rather than `Equals(object)`.
            if MemberLookup.TryGetSymbolicClrGenericInterface(ifaceSym, out var openDefinition, out var symbolicArgs) {
                VerifySymbolicClrGenericInterface(
                    syntax,
                    structSymbol,
                    ifaceSym,
                    openDefinition,
                    symbolicArgs,
                    interfaceName
                )
                continue
            }
            // Issue #4593: re-listing an interface the imported base already
            // implements leaves every slot satisfied by the inherited mapping.
            let satisfiedByImportedBase = ImportedBaseImplementsClrInterface(structSymbol, ifaceSym)
            // Methods excluding property/event accessors (those are validated
            // through their owning property / event below).
            for clrMethod in clrIface.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                if clrMethod.IsSpecialName {
                    continue
                }
                VerifyClrInterfaceMember(
                    isRequired: clrMethod.IsAbstract && !satisfiedByImportedBase,
                    findImplementation: () -> FindClrInterfaceMethodImplementation(
                        structSymbol,
                        ifaceSym,
                        clrMethod,
                        () -> MemberLookup.FindMatchingMethodForClrSignature(structSymbol, clrMethod)
                    ),
                    validateImplementation: (implementation FunctionSymbol) -> {
                        if !implementation.HasExplicitInterfaceClause {
                            ReportUnsupportedClrInterfaceMethod(
                                implementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                clrMethod
                            )
                        }
                        ValidateUnscopedRefContract(
                            implementation,
                            enforceContract: true,
                            RefCapabilities.HasUnscopedRef(clrMethod),
                            "implemented member '$interfaceName.${clrMethod.Name}'"
                        )
                        ValidateUnscopedRefParameterContracts(
                            implementation,
                            clrMethod,
                            "implemented member '$interfaceName.${clrMethod.Name}'"
                        )
                    },
                    reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        interfaceName,
                        FormatClrMethodSignature(clrMethod)
                    )
                )
            }
            // Properties.
            for clrProp in clrIface.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                let requiresGetter = clrProp.GetMethod?.IsAbstract == true
                let requiresSetter = clrProp.SetMethod?.IsAbstract == true
                let isRequired = requiresGetter || requiresSetter
                // A field-backed re-mapping (#573/#606) still applies when the
                // imported base satisfies the slot; only the GS0187 is waived.
                VerifyClrInterfaceMember(
                    isRequired && !satisfiedByImportedBase,
                    findImplementation: () -> FindClrInterfacePropertyImplementationOrField(
                        structSymbol,
                        ifaceSym,
                        clrProp,
                        clrProp.GetMethod,
                        clrProp.SetMethod,
                        ImmutableArray[TypeSymbol].Empty,
                        requiresSetter,
                        isRequired
                    ),
                    validateImplementation: (implProp PropertySymbol) -> {
                        if !implProp.HasExplicitInterfaceClause {
                            ReportUnsupportedClrInterfaceProperty(
                                implProp.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                clrProp,
                                implProp.HasGetter,
                                implProp.HasSetter
                            )
                        }
                        ValidateUnscopedRefPropertyContract(
                            implProp,
                            clrProp.GetMethod,
                            clrProp.SetMethod,
                            structSymbol,
                            "implemented property '$interfaceName.${clrProp.Name}'",
                            enforceInterfaceContract: true
                        )
                        if requiresGetter && !implProp.HasGetter {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                clrProp.Name + " (getter)"
                            )
                        }
                        if requiresSetter && !implProp.HasSetter {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                clrProp.Name + " (setter)"
                            )
                        } else if requiresSetter {
                            ReportClrInterfacePropertySetterKindMismatchIfNeeded(
                                syntax,
                                structSymbol,
                                interfaceName,
                                clrProp.Name,
                                Invariant.Required(
                                    clrProp.SetMethod,
                                    "an interface property requiring a setter has a setter",
                                    expression: "clrProp.SetMethod"
                                ),
                                implProp
                            )
                        }
                    },
                    reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol,
                        interfaceName,
                        clrProp.Name
                    )
                )
            }
        }
    }

    // Issue #985: a CLR interface in the base clause may inherit other
    // interfaces whose abstract members are NOT enumerated by the
    // direct-interface walk above (e.g. `IEnumerable[T]` inherits the
    // non-generic `IEnumerable.GetEnumerator()`). The resulting type
    // must satisfy those inherited slots too — otherwise the runtime
    // rejects it with a TypeLoadException. Verify them here so a missing
    // bridge (the canonical "only the generic GetEnumerator present"
    // case) surfaces as GS0187 instead of emitting an unloadable type.
    /// Issue #985: verifies that the type satisfies every abstract method slot
    /// contributed by interfaces that its declared CLR interfaces transitively
    /// inherit. The direct-interface walks
    /// ((cref:VerifyClrInterfaceImplementations) /
    /// (cref:VerifySymbolicClrGenericInterface)) only enumerate the
    /// declared interface's OWN members, so an inherited slot such as the
    /// non-generic `IEnumerable.GetEnumerator()` reached through
    /// `IEnumerable[T]` would otherwise go unverified and the emitter would
    /// produce a type the runtime cannot load. A satisfying method may be the
    /// covariant-return bridge accepted by
    /// (cref:MemberLookup.TryResolveCovariantInterfaceBridge).
    private func VerifyInheritedClrInterfaceSlots(syntax StructDeclarationSyntax, structSymbol StructSymbol) {
        if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return
        }
        let reported = HashSet[string](StringComparer.Ordinal)
        for ifaceSym in structSymbol.ImplementedClrInterfaces {
            for slot in MemberLookup.EnumerateClrInterfaceSlots(ifaceSym, includeDefaultMethods: true) {
                if !slot.IsInherited {
                    // The declared interface's own members are checked by the
                    // direct-interface walks; only inherited slots are new here.
                    continue
                }
                let declaringType Type? = slot.Method.DeclaringType
                let slotKey = (declaringType?.FullName ?? declaringType?.Name ?? string.Empty) +
                    "::" +
                    MemberLookup.FormatClrSlotSignature(slot.Method)
                let interfaceName = if declaringType == nil {
                    "interface"
                } else {
                    SymbolDisplay.ToTypeDisplayString(declaringType)
                }
                VerifyClrInterfaceMember(
                    isRequired: slot.Method.IsAbstract &&
                        !ImportedBaseImplementsClrInterface(structSymbol, slot.SlotOwner),
                    findImplementation: () -> FindClrInterfaceMethodImplementation(structSymbol, slot),
                    validateImplementation: (implementation FunctionSymbol) -> {
                        if !implementation.HasExplicitInterfaceClause {
                            ReportUnsupportedClrInterfaceMethod(
                                implementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                slot.Method
                            )
                        }
                        ValidateUnscopedRefContract(
                            implementation,
                            enforceContract: true,
                            RefCapabilities.HasUnscopedRef(slot.Method),
                            "implemented member '$slotKey'"
                        )
                        ValidateUnscopedRefParameterContracts(
                            implementation,
                            slot.Method,
                            "implemented member '$slotKey'"
                        )
                    },
                    reportMissing: () -> {
                        if reported.Add(slotKey) {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                FormatClrMethodSignature(slot.Method)
                            )
                        }
                    }
                )
            }
            for slot in MemberLookup.EnumerateClrInterfacePropertySlots(ifaceSym) {
                if !slot.IsInherited {
                    continue
                }
                let property = slot.Property
                let declaringType Type? = property.DeclaringType
                let interfaceName = if declaringType == nil {
                    "interface"
                } else {
                    SymbolDisplay.ToTypeDisplayString(declaringType)
                }
                let slotKey = (declaringType?.FullName ?? declaringType?.Name ?? string.Empty) +
                    "::" +
                    property.Name +
                    "::" +
                    (
                        if property.GetMethod == nil {
                            string.Empty
                        } else {
                            MemberLookup.FormatClrSlotSignature(property.GetMethod!!)
                        }
                    ) +
                    "::" +
                    (
                        if property.SetMethod == nil {
                            string.Empty
                        } else {
                            MemberLookup.FormatClrSlotSignature(property.SetMethod!!)
                        }
                    )
                let requiresGetter = property.GetMethod?.IsAbstract == true
                let requiresSetter = property.SetMethod?.IsAbstract == true
                let isRequired = requiresGetter || requiresSetter
                VerifyClrInterfaceMember(
                    isRequired && !ImportedBaseImplementsClrInterface(structSymbol, slot.SlotOwner),
                    findImplementation: () -> FindClrInterfacePropertyImplementationOrField(
                        structSymbol,
                        slot.SlotOwner,
                        property,
                        property.GetMethod,
                        property.SetMethod,
                        slot.SymbolicArgs,
                        requiresSetter,
                        isRequired
                    ),
                    validateImplementation: (implementation PropertySymbol) -> {
                        if !implementation.HasExplicitInterfaceClause {
                            ReportUnsupportedClrInterfaceProperty(
                                implementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                                property,
                                implementation.HasGetter,
                                implementation.HasSetter
                            )
                        }
                        ValidateUnscopedRefPropertyContract(
                            implementation,
                            property.GetMethod,
                            property.SetMethod,
                            structSymbol,
                            "implemented property '$interfaceName.${property.Name}'",
                            enforceInterfaceContract: true
                        )
                        if requiresGetter && !implementation.HasGetter {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                property.Name + " (getter)"
                            )
                        }
                        if requiresSetter && !implementation.HasSetter {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                property.Name + " (setter)"
                            )
                        } else if requiresSetter {
                            ReportClrInterfacePropertySetterKindMismatchIfNeeded(
                                syntax,
                                structSymbol,
                                interfaceName,
                                property.Name,
                                Invariant.Required(
                                    property.SetMethod,
                                    "an interface property requiring a setter has a setter",
                                    expression: "property.SetMethod"
                                ),
                                implementation
                            )
                        }
                    },
                    reportMissing: () -> {
                        if reported.Add(slotKey) {
                            Diagnostics.ReportInterfaceMethodNotImplemented(
                                syntax.Identifier.Location,
                                structSymbol,
                                interfaceName,
                                property.Name
                            )
                        }
                    }
                )
            }
        }
    }

    private func VerifyReimplementedGenericMethodConstraints(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol
    ) {
        if !structSymbol.IsClass || (structSymbol.BaseClass == nil && structSymbol.ImportedBaseType == nil) {
            return
        }
        for iface in structSymbol.Interfaces {
            let sourceOrigin = FindNearestSourceInterfaceOrigin(structSymbol.BaseClass, iface)
            if sourceOrigin == nil {
                continue
            }
            for slot in iface.Methods {
                if slot.TypeParameters.IsDefaultOrEmpty {
                    continue
                }
                if !TryFindReimplementedInterfaceMethod(
                    structSymbol,
                    iface,
                    slot,
                    sourceOrigin,
                    out var impl,
                    out var declaringType,
                    requireCompatibleConstraints: false
                ) {
                    continue
                }
                if TryFindUnsatisfiedUserGenericConstraint(
                    impl,
                    declaringType,
                    iface,
                    slot,
                    out var slotParamName,
                    out var candParamName,
                    out var missingConstraint
                ) {
                    Diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                        syntax.Identifier.Location,
                        slotParamName,
                        candParamName,
                        missingConstraint
                    )
                }
            }
        }
        if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return
        }
        for (symbolicIface, concreteIface, annotatedIface) in EnumerateAnnotatedClrInterfaceClosure(structSymbol) {
            var openIface Type? = nil
            var symbolicArgs = default(ImmutableArray[TypeSymbol])
            if symbolicIface != nil &&
                !MemberLookup.TryGetSymbolicClrGenericInterface(symbolicIface, out openIface, out symbolicArgs) {
                continue
            }
            let slotOwner Type? = if symbolicIface != nil {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(symbolicIface, out var symClr) {
                    symClr
                } else {
                    nil
                }
            } else {
                concreteIface
            }
            if slotOwner == nil {
                continue
            }
            let slotOwnerSymbol = annotatedIface
            let sourceOrigin = FindNearestSourceClrInterfaceOrigin(structSymbol.BaseClass, slotOwnerSymbol)
            if sourceOrigin == nil && !BaseImplementsClrInterface(structSymbol, slotOwnerSymbol) {
                continue
            }
            for slot in ClrTypeUtilities.SafeGetMethods(
                slotOwner,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
            ) {
                if slot.IsSpecialName || !slot.IsGenericMethodDefinition {
                    continue
                }
                let openSlot MethodInfo? = if openIface != nil {
                    FindOpenInstanceSlotForMethod(openIface, slot)
                } else {
                    default(MethodInfo?)
                }
                if !TryFindReimplementedClrInterfaceMethod(
                    structSymbol,
                    slotOwnerSymbol,
                    slot,
                    openSlot,
                    symbolicArgs,
                    sourceOrigin,
                    out var sourceImpl,
                    out var sourceDeclaringType,
                    out var importedImpl,
                    out var importedDeclaringType,
                    requireCompatibleConstraints: false
                ) {
                    continue
                }
                if importedImpl != nil && importedDeclaringType != nil {
                    if TryFindUnsatisfiedImportedGenericConstraint(
                        importedImpl,
                        importedDeclaringType,
                        slot,
                        slotOwnerSymbol,
                        out var slotParamName,
                        out var candParamName,
                        out var missingConstraint
                    ) {
                        Diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                            syntax.Identifier.Location,
                            slotParamName,
                            candParamName,
                            missingConstraint
                        )
                    }
                } else if sourceImpl != nil && sourceDeclaringType != nil {
                    if TryFindUnsatisfiedSourceForClrGenericConstraint(
                        sourceImpl,
                        sourceDeclaringType,
                        slot,
                        slotOwnerSymbol,
                        out var slotParamName,
                        out var candParamName,
                        out var missingConstraint
                    ) {
                        Diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                            syntax.Identifier.Location,
                            slotParamName,
                            candParamName,
                            missingConstraint
                        )
                    }
                }
            }
        }
        VerifyHandleBackedReimplementedGenericMethodConstraints(syntax, structSymbol)
    }

    private func VerifyHandleBackedReimplementedGenericMethodConstraints(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol
    ) {
        for slotOwnerSymbol in EnumerateHandleBackedClrInterfaceClosure(structSymbol) {
            if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                slotOwnerSymbol,
                out var slotOwnerDef,
                out var slotOwnerArgs,
                out var imageSet
            ) ||
                !slotOwnerDef.IsInterface {
                continue
            }
            let sourceOrigin = FindNearestSourceClrInterfaceOrigin(structSymbol.BaseClass, slotOwnerSymbol)
            if sourceOrigin == nil && !BaseImplementsClrInterface(structSymbol, slotOwnerSymbol) {
                continue
            }
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, slotOwnerSymbol)
            for slot in slotOwnerDef.Methods {
                if (slot.Flags & MethodAttributes.SpecialName) != 0 ||
                    (slot.Flags & MethodAttributes.Static) != 0 ||
                    (slot.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    slot.GenericParameters.Parameters.IsEmpty {
                    continue
                }
                if !TryFindReimplementedHandleBackedInterfaceMethod(
                    structSymbol,
                    slotOwnerSymbol,
                    slot,
                    slotOwnerArgs,
                    imageSet,
                    context,
                    sourceOrigin,
                    out var sourceImpl,
                    out var sourceDeclaringType,
                    out var metaImpl,
                    out var metaDeclaringType
                ) {
                    continue
                }
                if metaImpl != nil && metaDeclaringType != nil {
                    if TryFindUnsatisfiedMetadataForMetadataGenericConstraint(
                        metaImpl,
                        metaDeclaringType,
                        slot,
                        slotOwnerArgs,
                        imageSet,
                        context,
                        out var slotParamName,
                        out var candParamName,
                        out var missingConstraint
                    ) {
                        Diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                            syntax.Identifier.Location,
                            slotParamName,
                            candParamName,
                            missingConstraint
                        )
                    }
                } else if sourceImpl != nil && sourceDeclaringType != nil {
                    if TryFindUnsatisfiedSourceForMetadataGenericConstraint(
                        sourceImpl,
                        sourceDeclaringType,
                        slot,
                        slotOwnerArgs,
                        imageSet,
                        context,
                        out var slotParamName,
                        out var candParamName,
                        out var missingConstraint
                    ) {
                        Diagnostics.ReportTypeParameterDoesNotForwardConstraint(
                            syntax.Identifier.Location,
                            slotParamName,
                            candParamName,
                            missingConstraint
                        )
                    }
                }
            }
        }
    }

    private func TryFindReimplementedHandleBackedInterfaceMethod(
        structSymbol StructSymbol,
        slotOwnerSymbol TypeSymbol,
        slot MetadataMethodSymbol,
        slotOwnerArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        sourceOrigin StructSymbol?,
        out sourceImpl FunctionSymbol?,
        out sourceDeclaringType StructSymbol?,
        out metaImpl MetadataMethodSymbol?,
        out metaDeclaringType TypeSymbol?
    ) bool {
        sourceImpl = nil
        sourceDeclaringType = nil
        metaImpl = nil
        metaDeclaringType = nil
        for candidate in structSymbol.Methods {
            if candidate.HasExplicitInterfaceClause &&
                candidate.ExplicitInterfaceSlotContainingType is {} owner &&
                ExactInterfaceTypeMatches(owner, slotOwnerSymbol) &&
                SourceMethodMatchesMetadataInterfaceSlot(candidate, slot, slotOwnerArgs, imageSet, context) {
                return false
            }
        }
        let originDef = sourceOrigin?.Definition ?? sourceOrigin
        for current in structSymbol.GetHierarchy() {
            if originDef != nil && object.ReferenceEquals(current.Definition ?? current, originDef) {
                break
            }
            for rawCandidate in current.Methods {
                if !MemberLookup.IsImplicitInterfaceImplementationCandidate(rawCandidate) ||
                    rawCandidate.ExplicitInterfaceSlotContainingType != nil ||
                    (
                        !object.ReferenceEquals(current, structSymbol) &&
                            rawCandidate.Accessibility != Accessibility.Public
                    ) ||
                    !IsOverrideIntroducedBelowOrigin(rawCandidate, structSymbol, sourceOrigin, importedOrigin: nil) {
                    continue
                }
                let candidate = SubstituteInstanceMethodForOwner(current, rawCandidate)
                if SourceMethodMatchesMetadataInterfaceSlot(candidate, slot, slotOwnerArgs, imageSet, context) {
                    sourceImpl = candidate
                    sourceDeclaringType = current
                    return true
                }
            }
        }
        if sourceOrigin != nil {
            return false
        }
        let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
        if importedBase == nil || !DeclarationBinderHandleQueries.TryGetMetadataDefinition(importedBase, out _) {
            return false
        }
        let baseCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        let importedOrigin = FindHandleBackedInterfaceOriginType(imageSet, importedBase, slotOwnerSymbol, baseCtx)
        if importedOrigin == nil {
            return false
        }
        let (slotRawReturn, slotParams) = MetadataNullability.ApplyMethodSignature(slot, slotOwnerArgs, context)
        let slotReturnRef = DeclarationBinderHandleQueries.GetMetadataMethodReturnRefKind(slot, slotRawReturn)
        let slotReturnType = DeclarationBinderHandleQueries.PeelMetadataByRef(slotRawReturn)
        let slotArity = slot.GenericParameters.Parameters.Length
        var walk TypeSymbol? = importedBase
        var depth = 0
        while walk != nil &&
            depth < 64 &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                walk,
                out var walkDef,
                out var walkArgs,
                out _
            ) &&
            !MetadataTypeSymbolQueries.AreSameDefinition(walkDef, importedOrigin) {
            for candidate in walkDef.GetMethods(slot.Name) {
                if (candidate.Flags & MethodAttributes.SpecialName) != 0 ||
                    (candidate.Flags & MethodAttributes.Static) != 0 ||
                    (candidate.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                    candidate.GenericParameters.Parameters.Length != slotArity {
                    continue
                }
                if !IsMetadataMethodIntroducedBelowOrigin(imageSet, candidate, walkDef, importedOrigin, baseCtx) {
                    continue
                }
                let (candRawReturn, candParams) = MetadataNullability.ApplyMethodSignature(candidate, walkArgs, baseCtx)
                if candParams.Length != slotParams.Length ||
                    DeclarationBinderHandleQueries.GetMetadataMethodReturnRefKind(
                        candidate,
                        candRawReturn
                    ) != slotReturnRef {
                    continue
                }
                var typeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
                if slotArity > 0 {
                    typeParamMap = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
                    for var i = 0; i < slotArity; i++ {
                        typeParamMap[slot.GenericParameters.Parameters[i]] = candidate.GenericParameters.Parameters[i]
                    }
                }
                if !ConformanceSignaturesEquivalent(
                    DeclarationBinderHandleQueries.PeelMetadataByRef(candRawReturn),
                    slotReturnType,
                    typeParamMap
                ) {
                    continue
                }
                var allParamsMatch = true
                for var i = 0; i < slotParams.Length; i++ {
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(candParams[i]),
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(slotParams[i])
                    ) ||
                        !ConformanceSignaturesEquivalent(
                            DeclarationBinderHandleQueries.PeelMetadataByRef(candParams[i].Type),
                            DeclarationBinderHandleQueries.PeelMetadataByRef(slotParams[i].Type),
                            typeParamMap
                        ) {
                        allParamsMatch = false
                        break
                    }
                }
                if allParamsMatch {
                    metaImpl = candidate
                    metaDeclaringType = walk
                    return true
                }
            }
            walk = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, walk, baseCtx)
            depth++
        }
        return false
    }

    private func FindHandleBackedInterfaceOriginType(
        imageSet ReferenceImageSet,
        importedBase TypeSymbol,
        slotOwner TypeSymbol,
        context CompilationImportContext
    ) MetadataTypeSymbol? {
        if !ClrTypeImplementsInterface(importedBase, slotOwner) {
            return nil
        }
        var current TypeSymbol? = importedBase
        var fallback MetadataTypeSymbol? = nil
        var depth = 0
        while current != nil &&
            depth < 64 &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinition(current, out var curDef) {
            for rel in MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(imageSet, current, context) {
                if ExactInterfaceTypeMatches(rel, slotOwner) || ClrTypeImplementsInterface(rel, slotOwner) {
                    return curDef
                }
            }
            let nextBase = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
            if nextBase == nil || !ClrTypeImplementsInterface(nextBase, slotOwner) {
                fallback = curDef
                break
            }
            current = nextBase
            depth++
        }
        return fallback
    }

    private func IsMetadataMethodIntroducedBelowOrigin(
        imageSet ReferenceImageSet,
        candidate MetadataMethodSymbol,
        declaringDef MetadataTypeSymbol,
        originDef MetadataTypeSymbol,
        context CompilationImportContext
    ) bool {
        if MetadataTypeSymbolQueries.AreSameDefinition(declaringDef, originDef) {
            return false
        }
        let baseSlot = MetadataOverrideSlots.GetVirtualBaseSlot(imageSet, candidate, context)
        let introducedDef = baseSlot.Owner
        if MetadataTypeSymbolQueries.AreSameDefinition(introducedDef, originDef) {
            return false
        }
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        visited.Add(introducedDef)
        var walk TypeSymbol? = introducedDef.BaseType
        while walk != nil &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinition(walk, out var walkDef) &&
            visited.Add(walkDef) {
            if MetadataTypeSymbolQueries.AreSameDefinition(walkDef, originDef) {
                return true
            }
            walk = walkDef.BaseType
        }
        return false
    }

    private func TryFindUnsatisfiedSourceForMetadataGenericConstraint(
        candidate FunctionSymbol,
        declaringType StructSymbol,
        slot MetadataMethodSymbol,
        slotOwnerArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        out slotParamName string,
        out candidateParamName string,
        out missingConstraint string
    ) bool {
        slotParamName = string.Empty
        candidateParamName = string.Empty
        missingConstraint = string.Empty
        let slotParams = slot.GenericParameters.Parameters
        if candidate.TypeParameters.IsDefaultOrEmpty ||
            slotParams.IsEmpty ||
            candidate.TypeParameters.Length != slotParams.Length {
            return false
        }
        for var i = 0; i < slotParams.Length; i++ {
            let candTp = candidate.TypeParameters[i]
            let slotTp = slotParams[i]
            let slotAttrs = slot.GenericParameters.Attributes[i]
            let slotBounds = DeclarationBinderHandleQueries.GetMetadataMethodParamConstraintBounds(
                slot,
                i,
                slotOwnerArgs,
                imageSet,
                context
            )
            let slotNullState = DeclarationBinderHandleQueries.GetMetadataMethodParamNullabilityState(slot, i)
            let slotHasUnmanaged = DeclarationBinderHandleQueries.HasMetadataMethodParamUnmanagedConstraint(slot, i)
            let slotHasNotNull = DeclarationBinderHandleQueries.HasMetadataMethodParamNotNullConstraint(slot, i)
            let slotProvesNotNull = (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 ||
                slotHasUnmanaged ||
                slotHasNotNull ||
                (
                    (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                        slotNullState == ClrNullabilityState.NotAnnotated
                ) ||
                SlotBoundsProveNotNull(slotBounds)
            let slotAllowsObliviousNonNullClass = (
                (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                    slotNullState == ClrNullabilityState.Oblivious
            ) ||
                MetadataBoundsAllowObliviousNonNullClass(slotBounds)

            if (slotAttrs & GenericParameterAttributes.AllowByRefLike) != 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "allows ref struct"
                return true
            }
            if candTp.HasUnmanagedConstraint && !slotHasUnmanaged {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "unmanaged"
                return true
            }
            if candTp.HasValueTypeConstraint &&
                (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "struct"
                return true
            }
            if candTp.HasReferenceTypeConstraint {
                let slotHasRef = (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                    SlotBoundsImplyReferenceType(slotBounds)
                let candRequiresNonNullClass = !candTp.HasNullableReferenceTypeConstraint
                let slotSatisfiesNonNullClass = slotProvesNotNull || slotAllowsObliviousNonNullClass
                if !slotHasRef || (candRequiresNonNullClass && !slotSatisfiesNonNullClass) {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "class"
                    return true
                }
            }
            if candTp.HasNotNullConstraint && !slotProvesNotNull {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "notnull"
                return true
            }
            if candTp.HasDefaultConstructorConstraint &&
                (
                    slotAttrs & (
                        GenericParameterAttributes.DefaultConstructorConstraint |
                        GenericParameterAttributes.NotNullableValueTypeConstraint
                    )
                ) == 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "new()"
                return true
            }
            if candTp.ConstraintReferenceType is {} rawBound {
                let projectedBound = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                    declaringType,
                    rawBound
                )
                if !SlotBoundsSatisfyBound(slotBounds, projectedBound, slotProvesNotNull) {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = SymbolDisplay.ToTypeDisplayString(projectedBound)
                    return true
                }
            }
        }
        return false
    }

    private func TryFindUnsatisfiedMetadataForMetadataGenericConstraint(
        candidate MetadataMethodSymbol,
        candidateOwner TypeSymbol,
        slot MetadataMethodSymbol,
        slotOwnerArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        out slotParamName string,
        out candidateParamName string,
        out missingConstraint string
    ) bool {
        slotParamName = string.Empty
        candidateParamName = string.Empty
        missingConstraint = string.Empty
        let candParams = candidate.GenericParameters.Parameters
        let slotParams = slot.GenericParameters.Parameters
        if candParams.IsEmpty || slotParams.IsEmpty || candParams.Length != slotParams.Length {
            return false
        }
        let candArgs = if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            candidateOwner,
            out _,
            out var parsedCandArgs,
            out _
        ) {
            parsedCandArgs
        } else {
            ImmutableArray[TypeSymbol].Empty
        }
        let candCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, candidateOwner)
        for var i = 0; i < slotParams.Length; i++ {
            let candTp = candParams[i]
            let slotTp = slotParams[i]
            let candAttrs = candidate.GenericParameters.Attributes[i]
            let slotAttrs = slot.GenericParameters.Attributes[i]
            let candBounds = DeclarationBinderHandleQueries.GetMetadataMethodParamConstraintBounds(
                candidate,
                i,
                candArgs,
                imageSet,
                candCtx
            )
            let slotBounds = DeclarationBinderHandleQueries.GetMetadataMethodParamConstraintBounds(
                slot,
                i,
                slotOwnerArgs,
                imageSet,
                context
            )
            let slotNullState = DeclarationBinderHandleQueries.GetMetadataMethodParamNullabilityState(slot, i)
            let candNullState = DeclarationBinderHandleQueries.GetMetadataMethodParamNullabilityState(candidate, i)
            let slotHasUnmanaged = DeclarationBinderHandleQueries.HasMetadataMethodParamUnmanagedConstraint(slot, i)
            let candHasUnmanaged = DeclarationBinderHandleQueries.HasMetadataMethodParamUnmanagedConstraint(
                candidate,
                i
            )
            let slotHasNotNull = DeclarationBinderHandleQueries.HasMetadataMethodParamNotNullConstraint(slot, i)
            let candHasNotNull = DeclarationBinderHandleQueries.HasMetadataMethodParamNotNullConstraint(candidate, i)
            let slotProvesNotNull = (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 ||
                slotHasUnmanaged ||
                slotHasNotNull ||
                (
                    (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                        slotNullState == ClrNullabilityState.NotAnnotated
                ) ||
                SlotBoundsProveNotNull(slotBounds)
            let slotAllowsObliviousNonNullClass = (
                (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                    slotNullState == ClrNullabilityState.Oblivious
            ) ||
                MetadataBoundsAllowObliviousNonNullClass(slotBounds)

            if (slotAttrs & GenericParameterAttributes.AllowByRefLike) != 0 &&
                (candAttrs & GenericParameterAttributes.AllowByRefLike) == 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "allows ref struct"
                return true
            }
            if candHasUnmanaged && !slotHasUnmanaged {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "unmanaged"
                return true
            }
            if (candAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
                (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "struct"
                return true
            }
            if (candAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
                let slotHasRef = (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                    SlotBoundsImplyReferenceType(slotBounds)
                let candRequiresNonNullClass = candNullState == ClrNullabilityState.NotAnnotated
                let slotSatisfiesNonNullClass = slotProvesNotNull || slotAllowsObliviousNonNullClass
                if !slotHasRef || (candRequiresNonNullClass && !slotSatisfiesNonNullClass) {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "class"
                    return true
                }
            }
            if candHasNotNull && !slotProvesNotNull {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "notnull"
                return true
            }
            if (candAttrs & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                (
                    slotAttrs & (
                        GenericParameterAttributes.DefaultConstructorConstraint |
                        GenericParameterAttributes.NotNullableValueTypeConstraint
                    )
                ) == 0 {
                slotParamName = slotTp.Name
                candidateParamName = candTp.Name
                missingConstraint = "new()"
                return true
            }
            for candBound in candBounds {
                if MetadataTypeSymbolQueries.HasFullName(candBound, "System.ValueType") &&
                    (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                    continue
                }
                if !SlotBoundsSatisfyBound(slotBounds, candBound, slotProvesNotNull) {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = SymbolDisplay.ToTypeDisplayString(candBound)
                    return true
                }
            }
        }
        return false
    }

    private func MetadataBoundsAllowObliviousNonNullClass(bounds ImmutableArray[TypeSymbol]) bool {
        for bound in bounds {
            if bound.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                TypeBoundImpliesNonUniversalReferenceType(bound) {
                return true
            }
        }
        return false
    }

    /// Issue #949: verifies a class against a CLR generic interface that is
    /// closed over at least one user-defined G# type argument (e.g.
    /// `IEquatable[Shape]`, including the self-referential
    /// `class Shape : IEquatable[Shape]`). The interface's `ClrType`
    /// is type-erased (`IEquatable<object>`), so the contract is
    /// checked against the OPEN definition's members with the symbolic
    /// arguments substituted in — the class must provide `Equals(Shape)`,
    /// not `Equals(object)`.
    private func VerifySymbolicClrGenericInterface(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        openDefinition Type,
        symbolicArgs ImmutableArray[TypeSymbol],
        interfaceName string
    ) {
        // Issue #4593 / #4613: re-listing an interface the imported base already
        // implements leaves every slot satisfied by the inherited mapping.
        let satisfiedByImportedBase = ImportedBaseImplementsClrInterface(structSymbol, interfaceType)
        for openMethod in openDefinition.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
            if openMethod.IsSpecialName {
                continue
            }
            // C# records implement IEquatable<Self> with the typed Equals
            // overload synthesized by data-type emission.
            if structSymbol.IsData &&
                ClrTypeUtilities.AreSame(openDefinition, typeof(System.IEquatable[_])) &&
                symbolicArgs.Length == 1 &&
                symbolicArgs[0] is StructSymbol equatableSelf &&
                (
                    equatableSelf.EnclosingTypeArguments.IsDefaultOrEmpty ||
                        equatableSelf.EnclosingTypeArguments.SequenceEqual[TypeSymbol](
                            StructSymbol.CollectEnclosingTypeParameters(structSymbol)
                        )
                ) &&
                ConformanceSignaturesEquivalent(
                    equatableSelf,
                    StructSymbol.Construct(
                        structSymbol,
                        structSymbol.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
                    )
                ) &&
                openMethod.Name == "Equals" &&
                openMethod.GetParameters().Length == 1 {
                continue
            }
            let erasedSlot = if !MetadataTypeSymbolQueries.TryGetLegacyClrType(interfaceType, out var ifaceClr) {
                default(MethodInfo?)
            } else {
                FindErasedSlotForOpenMethod(ifaceClr, openMethod)
            }
            VerifyClrInterfaceMember(
                isRequired: openMethod.IsAbstract && !satisfiedByImportedBase,
                findImplementation: () -> FindClrInterfaceMethodImplementation(
                    structSymbol,
                    interfaceType,
                    erasedSlot,
                    () -> MemberLookup.FindMatchingMethodForSymbolicClrInterface(structSymbol, openMethod, symbolicArgs)
                ),
                validateImplementation: (implementation FunctionSymbol) -> {
                    if !implementation.HasExplicitInterfaceClause {
                        ReportUnsupportedClrInterfaceMethod(
                            implementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            openMethod
                        )
                    }
                    ValidateUnscopedRefContract(
                        implementation,
                        enforceContract: true,
                        RefCapabilities.HasUnscopedRef(openMethod),
                        "implemented member '$interfaceName.${openMethod.Name}'"
                    )
                    ValidateUnscopedRefParameterContracts(
                        implementation,
                        openMethod,
                        "implemented member '$interfaceName.${openMethod.Name}'"
                    )
                },
                reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    interfaceName,
                    FormatClrMethodSignature(openMethod)
                )
            )
        }
        for openProp in openDefinition.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
            let hasInterfaceClr = MetadataTypeSymbolQueries.TryGetLegacyClrType(interfaceType, out var ifacePropClr)
            let erasedGetter = if !hasInterfaceClr || openProp.GetMethod == nil {
                default(MethodInfo?)
            } else {
                FindErasedSlotForOpenMethod(ifacePropClr!!, openProp.GetMethod!!)
            }
            let erasedSetter = if !hasInterfaceClr || openProp.SetMethod == nil {
                default(MethodInfo?)
            } else {
                FindErasedSlotForOpenMethod(ifacePropClr!!, openProp.SetMethod!!)
            }
            let requiresGetter = openProp.GetMethod?.IsAbstract == true
            let requiresSetter = openProp.SetMethod?.IsAbstract == true
            let isRequired = requiresGetter || requiresSetter
            VerifyClrInterfaceMember(
                isRequired: isRequired && !satisfiedByImportedBase,
                findImplementation: () -> FindClrInterfacePropertyImplementationOrField(
                    structSymbol,
                    interfaceType,
                    openProp,
                    erasedGetter,
                    erasedSetter,
                    symbolicArgs,
                    requiresSetter,
                    isRequired
                ),
                validateImplementation: (implProp PropertySymbol) -> {
                    if !implProp.HasExplicitInterfaceClause {
                        ReportUnsupportedClrInterfaceProperty(
                            implProp.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            openProp,
                            implProp.HasGetter,
                            implProp.HasSetter
                        )
                    }
                    ValidateUnscopedRefPropertyContract(
                        implProp,
                        openProp.GetMethod,
                        openProp.SetMethod,
                        structSymbol,
                        "implemented property '$interfaceName.${openProp.Name}'",
                        enforceInterfaceContract: true
                    )
                    if requiresGetter && !implProp.HasGetter {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            openProp.Name + " (getter)"
                        )
                    }
                    if requiresSetter && !implProp.HasSetter {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            openProp.Name + " (setter)"
                        )
                    } else if requiresSetter {
                        ReportClrInterfacePropertySetterKindMismatchIfNeeded(
                            syntax,
                            structSymbol,
                            interfaceName,
                            openProp.Name,
                            Invariant.Required(
                                openProp.SetMethod,
                                "an interface property requiring a setter has a setter",
                                expression: "openProp.SetMethod"
                            ),
                            implProp
                        )
                    }
                },
                reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    interfaceName,
                    openProp.Name
                )
            )
        }
    }

    private func ReportClrInterfacePropertySetterKindMismatchIfNeeded(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceName string,
        propertyName string,
        interfaceSetter MethodInfo,
        implementation PropertySymbol
    ) {
        let interfaceIsInitOnly = ImportedTypeSymbol.IsInitOnlySetter(interfaceSetter)
        if interfaceIsInitOnly == implementation.IsInitOnly {
            return
        }
        ReportInterfacePropertySetterKindMismatch(
            syntax,
            structSymbol,
            interfaceName,
            propertyName,
            interfaceIsInitOnly,
            implementation
        )
    }

    private func ReportUnsupportedClrInterfaceMethod(location TextLocation, slot MethodInfo) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            slot,
            out var unsupported,
            checkDeclaringType: false
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedClrInterfaceProperty(
        location TextLocation,
        slot PropertyInfo,
        checkGetter bool,
        checkSetter bool
    ) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
            slot,
            checkGetter,
            checkSetter,
            out var unsupported,
            checkDeclaringType: false
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedClrInterfaceEvent(location TextLocation, slot EventInfo) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedEventFeature(
            slot,
            checkAdd: true,
            checkRemove: true,
            out var unsupported,
            checkDeclaringType: false
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedMetadataInterfaceMethod(location TextLocation, slot MetadataMethodSymbol) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(slot, out var unsupported) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedMetadataInterfaceProperty(
        location TextLocation,
        slot MetadataPropertySymbol,
        checkGetter bool,
        checkSetter bool
    ) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataPropertyFeature(
            slot,
            checkGetter,
            checkSetter,
            out var unsupported
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ReportUnsupportedMetadataInterfaceEvent(location TextLocation, slot MetadataEventSymbol) {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataEventFeature(
            slot,
            checkAdd: true,
            checkRemove: true,
            out var unsupported
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupported.SymbolName,
                unsupported.FeatureName
            )
        }
    }

    private func ResolveHandleBackedExplicitInstanceMethod(
        syntax StructDeclarationSyntax,
        method FunctionSymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetMethods(method.Name) {
            if (slot.Flags & MethodAttributes.SpecialName) != 0 ||
                (slot.Flags & MethodAttributes.Static) != 0 ||
                (slot.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            if !SourceMethodMatchesMetadataInterfaceSlot(method, slot, targetArgs, imageSet, context) {
                continue
            }
            if DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                target,
                slot,
                $scope.References,
                out var bridgedSlot
            ) {
                method.ExplicitInterfaceSlot = bridgedSlot
            }
            method.ExplicitInterfaceSlotContainingType = target
            let interfaceName = SymbolDisplay.ToTypeDisplayString(target)
            ReportUnsupportedMetadataInterfaceMethod(
                method.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot
            )
            ValidateUnscopedRefContract(
                method,
                enforceContract: true,
                DeclarationBinderHandleQueries.HasMetadataUnscopedRef(targetDef.Module, slot.Handle),
                "implemented member '$interfaceName.${slot.Name}'"
            )
            ValidateUnscopedRefMetadataParameterContracts(
                method,
                slot,
                "implemented member '$interfaceName.${slot.Name}'"
            )
            break
        }
    }

    private func ResolveHandleBackedExplicitInstanceProperty(
        syntax StructDeclarationSyntax,
        property PropertySymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetProperties(property.Name) {
            let getter = if !slot.Getter.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Getter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let setter = if !slot.Setter.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Setter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let hasPublicGetter = getter != nil &&
                (getter.Flags & MethodAttributes.Static) == 0 &&
                (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            let hasPublicSetter = setter != nil &&
                (setter.Flags & MethodAttributes.Static) == 0 &&
                (setter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            if (!hasPublicGetter && !hasPublicSetter) ||
                hasPublicGetter != property.HasGetter ||
                hasPublicSetter != property.HasSetter {
                continue
            }
            if !SourcePropertyMatchesMetadataInterfaceSlot(
                property,
                slot,
                getter,
                setter,
                targetArgs,
                imageSet,
                context
            ) {
                continue
            }
            if getter != nil &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    getter,
                    $scope.References,
                    out var bridgedGetter
                ) {
                property.ExplicitInterfaceGetterSlot = bridgedGetter
            }
            if setter != nil &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    setter,
                    $scope.References,
                    out var bridgedSetter
                ) {
                property.ExplicitInterfaceSetterSlot = bridgedSetter
            }
            property.ExplicitInterfaceSlotContainingType = target
            let interfaceName = SymbolDisplay.ToTypeDisplayString(target)
            ReportUnsupportedMetadataInterfaceProperty(
                property.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot,
                property.HasGetter,
                property.HasSetter
            )
            ValidateUnscopedRefMetadataPropertyContract(
                property,
                slot,
                if hasPublicGetter {
                    getter
                } else {
                    nil
                },
                if hasPublicSetter {
                    setter
                } else {
                    nil
                },
                "implemented property '$interfaceName.${slot.Name}'",
                enforceInterfaceContract: true
            )
            break
        }
    }

    private func ResolveHandleBackedExplicitInstanceEvent(
        syntax StructDeclarationSyntax,
        eventSymbol EventSymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetEvents(eventSymbol.Name) {
            let adder = if !slot.Adder.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Adder)
            } else {
                default(MetadataMethodSymbol?)
            }
            let remover = if !slot.Remover.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Remover)
            } else {
                default(MetadataMethodSymbol?)
            }
            let raiser = if !slot.Raiser.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Raiser)
            } else {
                default(MetadataMethodSymbol?)
            }
            let isPublicInstance = (
                adder != nil &&
                    (adder.Flags & MethodAttributes.Static) == 0 &&
                    (adder.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            ) ||
                (
                    remover != nil &&
                        (remover.Flags & MethodAttributes.Static) == 0 &&
                        (remover.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                )
            if !isPublicInstance {
                continue
            }
            let slotHandlerType = MetadataNullability.ApplyEventHandlerType(slot, targetArgs, context)
            if !ConformanceSignaturesEquivalent(eventSymbol.Type, slotHandlerType) {
                continue
            }
            if adder != nil &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    adder,
                    $scope.References,
                    out var bridgedAdder
                ) {
                eventSymbol.ExplicitInterfaceAddSlot = bridgedAdder
            }
            if remover != nil &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    remover,
                    $scope.References,
                    out var bridgedRemover
                ) {
                eventSymbol.ExplicitInterfaceRemoveSlot = bridgedRemover
            }
            if raiser != nil &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    raiser,
                    $scope.References,
                    out var bridgedRaiser
                ) {
                eventSymbol.ExplicitInterfaceRaiseSlot = bridgedRaiser
            }
            eventSymbol.ExplicitInterfaceSlotContainingType = target
            ReportUnsupportedMetadataInterfaceEvent(
                eventSymbol.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot
            )
            break
        }
    }

    private func ResolveHandleBackedExplicitStaticMethod(
        syntax StructDeclarationSyntax,
        method FunctionSymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetMethods(method.Name) {
            if (slot.Flags & MethodAttributes.Static) == 0 ||
                (slot.Flags & MethodAttributes.Virtual) == 0 ||
                DeclarationBinderHandleQueries.IsHandleBackedStaticPropertyOrEventAccessor(targetDef, slot) {
                continue
            }
            if !SourceMethodMatchesMetadataInterfaceSlot(method, slot, targetArgs, imageSet, context) {
                continue
            }
            if DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                target,
                slot,
                $scope.References,
                out var bridgedSlot
            ) {
                method.ExplicitInterfaceSlot = bridgedSlot
            }
            method.ExplicitInterfaceSlotContainingType = target
            let interfaceName = SymbolDisplay.ToTypeDisplayString(target)
            ReportUnsupportedMetadataInterfaceMethod(
                method.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot
            )
            ValidateUnscopedRefContract(
                method,
                enforceContract: true,
                DeclarationBinderHandleQueries.HasMetadataUnscopedRef(targetDef.Module, slot.Handle),
                "implemented member '$interfaceName.${slot.Name}'"
            )
            ValidateUnscopedRefMetadataParameterContracts(
                method,
                slot,
                "implemented member '$interfaceName.${slot.Name}'"
            )
            break
        }
    }

    private func ResolveHandleBackedExplicitStaticProperty(
        syntax StructDeclarationSyntax,
        property PropertySymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetProperties(property.Name) {
            let getter = if !slot.Getter.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Getter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let setter = if !slot.Setter.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Setter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let getterVirtual = getter != nil &&
                (getter.Flags & MethodAttributes.Static) != 0 &&
                (getter.Flags & MethodAttributes.Virtual) != 0
            let setterVirtual = setter != nil &&
                (setter.Flags & MethodAttributes.Static) != 0 &&
                (setter.Flags & MethodAttributes.Virtual) != 0
            if (!property.HasGetter && !property.HasSetter) ||
                (property.HasGetter && !getterVirtual) ||
                (property.HasSetter && !setterVirtual) {
                continue
            }
            if !SourcePropertyMatchesMetadataInterfaceSlot(
                property,
                slot,
                getter,
                setter,
                targetArgs,
                imageSet,
                context
            ) {
                continue
            }
            if getterVirtual &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    getter!!,
                    $scope.References,
                    out var bridgedGetter
                ) {
                property.ExplicitInterfaceGetterSlot = bridgedGetter
            }
            if setterVirtual &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    setter!!,
                    $scope.References,
                    out var bridgedSetter
                ) {
                property.ExplicitInterfaceSetterSlot = bridgedSetter
            }
            property.ExplicitInterfaceSlotContainingType = target
            let interfaceName = SymbolDisplay.ToTypeDisplayString(target)
            ReportUnsupportedMetadataInterfaceProperty(
                property.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot,
                property.HasGetter,
                property.HasSetter
            )
            ValidateUnscopedRefMetadataPropertyContract(
                property,
                slot,
                if getterVirtual {
                    getter
                } else {
                    nil
                },
                if setterVirtual {
                    setter
                } else {
                    nil
                },
                "implemented property '$interfaceName.${slot.Name}'",
                enforceInterfaceContract: true
            )
            break
        }
    }

    private func ResolveHandleBackedExplicitStaticEvent(
        syntax StructDeclarationSyntax,
        eventSymbol EventSymbol,
        target TypeSymbol,
        targetDef MetadataTypeSymbol,
        targetArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, target)
        for slot in targetDef.GetEvents(eventSymbol.Name) {
            let adder = if !slot.Adder.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Adder)
            } else {
                default(MetadataMethodSymbol?)
            }
            let remover = if !slot.Remover.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Remover)
            } else {
                default(MetadataMethodSymbol?)
            }
            let raiser = if !slot.Raiser.IsNil {
                targetDef.Module.GetMethodSymbol(slot.Raiser)
            } else {
                default(MetadataMethodSymbol?)
            }
            let adderVirtual = adder != nil &&
                (adder.Flags & MethodAttributes.Static) != 0 &&
                (adder.Flags & MethodAttributes.Virtual) != 0
            let removerVirtual = remover != nil &&
                (remover.Flags & MethodAttributes.Static) != 0 &&
                (remover.Flags & MethodAttributes.Virtual) != 0
            if !adderVirtual && !removerVirtual {
                continue
            }
            let slotHandlerType = MetadataNullability.ApplyEventHandlerType(slot, targetArgs, context)
            if !ConformanceSignaturesEquivalent(eventSymbol.Type, slotHandlerType) {
                continue
            }
            if adderVirtual &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    adder!!,
                    $scope.References,
                    out var bridgedAdder
                ) {
                eventSymbol.ExplicitInterfaceAddSlot = bridgedAdder
            }
            if removerVirtual &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    remover!!,
                    $scope.References,
                    out var bridgedRemover
                ) {
                eventSymbol.ExplicitInterfaceRemoveSlot = bridgedRemover
            }
            if raiser != nil &&
                (raiser.Flags & MethodAttributes.Static) != 0 &&
                (raiser.Flags & MethodAttributes.Virtual) != 0 &&
                DeclarationBinderHandleQueries.TryResolveMetadataMethodToReflection(
                    target,
                    raiser,
                    $scope.References,
                    out var bridgedRaiser
                ) {
                eventSymbol.ExplicitInterfaceRaiseSlot = bridgedRaiser
            }
            eventSymbol.ExplicitInterfaceSlotContainingType = target
            ReportUnsupportedMetadataInterfaceEvent(
                eventSymbol.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                slot
            )
            break
        }
    }

    private func VerifyHandleBackedClrInterface(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        ifaceDef MetadataTypeSymbol,
        ifaceArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        interfaceName string
    ) {
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, interfaceType)
        let satisfiedByImportedBase = ImportedBaseImplementsClrInterface(structSymbol, interfaceType)
        let interfacesToCheck = List[TypeSymbol]{interfaceType}
        for inherited in MetadataAssignability.GetAllInterfaces(imageSet, interfaceType, context) {
            interfacesToCheck.Add(inherited)
        }
        for currentIface in interfacesToCheck {
            if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                currentIface,
                out var curDef,
                out var curArgs,
                out _
            ) ||
                !curDef.IsInterface {
                continue
            }
            let curName = SymbolDisplay.ToTypeDisplayString(currentIface)
            let curSatisfiedByBase = satisfiedByImportedBase ||
                ImportedBaseImplementsClrInterface(structSymbol, currentIface)
            VerifyHandleBackedSingleInterface(
                syntax,
                structSymbol,
                currentIface,
                curDef,
                curArgs,
                imageSet,
                context,
                curName,
                curSatisfiedByBase
            )
        }
    }

    private func VerifyHandleBackedSingleInterface(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        ifaceDef MetadataTypeSymbol,
        ifaceArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        interfaceName string,
        satisfiedByImportedBase bool
    ) {
        for mdMethod in ifaceDef.Methods {
            if (mdMethod.Flags & MethodAttributes.SpecialName) != 0 ||
                (mdMethod.Flags & MethodAttributes.Static) != 0 ||
                (mdMethod.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            if structSymbol.IsData &&
                string.Equals(ifaceDef.FullName, "System.IEquatable`1", StringComparison.Ordinal) &&
                ifaceArgs.Length == 1 &&
                ifaceArgs[0] is StructSymbol equatableSelf &&
                (
                    equatableSelf.EnclosingTypeArguments.IsDefaultOrEmpty ||
                        equatableSelf.EnclosingTypeArguments.SequenceEqual[TypeSymbol](
                            StructSymbol.CollectEnclosingTypeParameters(structSymbol)
                        )
                ) &&
                ConformanceSignaturesEquivalent(
                    equatableSelf,
                    StructSymbol.Construct(
                        structSymbol,
                        structSymbol.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
                    )
                ) &&
                mdMethod.Name == "Equals" &&
                mdMethod.Signature.Parameters.Length == 1 {
                continue
            }
            let isRequired = (mdMethod.Flags & MethodAttributes.Abstract) != 0 &&
                !satisfiedByImportedBase &&
                !ImportedHandleBackedBaseSatisfiesInterfaceMethod(structSymbol, mdMethod, ifaceArgs, imageSet, context)
            VerifyClrInterfaceMember(
                isRequired: isRequired,
                findImplementation: () -> FindHandleBackedInterfaceMethodImplementation(
                    structSymbol,
                    interfaceType,
                    mdMethod,
                    ifaceArgs,
                    imageSet,
                    context
                ),
                validateImplementation: (implementation FunctionSymbol) -> {
                    if !implementation.HasExplicitInterfaceClause {
                        ReportUnsupportedMetadataInterfaceMethod(
                            implementation.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            mdMethod
                        )
                    }
                    ValidateUnscopedRefContract(
                        implementation,
                        enforceContract: true,
                        DeclarationBinderHandleQueries.HasMetadataUnscopedRef(ifaceDef.Module, mdMethod.Handle),
                        "implemented member '$interfaceName.${mdMethod.Name}'"
                    )
                    ValidateUnscopedRefMetadataParameterContracts(
                        implementation,
                        mdMethod,
                        "implemented member '$interfaceName.${mdMethod.Name}'"
                    )
                },
                reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    interfaceName,
                    DeclarationBinderHandleQueries.FormatMetadataMethodSignature(mdMethod, ifaceArgs, imageSet, context)
                )
            )
        }
        for mdProp in ifaceDef.Properties {
            let getter = if !mdProp.Getter.IsNil {
                ifaceDef.Module.GetMethodSymbol(mdProp.Getter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let setter = if !mdProp.Setter.IsNil {
                ifaceDef.Module.GetMethodSymbol(mdProp.Setter)
            } else {
                default(MetadataMethodSymbol?)
            }
            let hasPublicGetter = getter != nil &&
                (getter.Flags & MethodAttributes.Static) == 0 &&
                (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            let hasPublicSetter = setter != nil &&
                (setter.Flags & MethodAttributes.Static) == 0 &&
                (setter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            if !hasPublicGetter && !hasPublicSetter {
                continue
            }
            let pubGetter = if hasPublicGetter {
                getter
            } else {
                nil
            }
            let pubSetter = if hasPublicSetter {
                setter
            } else {
                nil
            }
            let requiresGetter = hasPublicGetter && (getter!!.Flags & MethodAttributes.Abstract) != 0
            let requiresSetter = hasPublicSetter && (setter!!.Flags & MethodAttributes.Abstract) != 0
            let isRequired = (requiresGetter || requiresSetter) &&
                !satisfiedByImportedBase &&
                !ImportedHandleBackedBaseSatisfiesInterfaceProperty(
                    structSymbol,
                    mdProp,
                    pubGetter,
                    pubSetter,
                    ifaceArgs,
                    imageSet,
                    context
                )
            var implPropDeclaringType StructSymbol? = nil
            VerifyClrInterfaceMember(
                isRequired: isRequired,
                findImplementation: () -> FindHandleBackedInterfacePropertyImplementationOrField(
                    structSymbol,
                    interfaceType,
                    mdProp,
                    pubGetter,
                    pubSetter,
                    ifaceArgs,
                    imageSet,
                    context,
                    requiresGetter,
                    requiresSetter,
                    requiresGetter || requiresSetter,
                    out implPropDeclaringType
                ),
                validateImplementation: (implProp PropertySymbol) -> {
                    if !implProp.HasExplicitInterfaceClause {
                        ReportUnsupportedMetadataInterfaceProperty(
                            implProp.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            mdProp,
                            implProp.HasGetter,
                            implProp.HasSetter
                        )
                    }
                    ValidateUnscopedRefMetadataPropertyContract(
                        implProp,
                        mdProp,
                        pubGetter,
                        pubSetter,
                        "implemented property '$interfaceName.${mdProp.Name}'",
                        enforceInterfaceContract: true
                    )
                    let isOwnOrExplicitProp = implProp.HasExplicitInterfaceClause ||
                        implPropDeclaringType == nil ||
                        object.ReferenceEquals(implPropDeclaringType, structSymbol)
                    let hasAccessibleGetter = implProp.HasGetter &&
                        (isOwnOrExplicitProp || implProp.GetterAccessibility == Accessibility.Public)
                    let hasAccessibleSetter = implProp.HasSetter &&
                        (isOwnOrExplicitProp || implProp.SetterAccessibility == Accessibility.Public)
                    if requiresGetter && !hasAccessibleGetter {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            mdProp.Name + " (getter)"
                        )
                    }
                    if requiresSetter && !hasAccessibleSetter {
                        Diagnostics.ReportInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            mdProp.Name + " (setter)"
                        )
                    }
                },
                reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    interfaceName,
                    mdProp.Name
                )
            )
        }
        for mdEvent in ifaceDef.Events {
            let adder = if !mdEvent.Adder.IsNil {
                ifaceDef.Module.GetMethodSymbol(mdEvent.Adder)
            } else {
                default(MetadataMethodSymbol?)
            }
            let remover = if !mdEvent.Remover.IsNil {
                ifaceDef.Module.GetMethodSymbol(mdEvent.Remover)
            } else {
                default(MetadataMethodSymbol?)
            }
            let hasPublicAdd = adder != nil &&
                (adder.Flags & MethodAttributes.Static) == 0 &&
                (adder.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            let hasPublicRemove = remover != nil &&
                (remover.Flags & MethodAttributes.Static) == 0 &&
                (remover.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
            if !hasPublicAdd && !hasPublicRemove {
                continue
            }
            let requiresAdd = hasPublicAdd && (adder!!.Flags & MethodAttributes.Abstract) != 0
            let requiresRemove = hasPublicRemove && (remover!!.Flags & MethodAttributes.Abstract) != 0
            let slotHandlerType = MetadataNullability.ApplyEventHandlerType(mdEvent, ifaceArgs, context)
            let isRequired = (requiresAdd || requiresRemove) &&
                !satisfiedByImportedBase &&
                !ImportedHandleBackedBaseSatisfiesInterfaceEvent(structSymbol, mdEvent.Name, slotHandlerType)
            VerifyClrInterfaceMember(
                isRequired: isRequired,
                findImplementation: () -> FindHandleBackedInterfaceEventImplementation(
                    structSymbol,
                    interfaceType,
                    mdEvent.Name,
                    slotHandlerType
                ),
                validateImplementation: (implEvent EventSymbol) -> {
                    if !implEvent.HasExplicitInterfaceClause {
                        ReportUnsupportedMetadataInterfaceEvent(
                            implEvent.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            mdEvent
                        )
                    }
                },
                reportMissing: () -> Diagnostics.ReportInterfaceMethodNotImplemented(
                    syntax.Identifier.Location,
                    structSymbol,
                    interfaceName,
                    mdEvent.Name
                )
            )
        }
    }

    private func VerifyHandleBackedStaticVirtualClrInterfaces(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol
    ) {
        let closure = EnumerateHandleBackedClrInterfaceClosure(structSymbol)
        for iface in closure {
            if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                iface,
                out var ifaceDef,
                out var ifaceArgs,
                out var imageSet
            ) ||
                !ifaceDef.IsInterface {
                continue
            }
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, iface)
            let interfaceName = SymbolDisplay.ToTypeDisplayString(iface)
            let satisfiedByBase = BaseImplementsClrInterface(structSymbol, iface)
            for slot in ifaceDef.Methods {
                if (slot.Flags & MethodAttributes.Static) == 0 ||
                    (slot.Flags & MethodAttributes.Virtual) == 0 ||
                    DeclarationBinderHandleQueries.IsHandleBackedStaticPropertyOrEventAccessor(ifaceDef, slot) {
                    continue
                }
                let impl = FindHandleBackedStaticMethodImplementation(
                    structSymbol,
                    iface,
                    slot,
                    ifaceArgs,
                    imageSet,
                    context
                )
                if impl == nil {
                    if IsHandleBackedInterfaceSlotAbstractInClosure(closure, iface, slot, imageSet) &&
                        !satisfiedByBase {
                        Diagnostics.ReportStaticVirtualInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            DeclarationBinderHandleQueries.FormatMetadataMethodSignature(
                                slot,
                                ifaceArgs,
                                imageSet,
                                context
                            )
                        )
                    }
                } else {
                    if !impl.HasExplicitInterfaceClause {
                        ReportUnsupportedMetadataInterfaceMethod(
                            impl.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                            slot
                        )
                    }
                    ValidateUnscopedRefContract(
                        impl,
                        enforceContract: true,
                        DeclarationBinderHandleQueries.HasMetadataUnscopedRef(ifaceDef.Module, slot.Handle),
                        "implemented member '$interfaceName.${slot.Name}'"
                    )
                    ValidateUnscopedRefMetadataParameterContracts(
                        impl,
                        slot,
                        "implemented member '$interfaceName.${slot.Name}'"
                    )
                }
            }
            for slotProp in ifaceDef.Properties {
                let getter = if !slotProp.Getter.IsNil {
                    ifaceDef.Module.GetMethodSymbol(slotProp.Getter)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let setter = if !slotProp.Setter.IsNil {
                    ifaceDef.Module.GetMethodSymbol(slotProp.Setter)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let getterVirtual = getter != nil &&
                    (getter.Flags & MethodAttributes.Static) != 0 &&
                    (getter.Flags & MethodAttributes.Virtual) != 0
                let setterVirtual = setter != nil &&
                    (setter.Flags & MethodAttributes.Static) != 0 &&
                    (setter.Flags & MethodAttributes.Virtual) != 0
                if !getterVirtual && !setterVirtual {
                    continue
                }
                let virtGetter = if getterVirtual {
                    getter
                } else {
                    nil
                }
                let virtSetter = if setterVirtual {
                    setter
                } else {
                    nil
                }
                let requiresGetter = getterVirtual &&
                    IsHandleBackedInterfaceSlotAbstractInClosure(closure, iface, virtGetter, imageSet)
                let requiresSetter = setterVirtual &&
                    IsHandleBackedInterfaceSlotAbstractInClosure(closure, iface, virtSetter, imageSet)
                let implProp = FindHandleBackedStaticPropertyImplementation(
                    structSymbol,
                    iface,
                    slotProp,
                    virtGetter,
                    virtSetter,
                    ifaceArgs,
                    imageSet,
                    context,
                    requiresGetter,
                    requiresSetter,
                    out var implPropDeclaringType
                )
                if implProp == nil {
                    if (requiresGetter || requiresSetter) && !satisfiedByBase {
                        Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol.Name,
                            interfaceName,
                            slotProp.Name,
                            "missing static property"
                        )
                    }
                    continue
                }
                if !implProp.HasExplicitInterfaceClause {
                    ReportUnsupportedMetadataInterfaceProperty(
                        implProp.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                        slotProp,
                        implProp.HasGetter,
                        implProp.HasSetter
                    )
                }
                ValidateUnscopedRefMetadataPropertyContract(
                    implProp,
                    slotProp,
                    virtGetter,
                    virtSetter,
                    "implemented property '$interfaceName.${slotProp.Name}'",
                    enforceInterfaceContract: true
                )
                let isOwnOrExplicitProp = implProp.HasExplicitInterfaceClause ||
                    implPropDeclaringType == nil ||
                    object.ReferenceEquals(implPropDeclaringType, structSymbol)
                let hasAccessibleGetter = implProp.HasGetter &&
                    (isOwnOrExplicitProp || implProp.GetterAccessibility == Accessibility.Public)
                let hasAccessibleSetter = implProp.HasSetter &&
                    (isOwnOrExplicitProp || implProp.SetterAccessibility == Accessibility.Public)
                if requiresGetter && !hasAccessibleGetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        interfaceName,
                        slotProp.Name,
                        "getter"
                    )
                }
                if requiresSetter && !hasAccessibleSetter {
                    Diagnostics.ReportStaticVirtualInterfacePropertyNotImplemented(
                        syntax.Identifier.Location,
                        structSymbol.Name,
                        interfaceName,
                        slotProp.Name,
                        "setter"
                    )
                }
            }
            for slotEvent in ifaceDef.Events {
                let adder = if !slotEvent.Adder.IsNil {
                    ifaceDef.Module.GetMethodSymbol(slotEvent.Adder)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let remover = if !slotEvent.Remover.IsNil {
                    ifaceDef.Module.GetMethodSymbol(slotEvent.Remover)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let adderVirtual = adder != nil &&
                    (adder.Flags & MethodAttributes.Static) != 0 &&
                    (adder.Flags & MethodAttributes.Virtual) != 0
                let removerVirtual = remover != nil &&
                    (remover.Flags & MethodAttributes.Static) != 0 &&
                    (remover.Flags & MethodAttributes.Virtual) != 0
                if !adderVirtual && !removerVirtual {
                    continue
                }
                let isAbstract = (
                    adderVirtual && IsHandleBackedInterfaceSlotAbstractInClosure(closure, iface, adder, imageSet)
                ) ||
                    (removerVirtual && IsHandleBackedInterfaceSlotAbstractInClosure(closure, iface, remover, imageSet))
                let slotHandlerType = MetadataNullability.ApplyEventHandlerType(slotEvent, ifaceArgs, context)
                let implEvent = FindHandleBackedStaticEventImplementation(
                    structSymbol,
                    iface,
                    slotEvent.Name,
                    slotHandlerType
                )
                if implEvent == nil {
                    if isAbstract && !satisfiedByBase {
                        Diagnostics.ReportStaticVirtualInterfaceMethodNotImplemented(
                            syntax.Identifier.Location,
                            structSymbol,
                            interfaceName,
                            slotEvent.Name
                        )
                    }
                } else if !implEvent.HasExplicitInterfaceClause {
                    ReportUnsupportedMetadataInterfaceEvent(
                        implEvent.Declaration?.Identifier.Location ?? syntax.Identifier.Location,
                        slotEvent
                    )
                }
            }
        }
    }

    private func IsHandleBackedInterfaceSlotAbstractInClosure(
        closure IReadOnlyList[TypeSymbol],
        slotOwnerSymbol TypeSymbol,
        slot MetadataMethodSymbol?,
        imageSet ReferenceImageSet
    ) bool {
        if slot == nil {
            return false
        }
        let mostSpecific = List[(Owner TypeSymbol, IsAbstract bool)]{
            (slotOwnerSymbol, (slot.Flags & MethodAttributes.Abstract) != 0)
        }
        for candidateOwner in closure {
            if ExactInterfaceTypeMatches(candidateOwner, slotOwnerSymbol) ||
                !ClrTypeImplementsInterface(candidateOwner, slotOwnerSymbol) {
                continue
            }
            let candCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, candidateOwner)
            let rows = MetadataOverrideSlots.GetMethodImplRows(imageSet, candidateOwner, out _, candCtx)
            for row in rows {
                if row.Declaration.Handle != slot.Handle ||
                    !MetadataTypeSymbolQueries.AreSameDefinition(row.Declaration.Owner, slot.Owner) {
                    continue
                }
                if !ExactInterfaceTypeMatches(row.DeclarationOwner, slotOwnerSymbol) &&
                    !MetadataAssignability.AreStructurallyEqual(
                        imageSet,
                        row.DeclarationOwner,
                        slotOwnerSymbol,
                        candCtx
                    ) {
                    continue
                }
                let overrideIsAbstract = (row.Body.Flags & MethodAttributes.Abstract) != 0
                var shadowedByMoreSpecific = false
                for existing in mostSpecific {
                    if ClrTypeImplementsInterface(existing.Owner, candidateOwner) {
                        shadowedByMoreSpecific = true
                        break
                    }
                }
                if shadowedByMoreSpecific {
                    break
                }
                for var i = mostSpecific.Count - 1; i >= 0; i-- {
                    let existing = mostSpecific[i]
                    if ExactInterfaceTypeMatches(existing.Owner, slotOwnerSymbol) ||
                        ClrTypeImplementsInterface(candidateOwner, existing.Owner) {
                        mostSpecific.RemoveAt(i)
                    }
                }
                mostSpecific.Add((candidateOwner, overrideIsAbstract))
                break
            }
        }
        return mostSpecific.Count != 1 || mostSpecific[0].IsAbstract
    }

    private func SourceMethodMatchesMetadataInterfaceSlot(
        method FunctionSymbol,
        slot MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) bool {
        if method.Name != slot.Name {
            return false
        }
        let slotMethodParams = slot.GenericParameters.Parameters
        let methodParams = method.TypeParameters
        let slotArity = slotMethodParams.Length
        let methodArity = if methodParams.IsDefault {
            0
        } else {
            methodParams.Length
        }
        if slotArity != methodArity {
            return false
        }
        let (rawReturn, slotParameters) = MetadataNullability.ApplyMethodSignature(
            slot,
            declaringTypeArguments,
            context
        )
        if method.Parameters.Length != slotParameters.Length {
            return false
        }
        let slotReturnRef = DeclarationBinderHandleQueries.GetMetadataMethodReturnRefKind(slot, rawReturn)
        if method.ReturnRefKind != slotReturnRef {
            return false
        }
        var typeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        if slotArity > 0 {
            typeParamMap = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
            for var i = 0; i < slotArity; i++ {
                typeParamMap[slotMethodParams[i]] = methodParams[i]
            }
        }
        let slotReturnType = DeclarationBinderHandleQueries.PeelMetadataByRef(rawReturn)
        let returnMatches = if !method.IsAsync || AsyncIteratorDetection.IsAsyncIteratorReturnType(method.Type) {
            ConformanceSignaturesEquivalent(method.Type, slotReturnType, typeParamMap)
        } else if method.IsAsyncVoid {
            slotReturnRef == RefKind.None && MetadataTypeSymbolQueries.IsVoidType(slotReturnType)
        } else {
            slotReturnRef == RefKind.None &&
                DeclarationBinderHandleQueries.TryUnwrapMetadataTaskReturnType(
                    slotReturnType,
                    out var awaitedReturn,
                    out var isValueTask
                ) &&
                isValueTask == method.AsyncReturnsValueTask &&
                ConformanceSignaturesEquivalent(method.Type, awaitedReturn, typeParamMap)
        }
        if !returnMatches {
            return false
        }
        for var i = 0; i < method.Parameters.Length; i++ {
            if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                method.Parameters[i].RefKind,
                DeclarationBinderHandleQueries.GetMetadataParameterRefKind(slotParameters[i])
            ) {
                return false
            }
            let slotParamType = DeclarationBinderHandleQueries.PeelMetadataByRef(slotParameters[i].Type)
            if !ConformanceSignaturesEquivalent(method.Parameters[i].Type, slotParamType, typeParamMap) {
                return false
            }
        }
        return true
    }

    private func SourcePropertyMatchesMetadataInterfaceSlot(
        property PropertySymbol,
        slot MetadataPropertySymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        owner StructSymbol? = nil
    ) bool {
        if property.Name != slot.Name {
            return false
        }
        let rawPropType = MetadataNullability.ApplyPropertyType(slot, declaringTypeArguments, context)
        if property.ReturnRefKind != DeclarationBinderHandleQueries.GetMetadataPropertyReturnRefKind(
            slot,
            rawPropType
        ) {
            return false
        }
        let slotPropType = DeclarationBinderHandleQueries.PeelMetadataByRef(rawPropType)
        let candidatePropType = if owner != nil {
            DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(owner, property.Type)
        } else {
            property.Type
        }
        if !ConformanceSignaturesEquivalent(candidatePropType, slotPropType) {
            return false
        }
        if property.HasSetter &&
            setter != nil &&
            property.IsInitOnly != DeclarationBinderHandleQueries.IsMetadataInitOnlySetter(setter) {
            return false
        }
        let substitutedSig = MetadataTypeSubstitution.SubstitutePropertySignature(
            imageSet,
            slot,
            declaringTypeArguments,
            context
        )
        let slotParams = substitutedSig.Parameters
        if property.Parameters.Length != slotParams.Length {
            return false
        }
        for var i = 0; i < property.Parameters.Length; i++ {
            if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                property.Parameters[i].RefKind,
                DeclarationBinderHandleQueries.GetMetadataParameterRefKind(slotParams[i])
            ) {
                return false
            }
            let slotParamType = DeclarationBinderHandleQueries.PeelMetadataByRef(slotParams[i].Type)
            let candidateParamType = if owner != nil {
                DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(owner, property.Parameters[i].Type)
            } else {
                property.Parameters[i].Type
            }
            if !ConformanceSignaturesEquivalent(candidateParamType, slotParamType) {
                return false
            }
        }
        return true
    }

    private func FindHandleBackedInterfaceMethodImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        slot MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) FunctionSymbol? {
        for current in structSymbol.GetHierarchy() {
            for rawCandidate in current.Methods {
                if !rawCandidate.HasExplicitInterfaceClause ||
                    rawCandidate.ExplicitInterfaceSlotContainingType is not{} rawOwner {
                    continue
                }
                let owner = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner)
                let candidate = SubstituteInstanceMethodForOwner(current, rawCandidate)
                if ExactInterfaceTypeMatches(owner, interfaceType) &&
                    SourceMethodMatchesMetadataInterfaceSlot(
                        candidate,
                        slot,
                        declaringTypeArguments,
                        imageSet,
                        context
                    ) {
                    return rawCandidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for rawCandidate in current.Methods {
                if rawCandidate.HasExplicitInterfaceClause ||
                    (isInherited && rawCandidate.Accessibility != Accessibility.Public) {
                    continue
                }
                let candidate = SubstituteInstanceMethodForOwner(current, rawCandidate)
                if SourceMethodMatchesMetadataInterfaceSlot(
                    candidate,
                    slot,
                    declaringTypeArguments,
                    imageSet,
                    context
                ) {
                    return rawCandidate
                }
            }
        }
        return nil
    }

    private func FindHandleBackedInterfacePropertyImplementationOrField(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        slot MetadataPropertySymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        requiresGetter bool,
        requiresSetter bool,
        isRequired bool,
        out declaringType StructSymbol?
    ) PropertySymbol? {
        let implementation = FindHandleBackedInterfacePropertyImplementation(
            structSymbol,
            interfaceType,
            slot,
            getter,
            setter,
            declaringTypeArguments,
            imageSet,
            context,
            requiresGetter,
            requiresSetter,
            out declaringType
        )
        if implementation != nil || !isRequired {
            return implementation
        }
        if !slot.Signature.Parameters.IsEmpty ||
            !structSymbol.TryGetFieldIncludingInherited(slot.Name, out var field, out var matchingDeclaringType) {
            return nil
        }
        if field.Accessibility != Accessibility.Public {
            return nil
        }
        let rawPropType = MetadataNullability.ApplyPropertyType(slot, declaringTypeArguments, context)
        if DeclarationBinderHandleQueries.GetMetadataPropertyReturnRefKind(slot, rawPropType) != RefKind.None {
            return nil
        }
        let slotPropType = DeclarationBinderHandleQueries.PeelMetadataByRef(rawPropType)
        let fieldType = if matchingDeclaringType != nil {
            DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(matchingDeclaringType, field.Type)
        } else {
            field.Type
        }
        if !ConformanceSignaturesEquivalent(fieldType, slotPropType) {
            return nil
        }
        if setter != nil && field.IsReadOnly {
            return nil
        }
        let contractIsInitOnly = requiresSetter && DeclarationBinderHandleQueries.IsMetadataInitOnlySetter(setter)
        let synthesized = PropertySymbol(
            name: slot.Name,
            type: fieldType,
            accessibility: Accessibility.Public,
            hasGetter: true,
            hasSetter: requiresSetter,
            isAutoProperty: true,
            isVirtual: false,
            isOverride: false,
            isInitOnly: contractIsInitOnly
        )
        synthesized.BackingField = matchingDeclaringType?.GetDefinitionField(field) ?? field
        synthesized.BackingFieldDeclaringType = matchingDeclaringType
        structSymbol.SetProperties(structSymbol.Properties.Add(synthesized))
        declaringType = structSymbol
        return synthesized
    }

    private func FindHandleBackedInterfacePropertyImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        slot MetadataPropertySymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        requiresGetter bool,
        requiresSetter bool,
        out declaringType StructSymbol?
    ) PropertySymbol? {
        declaringType = nil
        for current in structSymbol.GetHierarchy() {
            for candidate in current.Properties {
                if candidate.HasExplicitInterfaceClause &&
                    candidate.ExplicitInterfaceSlotContainingType is {} rawOwner &&
                    ExactInterfaceTypeMatches(
                        DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner),
                        interfaceType
                    ) &&
                    SourcePropertyMatchesMetadataInterfaceSlot(
                        candidate,
                        slot,
                        getter,
                        setter,
                        declaringTypeArguments,
                        imageSet,
                        context,
                        owner: current
                    ) {
                    declaringType = current
                    return candidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for candidate in current.Properties {
                if candidate.HasExplicitInterfaceClause ||
                    (isInherited && candidate.Accessibility != Accessibility.Public) {
                    continue
                }
                if isInherited &&
                    (
                        (
                            requiresGetter &&
                                candidate.HasGetter &&
                                candidate.GetterAccessibility != Accessibility.Public
                        ) ||
                            (
                                requiresSetter &&
                                    candidate.HasSetter &&
                                    candidate.SetterAccessibility != Accessibility.Public
                            )
                    ) {
                    continue
                }
                if SourcePropertyMatchesMetadataInterfaceSlot(
                    candidate,
                    slot,
                    getter,
                    setter,
                    declaringTypeArguments,
                    imageSet,
                    context,
                    owner: current
                ) {
                    declaringType = current
                    return candidate
                }
            }
        }
        return nil
    }

    private func FindHandleBackedInterfaceEventImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        eventName string,
        slotHandlerType TypeSymbol
    ) EventSymbol? {
        for current in structSymbol.GetHierarchy() {
            for candidate in current.Events {
                if !candidate.HasExplicitInterfaceClause ||
                    candidate.ExplicitInterfaceSlotContainingType is not{} rawOwner {
                    continue
                }
                let owner = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner)
                let projectedType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, candidate.Type)
                if ExactInterfaceTypeMatches(owner, interfaceType) &&
                    candidate.Name == eventName &&
                    ConformanceSignaturesEquivalent(projectedType, slotHandlerType) {
                    return candidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for candidate in current.Events {
                if candidate.HasExplicitInterfaceClause ||
                    (isInherited && candidate.Accessibility != Accessibility.Public) ||
                    candidate.Name != eventName {
                    continue
                }
                let projectedType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, candidate.Type)
                if ConformanceSignaturesEquivalent(projectedType, slotHandlerType) {
                    return candidate
                }
            }
        }
        return nil
    }

    private func FindHandleBackedStaticMethodImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        slot MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) FunctionSymbol? {
        for current in structSymbol.GetHierarchy() {
            for rawCandidate in current.StaticMethods {
                if !rawCandidate.HasExplicitInterfaceClause ||
                    rawCandidate.ExplicitInterfaceSlotContainingType is not{} rawOwner {
                    continue
                }
                let owner = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner)
                let candidate = SubstituteStaticMethodForOwner(current, rawCandidate)
                if ExactInterfaceTypeMatches(owner, interfaceType) &&
                    SourceMethodMatchesMetadataInterfaceSlot(
                        candidate,
                        slot,
                        declaringTypeArguments,
                        imageSet,
                        context
                    ) {
                    return rawCandidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for rawCandidate in current.StaticMethods {
                if rawCandidate.HasExplicitInterfaceClause ||
                    (isInherited && rawCandidate.Accessibility != Accessibility.Public) {
                    continue
                }
                let candidate = SubstituteStaticMethodForOwner(current, rawCandidate)
                if SourceMethodMatchesMetadataInterfaceSlot(
                    candidate,
                    slot,
                    declaringTypeArguments,
                    imageSet,
                    context
                ) {
                    return rawCandidate
                }
            }
        }
        return nil
    }

    private func FindHandleBackedStaticPropertyImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        slot MetadataPropertySymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        requiresGetter bool,
        requiresSetter bool,
        out declaringType StructSymbol?
    ) PropertySymbol? {
        declaringType = nil
        for current in structSymbol.GetHierarchy() {
            for candidate in current.StaticProperties {
                if candidate.HasExplicitInterfaceClause &&
                    candidate.ExplicitInterfaceSlotContainingType is {} rawOwner &&
                    ExactInterfaceTypeMatches(
                        DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner),
                        interfaceType
                    ) &&
                    SourcePropertyMatchesMetadataInterfaceSlot(
                        candidate,
                        slot,
                        getter,
                        setter,
                        declaringTypeArguments,
                        imageSet,
                        context,
                        owner: current
                    ) {
                    declaringType = current
                    return candidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for candidate in current.StaticProperties {
                if candidate.HasExplicitInterfaceClause ||
                    (isInherited && candidate.Accessibility != Accessibility.Public) {
                    continue
                }
                if isInherited &&
                    (
                        (
                            requiresGetter &&
                                candidate.HasGetter &&
                                candidate.GetterAccessibility != Accessibility.Public
                        ) ||
                            (
                                requiresSetter &&
                                    candidate.HasSetter &&
                                    candidate.SetterAccessibility != Accessibility.Public
                            )
                    ) {
                    continue
                }
                if SourcePropertyMatchesMetadataInterfaceSlot(
                    candidate,
                    slot,
                    getter,
                    setter,
                    declaringTypeArguments,
                    imageSet,
                    context,
                    owner: current
                ) {
                    declaringType = current
                    return candidate
                }
            }
        }
        return nil
    }

    private func FindHandleBackedStaticEventImplementation(
        structSymbol StructSymbol,
        interfaceType TypeSymbol,
        eventName string,
        slotHandlerType TypeSymbol
    ) EventSymbol? {
        for current in structSymbol.GetHierarchy() {
            for candidate in current.StaticEvents {
                if !candidate.HasExplicitInterfaceClause ||
                    candidate.ExplicitInterfaceSlotContainingType is not{} rawOwner {
                    continue
                }
                let owner = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, rawOwner)
                let projectedType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, candidate.Type)
                if ExactInterfaceTypeMatches(owner, interfaceType) &&
                    candidate.Name == eventName &&
                    ConformanceSignaturesEquivalent(projectedType, slotHandlerType) {
                    return candidate
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            let isInherited = !object.ReferenceEquals(current, structSymbol)
            for candidate in current.StaticEvents {
                if candidate.HasExplicitInterfaceClause ||
                    (isInherited && candidate.Accessibility != Accessibility.Public) ||
                    candidate.Name != eventName {
                    continue
                }
                let projectedType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, candidate.Type)
                if ConformanceSignaturesEquivalent(projectedType, slotHandlerType) {
                    return candidate
                }
            }
        }
        return nil
    }

    private func ImportedHandleBackedBaseSatisfiesInterfaceMethod(
        structSymbol StructSymbol,
        slot MetadataMethodSymbol,
        slotArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) bool {
        let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
        if importedBase == nil || !DeclarationBinderHandleQueries.TryGetMetadataDefinition(importedBase, out _) {
            return false
        }
        let (slotRawReturn, slotParams) = MetadataNullability.ApplyMethodSignature(slot, slotArgs, context)
        let slotReturnRef = DeclarationBinderHandleQueries.GetMetadataMethodReturnRefKind(slot, slotRawReturn)
        let slotReturnType = DeclarationBinderHandleQueries.PeelMetadataByRef(slotRawReturn)
        let slotArity = slot.GenericParameters.Parameters.Length
        let baseContext = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        var current TypeSymbol? = importedBase
        var depth = 0
        while current != nil &&
            depth < 64 &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                current,
                out var curDef,
                out var curArgs,
                out _
            ) {
            for candidate in curDef.GetMethods(slot.Name) {
                if (candidate.Flags & MethodAttributes.SpecialName) != 0 ||
                    (candidate.Flags & MethodAttributes.Static) != 0 ||
                    (candidate.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                    continue
                }
                if candidate.GenericParameters.Parameters.Length != slotArity {
                    continue
                }
                let (candRawReturn, candParams) = MetadataNullability.ApplyMethodSignature(
                    candidate,
                    curArgs,
                    baseContext
                )
                if candParams.Length != slotParams.Length ||
                    DeclarationBinderHandleQueries.GetMetadataMethodReturnRefKind(
                        candidate,
                        candRawReturn
                    ) != slotReturnRef {
                    continue
                }
                var typeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
                if slotArity > 0 {
                    typeParamMap = Dictionary[TypeParameterSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
                    for var i = 0; i < slotArity; i++ {
                        typeParamMap[slot.GenericParameters.Parameters[i]] = candidate.GenericParameters.Parameters[i]
                    }
                }
                if !ConformanceSignaturesEquivalent(
                    DeclarationBinderHandleQueries.PeelMetadataByRef(candRawReturn),
                    slotReturnType,
                    typeParamMap
                ) {
                    continue
                }
                var allParamsMatch = true
                for var i = 0; i < slotParams.Length; i++ {
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(candParams[i]),
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(slotParams[i])
                    ) ||
                        !ConformanceSignaturesEquivalent(
                            DeclarationBinderHandleQueries.PeelMetadataByRef(candParams[i].Type),
                            DeclarationBinderHandleQueries.PeelMetadataByRef(slotParams[i].Type),
                            typeParamMap
                        ) {
                        allParamsMatch = false
                        break
                    }
                }
                if allParamsMatch &&
                    (
                        slotArity == 0 ||
                            !TryFindUnsatisfiedMetadataForMetadataGenericConstraint(
                                candidate,
                                current,
                                slot,
                                slotArgs,
                                imageSet,
                                context,
                                out _,
                                out _,
                                out _
                            )
                    ) {
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, baseContext)
            depth++
        }
        return false
    }

    private func ImportedHandleBackedBaseSatisfiesInterfaceProperty(
        structSymbol StructSymbol,
        slot MetadataPropertySymbol,
        slotGetter MetadataMethodSymbol?,
        slotSetter MetadataMethodSymbol?,
        slotArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) bool {
        let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
        if importedBase == nil || !DeclarationBinderHandleQueries.TryGetMetadataDefinition(importedBase, out _) {
            return false
        }
        let slotRawPropType = MetadataNullability.ApplyPropertyType(slot, slotArgs, context)
        let slotReturnRef = DeclarationBinderHandleQueries.GetMetadataPropertyReturnRefKind(slot, slotRawPropType)
        let slotPropType = DeclarationBinderHandleQueries.PeelMetadataByRef(slotRawPropType)
        let slotSig = MetadataTypeSubstitution.SubstitutePropertySignature(imageSet, slot, slotArgs, context)
        let baseContext = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        var current TypeSymbol? = importedBase
        var depth = 0
        while current != nil &&
            depth < 64 &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                current,
                out var curDef,
                out var curArgs,
                out _
            ) {
            for candidate in curDef.GetProperties(slot.Name) {
                let candGetter = if !candidate.Getter.IsNil {
                    curDef.Module.GetMethodSymbol(candidate.Getter)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let candSetter = if !candidate.Setter.IsNil {
                    curDef.Module.GetMethodSymbol(candidate.Setter)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let hasPubGetter = candGetter != nil &&
                    (candGetter.Flags & MethodAttributes.Static) == 0 &&
                    (candGetter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                let hasPubSetter = candSetter != nil &&
                    (candSetter.Flags & MethodAttributes.Static) == 0 &&
                    (candSetter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                if (slotGetter != nil && !hasPubGetter) || (slotSetter != nil && !hasPubSetter) {
                    continue
                }
                if slotSetter != nil &&
                    DeclarationBinderHandleQueries.IsMetadataInitOnlySetter(
                        candSetter
                    ) != DeclarationBinderHandleQueries.IsMetadataInitOnlySetter(slotSetter) {
                    continue
                }
                let candRawPropType = MetadataNullability.ApplyPropertyType(candidate, curArgs, baseContext)
                if DeclarationBinderHandleQueries.GetMetadataPropertyReturnRefKind(
                    candidate,
                    candRawPropType
                ) != slotReturnRef ||
                    !ConformanceSignaturesEquivalent(
                        DeclarationBinderHandleQueries.PeelMetadataByRef(candRawPropType),
                        slotPropType
                    ) {
                    continue
                }
                let candSig = MetadataTypeSubstitution.SubstitutePropertySignature(
                    imageSet,
                    candidate,
                    curArgs,
                    baseContext
                )
                if candSig.Parameters.Length != slotSig.Parameters.Length {
                    continue
                }
                var allParamsMatch = true
                for var i = 0; i < slotSig.Parameters.Length; i++ {
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(candSig.Parameters[i]),
                        DeclarationBinderHandleQueries.GetMetadataParameterRefKind(slotSig.Parameters[i])
                    ) ||
                        !ConformanceSignaturesEquivalent(
                            DeclarationBinderHandleQueries.PeelMetadataByRef(candSig.Parameters[i].Type),
                            DeclarationBinderHandleQueries.PeelMetadataByRef(slotSig.Parameters[i].Type)
                        ) {
                        allParamsMatch = false
                        break
                    }
                }
                if allParamsMatch {
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, baseContext)
            depth++
        }
        return false
    }

    private func ImportedHandleBackedBaseSatisfiesInterfaceEvent(
        structSymbol StructSymbol,
        eventName string,
        slotHandlerType TypeSymbol
    ) bool {
        let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
        if importedBase == nil ||
            !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                importedBase,
                out _,
                out _,
                out var imageSet
            ) {
            return false
        }
        let baseContext = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        var current TypeSymbol? = importedBase
        var depth = 0
        while current != nil &&
            depth < 64 &&
            DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                current,
                out var curDef,
                out var curArgs,
                out _
            ) {
            for candidate in curDef.GetEvents(eventName) {
                let adder = if !candidate.Adder.IsNil {
                    curDef.Module.GetMethodSymbol(candidate.Adder)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let remover = if !candidate.Remover.IsNil {
                    curDef.Module.GetMethodSymbol(candidate.Remover)
                } else {
                    default(MetadataMethodSymbol?)
                }
                let isPublicInstance = (
                    adder != nil &&
                        (adder.Flags & MethodAttributes.Static) == 0 &&
                        (adder.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                ) ||
                    (
                        remover != nil &&
                            (remover.Flags & MethodAttributes.Static) == 0 &&
                            (remover.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                    )
                if isPublicInstance &&
                    ConformanceSignaturesEquivalent(
                        MetadataNullability.ApplyEventHandlerType(candidate, curArgs, baseContext),
                        slotHandlerType
                    ) {
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, baseContext)
            depth++
        }
        return false
    }

    shared {
        /// Issue #3814: maps a method of a CLR generic interface's OPEN definition
        /// onto the corresponding method of the ERASED closed shape the rest of the
        /// pipeline reflects against, by metadata identity.
        /// @param erasedInterface The erased closed interface type.
        /// @param openSlot The method on the open definition.
        /// @returns The matching method on [`erasedInterface`](paramref), or `null`.
        private func FindErasedSlotForOpenMethod(erasedInterface Type, openSlot MethodInfo) MethodInfo? {
            for candidate in erasedInterface.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                if candidate.MetadataToken == openSlot.MetadataToken && candidate.Module == openSlot.Module {
                    return candidate
                }
            }
            return nil
        }

        private func ExplicitClrPropertyMatches(property PropertySymbol, target TypeSymbol, slot PropertyInfo) bool -> (
            slot.GetMethod != nil
        ) == property.HasGetter &&
            (slot.SetMethod != nil) == property.HasSetter &&
            MemberLookup.PropertyMatchesClrInterfaceSignature(property, target, slot)

        internal func IsInterfacePropertyTypeCompatible(
            implementationType TypeSymbol,
            interfaceType TypeSymbol,
            hasSetter bool,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) bool {
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                GetInterfacePropertySlotType(interfaceType, typeParameterMap),
                implementationType
            ) {
                return false
            }
            let implementationIsNullable = implementationType.IsStatedNullable
            let substitutedInterfaceType = SubstituteInterfacePropertyType(interfaceType, typeParameterMap)
            // ADR-0186: a platform property (declared in an ADR-0186 §9 oblivious
            // scope, or read from oblivious metadata) states nothing about nil, so
            // it conforms to a slot written either way — including a settable
            // `T?` slot, which the exact-nullability rule below would reject.
            if implementationType.ReferenceNullability == ReferenceNullabilityKind.Platform ||
                substitutedInterfaceType.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return true
            }
            let interfaceIsNullable = substitutedInterfaceType.IsStatedNullable
            return if hasSetter {
                interfaceIsNullable == implementationIsNullable
            } else {
                interfaceIsNullable || !implementationIsNullable
            }
        }

        internal func GetInterfacePropertySlotType(
            type TypeSymbol,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) TypeSymbol -> if typeParameterMap == nil {
            type
        } else {
            StructSymbol.SubstituteTypeParameters(type, typeParameterMap, eraseReferenceNullability: true)!!
        }

        private func SubstituteInterfacePropertyType(
            interfaceType TypeSymbol,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) TypeSymbol {
            if typeParameterMap == nil {
                return interfaceType
            }
            return StructSymbol.SubstituteTypeParameters(interfaceType, typeParameterMap)!!
        }

        internal func GetInterfacePropertyExpectedType(
            interfaceType TypeSymbol,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) TypeSymbol {
            let substituted = SubstituteInterfacePropertyType(interfaceType, typeParameterMap)
            if interfaceType.TryGetStatedNullableUnderlying(out var interfaceUnderlying) &&
                interfaceUnderlying is TypeParameterSymbol declaredTypeParameter &&
                !declaredTypeParameter.HasValueTypeConstraint &&
                substituted.IsValueTypeNullable {
                return GetInterfacePropertySlotType(interfaceType, typeParameterMap)
            }
            return if interfaceType.IsStatedNullable {
                substituted
            } else {
                GetInterfacePropertySlotType(interfaceType, typeParameterMap)
            }
        }

        /// Finds the source method selected for an interface slot.
        /// @param structSymbol The implementing type.
        /// @param iface The interface containing the slot.
        /// @param interfaceMethod The interface method.
        /// @returns The explicit or implicit implementation, if present.
        internal func FindInterfaceMethodImplementation(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceMethod FunctionSymbol
        ) FunctionSymbol? -> TryResolveExplicitInterfaceImplementation(structSymbol, iface, interfaceMethod) ??
            FindImplicitInterfaceMethodImplementation(structSymbol, interfaceMethod, out _)

        private func FindImplicitInterfaceMethodImplementation(
            structSymbol StructSymbol,
            interfaceMethod FunctionSymbol,
            out firstCandidate FunctionSymbol?
        ) FunctionSymbol? {
            firstCandidate = nil
            for current in structSymbol.GetHierarchy() {
                for candidate in current.GetMethods(interfaceMethod.Name) {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                candidate.Accessibility != Accessibility.Public
                        ) {
                        continue
                    }
                    let effective = SubstituteInstanceMethodForOwner(current, candidate)
                    firstCandidate ??= effective
                    let methodTypeParamMap IReadOnlyDictionary[
                        TypeParameterSymbol,
                        TypeSymbol
                    ]? = TryBuildMethodTypeParameterMap(interfaceMethod, effective)
                    if methodTypeParamMap != nil &&
                        SignaturesMatch(
                            interfaceMethod,
                            GetCallableParameters(effective),
                            effective.Type,
                            effective.ReturnRefKind,
                            methodTypeParamMap,
                            effective.IsAsync,
                            effective.IsAsyncVoid
                        ) {
                        return candidate
                    }
                }
            }
            return nil
        }

        /// Finds the source property selected for an interface slot.
        /// @param structSymbol The implementing type.
        /// @param iface The interface containing the slot.
        /// @param interfaceProperty The interface property.
        /// @returns The explicit or implicit implementation, if present.
        internal func FindInterfacePropertyImplementation(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceProperty PropertySymbol
        ) PropertySymbol? {
            let explicitImplementation = TryResolveExplicitInterfacePropertyImplementation(
                structSymbol,
                iface,
                interfaceProperty,
                out _
            )
            if explicitImplementation != nil {
                return explicitImplementation
            }
            if TryGetConstructedInterfacePropertyImplementation(
                structSymbol,
                interfaceProperty,
                BuildInterfaceTypeParameterMap(iface),
                out var implementation,
                out _,
                out _
            ) {
                return implementation
            }
            return nil
        }

        private func HasBackingPositionalParameter(
            structSymbol StructSymbol,
            name string,
            @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out parameter ParameterSymbol?
        ) bool {
            for c in structSymbol.GetHierarchy() {
                if c.PrimaryConstructorParameters.IsDefaultOrEmpty {
                    continue
                }
                for p in c.PrimaryConstructorParameters {
                    if p.Name != name {
                        continue
                    }
                    let hasSynthesizedPositionalProperty = c.Properties.Any(
                        (prop PropertySymbol) -> prop.Declaration == nil &&
                            !prop.IsStatic &&
                            !prop.IsIndexer &&
                            prop.Name == name
                    )
                    let hasPositionalField = !c.IsData &&
                        c.Fields.Any((field FieldSymbol) -> !field.IsStatic && field.Name == name)
                    if hasSynthesizedPositionalProperty || hasPositionalField {
                        parameter = p
                        return true
                    }
                }
            }
            parameter = nil
            return false
        }

        private func TryGetConstructedInterfacePropertyImplementation(
            structSymbol StructSymbol,
            interfaceProperty PropertySymbol,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?,
            out implementation PropertySymbol?,
            out typeMismatch PropertySymbol?,
            out refKindMismatch PropertySymbol?
        ) bool {
            typeMismatch = nil
            refKindMismatch = nil
            for current in structSymbol.GetHierarchy() {
                for candidate in current.Properties {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        candidate.Name != interfaceProperty.Name ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                (
                                    candidate.Accessibility != Accessibility.Public ||
                                        (
                                            interfaceProperty.HasGetter &&
                                                candidate.HasGetter &&
                                                candidate.GetterAccessibility != Accessibility.Public
                                        ) ||
                                        (
                                            interfaceProperty.HasSetter &&
                                                candidate.HasSetter &&
                                                candidate.SetterAccessibility != Accessibility.Public
                                        )
                                )
                        ) ||
                        candidate.IsIndexer != interfaceProperty.IsIndexer ||
                        candidate.Parameters.Length != interfaceProperty.Parameters.Length {
                        continue
                    }
                    var parameterTypesMatch = true
                    var parameterRefKindsMatch = true
                    for var i = 0; i < interfaceProperty.Parameters.Length; i++ {
                        if !ConformanceSignaturesEquivalent(
                            interfaceProperty.Parameters[i].Type,
                            candidate.Parameters[i].Type,
                            typeParameterMap
                        ) {
                            parameterTypesMatch = false
                            break
                        }
                        if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                            interfaceProperty.Parameters[i].RefKind,
                            candidate.Parameters[i].RefKind
                        ) {
                            parameterRefKindsMatch = false
                        }
                    }
                    if !parameterTypesMatch {
                        continue
                    }
                    if !IsInterfacePropertyTypeCompatible(
                        candidate.Type,
                        interfaceProperty.Type,
                        interfaceProperty.HasSetter,
                        typeParameterMap
                    ) {
                        if parameterRefKindsMatch {
                            typeMismatch ??= candidate
                        }
                        continue
                    }
                    if !parameterRefKindsMatch {
                        refKindMismatch ??= candidate
                        continue
                    }
                    implementation = candidate
                    return true
                }
            }
            implementation = nil
            return false
        }

        private func TryFindMatchingImportedBaseProperty(
            structSymbol StructSymbol,
            interfaceProperty PropertySymbol,
            typeParameterMap Dictionary[TypeParameterSymbol, TypeSymbol]?,
            @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out implementation PropertyInfo?,
            @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out containingType TypeSymbol?
        ) bool {
            implementation = nil
            containingType = nil
            let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
            if importedBase == nil {
                return false
            }
            if !DeclarationBinderHandleQueries.TryGetImportedReflectionType(
                importedBase,
                references: nil,
                out var baseClr,
                allowSymbolicErasure: true
            ) {
                return false
            }
            for candidate in ClrTypeUtilities.SafeGetProperties(baseClr, BindingFlags.Public | BindingFlags.Instance) {
                let candidateParameters = candidate.GetIndexParameters()
                if candidate.Name != interfaceProperty.Name ||
                    RefCapabilities.GetReturnRefKind(candidate) != interfaceProperty.ReturnRefKind ||
                    candidateParameters.Length != interfaceProperty.Parameters.Length ||
                    (interfaceProperty.HasGetter && candidate.GetGetMethod(nonPublic: false) == nil) ||
                    (interfaceProperty.HasSetter && candidate.GetSetMethod(nonPublic: false) == nil) ||
                    (
                        interfaceProperty.HasSetter &&
                            interfaceProperty.IsInitOnly != ImportedTypeSymbol.IsInitOnlySetter(
                                Invariant.Required(
                                    candidate.GetSetMethod(nonPublic: false),
                                    "a property reported as having a setter exposes its setter",
                                    expression: "candidate.GetSetMethod(nonPublic: false)"
                                )
                            )
                    ) {
                    continue
                }
                var parametersMatch = true
                for var i = 0; i < interfaceProperty.Parameters.Length; i++ {
                    var candidateParameterType = MemberLookup.GetIndexerParameterTypeSymbol(importedBase, candidate, i)
                    if candidateParameterType is ByRefTypeSymbol candidateParameterByRef {
                        candidateParameterType = candidateParameterByRef.PointeeType
                    }
                    if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                        RefCapabilities.GetParameterRefKind(candidateParameters[i]),
                        interfaceProperty.Parameters[i].RefKind
                    ) ||
                        !ConformanceSignaturesEquivalent(
                            interfaceProperty.Parameters[i].Type,
                            candidateParameterType,
                            typeParameterMap
                        ) {
                        parametersMatch = false
                        break
                    }
                }
                if parametersMatch &&
                    IsInterfacePropertyTypeCompatible(
                        MemberLookup.GetClrPropertyTypeSymbol(importedBase, candidate),
                        interfaceProperty.Type,
                        interfaceProperty.HasSetter,
                        typeParameterMap
                    ) {
                    implementation = candidate
                    containingType = MemberLookup.GetClrMemberDeclaringTypeSymbol(importedBase, candidate)
                    return true
                }
            }
            return false
        }

        private func InterfacePropertySetterKindsMismatch(
            interfaceProperty PropertySymbol,
            implementation PropertySymbol
        ) bool -> interfaceProperty.HasSetter &&
            implementation.HasSetter &&
            interfaceProperty.IsInitOnly != implementation.IsInitOnly

        private func SynthesizePositionalInterfaceProperties(
            structSymbol StructSymbol,
            positionalInterfaceProps Dictionary[string, (Param ParameterSymbol, NeedsSetter bool)]
        ) {
            // Issue #2150: materialize synthesized backing auto-properties for
            // every data-class positional parameter that satisfied an interface
            // property above. Member access still resolves to the underlying
            // field (fields are probed before properties), so this only adds the
            // get_/set_ accessor methods the CLR interface slot requires. The
            // existing property-emission path (planning, accessor IL, PropertyDef
            // rows, and Virtual|NewSlot promotion for interface implementation)
            // consumes these uniformly.
            //
            // The synthesized property is attached to the class that actually
            // declares the backing field (this class or a base). Emitting it on
            // the declaring type keeps it a same-type auto-property — the field
            // planner only reserves a backing-field row when the auto-property's
            // backing field is NOT one of the type's own fields, so a
            // cross-type backing reference would corrupt the FieldDef range.
            // The accessor is virtual (NewSlot), so a derived class that lists
            // the interface satisfies the slot through inheritance.
            if positionalInterfaceProps.Count > 0 {
                for entry in positionalInterfaceProps.Values {
                    let param = entry.Param
                    if !structSymbol.TryGetFieldIncludingInherited(
                        param.Name,
                        out var backingField,
                        out var declaringType
                    ) {
                        continue
                    }
                    // Skip if the declaring type already exposes a property of
                    // this name (a real one that already satisfies the slot, or
                    // one synthesized by an earlier derived-class check).
                    if TypeMemberModel.TryGetProperty(declaringType, param.Name, out _) {
                        continue
                    }
                    let synthProp = PropertySymbol(
                        name: param.Name,
                        type: param.Type,
                        accessibility: Accessibility.Public,
                        hasGetter: true,
                        hasSetter: entry.NeedsSetter,
                        isAutoProperty: true,
                        isVirtual: false,
                        isOverride: false
                    ){BackingField = backingField}
                    declaringType.SetProperties(declaringType.Properties.Add(synthProp))
                }
            }
        }

        /// ADR-0089: shallow signature comparison for a static-virtual interface
        /// slot vs. a candidate implementer method. Static methods have no
        /// implicit `this`, so all parameters are direct and compared by
        /// type identity and ref-kind.
        internal func StaticVirtualSignaturesMatch(iface FunctionSymbol, impl FunctionSymbol) bool {
            let typeParamMap = TryBuildMethodTypeParameterMap(iface, impl)
            if typeParamMap == nil || iface.Parameters.Length != impl.Parameters.Length {
                return false
            }
            if !ConformanceSignaturesEquivalent(iface.Type, impl.Type, typeParamMap) {
                return false
            }
            if iface.ReturnRefKind != impl.ReturnRefKind {
                return false
            }
            for var i = 0; i < iface.Parameters.Length; i++ {
                if !ConformanceSignaturesEquivalent(iface.Parameters[i].Type, impl.Parameters[i].Type, typeParamMap) {
                    return false
                }
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                    iface.Parameters[i].RefKind,
                    impl.Parameters[i].RefKind
                ) {
                    return false
                }
            }
            return true
        }

        internal func SourceBaseImplementsInterface(
            baseClass StructSymbol?,
            iface InterfaceSymbol
        ) bool -> FindNearestSourceInterfaceOrigin(baseClass, iface) != nil

        internal func BaseImplementsClrInterface(
            structSymbol StructSymbol,
            slotOwner TypeSymbol
        ) bool -> FindNearestSourceClrInterfaceOrigin(structSymbol.BaseClass, slotOwner) != nil ||
            ImportedBaseImplementsClrInterface(structSymbol, slotOwner)

        internal func IsClrStaticPropertyOrEventAccessor(slotOwner Type, method MethodInfo) bool {
            if !method.IsSpecialName {
                return false
            }
            for prop in ClrTypeUtilities.SafeGetProperties(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if SameClrSlot(prop.GetMethod, method) || SameClrSlot(prop.SetMethod, method) {
                    return true
                }
            }
            for ev in ClrTypeUtilities.SafeGetEvents(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if SameClrSlot(ev.AddMethod, method) ||
                    SameClrSlot(ev.RemoveMethod, method) ||
                    SameClrSlot(ev.RaiseMethod, method) {
                    return true
                }
            }
            return false
        }

        private func IsClrInterfaceSlotAbstractInClosure(
            closure IReadOnlyList[(Symbolic TypeSymbol?, Concrete Type?)],
            slotOwnerSymbol TypeSymbol,
            slotOwner Type,
            slot MethodInfo?
        ) bool {
            if slot == nil {
                return false
            }
            let mostSpecific = List[(Owner TypeSymbol, IsAbstract bool)]{(slotOwnerSymbol, slot.IsAbstract)}
            for (symbolicIface, concreteIface) in closure {
                let candidateOwner Type? = if symbolicIface != nil {
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(symbolicIface, out var symClr) {
                        symClr
                    } else {
                        nil
                    }
                } else {
                    concreteIface
                }
                if candidateOwner == nil {
                    continue
                }
                let candidateOwnerSymbol = symbolicIface ??
                    TypeSymbol.FromClrTypeWithoutNullability(candidateOwner, NullabilityFreeReason.TypeStructure)
                if ExactInterfaceTypeMatches(candidateOwnerSymbol, slotOwnerSymbol) ||
                    !ClrTypeImplementsInterface(candidateOwnerSymbol, slotOwnerSymbol) {
                    continue
                }
                var inspectInterface = candidateOwner
                var matchesSlotOwner = (matchedIface Type) -> ClrTypeUtilities.AreSame(matchedIface, slotOwner)
                if symbolicIface != nil {
                    if MemberLookup.TryGetSymbolicClrGenericInterface(
                        symbolicIface,
                        out var openCandidate,
                        out var candidateSymbolicArgs
                    ) {
                        let openCandidateType Type = openCandidate
                        inspectInterface = openCandidateType
                        matchesSlotOwner = (matchedIface Type) -> ExactInterfaceTypeMatches(
                            MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                                matchedIface,
                                openCandidateType,
                                candidateSymbolicArgs,
                                NullabilityFreeReason.TypeStructure
                            ),
                            slotOwnerSymbol
                        )
                    }
                }
                if ClrSignatureMetadata.TryGetInterfaceSlotOverrideIsAbstract(
                    inspectInterface,
                    slotOwner,
                    slot,
                    matchesSlotOwner,
                    out var overrideIsAbstract
                ) {
                    var shadowedByMoreSpecific = false
                    for existing in mostSpecific {
                        if ClrTypeImplementsInterface(existing.Owner, candidateOwnerSymbol) {
                            shadowedByMoreSpecific = true
                            break
                        }
                    }
                    if shadowedByMoreSpecific {
                        continue
                    }
                    for var i = mostSpecific.Count - 1; i >= 0; i-- {
                        let existing = mostSpecific[i]
                        if ExactInterfaceTypeMatches(existing.Owner, slotOwnerSymbol) ||
                            ClrTypeImplementsInterface(candidateOwnerSymbol, existing.Owner) {
                            mostSpecific.RemoveAt(i)
                        }
                    }
                    mostSpecific.Add((candidateOwnerSymbol, overrideIsAbstract))
                }
            }
            return mostSpecific.Count != 1 || mostSpecific[0].IsAbstract
        }

        internal func EnumerateAnnotatedClrInterfaceClosure(structSymbol StructSymbol) sequence[
            (Symbolic TypeSymbol?, Concrete Type?, Annotated TypeSymbol)
        ] {
            if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
                yield break
            }
            let concreteSeen = HashSet[Type]()
            let symbolicSeen = List[TypeSymbol]()
            let pending = Queue[TypeSymbol]()
            let TryEnqueue = func(iface TypeSymbol)(Added bool, IsSymbolic bool) {
                if MemberLookup.TryGetSymbolicClrGenericInterface(iface, out _, out _) {
                    for existing in symbolicSeen {
                        if ExactInterfaceTypeMatches(existing, iface) {
                            return (false, true)
                        }
                    }
                    symbolicSeen.Add(iface)
                    pending.Enqueue(iface)
                    return (true, true)
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(iface, out var clrIface) &&
                    clrIface.IsInterface &&
                    concreteSeen.Add(clrIface) {
                    pending.Enqueue(iface)
                    return (true, false)
                }
                return (false, false)
            }
            for declared in structSymbol.ImplementedClrInterfaces {
                if declared == nil {
                    continue
                }
                let (added, isSymbolic) = TryEnqueue(declared)
                if added {
                    let declaredClr Type? = if !isSymbolic &&
                        MetadataTypeSymbolQueries.TryGetLegacyClrType(declared, out var dc) {
                        dc
                    } else {
                        nil
                    }
                    yield (
                        if isSymbolic {
                            declared
                        } else {
                            default(TypeSymbol?)
                        },
                        declaredClr,
                        declared
                    )
                }
            }
            while pending.Count > 0 {
                let current = pending.Dequeue()
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if MetadataTypeSymbolQueries.IsImportedInterface(rel) {
                        let (added, isSymbolic) = TryEnqueue(rel)
                        if added {
                            let relClr Type? = if !isSymbolic &&
                                MetadataTypeSymbolQueries.TryGetLegacyClrType(rel, out var rc) {
                                rc
                            } else {
                                nil
                            }
                            yield (
                                if isSymbolic {
                                    rel
                                } else {
                                    default(TypeSymbol?)
                                },
                                relClr,
                                rel
                            )
                        }
                    }
                }
            }
        }

        internal func EnumerateClrInterfaceClosure(structSymbol StructSymbol) sequence[
            (Symbolic TypeSymbol?, Concrete Type?)
        ] {
            for (symbolicIface, concreteIface, _) in EnumerateAnnotatedClrInterfaceClosure(structSymbol) {
                yield (symbolicIface, concreteIface)
            }
        }

        internal func FindOpenStaticSlotForMethod(openIface Type, slot MethodInfo) MethodInfo? {
            for candidateSlot in ClrTypeUtilities.SafeGetMethods(
                openIface,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if candidateSlot.MetadataToken == slot.MetadataToken {
                    return candidateSlot
                }
            }
            return nil
        }

        internal func FindOpenInstanceSlotForMethod(openIface Type, slot MethodInfo) MethodInfo? {
            for candidateSlot in ClrTypeUtilities.SafeGetMethods(
                openIface,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
            ) {
                if candidateSlot.MetadataToken == slot.MetadataToken {
                    return candidateSlot
                }
            }
            return nil
        }

        internal func FindOpenInstanceSlotForProperty(openIface Type, slot PropertyInfo) PropertyInfo? {
            for candidateSlot in ClrTypeUtilities.SafeGetProperties(
                openIface,
                BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
            ) {
                if candidateSlot.MetadataToken == slot.MetadataToken {
                    return candidateSlot
                }
            }
            return nil
        }

        internal func SubstituteStaticMethodForOwner(owner StructSymbol, method FunctionSymbol) FunctionSymbol {
            if owner.Definition == nil || object.ReferenceEquals(owner.Definition, owner) {
                return method
            }
            let returnType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(owner, method.Type)
            var paramsChanged = false
            let paramBuilder = ImmutableArray.CreateBuilder[ParameterSymbol](method.Parameters.Length)
            for param in method.Parameters {
                let substitutedParamType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                    owner,
                    param.Type
                )
                if !object.ReferenceEquals(substitutedParamType, param.Type) {
                    paramsChanged = true
                }
                paramBuilder.Add(ParameterSymbol(param, substitutedParamType))
            }
            if !paramsChanged && object.ReferenceEquals(returnType, method.Type) && !method.IsAsyncOrSuspending {
                return method
            }
            let clone = FunctionSymbol(
                method.Name,
                paramBuilder.MoveToImmutable(),
                returnType,
                method.Declaration,
                method.Package,
                method.Accessibility
            ){
                IsStatic = method.IsStatic,
                StaticOwnerType = owner,
                IsAsync = method.IsAsync,
                IsUnsafe = method.IsUnsafe,
                ReturnRefKind = method.ReturnRefKind,
                IsAsyncVoid = method.IsAsyncVoid,
                AsyncReturnsValueTask = method.AsyncReturnsValueTask,
                SuspendingKind = method.SuspendingKind,
                IsSpecialName = method.IsSpecialName,
                IsInitOnlySetter = method.IsInitOnlySetter,
                StateMachineType = method.StateMachineType,
                IsRuntimeAsyncEmitted = method.IsRuntimeAsyncEmitted,
                TypeParameters = method.TypeParameters,
                OriginalDefinition = method.OriginalDefinition ?? method
            }
            if method.HasUnscopedRef {
                clone.MarkUnscopedRef()
            }
            return clone
        }

        internal func SubstituteInstanceMethodForOwner(owner StructSymbol, method FunctionSymbol) FunctionSymbol {
            if owner.Definition == nil || object.ReferenceEquals(owner.Definition, owner) {
                return method
            }
            let returnType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(owner, method.Type)
            var paramsChanged = false
            let paramBuilder = ImmutableArray.CreateBuilder[ParameterSymbol](method.Parameters.Length)
            for param in method.Parameters {
                let substitutedParamType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                    owner,
                    param.Type
                )
                if !object.ReferenceEquals(substitutedParamType, param.Type) {
                    paramsChanged = true
                }
                paramBuilder.Add(ParameterSymbol(param, substitutedParamType))
            }
            if !paramsChanged && object.ReferenceEquals(returnType, method.Type) && !method.IsAsyncOrSuspending {
                return method
            }
            let substitutedParams = paramBuilder.MoveToImmutable()
            let explicitReceiver ParameterSymbol? = if method.ExplicitReceiverParameter != nil &&
                substitutedParams.Length > 0 {
                substitutedParams[0]
            } else {
                default(ParameterSymbol?)
            }
            let clone = FunctionSymbol(
                method.Name,
                substitutedParams,
                returnType,
                method.Declaration,
                method.Package,
                method.Accessibility,
                cast[TypeSymbol?](owner),
                explicitReceiver,
                method.IsOpen,
                method.IsOverride
            ){
                OverriddenMethod = method.OverriddenMethod,
                ExternalOverriddenMethod = method.ExternalOverriddenMethod,
                ExternalOverrideContainingType = method.ExternalOverrideContainingType,
                IsAsync = method.IsAsync,
                IsUnsafe = method.IsUnsafe,
                ReturnRefKind = method.ReturnRefKind,
                IsAsyncVoid = method.IsAsyncVoid,
                AsyncReturnsValueTask = method.AsyncReturnsValueTask,
                SuspendingKind = method.SuspendingKind,
                IsSpecialName = method.IsSpecialName,
                IsInitOnlySetter = method.IsInitOnlySetter,
                StateMachineType = method.StateMachineType,
                IsRuntimeAsyncEmitted = method.IsRuntimeAsyncEmitted,
                TypeParameters = method.TypeParameters,
                OriginalDefinition = method.OriginalDefinition ?? method
            }
            if method.HasUnscopedRef {
                clone.MarkUnscopedRef()
            }
            return clone
        }

        internal func FindNearestSourceInterfaceOrigin(baseClass StructSymbol?, iface InterfaceSymbol) StructSymbol? {
            if baseClass == nil {
                return nil
            }
            for ancestor in baseClass.GetHierarchy() {
                for implemented in ancestor.Interfaces {
                    if ConformanceSignaturesEquivalent(implemented, iface) {
                        return ancestor
                    }
                }
            }
            return nil
        }

        internal func EnumerateHandleBackedClrInterfaceClosure(structSymbol StructSymbol) List[TypeSymbol] {
            let seen = List[TypeSymbol]()
            let closure = List[TypeSymbol]()
            if structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
                return closure
            }
            for declared in structSymbol.ImplementedClrInterfaces {
                if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    declared,
                    out var declDef,
                    out _,
                    out var imageSet
                ) ||
                    !declDef.IsInterface {
                    continue
                }
                let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, declared)
                let candidates = List[TypeSymbol]{declared}
                for inherited in MetadataAssignability.GetAllInterfaces(imageSet, declared, context) {
                    candidates.Add(inherited)
                }
                for candidate in candidates {
                    var already = false
                    for existing in seen {
                        if ExactInterfaceTypeMatches(existing, candidate) {
                            already = true
                            break
                        }
                    }
                    if !already {
                        seen.Add(candidate)
                        closure.Add(candidate)
                    }
                }
            }
            return closure
        }

        internal func FindNearestSourceClrInterfaceOrigin(baseClass StructSymbol?, slotOwner TypeSymbol) StructSymbol? {
            if baseClass == nil {
                return nil
            }
            for ancestor in baseClass.GetHierarchy() {
                for handleCandidate in EnumerateHandleBackedClrInterfaceClosure(ancestor) {
                    if ExactInterfaceTypeMatches(handleCandidate, slotOwner) {
                        return ancestor
                    }
                }
                for (symbolicIface, concreteIface) in EnumerateClrInterfaceClosure(ancestor) {
                    let candidateOwner = symbolicIface ??
                        (
                            if concreteIface == nil {
                                default(TypeSymbol?)
                            } else {
                                TypeSymbol.FromClrTypeWithoutNullability(
                                    concreteIface,
                                    NullabilityFreeReason.TypeStructure
                                )
                            }
                        )
                    if candidateOwner != nil && ExactInterfaceTypeMatches(candidateOwner, slotOwner) {
                        return ancestor
                    }
                }
            }
            return nil
        }

        internal func HasDirectExplicitInterfaceMethod(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceMethod FunctionSymbol
        ) bool {
            for candidate in structSymbol.Methods {
                if object.ReferenceEquals(candidate.ExplicitInterfaceMember, interfaceMethod) &&
                    ConformanceSignaturesEquivalent(candidate.ExplicitInterfaceClauseTarget, iface) {
                    return true
                }
            }
            return false
        }

        internal func HasDirectExplicitInterfaceProperty(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceProperty PropertySymbol
        ) bool {
            for candidate in structSymbol.Properties {
                if object.ReferenceEquals(candidate.ExplicitInterfaceMember, interfaceProperty) &&
                    ConformanceSignaturesEquivalent(candidate.ExplicitInterfaceClauseTarget, iface) {
                    return true
                }
            }
            return false
        }

        internal func HasDirectExplicitClrInterfaceMethod(
            structSymbol StructSymbol,
            slotOwner TypeSymbol,
            clrMethod MethodInfo
        ) bool {
            for candidate in structSymbol.Methods {
                if ExplicitClrSlotMatches(
                    candidate.ExplicitInterfaceSlotContainingType,
                    slotOwner,
                    candidate.ExplicitInterfaceSlot,
                    clrMethod
                ) {
                    return true
                }
            }
            return false
        }

        internal func HasDirectExplicitClrInterfaceProperty(
            structSymbol StructSymbol,
            slotOwner TypeSymbol,
            slotGetter MethodInfo?,
            slotSetter MethodInfo?
        ) bool {
            for candidate in structSymbol.Properties {
                if ExplicitClrPropertySlotMatches(candidate, slotOwner, slotGetter, slotSetter) {
                    return true
                }
            }
            return false
        }

        internal func HasDirectExplicitClrInterfaceEvent(
            structSymbol StructSymbol,
            slotOwner TypeSymbol,
            clrEvent EventInfo
        ) bool {
            for candidate in structSymbol.Events {
                if ExplicitClrSlotMatches(
                    candidate.ExplicitInterfaceSlotContainingType,
                    slotOwner,
                    candidate.ExplicitInterfaceAddSlot,
                    clrEvent.AddMethod
                ) ||
                    ExplicitClrSlotMatches(
                        candidate.ExplicitInterfaceSlotContainingType,
                        slotOwner,
                        candidate.ExplicitInterfaceRemoveSlot,
                        clrEvent.RemoveMethod
                    ) {
                    return true
                }
            }
            return false
        }

        private func IsTypeStrictlyBelowSourceOrigin(
            owner StructSymbol?,
            structSymbol StructSymbol,
            sourceOrigin StructSymbol?
        ) bool {
            if owner == nil {
                return false
            }
            let ownerDef = owner.Definition ?? owner
            let originDef = sourceOrigin?.Definition ?? sourceOrigin
            for current in structSymbol.GetHierarchy() {
                let currentDef = current.Definition ?? current
                if originDef != nil && object.ReferenceEquals(currentDef, originDef) {
                    return false
                }
                if object.ReferenceEquals(currentDef, ownerDef) {
                    return true
                }
            }
            return false
        }

        private func FindPropertyDeclaringStruct(structSymbol StructSymbol, property PropertySymbol) StructSymbol? {
            let targetDef = property.OriginalDefinition ?? property
            for current in structSymbol.GetHierarchy() {
                let defCurrent = current.Definition ?? current
                for candidate in defCurrent.Properties {
                    if object.ReferenceEquals(candidate, targetDef) ||
                        (
                            targetDef.Declaration != nil &&
                                object.ReferenceEquals(candidate.Declaration, targetDef.Declaration)
                        ) {
                        return current
                    }
                }
            }
            return nil
        }

        private func FindEventDeclaringStruct(structSymbol StructSymbol, ev EventSymbol) StructSymbol? {
            for current in structSymbol.GetHierarchy() {
                let defCurrent = current.Definition ?? current
                for candidate in defCurrent.Events {
                    if object.ReferenceEquals(candidate, ev) {
                        return current
                    }
                }
            }
            return nil
        }

        internal func FindImportedClrInterfaceOriginType(importedBase TypeSymbol, slotOwner TypeSymbol) Type? {
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var initialClr) ||
                !ClrTypeImplementsInterface(importedBase, slotOwner) {
                return nil
            }
            var current Type? = initialClr
            var fallbackOrigin Type? = nil
            while current != nil {
                let currentSymbol = MemberLookup.GetClrAncestorTypeSymbol(importedBase, current)
                // Check declared InterfaceImpl rows first so an intermediate imported
                // class that re-lists the interface (or a derived interface) is the origin.
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(currentSymbol) {
                    if MetadataTypeSymbolQueries.IsImportedInterface(rel) &&
                        (ExactInterfaceTypeMatches(rel, slotOwner) || ClrTypeImplementsInterface(rel, slotOwner)) {
                        return current
                    }
                }
                let baseClr = current.BaseType
                if baseClr == nil ||
                    !ClrTypeImplementsInterface(
                        MemberLookup.GetClrAncestorTypeSymbol(importedBase, baseClr),
                        slotOwner
                    ) {
                    fallbackOrigin = current
                    break
                }
                current = baseClr
            }
            return fallbackOrigin
        }

        internal func IsImportedMethodIntroducedBelowOrigin(
            candidate MethodInfo,
            declaringType Type?,
            originType Type?
        ) bool {
            if declaringType == nil || originType == nil {
                return false
            }
            let originDef = NormalizeGenericTypeDefinition(originType)
            if ClrTypeUtilities.AreSame(NormalizeGenericTypeDefinition(declaringType), originDef) {
                return false
            }
            let baseSlot = ClrSignatureMetadata.GetBaseSlotDefinition(candidate)
            let introducedType = baseSlot.DeclaringType ?? declaringType
            let introducedDef = NormalizeGenericTypeDefinition(introducedType)
            if ClrTypeUtilities.AreSame(introducedDef, originDef) {
                return false
            }
            let visited = HashSet[(Module, int32)]()
            if !ClrTypeUtilities.IsUnfinishedEmitType(introducedDef) &&
                !ClrTypeUtilities.IsTypeBuilderInstantiation(introducedDef) {
                visited.Add((introducedDef.Module, introducedDef.MetadataToken))
            }
            var walk = ClrTypeUtilities.SafeGetBaseType(introducedDef)
            while walk != nil {
                let walkDef = NormalizeGenericTypeDefinition(walk)
                if !ClrTypeUtilities.IsUnfinishedEmitType(walkDef) &&
                    !ClrTypeUtilities.IsTypeBuilderInstantiation(walkDef) &&
                    !visited.Add((walkDef.Module, walkDef.MetadataToken)) {
                    break
                }
                if ClrTypeUtilities.AreSame(walkDef, originDef) {
                    return true
                }
                walk = ClrTypeUtilities.SafeGetBaseType(walkDef)
            }
            return false
        }

        private func NormalizeGenericTypeDefinition(type Type) Type ->
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            type.GetGenericTypeDefinition()
        } else {
            type
        }

        internal func IsOverrideIntroducedBelowOrigin(
            candidate FunctionSymbol,
            structSymbol StructSymbol,
            sourceOrigin StructSymbol?,
            importedOrigin Type? = nil
        ) bool {
            if !candidate.IsOverride {
                return true
            }
            var root = candidate
            while root.OverriddenMethod is {} nextOverridden {
                root = nextOverridden
            }
            if root.ExternalOverriddenMethod is {} externalBase {
                return sourceOrigin == nil &&
                    IsImportedMethodIntroducedBelowOrigin(externalBase, externalBase.DeclaringType, importedOrigin)
            }
            return IsTypeStrictlyBelowSourceOrigin(root.ReceiverType as StructSymbol, structSymbol, sourceOrigin)
        }

        internal func IsOverrideIntroducedBelowOrigin(
            candidate PropertySymbol,
            structSymbol StructSymbol,
            sourceOrigin StructSymbol?,
            importedOrigin Type? = nil
        ) bool {
            if !candidate.IsOverride {
                return true
            }
            var root = candidate
            while root.OverriddenProperty is {} nextOverridden {
                root = nextOverridden
            }
            if root.ExternalOverriddenGetter is {} externalGetter {
                return sourceOrigin == nil &&
                    IsImportedMethodIntroducedBelowOrigin(externalGetter, externalGetter.DeclaringType, importedOrigin)
            }
            if root.ExternalOverriddenSetter is {} externalSetter {
                return sourceOrigin == nil &&
                    IsImportedMethodIntroducedBelowOrigin(externalSetter, externalSetter.DeclaringType, importedOrigin)
            }
            let rootOwner = FindPropertyDeclaringStruct(structSymbol, root)
            return IsTypeStrictlyBelowSourceOrigin(rootOwner, structSymbol, sourceOrigin)
        }

        internal func IsOverrideIntroducedBelowOrigin(
            candidate EventSymbol,
            structSymbol StructSymbol,
            sourceOrigin StructSymbol?,
            importedOrigin Type? = nil
        ) bool {
            if !candidate.IsOverride {
                return true
            }
            var root = candidate
            while root.OverriddenEvent is {} nextOverridden {
                root = nextOverridden
            }
            if root.ExternalOverriddenAddMethod is {} externalAdd {
                return sourceOrigin == nil &&
                    IsImportedMethodIntroducedBelowOrigin(externalAdd, externalAdd.DeclaringType, importedOrigin)
            }
            if root.ExternalOverriddenRemoveMethod is {} externalRemove {
                return sourceOrigin == nil &&
                    IsImportedMethodIntroducedBelowOrigin(externalRemove, externalRemove.DeclaringType, importedOrigin)
            }
            let rootOwner = FindEventDeclaringStruct(structSymbol, root)
            return IsTypeStrictlyBelowSourceOrigin(rootOwner, structSymbol, sourceOrigin)
        }

        private func IsValueTaskTypeSymbol(type TypeSymbol) bool -> DeclarationBinderHandleQueries.IsValueTaskType(type)

        private func AsyncReturnEnvelopeMatches(interfaceMethod FunctionSymbol, candidate FunctionSymbol) bool {
            if interfaceMethod.IsAsyncVoid ||
                candidate.IsAsyncVoid ||
                AsyncIteratorDetection.IsAsyncIteratorReturnType(interfaceMethod.Type) ||
                AsyncIteratorDetection.IsAsyncIteratorReturnType(candidate.Type) {
                return true
            }
            if !interfaceMethod.IsAsync && !candidate.IsAsync {
                return true
            }
            let interfaceIsValueTask = if interfaceMethod.IsAsync {
                interfaceMethod.AsyncReturnsValueTask
            } else {
                IsValueTaskTypeSymbol(interfaceMethod.Type)
            }
            let candidateIsValueTask = if candidate.IsAsync {
                candidate.AsyncReturnsValueTask
            } else {
                IsValueTaskTypeSymbol(candidate.Type)
            }
            return interfaceIsValueTask == candidateIsValueTask
        }

        /// Resolves a re-implemented user interface method declared strictly below
        /// [`sourceOrigin`](paramref), following ECMA-334 §18.6.6.
        internal func TryFindReimplementedInterfaceMethod(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceMethod FunctionSymbol,
            sourceOrigin StructSymbol,
            @NotNullWhen(true) out implementation FunctionSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?,
            requireCompatibleConstraints bool = true
        ) bool {
            implementation = nil
            declaringType = nil
            if HasDirectExplicitInterfaceMethod(structSymbol, iface, interfaceMethod) {
                return false
            }
            let originDef = sourceOrigin.Definition ?? sourceOrigin
            for current in structSymbol.GetHierarchy() {
                if object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.GetMethods(interfaceMethod.Name) {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                candidate.Accessibility != Accessibility.Public
                        ) ||
                        !IsOverrideIntroducedBelowOrigin(candidate, structSymbol, sourceOrigin) {
                        continue
                    }
                    let effective = SubstituteInstanceMethodForOwner(current, candidate)
                    let methodTypeParamMap IReadOnlyDictionary[
                        TypeParameterSymbol,
                        TypeSymbol
                    ]? = TryBuildMethodTypeParameterMap(interfaceMethod, effective)
                    if methodTypeParamMap != nil &&
                        AsyncReturnEnvelopeMatches(interfaceMethod, effective) &&
                        SignaturesMatch(
                            interfaceMethod,
                            GetCallableParameters(effective),
                            effective.Type,
                            effective.ReturnRefKind,
                            methodTypeParamMap,
                            effective.IsAsync,
                            effective.IsAsyncVoid
                        ) {
                        if requireCompatibleConstraints &&
                            TryFindUnsatisfiedUserGenericConstraint(
                                candidate,
                                current,
                                iface,
                                interfaceMethod,
                                out _,
                                out _,
                                out _
                            ) {
                            return false
                        }
                        implementation = candidate
                        declaringType = current
                        return true
                    }
                }
            }
            return false
        }

        /// Resolves a re-implemented user interface property or indexer declared
        /// strictly below [`sourceOrigin`](paramref), following ECMA-334 §18.6.6.
        internal func TryFindReimplementedInterfaceProperty(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            interfaceProperty PropertySymbol,
            sourceOrigin StructSymbol,
            @NotNullWhen(true) out implementation PropertySymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            implementation = nil
            declaringType = nil
            if HasDirectExplicitInterfaceProperty(structSymbol, iface, interfaceProperty) {
                return false
            }
            let typeParameterMap = BuildInterfaceTypeParameterMap(iface)
            let originDef = sourceOrigin.Definition ?? sourceOrigin
            for current in structSymbol.GetHierarchy() {
                if object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.Properties {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        candidate.Name != interfaceProperty.Name ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                (
                                    candidate.Accessibility != Accessibility.Public ||
                                        (
                                            interfaceProperty.HasGetter &&
                                                candidate.HasGetter &&
                                                candidate.GetterAccessibility != Accessibility.Public
                                        ) ||
                                        (
                                            interfaceProperty.HasSetter &&
                                                candidate.HasSetter &&
                                                candidate.SetterAccessibility != Accessibility.Public
                                        )
                                )
                        ) ||
                        candidate.IsIndexer != interfaceProperty.IsIndexer ||
                        candidate.Parameters.Length != interfaceProperty.Parameters.Length ||
                        (interfaceProperty.HasGetter && !candidate.HasGetter) ||
                        (interfaceProperty.HasSetter && !candidate.HasSetter) ||
                        InterfacePropertySetterKindsMismatch(interfaceProperty, candidate) ||
                        !IsOverrideIntroducedBelowOrigin(candidate, structSymbol, sourceOrigin) {
                        continue
                    }
                    var parametersMatch = true
                    for var i = 0; i < interfaceProperty.Parameters.Length; i++ {
                        if !ConformanceSignaturesEquivalent(
                            interfaceProperty.Parameters[i].Type,
                            candidate.Parameters[i].Type,
                            typeParameterMap
                        ) ||
                            !RefCapabilities.DeclarationSlotRefKindsCompatible(
                                interfaceProperty.Parameters[i].RefKind,
                                candidate.Parameters[i].RefKind
                            ) {
                            parametersMatch = false
                            break
                        }
                    }
                    if !parametersMatch ||
                        candidate.ReturnRefKind != interfaceProperty.ReturnRefKind ||
                        !IsInterfacePropertyTypeCompatible(
                            candidate.Type,
                            interfaceProperty.Type,
                            interfaceProperty.HasSetter,
                            typeParameterMap
                        ) {
                        continue
                    }
                    implementation = candidate
                    declaringType = current
                    return true
                }
            }
            return false
        }

        private func ImportedMethodsMatchInterfaceSlot(
            candidate MethodInfo,
            candidateOwner TypeSymbol,
            slot MethodInfo,
            slotOwner TypeSymbol
        ) bool {
            if candidate.Name != slot.Name || candidate.IsGenericMethodDefinition != slot.IsGenericMethodDefinition {
                return false
            }
            let candidateParams = candidate.GetParameters()
            let slotParams = slot.GetParameters()
            if candidateParams.Length != slotParams.Length {
                return false
            }
            var methodTypeArgs = default(ImmutableArray[TypeSymbol?])
            if slot.IsGenericMethodDefinition {
                let candidateGenericArgs = candidate.GetGenericArguments()
                let slotGenericArgs = slot.GetGenericArguments()
                if candidateGenericArgs.Length != slotGenericArgs.Length {
                    return false
                }
                let builder = ImmutableArray.CreateBuilder[TypeSymbol?](slotGenericArgs.Length)
                for var i = 0; i < slotGenericArgs.Length; i++ {
                    builder.Add(
                        TypeParameterSymbol(
                            slotGenericArgs[i].Name,
                            i,
                            TypeParameterConstraint.Any,
                            TypeParameterVariance.None
                        ){IsMethodTypeParameter = true}
                    )
                }
                methodTypeArgs = builder.MoveToImmutable()
            }
            if RefCapabilities.GetReturnRefKind(candidate) != RefCapabilities.GetReturnRefKind(slot) {
                return false
            }
            let candidateReturn = MemberLookup.GetClrMethodReturnTypeSymbol(candidateOwner, candidate, methodTypeArgs)
            let slotReturn = MemberLookup.GetClrMethodReturnTypeSymbol(slotOwner, slot, methodTypeArgs)
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(candidateReturn, slotReturn) {
                return false
            }
            for var i = 0; i < slotParams.Length; i++ {
                if !RefCapabilities.DeclarationSlotRefKindsCompatible(
                    RefCapabilities.GetParameterRefKind(candidateParams[i]),
                    RefCapabilities.GetParameterRefKind(slotParams[i])
                ) {
                    return false
                }
                let candidateParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
                    candidateOwner,
                    candidate,
                    i,
                    methodTypeArgs
                )
                let slotParamType = MemberLookup.GetClrMethodParameterTypeSymbol(slotOwner, slot, i, methodTypeArgs)
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(candidateParamType, slotParamType) {
                    return false
                }
            }
            return true
        }

        private func HasClrUnmanagedConstraint(parameter Type) bool {
            for attr in parameter.GetCustomAttributesData() {
                if attr.AttributeType.FullName == "System.Runtime.CompilerServices.IsUnmanagedAttribute" {
                    return true
                }
            }
            return false
        }

        private func UnwrapNullableConstraintType(
            type TypeSymbol
        ) TypeSymbol -> type.StripTopLevelReferenceNullability()

        private func TryGetMethodGenericPosition(type TypeSymbol, out position int32) bool {
            let unwrapped = UnwrapNullableConstraintType(type)
            if unwrapped is TypeParameterSymbol tp && tp.IsMethodTypeParameter {
                position = tp.Ordinal
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clrParam) &&
                clrParam.IsGenericParameter &&
                clrParam.DeclaringMethod != nil {
                position = clrParam.GenericParameterPosition
                return true
            }
            position = -1
            return false
        }

        private func ClrConstraintTypesEquivalent(first Type, second Type) bool {
            if first.IsGenericParameter && second.IsGenericParameter {
                if first.DeclaringMethod != nil && second.DeclaringMethod != nil {
                    return first.GenericParameterPosition == second.GenericParameterPosition
                }
                return ClrTypeUtilities.AreSame(first, second)
            }
            if first.IsArray && second.IsArray {
                return first.GetArrayRank() == second.GetArrayRank() &&
                    first.GetElementType() is {} firstElem &&
                    second.GetElementType() is {} secondElem &&
                    ClrConstraintTypesEquivalent(firstElem, secondElem)
            }
            if first.IsConstructedGenericType && second.IsConstructedGenericType {
                if !ClrTypeUtilities.AreSame(first.GetGenericTypeDefinition(), second.GetGenericTypeDefinition()) {
                    return false
                }
                let firstArgs = first.GetGenericArguments()
                let secondArgs = second.GetGenericArguments()
                if firstArgs.Length != secondArgs.Length {
                    return false
                }
                for var i = 0; i < firstArgs.Length; i++ {
                    if !ClrConstraintTypesEquivalent(firstArgs[i], secondArgs[i]) {
                        return false
                    }
                }
                return true
            }
            return ClrTypeUtilities.AreSame(first, second)
        }

        private func ConstraintTypeListsEquivalent(
            first ImmutableArray[TypeSymbol],
            second ImmutableArray[TypeSymbol],
            firstMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            secondMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let firstCount = if first.IsDefault {
                0
            } else {
                first.Length
            }
            let secondCount = if second.IsDefault {
                0
            } else {
                second.Length
            }
            if firstCount != secondCount {
                return false
            }
            for var i = 0; i < firstCount; i++ {
                if !ConstraintTypesEquivalent(
                    first[i],
                    second[i],
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                ) {
                    return false
                }
            }
            return true
        }

        private func IsExplicitNullableWrapperOverTypeParameter(type TypeSymbol) bool ->
        type.TryGetReferenceNullableUnderlying(out _) &&
            (UnwrapNullableConstraintType(type) is TypeParameterSymbol || TryGetMethodGenericPosition(type, out _))

        private func IsBareTypeParameter(type TypeSymbol) bool ->
        !type.IsStatedNullable &&
            (UnwrapNullableConstraintType(type) is TypeParameterSymbol || TryGetMethodGenericPosition(type, out _))

        private func ConstraintNullabilityEquivalent(
            first TypeSymbol,
            second TypeSymbol,
            firstMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            secondMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projectedFirst = SubstituteConstraintBound(first, firstMap)
            let projectedSecond = SubstituteConstraintBound(second, secondMap)
            if projectedFirst.ReferenceNullability == ReferenceNullabilityKind.Platform ||
                projectedSecond.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return true
            }
            if (IsExplicitNullableWrapperOverTypeParameter(projectedFirst) && IsBareTypeParameter(projectedSecond)) ||
                (IsExplicitNullableWrapperOverTypeParameter(projectedSecond) && IsBareTypeParameter(projectedFirst)) {
                return false
            }
            let firstNullable = IsExplicitlyNullableConstraintBound(projectedFirst, firstMap)
            let secondNullable = IsExplicitlyNullableConstraintBound(projectedSecond, secondMap)
            if firstNullable != secondNullable &&
                (
                    IsExplicitlyNonNullConstraintBound(projectedFirst, firstMap) ||
                        IsExplicitlyNonNullConstraintBound(projectedSecond, secondMap)
                ) {
                return false
            }
            return true
        }

        private func TryGetArrayConstraintShape(
            type TypeSymbol,
            out rank int32,
            out isSzArray bool,
            out fixedLength int32,
            @NotNullWhen(true) out elementType TypeSymbol?
        ) bool {
            let unwrapped = UnwrapNullableConstraintType(type)
            if unwrapped is ArrayTypeSymbol arr {
                rank = 1
                isSzArray = true
                fixedLength = arr.Length
                elementType = arr.ElementType
                return true
            }
            if unwrapped is SliceTypeSymbol slice {
                rank = 1
                isSzArray = true
                fixedLength = -1
                elementType = slice.ElementType
                return true
            }
            if unwrapped is RectangularArrayTypeSymbol rect {
                rank = rect.Rank
                isSzArray = false
                fixedLength = -1
                elementType = rect.ElementType
                return true
            }
            if unwrapped is MetadataArrayTypeSymbol metaArr {
                rank = 1
                isSzArray = metaArr.IsVector
                fixedLength = -1
                elementType = metaArr.ElementType
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clrArr) && clrArr.IsArray {
                rank = clrArr.GetArrayRank()
                isSzArray = clrArr.IsSZArray
                fixedLength = -1
                let positions = unwrapped.GetElementPositions()
                if !positions.IsDefaultOrEmpty {
                    elementType = positions[0]
                    return true
                }
                if clrArr.GetElementType() is {} clrElem {
                    elementType = TypeSymbol.FromClrTypeWithoutNullability(clrElem, NullabilityFreeReason.TypeStructure)
                    return true
                }
            }
            rank = 0
            isSzArray = false
            fixedLength = -1
            elementType = nil
            return false
        }

        private func ConstraintTypesEquivalent(
            first TypeSymbol,
            second TypeSymbol,
            ignoreTopLevelNullability bool = false,
            firstMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            secondMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projectedFirst = SubstituteConstraintBound(first, firstMap)
            let projectedSecond = SubstituteConstraintBound(second, secondMap)
            if !ignoreTopLevelNullability &&
                !ConstraintNullabilityEquivalent(projectedFirst, projectedSecond, firstMap, secondMap) {
                return false
            }
            let a = UnwrapNullableConstraintType(projectedFirst)
            let b = UnwrapNullableConstraintType(projectedSecond)
            if TryGetMethodGenericPosition(a, out var posA) && TryGetMethodGenericPosition(b, out var posB) {
                return posA == posB
            }
            if a is InterfaceSymbol ia && b is InterfaceSymbol ib {
                return object.ReferenceEquals(ia.Definition ?? ia, ib.Definition ?? ib) &&
                    ConstraintTypeListsEquivalent(ia.TypeArguments, ib.TypeArguments, firstMap, secondMap) &&
                    ConstraintTypeListsEquivalent(
                        ia.EnclosingTypeArguments,
                        ib.EnclosingTypeArguments,
                        firstMap,
                        secondMap
                    )
            }
            if a is StructSymbol sa && b is StructSymbol sb {
                return object.ReferenceEquals(sa.Definition ?? sa, sb.Definition ?? sb) &&
                    ConstraintTypeListsEquivalent(sa.TypeArguments, sb.TypeArguments, firstMap, secondMap) &&
                    ConstraintTypeListsEquivalent(
                        sa.EnclosingTypeArguments,
                        sb.EnclosingTypeArguments,
                        firstMap,
                        secondMap
                    )
            }
            if a is DelegateTypeSymbol da && b is DelegateTypeSymbol db {
                return object.ReferenceEquals(da.Definition ?? da, db.Definition ?? db) &&
                    ConstraintTypeListsEquivalent(da.TypeArguments, db.TypeArguments, firstMap, secondMap)
            }
            if TryGetArrayConstraintShape(a, out var rankA, out var isSzA, out var fixedLenA, out var elemA) &&
                TryGetArrayConstraintShape(b, out var rankB, out var isSzB, out var fixedLenB, out var elemB) {
                return rankA == rankB &&
                    isSzA == isSzB &&
                    fixedLenA == fixedLenB &&
                    ConstraintTypesEquivalent(elemA, elemB, ignoreTopLevelNullability: false, firstMap, secondMap)
            }
            if a is ChannelTypeSymbol ca && b is ChannelTypeSymbol cb {
                return ca.Direction == cb.Direction &&
                    ConstraintTypesEquivalent(
                        ca.ElementType,
                        cb.ElementType,
                        ignoreTopLevelNullability: false,
                        firstMap,
                        secondMap
                    )
            }
            if a is MapTypeSymbol ma && b is MapTypeSymbol mb {
                return ConstraintTypesEquivalent(
                    ma.KeyType,
                    mb.KeyType,
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                ) &&
                    ConstraintTypesEquivalent(
                        ma.ValueType,
                        mb.ValueType,
                        ignoreTopLevelNullability: false,
                        firstMap,
                        secondMap
                    )
            }
            if a is SequenceTypeSymbol sqa && b is SequenceTypeSymbol sqb {
                return ConstraintTypesEquivalent(
                    sqa.ElementType,
                    sqb.ElementType,
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                )
            }
            if a is AsyncSequenceTypeSymbol asqa && b is AsyncSequenceTypeSymbol asqb {
                return ConstraintTypesEquivalent(
                    asqa.ElementType,
                    asqb.ElementType,
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                )
            }
            if a is FunctionTypeSymbol fa && b is FunctionTypeSymbol fb {
                return fa.IsVariadic.SequenceEqual(fb.IsVariadic) &&
                    ConstraintTypesEquivalent(
                        fa.ReturnType,
                        fb.ReturnType,
                        ignoreTopLevelNullability: false,
                        firstMap,
                        secondMap
                    ) &&
                    ConstraintTypeListsEquivalent(fa.ParameterTypes, fb.ParameterTypes, firstMap, secondMap)
            }
            if a is PointerTypeSymbol pa && b is PointerTypeSymbol pb {
                return ConstraintTypesEquivalent(
                    pa.PointeeType,
                    pb.PointeeType,
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                )
            }
            if a is ByRefTypeSymbol bra && b is ByRefTypeSymbol brb {
                return ConstraintTypesEquivalent(
                    bra.PointeeType,
                    brb.PointeeType,
                    ignoreTopLevelNullability: false,
                    firstMap,
                    secondMap
                )
            }
            if a is TupleTypeSymbol ta && b is TupleTypeSymbol tb {
                return ConstraintTypeListsEquivalent(ta.ElementTypes, tb.ElementTypes, firstMap, secondMap)
            }
            if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
                return MetadataTypeSymbolQueries.AreSameDefinition(conA.Definition, conB.Definition) &&
                    ConstraintTypeListsEquivalent(conA.TypeArguments, conB.TypeArguments, firstMap, secondMap)
            }
            if a is MetadataTypeSymbol mdA && b is MetadataTypeSymbol mdB {
                return MetadataTypeSymbolQueries.AreSameDefinition(mdA, mdB)
            }
            if TryGetClrGenericConstraintShape(a, out var openA, out var argsA) &&
                TryGetClrGenericConstraintShape(b, out var openB, out var argsB) {
                return ClrTypeUtilities.AreSame(openA, openB) &&
                    ConstraintTypeListsEquivalent(argsA, argsB, firstMap, secondMap)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var clrA) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var clrB) &&
                !MemberLookup.IsSymbolicTypeArgument(a) &&
                !MemberLookup.IsSymbolicTypeArgument(b) {
                return ClrConstraintTypesEquivalent(clrA, clrB)
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(a, out _) ||
                MetadataTypeSymbolQueries.TryGetOwnerImageSet(b, out _) {
                return DeclarationBinderHandleQueries.AreSameImportedType(a, b)
            }
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b)
        }

        private func SubstituteConstraintBound(
            bound TypeSymbol,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) TypeSymbol -> if ifaceTypeParamMap != nil {
            StructSymbol.SubstituteTypeParameters(bound, ifaceTypeParamMap) ?? bound
        } else {
            bound
        }

        internal func TypeBoundImpliesNonUniversalReferenceType(
            bound TypeSymbol,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            visited HashSet[TypeSymbol]? = nil
        ) bool {
            let projected = SubstituteConstraintBound(bound, ifaceTypeParamMap)
            let unwrapped = UnwrapNullableConstraintType(projected)
            if unwrapped is StructSymbol s {
                return s.IsClass
            }
            if unwrapped is TypeParameterSymbol tp {
                // Only concrete non-universal class bounds along a dependent chain prove
                // reference-type identity; a dependent parameter's `class` flag does not
                // because `object` admits value types.
                let projectedClassConstraint = if tp.ClassConstraint is {} cc {
                    SubstituteConstraintBound(cc, ifaceTypeParamMap)
                } else {
                    default(TypeSymbol?)
                }
                if TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(projectedClassConstraint) {
                    return true
                }
                let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if !seen.Add(tp) {
                    return false
                }
                if tp.TypeParameterBound is {} depTp &&
                    TypeBoundImpliesNonUniversalReferenceType(depTp, ifaceTypeParamMap, seen) {
                    return true
                }
                if projectedClassConstraint is {} nextClass &&
                    TypeBoundImpliesNonUniversalReferenceType(nextClass, ifaceTypeParamMap, seen) {
                    return true
                }
                if tp.OwnerImageSet is {} tpSet {
                    for nested in MetadataAssignability.GetTypeParameterConstraints(tpSet, tp) {
                        if DeclarationBinderHandleQueries.MetadataTypeImpliesNonUniversalReferenceType(nested) ||
                            TypeBoundImpliesNonUniversalReferenceType(nested, ifaceTypeParamMap, seen) {
                            return true
                        }
                    }
                }
                return false
            }
            if DeclarationBinderHandleQueries.TryGetMetadataDefinition(unwrapped, out _) {
                return DeclarationBinderHandleQueries.MetadataTypeImpliesNonUniversalReferenceType(unwrapped)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clr) {
                if clr.IsGenericParameter {
                    let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    if !seen.Add(unwrapped) {
                        return false
                    }
                    for nested in clr.GetGenericParameterConstraints() {
                        if TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(nested) {
                            return true
                        }
                        if nested.IsGenericParameter &&
                            TypeBoundImpliesNonUniversalReferenceType(
                                TypeSymbol.FromClrTypeWithoutNullability(nested, NullabilityFreeReason.TypeStructure),
                                ifaceTypeParamMap,
                                seen
                            ) {
                            return true
                        }
                    }
                    return false
                }
                return TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(clr)
            }
            return false
        }

        private func SlotBoundsImplyReferenceType(
            slotBounds ImmutableArray[TypeSymbol],
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            for bound in slotBounds {
                if TypeBoundImpliesNonUniversalReferenceType(bound, ifaceTypeParamMap) {
                    return true
                }
            }
            return false
        }

        private func IsExplicitlyNonNullConstraintBound(
            bound TypeSymbol,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            visited HashSet[TypeSymbol]? = nil
        ) bool {
            let projected = SubstituteConstraintBound(bound, ifaceTypeParamMap)
            if projected.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return false
            }
            if projected.TryGetReferenceNullableUnderlying(out _) {
                return false
            }
            if projected is TypeParameterSymbol tp {
                if tp.ProvesNotNullConstraint {
                    return true
                }
                if ifaceTypeParamMap != nil && !tp.HasNullableClassBound && tp.ConstraintReferenceType is {} inner {
                    let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    if seen.Add(tp) {
                        return IsExplicitlyNonNullConstraintBound(inner, ifaceTypeParamMap, seen)
                    }
                }
                return false
            }
            return projected.ReferenceNullability == ReferenceNullabilityKind.NotNull
        }

        private func IsExplicitlyNullableConstraintBound(
            bound TypeSymbol,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projected = SubstituteConstraintBound(bound, ifaceTypeParamMap)
            if projected.TryGetReferenceNullableUnderlying(out _) {
                return true
            }
            if projected is TypeParameterSymbol tp {
                if IsExplicitlyNonNullConstraintBound(tp, ifaceTypeParamMap) {
                    return false
                }
                return tp.HasNullableConstraintWithoutNotNull
            }
            return projected.ReferenceNullability == ReferenceNullabilityKind.Nullable
        }

        private func SlotBoundsProveNotNull(
            slotBounds ImmutableArray[TypeSymbol],
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            for bound in slotBounds {
                if IsExplicitlyNonNullConstraintBound(bound, ifaceTypeParamMap) {
                    return true
                }
            }
            return false
        }

        private func ClrParameterProvesNotNull(
            param Type,
            attrs GenericParameterAttributes,
            bounds ImmutableArray[TypeSymbol]
        ) bool {
            if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 ||
                HasClrUnmanagedConstraint(param) ||
                ClrNullability.HasNotNullConstraint(param) {
                return true
            }
            if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                ClrNullability
                    .GetGenericParameterTypeSymbol(param)
                    .ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return true
            }
            return SlotBoundsProveNotNull(bounds)
        }

        private func ClrParameterAllowsObliviousNonNullClass(
            param Type,
            attrs GenericParameterAttributes,
            bounds ImmutableArray[TypeSymbol]
        ) bool {
            if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                ClrNullability
                    .GetGenericParameterTypeSymbol(param)
                    .ReferenceNullability == ReferenceNullabilityKind.Platform {
                return true
            }
            for bound in bounds {
                if bound.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                    TypeBoundImpliesNonUniversalReferenceType(bound) {
                    return true
                }
            }
            return false
        }

        private func IsReferenceTypeForConstraintVariance(
            type TypeSymbol,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projected = SubstituteConstraintBound(type, ifaceTypeParamMap)
            let unwrapped = UnwrapNullableConstraintType(projected)
            if unwrapped is StructSymbol s {
                return s.IsClass
            }
            if unwrapped is InterfaceSymbol ||
                unwrapped is DelegateTypeSymbol ||
                unwrapped is ArrayTypeSymbol ||
                unwrapped is SliceTypeSymbol ||
                unwrapped is RectangularArrayTypeSymbol ||
                unwrapped is ChannelTypeSymbol ||
                unwrapped is MapTypeSymbol ||
                unwrapped is FunctionTypeSymbol {
                return true
            }
            if unwrapped is TupleTypeSymbol ||
                unwrapped is PointerTypeSymbol ||
                unwrapped is ByRefTypeSymbol ||
                unwrapped is EnumSymbol {
                return false
            }
            if unwrapped is TypeParameterSymbol tp {
                if tp.OwnerImageSet is {} tpSet {
                    return MetadataAssignability.IsReferenceTypeForVariance(tpSet, tp)
                }
                return tp.ProvesNonUniversalReferenceConstraint ||
                    TypeBoundImpliesNonUniversalReferenceType(tp, ifaceTypeParamMap)
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(unwrapped, out var imageSet) {
                return MetadataAssignability.IsReferenceTypeForVariance(
                    imageSet,
                    unwrapped,
                    MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, unwrapped)
                )
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clr) {
                if clr.IsGenericParameter {
                    return (clr.GenericParameterAttributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                        TypeBoundImpliesNonUniversalReferenceType(unwrapped, ifaceTypeParamMap)
                }
                return !clr.IsValueType && !clr.IsByRef && !clr.IsPointer
            }
            return false
        }

        private func TryGetClrGenericConstraintShape(
            type TypeSymbol,
            @NotNullWhen(true) out openDefinition Type?,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            if type.HasNullabilityAnnotation &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var annotatedClr) &&
                annotatedClr.IsConstructedGenericType {
                let positions = type.GetElementPositions()
                if !positions.IsDefaultOrEmpty {
                    openDefinition = annotatedClr.GetGenericTypeDefinition()
                    typeArguments = positions
                    return true
                }
            }
            if type is ImportedTypeSymbol imported &&
                imported.OpenDefinition != nil &&
                !imported.TypeArguments.IsDefaultOrEmpty {
                openDefinition = imported.OpenDefinition
                typeArguments = imported.TypeArguments
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && clr.IsConstructedGenericType {
                openDefinition = clr.GetGenericTypeDefinition()
                let clrArgs = clr.GetGenericArguments()
                let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
                for arg in clrArgs {
                    builder.Add(TypeSymbol.FromClrTypeWithoutNullability(arg, NullabilityFreeReason.TypeStructure))
                }
                typeArguments = builder.MoveToImmutable()
                return true
            }
            openDefinition = nil
            typeArguments = default(ImmutableArray[TypeSymbol])
            return false
        }

        private func ConstraintTypeArgCovariantSatisfies(
            sourceArg TypeSymbol,
            targetArg TypeSymbol,
            sourceMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            targetMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projectedSource = SubstituteConstraintBound(sourceArg, sourceMap)
            let projectedTarget = SubstituteConstraintBound(targetArg, targetMap)
            if IsExplicitNullableWrapperOverTypeParameter(projectedSource) && IsBareTypeParameter(projectedTarget) {
                return false
            }
            if IsExplicitlyNonNullConstraintBound(projectedTarget, targetMap) &&
                IsExplicitlyNullableConstraintBound(projectedSource, sourceMap) {
                return false
            }
            if ConstraintTypesEquivalent(sourceArg, targetArg, ignoreTopLevelNullability: true, sourceMap, targetMap) {
                return true
            }
            if !IsReferenceTypeForConstraintVariance(sourceArg, sourceMap) ||
                !IsReferenceTypeForConstraintVariance(targetArg, targetMap) {
                return false
            }
            // Array covariance: same-shape reference-element arrays (e.g. string[] -> object[])
            // satisfy covariance when their element types do, preserving fixed-array length checks.
            if TryGetArrayConstraintShape(sourceArg, out var rankS, out var isSzS, out var fixedLenS, out var elemS) &&
                TryGetArrayConstraintShape(targetArg, out var rankT, out var isSzT, out var fixedLenT, out var elemT) {
                if rankS != rankT || isSzS != isSzT || (fixedLenT >= 0 && fixedLenS != fixedLenT) {
                    return false
                }
                return ConstraintTypeArgCovariantSatisfies(elemS, elemT, sourceMap, targetMap)
            }
            let targetUnwrapped = UnwrapNullableConstraintType(SubstituteConstraintBound(targetArg, targetMap))
            if MetadataTypeSymbolQueries.IsObjectType(targetUnwrapped) {
                return true
            }
            return ConstraintBoundSatisfies(sourceArg, targetArg, sourceMap, targetMap)
        }

        private func ClrVariantGenericConstraintSatisfies(
            sourceArgs ImmutableArray[TypeSymbol],
            targetArgs ImmutableArray[TypeSymbol],
            openDefinition Type,
            sourceMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            targetMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let defParams = openDefinition.GetGenericArguments()
            if sourceArgs.Length != targetArgs.Length || sourceArgs.Length != defParams.Length {
                return false
            }
            for var i = 0; i < defParams.Length; i++ {
                let variance = defParams[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                if variance == GenericParameterAttributes.Covariant {
                    if !ConstraintTypeArgCovariantSatisfies(sourceArgs[i], targetArgs[i], sourceMap, targetMap) {
                        return false
                    }
                } else if variance == GenericParameterAttributes.Contravariant {
                    if !ConstraintTypeArgCovariantSatisfies(targetArgs[i], sourceArgs[i], targetMap, sourceMap) {
                        return false
                    }
                } else if !ConstraintTypesEquivalent(
                    sourceArgs[i],
                    targetArgs[i],
                    ignoreTopLevelNullability: false,
                    sourceMap,
                    targetMap
                ) {
                    return false
                }
            }
            return true
        }

        private func UserVariantGenericConstraintSatisfies(
            sourceArgs ImmutableArray[TypeSymbol],
            targetArgs ImmutableArray[TypeSymbol],
            typeParameters ImmutableArray[TypeParameterSymbol],
            sourceMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            targetMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let count = if typeParameters.IsDefault {
                0
            } else {
                typeParameters.Length
            }
            let sourceCount = if sourceArgs.IsDefault {
                0
            } else {
                sourceArgs.Length
            }
            let targetCount = if targetArgs.IsDefault {
                0
            } else {
                targetArgs.Length
            }
            if sourceCount != targetCount || sourceCount != count {
                return false
            }
            for var i = 0; i < count; i++ {
                let variance = typeParameters[i].Variance
                if variance == TypeParameterVariance.Out {
                    if !ConstraintTypeArgCovariantSatisfies(sourceArgs[i], targetArgs[i], sourceMap, targetMap) {
                        return false
                    }
                } else if variance == TypeParameterVariance.In {
                    if !ConstraintTypeArgCovariantSatisfies(targetArgs[i], sourceArgs[i], targetMap, sourceMap) {
                        return false
                    }
                } else if !ConstraintTypesEquivalent(
                    sourceArgs[i],
                    targetArgs[i],
                    ignoreTopLevelNullability: false,
                    sourceMap,
                    targetMap
                ) {
                    return false
                }
            }
            return true
        }

        internal func ConstraintBoundSatisfies(
            candidateRaw TypeSymbol,
            requiredRaw TypeSymbol,
            candidateMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            requiredMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let projectedCandidate = SubstituteConstraintBound(candidateRaw, candidateMap)
            let projectedRequired = SubstituteConstraintBound(requiredRaw, requiredMap)
            let candidate = UnwrapNullableConstraintType(projectedCandidate)
            let required = UnwrapNullableConstraintType(projectedRequired)
            if ConstraintTypesEquivalent(
                projectedCandidate,
                projectedRequired,
                ignoreTopLevelNullability: true,
                candidateMap,
                requiredMap
            ) {
                return true
            }
            if candidate is TypeParameterSymbol candTp &&
                candTp.ConstraintReferenceType is {} innerBound &&
                !object.ReferenceEquals(innerBound, candidate) {
                let projectedInner = SubstituteConstraintBound(innerBound, candidateMap)
                if !(
                    IsExplicitlyNonNullConstraintBound(projectedRequired, requiredMap) &&
                        IsExplicitlyNullableConstraintBound(projectedInner, candidateMap)
                ) &&
                    ConstraintBoundSatisfies(projectedInner, projectedRequired, candidateMap, requiredMap) {
                    return true
                }
            }
            if candidate is DelegateTypeSymbol candDel &&
                required is DelegateTypeSymbol reqDel &&
                object.ReferenceEquals(candDel.Definition ?? candDel, reqDel.Definition ?? reqDel) &&
                UserVariantGenericConstraintSatisfies(
                    candDel.TypeArguments,
                    reqDel.TypeArguments,
                    (reqDel.Definition ?? reqDel).TypeParameters,
                    candidateMap,
                    requiredMap
                ) {
                return true
            }
            if candidate is StructSymbol candStruct {
                for ancestor in candStruct.GetHierarchy() {
                    if ConstraintTypesEquivalent(
                        ancestor,
                        projectedRequired,
                        ignoreTopLevelNullability: true,
                        candidateMap,
                        requiredMap
                    ) {
                        return true
                    }
                    if required is InterfaceSymbol reqIface {
                        for implIface in ancestor.Interfaces {
                            for baseIface in implIface.SelfAndAllBaseInterfaces() {
                                if ConstraintBoundSatisfies(baseIface, reqIface, candidateMap, requiredMap) {
                                    return true
                                }
                            }
                        }
                    } else if MetadataTypeSymbolQueries.IsImportedInterface(required) {
                        // Traverse preserved ImplementedClrInterfaces and annotated CLR
                        // relationship symbols so nested nullability is not erased.
                        let pending = Queue[TypeSymbol]()
                        let visitedClr = List[TypeSymbol]()
                        for declaredClr in ancestor.ImplementedClrInterfaces {
                            if declaredClr != nil {
                                pending.Enqueue(declaredClr)
                            }
                        }
                        while pending.Count > 0 {
                            let currentClr = pending.Dequeue()
                            var alreadyVisited = false
                            for seen in visitedClr {
                                if ConstraintTypesEquivalent(
                                    seen,
                                    currentClr,
                                    ignoreTopLevelNullability: false,
                                    candidateMap,
                                    candidateMap
                                ) {
                                    alreadyVisited = true
                                    break
                                }
                            }
                            if alreadyVisited {
                                continue
                            }
                            visitedClr.Add(currentClr)
                            if ConstraintBoundSatisfies(currentClr, projectedRequired, candidateMap, requiredMap) {
                                return true
                            }
                            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(currentClr, out var curSet) {
                                let curCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(curSet, currentClr)
                                for rel in MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(
                                    curSet,
                                    currentClr,
                                    curCtx
                                ) {
                                    pending.Enqueue(rel)
                                }
                            } else {
                                for rel in MemberLookup.GetClrRelationshipTypeSymbols(currentClr) {
                                    if MetadataTypeSymbolQueries.IsImportedInterface(rel) {
                                        pending.Enqueue(rel)
                                    }
                                }
                            }
                        }
                    }
                }
                if DeclarationBinderHandleQueries.GetNearestImportedBase(candStruct) is {} importedBase {
                    if ConstraintBoundSatisfies(importedBase, projectedRequired, candidateMap, requiredMap) {
                        return true
                    }
                }
                if candStruct.IsClass && MetadataTypeSymbolQueries.IsObjectType(required) {
                    return true
                }
                return false
            }
            if candidate is InterfaceSymbol candIface {
                if required is InterfaceSymbol reqIface {
                    let reqDef = reqIface.Definition ?? reqIface
                    for baseIface in candIface.SelfAndAllBaseInterfaces() {
                        if object.ReferenceEquals(baseIface.Definition ?? baseIface, reqDef) &&
                            ConstraintTypeListsEquivalent(
                                baseIface.EnclosingTypeArguments,
                                reqIface.EnclosingTypeArguments,
                                candidateMap,
                                requiredMap
                            ) &&
                            UserVariantGenericConstraintSatisfies(
                                baseIface.TypeArguments,
                                reqIface.TypeArguments,
                                reqDef.TypeParameters,
                                candidateMap,
                                requiredMap
                            ) {
                            return true
                        }
                    }
                } else if MetadataTypeSymbolQueries.IsImportedInterface(required) {
                    for baseIface in candIface.SelfAndAllBaseInterfaces() {
                        for clrBase in baseIface.BaseClrInterfaces {
                            if ConstraintBoundSatisfies(clrBase, projectedRequired, candidateMap, requiredMap) {
                                return true
                            }
                        }
                    }
                }
                return false
            }
            if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                required,
                out var reqMetaDef,
                out var reqMetaArgs,
                out var reqMetaSet
            ) &&
                !reqMetaArgs.IsDefaultOrEmpty &&
                (reqMetaDef.IsInterface || reqMetaDef.Kinds.IsDelegate) {
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    candidate,
                    out var candMetaDef,
                    out var candMetaArgs,
                    out _
                ) &&
                    MetadataTypeSymbolQueries.AreSameDefinition(candMetaDef, reqMetaDef) &&
                    MetadataVariantGenericConstraintSatisfies(
                        candMetaArgs,
                        reqMetaArgs,
                        reqMetaDef,
                        candidateMap,
                        requiredMap
                    ) {
                    return true
                }
                if reqMetaDef.IsInterface && MetadataTypeSymbolQueries.TryGetOwnerImageSet(candidate, out var candSet) {
                    let candCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(candSet, candidate)
                    for rel in MetadataAssignability.GetAllInterfaces(candSet, candidate, candCtx) {
                        if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                            rel,
                            out var relDef,
                            out var relArgs,
                            out _
                        ) &&
                            MetadataTypeSymbolQueries.AreSameDefinition(relDef, reqMetaDef) &&
                            MetadataVariantGenericConstraintSatisfies(
                                relArgs,
                                reqMetaArgs,
                                reqMetaDef,
                                candidateMap,
                                requiredMap
                            ) {
                            return true
                        }
                    }
                }
            }
            if TryGetClrGenericConstraintShape(required, out var reqOpenDef, out var reqArgs) &&
                (
                    reqOpenDef.IsInterface ||
                        reqOpenDef.BaseType?.FullName is "System.MulticastDelegate" or
                        "System.Delegate"
                ) {
                if TryGetClrGenericConstraintShape(candidate, out var candOpenDef, out var candArgs) &&
                    ClrTypeUtilities.AreSame(candOpenDef, reqOpenDef) &&
                    ClrVariantGenericConstraintSatisfies(candArgs, reqArgs, reqOpenDef, candidateMap, requiredMap) {
                    return true
                }
                if reqOpenDef.IsInterface && MetadataTypeSymbolQueries.HasLegacyClrType(candidate) {
                    let pending = Queue[TypeSymbol]()
                    let visited = List[TypeSymbol]()
                    // Traverse both annotated base classes and interfaces so interfaces
                    // inherited through an imported class hierarchy are discovered with nullability intact.
                    for rel in MemberLookup.GetClrRelationshipTypeSymbols(candidate) {
                        if MetadataTypeSymbolQueries.HasLegacyClrType(rel) &&
                            !MetadataTypeSymbolQueries.IsObjectType(rel) {
                            pending.Enqueue(rel)
                        }
                    }
                    while pending.Count > 0 {
                        let currentRel = pending.Dequeue()
                        var alreadyVisited = false
                        for seen in visited {
                            if ConstraintTypesEquivalent(
                                seen,
                                currentRel,
                                ignoreTopLevelNullability: false,
                                candidateMap,
                                candidateMap
                            ) {
                                alreadyVisited = true
                                break
                            }
                        }
                        if alreadyVisited {
                            continue
                        }
                        visited.Add(currentRel)
                        if MetadataTypeSymbolQueries.IsImportedInterface(currentRel) &&
                            TryGetClrGenericConstraintShape(currentRel, out var relOpenDef, out var relArgs) &&
                            ClrTypeUtilities.AreSame(relOpenDef, reqOpenDef) &&
                            ClrVariantGenericConstraintSatisfies(
                                relArgs,
                                reqArgs,
                                reqOpenDef,
                                candidateMap,
                                requiredMap
                            ) {
                            return true
                        }
                        for nextRel in MemberLookup.GetClrRelationshipTypeSymbols(currentRel) {
                            if MetadataTypeSymbolQueries.HasLegacyClrType(nextRel) &&
                                !MetadataTypeSymbolQueries.IsObjectType(nextRel) {
                                pending.Enqueue(nextRel)
                            }
                        }
                    }
                }
            }
            let requiredIsConstructedMetadata = DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                required,
                out _,
                out var reqCheckMetaArgs,
                out _
            ) &&
                !reqCheckMetaArgs.IsDefaultOrEmpty
            if MetadataTypeSymbolQueries.IsImportedInterface(required) &&
                !TryGetClrGenericConstraintShape(required, out _, out _) &&
                !requiredIsConstructedMetadata &&
                ClrTypeImplementsInterface(candidate, required) {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(candidate, out var baseSet) &&
                DeclarationBinderHandleQueries.IsImportedReferenceClassConstraint(required) {
                let baseCtx = MetadataTypeSymbolQueries.GetOrCreateImportContext(baseSet, candidate)
                var walk TypeSymbol? = MetadataTypeSubstitution.GetSubstitutedBaseType(baseSet, candidate, baseCtx)
                var depth = 0
                while walk != nil && depth < 64 {
                    if ConstraintTypesEquivalent(
                        walk,
                        projectedRequired,
                        ignoreTopLevelNullability: true,
                        candidateMap,
                        requiredMap
                    ) {
                        return true
                    }
                    walk = MetadataTypeSubstitution.GetSubstitutedBaseType(baseSet, walk, baseCtx)
                    depth++
                }
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(candidate, out var candClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(required, out var reqClr) &&
                reqClr.IsClass {
                var walk = candClr.BaseType
                while walk != nil {
                    if ConstraintTypesEquivalent(
                        MemberLookup.GetClrAncestorTypeSymbol(candidate, walk),
                        projectedRequired,
                        ignoreTopLevelNullability: true,
                        candidateMap,
                        requiredMap
                    ) {
                        return true
                    }
                    walk = walk.BaseType
                }
            }
            return false
        }

        private func MetadataVariantGenericConstraintSatisfies(
            sourceArgs ImmutableArray[TypeSymbol],
            targetArgs ImmutableArray[TypeSymbol],
            definition MetadataTypeSymbol,
            sourceMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil,
            targetMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let defParams = definition.GenericParameters
            if sourceArgs.Length != targetArgs.Length || sourceArgs.Length != defParams.Length {
                return false
            }
            for var i = 0; i < defParams.Length; i++ {
                let variance = defParams[i].Variance
                if variance == GenericParameterAttributes.Covariant {
                    if !ConstraintTypeArgCovariantSatisfies(sourceArgs[i], targetArgs[i], sourceMap, targetMap) {
                        return false
                    }
                } else if variance == GenericParameterAttributes.Contravariant {
                    if !ConstraintTypeArgCovariantSatisfies(targetArgs[i], sourceArgs[i], targetMap, sourceMap) {
                        return false
                    }
                } else if !ConstraintTypesEquivalent(
                    sourceArgs[i],
                    targetArgs[i],
                    ignoreTopLevelNullability: false,
                    sourceMap,
                    targetMap
                ) {
                    return false
                }
            }
            return true
        }

        private func SlotBoundsSatisfyBound(
            slotBounds ImmutableArray[TypeSymbol],
            requiredBound TypeSymbol,
            slotProvesNotNull bool = false,
            ifaceTypeParamMap Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) bool {
            let requiresNonNull = IsExplicitlyNonNullConstraintBound(requiredBound)
            if MetadataTypeSymbolQueries.IsObjectType(UnwrapNullableConstraintType(requiredBound)) {
                return !requiresNonNull || slotProvesNotNull
            }
            for slotBound in slotBounds {
                if requiresNonNull &&
                    IsExplicitlyNullableConstraintBound(slotBound, ifaceTypeParamMap) &&
                    !slotProvesNotNull {
                    continue
                }
                if ConstraintBoundSatisfies(slotBound, requiredBound, ifaceTypeParamMap) {
                    return true
                }
            }
            return false
        }

        internal func TryFindUnsatisfiedImportedGenericConstraint(
            candidate MethodInfo,
            candidateOwner TypeSymbol,
            slot MethodInfo,
            slotOwner TypeSymbol,
            out slotParamName string,
            out candidateParamName string,
            out missingConstraint string
        ) bool {
            slotParamName = string.Empty
            candidateParamName = string.Empty
            missingConstraint = string.Empty
            if !candidate.IsGenericMethodDefinition || !slot.IsGenericMethodDefinition {
                return false
            }
            let candArgs = candidate.GetGenericArguments()
            let slotArgs = slot.GetGenericArguments()
            if candArgs.Length != slotArgs.Length {
                return false
            }
            for var i = 0; i < candArgs.Length; i++ {
                let candParam = candArgs[i]
                let slotParam = slotArgs[i]
                let candAttrs = candParam.GenericParameterAttributes
                let slotAttrs = slotParam.GenericParameterAttributes
                let candBounds = MemberLookup.GetClrGenericParameterConstraintTypeSymbols(candidateOwner, candParam)
                let slotBounds = MemberLookup.GetClrGenericParameterConstraintTypeSymbols(slotOwner, slotParam)
                let slotProvesNotNull = ClrParameterProvesNotNull(slotParam, slotAttrs, slotBounds)
                let candParamNullability = ClrNullability.GetGenericParameterTypeSymbol(candParam).ReferenceNullability
                let slotParamNullability = ClrNullability.GetGenericParameterTypeSymbol(slotParam).ReferenceNullability
                if (slotAttrs & GenericParameterAttributes.AllowByRefLike) != 0 &&
                    (candAttrs & GenericParameterAttributes.AllowByRefLike) == 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candParam.Name
                    missingConstraint = "allows ref struct"
                    return true
                }
                if HasClrUnmanagedConstraint(candParam) && !HasClrUnmanagedConstraint(slotParam) {
                    slotParamName = slotParam.Name
                    candidateParamName = candParam.Name
                    missingConstraint = "unmanaged"
                    return true
                }
                if (candAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
                    (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candParam.Name
                    missingConstraint = "struct"
                    return true
                }
                if (candAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
                    let slotHasRef = (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                        SlotBoundsImplyReferenceType(slotBounds)
                    let candRequiresNonNullClass = candParamNullability == ReferenceNullabilityKind.NotNull
                    let slotSatisfiesNonNullClass = slotProvesNotNull ||
                        ClrParameterAllowsObliviousNonNullClass(slotParam, slotAttrs, slotBounds)
                    if !slotHasRef || (candRequiresNonNullClass && !slotSatisfiesNonNullClass) {
                        slotParamName = slotParam.Name
                        candidateParamName = candParam.Name
                        missingConstraint = "class"
                        return true
                    }
                }
                if ClrNullability.HasNotNullConstraint(candParam) && !slotProvesNotNull {
                    slotParamName = slotParam.Name
                    candidateParamName = candParam.Name
                    missingConstraint = "notnull"
                    return true
                }
                if (candAttrs & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                    (
                        slotAttrs & (
                            GenericParameterAttributes.DefaultConstructorConstraint |
                            GenericParameterAttributes.NotNullableValueTypeConstraint
                        )
                    ) == 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candParam.Name
                    missingConstraint = "new()"
                    return true
                }
                for candBound in candBounds {
                    if MetadataTypeSymbolQueries.HasFullName(candBound, "System.ValueType") &&
                        (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                        continue
                    }
                    if !SlotBoundsSatisfyBound(slotBounds, candBound, slotProvesNotNull) {
                        slotParamName = slotParam.Name
                        candidateParamName = candParam.Name
                        missingConstraint = SymbolDisplay.ToTypeDisplayString(candBound)
                        return true
                    }
                }
            }
            return false
        }

        internal func TryFindUnsatisfiedSourceForClrGenericConstraint(
            candidate FunctionSymbol,
            declaringType StructSymbol,
            slot MethodInfo,
            slotOwner TypeSymbol,
            out slotParamName string,
            out candidateParamName string,
            out missingConstraint string
        ) bool {
            slotParamName = string.Empty
            candidateParamName = string.Empty
            missingConstraint = string.Empty
            if candidate.TypeParameters.IsDefaultOrEmpty || !slot.IsGenericMethodDefinition {
                return false
            }
            let slotArgs = slot.GetGenericArguments()
            if candidate.TypeParameters.Length != slotArgs.Length {
                return false
            }
            for var i = 0; i < slotArgs.Length; i++ {
                let candTp = candidate.TypeParameters[i]
                let slotParam = slotArgs[i]
                let slotAttrs = slotParam.GenericParameterAttributes
                let slotBounds = MemberLookup.GetClrGenericParameterConstraintTypeSymbols(slotOwner, slotParam)
                let slotProvesNotNull = ClrParameterProvesNotNull(slotParam, slotAttrs, slotBounds)
                if (slotAttrs & GenericParameterAttributes.AllowByRefLike) != 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "allows ref struct"
                    return true
                }
                if candTp.HasUnmanagedConstraint && !HasClrUnmanagedConstraint(slotParam) {
                    slotParamName = slotParam.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "unmanaged"
                    return true
                }
                if candTp.HasValueTypeConstraint &&
                    (slotAttrs & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "struct"
                    return true
                }
                if candTp.HasReferenceTypeConstraint {
                    let slotHasRef = (slotAttrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 ||
                        SlotBoundsImplyReferenceType(slotBounds)
                    let candRequiresNonNullClass = !candTp.HasNullableReferenceTypeConstraint
                    let slotSatisfiesNonNullClass = slotProvesNotNull ||
                        ClrParameterAllowsObliviousNonNullClass(slotParam, slotAttrs, slotBounds)
                    if !slotHasRef || (candRequiresNonNullClass && !slotSatisfiesNonNullClass) {
                        slotParamName = slotParam.Name
                        candidateParamName = candTp.Name
                        missingConstraint = "class"
                        return true
                    }
                }
                if candTp.HasNotNullConstraint && !slotProvesNotNull {
                    slotParamName = slotParam.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "notnull"
                    return true
                }
                if candTp.HasDefaultConstructorConstraint &&
                    (
                        slotAttrs & (
                            GenericParameterAttributes.DefaultConstructorConstraint |
                            GenericParameterAttributes.NotNullableValueTypeConstraint
                        )
                    ) == 0 {
                    slotParamName = slotParam.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "new()"
                    return true
                }
                if candTp.ConstraintReferenceType is {} rawBound {
                    let projectedBound = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                        declaringType,
                        rawBound
                    )
                    if !SlotBoundsSatisfyBound(slotBounds, projectedBound, slotProvesNotNull) {
                        slotParamName = slotParam.Name
                        candidateParamName = candTp.Name
                        missingConstraint = SymbolDisplay.ToTypeDisplayString(projectedBound)
                        return true
                    }
                }
            }
            return false
        }

        internal func TryFindUnsatisfiedUserGenericConstraint(
            candidate FunctionSymbol,
            declaringType StructSymbol,
            iface InterfaceSymbol,
            slot FunctionSymbol,
            out slotParamName string,
            out candidateParamName string,
            out missingConstraint string
        ) bool {
            slotParamName = string.Empty
            candidateParamName = string.Empty
            missingConstraint = string.Empty
            if candidate.TypeParameters.IsDefaultOrEmpty || slot.TypeParameters.IsDefaultOrEmpty {
                return false
            }
            if candidate.TypeParameters.Length != slot.TypeParameters.Length {
                return false
            }
            let ifaceTypeParamMap = BuildInterfaceTypeParameterMap(iface)
            for var i = 0; i < slot.TypeParameters.Length; i++ {
                let candTp = candidate.TypeParameters[i]
                let slotTp = slot.TypeParameters[i]
                let slotBounds = if slotTp.ConstraintReferenceType is {} rawSlotBound {
                    let projectedSlotBound = if ifaceTypeParamMap != nil {
                        StructSymbol.SubstituteTypeParameters(rawSlotBound, ifaceTypeParamMap) ?? rawSlotBound
                    } else {
                        rawSlotBound
                    }
                    ImmutableArray.Create(projectedSlotBound)
                } else {
                    ImmutableArray[TypeSymbol].Empty
                }
                let slotProvesNotNull = slotTp.HasNotNullConstraint ||
                    (slotTp.HasReferenceTypeConstraint && !slotTp.HasNullableReferenceTypeConstraint) ||
                    slotTp.HasValueTypeConstraint ||
                    slotTp.HasUnmanagedConstraint ||
                    SlotBoundsProveNotNull(slotBounds, ifaceTypeParamMap)
                if candTp.HasUnmanagedConstraint && !slotTp.HasUnmanagedConstraint {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "unmanaged"
                    return true
                }
                if candTp.HasValueTypeConstraint && !slotTp.HasValueTypeConstraint {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "struct"
                    return true
                }
                if candTp.HasReferenceTypeConstraint {
                    let slotHasRef = slotTp.HasReferenceTypeConstraint ||
                        SlotBoundsImplyReferenceType(slotBounds, ifaceTypeParamMap)
                    let candRequiresNonNullClass = !candTp.HasNullableReferenceTypeConstraint
                    if !slotHasRef || (candRequiresNonNullClass && !slotProvesNotNull) {
                        slotParamName = slotTp.Name
                        candidateParamName = candTp.Name
                        missingConstraint = "class"
                        return true
                    }
                }
                if candTp.HasNotNullConstraint && !slotProvesNotNull {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "notnull"
                    return true
                }
                if candTp.HasDefaultConstructorConstraint &&
                    !slotTp.HasDefaultConstructorConstraint &&
                    !slotTp.HasValueTypeConstraint {
                    slotParamName = slotTp.Name
                    candidateParamName = candTp.Name
                    missingConstraint = "new()"
                    return true
                }
                if candTp.ConstraintReferenceType is {} rawBound {
                    let projectedBound = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                        declaringType,
                        rawBound
                    )
                    if !SlotBoundsSatisfyBound(slotBounds, projectedBound, slotProvesNotNull, ifaceTypeParamMap) {
                        slotParamName = slotTp.Name
                        candidateParamName = candTp.Name
                        missingConstraint = SymbolDisplay.ToTypeDisplayString(projectedBound)
                        return true
                    }
                }
            }
            return false
        }

        /// Resolves a re-implemented imported CLR interface method declared
        /// strictly below the nearest ancestor implementing [`slotOwnerSymbol`](paramref).
        internal func TryFindReimplementedClrInterfaceMethod(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            clrMethod MethodInfo,
            openMethod MethodInfo?,
            symbolicArgs ImmutableArray[TypeSymbol],
            sourceOrigin StructSymbol?,
            out sourceImpl FunctionSymbol?,
            out sourceDeclaringType StructSymbol?,
            out importedImpl MethodInfo?,
            out importedDeclaringType TypeSymbol?,
            requireCompatibleConstraints bool = true
        ) bool {
            sourceImpl = nil
            sourceDeclaringType = nil
            importedImpl = nil
            importedDeclaringType = nil
            if HasDirectExplicitClrInterfaceMethod(structSymbol, slotOwnerSymbol, clrMethod) {
                return false
            }
            let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
            let importedOrigin Type? = if sourceOrigin == nil && importedBase != nil {
                FindImportedClrInterfaceOriginType(importedBase, slotOwnerSymbol)
            } else {
                default(Type?)
            }
            let originDef = sourceOrigin?.Definition ?? sourceOrigin
            for current in structSymbol.GetHierarchy() {
                if originDef != nil && object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.GetMethods(clrMethod.Name) {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                candidate.Accessibility != Accessibility.Public
                        ) ||
                        !IsOverrideIntroducedBelowOrigin(candidate, structSymbol, sourceOrigin, importedOrigin) {
                        continue
                    }
                    let effective = SubstituteInstanceMethodForOwner(current, candidate)
                    let matches = if openMethod != nil && !symbolicArgs.IsDefaultOrEmpty {
                        MemberLookup.MethodMatchesSymbolicClrInterfaceSignature(effective, openMethod, symbolicArgs)
                    } else {
                        MemberLookup.MethodMatchesClrSignature(effective, clrMethod)
                    }
                    if matches {
                        if requireCompatibleConstraints &&
                            TryFindUnsatisfiedSourceForClrGenericConstraint(
                                candidate,
                                current,
                                clrMethod,
                                slotOwnerSymbol,
                                out _,
                                out _,
                                out _
                            ) {
                            return false
                        }
                        sourceImpl = candidate
                        sourceDeclaringType = current
                        return true
                    }
                }
            }
            if sourceOrigin != nil || importedBase == nil || importedOrigin == nil {
                return false
            }
            var walk Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var baseClr) {
                baseClr
            } else {
                nil
            }
            while walk != nil && !ClrTypeUtilities.AreSame(walk, importedOrigin) {
                let walkSymbol = MemberLookup.GetClrAncestorTypeSymbol(importedBase, walk)
                for candidate in ClrTypeUtilities.SafeGetMethods(
                    walk,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if candidate.IsSpecialName || candidate.Name != clrMethod.Name {
                        continue
                    }
                    if !IsImportedMethodIntroducedBelowOrigin(candidate, walk, importedOrigin) {
                        continue
                    }
                    if ImportedMethodsMatchInterfaceSlot(candidate, walkSymbol, clrMethod, slotOwnerSymbol) {
                        if requireCompatibleConstraints &&
                            TryFindUnsatisfiedImportedGenericConstraint(
                                candidate,
                                walkSymbol,
                                clrMethod,
                                slotOwnerSymbol,
                                out _,
                                out _,
                                out _
                            ) {
                            return false
                        }
                        importedImpl = candidate
                        importedDeclaringType = walkSymbol
                        return true
                    }
                }
                walk = walk.BaseType
            }
            return false
        }

        /// Resolves a re-implemented imported CLR interface property or indexer
        /// declared strictly below the nearest ancestor implementing [`slotOwnerSymbol`](paramref).
        internal func TryFindReimplementedClrInterfaceProperty(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            clrProperty PropertyInfo,
            openProperty PropertyInfo?,
            symbolicArgs ImmutableArray[TypeSymbol],
            sourceOrigin StructSymbol?,
            out sourceImpl PropertySymbol?,
            out sourceDeclaringType StructSymbol?,
            out importedImpl PropertyInfo?,
            out importedDeclaringType TypeSymbol?
        ) bool {
            sourceImpl = nil
            sourceDeclaringType = nil
            importedImpl = nil
            importedDeclaringType = nil
            let slotGetter = clrProperty.GetMethod
            let slotSetter = clrProperty.SetMethod
            if HasDirectExplicitClrInterfaceProperty(structSymbol, slotOwnerSymbol, slotGetter, slotSetter) {
                return false
            }
            let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
            let importedOrigin Type? = if sourceOrigin == nil && importedBase != nil {
                FindImportedClrInterfaceOriginType(importedBase, slotOwnerSymbol)
            } else {
                default(Type?)
            }
            let originDef = sourceOrigin?.Definition ?? sourceOrigin
            for current in structSymbol.GetHierarchy() {
                if originDef != nil && object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.Properties {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                (
                                    candidate.Accessibility != Accessibility.Public ||
                                        (
                                            slotGetter != nil &&
                                                candidate.HasGetter &&
                                                candidate.GetterAccessibility != Accessibility.Public
                                        ) ||
                                        (
                                            slotSetter != nil &&
                                                candidate.HasSetter &&
                                                candidate.SetterAccessibility != Accessibility.Public
                                        )
                                )
                        ) ||
                        (slotGetter != nil && !candidate.HasGetter) ||
                        (
                            slotSetter != nil &&
                                (
                                    !candidate.HasSetter ||
                                        candidate.IsInitOnly != ImportedTypeSymbol.IsInitOnlySetter(slotSetter)
                                )
                        ) ||
                        !IsOverrideIntroducedBelowOrigin(candidate, structSymbol, sourceOrigin, importedOrigin) {
                        continue
                    }
                    let matches = if openProperty != nil && !symbolicArgs.IsDefaultOrEmpty {
                        MemberLookup.PropertyMatchesSymbolicClrInterfaceSignature(candidate, openProperty, symbolicArgs)
                    } else {
                        MemberLookup.PropertyMatchesClrInterfaceSignature(candidate, slotOwnerSymbol, clrProperty)
                    }
                    if matches {
                        sourceImpl = candidate
                        sourceDeclaringType = current
                        return true
                    }
                }
            }
            if sourceOrigin != nil || importedBase == nil || importedOrigin == nil {
                return false
            }
            var walk Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var baseClr) {
                baseClr
            } else {
                nil
            }
            while walk != nil && !ClrTypeUtilities.AreSame(walk, importedOrigin) {
                let walkSymbol = MemberLookup.GetClrAncestorTypeSymbol(importedBase, walk)
                for candidate in ClrTypeUtilities.SafeGetProperties(
                    walk,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if candidate.Name != clrProperty.Name {
                        continue
                    }
                    let candGetter = candidate.GetGetMethod(nonPublic: false)
                    let candSetter = candidate.GetSetMethod(nonPublic: false)
                    if (slotGetter != nil && candGetter == nil) || (slotSetter != nil && candSetter == nil) {
                        continue
                    }
                    let getterMatches = slotGetter == nil ||
                        (
                            IsImportedMethodIntroducedBelowOrigin(candGetter!!, walk, importedOrigin) &&
                                ImportedMethodsMatchInterfaceSlot(candGetter!!, walkSymbol, slotGetter, slotOwnerSymbol)
                        )
                    let setterMatches = slotSetter == nil ||
                        (
                            IsImportedMethodIntroducedBelowOrigin(candSetter!!, walk, importedOrigin) &&
                                ImportedTypeSymbol.IsInitOnlySetter(
                                    candSetter!!
                                ) == ImportedTypeSymbol.IsInitOnlySetter(slotSetter) &&
                                ImportedMethodsMatchInterfaceSlot(candSetter!!, walkSymbol, slotSetter, slotOwnerSymbol)
                        )
                    if getterMatches && setterMatches {
                        importedImpl = candidate
                        importedDeclaringType = walkSymbol
                        return true
                    }
                }
                walk = walk.BaseType
            }
            return false
        }

        /// Resolves a re-implemented imported CLR interface event declared on an
        /// imported intermediate base strictly below the interface's origin.
        internal func TryFindReimplementedImportedClrInterfaceEvent(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            clrEvent EventInfo,
            sourceOrigin StructSymbol?,
            @NotNullWhen(true) out importedImpl EventInfo?,
            @NotNullWhen(true) out importedDeclaringType TypeSymbol?
        ) bool {
            importedImpl = nil
            importedDeclaringType = nil
            if sourceOrigin != nil || HasDirectExplicitClrInterfaceEvent(structSymbol, slotOwnerSymbol, clrEvent) {
                return false
            }
            let importedBase = DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol)
            if importedBase == nil {
                return false
            }
            let importedOrigin = FindImportedClrInterfaceOriginType(importedBase, slotOwnerSymbol)
            if importedOrigin == nil {
                return false
            }
            // Skip the imported fallback when a nearer source event already satisfies this slot.
            let slotType = MemberLookup.GetClrEventHandlerTypeSymbol(slotOwnerSymbol, clrEvent)
            for current in structSymbol.GetHierarchy() {
                for candidate in current.Events {
                    let candidateType = DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(
                        current,
                        candidate.Type
                    )
                    if !candidate.HasExplicitInterfaceClause &&
                        candidate.Name == clrEvent.Name &&
                        (
                            object.ReferenceEquals(current, structSymbol) ||
                                candidate.Accessibility == Accessibility.Public
                        ) &&
                        IsOverrideIntroducedBelowOrigin(candidate, structSymbol, sourceOrigin, importedOrigin) &&
                        ConformanceSignaturesEquivalent(slotType, candidateType) {
                        return false
                    }
                }
            }
            let slotAdd = clrEvent.AddMethod
            let slotRemove = clrEvent.RemoveMethod
            var walk Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var baseClr) {
                baseClr
            } else {
                nil
            }
            while walk != nil && !ClrTypeUtilities.AreSame(walk, importedOrigin) {
                let walkSymbol = MemberLookup.GetClrAncestorTypeSymbol(importedBase, walk)
                for candidate in ClrTypeUtilities.SafeGetEvents(
                    walk,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if candidate.Name != clrEvent.Name {
                        continue
                    }
                    let candAdd = candidate.GetAddMethod(nonPublic: false)
                    let candRemove = candidate.GetRemoveMethod(nonPublic: false)
                    if (slotAdd != nil && candAdd == nil) || (slotRemove != nil && candRemove == nil) {
                        continue
                    }
                    let addMatches = slotAdd == nil ||
                        (
                            IsImportedMethodIntroducedBelowOrigin(candAdd!!, walk, importedOrigin) &&
                                ImportedMethodsMatchInterfaceSlot(candAdd!!, walkSymbol, slotAdd, slotOwnerSymbol)
                        )
                    let removeMatches = slotRemove == nil ||
                        (
                            IsImportedMethodIntroducedBelowOrigin(candRemove!!, walk, importedOrigin) &&
                                ImportedMethodsMatchInterfaceSlot(candRemove!!, walkSymbol, slotRemove, slotOwnerSymbol)
                        )
                    if addMatches && removeMatches {
                        importedImpl = candidate
                        importedDeclaringType = walkSymbol
                        return true
                    }
                }
                walk = walk.BaseType
            }
            return false
        }

        internal func TryFindImplicitStaticVirtualPropertyImplementation(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            slotProp PropertySymbol,
            @NotNullWhen(true) out implementation PropertySymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            let typeParameterMap = BuildInterfaceTypeParameterMap(iface)
            for current in structSymbol.GetHierarchy() {
                for candidate in current.StaticProperties {
                    if candidate.Name == slotProp.Name &&
                        candidate.ReturnRefKind == slotProp.ReturnRefKind &&
                        MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) &&
                        (
                            object.ReferenceEquals(current, structSymbol) ||
                                candidate.Accessibility == Accessibility.Public
                        ) &&
                        IsInterfacePropertyTypeCompatible(
                            candidate.Type,
                            slotProp.Type,
                            slotProp.HasSetter,
                            typeParameterMap
                        ) {
                        implementation = candidate
                        declaringType = current
                        return true
                    }
                }
            }
            implementation = nil
            declaringType = nil
            return false
        }

        internal func TryFindClrStaticVirtualMethodImplementation(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            slot MethodInfo,
            openIface Type?,
            symbolicArgs ImmutableArray[TypeSymbol],
            @NotNullWhen(true) out implementation FunctionSymbol?,
            @NotNullWhen(true) out effectiveImplementation FunctionSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?,
            out hasStaticNameMatch bool
        ) bool {
            implementation = nil
            effectiveImplementation = nil
            declaringType = nil
            hasStaticNameMatch = false
            var openSlot MethodInfo? = nil
            if openIface != nil {
                openSlot = FindOpenStaticSlotForMethod(openIface, slot)
                if openSlot == nil {
                    return false
                }
            }
            if !structSymbol.StaticMethods.IsDefaultOrEmpty {
                for explicitCandidate in structSymbol.StaticMethods {
                    if ExplicitClrSlotMatches(
                        explicitCandidate.ExplicitInterfaceSlotContainingType,
                        slotOwnerSymbol,
                        explicitCandidate.ExplicitInterfaceSlot,
                        slot
                    ) {
                        implementation = explicitCandidate
                        effectiveImplementation = SubstituteStaticMethodForOwner(structSymbol, explicitCandidate)
                        declaringType = structSymbol
                        return true
                    }
                }
            }
            for current in structSymbol.GetHierarchy() {
                for candidate in current.GetStaticMethods(slot.Name) {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        (
                            !object.ReferenceEquals(current, structSymbol) &&
                                candidate.Accessibility != Accessibility.Public
                        ) {
                        continue
                    }
                    hasStaticNameMatch = true
                    let effectiveCandidate = SubstituteStaticMethodForOwner(current, candidate)
                    let matches = if openSlot != nil {
                        MemberLookup.MethodMatchesSymbolicClrInterfaceSignature(
                            effectiveCandidate,
                            openSlot,
                            symbolicArgs
                        )
                    } else {
                        MemberLookup.MethodMatchesClrSignature(effectiveCandidate, slot)
                    }
                    if matches {
                        implementation = candidate
                        effectiveImplementation = effectiveCandidate
                        declaringType = current
                        return true
                    }
                }
            }
            return false
        }

        internal func TryFindClrStaticVirtualPropertyImplementation(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            slotProperty PropertyInfo,
            @NotNullWhen(true) out implementation PropertySymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            if !structSymbol.StaticProperties.IsDefaultOrEmpty {
                let slotGetter = if slotProperty.GetMethod is {IsVirtual: true} virtualGetter {
                    virtualGetter
                } else {
                    default(MethodInfo?)
                }
                let slotSetter = if slotProperty.SetMethod is {IsVirtual: true} virtualSetter {
                    virtualSetter
                } else {
                    default(MethodInfo?)
                }
                for explicitCandidate in structSymbol.StaticProperties {
                    if ExplicitClrPropertySlotMatches(explicitCandidate, slotOwnerSymbol, slotGetter, slotSetter) {
                        implementation = explicitCandidate
                        declaringType = structSymbol
                        return true
                    }
                }
            }
            for current in structSymbol.GetHierarchy() {
                for candidate in current.StaticProperties {
                    if candidate.Name == slotProperty.Name &&
                        MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) &&
                        (
                            object.ReferenceEquals(current, structSymbol) ||
                                candidate.Accessibility == Accessibility.Public
                        ) &&
                        MemberLookup.PropertyMatchesClrInterfaceSignature(candidate, slotOwnerSymbol, slotProperty) {
                        implementation = candidate
                        declaringType = current
                        return true
                    }
                }
            }
            implementation = nil
            declaringType = nil
            return false
        }

        internal func TryFindClrStaticVirtualEventImplementation(
            structSymbol StructSymbol,
            slotOwnerSymbol TypeSymbol,
            slotEvent EventInfo,
            @NotNullWhen(true) out implementation EventSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            if !structSymbol.StaticEvents.IsDefaultOrEmpty {
                let slotAdd = if slotEvent.AddMethod is {IsVirtual: true} virtualAdd {
                    virtualAdd
                } else {
                    default(MethodInfo?)
                }
                let slotRemove = if slotEvent.RemoveMethod is {IsVirtual: true} virtualRemove {
                    virtualRemove
                } else {
                    default(MethodInfo?)
                }
                for explicitCandidate in structSymbol.StaticEvents {
                    if ExplicitClrSlotMatches(
                        explicitCandidate.ExplicitInterfaceSlotContainingType,
                        slotOwnerSymbol,
                        explicitCandidate.ExplicitInterfaceAddSlot,
                        slotAdd
                    ) ||
                        ExplicitClrSlotMatches(
                            explicitCandidate.ExplicitInterfaceSlotContainingType,
                            slotOwnerSymbol,
                            explicitCandidate.ExplicitInterfaceRemoveSlot,
                            slotRemove
                        ) {
                        implementation = explicitCandidate
                        declaringType = structSymbol
                        return true
                    }
                }
            }
            let slotType = MemberLookup.GetClrEventHandlerTypeSymbol(slotOwnerSymbol, slotEvent)
            for current in structSymbol.GetHierarchy() {
                for candidate in current.StaticEvents {
                    if candidate.Name == slotEvent.Name &&
                        MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) &&
                        (
                            object.ReferenceEquals(current, structSymbol) ||
                                candidate.Accessibility == Accessibility.Public
                        ) &&
                        ConformanceSignaturesEquivalent(
                            slotType,
                            DeclarationBinderHandleQueries.SubstituteTypeForStructOwner(current, candidate.Type)
                        ) {
                        implementation = candidate
                        declaringType = current
                        return true
                    }
                }
            }
            implementation = nil
            declaringType = nil
            return false
        }

        /// ADR-0085 helper: returns `true` when the supplied interface
        /// carries at least one default-bearing method other than
        /// [`excluded`](paramref). Used to decide whether GS0320 ("no
        /// default available") fires instead of GS0187 (general "not
        /// implemented"). When the interface is purely abstract, GS0187 stays
        /// the right channel because DIM isn't part of the conversation.
        private func InterfaceHasAnyDefaultsExcept(iface InterfaceSymbol, excluded FunctionSymbol) bool {
            for m in iface.Methods {
                if object.ReferenceEquals(m, excluded) {
                    continue
                }
                if InterfaceSymbol.HasDefaultBody(m) {
                    return true
                }
            }
            return false
        }

        /// Issue #2293: returns `true` when the supplied interface property
        /// is fully satisfied by the interface's own default (arrow/block-bodied)
        /// accessor implementations — i.e. every accessor the property actually
        /// requires (getter when (cref:PropertySymbol.HasGetter), setter
        /// when (cref:PropertySymbol.HasSetter)) is a non-abstract default
        /// slot with a real body. This mirrors (cref:InterfaceSymbol.HasDefaultBody(FunctionSymbol))
        /// for default-interface *methods*: a class that omits the property
        /// entirely still satisfies the contract by inheriting the interface's
        /// default accessor bodies. An accessor without a default body (a
        /// body-less/abstract slot) still requires the implementer to provide it,
        /// so this returns `false` in that case even if the other accessor
        /// has a default.
        /// @param property The interface property to inspect.
        /// @returns True when every required accessor has a default body.
        private func PropertyHasDefaultBody(property PropertySymbol) bool {
            if property.HasGetter && (property.GetterSymbol == nil || property.GetterSymbol!!.IsAbstract) {
                return false
            }
            if property.HasSetter && (property.SetterSymbol == nil || property.SetterSymbol!!.IsAbstract) {
                return false
            }
            return true
        }

        /// Finds the source method selected for an imported interface slot.
        /// @param structSymbol The implementing type.
        /// @param slot The imported interface slot, including its constructed owner.
        /// @returns The explicit or implicit implementation, if present.
        internal func FindClrInterfaceMethodImplementation(
            structSymbol StructSymbol,
            slot MemberLookup.ClrInterfaceSlot
        ) FunctionSymbol? -> FindClrInterfaceImplementation(
            structSymbol,
            (type StructSymbol) -> type.Methods,
            (method FunctionSymbol) -> ExplicitClrSlotMatches(
                method.ExplicitInterfaceSlotContainingType,
                slot.SlotOwner,
                method.ExplicitInterfaceSlot,
                slot.Method
            ) &&
                MemberLookup.MethodSatisfiesClrSlot(method, slot),
            () -> FindMatchingClrSlotImplementation(structSymbol, slot)
        )

        private func FindMatchingClrSlotImplementation(
            structSymbol StructSymbol,
            slot MemberLookup.ClrInterfaceSlot
        ) FunctionSymbol? {
            // Walk the hierarchy directly so same-name overloads and non-public
            // hiding methods do not mask valid base candidates.
            for c in structSymbol.GetHierarchy() {
                if c.Methods.IsDefaultOrEmpty {
                    continue
                }
                for candidate in c.Methods {
                    if !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                        candidate.Name != slot.Method.Name ||
                        (!object.ReferenceEquals(c, structSymbol) && candidate.Accessibility != Accessibility.Public) {
                        continue
                    }
                    let effective = SubstituteInstanceMethodForOwner(c, candidate)
                    if MemberLookup.MethodSatisfiesClrSlot(effective, slot) {
                        return candidate
                    }
                }
            }
            return nil
        }

        /// Issue #4593 / #4613: decides whether a CLR interface slot owner is
        /// already implemented by the nearest imported base class. Re-listing such
        /// an interface needs no new member because the CLR falls back to the
        /// base's interface mapping for every slot the derived type does not
        /// re-map. Symbolic generic interfaces and bases compare their projected
        /// type arguments instead of their erased CLR types.
        /// @param structSymbol The implementing source type.
        /// @param slotOwner The CLR interface that owns the slot.
        /// @returns `true` when the imported base implements it.
        private func ImportedBaseImplementsClrInterface(
            structSymbol StructSymbol,
            slotOwner TypeSymbol
        ) bool -> DeclarationBinderHandleQueries.GetNearestImportedBase(structSymbol) is {} importedBase &&
            ClrTypeImplementsInterface(importedBase, slotOwner)

        internal func ClrTypeImplementsInterface(source TypeSymbol, targetInterface TypeSymbol) bool {
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(source, out _) ||
                MetadataTypeSymbolQueries.TryGetOwnerImageSet(targetInterface, out _) {
                return DeclarationBinderHandleQueries.HandleBackedImplementsInterface(
                    source,
                    targetInterface,
                    ExactInterfaceTypeMatches
                )
            }
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(targetInterface, out var slotInterface) ||
                !slotInterface.IsInterface ||
                !MetadataTypeSymbolQueries.TryGetLegacyClrType(source, out var sourceClr) {
                return false
            }
            if !MemberLookup.IsSymbolicTypeArgument(targetInterface) && !MemberLookup.IsSymbolicTypeArgument(source) {
                return ClrTypeUtilities.ImplementsInterfaceByName(sourceClr, slotInterface)
            }
            if !MemberLookup.TryGetSymbolicClrGenericInterface(
                targetInterface,
                out var slotOpenDefinition,
                out var slotArgs
            ) {
                if !slotInterface.IsGenericType {
                    return ClrTypeUtilities.ImplementsInterfaceByName(sourceClr, slotInterface)
                }
                slotOpenDefinition = if slotInterface.IsGenericTypeDefinition {
                    slotInterface
                } else {
                    slotInterface.GetGenericTypeDefinition()
                }
                slotArgs = targetInterface.GetElementPositions()
            }
            for baseArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                source,
                slotOpenDefinition!!
            ) {
                if baseArgs.Length != slotArgs.Length {
                    continue
                }
                var allMatch = true
                for var i = 0; i < baseArgs.Length; i++ {
                    if !ExactInterfaceTypeMatches(baseArgs[i], slotArgs[i]) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    return true
                }
            }
            return false
        }

        private func VerifyClrInterfaceMember[TMember class](
            isRequired bool,
            findImplementation() -> TMember?,
            validateImplementation(TMember) -> void,
            reportMissing() -> void
        ) {
            let implementation TMember? = findImplementation()
            if implementation != nil {
                validateImplementation(implementation)
            } else if isRequired {
                reportMissing()
            }
        }

        private func FindClrInterfaceMethodImplementation(
            structSymbol StructSymbol,
            interfaceType TypeSymbol,
            explicitSlot MethodInfo?,
            findImplicit() -> FunctionSymbol?
        ) FunctionSymbol? -> FindClrInterfaceImplementation(
            structSymbol,
            (type StructSymbol) -> type.Methods,
            (method FunctionSymbol) -> ExplicitClrSlotMatches(
                method.ExplicitInterfaceSlotContainingType,
                interfaceType,
                method.ExplicitInterfaceSlot,
                explicitSlot
            ),
            findImplicit
        )

        private func ExplicitClrPropertySlotMatches(
            property PropertySymbol,
            slotOwner TypeSymbol,
            slotGetter MethodInfo?,
            slotSetter MethodInfo?
        ) bool -> ExplicitClrSlotMatches(
            property.ExplicitInterfaceSlotContainingType,
            slotOwner,
            property.ExplicitInterfaceGetterSlot,
            slotGetter
        ) ||
            ExplicitClrSlotMatches(
                property.ExplicitInterfaceSlotContainingType,
                slotOwner,
                property.ExplicitInterfaceSetterSlot,
                slotSetter
            )

        private func ExplicitClrSlotMatches(
            implementationOwner TypeSymbol?,
            slotOwner TypeSymbol,
            implementationSlot MethodInfo?,
            slot MethodInfo?
        ) bool -> implementationOwner != nil &&
            ExactInterfaceTypeMatches(implementationOwner, slotOwner) &&
            SameClrSlot(implementationSlot, slot)

        internal func ExactInterfaceTypeMatches(
            implementationOwner TypeSymbol,
            slotOwner TypeSymbol
        ) bool -> TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(implementationOwner, slotOwner)

        private func FindClrInterfaceImplementation[TMember class](
            structSymbol StructSymbol,
            getMembers(StructSymbol) -> ImmutableArray[TMember],
            implementsExplicitSlot(TMember) -> bool,
            findImplicit() -> TMember?
        ) TMember? {
            for member in GetMembersIncludingInherited(structSymbol, getMembers) {
                if implementsExplicitSlot(member) {
                    return member
                }
            }
            return findImplicit()
        }

        private func GetMembersIncludingInherited[TMember](
            structSymbol StructSymbol,
            getMembers(StructSymbol) -> ImmutableArray[TMember]
        ) sequence[TMember] {
            for type in structSymbol.GetHierarchy() {
                for member in getMembers(type) {
                    yield member
                }
            }
        }

        private func FindClrInterfacePropertyImplementationOrField(
            structSymbol StructSymbol,
            interfaceType TypeSymbol,
            clrProperty PropertyInfo,
            explicitGetter MethodInfo?,
            explicitSetter MethodInfo?,
            symbolicArgs ImmutableArray[TypeSymbol],
            requiresSetter bool,
            isRequired bool
        ) PropertySymbol? {
            let implementation PropertySymbol? = FindClrInterfacePropertyImplementation(
                structSymbol,
                interfaceType,
                clrProperty,
                explicitGetter,
                explicitSetter,
                symbolicArgs
            )
            if implementation != nil || !isRequired {
                return implementation
            }
            let matchingField FieldSymbol? = MemberLookup.FindMatchingFieldForPropertyContract(
                structSymbol,
                clrProperty,
                symbolicArgs,
                out var matchingDeclaringType
            )
            if matchingField == nil {
                return nil
            }
            let contractIsInitOnly = requiresSetter &&
                ImportedTypeSymbol.IsInitOnlySetter(
                    Invariant.Required(
                        clrProperty.SetMethod,
                        "a property requiring a setter exposes its setter",
                        expression: "clrProperty.SetMethod"
                    )
                )
            let synthesized = PropertySymbol(
                name: clrProperty.Name,
                type: matchingField.Type,
                accessibility: Accessibility.Public,
                hasGetter: true,
                hasSetter: requiresSetter,
                isAutoProperty: true,
                isVirtual: false,
                isOverride: false,
                isInitOnly: contractIsInitOnly
            )
            synthesized.BackingField = matchingDeclaringType?.GetDefinitionField(matchingField) ?? matchingField
            synthesized.BackingFieldDeclaringType = matchingDeclaringType
            structSymbol.SetProperties(structSymbol.Properties.Add(synthesized))
            return synthesized
        }

        /// Finds an existing source property selected for an imported interface slot.
        /// @param structSymbol The implementing type.
        /// @param interfaceType The imported interface containing the slot.
        /// @param clrProperty The CLR property contract.
        /// @param explicitGetter The getter slot for explicit implementation lookup.
        /// @param explicitSetter The setter slot for explicit implementation lookup.
        /// @param symbolicArgs The symbolic interface type arguments, if present.
        /// @returns The explicit or implicit implementation, without synthesizing a field adapter.
        internal func FindClrInterfacePropertyImplementation(
            structSymbol StructSymbol,
            interfaceType TypeSymbol,
            clrProperty PropertyInfo,
            explicitGetter MethodInfo?,
            explicitSetter MethodInfo?,
            symbolicArgs ImmutableArray[TypeSymbol]
        ) PropertySymbol? {
            var implementation PropertySymbol? = nil
            for property in GetMembersIncludingInherited(structSymbol, (type StructSymbol) -> type.Properties) {
                if ExplicitClrPropertySlotMatches(property, interfaceType, explicitGetter, explicitSetter) {
                    implementation = property
                    break
                }
            }
            if implementation == nil {
                for type in structSymbol.GetHierarchy() {
                    for property in type.Properties {
                        if !object.ReferenceEquals(type, structSymbol) &&
                            (
                                property.Accessibility != Accessibility.Public ||
                                    (
                                        clrProperty.GetMethod?.IsAbstract == true &&
                                            property.HasGetter &&
                                            property.GetterAccessibility != Accessibility.Public
                                    ) ||
                                    (
                                        clrProperty.SetMethod?.IsAbstract == true &&
                                            property.HasSetter &&
                                            property.SetterAccessibility != Accessibility.Public
                                    )
                            ) {
                            continue
                        }
                        if MemberLookup.IsImplicitInterfaceImplementationCandidate(property) &&
                            (
                                if symbolicArgs.IsDefaultOrEmpty {
                                    MemberLookup.PropertyMatchesClrInterfaceSignature(
                                        property,
                                        interfaceType,
                                        clrProperty
                                    )
                                } else {
                                    MemberLookup.PropertyMatchesSymbolicClrInterfaceSignature(
                                        property,
                                        clrProperty,
                                        symbolicArgs
                                    )
                                }
                            ) {
                            implementation = property
                            break
                        }
                    }
                    if implementation != nil {
                        break
                    }
                }
            }
            return implementation
        }

        internal func SameClrSlot(first MethodInfo?, second MethodInfo?) bool -> first != nil &&
            second != nil &&
            first.MetadataToken == second.MetadataToken &&
            first.Module == second.Module

        private func FormatClrMethodSignature(method MethodInfo) string {
            let ps = method.GetParameters()
            if ps.Length == 0 {
                return method.Name
            }
            let names = [ps.Length]string
            for var i = 0; i < ps.Length; i++ {
                names[i] = SymbolDisplay.ToTypeDisplayString(ps[i].ParameterType)
            }
            return "${method.Name}(${string.Join(", ", names)})"
        }

        /// Issue #948: scans an instance field initializer expression for a
        /// reference to `this`, another instance member, or a constructor
        /// parameter. Such references are illegal because instance field
        /// initializers run before the constructor body (matching C#).
        /// @param node The initializer expression syntax to scan.
        /// @param forbiddenNames Instance member and constructor parameter names.
        /// @param offendingName The first offending name found.
        /// @param offendingLocation The location of the first offending reference.
        /// @returns True when an illegal reference was found.
        private func TryFindInstanceMemberReference(
            node SyntaxNode,
            forbiddenNames HashSet[string],
            out offendingName string?,
            out offendingLocation TextLocation
        ) bool -> TryFindInstanceMemberReference(
            node,
            forbiddenNames,
            HashSet[string](StringComparer.Ordinal),
            out offendingName,
            out offendingLocation
        )

        /// Issue #1641: scoped/shadow-aware variant of the scan above. A name that
        /// resolves to a locally-introduced binding (lambda/function-literal
        /// parameter, local `let`/`var`, deconstruction binding, pattern
        /// capture, catch/for-loop variable, ...) shadows the instance member of
        /// the same name and must not be flagged. [`shadowedNames`](paramref)
        /// carries the names bound by enclosing scopes down into this call.
        /// Pattern captures come from `switch`/`match` arm patterns and,
        /// since ADR-0166, from boolean `is` designations
        /// ((cref:TypePatternSyntax), (cref:PropertyPatternSyntax),
        /// (cref:VarPatternSyntax), (cref:SlicePatternSyntax)). The generic child walk scopes both
        /// conservatively: a capture is added to the shadow set only while
        /// iterating the owning (cref:SwitchCaseSyntax)/
        /// (cref:SwitchExpressionArmSyntax)/(cref:IfStatementSyntax)'s
        /// own later children (guard + body, or the branches), never leaking to
        /// sibling arms or the enclosing scope.
        private func TryFindInstanceMemberReference(
            node SyntaxNode,
            forbiddenNames HashSet[string],
            shadowedNames HashSet[string],
            out offendingName string?,
            out offendingLocation TextLocation
        ) bool {
            switch node {
                case nameExpr is NameExpressionSyntax {
                    if forbiddenNames.Contains(nameExpr.IdentifierToken.ValueText) &&
                        !shadowedNames.Contains(nameExpr.IdentifierToken.ValueText) {
                        offendingName = nameExpr.IdentifierToken.ValueText
                        offendingLocation = nameExpr.IdentifierToken.Location
                        return true
                    }
                }
                case lambda is LambdaExpressionSyntax {
                    // ADR-0185: an arrow-lambda parameter may be destructured
                    // (`(x string, y int) -> ...`) — every destructured element
                    // name shadows within the body exactly like an ordinary
                    // parameter name, so flatten each pattern's elements in
                    // instead of the (absent) outer Identifier.
                    let lambdaParameterNames = List[string](lambda.Parameters.Count)
                    for lambdaParam in lambda.Parameters {
                        if lambdaParam.DeconstructionPattern is {} pattern {
                            for element in pattern.Elements {
                                lambdaParameterNames.Add(element.Identifier!!.ValueText)
                            }
                        } else {
                            lambdaParameterNames.Add(lambdaParam.Identifier!!.ValueText)
                        }
                    }
                    return TryFindInstanceMemberReference(
                        lambda.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, lambdaParameterNames),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case func_ is FunctionLiteralExpressionSyntax {
                    let functionParameterNames = [func_.Parameters.Count]string
                    for var i = 0; i < func_.Parameters.Count; i++ {
                        // ADR-0185: a function-literal's parameters are parsed via
                        // Parser.Members.cs's ParseParameter (never the
                        // destructured arrow-lambda path — see ADR-0185 Decision
                        // point 2), so Identifier is always set.
                        functionParameterNames[i] = func_.Parameters[i].Identifier!!.ValueText
                    }
                    return TryFindInstanceMemberReference(
                        func_.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, functionParameterNames),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case catchClause is CatchClauseSyntax when catchClause.Identifier != nil {
                    return TryFindInstanceMemberReference(
                        catchClause.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, []string{catchClause.Identifier.ValueText}),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case forRange is ForRangeStatementSyntax {
                    if TryFindInstanceMemberReference(
                        forRange.Collection,
                        forbiddenNames,
                        shadowedNames,
                        out offendingName,
                        out offendingLocation
                    ) {
                        return true
                    }
                    let firstName = forRange.FirstIdentifier.ValueText
                    let forRangeNames = if forRange.SecondIdentifier is {} secondIdentifier {
                        []string{firstName, secondIdentifier.ValueText}
                    } else {
                        []string{firstName}
                    }
                    return TryFindInstanceMemberReference(
                        forRange.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, forRangeNames),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case forTupleRange is ForTupleRangeStatementSyntax {
                    if TryFindInstanceMemberReference(
                        forTupleRange.Collection,
                        forbiddenNames,
                        shadowedNames,
                        out offendingName,
                        out offendingLocation
                    ) {
                        return true
                    }
                    let forTupleRangeNames = [forTupleRange.Identifiers.Count]string
                    for var i = 0; i < forTupleRange.Identifiers.Count; i++ {
                        forTupleRangeNames[i] = forTupleRange.Identifiers[i].Text
                    }
                    return TryFindInstanceMemberReference(
                        forTupleRange.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, forTupleRangeNames),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case forEllipsis is ForEllipsisStatementSyntax {
                    if TryFindInstanceMemberReference(
                        forEllipsis.LowerBound,
                        forbiddenNames,
                        shadowedNames,
                        out offendingName,
                        out offendingLocation
                    ) ||
                        TryFindInstanceMemberReference(
                            forEllipsis.UpperBound,
                            forbiddenNames,
                            shadowedNames,
                            out offendingName,
                            out offendingLocation
                        ) {
                        return true
                    }
                    return TryFindInstanceMemberReference(
                        forEllipsis.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, []string{forEllipsis.Identifier.ValueText}),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case awaitForRange is AwaitForRangeStatementSyntax {
                    if TryFindInstanceMemberReference(
                        awaitForRange.Stream,
                        forbiddenNames,
                        shadowedNames,
                        out offendingName,
                        out offendingLocation
                    ) {
                        return true
                    }
                    return TryFindInstanceMemberReference(
                        awaitForRange.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, []string{awaitForRange.Identifier.ValueText}),
                        out offendingName,
                        out offendingLocation
                    )
                }
                case ifLet is IfLetStatementSyntax {
                    let ifLetNames = List[string]()
                    for binding in ifLet.Bindings {
                        if TryFindInstanceMemberReference(
                            binding.Initializer,
                            forbiddenNames,
                            shadowedNames,
                            out offendingName,
                            out offendingLocation
                        ) {
                            return true
                        }
                        ifLetNames.Add(binding.Identifier.ValueText)
                    }
                    let ifLetShadowed = WithShadowed(shadowedNames, ifLetNames)
                    if TryFindInstanceMemberReference(
                        ifLet.ThenStatement,
                        forbiddenNames,
                        ifLetShadowed,
                        out offendingName,
                        out offendingLocation
                    ) {
                        return true
                    }
                    return ifLet.ElseClause != nil &&
                        TryFindInstanceMemberReference(
                            ifLet.ElseClause,
                            forbiddenNames,
                            shadowedNames,
                            out offendingName,
                            out offendingLocation
                        )
                }
                case whileLet is WhileLetStatementSyntax {
                    let whileLetNames = List[string]()
                    for binding in whileLet.Bindings {
                        if TryFindInstanceMemberReference(
                            binding.Initializer,
                            forbiddenNames,
                            shadowedNames,
                            out offendingName,
                            out offendingLocation
                        ) {
                            return true
                        }
                        whileLetNames.Add(binding.Identifier.ValueText)
                    }
                    return TryFindInstanceMemberReference(
                        whileLet.Body,
                        forbiddenNames,
                        WithShadowed(shadowedNames, whileLetNames),
                        out offendingName,
                        out offendingLocation
                    )
                }
            }
            // Generic default: sequentially walk this node's children, growing a
            // local shadow set as declaration-introducing children are seen so
            // later siblings (e.g. a subsequent statement in the same block) see
            // names bound by an earlier `let`/`var`, deconstruction, `guard let`,
            // or pattern capture — matching how those bindings extend the
            // enclosing scope.
            var local = shadowedNames
            var cloned = false
            for child in node.GetChildren() {
                if TryFindInstanceMemberReference(
                    child,
                    forbiddenNames,
                    local,
                    out offendingName,
                    out offendingLocation
                ) {
                    return true
                }
                let declared IEnumerable[string]? = GetSequentiallyDeclaredNames(child)
                if declared != nil {
                    if !cloned {
                        local = HashSet[string](local, StringComparer.Ordinal)
                        cloned = true
                    }
                    for name in declared {
                        local.Add(name)
                    }
                }
            }
            offendingName = nil
            offendingLocation = default(TextLocation)
            return false
        }

        /// Returns a copy of [`shadowedNames`](paramref) with [`newNames`](paramref) added.
        private func WithShadowed(shadowedNames HashSet[string], newNames IEnumerable[string]) HashSet[string] {
            let result = HashSet[string](shadowedNames, StringComparer.Ordinal)
            for name in newNames {
                result.Add(name)
            }
            return result
        }

        /// Names bound by [`node`](paramref) that remain visible to its
        /// following siblings within the enclosing node's child list — plain
        /// local declarations (`let`/`var`, tuple/named deconstruction,
        /// `guard let`) and pattern captures (e.g. `x is Foo y` or a
        /// `match` arm pattern), which this scan conservatively treats as
        /// shadowing for the rest of the initializer rather than modelling
        /// precise flow-sensitive scoping. Returns `null` when the node
        /// introduces no such bindings.
        private func GetSequentiallyDeclaredNames(node SyntaxNode) IEnumerable[string]? {
            switch node {
                case variableDeclaration is VariableDeclarationSyntax {
                    return []string{variableDeclaration.Identifier.ValueText}
                }
                case tupleDeconstruction is TupleDeconstructionStatementSyntax {
                    let tupleNames = [tupleDeconstruction.Identifiers.Count]string
                    for var i = 0; i < tupleDeconstruction.Identifiers.Count; i++ {
                        tupleNames[i] = tupleDeconstruction.Identifiers[i].Text
                    }
                    return tupleNames
                }
                case namedDeconstruction is NamedDeconstructionStatementSyntax {
                    let fieldNames = [namedDeconstruction.Fields.Count]string
                    for var i = 0; i < namedDeconstruction.Fields.Count; i++ {
                        fieldNames[i] = namedDeconstruction.Fields[i].LocalIdentifier.ValueText
                    }
                    return fieldNames
                }
                case guardLet is GuardLetStatementSyntax {
                    let names = [guardLet.Bindings.Count]string
                    for var i = 0; i < guardLet.Bindings.Count; i++ {
                        names[i] = guardLet.Bindings[i].Identifier.ValueText
                    }
                    return names
                }
                case pattern is PatternSyntax {
                    let captures = List[string]()
                    CollectPatternCaptureNames(pattern, captures)
                    return if captures.Count > 0 {
                        captures
                    } else {
                        default(List[string]?)
                    }
                }
                default {
                    return nil
                }
            }
        }

        /// Recursively collects capture names (e.g. `y` in the type pattern `Foo y`, or `rest` in a slice
        /// pattern) from a pattern subtree.
        private func CollectPatternCaptureNames(node SyntaxNode, captures List[string]) {
            switch node {
                case typePattern is TypePatternSyntax when typePattern.BindingIdentifier != nil {
                    captures.Add(typePattern.BindingIdentifier!!.ValueText)
                }
                case propertyPattern is PropertyPatternSyntax when propertyPattern.Designation != nil {
                    captures.Add(propertyPattern.Designation.Text)
                }
                case varPattern is VarPatternSyntax when varPattern.Designation.Text != "_" {
                    captures.Add(varPattern.Designation.Text)
                }
                case slicePattern is SlicePatternSyntax when slicePattern.CaptureIdentifier != nil {
                    captures.Add(slicePattern.CaptureIdentifier.ValueText)
                }
            }
            for child in node.GetChildren() {
                CollectPatternCaptureNames(child, captures)
            }
        }

        private func GetBaseClauseTypeDisplayName(typeClause TypeClauseSyntax?) string {
            if typeClause == nil {
                return string.Empty
            }
            let dotted = typeClause.DottedName
            if !typeClause.HasTypeArguments {
                return dotted
            }
            let typeArguments = Invariant.Required(
                typeClause.TypeArguments,
                "a type clause with type arguments has an argument list",
                expression: "typeClause.TypeArguments"
            )
            let args = [typeArguments.Count]string
            for var i = 0; i < typeArguments.Count; i++ {
                args[i] = GetBaseClauseTypeDisplayName(typeArguments[i])
            }
            return "$dotted[${string.Join(", ", args)}]"
        }
    }
}
