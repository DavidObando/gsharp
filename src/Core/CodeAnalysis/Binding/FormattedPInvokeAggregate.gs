// <copyright file="FormattedPInvokeAggregate.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

internal class FormattedPInvokeAggregate {
    private let detector BlittableDetector
    private let disabled bool
    private let visiting HashSet[TypeSymbol] = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
    private let checkedLayouts HashSet[TypeSymbol] = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
    private var conversionCount int32
    private var returnSafe bool = true
    private var ignoredDescriptorField string?

    internal init(detector BlittableDetector, disabled bool) {
        this.detector = detector
        this.disabled = disabled
    }

    internal func Check(type TypeSymbol, isReturn bool, out ignoredField string?) string? {
        let error = this.CheckLayout(type)
        ignoredField = this.ignoredDescriptorField
        if error != nil {
            return error
        }
        if !this.disabled && isReturn && (this.conversionCount != 1 || !this.returnSafe) {
            return "the aggregate does not have a supported return layout"
        }
        return nil
    }

    private func CheckLayout(type TypeSymbol) string? {
        if this.checkedLayouts.Contains(type) {
            return nil
        }
        if !type.IsValueType ||
            TypeSymbol.IsByRefLike(type) ||
            type.IsStatedNullable ||
            NullableLifting.IsAnyValueTypeNullable(type) ||
            !PInvokeBinder.IsStructMarshallingType(type) ||
            IsExcludedFrameworkStruct(type, this.disabled) {
            return "the field type does not have a supported formatted value layout"
        }
        // ADR-0243 does not accept inline arrays. With disabled marshalling the managed layout is the native layout.
        if !this.disabled && IsInlineArray(type) {
            return "inline arrays are not supported in a formatted value layout"
        }
        if this.visiting.Count >= 64 || !this.visiting.Add(type) {
            return "the aggregate layout is recursive or too deeply nested"
        }
        try {
            let error = if type is MetadataTypeSymbol metadata {
                this.CheckMetadataLayout(metadata)
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
                this.CheckReflectionLayout(type, clr)
            } else if type is StructSymbol source {
                this.CheckSourceLayout(source)
            } else {
                "the aggregate layout is unknown"
            }
            if error == nil {
                this.checkedLayouts.Add(type)
            }
            return error
        } catch (e Exception) when e is BadImageFormatException or
            IOException or
            UnauthorizedAccessException or
            TypeLoadException or
            NotSupportedException or
            ArgumentException {
            return "the aggregate metadata could not be read"
        } finally {
            this.visiting.Remove(type)
        }
    }

    private func CheckSourceLayout(type StructSymbol) string? {
        if !IsFormatted(
            type.LayoutMetadata?.Layout ?? LayoutKind.Sequential,
            KnownAttributes.GetSourceStructCharSet(type)
        ) {
            return "the aggregate must have Sequential or Explicit layout"
        }
        for field in type.Fields {
            if !field.IsStatic && !field.IsConst && this.CheckSourceField(field.Name, field.Type, field) is {} error {
                return error
            }
        }
        for property in type.Properties {
            if !property.IsStatic &&
                !property.IsIndexer &&
                (property.IsAutoProperty || property.BackingField != nil) &&
                this.CheckSourceField(property.Name, property.Type, property.BackingField) is {} error {
                return error
            }
        }
        for ev in type.Events {
            if !ev.IsStatic && (ev.IsFieldLike || ev.BackingField != nil) {
                return "'${ev.Name}' is a managed event field"
            }
        }
        return nil
    }

    private func CheckSourceField(name string, type TypeSymbol, field FieldSymbol?) string? {
        let descriptor = field?.MarshalAsMetadata
        let hasAttribute = field != nil &&
            KnownAttributes.FindMarshalAs(KnownAttributes.GetFieldMarshallingAttributes(field)) != nil
        let nativeType = if descriptor != nil {
            int32(descriptor.UnmanagedType)
        } else if hasAttribute {
            -2
        } else {
            -1
        }
        return this.CheckField(name, type, nativeType, descriptor?.SizeConst ?? 0)
    }

    private func CheckMetadataLayout(type MetadataTypeSymbol) string? {
        if type.Layout is not{} layout || !IsFormatted(layout.Kind, layout.CharSet) {
            return "the aggregate must have Sequential or Explicit layout"
        }
        let reader = type.Module.Reader
        let flags = reader.GetTypeDefinition(type.Handle).Attributes
        if (flags & TypeAttributes.StringFormatMask) == TypeAttributes.CustomFormatClass {
            return "the aggregate has an unsupported character format"
        }
        let referenceAssembly = reader.IsAssembly &&
            MetadataAttributes.HasAttribute(
                reader,
                EntityHandle.AssemblyDefinition,
                MetadataAttributes.CompilerServicesNamespace,
                "ReferenceAssemblyAttribute"
            )
        for field in type.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            if referenceAssembly && IsPlaceholderField(field.Name) {
                return "'${field.Name}' does not describe the implementation layout"
            }
            var nativeType = -1
            var sizeConst = 0
            if (field.Flags & FieldAttributes.HasFieldMarshal) != 0 {
                nativeType = ReadFieldMarshalDescriptor(reader, field.Handle, out sizeConst)
            }
            if this.CheckField(field.Name, field.FieldType, nativeType, sizeConst) is {} error {
                return error
            }
        }
        return nil
    }

    private func CheckReflectionLayout(symbol TypeSymbol, type Type) string? {
        if (!type.IsLayoutSequential && !type.IsExplicitLayout) ||
            (type.Attributes & TypeAttributes.StringFormatMask) == TypeAttributes.CustomFormatClass ||
            !IsFormatted(LayoutKind.Sequential, type.StructLayoutAttribute?.CharSet ?? CharSet.None) {
            return "the aggregate must have Sequential or Explicit layout"
        }
        var referenceAssembly = false
        for attribute in type.Assembly.GetCustomAttributesData() {
            if attribute.AttributeType.FullName == "System.Runtime.CompilerServices.ReferenceAssemblyAttribute" {
                referenceAssembly = true
                break
            }
        }
        for field in type.GetFields(
            BindingFlags.DeclaredOnly | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        ) {
            if referenceAssembly && IsPlaceholderField(field.Name) {
                return "'${field.Name}' does not describe the implementation layout"
            }
            var sizeConst = 0
            let nativeType = if (field.Attributes & FieldAttributes.HasFieldMarshal) != 0 {
                ReadReflectionFieldMarshalDescriptor(field, out sizeConst)
            } else {
                -1
            }
            if this.CheckField(
                field.Name,
                MemberLookup.GetClrFieldTypeSymbol(symbol, field),
                nativeType,
                sizeConst
            ) is {} error {
                return error
            }
        }
        return nil
    }

    private func ReadReflectionFieldMarshalDescriptor(field FieldInfo, out sizeConst int32) int32 {
        sizeConst = 0
        if !ClrSignatureMetadata.TryOpenSignatureMetadata(field.Module.Assembly, out var metadata) {
            return -2
        }
        let mvid = field.Module.ModuleVersionId
        let handle = MetadataTokens.FieldDefinitionHandle(field.MetadataToken & 0x00ffffff)
        let (nativeType, count) = metadata.Read[(int32, int32)](
            (reader MetadataReader) -> {
                if reader.GetGuid(reader.GetModuleDefinition().Mvid) != mvid {
                    return (-2, 0)
                }
                let kind = ReadFieldMarshalDescriptor(reader, handle, out var length)
                return (kind, length)
            }
        )
        sizeConst = count
        return nativeType
    }

    private func ReadFieldMarshalDescriptor(
        reader MetadataReader,
        handle FieldDefinitionHandle,
        out sizeConst int32
    ) int32 {
        sizeConst = 0
        let descriptor = reader.GetFieldDefinition(handle).GetMarshallingDescriptor()
        if descriptor.IsNil {
            return -2
        }
        var blob = reader.GetBlobReader(descriptor)
        if blob.RemainingBytes == 0 {
            return -2
        }
        let nativeType = int32(blob.ReadByte())
        if (nativeType == int32(UnmanagedType.ByValTStr) && !blob.TryReadCompressedInteger(out sizeConst)) ||
            blob.RemainingBytes != 0 {
            return -2
        }
        return nativeType
    }

    private func CheckField(name string, type TypeSymbol, nativeType int32, sizeConst int32) string? {
        let fieldType = MetadataModifiers.Strip(type.StripTopLevelReferenceNullability())
        let special = MetadataStructLayout.GetBuiltInSpecialType(fieldType)
        if this.disabled && nativeType != -1 {
            this.ignoredDescriptorField ??= name
        }
        if !DeclarationBinderHandleQueries.IsEnumLikeType(fieldType) && BlittableDetector.IsValueStruct(fieldType) {
            if !this.disabled && nativeType != -1 {
                return "field '$name' has an unsupported aggregate MarshalAs descriptor"
            }
            this.returnSafe = false
            if this.CheckLayout(fieldType) is {} error {
                return "field '$name': $error"
            }
            return nil
        }
        if this.disabled {
            return if special == SpecialType.Boolean ||
                special == SpecialType.Char ||
                this.HasBlittableStorage(fieldType) {
                nil
            } else {
                "field '$name' does not have a supported unmanaged layout"
            }
        }
        if special == SpecialType.Boolean {
            if nativeType == -1 || nativeType == int32(UnmanagedType.I1) || nativeType == int32(UnmanagedType.U1) {
                this.conversionCount++
                this.returnSafe &= nativeType == int32(UnmanagedType.U1)
                return nil
            }
        } else if special == SpecialType.Char {
            if nativeType == -1 || nativeType == int32(UnmanagedType.I2) || nativeType == int32(UnmanagedType.U2) {
                this.conversionCount++
                this.returnSafe = false
                return nil
            }
        } else if special == SpecialType.String {
            if nativeType == int32(UnmanagedType.ByValTStr) && sizeConst > 0 {
                this.conversionCount++
                return nil
            }
        } else if nativeType == -1 && this.HasBlittableStorage(fieldType) {
            return nil
        }
        let descriptor = if nativeType == -1 {
            "no MarshalAs descriptor"
        } else if nativeType == -2 {
            "an unknown MarshalAs descriptor"
        } else {
            "MarshalAs(${cast[UnmanagedType](nativeType)})"
        }
        return "field '$name' of type '${type.Name}' has no supported runtime marshalling representation with $descriptor"
    }

    private func HasBlittableStorage(type TypeSymbol) bool ->
    this.detector.IsBlittable(type) && this.detector.IsUnmanaged(type)

    shared {
        internal func IsExcludedFrameworkStruct(type TypeSymbol, disabled bool) bool {
            let expected = switch type.Name {
                case "DateTime", "System.DateTime": typeof(DateTime)
                case "DateTimeOffset", "System.DateTimeOffset": typeof(DateTimeOffset)
                case "Int128", "System.Int128" when disabled: typeof(Int128)
                case "UInt128", "System.UInt128" when disabled: typeof(UInt128)
                default: default(Type?)
            }
            return expected != nil &&
                DeclarationBinderHandleQueries.MatchesKnownAttributeType(type, expected, requireRuntimeIdentity: true)
        }

        private func IsInlineArray(type TypeSymbol) bool {
            if type is MetadataTypeSymbol metadata {
                return MetadataAttributes.HasAttribute(
                    metadata.Module.Reader,
                    metadata.Handle,
                    MetadataAttributes.CompilerServicesNamespace,
                    MetadataAttributes.InlineArrayName
                )
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
                for attribute in clr.GetCustomAttributesData() {
                    if attribute.AttributeType.FullName == "System.Runtime.CompilerServices.InlineArrayAttribute" {
                        return true
                    }
                }
                return false
            }
            if type is StructSymbol source && !source.Attributes.IsDefaultOrEmpty {
                for attribute in source.Attributes {
                    if DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                        attribute.AttributeType,
                        typeof(InlineArrayAttribute),
                        requireRuntimeIdentity: true
                    ) {
                        return true
                    }
                }
            }
            return false
        }

        private func IsFormatted(layout LayoutKind, charSet CharSet) bool ->
        (layout is LayoutKind.Sequential or LayoutKind.Explicit) &&
            (charSet is CharSet.None or CharSet.Ansi or CharSet.Unicode or CharSet.Auto)

        private func IsPlaceholderField(name string) bool -> name is "_dummyPrimitive" or "_dummy" or "_dummyIntPtr"
    }
}
