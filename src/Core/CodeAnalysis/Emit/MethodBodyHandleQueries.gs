// <copyright file="MethodBodyHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Reflection

/// Model-agnostic type and member queries for (cref:MethodBodyEmitter) over handle-backed
/// metadata symbols and legacy reflection symbols (ADR-0209 PR 6d-ii).
internal shared class MethodBodyHandleQueries {
    private const MaxTypeWalkDepth int32 = 64

    /// Unwraps custom modifiers, lazy nullability annotations, and platform wrappers while keeping
    /// every stated nullable wrapper intact.
    internal func UnwrapModifiersAndAnnotations(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            break
        }
        return current
    }

    /// Tells whether [`type`](paramref) or any nested wrapped type is a handle-backed metadata symbol.
    internal func ContainsHandleBackedMetadataSymbol(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if type is MetadataTypeSymbol or
            ConstructedMetadataTypeSymbol or
            MetadataArrayTypeSymbol or
            MetadataModifiedTypeSymbol or
            MetadataFunctionPointerTypeSymbol {
            return true
        }
        if type is EnumSymbol or TypeParameterSymbol {
            return false
        }
        var visited HashSet[TypeSymbol]? = nil
        return ContainsHandleBackedMetadataSymbolCore(type, ref visited)
    }

    /// Finds the first owning (cref:ReferenceImageSet) reachable from [`type`](paramref) or its wrapped types.
    internal func TryFindAnyOwnerImageSet(type TypeSymbol?, @NotNullWhen(true) out imageSet ReferenceImageSet?) bool {
        if type == nil {
            imageSet = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out imageSet) {
            return true
        }
        var visited HashSet[TypeSymbol]? = nil
        return TryFindAnyOwnerImageSetCore(type, ref visited, out imageSet)
    }

    private func TryFindAnyOwnerImageSetCore(
        type TypeSymbol?,
        ref visited HashSet[TypeSymbol]?,
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        if type == nil {
            imageSet = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out imageSet) {
            return true
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TryFindAnyOwnerImageSetCore(annotatedBase, ref visited, out imageSet)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TryFindAnyOwnerImageSetCore(platformUnderlying, ref visited, out imageSet)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return TryFindAnyOwnerImageSetCore(nullableUnderlying, ref visited, out imageSet)
        }
        let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        visited = seen
        if !seen.Add(type) {
            imageSet = nil
            return false
        }
        for wrapped in TypeSymbol.GetWrappedTypes(type) {
            if TryFindAnyOwnerImageSetCore(wrapped, ref visited, out imageSet) {
                return true
            }
        }
        imageSet = nil
        return false
    }

    private func ContainsHandleBackedMetadataSymbolCore(type TypeSymbol?, ref visited HashSet[TypeSymbol]?) bool {
        if type == nil {
            return false
        }
        if type is MetadataTypeSymbol or
            ConstructedMetadataTypeSymbol or
            MetadataArrayTypeSymbol or
            MetadataModifiedTypeSymbol or
            MetadataFunctionPointerTypeSymbol {
            return true
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return ContainsHandleBackedMetadataSymbolCore(annotatedBase, ref visited)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return ContainsHandleBackedMetadataSymbolCore(platformUnderlying, ref visited)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return ContainsHandleBackedMetadataSymbolCore(nullableUnderlying, ref visited)
        }
        let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        visited = seen
        if !seen.Add(type) {
            return false
        }
        for wrapped in TypeSymbol.GetWrappedTypes(type) {
            if ContainsHandleBackedMetadataSymbolCore(wrapped, ref visited) {
                return true
            }
        }
        return false
    }

    /// Tells whether [`type`](paramref) has a value-type CLR representation across handle-backed,
    /// source, wrapper, and legacy symbol shapes.
    internal func IsValueType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return IsValueType(nullableUnderlying)
        }
        if current is TupleTypeSymbol {
            return true
        }
        if current is EnumSymbol {
            return true
        }
        if current is StructSymbol s {
            return !s.IsClass
        }
        if current is TypeParameterSymbol tp {
            return tp.HasValueTypeConstraint
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsValueType
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsValueType
        }
        if current is MetadataArrayTypeSymbol or PointerTypeSymbol {
            return false
        }
        if current is MetadataFunctionPointerTypeSymbol {
            return true
        }
        return ReflectionMetadataEmitter.IsValueTypeSymbol(current)
    }

    /// Tells whether [`type`](paramref) denotes `System.ValueType` or `System.Enum`.
    internal func IsValueTypeOrEnumBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metadataType {
            return metadataType
                .Module
                .Set
                .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.ValueType) ||
                metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Enum)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return clr.IsSameAs(typeof(ValueType)) || clr.IsSameAs(typeof(Enum))
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an interface target across source, handle-backed, and legacy symbols.
    internal func IsInterfaceTargetType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        return MetadataTypeSymbolQueries.IsImportedInterface(type) || Conversion.IsInterfaceLikeType(
            type.StripToBareShape()
        )
    }

    /// Tells whether boxing a value type is required when converting to [`type`](paramref).
    internal func IsBoxingReferenceTarget(type TypeSymbol?) bool -> MetadataTypeSymbolQueries.IsObjectType(type) ||
        IsInterfaceTargetType(type) ||
        IsValueTypeOrEnumBase(type)

    /// Tells whether [`type`](paramref) denotes `System.Delegate` or `System.MulticastDelegate`.
    internal func IsSystemDelegateBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metadataType {
            return metadataType
                .Module
                .Set
                .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Delegate) ||
                metadataType
                .Module
                .Set
                .IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.MulticastDelegate) ||
                (
                metadataType.Module.IsCoreLibrary &&
                    (
                    string.Equals(metadataType.FullName, "System.Delegate", StringComparison.Ordinal) || string.Equals(
                        metadataType.FullName,
                        "System.MulticastDelegate",
                        StringComparison.Ordinal
                    )
                )
            )
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            let fullName = clr.FullName
            return string.Equals(fullName, "System.Delegate", StringComparison.Ordinal) || string.Equals(
                fullName,
                "System.MulticastDelegate",
                StringComparison.Ordinal
            )
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a handle-backed delegate type (`MetadataTypeSymbol` or constructed).
    internal func IsHandleBackedDelegateType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return switch bare {
            case md is MetadataTypeSymbol: md.Kinds.IsDelegate
            case cmd is ConstructedMetadataTypeSymbol: cmd.Definition.Kinds.IsDelegate
            default: false
        }
    }

    /// Tells whether [`candidate`](paramref) is the exact handle-backed core BCL natural
    /// `System.Action` / `System.Action`N` / `System.Func`N` delegate type that [`fnType`](paramref)
    /// materializes as, so converting an already-materialized function value preserves reference
    /// identity without allocating a wrapper delegate.
    internal func IsSameNaturalDelegateType(fnType FunctionTypeSymbol, candidate TypeSymbol?) bool {
        let arity = fnType.ParameterTypes.Length
        if arity > 16 {
            return false
        }
        let bare = UnwrapModifiersAndAnnotations(candidate)?.StripReferenceNullability()
        if bare == nil {
            return false
        }
        let isVoid = FunctionTypeSymbol.IsVoidReturn(fnType.ReturnType)
        if isVoid && arity == 0 {
            return bare is MetadataTypeSymbol md && IsCoreBclAssemblyIdentity(md.Module.Identity) && string.Equals(
                md.FullName,
                "System.Action",
                StringComparison.Ordinal
            )
        }
        if bare is not ConstructedMetadataTypeSymbol constructed {
            return false
        }
        let def = constructed.Definition
        if !IsCoreBclAssemblyIdentity(def.Module.Identity) {
            return false
        }
        let expectedName = if isVoid {
            "System.Action`" + arity.ToString(CultureInfo.InvariantCulture)
        } else {
            "System.Func`" + (arity + 1).ToString(CultureInfo.InvariantCulture)
        }
        let expectedArgCount = if isVoid {
            arity
        } else {
            arity + 1
        }
        if !string.Equals(def.FullName, expectedName, StringComparison.Ordinal) ||
            constructed.TypeArguments.Length != expectedArgCount {
            return false
        }
        for var i = 0; i < arity; i++ {
            if !AreSameRuntimeType(fnType.ParameterTypes[i], constructed.TypeArguments[i]) {
                return false
            }
        }
        if !isVoid && !AreSameRuntimeType(fnType.ReturnType, constructed.TypeArguments[arity]) {
            return false
        }
        return true
    }

    /// Tells whether [`type`](paramref) is an imported delegate type (handle-backed or legacy).
    internal func IsImportedDelegateType(type TypeSymbol?) bool {
        if IsHandleBackedDelegateType(type) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && ClrTypeUtilities.IsDelegateType(clr)
    }

    /// Tells whether [`type`](paramref) is any delegate or structural function type.
    internal func IsAnyDelegateType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is FunctionTypeSymbol or DelegateTypeSymbol {
            return true
        }
        return IsImportedDelegateType(bare)
    }

    /// Tells whether [`type`](paramref) is a legacy constructed imported delegate with symbolic type arguments.
    internal func IsConstructedLegacyDelegate(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return bare is ImportedTypeSymbol imp &&
            imp.OpenDefinition != nil &&
            imp.HasSubstitutableTypeArgument &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) && ClrTypeUtilities.IsDelegateType(
            impClr
        )
    }

    /// Tells whether [`type`](paramref) is a non-value imported or built-in reference type.
    internal func IsImportedReferenceType(type TypeSymbol?) bool {
        if type == nil || IsValueType(type) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return !clr.IsValueType
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a non-array imported reference type for `IsReferenceCompatible`.
    internal func IsImportedNonArrayReferenceType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is ImportedTypeSymbol importedReference {
            return importedReference.OpenDefinition?.IsValueType == false ||
                (
                importedReference.OpenDefinition == nil && MetadataTypeSymbolQueries.TryGetLegacyClrType(
                    importedReference,
                    out var clr
                ) &&
                    !clr.IsValueType &&
                    !clr.IsArray
            )
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an array type across G# and imported representations.
    internal func IsArrayType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol or MetadataArrayTypeSymbol {
            return true
        }
        return bare is ImportedTypeSymbol && MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            clr.IsArray
    }

    /// Tells whether [`type`](paramref) is a single-dimensional zero-based (vector) array.
    internal func IsSzArrayType(type TypeSymbol?) bool {
        let coreType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if coreType == nil {
            return false
        }
        if coreType is ArrayTypeSymbol or SliceTypeSymbol {
            return true
        }
        if coreType is MetadataArrayTypeSymbol mdArray {
            return mdArray.IsVector
        }
        if coreType is RectangularArrayTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(coreType, out var clr) && clr.IsArray && clr.IsSZArray
    }

    /// Extracts the array element type, rank, and vector flag when [`type`](paramref) is an array.
    internal func TryGetArrayShape(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?,
        out rank int32,
        out isVector bool
    ) bool {
        let coreType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if coreType is ArrayTypeSymbol arr {
            elementType = arr.ElementType
            rank = 1
            isVector = true
            return true
        }
        if coreType is SliceTypeSymbol slice {
            elementType = slice.ElementType
            rank = 1
            isVector = true
            return true
        }
        if coreType is RectangularArrayTypeSymbol rect {
            elementType = rect.ElementType
            rank = rect.Rank
            isVector = false
            return true
        }
        if coreType is MetadataArrayTypeSymbol mdArray {
            elementType = mdArray.ElementType
            rank = 1
            isVector = mdArray.IsVector
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(coreType, out var clr) &&
            clr.IsArray &&
            clr.GetElementType() is {} elemClr {
            elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
            rank = clr.GetArrayRank()
            isVector = clr.IsSZArray
            return true
        }
        elementType = nil
        rank = 0
        isVector = false
        return false
    }

    /// Tells whether [`type`](paramref) is a reference-type array element requiring `ldelem.ref`/`stelem.ref`.
    internal func IsReferenceTypeElement(elementType TypeSymbol?) bool {
        if elementType == nil {
            return false
        }
        if MetadataTypeSymbolQueries.IsObjectType(elementType) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(elementType)
        if bare == nil {
            return false
        }
        if bare is PointerTypeSymbol or
            FunctionPointerTypeSymbol or
            MetadataFunctionPointerTypeSymbol or
            ByRefTypeSymbol or
            TypeParameterSymbol {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return !cmd.Definition.Kinds.IsValueType
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(elementType, out var clr) {
            return !clr.IsValueType && !clr.IsPointer && !clr.IsByRef && !clr.IsGenericParameter
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an element-independent base class or interface of all CLR arrays.
    internal func IsArraySupertype(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if MetadataTypeSymbolQueries.IsObjectType(bare) {
            return true
        }
        if bare is MetadataTypeSymbol md {
            if md.Module.Set.IsWellKnown(md.Module, md.Handle, SpecialType.Array) {
                return true
            }
            if !md.Module.IsCoreLibrary {
                return false
            }
            return IsArraySupertypeFullName(md.FullName)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return clr.IsSameAs(typeof(object)) || clr.IsSameAs(typeof(Array)) || clr.IsSameAs(typeof(IEnumerable)) ||
                clr.IsSameAs(typeof(ICollection)) || clr.IsSameAs(typeof(IList)) || clr.IsSameAs(typeof(ICloneable)) ||
                clr.IsSameAs(typeof(IStructuralComparable)) || clr.IsSameAs(typeof(IStructuralEquatable))
        }
        return false
    }

    private func IsArraySupertypeFullName(fullName string) bool -> string.Equals(
        fullName,
        "System.Array",
        StringComparison.Ordinal
    ) ||
        string.Equals(fullName, "System.Collections.IEnumerable", StringComparison.Ordinal) || string.Equals(
        fullName,
        "System.Collections.ICollection",
        StringComparison.Ordinal
    ) ||
        string.Equals(fullName, "System.Collections.IList", StringComparison.Ordinal) || string.Equals(
        fullName,
        "System.ICloneable",
        StringComparison.Ordinal
    ) ||
        string.Equals(fullName, "System.Collections.IStructuralComparable", StringComparison.Ordinal) || string.Equals(
        fullName,
        "System.Collections.IStructuralEquatable",
        StringComparison.Ordinal
    )

    /// Returns the built-in primitive (cref:SpecialType) of [`type`](paramref), or `SpecialType.None`.
    /// Never unwraps value-type `Nullable<V>` and never matches enums.
    internal func TryGetBuiltInPrimitiveSpecialType(type TypeSymbol?) SpecialType {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil || bare.IsStatedNullable {
            return SpecialType.None
        }
        let direct = MetadataStructLayout.GetBuiltInSpecialType(bare)
        if direct != SpecialType.None {
            return direct
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return MapLegacyPrimitiveClrToSpecialType(clr)
        }
        return SpecialType.None
    }

    private func MapLegacyPrimitiveClrToSpecialType(clr Type) SpecialType {
        if clr.IsSameAs(typeof(bool)) {
            return SpecialType.Boolean
        }
        if clr.IsSameAs(typeof(char)) {
            return SpecialType.Char
        }
        if clr.IsSameAs(typeof(int8)) {
            return SpecialType.SByte
        }
        if clr.IsSameAs(typeof(uint8)) {
            return SpecialType.Byte
        }
        if clr.IsSameAs(typeof(int16)) {
            return SpecialType.Int16
        }
        if clr.IsSameAs(typeof(uint16)) {
            return SpecialType.UInt16
        }
        if clr.IsSameAs(typeof(int32)) {
            return SpecialType.Int32
        }
        if clr.IsSameAs(typeof(uint32)) {
            return SpecialType.UInt32
        }
        if clr.IsSameAs(typeof(int64)) {
            return SpecialType.Int64
        }
        if clr.IsSameAs(typeof(uint64)) {
            return SpecialType.UInt64
        }
        if clr.IsSameAs(typeof(nint)) {
            return SpecialType.IntPtr
        }
        if clr.IsSameAs(typeof(nuint)) {
            return SpecialType.UIntPtr
        }
        if clr.IsSameAs(typeof(float32)) {
            return SpecialType.Single
        }
        if clr.IsSameAs(typeof(float64)) {
            return SpecialType.Double
        }
        if clr.IsSameAs(typeof(decimal)) {
            return SpecialType.Decimal
        }
        if clr.IsSameAs(typeof(string)) {
            return SpecialType.String
        }
        return SpecialType.None
    }

    /// Tells whether [`type`](paramref) denotes `System.String`.
    internal func IsStringType(type TypeSymbol?) bool -> TryGetBuiltInPrimitiveSpecialType(type) == SpecialType.String

    /// Tells whether [`type`](paramref) denotes `System.Char`.
    internal func IsCharType(type TypeSymbol?) bool -> TryGetBuiltInPrimitiveSpecialType(type) == SpecialType.Char

    /// Extracts the numeric (cref:SpecialType) when [`type`](paramref) is one of the 14 CLR numeric primitives.
    internal func TryGetNumericSpecialType(type TypeSymbol?, out special SpecialType) bool {
        let candidate = TryGetBuiltInPrimitiveSpecialType(type)
        if IsNumericSpecialType(candidate) {
            special = candidate
            return true
        }
        special = SpecialType.None
        return false
    }

    internal func IsNumericSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.SByte,
        SpecialType.Byte,
        SpecialType.Int16,
        SpecialType.UInt16,
        SpecialType.Int32,
        SpecialType.UInt32,
        SpecialType.Int64,
        SpecialType.UInt64,
        SpecialType.IntPtr,
        SpecialType.UIntPtr,
        SpecialType.Single,
        SpecialType.Double,
        SpecialType.Decimal,
        SpecialType.Char: true
        default: false
    }

    internal func IsUnsignedSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.Byte,
        SpecialType.UInt16,
        SpecialType.UInt32,
        SpecialType.UInt64,
        SpecialType.UIntPtr,
        SpecialType.Char: true
        default: false
    }

    internal func Is32BitOrSmallerSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.SByte,
        SpecialType.Byte,
        SpecialType.Int16,
        SpecialType.UInt16,
        SpecialType.Int32,
        SpecialType.UInt32,
        SpecialType.Char,
        SpecialType.Boolean: true
        default: false
    }

    /// Maps a numeric (cref:SpecialType) to its host reflection (cref:Type) for `System.Decimal` operator lookup.
    internal func TryGetHostNumericType(special SpecialType, @NotNullWhen(true) out hostType Type?) bool {
        hostType = switch special {
            case SpecialType.SByte: typeof(int8)
            case SpecialType.Byte: typeof(uint8)
            case SpecialType.Int16: typeof(int16)
            case SpecialType.UInt16: typeof(uint16)
            case SpecialType.Int32: typeof(int32)
            case SpecialType.UInt32: typeof(uint32)
            case SpecialType.Int64: typeof(int64)
            case SpecialType.UInt64: typeof(uint64)
            case SpecialType.IntPtr: typeof(nint)
            case SpecialType.UIntPtr: typeof(nuint)
            case SpecialType.Single: typeof(float32)
            case SpecialType.Double: typeof(float64)
            case SpecialType.Decimal: typeof(decimal)
            case SpecialType.Char: typeof(char)
            default: default(Type?)
        }
        return hostType != nil
    }

    /// Returns the underlying primitive (cref:TypeSymbol) when [`type`](paramref) is a source,
    /// handle-backed, or legacy enum.
    internal func GetEnumUnderlyingTypeSymbol(type TypeSymbol?) TypeSymbol? {
        let bare = UnwrapModifiersAndAnnotations(type)
        if bare == nil || bare.IsStatedNullable {
            return nil
        }
        if bare is EnumSymbol enumSym {
            return enumSym.UnderlyingType
        }
        if TryGetMetadataDefinition(bare, out var md) && md.Kinds.IsEnum {
            if LayoutHostTypes.TryGetEnumUnderlyingType(md, out var mdUnderlying) {
                return mdUnderlying
            }
            return nil
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clrType) &&
            clrType.GetEnumUnderlyingTypeSafe() is {} underlying {
            return TypeSymbol.FromClrTypeWithoutNullability(underlying, NullabilityFreeReason.TypeStructure)
        }
        return nil
    }

    /// Extracts the underlying (cref:SpecialType) when [`type`](paramref) is an enum.
    internal func TryGetEnumUnderlyingSpecialType(type TypeSymbol?, out special SpecialType) bool {
        if GetEnumUnderlyingTypeSymbol(type) is {} underlying {
            special = TryGetBuiltInPrimitiveSpecialType(underlying)
            return special != SpecialType.None
        }
        special = SpecialType.None
        return false
    }

    /// Compares two type symbols for runtime type identity across handle-backed and legacy models.
    /// Never equates `Nullable<V>` with `V` and preserves assembly identity for handle-backed types.
    internal func AreSameRuntimeType(left TypeSymbol?, right TypeSymbol?) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        let leftBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
        let rightBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
        if leftBare == nil || rightBare == nil {
            return false
        }
        if object.ReferenceEquals(leftBare, rightBare) {
            return true
        }
        let leftNullable = leftBare.TryGetStatedNullableUnderlying(out var leftInner) && IsValueType(leftInner)
        let rightNullable = rightBare.TryGetStatedNullableUnderlying(out var rightInner) && IsValueType(rightInner)
        if leftNullable != rightNullable {
            return false
        }
        if leftNullable && rightNullable {
            return AreSameRuntimeType(leftInner, rightInner)
        }
        let leftRuntime = leftBare.StripReferenceNullability()
        let rightRuntime = rightBare.StripReferenceNullability()
        if object.ReferenceEquals(leftRuntime, rightRuntime) {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(leftRuntime, out var leftSet) {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(leftSet, leftRuntime)
            return MetadataAssignability.AreStructurallyEqual(leftSet, leftRuntime, rightRuntime, context)
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(rightRuntime, out var rightSet) {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(rightSet, rightRuntime)
            return MetadataAssignability.AreStructurallyEqual(rightSet, leftRuntime, rightRuntime, context)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(leftRuntime, out var leftClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(rightRuntime, out var rightClr) {
            return ClrTypeUtilities.AreSame(leftClr, rightClr)
        }
        return false
    }

    /// Tells whether two constructed generic reference types denote the same closed CLR shape.
    internal func SameClosedReferenceShape(a TypeSymbol?, b TypeSymbol?) bool {
        let aBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(a)
        let bBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(b)
        if aBare == nil || bBare == nil || IsValueType(aBare) || IsValueType(bBare) {
            return false
        }
        if aBare is ConstructedMetadataTypeSymbol aCon && bBare is ConstructedMetadataTypeSymbol bCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(aCon.Definition, bCon.Definition) ||
                aCon.TypeArguments.Length != bCon.TypeArguments.Length {
                return false
            }
            for var i = 0; i < aCon.TypeArguments.Length; i++ {
                if !AreSameRuntimeType(aCon.TypeArguments[i], bCon.TypeArguments[i]) {
                    return false
                }
            }
            return true
        }
        if !TryGetLegacyClosedReferenceShape(aBare, out var aDef, out var aArgs) ||
            !TryGetLegacyClosedReferenceShape(bBare, out var bDef, out var bArgs) {
            return false
        }
        if !aDef.IsSameAs(bDef) || aArgs.Length != bArgs.Length {
            return false
        }
        for var i = 0; i < aArgs.Length; i++ {
            if aArgs[i] == nil || bArgs[i] == nil || !aArgs[i].IsSameAs(bArgs[i]) {
                return false
            }
        }
        return true
    }

    private func TryGetLegacyClosedReferenceShape(
        type TypeSymbol?,
        @NotNullWhen(true) out definition Type?,
        @NotNullWhen(true) out args[]?Type
    ) bool {
        definition = nil
        args = nil
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) || !clr.IsGenericType || clr.IsValueType {
            return false
        }
        definition = clr.GetGenericTypeDefinition()
        if type is ImportedTypeSymbol imported &&
            !imported.TypeArguments.IsDefaultOrEmpty &&
            imported.TypeArguments.Length == clr.GetGenericArguments().Length {
            let symbolicArgs = [imported.TypeArguments.Length]Type
            for var i = 0; i < symbolicArgs.Length; i++ {
                if !MetadataTypeSymbolQueries.TryGetLegacyClrType(imported.TypeArguments[i], out var argClr) {
                    return false
                }
                symbolicArgs[i] = argClr
            }
            args = symbolicArgs
            return true
        }
        args = clr.GetGenericArguments()
        return true
    }

    /// Tells whether reference type [`source`](paramref) widens to [`target`](paramref) via base
    /// class or interface assignability across handle-backed and legacy symbols.
    internal func IsReferenceOrInterfaceAssignable(source TypeSymbol?, target TypeSymbol?) bool {
        let src = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        let dst = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(target)
        if src == nil || dst == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(src, out var imageSet) ||
            MetadataTypeSymbolQueries.TryGetOwnerImageSet(dst, out imageSet) {
            if IsValueType(src) || IsValueType(dst) {
                return false
            }
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, src)
            return MetadataAssignability.IsAssignableTo(imageSet, src, dst, context)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(src, out var srcClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(dst, out var dstClr) {
            if !srcClr.IsValueType && !dstClr.IsValueType && ClrTypeUtilities.IsAssignableByName(dstClr, srcClr) {
                return true
            }
            if dstClr.IsInterface && ClrTypeUtilities.ImplementsInterfaceByName(srcClr, dstClr) {
                return true
            }
        }
        return false
    }

    /// Tells whether [`symbol`](paramref) matches [`reflectionType`](paramref) by assembly/type identity.
    internal func MatchesReflectionType(
        symbol TypeSymbol?,
        reflectionType Type,
        references ReferenceResolver? = nil
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) {
            return ClrTypeUtilities.AreSame(legacyClr, reflectionType)
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(bare, references, out var bridgedClr) {
            return ClrTypeUtilities.AreSame(bridgedClr, reflectionType)
        }
        return false
    }

    /// Tells whether [`symbol`](paramref) is a generic type whose open definition matches [`openReflectionType`](paramref).
    internal func MatchesOpenGenericDefinition(
        symbol TypeSymbol?,
        openReflectionType Type?,
        references ReferenceResolver? = nil
    ) bool {
        if openReflectionType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare is ImportedTypeSymbol{OpenDefinition: {} sourceOpen} {
            return ClrTypeUtilities.AreSame(sourceOpen, openReflectionType)
        }
        if bare is ConstructedMetadataTypeSymbol constructed &&
            MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
            constructed.Definition,
            references,
            out var resolvedDef
        ) {
            return ClrTypeUtilities.AreSame(resolvedDef, openReflectionType)
        }
        return false
    }

    /// Classifies the eight core-BCL awaitable types with specialized `AsyncHelpers.Await` overloads
    /// for handle-backed metadata symbols without touching `System.Type` (ADR-0232 D4).
    internal func TryClassifyHandleBackedRuntimeAwaitable(
        type TypeSymbol?,
        capabilities RuntimeAsyncCapabilities?,
        out kind MethodBodyEmitter.SpecializedRuntimeAwaitKind
    ) bool {
        kind = default(MethodBodyEmitter.SpecializedRuntimeAwaitKind)
        if type == nil || capabilities == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !IsCoreBclAssemblyIdentity(def.Module.Identity) {
                return false
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.Task`1", StringComparison.Ordinal) &&
                capabilities.AwaitGenericTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericTask
                return true
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.ValueTask`1", StringComparison.Ordinal) &&
                capabilities.AwaitGenericValueTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericValueTask
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitGenericConfiguredTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericConfiguredTaskAwaitable
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitGenericConfiguredValueTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.GenericConfiguredValueTaskAwaitable
                return true
            }
            return false
        }
        if bare is MetadataTypeSymbol def {
            if !IsCoreBclAssemblyIdentity(def.Module.Identity) {
                return false
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.Task", StringComparison.Ordinal) &&
                capabilities.AwaitTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.Task
                return true
            }
            if string.Equals(def.FullName, "System.Threading.Tasks.ValueTask", StringComparison.Ordinal) &&
                capabilities.AwaitValueTask != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ValueTask
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredTaskAwaitable",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitConfiguredTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ConfiguredTaskAwaitable
                return true
            }
            if string.Equals(
                def.FullName,
                "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable",
                StringComparison.Ordinal
            ) &&
                capabilities.AwaitConfiguredValueTaskAwaitable != nil {
                kind = MethodBodyEmitter.SpecializedRuntimeAwaitKind.ConfiguredValueTaskAwaitable
                return true
            }
        }
        return false
    }

    private func IsCoreBclAssemblyIdentity(identity AssemblyIdentity) bool {
        let simpleName = identity.Name
        if !string.Equals(simpleName, "System.Runtime", StringComparison.OrdinalIgnoreCase) && !string.Equals(
            simpleName,
            "System.Private.CoreLib",
            StringComparison.OrdinalIgnoreCase
        ) &&
            !string.Equals(simpleName, "System.Threading.Tasks", StringComparison.OrdinalIgnoreCase) && !string.Equals(
            simpleName,
            "mscorlib",
            StringComparison.OrdinalIgnoreCase
        ) {
            return false
        }
        let token = identity.PublicKeyToken
        if token.IsDefault || token.Length != 8 {
            return false
        }
        return MatchesPublicKeyToken(token, 0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A) ||
            MatchesPublicKeyToken(token, 0x7C, 0xEC, 0x85, 0xD7, 0xBE, 0xA7, 0x79, 0x8E) ||
            MatchesPublicKeyToken(token, 0xB7, 0x7A, 0x5C, 0x56, 0x19, 0x34, 0xE0, 0x89)
    }

    private func MatchesPublicKeyToken(
        token ImmutableArray[uint8],
        b0 uint8,
        b1 uint8,
        b2 uint8,
        b3 uint8,
        b4 uint8,
        b5 uint8,
        b6 uint8,
        b7 uint8
    ) bool -> token[0] == b0 &&
        token[1] == b1 &&
        token[2] == b2 &&
        token[3] == b3 &&
        token[4] == b4 &&
        token[5] == b5 &&
        token[6] == b6 &&
        token[7] == b7

    /// Extracts the underlying (cref:MetadataTypeSymbol) definition for a handle-backed type or construction.
    internal func TryGetMetadataDefinition(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            definition = md
            return true
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            definition = cmd.Definition
            return true
        }
        definition = nil
        return false
    }

    /// Finds a handle-backed method by name and optional parameter count, walking base types when inherited.
    internal func TryFindMetadataMethod(
        type TypeSymbol?,
        name string,
        paramCount int32,
        requirePublicInstance bool,
        @NotNullWhen(true) out method MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(type, out var current) {
            method = nil
            return false
        }
        var depth = 0
        while current != nil && depth < MaxTypeWalkDepth {
            for candidate in current.GetMethods(name) {
                let isPublic = (candidate.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                let isStatic = (candidate.Flags & MethodAttributes.Static) != 0
                if requirePublicInstance && (!isPublic || isStatic) {
                    continue
                }
                if paramCount >= 0 && candidate.Signature.Parameters.Length != paramCount {
                    continue
                }
                method = candidate
                return true
            }
            if current.BaseDefinition is {} baseResolved &&
                current.Module.Set.GetTypeSymbol(baseResolved) is {} baseDef {
                current = baseDef
                depth++
            } else {
                break
            }
        }
        method = nil
        return false
    }

    /// Finds the canonical `(object, IntPtr)` constructor on a handle-backed delegate type.
    internal func TryFindMetadataDelegateCtor(
        delegateType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(delegateType, out var def) || !def.Kinds.IsDelegate {
            ctor = nil
            return false
        }
        for candidate in def.Constructors {
            if candidate.Signature.Parameters.Length == 2 {
                ctor = candidate
                return true
            }
        }
        ctor = nil
        return false
    }

    /// Finds the `(void*, int32)` constructor on a handle-backed `Span<T>` / `ReadOnlySpan<T>` type.
    internal func TryFindMetadataSpanPointerCtor(
        spanType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?
    ) bool {
        if !TryGetMetadataDefinition(spanType, out var def) {
            ctor = nil
            return false
        }
        for candidate in def.Constructors {
            let parameters = candidate.Signature.Parameters
            if parameters.Length != 2 {
                continue
            }
            if parameters[0].Type is PointerTypeSymbol ptr && MetadataTypeSymbolQueries.IsVoidType(ptr.PointeeType) &&
                TryGetBuiltInPrimitiveSpecialType(parameters[1].Type) == SpecialType.Int32 {
                ctor = candidate
                return true
            }
        }
        ctor = nil
        return false
    }

    /// Finds the `(char[])` constructor on handle-backed `System.String`, resolving `System.String`
    /// from [`sourceType`](paramref)'s image set when [`stringType`](paramref) is built-in `TypeSymbol.String`.
    internal func TryFindMetadataStringCharArrayCtor(
        stringType TypeSymbol?,
        sourceType TypeSymbol?,
        @NotNullWhen(true) out ctor MetadataMethodSymbol?,
        @NotNullWhen(true) out ownerType MetadataTypeSymbol?
    ) bool {
        var def MetadataTypeSymbol? = nil
        if TryGetMetadataDefinition(stringType, out var directDef) {
            def = directDef
        } else if TryFindAnyOwnerImageSet(sourceType, out var imageSet) {
            let resolved = imageSet.WellKnown.TryGet("System.String") ?? imageSet.TryResolveVisibleName(
                "System.String",
                false
            )
            if resolved != nil {
                def = imageSet.GetTypeSymbol(resolved)
            }
        }
        if def == nil {
            ctor = nil
            ownerType = nil
            return false
        }
        for candidate in def.Constructors {
            let parameters = candidate.Signature.Parameters
            if parameters.Length != 1 {
                continue
            }
            if TryGetArrayShape(parameters[0].Type, out var elem, out _, out var isVector) &&
                isVector &&
                IsCharType(elem) {
                ctor = candidate
                ownerType = def
                return true
            }
        }
        ctor = nil
        ownerType = nil
        return false
    }

    /// Finds a single-type-parameter generic method by name on `System.Runtime.CompilerServices.Unsafe`.
    internal func TryFindMetadataUnsafeGenericMethod(
        imageSet ReferenceImageSet,
        methodName string,
        @NotNullWhen(true) out method MetadataMethodSymbol?
    ) bool {
        let resolved = imageSet.WellKnown.TryGet("System.Runtime.CompilerServices.Unsafe") ??
            imageSet.TryResolveVisibleName("System.Runtime.CompilerServices.Unsafe", false)
        if resolved == nil || imageSet.GetTypeSymbol(resolved) is not{} unsafeDef {
            method = nil
            return false
        }
        for candidate in unsafeDef.GetMethods(methodName) {
            if (candidate.Flags & MethodAttributes.Static) != 0 && candidate.GenericParameters.Parameters.Length == 1 {
                method = candidate
                return true
            }
        }
        method = nil
        return false
    }

    /// Resolves a user-defined `op_Implicit` / `op_Explicit` conversion operator on handle-backed
    /// [`from`](paramref) or [`to`](paramref) types with full generic substitution, preserving
    /// `ClrOperatorResolution.ResolveConversionUncached`'s two-pass precedence (all `op_Implicit`
    /// on source then target before any `op_Explicit`).
    internal func TryResolveHandleBackedConversionOperator(
        from TypeSymbol,
        to TypeSymbol,
        allowExplicit bool,
        context CompilationImportContext?,
        @NotNullWhen(true) out method MetadataMethodSymbol?,
        @NotNullWhen(true) out declaringOwner TypeSymbol?
    ) bool {
        let fromOwner = UnwrapValueNullableOwner(from)
        let toOwner = UnwrapValueNullableOwner(to)
        // Pass 1: implicits on source then target.
        if fromOwner != nil &&
            TryFindConversionOperatorOnOwner(
            fromOwner,
            "op_Implicit",
            from,
            to,
            context,
            out method,
            out declaringOwner
        ) {
            return true
        }
        if toOwner != nil &&
            TryFindConversionOperatorOnOwner(
            toOwner,
            "op_Implicit",
            from,
            to,
            context,
            out method,
            out declaringOwner
        ) {
            return true
        }
        if !allowExplicit {
            method = nil
            declaringOwner = nil
            return false
        }
        // Pass 2: explicits on source then target.
        if fromOwner != nil &&
            TryFindConversionOperatorOnOwner(
            fromOwner,
            "op_Explicit",
            from,
            to,
            context,
            out method,
            out declaringOwner
        ) {
            return true
        }
        if toOwner != nil &&
            TryFindConversionOperatorOnOwner(
            toOwner,
            "op_Explicit",
            from,
            to,
            context,
            out method,
            out declaringOwner
        ) {
            return true
        }
        method = nil
        declaringOwner = nil
        return false
    }

    private func UnwrapValueNullableOwner(type TypeSymbol?) TypeSymbol? {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return nil
        }
        if bare.TryGetStatedNullableUnderlying(out var inner) && IsValueType(inner) {
            return MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(inner)
        }
        if bare is ConstructedMetadataTypeSymbol cmd &&
            cmd.TypeArguments.Length == 1 &&
            cmd.Definition.Module.Set.IsWellKnown(cmd.Definition.Module, cmd.Definition.Handle, SpecialType.Nullable) {
            return MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(cmd.TypeArguments[0])
        }
        return bare
    }

    private func TryFindConversionOperatorOnOwner(
        owner TypeSymbol,
        opName string,
        from TypeSymbol,
        to TypeSymbol,
        context CompilationImportContext?,
        @NotNullWhen(true) out method MetadataMethodSymbol?,
        @NotNullWhen(true) out declaringOwner TypeSymbol?
    ) bool {
        if !TryGetMetadataDefinition(owner, out var def) {
            method = nil
            declaringOwner = nil
            return false
        }
        let set = def.Module.Set
        let effectiveContext = context ?? MetadataTypeSymbolQueries.GetOrCreateImportContext(set, owner)
        let typeArgs = MetadataUserTokenResolver.GetGenericTypeArguments(owner)
        for candidate in def.GetMethods(opName) {
            if (candidate.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public ||
                (candidate.Flags & MethodAttributes.Static) == 0 ||
                (candidate.Flags & MethodAttributes.SpecialName) == 0 ||
                candidate.Signature.Parameters.Length != 1 {
                continue
            }
            let substituted = if !typeArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.SubstituteMethodSignature(
                    set,
                    candidate,
                    typeArgs,
                    ImmutableArray[TypeSymbol].Empty,
                    effectiveContext
                )
            } else {
                candidate.Signature
            }
            if AreSameRuntimeType(substituted.Parameters[0].Type, from) &&
                AreSameRuntimeType(substituted.ReturnType, to) {
                method = candidate
                declaringOwner = owner
                return true
            }
        }
        method = nil
        declaringOwner = nil
        return false
    }
}
