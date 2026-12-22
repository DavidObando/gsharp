// <copyright file="MetadataAttributes.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.InteropServices

/// The layout metadata of a type definition: layout kind, packing size, explicit class size, and character set
/// (ADR-0209 Q20).
internal class MetadataTypeLayout {
    internal init(kind LayoutKind, packingSize int32, size int32, charSet CharSet = CharSet.Ansi) {
        Kind = kind
        PackingSize = packingSize
        Size = size
        CharSet = charSet
    }

    internal prop Kind LayoutKind

    internal prop PackingSize int32

    internal prop Size int32

    internal prop CharSet CharSet
}

/// Decoded `[System.ObsoleteAttribute]` metadata read directly from a custom attribute blob (ADR-0209 Q16).
internal class MetadataObsoleteInfo {
    internal init(message string?, isError bool, diagnosticId string?, urlFormat string?) {
        Message = message
        IsError = isError
        DiagnosticId = diagnosticId
        UrlFormat = urlFormat
    }

    internal prop Message string?

    internal prop IsError bool

    internal prop DiagnosticId string?

    internal prop UrlFormat string?
}

/// Decoded default-value metadata of a handle-backed parameter (ADR-0209 Q9, Q19).
/// @remarks `HasSimpleValue` is true when `RawValue` carries the exact constant (primitive, string, decimal, DateTime,
/// null, `Missing.Value`, or `DBNull.Value`); it is false for non-null complex `[DefaultParameterValue]` arguments
/// (such as enums, `Type`, or arrays) whose runtime objects are never constructed by the handle model.
internal class MetadataParameterDefault {
    internal init(hasDefaultValue bool, hasSimpleValue bool, rawValue object?, isNullDefault bool) {
        HasDefaultValue = hasDefaultValue
        HasSimpleValue = hasSimpleValue
        RawValue = rawValue
        IsNullDefault = isNullDefault
    }

    internal prop HasDefaultValue bool

    internal prop HasSimpleValue bool

    internal prop RawValue object?

    /// Gets whether the parameter carries an optional null, missing, or DBNull default value (Q9).
    internal prop IsNullDefault bool
}

/// Decoded compiler-recognised use-site attribute metadata.
internal class MetadataUseSiteAttribute {
    internal init(diagnosticId string?, message string?, urlFormat string?) {
        DiagnosticId = diagnosticId
        Message = message
        UrlFormat = urlFormat
    }

    internal prop DiagnosticId string?

    internal prop Message string?

    internal prop UrlFormat string?
}

/// Handle-backed custom-attribute, constant-table, and layout readers (ADR-0209 Q9, Q16, Q19, Q20).
/// @remarks Attributes are matched by namespace and name and decoded from their blobs directly; no attribute type is
/// ever constructed or loaded through reflection.
internal shared class MetadataAttributes {
    internal const SystemNamespace string = "System"
    internal const ReflectionNamespace string = "System.Reflection"
    internal const CompilerServicesNamespace string = "System.Runtime.CompilerServices"
    internal const CodeAnalysisNamespace string = "System.Diagnostics.CodeAnalysis"
    internal const ComponentModelNamespace string = "System.ComponentModel"
    internal const InteropServicesNamespace string = "System.Runtime.InteropServices"

    internal const ObsoleteName string = "ObsoleteAttribute"
    internal const ByRefLikeObsoleteMessage string =
    "Types with embedded references are not supported in this version of your compiler."
    internal const AllowNullName string = "AllowNullAttribute"
    internal const ParamArrayName string = "ParamArrayAttribute"
    internal const ExtensionName string = "ExtensionAttribute"
    internal const IsReadOnlyName string = "IsReadOnlyAttribute"
    internal const RequiresLocationName string = "RequiresLocationAttribute"
    internal const IsByRefLikeName string = "IsByRefLikeAttribute"
    internal const InlineArrayName string = "InlineArrayAttribute"
    internal const DoesNotReturnName string = "DoesNotReturnAttribute"
    internal const EditorBrowsableName string = "EditorBrowsableAttribute"
    internal const DecimalConstantName string = "DecimalConstantAttribute"
    internal const DateTimeConstantName string = "DateTimeConstantAttribute"
    internal const DefaultParameterValueName string = "DefaultParameterValueAttribute"
    internal const InternalsVisibleToName string = "InternalsVisibleToAttribute"
    internal const AssemblyMetadataName string = "AssemblyMetadataAttribute"
    internal const ExperimentalName string = "ExperimentalAttribute"
    internal const RequiresUnreferencedCodeName string = "RequiresUnreferencedCodeAttribute"
    internal const RequiresDynamicCodeName string = "RequiresDynamicCodeAttribute"
    internal const RequiresAssemblyFilesName string = "RequiresAssemblyFilesAttribute"

    /// Tells whether a custom attribute names a top-level attribute type by namespace and name.
    internal func IsAttribute(
        reader MetadataReader,
        attribute CustomAttribute,
        expectedNamespace string,
        expectedName string
    ) bool {
        let constructor = attribute.Constructor
        var typeNamespace = default(StringHandle)
        var typeName = default(StringHandle)
        if constructor.Kind == HandleKind.MemberReference {
            var parent = reader.GetMemberReference(cast[MemberReferenceHandle](constructor)).Parent
            if parent.Kind == HandleKind.TypeSpecification {
                try {
                    let spec = reader.GetTypeSpecification(cast[TypeSpecificationHandle](parent))
                    var blob = reader.GetBlobReader(spec.Signature)
                    if blob.RemainingBytes < 2 {
                        return false
                    }
                    var code = blob.ReadByte()
                    while code == 0x1F || code == 0x20 {
                        let _ = blob.ReadTypeHandle()
                        if blob.RemainingBytes < 2 {
                            return false
                        }
                        code = blob.ReadByte()
                    }
                    if code != 0x12 && code != 0x11 {
                        return false
                    }
                    let inner = blob.ReadTypeHandle()
                    if blob.RemainingBytes != 0 {
                        return false
                    }
                    parent = inner
                } catch (BadImageFormatException) {
                    return false
                }
            }
            if parent.Kind == HandleKind.TypeReference {
                let reference = reader.GetTypeReference(cast[TypeReferenceHandle](parent))
                if reference.ResolutionScope.Kind == HandleKind.TypeReference {
                    return false
                }
                typeNamespace = reference.Namespace
                typeName = reference.Name
            } else if parent.Kind == HandleKind.TypeDefinition {
                let definition = reader.GetTypeDefinition(cast[TypeDefinitionHandle](parent))
                if definition.IsNested {
                    return false
                }
                typeNamespace = definition.Namespace
                typeName = definition.Name
            } else {
                return false
            }
        } else if constructor.Kind == HandleKind.MethodDefinition {
            let declaring = reader.GetTypeDefinition(
                reader.GetMethodDefinition(cast[MethodDefinitionHandle](constructor)).GetDeclaringType()
            )
            typeNamespace = declaring.Namespace
            typeName = declaring.Name
        } else {
            return false
        }
        return reader.GetString(typeName) == expectedName && reader.GetString(typeNamespace) == expectedNamespace
    }

    /// Tells whether an entity carries a custom attribute matching namespace and name.
    internal func HasAttribute(
        reader MetadataReader,
        entity EntityHandle,
        expectedNamespace string,
        expectedName string
    ) bool {
        if entity.IsNil {
            return false
        }
        for handle in reader.GetCustomAttributes(entity) {
            if IsAttribute(reader, reader.GetCustomAttribute(handle), expectedNamespace, expectedName) {
                return true
            }
        }
        return false
    }

    /// Finds the first custom attribute on an entity matching namespace and name.
    internal func TryFindAttribute(
        reader MetadataReader,
        entity EntityHandle,
        expectedNamespace string,
        expectedName string,
        out found CustomAttribute
    ) bool {
        found = default(CustomAttribute)
        if entity.IsNil {
            return false
        }
        for handle in reader.GetCustomAttributes(entity) {
            let attribute = reader.GetCustomAttribute(handle)
            if IsAttribute(reader, attribute, expectedNamespace, expectedName) {
                found = attribute
                return true
            }
        }
        return false
    }

    /// Reads the signature blob of an attribute constructor, or the empty handle when unsupported.
    internal func ConstructorSignature(reader MetadataReader, constructor EntityHandle) BlobHandle {
        if constructor.Kind == HandleKind.MemberReference {
            return reader.GetMemberReference(cast[MemberReferenceHandle](constructor)).Signature
        }
        if constructor.Kind == HandleKind.MethodDefinition {
            return reader.GetMethodDefinition(cast[MethodDefinitionHandle](constructor)).Signature
        }
        return default(BlobHandle)
    }

    /// Reads the declared parameter count of a method signature blob.
    internal func MethodSignatureParameterCount(reader MetadataReader, signature BlobHandle) int32 {
        if signature.IsNil {
            return -1
        }
        var blob = reader.GetBlobReader(signature)
        if blob.RemainingBytes < 2 {
            return -1
        }
        let header = blob.ReadByte()
        // Generic method signatures place the generic arity before the parameter count.
        if (header & 0x10) != 0 {
            if !blob.TryReadCompressedInteger(out _) {
                return -1
            }
        }
        return if blob.TryReadCompressedInteger(out var count) {
            count
        } else {
            -1
        }
    }

    /// Decodes a `Constant` table row into its boxed CLR value (`null` for `NullReference`).
    internal func TryReadConstant(reader MetadataReader, handle ConstantHandle, out value object?) bool {
        value = nil
        if handle.IsNil {
            return false
        }
        let constant = reader.GetConstant(handle)
        var blob = reader.GetBlobReader(constant.Value)
        switch constant.TypeCode {
            case ConstantTypeCode.Boolean {
                if blob.RemainingBytes < 1 {
                    return false
                }
                value = blob.ReadBoolean()
                return true
            }
            case ConstantTypeCode.Char {
                if blob.RemainingBytes < 2 {
                    return false
                }
                value = blob.ReadChar()
                return true
            }
            case ConstantTypeCode.SByte {
                if blob.RemainingBytes < 1 {
                    return false
                }
                value = blob.ReadSByte()
                return true
            }
            case ConstantTypeCode.Byte {
                if blob.RemainingBytes < 1 {
                    return false
                }
                value = blob.ReadByte()
                return true
            }
            case ConstantTypeCode.Int16 {
                if blob.RemainingBytes < 2 {
                    return false
                }
                value = blob.ReadInt16()
                return true
            }
            case ConstantTypeCode.UInt16 {
                if blob.RemainingBytes < 2 {
                    return false
                }
                value = blob.ReadUInt16()
                return true
            }
            case ConstantTypeCode.Int32 {
                if blob.RemainingBytes < 4 {
                    return false
                }
                value = blob.ReadInt32()
                return true
            }
            case ConstantTypeCode.UInt32 {
                if blob.RemainingBytes < 4 {
                    return false
                }
                value = blob.ReadUInt32()
                return true
            }
            case ConstantTypeCode.Int64 {
                if blob.RemainingBytes < 8 {
                    return false
                }
                value = blob.ReadInt64()
                return true
            }
            case ConstantTypeCode.UInt64 {
                if blob.RemainingBytes < 8 {
                    return false
                }
                value = blob.ReadUInt64()
                return true
            }
            case ConstantTypeCode.Single {
                if blob.RemainingBytes < 4 {
                    return false
                }
                value = blob.ReadSingle()
                return true
            }
            case ConstantTypeCode.Double {
                if blob.RemainingBytes < 8 {
                    return false
                }
                value = blob.ReadDouble()
                return true
            }
            case ConstantTypeCode.String {
                if (blob.Length & 1) != 0 {
                    return false
                }
                value = blob.ReadUTF16(blob.Length)
                return true
            }
            case ConstantTypeCode.NullReference {
                if blob.Length != 4 || blob.ReadUInt32() != 0 {
                    return false
                }
                value = nil
                return true
            }
            default {
                return false
            }
        }
    }

    /// Reads the default value of a parameter row from its `Constant` row or default-value custom attributes.
    internal func ReadParameterDefault(
        reader MetadataReader,
        handle ParameterHandle,
        attributes ParameterAttributes
    ) MetadataParameterDefault {
        let isOptional = (attributes & ParameterAttributes.Optional) != 0
        if handle.IsNil {
            return if isOptional {
                MetadataParameterDefault(false, true, Missing.Value, true)
            } else {
                MetadataParameterDefault(false, true, DBNull.Value, false)
            }
        }
        let hasDecimalConstant = TryReadDecimalConstant(reader, handle, out var decimalValue)
        if (attributes & ParameterAttributes.HasDefault) != 0 {
            let constantHandle = reader.GetParameter(handle).GetDefaultValue()
            if constantHandle.IsNil {
                throw BadImageFormatException("Parameter has HasDefault without a Constant row.")
            }
            if !TryReadConstant(reader, constantHandle, out var constantValue) {
                throw BadImageFormatException("Parameter Constant row has a malformed or unsupported payload.")
            }
            let isNull = constantValue == nil && !hasDecimalConstant
            return MetadataParameterDefault(true, true, constantValue, isNull)
        }
        if hasDecimalConstant {
            return MetadataParameterDefault(true, true, decimalValue, false)
        }
        if TryReadDateTimeConstant(reader, handle, out var dateTimeValue) {
            return MetadataParameterDefault(true, true, dateTimeValue, false)
        }
        if TryReadDefaultParameterValue(reader, handle, out var hasSimple, out var rawAttrValue, out var attrIsNull) {
            return MetadataParameterDefault(true, hasSimple, rawAttrValue, attrIsNull)
        }
        return if isOptional {
            MetadataParameterDefault(false, true, Missing.Value, true)
        } else {
            MetadataParameterDefault(false, true, DBNull.Value, false)
        }
    }

    /// Decodes `[DecimalConstantAttribute]` on a field or parameter without constructing the attribute type.
    /// Returns `false` when the attribute is absent; throws (cref:BadImageFormatException) when present with a
    /// malformed or truncated payload.
    internal func TryReadDecimalConstant(reader MetadataReader, entity EntityHandle, out value decimal) bool {
        value = default(decimal)
        if !TryFindAttribute(reader, entity, CompilerServicesNamespace, DecimalConstantName, out var attribute) {
            return false
        }
        if MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor)) != 5 {
            throw BadImageFormatException("DecimalConstantAttribute has an unsupported constructor signature.")
        }
        var blob = reader.GetBlobReader(attribute.Value)
        // Prolog (1, 0), byte scale, byte sign, uint32 hi, uint32 mid, uint32 low.
        if blob.RemainingBytes < 16 || blob.ReadUInt16() != 1 {
            throw BadImageFormatException("DecimalConstantAttribute has a malformed or truncated payload.")
        }
        let scale = blob.ReadByte()
        if scale > 28 {
            throw BadImageFormatException("DecimalConstantAttribute scale exceeds 28.")
        }
        let sign = blob.ReadByte()
        let hi = blob.ReadInt32()
        let mid = blob.ReadInt32()
        let low = blob.ReadInt32()
        value = Decimal(low, mid, hi, sign != 0, scale)
        return true
    }

    /// Decodes `[DateTimeConstantAttribute]` on a field or parameter without constructing the attribute type.
    /// Returns `false` when the attribute is absent; throws (cref:BadImageFormatException) when present with a
    /// malformed or truncated payload.
    internal func TryReadDateTimeConstant(reader MetadataReader, entity EntityHandle, out value DateTime) bool {
        value = default(DateTime)
        if !TryFindAttribute(reader, entity, CompilerServicesNamespace, DateTimeConstantName, out var attribute) {
            return false
        }
        if MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor)) != 1 {
            throw BadImageFormatException("DateTimeConstantAttribute has an unsupported constructor signature.")
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 10 || blob.ReadUInt16() != 1 {
            throw BadImageFormatException("DateTimeConstantAttribute has a malformed or truncated payload.")
        }
        let ticks = blob.ReadInt64()
        if ticks < DateTime.MinValue.Ticks || ticks > DateTime.MaxValue.Ticks {
            throw BadImageFormatException("DateTimeConstantAttribute ticks are out of range.")
        }
        value = DateTime(ticks)
        return true
    }

    /// Decodes `[DefaultParameterValueAttribute(object)]` on a parameter row.
    /// Returns `false` when the attribute is absent; throws (cref:BadImageFormatException) when present with a
    /// malformed, truncated, or unsupported payload.
    internal func TryReadDefaultParameterValue(
        reader MetadataReader,
        entity EntityHandle,
        out hasSimpleValue bool,
        out value object?,
        out isNull bool
    ) bool {
        hasSimpleValue = false
        value = nil
        isNull = false
        if !TryFindAttribute(reader, entity, InteropServicesNamespace, DefaultParameterValueName, out var attribute) {
            return false
        }
        if MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor)) != 1 {
            throw BadImageFormatException("DefaultParameterValueAttribute has an unsupported constructor signature.")
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 3 || blob.ReadUInt16() != 1 {
            throw BadImageFormatException("DefaultParameterValueAttribute has a malformed or truncated payload.")
        }
        let tag = blob.ReadByte()
        switch tag {
            case 0x02 {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Boolean payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadBoolean()
                return true
            }
            case 0x03 {
                if blob.RemainingBytes < 2 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Char payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadChar()
                return true
            }
            case 0x04 {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute SByte payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadSByte()
                return true
            }
            case 0x05 {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Byte payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadByte()
                return true
            }
            case 0x06 {
                if blob.RemainingBytes < 2 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Int16 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadInt16()
                return true
            }
            case 0x07 {
                if blob.RemainingBytes < 2 {
                    throw BadImageFormatException("DefaultParameterValueAttribute UInt16 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadUInt16()
                return true
            }
            case 0x08 {
                if blob.RemainingBytes < 4 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Int32 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadInt32()
                return true
            }
            case 0x09 {
                if blob.RemainingBytes < 4 {
                    throw BadImageFormatException("DefaultParameterValueAttribute UInt32 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadUInt32()
                return true
            }
            case 0x0A {
                if blob.RemainingBytes < 8 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Int64 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadInt64()
                return true
            }
            case 0x0B {
                if blob.RemainingBytes < 8 {
                    throw BadImageFormatException("DefaultParameterValueAttribute UInt64 payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadUInt64()
                return true
            }
            case 0x0C {
                if blob.RemainingBytes < 4 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Single payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadSingle()
                return true
            }
            case 0x0D {
                if blob.RemainingBytes < 8 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Double payload is truncated.")
                }
                hasSimpleValue = true
                value = blob.ReadDouble()
                return true
            }
            case 0x0E {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute String payload is truncated.")
                }
                let text = blob.ReadSerializedString()
                hasSimpleValue = true
                value = text
                isNull = text == nil
                return true
            }
            case 0x50 {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute Type payload is truncated.")
                }
                let typeName = blob.ReadSerializedString()
                if typeName == nil {
                    hasSimpleValue = true
                    value = nil
                    isNull = true
                }
                return true
            }
            case 0x1D {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute array element tag is truncated.")
                }
                let elementTag = blob.ReadByte()
                if elementTag == 0x55 {
                    if blob.RemainingBytes < 1 {
                        throw BadImageFormatException("DefaultParameterValueAttribute array enum name is truncated.")
                    }
                    let _ = blob.ReadSerializedString()
                }
                if blob.RemainingBytes < 4 {
                    throw BadImageFormatException("DefaultParameterValueAttribute array length is truncated.")
                }
                let length = blob.ReadInt32()
                if length < -1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute array length is invalid.")
                }
                if length == -1 {
                    hasSimpleValue = true
                    value = nil
                    isNull = true
                }
                return true
            }
            case 0x55 {
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute enum name is truncated.")
                }
                let _ = blob.ReadSerializedString()
                if blob.RemainingBytes < 1 {
                    throw BadImageFormatException("DefaultParameterValueAttribute enum payload is truncated.")
                }
                return true
            }
            default {
                throw BadImageFormatException("DefaultParameterValueAttribute has an unsupported argument type tag.")
            }
        }
    }

    /// Reads a compiler-recognised use-site attribute without loading its CLR type.
    internal func TryReadUseSiteAttribute(
        reader MetadataReader,
        entity EntityHandle,
        attributeNamespace string,
        attributeName string,
        expectedParameters int32,
        @NotNullWhen(true) out info MetadataUseSiteAttribute?
    ) bool {
        info = nil
        if !TryFindAttribute(reader, entity, attributeNamespace, attributeName, out var attribute) {
            return false
        }
        let parameterCount = MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor))
        if parameterCount != expectedParameters &&
            !(attributeName == RequiresAssemblyFilesName && parameterCount == 1) {
            return false
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
            return false
        }
        var first string? = nil
        if parameterCount == 1 {
            if blob.RemainingBytes < 1 {
                return false
            }
            first = blob.ReadSerializedString()
        }
        var diagnosticId string? = nil
        var message string? = first
        var urlFormat string? = nil
        if blob.RemainingBytes >= 2 {
            let namedCount = blob.ReadUInt16()
            for var i = 0; i < int32(namedCount); i++ {
                if blob.RemainingBytes < 2 {
                    break
                }
                let kind = blob.ReadByte()
                let argType = blob.ReadByte()
                if (kind != 0x53 && kind != 0x54) || argType != 0x0E || blob.RemainingBytes < 1 {
                    break
                }
                let argName = blob.ReadSerializedString()
                if blob.RemainingBytes < 1 {
                    break
                }
                let argValue = blob.ReadSerializedString()
                if argName == "UrlFormat" {
                    urlFormat = argValue
                } else if argName == "Url" {
                    urlFormat = argValue
                } else if argName == "DiagnosticId" {
                    diagnosticId = argValue
                } else if argName == "Message" {
                    message = argValue
                }
            }
        }
        if attributeName == ExperimentalName {
            diagnosticId = first
            message = nil
        }
        info = MetadataUseSiteAttribute(diagnosticId, message, urlFormat)
        return true
    }

    /// Reads an assembly or module use-site attribute without loading its CLR type.
    internal func TryReadUseSiteAttribute(
        module MetadataModule,
        attributeNamespace string,
        attributeName string,
        expectedParameters int32,
        @NotNullWhen(true) out info MetadataUseSiteAttribute?
    ) bool -> TryReadUseSiteAttribute(
        module.Reader,
        EntityHandle.AssemblyDefinition,
        attributeNamespace,
        attributeName,
        expectedParameters,
        out info
    )

    /// Reads `[ObsoleteAttribute]` on a type or member without constructing the attribute type.
    internal func TryReadObsolete(reader MetadataReader, entity EntityHandle) MetadataObsoleteInfo? {
        if !TryFindAttribute(reader, entity, SystemNamespace, ObsoleteName, out var attribute) {
            return nil
        }
        let paramCount = MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor))
        if paramCount < 0 || paramCount > 2 {
            return nil
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 2 || blob.ReadUInt16() != 1 {
            return nil
        }
        var message string? = nil
        var isError = false
        if paramCount >= 1 {
            if blob.RemainingBytes < 1 {
                return nil
            }
            message = blob.ReadSerializedString()
        }
        if paramCount >= 2 {
            if blob.RemainingBytes < 1 {
                return nil
            }
            isError = blob.ReadByte() != 0
        }
        var diagnosticId string? = nil
        var urlFormat string? = nil
        if blob.RemainingBytes >= 2 {
            let namedCount = blob.ReadUInt16()
            for var i = 0; i < int32(namedCount); i++ {
                if blob.RemainingBytes < 3 {
                    break
                }
                let kind = blob.ReadByte()
                let argType = blob.ReadByte()
                if (kind != 0x53 && kind != 0x54) || argType != 0x0E {
                    break
                }
                let argName = blob.ReadSerializedString()
                if blob.RemainingBytes < 1 {
                    break
                }
                let argValue = blob.ReadSerializedString()
                if argName == "DiagnosticId" {
                    diagnosticId = argValue
                } else if argName == "UrlFormat" {
                    urlFormat = argValue
                }
            }
        }
        return MetadataObsoleteInfo(message, isError, diagnosticId, urlFormat)
    }

    /// Reads `[EditorBrowsableAttribute]` on a type or member without constructing the attribute type.
    internal func TryReadEditorBrowsable(reader MetadataReader, entity EntityHandle) EditorBrowsableState? {
        if !TryFindAttribute(reader, entity, ComponentModelNamespace, EditorBrowsableName, out var attribute) {
            return nil
        }
        if MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor)) != 1 {
            return nil
        }
        var blob = reader.GetBlobReader(attribute.Value)
        if blob.RemainingBytes < 6 || blob.ReadUInt16() != 1 {
            return nil
        }
        return cast[EditorBrowsableState](blob.ReadInt32())
    }

    /// Reads the positive element count of `[InlineArrayAttribute(int)]` without constructing the attribute type.
    internal func TryReadInlineArrayLength(reader MetadataReader, entity EntityHandle, out length int32) bool {
        length = 0
        if !TryFindAttribute(reader, entity, CompilerServicesNamespace, InlineArrayName, out var attribute) {
            return false
        }
        if MethodSignatureParameterCount(reader, ConstructorSignature(reader, attribute.Constructor)) != 1 {
            return false
        }
        var blob = reader.GetBlobReader(attribute.Value)
        // Exact ECMA-335 CustomAttrib payload: uint16 prolog (1), int32 length (> 0), uint16 NumNamed (0).
        if blob.Length != 8 || blob.ReadUInt16() != 1 {
            return false
        }
        let parsed = blob.ReadInt32()
        if parsed <= 0 || blob.ReadUInt16() != 0 || blob.RemainingBytes != 0 {
            return false
        }
        length = parsed
        return true
    }

    /// Reads the layout metadata of a non-interface type definition (ADR-0209 Q20).
    internal func ReadTypeLayout(reader MetadataReader, handle TypeDefinitionHandle) MetadataTypeLayout? {
        let definition = reader.GetTypeDefinition(handle)
        if (definition.Attributes & TypeAttributes.ClassSemanticsMask) == TypeAttributes.Interface {
            return nil
        }
        let kind = switch definition.Attributes & TypeAttributes.LayoutMask {
            case TypeAttributes.SequentialLayout: LayoutKind.Sequential
            case TypeAttributes.ExplicitLayout: LayoutKind.Explicit
            default: LayoutKind.Auto
        }
        let charSet = switch definition.Attributes & TypeAttributes.StringFormatMask {
            case TypeAttributes.UnicodeClass: CharSet.Unicode
            case TypeAttributes.AutoClass: CharSet.Auto
            default: CharSet.Ansi
        }
        let raw = definition.GetLayout()
        return if raw.IsDefault {
            MetadataTypeLayout(kind, 0, 0, charSet)
        } else {
            MetadataTypeLayout(kind, raw.PackingSize, raw.Size, charSet)
        }
    }

    /// Formats a simple constant value deterministically for comparison mode.
    internal func FormatConstant(value object?) string {
        if value == nil {
            return "null"
        }
        if object.ReferenceEquals(value, Missing.Value) {
            return "missing"
        }
        if object.ReferenceEquals(value, DBNull.Value) {
            return "dbnull"
        }
        return switch value {
            case b is bool: "bool:" + b.ToString()
            case c is char: "char:" + (cast[int32](c)).ToString(CultureInfo.InvariantCulture)
            case v is int8: "i1:" + v.ToString(CultureInfo.InvariantCulture)
            case v is uint8: "u1:" + v.ToString(CultureInfo.InvariantCulture)
            case v is int16: "i2:" + v.ToString(CultureInfo.InvariantCulture)
            case v is uint16: "u2:" + v.ToString(CultureInfo.InvariantCulture)
            case v is int32: "i4:" + v.ToString(CultureInfo.InvariantCulture)
            case v is uint32: "u4:" + v.ToString(CultureInfo.InvariantCulture)
            case v is int64: "i8:" + v.ToString(CultureInfo.InvariantCulture)
            case v is uint64: "u8:" + v.ToString(CultureInfo.InvariantCulture)
            case v is float32: "r4:" + BitConverter.SingleToInt32Bits(v).ToString(CultureInfo.InvariantCulture)
            case v is float64: "r8:" + BitConverter.DoubleToInt64Bits(v).ToString(CultureInfo.InvariantCulture)
            case v is decimal: "dec:" + v.ToString(CultureInfo.InvariantCulture)
            case v is DateTime: "dt:" + v.Ticks.ToString(CultureInfo.InvariantCulture)
            case s is string: "str:" + s
            default: "other"
        }
    }
}
