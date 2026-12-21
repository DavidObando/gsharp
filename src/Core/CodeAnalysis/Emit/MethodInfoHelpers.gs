// <copyright file="MethodInfoHelpers.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Reflection

/// PR-E-12: small grouping of static method-info utilities lifted from
/// (cref:ReflectionMetadataEmitter). These helpers form a
/// tight cluster around method-vs-interface comparison and signature
/// matching:
/// - (cref:RequiresVirtualOnValueType) — issue #409, the question "must this struct method keep
/// `virtual` attributes because the CLR will vtable-dispatch through it?"
/// - (cref:MethodImplicitlyImplementsInterface) — supports the answer by walking both G#
/// (cref:StructSymbol.Interfaces) and imported CLR (cref:StructSymbol.ImplementedClrInterfaces) (issue
/// #525).
/// - (cref:MethodSignaturesMatch) — name/return/parameter equality between two G# functions, used when
/// matching candidate implementations to interface members.
/// - (cref:CallableParameters) — strips the explicit receiver from a method's parameter list to get the
/// "as-called" arity.
/// Kept static and pure: no (cref:EmitContext) reference required.
internal shared class MethodInfoHelpers {
    /// Finds inherited source members selected for interfaces introduced by descendants.
    /// @param program The program whose source members are being emitted.
    /// @returns The methods and property accessors requiring interface dispatch slots.
    func GetInheritedInterfaceImplementations(program BoundProgram)(
        Methods HashSet[FunctionSymbol],
        PropertyAccessors HashSet[(Property PropertySymbol, IsGetter bool)]
    ) {
        let methods = HashSet[FunctionSymbol]()
        let propertyAccessors = HashSet[(Property PropertySymbol, IsGetter bool)]()
        for implementer in program.Structs {
            let AddMethod = func (method FunctionSymbol?) {
                if method?.ReceiverType is StructSymbol owner && !object.ReferenceEquals(
                    owner.Definition ?? owner,
                    implementer.Definition ?? implementer
                ) {
                    methods.Add(method)
                }
            }
            let AddProperty = func (property PropertySymbol?, needsGetter bool, needsSetter bool) {
                if property == nil {
                    return
                }
                for owner in implementer.GetHierarchy() {
                    let index = owner.Properties.IndexOf(property)
                    if index < 0 {
                        continue
                    }
                    if object.ReferenceEquals(owner, implementer) {
                        return
                    }
                    // Constructed properties preserve declaration order and their
                    // accessor symbols; promote the emitted definition, not its projection.
                    let definition = (owner.Definition ?? owner).Properties[index]
                    if needsGetter && definition.HasGetter {
                        propertyAccessors.Add((definition, true))
                        if definition.GetterSymbol is {} getter {
                            methods.Add(getter)
                        }
                    }
                    if needsSetter && definition.HasSetter {
                        propertyAccessors.Add((definition, false))
                        if definition.SetterSymbol is {} setter {
                            methods.Add(setter)
                        }
                    }
                    return
                }
            }
            if !implementer.IsClass || implementer.BaseClass == nil {
                continue
            }
            for iface in implementer.Interfaces {
                if DeclarationBinder.SourceBaseImplementsInterface(implementer.BaseClass, iface) {
                    continue
                }
                for slot in iface.Methods {
                    AddMethod(DeclarationBinder.FindInterfaceMethodImplementation(implementer, iface, slot))
                }
                for slot in(iface.Definition ?? iface).Properties {
                    if !slot.IsStatic {
                        AddProperty(
                            DeclarationBinder.FindInterfacePropertyImplementation(implementer, iface, slot),
                            slot.HasGetter,
                            slot.HasSetter
                        )
                    }
                }
            }
            for iface in implementer.ImplementedClrInterfaces {
                if MetadataSymbolEmitter.IsHandleBackedImportedType(iface) {
                    for entry in EnumerateHandleBackedInterfaceClosure(iface) {
                        if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdIfaceDef, out _) ||
                            !mdIfaceDef.Kinds.IsInterface {
                            continue
                        }
                        let ownerSet = mdIfaceDef.Module.Set
                        for mdMethod in mdIfaceDef.Methods {
                            if (mdMethod.Flags & MethodAttributes.Static) != 0 ||
                                (mdMethod.Flags & MethodAttributes.SpecialName) != 0 ||
                                (mdMethod.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                                continue
                            }
                            for candidate in implementer.GetHierarchy() {
                                var found = false
                                for m in candidate.Methods {
                                    if !m.HasExplicitInterfaceClause &&
                                        !m.IsStatic &&
                                        (
                                            object.ReferenceEquals(candidate, implementer) ||
                                                m.Accessibility == Accessibility.Public
                                        ) {
                                        let effective = DeclarationBinder.SubstituteInstanceMethodForOwner(candidate, m)
                                        if SourceMethodMatchesMetadataSlot(
                                            ownerSet,
                                            effective,
                                            mdMethod,
                                            entry,
                                            isStatic: false,
                                            matchName: mdMethod.Name,
                                            context: nil
                                        ) {
                                            AddMethod(m)
                                            found = true
                                            break
                                        }
                                    }
                                }
                                if found {
                                    break
                                }
                            }
                        }
                        for mdProp in mdIfaceDef.Properties {
                            let getterHandle = mdProp.Getter
                            let setterHandle = mdProp.Setter
                            let hasGetter = !getterHandle.IsNil &&
                                (mdIfaceDef.Module.GetMethodSymbol(getterHandle).Flags & MethodAttributes.Static) == 0
                            let hasSetter = !setterHandle.IsNil &&
                                (mdIfaceDef.Module.GetMethodSymbol(setterHandle).Flags & MethodAttributes.Static) == 0
                            if !hasGetter && !hasSetter {
                                continue
                            }
                            for candidate in implementer.GetHierarchy() {
                                var found = false
                                for p in candidate.Properties {
                                    if !p.HasExplicitInterfaceClause &&
                                        !p.IsStatic &&
                                        (
                                            object.ReferenceEquals(candidate, implementer) ||
                                                p.Accessibility == Accessibility.Public
                                        ) &&
                                        SourcePropertyMatchesMetadataSlot(
                                            ownerSet,
                                            p,
                                            mdProp,
                                            entry,
                                            isStatic: false,
                                            matchName: mdProp.Name,
                                            context: nil
                                        ) {
                                        AddProperty(p, hasGetter, hasSetter)
                                        found = true
                                        break
                                    }
                                }
                                if found {
                                    break
                                }
                            }
                        }
                    }
                    continue
                }
                for slot in MemberLookup.EnumerateClrInterfaceSlots(iface, includeDefaultMethods: true) {
                    if DeclarationBinder.BaseImplementsClrInterface(implementer, slot.SlotOwner) {
                        continue
                    }
                    AddMethod(DeclarationBinder.FindClrInterfaceMethodImplementation(implementer, slot))
                }
                for slot in MemberLookup.EnumerateClrInterfacePropertySlots(iface) {
                    if DeclarationBinder.BaseImplementsClrInterface(implementer, slot.SlotOwner) {
                        continue
                    }
                    AddProperty(
                        DeclarationBinder.FindClrInterfacePropertyImplementation(
                            implementer,
                            slot.SlotOwner,
                            slot.Property,
                            slot.Property.GetMethod,
                            slot.Property.SetMethod,
                            slot.SymbolicArgs
                        ),
                        slot.Property.GetMethod != nil,
                        slot.Property.SetMethod != nil
                    )
                }
            }
        }
        return (methods, propertyAccessors)
    }

    func IsCovariantPropertyGetter(
        function FunctionSymbol
    ) bool -> function.AssociatedSymbol is PropertySymbol property &&
        object.ReferenceEquals(property.GetterSymbol, function) && IsCovariantPropertyGetter(property)

    /// Issue #5765: returns true when an override of an imported CLR base
    /// method narrows the return type covariantly and therefore requires
    /// `MethodAttributes.NewSlot` and `[PreserveBaseOverrides]` alongside its
    /// `MethodImpl` row on .NET 11+.
    func IsCovariantMethodOverride(function FunctionSymbol) bool {
        if !function.IsOverride || function.IsAsyncOrSuspending || function.ReturnRefKind != RefKind.None {
            return false
        }
        if function.ExternalOverriddenMethod is not{} externalMethod ||
            function.ExternalOverrideContainingType is not{} externalOwner {
            return false
        }
        if externalMethod.ReturnType.IsByRef {
            return false
        }
        let baseType = MemberLookup.GetClrMethodReturnTypeSymbol(externalOwner, externalMethod)
        return !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(baseType, function.Type) &&
            Conversion.IsImplicitReferenceVariantSlot(function.Type, baseType)
    }

    func IsCovariantPropertyGetter(property PropertySymbol) bool {
        if !property.IsOverride || !property.HasGetter {
            return false
        }
        if property.OverriddenProperty is {} baseProperty {
            return DeclarationBinder.IsCovariantPropertyOverride(
                baseProperty,
                property.Type,
                property.HasGetter,
                property.HasSetter,
                property.ReturnRefKind
            )
        }
        if property.ExternalOverriddenGetter is not{} externalGetter ||
            property.ExternalOverrideContainingType is not{} externalOwner {
            return false
        }
        let baseType = MemberLookup.GetClrMethodReturnTypeSymbol(externalOwner, externalGetter)
        return DeclarationBinder.IsCovariantPropertyOverride(
            baseType,
            baseHasGetter: true,
            baseHasSetter: property.ExternalOverriddenSetter != nil,
            baseReturnRefKind: if externalGetter.ReturnType.IsByRef {
                RefKind.Ref
            } else {
                RefKind.None
            },
            property.Type,
            property.HasGetter,
            property.HasSetter,
            property.ReturnRefKind
        )
    }

    /// Issue #409: determines whether a value-type instance method must keep
    /// virtual method attributes because it participates in CLR vtable dispatch.
    /// @param function The function being inspected.
    /// @param receiverStruct The struct that declares [`function`](paramref),
    /// or `null` when the function has no declaring struct.
    /// @returns True if the method must be emitted as `virtual`.
    func RequiresVirtualOnValueType(function FunctionSymbol, receiverStruct StructSymbol?) bool {
        if function.IsOverride || function.OverriddenMethod != nil {
            return true
        }
        if receiverStruct == nil {
            // No declaring struct means no property accessor to check, and a
            // function that is not a value-type member cannot need this at all.
            return false
        }
        for property in receiverStruct.Properties {
            if (
                object.ReferenceEquals(property.GetterSymbol, function) || object.ReferenceEquals(
                    property.SetterSymbol,
                    function
                )
            ) &&
                (
                    property.HasExplicitInterfaceClause || MemberDefEmitter.PropertyImplicitlyImplementsInterface(
                        receiverStruct,
                        property
                    )
                ) {
                return true
            }
        }
        for ev in receiverStruct.Events {
            if (
                object.ReferenceEquals(ev.AddMethodSymbol, function) || object.ReferenceEquals(
                    ev.RemoveMethodSymbol,
                    function
                ) ||
                    object.ReferenceEquals(ev.RaiseMethodSymbol, function)
            ) &&
                (
                    ev.HasExplicitInterfaceClause || MemberDefEmitter.EventImplicitlyImplementsInterface(
                        receiverStruct,
                        ev
                    )
                ) {
                return true
            }
        }
        // Issue #4157: the property loop above checks a PROPERTY accessor's
        // explicit-interface clause, but an ordinary METHOD's own explicit
        // binding to an interface slot was never checked here — the code fell
        // straight through to the implicit-match fallback below, whose own
        // contract (see its doc comment) only recognizes an IMPLICIT
        // same-name/same-signature match. Two distinct explicit-binding shapes
        // both need the same "must be virtual" answer as the property case:
        //   - `function.HasExplicitInterfaceClause` — a G#-authored explicit
        //     qualifier clause (`func (IFoo) M(...)`, ADR-0149), whether the
        //     clause target is a G# interface (ExplicitInterfaceMember) or an
        //     imported CLR interface (ExplicitInterfaceSlot) — mirrors the
        //     property check immediately above.
        //   - `function.ExplicitInterfaceSlot != null` — set WITHOUT any
        //     explicit-interface clause syntax at all (G# has none for plain
        //     methods) when DeclarationBinder.Structs.cs's covariant-return
        //     interface bridge (issue #985) binds a same-name/same-parameter
        //     method to a DIFFERENT interface slot than its sibling overload
        //     — the exact shape of the non-generic `IEnumerable.GetEnumerator`
        //     bridge alongside a public generic `GetEnumerator()` that this
        //     issue's failing corpus fixtures hit. Both shapes emit a
        //     `MethodImpl` row (see InterfaceImplEmitter) that binds the
        //     method to an interface slot; per ECMA-335 the CLR type loader
        //     requires that method to be `virtual` or the type fails to load
        //     (`TypeLoadException: "...must be virtual to implement a method
        //     on an interface or super type."`) — a defect ilverify does not
        //     catch (see the dotnet/runtime issue this fix cites).
        if function.HasExplicitInterfaceClause || function.ExplicitInterfaceSlot != nil {
            return true
        }
        return MethodImplicitlyImplementsInterface(receiverStruct, function)
    }

    /// Determines whether a method on a class/struct implicitly implements an
    /// interface method (same name, parameters, and return type). Considers
    /// both G# interfaces ((cref:StructSymbol.Interfaces)) and imported
    /// CLR interfaces ((cref:StructSymbol.ImplementedClrInterfaces),
    /// issue #525).
    /// @param structSym The struct that contains [`method`](paramref).
    /// @param method The candidate method.
    /// @returns True if the method matches any interface method (G# or CLR).
    func MethodImplicitlyImplementsInterface(structSym StructSymbol, method FunctionSymbol) bool {
        if !structSym.Interfaces.IsDefaultOrEmpty {
            for iface in structSym.Interfaces {
                if iface.Methods.IsDefaultOrEmpty {
                    continue
                }
                for ifaceMethod in iface.Methods {
                    if MethodSignaturesMatch(ifaceMethod, method) {
                        return true
                    }
                }
            }
        }
        return TryFindImplicitClrInterfaceMethodSlot(structSym, method) != nil ||
            HasImplicitMetadataInterfaceMethodSlot(structSym, method)
    }

    func TryFindImportedMethodSlot(function FunctionSymbol) MethodInfo? {
        var current FunctionSymbol? = function
        while current != nil {
            let method = current
            if method.ExternalOverriddenMethod != nil {
                return method.ExternalOverriddenMethod
            }
            if method.ExplicitInterfaceSlot != nil {
                return method.ExplicitInterfaceSlot
            }
            if method.AssociatedSymbol is PropertySymbol assocProp {
                let ownerStruct = method.ReceiverType as StructSymbol ?? method.StaticOwnerType as StructSymbol
                let (getterSlot, setterSlot) = TryFindImportedPropertySlots(ownerStruct, assocProp)
                if object.ReferenceEquals(assocProp.GetterSymbol, method) && getterSlot != nil {
                    return getterSlot
                }
                if object.ReferenceEquals(assocProp.SetterSymbol, method) && setterSlot != nil {
                    return setterSlot
                }
            }
            if method.ReceiverType is StructSymbol structSym &&
                TryFindImplicitClrInterfaceMethodSlot(structSym, method) is {} ifaceSlot {
                return ifaceSlot
            }
            current = method.OverriddenMethod
        }
        return nil
    }

    func TryFindImportedPropertySlots(structSym StructSymbol?, prop PropertySymbol)(
        Getter MethodInfo?,
        Setter MethodInfo?
    ) {
        var getter MethodInfo? = nil
        var setter MethodInfo? = nil
        var current PropertySymbol? = prop
        while current != nil {
            let property = current
            getter ??= property.ExternalOverriddenGetter ?? property.ExplicitInterfaceGetterSlot
            setter ??= property.ExternalOverriddenSetter ?? property.ExplicitInterfaceSetterSlot
            let owner = FindPropertyDeclaringStruct(structSym, property) ?? structSym
            if owner != nil && !property.IsStatic {
                let ifaceSlots = TryFindImplicitClrInterfacePropertySlots(owner, property)
                getter ??= ifaceSlots.Getter
                setter ??= ifaceSlots.Setter
            }
            if (getter != nil || !prop.HasGetter) && (setter != nil || !prop.HasSetter) {
                return (getter, setter)
            }
            current = property.OverriddenProperty
        }
        return (getter, setter)
    }

    func TryFindImplicitClrInterfacePropertySlots(structSym StructSymbol, prop PropertySymbol)(
        Getter MethodInfo?,
        Setter MethodInfo?
    ) {
        if prop.HasExplicitInterfaceClause || structSym.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return (nil, nil)
        }
        var getter MethodInfo? = nil
        var setter MethodInfo? = nil
        for ifaceSym in structSym.ImplementedClrInterfaces {
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(ifaceSym, out var clrIface) {
                continue
            }
            for inherited in MemberLookup.EnumerateSelfAndInterfaces(clrIface) {
                for clrProp in inherited.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                    let indexParameters = clrProp.GetIndexParameters()
                    if prop.IsIndexer != (indexParameters.Length > 0) ||
                        (clrProp.GetMethod != nil && !prop.HasGetter) ||
                        (clrProp.SetMethod != nil && !prop.HasSetter) ||
                        !MemberLookup.PropertyMatchesClrInterfaceSignature(prop, ifaceSym, clrProp) {
                        continue
                    }
                    getter ??= clrProp.GetMethod
                    setter ??= clrProp.SetMethod
                    if (getter != nil || !prop.HasGetter) && (setter != nil || !prop.HasSetter) {
                        return (getter, setter)
                    }
                }
            }
        }
        return (getter, setter)
    }

    private func FindPropertyDeclaringStruct(structSym StructSymbol?, prop PropertySymbol) StructSymbol? {
        if structSym != nil {
            for candidate in structSym.GetHierarchy() {
                let def = candidate.Definition ?? candidate
                if !def.Properties.IsDefaultOrEmpty && def.Properties.Contains(prop) {
                    return def
                }
            }
        }
        return prop.GetterSymbol?.ReceiverType as StructSymbol ?? prop.SetterSymbol?.ReceiverType as StructSymbol
    }

    private func TryFindImplicitClrInterfaceMethodSlot(structSym StructSymbol, method FunctionSymbol) MethodInfo? {
        if method.HasExplicitInterfaceClause || structSym.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return nil
        }
        for ifaceSym in structSym.ImplementedClrInterfaces {
            // Issue #949: a CLR generic interface closed over a user G# type
            // (e.g. `IEquatable[Shape]`) is type-erased; match against the
            // open definition with the symbolic arguments substituted so the
            // user method (`Equals(Shape)`) is recognised as an implicit
            // implementation and is promoted to a virtual interface slot.
            if MemberLookup.TryGetSymbolicClrGenericInterface(ifaceSym, out var openDefinition, out var symbolicArgs) {
                for slot in MemberLookup.EnumerateClrInterfaceSlots(ifaceSym, includeDefaultMethods: true) {
                    if slot.Method.Name == method.Name && MemberLookup.MethodSatisfiesClrSlot(method, slot) {
                        return slot.Method
                    }
                }
                for inherited in MemberLookup.EnumerateSelfAndInterfaces(openDefinition) {
                    for openMethod in inherited.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                        if openMethod.Name != method.Name || (openMethod.IsSpecialName && !method.IsSpecialName) {
                            continue
                        }
                        if MemberLookup.MethodMatchesSymbolicClrInterfaceSignature(method, openMethod, symbolicArgs) {
                            return openMethod
                        }
                    }
                }
                continue
            }
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(ifaceSym, out var clrIface) {
                continue
            }
            // GetMethods on an interface omits inherited slots (#4214).
            for inherited in MemberLookup.EnumerateSelfAndInterfaces(clrIface) {
                for clrMethod in inherited.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
                    if clrMethod.Name != method.Name || (clrMethod.IsSpecialName && !method.IsSpecialName) {
                        continue
                    }
                    if MemberLookup.MethodMatchesClrSignature(method, clrMethod) {
                        return clrMethod
                    }
                }
            }
        }
        return nil
    }

    /// Returns true when the two G# function signatures match (name, return
    /// type, and ordered parameter types).
    /// @param interfaceMethod The interface method.
    /// @param implementationMethod The candidate implementation method.
    /// @returns True if the signatures are equivalent.
    func MethodSignaturesMatch(interfaceMethod FunctionSymbol, implementationMethod FunctionSymbol) bool {
        let typeParameterMap IReadOnlyDictionary[
            TypeParameterSymbol,
            TypeSymbol
        ]? = DeclarationBinder.TryBuildMethodTypeParameterMap(interfaceMethod, implementationMethod)
        if typeParameterMap == nil ||
            interfaceMethod.Name != implementationMethod.Name ||
            !ReturnTypesMatch(interfaceMethod, implementationMethod, typeParameterMap) {
            return false
        }
        let interfaceParameters = CallableParameters(interfaceMethod)
        let implementationParameters = CallableParameters(implementationMethod)
        if interfaceParameters.Length != implementationParameters.Length {
            return false
        }
        for var i = 0; i < interfaceParameters.Length; i++ {
            if !DeclarationBinder.ConformanceSignaturesEquivalent(
                interfaceParameters[i].Type,
                implementationParameters[i].Type,
                typeParameterMap
            ) {
                return false
            }
        }
        return true
    }

    /// Returns the method's parameter list with the explicit receiver (the
    /// first parameter when (cref:FunctionSymbol.ExplicitReceiverParameter)
    /// is set) removed — i.e. the parameters as seen by the call site.
    /// @param method The method.
    /// @returns The "as-called" parameter list.
    func CallableParameters(method FunctionSymbol) ImmutableArray[
        ParameterSymbol
    ] -> if method.ExplicitReceiverParameter == nil {
        method.Parameters
    } else {
        method.Parameters.RemoveAt(0)
    }

    /// Issue #1071: compares an interface method's declared return type against
    /// the implementing method's <em>effective</em> return type, normalizing for
    /// `async` so an `async func` (effective return `Task` /
    /// `Task[T]`) is recognised as implementing an interface method declared
    /// with the explicit `Task` / `Task[T]` return type. Required so
    /// the implementing async method is promoted to a virtual interface slot at
    /// emit time.
    private func ReturnTypesMatch(
        interfaceMethod FunctionSymbol,
        implementationMethod FunctionSymbol,
        typeParameterMap IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if AsyncIteratorDetection.IsAsyncIteratorReturnType(interfaceMethod.Type) &&
            AsyncIteratorDetection.IsAsyncIteratorReturnType(implementationMethod.Type) {
            return TypesMatch(interfaceMethod.Type, implementationMethod.Type, typeParameterMap)
        }
        if interfaceMethod.IsAsyncVoid || implementationMethod.IsAsyncVoid {
            let interfaceIsEffectivelyVoid = interfaceMethod.IsAsyncVoid ||
                (!interfaceMethod.IsAsyncOrSuspending && object.ReferenceEquals(interfaceMethod.Type, TypeSymbol.Void))
            let implementationIsEffectivelyVoid = implementationMethod.IsAsyncVoid ||
                (
                    !implementationMethod.IsAsyncOrSuspending && object.ReferenceEquals(
                        implementationMethod.Type,
                        TypeSymbol.Void
                    )
                )
            return interfaceIsEffectivelyVoid && implementationIsEffectivelyVoid
        }
        if interfaceMethod.IsAsyncOrSuspending == implementationMethod.IsAsyncOrSuspending {
            return TypesMatch(interfaceMethod.Type, implementationMethod.Type, typeParameterMap)
        }
        if implementationMethod.IsAsyncOrSuspending {
            return AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(interfaceMethod.Type, out var awaited) &&
                TypesMatch(awaited, implementationMethod.Type, typeParameterMap)
        }
        return AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(implementationMethod.Type, out var awaited2) &&
            TypesMatch(interfaceMethod.Type, awaited2, typeParameterMap)
    }

    private func TypesMatch(
        a TypeSymbol?,
        b TypeSymbol?,
        typeParameterMap IReadOnlyDictionary[TypeParameterSymbol, TypeSymbol]
    ) bool {
        if DeclarationBinder.ConformanceSignaturesEquivalent(a, b, typeParameterMap) {
            return true
        }
        if a == nil || b == nil {
            return false
        }
        if (MetadataSymbolEmitter.TryGetOwnerImageSet(a) ?? MetadataSymbolEmitter.TryGetOwnerImageSet(b)) is {} set {
            if MetadataTypeMatchesSourceType(set, a, b, context: nil) {
                return true
            }
        }
        let ca Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(a)
        let cb Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(b)
        return ca != nil && cb != nil && ClrTypeUtilities.AreSame(ca, cb)
    }

    internal func EnumerateHandleBackedInterfaceClosure(iface TypeSymbol) IReadOnlyList[TypeSymbol] {
        if MetadataSymbolEmitter.TryGetOwnerImageSet(iface) is not{} ownerSet {
            return ImmutableArray.Create[TypeSymbol](iface)
        }
        return ClrInterfaceClosure.BuildFromSymbols(ownerSet, ImmutableArray.Create[TypeSymbol](iface)).SymbolEntries
    }

    internal func HasImplicitMetadataInterfaceMethodSlot(structSym StructSymbol, method FunctionSymbol) bool {
        if method.HasExplicitInterfaceClause || structSym.ImplementedClrInterfaces.IsDefaultOrEmpty {
            return false
        }
        for ifaceSym in structSym.ImplementedClrInterfaces {
            if ifaceSym == nil || !MetadataSymbolEmitter.IsHandleBackedImportedType(ifaceSym) {
                continue
            }
            if TryFindMetadataInterfaceMethodSlot(
                ifaceSym,
                method,
                method.Name,
                isStatic: method.IsStatic,
                out _,
                out _
            ) {
                return true
            }
        }
        return false
    }

    internal func TryFindMetadataInterfaceMethodSlot(
        iface TypeSymbol,
        sourceMethod FunctionSymbol,
        matchName string,
        isStatic bool,
        @NotNullWhen(true) out slot MetadataMethodSymbol?,
        @NotNullWhen(true) out slotOwner TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        slot = nil
        slotOwner = nil
        for entry in EnumerateHandleBackedInterfaceClosure(iface) {
            if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdDef, out _) ||
                !mdDef.Kinds.IsInterface {
                continue
            }
            let ownerSet = mdDef.Module.Set
            for candidate in mdDef.Methods {
                let candidateIsStatic = (candidate.Flags & MethodAttributes.Static) != 0
                if candidateIsStatic != isStatic {
                    continue
                }
                if (candidate.Flags & MethodAttributes.SpecialName) != 0 && !sourceMethod.IsSpecialName {
                    continue
                }
                if SourceMethodMatchesMetadataSlot(
                    ownerSet,
                    sourceMethod,
                    candidate,
                    entry,
                    isStatic,
                    matchName,
                    context
                ) {
                    slot = candidate
                    slotOwner = entry
                    return true
                }
            }
        }
        return false
    }

    internal func TryFindMetadataInterfacePropertySlot(
        iface TypeSymbol,
        prop PropertySymbol,
        matchName string,
        isStatic bool,
        @NotNullWhen(true) out slot MetadataPropertySymbol?,
        @NotNullWhen(true) out slotOwner TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        slot = nil
        slotOwner = nil
        for entry in EnumerateHandleBackedInterfaceClosure(iface) {
            if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdDef, out _) ||
                !mdDef.Kinds.IsInterface {
                continue
            }
            let ownerSet = mdDef.Module.Set
            for candidate in mdDef.Properties {
                if SourcePropertyMatchesMetadataSlot(ownerSet, prop, candidate, entry, isStatic, matchName, context) {
                    slot = candidate
                    slotOwner = entry
                    return true
                }
            }
        }
        return false
    }

    internal func TryFindMetadataInterfaceEventSlot(
        iface TypeSymbol,
        ev EventSymbol,
        matchName string,
        isStatic bool,
        @NotNullWhen(true) out slot MetadataEventSymbol?,
        @NotNullWhen(true) out slotOwner TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        slot = nil
        slotOwner = nil
        for entry in EnumerateHandleBackedInterfaceClosure(iface) {
            if !MetadataSymbolEmitter.TryGetHandleBackedDefinition(entry, out var mdDef, out _) ||
                !mdDef.Kinds.IsInterface {
                continue
            }
            let ownerSet = mdDef.Module.Set
            for candidate in mdDef.Events {
                if SourceEventMatchesMetadataSlot(ownerSet, ev, candidate, entry, isStatic, matchName, context) {
                    slot = candidate
                    slotOwner = entry
                    return true
                }
            }
        }
        return false
    }

    internal func SourceMethodMatchesMetadataSlot(
        set ReferenceImageSet,
        sourceMethod FunctionSymbol,
        slot MetadataMethodSymbol,
        slotOwner TypeSymbol,
        isStatic bool,
        matchName string,
        context CompilationImportContext?
    ) bool {
        if slot.Name != matchName || sourceMethod.Name != matchName {
            return false
        }
        if ((slot.Flags & MethodAttributes.Static) != 0) != isStatic {
            return false
        }
        let sourceParams = CallableParameters(sourceMethod)
        if slot.Signature.Parameters.Length != sourceParams.Length {
            return false
        }
        if slot.GenericParameters.Parameters.Length != sourceMethod.TypeParameters.Length {
            return false
        }
        var ownerArgs = ImmutableArray[TypeSymbol].Empty
        if MetadataSymbolEmitter.TryGetHandleBackedDefinition(slotOwner, out _, out var extractedArgs) {
            ownerArgs = extractedArgs
        }
        var methodArgs = ImmutableArray[TypeSymbol].Empty
        if !sourceMethod.TypeParameters.IsDefaultOrEmpty {
            let mb = ImmutableArray.CreateBuilder[TypeSymbol](sourceMethod.TypeParameters.Length)
            for tp in sourceMethod.TypeParameters {
                mb.Add(tp)
            }
            methodArgs = mb.MoveToImmutable()
        }
        let substituted = if !ownerArgs.IsEmpty || !methodArgs.IsEmpty {
            MetadataTypeSubstitution.SubstituteMethodSignature(set, slot, ownerArgs, methodArgs, context)
        } else {
            slot.Signature
        }
        if !MetadataReturnMatchesSourceMethod(set, substituted.ReturnType, sourceMethod, context) {
            return false
        }
        for var i = 0; i < sourceParams.Length; i++ {
            let slotParam = substituted.Parameters[i]
            if ExtractMetadataParameterRefKind(slotParam) != sourceParams[i].RefKind {
                return false
            }
            let effectiveSlotType = PeelMetadataByRef(slotParam.Type)
            if !MetadataTypeMatchesSourceType(set, effectiveSlotType, sourceParams[i].Type, context) {
                return false
            }
        }
        return true
    }

    internal func SourcePropertyMatchesMetadataSlot(
        set ReferenceImageSet,
        prop PropertySymbol,
        mdProp MetadataPropertySymbol,
        slotOwner TypeSymbol,
        isStatic bool,
        matchName string,
        context CompilationImportContext?
    ) bool {
        let getter = if mdProp.Getter.IsNil {
            default(MetadataMethodSymbol?)
        } else {
            mdProp.Owner.Module.GetMethodSymbol(mdProp.Getter)
        }
        let setter = if mdProp.Setter.IsNil {
            default(MetadataMethodSymbol?)
        } else {
            mdProp.Owner.Module.GetMethodSymbol(mdProp.Setter)
        }
        let getterValid = getter != nil && ((getter.Flags & MethodAttributes.Static) != 0) == isStatic
        let setterValid = setter != nil && ((setter.Flags & MethodAttributes.Static) != 0) == isStatic
        let hasMatchingAccessor = (getterValid && prop.HasGetter) || (setterValid && prop.HasSetter)
        if !hasMatchingAccessor {
            return false
        }
        if (getterValid && (getter!!.Flags & MethodAttributes.Abstract) != 0 && !prop.HasGetter) ||
            (setterValid && (setter!!.Flags & MethodAttributes.Abstract) != 0 && !prop.HasSetter) {
            return false
        }
        let indexParams = mdProp.Signature.Parameters
        if prop.IsIndexer != !indexParams.IsEmpty {
            return false
        }
        if !prop.IsIndexer && (mdProp.Name != matchName || prop.Name != matchName) {
            return false
        }
        if prop.IsIndexer && prop.Parameters.Length != indexParams.Length {
            return false
        }
        var typeMap = MetadataTypeMap.Empty
        if MetadataSymbolEmitter.TryGetHandleBackedDefinition(slotOwner, out var mdDef, out var ownerArgs) &&
            !ownerArgs.IsEmpty {
            typeMap = MetadataTypeMap.ForType(mdDef, ownerArgs)
        }
        let propType = if typeMap.IsEmpty {
            mdProp.Signature.ReturnType
        } else {
            MetadataTypeSubstitution.Substitute(set, mdProp.Signature.ReturnType, typeMap, context)
        }
        // In ECMA-335/C#/G#, `ref readonly` places modreq(InAttribute) on the getter's
        // return signature (and optionally on the PropertyDef signature). Consult the
        // getter return when the PropertyDef return has no InAttribute modreq.
        let refKindSource = if getterValid && !HasRequiredInModifier(propType) {
            if typeMap.IsEmpty {
                getter!!.Signature.ReturnType
            } else {
                MetadataTypeSubstitution.Substitute(set, getter!!.Signature.ReturnType, typeMap, context)
            }
        } else {
            propType
        }
        if ExtractMetadataReturnRefKind(refKindSource) != prop.ReturnRefKind {
            return false
        }
        let effectivePropType = PeelMetadataByRef(propType)
        if !MetadataTypeMatchesSourceType(set, effectivePropType, prop.Type, context) {
            return false
        }
        for var i = 0; i < indexParams.Length; i++ {
            let idxParam = indexParams[i]
            let idxType = if typeMap.IsEmpty {
                idxParam.Type
            } else {
                MetadataTypeSubstitution.Substitute(set, idxParam.Type, typeMap, context)
            }
            if ExtractMetadataParameterRefKind(idxParam, idxType) != prop.Parameters[i].RefKind {
                return false
            }
            if !MetadataTypeMatchesSourceType(set, PeelMetadataByRef(idxType), prop.Parameters[i].Type, context) {
                return false
            }
        }
        return true
    }

    internal func SourceEventMatchesMetadataSlot(
        set ReferenceImageSet,
        ev EventSymbol,
        mdEvent MetadataEventSymbol,
        slotOwner TypeSymbol,
        isStatic bool,
        matchName string,
        context CompilationImportContext?,
        overrideSourceHandlerType TypeSymbol? = nil
    ) bool {
        if mdEvent.Name != matchName || ev.Name != matchName {
            return false
        }
        let adder = if mdEvent.Adder.IsNil {
            default(MetadataMethodSymbol?)
        } else {
            mdEvent.Owner.Module.GetMethodSymbol(mdEvent.Adder)
        }
        let remover = if mdEvent.Remover.IsNil {
            default(MetadataMethodSymbol?)
        } else {
            mdEvent.Owner.Module.GetMethodSymbol(mdEvent.Remover)
        }
        let adderOk = adder != nil && ((adder.Flags & MethodAttributes.Static) != 0) == isStatic
        let removerOk = remover != nil && ((remover.Flags & MethodAttributes.Static) != 0) == isStatic
        if !adderOk && !removerOk {
            return false
        }
        var typeMap = MetadataTypeMap.Empty
        if MetadataSymbolEmitter.TryGetHandleBackedDefinition(slotOwner, out var mdDef, out var ownerArgs) &&
            !ownerArgs.IsEmpty {
            typeMap = MetadataTypeMap.ForType(mdDef, ownerArgs)
        }
        let handlerType = if typeMap.IsEmpty {
            mdEvent.HandlerType
        } else {
            MetadataTypeSubstitution.Substitute(set, mdEvent.HandlerType, typeMap, context)
        }
        return MetadataTypeMatchesSourceType(set, handlerType, overrideSourceHandlerType ?? ev.Type, context)
    }

    private func MetadataReturnMatchesSourceMethod(
        set ReferenceImageSet,
        slotReturn TypeSymbol,
        sourceMethod FunctionSymbol,
        context CompilationImportContext?
    ) bool {
        if ExtractMetadataReturnRefKind(slotReturn) != sourceMethod.ReturnRefKind {
            return false
        }
        let effectiveSlotReturn = PeelMetadataByRef(slotReturn)
        if sourceMethod.IsAsyncOrSuspending {
            if AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(effectiveSlotReturn, out var awaited) {
                return MetadataTypeMatchesSourceType(set, awaited, sourceMethod.Type, context)
            }
            if sourceMethod.Type == TypeSymbol.Void && MetadataSymbolEmitter.GetHandleBackedFullName(
                effectiveSlotReturn.UnwrapAnyNullability()
            ) ==
            "System.Threading.Tasks.Task" {
                return true
            }
        }
        return MetadataTypeMatchesSourceType(set, effectiveSlotReturn, sourceMethod.Type, context)
    }

    private func ExtractMetadataParameterRefKind(
        parameter MetadataParameter
    ) RefKind -> ExtractMetadataParameterRefKind(parameter, parameter.Type)

    private func ExtractMetadataParameterRefKind(parameter MetadataParameter, parameterType TypeSymbol) RefKind {
        let stripped = MetadataModifiers.Strip(parameterType)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        if parameter.IsOut {
            return RefKind.Out
        }
        if parameter.IsIn || HasRequiredInModifier(parameterType) {
            return RefKind.In
        }
        return RefKind.Ref
    }

    private func ExtractMetadataReturnRefKind(returnType TypeSymbol) RefKind {
        let stripped = MetadataModifiers.Strip(returnType)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        return if HasRequiredInModifier(returnType) {
            RefKind.RefReadOnly
        } else {
            RefKind.Ref
        }
    }

    private func HasRequiredInModifier(type TypeSymbol) bool {
        const InAttributeFullName = "System.Runtime.InteropServices.InAttribute"
        for modifier in MetadataModifiers.Of(type) {
            if modifier.IsRequired && IsModifierFullName(modifier.Type, InAttributeFullName) {
                return true
            }
        }
        if MetadataModifiers.Strip(type) is ByRefTypeSymbol byRef {
            for modifier in MetadataModifiers.Of(byRef.PointeeType) {
                if modifier.IsRequired && IsModifierFullName(modifier.Type, InAttributeFullName) {
                    return true
                }
            }
        }
        return false
    }

    private func IsModifierFullName(type TypeSymbol, expectedFullName string) bool {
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

    private func PeelMetadataByRef(type TypeSymbol) TypeSymbol {
        let stripped = MetadataModifiers.Strip(type)
        return if stripped is ByRefTypeSymbol byRef {
            MetadataModifiers.Strip(byRef.PointeeType)
        } else {
            stripped
        }
    }

    internal func MetadataTypeMatchesSourceType(
        set ReferenceImageSet,
        left TypeSymbol?,
        right TypeSymbol?,
        context CompilationImportContext?
    ) bool {
        if left == nil || right == nil {
            return left == nil && right == nil
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        // Preserve value-type Nullable<T> distinct from non-nullable T while ignoring reference nullability.
        let leftIsValNullable = TryPeelValueNullable(set, left, out var leftValInner)
        let rightIsValNullable = TryPeelValueNullable(set, right, out var rightValInner)
        if leftIsValNullable || rightIsValNullable {
            return leftIsValNullable &&
                rightIsValNullable &&
                MetadataTypeMatchesSourceType(set, leftValInner, rightValInner, context)
        }
        let a = MetadataModifiers.Strip(left.UnwrapAnyNullability())
        let b = MetadataModifiers.Strip(right.UnwrapAnyNullability())
        if object.ReferenceEquals(a, b) {
            return true
        }
        let specialA = MetadataTypeSubstitution.TryGetSpecialType(set, a)
        let specialB = MetadataTypeSubstitution.TryGetSpecialType(set, b)
        if specialA != SpecialType.None && specialA == specialB {
            return true
        }
        // Check mixed handle-backed vs reflection-backed comparisons BEFORE MetadataAssignability.AreStructurallyEqual
        // so NormalizeSourceLinkedType cannot conflate same-named definitions from different assemblies.
        if a is ConstructedMetadataTypeSymbol cmdLeft &&
            b is ImportedTypeSymbol impRight &&
            impRight.OpenDefinition != nil &&
            !impRight.TypeArguments.IsDefaultOrEmpty {
            if !ReflectionMetadataEmitter.MetadataDefinitionMatchesReflectionDefinition(
                cmdLeft.Definition,
                impRight.OpenDefinition
            ) ||
                impRight.TypeArguments.Length != cmdLeft.TypeArguments.Length {
                return false
            }
            for var i = 0; i < cmdLeft.TypeArguments.Length; i++ {
                if !MetadataTypeMatchesSourceType(set, cmdLeft.TypeArguments[i], impRight.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if b is ConstructedMetadataTypeSymbol cmdRight &&
            a is ImportedTypeSymbol impLeft &&
            impLeft.OpenDefinition != nil &&
            !impLeft.TypeArguments.IsDefaultOrEmpty {
            if !ReflectionMetadataEmitter.MetadataDefinitionMatchesReflectionDefinition(
                cmdRight.Definition,
                impLeft.OpenDefinition
            ) ||
                impLeft.TypeArguments.Length != cmdRight.TypeArguments.Length {
                return false
            }
            for var i = 0; i < cmdRight.TypeArguments.Length; i++ {
                if !MetadataTypeMatchesSourceType(set, impLeft.TypeArguments[i], cmdRight.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if MetadataSymbolEmitter.IsHandleBackedImportedType(a) && MetadataTypeSymbolQueries.TryGetLegacyClrType(
            b,
            out var clrB
        ) {
            return ReflectionMetadataEmitter.MetadataMatchesReflectionType(a, clrB)
        }
        if MetadataSymbolEmitter.IsHandleBackedImportedType(b) && MetadataTypeSymbolQueries.TryGetLegacyClrType(
            a,
            out var clrA
        ) {
            return ReflectionMetadataEmitter.MetadataMatchesReflectionType(b, clrA)
        }
        if MetadataAssignability.AreStructurallyEqual(set, a, b, context) {
            return true
        }
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b) {
            return true
        }
        if a is MetadataArrayTypeSymbol mdArrA && mdArrA.IsVector && (b is SliceTypeSymbol or ArrayTypeSymbol) {
            let elemB = if b is SliceTypeSymbol sl {
                sl.ElementType
            } else {
                (cast[ArrayTypeSymbol](b)).ElementType
            }
            return MetadataTypeMatchesSourceType(set, mdArrA.ElementType, elemB, context)
        }
        if b is MetadataArrayTypeSymbol mdArrB && mdArrB.IsVector && (a is SliceTypeSymbol or ArrayTypeSymbol) {
            let elemA = if a is SliceTypeSymbol sl {
                sl.ElementType
            } else {
                (cast[ArrayTypeSymbol](a)).ElementType
            }
            return MetadataTypeMatchesSourceType(set, elemA, mdArrB.ElementType, context)
        }
        if a is ConstructedMetadataTypeSymbol cmdA && b is ConstructedMetadataTypeSymbol cmdB {
            if !object.ReferenceEquals(cmdA.Definition, cmdB.Definition) ||
                cmdA.TypeArguments.Length != cmdB.TypeArguments.Length {
                return false
            }
            for var i = 0; i < cmdA.TypeArguments.Length; i++ {
                if !MetadataTypeMatchesSourceType(set, cmdA.TypeArguments[i], cmdB.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        return false
    }

    private func TryPeelValueNullable(set ReferenceImageSet, type TypeSymbol, out underlying TypeSymbol?) bool {
        underlying = nil
        let core = MetadataModifiers.Strip(type)
        if core.TryGetStatedNullableUnderlying(out var statedInner) {
            let strippedInner = MetadataModifiers.Strip(statedInner)
            let isVal = strippedInner.IsValueType || MetadataSymbolEmitter.IsHandleBackedValueType(strippedInner)
            if isVal {
                underlying = statedInner
                return true
            }
        }
        if core is ConstructedMetadataTypeSymbol cmd && cmd.TypeArguments.Length == 1 && set.IsWellKnown(
            cmd.Definition.Module,
            cmd.Definition.Handle,
            SpecialType.Nullable
        ) {
            underlying = cmd.TypeArguments[0]
            return true
        }
        return false
    }
}
