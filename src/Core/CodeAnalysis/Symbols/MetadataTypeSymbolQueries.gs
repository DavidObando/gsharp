// <copyright file="MetadataTypeSymbolQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection

/// Model-agnostic type queries over both handle-backed metadata symbols and legacy reflection symbols (ADR-0209 PR 6c).
internal shared class MetadataTypeSymbolQueries {
    private const StaticHierarchyFlags BindingFlags = BindingFlags.Public |
    BindingFlags.NonPublic |
    BindingFlags.Static |
    BindingFlags.FlattenHierarchy
    internal const MaxExactProjectionDepth int32 = 512

    /// Unwraps custom modifiers, lazy nullability annotations, platform wrappers,
    /// and reference-type nullable wrappers while keeping value-type `Nullable<V>` intact.
    internal func UnwrapModifiersAndPlatform(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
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
            if current.TryGetReferenceNullableUnderlying(out var refNullableUnderlying) {
                current = refNullableUnderlying
                continue
            }
            break
        }
        return current
    }

    /// Compares two handle-backed metadata type definitions by identity (reference, MVID+handle, or corelib full name).
    internal func AreSameDefinition(left MetadataTypeSymbol, right MetadataTypeSymbol) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if !string.Equals(left.FullName, right.FullName, StringComparison.Ordinal) {
            return false
        }
        let leftMvid = TryGetModuleMvid(left.Module)
        let rightMvid = TryGetModuleMvid(right.Module)
        if leftMvid != Guid.Empty && rightMvid != Guid.Empty {
            if leftMvid == rightMvid {
                return left.Handle == right.Handle
            }
            return left.Module.IsCoreLibrary && right.Module.IsCoreLibrary
        }
        return left.Module.Identity.Equals(right.Module.Identity)
    }

    /// Returns the originating (cref:CompilationImportContext) for [`type`](paramref) when available,
    /// otherwise creates a scoped context over [`imageSet`](paramref).
    internal func GetOrCreateImportContext(imageSet ReferenceImageSet, type TypeSymbol?) CompilationImportContext {
        if UnwrapModifiersAndPlatform(type) is ConstructedMetadataTypeSymbol{OwnerCompilationContext: {} existing} {
            return existing
        }
        return CompilationImportContext(imageSet)
    }

    /// Tells whether [`type`](paramref) denotes `System.Void`.
    internal func IsVoidType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if object.ReferenceEquals(current, TypeSymbol.Void) {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Void) ||
                metadataType.FullName == "System.Void"
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsSameAs(typeof(Void))
        }
        return false
    }

    /// Tells whether [`type`](paramref) denotes `System.Object`.
    internal func IsObjectType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if object.ReferenceEquals(current, TypeSymbol.Object) {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Object) ||
                metadataType.FullName == "System.Object"
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsSameAs(typeof(object))
        }
        return false
    }

    /// Tells whether [`type`](paramref) denotes `System.Boolean`.
    internal func IsBoolType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if object.ReferenceEquals(current, TypeSymbol.Bool) {
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.Module.Set.IsWellKnown(metadataType.Module, metadataType.Handle, SpecialType.Boolean) ||
                metadataType.FullName == "System.Boolean"
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsSameAs(typeof(bool))
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a value type across wrapper and handle-backed representations.
    internal func IsValueType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return IsValueType(nullableUnderlying)
        }
        return current.IsValueType
    }

    /// Tells whether [`type`](paramref) is an imported interface (handle-backed or legacy).
    internal func IsImportedInterface(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is MetadataTypeSymbol metadataType {
            return metadataType.IsInterface
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.IsInterface
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsInterface
        }
        return false
    }

    /// Tells whether [`type`](paramref) is an imported generic type parameter (handle-backed or legacy).
    internal func IsImportedGenericParameter(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is TypeParameterSymbol tp {
            return tp.OwnerImageSet != nil
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsGenericParameter
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a rectangular or non-vector rank-1 array.
    internal func IsNonVectorArrayType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if current is RectangularArrayTypeSymbol {
            return true
        }
        if current is MetadataArrayTypeSymbol array {
            return !array.IsVector
        }
        if current is ImportedTypeSymbol imported {
            return imported.Type.IsArray && (imported.Type.GetArrayRank() > 1 || !imported.Type.IsSZArray)
        }
        return false
    }

    /// Extracts the CLR full name of [`type`](paramref), when it represents a named imported or built-in type.
    internal func TryGetFullName(type TypeSymbol?, @NotNullWhen(true) out fullName string?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            fullName = nil
            return false
        }
        if current is MetadataTypeSymbol metadataType {
            fullName = metadataType.FullName
            return !string.IsNullOrEmpty(fullName)
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            fullName = constructed.Definition.FullName
            return !string.IsNullOrEmpty(fullName)
        }
        if current is ImportedTypeSymbol imported {
            fullName = imported.Type.FullName
            return !string.IsNullOrEmpty(fullName)
        }
        let special = LayoutHostTypes.TryGetSpecialType(current)
        if special != SpecialType.None && LayoutHostTypes.TryGetBuiltInHostType(special, out var builtIn) &&
            builtIn?.FullName is {} builtInFullName {
            fullName = builtInFullName
            return true
        }
        fullName = nil
        return false
    }

    /// Returns the CLR full name of [`type`](paramref) when available, otherwise its (cref:Symbol.Name).
    internal func GetFullNameOrName(type TypeSymbol) string -> if TryGetFullName(type, out var fullName) {
        fullName
    } else {
        type.Name
    }

    /// Tells whether [`type`](paramref) has the given CLR full name.
    internal func HasFullName(type TypeSymbol?, expectedFullName string) bool -> TryGetFullName(
        type,
        out var fullName
    ) &&
        string.Equals(fullName, expectedFullName, StringComparison.Ordinal)

    /// Extracts the open generic definition full name when [`type`](paramref) is a generic type or construction.
    internal func TryGetGenericDefinitionFullName(
        type TypeSymbol?,
        @NotNullWhen(true) out definitionFullName string?
    ) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            definitionFullName = nil
            return false
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            definitionFullName = constructed.Definition.FullName
            return !string.IsNullOrEmpty(definitionFullName)
        }
        if current is MetadataTypeSymbol metadataType && !metadataType.GenericParameters.IsEmpty {
            definitionFullName = metadataType.FullName
            return !string.IsNullOrEmpty(definitionFullName)
        }
        if current is ImportedTypeSymbol imported {
            if imported.OpenDefinition?.FullName is {} openName {
                definitionFullName = openName
                return true
            }
            if imported.Type.IsGenericType {
                definitionFullName = imported.Type.GetGenericTypeDefinition().FullName
                return !string.IsNullOrEmpty(definitionFullName)
            }
        }
        if current.ClrType is {IsGenericType: true} genericClr {
            definitionFullName = genericClr.GetGenericTypeDefinition().FullName
            return !string.IsNullOrEmpty(definitionFullName)
        }
        definitionFullName = nil
        return false
    }

    /// Extracts the open generic definition full name and constructed type arguments when [`type`](paramref) is a
    /// constructed generic type (handle-backed or legacy).
    internal func TryGetConstructedGenericShape(
        type TypeSymbol?,
        @NotNullWhen(true) out definitionFullName string?,
        out typeArguments ImmutableArray[TypeSymbol]
    ) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            definitionFullName = nil
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return false
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            definitionFullName = constructed.Definition.FullName
            typeArguments = constructed.TypeArguments
            return !string.IsNullOrEmpty(definitionFullName) && !typeArguments.IsDefaultOrEmpty
        }
        if current is ImportedTypeSymbol imported {
            if imported.OpenDefinition?.FullName is {} openName && !imported.TypeArguments.IsDefaultOrEmpty {
                definitionFullName = openName
                typeArguments = imported.TypeArguments
                return true
            }
            if imported.Type.IsGenericType && !imported.Type.IsGenericTypeDefinition {
                definitionFullName = imported.Type.GetGenericTypeDefinition().FullName
                typeArguments = imported.ConstructedTypeArguments
                return !string.IsNullOrEmpty(definitionFullName) && !typeArguments.IsDefaultOrEmpty
            }
        }
        if current.ClrType is {IsGenericType: true, IsGenericTypeDefinition: false} genericClr {
            definitionFullName = genericClr.GetGenericTypeDefinition().FullName
            typeArguments = current.ConstructedTypeArguments
            return !string.IsNullOrEmpty(definitionFullName) && !typeArguments.IsDefaultOrEmpty
        }
        definitionFullName = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        return false
    }

    /// Tells whether [`left`](paramref) and [`right`](paramref) share the same open generic type definition.
    internal func HaveSameGenericDefinition(left TypeSymbol?, right TypeSymbol?) bool {
        let leftBare = UnwrapModifiersAndPlatform(left)
        let rightBare = UnwrapModifiersAndPlatform(right)
        if leftBare == nil || rightBare == nil {
            return false
        }
        if leftBare is ConstructedMetadataTypeSymbol leftCon && rightBare is ConstructedMetadataTypeSymbol rightCon {
            return object.ReferenceEquals(leftCon.Definition, rightCon.Definition)
        }
        if TryGetGenericDefinitionFullName(leftBare, out var leftDef) &&
            TryGetGenericDefinitionFullName(rightBare, out var rightDef) {
            return string.Equals(leftDef, rightDef, StringComparison.Ordinal)
        }
        return false
    }

    /// Reconstructs a single-argument generic type from [`templateType`](paramref) using [`newArgument`](paramref).
    internal func TryReconstructSingleArgGeneric(
        templateType TypeSymbol?,
        newArgument TypeSymbol,
        @NotNullWhen(true) out reconstructed TypeSymbol?
    ) bool {
        let current = UnwrapModifiersAndPlatform(templateType)
        if current is ConstructedMetadataTypeSymbol constructed && constructed.TypeArguments.Length == 1 {
            let set = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            let context = if set.IsConsumerIndependent(newArgument) {
                default(CompilationImportContext?)
            } else {
                CompilationImportContext(set)
            }
            return MetadataTypeSubstitution.TryConstruct(
                set,
                constructed.Definition,
                ImmutableArray.Create(newArgument),
                out reconstructed,
                context
            )
        }
        if current is ImportedTypeSymbol imported {
            let openDef = imported.OpenDefinition ?? if imported.Type.IsGenericType {
                imported.Type.GetGenericTypeDefinition()
            } else {
                default(Type?)
            }
            if openDef != nil && openDef.GetGenericArguments().Length == 1 {
                reconstructed = ImportedTypeSymbol.GetConstructed(
                    imported.Type,
                    openDef,
                    ImmutableArray.Create(newArgument)
                )
                return true
            }
        }
        if current?.ClrType is {IsGenericType: true} taskClr && taskClr.GetGenericArguments().Length == 1 {
            reconstructed = ImportedTypeSymbol.GetConstructed(
                taskClr,
                taskClr.GetGenericTypeDefinition(),
                ImmutableArray.Create(newArgument)
            )
            return true
        }
        reconstructed = nil
        return false
    }

    /// Extracts the owning (cref:ReferenceImageSet) from a handle-backed metadata type symbol.
    internal func TryGetOwnerImageSet(type TypeSymbol?, @NotNullWhen(true) out imageSet ReferenceImageSet?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current is MetadataTypeSymbol metadataType {
            imageSet = metadataType.Module.Set
            return true
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            imageSet = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            return true
        }
        if current is MetadataArrayTypeSymbol array {
            if array.OwnerImageSet is {} owner {
                imageSet = owner
                return true
            }
            return TryGetOwnerImageSet(array.ElementType, out imageSet)
        }
        if current is MetadataFunctionPointerTypeSymbol fnPtr && fnPtr.OwnerImageSet is {} fpOwner {
            imageSet = fpOwner
            return true
        }
        imageSet = nil
        return false
    }

    /// Tells whether [`type`](paramref) represents an imported or built-in type (handle-backed or legacy).
    internal func IsImportedOrBuiltInType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if TryGetOwnerImageSet(current, out _) {
            return true
        }
        if current is ImportedTypeSymbol {
            return true
        }
        if LayoutHostTypes.TryGetSpecialType(current) != SpecialType.None {
            return true
        }
        return current.ClrType != nil
    }

    /// Tells whether [`structSymbol`](paramref) represents an aggregate imported from a referenced assembly.
    internal func IsImportedAggregate(structSymbol StructSymbol) bool -> structSymbol.ClrType != nil

    /// Tells whether [`type`](paramref) carries a legacy reflection (cref:Type).
    internal func HasLegacyClrType(type TypeSymbol?) bool -> type?.ClrType != nil

    /// Reads the legacy reflection (cref:Type) backing [`type`](paramref), if any.
    internal func TryGetLegacyClrType(type TypeSymbol?, @NotNullWhen(true) out clrType Type?) bool {
        clrType = type?.ClrType
        return clrType != nil
    }

    /// Returns the legacy reflection (cref:Type) backing [`type`](paramref), or `null`.
    internal func GetLegacyClrTypeOrNull(type TypeSymbol?) Type? -> type?.ClrType

    /// Tells whether [`token`](paramref) is one of the canonical Microsoft BCL public key tokens.
    internal func IsAuthenticatedMicrosoftPublicKeyToken(token ImmutableArray[uint8]) bool {
        if token.IsDefault || token.Length != 8 {
            return false
        }
        return IsAuthenticatedMicrosoftPublicKeyTokenSpan(token.AsSpan())
    }

    /// Tells whether [`token`](paramref) is one of the canonical Microsoft BCL public key tokens.
    internal func IsAuthenticatedMicrosoftPublicKeyToken(token([]uint8)?) bool {
        if token == nil || token.Length != 8 {
            return false
        }
        return IsAuthenticatedMicrosoftPublicKeyTokenSpan(token.AsSpan())
    }

    private func IsAuthenticatedMicrosoftPublicKeyTokenSpan(span ReadOnlySpan[uint8]) bool {
        // b03f5f7f11d50a3a (Microsoft BCL), b77a5c561934e089 (ECMA),
        // cc7b13ffcd2ddd51 (NETStandard / System.Threading.Channels), 7cec85d7bea7798e (CoreLib).
        let b0 = span[0]
        if b0 == 0xb0 {
            return span[1] == 0x3f &&
                span[2] == 0x5f &&
                span[3] == 0x7f &&
                span[4] == 0x11 &&
                span[5] == 0xd5 &&
                span[6] == 0x0a &&
                span[7] == 0x3a
        }
        if b0 == 0xb7 {
            return span[1] == 0x7a &&
                span[2] == 0x5c &&
                span[3] == 0x56 &&
                span[4] == 0x19 &&
                span[5] == 0x34 &&
                span[6] == 0xe0 &&
                span[7] == 0x89
        }
        if b0 == 0xcc {
            return span[1] == 0x7b &&
                span[2] == 0x13 &&
                span[3] == 0xff &&
                span[4] == 0xcd &&
                span[5] == 0x2d &&
                span[6] == 0xdd &&
                span[7] == 0x51
        }
        if b0 == 0x7c {
            return span[1] == 0xec &&
                span[2] == 0x85 &&
                span[3] == 0xd7 &&
                span[4] == 0xbe &&
                span[5] == 0xa7 &&
                span[6] == 0x79 &&
                span[7] == 0x8e
        }
        return false
    }

    /// Tells whether [`module`](paramref) is an authenticated core library or Microsoft-signed BCL module.
    internal func IsAuthenticatedCoreOrBclModule(module MetadataModule) bool -> module.IsCoreLibrary ||
        IsAuthenticatedMicrosoftPublicKeyToken(module.Identity.PublicKeyToken)

    /// Tells whether [`assembly`](paramref) is an authenticated core library or Microsoft-signed BCL assembly.
    internal func IsAuthenticatedCoreOrBclAssembly(assembly Assembly) bool -> MetadataTypeKeys.IsCoreLibrary(
        assembly
    ) ||
        IsAuthenticatedMicrosoftPublicKeyToken(assembly.GetName().GetPublicKeyToken())

    /// Tells whether [`definition`](paramref) is an authenticated core-library or BCL type with [`expectedFullName`](paramref).
    internal func IsAuthenticatedCoreOrBclType(
        definition MetadataTypeSymbol,
        expectedFullName string
    ) bool -> IsAuthenticatedCoreOrBclModule(definition.Module) &&
        string.Equals(definition.FullName, expectedFullName, StringComparison.Ordinal)

    /// Tells whether [`definition`](paramref) is an authenticated core-library or BCL type whose full name starts with [`expectedPrefix`](paramref).
    internal func IsAuthenticatedCoreOrBclTypePrefix(
        definition MetadataTypeSymbol,
        expectedPrefix string
    ) bool -> IsAuthenticatedCoreOrBclModule(definition.Module) &&
        definition.FullName.StartsWith(expectedPrefix, StringComparison.Ordinal)

    /// Tells whether [`type`](paramref) is a constructed `System.Nullable<T>` (handle-backed or legacy).
    internal func IsConstructedValueTypeNullable(type TypeSymbol?) bool {
        let bare = UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol con {
            return con.TypeArguments.Length == 1 && IsAuthenticatedCoreOrBclType(con.Definition, "System.Nullable`1")
        }
        return TryGetLegacyClrType(bare, out var clr) && NullableLifting.IsValueTypeNullableClr(clr)
    }

    /// Substitutes type arguments inside handle-backed composite metadata symbols.
    internal func TrySubstituteMetadataCompositeType(
        type TypeSymbol,
        substitute(TypeSymbol) -> TypeSymbol,
        out result TypeSymbol
    ) bool {
        result = type
        if type is MetadataModifiedTypeSymbol modified {
            let newUnmodified = substitute(modified.Unmodified)
            let newModifiers = ImmutableArray.CreateBuilder[MetadataCustomModifier](modified.Modifiers.Length)
            var changed = !object.ReferenceEquals(newUnmodified, modified.Unmodified)
            for mod in modified.Modifiers {
                let newModType = substitute(mod.Type)
                changed |= !object.ReferenceEquals(newModType, mod.Type)
                newModifiers.Add(MetadataCustomModifier(newModType, mod.IsRequired))
            }
            if !changed {
                return true
            }
            let builtModifiers = newModifiers.MoveToImmutable()
            if modified.OwnerImageSet is {} ownerSet {
                var allConsumerIndependent = ownerSet.IsConsumerIndependent(newUnmodified)
                if allConsumerIndependent {
                    for mod in builtModifiers {
                        if !ownerSet.IsConsumerIndependent(mod.Type) {
                            allConsumerIndependent = false
                            break
                        }
                    }
                }
                result = if allConsumerIndependent {
                    ownerSet.GetModified(newUnmodified, builtModifiers)
                } else {
                    CompilationImportContext(ownerSet).GetModified(newUnmodified, builtModifiers)
                }
            } else {
                result = MetadataModifiedTypeSymbol(newUnmodified, builtModifiers, nil)
            }
            return true
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let args = constructed.TypeArguments
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](args.Length)
            var changed = false
            for var i = 0; i < args.Length; i++ {
                let substituted = substitute(args[i])
                builder.Add(substituted)
                changed |= !object.ReferenceEquals(substituted, args[i])
            }
            if !changed {
                return true
            }
            let set = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            let newArgs = builder.MoveToImmutable()
            var consumerIndependent = true
            for arg in newArgs {
                if !set.IsConsumerIndependent(arg) {
                    consumerIndependent = false
                    break
                }
            }
            let context = if consumerIndependent {
                default(CompilationImportContext?)
            } else {
                constructed.OwnerCompilationContext ?? CompilationImportContext(set)
            }
            if MetadataTypeSubstitution.TryConstruct(set, constructed.Definition, newArgs, out var rebuilt, context) &&
                rebuilt != nil {
                result = rebuilt
            }
            return true
        }
        if type is MetadataArrayTypeSymbol metaArray {
            let newElement = substitute(metaArray.ElementType)
            if object.ReferenceEquals(newElement, metaArray.ElementType) {
                return true
            }
            if metaArray.OwnerImageSet is {} ownerSet {
                let context = if ownerSet.IsConsumerIndependent(newElement) {
                    default(CompilationImportContext?)
                } else {
                    CompilationImportContext(ownerSet)
                }
                result = if metaArray.IsVector {
                    if context != nil {
                        context.GetArray(newElement)
                    } else {
                        ownerSet.GetArray(newElement)
                    }
                } else {
                    if context != nil {
                        context.GetNonVectorArray(newElement)
                    } else {
                        ownerSet.GetNonVectorArray(newElement)
                    }
                }
            } else {
                result = MetadataArrayTypeSymbol(newElement, metaArray.IsVector, nil)
            }
            return true
        }
        if type is MetadataFunctionPointerTypeSymbol fnPtr {
            let newReturn = substitute(fnPtr.ReturnType)
            var changed = !object.ReferenceEquals(newReturn, fnPtr.ReturnType)
            let newParams = ImmutableArray.CreateBuilder[TypeSymbol](fnPtr.ParameterTypes.Length)
            for param in fnPtr.ParameterTypes {
                let newParam = substitute(param)
                newParams.Add(newParam)
                changed |= !object.ReferenceEquals(newParam, param)
            }
            if !changed {
                return true
            }
            let builtParams = newParams.MoveToImmutable()
            if fnPtr.OwnerImageSet is {} ownerSet {
                var consumerIndependent = ownerSet.IsConsumerIndependent(newReturn)
                if consumerIndependent {
                    for p in builtParams {
                        if !ownerSet.IsConsumerIndependent(p) {
                            consumerIndependent = false
                            break
                        }
                    }
                }
                let context = if consumerIndependent {
                    default(CompilationImportContext?)
                } else {
                    CompilationImportContext(ownerSet)
                }
                result = if context != nil {
                    context.GetFunctionPointer(fnPtr.Header, fnPtr.RequiredParameterCount, newReturn, builtParams)
                } else {
                    ownerSet.GetFunctionPointer(fnPtr.Header, fnPtr.RequiredParameterCount, newReturn, builtParams)
                }
            } else {
                result = MetadataFunctionPointerTypeSymbol(
                    fnPtr.Header,
                    fnPtr.RequiredParameterCount,
                    newReturn,
                    builtParams,
                    nil
                )
            }
            return true
        }
        return false
    }

    /// Zero-allocation check for whether [`type`](paramref) or any nested composite/symbolic
    /// argument reaches a handle-backed metadata symbol.
    internal func ContainsHandleBackedSymbol(type TypeSymbol?) bool {
        var branchVisits = 0
        var visited HashSet[TypeSymbol]? = nil
        return ContainsHandleBackedSymbolCore(type, depth: 0, &branchVisits, &visited)
    }

    private func ContainsHandleBackedSymbolCore(
        type TypeSymbol?,
        depth int32,
        ref branchVisits int32,
        ref visited HashSet[TypeSymbol]?
    ) bool {
        var current = type
        var steps = depth
        while current != nil && steps < MaxExactProjectionDepth {
            if current is MetadataTypeSymbol ||
                current is ConstructedMetadataTypeSymbol ||
                current is MetadataArrayTypeSymbol ||
                current is MetadataFunctionPointerTypeSymbol ||
                (current is TypeParameterSymbol tp && tp.OwnerImageSet != nil) {
                return true
            }
            if visited != nil && !visited.Add(current) {
                return false
            }
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                steps++
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                steps++
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                steps++
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
                steps++
                continue
            }
            if current is SliceTypeSymbol slice {
                current = slice.ElementType
                steps++
                continue
            }
            if current is ArrayTypeSymbol arr {
                current = arr.ElementType
                steps++
                continue
            }
            if current is RectangularArrayTypeSymbol rect {
                current = rect.ElementType
                steps++
                continue
            }
            if current is PointerTypeSymbol ptr {
                current = ptr.PointeeType
                steps++
                continue
            }
            if current is ByRefTypeSymbol byRef {
                current = byRef.PointeeType
                steps++
                continue
            }
            if current is SequenceTypeSymbol seq {
                current = seq.ElementType
                steps++
                continue
            }
            if current is AsyncSequenceTypeSymbol aseq {
                current = aseq.ElementType
                steps++
                continue
            }
            if current is ChannelTypeSymbol ch {
                current = ch.ElementType
                steps++
                continue
            }
            if current is ImportedTypeSymbol imp && !imp.TypeArguments.IsDefaultOrEmpty {
                if imp.TypeArguments.Length == 1 {
                    current = imp.TypeArguments[0]
                    steps++
                    continue
                }
                branchVisits++
                if visited == nil && branchVisits > 16 {
                    let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    set.Add(current)
                    visited = set
                }
                let nextDepth = steps + 1
                for arg in imp.TypeArguments {
                    if ContainsHandleBackedSymbolCore(arg, nextDepth, &branchVisits, &visited) {
                        return true
                    }
                }
                return false
            }
            if current is MapTypeSymbol map_ {
                branchVisits++
                if visited == nil && branchVisits > 16 {
                    let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    set.Add(current)
                    visited = set
                }
                let nextDepth = steps + 1
                return ContainsHandleBackedSymbolCore(map_.KeyType, nextDepth, &branchVisits, &visited) ||
                    ContainsHandleBackedSymbolCore(map_.ValueType, nextDepth, &branchVisits, &visited)
            }
            if current is TupleTypeSymbol tuple {
                branchVisits++
                if visited == nil && branchVisits > 16 {
                    let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    set.Add(current)
                    visited = set
                }
                let nextDepth = steps + 1
                for elem in tuple.ElementTypes {
                    if ContainsHandleBackedSymbolCore(elem, nextDepth, &branchVisits, &visited) {
                        return true
                    }
                }
                return false
            }
            if current is FunctionTypeSymbol fn {
                branchVisits++
                if visited == nil && branchVisits > 16 {
                    let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    set.Add(current)
                    visited = set
                }
                let nextDepth = steps + 1
                if ContainsHandleBackedSymbolCore(fn.ReturnType, nextDepth, &branchVisits, &visited) {
                    return true
                }
                for p in fn.ParameterTypes {
                    if ContainsHandleBackedSymbolCore(p, nextDepth, &branchVisits, &visited) {
                        return true
                    }
                }
                return false
            }
            return false
        }
        // Fail closed on depth exhaustion: an unexamined tail may contain a handle-backed symbol,
        // so callers must not trust cached legacy backing for deeply wrapped composites.
        return current != nil
    }

    /// Recursively resolves an exact, shape-preserving reflection (cref:Type) for [`type`](paramref)
    /// in [`references`](paramref)'s load context without EVER substituting placeholder erasures (`object`/`int`).
    /// Preserves `Nullable<V>`, tuples (`ValueTuple<...>`), maps (`Dictionary<,>`), sequences, channels,
    /// function types, arrays, pointers, by-refs, and constructed metadata/imported generics.
    /// Returns `false` if [`type`](paramref) or any nested component is a same-compilation user type,
    /// an open type parameter, or otherwise lacks an exact reflection projection.
    internal func TryGetExactReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        var visits = 0
        var memo Dictionary[TypeSymbol, Type?]? = nil
        var hitDepthLimit = false
        return TryGetExactReflectionTypeCore(type, references, depth: 0, &visits, &memo, &hitDepthLimit, out clrType)
    }

    private func TryGetExactReflectionTypeCore(
        type TypeSymbol?,
        references ReferenceResolver?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if type == nil {
            return false
        }
        if depth >= MaxExactProjectionDepth {
            hitDepthLimit = true
            return false
        }
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if memo != nil && memo.TryGetValue(current, out var cached) {
            clrType = cached
            return cached != nil
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[TypeSymbol, Type?](ReferenceEqualityComparer.Instance)
        }
        var subHitDepthLimit = false
        let ok = TryGetExactReflectionTypeUncached(
            current,
            references,
            depth,
            &visits,
            &memo,
            &subHitDepthLimit,
            out clrType
        )
        if subHitDepthLimit {
            hitDepthLimit = true
        }
        if memo is {} activeMemo {
            if ok {
                activeMemo[current] = clrType
            } else if !subHitDepthLimit {
                activeMemo[current] = nil
            }
        }
        return ok
    }

    private func TryGetExactReflectionTypeUncached(
        current TypeSymbol,
        references ReferenceResolver?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) && IsValueType(nullableUnderlying) {
            if !TryGetExactReflectionTypeCore(
                nullableUnderlying,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var innerClr
            ) {
                return false
            }
            if !TryResolveNullableOpenReflectionType(references, out var nullableOpen) {
                return false
            }
            try {
                clrType = nullableOpen.MakeGenericType(innerClr)
                return true
            } catch (ArgumentException) {
                clrType = nil
                return false
            }
        }
        if current is ImportedTypeSymbol imp &&
            imp.OpenDefinition is {} impOpenDef &&
            !imp.TypeArguments.IsDefaultOrEmpty {
            let openMapped = MapToReferencesPreservingArrayShape(impOpenDef, references)
            let args = [imp.TypeArguments.Length]Type
            for var i = 0; i < args.Length; i++ {
                if !TryGetExactReflectionTypeCore(
                    imp.TypeArguments[i],
                    references,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var argClr
                ) {
                    return false
                }
                args[i] = argClr
            }
            try {
                clrType = openMapped.MakeGenericType(args)
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is ImportedTypeSymbol impArr &&
            impArr.ClrType is {IsArray: true} impArrClr &&
            !impArr.TypeArguments.IsDefaultOrEmpty &&
            impArr.TypeArguments.Length == 1 {
            if !TryGetExactReflectionTypeCore(
                impArr.TypeArguments[0],
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = if impArrClr.IsSZArray {
                    elemClr.MakeArrayType()
                } else {
                    elemClr.MakeArrayType(impArrClr.GetArrayRank())
                }
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is MetadataTypeSymbol metadataType {
            return TryResolveMetadataDefinitionReflectionType(metadataType, references, out clrType)
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            if !TryResolveMetadataDefinitionReflectionType(constructed.Definition, references, out var openClr) ||
                !openClr.IsGenericTypeDefinition {
                return false
            }
            let args = [constructed.TypeArguments.Length]Type
            for var i = 0; i < args.Length; i++ {
                if !TryGetExactReflectionTypeCore(
                    constructed.TypeArguments[i],
                    references,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var argClr
                ) {
                    return false
                }
                args[i] = argClr
            }
            try {
                clrType = openClr.MakeGenericType(args)
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is TupleTypeSymbol tuple {
            let elemTypes = tuple.ElementTypes
            if elemTypes.IsDefaultOrEmpty {
                return false
            }
            let elemClrs = [elemTypes.Length]Type
            for var i = 0; i < elemTypes.Length; i++ {
                if !TryGetExactReflectionTypeCore(
                    elemTypes[i],
                    references,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var elemClr
                ) {
                    return false
                }
                elemClrs[i] = elemClr
            }
            return TryBuildExactValueTupleChain(elemClrs, startIndex: 0, references, out clrType)
        }
        if current is MapTypeSymbol map_ {
            if !TryGetExactReflectionTypeCore(
                map_.KeyType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var keyClr
            ) ||
                !TryGetExactReflectionTypeCore(
                map_.ValueType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var valClr
            ) {
                return false
            }
            return TryMakeExactGeneric(
                "System.Collections.Generic.Dictionary`2",
                typeof(Dictionary[_, _]),
                []Type{keyClr, valClr},
                references,
                out clrType
            )
        }
        if current is SequenceTypeSymbol seq {
            if !TryGetExactReflectionTypeCore(
                seq.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var seqElem
            ) {
                return false
            }
            return TryMakeExactGeneric(
                "System.Collections.Generic.IEnumerable`1",
                typeof(IEnumerable[_]),
                []Type{seqElem},
                references,
                out clrType
            )
        }
        if current is AsyncSequenceTypeSymbol aseq {
            if !TryGetExactReflectionTypeCore(
                aseq.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var aseqElem
            ) {
                return false
            }
            return TryMakeExactGeneric(
                "System.Collections.Generic.IAsyncEnumerable`1",
                typeof(System.Collections.Generic.IAsyncEnumerable[_]),
                []Type{aseqElem},
                references,
                out clrType
            )
        }
        if current is ChannelTypeSymbol ch {
            if !TryGetExactReflectionTypeCore(
                ch.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var chElem
            ) {
                return false
            }
            let openHost = ChannelTypeSymbol.OpenClrDefinition(ch.Direction)
            return TryMakeExactGeneric(
                openHost.FullName ?? string.Empty,
                openHost,
                []Type{chElem},
                references,
                out clrType
            )
        }
        if current is FunctionTypeSymbol fn {
            return TryBuildExactFunctionReflectionType(
                fn,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out clrType
            )
        }
        if current is MetadataArrayTypeSymbol metadataArray {
            if !TryGetExactReflectionTypeCore(
                metadataArray.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = if metadataArray.IsVector {
                    elemClr.MakeArrayType()
                } else {
                    elemClr.MakeArrayType(1)
                }
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is RectangularArrayTypeSymbol rectArray {
            if !TryGetExactReflectionTypeCore(
                rectArray.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType(rectArray.Rank)
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is SliceTypeSymbol sliceType {
            if !TryGetExactReflectionTypeCore(
                sliceType.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is ArrayTypeSymbol arrayType {
            if !TryGetExactReflectionTypeCore(
                arrayType.ElementType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is PointerTypeSymbol pointerType {
            if !TryGetExactReflectionTypeCore(
                pointerType.PointeeType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var pointeeClr
            ) {
                return false
            }
            try {
                clrType = pointeeClr.MakePointerType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is ByRefTypeSymbol byRefType {
            if !TryGetExactReflectionTypeCore(
                byRefType.PointeeType,
                references,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var pointeeClr
            ) {
                return false
            }
            try {
                clrType = pointeeClr.MakeByRefType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        // Only trust cached reflection backing for leaf symbols after all composite/symbolic arms above.
        if current.ClrType is {} existing {
            if TypeSymbol.ContainsTypeParameter(current) || TypeSymbol.ContainsSameCompilationUserType(current) {
                return false
            }
            clrType = MapToReferencesPreservingArrayShape(existing, references)
            return true
        }
        return false
    }

    private func TryMakeExactGeneric(
        fullName string,
        hostFallback Type,
        args[]Type,
        references ReferenceResolver?,
        @NotNullWhen(true) out result Type?
    ) bool {
        result = nil
        var openType Type? = nil
        if references != nil && !string.IsNullOrEmpty(fullName) && references.TryResolveType(
            fullName,
            requireExternalVisibility: false,
            out var resolvedOpen
        ) {
            openType = resolvedOpen
        }
        openType ??= hostFallback
        try {
            result = openType.MakeGenericType(args)
            return true
        } catch (Exception) {
            result = nil
            return false
        }
    }

    private func TryBuildExactValueTupleChain(
        elements[]Type,
        startIndex int32,
        references ReferenceResolver?,
        @NotNullWhen(true) out tupleClr Type?
    ) bool {
        tupleClr = nil
        let remaining = elements.Length - startIndex
        if remaining <= 0 {
            return false
        }
        if remaining <= 7 {
            let openName = "System.ValueTuple`" + remaining.ToString(System.Globalization.CultureInfo.InvariantCulture)
            var openVt Type? = nil
            if references != nil && references.TryResolveType(
                openName,
                requireExternalVisibility: false,
                out var resolved
            ) {
                openVt = resolved
            } else {
                openVt = typeof(object).Assembly.GetType(openName, throwOnError: false, ignoreCase: false)
            }
            if openVt == nil {
                return false
            }
            let slice = [remaining]Type
            for var i = 0; i < remaining; i++ {
                slice[i] = elements[startIndex + i]
            }
            try {
                tupleClr = openVt.MakeGenericType(slice)
                return true
            } catch (Exception) {
                return false
            }
        }
        if !TryBuildExactValueTupleChain(elements, startIndex + 7, references, out var restClr) || restClr == nil {
            return false
        }
        var openVt8 Type? = nil
        if references != nil && references.TryResolveType(
            "System.ValueTuple`8",
            requireExternalVisibility: false,
            out var resolved8
        ) {
            openVt8 = resolved8
        } else {
            openVt8 = typeof(object).Assembly.GetType("System.ValueTuple`8", throwOnError: false, ignoreCase: false)
        }
        if openVt8 == nil {
            return false
        }
        let args = [8]Type
        for var i = 0; i < 7; i++ {
            args[i] = elements[startIndex + i]
        }
        args[7] = restClr
        try {
            tupleClr = openVt8.MakeGenericType(args)
            return true
        } catch (Exception) {
            return false
        }
    }

    private func TryBuildExactFunctionReflectionType(
        fn FunctionTypeSymbol,
        references ReferenceResolver?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        let isVoid = fn.ReturnType == TypeSymbol.Void
        let paramCount = fn.ParameterTypes.Length
        if paramCount > 16 {
            return false
        }
        if isVoid && paramCount == 0 {
            if references != nil && references.TryResolveType(
                "System.Action",
                requireExternalVisibility: false,
                out var actionClr
            ) {
                clrType = actionClr
                return true
            }
            clrType = typeof(Action)
            return true
        }
        let totalArgs = if isVoid {
            paramCount
        } else {
            paramCount + 1
        }
        let openName = if isVoid {
            "System.Action`$totalArgs"
        } else {
            "System.Func`$totalArgs"
        }
        var openDef Type? = nil
        if references != nil && references.TryResolveType(
            openName,
            requireExternalVisibility: false,
            out var resolved
        ) {
            openDef = resolved
        } else {
            openDef = typeof(object).Assembly.GetType(openName, throwOnError: false, ignoreCase: false)
        }
        if openDef == nil {
            return false
        }
        let args = [totalArgs]Type
        for var i = 0; i < paramCount; i++ {
            if !TryGetExactReflectionTypeCore(
                fn.ParameterTypes[i],
                references,
                depth,
                &visits,
                &memo,
                &hitDepthLimit,
                out var pClr
            ) {
                return false
            }
            args[i] = pClr
        }
        if !isVoid {
            if !TryGetExactReflectionTypeCore(
                fn.ReturnType,
                references,
                depth,
                &visits,
                &memo,
                &hitDepthLimit,
                out var rClr
            ) {
                return false
            }
            args[paramCount] = rClr
        }
        try {
            clrType = openDef.MakeGenericType(args)
            return true
        } catch (Exception) {
            clrType = nil
            return false
        }
    }

    /// Resolves a reflection (cref:Type) for [`type`](paramref), bridging handle-backed symbols by declaring module MVID.
    internal func TryGetReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        var visits = 0
        var memo Dictionary[TypeSymbol, Type?]? = nil
        var hitDepthLimit = false
        return TryGetReflectionTypeCore(
            type,
            references,
            allowSymbolicErasure,
            depth: 0,
            &visits,
            &memo,
            &hitDepthLimit,
            out clrType
        )
    }

    private func TryGetReflectionTypeCore(
        type TypeSymbol?,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if type == nil {
            return false
        }
        if depth >= MaxExactProjectionDepth {
            hitDepthLimit = true
            return false
        }
        let current = UnwrapModifiersAndPlatform(type)
        if current == nil {
            return false
        }
        if memo != nil && memo.TryGetValue(current, out var cached) {
            clrType = cached
            return cached != nil
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[TypeSymbol, Type?](ReferenceEqualityComparer.Instance)
        }
        var subHitDepthLimit = false
        let ok = TryGetReflectionTypeUncached(
            current,
            references,
            allowSymbolicErasure,
            depth,
            &visits,
            &memo,
            &subHitDepthLimit,
            out clrType
        )
        if subHitDepthLimit {
            hitDepthLimit = true
        }
        if memo is {} activeMemo {
            if ok {
                activeMemo[current] = clrType
            } else if !subHitDepthLimit {
                activeMemo[current] = nil
            }
        }
        return ok
    }

    private func TryGetReflectionTypeUncached(
        current TypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) && IsValueType(nullableUnderlying) {
            if !TryGetReflectionTypeCore(
                nullableUnderlying,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var innerClr
            ) {
                return false
            }
            if !TryResolveNullableOpenReflectionType(references, out var nullableOpen) {
                return false
            }
            let mapped = MapToReferencesPreservingArrayShape(innerClr, references)
            try {
                clrType = nullableOpen.MakeGenericType(mapped)
                return true
            } catch (ArgumentException) {
                clrType = nil
                return false
            }
        }
        if current.ClrType is {} existing {
            clrType = existing
            return true
        }
        if current is MetadataTypeSymbol metadataType {
            return TryResolveMetadataDefinitionReflectionType(metadataType, references, out clrType)
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            if !TryResolveMetadataDefinitionReflectionType(constructed.Definition, references, out var openClr) ||
                !openClr.IsGenericTypeDefinition {
                return false
            }
            let openParams = openClr.GetGenericArguments()
            let args = [constructed.TypeArguments.Length]Type
            var usedPlaceholder = false
            for var i = 0; i < args.Length; i++ {
                let openParam Type? = if i < openParams.Length {
                    openParams[i]
                } else {
                    nil
                }
                if !TryResolveArgumentReflectionType(
                    constructed.TypeArguments[i],
                    references,
                    allowSymbolicErasure,
                    depth + 1,
                    &visits,
                    &memo,
                    &hitDepthLimit,
                    out var argClr,
                    out var erasedToPlaceholder,
                    openParam
                ) {
                    return false
                }
                usedPlaceholder |= erasedToPlaceholder
                args[i] = argClr
            }
            try {
                clrType = openClr.MakeGenericType(args)
                return true
            } catch (ArgumentException) {
                if allowSymbolicErasure && usedPlaceholder {
                    // When a placeholder argument violates a generic constraint (for example `where T : ICustom`
                    // or `where T : struct` on a host-backed resolver), fall back to the open generic definition
                    // for member discovery while callers retain the substituted symbolic type.
                    clrType = openClr
                    return true
                }
                clrType = nil
                return false
            }
        }
        if current is MetadataArrayTypeSymbol metadataArray {
            if !TryResolveArgumentReflectionType(
                metadataArray.ElementType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = if metadataArray.IsVector {
                    elemClr.MakeArrayType()
                } else {
                    elemClr.MakeArrayType(1)
                }
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is RectangularArrayTypeSymbol rectArray {
            if !TryResolveArgumentReflectionType(
                rectArray.ElementType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType(rectArray.Rank)
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is SliceTypeSymbol sliceType {
            if !TryResolveArgumentReflectionType(
                sliceType.ElementType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is ArrayTypeSymbol arrayType {
            if !TryResolveArgumentReflectionType(
                arrayType.ElementType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var elemClr
            ) {
                return false
            }
            try {
                clrType = elemClr.MakeArrayType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is PointerTypeSymbol pointerType {
            if !TryResolveArgumentReflectionType(
                pointerType.PointeeType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var pointeeClr
            ) {
                return false
            }
            try {
                clrType = pointeeClr.MakePointerType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        if current is ByRefTypeSymbol byRefType {
            if !TryResolveArgumentReflectionType(
                byRefType.PointeeType,
                references,
                allowSymbolicErasure,
                depth + 1,
                &visits,
                &memo,
                &hitDepthLimit,
                out var pointeeClr
            ) {
                return false
            }
            try {
                clrType = pointeeClr.MakeByRefType()
                return true
            } catch (Exception) {
                clrType = nil
                return false
            }
        }
        return false
    }

    private func TryResolveArgumentReflectionType(
        arg TypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out argClr Type?
    ) bool -> TryResolveArgumentReflectionType(
        arg,
        references,
        allowSymbolicErasure,
        depth,
        &visits,
        &memo,
        &hitDepthLimit,
        out argClr,
        out _,
        openParam: nil
    )

    private func TryResolveArgumentReflectionType(
        arg TypeSymbol,
        references ReferenceResolver?,
        allowSymbolicErasure bool,
        depth int32,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, Type?]?,
        ref hitDepthLimit bool,
        @NotNullWhen(true) out argClr Type?,
        out erasedToPlaceholder bool,
        openParam Type?
    ) bool {
        erasedToPlaceholder = false
        if TryGetReflectionTypeCore(
            arg,
            references,
            allowSymbolicErasure,
            depth,
            &visits,
            &memo,
            &hitDepthLimit,
            out var resolved
        ) {
            argClr = MapToReferencesPreservingArrayShape(resolved, references)
            return true
        }
        if (allowSymbolicErasure || TypeSymbol.RequiresSymbolicProjection(arg)) &&
            TypeSymbol.RequiresSymbolicProjection(arg) {
            erasedToPlaceholder = true
            return TryResolvePlaceholderReflectionType(references, openParam, out argClr)
        }
        argClr = nil
        return false
    }

    private func TryResolvePlaceholderReflectionType(
        references ReferenceResolver?,
        openParam Type?,
        @NotNullWhen(true) out placeholderClr Type?
    ) bool {
        if openParam != nil &&
            (openParam.GenericParameterAttributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
            if references != nil && references.TryResolveType(
                "System.Int32",
                requireExternalVisibility: false,
                out var int32Clr
            ) {
                placeholderClr = int32Clr
                return true
            }
            placeholderClr = typeof(int32)
            return true
        }
        return TryResolveObjectReflectionType(references, out placeholderClr)
    }

    internal func MapToReferencesPreservingArrayShape(type Type, references ReferenceResolver?) Type {
        if references == nil || references.IsHostBacked || IsOwnedByResolverMetadataContext(type, references) {
            return type
        }
        if type.IsArray {
            let elem = type.GetElementType()!!
            let mappedElem = MapToReferencesPreservingArrayShape(elem, references)
            if object.ReferenceEquals(mappedElem, elem) {
                return type
            }
            return if type.IsSZArray {
                mappedElem.MakeArrayType()
            } else {
                mappedElem.MakeArrayType(type.GetArrayRank())
            }
        }
        if type.IsByRef {
            let elem = type.GetElementType()!!
            let mappedElem = MapToReferencesPreservingArrayShape(elem, references)
            return if object.ReferenceEquals(mappedElem, elem) {
                type
            } else {
                mappedElem.MakeByRefType()
            }
        }
        if type.IsPointer {
            let elem = type.GetElementType()!!
            let mappedElem = MapToReferencesPreservingArrayShape(elem, references)
            return if object.ReferenceEquals(mappedElem, elem) {
                type
            } else {
                mappedElem.MakePointerType()
            }
        }
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            let def = type.GetGenericTypeDefinition()
            let mappedDef = MapToReferencesPreservingArrayShape(def, references)
            let args = type.GetGenericArguments()
            let mappedArgs = [args.Length]Type
            var changed = !object.ReferenceEquals(mappedDef, def)
            for var i = 0; i < args.Length; i++ {
                mappedArgs[i] = MapToReferencesPreservingArrayShape(args[i], references)
                if !object.ReferenceEquals(mappedArgs[i], args[i]) {
                    changed = true
                }
            }
            return if !changed {
                type
            } else {
                mappedDef.MakeGenericType(mappedArgs)
            }
        }
        if IsOwnedByResolverMetadataContext(type, references) {
            return type
        }
        return references.MapClrTypeToReferences(type) ?? type
    }

    private func IsOwnedByResolverMetadataContext(type Type, references ReferenceResolver) bool {
        let asm = type.Assembly
        if !ReferenceResolver.IsExternalMetadataLoadContextAssembly(asm) {
            return false
        }
        for refAsm in references.Assemblies {
            if object.ReferenceEquals(refAsm, asm) {
                return true
            }
        }
        if !type.IsArray && !type.IsByRef && !type.IsPointer {
            let probe = if type.IsGenericType && !type.IsGenericTypeDefinition {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
            if probe.FullName is {} fullName && references.TryResolveType(fullName, out var inResolver) {
                return object.ReferenceEquals(inResolver.Assembly, asm)
            }
        }
        return false
    }

    internal func TryResolveMetadataDefinitionReflectionType(
        definition MetadataTypeSymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        if references != nil {
            return references.TryResolveMetadataType(definition, out clrType)
        }
        let targetMvid = TryGetModuleMvid(definition.Module)
        if targetMvid != Guid.Empty {
            for assembly in AppDomain.CurrentDomain.GetAssemblies() {
                if TryGetAssemblyMvid(assembly) == targetMvid {
                    if SafeGetAssemblyType(assembly, definition.FullName) is {} found {
                        clrType = found
                        return true
                    }
                }
            }
        }
        if definition.Module.IsCoreLibrary {
            if SafeGetAssemblyType(typeof(object).Assembly, definition.FullName) is {} coreFound {
                clrType = coreFound
                return true
            }
        }
        clrType = nil
        return false
    }

    private func TryResolveNullableOpenReflectionType(
        references ReferenceResolver?,
        @NotNullWhen(true) out nullableOpen Type?
    ) bool {
        if references != nil {
            return references.TryResolveType("System.Nullable`1", requireExternalVisibility: false, out nullableOpen) &&
                nullableOpen != nil
        }
        nullableOpen = typeof(Nullable[_])
        return true
    }

    private func TryResolveObjectReflectionType(
        references ReferenceResolver?,
        @NotNullWhen(true) out objectType Type?
    ) bool {
        if references != nil {
            return references.TryResolveType("System.Object", requireExternalVisibility: false, out objectType) &&
                objectType != nil
        }
        objectType = typeof(object)
        return true
    }

    private func SafeGetAssemblyType(assembly Assembly, fullName string) Type? {
        try {
            return assembly.GetType(fullName, throwOnError: false, ignoreCase: false)
        } catch (Exception) {
            return nil
        }
    }

    /// Resolves the inner reflection (cref:Type) of an async return type, supporting both legacy and handle-backed symbols.
    internal func TryResolveAsyncInnerReflectionType(returnType TypeSymbol?, references ReferenceResolver?) Type? {
        if returnType == nil {
            return nil
        }
        if returnType is ImportedTypeSymbol imported {
            return imported.ReifyClosedClrType()
        }
        return if TryGetReflectionType(returnType, references, out var resolved) {
            resolved
        } else {
            nil
        }
    }

    /// Resolves a required reflection (cref:Type) for a compiler-facing runtime type.
    internal func GetRequiredReflectionType(type TypeSymbol, references ReferenceResolver?, message string) Type {
        if TryGetReflectionType(type, references, out var resolved) {
            return resolved
        }
        return Invariant.Required(default(Type?), message, expression: "type")
    }

    /// Resolves the `Key` and `Value` properties and symbolic types of a `KeyValuePair<K, V>` type symbol.
    internal func ResolveKeyValuePairProperties(
        kvpType TypeSymbol,
        out keyProp PropertyInfo,
        out valueProp PropertyInfo,
        out keyAccessType TypeSymbol,
        out valueAccessType TypeSymbol,
        references ReferenceResolver? = nil
    ) {
        let kvpClr = if TryGetLegacyClrType(kvpType, out var legacyClr) {
            legacyClr
        } else if TryGetReflectionType(kvpType, references, out var resolvedKvpClr, allowSymbolicErasure: true) {
            resolvedKvpClr
        } else {
            Invariant.Required(
                default(Type?),
                "a KeyValuePair has a resolvable CLR representation",
                expression: "kvpType"
            )
        }
        keyProp = Invariant.Required(
            kvpClr.GetProperty("Key"),
            "KeyValuePair<K, V> declares a public Key property",
            expression: "kvpClr.GetProperty(\"Key\")"
        )
        valueProp = Invariant.Required(
            kvpClr.GetProperty("Value"),
            "KeyValuePair<K, V> declares a public Value property",
            expression: "kvpClr.GetProperty(\"Value\")"
        )
        keyAccessType = ClrNullability.GetPropertyTypeSymbol(keyProp)
        valueAccessType = ClrNullability.GetPropertyTypeSymbol(valueProp)
        if UnwrapModifiersAndPlatform(kvpType) is ConstructedMetadataTypeSymbol constructedKvp &&
            constructedKvp.TypeArguments.Length == 2 {
            keyAccessType = constructedKvp.TypeArguments[0]
            valueAccessType = constructedKvp.TypeArguments[1]
        } else if kvpType is ImportedTypeSymbol kvpImp &&
            kvpImp.HasSubstitutableTypeArgument &&
            kvpImp.TypeArguments.Length == 2 {
            keyAccessType = kvpImp.TypeArguments[0]
            valueAccessType = kvpImp.TypeArguments[1]
        }
    }

    /// Resolves the synchronous `Dispose()` method for an imported enumerator type, if disposable.
    internal func ResolveSyncEnumeratorDisposeMethod(
        enumeratorType TypeSymbol?,
        references ReferenceResolver? = nil
    ) MethodInfo? {
        if enumeratorType == nil {
            return nil
        }
        if TryGetLegacyClrType(enumeratorType, out var clrType) {
            return MemberLookup.ResolveClrSyncEnumeratorDispose(clrType)
        }
        if TryGetReflectionType(enumeratorType, references, out var resolvedClr, allowSymbolicErasure: true) {
            return MemberLookup.ResolveClrSyncEnumeratorDispose(resolvedClr)
        }
        if TryGetOwnerImageSet(enumeratorType, out var imageSet) {
            let context = GetOrCreateImportContext(imageSet, enumeratorType)
            if MetadataPatternShapes.TryResolveDisposableShape(imageSet, enumeratorType, out var shape, context) &&
                shape != nil &&
                !shape.IsPatternBased {
                return typeof(IDisposable).GetMethod("Dispose", Type.EmptyTypes)
            }
        }
        return nil
    }

    /// Resolves a required instance method with the given name and parameter count on an imported type.
    internal func GetRequiredInstanceMethod(
        type TypeSymbol,
        name string,
        parameterCount int32,
        message string
    ) MethodInfo {
        let clrType = Invariant.Required(type.ClrType, message, expression: "type")
        return clrType.GetMethods().Single(
            (m MethodInfo) -> m.Name == name && m.GetParameters().Length == parameterCount
        )
    }

    /// Finds a parameterless `ToString()` method on an imported type, or `null` when unavailable.
    internal func FindParameterlessToString(type TypeSymbol?, references ReferenceResolver? = nil) MethodInfo? {
        if TryGetLegacyClrType(type, out var clrType) {
            return clrType.GetMethodSafe("ToString", Type.EmptyTypes)
        }
        if TryGetReflectionType(type, references, out var resolvedClr, allowSymbolicErasure: true) {
            return resolvedClr.GetMethodSafe("ToString", Type.EmptyTypes)
        }
        return nil
    }

    /// Resolves the reflected field or property storage on an imported aggregate (cref:StructSymbol).
    internal func TryResolveImportedStructMember(
        structType StructSymbol,
        field FieldSymbol?,
        property PropertySymbol?,
        @NotNullWhen(true) out member MemberInfo?
    ) bool {
        if structType.ClrType is not{} clrType {
            member = nil
            return false
        }
        let resolved MemberInfo? = if field is {} f {
            clrType.GetField(f.Name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
        } else if property is {} p {
            clrType.GetProperty(p.Name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
        } else {
            nil
        }
        member = Invariant.Required(resolved, "an imported initializer has reflected storage", expression: "resolved")
        return true
    }

    /// Tests whether [`candidate`](paramref) matches any method slot on [`importedType`](paramref)
    /// (or its implemented interfaces when [`isBaseType`](paramref) is `true`), handling both
    /// handle-backed metadata types and legacy reflection types.
    internal func MatchesImportedInterfaceSlot(
        importedType TypeSymbol,
        isBaseType bool,
        candidate FunctionSymbol
    ) bool {
        if TryGetOwnerImageSet(importedType, out var imageSet) {
            return MatchesHandleBackedInterfaceSlot(imageSet, importedType, isBaseType, candidate)
        }
        if TryGetLegacyClrType(importedType, out var clrType) {
            return MatchesLegacyClrInterfaceSlot(clrType, isBaseType, candidate)
        }
        return false
    }

    /// Tests whether static field or property [`member`](paramref) named [`name`](paramref) is owned by
    /// [`effectiveType`](paramref) in flattened hierarchy lookup.
    internal func MatchesStaticImportedPropertyOrField(effectiveType TypeSymbol, name string, member MemberInfo) bool {
        if TryGetOwnerImageSet(effectiveType, out var imageSet) {
            return MatchesHandleBackedStaticPropertyOrField(imageSet, effectiveType, name, member)
        }
        if TryGetLegacyClrType(effectiveType, out var clrType) {
            let expected MemberInfo? = switch member {
                case FieldInfo{IsStatic: true}: ClrTypeUtilities.SafeGetField(clrType, name, StaticHierarchyFlags)
                case property is PropertyInfo when(property.GetMethod ?? property.SetMethod)?.IsStatic == true:
                ClrTypeUtilities.SafeGetProperty(clrType, name, StaticHierarchyFlags)
                default: default(MemberInfo?)
            }
            return expected != nil && member.Equals(expected)
        }
        return false
    }

    /// Tests whether static method [`selectedMethod`](paramref) is owned by [`effectiveType`](paramref)
    /// in flattened hierarchy lookup.
    internal func MatchesStaticImportedMethod(
        effectiveType TypeSymbol,
        selectedMethod MethodInfo,
        sameClrMethod(MethodInfo, MethodInfo) -> bool
    ) bool {
        let definition = if selectedMethod.IsGenericMethod && !selectedMethod.IsGenericMethodDefinition {
            selectedMethod.GetGenericMethodDefinition()
        } else {
            selectedMethod
        }
        if TryGetOwnerImageSet(effectiveType, out var imageSet) {
            return MatchesHandleBackedStaticMethod(imageSet, effectiveType, definition)
        }
        if TryGetLegacyClrType(effectiveType, out var clrType) {
            return ClrTypeUtilities.SafeGetMethods(clrType, StaticHierarchyFlags).Any(
                (candidate MethodInfo) -> sameClrMethod(candidate, definition)
            )
        }
        return false
    }

    /// Tests whether constrained static interface method [`selectedMethod`](paramref) declared on [`owner`](paramref)
    /// is reachable through [`constraint`](paramref).
    internal func MatchesConstrainedStaticImportedMethod(
        owner TypeSymbol,
        constraint TypeSymbol,
        selectedMethod MethodInfo,
        sameClrMethod(MethodInfo, MethodInfo) -> bool
    ) bool {
        let definition = if selectedMethod.IsGenericMethod && !selectedMethod.IsGenericMethodDefinition {
            selectedMethod.GetGenericMethodDefinition()
        } else {
            selectedMethod
        }
        if TryGetOwnerImageSet(owner, out var ownerSet) && TryGetOwnerImageSet(constraint, out _) {
            return MatchesHandleBackedConstrainedStaticMethod(ownerSet, owner, constraint, definition)
        }
        if TryGetLegacyClrType(owner, out var declaringType) &&
            TryGetLegacyClrType(constraint, out var constraintType) {
            let expectedDeclaring = declaringType
            return ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(
                constraintType,
                BindingFlags.Public | BindingFlags.Static
            )
                .Any(
                (candidate MethodInfo) -> expectedDeclaring.Equals(candidate.DeclaringType) &&
                    sameClrMethod(candidate, definition)
            )
        }
        return false
    }

    private func MatchesHandleBackedInterfaceSlot(
        imageSet ReferenceImageSet,
        importedType TypeSymbol,
        isBaseType bool,
        candidate FunctionSymbol
    ) bool {
        let context = CompilationImportContext(imageSet)
        let queue = Queue[TypeSymbol]()
        let visited = List[TypeSymbol]()
        let enqueue = (iface TypeSymbol) -> {
            let bare = UnwrapModifiersAndPlatform(iface)
            if bare != nil && IsImportedInterface(bare) && !ContainsEquivalent(imageSet, visited, bare, context) {
                visited.Add(bare)
                queue.Enqueue(bare)
            }
        }

        if isBaseType {
            for inherited in MetadataAssignability.GetAllInterfaces(imageSet, importedType, context) {
                enqueue(inherited)
            }
        } else {
            enqueue(importedType)
        }

        while queue.Count > 0 {
            let current = queue.Dequeue()
            var definition MetadataTypeSymbol?
            var typeArgs = ImmutableArray[TypeSymbol].Empty
            if current is ConstructedMetadataTypeSymbol constructed {
                definition = constructed.Definition
                typeArgs = constructed.TypeArguments
            } else if current is MetadataTypeSymbol metadataDef {
                definition = metadataDef
            }
            if definition != nil {
                for method in definition.Methods {
                    if MatchesHandleBackedInterfaceMethod(imageSet, method, typeArgs, candidate, context) {
                        return true
                    }
                }
            }
            for baseIface in MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(imageSet, current, context) {
                enqueue(baseIface)
            }
        }
        return false
    }

    private func MatchesHandleBackedInterfaceMethod(
        imageSet ReferenceImageSet,
        slot MetadataMethodSymbol,
        declaringTypeArgs ImmutableArray[TypeSymbol],
        candidate FunctionSymbol,
        context CompilationImportContext
    ) bool {
        if (slot.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
            return false
        }
        let isStatic = (slot.Flags & MethodAttributes.Static) != 0
        if isStatic != candidate.IsStatic ||
            slot.Name != candidate.Name ||
            slot.GenericParameters.Parameters.Length != candidate.TypeParameters.Length {
            return false
        }
        let signature = MetadataTypeSubstitution.SubstituteMethodSignature(
            imageSet,
            slot,
            declaringTypeArgs,
            context: context
        )
        if signature.Parameters.Length != candidate.Parameters.Length {
            return false
        }
        for var i = 0; i < signature.Parameters.Length; i++ {
            let slotParam = MetadataModifiers.Strip(signature.Parameters[i].Type)
            let candParam = candidate.Parameters[i].Type
            if !TypeSymbol.ContainsTypeParameter(slotParam) && !TypeSymbol.ContainsTypeParameter(candParam) &&
                !AreSlotParametersEquivalent(imageSet, slotParam, candParam, context) {
                return false
            }
        }
        return true
    }

    private func AreSlotParametersEquivalent(
        imageSet ReferenceImageSet,
        slotParam TypeSymbol,
        candidateParam TypeSymbol,
        context CompilationImportContext
    ) bool {
        let left = UnwrapModifiersAndPlatform(slotParam) ?? slotParam
        let right = UnwrapModifiersAndPlatform(candidateParam) ?? candidateParam
        let normLeft = MetadataTypeSubstitution.NormalizeSourceLinkedType(imageSet, left, context)
        let normRight = MetadataTypeSubstitution.NormalizeSourceLinkedType(imageSet, right, context)
        return MetadataAssignability.AreStructurallyEqual(imageSet, normLeft, normRight, context)
    }

    private func MatchesLegacyClrInterfaceSlot(rootClr Type, isBaseType bool, candidate FunctionSymbol) bool {
        let clrInterfaces = Queue[Type]()
        let visited = HashSet[string](StringComparer.Ordinal)
        let enqueue = (clr Type?) -> {
            if clr != nil && clr.IsInterface {
                let key = clr.AssemblyQualifiedName ?? clr.FullName ?? clr.Name
                if visited.Add(key) {
                    clrInterfaces.Enqueue(clr)
                }
            }
        }
        if isBaseType {
            for inherited in ClrTypeUtilities.SafeGetInterfaces(rootClr) {
                enqueue(inherited)
            }
        } else {
            enqueue(rootClr)
        }
        let bindingFlags = BindingFlags.Public |
        BindingFlags.DeclaredOnly |
        (
            if candidate.IsStatic {
                BindingFlags.Static
            } else {
                BindingFlags.Instance
            }
        )
        while clrInterfaces.Count > 0 {
            let clrIface = clrInterfaces.Dequeue()
            for method in clrIface.GetMethods(bindingFlags) {
                if MatchesLegacyClrInterfaceMethod(method, candidate) {
                    return true
                }
            }
            for inherited in ClrTypeUtilities.SafeGetInterfaces(clrIface) {
                enqueue(inherited)
            }
        }
        return false
    }

    private func MatchesLegacyClrInterfaceMethod(slot MethodInfo, candidate FunctionSymbol) bool {
        let slotParams = slot.GetParameters()
        if slot.Name != candidate.Name || slotParams.Length != candidate.Parameters.Length || slot.GetGenericArguments()
            .Length != candidate
            .TypeParameters
            .Length {
            return false
        }
        for var i = 0; i < slotParams.Length; i++ {
            let slotClr = slotParams[i].ParameterType
            let candidateClr = candidate.Parameters[i].Type.ClrType
            if !slotClr.ContainsGenericParameters && candidateClr != nil && !ClrTypeUtilities.AreSame(
                slotClr,
                candidateClr
            ) {
                return false
            }
        }
        return true
    }

    private func MatchesHandleBackedStaticPropertyOrField(
        imageSet ReferenceImageSet,
        effectiveType TypeSymbol,
        name string,
        member MemberInfo
    ) bool {
        let context = GetOrCreateImportContext(imageSet, effectiveType)
        let visited = List[TypeSymbol]()
        var current TypeSymbol? = UnwrapModifiersAndPlatform(effectiveType)
        while current != nil && !ContainsEquivalent(imageSet, visited, current, context) {
            visited.Add(current)
            let definition = ExtractDefinition(current)
            if definition != nil {
                if member is FieldInfo{IsStatic: true} fieldInfo {
                    for field in definition.GetFields(name) {
                        if (field.Flags & FieldAttributes.Static) != 0 {
                            return OwnerTypeMatchesReflectionType(current, fieldInfo.DeclaringType)
                        }
                    }
                } else if member is PropertyInfo propInfo &&
                    (propInfo.GetMethod ?? propInfo.SetMethod)?.IsStatic == true {
                    for propSym in definition.GetProperties(name) {
                        let accessorHandle = if !propSym.Getter.IsNil {
                            propSym.Getter
                        } else {
                            propSym.Setter
                        }
                        if !accessorHandle.IsNil &&
                            (
                            definition.Module.Reader.GetMethodDefinition(accessorHandle).Attributes &
                            MethodAttributes.Static
                        ) != 0 {
                            return OwnerTypeMatchesReflectionType(current, propInfo.DeclaringType)
                        }
                    }
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
        }
        return false
    }

    private func MatchesHandleBackedStaticMethod(
        imageSet ReferenceImageSet,
        effectiveType TypeSymbol,
        definition MethodInfo
    ) bool {
        let context = GetOrCreateImportContext(imageSet, effectiveType)
        let visited = List[TypeSymbol]()
        let expectedParams = definition.GetParameters().Length
        let expectedGenericArity = if definition.IsGenericMethod {
            definition.GetGenericArguments().Length
        } else {
            0
        }
        var current TypeSymbol? = UnwrapModifiersAndPlatform(effectiveType)
        while current != nil && !ContainsEquivalent(imageSet, visited, current, context) {
            visited.Add(current)
            let typeDef = ExtractDefinition(current)
            if typeDef != nil && OwnerTypeMatchesReflectionType(current, definition.DeclaringType) {
                for method in typeDef.GetMethods(definition.Name) {
                    if (method.Flags & MethodAttributes.Static) != 0 &&
                        method.GenericParameters.Parameters.Length == expectedGenericArity &&
                        method.Signature.Parameters.Length == expectedParams {
                        return true
                    }
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
        }
        return false
    }

    private func MatchesHandleBackedConstrainedStaticMethod(
        imageSet ReferenceImageSet,
        owner TypeSymbol,
        constraint TypeSymbol,
        definition MethodInfo
    ) bool {
        let context = GetOrCreateImportContext(imageSet, constraint)
        let ownerBare = UnwrapModifiersAndPlatform(owner)
        let constraintBare = UnwrapModifiersAndPlatform(constraint)
        if ownerBare == nil || constraintBare == nil {
            return false
        }
        var reachable = MetadataAssignability.AreStructurallyEqual(imageSet, constraintBare, ownerBare, context)
        if !reachable {
            for iface in MetadataAssignability.GetAllInterfaces(imageSet, constraintBare, context) {
                if MetadataAssignability.AreStructurallyEqual(imageSet, iface, ownerBare, context) {
                    reachable = true
                    break
                }
            }
        }
        if !reachable {
            return false
        }
        let ownerDef = ExtractDefinition(ownerBare)
        if ownerDef == nil || !OwnerTypeMatchesReflectionType(ownerBare, definition.DeclaringType) {
            return false
        }
        let expectedParams = definition.GetParameters().Length
        let expectedGenericArity = if definition.IsGenericMethod {
            definition.GetGenericArguments().Length
        } else {
            0
        }
        for method in ownerDef.GetMethods(definition.Name) {
            if (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                (method.Flags & MethodAttributes.Static) != 0 &&
                method.GenericParameters.Parameters.Length == expectedGenericArity &&
                method.Signature.Parameters.Length == expectedParams {
                return true
            }
        }
        return false
    }

    private func ExtractDefinition(type TypeSymbol) MetadataTypeSymbol? -> switch type {
        case metadataDef is MetadataTypeSymbol: metadataDef
        case constructed is ConstructedMetadataTypeSymbol: constructed.Definition
        default: default(MetadataTypeSymbol?)
    }

    /// Compares a symbol type (preserving constructed generic arguments, arrays, nullables, and declaring module MVID)
    /// against a reflection (cref:Type) declaring owner.
    internal func OwnerTypeMatchesReflectionType(symbol TypeSymbol?, reflectionType Type?) bool {
        if symbol == nil || reflectionType == nil {
            return false
        }
        let current = UnwrapModifiersAndPlatform(symbol)
        if current == nil {
            return false
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) && IsValueType(nullableUnderlying) {
            if !reflectionType.IsGenericType ||
                reflectionType.IsGenericTypeDefinition ||
                reflectionType.GetGenericTypeDefinition().FullName != "System.Nullable`1" {
                return false
            }
            return OwnerTypeMatchesReflectionType(nullableUnderlying, reflectionType.GetGenericArguments()[0])
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            if !reflectionType.IsGenericType {
                return false
            }
            let reflectionDef = if reflectionType.IsGenericTypeDefinition {
                reflectionType
            } else {
                reflectionType.GetGenericTypeDefinition()
            }
            if !MetadataDefinitionMatchesReflectionType(constructed.Definition, reflectionDef) {
                return false
            }
            if reflectionType.IsGenericTypeDefinition {
                return true
            }
            let reflectionArgs = reflectionType.GetGenericArguments()
            if constructed.TypeArguments.Length != reflectionArgs.Length {
                return false
            }
            for var i = 0; i < reflectionArgs.Length; i++ {
                if !OwnerTypeMatchesReflectionType(constructed.TypeArguments[i], reflectionArgs[i]) {
                    return false
                }
            }
            return true
        }
        if current is MetadataTypeSymbol metadataDef {
            if reflectionType.IsGenericType && !reflectionType.IsGenericTypeDefinition {
                return false
            }
            return MetadataDefinitionMatchesReflectionType(metadataDef, reflectionType)
        }
        if current is MetadataArrayTypeSymbol metadataArray {
            return reflectionType.IsArray && reflectionType.GetArrayRank() == 1 &&
                reflectionType.IsSZArray == metadataArray.IsVector &&
                OwnerTypeMatchesReflectionType(metadataArray.ElementType, reflectionType.GetElementType())
        }
        if current is RectangularArrayTypeSymbol rectArray {
            return reflectionType.IsArray && reflectionType.GetArrayRank() == rectArray.Rank &&
                OwnerTypeMatchesReflectionType(rectArray.ElementType, reflectionType.GetElementType())
        }
        if current is SliceTypeSymbol sliceType {
            return reflectionType.IsSZArray &&
                OwnerTypeMatchesReflectionType(sliceType.ElementType, reflectionType.GetElementType())
        }
        if current is ArrayTypeSymbol arrayType {
            return reflectionType.IsSZArray &&
                OwnerTypeMatchesReflectionType(arrayType.ElementType, reflectionType.GetElementType())
        }
        if current is PointerTypeSymbol ptrType {
            return reflectionType.IsPointer &&
                OwnerTypeMatchesReflectionType(ptrType.PointeeType, reflectionType.GetElementType())
        }
        if current is ByRefTypeSymbol byRefType {
            return reflectionType.IsByRef &&
                OwnerTypeMatchesReflectionType(byRefType.PointeeType, reflectionType.GetElementType())
        }
        if current is TypeParameterSymbol tp {
            return reflectionType.IsGenericParameter &&
                tp.Ordinal == reflectionType.GenericParameterPosition &&
                tp.IsMethodTypeParameter == (reflectionType.DeclaringMethod != nil)
        }
        let special = LayoutHostTypes.TryGetSpecialType(current)
        if special != SpecialType.None && LayoutHostTypes.TryGetBuiltInHostType(special, out var builtIn) &&
            builtIn != nil {
            return ClrTypeUtilities.AreSame(builtIn, reflectionType)
        }
        if current.ClrType is {} legacyClr {
            return ClrTypeUtilities.AreSame(legacyClr, reflectionType)
        }
        return false
    }

    internal func MetadataDefinitionMatchesReflectionType(
        definition MetadataTypeSymbol,
        reflectionDefinition Type
    ) bool {
        if !string.Equals(definition.FullName, reflectionDefinition.FullName, StringComparison.Ordinal) {
            return false
        }
        let defMvid = TryGetModuleMvid(definition.Module)
        let refMvid = TryGetReflectionTypeMvid(reflectionDefinition)
        if defMvid != Guid.Empty && refMvid != Guid.Empty {
            if defMvid == refMvid {
                return true
            }
            return definition.Module.IsCoreLibrary && MetadataTypeKeys.IsCoreLibrary(reflectionDefinition.Assembly)
        }
        if definition.Module.IsCoreLibrary && MetadataTypeKeys.IsCoreLibrary(reflectionDefinition.Assembly) {
            return true
        }
        return string.Equals(
            definition.Module.Identity.Name,
            reflectionDefinition.Assembly.GetName().Name,
            StringComparison.OrdinalIgnoreCase
        )
    }

    internal func TryGetModuleMvid(module MetadataModule) Guid {
        let handle = module.Reader.GetModuleDefinition().Mvid
        return if handle.IsNil {
            Guid.Empty
        } else {
            module.Reader.GetGuid(handle)
        }
    }

    internal func TryGetAssemblyMvid(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func TryGetReflectionTypeMvid(type Type) Guid {
        try {
            return type.Module.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func ContainsEquivalent(
        imageSet ReferenceImageSet,
        visited List[TypeSymbol],
        candidate TypeSymbol,
        context CompilationImportContext
    ) bool {
        for existing in visited {
            if MetadataAssignability.AreStructurallyEqual(imageSet, existing, candidate, context) {
                return true
            }
        }
        return false
    }
}
