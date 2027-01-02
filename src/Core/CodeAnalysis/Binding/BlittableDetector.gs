// <copyright file="BlittableDetector.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Reflection
import System.Runtime.InteropServices

/// Recursively determines whether a G# type is "blittable" — has the same
/// bit-for-bit representation in managed and unmanaged memory — using the
/// rules defined in ADR-0093 §2 (issue #759). The result drives the
/// `PInvokeBinder` decision to accept a struct or class in a
/// P/Invoke signature without a per-field `@MarshalAs`.
/// @remarks Primitive integers / floats / `nint` / `nuint` and raw
/// pointers (`*T`) are blittable. A user struct is blittable iff
/// every instance field is blittable. A class is blittable iff it
/// carries an explicit `@StructLayout(LayoutKind.Sequential|Explicit)`
/// annotation <em>and</em> every field is blittable; this matches the
/// CLR's "formatted class" concept and is the prerequisite for marshalling
/// a class instance by-reference across the P/Invoke boundary.
///
/// Imported CLR struct types are classified from their metadata layout and
/// instance fields. This works for both runtime types and types loaded through a
/// (cref:System.Reflection.MetadataLoadContext), and avoids treating
/// marshalable structs containing managed references as blittable.
internal class BlittableDetector {
    private let cache Dictionary[TypeSymbol, bool] = Dictionary[TypeSymbol, bool](ReferenceEqualityComparer.Instance)
    private let unmanagedCache Dictionary[TypeSymbol, bool] = Dictionary[TypeSymbol, bool](
        ReferenceEqualityComparer.Instance
    )
    private let callbackCache Dictionary[TypeSymbol, bool] = Dictionary[TypeSymbol, bool](
        ReferenceEqualityComparer.Instance
    )

    /// Returns `true` when [`type`](paramref) is blittable per
    /// ADR-0093 §2.
    /// @param type The bound type symbol to classify.
    /// @returns `true` when blittable.
    func IsBlittable(type TypeSymbol?) bool {
        return type != nil &&
            IsBlittableImpl(type, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), unmanaged: false)
    }

    /// Issue #1336. Returns `true` when [`type`](paramref) is an
    /// <em>unmanaged</em> type — bit-for-bit representable with no GC-tracked
    /// references. This is a strict superset of (cref:IsBlittable):
    /// `bool`, `char` and `decimal` are unmanaged (they satisfy
    /// C#'s `where T : unmanaged` and are valid `sizeof` operands)
    /// even though they are not blittable for P/Invoke marshalling. Enums,
    /// pointers, and value structs whose fields are recursively unmanaged also
    /// qualify; managed reference types and structs containing a managed field
    /// do not.
    /// @param type The bound type symbol to classify.
    /// @returns `true` when unmanaged.
    func IsUnmanaged(type TypeSymbol?) bool {
        return type != nil &&
            IsBlittableImpl(type, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), unmanaged: true)
    }

    /// Returns whether a value can cross an unmanaged callback boundary without marshalling.
    func IsUnmanagedCallbackValue(type TypeSymbol?) bool {
        return type != nil &&
            InteropLayout.FindAutoLayout(type) == nil &&
            IsBlittableImpl(
                type,
                HashSet[TypeSymbol](ReferenceEqualityComparer.Instance),
                unmanaged: false,
                callback: true
            )
    }

    internal func GetUnmanagedCallbackPositionError(
        type TypeSymbol,
        refKind RefKind,
        isReturn bool,
        name string?,
        runtimeMarshallingDisabled bool = false
    ) string? {
        if refKind != RefKind.None {
            return if isReturn {
                "ref returns are not permitted"
            } else {
                "ref, in, and out parameters are not permitted"
            }
        }
        if InteropLayout.FindExcludedFrameworkLayout(type) is {} excluded {
            return "'${excluded.Name}' does not have a supported unmanaged callback layout"
        }
        if InteropLayout.FindAutoLayout(type) is {} autoLayout {
            return "'${autoLayout.Name}' has Auto layout; use Sequential or Explicit layout for interop"
        }
        if runtimeMarshallingDisabled && (!isReturn || type != TypeSymbol.Void) {
            if InteropLayout.FindUnsupportedNoConversionLayout(type) is {} unsupported {
                return "'${unsupported.Name}' does not have a supported unmanaged callback layout with DisableRuntimeMarshalling"
            }
            let special = MetadataStructLayout.GetBuiltInSpecialType(type)
            if special == SpecialType.Boolean ||
                special == SpecialType.Char ||
                special == SpecialType.Decimal ||
                (
                    (IsBlittable(type) && IsUnmanaged(type)) ||
                        (
                            PInvokeBinder.IsStructMarshallingType(type) &&
                                FormattedPInvokeAggregate(this, disabled: true).Check(type, isReturn, out _) == nil
                        )
                ) {
                return nil
            }
            return "'${type.Name}' does not have a supported unmanaged callback layout with DisableRuntimeMarshalling"
        }
        var autoChar string? = nil
        using let observation = InteropTarget.ObserveAutoChar(
            (field string) -> {
                autoChar ??= field
            }
        )
        if (!isReturn || type != TypeSymbol.Void) && !IsUnmanagedCallbackValue(type) {
            if autoChar != nil {
                return "'${type.Name}.$autoChar' uses CharSet.Auto, which is not portable for char fields. Specify the matching native representation or a Windows-only deployment"
            }
            return if isReturn {
                "the return type '${type.Name}' is not an unmanaged callback value"
            } else {
                "the type '${type.Name}' of parameter '${name}' is not an unmanaged callback value"
            }
        }
        return nil
    }

    private func IsBlittableImpl(
        type TypeSymbol?,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        callback bool = false
    ) bool {
        if type == nil || type == TypeSymbol.Error {
            // Already reported as a separate diagnostic; don't double-fire.
            return true
        }
        let modeCache = if callback { callbackCache } else if unmanaged { unmanagedCache } else { cache }
        if modeCache.TryGetValue(type, out var cached) {
            return cached
        }
        let result = ClassifyImpl(type, visiting, unmanaged, callback)
        modeCache[type] = result
        return result
    }

    private func ClassifyImpl(type TypeSymbol, visiting HashSet[TypeSymbol], unmanaged bool, callback bool) bool {
        if type.IsStatedNullable || NullableLifting.IsAnyValueTypeNullable(type) {
            return false
        }
        let type = MetadataModifiers.Strip(type.StripTopLevelPlatform())
        if IsBlittablePrimitive(type) {
            return true
        }
        if callback && type == TypeSymbol.Decimal {
            return true
        }
        // Issue #1336: `bool`, `char` and `decimal` are unmanaged (no GC
        // references) even though they are not blittable for P/Invoke
        // marshalling. In unmanaged mode they are accepted here; in blittable
        // mode they fall through to the known-non-blittable rejection below.
        if unmanaged && IsUnmanagedOnlyPrimitive(type) {
            return true
        }
        // Explicitly reject the known non-blittable language primitives before
        // imported metadata classification. In particular, bool and char have
        // unmanaged representations that require marshalling conversions.
        if IsKnownNonBlittablePrimitive(type) {
            return false
        }
        if !callback && TypeSymbol.IsByRefLike(type) {
            return false
        }
        if type is ByRefTypeSymbol {
            return false
        }
        // Issue #1336: a raw unmanaged pointer (`*T`) and an enum are unmanaged
        // (and blittable — a pointer is an address-sized integer, an enum is
        // its integral underlying type).
        if type is PointerTypeSymbol or FunctionPointerTypeSymbol or MetadataFunctionPointerTypeSymbol {
            return true
        }
        if type is EnumSymbol {
            return true
        }
        if type is MetadataTypeSymbol || type is ConstructedMetadataTypeSymbol {
            // Keep the handle-backed traversal memo query-local so depth-limited walks never poison
            // this detector's persistent cache for valid descendants queried later.
            return MetadataStructLayout.ClassifyHandleBackedType(type, visiting, unmanaged, callback: callback)
        }
        if unmanaged && type is TypeParameterSymbol tp {
            return Binder.IsUnmanagedTypeForConstraint(tp)
        }
        if unmanaged && type is TupleTypeSymbol tupleSym {
            if !visiting.Add(tupleSym) {
                return false
            }
            try {
                for elem in tupleSym.ElementTypes {
                    if !IsBlittableImpl(elem, visiting, unmanaged, callback) {
                        return false
                    }
                }
                return true
            } finally {
                visiting.Remove(tupleSym)
            }
        }
        if type is StructSymbol structSym {
            if structSym.IsGenericDefinition {
                return false
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(structSym, out var importedClr) {
                return IsImportedValueType(type, importedClr, visiting, unmanaged, callback)
            }
            return IsBlittableStruct(structSym, visiting, unmanaged, callback)
        }
        if unmanaged &&
            type is ImportedTypeSymbol openImported &&
            (openImported.OpenDefinition ?? openImported.Type) is {IsValueType: true} openValClr {
            if openValClr.IsEnum {
                return true
            }
            if openValClr.FullName == "System.Nullable`1" {
                return false
            }
            if openValClr.IsGenericTypeDefinition &&
                (
                    openImported.TypeArguments.IsDefaultOrEmpty ||
                        openImported.TypeArguments.Length != openValClr.GetGenericArguments().Length
                ) {
                return false
            }
            return IsImportedValueType(openImported, openValClr, visiting, unmanaged: true)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            if clr.IsPointer || clr.IsFunctionPointer || clr.IsEnum {
                return true
            }
            if clr.IsGenericParameter || clr.ContainsGenericParameters {
                return false
            }
            if clr.IsValueType {
                return IsImportedValueType(type, clr, visiting, unmanaged, callback)
            }
        }
        return false
    }

    private func IsBlittableStruct(
        structSym StructSymbol,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        callback bool
    ) bool {
        // ADR-0093 §4: a class is blittable only when it carries an
        // explicit @StructLayout annotation and every field is blittable.
        // The default class layout is Auto, which is not P/Invoke-portable.
        if structSym.IsClass {
            // Issue #1336: a class is a managed reference type — never unmanaged.
            if unmanaged || callback {
                return false
            }
            let layout StructLayoutMetadata? = structSym.LayoutMetadata ?? structSym.Definition?.LayoutMetadata
            if layout == nil {
                return false
            }
            if layout.Layout != LayoutKind.Sequential && layout.Layout != LayoutKind.Explicit {
                return false
            }
        } else if !unmanaged && structSym.LayoutMetadata?.Layout == LayoutKind.Auto {
            return false
        }
        // Recursive value layouts are invalid. Pointer recursion never reaches
        // this guard because pointers classify as address-sized leaves above.
        if !visiting.Add(structSym) {
            return false
        }
        try {
            if structSym.BaseClass is {} baseClass && !IsBlittableBaseLayout(baseClass, visiting) {
                return false
            }
            if structSym.ImportedBaseType is {} importedBase && !IsBlittableBaseLayout(importedBase, visiting) {
                return false
            }
            for field in structSym.Fields {
                if callback && (field.IsStatic || field.IsConst) {
                    continue
                }
                if !unmanaged &&
                    !callback &&
                    KnownAttributes.FindMarshalAs(KnownAttributes.GetFieldMarshallingAttributes(field)) != nil {
                    return false
                }
                if callback &&
                    MetadataStructLayout.ClassifyUnmanagedCallbackSourceField(
                        field,
                        KnownAttributes.GetSourceStructCharSet(structSym)
                    ) is {} result {
                    if !result {
                        return false
                    }
                    continue
                }
                if field.Type is StructSymbol{IsClass: true} ||
                    !IsBlittableImpl(field.Type, visiting, unmanaged, callback) {
                    return false
                }
            }
            if !structSym.Properties.IsDefaultOrEmpty {
                for property in structSym.Properties {
                    if !property.IsStatic &&
                        !property.IsIndexer &&
                        (property.IsAutoProperty || property.BackingField != nil) {
                        let backingField = property.BackingField
                        if !unmanaged &&
                            !callback &&
                            backingField != nil &&
                            KnownAttributes.FindMarshalAs(
                                KnownAttributes.GetFieldMarshallingAttributes(backingField)
                            ) != nil {
                            return false
                        }
                        let classification = if backingField != nil {
                            MetadataStructLayout.ClassifyUnmanagedCallbackSourceField(
                                backingField,
                                property.Type,
                                KnownAttributes.GetSourceStructCharSet(structSym)
                            )
                        } else {
                            MetadataStructLayout.ClassifyUnmanagedCallbackField(
                                property.Type,
                                -1,
                                KnownAttributes.GetSourceStructCharSet(structSym)
                            )
                        }
                        if callback && classification is {} result {
                            if !result {
                                return false
                            }
                            continue
                        }
                        if property.Type is StructSymbol{IsClass: true} ||
                            !IsBlittableImpl(property.Type, visiting, unmanaged, callback) {
                            return false
                        }
                    }
                }
            }
            if !structSym.Events.IsDefaultOrEmpty {
                for ev in structSym.Events {
                    if !ev.IsStatic && (ev.IsFieldLike || ev.BackingField != nil) {
                        return false
                    }
                }
            }
            return true
        } finally {
            visiting.Remove(structSym)
        }
    }

    internal func IsBlittableBaseLayout(type TypeSymbol, visiting HashSet[TypeSymbol]) bool {
        if MetadataStructLayout.GetBuiltInSpecialType(type) == SpecialType.Object {
            return true
        }
        if visiting.Count > 64 {
            return false
        }
        if type is MetadataTypeSymbol or ConstructedMetadataTypeSymbol {
            return MetadataStructLayout.ClassifyHandleBackedBaseClass(type, visiting)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return IsImportedValueType(type, clr, visiting, false, false, allowClassLayout: true)
        }
        return type is StructSymbol && IsBlittableImpl(type, visiting, false, false)
    }

    private func IsImportedValueType(
        symbol TypeSymbol,
        type Type,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        callback bool = false,
        allowClassLayout bool = false
    ) bool {
        var added = false
        try {
            if (!type.IsValueType && !allowClassLayout) ||
                type.IsByRef ||
                type.IsGenericParameter ||
                (
                    !unmanaged &&
                        (
                            type.ContainsGenericParameters ||
                                (symbol is ImportedTypeSymbol imported && imported.HasTypeParameterArgument)
                        )
                ) {
                return false
            }
            if !unmanaged && !type.IsLayoutSequential && !type.IsExplicitLayout {
                return false
            }
            added = visiting.Add(symbol)
            if !added {
                return false
            }
            if allowClassLayout && symbol.BaseType is {} baseType && !IsBlittableBaseLayout(baseType, visiting) {
                return false
            }
            let fields = type.GetFields(
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            )
            for field in fields {
                if (!unmanaged && !callback && (field.Attributes & FieldAttributes.HasFieldMarshal) != 0) ||
                    (callback && field.FieldType.IsByRef) {
                    return false
                }
                let fieldType = MemberLookup.GetClrFieldTypeSymbol(symbol, field)
                if callback {
                    var nativeType = -1
                    if (field.Attributes & FieldAttributes.HasFieldMarshal) != 0 {
                        nativeType = -2
                        for attribute in field.GetCustomAttributesData() {
                            if attribute
                                .AttributeType
                                .FullName == "System.Runtime.InteropServices.MarshalAsAttribute" &&
                                attribute.ConstructorArguments.Count > 0 {
                                nativeType = Convert.ToInt32(attribute.ConstructorArguments[0].Value)
                                break
                            }
                        }
                    }
                    let charSet = type.StructLayoutAttribute?.CharSet ?? CharSet.Ansi
                    if MetadataStructLayout.ClassifyUnmanagedCallbackField(
                        fieldType,
                        nativeType,
                        charSet,
                        field.Name
                    ) is {} result {
                        if !result {
                            return false
                        }
                        continue
                    }
                }
                if fieldType is StructSymbol{IsClass: true} ||
                    !IsBlittableImpl(fieldType, visiting, unmanaged, callback) {
                    return false
                }
            }
            return true
        } catch {
            return false
        } finally {
            if added {
                visiting.Remove(symbol)
            }
        }
    }

    shared {
        /// Identifies aggregate value types without treating primitives, enums, or nullable values as structs.
        /// @param type The candidate type.
        /// @returns Whether the type has a value-struct layout.
        internal func IsValueStruct(type TypeSymbol?) bool {
            if type == nil || type.IsStatedNullable || type is EnumSymbol || type == TypeSymbol.Void {
                return false
            }
            if type is MetadataTypeSymbol || type is ConstructedMetadataTypeSymbol {
                return MetadataStructLayout.IsValueStruct(type)
            }
            return type is StructSymbol{IsClass: false} ||
                (
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) &&
                        legacyClr is {IsValueType: true, IsPrimitive: false, IsEnum: false} &&
                        type != TypeSymbol.Decimal
                )
        }

        /// ADR-0122 §4 / issue #1034. Returns `true` when [`type`](paramref)
        /// is a legal unmanaged-pointer pointee that is a <em>blittable user/value
        /// struct</em> (e.g. `*Point`). A pointer to a struct is legal only when
        /// the struct is a value type (not a class) and every field is itself
        /// blittable — mirroring C#'s "unmanaged type" rule. Blittable formatted
        /// classes are deliberately excluded because a pointer-to-class would point
        /// at a managed reference, which is not a raw unmanaged pointer target.
        /// @param type The candidate pointee type.
        /// @returns `true` when the type is a blittable value-type struct.
        internal func IsManagedValueStructPointee(type TypeSymbol) bool ->
        IsBlittableValueStructPointee(type) ||
            (
                InteropLayout.IsAutoLayout(type) &&
                    BlittableDetector().IsUnmanaged(type) &&
                    !InteropLayout.HasPlaceholderLayout(type)
            )

        func IsBlittableValueStructPointee(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            let isValueStruct = (type is StructSymbol{IsClass: false}) ||
                (type is MetadataTypeSymbol metaType && metaType.Kinds.IsValueType) ||
                (type is ConstructedMetadataTypeSymbol constructed && constructed.Definition.Kinds.IsValueType) ||
                (
                    type is not StructSymbol &&
                        MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var pointeeClr) &&
                        pointeeClr.IsValueType
                )
            if !isValueStruct {
                return false
            }
            return BlittableDetector().IsBlittable(type)
        }

        private func IsUnmanagedOnlyPrimitive(type TypeSymbol) bool {
            return type == TypeSymbol.Bool || type == TypeSymbol.Char || type == TypeSymbol.Decimal
        }

        private func IsKnownNonBlittablePrimitive(type TypeSymbol) bool {
            return type == TypeSymbol.Bool ||
                type == TypeSymbol.Char ||
                type == TypeSymbol.String ||
                type == TypeSymbol.Decimal ||
                type == TypeSymbol.Object ||
                type == TypeSymbol.Void ||
                type == TypeSymbol.Null
        }

        private func IsBlittablePrimitive(type TypeSymbol) bool {
            return type == TypeSymbol.Int8 ||
                type == TypeSymbol.UInt8 ||
                type == TypeSymbol.Int16 ||
                type == TypeSymbol.UInt16 ||
                type == TypeSymbol.Int32 ||
                type == TypeSymbol.UInt32 ||
                type == TypeSymbol.Int64 ||
                type == TypeSymbol.UInt64 ||
                type == TypeSymbol.NInt ||
                type == TypeSymbol.NUInt ||
                type == TypeSymbol.Float32 ||
                type == TypeSymbol.Float64
        }
    }
}
