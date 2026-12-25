// <copyright file="LayoutHostTypes.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Threading.Channels

/// Maps type symbols onto host runtime `Type` objects for the dynamic struct-layout oracle
/// (ADR-0209 section 8, row Q30).
/// @remarks Built-in primitives, source enums, and handle-backed metadata types are mapped
/// without reading `TypeSymbol.ClrType`. Imported value types resolve to the host runtime type
/// of the same assembly-qualified name when present, and otherwise fall back to `typeof(object)`.
internal shared class LayoutHostTypes {
    /// Returns the (cref:SpecialType) tag of a built-in (cref:TypeSymbol), or (cref:SpecialType.None).
    internal func TryGetSpecialType(type TypeSymbol) SpecialType {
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
        if object.ReferenceEquals(type, TypeSymbol.Object) {
            return SpecialType.Object
        }
        if object.ReferenceEquals(type, TypeSymbol.Void) {
            return SpecialType.Void
        }
        return SpecialType.None
    }

    /// Maps a built-in (cref:SpecialType) tag to its host runtime (cref:Type).
    internal func TryGetBuiltInHostType(special SpecialType, out hostType Type?) bool {
        hostType = switch special {
            case SpecialType.Boolean: typeof(bool)
            case SpecialType.Char: typeof(char)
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
            case SpecialType.String: typeof(string)
            case SpecialType.Object: typeof(object)
            case SpecialType.Void: typeof(Void)
            default: default(Type?)
        }
        return hostType != nil
    }

    /// Maps a built-in (cref:TypeSymbol) to its host runtime (cref:Type) without reading `ClrType`.
    internal func TryGetBuiltInHostType(type TypeSymbol, out hostType Type?) bool -> TryGetBuiltInHostType(
        TryGetSpecialType(type),
        out hostType
    )

    /// Returns the fixed storage size in bytes for a built-in value-type primitive, without reading `ClrType`.
    /// @param type The primitive to measure.
    /// @param size The storage size on success.
    /// @param pointerSize Target pointer size in bytes for `nint`/`nuint` (`4` or `8`; `0` measures with the
    /// host's pointers, which only a comparison against host reflection may ask for; issue #6786).
    internal func TryGetBuiltInStorageSize(type TypeSymbol, out size int32, pointerSize int32 = 0) bool {
        size = switch TryGetSpecialType(type) {
            case SpecialType.Boolean: 1
            case SpecialType.SByte: 1
            case SpecialType.Byte: 1
            case SpecialType.Char: 2
            case SpecialType.Int16: 2
            case SpecialType.UInt16: 2
            case SpecialType.Int32: 4
            case SpecialType.UInt32: 4
            case SpecialType.Single: 4
            case SpecialType.Int64: 8
            case SpecialType.UInt64: 8
            case SpecialType.Double: 8
            case SpecialType.Decimal: 16
            case SpecialType.IntPtr: if pointerSize == 0 { LayoutPointerSize.Host } else { pointerSize }
            case SpecialType.UIntPtr: if pointerSize == 0 { LayoutPointerSize.Host } else { pointerSize }
            default: 0
        }
        return size > 0
    }

    /// Reads the underlying primitive type symbol of a handle-backed enum from its single instance field.
    internal func TryGetEnumUnderlyingType(type MetadataTypeSymbol, out underlying TypeSymbol?) bool {
        underlying = nil
        if !type.Kinds.IsEnum {
            return false
        }
        for field in type.Fields {
            if (field.Flags & FieldAttributes.Static) == 0 {
                underlying = MetadataModifiers.Strip(field.FieldType)
                return true
            }
        }
        return false
    }

    /// Resolves a field type symbol onto a host runtime (cref:Type) for dynamic struct layout,
    /// falling back to `typeof(object)` when the host runtime does not supply the type (ADR-0209 section 8).
    internal func ResolveFieldHostType(type TypeSymbol) Type -> TryResolveHostType(type) ?? typeof(object)

    /// Resolves a type symbol onto its host runtime (cref:Type), or `null` when none is available.
    internal func TryResolveHostType(type TypeSymbol?) Type? {
        if type == nil {
            return nil
        }
        if type is MetadataModifiedTypeSymbol modified {
            return TryResolveHostType(modified.Unmodified)
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TryResolveHostType(annotatedBase)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TryResolveHostType(platformUnderlying)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let underlyingHost = TryResolveHostType(nullableUnderlying)
            return if underlyingHost != nil { TryMakeHostNullableType(underlyingHost) } else { nil }
        }
        if TryGetBuiltInHostType(type, out var builtIn) {
            return builtIn
        }
        if type is EnumSymbol enumType {
            return if TryGetBuiltInHostType(enumType.UnderlyingType, out var underlyingHost) {
                underlyingHost
            } else {
                typeof(int32)
            }
        }
        if type is PointerTypeSymbol || type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            return typeof(nint)
        }
        if type is TupleTypeSymbol tuple {
            return TryResolveExactHostType(tuple)
        }
        if type is StructSymbol structType && !structType.IsClass {
            return TryResolveExactHostType(structType)
        }
        if type is MetadataTypeSymbol metadataType {
            return TryResolveMetadataHostType(metadataType)
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return TryResolveConstructedMetadataHostType(constructed)
        }
        if type is ImportedTypeSymbol importedType {
            return TryResolveImportedHostType(importedType)
        }
        return nil
    }

    private func BuildHostValueTupleType(elements []Type, start int32, count int32) Type? {
        try {
            if count <= 7 {
                let openType = TupleTypeSymbol.GetOpenClrType(count)
                let args = [count]Type
                Array.Copy(elements, start, args, 0, count)
                return openType.MakeGenericType(args)
            }
            let rest = BuildHostValueTupleType(elements, start + 7, count - 7)
            if rest == nil {
                return nil
            }
            let args = [8]Type
            Array.Copy(elements, start, args, 0, 7)
            args[7] = rest
            return typeof(ValueTuple[_, _, _, _, _, _, _, _]).MakeGenericType(args)
        } catch (ArgumentException) {
            return nil
        }
    }

    private func TryResolveMetadataHostType(type MetadataTypeSymbol) Type? {
        if !type.Kinds.IsValueType {
            return nil
        }
        if type.Kinds.IsEnum {
            if TryGetEnumUnderlyingType(type, out var underlying) &&
                underlying != nil &&
                TryGetBuiltInHostType(underlying, out var underlyingHost) {
                return underlyingHost
            }
            return nil
        }
        if type.GenericParameters.Length > 0 || type.IsByRefLike {
            return nil
        }
        return TryResolveHostValueTypeByName(type.FullName + ", " + type.Module.Identity.ToString())
    }

    private func TryResolveConstructedMetadataHostType(constructed ConstructedMetadataTypeSymbol) Type? {
        let definition = constructed.Definition
        if !definition.Kinds.IsValueType || definition.Kinds.IsEnum || definition.IsByRefLike {
            return nil
        }
        let closed = TryResolveExactHostType(constructed)
        return if closed != nil &&
            closed.IsValueType &&
            !closed.IsGenericTypeDefinition &&
            !closed.ContainsGenericParameters &&
            !closed.IsByRefLike {
            closed
        } else {
            nil
        }
    }

    // Resolves a type argument by exact host identity (preserving enums and reference types, with
    // no object erasure) so a constructed imported value type matches MLC's all-or-nothing lookup.
    private func TryResolveExactHostType(type TypeSymbol?) Type? {
        if type == nil {
            return nil
        }
        if type is MetadataModifiedTypeSymbol modified {
            return TryResolveExactHostType(modified.Unmodified)
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return TryResolveExactHostType(annotatedBase)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return TryResolveExactHostType(platformUnderlying)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let exactUnderlying = TryResolveExactHostType(nullableUnderlying)
            if exactUnderlying == nil {
                return nil
            }
            return if exactUnderlying.IsValueType { TryMakeHostNullableType(exactUnderlying) } else { exactUnderlying }
        }
        if TryGetBuiltInHostType(type, out var builtIn) {
            return builtIn
        }
        if type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            return typeof(nint)
        }
        if type is MetadataTypeSymbol metadataType {
            if metadataType.GenericParameters.Length > 0 {
                return nil
            }
            return TryGetHostType(metadataType.FullName + ", " + metadataType.Module.Identity.ToString())
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let openHost = TryGetHostType(
                constructed.Definition.FullName + ", " + constructed.Definition.Module.Identity.ToString()
            )
            if openHost == nil || !openHost.IsGenericTypeDefinition {
                return nil
            }
            let args = [constructed.TypeArguments.Length]Type
            for var i = 0; i < constructed.TypeArguments.Length; i++ {
                let argHost = TryResolveExactHostType(constructed.TypeArguments[i])
                if argHost == nil {
                    return nil
                }
                args[i] = argHost
            }
            try {
                return openHost.MakeGenericType(args)
            } catch (ArgumentException) {
                return nil
            }
        }
        if type is MetadataArrayTypeSymbol array {
            return TryMakeHostArrayType(array.ElementType, isVector: array.IsVector, rank: 1)
        }
        if type is SliceTypeSymbol slice {
            return TryMakeHostArrayType(slice.ElementType, isVector: true, rank: 1)
        }
        if type is ArrayTypeSymbol array {
            return TryMakeHostArrayType(array.ElementType, isVector: true, rank: 1)
        }
        if type is RectangularArrayTypeSymbol rectangular {
            return TryMakeHostArrayType(rectangular.ElementType, isVector: false, rank: rectangular.Rank)
        }
        if type is FunctionTypeSymbol function {
            return TryResolveExactFunctionHostType(function)
        }
        if type is MapTypeSymbol mapType {
            let keyHost = TryResolveExactHostType(mapType.KeyType)
            let valHost = TryResolveExactHostType(mapType.ValueType)
            if keyHost == nil || valHost == nil {
                return nil
            }
            try {
                return typeof(Dictionary[_, _]).MakeGenericType(keyHost, valHost)
            } catch (ArgumentException) {
                return nil
            }
        }
        if type is SequenceTypeSymbol sequenceType {
            let elemHost = TryResolveExactHostType(sequenceType.ElementType)
            if elemHost == nil {
                return nil
            }
            try {
                return typeof(IEnumerable[_]).MakeGenericType(elemHost)
            } catch (ArgumentException) {
                return nil
            }
        }
        if type is AsyncSequenceTypeSymbol asyncSequence {
            let elemHost = TryResolveExactHostType(asyncSequence.ElementType)
            if elemHost == nil {
                return nil
            }
            try {
                return typeof(IAsyncEnumerable[_]).MakeGenericType(elemHost)
            } catch (ArgumentException) {
                return nil
            }
        }
        if type is ChannelTypeSymbol channel {
            let elemHost = TryResolveExactHostType(channel.ElementType)
            if elemHost == nil {
                return nil
            }
            let openChannel = switch channel.Direction {
                case ChannelDirection.In: typeof(ChannelReader[_])
                case ChannelDirection.Out: typeof(ChannelWriter[_])
                default: typeof(Channel[_])
            }
            try {
                return openChannel.MakeGenericType(elemHost)
            } catch (ArgumentException) {
                return nil
            }
        }
        if type is TupleTypeSymbol tuple {
            let count = tuple.ElementTypes.Length
            if count == 0 {
                return nil
            }
            let elements = [count]Type
            for var i = 0; i < count; i++ {
                let element = tuple.ElementTypes[i]
                // Preserve TupleTypeSymbol.BuildClrType parity during ADR-0209 parity stages (section 7d):
                // tuples carrying reference nullability or other symbolic-only elements fall back whole-field.
                if TypeSymbol.RequiresSymbolicProjection(element) {
                    return nil
                }
                let elemHost = TryResolveExactHostType(element)
                if elemHost == nil {
                    return nil
                }
                elements[i] = elemHost
            }
            return BuildHostValueTupleType(elements, 0, count)
        }
        if type is StructSymbol structType {
            // Preserve runtime-backed imported semantic aggregates (e.g. C# record structs loaded in a
            // runtime AssemblyLoadContext) while keeping nil fallback for source-only structs.
            return if MetadataTypeSymbolQueries.TryGetLegacyClrType(structType, out var clr) &&
                ClrTypeUtilities.IsRuntimeProvidedType(clr) {
                clr
            } else {
                nil
            }
        }
        if type is ImportedTypeSymbol importedType {
            // Symbolic constructions may carry an erased ClrType (e.g. List<object> for List[MySourceStruct]).
            // Reuse genuine runtime definitions (including private AssemblyLoadContexts) directly while
            // still validating every symbolic argument through TryResolveExactHostType.
            if !importedType.TypeArguments.IsDefaultOrEmpty {
                let openHost = TryResolveRuntimeOrHostType(importedType.OpenDefinition)
                if openHost == nil || !openHost.IsGenericTypeDefinition {
                    return nil
                }
                let args = [importedType.TypeArguments.Length]Type
                for var i = 0; i < importedType.TypeArguments.Length; i++ {
                    let argHost = TryResolveExactHostType(importedType.TypeArguments[i])
                    if argHost == nil {
                        return nil
                    }
                    args[i] = argHost
                }
                try {
                    return openHost.MakeGenericType(args)
                } catch (ArgumentException) {
                    return nil
                }
            }
            return TryResolveRuntimeOrHostType(importedType.Type)
        }
        return nil
    }

    // Reuses genuine runtime types (including types loaded in a private AssemblyLoadContext such as
    // DriverReferenceLoadContext) directly; reserves AQN lookup for metadata-only MLC types.
    private func TryResolveRuntimeOrHostType(clr Type?) Type? {
        if clr == nil {
            return nil
        }
        if ClrTypeUtilities.IsRuntimeProvidedType(clr) {
            return clr
        }
        let aqn = clr.AssemblyQualifiedName
        return if aqn != nil { TryGetHostType(aqn) } else { nil }
    }

    private func TryMakeHostNullableType(underlyingHost Type) Type? {
        if !underlyingHost.IsValueType ||
            underlyingHost.IsByRefLike ||
            ClrTypeUtilities.AreSame(underlyingHost, typeof(Void)) ||
            (
                underlyingHost.IsGenericType &&
                    ClrTypeUtilities.AreSame(underlyingHost.GetGenericTypeDefinition(), typeof(Nullable[_]))
            ) {
            return nil
        }
        try {
            return typeof(Nullable[_]).MakeGenericType(underlyingHost)
        } catch (ArgumentException) {
            return nil
        }
    }

    private func TryMakeHostArrayType(elementType TypeSymbol, isVector bool, rank int32) Type? {
        let elemHost = TryResolveExactHostType(elementType)
        if elemHost == nil {
            return nil
        }
        try {
            return if isVector { elemHost.MakeArrayType() } else { elemHost.MakeArrayType(rank) }
        } catch (ex Exception) when ex is ArgumentException || ex is TypeLoadException {
            return nil
        }
    }

    private func TryResolveExactFunctionHostType(function FunctionTypeSymbol) Type? {
        let paramCount = function.ParameterTypes.Length
        if paramCount > 16 {
            return nil
        }
        let paramHosts = [paramCount]Type
        for var i = 0; i < paramCount; i++ {
            let paramHost = TryResolveExactHostType(function.ParameterTypes[i])
            if paramHost == nil {
                return nil
            }
            paramHosts[i] = paramHost
        }
        if object.ReferenceEquals(function.ReturnType, TypeSymbol.Void) {
            if paramCount == 0 {
                return typeof(Action)
            }
            let openAction = TryGetHostType("System.Action`${paramCount}")
            if openAction == nil {
                return nil
            }
            try {
                return openAction.MakeGenericType(paramHosts)
            } catch (ArgumentException) {
                return nil
            }
        }
        let retHost = TryResolveExactHostType(function.ReturnType)
        if retHost == nil {
            return nil
        }
        let openFunc = TryGetHostType("System.Func`${paramCount + 1}")
        if openFunc == nil {
            return nil
        }
        let args = [paramCount + 1]Type
        Array.Copy(paramHosts, args, paramCount)
        args[paramCount] = retHost
        try {
            return openFunc.MakeGenericType(args)
        } catch (ArgumentException) {
            return nil
        }
    }

    private func TryResolveImportedHostType(imported ImportedTypeSymbol) Type? {
        let clr = imported.Type
        if clr == nil {
            return nil
        }
        if ClrTypeUtilities.SafeIsEnum(clr) {
            if TryGetHostPrimitiveByFullName(TryGetEnumUnderlyingFullName(clr), out var underlyingHost) {
                return underlyingHost
            }
            return nil
        }
        if !ClrTypeUtilities.SafeIsValueType(clr) || ClrTypeUtilities.IsByRefLike(clr) {
            return nil
        }
        let resolved = TryResolveExactHostType(imported)
        return if resolved != nil &&
            resolved.IsValueType &&
            !resolved.IsGenericTypeDefinition &&
            !resolved.ContainsGenericParameters &&
            !resolved.IsByRefLike {
            resolved
        } else {
            nil
        }
    }

    private func TryGetEnumUnderlyingFullName(clr Type) string? {
        try {
            return clr.GetEnumUnderlyingType().FullName
        } catch (Exception) {
            return nil
        }
    }

    private func TryGetHostPrimitiveByFullName(fullName string?, out hostType Type?) bool {
        hostType = switch fullName {
            case "System.Boolean": typeof(bool)
            case "System.Char": typeof(char)
            case "System.SByte": typeof(int8)
            case "System.Byte": typeof(uint8)
            case "System.Int16": typeof(int16)
            case "System.UInt16": typeof(uint16)
            case "System.Int32": typeof(int32)
            case "System.UInt32": typeof(uint32)
            case "System.Int64": typeof(int64)
            case "System.UInt64": typeof(uint64)
            case "System.IntPtr": typeof(nint)
            case "System.UIntPtr": typeof(nuint)
            default: default(Type?)
        }
        return hostType != nil
    }

    private func TryResolveHostValueTypeByName(assemblyQualifiedName string) Type? {
        let resolved = TryGetHostType(assemblyQualifiedName)
        if resolved == nil ||
            !resolved.IsValueType ||
            resolved.IsGenericTypeDefinition ||
            resolved.ContainsGenericParameters ||
            resolved.IsByRefLike {
            return nil
        }
        return resolved
    }

    private func TryGetHostType(assemblyQualifiedName string) Type? {
        try {
            return Type.GetType(assemblyQualifiedName, throwOnError: false)
        } catch (ex Exception) when ex is FileLoadException ||
            ex is FileNotFoundException ||
            ex is BadImageFormatException ||
            ex is TypeLoadException ||
            ex is ArgumentException {
            return nil
        }
    }
}
