// <copyright file="MetadataMembers.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.ComponentModel
import System.Reflection
import System.Reflection.Metadata
import System.Threading

/// One parameter of a method or an indexer: the name, flags, handle and defaults from the `Param` row, and the type
/// from the signature (ADR-0209 Q7, Q8, Q9, Q19).
internal class MetadataParameter {
    private let module MetadataModule?

    internal init(
        name string,
        ordinal int32,
        type TypeSymbol,
        attributes ParameterAttributes,
        module MetadataModule? = nil,
        handle ParameterHandle = default(ParameterHandle)
    ) {
        this.module = module
        Handle = handle
        Name = name
        Ordinal = ordinal
        Type = type
        Attributes = attributes
    }

    internal prop Name string

    /// Gets the zero-based position among the parameters.
    internal prop Ordinal int32

    internal prop Type TypeSymbol

    internal prop Attributes ParameterAttributes

    /// Gets the backing `Param` row handle, or nil when the method or accessor has no row for this parameter.
    internal prop Handle ParameterHandle

    internal prop IsIn bool -> (Attributes & ParameterAttributes.In) != 0

    internal prop IsOut bool -> (Attributes & ParameterAttributes.Out) != 0

    internal prop HasReadOnlyAttribute bool -> module != nil &&
        !Handle.IsNil &&
        MetadataAttributes.HasAttribute(
            module.Reader,
            Handle,
            MetadataAttributes.CompilerServicesNamespace,
            MetadataAttributes.IsReadOnlyName
        )

    internal prop HasRequiresLocationAttribute bool -> module != nil &&
        !Handle.IsNil &&
        MetadataAttributes.HasAttribute(
            module.Reader,
            Handle,
            MetadataAttributes.CompilerServicesNamespace,
            MetadataAttributes.RequiresLocationName
        )

    internal prop IsOptional bool -> (Attributes & ParameterAttributes.Optional) != 0

    /// Gets whether the parameter carries `[System.ParamArrayAttribute]` (ADR-0209 Q9).
    internal prop IsParams bool -> module != nil &&
        !Handle.IsNil &&
        MetadataAttributes.HasAttribute(
            module.Reader,
            Handle,
            MetadataAttributes.SystemNamespace,
            MetadataAttributes.ParamArrayName
        )

    /// Gets whether the parameter carries `[System.Diagnostics.CodeAnalysis.AllowNullAttribute]`.
    internal prop HasAllowNull bool -> module != nil &&
        !Handle.IsNil &&
        MetadataAttributes.HasAttribute(
            module.Reader,
            Handle,
            MetadataAttributes.CodeAnalysisNamespace,
            MetadataAttributes.AllowNullName
        )

    /// Gets the decoded default-value metadata of the parameter (ADR-0209 Q9, Q19).
    internal prop DefaultInfo MetadataParameterDefault -> if module != nil {
        MetadataAttributes.ReadParameterDefault(module.Reader, Handle, Attributes)
    } else if IsOptional {
        MetadataParameterDefault(false, true, Missing.Value, true)
    } else {
        MetadataParameterDefault(false, true, DBNull.Value, false)
    }

    internal prop HasDefaultValue bool -> DefaultInfo.HasDefaultValue

    internal prop HasSimpleDefaultValue bool -> DefaultInfo.HasSimpleValue

    internal prop RawDefaultValue object? -> DefaultInfo.RawValue

    internal prop IsNullDefault bool -> DefaultInfo.IsNullDefault
}

/// A decoded method signature: return type, parameters and the full signature header.
/// @remarks The header keeps `this`, explicit `this`, the calling convention and the vararg boundary
/// (cref:RequiredParameterCount). Nothing about the header is reduced to one flag.
internal class MetadataMethodSignature {
    internal init(
        returnType TypeSymbol,
        parameters ImmutableArray[MetadataParameter],
        header SignatureHeader,
        requiredParameterCount int32
    ) {
        ReturnType = returnType
        Parameters = parameters
        Header = header
        RequiredParameterCount = requiredParameterCount
    }

    internal prop ReturnType TypeSymbol

    internal prop Parameters ImmutableArray[MetadataParameter]

    internal prop Header SignatureHeader

    /// Gets the number of parameters before the vararg sentinel, or all of them when the method has no sentinel.
    internal prop RequiredParameterCount int32

    internal prop HasThis bool -> Header.IsInstance

    internal prop IsVarArg bool -> Header.CallingConvention == SignatureCallingConvention.VarArgs

    /// Tells whether any type of the signature is, or contains, a missing type.
    internal prop ContainsMissing bool {
        get {
            if MetadataTypeKeys.ContainsMissing(ReturnType) {
                return true
            }
            for parameter in Parameters {
                if MetadataTypeKeys.ContainsMissing(parameter.Type) {
                    return true
                }
            }
            return false
        }
    }
}

/// A method definition row as a symbol (ADR-0209 section 6, row "Method").
/// @remarks The signature and the generic parameters are decoded on first request. A decode that saw a missing type is
/// kept, because the answer is stable for the set.
internal class MetadataMethodSymbol : Symbol {
    private let genericParameters Lazy[MetadataGenericParameterSet]
    private let signature Lazy[MetadataMethodSignature]
    private let nullableSignature Lazy[MetadataNullableSignature]

    internal init(owner MetadataTypeSymbol, handle MethodDefinitionHandle) : base(
        owner.Module.Reader.GetString(owner.Module.Reader.GetMethodDefinition(handle).Name)
    ) {
        Owner = owner
        Handle = handle
        genericParameters = Lazy[MetadataGenericParameterSet](
            ReadGenericParameters,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
        signature = Lazy[MetadataMethodSignature](Decode, LazyThreadSafetyMode.ExecutionAndPublication)
        nullableSignature = Lazy[MetadataNullableSignature](
            ReadNullableSignature,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
    }

    override prop Kind SymbolKind -> SymbolKind.Function

    internal prop Owner MetadataTypeSymbol

    internal prop Handle MethodDefinitionHandle

    internal prop Flags MethodAttributes -> Owner.Module.Reader.GetMethodDefinition(Handle).Attributes

    internal prop ImplAttributes MethodImplAttributes -> Owner.Module.Reader.GetMethodDefinition(Handle).ImplAttributes

    /// Gets the generic parameters of the method, with their constraints.
    internal prop GenericParameters MetadataGenericParameterSet -> genericParameters.Value

    /// Gets the decoded signature.
    internal prop Signature MetadataMethodSignature -> signature.Value

    /// Gets the nullability of the return value and of each parameter, read through the funnel.
    internal prop NullableSignature MetadataNullableSignature -> nullableSignature.Value

    /// Gets whether the method carries `[ExtensionAttribute]` (ADR-0209 Q16).
    internal prop IsExtension bool -> MetadataAttributes.HasAttribute(
        Owner.Module.Reader,
        Handle,
        MetadataAttributes.CompilerServicesNamespace,
        MetadataAttributes.ExtensionName
    )

    /// Gets whether the method carries `[IsReadOnlyAttribute]` (ADR-0209 Q16).
    internal prop IsReadOnly bool -> MetadataAttributes.HasAttribute(
        Owner.Module.Reader,
        Handle,
        MetadataAttributes.CompilerServicesNamespace,
        MetadataAttributes.IsReadOnlyName
    )

    /// Gets whether the method carries `[DoesNotReturnAttribute]` (ADR-0209 Q16).
    internal prop IsDoesNotReturn bool -> MetadataAttributes.HasAttribute(
        Owner.Module.Reader,
        Handle,
        MetadataAttributes.CodeAnalysisNamespace,
        MetadataAttributes.DoesNotReturnName
    )

    /// Gets `[ObsoleteAttribute]` metadata when present on the method (ADR-0209 Q16).
    internal prop Obsolete MetadataObsoleteInfo? -> MetadataAttributes.TryReadObsolete(Owner.Module.Reader, Handle)

    /// Gets `[EditorBrowsableAttribute]` state when present on the method (ADR-0209 Q16).
    internal prop EditorBrowsable EditorBrowsableState? -> MetadataAttributes.TryReadEditorBrowsable(
        Owner.Module.Reader,
        Handle
    )

    private func ReadNullableSignature() MetadataNullableSignature {
        let module = Owner.Module
        let reader = module.Reader
        let definition = reader.GetMethodDefinition(Handle)
        let holders = MetadataNullability.ContextHolders(module, Handle, definition.GetDeclaringType())
        var returnRow = default(EntityHandle)
        for handle in definition.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let signature = Signature
        let returnPosition = MetadataNullability.ApplyPosition(
            module.Set,
            signature.ReturnType,
            MetadataNullability.ReadFlags(module, returnRow, holders)
        )
        let parameters = ImmutableArray.CreateBuilder[MetadataNullablePosition](signature.Parameters.Length)
        for parameter in signature.Parameters {
            parameters.Add(
                MetadataNullability.ApplyPosition(
                    module.Set,
                    parameter.Type,
                    MetadataNullability.ReadFlags(module, parameter.Handle, holders),
                    parameter.IsNullDefault
                )
            )
        }
        return MetadataNullableSignature(returnPosition, parameters.MoveToImmutable())
    }

    private func ReadGenericParameters() MetadataGenericParameterSet -> MetadataTypeParameters.Read(
        Owner.Module,
        Owner.Module.Reader.GetMethodDefinition(Handle).GetGenericParameters(),
        MetadataTypeParameters.CastUp(Owner.TypeParameters),
        true
    )

    private func Decode() MetadataMethodSignature {
        let module = Owner.Module
        let definition = module.Reader.GetMethodDefinition(Handle)
        let context = MetadataGenericContext(
            MetadataTypeParameters.CastUp(Owner.TypeParameters),
            MetadataTypeParameters.CastUp(GenericParameters.Parameters)
        )
        let decoded = definition.DecodeSignature[TypeSymbol, MetadataGenericContext](module.Decoder, context)
        return MetadataMethodSignature(
            decoded.ReturnType,
            MetadataMembers.ReadParameters(module, definition.GetParameters(), decoded.ParameterTypes),
            decoded.Header,
            decoded.RequiredParameterCount
        )
    }
}

/// A receiver-specialized view of a (cref:MetadataMethodSymbol), preserving the underlying
/// metadata method definition identity while carrying substituted and nullability-applied
/// declaring, return, and parameter types (ADR-0209 PR 6b).
internal sealed class ConstructedMetadataMethodSymbol : Symbol {
    internal init(
        definition MetadataMethodSymbol,
        declaringType TypeSymbol,
        returnType TypeSymbol,
        parameters ImmutableArray[MetadataParameter]
    ) : base(definition.Name) {
        Definition = definition
        DeclaringType = declaringType
        ReturnType = returnType
        Parameters = parameters
        AnchorContainingType(declaringType)
    }

    override prop Kind SymbolKind -> SymbolKind.Function

    internal prop Definition MetadataMethodSymbol

    internal prop DeclaringType TypeSymbol

    internal prop ReturnType TypeSymbol

    internal prop Parameters ImmutableArray[MetadataParameter]
}

/// A field definition row as a symbol.
internal class MetadataFieldSymbol : Symbol {
    private let type Lazy[TypeSymbol]
    private let nullablePosition Lazy[MetadataNullablePosition]

    internal init(owner MetadataTypeSymbol, handle FieldDefinitionHandle) : base(
        owner.Module.Reader.GetString(owner.Module.Reader.GetFieldDefinition(handle).Name)
    ) {
        Owner = owner
        Handle = handle
        type = Lazy[TypeSymbol](Decode, LazyThreadSafetyMode.ExecutionAndPublication)
        nullablePosition = Lazy[MetadataNullablePosition](
            ReadNullablePosition,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
    }

    override prop Kind SymbolKind -> SymbolKind.Field

    internal prop Owner MetadataTypeSymbol

    internal prop Handle FieldDefinitionHandle

    internal prop Flags FieldAttributes -> Owner.Module.Reader.GetFieldDefinition(Handle).Attributes

    internal prop IsLiteral bool -> (Flags & FieldAttributes.Literal) != 0

    internal prop HasDefault bool -> (Flags & FieldAttributes.HasDefault) != 0

    /// Gets the explicit `FieldLayout` byte offset, or `-1` when the field has no layout row (ADR-0209 Q20).
    internal prop FieldOffset int32 -> Owner.Module.Reader.GetFieldDefinition(Handle).GetOffset()

    /// Reads the `Constant` table literal value of a field with `FieldAttributes.HasDefault` (ADR-0209 Q19).
    internal func TryGetRawConstantValue(out value object?) bool {
        value = nil
        if !HasDefault {
            return false
        }
        let reader = Owner.Module.Reader
        return MetadataAttributes.TryReadConstant(
            reader,
            reader.GetFieldDefinition(Handle).GetDefaultValue(),
            out value
        )
    }

    /// Reads `[DecimalConstantAttribute]` on a field when present (ADR-0209 Q19).
    internal func TryGetDecimalConstantValue(out value decimal) bool -> MetadataAttributes.TryReadDecimalConstant(
        Owner.Module.Reader,
        Handle,
        out value
    )

    /// Gets `[ObsoleteAttribute]` metadata when present on the field (ADR-0209 Q16).
    internal prop Obsolete MetadataObsoleteInfo? -> MetadataAttributes.TryReadObsolete(Owner.Module.Reader, Handle)

    /// Gets `[EditorBrowsableAttribute]` state when present on the field (ADR-0209 Q16).
    internal prop EditorBrowsable EditorBrowsableState? -> MetadataAttributes.TryReadEditorBrowsable(
        Owner.Module.Reader,
        Handle
    )

    /// Gets the declared type of the field.
    internal prop FieldType TypeSymbol -> type.Value

    /// Gets the declared type with its nullability, read through the funnel.
    internal prop NullableFieldType MetadataNullablePosition -> nullablePosition.Value

    private func ReadNullablePosition() MetadataNullablePosition {
        let module = Owner.Module
        let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), Owner.Handle)
        return MetadataNullability.ApplyPosition(
            module.Set,
            FieldType,
            MetadataNullability.ReadFlags(module, Handle, holders)
        )
    }

    private func Decode() TypeSymbol -> Owner
        .Module
        .Reader
        .GetFieldDefinition(Handle)
        .DecodeSignature[TypeSymbol, MetadataGenericContext](
            Owner.Module.Decoder,
            MetadataGenericContext(
                MetadataTypeParameters.CastUp(Owner.TypeParameters),
                ImmutableArray[TypeSymbol].Empty
            )
        )
}

/// A property definition row as a symbol, with its accessors from the `MethodSemantics` table.
internal class MetadataPropertySymbol : Symbol {
    private let signature Lazy[MetadataMethodSignature]
    private let nullableSignature Lazy[MetadataNullableSignature]

    internal init(owner MetadataTypeSymbol, handle PropertyDefinitionHandle) : base(
        owner.Module.Reader.GetString(owner.Module.Reader.GetPropertyDefinition(handle).Name)
    ) {
        Owner = owner
        Handle = handle
        signature = Lazy[MetadataMethodSignature](Decode, LazyThreadSafetyMode.ExecutionAndPublication)
        nullableSignature = Lazy[MetadataNullableSignature](
            ReadNullableSignature,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
    }

    override prop Kind SymbolKind -> SymbolKind.Property

    internal prop Owner MetadataTypeSymbol

    internal prop Handle PropertyDefinitionHandle

    internal prop Flags PropertyAttributes -> Owner.Module.Reader.GetPropertyDefinition(Handle).Attributes

    /// Gets the signature: the property type is the return type and the index parameters are the parameters.
    internal prop Signature MetadataMethodSignature -> signature.Value

    /// Gets the nullability of the property type and of each index parameter, read through the funnel.
    internal prop NullableSignature MetadataNullableSignature -> nullableSignature.Value

    /// Gets the property type with its nullability, read through the funnel.
    internal prop NullablePropertyType MetadataNullablePosition -> nullableSignature.Value.Return

    /// Gets the index parameters with their nullability, read through the funnel.
    internal prop NullableIndexParameters ImmutableArray[MetadataNullablePosition] -> nullableSignature.Value.Parameters

    /// Gets `[ObsoleteAttribute]` metadata when present on the property (ADR-0209 Q16).
    internal prop Obsolete MetadataObsoleteInfo? -> MetadataAttributes.TryReadObsolete(Owner.Module.Reader, Handle)

    /// Gets `[EditorBrowsableAttribute]` state when present on the property (ADR-0209 Q16).
    internal prop EditorBrowsable EditorBrowsableState? -> MetadataAttributes.TryReadEditorBrowsable(
        Owner.Module.Reader,
        Handle
    )

    /// Gets the getter, or `null`.
    internal prop Getter MethodDefinitionHandle -> Owner
        .Module
        .Reader
        .GetPropertyDefinition(Handle)
        .GetAccessors()
        .Getter

    /// Gets the setter, or `null`.
    internal prop Setter MethodDefinitionHandle -> Owner
        .Module
        .Reader
        .GetPropertyDefinition(Handle)
        .GetAccessors()
        .Setter

    // Resolves the accessor method that supplies indexer `Param` rows: getter first, else setter (excluding the
    // trailing `value` parameter), matching `PropertyInfo.GetIndexParameters()`.
    private func TryResolveIndexerAccessor(out accessor MethodDefinitionHandle, out excludeTrailingValue bool) bool {
        let accessors = Owner.Module.Reader.GetPropertyDefinition(Handle).GetAccessors()
        if !accessors.Getter.IsNil {
            accessor = accessors.Getter
            excludeTrailingValue = false
            return true
        }
        if !accessors.Setter.IsNil {
            accessor = accessors.Setter
            excludeTrailingValue = true
            return true
        }
        accessor = default(MethodDefinitionHandle)
        excludeTrailingValue = false
        return false
    }

    private func ReadNullableSignature() MetadataNullableSignature {
        let module = Owner.Module
        let typeHolders = MetadataNullability.ContextHolders(module, default(EntityHandle), Owner.Handle)
        let signature = Signature
        let propertyPosition = MetadataNullability.ApplyPosition(
            module.Set,
            signature.ReturnType,
            MetadataNullability.ReadFlags(module, Handle, typeHolders)
        )
        if signature.Parameters.IsEmpty {
            return MetadataNullableSignature(propertyPosition, ImmutableArray[MetadataNullablePosition].Empty)
        }
        let hasAccessor = TryResolveIndexerAccessor(out var accessor, out _)
        let paramHolders = MetadataNullability.ContextHolders(
            module,
            if hasAccessor {
                accessor
            } else {
                default(EntityHandle)
            },
            Owner.Handle
        )
        let parameters = ImmutableArray.CreateBuilder[MetadataNullablePosition](signature.Parameters.Length)
        for parameter in signature.Parameters {
            parameters.Add(
                MetadataNullability.ApplyPosition(
                    module.Set,
                    parameter.Type,
                    MetadataNullability.ReadFlags(module, parameter.Handle, paramHolders),
                    parameter.IsNullDefault
                )
            )
        }
        return MetadataNullableSignature(propertyPosition, parameters.MoveToImmutable())
    }

    private func Decode() MetadataMethodSignature {
        let module = Owner.Module
        let reader = module.Reader
        let decoded = reader
            .GetPropertyDefinition(Handle)
            .DecodeSignature[TypeSymbol, MetadataGenericContext](
                module.Decoder,
                MetadataGenericContext(
                    MetadataTypeParameters.CastUp(Owner.TypeParameters),
                    ImmutableArray[TypeSymbol].Empty
                )
            )
        if decoded.ParameterTypes.IsEmpty {
            return MetadataMethodSignature(
                decoded.ReturnType,
                ImmutableArray[MetadataParameter].Empty,
                decoded.Header,
                decoded.RequiredParameterCount
            )
        }
        if TryResolveIndexerAccessor(out var accessor, out var excludeTrailingValue) {
            let methodDef = reader.GetMethodDefinition(accessor)
            let accessorParamCount = MetadataAttributes.MethodSignatureParameterCount(reader, methodDef.Signature)
            let available = if accessorParamCount < 0 {
                0
            } else if excludeTrailingValue {
                Math.Max(0, accessorParamCount - 1)
            } else {
                accessorParamCount
            }
            let rowLimit = Math.Min(decoded.ParameterTypes.Length, available)
            return MetadataMethodSignature(
                decoded.ReturnType,
                MetadataMembers.ReadParameters(module, methodDef.GetParameters(), decoded.ParameterTypes, rowLimit),
                decoded.Header,
                decoded.RequiredParameterCount
            )
        }
        let parameters = ImmutableArray.CreateBuilder[MetadataParameter](decoded.ParameterTypes.Length)
        for var i = 0; i < decoded.ParameterTypes.Length; i++ {
            parameters.Add(MetadataParameter("", i, decoded.ParameterTypes[i], ParameterAttributes.None, module))
        }
        return MetadataMethodSignature(
            decoded.ReturnType,
            parameters.MoveToImmutable(),
            decoded.Header,
            decoded.RequiredParameterCount
        )
    }
}

/// An event definition row as a symbol, with its accessors from the `MethodSemantics` table.
internal class MetadataEventSymbol : Symbol {
    private let type Lazy[TypeSymbol]
    private let nullablePosition Lazy[MetadataNullablePosition]

    internal init(owner MetadataTypeSymbol, handle EventDefinitionHandle) : base(
        owner.Module.Reader.GetString(owner.Module.Reader.GetEventDefinition(handle).Name)
    ) {
        Owner = owner
        Handle = handle
        type = Lazy[TypeSymbol](Decode, LazyThreadSafetyMode.ExecutionAndPublication)
        nullablePosition = Lazy[MetadataNullablePosition](
            ReadNullablePosition,
            LazyThreadSafetyMode.ExecutionAndPublication
        )
    }

    override prop Kind SymbolKind -> SymbolKind.Event

    internal prop Owner MetadataTypeSymbol

    internal prop Handle EventDefinitionHandle

    internal prop Flags EventAttributes -> Owner.Module.Reader.GetEventDefinition(Handle).Attributes

    /// Gets the handler type.
    internal prop HandlerType TypeSymbol -> type.Value

    /// Gets the handler type with its nullability, read through the funnel.
    internal prop NullableHandlerType MetadataNullablePosition -> nullablePosition.Value

    /// Gets `[ObsoleteAttribute]` metadata when present on the event (ADR-0209 Q16).
    internal prop Obsolete MetadataObsoleteInfo? -> MetadataAttributes.TryReadObsolete(Owner.Module.Reader, Handle)

    /// Gets `[EditorBrowsableAttribute]` state when present on the event (ADR-0209 Q16).
    internal prop EditorBrowsable EditorBrowsableState? -> MetadataAttributes.TryReadEditorBrowsable(
        Owner.Module.Reader,
        Handle
    )

    /// Gets the raise method, or `null`.
    internal prop Raiser MethodDefinitionHandle -> Owner.Module.Reader.GetEventDefinition(Handle).GetAccessors().Raiser

    internal prop Adder MethodDefinitionHandle -> Owner.Module.Reader.GetEventDefinition(Handle).GetAccessors().Adder

    internal prop Remover MethodDefinitionHandle -> Owner
        .Module
        .Reader
        .GetEventDefinition(Handle)
        .GetAccessors()
        .Remover

    private func ReadNullablePosition() MetadataNullablePosition {
        let module = Owner.Module
        let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), Owner.Handle)
        return MetadataNullability.ApplyPosition(
            module.Set,
            HandlerType,
            MetadataNullability.ReadFlags(module, Handle, holders)
        )
    }

    private func Decode() TypeSymbol -> Owner
        .Module
        .Decoder
        .Decode(
            Owner.Module.Reader.GetEventDefinition(Handle).Type,
            MetadataGenericContext(
                MetadataTypeParameters.CastUp(Owner.TypeParameters),
                ImmutableArray[TypeSymbol].Empty
            )
        )
}

/// The rules shared by the member symbols.
internal shared class MetadataMembers {
    /// Reads how many parameters a property row declares in its own signature blob.
    /// The accessor may declare more or fewer: the table is the truth.
    internal func DeclaredParameterCount(reader MetadataReader, handle PropertyDefinitionHandle) int32 {
        var blob = reader.GetBlobReader(reader.GetPropertyDefinition(handle).Signature)
        blob.ReadByte()
        return blob.ReadCompressedInteger()
    }

    /// Joins the types of a signature with the `Param` rows of the method or indexer accessor.
    /// A `Param` row with sequence 0 describes the return value. A parameter without a row has an empty name.
    internal func ReadParameters(
        module MetadataModule,
        rows ParameterHandleCollection,
        types ImmutableArray[TypeSymbol],
        rowLimit int32 = -1
    ) ImmutableArray[MetadataParameter] {
        let reader = module.Reader
        let limit = if rowLimit < 0 || rowLimit > types.Length {
            types.Length
        } else {
            rowLimit
        }
        let names = [types.Length]string
        let attributes = [types.Length]ParameterAttributes
        let handles = [types.Length]ParameterHandle
        for handle in rows {
            let row = reader.GetParameter(handle)
            let index = row.SequenceNumber - 1
            if index >= 0 && index < limit {
                names[index] = reader.GetString(row.Name)
                attributes[index] = row.Attributes
                handles[index] = handle
            }
        }
        let builder = ImmutableArray.CreateBuilder[MetadataParameter](types.Length)
        for var i = 0; i < types.Length; i++ {
            builder.Add(MetadataParameter(names[i] ?? "", i, types[i], attributes[i], module, handles[i]))
        }
        return builder.MoveToImmutable()
    }
}
