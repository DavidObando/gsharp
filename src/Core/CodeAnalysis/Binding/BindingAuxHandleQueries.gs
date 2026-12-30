// <copyright file="BindingAuxHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text

/// Shared handle-backed and legacy-compatible metadata queries for the auxiliary `Binding/`
/// components migrated in ADR-0209 PR 6e-vi (#5144). Keeps `.ClrType` reads at zero and routes
/// legacy reflection access exclusively through `MetadataTypeSymbolQueries` and `MemberLookupHandleQueries`.
internal shared class BindingAuxHandleQueries {
    /// Canonical O(arity) visited-set key preserving DAG sharing without expanding nested generic
    /// arguments into exponential strings.
    private class MetadataTypeVisitKey(definition MetadataTypeSymbol, args TypeArgsKey) : IEquatable[
        MetadataTypeVisitKey
    ] {
        internal prop Definition MetadataTypeSymbol -> definition
        internal prop Args TypeArgsKey -> args

        func Equals(other MetadataTypeVisitKey?) bool -> other != nil &&
            MetadataTypeSymbolQueries.AreSameDefinition(definition, other.Definition) &&
            args.Equals(other.Args)

        override func Equals(obj object?) bool -> obj is MetadataTypeVisitKey other && Equals(other)

        override func GetHashCode() int32 -> unchecked(
            (RuntimeHelpers.GetHashCode(definition) * 31) + args.GetHashCode()
        )
    }
    private const MaxHierarchyDepth int32 = 64
    private const SystemExceptionFullName string = "System.Exception"
    private const SystemValueTypeFullName string = "System.ValueType"
    private const SystemEnumFullName string = "System.Enum"
    private const SystemDelegateFullName string = "System.Delegate"
    private const SystemMulticastDelegateFullName string = "System.MulticastDelegate"
    private const SystemMemoryFullName string = "System.Memory`1"
    private const SystemReadOnlyMemoryFullName string = "System.ReadOnlyMemory`1"
    private const SystemReadOnlySpanFullName string = "System.ReadOnlySpan`1"
    private const SystemSafeHandleFullName string = "System.Runtime.InteropServices.SafeHandle"
    private const SystemTaskFullName string = "System.Threading.Tasks.Task"
    private const SystemTaskGenericFullName string = "System.Threading.Tasks.Task`1"
    private const SystemValueTaskFullName string = "System.Threading.Tasks.ValueTask"
    private const SystemValueTaskGenericFullName string = "System.Threading.Tasks.ValueTask`1"
    private const TasksExtensionsAssemblyName string = "System.Threading.Tasks.Extensions"
    private const SystemMemoryAssemblyName string = "System.Memory"
    private const SystemRuntimeHandlesAssemblyName string = "System.Runtime.Handles"
    private const SystemRuntimeInteropServicesAssemblyName string = "System.Runtime.InteropServices"
    private const SelectableInterfaceFullName string = "Gsharp.Concurrency.ISelectable`1"
    private const ContextFullName string = "Gsharp.Concurrency.Context"
    private const ByteStringFullName string = "Gsharp.Values.ByteString"
    private const ManagedRefFullName string = "Gsharp.Values.ManagedRef`1"
    private const ReadOnlyManagedRefFullName string = "Gsharp.Values.ReadOnlyManagedRef`1"

    // -------------------------------------------------------------------------
    // Reflection bridges for legacy consumer slots
    // -------------------------------------------------------------------------

    /// Resolves a reflection (cref:Type) for member lookup and legacy bound nodes, taking the
    /// zero-allocation legacy fast path first and MVID-bridging handle-backed symbols otherwise.
    internal func TryGetReflectionTypeForMemberLookup(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType) {
            return true
        }
        return MemberLookupHandleQueries.TryGetReflectionType(type, references, out clrType)
    }

    /// Resolves a reflection (cref:Type) for member lookup, returning `nil` when unavailable.
    internal func GetReflectionTypeOrNull(type TypeSymbol?, references ReferenceResolver?) Type? ->
    if TryGetReflectionTypeForMemberLookup(type, references, out var clrType) { clrType } else { nil }

    /// Resolves a required reflection (cref:Type) for a verified imported member receiver or slice type.
    internal func GetRequiredReflectionTypeForMemberLookup(
        type TypeSymbol,
        references ReferenceResolver?,
        message string
    ) Type {
        if TryGetReflectionTypeForMemberLookup(type, references, out var clrType) {
            return clrType
        }
        return Invariant.Required(default(Type?), message, expression: "TryGetReflectionTypeForMemberLookup(type)")
    }

    /// Resolves the reflection (cref:Type), open definition, and symbolic arguments for a native
    /// span constructor head (`span[T](...)` / `readonly span[T](...)`).
    internal func TryGetSpanConstructorReflectionType(
        boundTarget TypeSymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        @NotNullWhen(true) out openDefinition Type?,
        out typeArguments ImmutableArray[TypeSymbol]
    ) bool {
        clrType = nil
        openDefinition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        if boundTarget.IsStatedNullable {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(boundTarget)
        if bare is ImportedTypeSymbol imported &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(imported, out var legacyClr) &&
            legacyClr.IsGenericType {
            clrType = legacyClr
            openDefinition = imported.OpenDefinition ?? legacyClr.GetGenericTypeDefinition()
            typeArguments = imported.ConstructedTypeArguments
            return true
        }
        if bare is ConstructedMetadataTypeSymbol constructed &&
            TryGetReflectionTypeForMemberLookup(constructed, references, out var bridgedClr) &&
            bridgedClr.IsGenericType {
            clrType = bridgedClr
            openDefinition = bridgedClr.GetGenericTypeDefinition()
            typeArguments = constructed.TypeArguments
            return true
        }
        return false
    }

    /// Resolves a reflection (cref:Type) for a forwarded interpolated-string handler argument,
    /// preserving `ByRefTypeSymbol` as a managed by-ref reflection type.
    internal func TryGetForwardedArgumentReflectionType(type TypeSymbol?, references ReferenceResolver?) Type? {
        if type == nil {
            return nil
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) {
            return legacyClr
        }
        if type is ByRefTypeSymbol byRef {
            if TryGetReflectionTypeForMemberLookup(byRef.PointeeType, references, out var elemClr) {
                try {
                    return elemClr.MakeByRefType()
                } catch (Exception) {
                    return nil
                }
            }
            return nil
        }
        return GetReflectionTypeOrNull(type, references)
    }

    // -------------------------------------------------------------------------
    // Core-library & BCL authentication helpers
    // -------------------------------------------------------------------------

    private func IsAuthenticatedBclDefinition(
        definition MetadataTypeSymbol,
        fullName string,
        allowedAssembly1 string? = nil,
        allowedAssembly2 string? = nil
    ) bool {
        if !string.Equals(definition.FullName, fullName, StringComparison.Ordinal) {
            return false
        }
        if definition.Module.IsCoreLibrary {
            return true
        }
        let id = definition.Module.Identity
        let token = id.PublicKeyToken.AsSpan()
        if token.Length != 8 {
            return false
        }
        if allowedAssembly1 != nil &&
            string.Equals(id.Name, allowedAssembly1, StringComparison.OrdinalIgnoreCase) &&
            HasTrustedMicrosoftPublicKeyToken(token) {
            return true
        }
        if allowedAssembly2 != nil &&
            string.Equals(id.Name, allowedAssembly2, StringComparison.OrdinalIgnoreCase) &&
            HasTrustedMicrosoftPublicKeyToken(token) {
            return true
        }
        return IsAuthenticatedCoreAssembly(id.Name, token)
    }

    private func IsAuthenticatedCoreAssembly(name string?, token ReadOnlySpan[uint8]) bool {
        if string.IsNullOrEmpty(name) || token.Length != 8 {
            return false
        }
        return (
            string.Equals(name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) &&
                MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e)
        ) ||
            (
                (
                    string.Equals(name, "System.Runtime", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(name, "System.Threading.Tasks", StringComparison.OrdinalIgnoreCase)
                ) &&
                    MatchesPublicKeyToken(token, 0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a)
            ) ||
            (
                string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase) &&
                    MatchesPublicKeyToken(token, 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51)
            ) ||
            (
                string.Equals(name, "mscorlib", StringComparison.OrdinalIgnoreCase) &&
                    (
                        MatchesPublicKeyToken(token, 0xb7, 0x7a, 0x5c, 0x56, 0x19, 0x34, 0xe0, 0x89) ||
                            MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e)
                    )
            )
    }

    private func HasTrustedMicrosoftPublicKeyToken(token ReadOnlySpan[uint8]) bool ->
    MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e) ||
        MatchesPublicKeyToken(token, 0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a) ||
        MatchesPublicKeyToken(token, 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51) ||
        MatchesPublicKeyToken(token, 0xb7, 0x7a, 0x5c, 0x56, 0x19, 0x34, 0xe0, 0x89)

    private func MatchesPublicKeyToken(
        token ReadOnlySpan[uint8],
        b0 uint8,
        b1 uint8,
        b2 uint8,
        b3 uint8,
        b4 uint8,
        b5 uint8,
        b6 uint8,
        b7 uint8
    ) bool -> token.Length == 8 &&
        token[0] == b0 &&
        token[1] == b1 &&
        token[2] == b2 &&
        token[3] == b3 &&
        token[4] == b4 &&
        token[5] == b5 &&
        token[6] == b6 &&
        token[7] == b7

    // -------------------------------------------------------------------------
    // Type identity & classification queries
    // -------------------------------------------------------------------------

    /// Tells whether two imported semantic aggregate `StructSymbol`s denote the same CLR definition.
    internal func AreSameImportedAggregateDefinition(left StructSymbol, right StructSymbol) bool ->
    MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
        MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) &&
        ClrTypeUtilities.AreSame(leftClr, rightClr)

    /// Compares two imported or built-in type symbols for exact runtime identity across
    /// handle-backed and legacy representations (used by `BoundScope.ReceiverMatches` and fallback checks).
    internal func AreSameImportedRuntimeIdentity(
        left TypeSymbol?,
        right TypeSymbol?,
        unwrapStatedNullable bool = false
    ) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        if !ConversionMetadataHelpers.IsHandleBackedType(left) && !ConversionMetadataHelpers.IsHandleBackedType(right) {
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) &&
                ClrTypeUtilities.AreSame(leftClr, rightClr)
        }
        let a = if unwrapStatedNullable && left.TryGetStatedNullableUnderlying(out var leftUnderlying) {
            leftUnderlying
        } else {
            left
        }
        let b = if unwrapStatedNullable && right.TryGetStatedNullableUnderlying(out var rightUnderlying) {
            rightUnderlying
        } else {
            right
        }
        return ConversionMetadataHelpers.AreSameTypeIdentity(a, b)
    }

    /// Tells whether [`type`](paramref) is an imported non-value reference type (excluding source types,
    /// type parameters, and stated-nullable wrappers). Matches `type.ClrType is {IsValueType: false}` for
    /// `PatternBinder.IsNonNullableReferencePatternInput`.
    internal func IsImportedReferenceType(type TypeSymbol) bool {
        if type.IsStatedNullable || type is TypeParameterSymbol {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return !metaDef.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return !clr.IsValueType
        }
        return false
    }

    /// Tells whether an imported [`type`](paramref) supports property patterns (non-primitive, non-enum).
    internal func SupportsImportedPropertyPattern(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            if metaDef.Kinds.IsEnum {
                return false
            }
            let special = MetadataTypeSubstitution.TryGetSpecialType(metaDef.Module.Set, metaDef)
            return !ConversionMetadataHelpers.IsClrPrimitiveSpecialType(special)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsEnum
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && !clr.IsPrimitive && !clr.IsEnumSafe()
    }

    /// Tells whether an imported [`type`](paramref) participates in reference equality (`!IsValueType && !IsPointer && !IsByRef`).
    internal func IsImportedReferenceEqualityOperand(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil ||
            bare is PointerTypeSymbol ||
            bare is ByRefTypeSymbol ||
            bare is FunctionPointerTypeSymbol ||
            bare is MetadataFunctionPointerTypeSymbol {
            return false
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return !metaDef.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        if object.ReferenceEquals(bare, TypeSymbol.Object) || object.ReferenceEquals(bare, TypeSymbol.String) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            !clr.IsValueType &&
            !clr.IsPointer &&
            !clr.IsByRef
    }

    /// Tells whether [`type`](paramref) is an imported CLR class (reference class or imported array, not interface/value type).
    internal func IsImportedClassType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return !metaDef.IsInterface && !metaDef.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface && !constructed.Definition.Kinds.IsValueType
        }
        return bare is ImportedTypeSymbol &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            ClrTypeUtilities.SafeIsClass(clr)
    }

    /// Tells whether [`type`](paramref) is an imported non-interface, non-value, non-enum reference class
    /// suitable as the start of a base-class walk in switch-expression unification (#6480).
    internal func IsImportedNonEnumReferenceClass(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            return !metaDef.IsInterface && !metaDef.Kinds.IsValueType && !metaDef.Kinds.IsEnum
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface &&
                !constructed.Definition.Kinds.IsValueType &&
                !constructed.Definition.Kinds.IsEnum
        }
        if bare is MetadataArrayTypeSymbol {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            !clr.IsInterface &&
            !clr.IsValueType &&
            !clr.IsEnumSafe()
    }

    /// Tells whether [`type`](paramref) is one of the excluded root bases (`System.Object`, `System.ValueType`,
    /// `System.Enum`, `System.Delegate`, `System.MulticastDelegate`) from the authenticated core library.
    internal func IsExcludedImportedCommonBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if object.ReferenceEquals(bare, TypeSymbol.Object) {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return metaDef.Module.IsCoreLibrary &&
                (
                    metaDef.FullName == "System.Object" ||
                        metaDef.FullName == SystemValueTypeFullName ||
                        metaDef.FullName == SystemEnumFullName ||
                        metaDef.FullName == SystemDelegateFullName ||
                        metaDef.FullName == SystemMulticastDelegateFullName
                )
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            (
                ClrTypeUtilities.AreSame(clr, typeof(object)) ||
                    ClrTypeUtilities.AreSame(clr, typeof(ValueType)) ||
                    ClrTypeUtilities.AreSame(clr, typeof(Enum)) ||
                    ClrTypeUtilities.AreSame(clr, typeof(Delegate)) ||
                    ClrTypeUtilities.AreSame(clr, typeof(MulticastDelegate))
            )
    }

    /// Tells whether [`type`](paramref) is a boxing target base (`interface`, `System.Object`,
    /// `System.ValueType`, or `System.Enum`) for `NarrowingState.IsBoxedSupertype`.
    internal func IsBoxingBase(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if ConversionMetadataHelpers.IsInterfaceType(bare) ||
            ConversionMetadataHelpers.IsObjectType(bare) ||
            ConversionMetadataHelpers.IsValueTypeBaseType(bare) ||
            ConversionMetadataHelpers.IsEnumBaseType(bare) {
            return true
        }
        return false
    }

    /// Tells whether imported/built-in value type [`held`](paramref) boxes to reference supertype [`joined`](paramref).
    internal func TryCheckImportedBoxedSupertype(held TypeSymbol, joined TypeSymbol, out isSupertype bool) bool {
        if ConversionMetadataHelpers.IsHandleBackedType(held) || ConversionMetadataHelpers.IsHandleBackedType(joined) {
            if MetadataTypeSymbolQueries.IsImportedOrBuiltInType(held) &&
                MetadataTypeSymbolQueries.IsImportedOrBuiltInType(joined) {
                isSupertype = ConversionMetadataHelpers.IsMetadataAssignableTo(held, joined)
                return true
            }
            isSupertype = false
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(held, out var heldClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(joined, out var joinedClr) {
            isSupertype = ClrTypeUtilities.IsAssignableByName(joinedClr, heldClr)
            return true
        }
        isSupertype = false
        return false
    }

    /// Tells whether [`type`](paramref) denotes `System.Exception` from an authenticated core library.
    internal func IsSystemExceptionType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            return IsAuthenticatedBclDefinition(metaDef, SystemExceptionFullName)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            ClrTypeUtilities.AreSame(clr, typeof(Exception))
    }

    /// Tells whether [`type`](paramref) (unwrapping stated reference nullability and platform wrappers)
    /// denotes authenticated `System.Object`.
    internal func IsObjectTypeUnwrappingNullable(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let withoutNullable = if type.TryGetStatedNullableUnderlying(out var underlying) { underlying } else { type }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(withoutNullable)
        if bare == nil {
            return false
        }
        if object.ReferenceEquals(bare, TypeSymbol.Object) {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return metaDef.Module.Set.IsWellKnown(metaDef.Module, metaDef.Handle, SpecialType.Object) ||
                IsAuthenticatedBclDefinition(metaDef, "System.Object")
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            ClrTypeInspector.IsSameAs(clr, typeof(object))
    }

    /// Tells whether [`type`](paramref) is a generic type (open or constructed).
    internal func IsGenericType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol {
            return true
        }
        if bare is MetadataTypeSymbol metaDef {
            return !metaDef.GenericParameters.IsEmpty
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsGenericType
    }

    /// Tells whether [`type`](paramref) is or derives from authenticated `System.Runtime.InteropServices.SafeHandle`.
    internal func IsSafeHandleType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(bare, out var metaDef, out _, out _) {
            let visited = HashSet[MetadataTypeSymbol]()
            var current MetadataTypeSymbol? = metaDef
            for var depth = 0; current != nil && depth < MaxHierarchyDepth; depth++ {
                if !visited.Add(current) {
                    break
                }
                if IsAuthenticatedBclDefinition(
                    current,
                    SystemSafeHandleFullName,
                    SystemRuntimeHandlesAssemblyName,
                    SystemRuntimeInteropServicesAssemblyName
                ) {
                    return true
                }
                let baseSym = current.BaseType
                if baseSym == nil {
                    break
                }
                current = switch MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(baseSym) {
                    case b is MetadataTypeSymbol: b
                    case c is ConstructedMetadataTypeSymbol: c.Definition
                    default: nil
                }
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clrType) {
            for var current Type? = clrType; current != nil; current = ClrTypeUtilities.SafeGetBaseType(current) {
                if current.FullName == SystemSafeHandleFullName {
                    return true
                }
            }
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Native slices, ByteString, ManagedRef, CallerInfo, Constant evaluation
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) denotes `Gsharp.Values.ByteString` in `Gsharp.Runtime.Values`.
    internal func IsByteStringType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            return string.Equals(metaDef.FullName, ByteStringFullName, StringComparison.Ordinal) &&
                string.Equals(metaDef.Module.Identity.Name, NativeSliceTypes.AssemblyName, StringComparison.Ordinal) &&
                metaDef.Kinds.IsValueType &&
                metaDef.GenericParameters.IsEmpty &&
                !metaDef.IsByRefLike
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && ByteStringTypes.IsDefinition(clr)
    }

    /// Tells whether [`type`](paramref) is a compatible `Gsharp.Values.ManagedRef<T>` / `ReadOnlyManagedRef<T>`.
    internal func IsCompatibleManagedReference(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            return string.Equals(def.Module.Identity.Name, NativeSliceTypes.AssemblyName, StringComparison.Ordinal) &&
                (def.FullName == ManagedRefFullName || def.FullName == ReadOnlyManagedRefFullName) &&
                !def.Kinds.IsValueType
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            ManagedReferenceTypes.IsCompatible(clr)
    }

    /// Extracts the element type when [`type`](paramref) is authenticated `System.Memory<T>` or `System.ReadOnlyMemory<T>`.
    internal func TryGetCoreMemoryElementType(type TypeSymbol?, @NotNullWhen(true) out element TypeSymbol?) bool {
        element = nil
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol constructed &&
            constructed.TypeArguments.Length == 1 &&
            (
                IsAuthenticatedBclDefinition(constructed.Definition, SystemMemoryFullName, SystemMemoryAssemblyName) ||
                    IsAuthenticatedBclDefinition(
                        constructed.Definition,
                        SystemReadOnlyMemoryFullName,
                        SystemMemoryAssemblyName
                    )
            ) {
            element = constructed.TypeArguments[0]
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr.IsGenericType &&
            (clr.GetGenericTypeDefinition().FullName is SystemMemoryFullName or SystemReadOnlyMemoryFullName) {
            element = if type.TryGetAnnotatedTypeArgument(0, out var annotatedElem) {
                annotatedElem
            } else if type.ConstructedTypeArguments.Length == 1 {
                type.ConstructedTypeArguments[0]
            } else {
                TypeSymbol.FromClrTypeWithoutNullability(
                    clr.GetGenericArguments()[0],
                    NullabilityFreeReason.TypeStructure
                )
            }
            return true
        }
        return false
    }

    /// Tells whether [`targetType`](paramref) denotes authenticated `System.ReadOnlySpan<char>`.
    internal func IsReadOnlyCharSpan(targetType TypeSymbol) bool {
        let bare = targetType.StripToBareShape()
        if bare is ConstructedMetadataTypeSymbol constructed &&
            constructed.TypeArguments.Length == 1 &&
            IsAuthenticatedBclDefinition(constructed.Definition, SystemReadOnlySpanFullName, SystemMemoryAssemblyName) {
            let elem = ConversionMetadataHelpers.NormalizeBuiltInPrimitive(constructed.TypeArguments[0])
            return elem == TypeSymbol.Char
        }
        if bare is ImportedTypeSymbol{OpenDefinition: {FullName: SystemReadOnlySpanFullName}} imported &&
            imported.TypeArguments.Length == 1 &&
            imported.TypeArguments[0] == TypeSymbol.Char {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            clr.IsGenericType &&
            string.Equals(
                clr.GetGenericTypeDefinition().FullName,
                SystemReadOnlySpanFullName,
                StringComparison.Ordinal
            ) &&
            clr.GetGenericArguments() is [{FullName: "System.Char"}]
    }

    /// Maps a constant storage (cref:TypeSymbol) to its host runtime (cref:Type) for `ConstantExpressionEvaluator`.
    internal func TryGetHostRuntimeTypeForConstant(type TypeSymbol, @NotNullWhen(true) out runtimeType Type?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            runtimeType = nil
            return false
        }
        let normalized = ConversionMetadataHelpers.NormalizeBuiltInPrimitive(bare)
        runtimeType = switch normalized {
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Bool): typeof(bool)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Char): typeof(char)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Int8): typeof(int8)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.UInt8): typeof(uint8)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Int16): typeof(int16)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.UInt16): typeof(uint16)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Int32): typeof(int32)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.UInt32): typeof(uint32)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Int64): typeof(int64)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.UInt64): typeof(uint64)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.NInt): typeof(nint)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.NUInt): typeof(nuint)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Float32): typeof(float32)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Float64): typeof(float64)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Decimal): typeof(decimal)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.String): typeof(string)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Object): typeof(object)
            case _ when object.ReferenceEquals(normalized, TypeSymbol.Null): typeof(object)
            default: default(Type?)
        }
        if runtimeType != nil {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out runtimeType)
    }

    // -------------------------------------------------------------------------
    // Channels & concurrency
    // -------------------------------------------------------------------------

    /// Extracts `T` when [`type`](paramref) implements `Gsharp.Concurrency.ISelectable<T>`.
    internal func TryGetSelectableElement(type TypeSymbol?, @NotNullWhen(true) out element TypeSymbol?) bool {
        element = nil
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil &&
            StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                bare,
                out var def,
                out var args,
                out var imageSet
            ) {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, bare)
            let queue = Queue[(MetadataTypeSymbol, ImmutableArray[TypeSymbol])]()
            let visited = HashSet[MetadataTypeVisitKey]()
            queue.Enqueue((def, args))
            while queue.Count > 0 && visited.Count < 256 {
                let (curDef, curArgs) = queue.Dequeue()
                if !visited.Add(MetadataTypeVisitKey(curDef, TypeArgsKey(curArgs))) {
                    continue
                }
                if curDef.IsInterface &&
                    string.Equals(curDef.FullName, SelectableInterfaceFullName, StringComparison.Ordinal) &&
                    curArgs.Length == 1 {
                    element = curArgs[0]
                    return true
                }
                let typeMap = MetadataTypeMap.ForType(curDef, curArgs)
                for iface in curDef.Interfaces {
                    let substituted = MetadataTypeSubstitution.Substitute(imageSet, iface, typeMap, context)
                    if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        substituted,
                        out var iDef,
                        out var iArgs,
                        out _
                    ) {
                        queue.Enqueue((iDef, iArgs))
                    }
                }
                if curDef.BaseType is {} baseType {
                    let substitutedBase = MetadataTypeSubstitution.Substitute(imageSet, baseType, typeMap, context)
                    if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        substitutedBase,
                        out var bDef,
                        out var bArgs,
                        out _
                    ) {
                        queue.Enqueue((bDef, bArgs))
                    }
                }
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            for candidate in ClrTypeUtilities.SafeGetInterfaces(clr) {
                if candidate.IsGenericType &&
                    candidate.GetGenericTypeDefinition().FullName == SelectableInterfaceFullName {
                    element = TypeSymbol.FromClrTypeWithoutNullability(
                        candidate.GetGenericArguments()[0],
                        NullabilityFreeReason.TypeStructure
                    )
                    return true
                }
            }
        }
        return false
    }

    /// Classifies a `go` operand type into `ValueTask`, `ValueTask<T>`, `Task`, `Task<T>`, or none.
    internal func TryGetGoOperandTaskShape(
        type TypeSymbol?,
        out isValueTask bool,
        out isGeneric bool,
        out elementType TypeSymbol?
    ) bool {
        isValueTask = false
        isGeneric = false
        elementType = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            if IsAuthenticatedBclDefinition(metaDef, SystemValueTaskFullName, TasksExtensionsAssemblyName) {
                isValueTask = true
                return true
            }
            if IsAuthenticatedBclDefinition(metaDef, SystemTaskFullName) {
                return true
            }
            return false
        }
        if bare is ConstructedMetadataTypeSymbol constructed && constructed.TypeArguments.Length == 1 {
            if IsAuthenticatedBclDefinition(
                constructed.Definition,
                SystemValueTaskGenericFullName,
                TasksExtensionsAssemblyName
            ) {
                isValueTask = true
                isGeneric = true
                elementType = constructed.TypeArguments[0]
                return true
            }
            if IsAuthenticatedBclDefinition(constructed.Definition, SystemTaskGenericFullName) {
                isGeneric = true
                elementType = constructed.TypeArguments[0]
                return true
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            if clr.FullName == SystemValueTaskFullName {
                isValueTask = true
                return true
            }
            if clr.FullName == SystemTaskFullName {
                return true
            }
            if clr.IsGenericType {
                let defName = clr.GetGenericTypeDefinition().FullName
                if defName == SystemValueTaskGenericFullName || defName == SystemTaskGenericFullName {
                    isValueTask = defName == SystemValueTaskGenericFullName
                    isGeneric = true
                    elementType = if bare is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false} args} {
                        args[0]
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            clr.GetGenericArguments()[0],
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                    return true
                }
            }
        }
        return false
    }

    /// Classifies the generic task body shape (`"valuetask"`, `"task"`, or `"value"`) for `ChannelRuntimeBinder`.
    internal func GetTaskBodyShape(type TypeSymbol?) string {
        if TryGetGoOperandTaskShape(type, out var isValueTask, out var isGeneric, out _) && isGeneric {
            return if isValueTask { "valuetask" } else { "task" }
        }
        return "value"
    }

    /// Tells whether [`type`](paramref) is `System.Threading.CancellationToken` or `Gsharp.Concurrency.Context`.
    internal func IsCancellationOrContextType(type TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.IsCancellationToken(type) ||
        MetadataTypeSymbolQueries.HasFullName(type, ContextFullName)

    /// Tells whether a (cref:BoundClrConstructorCallExpression) constructs a closed generic of [`definitionFullName`](paramref).
    internal func IsBoundClrConstructorForGenericDefinition(
        construction BoundClrConstructorCallExpression,
        definitionFullName string
    ) bool {
        if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(construction.Type, out var symbolDefName) &&
            string.Equals(symbolDefName, definitionFullName, StringComparison.Ordinal) {
            return true
        }
        let declaring = construction.Constructor.DeclaringType
        return declaring != nil &&
            declaring.IsGenericType &&
            string.Equals(declaring.GetGenericTypeDefinition().FullName, definitionFullName, StringComparison.Ordinal)
    }

    // -------------------------------------------------------------------------
    // Variadic carriers, Diagnostics DocID, Attributes, Incremental, NativeProtocol
    // -------------------------------------------------------------------------

    /// Extracts the variadic element type from a handle-backed or legacy carrier type.
    internal func TryGetVariadicCarrierElementType(
        carrierType TypeSymbol,
        stripped TypeSymbol,
        out elementType TypeSymbol
    ) bool {
        if stripped is ConstructedMetadataTypeSymbol constructed && constructed.TypeArguments.Length == 1 {
            elementType = constructed.TypeArguments[0]
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(stripped, out var strippedClr) {
            if strippedClr.IsArray &&
                strippedClr.GetElementType() is {} annotatedElemClr &&
                stripped.TryGetAnnotatedTypeArgumentForClrType(annotatedElemClr, out var annotatedArrElem) {
                elementType = annotatedArrElem
                return true
            }
            if strippedClr.IsGenericType &&
                !strippedClr.IsGenericTypeDefinition &&
                stripped.TryGetAnnotatedTypeArgument(0, out var annotatedGenElem) {
                elementType = annotatedGenElem
                return true
            }
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(carrierType, out var carrierClr) {
            if carrierClr.IsArray && carrierClr.GetElementType() is {} elemClr {
                elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
                return true
            }
            if carrierClr.IsGenericType && !carrierClr.IsGenericTypeDefinition {
                elementType = TypeSymbol.FromClrTypeWithoutNullability(
                    carrierClr.GetGenericArguments()[0],
                    NullabilityFreeReason.TypeStructure
                )
                return true
            }
            // Issue #6625 (#6879 review): a non-generic params collection, such as an
            // `Add`-built carrier, has its element type only in metadata.
            if ClrOverloadResolution.GetParamsElementClrType(carrierClr) is {} paramsElementClr {
                elementType = TypeSymbol.FromClrTypeWithoutNullability(
                    paramsElementClr,
                    NullabilityFreeReason.TypeStructure
                )
                return true
            }
        }
        elementType = TypeSymbol.Error
        return false
    }

    /// Returns the open generic definition full name for a constructed generic (never an open definition).
    internal func GetConstructedOpenDefinitionFullName(type TypeSymbol) string? {
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.FullName
        }
        if type is ImportedTypeSymbol{OpenDefinition: {} openDefinition} {
            return openDefinition.FullName
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr.IsGenericType &&
            !clr.IsGenericTypeDefinition {
            try {
                return clr.GetGenericTypeDefinition().FullName
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return nil
            }
        }
        return nil
    }

    /// Computes the XML documentation ID (`T:...`) for an imported (handle-backed or legacy) type symbol.
    internal func GetImportedTypeDocId(type TypeSymbol) string? {
        if type is MetadataTypeSymbol metaDef {
            return FormatMetadataTypeDocId(metaDef)
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return FormatMetadataTypeDocId(constructed.Definition)
        }
        if type is ImportedTypeSymbol imported {
            let clr = imported.OpenDefinition ?? imported.Type
            if clr != nil {
                return DocumentationIdProvider.GetDocumentationId(clr)
            }
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) {
            return DocumentationIdProvider.GetDocumentationId(clrType)
        }
        return nil
    }

    private func FormatMetadataTypeDocId(definition MetadataTypeSymbol) string {
        let chain = List[MetadataTypeSymbol]()
        var current MetadataTypeSymbol? = definition
        for var depth = 0; current != nil && depth < MaxHierarchyDepth; depth++ {
            chain.Add(current)
            current = current.EnclosingType
        }
        let sb = StringBuilder("T:")
        let outer = chain[chain.Count - 1]
        if !string.IsNullOrEmpty(outer.Namespace) {
            sb.Append(outer.Namespace).Append('.')
        }
        for var i = chain.Count - 1; i >= 0; i-- {
            if i < chain.Count - 1 {
                sb.Append('.')
            }
            sb.Append(chain[i].Name)
        }
        return sb.ToString()
    }

    /// Resolves the CLR metadata parameter name for a named constructor argument on a handle-backed
    /// attribute type by selecting the best applicable constructor overload first.
    internal func TryGetMetadataAttributeConstructorParameterName(
        attributeType TypeSymbol,
        attribute BoundAttribute,
        argumentName string,
        @NotNullWhen(true) out metadataName string?
    ) bool {
        metadataName = nil
        if !DeclarationBinderHandleQueries.TryResolveMetadataAttributeConstructor(
            attributeType,
            attribute,
            out var selectedCtor
        ) {
            return false
        }
        let parameters = selectedCtor.Signature.Parameters
        // Match direct metadata name first, then G#-emitted parameter name.
        for parameter in parameters {
            if string.Equals(argumentName, parameter.Name, StringComparison.Ordinal) {
                metadataName = parameter.Name
                return true
            }
        }
        let parameterNames = parameters.Select((p MetadataParameter) -> p.Name).ToArray()
        for parameter in parameters {
            if string.Equals(
                argumentName,
                SyntaxFacts.GetEmittedIdentifier(parameter.Name, IdentifierNameContext.Parameter, parameterNames),
                StringComparison.Ordinal
            ) {
                metadataName = parameter.Name
                return true
            }
        }
        return false
    }

    /// Tells whether an imported CLR interface (or any of its base interfaces) declares a member named [`name`](paramref).
    internal func ImportedInterfaceDeclaresMember(iface TypeSymbol, name string) bool {
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(iface, out var def, out _, out _) {
            let queue = Queue[MetadataTypeSymbol]()
            let visited = HashSet[MetadataTypeSymbol]()
            queue.Enqueue(def)
            while queue.Count > 0 && visited.Count < 256 {
                let current = queue.Dequeue()
                if !visited.Add(current) {
                    continue
                }
                if StatementBinderHandleQueries.TryDeclaresMetadataMember(current, name, out var declares) && declares {
                    return true
                }
                for baseIface in current.Interfaces {
                    if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        baseIface,
                        out var baseDef,
                        out _,
                        out _
                    ) {
                        queue.Enqueue(baseDef)
                    }
                }
            }
            // Fail closed when the interface-graph traversal hits the visit cap so incremental planning
            // falls back to a full rebind rather than missing an interface member collision.
            return queue.Count > 0
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(iface, out var clrType) &&
            clrType.GetMember(name).Length > 0
    }

    /// Tells whether an imported [`type`](paramref) carries a native-protocol feature marker.
    internal func HasNativeProtocolFeatureMarker(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            return NativeProtocolMetadata.HasFeatureMarker(metaDef)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return NativeProtocolMetadata.HasFeatureMarker(constructed.Definition)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            NativeProtocolMetadata.HasFeatureMarker(clr)
    }

    /// Returns a display name for an imported or source container in nullability-invariance diagnostics.
    internal func GetContainerRawDisplayName(bareTarget TypeSymbol) string {
        if bareTarget is MetadataTypeSymbol metaDef {
            return metaDef.Name
        }
        if bareTarget is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Name
        }
        if bareTarget is ImportedTypeSymbol{OpenDefinition: {} openDef} {
            return openDef.Name
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bareTarget, out var clr) && clr.IsGenericType {
            return clr.GetGenericTypeDefinition().Name
        }
        return bareTarget.Name
    }

    /// Tells whether [`candidate`](paramref) derives from or matches the complete closed reflection
    /// type [`declaringType`](paramref) (for `BoundClrConversionCallExpression.TryFindMatchingClosedOwner`).
    internal func DerivesFromReflectionType(candidate TypeSymbol, declaringType Type) bool {
        if ConversionMetadataHelpers.IsHandleBackedType(candidate) {
            if !StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                candidate,
                out var curDef,
                out var curArgs,
                out var imageSet
            ) {
                return ConversionMetadataHelpers.SymbolMatchesReflectionType(candidate, declaringType)
            }
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, candidate)
            let visited = HashSet[MetadataTypeVisitKey]()
            var activeDef MetadataTypeSymbol? = curDef
            var activeArgs = curArgs
            for var depth = 0; activeDef != nil && depth < MaxHierarchyDepth; depth++ {
                if !visited.Add(MetadataTypeVisitKey(activeDef, TypeArgsKey(activeArgs))) {
                    break
                }
                let activeSymbol TypeSymbol = if activeArgs.IsDefaultOrEmpty {
                    activeDef
                } else if MetadataTypeSubstitution.TryConstruct(
                    imageSet,
                    activeDef,
                    activeArgs,
                    out var constructed,
                    context
                ) &&
                    constructed != nil {
                    constructed
                } else {
                    activeDef
                }
                if ConversionMetadataHelpers.SymbolMatchesReflectionType(activeSymbol, declaringType) {
                    return true
                }
                if activeDef.BaseType is not{} baseSym {
                    break
                }
                let substitutedBase = MetadataTypeSubstitution.Substitute(
                    imageSet,
                    baseSym,
                    MetadataTypeMap.ForType(activeDef, activeArgs),
                    context
                )
                if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    substitutedBase,
                    out var nextDef,
                    out var nextArgs,
                    out _
                ) {
                    activeDef = nextDef
                    activeArgs = nextArgs
                } else {
                    break
                }
            }
            return false
        }
        let candidateClr Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(candidate, out var directClr) {
            directClr
        } else if MemberLookup.GetProjectionReceiverImportedType(candidate) is {} proj &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(proj, out var projClr) {
            projClr
        } else {
            nil
        }
        var current = candidateClr
        while current != nil {
            if ClrTypeUtilities.AreSame(current, declaringType) {
                return true
            }
            current = ClrTypeUtilities.SafeGetBaseType(current)
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Enum variants, Closed hierarchies, CompilerFeatureRequired, ManagedRef fields
    // -------------------------------------------------------------------------

    /// Extracts `(Name, Value)` variants from an imported handle-backed or legacy CLR enum.
    internal func TryGetImportedEnumVariants(
        type TypeSymbol?,
        out variants ImmutableArray[(Name string, Value object)]
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil &&
            StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(bare, out var metaDef, out _, out _) {
            if !metaDef.Kinds.IsEnum {
                variants = ImmutableArray[(Name string, Value object)].Empty
                return false
            }
            let builder = ImmutableArray.CreateBuilder[(Name string, Value object)]()
            let reader = metaDef.Module.Reader
            for field in metaDef.Fields {
                if (field.Flags & FieldAttributes.FieldAccessMask) != FieldAttributes.Public ||
                    (field.Flags & FieldAttributes.Static) == 0 ||
                    (field.Flags & FieldAttributes.Literal) == 0 {
                    continue
                }
                let fieldDef = reader.GetFieldDefinition(field.Handle)
                let constantHandle = fieldDef.GetDefaultValue()
                if !constantHandle.IsNil &&
                    MetadataAttributes.TryReadConstant(reader, constantHandle, out var value) &&
                    value != nil {
                    builder.Add((field.Name, value))
                }
            }
            variants = builder.ToImmutable()
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clrType) && clrType.IsEnumSafe() {
            let builder = ImmutableArray.CreateBuilder[(Name string, Value object)]()
            for field in ClrTypeUtilities.SafeGetFields(clrType, BindingFlags.Public | BindingFlags.Static) {
                if !field.IsLiteral {
                    continue
                }
                let value object? = field.GetRawConstantValue()
                if value != nil {
                    builder.Add((field.Name, value))
                }
            }
            variants = builder.ToImmutable()
            return true
        }
        variants = ImmutableArray[(Name string, Value object)].Empty
        return false
    }

    /// Tells whether [`type`](paramref) is a handle-backed closed class (`[IsClosedType]`).
    internal func TryGetMetadataClosedBase(
        type TypeSymbol,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArgs ImmutableArray[TypeSymbol]
    ) bool {
        definition = nil
        typeArgs = ImmutableArray[TypeSymbol].Empty
        if type.IsStatedNullable || type is InterfaceSymbol || type is EnumSymbol {
            return false
        }
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(type, out var def, out var args, out _) &&
            ClosedTypeMetadata.IsClosedType(def) {
            definition = def
            typeArgs = args
            return true
        }
        return false
    }

    internal enum MetadataClosedUnifyStatus {
        Matched,
        Impossible,
        Unspeakable
    }

    /// Collects missing direct/transitive closed subtypes for a handle-backed `[IsClosedType]` hierarchy,
    /// unifying each derived type's declared base signature against [`currentArgs`](paramref) and honoring
    /// both internal (`InternalsVisibleTo`) and protected (family) nested-type visibility.
    internal func CollectMissingMetadataClosedSubtypes(
        currentDef MetadataTypeSymbol,
        currentArgs ImmutableArray[TypeSymbol],
        coveredTypes List[TypeSymbol],
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)?,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)?,
        visited HashSet[MetadataTypeSymbol],
        missing List[string],
        missingSeen HashSet[string]
    ) {
        let imageSet = currentDef.Module.Set
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, currentDef)
        let currentSymbol TypeSymbol = if currentArgs.IsDefaultOrEmpty {
            currentDef
        } else if MetadataTypeSubstitution.TryConstruct(
            imageSet,
            currentDef,
            currentArgs,
            out var constructed,
            context
        ) &&
            constructed != nil {
            constructed
        } else {
            currentDef
        }
        for covered in coveredTypes {
            if ConversionMetadataHelpers.IsMetadataAssignableTo(currentSymbol, covered) {
                return
            }
        }
        if !ClosedTypeMetadata.TryGetDirectDerivedTypes(currentDef, out var directDerived, out var isComplete) ||
            !isComplete ||
            directDerived.Length == 0 ||
            !visited.Add(currentDef) {
            let formatted = FormatMetadataClosedTypeName(currentDef, currentArgs)
            if missingSeen.Add(formatted) {
                missing.Add(formatted)
            }
            return
        }
        var possibleCount = 0
        for derivedDef in directDerived {
            let status = TryInstantiateMetadataDerivedForBase(derivedDef, currentArgs, out var derivedArgs)
            if status == MetadataClosedUnifyStatus.Impossible {
                continue
            }
            possibleCount++
            if status == MetadataClosedUnifyStatus.Unspeakable {
                let derivedName = FormatMetadataClosedDefinitionName(derivedDef)
                if missingSeen.Add(derivedName) {
                    missing.Add(derivedName)
                }
                continue
            }
            if !IsMetadataTypeAccessible(
                derivedDef,
                consumerAssemblyName,
                canAccessProtected,
                canAccessProtectedMetadata
            ) {
                let formatted = FormatMetadataClosedTypeName(derivedDef, derivedArgs)
                if missingSeen.Add(formatted) {
                    missing.Add(formatted)
                }
                continue
            }
            CollectMissingMetadataClosedSubtypes(
                derivedDef,
                derivedArgs,
                coveredTypes,
                consumerAssemblyName,
                canAccessProtected,
                canAccessProtectedMetadata,
                visited,
                missing,
                missingSeen
            )
        }
        visited.Remove(currentDef)
        if possibleCount == 0 {
            let formatted = FormatMetadataClosedTypeName(currentDef, currentArgs)
            if missingSeen.Add(formatted) {
                missing.Add(formatted)
            }
        }
    }

    /// Unifies [`derivedDef`](paramref)'s declared base-type construction against [`baseArgs`](paramref),
    /// returning `Matched` with instantiated derived arguments, `Impossible` when incompatible, or
    /// `Unspeakable` when a derived type parameter is unconstrained or meets an uncertain type.
    internal func TryInstantiateMetadataDerivedForBase(
        derivedDef MetadataTypeSymbol,
        baseArgs ImmutableArray[TypeSymbol],
        out derivedArgs ImmutableArray[TypeSymbol]
    ) MetadataClosedUnifyStatus {
        derivedArgs = ImmutableArray[TypeSymbol].Empty
        let derivedParams = derivedDef.TypeParameters
        let derivedArity = derivedParams.Length
        if baseArgs.IsDefaultOrEmpty {
            if derivedArity == 0 {
                return MetadataClosedUnifyStatus.Matched
            }
            return MetadataClosedUnifyStatus.Unspeakable
        }
        let baseSpec = derivedDef.BaseType
        if baseSpec == nil {
            return MetadataClosedUnifyStatus.Unspeakable
        }
        let bareBase = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(baseSpec)
        if bareBase is not ConstructedMetadataTypeSymbol baseCon || baseCon.TypeArguments.Length != baseArgs.Length {
            return MetadataClosedUnifyStatus.Impossible
        }
        let bindings = [derivedArity]TypeSymbol?
        var combined = MetadataClosedUnifyStatus.Matched
        for var i = 0; i < baseCon.TypeArguments.Length; i++ {
            let outcome = UnifyMetadataClosedArg(
                baseCon.TypeArguments[i],
                baseArgs[i],
                derivedParams,
                bindings,
                depth: 0
            )
            if outcome == MetadataClosedUnifyStatus.Impossible {
                return MetadataClosedUnifyStatus.Impossible
            }
            if outcome == MetadataClosedUnifyStatus.Unspeakable {
                combined = MetadataClosedUnifyStatus.Unspeakable
            }
        }
        if combined != MetadataClosedUnifyStatus.Matched {
            return combined
        }
        let resultArgs = ImmutableArray.CreateBuilder[TypeSymbol](derivedArity)
        for var i = 0; i < derivedArity; i++ {
            if bindings[i] is not{} bound {
                return MetadataClosedUnifyStatus.Unspeakable
            }
            resultArgs.Add(bound)
        }
        derivedArgs = resultArgs.MoveToImmutable()
        return MetadataClosedUnifyStatus.Matched
    }

    private func UnifyMetadataClosedArg(
        pattern TypeSymbol,
        actual TypeSymbol,
        derivedParams ImmutableArray[TypeParameterSymbol],
        bindings []TypeSymbol?,
        depth int32
    ) MetadataClosedUnifyStatus {
        if depth > 32 {
            return MetadataClosedUnifyStatus.Unspeakable
        }
        let pat = DeclarationBinderHandleQueries.UnwrapModifiersAndPlatformKeepingStatedNullable(pattern) ?? pattern
        let act = DeclarationBinderHandleQueries.UnwrapModifiersAndPlatformKeepingStatedNullable(actual) ?? actual
        if pat is TypeParameterSymbol patTp {
            let ordinal = FindDerivedTypeParameterOrdinal(derivedParams, patTp)
            if ordinal >= 0 {
                if bindings[ordinal] is not{} existing {
                    bindings[ordinal] = act
                    return MetadataClosedUnifyStatus.Matched
                }
                if ConversionMetadataHelpers.AreSameTypeIdentity(existing, act) {
                    return MetadataClosedUnifyStatus.Matched
                }
                if ContainsUncertainClosedType(existing) || ContainsUncertainClosedType(act) {
                    return MetadataClosedUnifyStatus.Unspeakable
                }
                return MetadataClosedUnifyStatus.Impossible
            }
        }
        if act is TypeParameterSymbol {
            return MetadataClosedUnifyStatus.Unspeakable
        }
        let patIsValueNullable = ConversionMetadataHelpers.TryGetValueNullableUnderlying(pat, out var patNullElem)
        let actIsValueNullable = ConversionMetadataHelpers.TryGetValueNullableUnderlying(act, out var actNullElem)
        if patIsValueNullable || actIsValueNullable {
            if !patIsValueNullable || !actIsValueNullable || patNullElem == nil || actNullElem == nil {
                return MetadataClosedUnifyStatus.Impossible
            }
            return UnifyMetadataClosedArg(patNullElem, actNullElem, derivedParams, bindings, depth + 1)
        }
        if pat.TryGetStatedNullableUnderlying(out var patRefNull) {
            return UnifyMetadataClosedArg(patRefNull, act, derivedParams, bindings, depth + 1)
        }
        if act.TryGetStatedNullableUnderlying(out var actRefNull) {
            return UnifyMetadataClosedArg(pat, actRefNull, derivedParams, bindings, depth + 1)
        }
        if ConversionMetadataHelpers.TryGetArrayShape(pat, out var patRank, out var patIsSz, out var patElem) &&
            patElem != nil {
            if !ConversionMetadataHelpers.TryGetArrayShape(act, out var actRank, out var actIsSz, out var actElem) ||
                actElem == nil ||
                patRank != actRank ||
                patIsSz != actIsSz {
                return MetadataClosedUnifyStatus.Impossible
            }
            return UnifyMetadataClosedArg(patElem, actElem, derivedParams, bindings, depth + 1)
        }
        if DeclarationBinderHandleQueries.TryGetTupleShape(pat, out var patTupleElems) &&
            DeclarationBinderHandleQueries.TryGetTupleShape(act, out var actTupleElems) {
            if patTupleElems.Length != actTupleElems.Length {
                return MetadataClosedUnifyStatus.Impossible
            }
            var tupleCombined = MetadataClosedUnifyStatus.Matched
            for var i = 0; i < patTupleElems.Length; i++ {
                let outcome = UnifyMetadataClosedArg(
                    patTupleElems[i],
                    actTupleElems[i],
                    derivedParams,
                    bindings,
                    depth + 1
                )
                if outcome == MetadataClosedUnifyStatus.Impossible {
                    return MetadataClosedUnifyStatus.Impossible
                }
                if outcome == MetadataClosedUnifyStatus.Unspeakable {
                    tupleCombined = MetadataClosedUnifyStatus.Unspeakable
                }
            }
            return tupleCombined
        }
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(pat, out var patDef, out var patArgs, out _) {
            if !patArgs.IsDefaultOrEmpty {
                if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    act,
                    out var actDef,
                    out var actArgs,
                    out _
                ) {
                    if !MetadataTypeSymbolQueries.AreSameDefinition(patDef, actDef) ||
                        patArgs.Length != actArgs.Length {
                        return MetadataClosedUnifyStatus.Impossible
                    }
                    var combined = MetadataClosedUnifyStatus.Matched
                    for var i = 0; i < patArgs.Length; i++ {
                        let outcome = UnifyMetadataClosedArg(patArgs[i], actArgs[i], derivedParams, bindings, depth + 1)
                        if outcome == MetadataClosedUnifyStatus.Impossible {
                            return MetadataClosedUnifyStatus.Impossible
                        }
                        if outcome == MetadataClosedUnifyStatus.Unspeakable {
                            combined = MetadataClosedUnifyStatus.Unspeakable
                        }
                    }
                    return combined
                }
                if act is ImportedTypeSymbol actImported &&
                    actImported.OpenDefinition is {} actOpen &&
                    actImported.TypeArguments.Length == patArgs.Length &&
                    ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(patDef, actOpen) {
                    var combined = MetadataClosedUnifyStatus.Matched
                    for var i = 0; i < patArgs.Length; i++ {
                        let outcome = UnifyMetadataClosedArg(
                            patArgs[i],
                            actImported.TypeArguments[i],
                            derivedParams,
                            bindings,
                            depth + 1
                        )
                        if outcome == MetadataClosedUnifyStatus.Impossible {
                            return MetadataClosedUnifyStatus.Impossible
                        }
                        if outcome == MetadataClosedUnifyStatus.Unspeakable {
                            combined = MetadataClosedUnifyStatus.Unspeakable
                        }
                    }
                    return combined
                }
                return MetadataClosedUnifyStatus.Impossible
            }
        }
        return if ConversionMetadataHelpers.AreSameTypeIdentity(pat, act) {
            MetadataClosedUnifyStatus.Matched
        } else {
            MetadataClosedUnifyStatus.Impossible
        }
    }

    private func FindDerivedTypeParameterOrdinal(
        derivedParams ImmutableArray[TypeParameterSymbol],
        candidate TypeParameterSymbol
    ) int32 {
        for var i = 0; i < derivedParams.Length; i++ {
            if object.ReferenceEquals(derivedParams[i], candidate) {
                return i
            }
        }
        return -1
    }

    private const MaxTypeWalkDepth int32 = 32
    private const MemoAllocateThreshold int32 = 16
    private const WalkMatchFound int32 = -1
    private const WalkVisiting int32 = -2
    private const WalkDepthExceeded int32 = -3
    private const WalkDepthExceededBias int32 = 100

    private func ContainsUncertainClosedType(type TypeSymbol) bool {
        var visits = 0
        var memo Dictionary[TypeSymbol, int32]? = nil
        return MeasureUncertainClosedTypeHeight(type, depth: 0, ref visits, ref memo) < 0
    }

    private func MeasureUncertainClosedTypeHeight(
        type TypeSymbol,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, int32]?
    ) int32 {
        if depth > MaxTypeWalkDepth {
            return WalkDepthExceeded
        }
        let bare = DeclarationBinderHandleQueries.UnwrapModifiersAndPlatformKeepingStatedNullable(type) ?? type
        if memo != nil && memo.TryGetValue(bare, out var cached) {
            if cached == WalkVisiting || cached == WalkMatchFound {
                return WalkMatchFound
            }
            if cached <= -WalkDepthExceededBias {
                let minExceedDepth = -(cached + WalkDepthExceededBias)
                if depth >= minExceedDepth {
                    return WalkDepthExceeded
                }
            } else {
                return if depth + cached > MaxTypeWalkDepth { WalkDepthExceeded } else { cached }
            }
        }
        if bare is TypeParameterSymbol {
            if memo != nil {
                memo[bare] = WalkMatchFound
            }
            return WalkMatchFound
        }
        visits++
        if memo == nil && visits >= MemoAllocateThreshold {
            memo = Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
        }
        if memo != nil {
            memo[bare] = WalkVisiting
        }
        var maxChildHeight = -1
        let children = if bare is ConstructedMetadataTypeSymbol constructed {
            constructed.TypeArguments
        } else {
            bare.GetElementPositions()
        }
        for elem in children {
            let childHeight = MeasureUncertainClosedTypeHeight(elem, depth + 1, ref visits, ref memo)
            if childHeight == WalkMatchFound {
                if memo != nil {
                    memo[bare] = WalkMatchFound
                }
                return WalkMatchFound
            }
            if childHeight == WalkDepthExceeded {
                if memo != nil {
                    memo[bare] = -(WalkDepthExceededBias + depth)
                }
                return WalkDepthExceeded
            }
            if childHeight > maxChildHeight {
                maxChildHeight = childHeight
            }
        }
        let height = maxChildHeight + 1
        if memo != nil {
            memo[bare] = height
        }
        return height
    }

    private func IsMetadataTypeAccessible(
        definition MetadataTypeSymbol,
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)?,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)?
    ) bool {
        var current MetadataTypeSymbol? = definition
        for var depth = 0; current != nil && depth < MaxHierarchyDepth; depth++ {
            let visibility = current.Attributes & TypeAttributes.VisibilityMask
            if current.EnclosingType is {} enclosing {
                if visibility == TypeAttributes.NestedPublic {
                    current = enclosing
                    continue
                }
                if visibility == TypeAttributes.NestedAssembly {
                    if !string.IsNullOrEmpty(consumerAssemblyName) &&
                        current.Module.GrantsInternalAccessTo(consumerAssemblyName) {
                        current = enclosing
                        continue
                    }
                    return false
                }
                if visibility == TypeAttributes.NestedFamily {
                    if !HasProtectedAccessToMetadataType(enclosing, canAccessProtected, canAccessProtectedMetadata) {
                        return false
                    }
                    current = enclosing
                    continue
                }
                if visibility == TypeAttributes.NestedFamORAssem {
                    let hasInternal = !string.IsNullOrEmpty(consumerAssemblyName) &&
                        current.Module.GrantsInternalAccessTo(consumerAssemblyName)
                    let hasFamily = HasProtectedAccessToMetadataType(
                        enclosing,
                        canAccessProtected,
                        canAccessProtectedMetadata
                    )
                    if !hasInternal && !hasFamily {
                        return false
                    }
                    current = enclosing
                    continue
                }
                if visibility == TypeAttributes.NestedFamANDAssem {
                    let hasInternal = !string.IsNullOrEmpty(consumerAssemblyName) &&
                        current.Module.GrantsInternalAccessTo(consumerAssemblyName)
                    let hasFamily = HasProtectedAccessToMetadataType(
                        enclosing,
                        canAccessProtected,
                        canAccessProtectedMetadata
                    )
                    if !hasInternal || !hasFamily {
                        return false
                    }
                    current = enclosing
                    continue
                }
                return false
            }
            if visibility == TypeAttributes.Public {
                return true
            }
            return !string.IsNullOrEmpty(consumerAssemblyName) &&
                current.Module.GrantsInternalAccessTo(consumerAssemblyName)
        }
        return false
    }

    private func HasProtectedAccessToMetadataType(
        declaringDef MetadataTypeSymbol,
        canAccessProtected((Type) -> bool)?,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)?
    ) bool {
        if canAccessProtectedMetadata != nil {
            return canAccessProtectedMetadata(declaringDef)
        }
        if canAccessProtected != nil &&
            MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                declaringDef,
                references: nil,
                out var declaringClr
            ) {
            return canAccessProtected(declaringClr)
        }
        return false
    }

    /// Tells whether [`type`](paramref) contains a source-defined type, type parameter, fixed-length array,
    /// or structural function argument that would be erased to `System.Object` if closed as a reflection `Type`.
    internal func HasSubstitutableOrFixedArrayArgument(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        var visits = 0
        var memo Dictionary[TypeSymbol, int32]? = nil
        return MeasureSubstitutableOrFixedArrayHeight(type, depth: 0, ref visits, ref memo) < 0
    }

    private func MeasureSubstitutableOrFixedArrayHeight(
        type TypeSymbol?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, int32]?
    ) int32 {
        if type == nil {
            return 0
        }
        if depth > MaxTypeWalkDepth {
            return WalkDepthExceeded
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return 0
        }
        if memo != nil && memo.TryGetValue(bare, out var cached) {
            if cached == WalkVisiting || cached == WalkMatchFound {
                return WalkMatchFound
            }
            if cached <= -WalkDepthExceededBias {
                let minExceedDepth = -(cached + WalkDepthExceededBias)
                if depth >= minExceedDepth {
                    return WalkDepthExceeded
                }
            } else {
                return if depth + cached > MaxTypeWalkDepth { WalkDepthExceeded } else { cached }
            }
        }
        if bare is ArrayTypeSymbol ||
            bare is TypeParameterSymbol ||
            bare is FunctionTypeSymbol ||
            (bare is StructSymbol structSym && !MetadataTypeSymbolQueries.IsImportedAggregate(structSym)) ||
            bare is InterfaceSymbol ||
            bare is EnumSymbol ||
            bare is DelegateTypeSymbol ||
            (
                bare is ImportedTypeSymbol imported &&
                    (imported.HasSubstitutableTypeArgument || TypeSymbol.ContainsFixedLengthArray(imported))
            ) {
            if memo != nil {
                memo[bare] = WalkMatchFound
            }
            return WalkMatchFound
        }
        visits++
        if memo == nil && visits >= MemoAllocateThreshold {
            memo = Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
        }
        if memo != nil {
            memo[bare] = WalkVisiting
        }
        var maxChildHeight = -1
        let children = if bare is ConstructedMetadataTypeSymbol constructed {
            constructed.TypeArguments
        } else {
            bare.GetElementPositions()
        }
        for child in children {
            let childHeight = MeasureSubstitutableOrFixedArrayHeight(child, depth + 1, ref visits, ref memo)
            if childHeight == WalkMatchFound {
                if memo != nil {
                    memo[bare] = WalkMatchFound
                }
                return WalkMatchFound
            }
            if childHeight == WalkDepthExceeded {
                if memo != nil {
                    memo[bare] = -(WalkDepthExceededBias + depth)
                }
                return WalkDepthExceeded
            }
            if childHeight > maxChildHeight {
                maxChildHeight = childHeight
            }
        }
        let height = maxChildHeight + 1
        if memo != nil {
            memo[bare] = height
        }
        return height
    }

    /// Tells whether reference type [`importedBase`](paramref) (imported handle-backed, legacy, or
    /// source-defined) is nominally assignable to the complete constructed reflection type
    /// [`targetReflectionType`](paramref), including exact generic arguments and covariant/contravariant
    /// interface positions.
    internal func IsImportedBaseAssignableToReflectionType(
        importedBase TypeSymbol,
        targetReflectionType Type,
        depth int32 = 0
    ) bool {
        if depth > 16 || targetReflectionType.IsValueType {
            return false
        }
        let bareSource = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(importedBase)
        if bareSource == nil {
            return false
        }
        // Source-defined reference types (e.g. `Local` inside `List[Local]` -> `IEnumerable[object]`).
        if bareSource is StructSymbol sourceStruct {
            if !sourceStruct.IsClass {
                return false
            }
            if ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) {
                return true
            }
            for current in sourceStruct.GetHierarchy() {
                if current.ImportedBaseType is {} ancBase &&
                    IsImportedBaseAssignableToReflectionType(ancBase, targetReflectionType, depth + 1) {
                    return true
                }
                if targetReflectionType.IsInterface {
                    if !current.ImplementedClrInterfaces.IsDefaultOrEmpty {
                        for clrIface in current.ImplementedClrInterfaces {
                            if IsImportedBaseAssignableToReflectionType(clrIface, targetReflectionType, depth + 1) {
                                return true
                            }
                        }
                    }
                    if !current.Interfaces.IsDefaultOrEmpty {
                        for srcIface in current.Interfaces {
                            if IsImportedBaseAssignableToReflectionType(srcIface, targetReflectionType, depth + 1) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }
        if bareSource is InterfaceSymbol sourceInterface {
            if ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) {
                return true
            }
            if targetReflectionType.IsInterface {
                for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                    if !iface.BaseClrInterfaces.IsDefaultOrEmpty {
                        for baseClrIface in iface.BaseClrInterfaces {
                            if IsImportedBaseAssignableToReflectionType(baseClrIface, targetReflectionType, depth + 1) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }
        if bareSource is DelegateTypeSymbol || bareSource is FunctionTypeSymbol {
            return ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) ||
                ClrTypeUtilities.AreSame(targetReflectionType, typeof(Delegate)) ||
                ClrTypeUtilities.AreSame(targetReflectionType, typeof(MulticastDelegate)) ||
                targetReflectionType.FullName is "System.ICloneable" or
                "System.Runtime.Serialization.ISerializable"
        }
        if bareSource is TypeParameterSymbol tp {
            if !ConversionMetadataHelpers.IsReferenceTypeForVariance(tp) {
                return false
            }
            if ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) {
                return true
            }
            if tp.ClassConstraint is {} cc &&
                IsImportedBaseAssignableToReflectionType(cc, targetReflectionType, depth + 1) {
                return true
            }
            if tp.ClrInterfaceConstraint is {} ic &&
                IsImportedBaseAssignableToReflectionType(ic, targetReflectionType, depth + 1) {
                return true
            }
            return false
        }
        if ConversionMetadataHelpers.TryGetArrayShape(bareSource, out var arrRank, out var arrIsSz, out var arrElem) &&
            arrElem != nil {
            if ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) ||
                ClrTypeUtilities.AreSame(targetReflectionType, typeof(Array)) {
                return true
            }
            if targetReflectionType.IsArray {
                return targetReflectionType.GetArrayRank() == arrRank &&
                    targetReflectionType.IsSZArray == arrIsSz &&
                    targetReflectionType.GetElementType() is {} tgtElemClr &&
                    (
                        ConversionMetadataHelpers.SymbolMatchesReflectionType(arrElem, tgtElemClr) ||
                            (
                                !tgtElemClr.IsValueType &&
                                    !MetadataTypeSymbolQueries.IsValueType(arrElem) &&
                                    IsImportedBaseAssignableToReflectionType(arrElem, tgtElemClr, depth + 1)
                            )
                    )
            }
            if targetReflectionType.IsInterface {
                if targetReflectionType.FullName is "System.ICloneable" or
                    "System.Collections.IList" or
                    "System.Collections.ICollection" or
                    "System.Collections.IEnumerable" or
                    "System.Collections.IStructuralComparable" or
                    "System.Collections.IStructuralEquatable" {
                    return true
                }
                if arrIsSz &&
                    arrRank == 1 &&
                    targetReflectionType.IsGenericType &&
                    !targetReflectionType.IsGenericTypeDefinition &&
                    SafeGetGenericDefinition(targetReflectionType) is {} arrIfaceOpen &&
                    Conversion.IsArrayElementInterface(arrIfaceOpen) &&
                    targetReflectionType.GetGenericArguments() is [var tgtArrElem] {
                    return ConversionMetadataHelpers.SymbolMatchesReflectionType(arrElem, tgtArrElem) ||
                        (
                            !tgtArrElem.IsValueType &&
                                !MetadataTypeSymbolQueries.IsValueType(arrElem) &&
                                IsImportedBaseAssignableToReflectionType(arrElem, tgtArrElem, depth + 1)
                        )
                }
            }
            return false
        }
        if !ConversionMetadataHelpers.IsHandleBackedType(bareSource) {
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(bareSource, out var importedClr) &&
                !importedClr.IsValueType &&
                ClrTypeUtilities.IsAssignableByName(targetReflectionType, importedClr)
        }
        if !StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            bareSource,
            out var startDef,
            out var startArgs,
            out var imageSet
        ) ||
            startDef.Kinds.IsValueType {
            return false
        }
        if ClrTypeUtilities.AreSame(targetReflectionType, typeof(object)) {
            return true
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, bareSource)
        let targetIsInterface = targetReflectionType.IsInterface
        let targetOpenDef Type? = if targetReflectionType.IsGenericType {
            SafeGetGenericDefinition(targetReflectionType)
        } else {
            nil
        }
        let targetClrArgs = if targetReflectionType.IsGenericType && !targetReflectionType.IsGenericTypeDefinition {
            targetReflectionType.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        let queue = Queue[(MetadataTypeSymbol, ImmutableArray[TypeSymbol])]()
        let visited = HashSet[MetadataTypeVisitKey]()
        queue.Enqueue((startDef, startArgs))
        while queue.Count > 0 && visited.Count < 256 {
            let (curDef, curArgs) = queue.Dequeue()
            if !visited.Add(MetadataTypeVisitKey(curDef, TypeArgsKey(curArgs))) {
                continue
            }
            let curSymbol TypeSymbol = if curArgs.IsDefaultOrEmpty {
                curDef
            } else if MetadataTypeSubstitution.TryConstruct(imageSet, curDef, curArgs, out var conSym, context) &&
                conSym != nil {
                conSym
            } else {
                curDef
            }
            if ConversionMetadataHelpers.SymbolMatchesReflectionType(curSymbol, targetReflectionType) {
                return true
            }
            if targetIsInterface &&
                curDef.IsInterface &&
                targetOpenDef != nil &&
                curArgs.Length == targetClrArgs.Length &&
                curArgs.Length > 0 &&
                ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(curDef, targetOpenDef) &&
                AreMetadataInterfaceArgsCompatibleWithReflection(curDef, curArgs, targetClrArgs, depth) {
                return true
            }
            let typeMap = MetadataTypeMap.ForType(curDef, curArgs)
            if curDef.BaseType is {} baseType {
                let substitutedBase = MetadataTypeSubstitution.Substitute(imageSet, baseType, typeMap, context)
                if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    substitutedBase,
                    out var bDef,
                    out var bArgs,
                    out _
                ) {
                    queue.Enqueue((bDef, bArgs))
                }
            }
            if targetIsInterface {
                for iface in curDef.Interfaces {
                    let substitutedIface = MetadataTypeSubstitution.Substitute(imageSet, iface, typeMap, context)
                    if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        substitutedIface,
                        out var iDef,
                        out var iArgs,
                        out _
                    ) {
                        queue.Enqueue((iDef, iArgs))
                    }
                }
            }
        }
        return false
    }

    private func AreMetadataInterfaceArgsCompatibleWithReflection(
        ifaceDef MetadataTypeSymbol,
        sourceArgs ImmutableArray[TypeSymbol],
        targetClrArgs []Type,
        depth int32
    ) bool {
        for var i = 0; i < sourceArgs.Length; i++ {
            let srcArg = sourceArgs[i]
            let tgtArg = targetClrArgs[i]
            if ConversionMetadataHelpers.SymbolMatchesReflectionType(srcArg, tgtArg) {
                continue
            }
            if tgtArg.IsValueType || MetadataTypeSymbolQueries.IsValueType(srcArg) {
                return false
            }
            let variance = ConversionMetadataHelpers.GetMetadataTypeParameterVariance(ifaceDef, i)
            if variance == TypeParameterVariance.Out &&
                IsImportedBaseAssignableToReflectionType(srcArg, tgtArg, depth + 1) {
                continue
            }
            if variance == TypeParameterVariance.In &&
                IsReflectionTypeAssignableToTypeSymbol(tgtArg, srcArg, depth + 1) {
                continue
            }
            return false
        }
        return true
    }

    /// Reversed reference assignability check (`sourceClr` assignable to `targetSymbol`) for
    /// contravariant (`in`) generic interface parameters, matching `ClrTypeUtilities.GenericArgumentsAreAssignable`.
    private func IsReflectionTypeAssignableToTypeSymbol(sourceClr Type, targetSymbol TypeSymbol, depth int32) bool {
        if depth > 16 || sourceClr.IsValueType {
            return false
        }
        let bareTarget = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(targetSymbol)
        if bareTarget == nil || MetadataTypeSymbolQueries.IsValueType(bareTarget) {
            return false
        }
        if ConversionMetadataHelpers.SymbolMatchesReflectionType(bareTarget, sourceClr) {
            return true
        }
        if ConversionMetadataHelpers.IsObjectType(bareTarget) {
            return true
        }
        if sourceClr.IsArray {
            if ConversionMetadataHelpers.IsArrayBaseType(bareTarget) {
                return true
            }
            if ConversionMetadataHelpers.TryGetArrayShape(
                bareTarget,
                out var tgtRank,
                out var tgtIsSz,
                out var tgtElem
            ) &&
                tgtElem != nil {
                return sourceClr.GetArrayRank() == tgtRank &&
                    sourceClr.IsSZArray == tgtIsSz &&
                    sourceClr.GetElementType() is {} srcElemClr &&
                    (
                        ConversionMetadataHelpers.SymbolMatchesReflectionType(tgtElem, srcElemClr) ||
                            (
                                !srcElemClr.IsValueType &&
                                    !MetadataTypeSymbolQueries.IsValueType(tgtElem) &&
                                    IsReflectionTypeAssignableToTypeSymbol(srcElemClr, tgtElem, depth + 1)
                            )
                    )
            }
            if ConversionMetadataHelpers.IsElementIndependentArrayInterface(bareTarget) {
                return true
            }
            if sourceClr.IsSZArray &&
                sourceClr.GetArrayRank() == 1 &&
                sourceClr.GetElementType() is {} srcSzElem &&
                StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    bareTarget,
                    out var tgtArrIfaceDef,
                    out var tgtArrIfaceArgs,
                    out _
                ) &&
                ConversionMetadataHelpers.IsSzArrayGenericInterfaceDefinition(tgtArrIfaceDef) &&
                tgtArrIfaceArgs.Length == 1 {
                let tgtArrElem = tgtArrIfaceArgs[0]
                return ConversionMetadataHelpers.SymbolMatchesReflectionType(tgtArrElem, srcSzElem) ||
                    (
                        !srcSzElem.IsValueType &&
                            !MetadataTypeSymbolQueries.IsValueType(tgtArrElem) &&
                            IsReflectionTypeAssignableToTypeSymbol(srcSzElem, tgtArrElem, depth + 1)
                    )
            }
        }
        if !ConversionMetadataHelpers.IsHandleBackedType(bareTarget) {
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(bareTarget, out var targetClr) &&
                !targetClr.IsValueType &&
                ClrTypeUtilities.IsAssignableByName(targetClr, sourceClr)
        }
        let targetIsInterface = ConversionMetadataHelpers.IsInterfaceType(bareTarget)
        for var cur Type? = ClrTypeUtilities.SafeGetBaseType(sourceClr);
            cur != nil;
            cur = ClrTypeUtilities.SafeGetBaseType(cur) {
            if ConversionMetadataHelpers.SymbolMatchesReflectionType(bareTarget, cur) {
                return true
            }
        }
        if targetIsInterface {
            let hasMetaTarget = StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                bareTarget,
                out var tgtDef,
                out var tgtArgs,
                out _
            )
            if sourceClr.IsInterface &&
                MatchesReflectionInterfaceToMetadataTarget(
                    sourceClr,
                    bareTarget,
                    hasMetaTarget,
                    tgtDef,
                    tgtArgs,
                    depth
                ) {
                return true
            }
            for iface in ClrTypeUtilities.SafeGetInterfaces(sourceClr) {
                if MatchesReflectionInterfaceToMetadataTarget(
                    iface,
                    bareTarget,
                    hasMetaTarget,
                    tgtDef,
                    tgtArgs,
                    depth
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func MatchesReflectionInterfaceToMetadataTarget(
        iface Type,
        bareTarget TypeSymbol,
        hasMetaTarget bool,
        tgtDef MetadataTypeSymbol?,
        tgtArgs ImmutableArray[TypeSymbol],
        depth int32
    ) bool {
        if ConversionMetadataHelpers.SymbolMatchesReflectionType(bareTarget, iface) {
            return true
        }
        return hasMetaTarget &&
            tgtDef != nil &&
            tgtDef.IsInterface &&
            iface.IsGenericType &&
            !iface.IsGenericTypeDefinition &&
            SafeGetGenericDefinition(iface) is {} ifaceOpen &&
            iface.GetGenericArguments() is var ifaceArgs &&
            ifaceArgs.Length == tgtArgs.Length &&
            ifaceArgs.Length > 0 &&
            ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(tgtDef, ifaceOpen) &&
            AreReflectionInterfaceArgsCompatibleWithMetadata(tgtDef, ifaceArgs, tgtArgs, depth)
    }

    private func AreReflectionInterfaceArgsCompatibleWithMetadata(
        ifaceDef MetadataTypeSymbol,
        sourceClrArgs []Type,
        targetArgs ImmutableArray[TypeSymbol],
        depth int32
    ) bool {
        for var i = 0; i < targetArgs.Length; i++ {
            let srcClr = sourceClrArgs[i]
            let tgtSym = targetArgs[i]
            if ConversionMetadataHelpers.SymbolMatchesReflectionType(tgtSym, srcClr) {
                continue
            }
            if srcClr.IsValueType || MetadataTypeSymbolQueries.IsValueType(tgtSym) {
                return false
            }
            let variance = ConversionMetadataHelpers.GetMetadataTypeParameterVariance(ifaceDef, i)
            if variance == TypeParameterVariance.Out &&
                IsReflectionTypeAssignableToTypeSymbol(srcClr, tgtSym, depth + 1) {
                continue
            }
            if variance == TypeParameterVariance.In &&
                IsImportedBaseAssignableToReflectionType(tgtSym, srcClr, depth + 1) {
                continue
            }
            return false
        }
        return true
    }

    /// Validates a handle-backed forwarded argument type symbol against a handler constructor parameter
    /// when reflection resolution is unavailable (e.g., reference-only DLLs with no `ReferenceResolver`).
    internal func IsHandleBackedForwardedArgumentCompatible(
        argSymbol TypeSymbol,
        parameter ParameterInfo,
        parameterRefKind RefKind
    ) bool {
        let paramType = parameter.ParameterType
        let bareParamType = if paramType.IsByRef { paramType.GetElementType() ?? paramType } else { paramType }
        let bareArgSymbol = if argSymbol is ByRefTypeSymbol byRefArg { byRefArg.PointeeType } else { argSymbol }
        if parameterRefKind is RefKind.Ref or RefKind.Out {
            if ConversionMetadataHelpers.SymbolMatchesReflectionType(bareArgSymbol, bareParamType) {
                return true
            }
            let paramSym = ClrNullability.GetParameterTypeSymbol(parameter).StripToBareShape()
            return ByRefStorageMatching.AreSameStorageType(bareArgSymbol, paramSym, out _, out _, out _)
        }
        if ConversionMetadataHelpers.SymbolMatchesReflectionType(bareArgSymbol, bareParamType) {
            return true
        }
        let paramSym = ClrNullability.GetParameterTypeSymbol(parameter).StripToBareShape()
        let conversion = Conversion.Classify(bareArgSymbol, paramSym)
        return conversion.Exists &&
            (conversion.IsIdentity || conversion.IsImplicit) &&
            !conversion.IsStructuralProjection
    }

    internal func FormatMetadataClosedTypeName(definition MetadataTypeSymbol, args ImmutableArray[TypeSymbol]) string {
        let baseName = FormatMetadataClosedDefinitionName(definition)
        if args.IsDefaultOrEmpty {
            return baseName
        }
        return baseName + "[" + string.Join(", ", args.Select((a TypeSymbol) -> a.Name)) + "]"
    }

    private func FormatMetadataClosedDefinitionName(definition MetadataTypeSymbol) string {
        let raw = definition.Name
        let tick = raw.IndexOf('`')
        return if tick > 0 { raw.Substring(0, tick) } else { raw }
    }

    /// Checks a handle-backed by-ref-like type's declared parameterless `ToString()` for unsupported
    /// `[CompilerFeatureRequired]` attributes.
    internal func TryCheckMetadataByRefToStringFeature(
        type TypeSymbol,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if !StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            return false
        }
        for method in def.GetMethods("ToString") {
            if (method.Flags & MethodAttributes.Static) == 0 &&
                (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.IsEmpty &&
                method.Signature.Parameters.IsEmpty {
                return CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(method, out unsupported)
            }
        }
        return false
    }

    /// Checks a handle-backed awaitable type's `GetAwaiter`, awaiter type, `IsCompleted`, and `GetResult`
    /// for unsupported `[CompilerFeatureRequired]` attributes.
    internal func TryCheckMetadataAwaitableFeatures(
        awaitableType TypeSymbol,
        out unsupported UnsupportedCompilerFeature
    ) bool {
        unsupported = default(UnsupportedCompilerFeature)
        if !StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            awaitableType,
            out _,
            out _,
            out var imageSet
        ) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, awaitableType)
        if !MetadataPatternShapes.TryResolveAwaitableShape(imageSet, awaitableType, out var shape, context) ||
            shape == nil {
            return false
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(
            shape.GetAwaiter.Method,
            out unsupported
        ) {
            return true
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(shape.AwaiterType, out unsupported) {
            return true
        }
        if shape.IsCompletedProperty != nil &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataPropertyFeature(
                shape.IsCompletedProperty,
                checkGetter: true,
                checkSetter: false,
                out unsupported
            ) {
            return true
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(
            shape.GetResult.Method,
            out unsupported
        ) {
            return true
        }
        return false
    }

    /// Extracts substituted instance field types of an imported non-primitive, non-enum value struct
    /// for `ManagedReferenceSafetyAnalyzer.RequiredHandle`.
    internal func TryGetImportedStructInstanceFieldTypes(
        type TypeSymbol,
        @NotNullWhen(true) out fieldTypes IEnumerable[TypeSymbol]?
    ) bool {
        fieldTypes = nil
        if type.IsStatedNullable || type is TypeParameterSymbol {
            return false
        }
        if StatementBinderHandleQueries.TryGetHandleBackedValueStructFields(type, out _, out _, out var handleFields) {
            if handleFields != nil {
                fieldTypes = handleFields
                return true
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr is {IsValueType: true, IsPrimitive: false, IsEnum: false, IsGenericParameter: false} {
            fieldTypes = clr
                .GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                .Select(ClrNullability.GetFieldTypeSymbol)
            return true
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Structural projection & ByRefStorageMatching helpers
    // -------------------------------------------------------------------------

    /// Tells whether an imported [`type`](paramref) is a projection-eligible object shape
    /// (excluding stated-nullable wrappers, `object`, `string`, primitives, enums, arrays,
    /// pointers, by-ref-like, and delegates).
    internal func IsProjectionImportedObjectType(type TypeSymbol) bool {
        if type.IsStatedNullable {
            return false
        }
        let bare = DeclarationBinderHandleQueries.UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol || bare is ConstructedMetadataTypeSymbol {
            let def = if bare is ConstructedMetadataTypeSymbol c {
                c.Definition
            } else {
                cast[MetadataTypeSymbol](bare)
            }
            if ConversionMetadataHelpers.IsObjectType(bare) ||
                ConversionMetadataHelpers.IsWellKnownStringType(bare) ||
                def.Kinds.IsEnum ||
                def.IsByRefLike ||
                def.Kinds.IsDelegate {
                return false
            }
            let special = MetadataTypeSubstitution.TryGetSpecialType(def.Module.Set, bare)
            return !ConversionMetadataHelpers.IsClrPrimitiveSpecialType(special)
        }
        if !(type is ImportedTypeSymbol) {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) &&
            !clrType.IsSameAs(typeof(object)) &&
            !clrType.IsSameAs(typeof(string)) &&
            !clrType.IsPrimitive &&
            !clrType.IsEnum &&
            !clrType.IsArray &&
            !clrType.IsPointer &&
            !clrType.IsByRefLike &&
            !ClrTypeUtilities.IsDelegateType(clrType)
    }

    /// Tells whether [`source`](paramref) and [`target`](paramref) are distinct constructions
    /// of the same imported generic definition (#4014).
    internal func IsDistinctConstructionOfSameImportedGeneric(source TypeSymbol, target TypeSymbol) bool {
        if Conversion.NeedsSymbolicNominalProof(source) || Conversion.NeedsSymbolicNominalProof(target) {
            return Conversion.ShareImportedGenericDefinition(source, target) &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target)
        }
        if source is ConstructedMetadataTypeSymbol srcCon && target is ConstructedMetadataTypeSymbol tgtCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(srcCon.Definition, tgtCon.Definition) {
                return false
            }
            return !ConversionMetadataHelpers.AreSameTypeIdentity(srcCon, tgtCon)
        }
        if source is ConstructedMetadataTypeSymbol srcMetaCon &&
            TryGetLegacyClosedGenericDefinition(target, out var tgtLegacyOpen) {
            if HasErasedLegacyTypeArgument(target) {
                return false
            }
            return ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(
                srcMetaCon.Definition,
                tgtLegacyOpen
            ) &&
                !ConversionMetadataHelpers.AreSameTypeIdentity(srcMetaCon, target)
        }
        if target is ConstructedMetadataTypeSymbol tgtMetaCon &&
            TryGetLegacyClosedGenericDefinition(source, out var srcLegacyOpen) {
            if HasErasedLegacyTypeArgument(source) {
                return false
            }
            return ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(
                tgtMetaCon.Definition,
                srcLegacyOpen
            ) &&
                !ConversionMetadataHelpers.AreSameTypeIdentity(source, tgtMetaCon)
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(source, out var sourceClr) ||
            !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) ||
            !sourceClr.IsGenericType ||
            !targetClr.IsGenericType ||
            sourceClr.IsGenericTypeDefinition ||
            targetClr.IsGenericTypeDefinition {
            return false
        }
        if sourceClr.IsSameAs(targetClr) {
            return false
        }
        if HasErasedLegacyTypeArgument(source) || HasErasedLegacyTypeArgument(target) {
            return false
        }
        let srcDef = SafeGetGenericDefinition(sourceClr)
        let tgtDef = SafeGetGenericDefinition(targetClr)
        return srcDef != nil && tgtDef != nil && srcDef.IsSameAs(tgtDef)
    }

    private func TryGetLegacyClosedGenericDefinition(
        type TypeSymbol,
        @NotNullWhen(true) out openDefinition Type?
    ) bool {
        if type is ImportedTypeSymbol{OpenDefinition: {} openDef} && !type.ConstructedTypeArguments.IsDefaultOrEmpty {
            openDefinition = openDef
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr.IsGenericType &&
            !clr.IsGenericTypeDefinition &&
            SafeGetGenericDefinition(clr) is {} def {
            openDefinition = def
            return true
        }
        openDefinition = nil
        return false
    }

    private func HasErasedLegacyTypeArgument(type TypeSymbol) bool {
        var visits = 0
        var memo Dictionary[TypeSymbol, int32]? = nil
        return MeasureErasedLegacyTypeArgumentHeight(type, depth: 0, ref visits, ref memo) < 0
    }

    private func MeasureErasedLegacyTypeArgumentHeight(
        type TypeSymbol,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, int32]?
    ) int32 {
        if depth > MaxTypeWalkDepth {
            return WalkDepthExceeded
        }
        if type is not ImportedTypeSymbol imported || imported.TypeArguments.IsDefaultOrEmpty {
            return 0
        }
        if memo != nil && memo.TryGetValue(imported, out var cached) {
            if cached == WalkVisiting || cached == WalkMatchFound {
                return WalkMatchFound
            }
            if cached <= -WalkDepthExceededBias {
                let minExceedDepth = -(cached + WalkDepthExceededBias)
                if depth >= minExceedDepth {
                    return WalkDepthExceeded
                }
            } else {
                return if depth + cached > MaxTypeWalkDepth { WalkDepthExceeded } else { cached }
            }
        }
        visits++
        if memo == nil && visits >= MemoAllocateThreshold {
            memo = Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
        }
        if memo != nil {
            memo[imported] = WalkVisiting
        }
        var maxChildHeight = -1
        for argument in imported.TypeArguments {
            if !MetadataTypeSymbolQueries.HasLegacyClrType(argument) {
                if memo != nil {
                    memo[imported] = WalkMatchFound
                }
                return WalkMatchFound
            }
            let childHeight = MeasureErasedLegacyTypeArgumentHeight(argument, depth + 1, ref visits, ref memo)
            if childHeight == WalkMatchFound {
                if memo != nil {
                    memo[imported] = WalkMatchFound
                }
                return WalkMatchFound
            }
            if childHeight == WalkDepthExceeded {
                if memo != nil {
                    memo[imported] = -(WalkDepthExceededBias + depth)
                }
                return WalkDepthExceeded
            }
            if childHeight > maxChildHeight {
                maxChildHeight = childHeight
            }
        }
        let height = maxChildHeight + 1
        if memo != nil {
            memo[imported] = height
        }
        return height
    }

    private func SafeGetGenericDefinition(type Type) Type? {
        try {
            return type.GetGenericTypeDefinition()
        } catch (InvalidOperationException) {
            return nil
        } catch (NotSupportedException) {
            return nil
        }
    }

    /// Checks natural structural delegate equivalence (`FunctionTypeSymbol` vs `System.Action`/`System.Func`)
    /// for `ByRefStorageMatching` across both handle-backed and legacy representations.
    internal func TryMatchNaturalDelegateForByRef(
        sourceFunction FunctionTypeSymbol,
        target TypeSymbol,
        isSameRuntimeType(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        if sourceFunction.HasVariadic || sourceFunction.Arity > 16 {
            return false
        }
        let isVoid = FunctionTypeSymbol.IsVoidReturn(sourceFunction.ReturnType)
        let naturalFullName = if isVoid {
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
        let expectedArgCount = if isVoid { sourceFunction.Arity } else { sourceFunction.Arity + 1 }
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            target,
            out var metaDef,
            out var metaArgs,
            out _
        ) {
            if !metaDef.Module.IsCoreLibrary ||
                !string.Equals(metaDef.FullName, naturalFullName, StringComparison.Ordinal) ||
                metaDef.BaseType is not MetadataTypeSymbol baseDef ||
                !baseDef.Module.IsCoreLibrary ||
                !string.Equals(baseDef.FullName, SystemMulticastDelegateFullName, StringComparison.Ordinal) ||
                metaArgs.Length != expectedArgCount {
                return false
            }
            for var i = 0; i < sourceFunction.Arity; i++ {
                if !isSameRuntimeType(sourceFunction.ParameterTypes[i], metaArgs[i]) {
                    return false
                }
            }
            return isVoid || isSameRuntimeType(sourceFunction.ReturnType, metaArgs[sourceFunction.Arity])
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
            return false
        }
        let targetDefinition = if targetClr.IsGenericType { targetClr.GetGenericTypeDefinition() } else { targetClr }
        let baseType Type? = ClrTypeUtilities.SafeGetBaseType(targetDefinition)
        if !string.Equals(targetDefinition.FullName, naturalFullName, StringComparison.Ordinal) ||
            baseType == nil ||
            !string.Equals(baseType.FullName, SystemMulticastDelegateFullName, StringComparison.Ordinal) ||
            !string.Equals(targetDefinition.Assembly.FullName, baseType.Assembly.FullName, StringComparison.Ordinal) {
            return false
        }
        let targetArgs = target.ConstructedTypeArguments
        if targetArgs.Length != expectedArgCount {
            return false
        }
        for var i = 0; i < sourceFunction.Arity; i++ {
            if !isSameRuntimeType(sourceFunction.ParameterTypes[i], targetArgs[i]) {
                return false
            }
        }
        return isVoid || isSameRuntimeType(sourceFunction.ReturnType, targetArgs[sourceFunction.Arity])
    }
}
