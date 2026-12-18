// <copyright file="ConversionMetadataHelpers.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Runtime.InteropServices

/// Result of resolving a handle-backed user-defined conversion operator (`op_Implicit` / `op_Explicit`).
internal class MetadataConversionOperatorResolution {
    internal init(
        method MetadataMethodSymbol,
        ownerType TypeSymbol,
        declaredParameterType TypeSymbol,
        declaredReturnType TypeSymbol,
        isExplicit bool,
        isLifted bool,
        failsNullabilityContract bool
    ) {
        Method = method
        OwnerType = ownerType
        DeclaredParameterType = declaredParameterType
        DeclaredReturnType = declaredReturnType
        IsExplicit = isExplicit
        IsLifted = isLifted
        FailsNullabilityContract = failsNullabilityContract
    }

    internal prop Method MetadataMethodSymbol
    internal prop OwnerType TypeSymbol
    internal prop DeclaredParameterType TypeSymbol
    internal prop DeclaredReturnType TypeSymbol
    internal prop IsExplicit bool
    internal prop IsLifted bool
    internal prop FailsNullabilityContract bool
}

/// Handle-backed and model-agnostic type, variance, hierarchy, delegate, and conversion-operator helpers
/// for `Conversion`, `ConversionClassifier`, `RefCapabilities`, and `UnionTypeOperations` (ADR-0209 PR 6e-i).
internal shared class ConversionMetadataHelpers {
    /// Strips custom modifier wrappers (`modreq`/`modopt`) while preserving nullability and annotation carriers.
    internal func StripModifiers(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            current = modified.Unmodified
        }
        return current
    }

    /// Tells whether [`type`](paramref) carries a handle-backed metadata representation at its bare core
    /// (including `NullableTypeSymbol` wrapping a handle-backed value type).
    internal func IsHandleBackedType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol ||
            bare is ConstructedMetadataTypeSymbol ||
            bare is MetadataArrayTypeSymbol ||
            bare is MetadataFunctionPointerTypeSymbol ||
            (bare is TypeParameterSymbol tp && tp.OwnerImageSet != nil) {
            return true
        }
        return bare != nil && bare.TryGetValueNullableUnderlying(out var valueUnderlying) &&
            IsHandleBackedType(valueUnderlying)
    }

    /// Iteratively and cycle-safely extracts the owning (cref:ReferenceImageSet) from [`type`](paramref)
    /// or any nested element type.
    internal func TryGetOwnerImageSet(type TypeSymbol?, @NotNullWhen(true) out imageSet ReferenceImageSet?) bool {
        if type == nil || type.IsBuiltInOnlyOwnership {
            imageSet = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out imageSet) {
            return true
        }
        var linear TypeSymbol? = type
        var steps = 0
        while linear != nil && steps < MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            if linear.IsBuiltInOnlyOwnership {
                imageSet = nil
                return false
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(linear, out imageSet) {
                return true
            }
            let current = StripModifiers(linear)
            if current == nil || current.IsBuiltInOnlyOwnership {
                imageSet = nil
                return false
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                linear = annotatedBase
                steps++
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                linear = platformUnderlying
                steps++
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                linear = nullableUnderlying
                steps++
                continue
            }
            switch current {
                case tp is TypeParameterSymbol {
                    if tp.OwnerImageSet is {} tpOwner {
                        imageSet = tpOwner
                        return true
                    }
                    imageSet = nil
                    return false
                }
                case EnumSymbol, MissingTypeSymbol {
                    imageSet = nil
                    return false
                }
                case slice is SliceTypeSymbol {
                    linear = slice.ElementType
                    steps++
                    continue
                }
                case array is ArrayTypeSymbol {
                    linear = array.ElementType
                    steps++
                    continue
                }
                case rect is RectangularArrayTypeSymbol {
                    linear = rect.ElementType
                    steps++
                    continue
                }
                case ptr is PointerTypeSymbol {
                    linear = ptr.PointeeType
                    steps++
                    continue
                }
                case byRef is ByRefTypeSymbol {
                    linear = byRef.PointeeType
                    steps++
                    continue
                }
                case seq is SequenceTypeSymbol {
                    linear = seq.ElementType
                    steps++
                    continue
                }
                case asyncSeq is AsyncSequenceTypeSymbol {
                    linear = asyncSeq.ElementType
                    steps++
                    continue
                }
                case channel is ChannelTypeSymbol {
                    linear = channel.ElementType
                    steps++
                    continue
                }
                case imported is ImportedTypeSymbol when imported.TypeArguments.IsDefaultOrEmpty {
                    imageSet = nil
                    return false
                }
                case sourceStruct is StructSymbol when sourceStruct.ImportedBaseType == nil &&
                    sourceStruct.ImplementedClrInterfaces.IsDefaultOrEmpty {
                    imageSet = nil
                    return false
                }
                case sourceIface is InterfaceSymbol when sourceIface.BaseClrInterfaces.IsDefaultOrEmpty {
                    imageSet = nil
                    return false
                }
                case DelegateTypeSymbol, FunctionPointerTypeSymbol {
                    imageSet = nil
                    return false
                }
                default {
                    linear = current
                }
            }
            break
        }
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let work = Stack[TypeSymbol]()
        work.Push(linear ?? type)
        while work.Count > 0 {
            let candidate = work.Pop()
            if !visited.Add(candidate) {
                continue
            }
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(candidate, out imageSet) {
                return true
            }
            let current = StripModifiers(candidate)
            if current == nil {
                continue
            }
            if !object.ReferenceEquals(current, candidate) && !visited.Add(current) {
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                work.Push(annotatedBase)
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                work.Push(platformUnderlying)
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                work.Push(nullableUnderlying)
                continue
            }
            switch current {
                case tp is TypeParameterSymbol when tp.OwnerImageSet is {} tpOwner {
                    imageSet = tpOwner
                    return true
                }
                case slice is SliceTypeSymbol {
                    work.Push(slice.ElementType)
                }
                case array is ArrayTypeSymbol {
                    work.Push(array.ElementType)
                }
                case rect is RectangularArrayTypeSymbol {
                    work.Push(rect.ElementType)
                }
                case ptr is PointerTypeSymbol {
                    work.Push(ptr.PointeeType)
                }
                case byRef is ByRefTypeSymbol {
                    work.Push(byRef.PointeeType)
                }
                case seq is SequenceTypeSymbol {
                    work.Push(seq.ElementType)
                }
                case asyncSeq is AsyncSequenceTypeSymbol {
                    work.Push(asyncSeq.ElementType)
                }
                case channel is ChannelTypeSymbol {
                    work.Push(channel.ElementType)
                }
                case map_ is MapTypeSymbol {
                    work.Push(map_.ValueType)
                    work.Push(map_.KeyType)
                }
                case tuple is TupleTypeSymbol {
                    for elem in tuple.ElementTypes {
                        work.Push(elem)
                    }
                }
                case fn is FunctionTypeSymbol {
                    work.Push(fn.ReturnType)
                    for param in fn.ParameterTypes {
                        work.Push(param)
                    }
                }
                case imported is ImportedTypeSymbol when !imported.TypeArguments.IsDefaultOrEmpty {
                    for arg in imported.TypeArguments {
                        work.Push(arg)
                    }
                }
                case sourceStruct is StructSymbol {
                    if sourceStruct.ImportedBaseType is {} importedBase {
                        work.Push(importedBase)
                    }
                    for iface in sourceStruct.ImplementedClrInterfaces {
                        work.Push(iface)
                    }
                }
                case sourceIface is InterfaceSymbol {
                    for iface in sourceIface.BaseClrInterfaces {
                        work.Push(iface)
                    }
                }
                default { }
            }
        }
        imageSet = nil
        return false
    }

    /// Resolves a shared (cref:ReferenceImageSet) and (cref:CompilationImportContext) for two types.
    internal func TryGetSharedImageSetAndContext(
        left TypeSymbol?,
        right TypeSymbol?,
        @NotNullWhen(true) out imageSet ReferenceImageSet?,
        @NotNullWhen(true) out context CompilationImportContext?
    ) bool {
        if !TryGetOwnerImageSet(left, out var resolvedSet) && !TryGetOwnerImageSet(right, out resolvedSet) {
            imageSet = nil
            context = nil
            return false
        }
        imageSet = resolvedSet
        if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left) is ConstructedMetadataTypeSymbol{
            OwnerCompilationContext: {} leftCtx
        } {
            context = leftCtx
            return true
        }
        if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right) is ConstructedMetadataTypeSymbol{
            OwnerCompilationContext: {} rightCtx
        } {
            context = rightCtx
            return true
        }
        context = CompilationImportContext(resolvedSet)
        return true
    }

    /// Tells whether [`type`](paramref) represents `System.Object`.
    internal func IsObjectType(type TypeSymbol?) bool -> MetadataTypeSymbolQueries.IsObjectType(type)

    /// Tells whether [`type`](paramref) represents `System.ValueType`.
    internal func IsValueTypeBaseType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.ValueType,
        typeof(ValueType),
        "System.ValueType"
    )

    /// Tells whether [`type`](paramref) represents `System.Enum`.
    internal func IsEnumBaseType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.Enum,
        typeof(Enum),
        "System.Enum"
    )

    /// Tells whether [`type`](paramref) represents `System.Array`.
    internal func IsArrayBaseType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.Array,
        typeof(Array),
        "System.Array"
    )

    /// Tells whether [`type`](paramref) represents `System.String`.
    internal func IsWellKnownStringType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.String,
        typeof(string),
        "System.String"
    )

    /// Tells whether [`type`](paramref) represents `System.Char`.
    internal func IsCharType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.Char,
        typeof(char),
        "System.Char"
    )

    /// Tells whether [`type`](paramref) represents `System.Decimal`.
    internal func IsDecimalType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.Decimal,
        typeof(decimal),
        "System.Decimal"
    )

    /// Tells whether [`type`](paramref) represents `System.Delegate` or `System.MulticastDelegate`.
    internal func IsSystemDelegateBaseType(type TypeSymbol?) bool -> IsWellKnownSpecialType(
        type,
        SpecialType.Delegate,
        typeof(Delegate),
        "System.Delegate"
    ) ||
        IsWellKnownSpecialType(
        type,
        SpecialType.MulticastDelegate,
        typeof(MulticastDelegate),
        "System.MulticastDelegate"
    )

    /// Tells whether [`assemblyName`](paramref) names a .NET core-library / BCL runtime facade assembly.
    private func IsCoreLibraryAssemblyName(assemblyName string?) bool -> string.Equals(
        assemblyName,
        "System.Private.CoreLib",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(assemblyName, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
        assemblyName,
        "mscorlib",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(assemblyName, "netstandard", StringComparison.OrdinalIgnoreCase)

    /// Tells whether [`type`](paramref) is defined in a .NET core library (never an unrelated external assembly).
    internal func IsCoreLibrarySymbol(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol metaDef {
            return metaDef.Module.IsCoreLibrary || IsCoreLibraryAssemblyName(metaDef.Module.Identity.Name)
        }
        if bare is ConstructedMetadataTypeSymbol metaCon {
            return metaCon.Definition.Module.IsCoreLibrary ||
                IsCoreLibraryAssemblyName(metaCon.Definition.Module.Identity.Name)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return IsCoreLibraryAssemblyName(clr.Assembly.GetName().Name)
        }
        return false
    }

    /// Tells whether [`type`](paramref) represents the core-library non-generic `System.Collections.IEnumerable`.
    internal func IsNonGenericIEnumerable(type TypeSymbol?) bool -> IsCoreLibrarySymbol(type) &&
        MetadataTypeSymbolQueries.HasFullName(type, "System.Collections.IEnumerable")

    /// Tells whether [`type`](paramref) is one of the six core-library element-independent array supertype interfaces.
    internal func IsElementIndependentArrayInterface(type TypeSymbol?) bool {
        if !IsCoreLibrarySymbol(type) || !MetadataTypeSymbolQueries.TryGetFullName(type, out var fullName) {
            return false
        }
        return switch fullName {
            case "System.Collections.IEnumerable",
            "System.Collections.ICollection",
            "System.Collections.IList",
            "System.ICloneable",
            "System.Collections.IStructuralComparable",
            "System.Collections.IStructuralEquatable": true
            default: false
        }
    }

    /// Tells whether [`definition`](paramref) is one of the five core-library generic SZ-array element interfaces.
    internal func IsSzArrayGenericInterfaceDefinition(definition MetadataTypeSymbol?) bool {
        if definition == nil || !IsCoreLibrarySymbol(definition) {
            return false
        }
        return switch definition.FullName {
            case "System.Collections.Generic.IEnumerable`1",
            "System.Collections.Generic.IReadOnlyList`1",
            "System.Collections.Generic.IReadOnlyCollection`1",
            "System.Collections.Generic.IList`1",
            "System.Collections.Generic.ICollection`1": true
            default: false
        }
    }

    /// Extracts the CLR full name of [`type`](paramref) only when it is a genuine core-library
    /// numeric primitive (never an unrelated external assembly's fake `System.Int32` class/struct).
    internal func TryGetNumericPrimitiveFullName(type TypeSymbol?, @NotNullWhen(true) out fullName string?) bool {
        fullName = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil || !IsCoreLibrarySymbol(bare) {
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetFullName(bare, out var candidate) ||
            !NumericWideningLattice.IsNumericPrimitive(candidate) {
            return false
        }
        fullName = candidate
        return true
    }

    /// Tells whether [`type`](paramref) represents `System.Threading.Tasks.ValueTask` from either a core
    /// library, `System.Threading.Tasks.Extensions` (downlevel targets), or the active compilation's
    /// resolved `ValueTask` definition (never an unrelated external assembly).
    internal func IsWellKnownValueTaskType(type TypeSymbol?, references ReferenceResolver? = nil) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil || !MetadataTypeSymbolQueries.HasFullName(bare, "System.Threading.Tasks.ValueTask") {
            return false
        }
        if IsCoreLibrarySymbol(bare) {
            return true
        }
        if bare is MetadataTypeSymbol metaDef && string.Equals(
            metaDef.Module.Identity.Name,
            "System.Threading.Tasks.Extensions",
            StringComparison.OrdinalIgnoreCase
        ) {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && string.Equals(
            clr.Assembly.GetName().Name,
            "System.Threading.Tasks.Extensions",
            StringComparison.OrdinalIgnoreCase
        ) {
            return true
        }
        return references != nil && references.TryResolveType(
            "System.Threading.Tasks.ValueTask",
            out var resolvedValueTask
        ) &&
            SymbolMatchesReflectionType(bare, resolvedValueTask)
    }

    /// Tells whether [`type`](paramref) is a CLR primitive (excluding Nullable<V> and reference-nullable wrappers).
    internal func IsPrimitiveOrEnumWithoutUnwrappingStatedNullable(type TypeSymbol?) bool {
        let current = StripModifiers(type)
        if current == nil || current.IsStatedNullable {
            return false
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            return IsPrimitiveOrEnumWithoutUnwrappingStatedNullable(platformUnderlying)
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return IsPrimitiveOrEnumWithoutUnwrappingStatedNullable(annotatedBase)
        }
        if current is EnumSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            if metadataType.Kinds.IsEnum {
                return true
            }
            return IsClrPrimitiveSpecialType(
                MetadataTypeSubstitution.TryGetSpecialType(metadataType.Module.Set, metadataType)
            )
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsEnum
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsPrimitive || clr.IsEnumSafe()
        }
        return false
    }

    /// Tells whether [`special`](paramref) is a CLR primitive type (`IsPrimitive == true`).
    internal func IsClrPrimitiveSpecialType(special SpecialType) bool -> switch special {
        case SpecialType.Boolean,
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
        SpecialType.Double: true
        default: false
    }

    /// Tells whether [`type`](paramref) is a value type (struct, enum, built-in primitive, tuple, `Nullable<V>`).
    internal func IsValueType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if TryGetValueNullableUnderlying(current, out _) {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsValueType
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsValueType
        }
        if current is StructSymbol s {
            return !s.IsClass
        }
        if current is EnumSymbol || current is TupleTypeSymbol {
            return true
        }
        if current is TypeParameterSymbol tp {
            return tp.HasValueTypeConstraint
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return ClrTypeUtilities.SafeIsValueType(clr)
        }
        return current.IsValueType
    }

    /// Tells whether [`type`](paramref) is a concrete (non-interface, non-type-parameter) value type.
    internal func IsConcreteValueType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil || current is TypeParameterSymbol || current is InterfaceSymbol {
            return false
        }
        if current is StructSymbol s {
            return !s.IsClass
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsValueType && !metadataType.IsInterface
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsValueType && !constructed.Definition.IsInterface
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return ClrTypeUtilities.SafeIsValueType(clr) && !clr.IsInterface && !clr.IsGenericParameter
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a CLR class (non-interface, non-value-type class, array, or delegate).
    internal func IsClassType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is StructSymbol s {
            return s.IsClass
        }
        if current is DelegateTypeSymbol ||
            current is SliceTypeSymbol ||
            current is ArrayTypeSymbol ||
            current is RectangularArrayTypeSymbol ||
            current is MetadataArrayTypeSymbol ||
            current is FunctionTypeSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return !metadataType.IsInterface && !metadataType.Kinds.IsValueType
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface && !constructed.Definition.Kinds.IsValueType
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsClass
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a sealed CLR class.
    internal func IsSealedClassType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is StructSymbol s {
            return s.IsClass && !s.IsOpen && !s.IsSealedHierarchy
        }
        if current is DelegateTypeSymbol ||
            current is SliceTypeSymbol ||
            current is ArrayTypeSymbol ||
            current is RectangularArrayTypeSymbol ||
            current is MetadataArrayTypeSymbol ||
            current is FunctionTypeSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return !metadataType.IsInterface && !metadataType.Kinds.IsValueType && metadataType.Kinds.IsSealed
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface &&
                !constructed.Definition.Kinds.IsValueType &&
                constructed.Definition.Kinds.IsSealed
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsClass && clr.IsSealed
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an interface (source, sequence alias, handle-backed, or legacy).
    internal func IsInterfaceType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is InterfaceSymbol || current is SequenceTypeSymbol || current is AsyncSequenceTypeSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.IsInterface
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.IsInterface
        }
        if current is ImportedTypeSymbol{OpenDefinition: {IsInterface: true}} {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            try {
                return clr.IsInterface
            } catch (NotSupportedException) {
                return false
            }
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an enum (source, handle-backed, or legacy).
    internal func IsEnumType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is EnumSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsEnum
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsEnum
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsEnumSafe()
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a delegate type (source, function, handle-backed, or legacy).
    internal func IsDelegateType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is FunctionTypeSymbol || current is DelegateTypeSymbol {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Kinds.IsDelegate
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsDelegate
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return ClrTypeUtilities.IsDelegateType(clr)
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a pointer or by-ref type.
    internal func IsPointerOrByRef(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is PointerTypeSymbol || current is ByRefTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsPointer || clr.IsByRef
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a CLR reference type (not value type, pointer, by-ref, or function pointer).
    internal func IsImportedReferenceBacking(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil ||
            current is PointerTypeSymbol ||
            current is ByRefTypeSymbol ||
            current is MetadataFunctionPointerTypeSymbol ||
            current is FunctionPointerTypeSymbol ||
            current is MissingTypeSymbol {
            return false
        }
        if current is MetadataTypeSymbol metadataType {
            return !metadataType.Kinds.IsValueType &&
                !IsWellKnownSpecialType(metadataType, SpecialType.Void, typeof(Void), "System.Void")
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        if current is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return !clr.IsValueTypeSafe() && !clr.IsPointer && !clr.IsByRef
        }
        return false
    }

    /// Tells whether [`type`](paramref) is eligible as a reference type argument for generic/array variance.
    internal func IsReferenceTypeForVariance(type TypeSymbol?) bool {
        let current = StripModifiers(type)
        if current == nil {
            return false
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return !IsValueTypeNullable(current) && IsReferenceTypeForVariance(nullableUnderlying)
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            return IsReferenceTypeForVariance(platformUnderlying)
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return IsReferenceTypeForVariance(annotatedBase)
        }
        if current is EnumSymbol ||
            current is PointerTypeSymbol ||
            current is ByRefTypeSymbol ||
            current is FunctionPointerTypeSymbol ||
            current is MetadataFunctionPointerTypeSymbol ||
            current is TupleTypeSymbol {
            return false
        }
        if current is StructSymbol s {
            return s.IsClass
        }
        if current is TypeParameterSymbol tp {
            return tp.ProvesNonUniversalReferenceConstraint
        }
        if current is MetadataTypeSymbol metadataType {
            return !metadataType.Kinds.IsValueType &&
                !metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Void)
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        if current is MetadataArrayTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return ClrTypeUtilities.IsReferenceTypeForVariance(clr)
        }
        return true
    }

    /// Tells whether [`type`](paramref) is an imported `readonly struct`.
    internal func IsReadOnlyMetadataType(type TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current is MetadataTypeSymbol metadataType {
            return metadataType.IsReadOnly
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.IsReadOnly
        }
        return false
    }

    /// Tells whether [`module`](paramref) carries `[ReferenceAssemblyAttribute]`.
    internal func IsReferenceAssembly(module MetadataModule) bool -> MetadataAttributes.HasAttribute(
        module.Reader,
        EntityHandle.AssemblyDefinition,
        MetadataAttributes.CompilerServicesNamespace,
        "ReferenceAssemblyAttribute"
    )

    /// Extracts array rank, SZ-array flag, and element type across native, handle-backed, and legacy array symbols.
    internal func TryGetArrayShape(
        type TypeSymbol?,
        out rank int32,
        out isSzArray bool,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        rank = 0
        isSzArray = false
        elementType = nil
        if type == nil {
            return false
        }
        let stripped = StripModifiers(type)
        if stripped != nil && stripped.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            if TryGetArrayShape(annotatedBase, out rank, out isSzArray, out var baseElem) {
                if isSzArray && stripped.GetElementPositions() is {Length: 1} positions {
                    elementType = positions[0]
                    return true
                }
                elementType = baseElem
                return true
            }
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(stripped)
        if bare == nil {
            return false
        }
        if bare is SliceTypeSymbol slice {
            rank = 1
            isSzArray = true
            elementType = slice.ElementType
            return true
        }
        if bare is ArrayTypeSymbol arr {
            rank = 1
            isSzArray = true
            elementType = arr.ElementType
            return true
        }
        if bare is RectangularArrayTypeSymbol rect {
            rank = rect.Rank
            isSzArray = false
            elementType = rect.ElementType
            return true
        }
        if bare is MetadataArrayTypeSymbol metaArr {
            rank = 1
            isSzArray = metaArr.IsVector
            elementType = metaArr.ElementType
            return true
        }
        if bare is ImportedTypeSymbol imported && MetadataTypeSymbolQueries.TryGetLegacyClrType(
            imported,
            out var impClr
        ) &&
            impClr.IsArray {
            rank = impClr.GetArrayRank()
            isSzArray = impClr.IsSZArray
            if !imported.TypeArguments.IsDefaultOrEmpty && imported.TypeArguments.Length == 1 {
                elementType = imported.TypeArguments[0]
                return true
            }
            if impClr.GetElementType() is {} elemClr {
                elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                    elemClr,
                    openDefinition: nil,
                    ImmutableArray[TypeSymbol].Empty,
                    openMethodDefinition: nil,
                    default(ImmutableArray[TypeSymbol?]),
                    NullabilityFreeReason.TypeStructure,
                    preserveReferenceTupleIdentity: true
                )
                return true
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            clr.IsArray &&
            clr.GetElementType() is {} clrElem {
            rank = clr.GetArrayRank()
            isSzArray = clr.IsSZArray
            elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                clrElem,
                openDefinition: nil,
                ImmutableArray[TypeSymbol].Empty,
                openMethodDefinition: nil,
                default(ImmutableArray[TypeSymbol?]),
                NullabilityFreeReason.TypeStructure,
                preserveReferenceTupleIdentity: true
            )
            return true
        }
        return false
    }

    /// Tells whether [`type`](paramref) is any CLR array (native slice/fixed/rectangular, handle-backed, or legacy).
    internal func IsAnyArrayType(type TypeSymbol?) bool -> TryGetArrayShape(type, out _, out _, out _)

    /// Tells whether [`type`](paramref) is a rank-1 SZ-array (`T[]`).
    internal func IsSzArrayType(type TypeSymbol?) bool -> TryGetArrayShape(type, out var rank, out var isSz, out _) &&
        rank == 1 &&
        isSz

    /// Unwraps `Nullable<V>` across `NullableTypeSymbol`, lazy annotated `Nullable<V>`, handle-backed
    /// `ConstructedMetadataTypeSymbol` of `System.Nullable`1`, and legacy `ImportedTypeSymbol`.
    internal func TryGetValueNullableUnderlying(type TypeSymbol?, @NotNullWhen(true) out underlying TypeSymbol?) bool {
        underlying = nil
        let current = StripModifiers(type)
        if current == nil {
            return false
        }
        if current.TryGetValueNullableUnderlying(out var directUnderlying) {
            underlying = directUnderlying
            return true
        }
        if current.HasNullabilityAnnotation && MetadataTypeSymbolQueries.TryGetLegacyClrType(
            current,
            out var annotatedClr
        ) &&
            NullableLifting.IsValueTypeNullableClr(annotatedClr) && current.TryGetAnnotatedTypeArgument(
            0,
            out var annotatedUnderlying
        ) {
            underlying = annotatedUnderlying
            return underlying != TypeSymbol.Error
        }
        if current is ConstructedMetadataTypeSymbol constructed &&
            constructed.TypeArguments.Length == 1 &&
            constructed
            .Definition
            .Module
            .Set
            .IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, SpecialType.Nullable) {
            underlying = constructed.TypeArguments[0]
            return true
        }
        if current is ImportedTypeSymbol imported && MetadataTypeSymbolQueries.TryGetLegacyClrType(
            imported,
            out var impClr
        ) &&
            NullableLifting.IsValueTypeNullableClr(impClr) {
            underlying = if !imported.TypeArguments.IsDefaultOrEmpty {
                imported.TypeArguments[0]
            } else if NullableLifting.GetValueTypeNullableUnderlyingClr(impClr) is {} innerClr {
                TypeSymbol.FromClrTypeWithoutNullability(innerClr, NullabilityFreeReason.TypeStructure)
            } else {
                default(TypeSymbol?)
            }
            return underlying != nil
        }
        return false
    }

    /// Tells whether [`type`](paramref) represents a value-type `System.Nullable<V>`.
    internal func IsValueTypeNullable(type TypeSymbol?) bool -> TryGetValueNullableUnderlying(type, out _)

    /// Canonicalizes a raw value-nullable representation (such as `ConstructedMetadataTypeSymbol(System.Nullable<V>)`
    /// or a legacy `ImportedTypeSymbol(System.Nullable<V>)`) into G#'s canonical stated `NullableTypeSymbol(V)`,
    /// normalizing built-in primitive underlyings (e.g. `MetadataTypeSymbol(System.Int32)` → `TypeSymbol.Int32`) so
    /// downstream binding, slot planning, and emission see one uniform stated-nullable shape.
    internal func CanonicalizeValueNullable(type TypeSymbol?) TypeSymbol? {
        if type == nil || type.IsStatedNullable {
            return type
        }
        if TryGetValueNullableUnderlying(type, out var underlying) {
            return NullableTypeSymbol.Get(NormalizeBuiltInPrimitive(underlying))
        }
        return type
    }

    /// Projects element and type-argument positions across handle-backed, native, and legacy representations.
    internal func GetElementPositions(type TypeSymbol) ImmutableArray[TypeSymbol] {
        if type is MetadataModifiedTypeSymbol modified {
            return GetElementPositions(modified.Unmodified)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return GetElementPositions(platformUnderlying)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return GetElementPositions(nullableUnderlying)
        }
        if type is ByRefTypeSymbol byRef {
            return GetElementPositions(byRef.PointeeType)
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let set = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            if constructed.TypeArguments.Length == 1 && set.IsWellKnown(
                constructed.Definition.Module,
                constructed.Definition.Handle,
                SpecialType.Nullable
            ) {
                return GetElementPositions(constructed.TypeArguments[0])
            }
            if constructed.TypeArguments.Length == 8 && set.IsWellKnown(
                constructed.Definition.Module,
                constructed.Definition.Handle,
                SpecialType.ValueTuple8
            ) {
                return SpliceMetadataValueTupleRest(constructed)
            }
            return constructed.TypeArguments
        }
        if type is MetadataArrayTypeSymbol metaArr {
            return ImmutableArray.Create(metaArr.ElementType)
        }
        if type is MetadataFunctionPointerTypeSymbol metaFp {
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](metaFp.ParameterTypes.Length + 1)
            for paramType in metaFp.ParameterTypes {
                builder.Add(StripModifiers(paramType) ?? paramType)
            }
            builder.Add(StripModifiers(metaFp.ReturnType) ?? metaFp.ReturnType)
            return builder.MoveToImmutable()
        }
        if type is FunctionPointerTypeSymbol fp {
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length + 1)
            for paramType in fp.ParameterTypes {
                builder.Add(paramType)
            }
            builder.Add(fp.ReturnType)
            return builder.MoveToImmutable()
        }
        return type.GetElementPositions()
    }

    /// Compares two function-pointer types (handle-backed, source, or cross-representation) for identical
    /// calling-convention ABI and signature positions using [`equivalent`](paramref).
    internal func AreFunctionPointerContractsIdentical(
        left TypeSymbol,
        right TypeSymbol,
        equivalent(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        let a = StripModifiers(left) ?? left
        let b = StripModifiers(right) ?? right
        if !FunctionPointerRefKindsMatch(a, b) {
            return false
        }
        if a is FunctionPointerTypeSymbol srcA && b is FunctionPointerTypeSymbol srcB {
            return srcA.SignatureEquals(srcB, equivalent)
        }
        if a is MetadataFunctionPointerTypeSymbol metaA && b is MetadataFunctionPointerTypeSymbol metaB {
            if metaA.Header.RawValue != metaB.Header.RawValue ||
                metaA.RequiredParameterCount != metaB.RequiredParameterCount ||
                metaA.ParameterTypes.Length != metaB.ParameterTypes.Length {
                return false
            }
            let convsA = metaA.UnmanagedConventions
            let convsB = metaB.UnmanagedConventions
            if convsA.Length != convsB.Length {
                return false
            }
            for var i = 0; i < convsA.Length; i++ {
                if !AreSameTypeIdentity(convsA[i], convsB[i]) {
                    return false
                }
            }
            if !equivalent(
                StripModifiers(metaA.ReturnType) ?? metaA.ReturnType,
                StripModifiers(metaB.ReturnType) ?? metaB.ReturnType
            ) {
                return false
            }
            for var i = 0; i < metaA.ParameterTypes.Length; i++ {
                if !equivalent(
                    StripModifiers(metaA.ParameterTypes[i]) ?? metaA.ParameterTypes[i],
                    StripModifiers(metaB.ParameterTypes[i]) ?? metaB.ParameterTypes[i]
                ) {
                    return false
                }
            }
            return true
        }
        if a is FunctionPointerTypeSymbol srcL && b is MetadataFunctionPointerTypeSymbol metaR {
            return SourceAndMetadataFunctionPointerContractsMatch(srcL, metaR, equivalent)
        }
        if a is MetadataFunctionPointerTypeSymbol metaL && b is FunctionPointerTypeSymbol srcR {
            return SourceAndMetadataFunctionPointerContractsMatch(srcR, metaL, equivalent)
        }
        return false
    }

    private func SourceAndMetadataFunctionPointerContractsMatch(
        sourceFp FunctionPointerTypeSymbol,
        metaFp MetadataFunctionPointerTypeSymbol,
        equivalent(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        if metaFp.Header.IsInstance ||
            metaFp.RequiredParameterCount != metaFp.ParameterTypes.Length ||
            sourceFp.ParameterTypes.Length != metaFp.ParameterTypes.Length {
            return false
        }
        let cc = metaFp.Header.CallingConvention
        let metaConvs = metaFp.UnmanagedConventions
        if sourceFp.IsManaged {
            if cc != SignatureCallingConvention.Default || !metaConvs.IsEmpty {
                return false
            }
        } else if sourceFp.IsUnmanagedExtended {
            if cc != SignatureCallingConvention.Unmanaged || metaConvs.Length != sourceFp.UnmanagedConventions.Length {
                return false
            }
            for var i = 0; i < metaConvs.Length; i++ {
                if !CallingConventionModifierMatchesShortName(metaConvs[i], sourceFp.UnmanagedConventions[i]) {
                    return false
                }
            }
        } else {
            let expectedCc = switch sourceFp.CallingConvention {
                case CallingConvention.Cdecl: SignatureCallingConvention.CDecl
                case CallingConvention.StdCall: SignatureCallingConvention.StdCall
                case CallingConvention.ThisCall: SignatureCallingConvention.ThisCall
                case CallingConvention.FastCall: SignatureCallingConvention.FastCall
                default: SignatureCallingConvention.Default
            }
            if expectedCc == SignatureCallingConvention.Default || cc != expectedCc || !metaConvs.IsEmpty {
                return false
            }
        }
        if !equivalent(sourceFp.ReturnType, StripModifiers(metaFp.ReturnType) ?? metaFp.ReturnType) {
            return false
        }
        for var i = 0; i < sourceFp.ParameterTypes.Length; i++ {
            if !equivalent(
                sourceFp.ParameterTypes[i],
                StripModifiers(metaFp.ParameterTypes[i]) ?? metaFp.ParameterTypes[i]
            ) {
                return false
            }
        }
        return true
    }

    private func CallingConventionModifierMatchesShortName(modifierType TypeSymbol, expectedShortName string) bool {
        return TryExtractCallConvModifierShortName(modifierType, out var shortName) && string.Equals(
            shortName,
            expectedShortName,
            StringComparison.Ordinal
        )
    }

    /// Tells whether two function-pointer types have compatible ABI and signature contracts
    /// for implicit conversion, treating multi-convention `CallConv*` lists as an unordered set
    /// while preserving strict source-order identity in (cref:AreFunctionPointerContractsIdentical)
    /// (issue #6578).
    internal func AreFunctionPointerContractsCompatible(
        left TypeSymbol,
        right TypeSymbol,
        equivalent(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        if AreFunctionPointerContractsIdentical(left, right, equivalent) {
            return true
        }
        let a = StripModifiers(left) ?? left
        let b = StripModifiers(right) ?? right
        if !FunctionPointerRefKindsMatch(a, b) {
            return false
        }
        if a is MetadataFunctionPointerTypeSymbol && b is MetadataFunctionPointerTypeSymbol {
            return false
        }
        if !TryGetUnmanagedExtendedShape(a, out var convsA, out var retA, out var paramsA) ||
            !TryGetUnmanagedExtendedShape(b, out var convsB, out var retB, out var paramsB) {
            return false
        }
        if paramsA.Length != paramsB.Length || convsA.IsEmpty || convsB.IsEmpty {
            return false
        }
        let setA = HashSet[string](convsA, StringComparer.Ordinal)
        let setB = HashSet[string](convsB, StringComparer.Ordinal)
        if setA.Count != setB.Count || !setA.SetEquals(setB) {
            return false
        }
        if !equivalent(retA, retB) {
            return false
        }
        for var i = 0; i < paramsA.Length; i++ {
            if !equivalent(paramsA[i], paramsB[i]) {
                return false
            }
        }
        return true
    }

    private func FunctionPointerRefKindsMatch(left TypeSymbol, right TypeSymbol) bool {
        if !TryGetFunctionPointerRefKinds(left, out var leftParameters, out var leftReturn) ||
            !TryGetFunctionPointerRefKinds(right, out var rightParameters, out var rightReturn) ||
            leftReturn != rightReturn ||
            leftParameters.Length != rightParameters.Length {
            return false
        }
        for var i = 0; i < leftParameters.Length; i++ {
            if leftParameters[i] != rightParameters[i] {
                return false
            }
        }
        return true
    }

    private func TryGetFunctionPointerRefKinds(
        pointer TypeSymbol,
        out parameters ImmutableArray[RefKind],
        out result RefKind
    ) bool {
        parameters = default(ImmutableArray[RefKind])
        result = RefKind.None
        if pointer is FunctionPointerTypeSymbol source {
            if source.HasUnsupportedModifiers {
                return false
            }
            let kinds = ImmutableArray.CreateBuilder[RefKind](source.Arity)
            for var i = 0; i < source.Arity; i++ {
                kinds.Add(source.GetParameterRefKind(i))
            }
            parameters = kinds.MoveToImmutable()
            result = source.ReturnRefKind
            return true
        }
        if pointer is MetadataFunctionPointerTypeSymbol metadata {
            if !TryGetMetadataPositionRefKind(metadata.ReturnType, isReturn: true, out result) {
                return false
            }
            let kinds = ImmutableArray.CreateBuilder[RefKind](metadata.ParameterTypes.Length)
            for parameter in metadata.ParameterTypes {
                if !TryGetMetadataPositionRefKind(parameter, isReturn: false, out var kind) {
                    return false
                }
                kinds.Add(kind)
            }
            parameters = kinds.MoveToImmutable()
            return true
        }
        return false
    }

    private func TryGetMetadataPositionRefKind(position TypeSymbol, isReturn bool, out kind RefKind) bool {
        let stripped = StripModifiers(position) ?? position
        kind = if stripped is ByRefTypeSymbol {
            RefKind.Ref
        } else {
            RefKind.None
        }
        var requiresLocation = false
        for modifier in MetadataModifiers.Of(position) {
            let key = MetadataTypeKeys.Of(modifier.Type)
            let separator = key.IndexOf('!')
            let name = if separator >= 0 {
                key.Substring(separator + 1)
            } else {
                key
            }
            if !modifier.IsRequired {
                if name == "System.Runtime.CompilerServices.RequiresLocationAttribute" {
                    requiresLocation = true
                }
                continue
            }
            if kind != RefKind.Ref {
                return false
            }
            if name == "System.Runtime.InteropServices.InAttribute" {
                kind = if isReturn {
                    RefKind.RefReadOnly
                } else {
                    RefKind.In
                }
            } else if !isReturn && name == "System.Runtime.InteropServices.OutAttribute" {
                kind = RefKind.Out
            } else {
                return false
            }
        }
        if requiresLocation {
            if isReturn || kind != RefKind.Ref {
                return false
            }
            kind = RefKind.RefReadOnly
        }
        return true
    }

    private func TryGetUnmanagedExtendedShape(
        type TypeSymbol,
        out conventions ImmutableArray[string],
        @NotNullWhen(true) out returnType TypeSymbol?,
        out parameterTypes ImmutableArray[TypeSymbol]
    ) bool {
        conventions = default(ImmutableArray[string])
        returnType = nil
        parameterTypes = default(ImmutableArray[TypeSymbol])
        if type is FunctionPointerTypeSymbol srcFp {
            if srcFp.IsManaged || !srcFp.IsUnmanagedExtended {
                return false
            }
            conventions = srcFp.UnmanagedConventions
            returnType = srcFp.ReturnType
            parameterTypes = srcFp.ParameterTypes
            return true
        }
        if type is MetadataFunctionPointerTypeSymbol metaFp {
            if metaFp.Header.IsInstance ||
                metaFp.Header.CallingConvention != SignatureCallingConvention.Unmanaged ||
                metaFp.RequiredParameterCount != metaFp.ParameterTypes.Length {
                return false
            }
            for modifier in MetadataModifiers.Of(metaFp.ReturnType) {
                if !modifier.IsRequired && !MetadataModifiers.IsCallingConvention(modifier.Type) {
                    return false
                }
            }
            let convBuilder = ImmutableArray.CreateBuilder[string](metaFp.UnmanagedConventions.Length)
            for convMod in metaFp.UnmanagedConventions {
                if !TryExtractCallConvModifierShortName(convMod, out var shortName) {
                    return false
                }
                convBuilder.Add(shortName)
            }
            let paramBuilder = ImmutableArray.CreateBuilder[TypeSymbol](metaFp.ParameterTypes.Length)
            for p in metaFp.ParameterTypes {
                for modifier in MetadataModifiers.Of(p) {
                    if !modifier.IsRequired {
                        return false
                    }
                }
                paramBuilder.Add(StripModifiers(p) ?? p)
            }
            conventions = convBuilder.MoveToImmutable()
            returnType = StripModifiers(metaFp.ReturnType) ?? metaFp.ReturnType
            parameterTypes = paramBuilder.MoveToImmutable()
            return true
        }
        return false
    }

    private func TryExtractCallConvModifierShortName(
        modifierType TypeSymbol,
        @NotNullWhen(true) out shortName string?
    ) bool {
        const prefix = "System.Runtime.CompilerServices.CallConv"
        let key = MetadataTypeKeys.Of(modifierType)
        let separator = key.IndexOf('!')
        let fullName = if separator >= 0 {
            key.Substring(separator + 1)
        } else {
            key
        }
        if fullName.StartsWith(prefix, StringComparison.Ordinal) && fullName.Length > prefix.Length {
            shortName = fullName.Substring(prefix.Length)
            return true
        }
        shortName = nil
        return false
    }

    private func SpliceMetadataValueTupleRest(constructed ConstructedMetadataTypeSymbol) ImmutableArray[TypeSymbol] {
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
        var current ConstructedMetadataTypeSymbol? = constructed
        while current != nil {
            let set = current.OwnerImageSet ?? current.Definition.Module.Set
            if current.TypeArguments.Length == 8 && set.IsWellKnown(
                current.Definition.Module,
                current.Definition.Handle,
                SpecialType.ValueTuple8
            ) {
                for var i = 0; i < 7; i++ {
                    builder.Add(current.TypeArguments[i])
                }
                let rest = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current.TypeArguments[7])
                if rest is ConstructedMetadataTypeSymbol restCon {
                    current = restCon
                } else {
                    builder.Add(current.TypeArguments[7])
                    current = nil
                }
            } else {
                for arg in current.TypeArguments {
                    builder.Add(arg)
                }
                current = nil
            }
        }
        return builder.ToImmutable()
    }

    /// Extracts the open handle-backed definition and type arguments of a constructed metadata generic.
    internal func TryGetMetadataConstructedShape(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol]
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol constructed && !constructed.TypeArguments.IsDefaultOrEmpty {
            definition = constructed.Definition
            typeArguments = constructed.TypeArguments
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        return false
    }

    /// Returns the declaration-site variance of generic parameter [`index`](paramref) on [`definition`](paramref).
    internal func GetMetadataTypeParameterVariance(definition MetadataTypeSymbol, index int32) TypeParameterVariance {
        let parameters = definition.GenericParameters
        if index < 0 || index >= parameters.Length {
            return TypeParameterVariance.None
        }
        return switch parameters[index].Variance {
            case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
            case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
            default: TypeParameterVariance.None
        }
    }

    /// Extracts the underlying integral (cref:TypeSymbol) of a source, handle-backed, or legacy enum.
    internal func TryGetEnumUnderlyingType(type TypeSymbol?, @NotNullWhen(true) out underlying TypeSymbol?) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            underlying = nil
            return false
        }
        if current is EnumSymbol enumSymbol {
            underlying = enumSymbol.UnderlyingType
            return true
        }
        let metaDef MetadataTypeSymbol? = switch current {
            case m is MetadataTypeSymbol when m.Kinds.IsEnum: m
            case c is ConstructedMetadataTypeSymbol when c.Definition.Kinds.IsEnum: c.Definition
            default: nil
        }
        if metaDef != nil {
            for field in metaDef.Fields {
                if (field.Flags & FieldAttributes.Static) == 0 {
                    let special = MetadataTypeSubstitution.TryGetSpecialType(metaDef.Module.Set, field.FieldType)
                    if TryGetBuiltInSymbolForSpecialType(special, out underlying) {
                        return true
                    }
                    underlying = field.FieldType
                    return true
                }
            }
            underlying = TypeSymbol.Int32
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) &&
            clr.GetEnumUnderlyingTypeSafe() is {} underlyingClr {
            underlying = TypeSymbol.FromClrTypeWithoutNullability(underlyingClr, NullabilityFreeReason.TypeStructure)
            return true
        }
        underlying = nil
        return false
    }

    /// Normalizes a handle-backed core-library primitive (cref:MetadataTypeSymbol) to its built-in
    /// (cref:TypeSymbol) singleton, returning [`type`](paramref) unchanged otherwise.
    internal func NormalizeBuiltInPrimitive(type TypeSymbol) TypeSymbol {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol metaType &&
            TryGetBuiltInSymbolForSpecialType(
            MetadataTypeSubstitution.TryGetSpecialType(metaType.Module.Set, metaType),
            out var builtIn
        ) {
            return builtIn
        }
        return type
    }

    /// Maps a built-in (cref:SpecialType) to its canonical (cref:TypeSymbol) singleton.
    internal func TryGetBuiltInSymbolForSpecialType(
        special SpecialType,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        symbol = switch special {
            case SpecialType.Boolean: TypeSymbol.Bool
            case SpecialType.Char: TypeSymbol.Char
            case SpecialType.SByte: TypeSymbol.Int8
            case SpecialType.Byte: TypeSymbol.UInt8
            case SpecialType.Int16: TypeSymbol.Int16
            case SpecialType.UInt16: TypeSymbol.UInt16
            case SpecialType.Int32: TypeSymbol.Int32
            case SpecialType.UInt32: TypeSymbol.UInt32
            case SpecialType.Int64: TypeSymbol.Int64
            case SpecialType.UInt64: TypeSymbol.UInt64
            case SpecialType.IntPtr: TypeSymbol.NInt
            case SpecialType.UIntPtr: TypeSymbol.NUInt
            case SpecialType.Single: TypeSymbol.Float32
            case SpecialType.Double: TypeSymbol.Float64
            case SpecialType.Decimal: TypeSymbol.Decimal
            case SpecialType.String: TypeSymbol.String
            case SpecialType.Object: TypeSymbol.Object
            case SpecialType.Void: TypeSymbol.Void
            default: nil
        }
        return symbol != nil
    }

    /// Normalizes a constant metadata default value for a handle-backed primitive or enum target without reflection.
    internal func TryNormalizeMetadataConstant(
        value object,
        target TypeSymbol,
        @NotNullWhen(true) out normalized object?
    ) bool {
        normalized = nil
        var effectiveTarget = target
        if TryGetEnumUnderlyingType(effectiveTarget, out var enumUnderlying) {
            effectiveTarget = enumUnderlying
        }
        let special = GetSpecialType(effectiveTarget)
        if special == SpecialType.None {
            return false
        }
        let convertible = if value is char ch && special != SpecialType.Char {
            cast[object](uint16(ch))
        } else if value is nint ni {
            cast[object](int64(ni))
        } else if value is nuint nui {
            cast[object](uint64(nui))
        } else {
            value
        }
        try {
            switch special {
                case SpecialType.Boolean {
                    if value is bool {
                        normalized = value
                        return true
                    }
                }
                case SpecialType.Char {
                    normalized = Convert.ToChar(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.SByte {
                    normalized = Convert.ToSByte(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Byte {
                    normalized = Convert.ToByte(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Int16 {
                    normalized = Convert.ToInt16(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.UInt16 {
                    normalized = Convert.ToUInt16(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Int32, SpecialType.IntPtr {
                    normalized = Convert.ToInt32(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.UInt32, SpecialType.UIntPtr {
                    normalized = Convert.ToUInt32(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Int64 {
                    normalized = Convert.ToInt64(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.UInt64 {
                    normalized = Convert.ToUInt64(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Single {
                    normalized = Convert.ToSingle(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Double {
                    normalized = Convert.ToDouble(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.Decimal {
                    normalized = Convert.ToDecimal(convertible, CultureInfo.InvariantCulture)
                    return true
                }
                case SpecialType.String {
                    if value is string {
                        normalized = value
                        return true
                    }
                }
                default { }
            }
        } catch (Exception) {
            normalized = nil
        }
        return false
    }

    /// Tells whether [`type`](paramref) contains an open generic type parameter anywhere in its structure.
    internal func ContainsOpenGenericParameters(type TypeSymbol?) bool ->
    ContainsOpenGenericParametersCore(type, visited: nil)

    private func ContainsOpenGenericParametersCore(type TypeSymbol?, visited HashSet[TypeSymbol]?) bool {
        let current = StripModifiers(type)
        if current == nil {
            return false
        }
        let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        if !seen.Add(current) {
            return false
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return ContainsOpenGenericParametersCore(annotatedBase, seen)
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            return ContainsOpenGenericParametersCore(platformUnderlying, seen)
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return ContainsOpenGenericParametersCore(nullableUnderlying, seen)
        }
        switch current {
            case tp is TypeParameterSymbol {
                return tp.OwnerImageSet != nil
            }
            case metaDef is MetadataTypeSymbol {
                return !metaDef.GenericParameters.IsEmpty
            }
            case constructed is ConstructedMetadataTypeSymbol {
                for arg in constructed.TypeArguments {
                    if ContainsOpenGenericParametersCore(arg, seen) {
                        return true
                    }
                }
                return false
            }
            case metaArr is MetadataArrayTypeSymbol {
                return ContainsOpenGenericParametersCore(metaArr.ElementType, seen)
            }
            case metaFp is MetadataFunctionPointerTypeSymbol {
                if ContainsOpenGenericParametersCore(metaFp.ReturnType, seen) {
                    return true
                }
                for param in metaFp.ParameterTypes {
                    if ContainsOpenGenericParametersCore(param, seen) {
                        return true
                    }
                }
                return false
            }
            case slice is SliceTypeSymbol {
                return ContainsOpenGenericParametersCore(slice.ElementType, seen)
            }
            case arr is ArrayTypeSymbol {
                return ContainsOpenGenericParametersCore(arr.ElementType, seen)
            }
            case rect is RectangularArrayTypeSymbol {
                return ContainsOpenGenericParametersCore(rect.ElementType, seen)
            }
            case ptr is PointerTypeSymbol {
                return ContainsOpenGenericParametersCore(ptr.PointeeType, seen)
            }
            case byRef is ByRefTypeSymbol {
                return ContainsOpenGenericParametersCore(byRef.PointeeType, seen)
            }
            case seq is SequenceTypeSymbol {
                return ContainsOpenGenericParametersCore(seq.ElementType, seen)
            }
            case asyncSeq is AsyncSequenceTypeSymbol {
                return ContainsOpenGenericParametersCore(asyncSeq.ElementType, seen)
            }
            case channel is ChannelTypeSymbol {
                return ContainsOpenGenericParametersCore(channel.ElementType, seen)
            }
            case map_ is MapTypeSymbol {
                return ContainsOpenGenericParametersCore(map_.KeyType, seen) ||
                    ContainsOpenGenericParametersCore(map_.ValueType, seen)
            }
            case tuple is TupleTypeSymbol {
                for elem in tuple.ElementTypes {
                    if ContainsOpenGenericParametersCore(elem, seen) {
                        return true
                    }
                }
                return false
            }
            case fn is FunctionTypeSymbol {
                if ContainsOpenGenericParametersCore(fn.ReturnType, seen) {
                    return true
                }
                for param in fn.ParameterTypes {
                    if ContainsOpenGenericParametersCore(param, seen) {
                        return true
                    }
                }
                return false
            }
            default {
                return MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) &&
                    clr.ContainsGenericParameters
            }
        }
    }

    /// Tells whether [`definition`](paramref) matches reflection type [`reflectionType`](paramref)
    /// across host and `MetadataLoadContext` load contexts using strict MVID and corelib/assembly identity
    /// (never conflating distinct homonym assemblies such as `A::N.Widget` and `B::N.Widget`).
    internal func MetadataDefinitionMatchesReflectionType(definition MetadataTypeSymbol, reflectionType Type) bool {
        if !string.Equals(definition.FullName, reflectionType.FullName, StringComparison.Ordinal) {
            return false
        }
        let module = definition.Module
        let metaMvid = module.Reader.GetGuid(module.Reader.GetModuleDefinition().Mvid)
        var reflectionMvid = Guid.Empty
        try {
            reflectionMvid = reflectionType.Module.ModuleVersionId
        } catch (Exception) { }
        let reflectionAsmName = reflectionType.Assembly.GetName().Name
        let bothCoreLib = module.IsCoreLibrary &&
            (
            string.Equals(reflectionAsmName, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(reflectionAsmName, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
                reflectionAsmName,
                "mscorlib",
                StringComparison.OrdinalIgnoreCase
            ) ||
                string.Equals(reflectionAsmName, "netstandard", StringComparison.OrdinalIgnoreCase)
        )
        if metaMvid != Guid.Empty && reflectionMvid != Guid.Empty {
            if metaMvid == reflectionMvid {
                return true
            }
            return bothCoreLib
        }
        if bothCoreLib {
            return true
        }
        return string.Equals(module.Identity.Name, reflectionAsmName, StringComparison.OrdinalIgnoreCase)
    }

    /// Tells whether [`symbol`](paramref) denotes the same runtime type as [`reflectionType`](paramref)
    /// without requiring host-AppDomain loading for `ReferenceResolver.WithReferences` handle-backed types.
    internal func SymbolMatchesReflectionType(symbol TypeSymbol?, reflectionType Type?) bool {
        if symbol == nil || reflectionType == nil {
            return false
        }
        var bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare == nil {
            return false
        }
        if TryGetValueNullableUnderlying(bare, out var symbolValueUnderlying) {
            return NullableLifting.GetValueTypeNullableUnderlyingClr(reflectionType) is {} clrValueUnderlying &&
                SymbolMatchesReflectionType(symbolValueUnderlying, clrValueUnderlying)
        }
        if NullableLifting.GetValueTypeNullableUnderlyingClr(reflectionType) != nil {
            return false
        }
        if bare.TryGetReferenceNullableUnderlying(out var refNullableUnderlying) {
            bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(refNullableUnderlying)
            if bare == nil {
                return false
            }
        }
        if bare is MetadataTypeSymbol metaDef {
            return MetadataDefinitionMatchesReflectionType(metaDef, reflectionType)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            if !reflectionType.IsGenericType || reflectionType.IsGenericTypeDefinition {
                return false
            }
            let openReflection = reflectionType.GetGenericTypeDefinition()
            if !MetadataDefinitionMatchesReflectionType(constructed.Definition, openReflection) {
                return false
            }
            let reflectionArgs = reflectionType.GetGenericArguments()
            if constructed.TypeArguments.Length != reflectionArgs.Length {
                return false
            }
            for var i = 0; i < reflectionArgs.Length; i++ {
                if !SymbolMatchesReflectionType(constructed.TypeArguments[i], reflectionArgs[i]) {
                    return false
                }
            }
            return true
        }
        if bare is MetadataArrayTypeSymbol metaArr {
            return reflectionType.IsArray && reflectionType.GetArrayRank() == 1 &&
                reflectionType.IsSZArray == metaArr.IsVector &&
                reflectionType.GetElementType() is {} elemReflection &&
                SymbolMatchesReflectionType(metaArr.ElementType, elemReflection)
        }
        if bare is SliceTypeSymbol slice {
            return reflectionType.IsSZArray && reflectionType.GetElementType() is {} sliceElemReflection &&
                SymbolMatchesReflectionType(slice.ElementType, sliceElemReflection)
        }
        if bare is ArrayTypeSymbol fixedArr {
            return reflectionType.IsSZArray && reflectionType.GetElementType() is {} fixedElemReflection &&
                SymbolMatchesReflectionType(fixedArr.ElementType, fixedElemReflection)
        }
        if bare is RectangularArrayTypeSymbol rectArr {
            return reflectionType.IsArray &&
                !reflectionType.IsSZArray &&
                reflectionType.GetArrayRank() == rectArr.Rank &&
                reflectionType.GetElementType() is {} rectElemReflection &&
                SymbolMatchesReflectionType(rectArr.ElementType, rectElemReflection)
        }
        if bare is ImportedTypeSymbol{OpenDefinition: {} openDef} imp && !imp.TypeArguments.IsDefaultOrEmpty {
            if !reflectionType.IsGenericType ||
                reflectionType.IsGenericTypeDefinition ||
                !AreSameReflectionTypeStrict(openDef, reflectionType.GetGenericTypeDefinition()) {
                return false
            }
            let reflectionArgs = reflectionType.GetGenericArguments()
            if imp.TypeArguments.Length != reflectionArgs.Length {
                return false
            }
            for var i = 0; i < reflectionArgs.Length; i++ {
                if !SymbolMatchesReflectionType(imp.TypeArguments[i], reflectionArgs[i]) {
                    return false
                }
            }
            return true
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(
            bare,
            references: nil,
            out var legacyClr,
            allowSymbolicErasure: true
        ) {
            return AreSameReflectionTypeStrict(legacyClr, reflectionType)
        }
        return false
    }

    /// Tells whether [`left`](paramref) and [`right`](paramref) denote the same type across handle-backed,
    /// built-in, and legacy representations while preserving cross-assembly MVID isolation.
    internal func AreSameTypeIdentity(left TypeSymbol?, right TypeSymbol?) bool {
        let a = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
        let b = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
        if object.ReferenceEquals(a, b) {
            return true
        }
        if a == nil || b == nil {
            return false
        }
        // Compare value-nullable wrappers before falling back to legacy CLR identity, because
        // `NullableTypeSymbol` borrows its underlying value type's `ClrType`.
        let aIsValueNullable = TryGetValueNullableUnderlying(a, out var aValueUnderlying)
        let bIsValueNullable = TryGetValueNullableUnderlying(b, out var bValueUnderlying)
        if aIsValueNullable || bIsValueNullable {
            return aIsValueNullable && bIsValueNullable && AreSameTypeIdentity(aValueUnderlying, bValueUnderlying)
        }
        let specialA = GetSpecialType(a)
        let specialB = GetSpecialType(b)
        if specialA != SpecialType.None && specialA == specialB {
            return true
        }
        if a is MetadataTypeSymbol metaA && b is MetadataTypeSymbol metaB {
            return MetadataTypeSymbolQueries.AreSameDefinition(metaA, metaB)
        }
        if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
            if !MetadataTypeSymbolQueries.AreSameDefinition(conA.Definition, conB.Definition) ||
                conA.TypeArguments.Length != conB.TypeArguments.Length {
                return false
            }
            for var i = 0; i < conA.TypeArguments.Length; i++ {
                if !AreSameTypeIdentity(conA.TypeArguments[i], conB.TypeArguments[i]) {
                    return false
                }
            }
            return true
        }
        if a is MetadataArrayTypeSymbol arrA && b is MetadataArrayTypeSymbol arrB {
            return arrA.IsVector == arrB.IsVector && AreSameTypeIdentity(arrA.ElementType, arrB.ElementType)
        }
        if a is SliceTypeSymbol sliceL && b is MetadataArrayTypeSymbol arrR && arrR.IsVector {
            return AreSameTypeIdentity(sliceL.ElementType, arrR.ElementType)
        }
        if a is MetadataArrayTypeSymbol arrL && arrL.IsVector && b is SliceTypeSymbol sliceR {
            return AreSameTypeIdentity(arrL.ElementType, sliceR.ElementType)
        }
        // Short-circuit exclusively legacy pairs before probing for a ReferenceImageSet so default
        // legacy comparisons (e.g. List[int32] -> IEnumerable[int32]) allocate zero HashSet/Stack state,
        // while enforcing strict MVID/assembly identity (never conflating A::N.Widget with B::N.Widget).
        let aIsHandle = IsHandleBackedType(a)
        let bIsHandle = IsHandleBackedType(b)
        if !aIsHandle && !bIsHandle {
            if a is ImportedTypeSymbol{OpenDefinition: {} openA} impA &&
                !impA.TypeArguments.IsDefaultOrEmpty &&
                b is ImportedTypeSymbol{OpenDefinition: {} openB} impB &&
                !impB.TypeArguments.IsDefaultOrEmpty {
                if !AreSameReflectionTypeStrict(openA, openB) ||
                    impA.TypeArguments.Length != impB.TypeArguments.Length {
                    return false
                }
                for var i = 0; i < impA.TypeArguments.Length; i++ {
                    if !AreSameTypeIdentity(impA.TypeArguments[i], impB.TypeArguments[i]) {
                        return false
                    }
                }
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var clrA) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var clrB) {
                return AreSameReflectionTypeStrict(clrA, clrB)
            }
            return false
        }
        // For mixed handle-backed + legacy reflection types, compare assembly/MVID identity directly
        // (including nested generic arguments) instead of calling NormalizeSourceLinkedType, which
        // falls back to unqualified name lookup when the legacy assembly is absent from the image set.
        if aIsHandle != bIsHandle {
            let handleSide = if aIsHandle {
                a
            } else {
                b
            }
            let legacySide = if aIsHandle {
                b
            } else {
                a
            }
            if TryCompareMixedHandleAndLegacyIdentity(handleSide, legacySide, out var mixedEqual) {
                return mixedEqual
            }
        }
        if TryGetSharedImageSetAndContext(a, b, out var set, out var context) {
            if !TryNormalizeForImageSet(set, context, a, out var normA) ||
                !TryNormalizeForImageSet(set, context, b, out var normB) {
                return false
            }
            if aIsHandle && bIsHandle {
                return MetadataAssignability.AreStructurallyEqual(set, normA, normB, context)
            }
            // Mixed handle-backed + G# structural alias (e.g. TupleTypeSymbol vs ValueTuple,
            // SequenceTypeSymbol vs IEnumerable<T>, MapTypeSymbol vs Dictionary<K, V>).
            if !MetadataTypeSymbolQueries.HasLegacyClrType(a) || !MetadataTypeSymbolQueries.HasLegacyClrType(b) {
                return MetadataAssignability.AreStructurallyEqual(set, normA, normB, context)
            }
        }
        return false
    }

    private func AreSameReflectionTypeStrict(left Type, right Type) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if left.IsGenericParameter || right.IsGenericParameter {
            if !left.IsGenericParameter || !right.IsGenericParameter {
                return false
            }
            if left.GenericParameterPosition != right.GenericParameterPosition ||
                left.IsGenericMethodParameter != right.IsGenericMethodParameter {
                return false
            }
            if left.IsGenericMethodParameter {
                let leftMethod = left.DeclaringMethod
                let rightMethod = right.DeclaringMethod
                if leftMethod == nil || rightMethod == nil || !string.Equals(
                    leftMethod.Name,
                    rightMethod.Name,
                    StringComparison.Ordinal
                ) ||
                    leftMethod.MetadataToken != rightMethod.MetadataToken {
                    return false
                }
                return leftMethod.DeclaringType is {} lmDecl &&
                    rightMethod.DeclaringType is {} rmDecl &&
                    AreSameReflectionTypeStrict(lmDecl, rmDecl)
            }
            return left.DeclaringType is {} lDecl &&
                right.DeclaringType is {} rDecl &&
                AreSameReflectionTypeStrict(lDecl, rDecl)
        }
        if left.IsByRef || right.IsByRef {
            return left.IsByRef && right.IsByRef && left.GetElementType() is {} le && right.GetElementType() is {} re &&
                AreSameReflectionTypeStrict(le, re)
        }
        if left.IsPointer || right.IsPointer {
            return left.IsPointer && right.IsPointer && left.GetElementType() is {} le &&
                right.GetElementType() is {} re && AreSameReflectionTypeStrict(le, re)
        }
        if left.IsArray || right.IsArray {
            return left.IsArray &&
                right.IsArray &&
                left.IsSZArray == right.IsSZArray &&
                left.GetArrayRank() == right.GetArrayRank() && left.GetElementType() is {} le &&
                right.GetElementType() is {} re && AreSameReflectionTypeStrict(le, re)
        }
        if left.IsConstructedGenericType || right.IsConstructedGenericType {
            if !left.IsConstructedGenericType || !right.IsConstructedGenericType {
                return false
            }
            if !AreSameReflectionTypeStrict(left.GetGenericTypeDefinition(), right.GetGenericTypeDefinition()) {
                return false
            }
            let lArgs = left.GetGenericArguments()
            let rArgs = right.GetGenericArguments()
            if lArgs.Length != rArgs.Length {
                return false
            }
            for var i = 0; i < lArgs.Length; i++ {
                if !AreSameReflectionTypeStrict(lArgs[i], rArgs[i]) {
                    return false
                }
            }
            return true
        }
        if left.FullName == nil || right.FullName == nil || !string.Equals(
            left.FullName,
            right.FullName,
            StringComparison.Ordinal
        ) {
            return false
        }
        var leftMvid = Guid.Empty
        var rightMvid = Guid.Empty
        try {
            leftMvid = left.Module.ModuleVersionId
            rightMvid = right.Module.ModuleVersionId
        } catch (Exception) { }
        let leftAsm = left.Assembly.GetName().Name
        let rightAsm = right.Assembly.GetName().Name
        let bothCoreLib = IsCoreLibraryAssemblyName(leftAsm) && IsCoreLibraryAssemblyName(rightAsm)
        if leftMvid != Guid.Empty && rightMvid != Guid.Empty {
            if leftMvid == rightMvid {
                return true
            }
            return bothCoreLib
        }
        if bothCoreLib {
            return true
        }
        return string.Equals(leftAsm, rightAsm, StringComparison.OrdinalIgnoreCase)
    }

    private func TryCompareMixedHandleAndLegacyIdentity(
        handleSide TypeSymbol,
        legacySide TypeSymbol,
        out equal bool
    ) bool {
        equal = false
        if legacySide is SequenceTypeSymbol ||
            legacySide is AsyncSequenceTypeSymbol ||
            legacySide is MapTypeSymbol ||
            legacySide is ChannelTypeSymbol ||
            legacySide is TupleTypeSymbol ||
            legacySide is SliceTypeSymbol {
            return false
        }
        if handleSide is MetadataTypeSymbol metaDef {
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(legacySide, out var legacyClr) {
                equal = !legacyClr.IsConstructedGenericType &&
                    !legacyClr.IsArray &&
                    !legacyClr.IsPointer &&
                    !legacyClr.IsByRef &&
                    MetadataDefinitionMatchesReflectionType(metaDef, legacyClr)
                return true
            }
            return false
        }
        if handleSide is ConstructedMetadataTypeSymbol metaCon {
            if legacySide is ImportedTypeSymbol{OpenDefinition: {} openDef} imp && !imp.TypeArguments.IsDefaultOrEmpty {
                if !MetadataDefinitionMatchesReflectionType(metaCon.Definition, openDef) ||
                    metaCon.TypeArguments.Length != imp.TypeArguments.Length {
                    equal = false
                    return true
                }
                for var i = 0; i < metaCon.TypeArguments.Length; i++ {
                    if !AreSameTypeIdentity(metaCon.TypeArguments[i], imp.TypeArguments[i]) {
                        equal = false
                        return true
                    }
                }
                equal = true
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(legacySide, out var legacyClr) {
                if !legacyClr.IsConstructedGenericType {
                    equal = false
                    return true
                }
                if !MetadataDefinitionMatchesReflectionType(metaCon.Definition, legacyClr.GetGenericTypeDefinition()) {
                    equal = false
                    return true
                }
                let clrArgs = legacyClr.GetGenericArguments()
                if metaCon.TypeArguments.Length != clrArgs.Length {
                    equal = false
                    return true
                }
                for var i = 0; i < clrArgs.Length; i++ {
                    if !SymbolMatchesReflectionType(metaCon.TypeArguments[i], clrArgs[i]) {
                        equal = false
                        return true
                    }
                }
                equal = true
                return true
            }
            return false
        }
        if handleSide is MetadataArrayTypeSymbol metaArr {
            if legacySide is RectangularArrayTypeSymbol rect {
                equal = !metaArr.IsVector &&
                    rect.Rank == 1 &&
                    AreSameTypeIdentity(metaArr.ElementType, rect.ElementType)
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(legacySide, out var arrClr) {
                equal = arrClr.IsArray && metaArr.IsVector == arrClr.IsSZArray && arrClr.GetArrayRank() == 1 &&
                    SymbolMatchesReflectionType(metaArr.ElementType, arrClr.GetElementType())
                return true
            }
            return false
        }
        return false
    }

    /// Resolves the handle-backed generic definition of a legacy or structural-alias target
    /// (such as `sequence[T]`, `async sequence[T]`, `map[K, V]`, or `ImportedTypeSymbol(IList[T])`)
    /// so callers can traverse metadata hierarchies while keeping the caller's exact `targetArguments`.
    internal func TryResolveMetadataDefinitionForTarget(
        set ReferenceImageSet,
        context CompilationImportContext,
        target TypeSymbol,
        @NotNullWhen(true) out definition MetadataTypeSymbol?
    ) bool {
        definition = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(target.StripReferenceNullability(deep: false))
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol directCon {
            definition = directCon.Definition
            return true
        }
        if !TryNormalizeForImageSet(set, context, bare, out var verifiedBare) {
            return false
        }
        if verifiedBare is ConstructedMetadataTypeSymbol normCon {
            definition = normCon.Definition
            return true
        }
        if MetadataTypeSubstitution.TryProjectToMetadataShape(set, verifiedBare, out var projected, context) &&
            projected is ConstructedMetadataTypeSymbol projCon {
            definition = projCon.Definition
            return true
        }
        return false
    }

    /// Tells whether [`source`](paramref) is nominally assignable to [`target`](paramref) using handle-backed
    /// metadata (base chain + transitive interface closure + MVID-aware identity, without nullable lifting).
    internal func IsMetadataAssignableTo(source TypeSymbol, target TypeSymbol) bool {
        if !TryGetSharedImageSetAndContext(source, target, out var set, out var context) {
            return false
        }
        if !TryNormalizeForImageSet(set, context, source, out var normalizedSource) ||
            !TryNormalizeForImageSet(set, context, target, out var normalizedTarget) {
            return false
        }
        return MetadataAssignability.IsAssignableTo(
            set,
            normalizedSource,
            normalizedTarget,
            context,
            allowNullableLift: false
        )
    }

    private class NormalizationState {
        internal let Active HashSet[TypeSymbol] = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        internal let Memo Dictionary[TypeSymbol, (Ok bool, Result TypeSymbol)] = Dictionary[
            TypeSymbol,
            (Ok bool, Result TypeSymbol)
        ](ReferenceEqualityComparer.Instance)
    }

    private func MaterializeAnnotatedTypeForNormalization(type TypeSymbol) TypeSymbol {
        if type.HasNullabilityAnnotation && MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var annotatedClr) &&
            annotatedClr.IsArray &&
            annotatedClr.GetElementType() is {} elemClr && type.TryGetAnnotatedTypeArgumentForClrType(
            elemClr,
            out var annotatedElem
        ) {
            if annotatedClr.IsSZArray {
                return SliceTypeSymbol.Get(annotatedElem)
            }
            let rank = annotatedClr.GetArrayRank()
            if rank == 1 {
                return MemberLookup.ConstructRankOneNonSzArray(annotatedElem, annotatedClr)
            }
            return RectangularArrayTypeSymbol.Get(annotatedElem, rank)
        }
        if MemberLookup.GetProjectionReceiverImportedType(type) is {} projectedReceiver {
            return projectedReceiver
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return annotatedBase
        }
        return type
    }

    private func TryNormalizeForImageSet(
        set ReferenceImageSet,
        context CompilationImportContext,
        type TypeSymbol,
        out normalized TypeSymbol
    ) bool {
        return TryNormalizeForImageSetCore(set, context, type, NormalizationState(), out normalized)
    }

    private func TryNormalizeForImageSetCore(
        set ReferenceImageSet,
        context CompilationImportContext,
        type TypeSymbol,
        visited NormalizationState,
        out normalized TypeSymbol
    ) bool {
        if visited.Memo.TryGetValue(type, out var cached) {
            normalized = cached.Result
            return cached.Ok
        }
        if !visited.Active.Add(type) {
            normalized = type
            return true
        }
        var ok = true
        var result TypeSymbol = type
        try {
            ok = TryNormalizeForImageSetUncached(set, context, type, visited, out result)
        } finally {
            visited.Active.Remove(type)
        }
        visited.Memo[type] = (ok, result)
        normalized = result
        return ok
    }

    private func TryNormalizeForImageSetUncached(
        set ReferenceImageSet,
        context CompilationImportContext,
        type TypeSymbol,
        visited NormalizationState,
        out normalized TypeSymbol
    ) bool {
        if type is MetadataModifiedTypeSymbol modSym {
            if !TryNormalizeForImageSetCore(set, context, modSym.Unmodified, visited, out var normUnmod) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normUnmod, modSym.Unmodified) {
                type
            } else {
                context.GetModified(normUnmod, modSym.Modifiers)
            }
            return true
        }
        if type.TryGetPlatformUnderlying(out var platInner) {
            if !TryNormalizeForImageSetCore(set, context, platInner, visited, out var normPlatInner) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normPlatInner, platInner) {
                type
            } else {
                PlatformTypeSymbol.Get(normPlatInner)
            }
            return true
        }
        if type.TryGetReferenceNullableUnderlying(out var refNullInner) {
            if !TryNormalizeForImageSetCore(set, context, refNullInner, visited, out var normRefNullInner) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normRefNullInner, refNullInner) {
                type
            } else {
                NullableTypeSymbol.Get(normRefNullInner)
            }
            return true
        }
        if type.IsStatedNullable && type.TryGetValueNullableUnderlying(out var valNullInner) {
            if !TryNormalizeForImageSetCore(set, context, valNullInner, visited, out var normValNullInner) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normValNullInner, valNullInner) {
                type
            } else {
                NullableTypeSymbol.Get(normValNullInner)
            }
            return true
        }
        if type.TryGetNullabilityAnnotationBase(out _) {
            let materialized = MaterializeAnnotatedTypeForNormalization(type)
            return TryNormalizeForImageSetCore(set, context, materialized, visited, out normalized)
        }
        if type is ImportedTypeSymbol imp {
            if !TryNormalizeImportedOwnerVerified(set, context, imp, visited, out var verified) {
                normalized = type
                return false
            }
            normalized = verified
            return true
        }
        if type is ConstructedMetadataTypeSymbol metaCon {
            var changed = false
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](metaCon.TypeArguments.Length)
            for arg in metaCon.TypeArguments {
                if !TryNormalizeForImageSetCore(set, context, arg, visited, out var normArg) {
                    normalized = type
                    return false
                }
                if !object.ReferenceEquals(normArg, arg) {
                    changed = true
                }
                builder.Add(normArg)
            }
            normalized = if changed {
                context.GetConstructed(metaCon.Definition, builder.MoveToImmutable())
            } else {
                type
            }
            return true
        }
        if type is MetadataArrayTypeSymbol metaArr {
            if !TryNormalizeForImageSetCore(set, context, metaArr.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, metaArr.ElementType) {
                type
            } else if metaArr.IsVector {
                context.GetArray(normElem)
            } else {
                context.GetNonVectorArray(normElem)
            }
            return true
        }
        if type is SliceTypeSymbol slice {
            if !TryNormalizeForImageSetCore(set, context, slice.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, slice.ElementType) {
                type
            } else {
                SliceTypeSymbol.Get(normElem)
            }
            return true
        }
        if type is ArrayTypeSymbol fixedArr {
            if !TryNormalizeForImageSetCore(set, context, fixedArr.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, fixedArr.ElementType) {
                type
            } else {
                ArrayTypeSymbol.Get(normElem, fixedArr.Length)
            }
            return true
        }
        if type is RectangularArrayTypeSymbol rectArr {
            if !TryNormalizeForImageSetCore(set, context, rectArr.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, rectArr.ElementType) {
                type
            } else {
                RectangularArrayTypeSymbol.Get(normElem, rectArr.Rank)
            }
            return true
        }
        if type is SequenceTypeSymbol seq {
            if !TryNormalizeForImageSetCore(set, context, seq.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, seq.ElementType) {
                type
            } else {
                SequenceTypeSymbol.Get(normElem)
            }
            return true
        }
        if type is AsyncSequenceTypeSymbol asyncSeq {
            if !TryNormalizeForImageSetCore(set, context, asyncSeq.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, asyncSeq.ElementType) {
                type
            } else {
                AsyncSequenceTypeSymbol.Get(normElem)
            }
            return true
        }
        if type is MapTypeSymbol mapSym {
            if !TryNormalizeForImageSetCore(set, context, mapSym.KeyType, visited, out var normKey) ||
                !TryNormalizeForImageSetCore(set, context, mapSym.ValueType, visited, out var normVal) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normKey, mapSym.KeyType) && object.ReferenceEquals(
                normVal,
                mapSym.ValueType
            ) {
                type
            } else {
                MapTypeSymbol.Get(normKey, normVal)
            }
            return true
        }
        if type is ChannelTypeSymbol ch {
            if !TryNormalizeForImageSetCore(set, context, ch.ElementType, visited, out var normElem) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normElem, ch.ElementType) {
                type
            } else {
                ChannelTypeSymbol.Get(normElem, ch.Direction)
            }
            return true
        }
        if type is TupleTypeSymbol tuple {
            var changed = false
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
            for elem in tuple.ElementTypes {
                if !TryNormalizeForImageSetCore(set, context, elem, visited, out var normElem) {
                    normalized = type
                    return false
                }
                if !object.ReferenceEquals(normElem, elem) {
                    changed = true
                }
                builder.Add(normElem)
            }
            normalized = if changed {
                TupleTypeSymbol.Get(builder.MoveToImmutable(), tuple.ElementNames)
            } else {
                type
            }
            return true
        }
        if type is ByRefTypeSymbol byRef {
            if !TryNormalizeForImageSetCore(set, context, byRef.PointeeType, visited, out var normPointee) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normPointee, byRef.PointeeType) {
                type
            } else {
                ByRefTypeSymbol.Get(normPointee)
            }
            return true
        }
        if type is PointerTypeSymbol ptr {
            if !TryNormalizeForImageSetCore(set, context, ptr.PointeeType, visited, out var normPointee) {
                normalized = type
                return false
            }
            normalized = if object.ReferenceEquals(normPointee, ptr.PointeeType) {
                type
            } else {
                PointerTypeSymbol.Get(normPointee)
            }
            return true
        }
        if type is FunctionTypeSymbol fn {
            for pt in fn.ParameterTypes {
                if !TryNormalizeForImageSetCore(set, context, pt, visited, out _) {
                    normalized = type
                    return false
                }
            }
            if !TryNormalizeForImageSetCore(set, context, fn.ReturnType, visited, out _) {
                normalized = type
                return false
            }
            normalized = type
            return true
        }
        if type is MetadataFunctionPointerTypeSymbol metaFp {
            for pt in metaFp.ParameterTypes {
                if !TryNormalizeForImageSetCore(set, context, pt, visited, out _) {
                    normalized = type
                    return false
                }
            }
            if !TryNormalizeForImageSetCore(set, context, metaFp.ReturnType, visited, out _) {
                normalized = type
                return false
            }
            normalized = type
            return true
        }
        if type is FunctionPointerTypeSymbol fp {
            for pt in fp.ParameterTypes {
                if !TryNormalizeForImageSetCore(set, context, pt, visited, out _) {
                    normalized = type
                    return false
                }
            }
            if !TryNormalizeForImageSetCore(set, context, fp.ReturnType, visited, out _) {
                normalized = type
                return false
            }
            normalized = type
            return true
        }
        // Verify raw imported base, interface, and constraint links carried by source symbols
        // so a missing-assembly legacy `B::N.IFoo` cannot be remapped to homonymous `A::N.IFoo`.
        if type is StructSymbol srcStruct {
            if srcStruct.ImportedBaseType is {} impBase &&
                !TryNormalizeForImageSetCore(set, context, impBase, visited, out _) {
                normalized = type
                return false
            }
            if srcStruct.BaseClass is {} baseClass &&
                !TryNormalizeForImageSetCore(set, context, baseClass, visited, out _) {
                normalized = type
                return false
            }
            if !srcStruct.ImplementedClrInterfaces.IsDefaultOrEmpty {
                for clrIface in srcStruct.ImplementedClrInterfaces {
                    if !TryNormalizeForImageSetCore(set, context, clrIface, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            if !srcStruct.Interfaces.IsDefaultOrEmpty {
                for srcIface in srcStruct.Interfaces {
                    if !TryNormalizeForImageSetCore(set, context, srcIface, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            if !srcStruct.ConstructedTypeArguments.IsDefaultOrEmpty {
                for arg in srcStruct.ConstructedTypeArguments {
                    if !TryNormalizeForImageSetCore(set, context, arg, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            normalized = type
            return true
        }
        if type is InterfaceSymbol srcIface {
            if !srcIface.BaseClrInterfaces.IsDefaultOrEmpty {
                for baseClrIface in srcIface.BaseClrInterfaces {
                    if !TryNormalizeForImageSetCore(set, context, baseClrIface, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            if !srcIface.BaseInterfaces.IsDefaultOrEmpty {
                for baseIface in srcIface.BaseInterfaces {
                    if !TryNormalizeForImageSetCore(set, context, baseIface, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            if !srcIface.ConstructedTypeArguments.IsDefaultOrEmpty {
                for arg in srcIface.ConstructedTypeArguments {
                    if !TryNormalizeForImageSetCore(set, context, arg, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            normalized = type
            return true
        }
        if type is TypeParameterSymbol srcTp {
            if srcTp.ClassConstraint is {} classConstraint &&
                !TryNormalizeForImageSetCore(set, context, classConstraint, visited, out _) {
                normalized = type
                return false
            }
            if srcTp.InterfaceConstraint is {} ifaceConstraint &&
                !TryNormalizeForImageSetCore(set, context, ifaceConstraint, visited, out _) {
                normalized = type
                return false
            }
            if srcTp.ClrInterfaceConstraint is {} clrIfaceConstraint &&
                !TryNormalizeForImageSetCore(set, context, clrIfaceConstraint, visited, out _) {
                normalized = type
                return false
            }
            if !srcTp.MetadataConstraintTypes.IsDefaultOrEmpty {
                for constraintType in srcTp.MetadataConstraintTypes {
                    if !TryNormalizeForImageSetCore(set, context, constraintType, visited, out _) {
                        normalized = type
                        return false
                    }
                }
            }
            normalized = type
            return true
        }
        normalized = type
        return true
    }

    private func TryNormalizeImportedOwnerVerified(
        set ReferenceImageSet,
        context CompilationImportContext,
        importedOwner ImportedTypeSymbol,
        visited NormalizationState,
        out normalized TypeSymbol
    ) bool {
        let _ = MetadataTypeSymbolQueries.TryGetLegacyClrType(importedOwner, out var ownerClr)
        // Verify legacy `System.Nullable<T>` before calling `NormalizeSourceLinkedType` so a missing-assembly
        // `Nullable<B::N.Widget>` cannot silently fall back to `Nullable<A::N.Widget>` by unqualified name.
        if ownerClr != nil && NullableLifting.GetValueTypeNullableUnderlyingClr(ownerClr) is {} nullableElemClr {
            if !importedOwner.TypeArguments.IsDefaultOrEmpty && importedOwner.TypeArguments.Length == 1 {
                if !TryNormalizeForImageSetCore(
                    set,
                    context,
                    importedOwner.TypeArguments[0],
                    visited,
                    out var normUnderlying
                ) {
                    normalized = importedOwner
                    return false
                }
                normalized = NullableTypeSymbol.Get(normUnderlying)
                return true
            }
            let nullableCandidate = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, importedOwner, context)
            if TryGetValueNullableUnderlying(nullableCandidate, out var candidateInner) &&
                SymbolMatchesReflectionType(candidateInner, nullableElemClr) {
                normalized = nullableCandidate
                return true
            }
            normalized = importedOwner
            return false
        }
        // Check array shapes BEFORE generic-owner lookup so `ConstructRankOneNonSzArray`
        // (retaining its element in `TypeArguments` with `OpenDefinition == nil`) normalizes cleanly.
        if ownerClr != nil && ownerClr.IsArray {
            if !importedOwner.TypeArguments.IsDefaultOrEmpty && importedOwner.TypeArguments.Length == 1 {
                if !TryNormalizeForImageSetCore(
                    set,
                    context,
                    importedOwner.TypeArguments[0],
                    visited,
                    out var normElem
                ) {
                    normalized = importedOwner
                    return false
                }
                if ownerClr.IsSZArray {
                    normalized = context.GetArray(normElem)
                } else if ownerClr.GetArrayRank() == 1 {
                    normalized = context.GetNonVectorArray(normElem)
                } else {
                    normalized = RectangularArrayTypeSymbol.Get(normElem, ownerClr.GetArrayRank())
                }
                return true
            }
            let elemClr = ownerClr.GetElementType()
            if elemClr == nil {
                normalized = importedOwner
                return false
            }
            let arrayCandidate = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, importedOwner, context)
            if arrayCandidate is MetadataArrayTypeSymbol normArr {
                if ownerClr.GetArrayRank() != 1 ||
                    ownerClr.IsSZArray != normArr.IsVector ||
                    !SymbolMatchesReflectionType(normArr.ElementType, elemClr) {
                    normalized = importedOwner
                    return false
                }
                normalized = normArr
                return true
            }
            if arrayCandidate is RectangularArrayTypeSymbol normRect {
                if ownerClr.IsSZArray || ownerClr.GetArrayRank() != normRect.Rank ||
                    !SymbolMatchesReflectionType(normRect.ElementType, elemClr) {
                    normalized = importedOwner
                    return false
                }
                normalized = normRect
                return true
            }
            normalized = importedOwner
            return false
        }
        let candidate = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, importedOwner, context)
        if ownerClr != nil && (ownerClr.IsPointer || ownerClr.IsByRef) {
            let elemClr = ownerClr.GetElementType()
            if elemClr == nil {
                normalized = importedOwner
                return false
            }
            if ownerClr.IsPointer &&
                candidate is PointerTypeSymbol normPtr &&
                SymbolMatchesReflectionType(normPtr.PointeeType, elemClr) {
                normalized = normPtr
                return true
            }
            if ownerClr.IsByRef &&
                candidate is ByRefTypeSymbol normByRef &&
                SymbolMatchesReflectionType(normByRef.PointeeType, elemClr) {
                normalized = normByRef
                return true
            }
            normalized = importedOwner
            return false
        }
        let reflectionDef Type? = if importedOwner.OpenDefinition != nil {
            importedOwner.OpenDefinition
        } else if ownerClr != nil {
            if ownerClr.IsConstructedGenericType {
                ownerClr.GetGenericTypeDefinition()
            } else {
                ownerClr
            }
        } else {
            nil
        }
        if candidate is MetadataTypeSymbol normMeta {
            if reflectionDef != nil && !MetadataDefinitionMatchesReflectionType(normMeta, reflectionDef) {
                normalized = importedOwner
                return false
            }
            normalized = normMeta
            return true
        }
        if candidate is ConstructedMetadataTypeSymbol normCon {
            if reflectionDef != nil && !MetadataDefinitionMatchesReflectionType(normCon.Definition, reflectionDef) {
                normalized = importedOwner
                return false
            }
            if !importedOwner.TypeArguments.IsDefaultOrEmpty &&
                importedOwner.TypeArguments.Length == normCon.TypeArguments.Length {
                let verifiedArgs = ImmutableArray.CreateBuilder[TypeSymbol](importedOwner.TypeArguments.Length)
                for arg in importedOwner.TypeArguments {
                    if !TryNormalizeForImageSetCore(set, context, arg, visited, out var verifiedArg) {
                        normalized = importedOwner
                        return false
                    }
                    verifiedArgs.Add(verifiedArg)
                }
                normalized = context.GetConstructed(normCon.Definition, verifiedArgs.MoveToImmutable())
                return true
            }
            if ownerClr != nil && ownerClr.IsConstructedGenericType {
                let clrArgs = ownerClr.GetGenericArguments()
                if clrArgs.Length != normCon.TypeArguments.Length {
                    normalized = importedOwner
                    return false
                }
                for var i = 0; i < clrArgs.Length; i++ {
                    if !SymbolMatchesReflectionType(normCon.TypeArguments[i], clrArgs[i]) {
                        normalized = importedOwner
                        return false
                    }
                }
            }
            normalized = normCon
            return true
        }
        // Fail closed when a legacy `ImportedTypeSymbol` could not be resolved to a verified
        // handle-backed symbol in `set` (e.g. its declaring assembly is absent from `set`).
        if candidate is ImportedTypeSymbol || (ownerClr != nil && !SymbolMatchesReflectionType(candidate, ownerClr)) {
            normalized = importedOwner
            return false
        }
        normalized = candidate
        return true
    }

    /// Enumerates all substituted generic argument vectors of [`targetDefinition`](paramref) reachable from
    /// [`source`](paramref) along its base-class chain and transitive interface closure in deterministic order.
    internal func EnumerateMetadataSupertypeArguments(source TypeSymbol, targetDefinition MetadataTypeSymbol) List[
        ImmutableArray[TypeSymbol]
    ] {
        let results = List[ImmutableArray[TypeSymbol]]()
        if !TryGetSharedImageSetAndContext(source, targetDefinition, out var set, out var context) {
            return results
        }
        // Materialize annotated legacy generic/array elements (e.g. `List<string?>` or `string?[]`)
        // BEFORE stripping annotation wrappers, and fail closed if any legacy type or nested
        // element/argument cannot be verified against `set` (MVID/assembly identity).
        let strippedSource = StripModifiers(source) ?? source
        let candidateSource = if strippedSource.HasNullabilityAnnotation {
            MaterializeAnnotatedTypeForNormalization(strippedSource)
        } else if MemberLookup.GetProjectionReceiverImportedType(strippedSource) is {} projectedReceiver {
            cast[TypeSymbol](projectedReceiver)
        } else {
            MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        }
        if candidateSource == nil || !TryNormalizeForImageSet(set, context, candidateSource, out var bareSource) {
            return results
        }
        // Preserve direct alias element contracts for sequence/async-sequence before projecting.
        if bareSource is SequenceTypeSymbol seqSource && IsCoreLibrarySymbol(targetDefinition) && string.Equals(
            targetDefinition.FullName,
            "System.Collections.Generic.IEnumerable`1",
            StringComparison.Ordinal
        ) {
            results.Add(ImmutableArray.Create(seqSource.ElementType))
            return results
        }
        if bareSource is AsyncSequenceTypeSymbol asyncSeqSource &&
            IsCoreLibrarySymbol(targetDefinition) &&
            string.Equals(
            targetDefinition.FullName,
            "System.Collections.Generic.IAsyncEnumerable`1",
            StringComparison.Ordinal
        ) {
            results.Add(ImmutableArray.Create(asyncSeqSource.ElementType))
            return results
        }
        // Project G# structural aliases (seq[T], async seq[T], map[K, V], chan[T], etc.) onto their
        // canonical metadata constructions while preserving symbolic type arguments and nullability contracts.
        let effectiveSource = if MetadataTypeSubstitution.TryProjectToMetadataShape(
            set,
            bareSource,
            out var projectedSource,
            context
        ) &&
            projectedSource != nil {
            projectedSource
        } else {
            bareSource
        }
        // Check self + base-class chain, applying declared `[Nullable]` / `[NullableContext]`
        // annotations on every inheritance edge (`TypeDef` for base types, `InterfaceImpl` for
        // interfaces) so e.g. `Rows<T> : List<string?>` and `IStrings : IEnumerable<string?>`
        // preserve their nullable element contracts (#4321).
        let visitedBases = List[TypeSymbol]()
        var current TypeSymbol? = effectiveSource
        while current != nil {
            var unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if unwrapped == nil {
                break
            }
            if unwrapped is ImportedTypeSymbol {
                if !TryNormalizeForImageSet(set, context, unwrapped, out var verifiedLevel) {
                    break
                }
                unwrapped = verifiedLevel
            }
            var alreadyVisited = false
            for seen in visitedBases {
                if MetadataAssignability.AreStructurallyEqual(set, seen, unwrapped, context) {
                    alreadyVisited = true
                    break
                }
            }
            if alreadyVisited {
                break
            }
            visitedBases.Add(unwrapped)
            if unwrapped is ConstructedMetadataTypeSymbol con && MetadataTypeSymbolQueries.AreSameDefinition(
                con.Definition,
                targetDefinition
            ) {
                results.Add(con.TypeArguments)
            }
            if unwrapped is MetadataTypeSymbol || unwrapped is ConstructedMetadataTypeSymbol {
                current = GetAnnotatedSubstitutedBaseType(set, unwrapped, context)
            } else if unwrapped is StructSymbol sourceStruct {
                current = sourceStruct.BaseClass ?? sourceStruct.ImportedBaseType
            } else {
                break
            }
        }
        // Check transitive interface closure when target is an interface, preserving declared
        // nullability on every `InterfaceImpl` row along the hierarchy.
        if targetDefinition.IsInterface {
            let visitedIfaces = List[TypeSymbol]()
            let queue = Queue[TypeSymbol]()
            for level in visitedBases {
                queue.Enqueue(level)
            }
            while queue.Count > 0 {
                let node = queue.Dequeue()
                let directIfaces = GetAnnotatedSubstitutedDirectInterfaces(set, node, context)
                for iface in directIfaces {
                    var unwrappedIface = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(iface)
                    if unwrappedIface == nil {
                        continue
                    }
                    if unwrappedIface is ImportedTypeSymbol {
                        if !TryNormalizeForImageSet(set, context, unwrappedIface, out var verifiedIface) {
                            continue
                        }
                        unwrappedIface = verifiedIface
                    }
                    var seenIface = false
                    for prev in visitedIfaces {
                        if MetadataAssignability.AreStructurallyEqual(set, prev, unwrappedIface, context) &&
                            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(prev, unwrappedIface) &&
                            HaveMatchingTopLevelArgNullability(prev, unwrappedIface) {
                            seenIface = true
                            break
                        }
                    }
                    if seenIface {
                        continue
                    }
                    visitedIfaces.Add(unwrappedIface)
                    if unwrappedIface is ConstructedMetadataTypeSymbol conIface &&
                        MetadataTypeSymbolQueries.AreSameDefinition(conIface.Definition, targetDefinition) {
                        results.Add(conIface.TypeArguments)
                    }
                    queue.Enqueue(unwrappedIface)
                }
            }
        }
        return results
    }

    private func HaveMatchingTopLevelArgNullability(left TypeSymbol, right TypeSymbol) bool {
        if left is ConstructedMetadataTypeSymbol lCon && right is ConstructedMetadataTypeSymbol rCon {
            if lCon.TypeArguments.Length != rCon.TypeArguments.Length {
                return false
            }
            for var i = 0; i < lCon.TypeArguments.Length; i++ {
                if lCon.TypeArguments[i].ReferenceNullability != rCon.TypeArguments[i].ReferenceNullability ||
                    !HaveMatchingTopLevelArgNullability(lCon.TypeArguments[i], rCon.TypeArguments[i]) {
                    return false
                }
            }
        }
        return true
    }

    private func GetAnnotatedSubstitutedBaseType(
        set ReferenceImageSet,
        owner TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol? {
        var def MetadataTypeSymbol? = nil
        var typeArgs = ImmutableArray[TypeSymbol].Empty
        if owner is MetadataTypeSymbol md {
            def = md
        } else if owner is ConstructedMetadataTypeSymbol con {
            def = con.Definition
            typeArgs = con.TypeArguments
        } else {
            return nil
        }
        let rawBase = def.BaseType
        if rawBase == nil || rawBase is MissingTypeSymbol {
            return nil
        }
        let holders = MetadataNullability.ContextHolders(def.Module, default(EntityHandle), def.Handle)
        let baseFlags = MetadataNullability.ReadFlags(def.Module, def.Handle, holders)
        let typeMap = MetadataTypeMap.ForType(def, typeArgs)
        return MetadataNullability
            .ApplyPositionSubstituted(set, rawBase, baseFlags, typeMap, liftNullDefault: false, context)
            .StripTopLevelPlatform()
            .StripTopLevelReferenceNullability()
    }

    private func GetAnnotatedSubstitutedDirectInterfaces(
        set ReferenceImageSet,
        owner TypeSymbol,
        context CompilationImportContext
    ) List[TypeSymbol] {
        let result = List[TypeSymbol]()
        if owner is MetadataTypeSymbol || owner is ConstructedMetadataTypeSymbol {
            var def MetadataTypeSymbol
            var typeArgs = ImmutableArray[TypeSymbol].Empty
            if owner is MetadataTypeSymbol md {
                def = md
            } else {
                let con = cast[ConstructedMetadataTypeSymbol](owner)
                def = con.Definition
                typeArgs = con.TypeArguments
            }
            let directIfaces = def.Interfaces
            if directIfaces.IsEmpty {
                return result
            }
            let module = def.Module
            let implHandles = module.Reader.GetTypeDefinition(def.Handle).GetInterfaceImplementations()
            let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), def.Handle)
            let typeMap = MetadataTypeMap.ForType(def, typeArgs)
            var idx = 0
            for implHandle in implHandles {
                if idx >= directIfaces.Length {
                    break
                }
                let rawIface = directIfaces[idx]
                idx++
                if rawIface is MissingTypeSymbol {
                    continue
                }
                let ifaceFlags = MetadataNullability.ReadFlags(module, implHandle, holders)
                let applied = MetadataNullability
                    .ApplyPositionSubstituted(set, rawIface, ifaceFlags, typeMap, liftNullDefault: false, context)
                    .StripTopLevelPlatform()
                    .StripTopLevelReferenceNullability()
                result.Add(applied)
            }
            return result
        }
        if owner is StructSymbol srcStruct {
            if !srcStruct.Interfaces.IsDefaultOrEmpty {
                for si in srcStruct.Interfaces {
                    result.Add(si)
                }
            }
            if !srcStruct.ImplementedClrInterfaces.IsDefaultOrEmpty {
                for ci in srcStruct.ImplementedClrInterfaces {
                    result.Add(ci)
                }
            }
            return result
        }
        if owner is InterfaceSymbol srcIface {
            if !srcIface.BaseInterfaces.IsDefaultOrEmpty {
                for bi in srcIface.BaseInterfaces {
                    result.Add(bi)
                }
            }
            if !srcIface.BaseClrInterfaces.IsDefaultOrEmpty {
                for bci in srcIface.BaseClrInterfaces {
                    result.Add(bci)
                }
            }
            return result
        }
        if owner is MetadataArrayTypeSymbol ||
            owner is SliceTypeSymbol ||
            owner is ArrayTypeSymbol ||
            owner is RectangularArrayTypeSymbol {
            for arrIface in MetadataAssignability.GetAllInterfaces(set, owner, context) {
                result.Add(arrIface)
            }
        }
        return result
    }

    /// Extracts the `Invoke` signature and parameter/return `RefKind`s of a handle-backed delegate symbol.
    internal func TryGetMetadataDelegateSignature(
        delegateType TypeSymbol?,
        out parameters ImmutableArray[MetadataParameter],
        @NotNullWhen(true) out returnType TypeSymbol?,
        out parameterRefKinds ImmutableArray[RefKind],
        out returnRefKind RefKind
    ) bool {
        parameters = ImmutableArray[MetadataParameter].Empty
        returnType = nil
        parameterRefKinds = ImmutableArray[RefKind].Empty
        returnRefKind = RefKind.None

        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(delegateType)
        var def MetadataTypeSymbol? = nil
        var typeArgs = ImmutableArray[TypeSymbol].Empty
        var context CompilationImportContext? = nil
        if bare is MetadataTypeSymbol metaDef && metaDef.Kinds.IsDelegate {
            def = metaDef
            context = CompilationImportContext(metaDef.Module.Set)
        } else if bare is ConstructedMetadataTypeSymbol con && con.Definition.Kinds.IsDelegate {
            def = con.Definition
            typeArgs = con.TypeArguments
            context = MetadataTypeSymbolQueries.GetOrCreateImportContext(
                con.OwnerImageSet ?? con.Definition.Module.Set,
                con
            )
        } else {
            return false
        }

        var invoke MetadataMethodSymbol? = nil
        for candidate in def.GetMethods("Invoke") {
            if candidate.Signature.HasThis {
                invoke = candidate
                break
            }
        }
        if invoke == nil {
            return false
        }

        let (appliedReturn, appliedParams) = MetadataNullability.ApplyMethodSignature(invoke, typeArgs, context)
        let module = invoke.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(invoke.Handle)
        var returnParamHandle = default(ParameterHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnParamHandle = handle
                break
            }
        }

        let rawReturn = StripModifiers(appliedReturn)
        if rawReturn is ByRefTypeSymbol byRefRet {
            let hasRequiredInModifier = HasRequiredInModifier(appliedReturn) ||
                HasRequiredInModifier(byRefRet.PointeeType)
            let isReadOnlyReturn = hasRequiredInModifier ||
                (
                !returnParamHandle.IsNil && MetadataAttributes.HasAttribute(
                    reader,
                    returnParamHandle,
                    MetadataAttributes.CompilerServicesNamespace,
                    MetadataAttributes.IsReadOnlyName
                )
            )
            returnRefKind = if isReadOnlyReturn {
                RefKind.RefReadOnly
            } else {
                RefKind.Ref
            }
            returnType = byRefRet.PointeeType
        } else {
            returnType = appliedReturn
        }

        let refKindsBuilder = ImmutableArray.CreateBuilder[RefKind](appliedParams.Length)
        for param in appliedParams {
            let strippedParamType = StripModifiers(param.Type)
            if strippedParamType is ByRefTypeSymbol {
                if param.IsOut {
                    refKindsBuilder.Add(RefKind.Out)
                } else if param.IsIn {
                    refKindsBuilder.Add(RefKind.In)
                } else {
                    refKindsBuilder.Add(RefKind.Ref)
                }
            } else {
                refKindsBuilder.Add(RefKind.None)
            }
        }
        parameters = appliedParams
        parameterRefKinds = refKindsBuilder.MoveToImmutable()
        return true
    }

    /// Converts a handle-backed delegate type's `Invoke` signature into a (cref:FunctionTypeSymbol) and ref-kinds.
    internal func TryGetMetadataDelegateFunctionType(
        delegateType TypeSymbol?,
        @NotNullWhen(true) out functionType FunctionTypeSymbol?,
        out parameterRefKinds ImmutableArray[RefKind],
        out returnRefKind RefKind
    ) bool {
        functionType = nil
        if !TryGetMetadataDelegateSignature(
            delegateType,
            out var parameters,
            out var returnType,
            out parameterRefKinds,
            out returnRefKind
        ) {
            return false
        }
        let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](parameters.Length)
        let variadicBuilder = ImmutableArray.CreateBuilder[bool](parameters.Length)
        var anyVariadic = false
        for param in parameters {
            let stripped = StripModifiers(param.Type)
            if stripped is ByRefTypeSymbol byRef {
                paramTypes.Add(byRef.PointeeType)
            } else {
                var paramType = param.Type
                if param.HasAllowNull {
                    paramType = NullabilityImportRule.ApplyAllowNullInput(paramType)
                }
                paramTypes.Add(paramType)
            }
            let isParams = param.IsParams
            variadicBuilder.Add(isParams)
            anyVariadic |= isParams
        }
        let effectiveReturn = if MetadataTypeSymbolQueries.IsVoidType(returnType) {
            TypeSymbol.Void
        } else {
            returnType
        }
        let variadicFlags = if anyVariadic {
            variadicBuilder.ToImmutable()
        } else {
            default(ImmutableArray[bool])
        }
        functionType = FunctionTypeSymbol.Get(paramTypes.ToImmutable(), variadicFlags, effectiveReturn)
        return true
    }

    /// Resolves a user-defined conversion operator (`op_Implicit` or `op_Explicit`) declared on a handle-backed
    /// source or target metadata type (or its base-class chain), substituting generic type arguments through
    /// (cref:CompilationImportContext) and applying declared nullability through (cref:MetadataNullability).
    internal func TryResolveMetadataConversionOperator(
        source TypeSymbol?,
        target TypeSymbol?,
        allowExplicit bool,
        @NotNullWhen(true) out resolution MetadataConversionOperatorResolution?
    ) bool {
        resolution = nil
        if source == nil || target == nil || source == TypeSymbol.Error || target == TypeSymbol.Error {
            return false
        }
        if !IsHandleBackedType(source) && !IsHandleBackedType(target) {
            return false
        }
        if !TryGetSharedImageSetAndContext(source, target, out var set, out var context) {
            return false
        }

        // Match ClrOperatorResolution.TryResolveConversionForTypes pass order:
        // 1. Direct matches (implicit, then explicit when permitted)
        // 2. Non-nullable operand wrapping `V -> V?` (implicit, then explicit)
        // 3. Lifted `S? -> T?` / reference-nullable target (implicit, then explicit)
        if TryFindBestMetadataOperatorInTier(
            set,
            context,
            source,
            target,
            allowExplicit,
            allowOperandWrap: false,
            allowLift: false,
            out resolution
        ) {
            return true
        }
        if !IsValueTypeNullable(source) && !TypeSymbol.IsByRefLike(source) &&
            TryFindBestMetadataOperatorInTier(
            set,
            context,
            source,
            target,
            allowExplicit,
            allowOperandWrap: true,
            allowLift: false,
            out resolution
        ) {
            return true
        }
        return IsValueTypeNullable(source) &&
            TryFindBestMetadataOperatorInTier(
            set,
            context,
            source,
            target,
            allowExplicit,
            allowOperandWrap: false,
            allowLift: true,
            out resolution
        )
    }

    private func TryFindBestMetadataOperatorInTier(
        set ReferenceImageSet,
        context CompilationImportContext,
        source TypeSymbol,
        target TypeSymbol,
        allowExplicit bool,
        allowOperandWrap bool,
        allowLift bool,
        @NotNullWhen(true) out resolution MetadataConversionOperatorResolution?
    ) bool {
        if TryFindBestMetadataOperatorInSubTier(
            set,
            context,
            source,
            target,
            allowExplicit,
            allowOperandWrap,
            allowReturnWrap: false,
            allowLift,
            out resolution
        ) {
            return true
        }
        return IsValueTypeNullable(target) &&
            TryFindBestMetadataOperatorInSubTier(
            set,
            context,
            source,
            target,
            allowExplicit,
            allowOperandWrap,
            allowReturnWrap: true,
            allowLift,
            out resolution
        )
    }

    private func TryFindBestMetadataOperatorInSubTier(
        set ReferenceImageSet,
        context CompilationImportContext,
        source TypeSymbol,
        target TypeSymbol,
        allowExplicit bool,
        allowOperandWrap bool,
        allowReturnWrap bool,
        allowLift bool,
        @NotNullWhen(true) out resolution MetadataConversionOperatorResolution?
    ) bool {
        if TryFindBestMetadataOperator(
            set,
            context,
            source,
            target,
            "op_Implicit",
            isExplicit: false,
            allowOperandWrap,
            allowReturnWrap,
            allowLift,
            out resolution
        ) {
            return true
        }
        return allowExplicit &&
            TryFindBestMetadataOperator(
            set,
            context,
            source,
            target,
            "op_Explicit",
            isExplicit: true,
            allowOperandWrap,
            allowReturnWrap,
            allowLift,
            out resolution
        )
    }

    /// Attempts to bridge a resolved (cref:MetadataMethodSymbol) to its (cref:MethodInfo) for legacy emit nodes.
    /// For a constructed generic owner containing symbolic/compilation-owned type arguments (such as `Span[LocalPayload]`),
    /// returns the open generic definition's (cref:MethodInfo) so `BoundClrConversionCallExpression` and emit recover the
    /// real symbolic type arguments rather than an erased `<object>` specialization.
    internal func TryBridgeMetadataMethodToReflection(
        ownerType TypeSymbol,
        method MetadataMethodSymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out methodInfo MethodInfo?
    ) bool {
        methodInfo = nil
        let targetToken = MetadataTokens.GetToken(method.Handle)
        let flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance |
        BindingFlags.DeclaredOnly
        let bareOwner = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(ownerType)
        if bareOwner is ConstructedMetadataTypeSymbol constructedOwner &&
            RequiresOpenSymbolicOperatorBridge(constructedOwner, references) {
            if MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
                constructedOwner.Definition,
                references,
                out var openDefClr
            ) {
                try {
                    for candidate in openDefClr.GetMethods(flags) {
                        if candidate.MetadataToken == targetToken {
                            methodInfo = candidate
                            return true
                        }
                    }
                } catch (Exception) {
                    methodInfo = nil
                }
            }
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetReflectionType(
            ownerType,
            references,
            out var ownerClr,
            allowSymbolicErasure: true
        ) {
            return false
        }
        try {
            for candidate in ownerClr.GetMethods(flags) {
                if candidate.MetadataToken == targetToken {
                    methodInfo = candidate
                    return true
                }
            }
            if ownerClr.IsGenericType && !ownerClr.IsGenericTypeDefinition {
                let openClr = ownerClr.GetGenericTypeDefinition()
                for candidate in openClr.GetMethods(flags) {
                    if candidate.MetadataToken == targetToken {
                        methodInfo = candidate
                        return true
                    }
                }
            }
        } catch (Exception) {
            methodInfo = nil
        }
        return false
    }

    private func RequiresOpenSymbolicOperatorBridge(
        constructed ConstructedMetadataTypeSymbol,
        references ReferenceResolver?
    ) bool {
        if constructed.IsCompilationOwned {
            return true
        }
        for arg in constructed.TypeArguments {
            if TypeSymbol.RequiresSymbolicProjection(arg) || !MetadataTypeSymbolQueries.TryGetReflectionType(
                arg,
                references,
                out _,
                allowSymbolicErasure: false
            ) {
                return true
            }
        }
        return false
    }

    private func TryFindBestMetadataOperator(
        set ReferenceImageSet,
        context CompilationImportContext,
        source TypeSymbol,
        target TypeSymbol,
        operatorName string,
        isExplicit bool,
        allowOperandWrap bool,
        allowReturnWrap bool,
        allowLift bool,
        @NotNullWhen(true) out best MetadataConversionOperatorResolution?
    ) bool {
        best = nil
        let owners = List[(Owner TypeSymbol, Definition MetadataTypeSymbol, Args ImmutableArray[TypeSymbol])]()
        CollectMetadataConversionOwners(set, context, source, owners)
        CollectMetadataConversionOwners(set, context, target, owners)
        if owners.Count == 0 {
            return false
        }

        let sourceIsValueNullable = TryGetValueNullableUnderlying(source, out var liftedSourceUnderlying)
        let matches = List[MetadataConversionOperatorResolution]()
        let seenSpecializations = List[(Method MetadataMethodSymbol, Owner TypeSymbol)]()
        const requiredFlags = MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.SpecialName

        for ownerEntry in owners {
            for candidate in ownerEntry.Definition.GetMethods(operatorName) {
                if (candidate.Flags & requiredFlags) != requiredFlags {
                    continue
                }
                if !candidate.GenericParameters.Parameters.IsEmpty || candidate.Signature.Parameters.Length != 1 {
                    continue
                }
                var alreadyChecked = false
                for seen in seenSpecializations {
                    if object.ReferenceEquals(seen.Method, candidate) && MetadataAssignability.AreStructurallyEqual(
                        set,
                        seen.Owner,
                        ownerEntry.Owner,
                        context
                    ) {
                        alreadyChecked = true
                        break
                    }
                }
                if alreadyChecked {
                    continue
                }
                seenSpecializations.Add((candidate, ownerEntry.Owner))
                let (declaredReturn, declaredParams) = MetadataNullability.ApplyMethodSignature(
                    candidate,
                    ownerEntry.Args,
                    context
                )
                if declaredParams.Length != 1 {
                    continue
                }
                let rawParam = StripModifiers(declaredParams[0].Type)
                let rawReturn = StripModifiers(declaredReturn)
                // EmitClrConversionCall passes conversion operands by value without taking an address,
                // so reject by-ref operator parameters and returns (matching ClrOperatorResolution / ComputeIsLifted).
                if rawParam is ByRefTypeSymbol || rawReturn is ByRefTypeSymbol {
                    continue
                }
                var declaredParam = declaredParams[0].Type
                if !declaredParams[0].Handle.IsNil && MetadataAttributes.HasAttribute(
                    candidate.Owner.Module.Reader,
                    declaredParams[0].Handle,
                    MetadataAttributes.CodeAnalysisNamespace,
                    "AllowNullAttribute"
                ) {
                    declaredParam = NullabilityImportRule.ApplyAllowNullInput(declaredParam)
                }

                if !allowLift {
                    // Direct (or operand-wrapping) non-lifted applicability check matching
                    // ClrOperatorResolution.TryResolveConversionForTypes and EmitClrConversionCall.
                    if TryMatchOperatorSignature(
                        set,
                        context,
                        candidate,
                        source,
                        target,
                        declaredParam,
                        declaredReturn,
                        isExplicit,
                        allowOperandWrap,
                        allowReturnWrap,
                        isLifted: false,
                        out var directFailsNullability
                    ) {
                        matches.Add(
                            MetadataConversionOperatorResolution(
                                candidate,
                                ownerEntry.Owner,
                                declaredParam,
                                declaredReturn,
                                isExplicit,
                                isLifted: false,
                                directFailsNullability
                            )
                        )
                    }
                    continue
                }

                // Lifted `Nullable<S>` -> `Nullable<T>` / `Box?` (value or reference target) applicability,
                // mirroring ClrOperatorResolution.TryResolveConversionForTypes and BoundClrConversionCallExpression.CanLiftTo.
                if sourceIsValueNullable && BoundClrConversionCallExpression.CanLiftTo(target) &&
                    (isExplicit || BoundClrConversionCallExpression.CanLiftImplicitlyTo(target)) &&
                    !TypeSymbol.IsByRefLike(source) && !TypeSymbol.IsByRefLike(target) && !TypeSymbol.IsByRefLike(
                    declaredParam
                ) &&
                    !TypeSymbol.IsByRefLike(declaredReturn) &&
                    IsValueType(declaredParam) &&
                    !IsValueTypeNullable(declaredParam) {
                    if TryMatchOperatorSignature(
                        set,
                        context,
                        candidate,
                        liftedSourceUnderlying!!,
                        target,
                        declaredParam,
                        declaredReturn,
                        isExplicit,
                        allowOperandWrap: false,
                        allowReturnWrap,
                        isLifted: true,
                        out var liftedFailsNullability
                    ) {
                        matches.Add(
                            MetadataConversionOperatorResolution(
                                candidate,
                                ownerEntry.Owner,
                                declaredParam,
                                declaredReturn,
                                isExplicit,
                                isLifted: true,
                                liftedFailsNullability
                            )
                        )
                    }
                }
            }
        }

        if matches.Count == 0 {
            return false
        }
        // Prefer matches that satisfy nullability contracts over ones that fail only nullability.
        var passingCount = 0
        var singlePassing MetadataConversionOperatorResolution? = nil
        for m in matches {
            if !m.FailsNullabilityContract {
                passingCount++
                singlePassing = m
            }
        }
        if passingCount == 1 {
            best = singlePassing
            return true
        }
        if passingCount > 1 {
            return SelectMostSpecificMetadataOperator(matches, source, target, requireNullabilityPass: true, out best)
        }
        if matches.Count == 1 {
            best = matches[0]
            return true
        }
        return SelectMostSpecificMetadataOperator(matches, source, target, requireNullabilityPass: false, out best)
    }

    private func TryMatchOperatorSignature(
        set ReferenceImageSet,
        context CompilationImportContext,
        candidate MetadataMethodSymbol,
        source TypeSymbol,
        target TypeSymbol,
        declaredParam TypeSymbol,
        declaredReturn TypeSymbol,
        isExplicit bool,
        allowOperandWrap bool,
        allowReturnWrap bool,
        isLifted bool,
        out failsNullabilityContract bool
    ) bool {
        failsNullabilityContract = false
        let bareSource = source.StripReferenceNullability(deep: false)
        let bareParam = declaredParam.StripReferenceNullability(deep: false)
        let bareReturn = declaredReturn.StripReferenceNullability(deep: false)
        let bareTarget = target.StripReferenceNullability(deep: false)

        // Operand must match parameter runtime shape exactly (direct/lifted tiers), or wrap non-nullable
        // value V into Nullable<V> in the operand-wrapping tier (handled by WrapNonNullableValueOperand).
        let sourceExact = AreOperatorSlotRuntimeEquivalent(set, context, bareSource, bareParam)
        let sourceWrapsToNullable = allowOperandWrap &&
            !isLifted &&
            !IsValueTypeNullable(source) &&
            !TypeSymbol.IsByRefLike(source) &&
            TryGetValueNullableUnderlying(bareParam, out var paramValueUnderlying) &&
            AreOperatorSlotRuntimeEquivalent(set, context, bareSource, paramValueUnderlying)
        if !sourceExact && !sourceWrapsToNullable {
            return false
        }

        // Return must match target runtime shape exactly in the exact-return sub-tier, or wrap
        // non-nullable value V into Nullable<V> in the return-wrapping sub-tier (handled by EmitClrConversionCall).
        let returnExact = AreOperatorSlotRuntimeEquivalent(set, context, bareReturn, bareTarget)
        let returnLiftsToNullable = allowReturnWrap &&
            !IsValueTypeNullable(bareReturn) &&
            TryGetValueNullableUnderlying(bareTarget, out var targetValueUnderlying) &&
            AreOperatorSlotRuntimeEquivalent(set, context, bareReturn, targetValueUnderlying)
        if !returnExact && !returnLiftsToNullable {
            return false
        }

        if !isExplicit {
            let narrowedReturn = ConditionalReturnNarrowing.ApplyForOperandType(candidate, source, declaredReturn)
            let paramOk = Conversion.ClassifyNonStructural(source, declaredParam).IsImplicit
            let returnOk = if isLifted {
                Conversion.ClassifyNonStructural(narrowedReturn, target).IsImplicit ||
                    target.TryGetStatedNullableUnderlying(out var targetUnderlying) && Conversion.ClassifyNonStructural(
                    narrowedReturn,
                    targetUnderlying
                )
                    .IsImplicit
            } else {
                Conversion.ClassifyNonStructural(narrowedReturn, target).IsImplicit
            }
            failsNullabilityContract = !(paramOk && returnOk)
        }
        return true
    }

    private func AreOperatorSlotRuntimeEquivalent(
        set ReferenceImageSet,
        context CompilationImportContext,
        left TypeSymbol,
        right TypeSymbol
    ) bool {
        if AreSameTypeIdentity(left, right) {
            return true
        }
        if !TryNormalizeForImageSet(set, context, left, out var normLeft) ||
            !TryNormalizeForImageSet(set, context, right, out var normRight) {
            return false
        }
        return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(normLeft, normRight)
    }

    private func SelectMostSpecificMetadataOperator(
        matches List[MetadataConversionOperatorResolution],
        source TypeSymbol,
        target TypeSymbol,
        requireNullabilityPass bool,
        @NotNullWhen(true) out best MetadataConversionOperatorResolution?
    ) bool {
        best = nil
        let pool = List[MetadataConversionOperatorResolution]()
        for m in matches {
            if !requireNullabilityPass || !m.FailsNullabilityContract {
                pool.Add(m)
            }
        }
        if pool.Count == 0 {
            return false
        }
        if pool.Count == 1 {
            best = pool[0]
            return true
        }
        // A unique best operator must strictly beat every other candidate in the pool.
        for var i = 0; i < pool.Count; i++ {
            var strictlyBest = true
            for var j = 0; j < pool.Count; j++ {
                if i == j {
                    continue
                }
                if CompareMetadataOperators(pool[i], pool[j], source, target) >= 0 {
                    strictlyBest = false
                    break
                }
            }
            if strictlyBest {
                best = pool[i]
                return true
            }
        }
        return false
    }

    private func CompareMetadataOperators(
        left MetadataConversionOperatorResolution,
        right MetadataConversionOperatorResolution,
        source TypeSymbol,
        target TypeSymbol
    ) int32 {
        if left.IsLifted != right.IsLifted {
            return if left.IsLifted {
                1
            } else {
                -1
            }
        }
        let leftExactSource = Conversion.ClassifyNonStructural(source, left.DeclaredParameterType).IsIdentity
        let rightExactSource = Conversion.ClassifyNonStructural(source, right.DeclaredParameterType).IsIdentity
        if leftExactSource != rightExactSource {
            return if leftExactSource {
                -1
            } else {
                1
            }
        }
        let leftExactTarget = Conversion.ClassifyNonStructural(left.DeclaredReturnType, target).IsIdentity
        let rightExactTarget = Conversion.ClassifyNonStructural(right.DeclaredReturnType, target).IsIdentity
        if leftExactTarget != rightExactTarget {
            return if leftExactTarget {
                -1
            } else {
                1
            }
        }
        // More specific parameter type: leftParam converts to rightParam (but not vice versa).
        let leftParamToRight = Conversion.ClassifyNonStructural(left.DeclaredParameterType, right.DeclaredParameterType)
            .IsImplicit
        let rightParamToLeft = Conversion.ClassifyNonStructural(right.DeclaredParameterType, left.DeclaredParameterType)
            .IsImplicit
        if leftParamToRight != rightParamToLeft {
            return if leftParamToRight {
                -1
            } else {
                1
            }
        }
        // More specific return type: leftReturn converts to rightReturn (but not vice versa).
        let leftRetToRight = Conversion.ClassifyNonStructural(left.DeclaredReturnType, right.DeclaredReturnType)
            .IsImplicit
        let rightRetToLeft = Conversion.ClassifyNonStructural(right.DeclaredReturnType, left.DeclaredReturnType)
            .IsImplicit
        if leftRetToRight != rightRetToLeft {
            return if leftRetToRight {
                -1
            } else {
                1
            }
        }
        return 0
    }

    private func CollectMetadataConversionOwners(
        set ReferenceImageSet,
        context CompilationImportContext,
        type TypeSymbol,
        owners List[(Owner TypeSymbol, Definition MetadataTypeSymbol, Args ImmutableArray[TypeSymbol])]
    ) {
        var current TypeSymbol? = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if TryGetValueNullableUnderlying(current, out var nullableUnderlying) {
            current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(nullableUnderlying)
        }
        // Normalize legacy `ImportedTypeSymbol` owners into the shared image set (fail-closed on
        // missing assemblies) so mixed legacy + handle-backed pairs discover operators safely.
        if current is ImportedTypeSymbol {
            if !TryNormalizeForImageSet(set, context, current, out var verifiedOwner) {
                return
            }
            current = verifiedOwner
        }
        let visited = List[TypeSymbol]()
        while current != nil {
            let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if unwrapped == nil {
                break
            }
            var seen = false
            for prev in visited {
                if MetadataAssignability.AreStructurallyEqual(set, prev, unwrapped, context) {
                    seen = true
                    break
                }
            }
            if seen {
                break
            }
            visited.Add(unwrapped)
            if unwrapped is MetadataTypeSymbol metaDef && !metaDef.IsInterface {
                owners.Add((unwrapped, metaDef, ImmutableArray[TypeSymbol].Empty))
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, metaDef, context)
            } else if unwrapped is ConstructedMetadataTypeSymbol con && !con.Definition.IsInterface {
                owners.Add((unwrapped, con.Definition, con.TypeArguments))
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, con, context)
            } else {
                break
            }
        }
    }

    private func HasRequiredInModifier(type TypeSymbol?) bool {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            for modifier in modified.Modifiers {
                if modifier.IsRequired && IsCoreLibrarySymbol(modifier.Type) && MetadataTypeSymbolQueries.HasFullName(
                    modifier.Type,
                    "System.Runtime.InteropServices.InAttribute"
                ) {
                    return true
                }
            }
            current = modified.Unmodified
        }
        return false
    }

    private func GetSpecialType(type TypeSymbol?) SpecialType {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return SpecialType.None
        }
        if current is MetadataTypeSymbol metaType {
            return MetadataTypeSubstitution.TryGetSpecialType(metaType.Module.Set, metaType)
        }
        let builtIn = MetadataTypeSubstitution.TryGetBuiltInSpecialType(current)
        if builtIn != SpecialType.None {
            return builtIn
        }
        return SpecialType.None
    }

    private func IsWellKnownSpecialType(type TypeSymbol?, special SpecialType, hostType Type, fullName string) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is MetadataTypeSymbol metaType {
            return metaType.Module.Set.IsWellKnown(metaType.Module, metaType.Handle, special) ||
                (metaType.Module.IsCoreLibrary && string.Equals(metaType.FullName, fullName, StringComparison.Ordinal))
        }
        if MetadataTypeSubstitution.TryGetBuiltInSpecialType(current) == special {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return clr.IsSameAs(hostType)
        }
        return false
    }
}
