// <copyright file="MetadataTypeSubstitution.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Immutable
import System.Reflection

/// Maps generic type parameters and generic method parameters to their replacement type symbols (ADR-0209 Q14).
/// @remarks When parameter lists are supplied, replacement matches by reference identity so shadowed or foreign type
/// parameters with the same ordinal are never substituted. When a parameter list is empty and arguments are supplied,
/// replacement matches positionally by ordinal and owner kind.
internal class MetadataTypeMap {
    internal init(
        typeParameters ImmutableArray[TypeParameterSymbol],
        typeArguments ImmutableArray[TypeSymbol],
        methodParameters ImmutableArray[TypeParameterSymbol],
        methodArguments ImmutableArray[TypeSymbol]
    ) {
        TypeParameters = if typeParameters.IsDefault {
            ImmutableArray[TypeParameterSymbol].Empty
        } else {
            typeParameters
        }
        TypeArguments = if typeArguments.IsDefault {
            ImmutableArray[TypeSymbol].Empty
        } else {
            typeArguments
        }
        MethodParameters = if methodParameters.IsDefault {
            ImmutableArray[TypeParameterSymbol].Empty
        } else {
            methodParameters
        }
        MethodArguments = if methodArguments.IsDefault {
            ImmutableArray[TypeSymbol].Empty
        } else {
            methodArguments
        }
    }

    internal prop TypeParameters ImmutableArray[TypeParameterSymbol]

    internal prop TypeArguments ImmutableArray[TypeSymbol]

    internal prop MethodParameters ImmutableArray[TypeParameterSymbol]

    internal prop MethodArguments ImmutableArray[TypeSymbol]

    internal prop IsEmpty bool -> TypeArguments.IsEmpty && MethodArguments.IsEmpty

    /// Resolves [`parameter`](paramref) through this map, or returns it unchanged when not bound.
    internal func Resolve(parameter TypeParameterSymbol) TypeSymbol {
        let ordinal = parameter.Ordinal
        if ordinal < 0 {
            return parameter
        }
        if parameter.IsMethodTypeParameter {
            if ordinal >= MethodArguments.Length {
                return parameter
            }
            if !MethodParameters.IsEmpty {
                if ordinal >= MethodParameters.Length || !object.ReferenceEquals(MethodParameters[ordinal], parameter) {
                    return parameter
                }
            }
            return MethodArguments[ordinal]
        }
        if ordinal >= TypeArguments.Length {
            return parameter
        }
        if !TypeParameters.IsEmpty {
            if ordinal >= TypeParameters.Length || !object.ReferenceEquals(TypeParameters[ordinal], parameter) {
                return parameter
            }
        }
        return TypeArguments[ordinal]
    }

    shared {
        /// An empty map that leaves every type unchanged.
        internal let Empty MetadataTypeMap = MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty,
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty
        )

        /// Builds a map for the generic type parameters of [`definition`](paramref).
        internal func ForType(
            definition MetadataTypeSymbol,
            typeArguments ImmutableArray[TypeSymbol]
        ) MetadataTypeMap -> MetadataTypeMap(
            definition.TypeParameters,
            typeArguments,
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty
        )

        /// Builds a map for the declaring type and generic method parameters of [`method`](paramref).
        internal func ForMethod(
            method MetadataMethodSymbol,
            declaringTypeArguments ImmutableArray[TypeSymbol],
            methodTypeArguments ImmutableArray[TypeSymbol]
        ) MetadataTypeMap -> MetadataTypeMap(
            method.Owner.TypeParameters,
            declaringTypeArguments,
            method.GenericParameters.Parameters,
            methodTypeArguments
        )

        /// Builds a positional map for raw type and method argument lists.
        internal func Positional(
            typeArguments ImmutableArray[TypeSymbol],
            methodArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
        ) MetadataTypeMap -> MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            typeArguments,
            ImmutableArray[TypeParameterSymbol].Empty,
            methodArguments
        )
    }
}

/// Handle-backed generic type construction and structural signature substitution (ADR-0209 §7 Q14).
/// @remarks Never invokes reflection `MakeGenericType` or `MakeGenericMethod`, and never uses exceptions for arity
/// mismatches. Consumer-independent symbols intern on (cref:ReferenceImageSet); consumer-dependent symbols intern on
/// (cref:CompilationImportContext) when provided (ADR-0209 section 7c).
internal shared class MetadataTypeSubstitution {
    // Defense-in-depth recursion ceiling against malformed cyclic symbol graphs.
    private const MaxSubstitutionDepth int32 = 128

    /// Returns the number of generic parameters introduced directly by [`definition`](paramref), excluding parameters
    /// inherited from enclosing types.
    internal func GetOwnGenericParameterCount(definition MetadataTypeSymbol) int32 {
        let total = definition.TypeParameters.Length
        let enclosingCount = definition.EnclosingType?.TypeParameters.Length ?? 0
        return if total > enclosingCount {
            total - enclosingCount
        } else {
            0
        }
    }

    /// Constructs a canonical generic instantiation over [`definition`](paramref) without throwing on arity mismatch.
    /// `System.Nullable`1` canonicalizes to (cref:NullableTypeSymbol) (ADR-0209 section 5).
    internal func TryConstruct(
        set ReferenceImageSet,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        out constructed TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        constructed = nil
        if definition.TypeParameters.Length == 0 ||
            typeArguments.IsDefault ||
            typeArguments.Length != definition.TypeParameters.Length {
            return false
        }
        for arg in typeArguments {
            if arg == nil {
                return false
            }
        }
        if typeArguments.Length == 1 && set.IsWellKnown(definition.Module, definition.Handle, SpecialType.Nullable) {
            constructed = NullableTypeSymbol.Get(typeArguments[0])
            return true
        }
        constructed = InternConstructed(set, context, definition, typeArguments)
        return true
    }

    /// Constructs a generic nested type by concatenating enclosing type arguments and the nested type's own arguments
    /// in CLR metadata order.
    internal func TryConstructNested(
        set ReferenceImageSet,
        enclosingTypeArguments ImmutableArray[TypeSymbol],
        nestedDefinition MetadataTypeSymbol,
        ownTypeArguments ImmutableArray[TypeSymbol],
        out constructed TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        constructed = nil
        let enclosingCount = nestedDefinition.EnclosingType?.TypeParameters.Length ?? 0
        let outerLen = if enclosingTypeArguments.IsDefault {
            0
        } else {
            enclosingTypeArguments.Length
        }
        let ownLen = if ownTypeArguments.IsDefault {
            0
        } else {
            ownTypeArguments.Length
        }
        if outerLen != enclosingCount || outerLen + ownLen != nestedDefinition.TypeParameters.Length {
            return false
        }
        let combined = ImmutableArray.CreateBuilder[TypeSymbol](outerLen + ownLen)
        if outerLen > 0 {
            combined.AddRange(enclosingTypeArguments)
        }
        if ownLen > 0 {
            combined.AddRange(ownTypeArguments)
        }
        return TryConstruct(set, nestedDefinition, combined.MoveToImmutable(), out constructed, context)
    }

    /// Substitutes generic type and method parameters structurally across [`type`](paramref).
    internal func Substitute(
        set ReferenceImageSet,
        type TypeSymbol,
        typeMap MetadataTypeMap,
        context CompilationImportContext? = nil
    ) TypeSymbol {
        if typeMap.IsEmpty {
            return type
        }
        return SubstituteCore(set, context, type, typeMap, 0)
    }

    /// Substitutes positional type and method arguments structurally across [`type`](paramref).
    internal func Substitute(
        set ReferenceImageSet,
        type TypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        methodArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(set, type, MetadataTypeMap.Positional(typeArguments, methodArguments), context)

    /// Substitutes the return type and parameter types of [`method`](paramref) on a constructed declaring type and
    /// optional generic method arguments.
    internal func SubstituteMethodSignature(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) MetadataMethodSignature {
        let signature = method.Signature
        let typeMap = MetadataTypeMap.ForMethod(method, declaringTypeArguments, methodTypeArguments)
        if typeMap.IsEmpty {
            return signature
        }
        return SubstituteSignatureCore(set, context, method.Owner.Module, signature, typeMap)
    }

    /// Substitutes the property type and index parameter types of [`property`](paramref) on a constructed declaring type.
    internal func SubstitutePropertySignature(
        set ReferenceImageSet,
        property MetadataPropertySymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) MetadataMethodSignature {
        let signature = property.Signature
        let typeMap = MetadataTypeMap.ForType(property.Owner, declaringTypeArguments)
        if typeMap.IsEmpty {
            return signature
        }
        return SubstituteSignatureCore(set, context, property.Owner.Module, signature, typeMap)
    }

    /// Substitutes the declared type of [`field`](paramref) on a constructed declaring type.
    internal func SubstituteFieldType(
        set ReferenceImageSet,
        field MetadataFieldSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(
        set,
        field.FieldType,
        MetadataTypeMap.ForType(field.Owner, declaringTypeArguments),
        context
    )

    /// Substitutes the handler type of [`ev`](paramref) on a constructed declaring type.
    internal func SubstituteEventHandlerType(
        set ReferenceImageSet,
        ev MetadataEventSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(set, ev.HandlerType, MetadataTypeMap.ForType(ev.Owner, declaringTypeArguments), context)

    /// Returns the immediate base type of [`type`](paramref) with any generic type arguments substituted (ADR-0209 Q4 + Q14).
    internal func GetSubstitutedBaseType(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) TypeSymbol? {
        let unwrapped = MetadataModifiers.Strip(type)
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let baseType = constructed.Definition.BaseType
            if baseType == nil {
                return nil
            }
            return Substitute(
                set,
                baseType,
                MetadataTypeMap.ForType(constructed.Definition, constructed.TypeArguments),
                context
            )
        }
        if unwrapped is MetadataTypeSymbol definition {
            return definition.BaseType
        }
        if unwrapped is MetadataArrayTypeSymbol ||
            unwrapped is RectangularArrayTypeSymbol ||
            unwrapped is ArrayTypeSymbol {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))
        }
        if unwrapped is TupleTypeSymbol || MetadataAssignability.TryGetValueNullableUnderlying(set, unwrapped, out _) {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))
        }
        if unwrapped is StructSymbol sourceStruct {
            if sourceStruct.BaseType is {} sourceBase {
                return NormalizeSourceLinkedType(set, sourceBase, context)
            }
            return if sourceStruct.IsClass {
                cast[TypeSymbol](TypeSymbol.Object)
            } else {
                set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))
            }
        }
        if unwrapped is EnumSymbol {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Enum))
        }
        if TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            return builtInDef.BaseType
        }
        return nil
    }

    /// Returns the direct declared interfaces of [`type`](paramref) with any generic type arguments substituted (ADR-0209 Q5 + Q14).
    internal func GetSubstitutedDirectInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[TypeSymbol] {
        let unwrapped = MetadataModifiers.Strip(type)
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let declared = constructed.Definition.Interfaces
            if declared.IsEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let typeMap = MetadataTypeMap.ForType(constructed.Definition, constructed.TypeArguments)
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](declared.Length)
            for iface in declared {
                builder.Add(Substitute(set, iface, typeMap, context))
            }
            return builder.MoveToImmutable()
        }
        if unwrapped is MetadataTypeSymbol definition {
            return definition.Interfaces
        }
        if unwrapped is StructSymbol sourceStruct {
            let sourceIfaces = sourceStruct.Interfaces
            let clrIfaces = sourceStruct.ImplementedClrInterfaces
            if sourceIfaces.IsDefaultOrEmpty && clrIfaces.IsDefaultOrEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](
                (
                    if sourceIfaces.IsDefault {
                        0
                    } else {
                        sourceIfaces.Length
                    }
                ) +
                    (
                    if clrIfaces.IsDefault {
                        0
                    } else {
                        clrIfaces.Length
                    }
                )
            )
            if !sourceIfaces.IsDefaultOrEmpty {
                for iface in sourceIfaces {
                    builder.Add(iface)
                }
            }
            if !clrIfaces.IsDefaultOrEmpty {
                for clrIface in clrIfaces {
                    builder.Add(NormalizeSourceLinkedType(set, clrIface, context))
                }
            }
            return builder.MoveToImmutable()
        }
        if unwrapped is InterfaceSymbol sourceInterface {
            let baseIfaces = sourceInterface.BaseInterfaces
            let baseClrIfaces = sourceInterface.BaseClrInterfaces
            if baseIfaces.IsDefaultOrEmpty && baseClrIfaces.IsDefaultOrEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](
                (
                    if baseIfaces.IsDefault {
                        0
                    } else {
                        baseIfaces.Length
                    }
                ) +
                    (
                    if baseClrIfaces.IsDefault {
                        0
                    } else {
                        baseClrIfaces.Length
                    }
                )
            )
            if !baseIfaces.IsDefaultOrEmpty {
                for iface in baseIfaces {
                    builder.Add(iface)
                }
            }
            if !baseClrIfaces.IsDefaultOrEmpty {
                for clrIface in baseClrIfaces {
                    builder.Add(NormalizeSourceLinkedType(set, clrIface, context))
                }
            }
            return builder.MoveToImmutable()
        }
        if TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            return builtInDef.Interfaces
        }
        return ImmutableArray[TypeSymbol].Empty
    }

    // Lifts legacy ImportedTypeSymbol links attached to source symbols (e.g. StructSymbol.ImportedBaseType or
    // ImplementedClrInterfaces) into handle-backed symbols in `set` without calling reflection construction APIs.
    internal func NormalizeSourceLinkedType(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) TypeSymbol {
        if type is ImportedTypeSymbol imported {
            return TryResolveImportedToMetadata(set, imported, context) ?? type
        }
        return type
    }

    private func TryResolveImportedToMetadata(
        set ReferenceImageSet,
        imported ImportedTypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let openClr = imported.OpenDefinition ??
            (
            if imported.Type.IsGenericType && !imported.Type.IsGenericTypeDefinition {
                imported.Type.GetGenericTypeDefinition()
            } else {
                imported.Type
            }
        )
        let fullName = openClr.FullName
        if fullName == nil {
            return nil
        }
        if !imported.TypeArguments.IsDefaultOrEmpty {
            let def = ResolveMetadataDefinitionByClrType(set, openClr)
            if def == nil {
                return nil
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](imported.TypeArguments.Length)
            for arg in imported.TypeArguments {
                builder.Add(NormalizeSourceLinkedType(set, arg, context))
            }
            return if TryConstruct(set, def, builder.MoveToImmutable(), out var constructed, context) {
                constructed
            } else {
                nil
            }
        }
        return TryResolveClrTypeToMetadata(set, imported.Type, context)
    }

    private func TryResolveClrTypeToMetadata(
        set ReferenceImageSet,
        clrType Type,
        context CompilationImportContext?
    ) TypeSymbol? {
        if clrType.IsByRef {
            return if clrType.GetElementType() is {} elem &&
                TryResolveClrTypeToMetadata(set, elem, context) is {} mapped {
                cast[TypeSymbol](ByRefTypeSymbol.Get(mapped))
            } else {
                nil
            }
        }
        if clrType.IsPointer {
            return if clrType.GetElementType() is {} elem &&
                TryResolveClrTypeToMetadata(set, elem, context) is {} mapped {
                cast[TypeSymbol](PointerTypeSymbol.Get(mapped))
            } else {
                nil
            }
        }
        if clrType.IsArray {
            if clrType.GetElementType() is not{} elem ||
                TryResolveClrTypeToMetadata(set, elem, context) is not{} mapped {
                return nil
            }
            let rank = clrType.GetArrayRank()
            if rank == 1 {
                return if clrType.IsSZArray {
                    InternArray(set, context, mapped)
                } else {
                    InternNonVectorArray(set, context, mapped)
                }
            }
            return RectangularArrayTypeSymbol.Get(mapped, rank)
        }
        if clrType.IsGenericType && !clrType.IsGenericTypeDefinition {
            let def = ResolveMetadataDefinitionByClrType(set, clrType.GetGenericTypeDefinition())
            if def == nil {
                return nil
            }
            let clrArgs = clrType.GetGenericArguments()
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for clrArg in clrArgs {
                let mapped = TryResolveClrTypeToMetadata(set, clrArg, context)
                if mapped == nil {
                    return nil
                }
                builder.Add(mapped)
            }
            return if TryConstruct(set, def, builder.MoveToImmutable(), out var constructed, context) {
                constructed
            } else {
                nil
            }
        }
        if clrType.FullName is {} fullName && MetadataTypeKeys.IsCoreLibrary(clrType.Assembly) {
            if TryGetBuiltInByFullName(fullName) is {} builtIn {
                return builtIn
            }
        }
        return ResolveMetadataDefinitionByClrType(set, clrType)
    }

    private func ResolveMetadataDefinitionByClrType(set ReferenceImageSet, clrType Type) MetadataTypeSymbol? {
        let fullName = clrType.FullName
        if fullName == nil {
            return nil
        }
        let asmName = clrType.Assembly.GetName().Name
        let resolved = (
            if asmName != nil {
                set.TryResolveNameInAssembly(asmName, fullName)
            } else {
                nil
            }
        ) ??
            set.TryResolveName(fullName)
        return if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            nil
        }
    }

    private func TryGetBuiltInByFullName(fullName string) TypeSymbol? -> switch fullName {
        case "System.Object": TypeSymbol.Object
        case "System.Void": TypeSymbol.Void
        case "System.Boolean": TypeSymbol.Bool
        case "System.Char": TypeSymbol.Char
        case "System.SByte": TypeSymbol.Int8
        case "System.Byte": TypeSymbol.UInt8
        case "System.Int16": TypeSymbol.Int16
        case "System.UInt16": TypeSymbol.UInt16
        case "System.Int32": TypeSymbol.Int32
        case "System.UInt32": TypeSymbol.UInt32
        case "System.Int64": TypeSymbol.Int64
        case "System.UInt64": TypeSymbol.UInt64
        case "System.IntPtr": TypeSymbol.NInt
        case "System.UIntPtr": TypeSymbol.NUInt
        case "System.Single": TypeSymbol.Float32
        case "System.Double": TypeSymbol.Float64
        case "System.Decimal": TypeSymbol.Decimal
        case "System.String": TypeSymbol.String
        default: nil
    }

    /// Maps one of the eighteen built-in canonical (cref:TypeSymbol) singletons to its (cref:SpecialType) tag.
    internal func TryGetBuiltInSpecialType(type TypeSymbol) SpecialType {
        if object.ReferenceEquals(type, TypeSymbol.Object) {
            return SpecialType.Object
        }
        if object.ReferenceEquals(type, TypeSymbol.Void) {
            return SpecialType.Void
        }
        if object.ReferenceEquals(type, TypeSymbol.Bool) {
            return SpecialType.Boolean
        }
        if object.ReferenceEquals(type, TypeSymbol.Char) {
            return SpecialType.Char
        }
        if object.ReferenceEquals(type, TypeSymbol.Int8) {
            return SpecialType.SByte
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt8) {
            return SpecialType.Byte
        }
        if object.ReferenceEquals(type, TypeSymbol.Int16) {
            return SpecialType.Int16
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt16) {
            return SpecialType.UInt16
        }
        if object.ReferenceEquals(type, TypeSymbol.Int32) {
            return SpecialType.Int32
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt32) {
            return SpecialType.UInt32
        }
        if object.ReferenceEquals(type, TypeSymbol.Int64) {
            return SpecialType.Int64
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt64) {
            return SpecialType.UInt64
        }
        if object.ReferenceEquals(type, TypeSymbol.NInt) {
            return SpecialType.IntPtr
        }
        if object.ReferenceEquals(type, TypeSymbol.NUInt) {
            return SpecialType.UIntPtr
        }
        if object.ReferenceEquals(type, TypeSymbol.Float32) {
            return SpecialType.Single
        }
        if object.ReferenceEquals(type, TypeSymbol.Float64) {
            return SpecialType.Double
        }
        if object.ReferenceEquals(type, TypeSymbol.Decimal) {
            return SpecialType.Decimal
        }
        if object.ReferenceEquals(type, TypeSymbol.String) {
            return SpecialType.String
        }
        return SpecialType.None
    }

    /// Resolves the (cref:SpecialType) tag of a built-in singleton or a core-library (cref:MetadataTypeSymbol).
    internal func TryGetSpecialType(set ReferenceImageSet, type TypeSymbol) SpecialType {
        let builtIn = TryGetBuiltInSpecialType(type)
        if builtIn != SpecialType.None {
            return builtIn
        }
        if type is not MetadataTypeSymbol definition || !definition.Module.IsCoreLibrary {
            return SpecialType.None
        }
        return switch definition.FullName {
            case "System.Object": SpecialType.Object
            case "System.Void": SpecialType.Void
            case "System.Boolean": SpecialType.Boolean
            case "System.Char": SpecialType.Char
            case "System.SByte": SpecialType.SByte
            case "System.Byte": SpecialType.Byte
            case "System.Int16": SpecialType.Int16
            case "System.UInt16": SpecialType.UInt16
            case "System.Int32": SpecialType.Int32
            case "System.UInt32": SpecialType.UInt32
            case "System.Int64": SpecialType.Int64
            case "System.UInt64": SpecialType.UInt64
            case "System.IntPtr": SpecialType.IntPtr
            case "System.UIntPtr": SpecialType.UIntPtr
            case "System.Single": SpecialType.Single
            case "System.Double": SpecialType.Double
            case "System.Decimal": SpecialType.Decimal
            case "System.String": SpecialType.String
            case "System.ValueType": SpecialType.ValueType
            case "System.Enum": SpecialType.Enum
            case "System.Delegate": SpecialType.Delegate
            case "System.MulticastDelegate": SpecialType.MulticastDelegate
            case "System.Array": SpecialType.Array
            case "System.Nullable`1": SpecialType.Nullable
            default: SpecialType.None
        }
    }

    /// Returns the (cref:MetadataTypeSymbol) backing a metadata definition, constructed type, or built-in singleton.
    internal func TryGetMetadataDefinition(set ReferenceImageSet, type TypeSymbol) MetadataTypeSymbol? {
        if type is MetadataTypeSymbol definition {
            return definition
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition
        }
        let special = TryGetBuiltInSpecialType(type)
        if special != SpecialType.None {
            return set.GetTypeSymbol(set.WellKnown.Get(special))
        }
        return nil
    }

    private func SubstituteSignatureCore(
        set ReferenceImageSet,
        context CompilationImportContext?,
        module MetadataModule,
        signature MetadataMethodSignature,
        typeMap MetadataTypeMap
    ) MetadataMethodSignature {
        let returnType = SubstituteCore(set, context, signature.ReturnType, typeMap, 0)
        var changed = !object.ReferenceEquals(returnType, signature.ReturnType)
        let parametersBuilder = ImmutableArray.CreateBuilder[MetadataParameter](signature.Parameters.Length)
        for parameter in signature.Parameters {
            let paramType = SubstituteCore(set, context, parameter.Type, typeMap, 0)
            if !object.ReferenceEquals(paramType, parameter.Type) {
                changed = true
                parametersBuilder.Add(
                    MetadataParameter(
                        parameter.Name,
                        parameter.Ordinal,
                        paramType,
                        parameter.Attributes,
                        module,
                        parameter.Handle
                    )
                )
            } else {
                parametersBuilder.Add(parameter)
            }
        }
        return if changed {
            MetadataMethodSignature(
                returnType,
                parametersBuilder.MoveToImmutable(),
                signature.Header,
                signature.RequiredParameterCount
            )
        } else {
            signature
        }
    }

    private func SubstituteCore(
        set ReferenceImageSet,
        context CompilationImportContext?,
        type TypeSymbol,
        typeMap MetadataTypeMap,
        depth int32
    ) TypeSymbol {
        if depth >= MaxSubstitutionDepth {
            return type
        }
        if type is TypeParameterSymbol parameter {
            return typeMap.Resolve(parameter)
        }
        if type is MetadataModifiedTypeSymbol modified {
            let substitutedUnmodified = SubstituteCore(set, context, modified.Unmodified, typeMap, depth + 1)
            var changed = !object.ReferenceEquals(substitutedUnmodified, modified.Unmodified)
            let modifiersBuilder = ImmutableArray.CreateBuilder[MetadataCustomModifier](modified.Modifiers.Length)
            for modifier in modified.Modifiers {
                let substitutedModifierType = SubstituteCore(set, context, modifier.Type, typeMap, depth + 1)
                if !object.ReferenceEquals(substitutedModifierType, modifier.Type) {
                    changed = true
                }
                modifiersBuilder.Add(MetadataCustomModifier(substitutedModifierType, modifier.IsRequired))
            }
            return if changed {
                InternModified(set, context, substitutedUnmodified, modifiersBuilder.MoveToImmutable())
            } else {
                type
            }
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let substituted = SubstituteCore(set, context, nullableUnderlying, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, nullableUnderlying) {
                type
            } else {
                NullableTypeSymbol.Get(substituted)
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let substituted = SubstituteCore(set, context, platformUnderlying, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(substituted)
            }
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            var changed = false
            let argsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                let substituted = SubstituteCore(set, context, arg, typeMap, depth + 1)
                if !object.ReferenceEquals(substituted, arg) {
                    changed = true
                }
                argsBuilder.Add(substituted)
            }
            if !changed {
                return type
            }
            let newArgs = argsBuilder.MoveToImmutable()
            if newArgs.Length == 1 && set.IsWellKnown(
                constructed.Definition.Module,
                constructed.Definition.Handle,
                SpecialType.Nullable
            ) {
                return NullableTypeSymbol.Get(newArgs[0])
            }
            return InternConstructed(set, context, constructed.Definition, newArgs)
        }
        if type is MetadataArrayTypeSymbol array {
            let substituted = SubstituteCore(set, context, array.ElementType, typeMap, depth + 1)
            if object.ReferenceEquals(substituted, array.ElementType) {
                return type
            }
            return if array.IsVector {
                InternArray(set, context, substituted)
            } else {
                InternNonVectorArray(set, context, substituted)
            }
        }
        if type is RectangularArrayTypeSymbol rectangular {
            let substituted = SubstituteCore(set, context, rectangular.ElementType, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, rectangular.ElementType) {
                type
            } else {
                RectangularArrayTypeSymbol.Get(substituted, rectangular.Rank)
            }
        }
        if type is ArrayTypeSymbol fixedArray {
            let substituted = SubstituteCore(set, context, fixedArray.ElementType, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, fixedArray.ElementType) {
                type
            } else {
                ArrayTypeSymbol.Get(substituted, fixedArray.Length)
            }
        }
        if type is PointerTypeSymbol pointer {
            let substituted = SubstituteCore(set, context, pointer.PointeeType, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, pointer.PointeeType) {
                type
            } else {
                PointerTypeSymbol.Get(substituted)
            }
        }
        if type is ByRefTypeSymbol byRef {
            let substituted = SubstituteCore(set, context, byRef.PointeeType, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, byRef.PointeeType) {
                type
            } else {
                ByRefTypeSymbol.Get(substituted)
            }
        }
        if type is PinnedTypeSymbol pinned {
            let substituted = SubstituteCore(set, context, pinned.UnderlyingType, typeMap, depth + 1)
            return if object.ReferenceEquals(substituted, pinned.UnderlyingType) {
                type
            } else {
                PinnedTypeSymbol(substituted)
            }
        }
        if type is MetadataFunctionPointerTypeSymbol fp {
            let substitutedReturn = SubstituteCore(set, context, fp.ReturnType, typeMap, depth + 1)
            var changed = !object.ReferenceEquals(substitutedReturn, fp.ReturnType)
            let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length)
            for paramType in fp.ParameterTypes {
                let substituted = SubstituteCore(set, context, paramType, typeMap, depth + 1)
                if !object.ReferenceEquals(substituted, paramType) {
                    changed = true
                }
                paramsBuilder.Add(substituted)
            }
            return if changed {
                InternFunctionPointer(
                    set,
                    context,
                    fp.Header,
                    fp.RequiredParameterCount,
                    substitutedReturn,
                    paramsBuilder.MoveToImmutable()
                )
            } else {
                type
            }
        }
        if type is FunctionPointerTypeSymbol sourceFp {
            return sourceFp.Substitute((part TypeSymbol) -> SubstituteCore(set, context, part, typeMap, depth + 1))
        }
        if type is TupleTypeSymbol tuple {
            var changed = false
            let elementsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
            for element in tuple.ElementTypes {
                let substituted = SubstituteCore(set, context, element, typeMap, depth + 1)
                if !object.ReferenceEquals(substituted, element) {
                    changed = true
                }
                elementsBuilder.Add(substituted)
            }
            return if changed {
                TupleTypeSymbol.Get(elementsBuilder.MoveToImmutable(), tuple.ElementNames)
            } else {
                type
            }
        }
        return type
    }

    private func InternConstructed(
        set ReferenceImageSet,
        context CompilationImportContext?,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ConstructedMetadataTypeSymbol -> if context != nil {
        context.GetConstructed(definition, typeArguments)
    } else {
        set.GetConstructed(definition, typeArguments)
    }

    private func InternArray(
        set ReferenceImageSet,
        context CompilationImportContext?,
        elementType TypeSymbol
    ) MetadataArrayTypeSymbol -> if context != nil {
        context.GetArray(elementType)
    } else {
        set.GetArray(elementType)
    }

    private func InternNonVectorArray(
        set ReferenceImageSet,
        context CompilationImportContext?,
        elementType TypeSymbol
    ) MetadataArrayTypeSymbol -> if context != nil {
        context.GetNonVectorArray(elementType)
    } else {
        set.GetNonVectorArray(elementType)
    }

    private func InternModified(
        set ReferenceImageSet,
        context CompilationImportContext?,
        unmodified TypeSymbol,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) MetadataModifiedTypeSymbol -> if context != nil {
        context.GetModified(unmodified, modifiers)
    } else {
        set.GetModified(unmodified, modifiers)
    }

    private func InternFunctionPointer(
        set ReferenceImageSet,
        context CompilationImportContext?,
        header System.Reflection.Metadata.SignatureHeader,
        requiredParameterCount int32,
        returnType TypeSymbol,
        parameterTypes ImmutableArray[TypeSymbol]
    ) MetadataFunctionPointerTypeSymbol -> if context != nil {
        context.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
    } else {
        set.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
    }
}
