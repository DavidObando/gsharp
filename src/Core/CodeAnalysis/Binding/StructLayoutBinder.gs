// <copyright file="StructLayoutBinder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import System.Runtime.InteropServices

/// Helpers for validating and extracting `@StructLayout(LayoutKind.…)`
/// and `@FieldOffset(N)` attribute metadata from struct and class
/// declarations (ADR-0093 / issue #759). The resolved values are written
/// onto (cref:StructSymbol.LayoutMetadata) and
/// (cref:FieldSymbol.ExplicitOffset); the emitter consumes them to
/// pick the right CLR (cref:System.Reflection.TypeAttributes)
/// layout flag and to write the matching `ClassLayout` /
/// `FieldLayout` rows. Reports GS0346–GS0350 on any malformed input.
internal shared class StructLayoutBinder {
    /// Bounds the nested-field walk of (cref:TryGetOverlapStorageSize).
    private const MaxFieldNestingDepth int32 = 16

    /// When [`structSymbol`](paramref) carries a
    /// `@StructLayout(LayoutKind.…)` annotation, validates the shape,
    /// builds a (cref:StructLayoutMetadata), and attaches it to the
    /// symbol. Independently of the type-level annotation, also validates
    /// each field's `@FieldOffset(N)` annotation and writes the
    /// resolved offset onto the field symbol.
    /// @param structSymbol The bound struct or class symbol.
    /// @param diagnostics The diagnostics bag for the declaring binder.
    internal func ResolveLayoutAndFieldOffsets(structSymbol StructSymbol, diagnostics DiagnosticBag) {
        let typeAttr = KnownAttributes.FindStructLayout(structSymbol.Attributes)
        let metadata StructLayoutMetadata? = ExtractStructLayout(typeAttr, diagnostics)
        if metadata != nil {
            structSymbol.SetLayoutMetadata(metadata)
        }
        // Effective layout for field-offset validation: a missing
        // @StructLayout annotation defaults to Sequential for structs and
        // Auto for classes (matching the C# defaults). Auto-layout types
        // are not P/Invoke-portable; the GS0349 check in PInvokeBinder
        // separately rejects them — at this point we only need to know
        // whether the type is Explicit-layout so we can validate
        // @FieldOffset placements.
        let isExplicit = metadata?.Layout == LayoutKind.Explicit
        for field in structSymbol.Fields {
            if KnownAttributes.GetFieldMarshallingAttributes(field).IsDefaultOrEmpty {
                if isExplicit {
                    // Every field of an Explicit-layout struct or class must carry
                    // a @FieldOffset annotation; missing offsets are GS0347.
                    diagnostics.ReportFieldOffsetRequiredOnExplicitLayout(
                        FieldIdentifierLocation(structSymbol, field),
                        field.Name,
                        structSymbol.Name
                    )
                }
                continue
            }
            let fieldOffsetAttr BoundAttribute? = KnownAttributes.FindFieldOffset(
                KnownAttributes.GetFieldMarshallingAttributes(field)
            )
            if fieldOffsetAttr == nil {
                if isExplicit {
                    diagnostics.ReportFieldOffsetRequiredOnExplicitLayout(
                        FieldIdentifierLocation(structSymbol, field),
                        field.Name,
                        structSymbol.Name
                    )
                }
                continue
            }
            // @FieldOffset is only valid inside Explicit-layout types.
            // For a non-Explicit type (including a missing annotation that
            // defaults to Sequential/Auto), report GS0348.
            if !isExplicit {
                diagnostics.ReportFieldOffsetInvalidOnNonExplicitLayout(
                    fieldOffsetAttr.Syntax.Location,
                    field.Name,
                    structSymbol.Name
                )
                continue
            }
            let offsetArgument BoundAttributeArgument? = fieldOffsetAttr.GetConstructorArgument(0, "offset")
            if offsetArgument == nil ||
                !TryReadInt32(ImmutableArray.Create(offsetArgument), out var offset) ||
                offset < 0 {
                let raw = offsetArgument?.Value?.ToString() ?? "<missing>"
                diagnostics.ReportFieldOffsetInvalidValue(fieldOffsetAttr.Syntax.Location, raw)
                continue
            }
            field.SetExplicitOffset(offset)
        }
    }

    internal func BindBackingFieldAttributes(
        field FieldSymbol?,
        attributes ImmutableArray[BoundAttribute],
        diagnostics DiagnosticBag
    ) {
        if attributes.IsDefaultOrEmpty {
            return
        }
        let fieldAttributes = attributes
            .Where((a BoundAttribute) -> a.Target == AttributeTargetKind.Field)
            .ToImmutableArray()
        if field == nil {
            for attribute in fieldAttributes {
                if KnownAttributes.IsPseudoCustomAttribute(attribute) {
                    diagnostics.ReportAttributeTargetInvalidForPosition(
                        attribute.Syntax.Target?.KindIdentifier.Location ?? attribute.Syntax.Location,
                        "field",
                        "a member without a backing field"
                    )
                }
            }
            return
        }
        if !fieldAttributes.IsDefaultOrEmpty {
            field.SetAttributes(field.Attributes.AddRange(fieldAttributes))
        }
    }

    internal func BindFieldMarshalAs(field FieldSymbol, diagnostics DiagnosticBag) {
        let attr = KnownAttributes.FindMarshalAs(KnownAttributes.GetFieldMarshallingAttributes(field))
        if attr != nil && field.Type != TypeSymbol.Error {
            field.MarshalAsMetadata = PInvokeBinder.BindMarshalAsMetadata(
                attr,
                field.Type,
                field.Name,
                attr.Syntax.Location,
                false,
                true,
                diagnostics
            )
        }
    }

    /// Reports CLR-invalid reference field alignment and overlaps after all type bodies are bound.
    /// @param structSymbol The fully bound struct symbol.
    /// @param diagnostics The compilation diagnostics.
    internal func ReportReferenceFieldOverlaps(structSymbol StructSymbol, diagnostics DiagnosticBag) {
        if structSymbol.LayoutMetadata?.Layout != LayoutKind.Explicit {
            return
        }
        for var i = 0; i < structSymbol.Fields.Length; i++ {
            let left = structSymbol.Fields[i]
            if left.ExplicitOffset is not int32 leftOffset {
                continue
            }
            let leftIsReference = IsReferenceFieldType(left.Type)
            if leftIsReference && TryGetMisalignedTarget(leftOffset, out var leftPointerSize) {
                diagnostics.ReportExplicitLayoutReferenceStorageInvalid(
                    FieldIdentifierLocation(structSymbol, left),
                    structSymbol.Name,
                    left.Name,
                    "its offset $leftOffset is not aligned to pointer size $leftPointerSize"
                )
                continue
            }
            for var j = i + 1; j < structSymbol.Fields.Length; j++ {
                let right = structSymbol.Fields[j]
                if right.ExplicitOffset is not int32 rightOffset {
                    continue
                }
                let rightIsReference = IsReferenceFieldType(right.Type)
                if (rightIsReference && TryGetMisalignedTarget(rightOffset, out var _)) ||
                    leftIsReference == rightIsReference {
                    continue
                }
                let reference = if leftIsReference { left } else { right }
                let referenceOffset = if leftIsReference { leftOffset } else { rightOffset }
                let nonReference = if leftIsReference { right } else { left }
                let nonReferenceOffset = if leftIsReference { rightOffset } else { leftOffset }
                if OverlapsOnAnyTarget(referenceOffset, nonReferenceOffset, nonReference.Type) {
                    diagnostics.ReportExplicitLayoutReferenceStorageInvalid(
                        FieldIdentifierLocation(structSymbol, nonReference),
                        structSymbol.Name,
                        reference.Name,
                        "it overlaps non-reference field '${nonReference.Name}'"
                    )
                }
            }
        }
    }

    /// Finds a target pointer size that [`offset`](paramref) misaligns a reference for (issue #6786). gsc
    /// emits AnyCPU images, so a layout must hold for every target pointer size, not for the pointers of
    /// the compiler process: a layout that only 32-bit rejects would otherwise fail at type load there.
    /// @param offset The explicit offset of the reference field.
    /// @param pointerSize The smallest rejecting target pointer size on success.
    /// @returns True when a target rejects the offset.
    private func TryGetMisalignedTarget(offset int32, out pointerSize int32) bool {
        for target in LayoutPointerSize.Targets {
            if offset % target != 0 {
                pointerSize = target
                return true
            }
        }
        pointerSize = 0
        return false
    }

    /// True when the reference field at [`referenceOffset`](paramref) overlaps the non-reference field at
    /// [`nonReferenceOffset`](paramref) at any target pointer size (issue #6786).
    private func OverlapsOnAnyTarget(
        referenceOffset int32,
        nonReferenceOffset int32,
        nonReferenceType TypeSymbol
    ) bool {
        for pointerSize in LayoutPointerSize.Targets {
            if !TryGetOverlapStorageSize(nonReferenceType, out var nonReferenceSize, pointerSize) {
                continue
            }
            let referenceEnd = int64(referenceOffset) + int64(pointerSize)
            let nonReferenceEnd = int64(nonReferenceOffset) + int64(nonReferenceSize)
            if int64(referenceOffset) < nonReferenceEnd && int64(nonReferenceOffset) < referenceEnd {
                return true
            }
        }
        return false
    }

    /// Measures [`type`](paramref) for the overlap check at [`pointerSize`](paramref), allowing managed
    /// references. A sequential struct that holds a managed reference is promoted to auto layout by
    /// CoreCLR, so it has no exact computable size; its fields still occupy at least their own storage,
    /// so the sum of the field sizes is a sound lower bound for deciding that a reference overlaps it.
    /// PR #6820 review: without this the measurement failed and GS0518 was silently dropped.
    /// @param type The non-reference field type to measure.
    /// @param size The storage size, or a lower bound on it, on success.
    /// @param pointerSize Target pointer size in bytes.
    /// @param depth The recursion depth guard.
    /// @returns Whether a sound size (or lower bound) is known.
    private func TryGetOverlapStorageSize(type TypeSymbol, out size int32, pointerSize int32, depth int32 = 0) bool {
        size = 0
        if depth > MaxFieldNestingDepth {
            return false
        }
        if TryGetStorageSize(type, out size, pointerSize) {
            return true
        }
        if IsReferenceFieldType(type) {
            size = pointerSize
            return true
        }
        if type is StructSymbol structType && !structType.IsClass {
            var total int64 = 0
            for field in structType.Fields {
                if field.IsStatic || field.IsConst {
                    continue
                }
                if !TryGetOverlapStorageSize(field.Type, out var fieldSize, pointerSize, depth + 1) {
                    return false
                }
                total = total + int64(fieldSize)
            }
            if total <= 0 || total > int64(int32.MaxValue) {
                return false
            }
            size = int32(total)
            return true
        }
        return false
    }

    private func IsReferenceFieldType(type TypeSymbol) bool {
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return IsReferenceFieldType(nullableUnderlying)
        }
        return type == TypeSymbol.Object || Binder.IsReferenceTypeForConstraint(type)
    }

    /// Reads the storage size of [`type`](paramref) in bytes.
    /// @param type The field type to measure.
    /// @param size The storage size on success.
    /// @param pointerSize Target pointer size in bytes (`4` or `8`; `0` measures with the host's pointers,
    /// which only a comparison against host reflection may ask for).
    internal func TryGetStorageSize(type TypeSymbol, out size int32, pointerSize int32 = 0) bool {
        size = 0
        let effectivePointerSize = if pointerSize == 0 { LayoutPointerSize.Host } else { pointerSize }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TryGetStorageSize(annotatedBase, out size, pointerSize)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TryGetStorageSize(platformUnderlying, out size, pointerSize)
        }
        if type.IsStatedNullable {
            return TryGetSymbolicStorageSize(type, out size, pointerSize) ||
                (pointerSize == 0 && TryGetClrStorageSize(LayoutHostTypes.TryResolveHostType(type), out size))
        }
        if type is EnumSymbol enumType {
            return TryGetStorageSize(enumType.UnderlyingType, out size, pointerSize)
        }
        if type is PointerTypeSymbol ||
            type is ByRefTypeSymbol ||
            type is FunctionPointerTypeSymbol ||
            type is MetadataFunctionPointerTypeSymbol {
            size = effectivePointerSize
            return true
        }
        if LayoutHostTypes.TryGetBuiltInStorageSize(type, out size, effectivePointerSize) {
            return true
        }
        if type is StructSymbol structType {
            if structType.IsClass {
                return false
            }
            // ADR-0209 sections 8 and 15: a runtime-backed imported aggregate keeps its declared size
            // only in its CLR type, so it is still measured there; its size does not depend on the
            // target pointer size either way. A source struct is measured symbolically (issue #6786),
            // since its native-sized fields do.
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(structType, out var structClr) &&
                TryGetClrStorageSize(structClr, out size) {
                return true
            }
            return TryGetSymbolicStorageSize(structType, out size, pointerSize) ||
                (pointerSize == 0 && StructValue.TryGetStorageSize(structType, out size))
        }
        // ADR-0209 sections 8 and 15: Marshal.SizeOf fails on MLC-loaded imported types, so
        // handle-backed imported types keep the same false result until PR 6 symbolic layout.
        if type is MetadataTypeSymbol || type is ConstructedMetadataTypeSymbol {
            return TryGetSymbolicStorageSize(type, out size, pointerSize)
        }
        return TryGetSymbolicStorageSize(type, out size, pointerSize) ||
            (
                pointerSize == 0 &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) &&
                    TryGetClrStorageSize(legacyClr, out size)
            )
    }

    /// Issue #6786 / PR #6820 review: measures [`type`](paramref) for the target without the host's
    /// pointers, so a 32-bit host and a 64-bit host report the same explicit-layout diagnostics.
    /// @param type The field type to measure.
    /// @param size The storage size on success.
    /// @param pointerSize Target pointer size in bytes, or `0` for the host comparison, which keeps
    /// reading host reflection so that it compares like with like.
    /// @returns Whether the type has a deterministic storage size at that pointer size.
    private func TryGetSymbolicStorageSize(type TypeSymbol, out size int32, pointerSize int32) bool {
        size = 0
        if pointerSize == 0 {
            return false
        }
        // PR #6820 review: a struct that contains a managed reference still occupies a known number of
        // bytes at a given pointer size, and dropping it here silently dropped GS0518 for an overlap
        // with such a field. Managed references measure as pointer-sized slots.
        if !MetadataStructLayout.TryComputeLayout(
            type,
            out var layout,
            pointerSize: pointerSize,
            allowManagedReferences: true
        ) {
            return false
        }
        if layout is {} computed {
            size = computed.Size
            return true
        }
        return false
    }

    private func TryGetClrStorageSize(type Type?, out size int32) bool {
        size = 0
        if type == nil || !type.IsValueType {
            return false
        }
        try {
            size = Marshal.SizeOf(type)
            return true
        } catch (ArgumentException) {
            return false
        }
    }

    private func ExtractStructLayout(attribute BoundAttribute?, diagnostics DiagnosticBag) StructLayoutMetadata? {
        if attribute == nil {
            return nil
        }
        // 1) Positional LayoutKind. Reject Auto (ADR-0093 §1 / GS0346).
        var layout = LayoutKind.Sequential
        if attribute.GetConstructorArgument(0, "layoutKind") is {} layoutArgument {
            let raw object? = layoutArgument.Value
            if raw != nil && KnownAttributes.TryConvertAttributeEnum[LayoutKind](raw, out var parsed) {
                if parsed != LayoutKind.Sequential && parsed != LayoutKind.Explicit {
                    diagnostics.ReportStructLayoutInvalidLayoutKind(attribute.Syntax.Location, parsed.ToString())
                    return nil
                }
                layout = parsed
            } else {
                diagnostics.ReportStructLayoutInvalidLayoutKind(attribute.Syntax.Location, raw?.ToString() ?? "<null>")
                return nil
            }
        }
        // 2) Optional named arguments.
        var pack int32? = nil
        var size int32? = nil
        for named in attribute.NamedArguments {
            switch named.Name {
                case "Pack" {
                    if TryConvertToInt32(named.Value, out var packValue) &&
                        (packValue is 0 or 1 or 2 or 4 or 8 or 16 or 32 or 64 or 128) {
                        pack = packValue
                    } else {
                        diagnostics.ReportStructLayoutInvalidNamedArgument(
                            attribute.Syntax.Location,
                            "Pack",
                            named.Value?.ToString() ?? "<null>"
                        )
                        return nil
                    }
                }
                case "Size" {
                    if TryConvertToInt32(named.Value, out var sizeValue) && sizeValue >= 0 {
                        size = sizeValue
                    } else {
                        diagnostics.ReportStructLayoutInvalidNamedArgument(
                            attribute.Syntax.Location,
                            "Size",
                            named.Value?.ToString() ?? "<null>"
                        )
                        return nil
                    }
                }
                case "CharSet" {
                    if !(
                        named.Value is {} value &&
                            KnownAttributes.TryConvertAttributeEnum[CharSet](value, out var parsed) &&
                            Enum.IsDefined(typeof(CharSet), parsed)
                    ) {
                        diagnostics.ReportDllImportInvalidCharSet(
                            attribute.Syntax.Location,
                            named.Value?.ToString() ?? "<null>"
                        )
                    }
                }
                default { }
            }
        }
        return StructLayoutMetadata(layout, pack, size)
    }

    private func TryReadInt32(positional ImmutableArray[BoundAttributeArgument], out value int32) bool {
        value = 0
        if positional.IsDefaultOrEmpty {
            return false
        }
        return TryConvertToInt32(positional[0].Value, out value)
    }

    private func TryConvertToInt32(value object?, out result int32) bool {
        result = 0
        switch value {
            case i is int32 {
                result = i
                return true
            }
            case l is int64 when l >= int64(int32.MinValue) && l <= int64(int32.MaxValue) {
                result = int32(l)
                return true
            }
            case s is int16 {
                result = s
                return true
            }
            case b is uint8 {
                result = b
                return true
            }
            case sb is int8 {
                result = sb
                return true
            }
            case us is uint16 {
                result = us
                return true
            }
            case ui is uint32 when ui <= uint32(int32.MaxValue) {
                result = int32(ui)
                return true
            }
            default {
                return false
            }
        }
    }

    private func FieldIdentifierLocation(structSymbol StructSymbol, field FieldSymbol) TextLocation {
        let decl StructDeclarationSyntax? = structSymbol.Declaration
        if decl != nil {
            for fieldSyntax in decl.Fields {
                if fieldSyntax.Identifier?.ValueText == field.Name {
                    return fieldSyntax.Identifier.Location
                }
            }
            if decl.PrimaryConstructorParameters is {} primaryParams {
                for paramSyntax in primaryParams {
                    if paramSyntax.Identifier?.ValueText == field.Name {
                        return paramSyntax.Identifier!!.Location
                    }
                }
            }
            return decl.Identifier?.Location ?? default(TextLocation)
        }
        return default(TextLocation)
    }

    internal func ValidateExplicitLayoutAutoProperties(structSymbol StructSymbol, diagnostics DiagnosticBag) {
        if structSymbol.LayoutMetadata?.Layout != LayoutKind.Explicit {
            return
        }
        for prop in structSymbol.Properties {
            if prop.IsStatic ||
                !prop.IsAutoProperty ||
                prop.BackingField == nil ||
                !prop.OwnsBackingField(structSymbol) {
                continue
            }
            diagnostics.ReportFieldOffsetRequiredOnExplicitLayout(
                PropertyIdentifierLocation(structSymbol, prop),
                prop.Name,
                structSymbol.Name
            )
        }
    }

    private func PropertyIdentifierLocation(structSymbol StructSymbol, prop PropertySymbol) TextLocation {
        if prop.Declaration is {} propDecl {
            return propDecl.Identifier.Location
        }
        if structSymbol.Declaration?.PrimaryConstructorParameters is {} primaryParams {
            for paramSyntax in primaryParams {
                if paramSyntax.Identifier?.ValueText == prop.Name {
                    return paramSyntax.Identifier!!.Location
                }
            }
        }
        return structSymbol.Declaration?.Identifier?.Location ?? default(TextLocation)
    }
}
