// <copyright file="MetadataStructLayout.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Runtime.InteropServices

/// Computed storage layout for one instance field inside a struct (ADR-0209 Q30).
internal class MetadataFieldLayout {
    internal init(name string, offset int32, size int32, alignment int32, fieldType TypeSymbol) {
        Name = name
        Offset = offset
        Size = size
        Alignment = alignment
        FieldType = fieldType
    }

    internal prop Name string

    internal prop Offset int32

    internal prop Size int32

    internal prop Alignment int32

    internal prop FieldType TypeSymbol
}

/// Computed symbolic storage layout for a value type (ADR-0209 Q30).
internal class MetadataComputedLayout {
    internal init(
        size int32,
        alignment int32,
        kind LayoutKind,
        packingSize int32,
        explicitSize int32,
        containsReferences bool,
        isInlineArray bool,
        inlineArrayLength int32,
        fields ImmutableArray[MetadataFieldLayout]
    ) {
        Size = size
        Alignment = alignment
        Kind = kind
        PackingSize = packingSize
        ExplicitSize = explicitSize
        ContainsReferences = containsReferences
        IsInlineArray = isInlineArray
        InlineArrayLength = inlineArrayLength
        Fields = fields
    }

    internal prop Size int32

    internal prop Alignment int32

    internal prop Kind LayoutKind

    internal prop PackingSize int32

    internal prop ExplicitSize int32

    internal prop ContainsReferences bool

    internal prop IsInlineArray bool

    internal prop InlineArrayLength int32

    internal prop Fields ImmutableArray[MetadataFieldLayout]
}

/// Pure, reflection-free symbolic struct layout calculator and handle-backed blittability classifier
/// (ADR-0209 sections 7 and 8, row Q30).
/// @remarks Never invokes `Marshal.SizeOf`, `Type.GetType`, `MakeGenericType`, or host runtime reflection.
/// Supports built-in primitives, enums, pointers, function pointers, `Nullable[T]`, `TupleTypeSymbol`,
/// `[InlineArray(N)]`, fixed buffers, source `StructSymbol`, and handle-backed `MetadataTypeSymbol` /
/// `ConstructedMetadataTypeSymbol` across both 32-bit and 64-bit target pointer sizes.
internal shared class MetadataStructLayout {
    private const MaxLayoutRecursionDepth int32 = 64

    /// Computes the unmanaged (reference-free, fixed-layout) storage size, alignment, and field offsets of
    /// [`type`](paramref).
    /// @param type The type symbol to measure.
    /// @param layout The computed layout on success.
    /// @param pointerSize Target pointer size in bytes (`4` or `8`; `0` defaults to `nint.Size`).
    /// @param context Optional compilation import context for consumer-dependent generic constructions.
    /// @returns `true` when [`type`](paramref) has a deterministic unmanaged storage layout.
    internal func TryComputeUnmanagedLayout(
        type TypeSymbol?,
        out layout MetadataComputedLayout?,
        pointerSize int32 = 0,
        context CompilationImportContext? = nil
    ) bool -> TryComputeLayout(
        type,
        out layout,
        pointerSize: pointerSize,
        allowManagedReferences: false,
        context: context
    )

    /// Computes the symbolic storage layout of [`type`](paramref).
    /// @param type The type symbol to measure.
    /// @param layout The computed layout on success.
    /// @param pointerSize Target pointer size in bytes (`4` or `8`; `0` defaults to `nint.Size`).
    /// @param allowManagedReferences When `true`, managed references and `byref` fields measure as pointer-sized slots.
    /// @param context Optional compilation import context for consumer-dependent generic constructions.
    /// @returns `true` when [`type`](paramref) has a deterministic layout under the selected mode.
    internal func TryComputeLayout(
        type TypeSymbol?,
        out layout MetadataComputedLayout?,
        pointerSize int32 = 0,
        allowManagedReferences bool = false,
        context CompilationImportContext? = nil
    ) bool {
        layout = nil
        let effectivePointerSize = if pointerSize == 0 {
            nint.Size
        } else {
            pointerSize
        }
        if effectivePointerSize != 4 && effectivePointerSize != 8 {
            return false
        }
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        return TryComputeLayoutCore(
            type,
            effectivePointerSize,
            allowManagedReferences,
            context,
            visiting,
            depth: 0,
            isTopLevel: true,
            out layout
        )
    }

    /// Returns the primitive storage size and natural alignment for a built-in value-type (cref:SpecialType).
    internal func TryGetPrimitiveLayout(
        special SpecialType,
        pointerSize int32,
        out size int32,
        out alignment int32
    ) bool {
        switch special {
            case SpecialType.Boolean {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.SByte {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.Byte {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.Char {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.Int16 {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.UInt16 {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.Int32 {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.UInt32 {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.Single {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.Int64 {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.UInt64 {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.Double {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.Decimal {
                size = 16
                alignment = 8
                return true
            }
            case SpecialType.IntPtr {
                size = pointerSize
                alignment = pointerSize
                return true
            }
            case SpecialType.UIntPtr {
                size = pointerSize
                alignment = pointerSize
                return true
            }
            default {
                size = 0
                alignment = 0
                return false
            }
        }
    }

    /// Returns the primitive storage size and natural alignment for a built-in value-type (cref:TypeSymbol).
    internal func TryGetPrimitiveLayout(type TypeSymbol, pointerSize int32, out size int32, out alignment int32) bool {
        let special = GetBuiltInSpecialType(type)
        return TryGetPrimitiveLayout(special, pointerSize, out size, out alignment)
    }

    /// Returns the (cref:SpecialType) tag of a built-in (cref:TypeSymbol) or well-known core-library
    /// (cref:MetadataTypeSymbol), or (cref:SpecialType.None).
    internal func GetBuiltInSpecialType(type TypeSymbol) SpecialType {
        let direct = LayoutHostTypes.TryGetSpecialType(type)
        if direct != SpecialType.None {
            return direct
        }
        if type is MetadataTypeSymbol metadataType && metadataType.Module.IsCoreLibrary {
            let set = metadataType.Module.Set
            for candidate in BuiltInSpecialTypes {
                if set.IsWellKnown(metadataType.Module, metadataType.Handle, candidate) {
                    return candidate
                }
            }
        }
        return SpecialType.None
    }

    /// Returns `true` when [`type`](paramref) is blittable per ADR-0093 §2 without reflection.
    internal func IsBlittable(type TypeSymbol?, context CompilationImportContext? = nil) bool {
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        return ClassifyBlittableCore(type, visiting, unmanaged: false, context: context, depth: 0)
    }

    /// Returns `true` when [`type`](paramref) is unmanaged per #1336 without reflection.
    internal func IsUnmanaged(type TypeSymbol?, context CompilationImportContext? = nil) bool {
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        return ClassifyBlittableCore(type, visiting, unmanaged: true, context: context, depth: 0)
    }

    /// Internal entry point shared with (cref:BlittableDetector) so mixed source and handle-backed structs share one
    /// cycle-tracking set.
    internal func ClassifyHandleBackedType(
        type TypeSymbol,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        context CompilationImportContext? = nil
    ) bool -> ClassifyBlittableCore(type, visiting, unmanaged, context, depth: 0)

    /// Identifies aggregate value structs on handle-backed and source symbols without reading `ClrType`.
    internal func IsValueStruct(type TypeSymbol?) bool {
        if type == nil || type.IsStatedNullable || type is EnumSymbol {
            return false
        }
        let unwrapped = UnwrapNonNullable(type)
        if unwrapped is StructSymbol structSym {
            return !structSym.IsClass
        }
        if unwrapped is MetadataTypeSymbol metadataType {
            if !metadataType.Kinds.IsValueType || metadataType.Kinds.IsEnum {
                return false
            }
            return GetBuiltInSpecialType(metadataType) == SpecialType.None
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !def.Kinds.IsValueType || def.Kinds.IsEnum {
                return false
            }
            return !def.Module.Set.IsWellKnown(def.Module, def.Handle, SpecialType.Nullable)
        }
        return false
    }

    private let BuiltInSpecialTypes[]SpecialType = []SpecialType{
        SpecialType.Boolean,
        SpecialType.Char,
        SpecialType.SByte,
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
        SpecialType.String,
        SpecialType.Object,
        SpecialType.Void
    }

    private func UnwrapNonNullable(type TypeSymbol) TypeSymbol {
        var current = type
        while true {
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
            return current
        }
    }

    private func TryComputeLayoutCore(
        rawType TypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if depth > MaxLayoutRecursionDepth {
            return false
        }
        let type = UnwrapNonNullable(rawType)
        if type is MissingTypeSymbol || type is TypeParameterSymbol || object.ReferenceEquals(type, TypeSymbol.Error) ||
            object.ReferenceEquals(type, TypeSymbol.Void) || object.ReferenceEquals(type, TypeSymbol.Null) ||
            object.ReferenceEquals(type, TypeSymbol.Never) {
            return false
        }

        // Nullable[T]: value-type nullable is a sequential { bool hasValue; T value; }; reference nullable is a ref.
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return TryComputeNullableLayout(
                type,
                nullableUnderlying,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                isTopLevel,
                out layout
            )
        }

        // Built-in value primitives (including core-library MetadataTypeSymbol definitions).
        let special = GetBuiltInSpecialType(type)
        if special != SpecialType.None {
            if special == SpecialType.Void {
                return false
            }
            if TryGetPrimitiveLayout(special, pointerSize, out var primSize, out var primAlign) {
                layout = MakeScalarLayout(primSize, primAlign, containsReferences: false)
                return true
            }
            // String / Object are managed references.
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }

        // Unmanaged pointers and function pointers.
        if type is PointerTypeSymbol || type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            layout = MakeScalarLayout(pointerSize, pointerSize, containsReferences: false)
            return true
        }

        // Managed interior reference (`byref` / `ref T` field).
        if type is ByRefTypeSymbol {
            if !allowManagedReferences {
                return false
            }
            layout = MakeScalarLayout(pointerSize, pointerSize, containsReferences: true)
            return true
        }

        // Source enum.
        if type is EnumSymbol enumSym {
            if TryGetPrimitiveLayout(enumSym.UnderlyingType, pointerSize, out var enumSize, out var enumAlign) {
                layout = MakeScalarLayout(enumSize, enumAlign, containsReferences: false)
                return true
            }
            return false
        }

        // TupleTypeSymbol (2+ elements, chunked into 7 + TRest matching System.ValueTuple).
        if type is TupleTypeSymbol tupleSym {
            return TryComputeTupleLayout(
                tupleSym,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                out layout
            )
        }

        // Source StructSymbol.
        if type is StructSymbol structSym {
            if structSym.IsClass {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if structSym.IsGenericDefinition {
                return false
            }
            return TryComputeSourceStructLayout(
                structSym,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                out layout
            )
        }

        // Handle-backed MetadataTypeSymbol.
        if type is MetadataTypeSymbol metadataType {
            if !metadataType.Kinds.IsValueType {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if metadataType.Kinds.IsEnum {
                return TryComputeMetadataEnumLayout(metadataType, pointerSize, out layout)
            }
            if metadataType.GenericParameters.Length > 0 {
                return false
            }
            if metadataType.IsByRefLike && !allowManagedReferences {
                return false
            }
            return TryComputeMetadataStructLayout(
                metadataType,
                metadataType,
                ImmutableArray[TypeSymbol].Empty,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                out layout
            )
        }

        // Handle-backed ConstructedMetadataTypeSymbol.
        if type is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !def.Kinds.IsValueType {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if def.Kinds.IsEnum {
                return TryComputeMetadataEnumLayout(def, pointerSize, out layout)
            }
            if def.IsByRefLike && !allowManagedReferences {
                return false
            }
            if def.TypeParameters.Length != constructed.TypeArguments.Length {
                return false
            }
            for arg in constructed.TypeArguments {
                if ContainsUnboundTypeParameterOrMissing(arg) {
                    return false
                }
            }
            if constructed.TypeArguments.Length == 1 &&
                def.Module.Set.IsWellKnown(def.Module, def.Handle, SpecialType.Nullable) {
                return TryComputeNullableLayout(
                    constructed,
                    constructed.TypeArguments[0],
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    depth,
                    isTopLevel,
                    out layout
                )
            }
            return TryComputeMetadataStructLayout(
                constructed,
                def,
                constructed.TypeArguments,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                out layout
            )
        }

        // Managed reference composites (arrays, slices, maps, sequences, channels, delegates, interfaces).
        if IsManagedReferenceComposite(type) {
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }

        return false
    }

    private func TryMakeReferenceLayout(
        pointerSize int32,
        allowManagedReferences bool,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if !allowManagedReferences || isTopLevel {
            return false
        }
        layout = MakeScalarLayout(pointerSize, pointerSize, containsReferences: true)
        return true
    }

    private func MakeScalarLayout(size int32, alignment int32, containsReferences bool) MetadataComputedLayout ->
    MetadataComputedLayout(
        size: size,
        alignment: alignment,
        kind: LayoutKind.Sequential,
        packingSize: 0,
        explicitSize: 0,
        containsReferences: containsReferences,
        isInlineArray: false,
        inlineArrayLength: 0,
        fields: ImmutableArray[MetadataFieldLayout].Empty
    )

    private func TryComputeMetadataEnumLayout(
        enumDef MetadataTypeSymbol,
        pointerSize int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if !LayoutHostTypes.TryGetEnumUnderlyingType(enumDef, out var underlying) || underlying == nil {
            return false
        }
        if TryGetPrimitiveLayout(underlying, pointerSize, out var size, out var align) {
            layout = MakeScalarLayout(size, align, containsReferences: false)
            return true
        }
        return false
    }

    private func TryComputeNullableLayout(
        nullableType TypeSymbol,
        underlying TypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let cleanUnderlying = UnwrapNonNullable(underlying)
        if IsKnownReferenceType(cleanUnderlying) {
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }
        // Value-type Nullable<T> cannot nest another Nullable<T>.
        if cleanUnderlying.IsStatedNullable {
            return false
        }
        if !visiting.Add(nullableType) {
            return false
        }
        try {
            if !TryComputeLayoutCore(
                cleanUnderlying,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth + 1,
                isTopLevel: false,
                out var inner
            ) ||
                inner == nil {
                return false
            }
            let align = inner.Alignment
            if !TryAlignUp(1, align, out var valueOffset) {
                return false
            }
            let endOffset = int64(valueOffset) + int64(inner.Size)
            if !TryAlignUp(endOffset, align, out var totalSize) {
                return false
            }
            let fields = ImmutableArray.Create(
                MetadataFieldLayout("hasValue", 0, 1, 1, TypeSymbol.Bool),
                MetadataFieldLayout("value", valueOffset, inner.Size, align, cleanUnderlying)
            )
            layout = MetadataComputedLayout(
                size: totalSize,
                alignment: align,
                kind: LayoutKind.Sequential,
                packingSize: 0,
                explicitSize: 0,
                containsReferences: inner.ContainsReferences,
                isInlineArray: false,
                inlineArrayLength: 0,
                fields: fields
            )
            return true
        } finally {
            visiting.Remove(nullableType)
        }
    }

    private func TryComputeTupleLayout(
        tupleSym TupleTypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if tupleSym.ElementTypes.IsDefaultOrEmpty {
            return false
        }
        if !visiting.Add(tupleSym) {
            return false
        }
        try {
            return TryComputeTupleSliceLayout(
                tupleSym.ElementTypes,
                startIndex: 0,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth + 1,
                out layout
            )
        } finally {
            visiting.Remove(tupleSym)
        }
    }

    private func TryComputeTupleSliceLayout(
        elements ImmutableArray[TypeSymbol],
        startIndex int32,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let remaining = elements.Length - startIndex
        if remaining <= 0 {
            return false
        }
        let directCount = if remaining <= 7 {
            remaining
        } else {
            7
        }
        let fieldSpecs = List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)](directCount + 1)
        for var i = 0; i < directCount; i++ {
            fieldSpecs.Add(("Item${i + 1}", elements[startIndex + i], -1))
        }
        var restLayout MetadataComputedLayout? = nil
        if remaining > 7 {
            if !TryComputeTupleSliceLayout(
                elements,
                startIndex + 7,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth + 1,
                out restLayout
            ) ||
                restLayout == nil {
                return false
            }
        }
        let fieldLayouts = ImmutableArray.CreateBuilder[MetadataFieldLayout](
            directCount +
                (
                if restLayout != nil {
                    1
                } else {
                    0
                }
            )
        )
        var offset int64 = 0
        var maxAlign = 1
        var containsRefs = false
        for spec in fieldSpecs {
            if !TryComputeLayoutCore(
                spec.FieldType,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                isTopLevel: false,
                out var fieldLayout
            ) ||
                fieldLayout == nil {
                return false
            }
            if !TryAlignUp(offset, fieldLayout.Alignment, out var alignedOffset) {
                return false
            }
            let nextOffset = int64(alignedOffset) + int64(fieldLayout.Size)
            if nextOffset > int64(int32.MaxValue) {
                return false
            }
            fieldLayouts.Add(
                MetadataFieldLayout(spec.Name, alignedOffset, fieldLayout.Size, fieldLayout.Alignment, spec.FieldType)
            )
            offset = nextOffset
            if fieldLayout.Alignment > maxAlign {
                maxAlign = fieldLayout.Alignment
            }
            containsRefs |= fieldLayout.ContainsReferences
        }
        if restLayout != nil {
            if !TryAlignUp(offset, restLayout.Alignment, out var restOffset) {
                return false
            }
            let nextOffset = int64(restOffset) + int64(restLayout.Size)
            if nextOffset > int64(int32.MaxValue) {
                return false
            }
            fieldLayouts.Add(
                MetadataFieldLayout("Rest", restOffset, restLayout.Size, restLayout.Alignment, elements[startIndex + 7])
            )
            offset = nextOffset
            if restLayout.Alignment > maxAlign {
                maxAlign = restLayout.Alignment
            }
            containsRefs |= restLayout.ContainsReferences
        }
        if !TryAlignUp(Math.Max(int64(1), offset), maxAlign, out var totalSize) {
            return false
        }
        layout = MetadataComputedLayout(
            size: totalSize,
            alignment: maxAlign,
            kind: LayoutKind.Sequential,
            packingSize: 0,
            explicitSize: 0,
            containsReferences: containsRefs,
            isInlineArray: false,
            inlineArrayLength: 0,
            fields: fieldLayouts.MoveToImmutable()
        )
        return true
    }

    private func TryComputeSourceStructLayout(
        structSym StructSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let meta = structSym.LayoutMetadata
        let kind = meta?.Layout ?? LayoutKind.Sequential
        let pack = meta?.Pack ?? 0
        let explicitSize = meta?.Size ?? 0
        if (kind != LayoutKind.Sequential && kind != LayoutKind.Explicit) ||
            !IsValidPackingSize(pack) ||
            explicitSize < 0 {
            return false
        }
        if !visiting.Add(structSym) {
            return false
        }
        try {
            let fields = List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)]()
            let seenFieldNames = HashSet[string](StringComparer.Ordinal)
            for field in structSym.Fields {
                if field.IsStatic || field.IsConst {
                    continue
                }
                seenFieldNames.Add(field.Name)
                fields.Add((field.Name, field.Type, field.ExplicitOffset ?? -1))
            }
            if !structSym.Properties.IsDefaultOrEmpty {
                for prop_ in structSym.Properties {
                    if !prop_.IsStatic &&
                        !prop_.IsIndexer &&
                        prop_.BackingField is {} backing &&
                        prop_.OwnsBackingField(structSym) && seenFieldNames.Add(backing.Name) {
                        fields.Add((backing.Name, backing.Type, backing.ExplicitOffset ?? -1))
                    }
                }
            }
            if !structSym.Events.IsDefaultOrEmpty {
                for ev in structSym.Events {
                    if !ev.IsStatic && (ev.IsFieldLike || ev.BackingField != nil) {
                        if ev.BackingField is {} evBacking {
                            if seenFieldNames.Add(evBacking.Name) {
                                fields.Add((evBacking.Name, evBacking.Type, evBacking.ExplicitOffset ?? -1))
                            }
                        } else if !allowManagedReferences {
                            return false
                        } else {
                            fields.Add((ev.Name, TypeSymbol.Object, -1))
                        }
                    }
                }
            }
            return TryComputeAggregateLayout(
                kind,
                pack,
                explicitSize,
                inlineArrayLength: 0,
                fields,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth + 1,
                out layout
            )
        } finally {
            visiting.Remove(structSym)
        }
    }

    private func TryComputeMetadataStructLayout(
        ownerSymbol TypeSymbol,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let rawLayout = definition.Layout
        if rawLayout == nil {
            return false
        }
        let kind = rawLayout.Kind
        let pack = rawLayout.PackingSize
        let explicitSize = rawLayout.Size
        if (kind != LayoutKind.Sequential && kind != LayoutKind.Explicit) ||
            !IsValidPackingSize(pack) ||
            explicitSize < 0 {
            return false
        }
        let hasInlineArrayAttribute = MetadataAttributes.HasAttribute(
            definition.Module.Reader,
            definition.Handle,
            MetadataAttributes.CompilerServicesNamespace,
            MetadataAttributes.InlineArrayName
        )
        var inlineArrayLength = 0
        if hasInlineArrayAttribute {
            if !definition.TryGetInlineArrayLength(out inlineArrayLength) ||
                kind == LayoutKind.Explicit ||
                explicitSize != 0 {
                return false
            }
        }
        if !visiting.Add(ownerSymbol) {
            return false
        }
        try {
            let set = definition.Module.Set
            let effectiveContext = if context != nil {
                context
            } else if ownerSymbol is ConstructedMetadataTypeSymbol{IsCompilationOwned: true} {
                CompilationImportContext(set, consumerAssemblyName: nil)
            } else {
                default(CompilationImportContext?)
            }
            let typeMap = if typeArguments.IsEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(definition, typeArguments)
            }
            let fields = List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)]()
            for field in definition.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                let rawFieldType = field.FieldType
                let fieldType = if typeMap.IsEmpty {
                    rawFieldType
                } else {
                    MetadataTypeSubstitution.Substitute(set, rawFieldType, typeMap, effectiveContext)
                }
                fields.Add((field.Name, fieldType, field.FieldOffset))
            }
            if hasInlineArrayAttribute && fields.Count != 1 {
                return false
            }
            return TryComputeAggregateLayout(
                kind,
                pack,
                explicitSize,
                if hasInlineArrayAttribute {
                    inlineArrayLength
                } else {
                    0
                },
                fields,
                pointerSize,
                allowManagedReferences,
                effectiveContext,
                visiting,
                depth + 1,
                out layout
            )
        } finally {
            visiting.Remove(ownerSymbol)
        }
    }

    private func TryComputeAggregateLayout(
        kind LayoutKind,
        pack int32,
        explicitSize int32,
        inlineArrayLength int32,
        fields List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)],
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if inlineArrayLength > 0 {
            if fields.Count != 1 || kind == LayoutKind.Explicit || explicitSize != 0 {
                return false
            }
            let elem = fields[0]
            if !TryComputeLayoutCore(
                elem.FieldType,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                depth,
                isTopLevel: false,
                out var elemLayout
            ) ||
                elemLayout == nil {
                return false
            }
            let total = int64(elemLayout.Size) * int64(inlineArrayLength)
            if total <= 0 || total > int64(int32.MaxValue) {
                return false
            }
            let fieldLayout = ImmutableArray.Create(
                MetadataFieldLayout(elem.Name, 0, elemLayout.Size, elemLayout.Alignment, elem.FieldType)
            )
            layout = MetadataComputedLayout(
                size: int32(total),
                alignment: elemLayout.Alignment,
                kind: kind,
                packingSize: pack,
                explicitSize: 0,
                containsReferences: elemLayout.ContainsReferences,
                isInlineArray: true,
                inlineArrayLength: inlineArrayLength,
                fields: fieldLayout
            )
            return true
        }

        let computedFields = ImmutableArray.CreateBuilder[MetadataFieldLayout](fields.Count)
        var maxAlign = 1
        var unpaddedEnd int64 = 0
        var containsRefs = false

        if kind == LayoutKind.Sequential {
            var currentOffset int64 = 0
            for field in fields {
                if !TryComputeLayoutCore(
                    field.FieldType,
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    depth,
                    isTopLevel: false,
                    out var fieldLayout
                ) ||
                    fieldLayout == nil {
                    return false
                }
                let effectiveAlign = EffectiveFieldAlignment(fieldLayout.Alignment, pack)
                if !TryAlignUp(currentOffset, effectiveAlign, out var fieldOffset) {
                    return false
                }
                let fieldEnd = int64(fieldOffset) + int64(fieldLayout.Size)
                if fieldEnd > int64(int32.MaxValue) {
                    return false
                }
                computedFields.Add(
                    MetadataFieldLayout(field.Name, fieldOffset, fieldLayout.Size, effectiveAlign, field.FieldType)
                )
                currentOffset = fieldEnd
                if effectiveAlign > maxAlign {
                    maxAlign = effectiveAlign
                }
                containsRefs |= fieldLayout.ContainsReferences
            }
            unpaddedEnd = currentOffset
        } else {
            // Explicit layout: every instance field must carry a non-negative offset.
            for field in fields {
                if field.ExplicitOffset < 0 {
                    return false
                }
                if !TryComputeLayoutCore(
                    field.FieldType,
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    depth,
                    isTopLevel: false,
                    out var fieldLayout
                ) ||
                    fieldLayout == nil {
                    return false
                }
                let effectiveAlign = EffectiveFieldAlignment(fieldLayout.Alignment, pack)
                let fieldEnd = int64(field.ExplicitOffset) + int64(fieldLayout.Size)
                if fieldEnd > int64(int32.MaxValue) {
                    return false
                }
                computedFields.Add(
                    MetadataFieldLayout(
                        field.Name,
                        field.ExplicitOffset,
                        fieldLayout.Size,
                        effectiveAlign,
                        field.FieldType
                    )
                )
                if fieldEnd > unpaddedEnd {
                    unpaddedEnd = fieldEnd
                }
                if effectiveAlign > maxAlign {
                    maxAlign = effectiveAlign
                }
                containsRefs |= fieldLayout.ContainsReferences
            }
        }

        // CoreCLR ClassLayout.Size rule: an explicit positive ClassSize sets the exact minimum byte count
        // without rounding up to maxAlign; an unspecified ClassSize (0) rounds max(1, unpaddedEnd) up to maxAlign.
        var totalSize int32
        if explicitSize > 0 {
            let raw = Math.Max(unpaddedEnd, int64(explicitSize))
            if raw > int64(int32.MaxValue) {
                return false
            }
            totalSize = int32(raw)
        } else if unpaddedEnd == 0 {
            totalSize = 1
        } else if !TryAlignUp(unpaddedEnd, maxAlign, out totalSize) {
            return false
        }

        layout = MetadataComputedLayout(
            size: totalSize,
            alignment: maxAlign,
            kind: kind,
            packingSize: pack,
            explicitSize: explicitSize,
            containsReferences: containsRefs,
            isInlineArray: false,
            inlineArrayLength: 0,
            fields: computedFields.MoveToImmutable()
        )
        return true
    }

    private func ClassifyBlittableCore(
        rawType TypeSymbol,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        context CompilationImportContext?,
        depth int32
    ) bool {
        if depth > MaxLayoutRecursionDepth {
            return false
        }
        if rawType.IsStatedNullable || NullableLifting.IsAnyValueTypeNullable(rawType) {
            return false
        }
        let type = UnwrapNonNullable(rawType)
        if object.ReferenceEquals(type, TypeSymbol.Error) {
            return true
        }
        let special = GetBuiltInSpecialType(type)
        if special != SpecialType.None {
            if IsBlittablePrimitive(special) {
                return true
            }
            if unmanaged && IsUnmanagedOnlyPrimitive(special) {
                return true
            }
            return false
        }
        if type is MissingTypeSymbol || object.ReferenceEquals(type, TypeSymbol.Null) || object.ReferenceEquals(
            type,
            TypeSymbol.Never
        ) {
            return false
        }
        if type is ByRefTypeSymbol {
            return false
        }
        if type is PointerTypeSymbol || type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            return true
        }
        if type is EnumSymbol {
            return true
        }
        if unmanaged && type is TypeParameterSymbol tp {
            return Binder.IsUnmanagedTypeForConstraint(tp)
        }
        if type is TypeParameterSymbol {
            return false
        }
        if unmanaged && type is TupleTypeSymbol tupleSym {
            if !visiting.Add(tupleSym) {
                return false
            }
            try {
                for elem in tupleSym.ElementTypes {
                    if !ClassifyBlittableCore(elem, visiting, unmanaged: true, context: context, depth: depth + 1) {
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
            return ClassifySourceStructBlittable(structSym, visiting, unmanaged, context, depth)
        }
        if type is MetadataTypeSymbol metadataType {
            return ClassifyMetadataTypeBlittable(
                metadataType,
                metadataType,
                ImmutableArray[TypeSymbol].Empty,
                visiting,
                unmanaged,
                context,
                depth
            )
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return ClassifyMetadataTypeBlittable(
                constructed,
                constructed.Definition,
                constructed.TypeArguments,
                visiting,
                unmanaged,
                context,
                depth
            )
        }
        return false
    }

    private func ClassifySourceStructBlittable(
        structSym StructSymbol,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        context CompilationImportContext?,
        depth int32
    ) bool {
        if structSym.IsRefStruct {
            return false
        }
        if structSym.IsClass {
            if unmanaged {
                return false
            }
            let layout = structSym.LayoutMetadata
            if layout == nil || (layout.Layout != LayoutKind.Sequential && layout.Layout != LayoutKind.Explicit) {
                return false
            }
        } else if !unmanaged && structSym.LayoutMetadata?.Layout == LayoutKind.Auto {
            return false
        }
        if !visiting.Add(structSym) {
            return false
        }
        try {
            for field in structSym.Fields {
                if field.IsStatic || field.IsConst {
                    continue
                }
                if field.Type is StructSymbol{IsClass: true} ||
                    !ClassifyBlittableCore(field.Type, visiting, unmanaged, context, depth + 1) {
                    return false
                }
            }
            if !structSym.Properties.IsDefaultOrEmpty {
                for property in structSym.Properties {
                    if !property.IsStatic &&
                        !property.IsIndexer &&
                        (property.IsAutoProperty || property.BackingField != nil) {
                        if property.Type is StructSymbol{IsClass: true} ||
                            !ClassifyBlittableCore(property.Type, visiting, unmanaged, context, depth + 1) {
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

    private func ClassifyMetadataTypeBlittable(
        ownerSymbol TypeSymbol,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        context CompilationImportContext?,
        depth int32
    ) bool {
        if !definition.Kinds.IsValueType {
            return false
        }
        if definition.IsByRefLike {
            return false
        }
        if definition.Kinds.IsEnum {
            return true
        }
        let set = definition.Module.Set
        if set.IsWellKnown(definition.Module, definition.Handle, SpecialType.Nullable) {
            return false
        }
        if definition.TypeParameters.Length > 0 {
            if typeArguments.IsDefaultOrEmpty || typeArguments.Length != definition.TypeParameters.Length {
                return false
            }
            if !unmanaged {
                for arg in typeArguments {
                    if ContainsUnboundTypeParameterOrMissing(arg) {
                        return false
                    }
                }
            }
        }
        if !unmanaged {
            let layout = definition.Layout
            if layout == nil || (layout.Kind != LayoutKind.Sequential && layout.Kind != LayoutKind.Explicit) {
                return false
            }
        }
        if !visiting.Add(ownerSymbol) {
            return false
        }
        try {
            let effectiveContext = if context != nil {
                context
            } else if ownerSymbol is ConstructedMetadataTypeSymbol{IsCompilationOwned: true} {
                CompilationImportContext(set, consumerAssemblyName: nil)
            } else {
                default(CompilationImportContext?)
            }
            let typeMap = if typeArguments.IsEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(definition, typeArguments)
            }
            for field in definition.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                let rawFieldType = field.FieldType
                if MetadataTypeKeys.ContainsMissing(rawFieldType) {
                    return false
                }
                let fieldType = if typeMap.IsEmpty {
                    rawFieldType
                } else {
                    MetadataTypeSubstitution.Substitute(set, rawFieldType, typeMap, effectiveContext)
                }
                if fieldType is StructSymbol{IsClass: true} ||
                    !ClassifyBlittableCore(fieldType, visiting, unmanaged, effectiveContext, depth + 1) {
                    return false
                }
            }
            return true
        } finally {
            visiting.Remove(ownerSymbol)
        }
    }

    private func IsBlittablePrimitive(special SpecialType) bool -> switch special {
        case SpecialType.SByte: true
        case SpecialType.Byte: true
        case SpecialType.Int16: true
        case SpecialType.UInt16: true
        case SpecialType.Int32: true
        case SpecialType.UInt32: true
        case SpecialType.Int64: true
        case SpecialType.UInt64: true
        case SpecialType.IntPtr: true
        case SpecialType.UIntPtr: true
        case SpecialType.Single: true
        case SpecialType.Double: true
        default: false
    }

    private func IsUnmanagedOnlyPrimitive(special SpecialType) bool -> special == SpecialType.Boolean ||
        special == SpecialType.Char ||
        special == SpecialType.Decimal

    private func IsKnownReferenceType(type TypeSymbol) bool {
        let special = GetBuiltInSpecialType(type)
        if special == SpecialType.String || special == SpecialType.Object {
            return true
        }
        if type is StructSymbol{IsClass: true} {
            return true
        }
        if type is MetadataTypeSymbol metadataType {
            return !metadataType.Kinds.IsValueType
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        return IsManagedReferenceComposite(type)
    }

    private func IsManagedReferenceComposite(type TypeSymbol) bool -> type is MetadataArrayTypeSymbol ||
        type is RectangularArrayTypeSymbol ||
        type is SliceTypeSymbol ||
        type is ArrayTypeSymbol ||
        type is MapTypeSymbol ||
        type is SequenceTypeSymbol ||
        type is AsyncSequenceTypeSymbol ||
        type is ChannelTypeSymbol ||
        type is FunctionTypeSymbol ||
        type is DelegateTypeSymbol ||
        type is InterfaceSymbol

    private func ContainsUnboundTypeParameterOrMissing(type TypeSymbol?) bool {
        if type == nil {
            return true
        }
        var stack Stack[TypeSymbol]? = nil
        var current TypeSymbol? = type
        while current != nil {
            let node = UnwrapNonNullable(current)
            current = nil
            if node is TypeParameterSymbol || node is MissingTypeSymbol {
                return true
            }
            if node.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
                continue
            }
            for part in MetadataTypeKeys.Parts(node) {
                stack ??= Stack[TypeSymbol]()
                stack.Push(part)
            }
            if node is TupleTypeSymbol tuple {
                for elem in tuple.ElementTypes {
                    stack ??= Stack[TypeSymbol]()
                    stack.Push(elem)
                }
            }
            if stack != nil && stack.Count > 0 {
                current = stack.Pop()
            }
        }
        return false
    }

    private func IsValidPackingSize(pack int32) bool -> pack == 0 ||
        (pack > 0 && pack <= 128 && (pack & (pack - 1)) == 0)

    private func EffectiveFieldAlignment(fieldAlignment int32, pack int32) int32 {
        let clamped = if fieldAlignment < 1 {
            1
        } else {
            fieldAlignment
        }
        return if pack == 0 {
            clamped
        } else {
            Math.Min(clamped, pack)
        }
    }

    private func TryAlignUp(value int64, alignment int32, out aligned int32) bool {
        aligned = 0
        if value < 0 || alignment <= 0 {
            return false
        }
        let rem = value % int64(alignment)
        let rounded = if rem == 0 {
            value
        } else {
            value + (int64(alignment) - rem)
        }
        if rounded > int64(int32.MaxValue) {
            return false
        }
        aligned = int32(rounded)
        return true
    }
}
