// <copyright file="ClrInterfaceClosure.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// The imported CLR interfaces a G# type's metadata lists: every declared CLR
/// interface followed by its transitive base interfaces, as csc emits them
/// (issue #4601). It is the single source for both the type's
/// `InterfaceImpl` rows and the `MethodImpl` rows of the
/// interfaces' static-virtual slots (issue #4614), so the two can never
/// disagree about which interfaces the type implements.
/// @remarks Each interface is keyed on its emitted metadata identity, so it appears
/// once and two distinct interfaces are never conflated. Concrete interfaces
/// use the assembly-qualified comparer the emitter's own TypeRef/TypeSpec
/// token caches use (a same-named interface from another assembly is a
/// different interface). Symbolic generic ones (`IList[Shape]`,
/// `IList[T]`) use the bytes of their TypeSpec signature (a display name
/// would conflate `Shape` with `Outer.Shape`).
internal class ClrInterfaceClosure {
    private let signatures SignatureEncoder?
    private let concreteKeys HashSet[Type] = HashSet[Type](TypeIdentityComparer.Instance)
    private let symbolicKeys HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let entries List[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] = List[
        (Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)
    ]()
    private let symbolEntries List[TypeSymbol] = List[TypeSymbol]()

    private init(signatures SignatureEncoder?) {
        this.signatures = signatures
    }

    /// Gets the interfaces in emission order. Exactly one of each entry's two
    /// positions is set: `Symbolic` for a generic interface closed over
    /// G# types (emitted through its symbolic TypeSpec), `Concrete`
    /// otherwise.
    prop Entries IReadOnlyList[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] -> this.entries

    /// Gets the handle-backed interface symbols in deterministic emission order
    /// when built via (cref:BuildFromSymbols) (ADR-0209 PR 5).
    prop SymbolEntries IReadOnlyList[TypeSymbol] -> this.symbolEntries

    /// Adds a concrete interface unless it is already present.
    /// @param iface The interface.
    /// @param annotationType The symbolic interface carrying nullability annotations, if any.
    /// @returns `true` when it was added.
    func TryAddConcrete(iface Type, annotationType TypeSymbol? = nil) bool {
        if !this.concreteKeys.Add(iface) {
            return false
        }
        this.entries.Add((nil, iface, annotationType))
        return true
    }

    /// Adds a symbolic generic interface unless one with the same TypeSpec
    /// signature is already present.
    /// @param iface The interface.
    /// @returns `true` when it was added.
    func TryAddSymbolic(iface TypeSymbol) bool {
        let signature = BlobBuilder()
        this.signatures!!.EncodeTypeSymbol(BlobEncoder(signature).TypeSpecificationSignature(), iface)
        if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
            return false
        }
        this.entries.Add((iface, nil, iface))
        return true
    }

    /// Adds a handle-backed interface symbol unless an interface with the same
    /// emitted metadata identity is already present (ADR-0209 PR 5).
    func TryAddMetadataInterface(
        set ReferenceImageSet,
        iface TypeSymbol,
        symbolEmitter MetadataSymbolEmitter? = nil,
        context CompilationImportContext? = nil
    ) bool {
        if MetadataTypeKeys.ContainsMissing(iface) {
            return false
        }
        let structural = MetadataAssignability.UnwrapStructural(set, iface)
        if !MetadataAssignability.IsInterfaceType(structural) {
            return false
        }
        if symbolEmitter != nil {
            let signature = BlobBuilder()
            symbolEmitter.EncodeType(BlobEncoder(signature).TypeSpecificationSignature(), structural, applyRemaps: true)
            if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
                return false
            }
        } else {
            let effectiveContext = context ?? CompilationImportContext(set)
            let normalized = NormalizeForEmittedMetadataIdentity(set, iface, effectiveContext)
            for existing in this.symbolEntries {
                let normalizedExisting = NormalizeForEmittedMetadataIdentity(set, existing, effectiveContext)
                if AreEmittedIdentitiesEqual(set, normalizedExisting, normalized, effectiveContext) {
                    return false
                }
            }
        }
        this.symbolEntries.Add(iface)
        return true
    }

    private func AreEmittedIdentitiesEqual(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext
    ) bool {
        if !MetadataAssignability.AreStructurallyEqual(set, left, right, context) {
            return false
        }
        return HaveEqualEmittedModifiers(set, left, right, context)
    }

    private func HaveEqualEmittedModifiers(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext
    ) bool {
        var a = UnwrapNonModifierAnnotations(set, left)
        var b = UnwrapNonModifierAnnotations(set, right)
        let modA = a as MetadataModifiedTypeSymbol
        let modB = b as MetadataModifiedTypeSymbol
        if modA != nil || modB != nil {
            if modA == nil || modB == nil || modA.Modifiers.Length != modB.Modifiers.Length {
                return false
            }
            for var i = 0; i < modA.Modifiers.Length; i++ {
                if modA.Modifiers[i].IsRequired != modB.Modifiers[i].IsRequired ||
                    !AreEmittedIdentitiesEqual(set, modA.Modifiers[i].Type, modB.Modifiers[i].Type, context) {
                    return false
                }
            }
            a = UnwrapNonModifierAnnotations(set, modA.Unmodified)
            b = UnwrapNonModifierAnnotations(set, modB.Unmodified)
        }
        if TryGetValueNullableUnderlyingPreservingModifiers(set, a, out var valA) &&
            TryGetValueNullableUnderlyingPreservingModifiers(set, b, out var valB) {
            return HaveEqualEmittedModifiers(set, valA!!, valB!!, context)
        }
        if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
            if conA.TypeArguments.Length != conB.TypeArguments.Length {
                return false
            }
            for var i = 0; i < conA.TypeArguments.Length; i++ {
                if !HaveEqualEmittedModifiers(set, conA.TypeArguments[i], conB.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if a is MetadataArrayTypeSymbol arrA && b is MetadataArrayTypeSymbol arrB {
            return HaveEqualEmittedModifiers(set, arrA.ElementType, arrB.ElementType, context)
        }
        if a is MetadataArrayTypeSymbol arrL && b is SliceTypeSymbol sliceR {
            return HaveEqualEmittedModifiers(set, arrL.ElementType, sliceR.ElementType, context)
        }
        if a is SliceTypeSymbol sliceL && b is MetadataArrayTypeSymbol arrR {
            return HaveEqualEmittedModifiers(set, sliceL.ElementType, arrR.ElementType, context)
        }
        if a is SliceTypeSymbol sliceA && b is SliceTypeSymbol sliceB {
            return HaveEqualEmittedModifiers(set, sliceA.ElementType, sliceB.ElementType, context)
        }
        if a is RectangularArrayTypeSymbol rectA && b is RectangularArrayTypeSymbol rectB {
            return HaveEqualEmittedModifiers(set, rectA.ElementType, rectB.ElementType, context)
        }
        if a is PointerTypeSymbol ptrA && b is PointerTypeSymbol ptrB {
            return HaveEqualEmittedModifiers(set, ptrA.PointeeType, ptrB.PointeeType, context)
        }
        if a is ByRefTypeSymbol refA && b is ByRefTypeSymbol refB {
            return HaveEqualEmittedModifiers(set, refA.PointeeType, refB.PointeeType, context)
        }
        if a is MetadataFunctionPointerTypeSymbol fpA && b is MetadataFunctionPointerTypeSymbol fpB {
            if fpA.ParameterTypes.Length != fpB.ParameterTypes.Length ||
                !HaveEqualEmittedModifiers(set, fpA.ReturnType, fpB.ReturnType, context) {
                return false
            }
            for var i = 0; i < fpA.ParameterTypes.Length; i++ {
                if !HaveEqualEmittedModifiers(set, fpA.ParameterTypes[i], fpB.ParameterTypes[i], context) {
                    return false
                }
            }
            return true
        }
        if a is FunctionPointerTypeSymbol srcFpA && b is FunctionPointerTypeSymbol srcFpB {
            if srcFpA.ParameterTypes.Length != srcFpB.ParameterTypes.Length ||
                !HaveEqualEmittedModifiers(set, srcFpA.ReturnType, srcFpB.ReturnType, context) {
                return false
            }
            for var i = 0; i < srcFpA.ParameterTypes.Length; i++ {
                if !HaveEqualEmittedModifiers(set, srcFpA.ParameterTypes[i], srcFpB.ParameterTypes[i], context) {
                    return false
                }
            }
            return true
        }
        if a is FunctionPointerTypeSymbol srcFpL && b is MetadataFunctionPointerTypeSymbol metaFpR {
            return HaveEqualSourceAndMetadataFunctionPointerModifiers(set, srcFpL, metaFpR, context)
        }
        if a is MetadataFunctionPointerTypeSymbol metaFpL && b is FunctionPointerTypeSymbol srcFpR {
            return HaveEqualSourceAndMetadataFunctionPointerModifiers(set, srcFpR, metaFpL, context)
        }
        if a is StructSymbol structA && b is StructSymbol structB {
            return HaveEqualModifierArrays(
                set,
                Conversion.GetEffectiveStructTypeArguments(structA),
                Conversion.GetEffectiveStructTypeArguments(structB),
                context
            )
        }
        if a is InterfaceSymbol ifaceA && b is InterfaceSymbol ifaceB {
            return HaveEqualModifierArrays(
                set,
                ifaceA.EnclosingTypeArguments,
                ifaceB.EnclosingTypeArguments,
                context
            ) &&
                HaveEqualModifierArrays(set, ifaceA.TypeArguments, ifaceB.TypeArguments, context)
        }
        if a is EnumSymbol enumA && b is EnumSymbol enumB {
            return HaveEqualModifierArrays(set, enumA.EnclosingTypeArguments, enumB.EnclosingTypeArguments, context)
        }
        if a is DelegateTypeSymbol delA && b is DelegateTypeSymbol delB {
            return HaveEqualModifierArrays(set, delA.TypeArguments, delB.TypeArguments, context)
        }
        return true
    }

    private func HaveEqualModifierArrays(
        set ReferenceImageSet,
        left System.Collections.Immutable.ImmutableArray[TypeSymbol],
        right System.Collections.Immutable.ImmutableArray[TypeSymbol],
        context CompilationImportContext
    ) bool {
        let leftLen = if left.IsDefault {
            0
        } else {
            left.Length
        }
        let rightLen = if right.IsDefault {
            0
        } else {
            right.Length
        }
        if leftLen != rightLen {
            return false
        }
        for var i = 0; i < leftLen; i++ {
            if !HaveEqualEmittedModifiers(set, left[i], right[i], context) {
                return false
            }
        }
        return true
    }

    private func HaveEqualSourceAndMetadataFunctionPointerModifiers(
        set ReferenceImageSet,
        srcFp FunctionPointerTypeSymbol,
        metaFp MetadataFunctionPointerTypeSymbol,
        context CompilationImportContext
    ) bool {
        if srcFp.ParameterTypes.Length != metaFp.ParameterTypes.Length {
            return false
        }
        let metaRetWithoutCallConv = if metaFp.Header.CallingConvention ==
        System.Reflection.Metadata.SignatureCallingConvention.Unmanaged {
            StripCallingConventionReturnModifiers(metaFp.ReturnType)
        } else {
            metaFp.ReturnType
        }
        if !HaveEqualEmittedModifiers(set, srcFp.ReturnType, metaRetWithoutCallConv, context) {
            return false
        }
        for var i = 0; i < srcFp.ParameterTypes.Length; i++ {
            if !HaveEqualEmittedModifiers(set, srcFp.ParameterTypes[i], metaFp.ParameterTypes[i], context) {
                return false
            }
        }
        return true
    }

    private func StripCallingConventionReturnModifiers(returnType TypeSymbol) TypeSymbol {
        if returnType is not MetadataModifiedTypeSymbol modified {
            return returnType
        }
        let kept = System.Collections.Immutable.ImmutableArray.CreateBuilder[MetadataCustomModifier]()
        for mod in modified.Modifiers {
            if mod.IsRequired || !MetadataModifiers.IsCallingConvention(mod.Type) {
                kept.Add(mod)
            }
        }
        if kept.Count == 0 {
            return modified.Unmodified
        }
        if kept.Count == modified.Modifiers.Length {
            return modified
        }
        return MetadataModifiedTypeSymbol(
            modified.Unmodified,
            kept.ToImmutable(),
            modified.OwnerImageSet,
            modified.IsCompilationOwned
        )
    }

    private func TryGetValueNullableUnderlyingPreservingModifiers(
        set ReferenceImageSet,
        type TypeSymbol,
        out underlying TypeSymbol?
    ) bool {
        let unwrapped = UnwrapNonModifierAnnotations(set, type)
        if unwrapped.TryGetStatedNullableUnderlying(out var inner) && MetadataAssignability.IsNonNullableValueType(
            set,
            inner
        ) {
            underlying = inner
            return true
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed &&
            constructed.TypeArguments.Length == 1 &&
            set.IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, SpecialType.Nullable) {
            underlying = constructed.TypeArguments[0]
            return true
        }
        underlying = nil
        return false
    }

    private func UnwrapNonModifierAnnotations(set ReferenceImageSet, type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                !MetadataAssignability.IsNonNullableValueType(set, nullableUnderlying) {
                current = nullableUnderlying
                continue
            }
            return current
        }
    }

    private func NormalizeForEmittedMetadataIdentity(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol {
        var current = UnwrapNonModifierAnnotations(set, type)
        if current is MetadataModifiedTypeSymbol modified {
            let normInner = NormalizeForEmittedMetadataIdentity(set, modified.Unmodified, context)
            let modBuilder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[MetadataCustomModifier](modified.Modifiers.Length)
            for mod in modified.Modifiers {
                modBuilder.Add(
                    MetadataCustomModifier(NormalizeForEmittedMetadataIdentity(set, mod.Type, context), mod.IsRequired)
                )
            }
            return MetadataModifiedTypeSymbol(
                normInner,
                modBuilder.MoveToImmutable(),
                modified.OwnerImageSet,
                modified.IsCompilationOwned
            )
        }
        if TryGetValueNullableUnderlyingPreservingModifiers(set, current, out var valUnderlying) {
            return NullableTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, valUnderlying!!, context))
        }
        // Project all source-level composite shapes (FunctionTypeSymbol, TupleTypeSymbol, MapTypeSymbol,
        // SequenceTypeSymbol, AsyncSequenceTypeSymbol, ChannelTypeSymbol) onto their emitted metadata
        // representation before recursively normalizing type arguments.
        if MetadataTypeSubstitution.TryProjectToMetadataShape(set, current, out var projected, context) &&
            projected != nil &&
            !object.ReferenceEquals(projected, current) {
            return NormalizeForEmittedMetadataIdentity(set, projected, context)
        }
        if current is ArrayTypeSymbol fixedArr {
            return context.GetArray(NormalizeForEmittedMetadataIdentity(set, fixedArr.ElementType, context))
        }
        if current is SliceTypeSymbol slice {
            return context.GetArray(NormalizeForEmittedMetadataIdentity(set, slice.ElementType, context))
        }
        if current is MetadataArrayTypeSymbol mdArr {
            let normElem = NormalizeForEmittedMetadataIdentity(set, mdArr.ElementType, context)
            return if mdArr.IsVector {
                context.GetArray(normElem)
            } else {
                context.GetNonVectorArray(normElem)
            }
        }
        if current is RectangularArrayTypeSymbol rect {
            return RectangularArrayTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, rect.ElementType, context),
                rect.Rank
            )
        }
        if current is PointerTypeSymbol ptr {
            return PointerTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, ptr.PointeeType, context))
        }
        if current is ByRefTypeSymbol byRef {
            return ByRefTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, byRef.PointeeType, context))
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, arg, context))
            }
            return context.GetConstructed(constructed.Definition, builder.MoveToImmutable())
        }
        if current is MetadataFunctionPointerTypeSymbol mdFnPtr {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](mdFnPtr.ParameterTypes.Length)
            for p in mdFnPtr.ParameterTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, p, context))
            }
            let normRet = NormalizeForEmittedMetadataIdentity(set, mdFnPtr.ReturnType, context)
            return MetadataFunctionPointerTypeSymbol(
                mdFnPtr.Header,
                mdFnPtr.RequiredParameterCount,
                normRet,
                builder.MoveToImmutable(),
                mdFnPtr.OwnerImageSet,
                mdFnPtr.IsCompilationOwned
            )
        }
        if current is FunctionPointerTypeSymbol fnPtr {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](fnPtr.ParameterTypes.Length)
            for p in fnPtr.ParameterTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, p, context))
            }
            let normParams = builder.MoveToImmutable()
            let normRet = NormalizeForEmittedMetadataIdentity(set, fnPtr.ReturnType, context)
            return if fnPtr.IsManaged {
                FunctionPointerTypeSymbol.GetManaged(normParams, normRet)
            } else if fnPtr.IsUnmanagedExtended {
                FunctionPointerTypeSymbol.GetUnmanagedExtended(
                    fnPtr.UnmanagedConventions,
                    fnPtr.UnmanagedConventionClrTypes,
                    normParams,
                    normRet
                )
            } else {
                FunctionPointerTypeSymbol.Get(fnPtr.CallingConvention, normParams, normRet)
            }
        }
        if current is FunctionTypeSymbol fn {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](fn.ParameterTypes.Length)
            for p in fn.ParameterTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, p, context))
            }
            let normRet = if fn.ReturnType != nil {
                NormalizeForEmittedMetadataIdentity(set, fn.ReturnType, context)
            } else {
                default(TypeSymbol?)
            }
            return FunctionTypeSymbol.Get(builder.MoveToImmutable(), fn.IsVariadic, normRet)
        }
        if current is TupleTypeSymbol tuple {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
            for elem in tuple.ElementTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, elem, context))
            }
            return TupleTypeSymbol.Get(builder.MoveToImmutable())
        }
        if current is MapTypeSymbol mapType {
            return MapTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, mapType.KeyType, context),
                NormalizeForEmittedMetadataIdentity(set, mapType.ValueType, context)
            )
        }
        if current is SequenceTypeSymbol seq {
            return SequenceTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, seq.ElementType, context))
        }
        if current is AsyncSequenceTypeSymbol aseq {
            return AsyncSequenceTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, aseq.ElementType, context))
        }
        if current is ChannelTypeSymbol ch {
            return ChannelTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, ch.ElementType, context),
                ch.Direction
            )
        }
        if current is StructSymbol structSym &&
            (!structSym.EnclosingTypeArguments.IsDefaultOrEmpty || !structSym.TypeArguments.IsDefaultOrEmpty) {
            return StructSymbol.ConstructNestedGeneric(
                structSym.Definition ?? structSym,
                NormalizeTypeArguments(set, structSym.EnclosingTypeArguments, context),
                NormalizeTypeArguments(set, structSym.TypeArguments, context)
            )!!
        }
        if current is InterfaceSymbol ifaceSym &&
            (!ifaceSym.EnclosingTypeArguments.IsDefaultOrEmpty || !ifaceSym.TypeArguments.IsDefaultOrEmpty) {
            return InterfaceSymbol.ConstructNestedGeneric(
                ifaceSym.Definition ?? ifaceSym,
                NormalizeTypeArguments(set, ifaceSym.EnclosingTypeArguments, context),
                NormalizeTypeArguments(set, ifaceSym.TypeArguments, context)
            )!!
        }
        if current is EnumSymbol enumSym && !enumSym.EnclosingTypeArguments.IsDefaultOrEmpty {
            return EnumSymbol.ConstructNested(
                enumSym.Definition ?? enumSym,
                NormalizeTypeArguments(set, enumSym.EnclosingTypeArguments, context)
            )!!
        }
        if current is DelegateTypeSymbol delegateSym && !delegateSym.TypeArguments.IsDefaultOrEmpty {
            return DelegateTypeSymbol.Construct(
                delegateSym.Definition ?? delegateSym,
                NormalizeTypeArguments(set, delegateSym.TypeArguments, context)
            )!!
        }
        return current
    }

    private func NormalizeTypeArguments(
        set ReferenceImageSet,
        args System.Collections.Immutable.ImmutableArray[TypeSymbol],
        context CompilationImportContext
    ) System
        .Collections
        .Immutable
        .ImmutableArray[TypeSymbol] {
        if args.IsDefaultOrEmpty {
            return args
        }
        let builder = System.Collections.Immutable.ImmutableArray.CreateBuilder[TypeSymbol](args.Length)
        for arg in args {
            builder.Add(NormalizeForEmittedMetadataIdentity(set, arg, context))
        }
        return builder.MoveToImmutable()
    }

    private func AddSingle(iface TypeSymbol) bool {
        if MemberLookup.TryGetSymbolicClrGenericInterface(iface, out _, out _) {
            return this.TryAddSymbolic(iface)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(iface, out var clrIface) {
            return this.TryAddConcrete(clrIface, iface)
        }
        return false
    }

    shared {
        /// Builds the closure of [`type`](paramref)'s declared CLR
        /// interfaces.
        /// @param type The G# type being emitted.
        /// @param signatures The emitter's signature encoder (symbolic keys).
        /// @returns The closure.
        func Build(type StructSymbol, signatures SignatureEncoder) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(signatures)
            if type.ImplementedClrInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let pending = Queue[TypeSymbol]()
            for declared in type.ImplementedClrInterfaces {
                if declared == nil {
                    continue
                }
                if MetadataSymbolEmitter.IsHandleBackedImportedType(declared) {
                    if MetadataSymbolEmitter.TryGetOwnerImageSet(declared) is {} ownerSet {
                        let symbolClosure = BuildFromSymbols(
                            ownerSet,
                            System.Collections.Immutable.ImmutableArray.Create[TypeSymbol](declared)
                        )
                        for entry in symbolClosure.SymbolEntries {
                            let _ = closure.TryAddSymbolic(entry)
                        }
                    } else {
                        let _ = closure.TryAddSymbolic(declared)
                    }
                    continue
                }
                if closure.AddSingle(declared) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = pending.Dequeue()
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if MetadataTypeSymbolQueries.IsImportedInterface(rel) && closure.AddSingle(rel) {
                        pending.Enqueue(rel)
                    }
                }
            }
            return closure
        }

        /// Builds the transitive closure of handle-backed CLR interface symbols in deterministic
        /// breadth-first metadata table order without touching `Type.GetInterfaces()` or
        /// `MakeGenericType` (ADR-0209 PR 5, Q5).
        func BuildFromSymbols(
            set ReferenceImageSet,
            declaredInterfaces System.Collections.Immutable.ImmutableArray[TypeSymbol],
            symbolEmitter MetadataSymbolEmitter? = nil,
            context CompilationImportContext? = nil
        ) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(nil)
            if declaredInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let effectiveContext = context ?? CompilationImportContext(set)
            let pending = Queue[TypeSymbol]()
            for declared in declaredInterfaces {
                if declared != nil && closure.TryAddMetadataInterface(set, declared, symbolEmitter, effectiveContext) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = MetadataAssignability.UnwrapStructural(set, pending.Dequeue())
                if current is MetadataTypeSymbol mdIface {
                    for direct in mdIface.Interfaces {
                        if closure.TryAddMetadataInterface(set, direct, symbolEmitter, effectiveContext) {
                            pending.Enqueue(direct)
                        }
                    }
                } else if current is ConstructedMetadataTypeSymbol constructedIface {
                    let typeMap = MetadataTypeMap.ForType(constructedIface.Definition, constructedIface.TypeArguments)
                    for direct in constructedIface.Definition.Interfaces {
                        let substituted = MetadataTypeSubstitution.Substitute(set, direct, typeMap, effectiveContext)
                        if closure.TryAddMetadataInterface(set, substituted, symbolEmitter, effectiveContext) {
                            pending.Enqueue(substituted)
                        }
                    }
                } else {
                    for transitive in MetadataAssignability.GetAllInterfaces(set, current, effectiveContext) {
                        if closure.TryAddMetadataInterface(set, transitive, symbolEmitter, effectiveContext) {
                            pending.Enqueue(transitive)
                        }
                    }
                }
            }
            return closure
        }
    }
}
