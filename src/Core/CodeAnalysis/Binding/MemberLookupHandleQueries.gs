// <copyright file="MemberLookupHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Runtime.InteropServices

/// Shared handle-backed and model-agnostic type, hierarchy, nullability, and member queries for
/// `MemberLookup`, `ExpressionBinder.Access.*`, `ExpressionBinder.ImportedExtensionMembers`, and
/// `Binder*` (ADR-0209 PR 6e-iv).
internal shared class MemberLookupHandleQueries {
    private const MaxHierarchyDepth int32 = 256
    private const MaxTypeWalkDepth int32 = 64

    // -------------------------------------------------------------------------
    // Core legacy/reflection delegates (0 direct `.ClrType` reads in Binding)
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) carries a legacy reflection (cref:Type).
    internal func HasLegacyClrType(type TypeSymbol?) bool -> MetadataTypeSymbolQueries.HasLegacyClrType(type)

    /// Reads the legacy reflection (cref:Type) backing [`type`](paramref), if any.
    internal func TryGetLegacyClrType(type TypeSymbol?, @NotNullWhen(true) out clrType Type?) bool ->
    MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType)

    /// Zero-allocation check for whether [`type`](paramref) or a linear wrapper chain around it
    /// reaches a handle-backed metadata symbol. Ensures legacy `mlc` types with `ClrType == nil`
    /// (such as `[]LocalStruct` or `[](InterfaceSymbol, FunctionSymbol)`) never fabricate erased
    /// `object[]` reflection types ahead of `MemberLookup.TryProjectErasedClrType`.
    internal func ContainsHandleBackedSymbol(type TypeSymbol?) bool ->
    type != nil && !type.IsBuiltInOnlyOwnership && ContainsHandleBackedSymbolCore(type, depth: 0)

    private func ContainsHandleBackedSymbolCore(type TypeSymbol?, depth int32) bool {
        var current = type
        var steps = depth
        while current != nil && steps < MaxTypeWalkDepth {
            if current is MetadataTypeSymbol ||
                current is ConstructedMetadataTypeSymbol ||
                current is MetadataArrayTypeSymbol ||
                current is MetadataFunctionPointerTypeSymbol ||
                (current is TypeParameterSymbol tp && tp.OwnerImageSet != nil) {
                return true
            }
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                steps++
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                steps++
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                steps++
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
                steps++
                continue
            }
            if current is SliceTypeSymbol slice {
                current = slice.ElementType
                steps++
                continue
            }
            if current is ArrayTypeSymbol arr {
                current = arr.ElementType
                steps++
                continue
            }
            if current is RectangularArrayTypeSymbol rect {
                current = rect.ElementType
                steps++
                continue
            }
            if current is PointerTypeSymbol ptr {
                current = ptr.PointeeType
                steps++
                continue
            }
            if current is ByRefTypeSymbol byRef {
                current = byRef.PointeeType
                steps++
                continue
            }
            if current is TupleTypeSymbol tuple {
                let nextDepth = steps + 1
                for elem in tuple.ElementTypes {
                    if ContainsHandleBackedSymbolCore(elem, nextDepth) {
                        return true
                    }
                }
                return false
            }
            return false
        }
        return false
    }

    /// Resolves a reflection (cref:Type) for [`type`](paramref), bridging handle-backed symbols by MVID.
    /// Supports both exact projection of tuples with imported handle-backed elements (e.g. `(DateTime, DateTime)`)
    /// and erased tuple-preserving projection (`ValueTuple<object, object>[]`) when `allowSymbolicErasure` is true.
    internal func TryGetReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        let hasHandleBacked = MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(type)
        if !hasHandleBacked {
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType)
        }
        if !allowSymbolicErasure {
            return MetadataTypeSymbolQueries.TryGetExactReflectionType(type, references, out clrType)
        }
        if MetadataTypeSymbolQueries.TryGetExactReflectionType(type, references, out clrType) {
            return true
        }
        if TypeSymbol.ContainsTupleType(type) &&
            TryBuildTuplePreservingReflectionType(type, references, allowSymbolicErasure, out clrType) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure)
    }

    private func TryBuildTuplePreservingReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        var visits = 0
        var memo Dictionary[TypeSymbol, Type?]? = nil
        return TryBuildTuplePreservingReflectionTypeCore(
            type,
            references,
            allowSymbolicErasure,
            &visits,
            &memo,
            out clrType
        )
    }

    private func TryBuildTuplePreservingReflectionTypeCore(
        type TypeSymbol?,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if type == nil {
            return false
        }
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if memo != nil && memo.TryGetValue(current, out var cached) {
            clrType = cached
            return cached != nil
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[TypeSymbol, Type?](ReferenceEqualityComparer.Instance)
        }
        let ok = TryBuildTuplePreservingReflectionTypeUncached(
            current,
            references,
            allowSymbolicErasure,
            &visits,
            &memo,
            out clrType
        )
        if memo is {} activeMemo {
            activeMemo[current] = if ok {
                clrType
            } else {
                nil
            }
        }
        return ok
    }

    private func TryBuildTuplePreservingReflectionTypeUncached(
        current TypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) && MetadataTypeSymbolQueries.IsValueType(
            nullableUnderlying
        ) {
            if !TryBuildTuplePreservingReflectionTypeCore(
                nullableUnderlying,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var innerClr
            ) {
                return false
            }
            let mappedInner = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(innerClr, references)
            if references != nil && NullableLifting.TryConstructNullable(references, mappedInner, out clrType) {
                return true
            }
            try {
                clrType = typeof(Nullable[_]).MakeGenericType(mappedInner)
                return true
            } catch (Exception) {
                return false
            }
        }
        if current is TupleTypeSymbol tuple {
            let elemTypes = tuple.ElementTypes
            let erasedElems = [elemTypes.Length]Type
            let liftToNullable = [elemTypes.Length]bool
            for var i = 0; i < elemTypes.Length; i++ {
                let elem = elemTypes[i]
                if elem.TryGetStatedNullableUnderlying(out var elemNullInner) && NullableLifting.IsValueTypeNullable(
                    elem
                ) {
                    if !TryResolveTupleComponentReflectionType(
                        elemNullInner,
                        references,
                        allowSymbolicErasure,
                        &visits,
                        &memo,
                        out var innerClr
                    ) {
                        return false
                    }
                    erasedElems[i] = innerClr
                    liftToNullable[i] = innerClr.IsValueType && !NullableLifting.IsValueTypeNullableClr(innerClr)
                    continue
                }
                if !TryResolveTupleComponentReflectionType(
                    elem,
                    references,
                    allowSymbolicErasure,
                    &visits,
                    &memo,
                    out var elemClr
                ) {
                    return false
                }
                erasedElems[i] = elemClr
            }
            if TryBuildTupleClrTypeInContext(erasedElems, liftToNullable, references, out var builtTuple) {
                clrType = builtTuple
                return true
            }
            return false
        }
        if current is MetadataArrayTypeSymbol metaArr {
            if !TryResolveTupleComponentReflectionType(
                metaArr.ElementType,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var elemClr
            ) {
                return false
            }
            try {
                let arrClr = if metaArr.IsVector {
                    elemClr.MakeArrayType()
                } else {
                    elemClr.MakeArrayType(1)
                }
                clrType = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(arrClr, references)
                return true
            } catch (Exception) {
                return false
            }
        }
        if current is RectangularArrayTypeSymbol rect {
            if !TryResolveTupleComponentReflectionType(
                rect.ElementType,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var elemClr
            ) {
                return false
            }
            try {
                let arrClr = elemClr.MakeArrayType(rect.Rank)
                clrType = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(arrClr, references)
                return true
            } catch (Exception) {
                return false
            }
        }
        if current is SliceTypeSymbol slice {
            if !TryResolveTupleComponentReflectionType(
                slice.ElementType,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(
                    elemClr.MakeArrayType(),
                    references
                )
                return true
            } catch (Exception) {
                return false
            }
        }
        if current is ArrayTypeSymbol arr {
            if !TryResolveTupleComponentReflectionType(
                arr.ElementType,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(
                    elemClr.MakeArrayType(),
                    references
                )
                return true
            } catch (Exception) {
                return false
            }
        }
        if current is ConstructedMetadataTypeSymbol con {
            if !MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                con.Definition,
                references,
                out var openClr
            ) ||
                !openClr.IsGenericTypeDefinition {
                return false
            }
            let args = [con.TypeArguments.Length]Type
            for var i = 0; i < args.Length; i++ {
                if !TryResolveTupleComponentReflectionType(
                    con.TypeArguments[i],
                    references,
                    allowSymbolicErasure,
                    &visits,
                    &memo,
                    out var argClr
                ) {
                    return false
                }
                args[i] = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(argClr, references)
            }
            try {
                clrType = openClr.MakeGenericType(args)
                return true
            } catch (ArgumentException) {
                return false
            }
        }
        return false
    }

    internal func TryBuildTupleClrTypeInContext(
        elements []Type,
        liftToNullable []bool,
        references ReferenceResolver?,
        @NotNullWhen(true) out tupleClr Type?
    ) bool {
        tupleClr = nil
        if references == nil || references.IsHostBacked {
            tupleClr = TupleTypeSymbol.BuildClrType(elements, liftToNullable)
            return tupleClr != nil
        }
        let prepared = [elements.Length]Type
        for var i = 0; i < elements.Length; i++ {
            let mapped = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(elements[i], references)
            if liftToNullable[i] {
                if !NullableLifting.TryConstructNullable(references, mapped, out var lifted) || lifted == nil {
                    return false
                }
                prepared[i] = lifted
            } else {
                prepared[i] = mapped
            }
        }
        return TryBuildValueTupleChainInReferences(prepared, startIndex: 0, references, out tupleClr)
    }

    private func TryBuildValueTupleChainInReferences(
        elements []Type,
        startIndex int32,
        references ReferenceResolver,
        @NotNullWhen(true) out tupleClr Type?
    ) bool {
        tupleClr = nil
        let remaining = elements.Length - startIndex
        if remaining <= 0 {
            return false
        }
        if remaining <= 7 {
            if !references.TryResolveType(
                "System.ValueTuple`" + remaining.ToString(CultureInfo.InvariantCulture),
                requireExternalVisibility: false,
                out var openVt
            ) ||
                openVt == nil {
                return false
            }
            let slice = [remaining]Type
            for var i = 0; i < remaining; i++ {
                slice[i] = elements[startIndex + i]
            }
            try {
                tupleClr = openVt.MakeGenericType(slice)
                return true
            } catch (Exception) {
                return false
            }
        }
        if !TryBuildValueTupleChainInReferences(elements, startIndex + 7, references, out var restClr) ||
            restClr == nil ||
            !references.TryResolveType("System.ValueTuple`8", requireExternalVisibility: false, out var openVt8) ||
            openVt8 == nil {
            return false
        }
        let args = [8]Type
        for var i = 0; i < 7; i++ {
            args[i] = elements[startIndex + i]
        }
        args[7] = restClr
        try {
            tupleClr = openVt8.MakeGenericType(args)
            return true
        } catch (Exception) {
            return false
        }
    }

    private func TryResolveTupleComponentReflectionType(
        component TypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        @NotNullWhen(true) out componentClr Type?
    ) bool {
        if component.TryGetValueNullableUnderlying(out var valueNullInner) {
            if !TryResolveTupleComponentReflectionType(
                valueNullInner,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out var innerClr
            ) {
                componentClr = nil
                return false
            }
            if !innerClr.IsValueType || NullableLifting.IsValueTypeNullableClr(innerClr) {
                componentClr = innerClr
                return true
            }
            let mappedInner = MetadataTypeSymbolQueries.MapToReferencesPreservingArrayShape(innerClr, references)
            if references != nil && NullableLifting.TryConstructNullable(references, mappedInner, out componentClr) {
                return true
            }
            try {
                componentClr = typeof(Nullable[_]).MakeGenericType(mappedInner)
                return true
            } catch (Exception) {
                componentClr = nil
                return false
            }
        }
        if !MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(component) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(component, out componentClr) {
            return true
        }
        if TypeSymbol.ContainsTupleType(component) &&
            TryBuildTuplePreservingReflectionTypeCore(
                component,
                references,
                allowSymbolicErasure,
                &visits,
                &memo,
                out componentClr
            ) {
            return true
        }
        if MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(component) &&
            MetadataTypeSymbolQueries.TryGetReflectionType(
                component,
                references,
                out componentClr,
                allowSymbolicErasure
            ) {
            return true
        }
        if !allowSymbolicErasure {
            componentClr = nil
            return false
        }
        if component is StructSymbol{IsClass: true} userClass &&
            GetReflectionTypeOrNull(
                TypeMemberModel.GetNearestImportedBase(userClass),
                references,
                allowSymbolicErasure: true
            ) is {} baseClr {
            componentClr = baseClr
            return true
        }
        if component is EnumSymbol {
            componentClr = typeof(int32)
            return true
        }
        if TypeSymbol.RequiresSymbolicProjection(component) || component == TypeSymbol.Null {
            componentClr = typeof(object)
            return true
        }
        componentClr = nil
        return false
    }

    /// Tells whether [`type`](paramref) exposes an imported CLR member surface (handle-backed or legacy),
    /// including normalized `TupleTypeSymbol`s whose elements are all concrete imported/built-in types.
    internal func HasImportedClrMemberSurface(type TypeSymbol?) bool -> HasImportedClrMemberSurfaceCore(type, depth: 0)

    private func HasImportedClrMemberSurfaceCore(type TypeSymbol?, depth int32) bool {
        if type == nil || depth >= MaxTypeWalkDepth {
            return false
        }
        if MetadataTypeSymbolQueries.HasLegacyClrType(type) {
            return true
        }
        if ConversionMetadataHelpers.IsHandleBackedType(type) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is TupleTypeSymbol tuple {
            for elem in tuple.ElementTypes {
                if !HasImportedClrMemberSurfaceCore(elem, depth + 1) {
                    return false
                }
            }
            return true
        }
        if bare != nil && bare.TryGetValueNullableUnderlying(out var valueUnderlying) {
            return HasImportedClrMemberSurfaceCore(valueUnderlying, depth + 1)
        }
        return false
    }

    /// Resolves the reflection (cref:Type) of [`type`](paramref) when available via legacy `ClrType`
    /// or MVID-authenticated handle bridging (only for handle-backed metadata symbols).
    internal func GetReflectionTypeOrNull(
        type TypeSymbol?,
        references ReferenceResolver? = nil,
        allowSymbolicErasure bool = false
    ) Type? -> if TryGetReflectionType(type, references, out var resolved, allowSymbolicErasure) {
        resolved
    } else {
        nil
    }

    /// Tells whether two types denote the same underlying CLR runtime type across handle-backed
    /// and legacy representations (used by narrowing checks in (cref:BinderContext)).
    internal func HaveSameRuntimeClrType(left TypeSymbol, right TypeSymbol) bool {
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) {
            return leftClr == rightClr
        }
        if ConversionMetadataHelpers.IsHandleBackedType(left) && ConversionMetadataHelpers.IsHandleBackedType(right) {
            return DeclarationBinderHandleQueries.AreSameImportedType(left, right)
        }
        return false
    }

    /// Returns a deterministic assembly display name for sorting imported types.
    internal func GetAssemblyFullNameOrEmpty(type TypeSymbol) string {
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var def) {
            return def.Module.Identity.ToString()
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return clr.Assembly.FullName ?? string.Empty
        }
        return string.Empty
    }

    // -------------------------------------------------------------------------
    // Well-known & shape predicates (authenticated provenance, never name-only)
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) represents core-library `System.Index`.
    internal func IsWellKnownSystemIndex(type TypeSymbol?) bool -> IsWellKnownCoreLibType(
        type,
        "System.Index",
        typeof(Index)
    )

    /// Tells whether [`type`](paramref) represents core-library `System.Range`.
    internal func IsWellKnownSystemRange(type TypeSymbol?) bool -> IsWellKnownCoreLibType(
        type,
        "System.Range",
        typeof(Range)
    )

    private func IsWellKnownCoreLibType(type TypeSymbol?, fullName string, hostType Type) bool {
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return ClrTypeUtilities.AreSame(clr, hostType)
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return bare is MetadataTypeSymbol md && ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && string.Equals(
            md.FullName,
            fullName,
            StringComparison.Ordinal
        )
    }

    /// Tells whether [`type`](paramref) represents `System.Object`, `System.Delegate`, or `System.MulticastDelegate`.
    internal func AcceptsDelegateValueType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let stripped = type.StripToBareShape()
        if stripped == TypeSymbol.Object {
            return true
        }
        return ConversionMetadataHelpers.IsObjectType(stripped) || ConversionMetadataHelpers.IsSystemDelegateBaseType(
            stripped
        )
    }

    /// Tells whether [`type`](paramref) is an imported delegate type (handle-backed or legacy).
    internal func IsImportedDelegateType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.Kinds.IsDelegate
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return con.Definition.Kinds.IsDelegate
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && ClrTypeUtilities.IsDelegateType(clr)
    }

    /// Tells whether [`type`](paramref) is an imported static (`abstract sealed`) class.
    internal func IsImportedStaticClass(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.IsInterface && md.Kinds.IsAbstract && md.Kinds.IsSealed
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return !con.Definition.IsInterface && con.Definition.Kinds.IsAbstract && con.Definition.Kinds.IsSealed
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsAbstract && clr.IsSealed
    }

    /// Tells whether [`type`](paramref) is an imported value type (excluding reference-nullable wrappers).
    internal func IsImportedValueType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return con.Definition.Kinds.IsValueType
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsValueType
    }

    /// Tells whether [`type`](paramref) is an imported non-generic, non-enum, non-interface,
    /// non-byref-like sealed class or struct eligible as a native protocol payload.
    internal func IsSupportedNativeProtocolImportedPayload(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.GenericParameters.IsEmpty &&
                !md.Kinds.IsEnum &&
                !md.IsInterface &&
                !md.IsByRefLike &&
                (md.Kinds.IsValueType || md.Kinds.IsSealed)
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) &&
            !imported.IsGenericType &&
            !imported.IsEnum &&
            !imported.IsInterface &&
            !imported.IsByRefLike &&
            (imported.IsValueType || imported.IsSealed)
    }

    /// Tells whether [`type`](paramref) is an SZ-array (`T[]`), including handle-backed `MetadataArrayTypeSymbol`.
    internal func IsSzArrayType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is SliceTypeSymbol or ArrayTypeSymbol {
            return true
        }
        if bare is MetadataArrayTypeSymbol arr {
            return arr.IsVector
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsSZArray
    }

    /// Extracts the array shape (`rank`, `isSzArray`, `elementType`) when [`type`](paramref) is an
    /// imported/CLR array (handle-backed or legacy).
    internal func TryGetImportedArrayShape(
        type TypeSymbol?,
        out rank int32,
        out isSzArray bool,
        out elementType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        // Prefer the original symbol's element position across all array shapes so symbolic
        // element nullability (for example `[]string?` or an annotated `NullabilityAnnotatedTypeSymbol`
        // carrying a `string?` element) is never discarded by unwrapping.
        let positions = if type != nil {
            ConversionMetadataHelpers.GetElementPositions(type)
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        let annotatedElement TypeSymbol? = if !positions.IsDefault && positions.Length == 1 {
            positions[0]
        } else {
            nil
        }
        if bare is SliceTypeSymbol slice {
            rank = 1
            isSzArray = true
            elementType = annotatedElement ?? slice.ElementType
            return true
        }
        if bare is ArrayTypeSymbol fixedArr {
            rank = 1
            isSzArray = true
            elementType = annotatedElement ?? fixedArr.ElementType
            return true
        }
        if bare is MetadataArrayTypeSymbol metaArr {
            rank = 1
            isSzArray = metaArr.IsVector
            elementType = annotatedElement ?? metaArr.ElementType
            return true
        }
        if bare is RectangularArrayTypeSymbol rect {
            rank = rect.Rank
            isSzArray = false
            elementType = annotatedElement ?? rect.ElementType
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsArray {
            rank = clr.GetArrayRank()
            isSzArray = clr.IsSZArray
            if annotatedElement != nil {
                elementType = annotatedElement
            } else {
                elementType = if clr.GetElementType() is {} elemClr {
                    TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
                } else {
                    nil
                }
            }
            return true
        }
        rank = 0
        isSzArray = false
        elementType = nil
        return false
    }

    /// Returns the flattened element types of a `TupleTypeSymbol`, handle-backed `ValueTuple`,
    /// or legacy `ValueTuple` symbol for nullability-aware constraint comparison.
    internal func GetValueTupleElementTypes(type TypeSymbol) ImmutableArray[TypeSymbol] {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is TupleTypeSymbol tuple {
            return tuple.ElementTypes
        }
        if bare is ConstructedMetadataTypeSymbol vtCon {
            return if TryFlattenMetadataValueTuple(vtCon, out var flat) {
                flat
            } else {
                ImmutableArray[TypeSymbol].Empty
            }
        }
        return ConversionMetadataHelpers.GetElementPositions(type)
    }

    /// Tells whether [`type`](paramref) is a core-library `System.ValueTuple` generic construction.
    internal func IsCoreLibValueTuple(type TypeSymbol) bool {
        if type is TupleTypeSymbol {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type.StripToBareShape())
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
        }
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName.StartsWith(
                "System.ValueTuple`",
                StringComparison.Ordinal
            )
        }
        if bare is ImportedTypeSymbol imp {
            let clr = imp.OpenDefinition ?? GetLegacyOrNull(imp)
            if clr is {IsGenericType: true} genericClr {
                let def = if genericClr.IsGenericTypeDefinition {
                    genericClr
                } else {
                    genericClr.GetGenericTypeDefinition()
                }
                return def.FullName is {} name && name.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) && legacyClr.IsGenericType {
            let def = if legacyClr.IsGenericTypeDefinition {
                legacyClr
            } else {
                legacyClr.GetGenericTypeDefinition()
            }
            return def.FullName is {} name && name.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a core-library `System.Tuple` generic construction.
    internal func IsCoreLibReferenceTuple(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName.StartsWith("System.Tuple`", StringComparison.Ordinal)
        }
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName.StartsWith(
                "System.Tuple`",
                StringComparison.Ordinal
            )
        }
        if bare is ImportedTypeSymbol imp {
            let openDef = imp.OpenDefinition ??
                (
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) && impClr.IsGenericType {
                        impClr.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            return openDef?.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a rank-1 non-SZ array (`T[*]`).
    internal func IsRankOneNonSzArray(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataArrayTypeSymbol metaArr {
            return !metaArr.IsVector
        }
        if bare is ImportedTypeSymbol imp && MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) &&
            impClr.IsArray &&
            !impClr.IsSZArray &&
            impClr.GetArrayRank() == 1 {
            return true
        }
        return false
    }

    /// Extracts the `TDelegate` argument from a handle-backed `System.Linq.Expressions.Expression<TDelegate>`.
    internal func TryGetMetadataExpressionTreeDelegateType(
        type TypeSymbol,
        @NotNullWhen(true) out delegateType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol con && con.TypeArguments.Length == 1 && string.Equals(
            con.Definition.FullName,
            "System.Linq.Expressions.Expression`1",
            StringComparison.Ordinal
        ) &&
            IsExpressionTreeAssembly(con.Definition.Module) {
            delegateType = con.TypeArguments[0]
            return true
        }
        delegateType = nil
        return false
    }

    private func IsExpressionTreeAssembly(module MetadataModule) bool -> module.IsCoreLibrary ||
        (
            IsTrustedBclPublicKeyToken(module.Identity.PublicKeyToken) &&
                (
                    string.Equals(
                        module.Identity.Name,
                        "System.Linq.Expressions",
                        StringComparison.OrdinalIgnoreCase
                    ) ||
                        string.Equals(module.Identity.Name, "System.Core", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(module.Identity.Name, "netstandard", StringComparison.OrdinalIgnoreCase)
                )
        )

    /// Tells whether [`target`](paramref) is the canonical `System.Action`/`System.Func` delegate type
    /// matching [`sourceFunction`](paramref) (handle-backed or legacy).
    internal func IsNaturalStructuralDelegateTarget(sourceFunction FunctionTypeSymbol, target TypeSymbol) bool {
        if sourceFunction.Arity > 16 {
            return false
        }
        let naturalFullName = if FunctionTypeSymbol.IsVoidReturn(sourceFunction.ReturnType) {
            (
                if sourceFunction.Arity == 0 {
                    "System.Action"
                } else {
                    "System.Action`" + sourceFunction.Arity.ToString(CultureInfo.InvariantCulture)
                }
            )
        } else {
            "System.Func`" + (sourceFunction.Arity + 1).ToString(CultureInfo.InvariantCulture)
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(target, out var targetDef) {
            if !ConversionMetadataHelpers.IsCoreLibrarySymbol(targetDef) || !string.Equals(
                targetDef.FullName,
                naturalFullName,
                StringComparison.Ordinal
            ) {
                return false
            }
            if targetDef.BaseType is MetadataTypeSymbol baseDef && ConversionMetadataHelpers.IsCoreLibrarySymbol(
                baseDef
            ) &&
                string.Equals(baseDef.FullName, "System.MulticastDelegate", StringComparison.Ordinal) {
                return object.ReferenceEquals(targetDef.Module, baseDef.Module) ||
                    (targetDef.Module.IsCoreLibrary && baseDef.Module.IsCoreLibrary)
            }
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
            return false
        }
        let targetDefinition = if targetClr.IsGenericType {
            targetClr.GetGenericTypeDefinition()
        } else {
            targetClr
        }
        let baseType Type? = ClrTypeUtilities.SafeGetBaseType(targetDefinition)
        return string.Equals(targetDefinition.FullName, naturalFullName, StringComparison.Ordinal) &&
            baseType != nil &&
            string.Equals(baseType.FullName, "System.MulticastDelegate", StringComparison.Ordinal) && string.Equals(
            targetDefinition.Assembly.FullName,
            baseType.Assembly.FullName,
            StringComparison.Ordinal
        )
    }

    // -------------------------------------------------------------------------
    // Iterator / Async / Task return shape checks (handle-backed + legacy)
    // -------------------------------------------------------------------------

    internal func IsIteratorReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) &&
                (md.FullName == "System.Collections.IEnumerable" || md.FullName == "System.Collections.IEnumerator")
        }
        if bare is ConstructedMetadataTypeSymbol con {
            let name = con.Definition.FullName
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                (
                    name == "System.Collections.Generic.IEnumerable`1" ||
                        name == "System.Collections.Generic.IEnumerator`1" ||
                        name == "System.Collections.Generic.IAsyncEnumerable`1" ||
                        name == "System.Collections.Generic.IAsyncEnumerator`1"
                )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return false
        }
        if clr.FullName == "System.Collections.IEnumerable" || clr.FullName == "System.Collections.IEnumerator" {
            return true
        }
        if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            let defName = clr.GetGenericTypeDefinition().FullName
            return defName == "System.Collections.Generic.IEnumerable`1" ||
                defName == "System.Collections.Generic.IEnumerator`1" ||
                defName == "System.Collections.Generic.IAsyncEnumerable`1" ||
                defName == "System.Collections.Generic.IAsyncEnumerator`1"
        }
        return false
    }

    internal func IsAsyncIteratorReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol con {
            let name = con.Definition.FullName
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                (
                    name == "System.Collections.Generic.IAsyncEnumerable`1" ||
                        name == "System.Collections.Generic.IAsyncEnumerator`1"
                )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) ||
            !clr.IsGenericType ||
            clr.IsGenericTypeDefinition {
            return false
        }
        let fullName = clr.GetGenericTypeDefinition()?.FullName
        return fullName == "System.Collections.Generic.IAsyncEnumerable`1" ||
            fullName == "System.Collections.Generic.IAsyncEnumerator`1"
    }

    internal func IsAsyncSequenceReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName == "System.Collections.Generic.IAsyncEnumerable`1"
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) ||
            !clr.IsGenericType ||
            clr.IsGenericTypeDefinition {
            return false
        }
        return clr.GetGenericTypeDefinition()?.FullName == "System.Collections.Generic.IAsyncEnumerable`1"
    }

    internal func IsTaskShapedReturnImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return IsTaskAssembly(md.Module) &&
                (md.FullName == "System.Threading.Tasks.Task" || md.FullName == "System.Threading.Tasks.ValueTask")
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return IsTaskAssembly(con.Definition.Module) &&
                (
                    con.Definition.FullName == "System.Threading.Tasks.Task`1" ||
                        con.Definition.FullName == "System.Threading.Tasks.ValueTask`1"
                )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return false
        }
        let fullName = if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            clr.GetGenericTypeDefinition()?.FullName
        } else {
            clr.FullName
        }
        return fullName == "System.Threading.Tasks.Task" ||
            fullName == "System.Threading.Tasks.Task`1" ||
            fullName == "System.Threading.Tasks.ValueTask" ||
            fullName == "System.Threading.Tasks.ValueTask`1"
    }

    private func IsTaskAssembly(module MetadataModule) bool -> module.IsCoreLibrary ||
        (
            IsTrustedBclPublicKeyToken(module.Identity.PublicKeyToken) &&
                (
                    string.Equals(module.Identity.Name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(module.Identity.Name, "System.Runtime", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(module.Identity.Name, "mscorlib", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(module.Identity.Name, "netstandard", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(
                            module.Identity.Name,
                            "System.Threading.Tasks",
                            StringComparison.OrdinalIgnoreCase
                        ) ||
                        string.Equals(
                            module.Identity.Name,
                            "System.Threading.Tasks.Extensions",
                            StringComparison.OrdinalIgnoreCase
                        )
                )
        )

    // -------------------------------------------------------------------------
    // Handle-backed static member & base-hierarchy queries
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) (handle-backed or legacy) exposes a public static member named [`name`](paramref),
    /// matching collision-aware emitted identifiers (e.g. CLR `event` -> `event_`) identically to
    /// (cref:BinderContext.ClrTypeExposesStaticMember).
    internal func ImportedTypeExposesStaticMember(type TypeSymbol?, name string) bool {
        if type == nil {
            return false
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var startDef) {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = startDef
            var depth = 0
            while current != nil && depth < MaxHierarchyDepth && visited.Add(current) {
                let index = current.MemberIndex
                for method in index.GetMethods(name) {
                    if IsPublicStaticNonSpecialMethod(method) {
                        return true
                    }
                }
                for propSym in index.GetProperties(name) {
                    if IsPublicStaticProperty(current.Module, propSym) {
                        return true
                    }
                }
                for field in index.GetFields(name) {
                    if IsPublicStaticField(field) {
                        return true
                    }
                }
                for ev in index.GetEvents(name) {
                    if IsPublicStaticEvent(current.Module, ev) {
                        return true
                    }
                }
                // Collision-aware emitted-name match (e.g. CLR keyword member `event` surfaced as `event_`).
                if HasCollisionAwareStaticMemberMatch(current, name) {
                    return true
                }
                current = if current.BaseType is MetadataTypeSymbol nextDef {
                    nextDef
                } else if current.BaseType is ConstructedMetadataTypeSymbol nextCon {
                    nextCon.Definition
                } else {
                    nil
                }
                depth++
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return BinderContext.ClrTypeExposesStaticMember(clr, name)
        }
        return false
    }

    private func IsPublicStaticNonSpecialMethod(method MetadataMethodSymbol) bool ->
    (method.Flags & MethodAttributes.Static) != 0 &&
        (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
        (method.Flags & MethodAttributes.SpecialName) == 0

    private func IsPublicStaticProperty(module MetadataModule, propSym MetadataPropertySymbol) bool {
        if !propSym.Getter.IsNil {
            let getter = module.GetMethodSymbol(propSym.Getter)
            if (getter.Flags & MethodAttributes.Static) != 0 &&
                (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                return true
            }
        }
        if !propSym.Setter.IsNil {
            let setter = module.GetMethodSymbol(propSym.Setter)
            if (setter.Flags & MethodAttributes.Static) != 0 &&
                (setter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                return true
            }
        }
        return false
    }

    private func IsPublicStaticField(field MetadataFieldSymbol) bool -> (field.Flags & FieldAttributes.Static) != 0 &&
        (field.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public

    private func IsPublicStaticEvent(module MetadataModule, ev MetadataEventSymbol) bool {
        if !ev.Adder.IsNil {
            let adder = module.GetMethodSymbol(ev.Adder)
            if (adder.Flags & MethodAttributes.Static) != 0 &&
                (adder.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                return true
            }
        }
        return false
    }

    private func HasCollisionAwareStaticMemberMatch(owner MetadataTypeSymbol, emittedName string) bool {
        var scopeNames List[string]? = nil
        let GetScopeNames = func () List[string] {
            if scopeNames != nil {
                return scopeNames
            }
            let list = List[string]()
            for p in owner.Properties {
                list.Add(p.Name)
            }
            for f in owner.Fields {
                list.Add(f.Name)
            }
            for e in owner.Events {
                list.Add(e.Name)
            }
            for m in owner.Methods {
                list.Add(m.Name)
            }
            scopeNames = list
            return list
        }
        let MatchesEmitted = func (rawName string) bool {
            return string.Equals(
                SyntaxFacts.GetEmittedIdentifier(rawName, IdentifierNameContext.General, GetScopeNames()),
                emittedName,
                StringComparison.Ordinal
            )
        }
        for method in owner.Methods {
            if IsPublicStaticNonSpecialMethod(method) && MatchesEmitted(method.Name) {
                return true
            }
        }
        for propSym in owner.Properties {
            if IsPublicStaticProperty(owner.Module, propSym) && MatchesEmitted(propSym.Name) {
                return true
            }
        }
        for field in owner.Fields {
            if IsPublicStaticField(field) && MatchesEmitted(field.Name) {
                return true
            }
        }
        for ev in owner.Events {
            if IsPublicStaticEvent(owner.Module, ev) && MatchesEmitted(ev.Name) {
                return true
            }
        }
        return false
    }

    /// Tells whether an imported base type [`importedBase`](paramref) derives from or matches
    /// [`declaringType`](paramref) / [`declaringDefinition`](paramref).
    internal func IsImportedBaseDerivedFromReflectionType(
        importedBase TypeSymbol?,
        declaringType Type,
        declaringDefinition Type
    ) bool {
        if importedBase == nil {
            return false
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(importedBase, out var startDef) {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = startDef
            var depth = 0
            while current != nil && depth < MaxHierarchyDepth && visited.Add(current) {
                if MetadataDefinitionMatchesReflectionType(current, declaringDefinition) ||
                    MetadataDefinitionMatchesReflectionType(current, declaringType) {
                    return true
                }
                current = if current.BaseType is MetadataTypeSymbol nextDef {
                    nextDef
                } else if current.BaseType is ConstructedMetadataTypeSymbol nextCon {
                    nextCon.Definition
                } else {
                    nil
                }
                depth++
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var startClr) {
            var currentClr Type? = startClr
            while currentClr != nil {
                let currentDef = if currentClr.IsGenericType {
                    currentClr.GetGenericTypeDefinition()
                } else {
                    currentClr
                }
                if currentClr.IsSameAs(declaringType) || currentDef.IsSameAs(declaringDefinition) {
                    return true
                }
                try {
                    currentClr = currentClr.BaseType
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    break
                }
            }
        }
        return false
    }

    private func IsTrustedBclPublicKeyToken(token ImmutableArray[uint8]) bool {
        if token.IsDefault || token.Length != 8 {
            return false
        }
        return (
            token[0] == 0x7C &&
                token[1] == 0xEC &&
                token[2] == 0x85 &&
                token[3] == 0xD7 &&
                token[4] == 0xBE &&
                token[5] == 0xA7 &&
                token[6] == 0x79 &&
                token[7] == 0x8E
        ) ||
            (
                token[0] == 0xB0 &&
                    token[1] == 0x3F &&
                    token[2] == 0x5F &&
                    token[3] == 0x7F &&
                    token[4] == 0x11 &&
                    token[5] == 0xD5 &&
                    token[6] == 0x0A &&
                    token[7] == 0x3A
            ) ||
            (
                token[0] == 0xCC &&
                    token[1] == 0x7B &&
                    token[2] == 0x13 &&
                    token[3] == 0xFF &&
                    token[4] == 0xCD &&
                    token[5] == 0x2D &&
                    token[6] == 0xDD &&
                    token[7] == 0x51
            ) ||
            (
                token[0] == 0xB7 &&
                    token[1] == 0x7A &&
                    token[2] == 0x5C &&
                    token[3] == 0x56 &&
                    token[4] == 0x19 &&
                    token[5] == 0x34 &&
                    token[6] == 0xE0 &&
                    token[7] == 0x89
            )
    }

    private func IsTrustedBclModule(module MetadataModule) bool {
        if module.IsCoreLibrary {
            return true
        }
        let name = module.Identity.Name
        return IsTrustedBclPublicKeyToken(module.Identity.PublicKeyToken) &&
            (
                name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || string.Equals(
                    name,
                    "mscorlib",
                    StringComparison.OrdinalIgnoreCase
                ) ||
                    string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase)
            )
    }

    private func IsTrustedBclReflectionAssembly(assembly Assembly) bool {
        if IsCoreLibraryReflectionAssembly(assembly) {
            return true
        }
        let asmName = assembly.GetName()
        let rawToken = asmName.GetPublicKeyToken()
        if rawToken == nil || rawToken.Length != 8 {
            return false
        }
        let token = ImmutableArray.Create(rawToken)
        let name = asmName.Name ?? string.Empty
        return IsTrustedBclPublicKeyToken(token) &&
            (
                name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || string.Equals(
                    name,
                    "mscorlib",
                    StringComparison.OrdinalIgnoreCase
                ) ||
                    string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase)
            )
    }

    /// Compares a handle-backed (cref:MetadataTypeSymbol) definition against a reflection (cref:Type)
    /// using module MVID + handle/full name (or PKT-authenticated BCL equivalence), never unverified name-only.
    internal func MetadataDefinitionMatchesReflectionType(definition MetadataTypeSymbol, reflectionType Type?) bool {
        if reflectionType == nil {
            return false
        }
        let targetDef = if reflectionType.IsGenericType && !reflectionType.IsGenericTypeDefinition {
            reflectionType.GetGenericTypeDefinition()
        } else {
            reflectionType
        }
        if !string.Equals(definition.FullName, targetDef.FullName, StringComparison.Ordinal) {
            return false
        }
        let defMvid = TryGetMetadataModuleMvid(definition.Module)
        let refMvid = TryGetReflectionAssemblyMvid(targetDef.Assembly)
        if defMvid != Guid.Empty && refMvid != Guid.Empty {
            if defMvid == refMvid {
                return true
            }
            return IsTrustedBclModule(definition.Module) && IsTrustedBclReflectionAssembly(targetDef.Assembly)
        }
        if IsTrustedBclModule(definition.Module) && IsTrustedBclReflectionAssembly(targetDef.Assembly) {
            return true
        }
        let refAsmName = targetDef.Assembly.GetName()
        let refToken = refAsmName.GetPublicKeyToken()
        let sameToken = if refToken == nil || refToken.Length == 0 {
            definition.Module.Identity.PublicKeyToken.IsDefaultOrEmpty
        } else {
            !definition.Module.Identity.PublicKeyToken.IsDefault &&
                definition.Module.Identity.PublicKeyToken.AsSpan().SequenceEqual(refToken.AsSpan())
        }
        return sameToken && string.Equals(
            definition.Module.Identity.Name,
            refAsmName.Name,
            StringComparison.OrdinalIgnoreCase
        )
    }

    /// Matches two constructed generic types across handle-backed (`ConstructedMetadataTypeSymbol`)
    /// and legacy reflection (`ImportedTypeSymbol` / semantic aggregate) representations without
    /// requiring reflection bridging through a `ReferenceResolver`.
    internal func TryMatchCrossRepresentationConstructedGenerics(
        left TypeSymbol,
        right TypeSymbol,
        out leftArgs ImmutableArray[TypeSymbol],
        out rightArgs ImmutableArray[TypeSymbol]
    ) bool {
        leftArgs = ImmutableArray[TypeSymbol].Empty
        rightArgs = ImmutableArray[TypeSymbol].Empty
        let leftBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
        let rightBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
        if leftBare is ConstructedMetadataTypeSymbol leftMeta && rightBare is ConstructedMetadataTypeSymbol rightMeta {
            if MetadataTypeSymbolQueries.AreSameDefinition(leftMeta.Definition, rightMeta.Definition) {
                leftArgs = leftMeta.TypeArguments
                rightArgs = rightMeta.TypeArguments
                return true
            }
            return false
        }
        if leftBare is ConstructedMetadataTypeSymbol leftMetaCon &&
            TryGetLegacyOpenGenericDefinition(rightBare, out var rightLegacyOpen) &&
            MetadataDefinitionMatchesReflectionType(leftMetaCon.Definition, rightLegacyOpen) {
            let extractedRight = ConversionMetadataHelpers.GetElementPositions(right)
            if extractedRight.Length == leftMetaCon.TypeArguments.Length {
                leftArgs = leftMetaCon.TypeArguments
                rightArgs = extractedRight
                return true
            }
        }
        if rightBare is ConstructedMetadataTypeSymbol rightMetaCon &&
            TryGetLegacyOpenGenericDefinition(leftBare, out var leftLegacyOpen) &&
            MetadataDefinitionMatchesReflectionType(rightMetaCon.Definition, leftLegacyOpen) {
            let extractedLeft = ConversionMetadataHelpers.GetElementPositions(left)
            if extractedLeft.Length == rightMetaCon.TypeArguments.Length {
                leftArgs = extractedLeft
                rightArgs = rightMetaCon.TypeArguments
                return true
            }
        }
        return false
    }

    private func TryGetLegacyOpenGenericDefinition(bare TypeSymbol?, @NotNullWhen(true) out openDefinition Type?) bool {
        openDefinition = nil
        if bare == nil || bare is TupleTypeSymbol {
            return false
        }
        if MapTypeSymbol.TryGetMapShape(bare, out _, out _) {
            openDefinition = typeof(Dictionary[_, _])
            return true
        }
        if SequenceTypeSymbol.TryGetEnumerableInterfaceShape(bare, out var seqDef, out _) {
            openDefinition = seqDef
            return true
        }
        if bare is ChannelTypeSymbol channel {
            openDefinition = ChannelTypeSymbol.OpenClrDefinition(channel.Direction)
            return true
        }
        if bare is ImportedTypeSymbol imp && imp.OpenDefinition != nil {
            openDefinition = imp.OpenDefinition
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsGenericType {
            openDefinition = if clr.IsGenericTypeDefinition {
                clr
            } else {
                clr.GetGenericTypeDefinition()
            }
            return true
        }
        return false
    }

    private func TryGetMetadataModuleMvid(module MetadataModule) Guid {
        try {
            let mvidHandle = module.Reader.GetModuleDefinition().Mvid
            return if mvidHandle.IsNil {
                Guid.Empty
            } else {
                module.Reader.GetGuid(mvidHandle)
            }
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func TryGetReflectionAssemblyMvid(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func IsCoreLibraryReflectionAssembly(assembly Assembly) bool {
        if object.ReferenceEquals(assembly, typeof(object).Assembly) {
            return true
        }
        let asmName = assembly.GetName()
        let rawToken = asmName.GetPublicKeyToken()
        if rawToken == nil || rawToken.Length != 8 {
            return false
        }
        if !IsTrustedBclPublicKeyToken(ImmutableArray.Create(rawToken)) {
            return false
        }
        let name = asmName.Name
        return string.Equals(name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "System.Runtime",
            StringComparison.OrdinalIgnoreCase
        ) ||
            string.Equals(name, "mscorlib", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "netstandard",
            StringComparison.OrdinalIgnoreCase
        )
    }

    // -------------------------------------------------------------------------
    // Handle-backed declaring-context & receiver-aware nullability (ADR-0193)
    // -------------------------------------------------------------------------

    /// Resolves the handle-backed declaring definition and substituted receiver arguments matching
    /// [`declaringReflectionType`](paramref) across [`targetType`](paramref)'s hierarchy.
    internal func TryGetMetadataDeclaringContext(
        targetType TypeSymbol,
        declaringReflectionType Type?,
        @NotNullWhen(true) out openDefinition MetadataTypeSymbol?,
        out declaringTypeArguments ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out imageSet ReferenceImageSet?,
        @NotNullWhen(true) out context CompilationImportContext?
    ) bool {
        openDefinition = nil
        declaringTypeArguments = ImmutableArray[TypeSymbol].Empty
        imageSet = nil
        context = nil
        if declaringReflectionType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(targetType)
        if bare == nil {
            return false
        }
        let seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bare, seeds)
        if seeds.Count == 0 {
            return false
        }
        var fallbackDef MetadataTypeSymbol? = nil
        var fallbackArgs = ImmutableArray[TypeSymbol].Empty
        var fallbackSet ReferenceImageSet? = nil
        var fallbackCtx CompilationImportContext? = nil
        let exactVisited = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        let looseVisited = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            if TryFindMetadataDeclaringContextCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                declaringReflectionType,
                activePath,
                exactVisited,
                depth: 0,
                requireExactGenericArgs: declaringReflectionType.IsGenericType &&
                    !declaringReflectionType.IsGenericTypeDefinition,
                out openDefinition,
                out declaringTypeArguments
            ) {
                imageSet = seed.Set
                context = seed.Context
                return true
            }
            if fallbackDef == nil &&
                declaringReflectionType.IsGenericType &&
                !declaringReflectionType.IsGenericTypeDefinition &&
                TryFindMetadataDeclaringContextCore(
                    seed.Set,
                    seed.Context,
                    seed.Definition,
                    seed.Args,
                    declaringReflectionType,
                    activePath,
                    looseVisited,
                    depth: 0,
                    requireExactGenericArgs: false,
                    out var looseDef,
                    out var looseArgs
                ) {
                fallbackDef = looseDef
                fallbackArgs = looseArgs
                fallbackSet = seed.Set
                fallbackCtx = seed.Context
            }
        }
        if fallbackDef != nil && fallbackSet != nil && fallbackCtx != nil {
            openDefinition = fallbackDef
            declaringTypeArguments = fallbackArgs
            imageSet = fallbackSet
            context = fallbackCtx
            return true
        }
        return false
    }

    private func TryFindMetadataDeclaringContextCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetReflectionType Type,
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32,
        requireExactGenericArgs bool,
        @NotNullWhen(true) out foundDefinition MetadataTypeSymbol?,
        out foundArguments ImmutableArray[TypeSymbol]
    ) bool {
        foundDefinition = nil
        foundArguments = ImmutableArray[TypeSymbol].Empty
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return false
            }
            if MetadataDefinitionMatchesReflectionType(definition, targetReflectionType) &&
                (
                    !requireExactGenericArgs ||
                        MetadataArgumentsMatchReflectionArgs(typeArguments, targetReflectionType)
                ) {
                foundDefinition = definition
                foundArguments = typeArguments
                return true
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) {
                    if TryFindMetadataDeclaringContextCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetReflectionType,
                        activePath,
                        visitedByDef,
                        depth + 1,
                        requireExactGenericArgs,
                        out foundDefinition,
                        out foundArguments
                    ) {
                        return true
                    }
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    private func MetadataArgumentsMatchReflectionArgs(
        typeArguments ImmutableArray[TypeSymbol],
        targetReflectionType Type,
        allowSymbolicErasure bool = true
    ) bool {
        if !targetReflectionType.IsGenericType || targetReflectionType.IsGenericTypeDefinition {
            return true
        }
        let refArgs = targetReflectionType.GetGenericArguments()
        if typeArguments.IsDefaultOrEmpty || typeArguments.Length != refArgs.Length {
            return false
        }
        for var i = 0; i < refArgs.Length; i++ {
            let symArg = typeArguments[i]
            let refArg = refArgs[i]
            if refArg.IsGenericParameter {
                continue
            }
            if !MetadataTypeMatchesReflectionArg(symArg, refArg, allowSymbolicErasure) {
                return false
            }
        }
        return true
    }

    private func MetadataTypeMatchesReflectionArg(
        sym TypeSymbol,
        refType Type,
        allowSymbolicErasure bool = false
    ) bool {
        let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sym)
        if unwrapped == nil {
            return false
        }
        if allowSymbolicErasure && refType.IsGenericParameter {
            return true
        }
        if unwrapped.TryGetValueNullableUnderlying(out var valueUnderlying) {
            return NullableLifting.GetValueTypeNullableUnderlyingClr(refType) is {} refUnderlying &&
                MetadataTypeMatchesReflectionArg(valueUnderlying, refUnderlying, allowSymbolicErasure)
        }
        if unwrapped is MetadataTypeSymbol md {
            return MetadataDefinitionMatchesReflectionType(md, refType) &&
                (!refType.IsGenericType || refType.IsGenericTypeDefinition)
        }
        if unwrapped is ConstructedMetadataTypeSymbol con {
            return MetadataDefinitionMatchesReflectionType(con.Definition, refType) &&
                MetadataArgumentsMatchReflectionArgs(con.TypeArguments, refType, allowSymbolicErasure)
        }
        if unwrapped is MetadataArrayTypeSymbol arr {
            return refType.IsArray && refType.GetArrayRank() == 1 &&
                refType.IsSZArray == arr.IsVector &&
                refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(arr.ElementType, refElem, allowSymbolicErasure)
        }
        if unwrapped is TupleTypeSymbol tuple {
            return TupleElementsMatchReflectionValueTuple(
                tuple.ElementTypes,
                startIndex: 0,
                refType,
                allowSymbolicErasure
            )
        }
        if unwrapped is SliceTypeSymbol slice {
            return refType.IsSZArray && refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(slice.ElementType, refElem, allowSymbolicErasure)
        }
        if unwrapped is ArrayTypeSymbol fixedArr {
            return refType.IsSZArray && refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(fixedArr.ElementType, refElem, allowSymbolicErasure)
        }
        if unwrapped is RectangularArrayTypeSymbol rect {
            return refType.IsArray && !refType.IsSZArray && refType.GetArrayRank() == rect.Rank &&
                refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(rect.ElementType, refElem, allowSymbolicErasure)
        }
        if unwrapped is PointerTypeSymbol ptr {
            return refType.IsPointer && refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(ptr.PointeeType, refElem, allowSymbolicErasure)
        }
        if unwrapped is ByRefTypeSymbol byRef {
            return refType.IsByRef && refType.GetElementType() is {} refElem &&
                MetadataTypeMatchesReflectionArg(byRef.PointeeType, refElem, allowSymbolicErasure)
        }
        if unwrapped is MapTypeSymbol mapSym {
            return refType.IsGenericType &&
                !refType.IsGenericTypeDefinition &&
                IsCoreLibraryReflectionAssembly(refType.GetGenericTypeDefinition().Assembly) &&
                string.Equals(
                    refType.GetGenericTypeDefinition().FullName,
                    "System.Collections.Generic.Dictionary`2",
                    StringComparison.Ordinal
                ) &&
                MetadataArgumentsMatchReflectionArgs(
                    ImmutableArray.Create[TypeSymbol](mapSym.KeyType, mapSym.ValueType),
                    refType,
                    allowSymbolicErasure
                )
        }
        if unwrapped is SequenceTypeSymbol seqSym {
            return refType.IsGenericType &&
                !refType.IsGenericTypeDefinition &&
                IsCoreLibraryReflectionAssembly(refType.GetGenericTypeDefinition().Assembly) &&
                string.Equals(
                    refType.GetGenericTypeDefinition().FullName,
                    "System.Collections.Generic.IEnumerable`1",
                    StringComparison.Ordinal
                ) &&
                MetadataArgumentsMatchReflectionArgs(
                    ImmutableArray.Create[TypeSymbol](seqSym.ElementType),
                    refType,
                    allowSymbolicErasure
                )
        }
        if unwrapped is AsyncSequenceTypeSymbol asyncSeqSym {
            return refType.IsGenericType &&
                !refType.IsGenericTypeDefinition &&
                IsCoreLibraryReflectionAssembly(refType.GetGenericTypeDefinition().Assembly) &&
                string.Equals(
                    refType.GetGenericTypeDefinition().FullName,
                    "System.Collections.Generic.IAsyncEnumerable`1",
                    StringComparison.Ordinal
                ) &&
                MetadataArgumentsMatchReflectionArgs(
                    ImmutableArray.Create[TypeSymbol](asyncSeqSym.ElementType),
                    refType,
                    allowSymbolicErasure
                )
        }
        if unwrapped is FunctionPointerTypeSymbol fp {
            if !refType.IsFunctionPointer {
                return false
            }
            let refParams = refType.GetFunctionPointerParameterTypes()
            if refParams.Length != fp.ParameterTypes.Length ||
                !MetadataTypeMatchesReflectionArg(
                    fp.ReturnType,
                    refType.GetFunctionPointerReturnType(),
                    allowSymbolicErasure
                ) {
                return false
            }
            for var i = 0; i < refParams.Length; i++ {
                if !MetadataTypeMatchesReflectionArg(fp.ParameterTypes[i], refParams[i], allowSymbolicErasure) {
                    return false
                }
            }
            return true
        }
        if unwrapped is MetadataFunctionPointerTypeSymbol mfp {
            if !refType.IsFunctionPointer {
                return false
            }
            let refParams = refType.GetFunctionPointerParameterTypes()
            if refParams.Length != mfp.ParameterTypes.Length ||
                !MetadataTypeMatchesReflectionArg(
                    MetadataModifiers.Strip(mfp.ReturnType),
                    refType.GetFunctionPointerReturnType(),
                    allowSymbolicErasure
                ) {
                return false
            }
            for var i = 0; i < refParams.Length; i++ {
                if !MetadataTypeMatchesReflectionArg(
                    MetadataModifiers.Strip(mfp.ParameterTypes[i]),
                    refParams[i],
                    allowSymbolicErasure
                ) {
                    return false
                }
            }
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var legacyClr) {
            return ClrTypeUtilities.AreSame(legacyClr, refType)
        }
        if allowSymbolicErasure {
            if unwrapped is StructSymbol{IsClass: true} userClass && TypeMemberModel.GetNearestImportedBase(
                userClass
            ) is {} importedBase &&
                MetadataTypeMatchesReflectionArg(importedBase, refType, allowSymbolicErasure: true) {
                return true
            }
            if unwrapped is EnumSymbol && (refType.IsSameAs(typeof(int32)) || refType.IsSameAs(typeof(object))) {
                return true
            }
            if TypeSymbol.RequiresSymbolicProjection(unwrapped) && refType.IsSameAs(typeof(object)) {
                return true
            }
        }
        return false
    }

    private func TupleElementsMatchReflectionValueTuple(
        elements ImmutableArray[TypeSymbol],
        startIndex int32,
        refType Type,
        allowSymbolicErasure bool
    ) bool {
        if !refType.IsGenericType || refType.IsGenericTypeDefinition {
            return false
        }
        let openDef = refType.GetGenericTypeDefinition()
        if !IsCoreLibraryReflectionAssembly(openDef.Assembly) ||
            openDef.FullName is not{} fullName ||
            !fullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
            return false
        }
        let remaining = elements.Length - startIndex
        let refArgs = refType.GetGenericArguments()
        if remaining >= 8 {
            if refArgs.Length != 8 {
                return false
            }
            for var i = 0; i < 7; i++ {
                if !MetadataTypeMatchesReflectionArg(elements[startIndex + i], refArgs[i], allowSymbolicErasure) {
                    return false
                }
            }
            // Canonical 8+-element tuples always encode TRest as a nested System.ValueTuple<...>;
            // never accept a raw non-ValueTuple TRest as the 8th tuple element.
            return TupleElementsMatchReflectionValueTuple(elements, startIndex + 7, refArgs[7], allowSymbolicErasure)
        }
        if refArgs.Length != remaining {
            return false
        }
        for var i = 0; i < remaining; i++ {
            if !MetadataTypeMatchesReflectionArg(elements[startIndex + i], refArgs[i], allowSymbolicErasure) {
                return false
            }
        }
        return true
    }

    /// Reads direct base and interface relationships of a handle-backed type with receiver arguments
    /// substituted and declaration-site nullability applied (ADR-0193).
    internal func TryGetMetadataRelationshipTypeSymbols(
        targetType TypeSymbol,
        out relationships ImmutableArray[TypeSymbol]
    ) bool {
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            targetType,
            out var definition,
            out var typeArguments,
            out var imageSet
        ) {
            relationships = ImmutableArray[TypeSymbol].Empty
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, targetType)
        relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
        return true
    }

    private func ReadSubstitutedRelationships(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ImmutableArray[TypeSymbol] {
        let module = definition.Module
        let reader = module.Reader
        let typeDef = reader.GetTypeDefinition(definition.Handle)
        let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), definition.Handle)
        let typeMap = if typeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(definition, typeArguments)
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        if definition.BaseType is {} rawBase {
            let baseFlags = MetadataNullability.ReadFlags(module, definition.Handle, holders)
            let appliedBase = ApplyRelationshipNullability(imageSet, rawBase, baseFlags, typeMap, context)
            let baseTupleNames = ReadMetadataTupleElementNames(module, definition.Handle)
            builder.Add(ApplyMetadataTupleElementNames(imageSet, appliedBase, rawBase, baseTupleNames, context))
        }
        let implHandles = typeDef.GetInterfaceImplementations()
        let rawInterfaces = definition.Interfaces
        var idx = 0
        for implHandle in implHandles {
            if idx >= rawInterfaces.Length {
                break
            }
            let ifaceFlags = MetadataNullability.ReadFlags(module, implHandle, holders)
            let appliedIface = ApplyRelationshipNullability(imageSet, rawInterfaces[idx], ifaceFlags, typeMap, context)
            let ifaceTupleNames = ReadMetadataTupleElementNames(module, implHandle)
            builder.Add(
                ApplyMetadataTupleElementNames(imageSet, appliedIface, rawInterfaces[idx], ifaceTupleNames, context)
            )
            idx++
        }
        while idx < rawInterfaces.Length {
            let appliedIface = ApplyRelationshipNullability(
                imageSet,
                rawInterfaces[idx],
                ImmutableArray[uint8].Empty,
                typeMap,
                context
            )
            builder.Add(appliedIface)
            idx++
        }
        return builder.ToImmutable()
    }

    private func ApplyRelationshipNullability(
        imageSet ReferenceImageSet,
        openRelationship TypeSymbol,
        flags ImmutableArray[uint8],
        typeMap MetadataTypeMap,
        context CompilationImportContext
    ) TypeSymbol {
        let applied = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            openRelationship,
            flags,
            typeMap,
            liftNullDefault: false,
            context
        )
        // Base classes and implemented interfaces are never null at their top-level reference slot.
        let stripped = applied.StripTopLevelPlatform()
        if stripped.TryGetReferenceNullableUnderlying(out var nonNullRef) {
            return nonNullRef
        }
        return stripped
    }

    /// Resolves a property's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataPropertyTypeSymbol(
        targetType TypeSymbol,
        closedProperty PropertyInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedProperty.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaProp = FindMetadataProperty(openDef, closedProperty)
        if metaProp == nil {
            return false
        }
        let applied = MetadataNullability.ApplyPropertyType(metaProp, declaringArgs, ctx)
        let tupleNames = ReadMetadataTupleElementNames(openDef.Module, metaProp.Handle)
        result = ApplyMetadataTupleElementNames(imageSet, applied, metaProp.Signature.ReturnType, tupleNames, ctx)
        return true
    }

    /// Resolves an indexer parameter's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataIndexerParameterTypeSymbol(
        targetType TypeSymbol,
        closedIndexer PropertyInfo,
        parameterIndex int32,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedIndexer.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaProp = FindMetadataProperty(openDef, closedIndexer)
        if metaProp == nil {
            return false
        }
        // Indexer parameter attributes live on the getter/setter method's Param rows.
        let accessorHandle = if !metaProp.Getter.IsNil {
            metaProp.Getter
        } else {
            metaProp.Setter
        }
        if !accessorHandle.IsNil {
            let accessor = openDef.Module.GetMethodSymbol(accessorHandle)
            let (_, parameters) = MetadataNullability.ApplyMethodSignature(accessor, declaringArgs, ctx)
            if parameterIndex >= 0 && parameterIndex < parameters.Length {
                let openParam = accessor.Signature.Parameters[parameterIndex]
                let tupleNames = ReadMetadataTupleElementNames(openDef.Module, openParam.Handle)
                result = ApplyMetadataTupleElementNames(
                    imageSet,
                    parameters[parameterIndex].Type,
                    openParam.Type,
                    tupleNames,
                    ctx
                )
                return true
            }
        }
        let sigParams = metaProp.Signature.Parameters
        if parameterIndex >= 0 && parameterIndex < sigParams.Length {
            let typeMap = if declaringArgs.IsDefaultOrEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(openDef, declaringArgs)
            }
            let holders = MetadataNullability.ContextHolders(openDef.Module, default(EntityHandle), openDef.Handle)
            let flags = MetadataNullability.ReadFlags(openDef.Module, sigParams[parameterIndex].Handle, holders)
            let applied = MetadataNullability.ApplyPositionSubstituted(
                imageSet,
                sigParams[parameterIndex].Type,
                flags,
                typeMap,
                sigParams[parameterIndex].IsNullDefault,
                ctx
            )
            let tupleNames = ReadMetadataTupleElementNames(openDef.Module, sigParams[parameterIndex].Handle)
            result = ApplyMetadataTupleElementNames(imageSet, applied, sigParams[parameterIndex].Type, tupleNames, ctx)
            return true
        }
        return false
    }

    /// Resolves a field's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataFieldTypeSymbol(
        targetType TypeSymbol,
        closedField FieldInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedField.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaField = FindMetadataField(openDef, closedField)
        if metaField == nil {
            return false
        }
        let applied = MetadataNullability.ApplyFieldType(metaField, declaringArgs, ctx)
        let tupleNames = ReadMetadataTupleElementNames(openDef.Module, metaField.Handle)
        result = ApplyMetadataTupleElementNames(imageSet, applied, metaField.FieldType, tupleNames, ctx)
        return true
    }

    /// Resolves an event's receiver-substituted, nullability-applied handler type for a handle-backed receiver.
    internal func TryGetMetadataEventHandlerTypeSymbol(
        targetType TypeSymbol,
        closedEvent EventInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedEvent.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaEvent = FindMetadataEvent(openDef, closedEvent)
        if metaEvent == nil {
            return false
        }
        let applied = MetadataNullability.ApplyEventHandlerType(metaEvent, declaringArgs, ctx)
        let unwrapped = if applied.TryGetStatedNullableUnderlying(out var nonNullHandler) {
            nonNullHandler
        } else {
            applied
        }
        let tupleNames = ReadMetadataTupleElementNames(openDef.Module, metaEvent.Handle)
        result = ApplyMetadataTupleElementNames(imageSet, unwrapped, metaEvent.HandlerType, tupleNames, ctx)
        return true
    }

    /// Resolves a method's receiver- and method-argument-substituted return type for a handle-backed receiver.
    internal func TryGetMetadataMethodReturnTypeSymbol(
        targetType TypeSymbol,
        closedMethod MethodInfo,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedMethod.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaMethod = FindMetadataMethod(openDef, closedMethod)
        if metaMethod == nil {
            return false
        }
        let module = metaMethod.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(metaMethod.Handle)
        let holders = MetadataNullability.ContextHolders(module, metaMethod.Handle, methodDef.GetDeclaringType())
        var returnRow = default(EntityHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let flags = MetadataNullability.ReadFlags(module, returnRow, holders)
        let materializedMethodArgs = MaterializeMethodTypeArguments(metaMethod, closedMethod, methodTypeArguments)
        let typeMap = MetadataTypeMap.ForMethod(metaMethod, declaringArgs, materializedMethodArgs)
        let applied = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            metaMethod.Signature.ReturnType,
            flags,
            typeMap,
            liftNullDefault: false,
            ctx
        )
        let tupleNames = ReadMetadataTupleElementNames(module, returnRow)
        result = ApplyMetadataTupleElementNames(imageSet, applied, metaMethod.Signature.ReturnType, tupleNames, ctx)
        return true
    }

    /// Resolves a method or constructor parameter's substituted type for a handle-backed receiver.
    internal func TryGetMetadataMethodParameterTypeSymbol(
        targetType TypeSymbol,
        closedMethod MethodBase,
        parameterIndex int32,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedMethod.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaMethod = FindMetadataMethod(openDef, closedMethod)
        if metaMethod == nil || parameterIndex < 0 || parameterIndex >= metaMethod.Signature.Parameters.Length {
            return false
        }
        let parameter = metaMethod.Signature.Parameters[parameterIndex]
        let module = metaMethod.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(metaMethod.Handle)
        let holders = MetadataNullability.ContextHolders(module, metaMethod.Handle, methodDef.GetDeclaringType())
        let flags = MetadataNullability.ReadFlags(module, parameter.Handle, holders)
        let materializedMethodArgs = MaterializeMethodTypeArguments(metaMethod, closedMethod, methodTypeArguments)
        let typeMap = MetadataTypeMap.ForMethod(metaMethod, declaringArgs, materializedMethodArgs)
        let applied = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            parameter.Type,
            flags,
            typeMap,
            parameter.IsNullDefault,
            ctx
        )
        let tupleNames = ReadMetadataTupleElementNames(module, parameter.Handle)
        result = ApplyMetadataTupleElementNames(imageSet, applied, parameter.Type, tupleNames, ctx)
        return true
    }

    private func MaterializeMethodTypeArguments(
        method MetadataMethodSymbol,
        closedMethod MethodBase,
        supplied ImmutableArray[TypeSymbol?]
    ) ImmutableArray[TypeSymbol] {
        let methodParams = method.GenericParameters.Parameters
        if methodParams.IsEmpty {
            return ImmutableArray[TypeSymbol].Empty
        }
        let closedReflArgs []Type = if closedMethod is MethodInfo mi &&
            mi.IsGenericMethod &&
            !mi.IsGenericMethodDefinition {
            mi.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        if supplied.IsDefaultOrEmpty && closedReflArgs.Length == 0 {
            return ImmutableArray[TypeSymbol].Empty
        }
        let set = method.Owner.Module.Set
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](methodParams.Length)
        for var i = 0; i < methodParams.Length; i++ {
            let arg TypeSymbol = if !supplied.IsDefault && i < supplied.Length && supplied[i] is {} resolved {
                resolved
            } else if i < closedReflArgs.Length && !closedReflArgs[i].IsGenericParameter {
                ResolveReflectionTypeArgumentForMethod(set, closedReflArgs[i])
            } else {
                methodParams[i]
            }
            builder.Add(arg)
        }
        return builder.MoveToImmutable()
    }

    private func ResolveReflectionTypeArgumentForMethod(set ReferenceImageSet, argClr Type) TypeSymbol {
        if NullableLifting.GetValueTypeNullableUnderlyingClr(argClr) is {} nullableInner {
            return NullableTypeSymbol.Get(ResolveReflectionTypeArgumentForMethod(set, nullableInner))
        }
        let builtIn = TypeSymbol.FromClrTypeWithoutNullability(argClr, NullabilityFreeReason.TypeStructure)
        if LayoutHostTypes.TryGetSpecialType(builtIn) != SpecialType.None {
            return builtIn
        }
        if !argClr.IsArray && !argClr.IsPointer && !argClr.IsByRef && !argClr.IsGenericParameter {
            let defClr = if argClr.IsGenericType && !argClr.IsGenericTypeDefinition {
                argClr.GetGenericTypeDefinition()
            } else {
                argClr
            }
            if TryFindMetadataTypeByReflection(set, defClr, out var metaDef) {
                if argClr.IsGenericType && !argClr.IsGenericTypeDefinition {
                    let reflArgs = argClr.GetGenericArguments()
                    let symArgs = ImmutableArray.CreateBuilder[TypeSymbol](reflArgs.Length)
                    for reflArg in reflArgs {
                        symArgs.Add(ResolveReflectionTypeArgumentForMethod(set, reflArg))
                    }
                    let ctx = CompilationImportContext(set)
                    if MetadataTypeSubstitution.TryConstruct(
                        set,
                        metaDef,
                        symArgs.MoveToImmutable(),
                        out var constructed,
                        ctx
                    ) &&
                        constructed != nil {
                        return constructed
                    }
                }
                return metaDef
            }
        }
        return builtIn
    }

    private func TryFindMetadataTypeByReflection(
        set ReferenceImageSet,
        reflectionDef Type,
        @NotNullWhen(true) out found MetadataTypeSymbol?
    ) bool {
        found = nil
        if reflectionDef.FullName is not{} fullName {
            return false
        }
        let targetMvid = TryGetReflectionAssemblyMvid(reflectionDef.Assembly)
        if targetMvid != Guid.Empty {
            for mod in set.Modules {
                if TryGetMetadataModuleMvid(mod) == targetMvid {
                    for handle in mod.Reader.TypeDefinitions {
                        if string.Equals(mod.GetFullName(handle), fullName, StringComparison.Ordinal) {
                            found = mod.GetTypeSymbol(handle)
                            return true
                        }
                    }
                }
            }
        }
        if IsTrustedBclReflectionAssembly(reflectionDef.Assembly) {
            if (set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)) is {} resolved && set.GetTypeSymbol(
                resolved
            ) is {} coreSym &&
                IsTrustedBclModule(coreSym.Module) {
                found = coreSym
                return true
            }
        }
        return false
    }

    /// Reconstructs the handle-backed declaring type symbol for [`member`](paramref) reached through [`targetType`](paramref).
    internal func TryGetMetadataMemberDeclaringTypeSymbol(
        targetType TypeSymbol,
        member MemberInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            member.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        if openDef.GenericParameters.IsEmpty || declaringArgs.IsDefaultOrEmpty {
            result = openDef
            return true
        }
        return MetadataTypeSubstitution.TryConstruct(imageSet, openDef, declaringArgs, out result, ctx)
    }

    private func IsSameMetadataModule(module MetadataModule, reflected MemberInfo) bool {
        let modMvid = TryGetMetadataModuleMvid(module)
        if modMvid == Guid.Empty {
            return false
        }
        var refMvid = Guid.Empty
        try {
            refMvid = reflected.Module.ModuleVersionId
        } catch (Exception) {
            return false
        }
        return refMvid != Guid.Empty && modMvid == refMvid
    }

    private func FindMetadataProperty(owner MetadataTypeSymbol, reflected PropertyInfo) MetadataPropertySymbol? {
        if IsSameMetadataModule(owner.Module, reflected) {
            let token = reflected.MetadataToken
            for candidate in owner.MemberIndex.GetProperties(reflected.Name) {
                if MetadataTokens.GetToken(candidate.Handle) == token {
                    return candidate
                }
            }
            return nil
        }
        // Cross-module match (e.g. ref vs impl framework assembly): match complete indexer/property signature.
        let refIndexParams = reflected.GetIndexParameters()
        let refIsStatic = (reflected.GetMethod?.IsStatic ?? reflected.SetMethod?.IsStatic) == true
        let ownerReflArgs = if reflected.DeclaringType is {
            IsGenericType: true,
            IsGenericTypeDefinition: false
        } closedDecl {
            closedDecl.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        var uniqueMatch MetadataPropertySymbol? = nil
        for candidate in owner.MemberIndex.GetProperties(reflected.Name) {
            let candStatic = if !candidate.Getter.IsNil {
                (owner.Module.GetMethodSymbol(candidate.Getter).Flags & MethodAttributes.Static) != 0
            } else if !candidate.Setter.IsNil {
                (owner.Module.GetMethodSymbol(candidate.Setter).Flags & MethodAttributes.Static) != 0
            } else {
                false
            }
            if candStatic != refIsStatic || candidate.Signature.Parameters.Length != refIndexParams.Length {
                continue
            }
            if !MetadataSignatureTypeMatchesReflection(
                candidate.Signature.ReturnType,
                reflected.PropertyType,
                owner,
                method: nil,
                ownerReflArgs,
                Array.Empty[Type]()
            ) {
                continue
            }
            var paramsMatch = true
            for var i = 0; i < refIndexParams.Length; i++ {
                if !MetadataSignatureTypeMatchesReflection(
                    candidate.Signature.Parameters[i].Type,
                    refIndexParams[i].ParameterType,
                    owner,
                    method: nil,
                    ownerReflArgs,
                    Array.Empty[Type]()
                ) {
                    paramsMatch = false
                    break
                }
            }
            if paramsMatch {
                if uniqueMatch != nil {
                    return nil
                }
                uniqueMatch = candidate
            }
        }
        return uniqueMatch
    }

    private func FindMetadataField(owner MetadataTypeSymbol, reflected FieldInfo) MetadataFieldSymbol? {
        if IsSameMetadataModule(owner.Module, reflected) {
            let token = reflected.MetadataToken
            for candidate in owner.MemberIndex.GetFields(reflected.Name) {
                if MetadataTokens.GetToken(candidate.Handle) == token {
                    return candidate
                }
            }
            return nil
        }
        let ownerReflArgs = if reflected.DeclaringType is {
            IsGenericType: true,
            IsGenericTypeDefinition: false
        } closedDecl {
            closedDecl.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        var uniqueMatch MetadataFieldSymbol? = nil
        for candidate in owner.MemberIndex.GetFields(reflected.Name) {
            if ((candidate.Flags & FieldAttributes.Static) != 0) != reflected.IsStatic {
                continue
            }
            if MetadataSignatureTypeMatchesReflection(
                candidate.FieldType,
                reflected.FieldType,
                owner,
                method: nil,
                ownerReflArgs,
                Array.Empty[Type]()
            ) {
                if uniqueMatch != nil {
                    return nil
                }
                uniqueMatch = candidate
            }
        }
        return uniqueMatch
    }

    private func FindMetadataEvent(owner MetadataTypeSymbol, reflected EventInfo) MetadataEventSymbol? {
        if IsSameMetadataModule(owner.Module, reflected) {
            let token = reflected.MetadataToken
            for candidate in owner.MemberIndex.GetEvents(reflected.Name) {
                if MetadataTokens.GetToken(candidate.Handle) == token {
                    return candidate
                }
            }
            return nil
        }
        let handlerClr = reflected.EventHandlerType
        if handlerClr == nil {
            return nil
        }
        let ownerReflArgs = if reflected.DeclaringType is {
            IsGenericType: true,
            IsGenericTypeDefinition: false
        } closedDecl {
            closedDecl.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        var uniqueMatch MetadataEventSymbol? = nil
        for candidate in owner.MemberIndex.GetEvents(reflected.Name) {
            if MetadataSignatureTypeMatchesReflection(
                candidate.HandlerType,
                handlerClr,
                owner,
                method: nil,
                ownerReflArgs,
                Array.Empty[Type]()
            ) {
                if uniqueMatch != nil {
                    return nil
                }
                uniqueMatch = candidate
            }
        }
        return uniqueMatch
    }

    private func FindMetadataMethod(owner MetadataTypeSymbol, reflected MethodBase) MetadataMethodSymbol? {
        let isCtor = reflected is ConstructorInfo
        let candidates = if isCtor {
            owner.Constructors
        } else {
            owner.MemberIndex.GetMethods(reflected.Name)
        }
        if IsSameMetadataModule(owner.Module, reflected) {
            let token = reflected.MetadataToken
            for candidate in candidates {
                if MetadataTokens.GetToken(candidate.Handle) == token {
                    return candidate
                }
            }
            return nil
        }
        // Cross-module match (e.g. ref vs impl framework assembly): match complete method signature
        // (staticness, generic arity, parameter types & ref kinds, and return type).
        let refParams = reflected.GetParameters()
        let genericArity = if reflected is MethodInfo mi && mi.IsGenericMethod {
            mi.GetGenericArguments().Length
        } else {
            0
        }
        let ownerReflArgs = if reflected.DeclaringType is {
            IsGenericType: true,
            IsGenericTypeDefinition: false
        } closedDecl {
            closedDecl.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        let methodReflArgs = if reflected is MethodInfo mi && mi.IsGenericMethod && !mi.IsGenericMethodDefinition {
            mi.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        var uniqueMatch MetadataMethodSymbol? = nil
        for candidate in candidates {
            if ((candidate.Flags & MethodAttributes.Static) != 0) != reflected.IsStatic ||
                candidate.Signature.Parameters.Length != refParams.Length ||
                candidate.GenericParameters.Parameters.Length != genericArity {
                continue
            }
            if reflected is MethodInfo methodInfo &&
                !MetadataSignatureTypeMatchesReflection(
                    candidate.Signature.ReturnType,
                    methodInfo.ReturnType,
                    owner,
                    candidate,
                    ownerReflArgs,
                    methodReflArgs
                ) {
                continue
            }
            var paramsMatch = true
            for var i = 0; i < refParams.Length; i++ {
                let candParam = candidate.Signature.Parameters[i]
                let refParam = refParams[i]
                if candParam.IsOut != refParam.IsOut {
                    paramsMatch = false
                    break
                }
                if !MetadataSignatureTypeMatchesReflection(
                    candParam.Type,
                    refParam.ParameterType,
                    owner,
                    candidate,
                    ownerReflArgs,
                    methodReflArgs
                ) {
                    paramsMatch = false
                    break
                }
            }
            if paramsMatch {
                if uniqueMatch != nil {
                    return nil
                }
                uniqueMatch = candidate
            }
        }
        return uniqueMatch
    }

    private func MetadataSignatureTypeMatchesReflection(
        openMetaType TypeSymbol,
        refType Type,
        owner MetadataTypeSymbol,
        method MetadataMethodSymbol?,
        ownerReflArgs []Type,
        methodReflArgs []Type
    ) bool {
        let stripped = MetadataModifiers.Strip(openMetaType)
        if stripped is ByRefTypeSymbol byRef {
            return refType.IsByRef && refType.GetElementType() is {} refElem &&
                MetadataSignatureTypeMatchesReflection(
                    byRef.PointeeType,
                    refElem,
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                )
        }
        if refType.IsByRef {
            return false
        }
        if stripped is PointerTypeSymbol ptr {
            return refType.IsPointer && refType.GetElementType() is {} refElem &&
                MetadataSignatureTypeMatchesReflection(
                    ptr.PointeeType,
                    refElem,
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                )
        }
        if refType.IsPointer {
            return false
        }
        if stripped is TypeParameterSymbol tp {
            let ownerParams = owner.TypeParameters
            for var i = 0; i < ownerParams.Length; i++ {
                if object.ReferenceEquals(ownerParams[i], tp) {
                    if i < ownerReflArgs.Length {
                        return ClrTypeUtilities.AreSame(ownerReflArgs[i], refType)
                    }
                    return refType.IsGenericTypeParameter && refType.GenericParameterPosition == i
                }
            }
            if method != nil {
                let methodParams = method.GenericParameters.Parameters
                for var i = 0; i < methodParams.Length; i++ {
                    if object.ReferenceEquals(methodParams[i], tp) {
                        if i < methodReflArgs.Length {
                            return ClrTypeUtilities.AreSame(methodReflArgs[i], refType)
                        }
                        return refType.IsGenericMethodParameter && refType.GenericParameterPosition == i
                    }
                }
            }
            return false
        }
        if stripped is MetadataArrayTypeSymbol arr {
            return refType.IsArray && refType.GetArrayRank() == 1 &&
                refType.IsSZArray == arr.IsVector &&
                refType.GetElementType() is {} refElem &&
                MetadataSignatureTypeMatchesReflection(
                    arr.ElementType,
                    refElem,
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                )
        }
        if stripped is RectangularArrayTypeSymbol rect {
            return refType.IsArray && !refType.IsSZArray && refType.GetArrayRank() == rect.Rank &&
                refType.GetElementType() is {} refElem &&
                MetadataSignatureTypeMatchesReflection(
                    rect.ElementType,
                    refElem,
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                )
        }
        if stripped is ConstructedMetadataTypeSymbol con {
            if !refType.IsGenericType ||
                refType.IsGenericTypeDefinition ||
                !MetadataDefinitionMatchesReflectionType(con.Definition, refType) {
                return false
            }
            let refArgs = refType.GetGenericArguments()
            if refArgs.Length != con.TypeArguments.Length {
                return false
            }
            for var i = 0; i < refArgs.Length; i++ {
                if !MetadataSignatureTypeMatchesReflection(
                    con.TypeArguments[i],
                    refArgs[i],
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                ) {
                    return false
                }
            }
            return true
        }
        if stripped is MetadataFunctionPointerTypeSymbol mfp {
            if !refType.IsFunctionPointer {
                return false
            }
            let refParams = refType.GetFunctionPointerParameterTypes()
            if refParams.Length != mfp.ParameterTypes.Length ||
                !MetadataSignatureTypeMatchesReflection(
                    mfp.ReturnType,
                    refType.GetFunctionPointerReturnType(),
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                ) {
                return false
            }
            for var i = 0; i < refParams.Length; i++ {
                if !MetadataSignatureTypeMatchesReflection(
                    mfp.ParameterTypes[i],
                    refParams[i],
                    owner,
                    method,
                    ownerReflArgs,
                    methodReflArgs
                ) {
                    return false
                }
            }
            return true
        }
        return MetadataTypeMatchesReflectionArg(stripped, refType)
    }

    // -------------------------------------------------------------------------
    // Handle-backed hierarchy enumeration, async-enumerable, and substitution
    // -------------------------------------------------------------------------

    /// Enumerates substituted generic argument vectors matching [`targetOpenDefinition`](paramref)
    /// across a handle-backed type's hierarchy, with per-path cycle safety.
    internal func TryEnumerateMetadataHierarchyArguments(
        source TypeSymbol,
        targetOpenDefinition Type,
        out results List[ImmutableArray[TypeSymbol]]
    ) bool {
        results = List[ImmutableArray[TypeSymbol]]()
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        if bare == nil {
            return false
        }
        var seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bare, seeds)
        if seeds.Count == 0 {
            return false
        }
        let visitedByDef = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            CollectMatchingHierarchyArgumentsCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                targetOpenDefinition,
                activePath,
                visitedByDef,
                depth: 0,
                results
            )
        }
        return true
    }

    private func CollectMetadataHierarchySeeds(
        source TypeSymbol,
        seeds List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]
    ) {
        if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            source,
            out var def,
            out var args,
            out var set
        ) {
            seeds.Add((def, args, set, MetadataTypeSymbolQueries.GetOrCreateImportContext(set, source)))
            return
        }
        if source is StructSymbol userStruct {
            for level in userStruct.GetHierarchy() {
                for implemented in level.ImplementedClrInterfaces {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        implemented,
                        out var iDef,
                        out var iArgs,
                        out var iSet
                    ) {
                        seeds.Add(
                            (iDef, iArgs, iSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(iSet, implemented))
                        )
                    }
                }
                for userIface in level.Interfaces {
                    for baseUserIface in userIface.SelfAndAllBaseInterfaces() {
                        for baseClr in baseUserIface.BaseClrInterfaces {
                            if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                                baseClr,
                                out var bDef,
                                out var bArgs,
                                out var bSet
                            ) {
                                seeds.Add(
                                    (
                                        bDef,
                                        bArgs,
                                        bSet,
                                        MetadataTypeSymbolQueries.GetOrCreateImportContext(bSet, baseClr)
                                    )
                                )
                            }
                        }
                    }
                }
                if level.ImportedBaseType is {} importedBase &&
                    DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        importedBase,
                        out var baseDef,
                        out var baseArgs,
                        out var baseSet
                    ) {
                    seeds.Add(
                        (
                            baseDef,
                            baseArgs,
                            baseSet,
                            MetadataTypeSymbolQueries.GetOrCreateImportContext(baseSet, importedBase)
                        )
                    )
                }
            }
        } else if source is InterfaceSymbol userInterface {
            for baseUserIface in userInterface.SelfAndAllBaseInterfaces() {
                for baseClr in baseUserIface.BaseClrInterfaces {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        baseClr,
                        out var bDef,
                        out var bArgs,
                        out var bSet
                    ) {
                        seeds.Add(
                            (bDef, bArgs, bSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(bSet, baseClr))
                        )
                    }
                }
            }
        } else if source is TypeParameterSymbol tpSource {
            for chainParam in Binder.EnumerateForwardedParameterChain(tpSource) {
                if chainParam.ClrInterfaceConstraint is {} clrIface &&
                    DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        clrIface,
                        out var iDef,
                        out var iArgs,
                        out var iSet
                    ) {
                    seeds.Add((iDef, iArgs, iSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(iSet, clrIface)))
                }
                if chainParam.EffectiveClassConstraint is {} clsBound {
                    let unwrappedCls = clsBound.StripTopLevelReferenceNullability()
                    if !(unwrappedCls is TypeParameterSymbol) &&
                        DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                            unwrappedCls,
                            out var cDef,
                            out var cArgs,
                            out var cSet
                        ) {
                        seeds.Add(
                            (cDef, cArgs, cSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(cSet, unwrappedCls))
                        )
                    }
                }
            }
        }
    }

    private func CollectMatchingHierarchyArgumentsCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetOpenDefinition Type,
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32,
        results List[ImmutableArray[TypeSymbol]]
    ) {
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return
            }
            if !definition.GenericParameters.IsEmpty &&
                MetadataDefinitionMatchesReflectionType(definition, targetOpenDefinition) &&
                !typeArguments.IsDefaultOrEmpty {
                results.Add(typeArguments)
            }
            if definition.FullName == "System.Object" && definition.Module.IsCoreLibrary {
                return
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) {
                    CollectMatchingHierarchyArgumentsCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetOpenDefinition,
                        activePath,
                        visitedByDef,
                        depth + 1,
                        results
                    )
                }
            }
        } finally {
            activePath.Remove(definition)
        }
    }

    private func TryMarkMetadataHierarchyVisited(
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) bool {
        let argFlags = BuildArgumentNullabilitySignatures(typeArguments)
        if !visitedByDef.TryGetValue(definition, out var entries) {
            entries = List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]()
            visitedByDef[definition] = entries
        } else {
            for entry in entries {
                if AreExactMetadataHierarchyArgsEqual(entry.Args, entry.Flags, typeArguments, argFlags) {
                    return false
                }
            }
        }
        entries.Add((typeArguments, argFlags))
        return true
    }

    private func BuildArgumentNullabilitySignatures(typeArguments ImmutableArray[TypeSymbol]) ImmutableArray[string] {
        if typeArguments.IsDefaultOrEmpty {
            return ImmutableArray[string].Empty
        }
        let builder = ImmutableArray.CreateBuilder[string](typeArguments.Length)
        for arg in typeArguments {
            builder.Add(Convert.ToBase64String(NullableFlagsBuilder.Build(arg).AsSpan()))
        }
        return builder.MoveToImmutable()
    }

    private func AreExactMetadataHierarchyArgsEqual(
        leftArgs ImmutableArray[TypeSymbol],
        leftFlags ImmutableArray[string],
        rightArgs ImmutableArray[TypeSymbol],
        rightFlags ImmutableArray[string]
    ) bool {
        if leftArgs.Length != rightArgs.Length || leftFlags.Length != rightFlags.Length {
            return false
        }
        for var i = 0; i < leftArgs.Length; i++ {
            if !string.Equals(leftFlags[i], rightFlags[i], StringComparison.Ordinal) {
                return false
            }
            if !Binder.SameConstraintType(leftArgs[i], rightArgs[i]) {
                return false
            }
        }
        return true
    }

    /// Resolves `IAsyncEnumerable<T>` or pattern-based `GetAsyncEnumerator` element type for a handle-backed type,
    /// applying both `GetAsyncEnumerator` return nullability and `Current`'s declared nullability + tuple/fnptr normalization.
    internal func TryGetMetadataAsyncEnumerableElementType(
        type TypeSymbol,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out var imageSet) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, type)
        if !MetadataPatternShapes.TryResolveAsyncEnumerableShape(imageSet, type, out var shape, context) ||
            shape == nil {
            return false
        }
        // 1. Interface path: find the nullability-applied IAsyncEnumerable<T> instantiation through
        //    receiver-aware relationship substitution so `class S : IAsyncEnumerable<string?>` and
        //    `IAsyncEnumerable[string?]` both preserve `string?`.
        if shape.AsyncEnumerableInterface != nil {
            if TryFindNullabilityAppliedInterfaceElementType(
                imageSet,
                context,
                type,
                "System.Collections.Generic.IAsyncEnumerable`1",
                out var ifaceElem
            ) {
                elementType = ApplyMetadataTupleElementNames(
                    imageSet,
                    ifaceElem,
                    openLayout: nil,
                    ImmutableArray[string?].Empty,
                    context
                )
                return true
            }
        }
        // 2. Pattern path: apply GetAsyncEnumerator()'s return nullability first so an enumerator
        //    returned with annotated generic arguments (e.g. `MyEnum<string?> GetAsyncEnumerator()`)
        //    carries them into `Current`'s receiver-aware nullability read.
        var appliedEnumeratorType = shape.EnumeratorType
        let getEnumMethod = shape.GetAsyncEnumerator.Method
        let getEnumOwner = shape.GetAsyncEnumerator.DeclaringType
        if TryGetMetadataOwnerArguments(imageSet, context, type, getEnumOwner, out var ownerArgs) {
            let appliedRet = MetadataNullability.ApplyMethodReturnType(getEnumMethod, ownerArgs, context)
            let retRow = FindReturnParameterHandle(getEnumMethod)
            let retTupleNames = ReadMetadataTupleElementNames(getEnumMethod.Owner.Module, retRow)
            appliedEnumeratorType = ApplyMetadataTupleElementNames(
                imageSet,
                appliedRet,
                getEnumMethod.Signature.ReturnType,
                retTupleNames,
                context
            )
        }
        if TryGetMetadataEnumeratorElementType(appliedEnumeratorType, out var resolvedCurrent) {
            elementType = resolvedCurrent
            return true
        }
        // Fallback for explicit-interface Current on the resolved declaring type.
        if TryGetMetadataOwnerArguments(
            imageSet,
            context,
            appliedEnumeratorType,
            shape.CurrentDeclaringType,
            out var currentDeclArgs
        ) {
            if shape.CurrentProperty is {} currentProp {
                let applied = MetadataNullability.ApplyPropertyType(currentProp, currentDeclArgs, context)
                let tupleNames = ReadMetadataTupleElementNames(currentProp.Owner.Module, currentProp.Handle)
                elementType = ApplyMetadataTupleElementNames(
                    imageSet,
                    applied,
                    currentProp.Signature.ReturnType,
                    tupleNames,
                    context
                )
                return true
            }
            if shape.CurrentField is {} currentField {
                let applied = MetadataNullability.ApplyFieldType(currentField, currentDeclArgs, context)
                let tupleNames = ReadMetadataTupleElementNames(currentField.Owner.Module, currentField.Handle)
                elementType = ApplyMetadataTupleElementNames(
                    imageSet,
                    applied,
                    currentField.FieldType,
                    tupleNames,
                    context
                )
                return true
            }
        }
        elementType = ApplyMetadataTupleElementNames(
            imageSet,
            shape.ElementType,
            openLayout: nil,
            ImmutableArray[string?].Empty,
            context
        )
        return true
    }

    private func FindReturnParameterHandle(method MetadataMethodSymbol) EntityHandle {
        let reader = method.Owner.Module.Reader
        for handle in reader.GetMethodDefinition(method.Handle).GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                return handle
            }
        }
        return default(EntityHandle)
    }

    private func TryFindNullabilityAppliedInterfaceElementType(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        source TypeSymbol,
        expectedInterfaceFullName string,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        if bare == nil {
            return false
        }
        let seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bare, seeds)
        let visitedByDef = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            if TryFindInterfaceSingleArgCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                expectedInterfaceFullName,
                activePath,
                visitedByDef,
                depth: 0,
                out elementType
            ) {
                return true
            }
        }
        return false
    }

    private func TryFindInterfaceSingleArgCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        expectedInterfaceFullName string,
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return false
            }
            if ConversionMetadataHelpers.IsCoreLibrarySymbol(definition) && string.Equals(
                definition.FullName,
                expectedInterfaceFullName,
                StringComparison.Ordinal
            ) &&
                typeArguments.Length == 1 {
                elementType = typeArguments[0]
                return true
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) &&
                    TryFindInterfaceSingleArgCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        expectedInterfaceFullName,
                        activePath,
                        visitedByDef,
                        depth + 1,
                        out elementType
                    ) {
                    return true
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    private func TryGetMetadataOwnerArguments(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        receiverType TypeSymbol,
        expectedDeclaringType TypeSymbol,
        out ownerArguments ImmutableArray[TypeSymbol]
    ) bool {
        ownerArguments = ImmutableArray[TypeSymbol].Empty
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            expectedDeclaringType,
            out var expectedDef,
            out var fallbackArgs,
            out _
        ) {
            return false
        }
        let bareReceiver = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        if bareReceiver == nil {
            ownerArguments = fallbackArgs
            return true
        }
        let seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bareReceiver, seeds)
        let visitedByDef = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            if TryFindOwnerArgsByDefinitionCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                expectedDef,
                activePath,
                visitedByDef,
                depth: 0,
                out ownerArguments
            ) {
                return true
            }
        }
        ownerArguments = fallbackArgs
        return true
    }

    private func TryFindOwnerArgsByDefinitionCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetDefinition MetadataTypeSymbol,
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32,
        out foundArguments ImmutableArray[TypeSymbol]
    ) bool {
        foundArguments = ImmutableArray[TypeSymbol].Empty
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return false
            }
            if MetadataTypeSymbolQueries.AreSameDefinition(definition, targetDefinition) {
                foundArguments = typeArguments
                return true
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) &&
                    TryFindOwnerArgsByDefinitionCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetDefinition,
                        activePath,
                        visitedByDef,
                        depth + 1,
                        out foundArguments
                    ) {
                    return true
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    /// Resolves `Current` element type of a handle-backed synchronous enumerator type,
    /// requiring both a public parameterless instance `MoveNext()` method and a public `Current` member.
    internal func TryGetMetadataSyncEnumeratorElementType(
        enumeratorType TypeSymbol,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            enumeratorType,
            out var def,
            out var args,
            out var imageSet
        ) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, enumeratorType)
        let moveNextVisited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        if !HasMetadataInstanceMoveNext(def, moveNextVisited, depth: 0) {
            return false
        }
        let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        let visitedByDef = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        return TryFindMetadataCurrentPropertyType(
            imageSet,
            context,
            def,
            args,
            activePath,
            visitedByDef,
            depth: 0,
            out elementType
        )
    }

    private func HasMetadataInstanceMoveNext(
        definition MetadataTypeSymbol,
        visited HashSet[MetadataTypeSymbol],
        depth int32
    ) bool {
        if depth >= MaxHierarchyDepth || !visited.Add(definition) {
            return false
        }
        for method in definition.MemberIndex.GetMethods("MoveNext") {
            if (method.Flags & MethodAttributes.Static) == 0 &&
                (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.IsEmpty &&
                method.Signature.Parameters.IsEmpty {
                return true
            }
        }
        if definition.BaseType != nil {
            let baseDef MetadataTypeSymbol? = switch definition.BaseType {
                case b is MetadataTypeSymbol: b
                case bc is ConstructedMetadataTypeSymbol: bc.Definition
                default: nil
            }
            if baseDef != nil && HasMetadataInstanceMoveNext(baseDef, visited, depth + 1) {
                return true
            }
        }
        for iface in definition.Interfaces {
            let ifaceDef MetadataTypeSymbol? = switch iface {
                case i is MetadataTypeSymbol: i
                case ic is ConstructedMetadataTypeSymbol: ic.Definition
                default: nil
            }
            if ifaceDef != nil && HasMetadataInstanceMoveNext(ifaceDef, visited, depth + 1) {
                return true
            }
        }
        return false
    }

    /// Resolves `Current` element type of a handle-backed enumerator type (used after the caller
    /// has already validated `MoveNext()` or `MoveNextAsync()`).
    internal func TryGetMetadataEnumeratorElementType(
        enumeratorType TypeSymbol,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            enumeratorType,
            out var def,
            out var args,
            out var imageSet
        ) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, enumeratorType)
        let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        let visitedByDef = Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ](ReferenceEqualityComparer.Instance)
        return TryFindMetadataCurrentPropertyType(
            imageSet,
            context,
            def,
            args,
            activePath,
            visitedByDef,
            depth: 0,
            out elementType
        )
    }

    private func TryFindMetadataCurrentPropertyType(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return false
            }
            for propSym in definition.MemberIndex.GetProperties("Current") {
                if propSym.Signature.Parameters.IsEmpty && !propSym.Getter.IsNil {
                    let getter = definition.Module.GetMethodSymbol(propSym.Getter)
                    if (getter.Flags & MethodAttributes.Static) == 0 &&
                        (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                        let applied = MetadataNullability.ApplyPropertyType(propSym, typeArguments, context)
                        let tupleNames = ReadMetadataTupleElementNames(definition.Module, propSym.Handle)
                        elementType = ApplyMetadataTupleElementNames(
                            imageSet,
                            applied,
                            propSym.Signature.ReturnType,
                            tupleNames,
                            context
                        )
                        return true
                    }
                }
            }
            for fieldSym in definition.MemberIndex.GetFields("Current") {
                if (fieldSym.Flags & FieldAttributes.Static) == 0 &&
                    (fieldSym.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                    let applied = MetadataNullability.ApplyFieldType(fieldSym, typeArguments, context)
                    let tupleNames = ReadMetadataTupleElementNames(definition.Module, fieldSym.Handle)
                    elementType = ApplyMetadataTupleElementNames(
                        imageSet,
                        applied,
                        fieldSym.FieldType,
                        tupleNames,
                        context
                    )
                    return true
                }
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) &&
                    TryFindMetadataCurrentPropertyType(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        activePath,
                        visitedByDef,
                        depth + 1,
                        out elementType
                    ) {
                    return true
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    /// Checks whether a handle-backed type satisfies a handle-backed class or interface constraint,
    /// enforcing nullability-aware generic argument variance through `Binder.IsConstraintArgumentCompatible`.
    internal func TryCheckMetadataConstraintAssignability(
        candidate TypeSymbol,
        constraint TypeSymbol,
        out result bool,
        requireBaseOnly bool = false,
        tp TypeParameterSymbol? = nil,
        originalTypeArgument TypeSymbol? = nil
    ) bool {
        result = false
        if !ConversionMetadataHelpers.TryGetSharedImageSetAndContext(
            candidate,
            constraint,
            out var imageSet,
            out var context
        ) {
            return false
        }
        let constraintBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(constraint)
        if TryExtractMetadataGenericConstraintTarget(
            imageSet,
            constraint,
            constraintBare,
            out var targetDef,
            out var expectedArgs
        ) {
            let effectiveOriginal = originalTypeArgument ?? candidate
            if !requireBaseOnly &&
                IsSzArrayType(candidate) &&
                ConversionMetadataHelpers.IsSzArrayGenericInterfaceDefinition(targetDef) &&
                expectedArgs.Length == 1 &&
                TryGetImportedArrayShape(candidate, out _, out var isSz, out var elemSym) &&
                isSz &&
                elemSym != nil {
                let expected = Binder.SubstituteSelfReference(expectedArgs[0], tp, effectiveOriginal)
                let variance = if !targetDef.GenericParameters.IsEmpty {
                    targetDef.GenericParameters[0].Variance
                } else {
                    GenericParameterAttributes.None
                }
                result = Binder.IsConstraintArgumentCompatible(elemSym, expected, variance)
                return true
            }
            let bareCandidate = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(candidate)
            if bareCandidate == nil {
                return false
            }
            let seeds = List[
                (
                    Definition MetadataTypeSymbol,
                    Args ImmutableArray[TypeSymbol],
                    Set ReferenceImageSet,
                    Context CompilationImportContext
                )
            ]()
            CollectMetadataHierarchySeeds(bareCandidate, seeds)
            if seeds.Count == 0 && MetadataTypeSubstitution.TryProjectToMetadataShape(
                imageSet,
                bareCandidate,
                out var projectedCandidate,
                context
            ) &&
                projectedCandidate != nil {
                CollectMetadataHierarchySeeds(projectedCandidate, seeds)
            }
            if seeds.Count == 0 && MetadataTypeSubstitution.TryGetMetadataDefinition(
                imageSet,
                bareCandidate
            ) is {} builtInMetaDef {
                seeds.Add((builtInMetaDef, ImmutableArray[TypeSymbol].Empty, imageSet, context))
            }
            if seeds.Count == 0 {
                // Candidate has no inspectable handle-backed hierarchy (e.g. a legacy ImportedTypeSymbol,
                // or source aggregate with legacy CLR interfaces); defer to the caller's fallback.
                return false
            }
            let visitedByDef = Dictionary[
                MetadataTypeSymbol,
                List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
            ](ReferenceEqualityComparer.Instance)
            for seed in seeds {
                let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
                if TryMatchMetadataGenericConstraintCore(
                    seed.Set,
                    seed.Context,
                    seed.Definition,
                    seed.Args,
                    targetDef,
                    expectedArgs,
                    requireBaseOnly,
                    tp,
                    effectiveOriginal,
                    activePath,
                    visitedByDef,
                    depth: 0
                ) {
                    result = true
                    return true
                }
            }
            result = false
            return true
        }
        result = MetadataAssignability.IsAssignableTo(imageSet, candidate, constraint, context)
        return true
    }

    private func TryExtractMetadataGenericConstraintTarget(
        imageSet ReferenceImageSet,
        originalConstraint TypeSymbol,
        constraintBare TypeSymbol?,
        @NotNullWhen(true) out targetDef MetadataTypeSymbol?,
        out expectedArgs ImmutableArray[TypeSymbol]
    ) bool {
        targetDef = nil
        expectedArgs = ImmutableArray[TypeSymbol].Empty
        if constraintBare is ConstructedMetadataTypeSymbol conConstraint {
            targetDef = conConstraint.Definition
            expectedArgs = conConstraint.TypeArguments
            return true
        }
        // Mixed-representation constraint: reflection-origin constructed generic (e.g. `ImportedTypeSymbol`
        // or `NullabilityAnnotatedTypeSymbol` over `IList<string>` / `IList<string?>`). Normalize the open
        // definition into `imageSet` while keeping the original symbol's nested nullability arguments intact.
        if constraintBare != nil && MetadataTypeSymbolQueries.TryGetLegacyClrType(constraintBare, out var legacyClr) &&
            legacyClr.IsGenericType &&
            !legacyClr.IsGenericTypeDefinition {
            let openReflDef = legacyClr.GetGenericTypeDefinition()
            if TryFindMetadataTypeByReflection(imageSet, openReflDef, out var resolvedDef) {
                let annotatedPositions = ConversionMetadataHelpers.GetElementPositions(originalConstraint)
                if !annotatedPositions.IsDefault && annotatedPositions.Length == resolvedDef.GenericParameters.Length {
                    targetDef = resolvedDef
                    expectedArgs = annotatedPositions
                    return true
                }
                if MetadataTypeSymbolQueries.TryGetConstructedGenericShape(
                    originalConstraint,
                    out _,
                    out var shapeArgs
                ) &&
                    shapeArgs.Length == resolvedDef.GenericParameters.Length {
                    targetDef = resolvedDef
                    expectedArgs = shapeArgs
                    return true
                }
            }
        }
        return false
    }

    private func TryMatchMetadataGenericConstraintCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetDefinition MetadataTypeSymbol,
        expectedArguments ImmutableArray[TypeSymbol],
        requireBaseOnly bool,
        tp TypeParameterSymbol?,
        originalTypeArgument TypeSymbol?,
        activePath HashSet[MetadataTypeSymbol],
        visitedByDef Dictionary[
            MetadataTypeSymbol,
            List[(Args ImmutableArray[TypeSymbol], Flags ImmutableArray[string])]
        ],
        depth int32
    ) bool {
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if !TryMarkMetadataHierarchyVisited(visitedByDef, definition, typeArguments) {
                return false
            }
            if MetadataTypeSymbolQueries.AreSameDefinition(definition, targetDefinition) &&
                typeArguments.Length == expectedArguments.Length {
                var allMatch = true
                for var i = 0; i < expectedArguments.Length; i++ {
                    let expectedArg = Binder.SubstituteSelfReference(expectedArguments[i], tp, originalTypeArgument)
                    let variance = if i < targetDefinition.GenericParameters.Length {
                        targetDefinition.GenericParameters[i].Variance
                    } else {
                        GenericParameterAttributes.None
                    }
                    if !Binder.IsConstraintArgumentCompatible(typeArguments[i], expectedArg, variance) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    return true
                }
            }
            if definition.FullName == "System.Object" && definition.Module.IsCoreLibrary {
                return false
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) {
                    if requireBaseOnly && relDef.IsInterface {
                        continue
                    }
                    if TryMatchMetadataGenericConstraintCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetDefinition,
                        expectedArguments,
                        requireBaseOnly,
                        tp,
                        originalTypeArgument,
                        activePath,
                        visitedByDef,
                        depth + 1
                    ) {
                        return true
                    }
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    /// Tells whether a handle-backed type's public parameterless constructor carries an unsupported
    /// `CompilerFeatureRequiredAttribute` (checked before value-type `new()` acceptance).
    internal func HasUnsupportedMetadataDefaultConstructorFeature(type TypeSymbol) bool {
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var def) {
            return false
        }
        let required = MetadataAttributes.HasAttribute(
            def.Module.Reader,
            def.Handle,
            "System.Runtime.CompilerServices",
            "RequiredMemberAttribute"
        )
        for ctor in def.Constructors {
            if (ctor.Flags & MethodAttributes.Static) == 0 &&
                (ctor.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                ctor.Signature.Parameters.IsEmpty {
                return CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(
                    ctor.Owner.Module,
                    ctor.Handle,
                    out _
                ) ||
                    required &&
                    !MetadataAttributes.HasAttribute(
                        def.Module.Reader,
                        ctor.Handle,
                        "System.Diagnostics.CodeAnalysis",
                        "SetsRequiredMembersAttribute"
                    )
            }
        }
        return required && def.Kinds.IsValueType
    }

    /// Walks [`source`](paramref) and its substituted metadata base chain for an `op_Implicit`
    /// conversion returning an array matching [`isSzArray`](paramref) / [`expectedRank`](paramref).
    internal func HasMetadataImplicitArrayConversion(source TypeSymbol, isSzArray bool, expectedRank int32) bool {
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            source,
            out var currentDef,
            out var currentArgs,
            out var imageSet
        ) {
            return false
        }
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, source)
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        var def MetadataTypeSymbol? = currentDef
        var args = currentArgs
        var depth = 0
        while def != nil && depth < MaxHierarchyDepth && visited.Add(def) {
            for op in def.MemberIndex.GetMethods("op_Implicit") {
                if (op.Flags & MethodAttributes.Static) != 0 &&
                    (op.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                    op.Signature.Parameters.Length == 1 {
                    let retType = MetadataNullability.ApplyMethodReturnType(op, args, ctx)
                    let retBare = retType.StripTopLevelReferenceNullability()
                    if isSzArray {
                        if IsSzArrayType(retBare) {
                            return true
                        }
                    } else if (retBare is RectangularArrayTypeSymbol rect && rect.Rank == expectedRank) ||
                        (
                            TryGetImportedArrayShape(retBare, out var rank, out var retIsSz, out _) &&
                                !retIsSz &&
                                rank == expectedRank
                        ) {
                        return true
                    }
                }
            }
            if def.BaseType is {} rawBase {
                let typeMap = if args.IsDefaultOrEmpty {
                    MetadataTypeMap.Empty
                } else {
                    MetadataTypeMap.ForType(def, args)
                }
                let nextBase = MetadataTypeSubstitution.Substitute(imageSet, rawBase, typeMap, ctx)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    nextBase,
                    out var nextDef,
                    out var nextArgs,
                    out _
                ) {
                    def = nextDef
                    args = nextArgs
                    depth++
                    continue
                }
            }
            break
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Metadata `[TupleElementNames]` decoding & application (ADR-0172 / ADR-0209)
    // -------------------------------------------------------------------------

    internal func ReadMetadataTupleElementNames(module MetadataModule, handle EntityHandle) ImmutableArray[string?] {
        if handle.IsNil {
            return ImmutableArray[string?].Empty
        }
        let reader = module.Reader
        try {
            for attrHandle in reader.GetCustomAttributes(handle) {
                let attr = reader.GetCustomAttribute(attrHandle)
                if attr.Value.IsNil || !MetadataAttributes.IsAttribute(
                    reader,
                    attr,
                    "System.Runtime.CompilerServices",
                    "TupleElementNamesAttribute"
                ) {
                    continue
                }
                var blob = reader.GetBlobReader(attr.Value)
                if blob.RemainingBytes < 6 || blob.ReadUInt16() != 0x0001 {
                    return ImmutableArray[string?].Empty
                }
                let count = blob.ReadInt32()
                if count <= 0 || count > blob.RemainingBytes {
                    return ImmutableArray[string?].Empty
                }
                let names = ImmutableArray.CreateBuilder[string?](count)
                for var i = 0; i < count; i++ {
                    names.Add(blob.ReadSerializedString())
                }
                return names.MoveToImmutable()
            }
        } catch (BadImageFormatException) {
            return ImmutableArray[string?].Empty
        } catch (ArgumentOutOfRangeException) {
            return ImmutableArray[string?].Empty
        }
        return ImmutableArray[string?].Empty
    }

    /// Post-substitution signature normalizer for all handle-backed member readers:
    /// - converts `MetadataFunctionPointerTypeSymbol` to `FunctionPointerTypeSymbol` (preserving ABI & nullability),
    /// - converts core-library `System.ValueTuple` constructions to `TupleTypeSymbol` (whether or not
    ///   `[TupleElementNames]` is present, including 8+ `TRest` tuples and nested generic arguments), and
    /// - applies `[TupleElementNames]` in DFS pre-order when present.
    internal func ApplyMetadataTupleElementNames(
        imageSet ReferenceImageSet,
        type TypeSymbol,
        openLayout TypeSymbol?,
        names ImmutableArray[string?],
        context CompilationImportContext,
        preserveModifiers bool = false
    ) TypeSymbol {
        var position = 0
        return ApplyMetadataTupleElementNamesCore(
            imageSet,
            type,
            openLayout,
            names,
            &position,
            context,
            preserveModifiers
        )
    }

    private func ApplyMetadataTupleElementNamesCore(
        imageSet ReferenceImageSet,
        type TypeSymbol,
        openLayout TypeSymbol?,
        names ImmutableArray[string?],
        ref position int32,
        context CompilationImportContext,
        preserveModifiers bool = false
    ) TypeSymbol {
        var current = type
        var layout = openLayout
        if layout != nil {
            layout = MetadataModifiers.Strip(layout)
            if layout.TryGetStatedNullableUnderlying(out var layoutNullable) {
                layout = layoutNullable
            } else if layout is ConstructedMetadataTypeSymbol layoutNullCon &&
                ConversionMetadataHelpers.IsCoreLibrarySymbol(layoutNullCon.Definition) &&
                layoutNullCon.Definition.FullName == "System.Nullable`1" &&
                layoutNullCon.TypeArguments.Length == 1 {
                layout = layoutNullCon.TypeArguments[0]
            }
            if layout is TypeParameterSymbol {
                // Do not consume declaration tuple-name entries on an open type parameter slot,
                // but still normalize any ValueTuple / MetadataFunctionPointer / modifiers carried from the receiver.
                var unusedPosition = 0
                return ApplyMetadataTupleElementNamesCore(
                    imageSet,
                    current,
                    openLayout: nil,
                    ImmutableArray[string?].Empty,
                    &unusedPosition,
                    context,
                    preserveModifiers
                )
            }
        }
        if current is MetadataModifiedTypeSymbol modified {
            let applied = ApplyMetadataTupleElementNamesCore(
                imageSet,
                modified.Unmodified,
                layout,
                names,
                &position,
                context,
                preserveModifiers
            )
            if !preserveModifiers {
                // Adapt modified signatures (`ref readonly` modreq(InAttribute), `volatile` modreq(IsVolatile))
                // to the binder's semantic types (`ByRefTypeSymbol`, `List<(T X, T Y)>`) while raw metadata
                // signatures retain the modifiers separately for readonly-ref and ABI checks.
                return applied
            }
            return if object.ReferenceEquals(applied, modified.Unmodified) {
                current
            } else {
                context.GetModified(applied, modified.Modifiers)
            }
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let applied = ApplyMetadataTupleElementNamesCore(
                imageSet,
                nullableUnderlying,
                layout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(applied, nullableUnderlying) {
                current
            } else {
                cast[TypeSymbol](NullableTypeSymbol.Get(applied))
            }
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            let applied = ApplyMetadataTupleElementNamesCore(
                imageSet,
                platformUnderlying,
                layout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(applied, platformUnderlying) {
                current
            } else {
                PlatformTypeSymbol.Get(applied)
            }
        }
        if current is ByRefTypeSymbol byRef {
            let innerLayout = if layout is ByRefTypeSymbol layoutByRef {
                layoutByRef.PointeeType
            } else {
                default(TypeSymbol?)
            }
            let applied = ApplyMetadataTupleElementNamesCore(
                imageSet,
                byRef.PointeeType,
                innerLayout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(applied, byRef.PointeeType) {
                current
            } else {
                cast[TypeSymbol](ByRefTypeSymbol.Get(applied))
            }
        }
        if current is PointerTypeSymbol ptr {
            let innerLayout = if layout is PointerTypeSymbol layoutPtr {
                layoutPtr.PointeeType
            } else {
                default(TypeSymbol?)
            }
            let applied = ApplyMetadataTupleElementNamesCore(
                imageSet,
                ptr.PointeeType,
                innerLayout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(applied, ptr.PointeeType) {
                current
            } else {
                cast[TypeSymbol](PointerTypeSymbol.Get(applied))
            }
        }
        if current is MetadataFunctionPointerTypeSymbol mfp {
            return AdaptMetadataFunctionPointer(imageSet, mfp, layout, names, &position, context)
        }
        if current is ConstructedMetadataTypeSymbol vtCon && TryFlattenMetadataValueTuple(vtCon, out var flatElements) {
            current = TupleTypeSymbol.Get(flatElements)
        }
        if current is TupleTypeSymbol tuple {
            let hasNamesForTuple = !names.IsDefaultOrEmpty && position + tuple.Arity <= names.Length
            var elementNames = tuple.ElementNames
            if hasNamesForTuple {
                let nameBuilder = ImmutableArray.CreateBuilder[string?](tuple.Arity)
                for var i = 0; i < tuple.Arity; i++ {
                    nameBuilder.Add(names[position])
                    position++
                }
                elementNames = nameBuilder.MoveToImmutable()
            } else if !names.IsDefaultOrEmpty {
                position = names.Length
            }
            let elementLayouts = TryGetMetadataTupleElementLayouts(layout, tuple.Arity)
            let elements = ImmutableArray.CreateBuilder[TypeSymbol](tuple.Arity)
            var elementsChanged = false
            for var i = 0; i < tuple.Arity; i++ {
                if hasNamesForTuple && i > 0 && i % 7 == 0 {
                    position = Math.Min(names.Length, position + tuple.Arity - i)
                }
                let elemLayout = if !elementLayouts.IsDefault && i < elementLayouts.Length {
                    elementLayouts[i]
                } else {
                    default(TypeSymbol?)
                }
                let normalizedElem = ApplyMetadataTupleElementNamesCore(
                    imageSet,
                    tuple.ElementTypes[i],
                    elemLayout,
                    names,
                    &position,
                    context
                )
                elementsChanged |= !object.ReferenceEquals(normalizedElem, tuple.ElementTypes[i])
                elements.Add(normalizedElem)
            }
            if !hasNamesForTuple && !elementsChanged {
                return tuple
            }
            return if !elementNames.IsDefaultOrEmpty {
                TupleTypeSymbol.Get(elements.MoveToImmutable(), elementNames)
            } else {
                TupleTypeSymbol.Get(elements.MoveToImmutable())
            }
        }
        if current is MetadataArrayTypeSymbol metaArr {
            let elemLayout = if layout is MetadataArrayTypeSymbol layoutArr {
                layoutArr.ElementType
            } else {
                default(TypeSymbol?)
            }
            let appliedElem = ApplyMetadataTupleElementNamesCore(
                imageSet,
                metaArr.ElementType,
                elemLayout,
                names,
                &position,
                context
            )
            if object.ReferenceEquals(appliedElem, metaArr.ElementType) {
                return current
            }
            if imageSet.IsConsumerIndependent(appliedElem) {
                return if metaArr.IsVector {
                    imageSet.GetArray(appliedElem)
                } else {
                    imageSet.GetNonVectorArray(appliedElem)
                }
            }
            return if metaArr.IsVector {
                context.GetArray(appliedElem)
            } else {
                context.GetNonVectorArray(appliedElem)
            }
        }
        if current is SliceTypeSymbol slice {
            let elemLayout = if layout is MetadataArrayTypeSymbol layoutArr {
                layoutArr.ElementType
            } else if layout is SliceTypeSymbol layoutSlice {
                layoutSlice.ElementType
            } else {
                default(TypeSymbol?)
            }
            let appliedElem = ApplyMetadataTupleElementNamesCore(
                imageSet,
                slice.ElementType,
                elemLayout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(appliedElem, slice.ElementType) {
                current
            } else {
                cast[TypeSymbol](SliceTypeSymbol.Get(appliedElem))
            }
        }
        if current is RectangularArrayTypeSymbol rect {
            let elemLayout = if layout is RectangularArrayTypeSymbol layoutRect {
                layoutRect.ElementType
            } else {
                default(TypeSymbol?)
            }
            let appliedElem = ApplyMetadataTupleElementNamesCore(
                imageSet,
                rect.ElementType,
                elemLayout,
                names,
                &position,
                context
            )
            return if object.ReferenceEquals(appliedElem, rect.ElementType) {
                current
            } else {
                cast[TypeSymbol](RectangularArrayTypeSymbol.Get(appliedElem, rect.Rank))
            }
        }
        if current is ConstructedMetadataTypeSymbol con {
            let layoutArgs = if layout is ConstructedMetadataTypeSymbol layoutCon {
                layoutCon.TypeArguments
            } else {
                default(ImmutableArray[TypeSymbol])
            }
            let rebuiltArgs = ImmutableArray.CreateBuilder[TypeSymbol](con.TypeArguments.Length)
            var changed = false
            for var i = 0; i < con.TypeArguments.Length; i++ {
                let argLayout = if !layoutArgs.IsDefault && i < layoutArgs.Length {
                    layoutArgs[i]
                } else {
                    default(TypeSymbol?)
                }
                let appliedArg = ApplyMetadataTupleElementNamesCore(
                    imageSet,
                    con.TypeArguments[i],
                    argLayout,
                    names,
                    &position,
                    context
                )
                changed |= !object.ReferenceEquals(appliedArg, con.TypeArguments[i])
                rebuiltArgs.Add(appliedArg)
            }
            if !changed {
                return current
            }
            if MetadataTypeSubstitution.TryConstruct(
                imageSet,
                con.Definition,
                rebuiltArgs.MoveToImmutable(),
                out var rebuilt,
                context
            ) &&
                rebuilt != nil {
                return rebuilt
            }
            return current
        }
        if current is FunctionPointerTypeSymbol fnPtr {
            let retLayout = if layout is MetadataFunctionPointerTypeSymbol layoutMfp {
                layoutMfp.ReturnType
            } else if layout is FunctionPointerTypeSymbol layoutFp {
                layoutFp.ReturnType
            } else {
                default(TypeSymbol?)
            }
            let paramLayouts = if layout is MetadataFunctionPointerTypeSymbol layoutMfp {
                layoutMfp.ParameterTypes
            } else if layout is FunctionPointerTypeSymbol layoutFp {
                layoutFp.ParameterTypes
            } else {
                default(ImmutableArray[TypeSymbol])
            }
            let appliedRet = ApplyMetadataTupleElementNamesCore(
                imageSet,
                fnPtr.ReturnType,
                retLayout,
                names,
                &position,
                context
            )
            let appliedParams = ImmutableArray.CreateBuilder[TypeSymbol](fnPtr.ParameterTypes.Length)
            for var i = 0; i < fnPtr.ParameterTypes.Length; i++ {
                let pLayout = if !paramLayouts.IsDefault && i < paramLayouts.Length {
                    paramLayouts[i]
                } else {
                    default(TypeSymbol?)
                }
                appliedParams.Add(
                    ApplyMetadataTupleElementNamesCore(
                        imageSet,
                        fnPtr.ParameterTypes[i],
                        pLayout,
                        names,
                        &position,
                        context
                    )
                )
            }
            return fnPtr.WithSignature(appliedParams.MoveToImmutable(), appliedRet)
        }
        return current
    }

    private func AdaptMetadataFunctionPointer(
        imageSet ReferenceImageSet,
        fp MetadataFunctionPointerTypeSymbol,
        openLayout TypeSymbol?,
        names ImmutableArray[string?],
        ref position int32,
        context CompilationImportContext
    ) FunctionPointerTypeSymbol {
        let retLayout = if openLayout is MetadataFunctionPointerTypeSymbol layoutMfp {
            MetadataModifiers.Strip(layoutMfp.ReturnType)
        } else if openLayout is FunctionPointerTypeSymbol layoutFp {
            layoutFp.ReturnType
        } else {
            default(TypeSymbol?)
        }
        let paramLayouts = if openLayout is MetadataFunctionPointerTypeSymbol layoutMfp {
            layoutMfp.ParameterTypes
        } else if openLayout is FunctionPointerTypeSymbol layoutFp {
            layoutFp.ParameterTypes
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        // CLR [TupleElementNames] visits return type before parameters.
        let strippedReturn = MetadataModifiers.Strip(fp.ReturnType)
        let normalizedReturn = ApplyMetadataTupleElementNamesCore(
            imageSet,
            strippedReturn,
            retLayout,
            names,
            &position,
            context
        )
        let normalizedParams = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length)
        for var i = 0; i < fp.ParameterTypes.Length; i++ {
            let pLayout = if !paramLayouts.IsDefault && i < paramLayouts.Length {
                MetadataModifiers.Strip(paramLayouts[i])
            } else {
                default(TypeSymbol?)
            }
            normalizedParams.Add(
                ApplyMetadataTupleElementNamesCore(
                    imageSet,
                    MetadataModifiers.Strip(fp.ParameterTypes[i]),
                    pLayout,
                    names,
                    &position,
                    context
                )
            )
        }
        let paramArray = normalizedParams.MoveToImmutable()
        let cc = fp.Header.CallingConvention
        if cc == SignatureCallingConvention.Default {
            return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
                FunctionPointerTypeSymbol.GetManaged(paramArray, normalizedReturn),
                fp
            )
        }
        if cc == SignatureCallingConvention.CDecl {
            return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
                FunctionPointerTypeSymbol.Get(CallingConvention.Cdecl, paramArray, normalizedReturn),
                fp
            )
        }
        if cc == SignatureCallingConvention.StdCall {
            return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
                FunctionPointerTypeSymbol.Get(CallingConvention.StdCall, paramArray, normalizedReturn),
                fp
            )
        }
        if cc == SignatureCallingConvention.ThisCall {
            return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
                FunctionPointerTypeSymbol.Get(CallingConvention.ThisCall, paramArray, normalizedReturn),
                fp
            )
        }
        if cc == SignatureCallingConvention.FastCall {
            return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
                FunctionPointerTypeSymbol.Get(CallingConvention.FastCall, paramArray, normalizedReturn),
                fp
            )
        }
        let convMods = fp.UnmanagedConventions
        let shortNames = ImmutableArray.CreateBuilder[string](convMods.Length)
        let convClrTypes = ImmutableArray.CreateBuilder[Type](convMods.Length)
        const CallConvPrefix = "System.Runtime.CompilerServices.CallConv"
        for convSym in convMods {
            if MetadataTypeSymbolQueries.TryGetFullName(convSym, out var convFullName) && convFullName.StartsWith(
                CallConvPrefix,
                StringComparison.Ordinal
            ) {
                let shortName = convFullName.Substring(CallConvPrefix.Length)
                shortNames.Add(shortName)
                let resolvedClr = GetReflectionTypeOrNull(convSym) ?? typeof(object).Assembly.GetType(
                    convFullName,
                    throwOnError: false
                )
                if resolvedClr != nil {
                    convClrTypes.Add(resolvedClr)
                }
            }
        }
        return FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(
            FunctionPointerTypeSymbol.GetUnmanagedExtended(
                shortNames.ToImmutable(),
                convClrTypes.ToImmutable(),
                paramArray,
                normalizedReturn
            ),
            fp
        )
    }

    private func TryFlattenMetadataValueTuple(
        constructed ConstructedMetadataTypeSymbol,
        out elements ImmutableArray[TypeSymbol]
    ) bool {
        elements = default(ImmutableArray[TypeSymbol])
        if !ConversionMetadataHelpers.IsCoreLibrarySymbol(constructed.Definition) ||
            !constructed.Definition.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) ||
            constructed.TypeArguments.Length < 2 {
            return false
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        var current ConstructedMetadataTypeSymbol? = constructed
        var depth = 0
        var completed = false
        while current != nil && depth < MaxTypeWalkDepth {
            let args = current.TypeArguments
            if args.Length == 8 && current.Definition.FullName == "System.ValueTuple`8" {
                for var i = 0; i < 7; i++ {
                    builder.Add(args[i])
                }
                let rest = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(args[7])
                if rest is ConstructedMetadataTypeSymbol restCon && ConversionMetadataHelpers.IsCoreLibrarySymbol(
                    restCon.Definition
                ) &&
                    restCon.Definition.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
                    current = restCon
                    depth++
                    continue
                }
                if rest is TupleTypeSymbol restTuple {
                    for elem in restTuple.ElementTypes {
                        builder.Add(elem)
                    }
                    completed = true
                    break
                }
                // Non-canonical TRest (not a System.ValueTuple): retain the original metadata construction.
                return false
            }
            for arg in args {
                builder.Add(arg)
            }
            completed = true
            break
        }
        if !completed || builder.Count < 2 {
            return false
        }
        elements = builder.ToImmutable()
        return true
    }

    private func TryGetMetadataTupleElementLayouts(layout TypeSymbol?, arity int32) ImmutableArray[TypeSymbol] {
        if layout is ConstructedMetadataTypeSymbol con &&
            TryFlattenMetadataValueTuple(con, out var flat) &&
            flat.Length == arity {
            return flat
        }
        if layout is TupleTypeSymbol t && t.Arity == arity {
            return t.ElementTypes
        }
        return default(ImmutableArray[TypeSymbol])
    }

    /// Tells whether a handle-backed type satisfies a `new()` parameterless constructor constraint.
    internal func TryCheckMetadataDefaultConstructorConstraint(type TypeSymbol, out result bool) bool {
        if HasUnsupportedMetadataDefaultConstructorFeature(type) {
            result = false
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = HasPublicParameterlessConstructor(md)
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = HasPublicParameterlessConstructor(con.Definition)
            return true
        }
        result = false
        return false
    }

    private func HasPublicParameterlessConstructor(definition MetadataTypeSymbol) bool {
        if definition.IsInterface || definition.Kinds.IsAbstract {
            return false
        }
        for ctor in definition.Constructors {
            if (ctor.Flags & MethodAttributes.Static) == 0 &&
                (ctor.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                ctor.Signature.Parameters.IsEmpty {
                if CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(
                    ctor.Owner.Module,
                    ctor.Handle,
                    out _
                ) {
                    return false
                }
                return true
            }
        }
        return definition.Kinds.IsValueType
    }

    /// Tells whether a handle-backed type satisfies `where T : class` (reference type).
    internal func TryIsMetadataReferenceType(type TypeSymbol, out result bool) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = !md.Kinds.IsValueType
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = !con.Definition.Kinds.IsValueType
            return true
        }
        if bare is MetadataArrayTypeSymbol {
            result = true
            return true
        }
        result = false
        return false
    }

    /// Tells whether a handle-backed type satisfies `where T : struct` (non-nullable value type).
    internal func TryIsMetadataNonNullableValueType(type TypeSymbol, out result bool) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = md.Kinds.IsValueType &&
                !(ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName == "System.Nullable`1")
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = con.Definition.Kinds.IsValueType &&
                !(
                    ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                        con.Definition.FullName == "System.Nullable`1"
                )
            return true
        }
        result = false
        return false
    }

    private func GetLegacyOrNull(type TypeSymbol?) Type? -> if MetadataTypeSymbolQueries.TryGetLegacyClrType(
        type,
        out var clr
    ) {
        clr
    } else {
        nil
    }
}
