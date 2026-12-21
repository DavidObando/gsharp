// <copyright file="InterfaceImplEmitter.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis

/// PR-E-14 (#1361): interface method-implementation emitter. Owns every
/// `MethodImpl`-row band moved off (cref:ReflectionMetadataEmitter):
/// explicit interface method/property/event implementations (issues
/// #985/#2010, #2362, ADR-0149) and static-virtual interface slot bindings
/// (ADR-0089, issues #755/#1019/#1268/#2370), plus the open-slot resolution
/// and signature-matching helpers used only by this band
/// (`ResolveOpenInterfaceInstanceMethod`,
/// `ResolveOpenInterfaceStaticMethod`,
/// `StaticVirtualSignatureEquals`).
/// @remarks Wired with a back-reference to the root emitter (the MethodBodyEmitter
/// idiom) for the cross-cutting token resolvers
/// ((cref:ImportedMemberRefFactory.GetMethodReference(System.Reflection.MethodInfo)),
/// (cref:UserTokenResolver.ResolveUserInterfaceInstanceMethodToken),
/// (cref:ReflectionMetadataEmitter.IsUserGenericInterfaceReference)),
/// with direct fields for the shared (cref:EmitContext) and
/// (cref:MetadataTokenCache). Method bodies are verbatim moves;
/// emitted PEs are byte-identical with the pre-E-14 baseline.
internal class InterfaceImplEmitter {
    private let outer ReflectionMetadataEmitter
    private let emitCtx EmitContext
    private let cache MetadataTokenCache
    private let inheritedEventBridges Dictionary[StructSymbol, List[InheritedEventBridge]] = Dictionary[
        StructSymbol,
        List[InheritedEventBridge]
    ]()
    private let importedAccessorBridges Dictionary[StructSymbol, List[ImportedAccessorBridge]] = Dictionary[
        StructSymbol,
        List[ImportedAccessorBridge]
    ]()
    private let inheritedStaticBridges Dictionary[StructSymbol, List[InheritedStaticBridge]] = Dictionary[
        StructSymbol,
        List[InheritedStaticBridge]
    ]()
    private let reimplBridges Dictionary[StructSymbol, List[ReimplBridge]] = Dictionary[
        StructSymbol,
        List[ReimplBridge]
    ]()
    private let directReimplMethodImpls Dictionary[StructSymbol, List[DirectReimplMethodImpl]] = Dictionary[
        StructSymbol,
        List[DirectReimplMethodImpl]
    ]()

    init(outer ReflectionMetadataEmitter) {
        this.outer = outer ?? throw ArgumentNullException("outer")
        this.emitCtx = outer.emitCtx
        this.cache = outer.cache
    }

    /// Issue #2443: binds G# methods and property/event accessors to virtual
    /// slots inherited from imported CLR base classes. Exact-signature
    /// overrides would usually reuse the slot from their Virtual/ReuseSlot
    /// flags alone, but an explicit MethodImpl also supports covariant returns
    /// and records the intended external declaration unambiguously.
    internal func EmitExternalBaseMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil || !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for method in structSymbol.Methods {
            if method.ExternalOverriddenMethod != nil &&
                this.cache.MethodHandles.TryGetValue(method, out var implHandle) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(method.ExternalOverriddenMethod!!, method.ExternalOverrideContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, declaration)
                if MethodInfoHelpers.IsCovariantMethodOverride(method) {
                    this.AddPreserveBaseOverridesAttribute(implHandle)
                }
            } else if method.IsOverride &&
                method.OverriddenMethod == nil &&
                method.ExternalOverriddenMethod == nil &&
                structSymbol.ImportedBaseType is {} mdBase &&
                MetadataSymbolEmitter.IsHandleBackedImportedType(mdBase) &&
                this.cache.MethodHandles.TryGetValue(method, out var mdImplHandle) &&
                this.TryFindMetadataBaseVirtualMethod(mdBase, method, out var mdBaseMethod, out var mdBaseOwner) {
                let declaration = this.outer.memberRefs.GetMethodEntityHandle(mdBaseMethod!!, mdBaseOwner)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, mdImplHandle, declaration)
            }
        }
        for property in structSymbol.Properties {
            if !this.cache.PropertyAccessorHandles.TryGetValue(property, out var accessors) {
                continue
            }
            if property.ExternalOverriddenGetter != nil && (accessors.Getter != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(property.ExternalOverriddenGetter!!, property.ExternalOverrideContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Getter!!, declaration)
                if MethodInfoHelpers.IsCovariantPropertyGetter(property) {
                    this.AddPreserveBaseOverridesAttribute(accessors.Getter!!)
                }
            }
            if property.ExternalOverriddenSetter != nil && (accessors.Setter != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(property.ExternalOverriddenSetter!!, property.ExternalOverrideContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Setter!!, declaration)
            }
            if property.OverriddenProperty is {} overriddenProperty && DeclarationBinder.IsCovariantPropertyOverride(
                overriddenProperty,
                property.Type,
                property.HasGetter,
                property.HasSetter,
                property.ReturnRefKind
            ) &&
                (accessors.Getter != nil) {
                let declaration = this.ResolveSourcePropertyGetterToken(structSymbol, overriddenProperty)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Getter!!, declaration)
                this.AddPreserveBaseOverridesAttribute(accessors.Getter!!)
            }
        }
        for eventSymbol in structSymbol.Events {
            if !this.cache.EventAccessorHandles.TryGetValue(eventSymbol, out var accessors) {
                continue
            }
            if eventSymbol.ExternalOverriddenAddMethod != nil {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(
                        eventSymbol.ExternalOverriddenAddMethod!!,
                        eventSymbol.ExternalOverrideContainingType
                    )
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Add, declaration)
            }
            if eventSymbol.ExternalOverriddenRemoveMethod != nil {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(
                        eventSymbol.ExternalOverriddenRemoveMethod!!,
                        eventSymbol.ExternalOverrideContainingType
                    )
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Remove, declaration)
            }
            if eventSymbol.ExternalOverriddenRaiseMethod != nil && (accessors.Raise != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(
                        eventSymbol.ExternalOverriddenRaiseMethod!!,
                        eventSymbol.ExternalOverrideContainingType
                    )
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, accessors.Raise!!, declaration)
            }
        }
    }

    private func AddPreserveBaseOverridesAttribute(method MethodDefinitionHandle) {
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                method,
                this.outer.wellKnown.GetPreserveBaseOverridesAttributeCtorRef(),
                this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    private func ResolveSourcePropertyGetterToken(structSymbol StructSymbol, property PropertySymbol) EntityHandle {
        var containingType StructSymbol? = structSymbol.FindConstructedGenericBase(
            (definition StructSymbol) -> DeclaresProperty(definition, property)
        )
        if containingType == nil {
            for candidate in structSymbol.GetHierarchy() {
                if DeclaresProperty(candidate.Definition ?? candidate, property) {
                    containingType = candidate
                    break
                }
            }
        }
        return this
            .outer
            .userTokens
            .ResolveUserPropertyAccessorToken(
                containingType ??
                    throw InvalidOperationException(
                        "The declaring type for overridden property '${property.Name}' was not found."
                    ),
                property,
                wantSetter: false
            )
    }

    /// Issue #985 / #2010: emit MethodImpl rows for covariant-return interface
    /// bridges AND for mangled-name explicit interface implementations. A
    /// method whose (cref:FunctionSymbol.ExplicitInterfaceSlot) is set
    /// explicitly implements a specific (typically inherited, non-generic) CLR
    /// interface slot — e.g. the private non-generic
    /// `IEnumerable.GetEnumerator()` alongside the public generic
    /// `IEnumerable<T>.GetEnumerator()`. A private bridge method
    /// cannot implicitly implement an interface slot, so the explicit row is
    /// required for the resulting type to load.
    ///
    /// A method whose (cref:FunctionSymbol.ExplicitInterfaceMember) is
    /// set explicitly implements one specific in-compilation (G#) interface
    /// member — its mangled name never matches the interface member's own
    /// name, so ordinary name-based virtual dispatch never wires it into that
    /// interface's slot; an explicit `MethodImpl` row is required here
    /// too (mirrors (cref:EmitStaticVirtualMethodImpls)'s generic-aware
    /// token resolution for a constructed interface).
    /// @param structSymbol The implementing class or struct.
    internal func EmitExplicitInterfaceMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil || structSymbol.Methods.IsDefaultOrEmpty {
            return
        }
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for method in structSymbol.Methods {
            if !this.cache.MethodHandles.TryGetValue(method, out var implHandle) {
                continue
            }
            let slot MethodInfo? = method.ExplicitInterfaceSlot
            if slot != nil {
                let slotRef = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(slot, method.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, slotRef)
            } else if method.ExplicitInterfaceMember == nil &&
                (method.HasExplicitInterfaceClause || method.ExplicitInterfaceClauseTarget != nil) &&
                (method.ExplicitInterfaceSlotContainingType ?? method.ExplicitInterfaceClauseTarget) is {} mdTarget &&
                MetadataSymbolEmitter.IsHandleBackedImportedType(mdTarget) &&
                MethodInfoHelpers.TryFindMetadataInterfaceMethodSlot(
                    mdTarget,
                    method,
                    method.Name,
                    isStatic: method.IsStatic,
                    out var mdSlot,
                    out var mdOwner,
                    this.emitCtx.ImportContext
                ) {
                let slotRef = this.outer.memberRefs.GetMethodEntityHandle(mdSlot, mdOwner)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, slotRef)
            }
            let ifaceMember FunctionSymbol? = method.ExplicitInterfaceMember
            if ifaceMember == nil || structSymbol.Interfaces.IsDefaultOrEmpty {
                continue
            }
            var slotHandle EntityHandle? = nil
            for iface in structSymbol.Interfaces {
                // Issue #2181: for a constructed generic interface, the linked
                // `ExplicitInterfaceMember` is the SUBSTITUTED method surfaced
                // on the constructed instance (`iface.Methods`), not the open
                // definition's slot — so match against the constructed
                // instance's methods here, then map back to the open slot for
                // the MethodDef / MemberRef token resolution (the open slot is
                // what `MethodHandles` and `ResolveUserInterfaceInstanceMethodToken`
                // are keyed by). For a non-generic interface `iface.Methods` is
                // the definition's own table and the map is an identity, so the
                // pre-existing behavior is unchanged.
                if iface.Methods.IsDefaultOrEmpty || !iface.Methods.Contains(ifaceMember) {
                    continue
                }
                let openSlot = ResolveOpenInterfaceInstanceMethod(iface, ifaceMember)
                slotHandle = if ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface) {
                    this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, openSlot)
                } else {
                    (
                        if this.cache.MethodHandles.TryGetValue(openSlot, out var slotDefHandle) {
                            slotDefHandle
                        } else {
                            default(EntityHandle?)
                        }
                    )
                }
                break
            }
            if (slotHandle != nil) {
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, slotHandle)
            }
        }
    }

    /// Issue #2362: emit `MethodImpl` rows for mangled-name explicit
    /// interface PROPERTY implementations — the property-level counterpart of
    /// (cref:EmitExplicitInterfaceMethodImpls). A property whose
    /// (cref:PropertySymbol.ExplicitInterfaceMember) is set explicitly
    /// implements one specific in-compilation (G#) interface property; its
    /// mangled name never matches the interface member's own name, so
    /// ordinary name-based virtual dispatch never wires its accessors into
    /// that interface's slot. An explicit `MethodImpl` row per accessor
    /// (getter and/or setter) is required, exactly mirroring
    /// (cref:EmitStaticVirtualPropertyMethodImpls)'s generic-aware
    /// token resolution for a constructed interface, but for an INSTANCE
    /// property slot resolved from (cref:StructSymbol.Interfaces)
    /// rather than a static-virtual slot.
    /// @param structSymbol The implementing class or struct.
    internal func EmitExplicitInterfacePropertyMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil || structSymbol.Properties.IsDefaultOrEmpty {
            return
        }
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for prop in structSymbol.Properties {
            let ifaceMember PropertySymbol? = prop.ExplicitInterfaceMember
            if !this.cache.PropertyAccessorHandles.TryGetValue(prop, out var implAccessors) {
                continue
            }
            if prop.ExplicitInterfaceGetterSlot != nil && (implAccessors.Getter != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(prop.ExplicitInterfaceGetterSlot!!, prop.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Getter!!, declaration)
            }
            if prop.ExplicitInterfaceSetterSlot != nil && (implAccessors.Setter != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(prop.ExplicitInterfaceSetterSlot!!, prop.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Setter!!, declaration)
            }
            if prop.ExplicitInterfaceGetterSlot == nil &&
                prop.ExplicitInterfaceSetterSlot == nil &&
                ifaceMember == nil &&
                prop.HasExplicitInterfaceClause &&
                (prop.ExplicitInterfaceSlotContainingType ?? prop.ExplicitInterfaceClauseTarget) is {} mdPropTarget &&
                MetadataSymbolEmitter.IsHandleBackedImportedType(mdPropTarget) &&
                MethodInfoHelpers.TryFindMetadataInterfacePropertySlot(
                    mdPropTarget,
                    prop,
                    prop.Name,
                    isStatic: prop.IsStatic,
                    out var mdPropSlot,
                    out var mdPropOwner,
                    this.emitCtx.ImportContext
                ) {
                if !mdPropSlot.Getter.IsNil && (implAccessors.Getter != nil) {
                    let getterMethod = mdPropSlot.Owner.Module.GetMethodSymbol(mdPropSlot.Getter)
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(getterMethod, mdPropOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Getter!!, declaration)
                }
                if !mdPropSlot.Setter.IsNil && (implAccessors.Setter != nil) {
                    let setterMethod = mdPropSlot.Owner.Module.GetMethodSymbol(mdPropSlot.Setter)
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(setterMethod, mdPropOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Setter!!, declaration)
                }
            }
            if ifaceMember == nil || structSymbol.Interfaces.IsDefaultOrEmpty {
                continue
            }
            for iface in structSymbol.Interfaces {
                if !DeclarationBinder.ConformanceSignaturesEquivalent(
                    Invariant.Required(
                        prop.ExplicitInterfaceClauseTarget,
                        "an explicit property implementation has a target",
                        expression: "prop.ExplicitInterfaceClauseTarget"
                    ),
                    iface
                ) {
                    continue
                }
                // Issue #2362: InterfaceSymbol.Construct does not substitute
                // Properties onto a constructed generic instance (see
                // InterfaceSymbol.TryResolveMembers) — `ExplicitInterfaceMember`
                // is always linked against the OPEN definition's property (see
                // TryResolveExplicitInterfacePropertyImplementation), so match
                // against `defIface.Properties` here too, exactly like
                // EmitStaticVirtualPropertyMethodImpls.
                let defIface = iface.Definition ?? iface
                if defIface.Properties.IsDefaultOrEmpty || !defIface.Properties.Contains(ifaceMember) {
                    continue
                }
                let isGenericIface = ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface)
                if ifaceMember.HasGetter && (implAccessors.Getter != nil) && ifaceMember.GetterSymbol != nil {
                    let getterDecl = if isGenericIface {
                        this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, ifaceMember.GetterSymbol!!)
                    } else {
                        (
                            if this
                                .cache
                                .MethodHandles
                                .TryGetValue(ifaceMember.GetterSymbol!!, out var getterDefHandle) {
                                getterDefHandle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (getterDecl != nil) {
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Getter!!, getterDecl)
                    }
                }
                if ifaceMember.HasSetter && (implAccessors.Setter != nil) && ifaceMember.SetterSymbol != nil {
                    let setterDecl = if isGenericIface {
                        this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, ifaceMember.SetterSymbol!!)
                    } else {
                        (
                            if this
                                .cache
                                .MethodHandles
                                .TryGetValue(ifaceMember.SetterSymbol!!, out var setterDefHandle) {
                                setterDefHandle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (setterDecl != nil) {
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Setter!!, setterDecl)
                    }
                }
                break
            }
        }
    }

    /// ADR-0149: emit `MethodImpl` rows for explicit-interface-clause
    /// EVENT implementations (`event (IFoo) Changed T`) — the event-level
    /// counterpart of (cref:EmitExplicitInterfacePropertyMethodImpls),
    /// generalizing the #2362 explicit-implementation convention to events
    /// for the first time. An event whose
    /// (cref:EventSymbol.ExplicitInterfaceMember) is set explicitly
    /// implements one specific in-compilation interface event; its add/
    /// remove (and, if present, raise) accessors are bridged into that
    /// interface's abstract slots via one `MethodImpl` row per accessor,
    /// exactly mirroring the property function's generic-aware token
    /// resolution.
    /// @param structSymbol The implementing class or struct.
    internal func EmitExplicitInterfaceEventMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil || structSymbol.Events.IsDefaultOrEmpty {
            return
        }
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for ev in structSymbol.Events {
            let ifaceMember EventSymbol? = ev.ExplicitInterfaceMember
            if !this.cache.EventAccessorHandles.TryGetValue(ev, out var implAccessors) {
                continue
            }
            if ev.ExplicitInterfaceAddSlot != nil {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(ev.ExplicitInterfaceAddSlot!!, ev.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Add, declaration)
            }
            if ev.ExplicitInterfaceRemoveSlot != nil {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(ev.ExplicitInterfaceRemoveSlot!!, ev.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Remove, declaration)
            }
            if ev.ExplicitInterfaceRaiseSlot != nil && (implAccessors.Raise != nil) {
                let declaration = this
                    .outer
                    .memberRefs
                    .GetMethodEntityHandle(ev.ExplicitInterfaceRaiseSlot!!, ev.ExplicitInterfaceSlotContainingType)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Raise!!, declaration)
            }
            if ev.ExplicitInterfaceAddSlot == nil &&
                ev.ExplicitInterfaceRemoveSlot == nil &&
                ifaceMember == nil &&
                ev.HasExplicitInterfaceClause &&
                (ev.ExplicitInterfaceSlotContainingType ?? ev.ExplicitInterfaceClauseTarget) is {} mdEvTarget &&
                MetadataSymbolEmitter.IsHandleBackedImportedType(mdEvTarget) &&
                MethodInfoHelpers.TryFindMetadataInterfaceEventSlot(
                    mdEvTarget,
                    ev,
                    ev.Name,
                    isStatic: ev.IsStatic,
                    out var mdEvSlot,
                    out var mdEvOwner,
                    this.emitCtx.ImportContext
                ) {
                if !mdEvSlot.Adder.IsNil {
                    let adderMethod = mdEvSlot.Owner.Module.GetMethodSymbol(mdEvSlot.Adder)
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(adderMethod, mdEvOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Add, declaration)
                }
                if !mdEvSlot.Remover.IsNil {
                    let removerMethod = mdEvSlot.Owner.Module.GetMethodSymbol(mdEvSlot.Remover)
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(removerMethod, mdEvOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Remove, declaration)
                }
                if !mdEvSlot.Raiser.IsNil && (implAccessors.Raise != nil) {
                    let raiserMethod = mdEvSlot.Owner.Module.GetMethodSymbol(mdEvSlot.Raiser)
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(raiserMethod, mdEvOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Raise!!, declaration)
                }
            }
            if ifaceMember == nil || structSymbol.Interfaces.IsDefaultOrEmpty {
                continue
            }
            for iface in structSymbol.Interfaces {
                // ADR-0149 (mirrors #2362's property resolution): interface
                // Events, like Properties, are never substituted onto a
                // constructed generic instance (InterfaceSymbol.TryResolveMembers),
                // so ExplicitInterfaceMember is always linked against the OPEN
                // definition's event — match against `defIface.Events` here.
                let defIface = iface.Definition ?? iface
                if defIface.Events.IsDefaultOrEmpty || !defIface.Events.Contains(ifaceMember) {
                    continue
                }
                let isGenericIface = ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface)
                if ifaceMember.AddMethodSymbol != nil {
                    let addDecl = if isGenericIface {
                        this
                            .outer
                            .userTokens
                            .ResolveUserInterfaceInstanceMethodToken(iface, ifaceMember.AddMethodSymbol!!)
                    } else {
                        (
                            if this
                                .cache
                                .MethodHandles
                                .TryGetValue(ifaceMember.AddMethodSymbol!!, out var addDefHandle) {
                                addDefHandle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (addDecl != nil) {
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Add, addDecl)
                    }
                }
                if ifaceMember.RemoveMethodSymbol != nil {
                    let removeDecl = if isGenericIface {
                        this
                            .outer
                            .userTokens
                            .ResolveUserInterfaceInstanceMethodToken(iface, ifaceMember.RemoveMethodSymbol!!)
                    } else {
                        (
                            if this
                                .cache
                                .MethodHandles
                                .TryGetValue(ifaceMember.RemoveMethodSymbol!!, out var removeDefHandle) {
                                removeDefHandle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (removeDecl != nil) {
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Remove, removeDecl)
                    }
                }
                if ifaceMember.RaiseMethodSymbol != nil && (implAccessors.Raise != nil) {
                    let raiseDecl = if isGenericIface {
                        this
                            .outer
                            .userTokens
                            .ResolveUserInterfaceInstanceMethodToken(iface, ifaceMember.RaiseMethodSymbol!!)
                    } else {
                        (
                            if this
                                .cache
                                .MethodHandles
                                .TryGetValue(ifaceMember.RaiseMethodSymbol!!, out var raiseDefHandle) {
                                raiseDefHandle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (raiseDecl != nil) {
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implAccessors.Raise!!, raiseDecl)
                    }
                }
                break
            }
        }
    }

    /// Issues #2718/#2742: binds interface event slots whose implementation
    /// cannot be wired by ordinary name-based dispatch. This includes custom
    /// event accessors and events inherited from a base class that did not
    /// itself declare the interface.
    internal func EmitImplicitEventMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil || !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for iface in structSymbol.Interfaces {
            let defIface = iface.Definition ?? iface
            let sourceOrigin = DeclarationBinder.FindNearestSourceInterfaceOrigin(structSymbol.BaseClass, iface)
            for slotEvent in defIface.Events {
                if IsExplicitlyImplemented(structSymbol, slotEvent) ||
                    !TryFindImplicitEvent(
                        structSymbol,
                        iface,
                        slotEvent,
                        sourceOrigin,
                        out var ev,
                        out var declaringType
                    ) ||
                    (
                        object.ReferenceEquals(declaringType, structSymbol) &&
                            ev.IsFieldLike &&
                            !(sourceOrigin != nil && ev.IsOverride)
                    ) ||
                    !this.cache.EventAccessorHandles.TryGetValue(ev, out var implAccessors) {
                    continue
                }
                let isGenericIface = ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface)
                if slotEvent.AddMethodSymbol != nil {
                    let declaration = if isGenericIface {
                        this
                            .outer
                            .userTokens
                            .ResolveUserInterfaceInstanceMethodToken(iface, slotEvent.AddMethodSymbol!!)
                    } else {
                        (
                            if this.cache.MethodHandles.TryGetValue(slotEvent.AddMethodSymbol!!, out var handle) {
                                handle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (declaration != nil) {
                        let body = this.GetEventAccessorBody(
                            structSymbol,
                            declaringType,
                            ev,
                            isAdd: true,
                            implAccessors.Add
                        )
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                    }
                }
                if slotEvent.RemoveMethodSymbol != nil {
                    let declaration = if isGenericIface {
                        this
                            .outer
                            .userTokens
                            .ResolveUserInterfaceInstanceMethodToken(iface, slotEvent.RemoveMethodSymbol!!)
                    } else {
                        (
                            if this.cache.MethodHandles.TryGetValue(slotEvent.RemoveMethodSymbol!!, out var handle) {
                                handle
                            } else {
                                default(EntityHandle?)
                            }
                        )
                    }
                    if (declaration != nil) {
                        let body = this.GetEventAccessorBody(
                            structSymbol,
                            declaringType,
                            ev,
                            isAdd: false,
                            implAccessors.Remove
                        )
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                    }
                }
            }
        }
        let emittedClrSlots = List[(Owner TypeSymbol, Slot MethodInfo)]()
        let TryEmitClrEventSlot = func (owner TypeSymbol, slot MethodInfo) bool {
            for existing in emittedClrSlots {
                if DeclarationBinder.ExactInterfaceTypeMatches(existing.Owner, owner) && DeclarationBinder.SameClrSlot(
                    existing.Slot,
                    slot
                ) {
                    return false
                }
            }
            emittedClrSlots.Add((owner, slot))
            return true
        }
        let emittedMetadataSlots = HashSet[(TypeSymbol, MetadataMethodSymbol)]()
        for ifaceSymbol in structSymbol.ImplementedClrInterfaces {
            let declaredInterface = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(ifaceSymbol)
            if declaredInterface == nil && ifaceSymbol != nil && MetadataSymbolEmitter.IsHandleBackedImportedType(
                ifaceSymbol
            ) {
                for entry in MethodInfoHelpers.EnumerateHandleBackedInterfaceClosure(ifaceSymbol) {
                    if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdIfaceDef, out var mdArgs) ||
                        !mdIfaceDef.Kinds.IsInterface {
                        continue
                    }
                    let ownerSet = mdIfaceDef.Module.Set
                    let typeMap = if mdArgs.IsEmpty {
                        MetadataTypeMap.Empty
                    } else {
                        MetadataTypeMap.ForType(mdIfaceDef, mdArgs)
                    }
                    for mdEvent in mdIfaceDef.Events {
                        let slotType = if typeMap.IsEmpty {
                            mdEvent.HandlerType
                        } else {
                            MetadataTypeSubstitution.Substitute(
                                ownerSet,
                                mdEvent.HandlerType,
                                typeMap,
                                this.emitCtx.ImportContext
                            )
                        }
                        if !TryFindImplicitEvent(
                            structSymbol,
                            mdEvent.Name,
                            slotType,
                            entry,
                            nil,
                            reimplementsClr: false,
                            out var ev,
                            out var declaringType
                        ) ||
                            (object.ReferenceEquals(declaringType, structSymbol) && ev.IsFieldLike) ||
                            !this.cache.EventAccessorHandles.TryGetValue(ev, out var implAccessors) {
                            continue
                        }
                        if !mdEvent.Adder.IsNil {
                            let adder = mdIfaceDef.Module.GetMethodSymbol(mdEvent.Adder)
                            let adderKey = (entry, adder)
                            if (adder.Flags & MethodAttributes.Static) == 0 && emittedMetadataSlots.Add(adderKey) {
                                let declaration = this.outer.memberRefs.GetMethodEntityHandle(adder, entry)
                                let body = this.GetEventAccessorBody(
                                    structSymbol,
                                    declaringType,
                                    ev,
                                    isAdd: true,
                                    implAccessors.Add
                                )
                                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                            }
                        }
                        if !mdEvent.Remover.IsNil {
                            let remover = mdIfaceDef.Module.GetMethodSymbol(mdEvent.Remover)
                            let removerKey = (entry, remover)
                            if (remover.Flags & MethodAttributes.Static) == 0 && emittedMetadataSlots.Add(removerKey) {
                                let declaration = this.outer.memberRefs.GetMethodEntityHandle(remover, entry)
                                let body = this.GetEventAccessorBody(
                                    structSymbol,
                                    declaringType,
                                    ev,
                                    isAdd: false,
                                    implAccessors.Remove
                                )
                                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                            }
                        }
                    }
                }
                continue
            }
            if declaredInterface?.IsInterface != true {
                continue
            }
            let interfaces = List[Type]{declaredInterface}
            interfaces.AddRange(declaredInterface.GetInterfaces())
            for clrInterface in interfaces {
                for slotEvent in clrInterface.GetEvents(
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    let containingType = MemberLookup.GetClrMemberDeclaringTypeSymbol(
                        Invariant.Required(
                            ifaceSymbol,
                            "a CLR interface entry has a type symbol",
                            expression: "ifaceSymbol"
                        ),
                        slotEvent
                    )
                    let slotType = MemberLookup.GetClrEventHandlerTypeSymbol(containingType, slotEvent)
                    let sourceOrigin = DeclarationBinder.FindNearestSourceClrInterfaceOrigin(
                        structSymbol.BaseClass,
                        containingType
                    )
                    let reimplementsClr = sourceOrigin != nil || DeclarationBinder.BaseImplementsClrInterface(
                        structSymbol,
                        containingType
                    )
                    if IsImportedSlotExplicitlyImplemented(structSymbol, slotEvent) ||
                        !TryFindImplicitEvent(
                            structSymbol,
                            slotEvent.Name,
                            slotType,
                            containingType,
                            sourceOrigin,
                            reimplementsClr,
                            out var ev,
                            out var declaringType
                        ) ||
                        (
                            object.ReferenceEquals(declaringType, structSymbol) &&
                                ev.IsFieldLike &&
                                !(reimplementsClr && ev.IsOverride)
                        ) ||
                        !this.cache.EventAccessorHandles.TryGetValue(ev, out var implAccessors) {
                        continue
                    }
                    if slotEvent.AddMethod != nil && TryEmitClrEventSlot(containingType, slotEvent.AddMethod!!) {
                        let declaration = this
                            .outer
                            .memberRefs
                            .GetMethodEntityHandle(slotEvent.AddMethod!!, containingType)
                        let body = this.GetEventAccessorBody(
                            structSymbol,
                            declaringType,
                            ev,
                            isAdd: true,
                            implAccessors.Add
                        )
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                    }
                    if slotEvent.RemoveMethod != nil && TryEmitClrEventSlot(containingType, slotEvent.RemoveMethod!!) {
                        let declaration = this
                            .outer
                            .memberRefs
                            .GetMethodEntityHandle(slotEvent.RemoveMethod!!, containingType)
                        let body = this.GetEventAccessorBody(
                            structSymbol,
                            declaringType,
                            ev,
                            isAdd: false,
                            implAccessors.Remove
                        )
                        this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, body, declaration)
                    }
                }
            }
        }
    }

    internal func PlanImportedAccessorBridges(structSymbol StructSymbol, firstMethodRow int32) int32 {
        let bridges = List[ImportedAccessorBridge]()
        for selection in structSymbol.ImportedInterfaceAccessors {
            if selection.Accessor.IsVirtual || DeclarationBinder.SourceBaseImplementsInterface(
                structSymbol.BaseClass,
                selection.Interface
            ) {
                continue
            }
            let handle = MetadataTokens.MethodDefinitionHandle(firstMethodRow + bridges.Count)
            // A type-local ordinal keeps names stable when reference emit omits unrelated synthesized rows.
            let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                selection.Accessor.Name,
                selection.Interface
            )
            bridges.Add(
                ImportedAccessorBridge(
                    selection.Interface,
                    selection.Property,
                    selection.Accessor,
                    selection.ContainingType,
                    selection.IsSetter,
                    handle,
                    "$namePrefix$$forwarder${bridges.Count}"
                )
            )
        }
        this.importedAccessorBridges[structSymbol] = bridges
        return bridges.Count
    }

    internal func EmitImportedAccessorBridges(structSymbol StructSymbol) {
        for bridge in this.importedAccessorBridges[structSymbol] {
            let slot = if bridge.IsSetter {
                bridge.Property.SetterSymbol
            } else {
                bridge.Property.GetterSymbol
            }
            let declaration = this
                .outer
                .userTokens
                .ResolveUserInterfaceInstanceMethodToken(
                    bridge.Interface,
                    Invariant.Required(slot, "a selected interface accessor has its slot symbol", expression: "slot")
                )
            var bodyOffset = -1
            let parameterCount = bridge.Property.Parameters.Length +
                (
                    if bridge.IsSetter {
                        1
                    } else {
                        0
                    }
                )
            if !this.emitCtx.MetadataOnly {
                let il = InstructionEncoder(BlobBuilder())
                for var i = 0; i <= parameterCount; i++ {
                    il.LoadArgument(i)
                }
                il.OpCode(ILOpCode.Call)
                il.Token(this.outer.memberRefs.GetMethodEntityHandle(bridge.Accessor, bridge.ContainingType))
                il.OpCode(ILOpCode.Ret)
                bodyOffset = this
                    .emitCtx
                    .MethodBodyStream
                    .AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
            }
            let typeMap = DeclarationBinder.BuildInterfaceTypeParameterMap(bridge.Interface)
            let propertyType = DeclarationBinder.GetInterfacePropertyExpectedType(bridge.Property.Type, typeMap)
            let signature = BlobBuilder()
            BlobEncoder(signature).MethodSignature(isInstanceMethod: true).Parameters(
                parameterCount,
                (returnType ReturnTypeEncoder) -> {
                    if bridge.IsSetter && bridge.Property.IsInitOnly {
                        let isExternalInit = this.outer.wellKnown.GetIsExternalInitTypeRef()
                        if !isExternalInit.IsNil {
                            returnType.CustomModifiers().AddModifier(isExternalInit, isOptional: false)
                        }
                    }
                    this
                        .outer
                        .signatures
                        .EncodeReturnSymbol(
                            returnType,
                            if bridge.IsSetter {
                                TypeSymbol.Void
                            } else {
                                propertyType
                            },
                            if bridge.IsSetter {
                                RefKind.None
                            } else {
                                bridge.Property.ReturnRefKind
                            }
                        )
                },
                (parameters ParametersEncoder) -> {
                    for parameter in bridge.Property.Parameters {
                        TypeDefEmitter.EncodeParameterSignature(
                            parameters,
                            parameter,
                            (encoder SignatureTypeEncoder, type TypeSymbol) -> this
                                .outer
                                .signatures
                                .EncodeTypeSymbol(
                                    encoder,
                                    DeclarationBinder.GetInterfacePropertySlotType(type, typeMap)
                                ),
                            this.outer.wellKnown
                        )
                    }
                    if bridge.IsSetter {
                        this.outer.signatures.EncodeTypeSymbol(parameters.AddParameter().Type(), propertyType)
                    }
                }
            )
            // Issue #4988: the bridge's rows and nullability come from the
            // same plan as every other signature, over its slot types.
            let bridgeParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameterCount)
            for parameter in bridge.Property.Parameters {
                bridgeParameters.Add(
                    ParameterSymbol(parameter, DeclarationBinder.GetInterfacePropertySlotType(parameter.Type, typeMap))
                )
            }
            if bridge.IsSetter {
                bridgeParameters.Add(ParameterSymbol("value", propertyType))
            }
            let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
                this.emitCtx,
                this.outer.memberRefs.GetTypeReference,
                if bridge.IsSetter {
                    TypeSymbol.Void
                } else {
                    propertyType
                },
                RefKind.None,
                bridgeParameters.MoveToImmutable()
            )
            for var i = 0; i < bridgeRows.Rows.Length; i++ {
                if bridgeRows.Parameters[i].RefKind == RefKind.In {
                    this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
                }
            }
            let firstParameter = bridgeRows.First
            let emittedHandle = this
                .emitCtx
                .Metadata
                .AddMethodDefinition(
                    MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.SpecialName,
                    MethodImplAttributes.IL | MethodImplAttributes.Managed,
                    this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                    this.emitCtx.Metadata.GetOrAddBlob(signature),
                    bodyOffset,
                    firstParameter
                )
            if emittedHandle != bridge.Handle {
                throw InvalidOperationException(
                    "Imported accessor bridge MethodDef row was not emitted in planned order."
                )
            }
            this
                .outer
                .customAttrEncoder
                .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
            this
                .emitCtx
                .Metadata
                .AddMethodImplementation(this.cache.StructTypeDefs[structSymbol], bridge.Handle, declaration)
        }
    }

    internal func PlanInheritedEventBridges(structSymbol StructSymbol, firstMethodRow int32) int32 {
        var nextMethodRow = firstMethodRow
        let PlanBridge = func (ev EventSymbol) {
            if !this.inheritedEventBridges.TryGetValue(structSymbol, out var bridges) {
                bridges = List[InheritedEventBridge]()
                this.inheritedEventBridges[structSymbol] = bridges
            }
            for existing in bridges {
                if object.ReferenceEquals(existing.Event, ev) {
                    return
                }
            }
            // Issue #4114: one MethodDef row each for add_/remove_, assigned to
            // named locals across separate statements (matching every other
            // row-reservation loop in ReflectionMetadataEmitter.cs, e.g. the
            // property-getter/setter and class-event add/remove/raise loops)
            // rather than as two `nextMethodRow++` post-increments inline in
            // one constructor call. The two forms are equivalent C#, but the
            // cs2gs-translated build of this method once collapsed the inline
            // form's two increments into one read of the pre-increment value
            // used twice, handing add_ and remove_ the SAME planned row and
            // tripping "Inherited event bridge MethodDef row was not emitted
            // in planned order" (GS9998) the first time this method itself
            // ran self-hosted. The root cause was cs2gs's postfix-hoist
            // lowering (fixed in CSharpToGSharpTranslator.Statements.cs'
            // WithHoistedPostfix); this shape is kept as defense in depth so
            // a future translator change can't reopen the same trap here.
            let addHandle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            nextMethodRow++
            let removeHandle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            nextMethodRow++
            bridges.Add(InheritedEventBridge(ev, addHandle, removeHandle))
        }
        for iface in structSymbol.Interfaces {
            let defIface = iface.Definition ?? iface
            let sourceOrigin = DeclarationBinder.FindNearestSourceInterfaceOrigin(structSymbol.BaseClass, iface)
            for slotEvent in defIface.Events {
                if !IsExplicitlyImplemented(structSymbol, slotEvent) &&
                    TryFindImplicitEvent(
                        structSymbol,
                        iface,
                        slotEvent,
                        sourceOrigin,
                        out var ev,
                        out var declaringType
                    ) &&
                    !object.ReferenceEquals(declaringType, structSymbol) {
                    PlanBridge(ev)
                }
            }
        }
        for ifaceSymbol in structSymbol.ImplementedClrInterfaces {
            let declaredInterface = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(ifaceSymbol)
            if declaredInterface == nil && ifaceSymbol != nil && MetadataSymbolEmitter.IsHandleBackedImportedType(
                ifaceSymbol
            ) {
                for entry in MethodInfoHelpers.EnumerateHandleBackedInterfaceClosure(ifaceSymbol) {
                    if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdIfaceDef, out var mdArgs) ||
                        !mdIfaceDef.Kinds.IsInterface {
                        continue
                    }
                    let ownerSet = mdIfaceDef.Module.Set
                    let typeMap = if mdArgs.IsEmpty {
                        MetadataTypeMap.Empty
                    } else {
                        MetadataTypeMap.ForType(mdIfaceDef, mdArgs)
                    }
                    for mdEvent in mdIfaceDef.Events {
                        let slotType = if typeMap.IsEmpty {
                            mdEvent.HandlerType
                        } else {
                            MetadataTypeSubstitution.Substitute(
                                ownerSet,
                                mdEvent.HandlerType,
                                typeMap,
                                this.emitCtx.ImportContext
                            )
                        }
                        if TryFindImplicitEvent(
                            structSymbol,
                            mdEvent.Name,
                            slotType,
                            entry,
                            nil,
                            reimplementsClr: false,
                            out var ev,
                            out var declaringType
                        ) &&
                            !object.ReferenceEquals(declaringType, structSymbol) {
                            PlanBridge(ev)
                        }
                    }
                }
                continue
            }
            if declaredInterface?.IsInterface != true {
                continue
            }
            let interfaces = List[Type]{declaredInterface}
            interfaces.AddRange(declaredInterface.GetInterfaces())
            for clrInterface in interfaces {
                for slotEvent in clrInterface.GetEvents(
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    let containingType = MemberLookup.GetClrMemberDeclaringTypeSymbol(
                        Invariant.Required(
                            ifaceSymbol,
                            "a CLR interface entry has a type symbol",
                            expression: "ifaceSymbol"
                        ),
                        slotEvent
                    )
                    let slotType = MemberLookup.GetClrEventHandlerTypeSymbol(containingType, slotEvent)
                    let sourceOrigin = DeclarationBinder.FindNearestSourceClrInterfaceOrigin(
                        structSymbol.BaseClass,
                        containingType
                    )
                    let reimplementsClr = sourceOrigin != nil || DeclarationBinder.BaseImplementsClrInterface(
                        structSymbol,
                        containingType
                    )
                    if !IsImportedSlotExplicitlyImplemented(structSymbol, slotEvent) &&
                        TryFindImplicitEvent(
                            structSymbol,
                            slotEvent.Name,
                            slotType,
                            containingType,
                            sourceOrigin,
                            reimplementsClr,
                            out var ev,
                            out var declaringType
                        ) &&
                        !object.ReferenceEquals(declaringType, structSymbol) {
                        PlanBridge(ev)
                    }
                }
            }
        }
        return nextMethodRow - firstMethodRow
    }

    internal func EmitInheritedEventBridges(structSymbol StructSymbol) {
        if !this.inheritedEventBridges.TryGetValue(structSymbol, out var bridges) {
            return
        }
        for bridge in bridges {
            let declaringType = FindDeclaringType(structSymbol, bridge.Event)
            this.EmitInheritedEventBridge(declaringType, bridge.Event, bridge.Add, isAdd: true)
            this.EmitInheritedEventBridge(declaringType, bridge.Event, bridge.Remove, isAdd: false)
        }
    }

    private func GetEventAccessorBody(
        implementingType StructSymbol,
        declaringType StructSymbol,
        ev EventSymbol,
        isAdd bool,
        definition MethodDefinitionHandle
    ) EntityHandle {
        if object.ReferenceEquals(implementingType, declaringType) {
            return definition
        }
        for bridge in this.inheritedEventBridges[implementingType] {
            if object.ReferenceEquals(bridge.Event, ev) {
                return if isAdd {
                    bridge.Add
                } else {
                    bridge.Remove
                }
            }
        }
        throw InvalidOperationException("Inherited event bridge was not planned.")
    }

    private func EmitInheritedEventBridge(
        declaringType StructSymbol,
        ev EventSymbol,
        expectedHandle MethodDefinitionHandle,
        isAdd bool
    ) {
        let accessors = this.cache.EventAccessorHandles[ev]
        let accessor FunctionSymbol? = if isAdd {
            ev.AddMethodSymbol
        } else {
            ev.RemoveMethodSymbol
        }
        let target = if declaringType.Definition != nil && !object.ReferenceEquals(
            declaringType.Definition,
            declaringType
        ) &&
            accessor != nil {
            this.outer.userTokens.ResolveUserInstanceMethodToken(declaringType, accessor)
        } else {
            (
                if isAdd {
                    accessors.Add
                } else {
                    accessors.Remove
                }
            )
        }
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            let il = InstructionEncoder(BlobBuilder())
            il.LoadArgument(0)
            il.LoadArgument(1)
            il.OpCode(
                if ev.IsVirtual || ev.IsOverride {
                    ILOpCode.Callvirt
                } else {
                    ILOpCode.Call
                }
            )
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        let eventType = declaringType.SubstituteMemberType(ev.Type)
        let signature = BlobBuilder()
        BlobEncoder(signature)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (returnType ReturnTypeEncoder) -> returnType.Void(),
                (parameters ParametersEncoder) -> this
                    .outer
                    .signatures
                    .EncodeTypeSymbol(parameters.AddParameter().Type(), eventType)
            )
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            TypeSymbol.Void,
            RefKind.None,
            ImmutableArray.Create(
                ParameterSymbol(
                    "value",
                    Invariant.Required(eventType, "an inherited event's handler type substitutes into its bridge")
                )
            )
        )
        let firstParameter = bridgeRows.First
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.SpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this
                    .emitCtx
                    .Metadata
                    .GetOrAddString(
                        (
                            if isAdd {
                                "add_"
                            } else {
                                "remove_"
                            }
                        ) +
                            ev.Name
                    ),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                firstParameter
            )
        if emittedHandle != expectedHandle {
            throw InvalidOperationException("Inherited event bridge MethodDef row was not emitted in planned order.")
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    /// Issue #4620: plans private static forwarding bridges on
    /// [`structSymbol`](paramref) for static-virtual interface slots (methods,
    /// property accessors and event accessors) whose matching implementation
    /// is inherited from a G# base class (`declaringType != structSymbol`).
    /// ECMA-335 requires `MethodImpl.Body` to be a `MethodDef` declared on the
    /// implementing type itself, so each inherited static member gets one
    /// synthesized static forwarder on [`structSymbol`](paramref).
    internal func PlanInheritedStaticVirtualBridges(structSymbol StructSymbol, firstMethodRow int32) int32 {
        if !structSymbol.IsClass ||
            structSymbol.BaseClass == nil ||
            (
                !HasStaticMethodsInHierarchy(structSymbol.BaseClass) &&
                    !HasStaticPropertiesInHierarchy(structSymbol.BaseClass) &&
                    !HasStaticEventsInHierarchy(structSymbol.BaseClass)
            ) {
            return 0
        }
        var nextMethodRow = firstMethodRow
        let EnsureList = func () List[InheritedStaticBridge] {
            if !this.inheritedStaticBridges.TryGetValue(structSymbol, out var list) {
                list = List[InheritedStaticBridge]()
                this.inheritedStaticBridges[structSymbol] = list
            }
            return list
        }
        let PlanMethodBridge = func (declaringType StructSymbol, method FunctionSymbol) {
            let bridges = EnsureList()
            for existing in bridges {
                if object.ReferenceEquals(existing.Method, method) {
                    return
                }
            }
            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            nextMethodRow++
            bridges.Add(
                InheritedStaticBridge(
                    DeclaringType: declaringType,
                    Method: method,
                    Property: nil,
                    Event: nil,
                    Flag: false,
                    Handle: handle,
                    Name: "<>StaticBridge$$${bridges.Count}_${method.Name}"
                )
            )
        }
        let PlanPropertyBridge = func (declaringType StructSymbol, property PropertySymbol, isSetter bool) {
            let bridges = EnsureList()
            for existing in bridges {
                if object.ReferenceEquals(existing.Property, property) && existing.Flag == isSetter {
                    return
                }
            }
            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            nextMethodRow++
            let prefix = if isSetter {
                "set_"
            } else {
                "get_"
            }
            bridges.Add(
                InheritedStaticBridge(
                    DeclaringType: declaringType,
                    Method: nil,
                    Property: property,
                    Event: nil,
                    Flag: isSetter,
                    Handle: handle,
                    Name: "<>StaticBridge$$${bridges.Count}_$prefix${property.Name}"
                )
            )
        }
        let PlanEventBridge = func (declaringType StructSymbol, ev EventSymbol, isAdd bool) {
            let bridges = EnsureList()
            for existing in bridges {
                if object.ReferenceEquals(existing.Event, ev) && existing.Flag == isAdd {
                    return
                }
            }
            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
            nextMethodRow++
            let prefix = if isAdd {
                "add_"
            } else {
                "remove_"
            }
            bridges.Add(
                InheritedStaticBridge(
                    DeclaringType: declaringType,
                    Method: nil,
                    Property: nil,
                    Event: ev,
                    Flag: isAdd,
                    Handle: handle,
                    Name: "<>StaticBridge$$${bridges.Count}_$prefix${ev.Name}"
                )
            )
        }
        for iface in structSymbol.Interfaces {
            if !iface.StaticMethods.IsDefaultOrEmpty {
                for slot in iface.StaticMethods {
                    if !TryFindUserStaticVirtualMethod(structSymbol, slot, out var impl, out var declaringType) {
                        continue
                    }
                    if !object.ReferenceEquals(declaringType, structSymbol) {
                        PlanMethodBridge(declaringType, impl)
                    }
                }
            }
            let defIface = iface.Definition ?? iface
            if !defIface.Properties.IsDefaultOrEmpty {
                for slotProp in defIface.Properties {
                    if !slotProp.IsStatic {
                        continue
                    }
                    if !TryFindUserStaticVirtualProperty(
                        structSymbol,
                        iface,
                        slotProp,
                        out var implProp,
                        out var declaringType
                    ) {
                        continue
                    }
                    if !object.ReferenceEquals(declaringType, structSymbol) {
                        if slotProp.HasGetter &&
                            implProp.HasGetter &&
                            implProp.GetterAccessibility == Accessibility.Public {
                            PlanPropertyBridge(declaringType, implProp, isSetter: false)
                        }
                        if slotProp.HasSetter &&
                            implProp.HasSetter &&
                            implProp.SetterAccessibility == Accessibility.Public {
                            PlanPropertyBridge(declaringType, implProp, isSetter: true)
                        }
                    }
                }
            }
        }
        if !structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            for (symbolicIface, concreteIface) in DeclarationBinder.EnumerateClrInterfaceClosure(structSymbol) {
                var openIface Type? = nil
                var symbolicArgs = default(ImmutableArray[TypeSymbol])
                if symbolicIface != nil && !MemberLookup.TryGetSymbolicClrGenericInterface(
                    symbolicIface,
                    out openIface,
                    out symbolicArgs
                ) {
                    continue
                }
                let slotOwner Type? = if symbolicIface != nil {
                    MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(symbolicIface)
                } else {
                    concreteIface
                }
                if slotOwner == nil {
                    continue
                }
                let slotOwnerSymbol = symbolicIface ?? TypeSymbol.FromClrTypeWithoutNullability(
                    slotOwner,
                    NullabilityFreeReason.TypeStructure
                )
                for slot in ClrTypeUtilities.SafeGetMethods(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                ) {
                    if !slot.IsVirtual || DeclarationBinder.IsClrStaticPropertyOrEventAccessor(slotOwner, slot) {
                        continue
                    }
                    if !DeclarationBinder.TryFindClrStaticVirtualMethodImplementation(
                        structSymbol,
                        slotOwnerSymbol,
                        slot,
                        openIface,
                        symbolicArgs,
                        out var impl,
                        out _,
                        out var declaringType,
                        out _
                    ) {
                        continue
                    }
                    if !object.ReferenceEquals(declaringType, structSymbol) {
                        PlanMethodBridge(declaringType, impl)
                    }
                }
                for slotEvent in ClrTypeUtilities.SafeGetEvents(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                ) {
                    let slotAdd = slotEvent.AddMethod is {IsVirtual: true}
                    let slotRemove = slotEvent.RemoveMethod is {IsVirtual: true}
                    if !slotAdd && !slotRemove {
                        continue
                    }
                    if !DeclarationBinder.TryFindClrStaticVirtualEventImplementation(
                        structSymbol,
                        slotOwnerSymbol,
                        slotEvent,
                        out var implEvent,
                        out var declaringType
                    ) {
                        continue
                    }
                    if !object.ReferenceEquals(declaringType, structSymbol) {
                        if slotAdd {
                            PlanEventBridge(declaringType, implEvent, isAdd: true)
                        }
                        if slotRemove {
                            PlanEventBridge(declaringType, implEvent, isAdd: false)
                        }
                    }
                }
                for slotProperty in ClrTypeUtilities.SafeGetProperties(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
                ) {
                    let slotGetter = slotProperty.GetMethod is {IsVirtual: true}
                    let slotSetter = slotProperty.SetMethod is {IsVirtual: true}
                    if !slotGetter && !slotSetter {
                        continue
                    }
                    if !DeclarationBinder.TryFindClrStaticVirtualPropertyImplementation(
                        structSymbol,
                        slotOwnerSymbol,
                        slotProperty,
                        out var implProp,
                        out var declaringType
                    ) {
                        continue
                    }
                    if !object.ReferenceEquals(declaringType, structSymbol) {
                        if slotGetter && implProp.HasGetter && implProp.GetterAccessibility == Accessibility.Public {
                            PlanPropertyBridge(declaringType, implProp, isSetter: false)
                        }
                        if slotSetter && implProp.HasSetter && implProp.SetterAccessibility == Accessibility.Public {
                            PlanPropertyBridge(declaringType, implProp, isSetter: true)
                        }
                    }
                }
            }
            let seenMetadataOwners = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            for declaredIface in structSymbol.ImplementedClrInterfaces {
                if declaredIface == nil || !MetadataSymbolEmitter.IsHandleBackedImportedType(declaredIface) {
                    continue
                }
                for symbolicIface in MethodInfoHelpers.EnumerateHandleBackedInterfaceClosure(declaredIface) {
                    if !seenMetadataOwners.Add(symbolicIface) || !MetadataSymbolEmitter.TryGetHandleBackedDefinition(
                        symbolicIface,
                        out var mdIfaceDef,
                        out _
                    ) ||
                        !mdIfaceDef.Kinds.IsInterface {
                        continue
                    }
                    let accessorHandles = CollectMetadataInterfaceAccessorHandles(mdIfaceDef)
                    for slot in mdIfaceDef.Methods {
                        if (slot.Flags & MethodAttributes.Static) == 0 ||
                            (slot.Flags & MethodAttributes.Virtual) == 0 ||
                            accessorHandles.Contains(slot.Handle) {
                            continue
                        }
                        if this.TryFindMetadataStaticVirtualMethodImplementation(
                            structSymbol,
                            symbolicIface,
                            mdIfaceDef.Module.Set,
                            slot,
                            out var impl,
                            out var declaringType
                        ) &&
                            !object.ReferenceEquals(declaringType, structSymbol) {
                            PlanMethodBridge(declaringType, impl)
                        }
                    }
                    for slotEv in mdIfaceDef.Events {
                        let slotAdd = !slotEv.Adder.IsNil &&
                            IsStaticVirtualMetadataMethod(mdIfaceDef.Module.GetMethodSymbol(slotEv.Adder))
                        let slotRemove = !slotEv.Remover.IsNil &&
                            IsStaticVirtualMetadataMethod(mdIfaceDef.Module.GetMethodSymbol(slotEv.Remover))
                        if !slotAdd && !slotRemove {
                            continue
                        }
                        if this.TryFindMetadataStaticVirtualEventImplementation(
                            structSymbol,
                            symbolicIface,
                            mdIfaceDef.Module.Set,
                            slotEv,
                            out var implEvent,
                            out var declaringType
                        ) &&
                            !object.ReferenceEquals(declaringType, structSymbol) {
                            if slotAdd {
                                PlanEventBridge(declaringType, implEvent, isAdd: true)
                            }
                            if slotRemove {
                                PlanEventBridge(declaringType, implEvent, isAdd: false)
                            }
                        }
                    }
                    for slotProp in mdIfaceDef.Properties {
                        let slotGetter = !slotProp.Getter.IsNil &&
                            IsStaticVirtualMetadataMethod(mdIfaceDef.Module.GetMethodSymbol(slotProp.Getter))
                        let slotSetter = !slotProp.Setter.IsNil &&
                            IsStaticVirtualMetadataMethod(mdIfaceDef.Module.GetMethodSymbol(slotProp.Setter))
                        if !slotGetter && !slotSetter {
                            continue
                        }
                        if this.TryFindMetadataStaticVirtualPropertyImplementation(
                            structSymbol,
                            symbolicIface,
                            mdIfaceDef.Module.Set,
                            slotProp,
                            out var implProp,
                            out var declaringType
                        ) &&
                            !object.ReferenceEquals(declaringType, structSymbol) {
                            if slotGetter &&
                                implProp.HasGetter &&
                                implProp.GetterAccessibility == Accessibility.Public {
                                PlanPropertyBridge(declaringType, implProp, isSetter: false)
                            }
                            if slotSetter &&
                                implProp.HasSetter &&
                                implProp.SetterAccessibility == Accessibility.Public {
                                PlanPropertyBridge(declaringType, implProp, isSetter: true)
                            }
                        }
                    }
                }
            }
        }
        return nextMethodRow - firstMethodRow
    }

    internal func EmitInheritedStaticVirtualBridges(structSymbol StructSymbol) {
        if !this.inheritedStaticBridges.TryGetValue(structSymbol, out var bridges) {
            return
        }
        for bridge in bridges {
            if bridge.Method != nil {
                this.EmitInheritedStaticMethodBridge(bridge)
            } else if bridge.Property != nil {
                this.EmitInheritedStaticPropertyBridge(bridge)
            } else if bridge.Event != nil {
                this.EmitInheritedStaticEventBridge(bridge)
            }
        }
    }

    private func EmitInheritedStaticMethodBridge(bridge InheritedStaticBridge) {
        let defMethod = Invariant.Required(bridge.Method, "a static method bridge has a method")
        let effectiveMethod = DeclarationBinder.SubstituteStaticMethodForOwner(bridge.DeclaringType, defMethod)
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            var target = this.outer.userTokens.ResolveUserStaticMethodToken(bridge.DeclaringType, defMethod)
            if !defMethod.TypeParameters.IsDefaultOrEmpty {
                let specSig = BlobBuilder()
                let argsEnc = BlobEncoder(specSig).MethodSpecificationSignature(defMethod.TypeParameters.Length)
                for tp in defMethod.TypeParameters {
                    this.outer.signatures.EncodeTypeSymbol(argsEnc.AddArgument(), tp)
                }
                target = this
                    .emitCtx
                    .MetadataRows
                    .AddMethodSpecification(target, this.emitCtx.Metadata.GetOrAddBlob(specSig))
            }
            let il = InstructionEncoder(BlobBuilder())
            for var i = 0; i < effectiveMethod.EmittedParameters.Length; i++ {
                il.LoadArgument(i)
            }
            il.OpCode(ILOpCode.Call)
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        let signature = this.outer.userTokens.EncodeOpenMethodSignature(effectiveMethod)
        var returnTypeForMetadata = effectiveMethod.Type
        if defMethod.IsAsyncOrSuspending &&
            this.outer.stateMachines.TryGetRuntimeAsyncPlan(defMethod, out var runtimePlan) {
            let asyncReturnType = this.outer.GetAsyncReturnTypeSymbol(runtimePlan)
            returnTypeForMetadata = bridge.DeclaringType.SubstituteMemberType(asyncReturnType) ?? asyncReturnType
        } else if defMethod.IsAsyncOrSuspending && defMethod.StateMachineType != nil {
            for plan in this.outer.stateMachines.AsyncStateMachinePlans {
                if plan.KickoffMethod == defMethod {
                    returnTypeForMetadata = if this.outer.GetAsyncReturnTypeSymbol(plan) is {} asyncReturnType {
                        bridge.DeclaringType.SubstituteMemberType(asyncReturnType) ?? asyncReturnType
                    } else {
                        TypeSymbol.Void
                    }
                    break
                }
            }
        }
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            returnTypeForMetadata,
            effectiveMethod.ReturnRefKind,
            effectiveMethod.EmittedParameters
        )
        for var i = 0; i < bridgeRows.Rows.Length; i++ {
            if bridgeRows.Parameters[i].RefKind == RefKind.In {
                this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
            }
        }
        var methodAttrs = MethodAttributes.Private | MethodAttributes.HideBySig | MethodAttributes.Static
        if defMethod.IsSpecialName {
            methodAttrs |= MethodAttributes.SpecialName
        }
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                methodAttrs,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException("Inherited static bridge MethodDef row was not emitted in planned order.")
        }
        if !defMethod.TypeParameters.IsDefaultOrEmpty {
            let gpRowStart = this.emitCtx.PendingGenericParameters.Count
            TypeDefEmitter.EmitGenericParamRows(this.emitCtx, emittedHandle, defMethod.TypeParameters)
            let pendingRows = this.emitCtx.PendingGenericParameters
            for var gi = gpRowStart; gi < pendingRows.Count; gi++ {
                let gpRow = pendingRows[gi]
                if gpRow.InterfaceConstraintType is {} constraintType {
                    let substitutedConstraint TypeSymbol = bridge.DeclaringType.SubstituteMemberType(constraintType) ??
                        constraintType
                    pendingRows[gi] = gpRow with {
                        InterfaceConstraintType = substitutedConstraint,
                        PreResolvedConstraintHandle = this.outer.memberRefs.GetElementTypeToken(substitutedConstraint)
                    }
                }
            }
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func EmitInheritedStaticPropertyBridge(bridge InheritedStaticBridge) {
        let prop = Invariant.Required(bridge.Property, "a static property bridge has a property")
        let isSetter = bridge.Flag
        let parameterCount = prop.Parameters.Length +
            (
                if isSetter {
                    1
                } else {
                    0
                }
            )
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            let target = this
                .outer
                .userTokens
                .ResolveUserPropertyAccessorToken(bridge.DeclaringType, prop, wantSetter: isSetter)
            let il = InstructionEncoder(BlobBuilder())
            for var i = 0; i < parameterCount; i++ {
                il.LoadArgument(i)
            }
            il.OpCode(ILOpCode.Call)
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        let signature = this
            .outer
            .userTokens
            .EncodeOpenPropertyAccessorSignature(prop, wantSetter: isSetter, bridge.DeclaringType)
        let bridgeParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameterCount)
        for parameter in prop.Parameters {
            bridgeParameters.Add(parameter)
        }
        if isSetter {
            bridgeParameters.Add(ParameterSymbol("value", prop.Type))
        }
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            if isSetter {
                TypeSymbol.Void
            } else {
                prop.Type
            },
            if isSetter {
                RefKind.None
            } else {
                prop.ReturnRefKind
            },
            bridgeParameters.MoveToImmutable()
        )
        for var i = 0; i < bridgeRows.Rows.Length; i++ {
            if bridgeRows.Parameters[i].RefKind == RefKind.In {
                this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
            }
        }
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.HideBySig | MethodAttributes.Static | MethodAttributes.SpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException("Inherited static bridge MethodDef row was not emitted in planned order.")
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func EmitInheritedStaticEventBridge(bridge InheritedStaticBridge) {
        let ev = Invariant.Required(bridge.Event, "a static event bridge has an event")
        let isAdd = bridge.Flag
        let accessors = this.cache.EventAccessorHandles[ev]
        let accessorHandle = if isAdd {
            accessors.Add
        } else {
            accessors.Remove
        }
        let accessorSymbol FunctionSymbol? = if isAdd {
            ev.AddMethodSymbol
        } else {
            ev.RemoveMethodSymbol
        }
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            let target = if ReflectionMetadataEmitter.IsUserGenericTypeReference(bridge.DeclaringType) &&
                accessorSymbol != nil {
                this.outer.userTokens.ResolveUserStaticMethodToken(bridge.DeclaringType, accessorSymbol, accessorHandle)
            } else {
                EntityHandle(accessorHandle)
            }
            let il = InstructionEncoder(BlobBuilder())
            il.LoadArgument(0)
            il.OpCode(ILOpCode.Call)
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        let eventType = Invariant.Required(
            bridge.DeclaringType.SubstituteMemberType(ev.Type),
            "an inherited static event's handler type substitutes into its bridge"
        )
        let signature = BlobBuilder()
        BlobEncoder(signature)
            .MethodSignature(isInstanceMethod: false)
            .Parameters(
                1,
                (returnType ReturnTypeEncoder) -> returnType.Void(),
                (parameters ParametersEncoder) -> this
                    .outer
                    .signatures
                    .EncodeTypeSymbol(parameters.AddParameter().Type(), eventType)
            )
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            TypeSymbol.Void,
            RefKind.None,
            ImmutableArray.Create(ParameterSymbol("value", eventType))
        )
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.HideBySig | MethodAttributes.Static | MethodAttributes.SpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException("Inherited static bridge MethodDef row was not emitted in planned order.")
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func TryGetStaticMethodBody(
        implementingType StructSymbol,
        declaringType StructSymbol,
        method FunctionSymbol,
        out body EntityHandle
    ) bool {
        if object.ReferenceEquals(implementingType, declaringType) {
            if this.cache.MethodHandles.TryGetValue(method, out var defHandle) {
                body = defHandle
                return true
            }
            body = default(EntityHandle)
            return false
        }
        if this.inheritedStaticBridges.TryGetValue(implementingType, out var bridges) {
            for bridge in bridges {
                if object.ReferenceEquals(bridge.Method, method) {
                    body = bridge.Handle
                    return true
                }
            }
        }
        body = default(EntityHandle)
        return false
    }

    private func TryGetStaticPropertyAccessorBody(
        implementingType StructSymbol,
        declaringType StructSymbol,
        property PropertySymbol,
        isSetter bool,
        out body EntityHandle
    ) bool {
        if object.ReferenceEquals(implementingType, declaringType) {
            if this.cache.PropertyAccessorHandles.TryGetValue(property, out var implAccessors) {
                let handle = if isSetter {
                    implAccessors.Setter
                } else {
                    implAccessors.Getter
                }
                if handle != nil {
                    body = handle
                    return true
                }
            }
            body = default(EntityHandle)
            return false
        }
        if this.inheritedStaticBridges.TryGetValue(implementingType, out var bridges) {
            for bridge in bridges {
                if object.ReferenceEquals(bridge.Property, property) && bridge.Flag == isSetter {
                    body = bridge.Handle
                    return true
                }
            }
        }
        body = default(EntityHandle)
        return false
    }

    private func TryGetStaticEventAccessorBody(
        implementingType StructSymbol,
        declaringType StructSymbol,
        ev EventSymbol,
        isAdd bool,
        out body EntityHandle
    ) bool {
        if object.ReferenceEquals(implementingType, declaringType) {
            if this.cache.EventAccessorHandles.TryGetValue(ev, out var implAccessors) {
                body = if isAdd {
                    implAccessors.Add
                } else {
                    implAccessors.Remove
                }
                return true
            }
            body = default(EntityHandle)
            return false
        }
        if this.inheritedStaticBridges.TryGetValue(implementingType, out var bridges) {
            for bridge in bridges {
                if object.ReferenceEquals(bridge.Event, ev) && bridge.Flag == isAdd {
                    body = bridge.Handle
                    return true
                }
            }
        }
        body = default(EntityHandle)
        return false
    }

    /// ADR-0089 / issue #755: emit MethodImpl rows binding each declared
    /// static-virtual interface slot to the implementer's matching static
    /// method on [`structSymbol`](paramref). Best-effort match — if
    /// the implementer is missing the slot, the binder has already issued
    /// GS0331/GS0332 and we skip silently here.
    internal func EmitStaticVirtualMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil ||
            structSymbol.Interfaces.IsDefaultOrEmpty ||
            !HasStaticMethodsInHierarchy(structSymbol) {
            return
        }
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for iface in structSymbol.Interfaces {
            if iface.StaticMethods.IsDefaultOrEmpty {
                continue
            }
            // Issue #1268: when the implemented interface is a constructed
            // generic (e.g. `TrackNumber : IData[TrackNumber]`), its
            // `StaticMethods` are substituted instances that are NOT keyed in
            // `MethodHandles`; only the open definition's slots are. Resolve
            // each substituted slot back to its open counterpart for the
            // MethodDef lookup, and parent the MethodImpl's declaration at the
            // constructed interface's TypeSpec (a MemberRef) so the runtime can
            // pair the override against `IData`1<TrackNumber>::Method`.
            let isGenericIface = ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface)
            for slot in iface.StaticMethods {
                let openSlot = ResolveOpenInterfaceStaticMethod(iface, slot)
                if !this.cache.MethodHandles.TryGetValue(openSlot, out var slotDefHandle) {
                    continue
                }
                let slotHandle = if isGenericIface {
                    this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, openSlot)
                } else {
                    slotDefHandle
                }
                if !TryFindUserStaticVirtualMethod(structSymbol, slot, out var implMatch, out var declaringType) {
                    continue
                }
                if !this.TryGetStaticMethodBody(structSymbol, declaringType, implMatch, out var implHandle) {
                    continue
                }
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, slotHandle)
            }
        }
    }

    /// Issue #4614 / #4620: emit `MethodImpl` rows binding the static-virtual
    /// (static abstract or defaulted static virtual) slots of the imported
    /// CLR interfaces [`structSymbol`](paramref) implements to its matching
    /// static methods (own or inherited from a G# base class via a
    /// synthesized static bridge).
    /// @remarks The CLR never binds a static-virtual slot by name: without a
    /// `MethodImpl` a direct implementer (`struct SD : IS`) failed
    /// to load, and a type re-listing such an interface over an imported base
    /// that already implements it (`class DZ : BaseS, IS2`) silently kept
    /// the base's implementation. This pass binds the type's own static
    /// member of the same name and signature implicitly, as csc does, with
    /// one deliberate difference: csc requires that member to be public,
    /// while this pass (like (cref:EmitStaticVirtualMethodImpls) for
    /// G#-declared interfaces) applies no accessibility check to own-type
    /// members, so an own-type member of any accessibility implements the
    /// slot (an inherited member on a G# base class must be public). That is
    /// G#'s existing policy, not an omission. The interfaces
    /// come from (cref:ClrInterfaceClosure), the same set the type's
    /// `InterfaceImpl` rows are emitted from, so slots inherited through
    /// a base interface are covered and every declaration resolves against a
    /// listed interface. A slot the type does not implement gets no row, so
    /// an imported base's implementation (or the slot's default) still
    /// applies.
    /// @param structSymbol The G# type being emitted.
    internal func EmitClrStaticVirtualMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil ||
            structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty ||
            (
                !HasStaticMethodsInHierarchy(structSymbol) &&
                    !HasStaticPropertiesInHierarchy(structSymbol) &&
                    !HasStaticEventsInHierarchy(structSymbol)
            ) ||
            !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        let closure = ClrInterfaceClosure.Build(structSymbol, this.outer.signatures)
        for (symbolicIface, concreteIface, _) in closure.Entries {
            if symbolicIface != nil && MetadataSymbolEmitter.TryGetHandleBackedDefinition(
                symbolicIface,
                out var mdIfaceDef,
                out _
            ) &&
                mdIfaceDef.Kinds.IsInterface {
                this.EmitMetadataStaticVirtualMethodImpls(structSymbol, implTypeDef, symbolicIface, mdIfaceDef)
                continue
            }
            var openIface Type? = nil
            var symbolicArgs = default(ImmutableArray[TypeSymbol])
            if symbolicIface != nil && !MemberLookup.TryGetSymbolicClrGenericInterface(
                symbolicIface,
                out openIface,
                out symbolicArgs
            ) {
                continue
            }
            let slotOwner Type? = if symbolicIface != nil {
                MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(symbolicIface)
            } else {
                concreteIface
            }
            if slotOwner == nil {
                continue
            }
            let slotOwnerSymbol = symbolicIface ?? TypeSymbol.FromClrTypeWithoutNullability(
                slotOwner,
                NullabilityFreeReason.TypeStructure
            )
            for slot in ClrTypeUtilities.SafeGetMethods(
                slotOwner,
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if !slot.IsVirtual || DeclarationBinder.IsClrStaticPropertyOrEventAccessor(slotOwner, slot) {
                    continue
                }
                if !DeclarationBinder.TryFindClrStaticVirtualMethodImplementation(
                    structSymbol,
                    slotOwnerSymbol,
                    slot,
                    openIface,
                    symbolicArgs,
                    out var implementation,
                    out _,
                    out var declaringType,
                    out _
                ) {
                    continue
                }
                if !this.TryGetStaticMethodBody(structSymbol, declaringType, implementation, out var implHandle) {
                    continue
                }
                let declaration = this.outer.memberRefs.GetMethodEntityHandle(slot, symbolicIface)
                this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, declaration)
            }
            // Static-virtual event slots bind through their accessors, to the
            // implementer's static event of the same name and handler type.
            this.EmitClrStaticVirtualEventMethodImpls(
                structSymbol,
                implTypeDef,
                slotOwner,
                slotOwnerSymbol,
                symbolicIface
            )
            // Static-virtual property slots bind through their accessors, to
            // the implementer's static property of the same name and type.
            if !HasStaticPropertiesInHierarchy(structSymbol) {
                continue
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
                if !DeclarationBinder.TryFindClrStaticVirtualPropertyImplementation(
                    structSymbol,
                    slotOwnerSymbol,
                    slotProperty,
                    out var implementation,
                    out var declaringType
                ) {
                    continue
                }
                if slotGetter != nil &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implementation.GetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        implementation,
                        isSetter: false,
                        out var implGetter
                    ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implGetter,
                            this.outer.memberRefs.GetMethodEntityHandle(slotGetter, symbolicIface)
                        )
                }
                if slotSetter != nil &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implementation.SetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        implementation,
                        isSetter: true,
                        out var implSetter
                    ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implSetter,
                            this.outer.memberRefs.GetMethodEntityHandle(slotSetter, symbolicIface)
                        )
                }
            }
        }
    }

    private func EmitMetadataStaticVirtualMethodImpls(
        structSymbol StructSymbol,
        implTypeDef TypeDefinitionHandle,
        slotOwner TypeSymbol,
        mdIfaceDef MetadataTypeSymbol
    ) {
        let ownerSet = mdIfaceDef.Module.Set
        let accessorHandles = CollectMetadataInterfaceAccessorHandles(mdIfaceDef)
        if HasStaticMethodsInHierarchy(structSymbol) {
            for slot in mdIfaceDef.Methods {
                if (slot.Flags & MethodAttributes.Static) == 0 ||
                    (slot.Flags & MethodAttributes.Virtual) == 0 ||
                    accessorHandles.Contains(slot.Handle) {
                    continue
                }
                if this.TryFindMetadataStaticVirtualMethodImplementation(
                    structSymbol,
                    slotOwner,
                    ownerSet,
                    slot,
                    out var matched,
                    out var declaringType
                ) &&
                    this.TryGetStaticMethodBody(structSymbol, declaringType, matched, out var implHandle) {
                    let declaration = this.outer.memberRefs.GetMethodEntityHandle(slot, slotOwner)
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, implHandle, declaration)
                }
            }
        }
        if HasStaticPropertiesInHierarchy(structSymbol) {
            for slotProp in mdIfaceDef.Properties {
                let slotGetter = if !slotProp.Getter.IsNil {
                    let g = mdIfaceDef.Module.GetMethodSymbol(slotProp.Getter)
                    if IsStaticVirtualMetadataMethod(g) {
                        g
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                } else {
                    default(MetadataMethodSymbol?)
                }
                let slotSetter = if !slotProp.Setter.IsNil {
                    let s = mdIfaceDef.Module.GetMethodSymbol(slotProp.Setter)
                    if IsStaticVirtualMetadataMethod(s) {
                        s
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                } else {
                    default(MetadataMethodSymbol?)
                }
                if slotGetter == nil && slotSetter == nil {
                    continue
                }
                if !this.TryFindMetadataStaticVirtualPropertyImplementation(
                    structSymbol,
                    slotOwner,
                    ownerSet,
                    slotProp,
                    out var matchedProp,
                    out var declaringType
                ) {
                    continue
                }
                if slotGetter != nil &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            matchedProp.GetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        matchedProp,
                        isSetter: false,
                        out var implGetter
                    ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implGetter,
                            this.outer.memberRefs.GetMethodEntityHandle(slotGetter, slotOwner)
                        )
                }
                if slotSetter != nil &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            matchedProp.SetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        matchedProp,
                        isSetter: true,
                        out var implSetter
                    ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implSetter,
                            this.outer.memberRefs.GetMethodEntityHandle(slotSetter, slotOwner)
                        )
                }
            }
        }
        if HasStaticEventsInHierarchy(structSymbol) {
            for slotEv in mdIfaceDef.Events {
                let slotAdder = if !slotEv.Adder.IsNil {
                    let a = mdIfaceDef.Module.GetMethodSymbol(slotEv.Adder)
                    if IsStaticVirtualMetadataMethod(a) {
                        a
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                } else {
                    default(MetadataMethodSymbol?)
                }
                let slotRemover = if !slotEv.Remover.IsNil {
                    let r = mdIfaceDef.Module.GetMethodSymbol(slotEv.Remover)
                    if IsStaticVirtualMetadataMethod(r) {
                        r
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                } else {
                    default(MetadataMethodSymbol?)
                }
                if slotAdder == nil && slotRemover == nil {
                    continue
                }
                if !this.TryFindMetadataStaticVirtualEventImplementation(
                    structSymbol,
                    slotOwner,
                    ownerSet,
                    slotEv,
                    out var matchedEvent,
                    out var declaringType
                ) {
                    continue
                }
                if slotAdder != nil && this.TryGetStaticEventAccessorBody(
                    structSymbol,
                    declaringType,
                    matchedEvent,
                    isAdd: true,
                    out var implAdd
                ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implAdd,
                            this.outer.memberRefs.GetMethodEntityHandle(slotAdder, slotOwner)
                        )
                }
                if slotRemover != nil && this.TryGetStaticEventAccessorBody(
                    structSymbol,
                    declaringType,
                    matchedEvent,
                    isAdd: false,
                    out var implRemove
                ) {
                    this
                        .emitCtx
                        .Metadata
                        .AddMethodImplementation(
                            implTypeDef,
                            implRemove,
                            this.outer.memberRefs.GetMethodEntityHandle(slotRemover, slotOwner)
                        )
                }
            }
        }
    }

    private func TryFindMetadataStaticVirtualMethodImplementation(
        structSymbol StructSymbol,
        slotOwner TypeSymbol,
        ownerSet ReferenceImageSet,
        slot MetadataMethodSymbol,
        @NotNullWhen(true) out implementation FunctionSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        implementation = nil
        declaringType = nil
        if !structSymbol.StaticMethods.IsDefaultOrEmpty {
            for m in structSymbol.StaticMethods {
                if (m.HasExplicitInterfaceClause || m.ExplicitInterfaceClauseTarget != nil) &&
                    m.ExplicitInterfaceClauseTarget is {} clauseTarget &&
                    MethodInfoHelpers.MetadataTypeMatchesSourceType(
                        ownerSet,
                        slotOwner,
                        clauseTarget,
                        this.emitCtx.ImportContext
                    ) {
                    let effective = DeclarationBinder.SubstituteStaticMethodForOwner(structSymbol, m)
                    if MethodInfoHelpers.SourceMethodMatchesMetadataSlot(
                        ownerSet,
                        effective,
                        slot,
                        slotOwner,
                        isStatic: true,
                        matchName: slot.Name,
                        context: this.emitCtx.ImportContext
                    ) {
                        implementation = m
                        declaringType = structSymbol
                        return true
                    }
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            for candidate in current.GetStaticMethods(slot.Name) {
                if candidate.HasExplicitInterfaceClause ||
                    candidate.ExplicitInterfaceClauseTarget != nil ||
                    !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                    (
                        !object.ReferenceEquals(current, structSymbol) &&
                            candidate.Accessibility != Accessibility.Public
                    ) {
                    continue
                }
                let effective = DeclarationBinder.SubstituteStaticMethodForOwner(current, candidate)
                if MethodInfoHelpers.SourceMethodMatchesMetadataSlot(
                    ownerSet,
                    effective,
                    slot,
                    slotOwner,
                    isStatic: true,
                    matchName: slot.Name,
                    context: this.emitCtx.ImportContext
                ) {
                    implementation = candidate
                    declaringType = current
                    return true
                }
            }
        }
        return false
    }

    private func TryFindMetadataStaticVirtualPropertyImplementation(
        structSymbol StructSymbol,
        slotOwner TypeSymbol,
        ownerSet ReferenceImageSet,
        slotProp MetadataPropertySymbol,
        @NotNullWhen(true) out implementation PropertySymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        implementation = nil
        declaringType = nil
        if !structSymbol.StaticProperties.IsDefaultOrEmpty {
            for p in structSymbol.StaticProperties {
                if (p.HasExplicitInterfaceClause || p.ExplicitInterfaceClauseTarget != nil) &&
                    p.ExplicitInterfaceClauseTarget is {} clauseTarget &&
                    MethodInfoHelpers.MetadataTypeMatchesSourceType(
                        ownerSet,
                        slotOwner,
                        clauseTarget,
                        this.emitCtx.ImportContext
                    ) &&
                    MethodInfoHelpers.SourcePropertyMatchesMetadataSlot(
                        ownerSet,
                        p,
                        slotProp,
                        slotOwner,
                        isStatic: true,
                        matchName: slotProp.Name,
                        context: this.emitCtx.ImportContext
                    ) {
                    implementation = p
                    declaringType = structSymbol
                    return true
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            for candidate in current.StaticProperties {
                if candidate.HasExplicitInterfaceClause ||
                    candidate.ExplicitInterfaceClauseTarget != nil ||
                    !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                    (
                        !object.ReferenceEquals(current, structSymbol) &&
                            candidate.Accessibility != Accessibility.Public
                    ) {
                    continue
                }
                if MethodInfoHelpers.SourcePropertyMatchesMetadataSlot(
                    ownerSet,
                    candidate,
                    slotProp,
                    slotOwner,
                    isStatic: true,
                    matchName: slotProp.Name,
                    context: this.emitCtx.ImportContext
                ) {
                    implementation = candidate
                    declaringType = current
                    return true
                }
            }
        }
        return false
    }

    private func TryFindMetadataStaticVirtualEventImplementation(
        structSymbol StructSymbol,
        slotOwner TypeSymbol,
        ownerSet ReferenceImageSet,
        slotEv MetadataEventSymbol,
        @NotNullWhen(true) out implementation EventSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        implementation = nil
        declaringType = nil
        if !structSymbol.StaticEvents.IsDefaultOrEmpty {
            for ev in structSymbol.StaticEvents {
                if (ev.HasExplicitInterfaceClause || ev.ExplicitInterfaceClauseTarget != nil) &&
                    ev.ExplicitInterfaceClauseTarget is {} clauseTarget &&
                    MethodInfoHelpers.MetadataTypeMatchesSourceType(
                        ownerSet,
                        slotOwner,
                        clauseTarget,
                        this.emitCtx.ImportContext
                    ) &&
                    MethodInfoHelpers.SourceEventMatchesMetadataSlot(
                        ownerSet,
                        ev,
                        slotEv,
                        slotOwner,
                        isStatic: true,
                        matchName: slotEv.Name,
                        context: this.emitCtx.ImportContext,
                        overrideSourceHandlerType: structSymbol.SubstituteMemberType(ev.Type) ?? ev.Type
                    ) {
                    implementation = ev
                    declaringType = structSymbol
                    return true
                }
            }
        }
        for current in structSymbol.GetHierarchy() {
            for candidate in current.StaticEvents {
                if candidate.HasExplicitInterfaceClause ||
                    candidate.ExplicitInterfaceClauseTarget != nil ||
                    !MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) ||
                    (
                        !object.ReferenceEquals(current, structSymbol) &&
                            candidate.Accessibility != Accessibility.Public
                    ) {
                    continue
                }
                if MethodInfoHelpers.SourceEventMatchesMetadataSlot(
                    ownerSet,
                    candidate,
                    slotEv,
                    slotOwner,
                    isStatic: true,
                    matchName: slotEv.Name,
                    context: this.emitCtx.ImportContext,
                    overrideSourceHandlerType: current.SubstituteMemberType(candidate.Type) ?? candidate.Type
                ) {
                    implementation = candidate
                    declaringType = current
                    return true
                }
            }
        }
        return false
    }

    private func IsStaticVirtualMetadataMethod(method MetadataMethodSymbol) bool -> (
        method.Flags & MethodAttributes.Static
    ) != 0 &&
        (method.Flags & MethodAttributes.Virtual) != 0

    private func CollectMetadataInterfaceAccessorHandles(mdIfaceDef MetadataTypeSymbol) HashSet[
        MethodDefinitionHandle
    ] {
        let accessorHandles = HashSet[MethodDefinitionHandle]()
        for prop in mdIfaceDef.Properties {
            if !prop.Getter.IsNil {
                accessorHandles.Add(prop.Getter)
            }
            if !prop.Setter.IsNil {
                accessorHandles.Add(prop.Setter)
            }
        }
        for ev in mdIfaceDef.Events {
            if !ev.Adder.IsNil {
                accessorHandles.Add(ev.Adder)
            }
            if !ev.Remover.IsNil {
                accessorHandles.Add(ev.Remover)
            }
            if !ev.Raiser.IsNil {
                accessorHandles.Add(ev.Raiser)
            }
        }
        return accessorHandles
    }

    private func TryFindMetadataBaseVirtualMethod(
        importedBase TypeSymbol,
        overrideMethod FunctionSymbol,
        out slot MetadataMethodSymbol?,
        out slotOwner TypeSymbol?
    ) bool {
        slot = nil
        slotOwner = nil
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = importedBase
        while current != nil && MetadataSymbolEmitter.TryGetHandleBackedDefinition(
            current,
            out var def,
            out var typeArgs
        ) {
            if !visited.Add(def) {
                break
            }
            let set = def.Module.Set
            for candidate in def.Methods {
                if (candidate.Flags & MethodAttributes.Static) != 0 ||
                    (candidate.Flags & MethodAttributes.Virtual) == 0 ||
                    (candidate.Flags & MethodAttributes.Final) != 0 {
                    continue
                }
                if MethodInfoHelpers.SourceMethodMatchesMetadataSlot(
                    set,
                    overrideMethod,
                    candidate,
                    current,
                    isStatic: false,
                    matchName: overrideMethod.Name,
                    context: this.emitCtx.ImportContext
                ) {
                    slot = candidate
                    slotOwner = current
                    return true
                }
            }
            let nextBase = def.BaseType
            if nextBase == nil || nextBase is MissingTypeSymbol {
                break
            }
            current = if typeArgs.IsEmpty {
                nextBase
            } else {
                MetadataTypeSubstitution.Substitute(
                    set,
                    nextBase,
                    MetadataTypeMap.ForType(def, typeArgs),
                    this.emitCtx.ImportContext
                )
            }
        }
        return false
    }

    /// Issue #4614 / #4620: binds the static-virtual event slots of one imported
    /// interface (`static abstract event Action Changed;`) to the
    /// implementer's static event of the same name and handler type,
    /// accessor by accessor.
    /// @param structSymbol The implementing G# type.
    /// @param implTypeDef Its TypeDef.
    /// @param slotOwner The (possibly erased) closed interface.
    /// @param slotOwnerSymbol The interface's symbol, for the handler-type reader.
    /// @param symbolicIface The symbolic interface, or `null` for a concrete one.
    private func EmitClrStaticVirtualEventMethodImpls(
        structSymbol StructSymbol,
        implTypeDef TypeDefinitionHandle,
        slotOwner Type,
        slotOwnerSymbol TypeSymbol,
        symbolicIface TypeSymbol?
    ) {
        if !HasStaticEventsInHierarchy(structSymbol) {
            return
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
            if !DeclarationBinder.TryFindClrStaticVirtualEventImplementation(
                structSymbol,
                slotOwnerSymbol,
                slotEvent,
                out var implementation,
                out var declaringType
            ) {
                continue
            }
            if slotAdd != nil && this.TryGetStaticEventAccessorBody(
                structSymbol,
                declaringType,
                implementation,
                isAdd: true,
                out var addBody
            ) {
                this
                    .emitCtx
                    .Metadata
                    .AddMethodImplementation(
                        implTypeDef,
                        addBody,
                        this.outer.memberRefs.GetMethodEntityHandle(slotAdd, symbolicIface)
                    )
            }
            if slotRemove != nil && this.TryGetStaticEventAccessorBody(
                structSymbol,
                declaringType,
                implementation,
                isAdd: false,
                out var removeBody
            ) {
                this
                    .emitCtx
                    .Metadata
                    .AddMethodImplementation(
                        implTypeDef,
                        removeBody,
                        this.outer.memberRefs.GetMethodEntityHandle(slotRemove, symbolicIface)
                    )
            }
        }
    }

    /// ADR-0089 / issue #1019: emit `MethodImpl` rows pairing the
    /// implementer's static property accessor methods (`get_Name` /
    /// `set_Name`) to the matching static-virtual interface property
    /// accessor slots. Mirrors (cref:EmitStaticVirtualMethodImpls) but
    /// resolves accessor MethodDef handles through
    /// `PropertyAccessorHandles` (static properties are tracked on
    /// (cref:StructSymbol.StaticProperties), not `StaticMethods`).
    /// @param structSymbol The implementer struct/class.
    internal func EmitStaticVirtualPropertyMethodImpls(structSymbol StructSymbol?) {
        if structSymbol == nil ||
            structSymbol.Interfaces.IsDefaultOrEmpty ||
            !HasStaticPropertiesInHierarchy(structSymbol) {
            return
        }
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        for iface in structSymbol.Interfaces {
            // Issue #1268: a constructed generic interface does not surface its
            // declared properties on the constructed instance (only methods are
            // substituted) — walk the open definition's property table so the
            // static-virtual property slots are found, and parent the
            // MethodImpl declaration at the constructed TypeSpec for generic
            // interfaces.
            let defIface = iface.Definition ?? iface
            if defIface.Properties.IsDefaultOrEmpty {
                continue
            }
            let isGenericIface = ReflectionMetadataEmitter.IsUserGenericInterfaceReference(iface)
            for slotProp in defIface.Properties {
                if !slotProp.IsStatic {
                    continue
                }
                if !this.cache.PropertyAccessorHandles.TryGetValue(slotProp, out var slotAccessors) {
                    continue
                }
                if !TryFindUserStaticVirtualProperty(
                    structSymbol,
                    iface,
                    slotProp,
                    out var implProp,
                    out var declaringType
                ) {
                    continue
                }
                if slotProp.HasGetter &&
                    (slotAccessors.Getter != nil) &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implProp.GetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        implProp,
                        isSetter: false,
                        out var getterBody
                    ) {
                    let getterDecl = if isGenericIface && slotProp.GetterSymbol != nil {
                        this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, slotProp.GetterSymbol!!)
                    } else {
                        slotAccessors.Getter!!
                    }
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, getterBody, getterDecl)
                }
                if slotProp.HasSetter &&
                    (slotAccessors.Setter != nil) &&
                    (
                        object.ReferenceEquals(declaringType, structSymbol) ||
                            implProp.SetterAccessibility == Accessibility.Public
                    ) &&
                    this.TryGetStaticPropertyAccessorBody(
                        structSymbol,
                        declaringType,
                        implProp,
                        isSetter: true,
                        out var setterBody
                    ) {
                    let setterDecl = if isGenericIface && slotProp.SetterSymbol != nil {
                        this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(iface, slotProp.SetterSymbol!!)
                    } else {
                        slotAccessors.Setter!!
                    }
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, setterBody, setterDecl)
                }
            }
        }
    }

    private data class InheritedEventBridge(
        Event EventSymbol,
        Add MethodDefinitionHandle,
        Remove MethodDefinitionHandle
    ) : IEquatable[InheritedEventBridge] { }

    private data class ImportedAccessorBridge(
        Interface InterfaceSymbol,
        Property PropertySymbol,
        Accessor MethodInfo,
        ContainingType TypeSymbol,
        IsSetter bool,
        Handle MethodDefinitionHandle,
        Name string
    ) : IEquatable[ImportedAccessorBridge] { }

    private data class InheritedStaticBridge(
        DeclaringType StructSymbol,
        Method FunctionSymbol?,
        Property PropertySymbol?,
        Event EventSymbol?,
        Flag bool,
        Handle MethodDefinitionHandle,
        Name string
    ) : IEquatable[InheritedStaticBridge] { }

    private data class ReimplBridge(
        UserInterface InterfaceSymbol?,
        UserMethodSlot FunctionSymbol?,
        UserPropertySlot PropertySymbol?,
        ClrSymbolicInterface TypeSymbol?,
        ClrSlotOwner TypeSymbol?,
        ClrSlot MethodInfo?,
        SourceDeclaringType StructSymbol?,
        TargetMethod FunctionSymbol?,
        TargetProperty PropertySymbol?,
        IsSetter bool,
        ImportedDeclaringType TypeSymbol?,
        ImportedTarget MethodInfo?,
        Handle MethodDefinitionHandle,
        Name string
    ) : IEquatable[ReimplBridge] { }

    private data class DirectReimplMethodImpl(
        UserInterface InterfaceSymbol?,
        UserMethodSlot FunctionSymbol?,
        UserPropertySlot PropertySymbol?,
        ClrSymbolicInterface TypeSymbol?,
        ClrSlot MethodInfo?,
        BodyMethod FunctionSymbol?,
        BodyProperty PropertySymbol?,
        IsSetter bool
    ) : IEquatable[DirectReimplMethodImpl] { }

    /// Issue #6290: plans private forwarding bridges and direct `MethodImpl`
    /// rows on [`structSymbol`](paramref) when it re-lists an inherited
    /// interface and an intermediate base or override below the interface's
    /// origin hides the base implementation.
    internal func PlanInterfaceReimplementationBridges(structSymbol StructSymbol, firstMethodRow int32) int32 {
        if !structSymbol.IsClass || (structSymbol.BaseClass == nil && structSymbol.ImportedBaseType == nil) {
            return 0
        }
        var nextMethodRow = firstMethodRow
        let EnsureBridges = func () List[ReimplBridge] {
            if !this.reimplBridges.TryGetValue(structSymbol, out var list) {
                list = List[ReimplBridge]()
                this.reimplBridges[structSymbol] = list
            }
            return list
        }
        let EnsureDirectImpls = func () List[DirectReimplMethodImpl] {
            if !this.directReimplMethodImpls.TryGetValue(structSymbol, out var list) {
                list = List[DirectReimplMethodImpl]()
                this.directReimplMethodImpls[structSymbol] = list
            }
            return list
        }
        for iface in structSymbol.Interfaces {
            let sourceOrigin = DeclarationBinder.FindNearestSourceInterfaceOrigin(structSymbol.BaseClass, iface)
            if sourceOrigin == nil {
                continue
            }
            for slot in iface.Methods {
                if !DeclarationBinder.TryFindReimplementedInterfaceMethod(
                    structSymbol,
                    iface,
                    slot,
                    sourceOrigin,
                    out var impl,
                    out var declaringType
                ) {
                    continue
                }
                if object.ReferenceEquals(declaringType, structSymbol) {
                    if impl.IsOverride {
                        EnsureDirectImpls().Add(
                            DirectReimplMethodImpl(
                                UserInterface: iface,
                                UserMethodSlot: slot,
                                UserPropertySlot: nil,
                                ClrSymbolicInterface: nil,
                                ClrSlot: nil,
                                BodyMethod: impl,
                                BodyProperty: nil,
                                IsSetter: false
                            )
                        )
                    }
                    continue
                }
                let bridges = EnsureBridges()
                let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                nextMethodRow++
                let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(slot.Name, iface)
                bridges.Add(
                    ReimplBridge(
                        UserInterface: iface,
                        UserMethodSlot: slot,
                        UserPropertySlot: nil,
                        ClrSymbolicInterface: nil,
                        ClrSlotOwner: nil,
                        ClrSlot: nil,
                        SourceDeclaringType: declaringType,
                        TargetMethod: impl,
                        TargetProperty: nil,
                        IsSetter: false,
                        ImportedDeclaringType: nil,
                        ImportedTarget: nil,
                        Handle: handle,
                        Name: "$namePrefix$$reimpl${bridges.Count}"
                    )
                )
            }
            let defIface = iface.Definition ?? iface
            for slotProp in defIface.Properties {
                if slotProp.IsStatic {
                    continue
                }
                if !DeclarationBinder.TryFindReimplementedInterfaceProperty(
                    structSymbol,
                    iface,
                    slotProp,
                    sourceOrigin,
                    out var implProp,
                    out var declaringType
                ) {
                    continue
                }
                if object.ReferenceEquals(declaringType, structSymbol) {
                    if implProp.IsOverride {
                        if slotProp.HasGetter {
                            EnsureDirectImpls().Add(
                                DirectReimplMethodImpl(
                                    UserInterface: iface,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: slotProp,
                                    ClrSymbolicInterface: nil,
                                    ClrSlot: nil,
                                    BodyMethod: nil,
                                    BodyProperty: implProp,
                                    IsSetter: false
                                )
                            )
                        }
                        if slotProp.HasSetter {
                            EnsureDirectImpls().Add(
                                DirectReimplMethodImpl(
                                    UserInterface: iface,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: slotProp,
                                    ClrSymbolicInterface: nil,
                                    ClrSlot: nil,
                                    BodyMethod: nil,
                                    BodyProperty: implProp,
                                    IsSetter: true
                                )
                            )
                        }
                    }
                    continue
                }
                if slotProp.HasGetter {
                    let bridges = EnsureBridges()
                    let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                    nextMethodRow++
                    let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName("get_${slotProp.Name}", iface)
                    bridges.Add(
                        ReimplBridge(
                            UserInterface: iface,
                            UserMethodSlot: nil,
                            UserPropertySlot: slotProp,
                            ClrSymbolicInterface: nil,
                            ClrSlotOwner: nil,
                            ClrSlot: nil,
                            SourceDeclaringType: declaringType,
                            TargetMethod: nil,
                            TargetProperty: implProp,
                            IsSetter: false,
                            ImportedDeclaringType: nil,
                            ImportedTarget: nil,
                            Handle: handle,
                            Name: "$namePrefix$$reimpl${bridges.Count}"
                        )
                    )
                }
                if slotProp.HasSetter {
                    let bridges = EnsureBridges()
                    let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                    nextMethodRow++
                    let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName("set_${slotProp.Name}", iface)
                    bridges.Add(
                        ReimplBridge(
                            UserInterface: iface,
                            UserMethodSlot: nil,
                            UserPropertySlot: slotProp,
                            ClrSymbolicInterface: nil,
                            ClrSlotOwner: nil,
                            ClrSlot: nil,
                            SourceDeclaringType: declaringType,
                            TargetMethod: nil,
                            TargetProperty: implProp,
                            IsSetter: true,
                            ImportedDeclaringType: nil,
                            ImportedTarget: nil,
                            Handle: handle,
                            Name: "$namePrefix$$reimpl${bridges.Count}"
                        )
                    )
                }
            }
        }
        if !structSymbol.ImplementedClrInterfaces.IsDefaultOrEmpty {
            let plannedClrSlots = List[(Owner TypeSymbol, Slot MethodInfo)]()
            let TryPlanClrSlot = func (owner TypeSymbol, slot MethodInfo) bool {
                for existing in plannedClrSlots {
                    if DeclarationBinder.ExactInterfaceTypeMatches(existing.Owner, owner) &&
                        DeclarationBinder.SameClrSlot(existing.Slot, slot) {
                        return false
                    }
                }
                plannedClrSlots.Add((owner, slot))
                return true
            }
            for (symbolicIface, concreteIface, annotatedIface) in DeclarationBinder
                .EnumerateAnnotatedClrInterfaceClosure(structSymbol) {
                var openIface Type? = nil
                var symbolicArgs = default(ImmutableArray[TypeSymbol])
                if symbolicIface != nil && !MemberLookup.TryGetSymbolicClrGenericInterface(
                    symbolicIface,
                    out openIface,
                    out symbolicArgs
                ) {
                    continue
                }
                let slotOwner Type? = if symbolicIface != nil {
                    MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(symbolicIface)
                } else {
                    concreteIface
                }
                if slotOwner == nil {
                    continue
                }
                let slotOwnerSymbol = annotatedIface
                let sourceOrigin = DeclarationBinder.FindNearestSourceClrInterfaceOrigin(
                    structSymbol.BaseClass,
                    slotOwnerSymbol
                )
                if sourceOrigin == nil && !DeclarationBinder.BaseImplementsClrInterface(structSymbol, slotOwnerSymbol) {
                    continue
                }
                for slot in ClrTypeUtilities.SafeGetMethods(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if slot.IsSpecialName || !TryPlanClrSlot(slotOwnerSymbol, slot) {
                        continue
                    }
                    let openSlot MethodInfo? = if openIface != nil {
                        DeclarationBinder.FindOpenInstanceSlotForMethod(openIface, slot)
                    } else {
                        default(MethodInfo?)
                    }
                    if !DeclarationBinder.TryFindReimplementedClrInterfaceMethod(
                        structSymbol,
                        slotOwnerSymbol,
                        slot,
                        openSlot,
                        symbolicArgs,
                        sourceOrigin,
                        out var sourceImpl,
                        out var sourceDeclaringType,
                        out var importedImpl,
                        out var importedDeclaringType
                    ) {
                        continue
                    }
                    if sourceImpl != nil && sourceDeclaringType != nil {
                        if object.ReferenceEquals(sourceDeclaringType, structSymbol) {
                            if sourceImpl.IsOverride {
                                EnsureDirectImpls().Add(
                                    DirectReimplMethodImpl(
                                        UserInterface: nil,
                                        UserMethodSlot: nil,
                                        UserPropertySlot: nil,
                                        ClrSymbolicInterface: symbolicIface,
                                        ClrSlot: slot,
                                        BodyMethod: sourceImpl,
                                        BodyProperty: nil,
                                        IsSetter: false
                                    )
                                )
                            }
                            continue
                        }
                        let bridges = EnsureBridges()
                        let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                        nextMethodRow++
                        let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(slot.Name, slotOwnerSymbol)
                        bridges.Add(
                            ReimplBridge(
                                UserInterface: nil,
                                UserMethodSlot: nil,
                                UserPropertySlot: nil,
                                ClrSymbolicInterface: symbolicIface,
                                ClrSlotOwner: slotOwnerSymbol,
                                ClrSlot: slot,
                                SourceDeclaringType: sourceDeclaringType,
                                TargetMethod: sourceImpl,
                                TargetProperty: nil,
                                IsSetter: false,
                                ImportedDeclaringType: nil,
                                ImportedTarget: nil,
                                Handle: handle,
                                Name: "$namePrefix$$reimpl${bridges.Count}"
                            )
                        )
                    } else if importedImpl != nil && importedDeclaringType != nil {
                        let bridges = EnsureBridges()
                        let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                        nextMethodRow++
                        let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(slot.Name, slotOwnerSymbol)
                        bridges.Add(
                            ReimplBridge(
                                UserInterface: nil,
                                UserMethodSlot: nil,
                                UserPropertySlot: nil,
                                ClrSymbolicInterface: symbolicIface,
                                ClrSlotOwner: slotOwnerSymbol,
                                ClrSlot: slot,
                                SourceDeclaringType: nil,
                                TargetMethod: nil,
                                TargetProperty: nil,
                                IsSetter: false,
                                ImportedDeclaringType: importedDeclaringType,
                                ImportedTarget: importedImpl,
                                Handle: handle,
                                Name: "$namePrefix$$reimpl${bridges.Count}"
                            )
                        )
                    }
                }
                for slotProp in ClrTypeUtilities.SafeGetProperties(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    let openProp PropertyInfo? = if openIface != nil {
                        DeclarationBinder.FindOpenInstanceSlotForProperty(openIface, slotProp)
                    } else {
                        default(PropertyInfo?)
                    }
                    if !DeclarationBinder.TryFindReimplementedClrInterfaceProperty(
                        structSymbol,
                        slotOwnerSymbol,
                        slotProp,
                        openProp,
                        symbolicArgs,
                        sourceOrigin,
                        out var sourceImpl,
                        out var sourceDeclaringType,
                        out var importedImpl,
                        out var importedDeclaringType
                    ) {
                        continue
                    }
                    if sourceImpl != nil && sourceDeclaringType != nil {
                        if object.ReferenceEquals(sourceDeclaringType, structSymbol) {
                            if sourceImpl.IsOverride {
                                if slotProp.GetMethod is {} getterSlot && TryPlanClrSlot(slotOwnerSymbol, getterSlot) {
                                    EnsureDirectImpls().Add(
                                        DirectReimplMethodImpl(
                                            UserInterface: nil,
                                            UserMethodSlot: nil,
                                            UserPropertySlot: nil,
                                            ClrSymbolicInterface: symbolicIface,
                                            ClrSlot: getterSlot,
                                            BodyMethod: nil,
                                            BodyProperty: sourceImpl,
                                            IsSetter: false
                                        )
                                    )
                                }
                                if slotProp.SetMethod is {} setterSlot && TryPlanClrSlot(slotOwnerSymbol, setterSlot) {
                                    EnsureDirectImpls().Add(
                                        DirectReimplMethodImpl(
                                            UserInterface: nil,
                                            UserMethodSlot: nil,
                                            UserPropertySlot: nil,
                                            ClrSymbolicInterface: symbolicIface,
                                            ClrSlot: setterSlot,
                                            BodyMethod: nil,
                                            BodyProperty: sourceImpl,
                                            IsSetter: true
                                        )
                                    )
                                }
                            }
                            continue
                        }
                        if slotProp.GetMethod is {} getterSlot && TryPlanClrSlot(slotOwnerSymbol, getterSlot) {
                            let bridges = EnsureBridges()
                            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                            nextMethodRow++
                            let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                                getterSlot.Name,
                                slotOwnerSymbol
                            )
                            bridges.Add(
                                ReimplBridge(
                                    UserInterface: nil,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: nil,
                                    ClrSymbolicInterface: symbolicIface,
                                    ClrSlotOwner: slotOwnerSymbol,
                                    ClrSlot: getterSlot,
                                    SourceDeclaringType: sourceDeclaringType,
                                    TargetMethod: nil,
                                    TargetProperty: sourceImpl,
                                    IsSetter: false,
                                    ImportedDeclaringType: nil,
                                    ImportedTarget: nil,
                                    Handle: handle,
                                    Name: "$namePrefix$$reimpl${bridges.Count}"
                                )
                            )
                        }
                        if slotProp.SetMethod is {} setterSlot && TryPlanClrSlot(slotOwnerSymbol, setterSlot) {
                            let bridges = EnsureBridges()
                            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                            nextMethodRow++
                            let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                                setterSlot.Name,
                                slotOwnerSymbol
                            )
                            bridges.Add(
                                ReimplBridge(
                                    UserInterface: nil,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: nil,
                                    ClrSymbolicInterface: symbolicIface,
                                    ClrSlotOwner: slotOwnerSymbol,
                                    ClrSlot: setterSlot,
                                    SourceDeclaringType: sourceDeclaringType,
                                    TargetMethod: nil,
                                    TargetProperty: sourceImpl,
                                    IsSetter: true,
                                    ImportedDeclaringType: nil,
                                    ImportedTarget: nil,
                                    Handle: handle,
                                    Name: "$namePrefix$$reimpl${bridges.Count}"
                                )
                            )
                        }
                    } else if importedImpl != nil && importedDeclaringType != nil {
                        if slotProp.GetMethod is {} getterSlot && importedImpl.GetGetMethod(
                            nonPublic: false
                        ) is {} importedGetter &&
                            TryPlanClrSlot(slotOwnerSymbol, getterSlot) {
                            let bridges = EnsureBridges()
                            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                            nextMethodRow++
                            let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                                getterSlot.Name,
                                slotOwnerSymbol
                            )
                            bridges.Add(
                                ReimplBridge(
                                    UserInterface: nil,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: nil,
                                    ClrSymbolicInterface: symbolicIface,
                                    ClrSlotOwner: slotOwnerSymbol,
                                    ClrSlot: getterSlot,
                                    SourceDeclaringType: nil,
                                    TargetMethod: nil,
                                    TargetProperty: nil,
                                    IsSetter: false,
                                    ImportedDeclaringType: importedDeclaringType,
                                    ImportedTarget: importedGetter,
                                    Handle: handle,
                                    Name: "$namePrefix$$reimpl${bridges.Count}"
                                )
                            )
                        }
                        if slotProp.SetMethod is {} setterSlot && importedImpl.GetSetMethod(
                            nonPublic: false
                        ) is {} importedSetter &&
                            TryPlanClrSlot(slotOwnerSymbol, setterSlot) {
                            let bridges = EnsureBridges()
                            let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                            nextMethodRow++
                            let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                                setterSlot.Name,
                                slotOwnerSymbol
                            )
                            bridges.Add(
                                ReimplBridge(
                                    UserInterface: nil,
                                    UserMethodSlot: nil,
                                    UserPropertySlot: nil,
                                    ClrSymbolicInterface: symbolicIface,
                                    ClrSlotOwner: slotOwnerSymbol,
                                    ClrSlot: setterSlot,
                                    SourceDeclaringType: nil,
                                    TargetMethod: nil,
                                    TargetProperty: nil,
                                    IsSetter: true,
                                    ImportedDeclaringType: importedDeclaringType,
                                    ImportedTarget: importedSetter,
                                    Handle: handle,
                                    Name: "$namePrefix$$reimpl${bridges.Count}"
                                )
                            )
                        }
                    }
                }
                for slotEvent in ClrTypeUtilities.SafeGetEvents(
                    slotOwner,
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if !DeclarationBinder.TryFindReimplementedImportedClrInterfaceEvent(
                        structSymbol,
                        slotOwnerSymbol,
                        slotEvent,
                        sourceOrigin,
                        out var importedImpl,
                        out var importedDeclaringType
                    ) {
                        continue
                    }
                    if slotEvent.AddMethod is {} addSlot && importedImpl.GetAddMethod(
                        nonPublic: false
                    ) is {} importedAdd &&
                        TryPlanClrSlot(slotOwnerSymbol, addSlot) {
                        let bridges = EnsureBridges()
                        let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                        nextMethodRow++
                        let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(addSlot.Name, slotOwnerSymbol)
                        bridges.Add(
                            ReimplBridge(
                                UserInterface: nil,
                                UserMethodSlot: nil,
                                UserPropertySlot: nil,
                                ClrSymbolicInterface: symbolicIface,
                                ClrSlotOwner: slotOwnerSymbol,
                                ClrSlot: addSlot,
                                SourceDeclaringType: nil,
                                TargetMethod: nil,
                                TargetProperty: nil,
                                IsSetter: false,
                                ImportedDeclaringType: importedDeclaringType,
                                ImportedTarget: importedAdd,
                                Handle: handle,
                                Name: "$namePrefix$$reimpl${bridges.Count}"
                            )
                        )
                    }
                    if slotEvent.RemoveMethod is {} removeSlot && importedImpl.GetRemoveMethod(
                        nonPublic: false
                    ) is {} importedRemove &&
                        TryPlanClrSlot(slotOwnerSymbol, removeSlot) {
                        let bridges = EnsureBridges()
                        let handle = MetadataTokens.MethodDefinitionHandle(nextMethodRow)
                        nextMethodRow++
                        let namePrefix = ExplicitInterfaceMetadataNaming.GetMetadataName(
                            removeSlot.Name,
                            slotOwnerSymbol
                        )
                        bridges.Add(
                            ReimplBridge(
                                UserInterface: nil,
                                UserMethodSlot: nil,
                                UserPropertySlot: nil,
                                ClrSymbolicInterface: symbolicIface,
                                ClrSlotOwner: slotOwnerSymbol,
                                ClrSlot: removeSlot,
                                SourceDeclaringType: nil,
                                TargetMethod: nil,
                                TargetProperty: nil,
                                IsSetter: false,
                                ImportedDeclaringType: importedDeclaringType,
                                ImportedTarget: importedRemove,
                                Handle: handle,
                                Name: "$namePrefix$$reimpl${bridges.Count}"
                            )
                        )
                    }
                }
            }
        }
        return nextMethodRow - firstMethodRow
    }

    internal func EmitInterfaceReimplementationBridges(structSymbol StructSymbol) {
        if !this.reimplBridges.TryGetValue(structSymbol, out var bridges) {
            return
        }
        for bridge in bridges {
            if bridge.TargetMethod != nil {
                this.EmitReimplSourceMethodBridge(bridge)
            } else if bridge.TargetProperty != nil {
                this.EmitReimplSourcePropertyBridge(bridge)
            } else if bridge.ImportedTarget != nil {
                this.EmitReimplImportedMethodBridge(bridge)
            }
        }
    }

    internal func EmitInterfaceReimplementationMethodImpls(structSymbol StructSymbol) {
        if !this.cache.StructTypeDefs.TryGetValue(structSymbol, out var implTypeDef) {
            return
        }
        if this.reimplBridges.TryGetValue(structSymbol, out var bridges) {
            for bridge in bridges {
                let declaration = this.ResolveReimplSlotDeclaration(
                    bridge.UserInterface,
                    bridge.UserMethodSlot,
                    bridge.UserPropertySlot,
                    bridge.ClrSymbolicInterface,
                    bridge.ClrSlot,
                    bridge.IsSetter
                )
                if !declaration.IsNil {
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, bridge.Handle, declaration)
                }
            }
        }
        if this.directReimplMethodImpls.TryGetValue(structSymbol, out var directImpls) {
            for entry in directImpls {
                var bodyHandle = default(MethodDefinitionHandle)
                if entry.BodyMethod is {} bodyMethod {
                    let defMethod = bodyMethod.OriginalDefinition ?? bodyMethod
                    if !this.cache.MethodHandles.TryGetValue(defMethod, out bodyHandle) {
                        continue
                    }
                } else if entry.BodyProperty is {} bodyProperty {
                    let defProp = bodyProperty.OriginalDefinition ?? bodyProperty
                    if !this.cache.PropertyAccessorHandles.TryGetValue(defProp, out var accessors) {
                        continue
                    }
                    let accessor = if entry.IsSetter {
                        accessors.Setter
                    } else {
                        accessors.Getter
                    }
                    if accessor == nil {
                        continue
                    }
                    bodyHandle = accessor
                } else {
                    continue
                }
                let declaration = this.ResolveReimplSlotDeclaration(
                    entry.UserInterface,
                    entry.UserMethodSlot,
                    entry.UserPropertySlot,
                    entry.ClrSymbolicInterface,
                    entry.ClrSlot,
                    entry.IsSetter
                )
                if !declaration.IsNil {
                    this.emitCtx.Metadata.AddMethodImplementation(implTypeDef, bodyHandle, declaration)
                }
            }
        }
    }

    private func ResolveReimplSlotDeclaration(
        userInterface InterfaceSymbol?,
        userMethodSlot FunctionSymbol?,
        userPropertySlot PropertySymbol?,
        clrSymbolicInterface TypeSymbol?,
        clrSlot MethodInfo?,
        isSetter bool
    ) EntityHandle {
        if userInterface != nil && userMethodSlot != nil {
            let openSlot = ResolveOpenInterfaceInstanceMethod(userInterface, userMethodSlot)
            return if ReflectionMetadataEmitter.IsUserGenericInterfaceReference(userInterface) {
                this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(userInterface, openSlot)
            } else if this.cache.MethodHandles.TryGetValue(openSlot, out var slotDefHandle) {
                slotDefHandle
            } else {
                default(EntityHandle)
            }
        }
        if userInterface != nil && userPropertySlot != nil {
            let accessorSlot = if isSetter {
                userPropertySlot.SetterSymbol
            } else {
                userPropertySlot.GetterSymbol
            }
            if accessorSlot == nil {
                return default(EntityHandle)
            }
            return if ReflectionMetadataEmitter.IsUserGenericInterfaceReference(userInterface) {
                this.outer.userTokens.ResolveUserInterfaceInstanceMethodToken(userInterface, accessorSlot)
            } else if this.cache.MethodHandles.TryGetValue(accessorSlot, out var slotDefHandle) {
                slotDefHandle
            } else {
                default(EntityHandle)
            }
        }
        if clrSlot != nil {
            return this.outer.memberRefs.GetMethodEntityHandle(clrSlot, clrSymbolicInterface)
        }
        return default(EntityHandle)
    }

    private func EmitReimplSourceMethodBridge(bridge ReimplBridge) {
        let declaringType = Invariant.Required(
            bridge.SourceDeclaringType,
            "a source method bridge has a declaring type"
        )
        let rawMethod = Invariant.Required(bridge.TargetMethod, "a source method bridge has a method")
        let defMethod = rawMethod.OriginalDefinition ?? rawMethod
        let effectiveMethod = DeclarationBinder.SubstituteInstanceMethodForOwner(declaringType, defMethod)
        let callableBuilder = ImmutableArray.CreateBuilder[ParameterSymbol]()
        for p in effectiveMethod.EmittedParameters {
            if object.ReferenceEquals(p, effectiveMethod.ThisParameter) {
                continue
            }
            callableBuilder.Add(p)
        }
        let callableParams = callableBuilder.ToImmutable()
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            var target = this.outer.userTokens.ResolveUserInstanceMethodToken(declaringType, defMethod)
            if !defMethod.TypeParameters.IsDefaultOrEmpty {
                let specSig = BlobBuilder()
                let argsEnc = BlobEncoder(specSig).MethodSpecificationSignature(defMethod.TypeParameters.Length)
                for tp in defMethod.TypeParameters {
                    this.outer.signatures.EncodeTypeSymbol(argsEnc.AddArgument(), tp)
                }
                target = this
                    .emitCtx
                    .MetadataRows
                    .AddMethodSpecification(target, this.emitCtx.Metadata.GetOrAddBlob(specSig))
            }
            let il = InstructionEncoder(BlobBuilder())
            for var i = 0; i <= callableParams.Length; i++ {
                il.LoadArgument(i)
            }
            il.OpCode(
                if defMethod.IsOpen || defMethod.IsOverride {
                    ILOpCode.Callvirt
                } else {
                    ILOpCode.Call
                }
            )
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        // Use bridge.ClrSlot when implementing an imported interface slot so
        // required modifiers such as modreq(InAttribute) match the slot contract.
        let signature = this.outer.userTokens.EncodeOpenMethodSignature(effectiveMethod, bridge.ClrSlot)
        var returnTypeForMetadata = effectiveMethod.Type
        if defMethod.IsAsyncOrSuspending &&
            this.outer.stateMachines.TryGetRuntimeAsyncPlan(defMethod, out var runtimePlan) {
            let asyncReturnType = this.outer.GetAsyncReturnTypeSymbol(runtimePlan)
            returnTypeForMetadata = declaringType.SubstituteMemberType(asyncReturnType) ?? asyncReturnType
        } else if defMethod.IsAsyncOrSuspending && defMethod.StateMachineType != nil {
            for plan in this.outer.stateMachines.AsyncStateMachinePlans {
                if plan.KickoffMethod == defMethod {
                    returnTypeForMetadata = if this.outer.GetAsyncReturnTypeSymbol(plan) is {} asyncReturnType {
                        declaringType.SubstituteMemberType(asyncReturnType) ?? asyncReturnType
                    } else {
                        TypeSymbol.Void
                    }
                    break
                }
            }
        }
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            returnTypeForMetadata,
            effectiveMethod.ReturnRefKind,
            callableParams
        )
        if effectiveMethod.ReturnRefKind == RefKind.RefReadOnly && bridgeRows.ReturnRow != nil {
            this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.ReturnRow)
        }
        for var i = 0; i < bridgeRows.Rows.Length; i++ {
            if bridgeRows.Parameters[i].RefKind == RefKind.In {
                this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
            }
        }
        var methodAttrs = MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot
        if defMethod.IsSpecialName {
            methodAttrs |= MethodAttributes.SpecialName
        }
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                methodAttrs,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException(
                "Interface re-implementation bridge MethodDef row was not emitted in planned order."
            )
        }
        if !defMethod.TypeParameters.IsDefaultOrEmpty {
            if bridge.ClrSlot is {IsGenericMethodDefinition: true} clrSlot && bridge.ClrSlotOwner is {} clrSlotOwner {
                this.EmitClrGenericParamRows(emittedHandle, clrSlotOwner, clrSlot.GetGenericArguments())
            } else {
                let useSlotParams = bridge.UserInterface != nil &&
                    bridge.UserMethodSlot != nil &&
                    !bridge.UserMethodSlot.TypeParameters.IsDefaultOrEmpty &&
                    bridge.UserMethodSlot.TypeParameters.Length == defMethod.TypeParameters.Length
                let sourceTypeParams = if useSlotParams {
                    bridge.UserMethodSlot!!.TypeParameters
                } else {
                    defMethod.TypeParameters
                }
                let ifaceTypeParamMap = if useSlotParams {
                    DeclarationBinder.BuildInterfaceTypeParameterMap(bridge.UserInterface!!)
                } else {
                    default(Dictionary[TypeParameterSymbol, TypeSymbol]?)
                }
                let gpRowStart = this.emitCtx.PendingGenericParameters.Count
                TypeDefEmitter.EmitGenericParamRows(this.emitCtx, emittedHandle, sourceTypeParams)
                let pendingRows = this.emitCtx.PendingGenericParameters
                for var gi = gpRowStart; gi < pendingRows.Count; gi++ {
                    let gpRow = pendingRows[gi]
                    if gpRow.InterfaceConstraintType is {} constraintType {
                        let substitutedConstraint TypeSymbol = if useSlotParams {
                            (
                                if ifaceTypeParamMap != nil {
                                    StructSymbol.SubstituteTypeParameters(constraintType, ifaceTypeParamMap) ??
                                        constraintType
                                } else {
                                    constraintType
                                }
                            )
                        } else {
                            declaringType.SubstituteMemberType(constraintType) ?? constraintType
                        }
                        pendingRows[gi] = gpRow with {
                            InterfaceConstraintType = substitutedConstraint,
                            PreResolvedConstraintHandle = this
                                .outer
                                .memberRefs
                                .GetElementTypeToken(substitutedConstraint)
                        }
                    }
                }
            }
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func EmitReimplSourcePropertyBridge(bridge ReimplBridge) {
        let declaringType = Invariant.Required(
            bridge.SourceDeclaringType,
            "a source property bridge has a declaring type"
        )
        let prop = Invariant.Required(bridge.TargetProperty, "a source property bridge has a property")
        let defProp = prop.OriginalDefinition ?? prop
        let isSetter = bridge.IsSetter
        let parameterCount = prop.Parameters.Length +
            (
                if isSetter {
                    1
                } else {
                    0
                }
            )
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            let target = this
                .outer
                .userTokens
                .ResolveUserPropertyAccessorToken(declaringType, prop, wantSetter: isSetter)
            let il = InstructionEncoder(BlobBuilder())
            for var i = 0; i <= parameterCount; i++ {
                il.LoadArgument(i)
            }
            il.OpCode(
                if defProp.IsVirtual || defProp.IsOverride {
                    ILOpCode.Callvirt
                } else {
                    ILOpCode.Call
                }
            )
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        // Use bridge.ClrSlot when implementing an imported interface slot so
        // required modifiers such as modreq(InAttribute) match the slot contract.
        let signature = this
            .outer
            .userTokens
            .EncodeOpenPropertyAccessorSignature(prop, wantSetter: isSetter, declaringType, bridge.ClrSlot)
        let bridgeParameters = ImmutableArray.CreateBuilder[ParameterSymbol](parameterCount)
        for parameter in prop.Parameters {
            bridgeParameters.Add(parameter)
        }
        if isSetter {
            bridgeParameters.Add(ParameterSymbol("value", prop.Type))
        }
        let returnRefKind = if isSetter {
            RefKind.None
        } else {
            prop.ReturnRefKind
        }
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            if isSetter {
                TypeSymbol.Void
            } else {
                prop.Type
            },
            returnRefKind,
            bridgeParameters.MoveToImmutable()
        )
        if returnRefKind == RefKind.RefReadOnly && bridgeRows.ReturnRow != nil {
            this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.ReturnRow)
        }
        for var i = 0; i < bridgeRows.Rows.Length; i++ {
            if bridgeRows.Parameters[i].RefKind == RefKind.In {
                this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
            }
        }
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.SpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException(
                "Interface re-implementation bridge MethodDef row was not emitted in planned order."
            )
        }
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func EmitReimplImportedMethodBridge(bridge ReimplBridge) {
        let importedOwner = Invariant.Required(
            bridge.ImportedDeclaringType,
            "an imported re-implementation bridge has a declaring type"
        )
        let importedTarget = Invariant.Required(
            bridge.ImportedTarget,
            "an imported re-implementation bridge has a target method"
        )
        let rawParams = importedTarget.GetParameters()
        let genericArgs = if importedTarget.IsGenericMethodDefinition {
            importedTarget.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        var methodTypeArgs = default(ImmutableArray[TypeSymbol?])
        let typeParamSymbols = ImmutableArray.CreateBuilder[TypeParameterSymbol](genericArgs.Length)
        if genericArgs.Length > 0 {
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](genericArgs.Length)
            for var i = 0; i < genericArgs.Length; i++ {
                let tp = TypeParameterSymbol(
                    genericArgs[i].Name,
                    i,
                    TypeParameterConstraint.Any,
                    TypeParameterVariance.None
                ){IsMethodTypeParameter = true}
                argBuilder.Add(tp)
                typeParamSymbols.Add(tp)
            }
            methodTypeArgs = argBuilder.MoveToImmutable()
        }
        let returnRefKind = RefCapabilities.GetReturnRefKind(importedTarget)
        var returnType = MemberLookup.GetClrMethodReturnTypeSymbol(importedOwner, importedTarget, methodTypeArgs)
        if returnType is ByRefTypeSymbol returnByRef {
            returnType = returnByRef.PointeeType
        }
        let isInitOnly = ImportedTypeSymbol.IsInitOnlySetter(importedTarget)
        let paramBuilder = ImmutableArray.CreateBuilder[ParameterSymbol](rawParams.Length)
        for var i = 0; i < rawParams.Length; i++ {
            var pType = MemberLookup.GetClrMethodParameterTypeSymbol(importedOwner, importedTarget, i, methodTypeArgs)
            if pType is ByRefTypeSymbol byRefType {
                pType = byRefType.PointeeType
            }
            paramBuilder.Add(
                ParameterSymbol(
                    rawParams[i].Name ?? "arg$i",
                    pType,
                    refKind: RefCapabilities.GetParameterRefKind(rawParams[i])
                )
            )
        }
        let bridgeParams = paramBuilder.MoveToImmutable()
        var bodyOffset = -1
        if !this.emitCtx.MetadataOnly {
            var target = this.outer.memberRefs.GetMethodEntityHandle(importedTarget, importedOwner)
            if genericArgs.Length > 0 {
                let specSig = BlobBuilder()
                let argsEnc = BlobEncoder(specSig).MethodSpecificationSignature(genericArgs.Length)
                for var i = 0; i < genericArgs.Length; i++ {
                    argsEnc.AddArgument().GenericMethodTypeParameter(i)
                }
                target = this
                    .emitCtx
                    .MetadataRows
                    .AddMethodSpecification(target, this.emitCtx.Metadata.GetOrAddBlob(specSig))
            }
            let il = InstructionEncoder(BlobBuilder())
            for var i = 0; i <= bridgeParams.Length; i++ {
                il.LoadArgument(i)
            }
            il.OpCode(
                if importedTarget.IsVirtual {
                    ILOpCode.Callvirt
                } else {
                    ILOpCode.Call
                }
            )
            il.Token(target)
            il.OpCode(ILOpCode.Ret)
            bodyOffset = this.emitCtx.MethodBodyStream.AddMethodBody(il, maxStack: MaxStackTracker.ComputeMaxStack(il))
        }
        let slotContract = bridge.ClrSlot ?? importedTarget
        let slotContractOwner = bridge.ClrSlotOwner ?? importedOwner
        let slotParams = slotContract.GetParameters()
        let slotGenericArgs = if slotContract.IsGenericMethodDefinition {
            slotContract.GetGenericArguments()
        } else {
            genericArgs
        }
        let signature = BlobBuilder()
        BlobEncoder(signature)
            .MethodSignature(isInstanceMethod: true, genericParameterCount: genericArgs.Length)
            .Parameters(
                bridgeParams.Length,
                (r ReturnTypeEncoder) -> {
                    if isInitOnly {
                        let isExternalInit = this.outer.wellKnown.GetInitSetterModifierTypeRef(slotContract)
                        if !isExternalInit.IsNil {
                            r.CustomModifiers().AddModifier(isExternalInit, isOptional: false)
                        }
                    }
                    this.outer.signatures.EncodeReturnSymbol(r, returnType, returnRefKind)
                },
                (ps ParametersEncoder) -> {
                    for var i = 0; i < bridgeParams.Length; i++ {
                        TypeDefEmitter.EncodeParameterSignature(
                            ps,
                            bridgeParams[i],
                            this.outer.signatures.EncodeTypeSymbol,
                            this.outer.wellKnown,
                            if i < slotParams.Length {
                                slotParams[i]
                            } else {
                                rawParams[i]
                            }
                        )
                    }
                }
            )
        let bridgeRows = ParameterMetadataEmitter.AddSignatureRows(
            this.emitCtx,
            this.outer.memberRefs.GetTypeReference,
            returnType,
            returnRefKind,
            bridgeParams
        )
        if returnRefKind == RefKind.RefReadOnly && bridgeRows.ReturnRow != nil {
            this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.ReturnRow)
        }
        for var i = 0; i < bridgeRows.Rows.Length; i++ {
            if bridgeRows.Parameters[i].RefKind == RefKind.In {
                this.outer.customAttrEncoder.EmitIsReadOnlyAttributeOnParameter(bridgeRows.Rows[i])
            }
        }
        var methodAttrs = MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot
        if importedTarget.IsSpecialName {
            methodAttrs |= MethodAttributes.SpecialName
        }
        let emittedHandle = this
            .emitCtx
            .Metadata
            .AddMethodDefinition(
                methodAttrs,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                this.emitCtx.Metadata.GetOrAddString(bridge.Name),
                this.emitCtx.Metadata.GetOrAddBlob(signature),
                bodyOffset,
                bridgeRows.First
            )
        if emittedHandle != bridge.Handle {
            throw InvalidOperationException(
                "Interface re-implementation bridge MethodDef row was not emitted in planned order."
            )
        }
        this.EmitClrGenericParamRows(emittedHandle, slotContractOwner, slotGenericArgs)
        this
            .outer
            .customAttrEncoder
            .EmitMethodNullability(emittedHandle, bridgeRows.Nullability, bridgeRows.ReturnRow, bridgeRows.Rows)
    }

    private func EmitClrGenericParamRows(
        owner MethodDefinitionHandle,
        slotContractOwner TypeSymbol,
        slotGenericArgs []Type
    ) {
        for var i = 0; i < slotGenericArgs.Length; i++ {
            let ga = slotGenericArgs[i]
            let constraintMask = GenericParameterAttributes.SpecialConstraintMask |
            GenericParameterAttributes.VarianceMask |
            GenericParameterAttributes.AllowByRefLike
            var hasUnmanaged = false
            for attr in ga.GetCustomAttributesData() {
                if attr.AttributeType.FullName == "System.Runtime.CompilerServices.IsUnmanagedAttribute" {
                    hasUnmanaged = true
                    break
                }
            }
            let projectedConstraints = MemberLookup.GetClrGenericParameterConstraintTypeSymbols(slotContractOwner, ga)
            var primaryConstraint TypeSymbol? = nil
            var primaryHandle EntityHandle? = nil
            var extraBuilder ImmutableArray[(ConstraintType TypeSymbol, Handle EntityHandle)].Builder? = nil
            for constraintType in projectedConstraints {
                if hasUnmanaged && EmitMetadataHelpers.IsAuthenticatedBclType(constraintType, "System.ValueType") {
                    continue
                }
                let constraintHandle = this.outer.memberRefs.GetElementTypeToken(constraintType)
                if primaryConstraint == nil {
                    primaryConstraint = constraintType
                    primaryHandle = constraintHandle
                } else {
                    extraBuilder ??= ImmutableArray.CreateBuilder[(ConstraintType TypeSymbol, Handle EntityHandle)]()
                    extraBuilder.Add((constraintType, constraintHandle))
                }
            }
            this
                .emitCtx
                .PendingGenericParameters
                .Add(
                    PendingGenericParameter(
                        Owner: owner,
                        Attributes: ga.GenericParameterAttributes & constraintMask,
                        Name: ga.Name,
                        Index: uint16(i),
                        InterfaceConstraintType: primaryConstraint,
                        HasUnmanagedConstraint: hasUnmanaged,
                        PreResolvedConstraintHandle: primaryHandle,
                        AdditionalConstraints: if extraBuilder == nil {
                            default(ImmutableArray[(ConstraintType TypeSymbol, Handle EntityHandle)])
                        } else {
                            extraBuilder.ToImmutable()
                        }
                    )
                )
        }
    }

    shared {
        private func DeclaresProperty(definition StructSymbol, property PropertySymbol) bool {
            for candidate in definition.Properties {
                if object.ReferenceEquals(candidate, property) ||
                    (
                        property.Declaration != nil && object.ReferenceEquals(
                            candidate.Declaration,
                            property.Declaration
                        )
                    ) {
                    return true
                }
            }
            return false
        }

        private func TryFindImplicitEvent(
            type StructSymbol,
            iface InterfaceSymbol,
            slot EventSymbol,
            sourceOrigin StructSymbol?,
            @NotNullWhen(true) out implementation EventSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            let originDef = sourceOrigin?.Definition ?? sourceOrigin
            for current in type.GetHierarchy() {
                if originDef != nil && object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.Events {
                    if !candidate.HasExplicitInterfaceClause &&
                        candidate.Name == slot.Name &&
                        (object.ReferenceEquals(current, type) || candidate.Accessibility == Accessibility.Public) &&
                        (
                            sourceOrigin == nil || DeclarationBinder.IsOverrideIntroducedBelowOrigin(
                                candidate,
                                type,
                                sourceOrigin
                            )
                        ) &&
                        DeclarationBinder.InterfaceEventTypesEquivalent(iface, slot, candidate, current) {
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

        private func TryFindImplicitEvent(
            type StructSymbol,
            name string,
            slotType TypeSymbol,
            slotOwner TypeSymbol,
            sourceOrigin StructSymbol?,
            reimplementsClr bool,
            @NotNullWhen(true) out implementation EventSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            // Do not bind an implicit/inherited event when the implementing type already
            // declares an explicit implementation for this exact interface slot.
            if !type.Events.IsDefaultOrEmpty {
                let ownerSet = MetadataSymbolEmitter.TryGetOwnerImageSet(slotOwner) ??
                    MetadataSymbolEmitter.TryGetOwnerImageSet(slotType)
                for explicitCandidate in type.Events {
                    if !explicitCandidate.HasExplicitInterfaceClause &&
                        explicitCandidate.ExplicitInterfaceClauseTarget == nil {
                        continue
                    }
                    if explicitCandidate.Name != name {
                        continue
                    }
                    let explicitTarget = explicitCandidate.ExplicitInterfaceSlotContainingType ??
                        explicitCandidate.ExplicitInterfaceClauseTarget
                    if explicitTarget == nil {
                        continue
                    }
                    let ownerMatches = DeclarationBinder.ExactInterfaceTypeMatches(explicitTarget, slotOwner) ||
                        (
                            ownerSet != nil && MethodInfoHelpers.MetadataTypeMatchesSourceType(
                                ownerSet,
                                slotOwner,
                                explicitTarget,
                                context: nil
                            )
                        )
                    if !ownerMatches {
                        continue
                    }
                    let explicitCandidateType = type.SubstituteMemberType(explicitCandidate.Type) ??
                        explicitCandidate.Type
                    let typeMatches = DeclarationBinder.ConformanceSignaturesEquivalent(
                        slotType,
                        explicitCandidateType
                    ) ||
                        (
                            ownerSet != nil && MethodInfoHelpers.MetadataTypeMatchesSourceType(
                                ownerSet,
                                slotType,
                                explicitCandidateType,
                                context: nil
                            )
                        )
                    if typeMatches {
                        implementation = nil
                        declaringType = nil
                        return false
                    }
                }
            }
            let originDef = sourceOrigin?.Definition ?? sourceOrigin
            let importedOrigin Type? = if reimplementsClr &&
                sourceOrigin == nil &&
                TypeMemberModel.GetNearestImportedBase(type) is {} importedBase {
                DeclarationBinder.FindImportedClrInterfaceOriginType(importedBase, slotOwner)
            } else {
                default(Type?)
            }
            for current in type.GetHierarchy() {
                if originDef != nil && object.ReferenceEquals(current.Definition ?? current, originDef) {
                    break
                }
                for candidate in current.Events {
                    let candidateType = current.SubstituteMemberType(candidate.Type) ?? candidate.Type
                    if !candidate.HasExplicitInterfaceClause &&
                        candidate.Name == name &&
                        (object.ReferenceEquals(current, type) || candidate.Accessibility == Accessibility.Public) &&
                        (
                            !reimplementsClr || DeclarationBinder.IsOverrideIntroducedBelowOrigin(
                                candidate,
                                type,
                                sourceOrigin,
                                importedOrigin
                            )
                        ) &&
                        (
                            DeclarationBinder.ConformanceSignaturesEquivalent(slotType, candidateType) ||
                                (
                                    (
                                        MetadataSymbolEmitter.TryGetOwnerImageSet(slotType) ??
                                            MetadataSymbolEmitter.TryGetOwnerImageSet(candidateType)
                                    ) is {} eventOwnerSet &&
                                        MethodInfoHelpers.MetadataTypeMatchesSourceType(
                                            eventOwnerSet,
                                            slotType,
                                            candidateType,
                                            context: nil
                                        )
                                )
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

        private func FindDeclaringType(type StructSymbol, ev EventSymbol) StructSymbol {
            let chain = type.GetHierarchy()
            for var level = 1; level < chain.Count; level++ {
                let current = chain[level]
                for candidate in current.Events {
                    if object.ReferenceEquals(candidate, ev) {
                        return current
                    }
                }
            }
            throw InvalidOperationException("Inherited event declaring type was not found.")
        }

        private func IsExplicitlyImplemented(type StructSymbol, slot EventSymbol) bool {
            for candidate in type.Events {
                if object.ReferenceEquals(candidate.ExplicitInterfaceMember, slot) {
                    return true
                }
            }
            return false
        }

        private func IsImportedSlotExplicitlyImplemented(type StructSymbol, slot EventInfo) bool {
            for candidate in type.Events {
                if candidate.ExplicitInterfaceAddSlot == slot.AddMethod ||
                    candidate.ExplicitInterfaceRemoveSlot == slot.RemoveMethod {
                    return true
                }
            }
            return false
        }

        private func HasStaticMethodsInHierarchy(type StructSymbol?) bool {
            if type == nil {
                return false
            }
            for current in type.GetHierarchy() {
                if !current.StaticMethods.IsDefaultOrEmpty {
                    return true
                }
            }
            return false
        }

        private func HasStaticPropertiesInHierarchy(type StructSymbol?) bool {
            if type == nil {
                return false
            }
            for current in type.GetHierarchy() {
                if !current.StaticProperties.IsDefaultOrEmpty {
                    return true
                }
            }
            return false
        }

        private func HasStaticEventsInHierarchy(type StructSymbol?) bool {
            if type == nil {
                return false
            }
            for current in type.GetHierarchy() {
                if !current.StaticEvents.IsDefaultOrEmpty {
                    return true
                }
            }
            return false
        }

        private func TryFindUserStaticVirtualMethod(
            structSymbol StructSymbol,
            slot FunctionSymbol,
            @NotNullWhen(true) out implementation FunctionSymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            if !structSymbol.StaticMethods.IsDefaultOrEmpty {
                for explicitCandidate in structSymbol.StaticMethods {
                    if object.ReferenceEquals(explicitCandidate.ExplicitInterfaceMember, slot) {
                        implementation = explicitCandidate
                        declaringType = structSymbol
                        return true
                    }
                }
            }
            for current in structSymbol.GetHierarchy() {
                for candidate in current.GetStaticMethods(slot.Name) {
                    if MemberLookup.IsImplicitInterfaceImplementationCandidate(candidate) &&
                        (
                            object.ReferenceEquals(current, structSymbol) ||
                                candidate.Accessibility == Accessibility.Public
                        ) &&
                        DeclarationBinder.StaticVirtualSignaturesMatch(
                            slot,
                            DeclarationBinder.SubstituteStaticMethodForOwner(current, candidate)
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

        private func TryFindUserStaticVirtualProperty(
            structSymbol StructSymbol,
            iface InterfaceSymbol,
            slotProp PropertySymbol,
            @NotNullWhen(true) out implementation PropertySymbol?,
            @NotNullWhen(true) out declaringType StructSymbol?
        ) bool {
            for explicitCandidate in structSymbol.StaticProperties {
                if object.ReferenceEquals(explicitCandidate.ExplicitInterfaceMember, slotProp) &&
                    DeclarationBinder.ConformanceSignaturesEquivalent(
                        Invariant.Required(
                            explicitCandidate.ExplicitInterfaceClauseTarget,
                            "an explicit property implementation has a target",
                            expression: "explicitCandidate.ExplicitInterfaceClauseTarget"
                        ),
                        iface
                    ) {
                    implementation = explicitCandidate
                    declaringType = structSymbol
                    return true
                }
            }
            return DeclarationBinder.TryFindImplicitStaticVirtualPropertyImplementation(
                structSymbol,
                iface,
                slotProp,
                out implementation,
                out declaringType
            )
        }

        /// Issue #1268: maps a (possibly substituted) static-virtual method slot
        /// on a constructed generic interface back to its open declaration on the
        /// interface definition. Returns [`slot`](paramref) unchanged when the
        /// interface is not a constructed instance, or when no open counterpart is
        /// found.
        ///
        /// Issue #2181: maps a (possibly substituted) instance method slot on a
        /// constructed generic interface back to its open declaration on the
        /// interface definition — the counterpart of
        /// (cref:ResolveOpenInterfaceStaticMethod) for the (non-static)
        /// (cref:InterfaceSymbol.Methods) table. Positional match first
        /// (the constructed instance's `Methods` mirror the definition's
        /// order), with a name/arity fallback; returns [`slot`](paramref)
        /// unchanged when the interface is a plain definition (identity map).
        private func ResolveOpenInterfaceInstanceMethod(iface InterfaceSymbol, slot FunctionSymbol) FunctionSymbol {
            let def = iface.Definition ?? iface
            // Function/interface symbols are canonical within one emit pass; CLR
            // metadata Type identity is not involved in this positional map.
            if object.ReferenceEquals(def, iface) {
                return slot
            }
            let constructedMethods = iface.Methods
            let defMethods = def.Methods
            for var i = 0; i < constructedMethods.Length; i++ {
                if object.ReferenceEquals(constructedMethods[i], slot) && i < defMethods.Length {
                    return defMethods[i]
                }
            }
            for m in defMethods {
                if m.Name == slot.Name && m.Parameters.Length == slot.Parameters.Length {
                    return m
                }
            }
            return slot
        }

        internal func ResolveOpenInterfaceStaticMethod(iface InterfaceSymbol, slot FunctionSymbol) FunctionSymbol {
            let def = iface.Definition ?? iface
            // Function/interface symbols are canonical within one emit pass; CLR
            // metadata Type identity is not involved in this positional map.
            if object.ReferenceEquals(def, iface) {
                return slot
            }
            let constructedStatics = iface.StaticMethods
            let defStatics = def.StaticMethods
            for var i = 0; i < constructedStatics.Length; i++ {
                if object.ReferenceEquals(constructedStatics[i], slot) && i < defStatics.Length {
                    return defStatics[i]
                }
            }
            for m in defStatics {
                if m.Name == slot.Name && m.Parameters.Length == slot.Parameters.Length {
                    return m
                }
            }
            return slot
        }
    }
}
