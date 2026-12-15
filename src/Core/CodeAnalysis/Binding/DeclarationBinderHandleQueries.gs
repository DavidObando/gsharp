// <copyright file="DeclarationBinderHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Runtime.CompilerServices
import System.Text

/// Model-agnostic type and member queries for (cref:DeclarationBinder) and (cref:KnownAttributes)
/// over handle-backed metadata symbols and legacy reflection symbols (ADR-0209 PR 6e-ii).
internal shared class DeclarationBinderHandleQueries {
    private const InAttributeFullName string = "System.Runtime.InteropServices.InAttribute"
    private const IsExternalInitFullName string = "System.Runtime.CompilerServices.IsExternalInit"
    private const AttributeFullName string = "System.Attribute"
    private const AttributeUsageNamespace string = "System"
    private const AttributeUsageName string = "AttributeUsageAttribute"
    private const SystemTypeFullName string = "System.Type"
    private const CancellationTokenFullName string = "System.Threading.CancellationToken"
    private const ValueTaskFullName string = "System.Threading.Tasks.ValueTask"
    private const GenericValueTaskFullName string = "System.Threading.Tasks.ValueTask`1"
    private const UnscopedRefNamespace string = "System.Diagnostics.CodeAnalysis"
    private const UnscopedRefName string = "UnscopedRefAttribute"
    private const MaxHierarchyDepth int32 = 64

    private let MetadataInheritanceModes ConditionalWeakTable[
        MetadataModule,
        Dictionary[int32, ImportedInheritanceMode]
    ] = ConditionalWeakTable[MetadataModule, Dictionary[int32, ImportedInheritanceMode]]()

    // -------------------------------------------------------------------------
    // Unwrapping & definition extraction
    // -------------------------------------------------------------------------

    /// Unwraps custom modifiers, lazy annotations, and platform wrappers while keeping
    /// stated nullable wrappers intact so `Nullable<V>` remains distinct from `V`.
    internal func UnwrapModifiersAndPlatformKeepingStatedNullable(type TypeSymbol?) TypeSymbol? {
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
            break
        }
        return current
    }

    /// Extracts the handle-backed (cref:MetadataTypeSymbol) definition, type arguments, and owning
    /// (cref:ReferenceImageSet) from [`type`](paramref).
    internal func TryGetMetadataDefinitionAndArgs(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            definition = md
            typeArguments = ImmutableArray[TypeSymbol].Empty
            imageSet = md.Module.Set
            return true
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            definition = constructed.Definition
            typeArguments = constructed.TypeArguments
            imageSet = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        imageSet = nil
        return false
    }

    /// Extracts the handle-backed (cref:MetadataTypeSymbol) definition from [`type`](paramref).
    internal func TryGetMetadataDefinition(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?
    ) bool -> TryGetMetadataDefinitionAndArgs(type, out definition, out _, out _)

    /// Tells whether [`type`](paramref) represents an imported base class or interface candidate
    /// (handle-backed or legacy).
    internal func IsImportedBaseOrInterfaceCandidate(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if TryGetMetadataDefinition(type, out _) {
            return true
        }
        return MetadataTypeSymbolQueries.HasLegacyClrType(type)
    }

    /// Returns the nearest imported base type (handle-backed or legacy) in [`type`](paramref)'s hierarchy,
    /// with any enclosing source generic type arguments substituted.
    internal func GetNearestImportedBase(type StructSymbol) TypeSymbol? {
        for candidate in type.GetHierarchy() {
            if candidate.ImportedBaseType is {} imported && IsImportedBaseOrInterfaceCandidate(imported) {
                return SubstituteTypeForStructOwner(candidate, imported)
            }
        }
        return nil
    }

    /// Returns the containing namespace of an imported or built-in type symbol, or `null`.
    internal func GetContainingNamespace(type TypeSymbol?) string? {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return nil
        }
        if bare is MetadataTypeSymbol md {
            return md.ContainingNamespace
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return constructed.ContainingNamespace
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return clr.Namespace
        }
        return nil
    }

    /// Extracts the open generic parameter count when [`type`](paramref) is an unconstructed
    /// imported generic type definition.
    internal func TryGetOpenGenericArity(type TypeSymbol?, out arity int32) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            arity = md.GenericParameters.Length
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsGenericTypeDefinition {
            arity = clr.GetGenericArguments().Length
            return true
        }
        arity = 0
        return false
    }

    /// Tells whether [`type`](paramref) is an unsealed imported class (handle-backed or legacy).
    internal func IsImportedUnsealedClass(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.IsInterface && !md.Kinds.IsValueType && !md.Kinds.IsSealed
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            return !def.IsInterface && !def.Kinds.IsValueType && !def.Kinds.IsSealed
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsClass && !clr.IsSealed
    }

    /// Tells whether [`type`](paramref) is a legal imported reference class constraint.
    internal func IsImportedReferenceClassConstraint(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.IsInterface && !md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            return !def.IsInterface && !def.Kinds.IsValueType
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsClass && !clr.IsValueType
    }

    /// Checks CLR eligibility, C# 15 closed-type metadata, and G# assembly inheritance policy
    /// for an imported base class (handle-backed or legacy).
    internal func IsInheritableImportedClass(type TypeSymbol?, references ReferenceResolver?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return IsInheritableMetadataClass(md, references)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            return IsInheritableMetadataClass(constructed.Definition, references)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            ImportedAssemblySemantics.IsInheritableClass(clr)
    }

    private func IsInheritableMetadataClass(definition MetadataTypeSymbol, references ReferenceResolver?) bool {
        if definition.IsInterface || definition.Kinds.IsValueType || definition.Kinds.IsSealed {
            return false
        }
        if ClosedTypeMetadata.IsClosedType(definition) {
            return false
        }
        if TryGetMetadataInheritanceMode(definition, out var mode) {
            return mode == ImportedInheritanceMode.Open
        }
        if MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(
            definition,
            references,
            out var bridgedClr
        ) {
            return ImportedAssemblySemantics.IsInheritableClass(bridgedClr)
        }
        return true
    }

    /// Reads the `GSharp.TypeSemantics` inheritance mode for [`definition`](paramref) directly from
    /// its declaring module's `[assembly: AssemblyMetadataAttribute]` rows without reflection.
    internal func TryGetMetadataInheritanceMode(definition MetadataTypeSymbol, out mode ImportedInheritanceMode) bool {
        let token = MetadataTokens.GetToken(definition.Handle)
        let byToken = MetadataInheritanceModes.GetValue(definition.Module, ReadModuleInheritanceModes)
        return byToken.TryGetValue(token, out mode)
    }

    private func ReadModuleInheritanceModes(module MetadataModule) Dictionary[int32, ImportedInheritanceMode] {
        let result = Dictionary[int32, ImportedInheritanceMode]()
        let reader = module.Reader
        try {
            for handle in reader.GetCustomAttributes(EntityHandle.AssemblyDefinition) {
                let attr = reader.GetCustomAttribute(handle)
                if attr.Value.IsNil || !MetadataAttributes.IsAttribute(
                    reader,
                    attr,
                    MetadataAttributes.ReflectionNamespace,
                    MetadataAttributes.AssemblyMetadataName
                ) {
                    continue
                }
                var key string?
                var val string?
                try {
                    var blob = reader.GetBlobReader(attr.Value)
                    if blob.RemainingBytes < 4 || blob.ReadUInt16() != 0x0001 {
                        continue
                    }
                    key = blob.ReadSerializedString()
                    if !string.Equals(
                        key,
                        ImportedAssemblySemantics.TypeSemanticsMetadataKey,
                        StringComparison.Ordinal
                    ) ||
                        blob.RemainingBytes < 1 {
                        continue
                    }
                    val = blob.ReadSerializedString()
                } catch (BadImageFormatException) {
                    continue
                }
                if string.IsNullOrWhiteSpace(val) {
                    continue
                }
                let parts = val.Split('|')
                if parts.Length < 4 || !int32.TryParse(parts[0], out var metadataToken) {
                    continue
                }
                let inheritanceMode = if parts.Length > 4 {
                    (
                        switch parts[4] {
                            case "open": ImportedInheritanceMode.Open
                            case "closed": ImportedInheritanceMode.Closed
                            case "sealed": ImportedInheritanceMode.SealedHierarchy
                            default: ImportedInheritanceMode.Unknown
                        }
                    )
                } else {
                    ImportedInheritanceMode.Unknown
                }
                result[metadataToken] = inheritanceMode
            }
        } catch (BadImageFormatException) {
            return result
        }
        return result
    }

    /// Searches [`type`](paramref)'s base-class chain, interfaces, and generic arguments for a
    /// missing assembly reference (handle-backed or legacy).
    internal func TryFindMissingHierarchyReference(
        type TypeSymbol?,
        references ReferenceResolver?,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(type, out var definition, out var typeArgs, out var imageSet) {
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, type)
            for arg in typeArgs {
                if TryFindMissingInTypeGraph(imageSet, arg, context, visited, 0, out info) {
                    return true
                }
            }
            return TryFindMissingInMetadataHierarchy(imageSet, definition, typeArgs, context, visited, 0, out info)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(clr, references, out info)
        }
        return false
    }

    private func TryFindMissingInMetadataHierarchy(
        imageSet ReferenceImageSet,
        definition MetadataTypeSymbol,
        typeArgs ImmutableArray[TypeSymbol],
        context CompilationImportContext,
        visited HashSet[TypeSymbol],
        depth int32,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if depth > MaxHierarchyDepth || !visited.Add(definition) {
            return false
        }
        if definition.BaseDefinition is {} baseDefRef &&
            !baseDefRef.IsResolved &&
            baseDefRef.Missing is {} missingBase {
            info = MissingAssemblyReferenceInfo(
                missingBase.FullName,
                missingBase.AssemblyIdentity?.Name ?? string.Empty
            )
            return true
        }
        if definition.BaseType is {} rawBase {
            let substitutedBase = if !typeArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.Substitute(
                    imageSet,
                    rawBase,
                    MetadataTypeMap.ForType(definition, typeArgs),
                    context
                )
            } else {
                rawBase
            }
            if TryFindMissingInTypeGraph(imageSet, substitutedBase, context, visited, depth + 1, out info) {
                return true
            }
        }
        for rawIface in definition.Interfaces {
            let substitutedIface = if !typeArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.Substitute(
                    imageSet,
                    rawIface,
                    MetadataTypeMap.ForType(definition, typeArgs),
                    context
                )
            } else {
                rawIface
            }
            if TryFindMissingInTypeGraph(imageSet, substitutedIface, context, visited, depth + 1, out info) {
                return true
            }
        }
        return false
    }

    private func TryFindMissingInTypeGraph(
        imageSet ReferenceImageSet,
        type TypeSymbol?,
        context CompilationImportContext,
        visited HashSet[TypeSymbol],
        depth int32,
        out info MissingAssemblyReferenceInfo
    ) bool {
        info = default(MissingAssemblyReferenceInfo)
        if type == nil || depth > MaxHierarchyDepth {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MissingTypeSymbol missing {
            info = MissingAssemblyReferenceInfo(missing.FullName, missing.AssemblyIdentity?.Name ?? string.Empty)
            return true
        }
        if bare is MetadataTypeSymbol md {
            return TryFindMissingInMetadataHierarchy(
                imageSet,
                md,
                ImmutableArray[TypeSymbol].Empty,
                context,
                visited,
                depth + 1,
                out info
            )
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            for arg in constructed.TypeArguments {
                if TryFindMissingInTypeGraph(imageSet, arg, context, visited, depth + 1, out info) {
                    return true
                }
            }
            return TryFindMissingInMetadataHierarchy(
                imageSet,
                constructed.Definition,
                constructed.TypeArguments,
                context,
                visited,
                depth + 1,
                out info
            )
        }
        for wrapped in TypeSymbol.GetWrappedTypes(bare) {
            if TryFindMissingInTypeGraph(imageSet, wrapped, context, visited, depth + 1, out info) {
                return true
            }
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Identity & well-known type checks
    // -------------------------------------------------------------------------

    /// Compares two imported types by assembly-aware definition identity and structural arguments.
    internal func AreSameImportedType(left TypeSymbol?, right TypeSymbol?) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        let leftBare = UnwrapModifiersAndPlatformKeepingStatedNullable(left)
        let rightBare = UnwrapModifiersAndPlatformKeepingStatedNullable(right)
        if leftBare == nil || rightBare == nil {
            return false
        }
        let leftIsValueNullable = leftBare.TryGetStatedNullableUnderlying(out var leftInner) &&
            MetadataTypeSymbolQueries.IsValueType(leftInner)
        let rightIsValueNullable = rightBare.TryGetStatedNullableUnderlying(out var rightInner) &&
            MetadataTypeSymbolQueries.IsValueType(rightInner)
        if leftIsValueNullable || rightIsValueNullable {
            return leftIsValueNullable && rightIsValueNullable && AreSameImportedType(leftInner, rightInner)
        }
        let a = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(leftBare)
        let b = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rightBare)
        if a == nil || b == nil {
            return false
        }
        if object.ReferenceEquals(a, b) {
            return true
        }
        if a is MetadataTypeSymbol mdA && b is MetadataTypeSymbol mdB {
            return MetadataTypeSymbolQueries.AreSameDefinition(mdA, mdB)
        }
        if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
            if !MetadataTypeSymbolQueries.AreSameDefinition(conA.Definition, conB.Definition) ||
                conA.TypeArguments.Length != conB.TypeArguments.Length {
                return false
            }
            for var i = 0; i < conA.TypeArguments.Length; i++ {
                if !AreSameImportedType(conA.TypeArguments[i], conB.TypeArguments[i]) {
                    return false
                }
            }
            return true
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(a, out var setA) {
            let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(setA, a)
            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(b, out _) {
                return MetadataAssignability.AreStructurallyEqual(setA, a, b, ctx)
            }
            let spA = MetadataTypeSubstitution.TryGetSpecialType(setA, a)
            let spB = MetadataTypeSubstitution.TryGetSpecialType(setA, b)
            if spA != SpecialType.None && spA == spB {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var clrB) {
                return MetadataTypeMatchesReflectionType(a, clrB, references: nil)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(b, out var setB) {
            let spA = MetadataTypeSubstitution.TryGetSpecialType(setB, a)
            let spB = MetadataTypeSubstitution.TryGetSpecialType(setB, b)
            if spA != SpecialType.None && spA == spB {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var clrA) {
                return MetadataTypeMatchesReflectionType(b, clrA, references: nil)
            }
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var legacyA) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var legacyB) && ClrTypeUtilities.AreSame(
            legacyA,
            legacyB
        )
    }

    /// Tells whether [`type`](paramref) matches reflection [`clrType`](paramref) for exact storage checks.
    internal func MatchesReflectionType(type TypeSymbol?, clrType Type, references ReferenceResolver?) bool {
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) {
            return legacyClr == clrType
        }
        return MetadataTypeMatchesReflectionType(type, clrType, references)
    }

    private func MetadataTypeMatchesReflectionType(type TypeSymbol, clrType Type, references ReferenceResolver?) bool {
        if MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out var bridged) {
            return ClrTypeUtilities.AreSame(bridged, clrType)
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return MetadataDefinitionMatchesReflection(md, clrType)
        }
        if bare is ConstructedMetadataTypeSymbol con &&
            clrType.IsGenericType &&
            !clrType.IsGenericTypeDefinition &&
            MetadataDefinitionMatchesReflection(con.Definition, clrType.GetGenericTypeDefinition()) {
            let clrArgs = clrType.GetGenericArguments()
            if clrArgs.Length != con.TypeArguments.Length {
                return false
            }
            for var i = 0; i < clrArgs.Length; i++ {
                if !MetadataTypeMatchesReflectionType(con.TypeArguments[i], clrArgs[i], references) {
                    return false
                }
            }
            return true
        }
        if bare is MetadataArrayTypeSymbol arr && clrType.IsArray && clrType.GetArrayRank() == 1 &&
            arr.IsVector == clrType.IsSZArray &&
            clrType.GetElementType() is {} elemClr {
            return MetadataTypeMatchesReflectionType(arr.ElementType, elemClr, references)
        }
        return false
    }

    private func MetadataDefinitionMatchesReflection(definition MetadataTypeSymbol, clrType Type) bool {
        if !string.Equals(definition.FullName, clrType.FullName, StringComparison.Ordinal) {
            return false
        }
        let mdMvid = TryReadModuleMvid(definition.Module)
        let clrMvid = TryReadAssemblyMvid(clrType.Assembly)
        if mdMvid != Guid.Empty && clrMvid != Guid.Empty && mdMvid == clrMvid {
            return true
        }
        return definition.Module.IsCoreLibrary && IsPlatformAssemblyName(clrType.Assembly.GetName())
    }

    /// Tells whether [`type`](paramref) represents non-nullable `System.Threading.CancellationToken`.
    internal func IsCancellationToken(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let current = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if current == nil || current.IsStatedNullable {
            return false
        }
        if current is MetadataTypeSymbol md {
            return string.Equals(md.FullName, CancellationTokenFullName, StringComparison.Ordinal) &&
                md.GenericParameters.IsEmpty
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var legacyClr) && legacyClr.IsSameAs(
            typeof(System.Threading.CancellationToken)
        )
    }

    /// Tells whether [`type`](paramref) denotes `System.Decimal`.
    internal func IsDecimalType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if object.ReferenceEquals(bare, TypeSymbol.Decimal) {
            return true
        }
        if bare is MetadataTypeSymbol md {
            return md.Module.Set.IsWellKnown(md.Module, md.Handle, SpecialType.Decimal) || string.Equals(
                md.FullName,
                "System.Decimal",
                StringComparison.Ordinal
            )
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsSameAs(typeof(decimal))
    }

    /// Tells whether [`type`](paramref) denotes `System.Type`.
    internal func IsSystemType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return md.GenericParameters.IsEmpty && string.Equals(
                md.FullName,
                SystemTypeFullName,
                StringComparison.Ordinal
            )
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsSameAs(typeof(Type))
    }

    /// Tells whether [`type`](paramref) is a CLR primitive type (`bool`, `char`, signed/unsigned integers,
    /// `float32`, `float64`, `nint`, `nuint`).
    internal func IsPrimitiveType(type TypeSymbol?) bool {
        let bare = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if bare == nil || bare.IsStatedNullable {
            return false
        }
        let special = TryGetBuiltInOrMetadataSpecialType(bare)
        if special != SpecialType.None {
            return IsPrimitiveSpecialType(special)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsPrimitive
    }

    /// Tells whether [`type`](paramref) is an enum (source, handle-backed including constructed nested enums,
    /// or legacy), returning `false` for `Nullable<TEnum>`.
    internal func IsEnumLikeType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if current == nil || current.IsStatedNullable {
            return false
        }
        if current is EnumSymbol {
            return true
        }
        if current is MetadataTypeSymbol md {
            return md.Kinds.IsEnum
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Kinds.IsEnum
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) && clr.IsEnumSafe()
    }

    /// Tells whether [`type`](paramref) is a non-enum scalar type permitted in ECMA-335 II.23.3
    /// custom-attribute signatures (`bool`..`double`, `string`, `System.Type`, `object`; excluding `nint`/`nuint`).
    internal func IsValidScalarNonEnumAttributeParameterType(type TypeSymbol?) bool {
        let current = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if current == nil || current.IsStatedNullable {
            return false
        }
        let special = TryGetBuiltInOrMetadataSpecialType(current)
        if special != SpecialType.None {
            return (
                IsPrimitiveSpecialType(special) && special != SpecialType.IntPtr && special != SpecialType.UIntPtr
            ) ||
                special == SpecialType.String ||
                special == SpecialType.Object
        }
        if current is MetadataTypeSymbol md {
            return md.GenericParameters.IsEmpty && string.Equals(
                md.FullName,
                SystemTypeFullName,
                StringComparison.Ordinal
            )
        }
        if current is ConstructedMetadataTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) && !clr.IsSameAs(typeof(nint)) &&
            !clr.IsSameAs(typeof(nuint)) &&
            (
            clr.IsPrimitive || clr.IsSameAs(typeof(string)) || clr.IsSameAs(typeof(Type)) || clr.IsSameAs(
                typeof(object)
            )
        )
    }

    /// Maps an attribute array element type onto a runtime (cref:Type) suitable for `Array.CreateInstance`.
    internal func TryResolveRuntimeContainerElementType(
        elementType TypeSymbol?,
        @NotNullWhen(true) out containerType Type?
    ) bool {
        let current = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(elementType)
        if current == nil {
            containerType = nil
            return false
        }
        if current is EnumSymbol {
            containerType = typeof(int32)
            return true
        }
        if TryGetMetadataDefinition(current, out var mdDef) {
            if mdDef.Kinds.IsEnum {
                containerType = MapSpecialTypeToRuntimeContainerType(TryGetMetadataEnumUnderlyingSpecialType(mdDef))
                return true
            }
            let special = TryGetBuiltInOrMetadataSpecialType(current)
            if special != SpecialType.None {
                containerType = MapSpecialTypeToRuntimeContainerType(special)
                return true
            }
            if string.Equals(mdDef.FullName, SystemTypeFullName, StringComparison.Ordinal) &&
                mdDef.GenericParameters.IsEmpty {
                containerType = typeof(Type)
                return true
            }
            containerType = typeof(object)
            return true
        }
        let builtInSpecial = LayoutHostTypes.TryGetSpecialType(current)
        if builtInSpecial != SpecialType.None {
            containerType = MapSpecialTypeToRuntimeContainerType(builtInSpecial)
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var legacyClr) {
            containerType = ResolveRuntimeContainerElementTypeFromClr(legacyClr)
            return true
        }
        containerType = nil
        return false
    }

    private func ResolveRuntimeContainerElementTypeFromClr(elementClrType Type) Type {
        if !elementClrType.Assembly.ReflectionOnly {
            return elementClrType
        }
        try {
            let lookupType = if elementClrType.IsEnum {
                Enum.GetUnderlyingType(elementClrType)
            } else {
                elementClrType
            }
            return Type.GetType(lookupType.FullName ?? string.Empty) ?? typeof(object)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return typeof(object)
        }
    }

    /// Tells whether [`operandType`](paramref) can be bound as the operand of `typeof(...)`
    /// in an attribute argument.
    internal func IsBindableAttributeTypeOfOperand(operandType TypeSymbol?) bool {
        if operandType == nil {
            return false
        }
        if operandType is StructSymbol or InterfaceSymbol or EnumSymbol or DelegateTypeSymbol {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(operandType, out _) {
            return true
        }
        return MetadataTypeSymbolQueries.HasLegacyClrType(operandType)
    }

    /// Tells whether an imported type symbol derives from `System.Attribute`.
    internal func DerivesFromSystemAttribute(typeSymbol TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(typeSymbol)
        if bare == nil {
            return false
        }
        if TryGetMetadataDefinition(bare, out var mdDef) {
            var current MetadataTypeSymbol? = mdDef
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            while current != nil && visited.Add(current) {
                if string.Equals(current.FullName, AttributeFullName, StringComparison.Ordinal) {
                    return true
                }
                current = TryGetMetadataBaseDefinition(current)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            var t Type? = clr
            while t != nil {
                if string.Equals(t.FullName, AttributeFullName, StringComparison.Ordinal) {
                    return true
                }
                t = t.BaseType
            }
        }
        return false
    }

    /// Tells whether [`type`](paramref) represents `System.Threading.Tasks.ValueTask` or `ValueTask<T>`.
    internal func IsValueTaskType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(bare, out var defName) && string.Equals(
            defName,
            GenericValueTaskFullName,
            StringComparison.Ordinal
        ) {
            return true
        }
        return MetadataTypeSymbolQueries.HasFullName(bare, ValueTaskFullName)
    }

    // -------------------------------------------------------------------------
    // Known attribute matching & AttributeUsage blob decoding
    // -------------------------------------------------------------------------

    /// Tells whether [`attributeType`](paramref) matches [`expectedType`](paramref) (and optional
    /// [`expectedFullName`](paramref)). When [`requireRuntimeIdentity`](paramref) is `true`, the
    /// defining assembly must match the expected runtime assembly or a platform assembly identity
    /// by simple name and public key token (ADR-0184 / #4584).
    internal func MatchesKnownAttributeType(
        attributeType TypeSymbol?,
        expectedType Type,
        expectedFullName string? = nil,
        requireRuntimeIdentity bool = false
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(attributeType)
        if bare == nil {
            return false
        }
        let targetFullName = expectedFullName ?? expectedType.FullName
        if bare is MetadataTypeSymbol md {
            if !md.GenericParameters.IsEmpty || !string.Equals(md.FullName, targetFullName, StringComparison.Ordinal) {
                return false
            }
            if !requireRuntimeIdentity {
                return true
            }
            return MatchesRuntimeAssemblyIdentity(md.Module.Identity, expectedType.Assembly.GetName())
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            if requireRuntimeIdentity {
                return MatchesRuntimeAssemblyIdentity(clr, expectedType, targetFullName)
            }
            return if expectedFullName == nil {
                clr.IsSameAs(expectedType)
            } else {
                string.Equals(clr.FullName, targetFullName, StringComparison.Ordinal)
            }
        }
        return false
    }

    /// Reads `[System.AttributeUsageAttribute]` from a handle-backed attribute type definition
    /// and its base-type chain, honoring `AllowMultiple` and `Inherited`.
    internal func TryReadAttributeUsageFromMetadata(
        attributeType TypeSymbol?,
        out validOn AttributeTargets,
        out allowMultiple bool
    ) bool {
        validOn = AttributeTargets.All
        allowMultiple = false
        if !TryGetMetadataDefinition(attributeType, out var mdDef) {
            return false
        }
        var current MetadataTypeSymbol? = mdDef
        var isSelf = true
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && visited.Add(current) && !MetadataTypeSymbolQueries.IsObjectType(current) {
            let reader = current.Module.Reader
            for handle in reader.GetCustomAttributes(current.Handle) {
                let attr = reader.GetCustomAttribute(handle)
                if !MetadataAttributes.IsAttribute(reader, attr, AttributeUsageNamespace, AttributeUsageName) {
                    continue
                }
                if !TryDecodeAttributeUsageBlob(
                    reader,
                    attr,
                    out var localValidOn,
                    out var localAllowMultiple,
                    out var inheritedForBase
                ) {
                    continue
                }
                if isSelf || inheritedForBase {
                    validOn = localValidOn
                    allowMultiple = localAllowMultiple
                    return true
                }
            }
            current = TryGetMetadataBaseDefinition(current)
            isSelf = false
        }
        return false
    }

    private func TryDecodeAttributeUsageBlob(
        reader MetadataReader,
        attribute CustomAttribute,
        out validOn AttributeTargets,
        out allowMultiple bool,
        out inherited bool
    ) bool {
        validOn = AttributeTargets.All
        allowMultiple = false
        inherited = true
        try {
            var blob = reader.GetBlobReader(attribute.Value)
            if blob.RemainingBytes < 6 || blob.ReadUInt16() != 0x0001 {
                return false
            }
            validOn = AttributeTargets(blob.ReadInt32())
            if blob.RemainingBytes >= 2 {
                let namedCount = blob.ReadUInt16()
                for var i = 0; i < int32(namedCount); i++ {
                    if blob.RemainingBytes < 3 {
                        break
                    }
                    let kind = blob.ReadByte()
                    let argType = blob.ReadByte()
                    if (kind != 0x53 && kind != 0x54) || argType != 0x02 {
                        break
                    }
                    let memberName = blob.ReadSerializedString()
                    if blob.RemainingBytes < 1 {
                        break
                    }
                    let boolVal = blob.ReadByte() != 0
                    if memberName == "AllowMultiple" {
                        allowMultiple = boolVal
                    } else if memberName == "Inherited" {
                        inherited = boolVal
                    }
                }
            }
            return true
        } catch (BadImageFormatException) {
            return false
        }
    }

    // -------------------------------------------------------------------------
    // Nested metadata type lookup & handle-backed attribute validation
    // -------------------------------------------------------------------------

    /// Tells whether [`currentContainingType`](paramref) has lexical CLR family (`protected`) access
    /// to a member or nested type declared on [`declaringDef`](paramref).
    internal func HasMetadataFamilyAccess(declaringDef MetadataTypeSymbol, currentContainingType TypeSymbol?) bool {
        for var type TypeSymbol? = currentContainingType; type != nil; type = type?.ContainingType {
            if type is not StructSymbol{IsClass: true} enclosingClass {
                continue
            }
            let importedBase = GetNearestImportedBase(enclosingClass)
            if importedBase == nil {
                continue
            }
            if TryGetMetadataDefinition(importedBase, out var baseDef) {
                var walk MetadataTypeSymbol? = baseDef
                let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
                while walk != nil && visited.Add(walk) {
                    if MetadataTypeSymbolQueries.AreSameDefinition(walk, declaringDef) {
                        return true
                    }
                    walk = TryGetMetadataBaseDefinition(walk)
                }
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var baseClr) {
                var walkClr Type? = baseClr
                while walkClr != nil {
                    let walkDef = if walkClr.IsGenericType {
                        walkClr.GetGenericTypeDefinition()
                    } else {
                        walkClr
                    }
                    if MetadataDefinitionMatchesReflection(declaringDef, walkDef) {
                        return true
                    }
                    walkClr = walkClr.BaseType
                }
            }
        }
        return false
    }

    /// Resolves a nested type inside a handle-backed (cref:MetadataTypeSymbol) or
    /// (cref:ConstructedMetadataTypeSymbol), walking its base chain and constructing with enclosing arguments.
    /// Stops immediately when an inaccessible nested declaration on a derived type hides a base declaration.
    internal func TryResolveNestedMetadataType(
        containingType TypeSymbol?,
        simpleName string,
        preferredArity int32,
        consumerAssemblyName string?,
        @NotNullWhen(true) out nestedType TypeSymbol?,
        canAccessProtected((MetadataTypeSymbol) -> bool)? = nil
    ) bool {
        nestedType = nil
        if !TryGetMetadataDefinitionAndArgs(containingType, out var ownerDef, out var ownerArgs, out var imageSet) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, containingType)
        var current TypeSymbol? = containingType
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && TryGetMetadataDefinitionAndArgs(current, out var curDef, out var curArgs, out _) {
            if !visited.Add(curDef) {
                break
            }
            var found MetadataTypeSymbol? = nil
            var foundInaccessible = false
            if preferredArity > 0 {
                found = FindDirectNestedMetadataType(
                    curDef,
                    simpleName + "`" + preferredArity.ToString(),
                    consumerAssemblyName,
                    canAccessProtected,
                    out var arityInaccessible
                )
                foundInaccessible |= arityInaccessible
            }
            if found == nil {
                found = FindDirectNestedMetadataType(
                    curDef,
                    simpleName,
                    consumerAssemblyName,
                    canAccessProtected,
                    out var plainInaccessible
                )
                foundInaccessible |= plainInaccessible
            }
            if found != nil {
                if !found.GenericParameters.IsEmpty &&
                    !curArgs.IsDefaultOrEmpty &&
                    found.GenericParameters.Length == curArgs.Length {
                    if MetadataTypeSubstitution.TryConstruct(
                        imageSet,
                        found,
                        curArgs,
                        out var constructedNested,
                        context
                    ) &&
                        constructedNested != nil {
                        nestedType = constructedNested
                        return true
                    }
                    return false
                }
                nestedType = found
                return true
            }
            if foundInaccessible {
                return false
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
        }
        return false
    }

    private func FindDirectNestedMetadataType(
        owner MetadataTypeSymbol,
        metadataName string,
        consumerAssemblyName string?,
        canAccessProtected((MetadataTypeSymbol) -> bool)?,
        out foundInaccessible bool
    ) MetadataTypeSymbol? {
        foundInaccessible = false
        let module = owner.Module
        let reader = module.Reader
        let typeDef = reader.GetTypeDefinition(owner.Handle)
        for nestedHandle in typeDef.GetNestedTypes() {
            let nestedDef = reader.GetTypeDefinition(nestedHandle)
            if !string.Equals(reader.GetString(nestedDef.Name), metadataName, StringComparison.Ordinal) {
                continue
            }
            let visibility = nestedDef.Attributes & TypeAttributes.VisibilityMask
            let hasInternal = module.GrantsInternalAccessTo(consumerAssemblyName)
            let hasFamily = canAccessProtected != nil && canAccessProtected(owner)
            let isAccessible = switch visibility {
                case TypeAttributes.NestedPublic: true
                case TypeAttributes.NestedFamily: hasFamily
                case TypeAttributes.NestedAssembly: hasInternal
                case TypeAttributes.NestedFamORAssem: hasInternal || hasFamily
                case TypeAttributes.NestedFamANDAssem: hasInternal && hasFamily
                default: false
            }
            if isAccessible {
                return module.GetTypeSymbol(nestedHandle)
            }
            foundInaccessible = true
        }
        return nil
    }

    /// Checks whether [`name`](paramref) matches any public instance constructor parameter name on
    /// a handle-backed attribute type.
    internal func IsMetadataAttributeConstructorParameterName(attributeType TypeSymbol?, name string) bool {
        if !TryGetMetadataDefinition(attributeType, out var attrDef) {
            return false
        }
        for ctor in attrDef.Constructors {
            if (ctor.Flags & MethodAttributes.Static) != 0 ||
                (ctor.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            let parameters = ctor.Signature.Parameters
            let parameterNames = [parameters.Length]string
            for var i = 0; i < parameters.Length; i++ {
                parameterNames[i] = parameters[i].Name
            }
            for param in parameters {
                if param.Name == name || SyntaxFacts.GetEmittedIdentifier(
                    param.Name,
                    IdentifierNameContext.Parameter,
                    parameterNames
                ) == name {
                    return true
                }
            }
        }
        return false
    }

    private enum AttrCtorArgForm {
        Normal,
        Defaulted,
        ParamsExpanded
    }

    private enum AttrArgConvKind {
        Exact,
        CovariantArray,
        NullableLift,
        BoxingPrimitive,
        BoxingEnum,
        BoxingType,
        BoxingArray,
        UntypedNullToOtherReference,
        UntypedNullToReferenceArray,
        UntypedNullToObjectArray,
        UntypedNullToObject,
        NotApplicable
    }

    private class AttrCtorCandidate {
        internal init(
            method MetadataMethodSymbol,
            form AttrCtorArgForm,
            conversions[]AttrArgConvKind,
            parameterCount int32,
            invalidParameter MetadataParameter?
        ) {
            Method = method
            Form = form
            Conversions = conversions
            ParameterCount = parameterCount
            InvalidParameter = invalidParameter
        }

        internal prop Method MetadataMethodSymbol
        internal prop Form AttrCtorArgForm
        internal prop Conversions[]AttrArgConvKind
        internal prop ParameterCount int32
        internal prop InvalidParameter MetadataParameter?
    }

    /// Validates a handle-backed attribute application's constructor parameter types and
    /// `[CompilerFeatureRequired]` constraints without touching reflection.
    /// Uses full argument-conversion ranking matching `CustomAttributeEncoder` so overload selection
    /// picks the true winning constructor.
    /// @returns `false` when an invalid constructor parameter type caused the attribute to be rejected.
    internal func ValidateMetadataAttributeApplication(
        attrType TypeSymbol,
        bound BoundAttribute,
        attrLocation TextLocation,
        isValidAttributeParameterType(TypeSymbol?) -> bool,
        diagnostics DiagnosticBag
    ) bool {
        if !TryGetMetadataDefinitionAndArgs(attrType, out var attrDef, out var attrArgs, out var imageSet) {
            return true
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, attrType)
        let resolvedCtor = ResolveBestMetadataAttributeConstructor(
            imageSet,
            context,
            attrDef,
            attrArgs,
            bound,
            isValidAttributeParameterType,
            out var hasDuplicateOrConflict,
            out var offendingParam
        )

        if !hasDuplicateOrConflict && offendingParam is {} badParam {
            diagnostics.ReportAttributeConstructorParameterInvalidType(
                attrLocation,
                if string.IsNullOrEmpty(badParam.Name) {
                    "?"
                } else {
                    badParam.Name
                },
                badParam.Type.Name
            )
            return false
        }

        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(attrType, out var unsupportedAttrType) {
            diagnostics.ReportUnsupportedCompilerFeatureRequired(
                attrLocation,
                unsupportedAttrType.SymbolName,
                unsupportedAttrType.FeatureName
            )
        } else if resolvedCtor != nil && CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataMethodFeature(
            resolvedCtor,
            out var unsupportedAttrCtor
        ) {
            diagnostics.ReportUnsupportedCompilerFeatureRequired(
                attrLocation,
                unsupportedAttrCtor.SymbolName,
                unsupportedAttrCtor.FeatureName
            )
        }

        for namedArg in bound.NamedArguments {
            if namedArg.Name is not{} memberName {
                continue
            }
            if TryFindPublicInstanceMetadataProperty(imageSet, attrType, memberName, context, out var attrProp) &&
                CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataPropertyFeature(
                attrProp,
                checkGetter: false,
                checkSetter: true,
                out var unsupportedAttrProp
            ) {
                diagnostics.ReportUnsupportedCompilerFeatureRequired(
                    namedArg.Syntax?.Location ?? attrLocation,
                    unsupportedAttrProp.SymbolName,
                    unsupportedAttrProp.FeatureName
                )
            } else if TryFindPublicInstanceMetadataField(imageSet, attrType, memberName, context, out var attrField) &&
                CompilerFeatureRequiredMetadata.TryGetUnsupportedMetadataFieldFeature(
                attrField,
                out var unsupportedAttrField
            ) {
                diagnostics.ReportUnsupportedCompilerFeatureRequired(
                    namedArg.Syntax?.Location ?? attrLocation,
                    unsupportedAttrField.SymbolName,
                    unsupportedAttrField.FeatureName
                )
            }
        }
        return true
    }

    /// Resolves the best applicable public constructor on a handle-backed attribute type for
    /// [`bound`](paramref), using the same overload-ranking rules as `CustomAttributeEncoder`.
    internal func TryResolveMetadataAttributeConstructor(
        attributeType TypeSymbol?,
        bound BoundAttribute,
        @NotNullWhen(true) out constructor MetadataMethodSymbol?
    ) bool {
        constructor = nil
        if !TryGetMetadataDefinitionAndArgs(attributeType, out var attrDef, out var attrArgs, out var imageSet) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, attributeType)
        let resolved = ResolveBestMetadataAttributeConstructor(
            imageSet,
            context,
            attrDef,
            attrArgs,
            bound,
            IsValidMetadataAttributeParamType,
            out _,
            out _
        )
        if resolved == nil {
            return false
        }
        constructor = resolved
        return true
    }

    private func IsValidMetadataAttributeParamType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if IsValidScalarNonEnumAttributeParameterType(type) || IsEnumLikeType(type) || IsSystemType(type) {
            return true
        }
        if ConversionMetadataHelpers.TryGetArrayShape(type, out var rank, out var isSz, out var elem) &&
            rank == 1 &&
            isSz &&
            elem != nil {
            return IsValidScalarNonEnumAttributeParameterType(elem) || IsEnumLikeType(elem) || IsSystemType(elem)
        }
        return false
    }

    private func ResolveBestMetadataAttributeConstructor(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        attrDef MetadataTypeSymbol,
        attrArgs ImmutableArray[TypeSymbol],
        bound BoundAttribute,
        isValidAttributeParameterType(TypeSymbol?) -> bool,
        out hasDuplicateOrConflict bool,
        out unsupportedParameter MetadataParameter?
    ) MetadataMethodSymbol? {
        hasDuplicateOrConflict = false
        unsupportedParameter = nil
        var sawProjectableCandidate = false
        let candidates = List[AttrCtorCandidate]()
        let forms = []AttrCtorArgForm{AttrCtorArgForm.Normal, AttrCtorArgForm.Defaulted, AttrCtorArgForm.ParamsExpanded}

        for ctor in attrDef.Constructors {
            if (ctor.Flags & MethodAttributes.Static) != 0 ||
                (ctor.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            let sig = if !attrArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.SubstituteMethodSignature(imageSet, ctor, attrArgs, context: context)
            } else {
                ctor.Signature
            }
            let parameters = sig.Parameters
            var invalidParam MetadataParameter? = nil
            for p in parameters {
                if !isValidAttributeParameterType(p.Type) {
                    invalidParam = p
                    break
                }
            }
            for form in forms {
                if !TryMapAttrCtorArguments(
                    imageSet,
                    context,
                    parameters,
                    bound.PositionalArguments,
                    form,
                    out var conversions,
                    out var dupOrConflict,
                    out var isSlotMatch
                ) {
                    if dupOrConflict {
                        hasDuplicateOrConflict = true
                    }
                    if isSlotMatch {
                        if invalidParam == nil {
                            sawProjectableCandidate = true
                        } else {
                            unsupportedParameter ??= invalidParam
                        }
                    }
                    continue
                }
                if invalidParam == nil {
                    sawProjectableCandidate = true
                }
                candidates.Add(AttrCtorCandidate(ctor, form, conversions, parameters.Length, invalidParam))
                break
            }
        }

        if candidates.Count == 0 {
            if sawProjectableCandidate {
                unsupportedParameter = nil
            }
            return nil
        }
        unsupportedParameter = nil
        var bestIndex = -1
        for var i = 0; i < candidates.Count; i++ {
            var beatsAll = true
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                if !IsBetterAttrCtorCandidate(candidates[i], candidates[j]) {
                    beatsAll = false
                    break
                }
            }
            if beatsAll {
                bestIndex = i
                break
            }
        }
        if bestIndex >= 0 {
            let winner = candidates[bestIndex]
            if winner.InvalidParameter is {} badWinnerParam {
                unsupportedParameter = badWinnerParam
                return nil
            }
            return winner.Method
        }
        return nil
    }

    private func TryMapAttrCtorArguments(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        parameters ImmutableArray[MetadataParameter],
        arguments ImmutableArray[BoundAttributeArgument],
        desiredForm AttrCtorArgForm,
        out conversions[]AttrArgConvKind,
        out hasDuplicateOrConflict bool,
        out isSlotMatch bool
    ) bool {
        conversions = Array.Empty[AttrArgConvKind]()
        hasDuplicateOrConflict = false
        isSlotMatch = false
        let expanded = desiredForm == AttrCtorArgForm.ParamsExpanded
        let hasParams = !parameters.IsEmpty &&
            parameters[parameters.Length - 1].IsParams &&
            TryGetVectorElementTypeForAttr(parameters[parameters.Length - 1].Type, out _)
        if expanded && !hasParams {
            return false
        }
        let fixedCount = if expanded && hasParams {
            parameters.Length - 1
        } else {
            parameters.Length
        }
        if !expanded && arguments.Length > parameters.Length {
            return false
        }

        let parameterNames = [parameters.Length]string
        for var i = 0; i < parameters.Length; i++ {
            parameterNames[i] = parameters[i].Name
        }

        let slots = [parameters.Length]BoundAttributeArgument?
        let filled = [parameters.Length]bool
        let slotIndices = [arguments.Length]int32
        let expandedTail = List[BoundAttributeArgument]()
        var sawOutOfPositionName = false

        for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
            let arg = arguments[sourceIndex]
            var paramIndex = -1
            if arg.Name is {} argName {
                for var i = 0; i < parameters.Length; i++ {
                    if parameters[i].Name == argName || SyntaxFacts.GetEmittedIdentifier(
                        parameters[i].Name,
                        IdentifierNameContext.Parameter,
                        parameterNames
                    ) == argName {
                        paramIndex = i
                        break
                    }
                }
                if paramIndex < 0 {
                    return false
                }
                if expanded && paramIndex >= fixedCount {
                    return false
                }
                sawOutOfPositionName |= paramIndex != sourceIndex
            } else {
                if sawOutOfPositionName {
                    return false
                }
                if sourceIndex < fixedCount {
                    paramIndex = sourceIndex
                } else if expanded {
                    expandedTail.Add(arg)
                    slotIndices[sourceIndex] = -expandedTail.Count
                    continue
                } else {
                    return false
                }
            }
            if filled[paramIndex] {
                hasDuplicateOrConflict = true
                return false
            }
            filled[paramIndex] = true
            slots[paramIndex] = arg
            slotIndices[sourceIndex] = paramIndex
        }

        var usedDefault = false
        for var i = 0; i < fixedCount; i++ {
            if !filled[i] {
                if !parameters[i].IsOptional || (!parameters[i].IsNullDefault && !parameters[i].HasDefaultValue) {
                    return false
                }
                usedDefault = true
                filled[i] = true
            }
        }
        if !expanded {
            for var i = fixedCount; i < parameters.Length; i++ {
                if !filled[i] {
                    return false
                }
            }
            if (desiredForm == AttrCtorArgForm.Normal && usedDefault) ||
                (desiredForm == AttrCtorArgForm.Defaulted && !usedDefault) {
                return false
            }
        }

        isSlotMatch = true
        let slotConversions = [parameters.Length]AttrArgConvKind
        for var i = 0; i < fixedCount; i++ {
            if slots[i] is not{} supplied {
                continue
            }
            let conv = ClassifyAttrArgConversion(imageSet, context, supplied.Value, parameters[i].Type, supplied.Type)
            if conv == AttrArgConvKind.NotApplicable {
                return false
            }
            slotConversions[i] = conv
        }

        let argConversions = [arguments.Length]AttrArgConvKind
        if !expanded {
            for var i = 0; i < arguments.Length; i++ {
                argConversions[i] = slotConversions[slotIndices[i]]
            }
            conversions = argConversions
            return true
        }
        if !TryGetVectorElementTypeForAttr(parameters[parameters.Length - 1].Type, out var paramsElem) {
            return false
        }
        let tailConversions = [expandedTail.Count]AttrArgConvKind
        for var i = 0; i < expandedTail.Count; i++ {
            let conv = ClassifyAttrArgConversion(
                imageSet,
                context,
                expandedTail[i].Value,
                paramsElem,
                expandedTail[i].Type
            )
            if conv == AttrArgConvKind.NotApplicable {
                return false
            }
            tailConversions[i] = conv
        }
        for var i = 0; i < arguments.Length; i++ {
            let idx = slotIndices[i]
            argConversions[i] = if idx >= 0 {
                slotConversions[idx]
            } else {
                tailConversions[-1 - idx]
            }
        }
        conversions = argConversions
        return true
    }

    private func ClassifyAttrArgConversion(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        value object?,
        parameterType TypeSymbol,
        argumentType TypeSymbol?
    ) AttrArgConvKind {
        let argIsTyped = argumentType != nil && !object.ReferenceEquals(argumentType, TypeSymbol.Null) &&
            !object.ReferenceEquals(argumentType, TypeSymbol.Error)
        if MetadataAssignability.TryGetValueNullableUnderlying(imageSet, parameterType, out var nullableUnderlying) &&
            nullableUnderlying != nil {
            let argKeepingNullable = if argIsTyped {
                UnwrapModifiersAndPlatformKeepingStatedNullable(argumentType)
            } else {
                default(TypeSymbol?)
            }
            if argKeepingNullable != nil && argKeepingNullable.TryGetStatedNullableUnderlying(
                out var suppliedUnderlying
            ) {
                if value == nil {
                    return if AreSameImportedType(nullableUnderlying, suppliedUnderlying) {
                        AttrArgConvKind.Exact
                    } else {
                        AttrArgConvKind.NotApplicable
                    }
                }
                return if ClassifyAttrArgConversion(
                    imageSet,
                    context,
                    value,
                    nullableUnderlying,
                    suppliedUnderlying
                ) != AttrArgConvKind.NotApplicable {
                    AttrArgConvKind.Exact
                } else {
                    AttrArgConvKind.NotApplicable
                }
            }
            if value == nil {
                if argIsTyped {
                    return AttrArgConvKind.NotApplicable
                }
                return AttrArgConvKind.UntypedNullToOtherReference
            }
            return if ClassifyAttrArgConversion(
                imageSet,
                context,
                value,
                nullableUnderlying,
                argumentType
            ) != AttrArgConvKind.NotApplicable {
                AttrArgConvKind.NullableLift
            } else {
                AttrArgConvKind.NotApplicable
            }
        }
        let unwrappedParam = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(parameterType)
        if unwrappedParam == nil {
            return AttrArgConvKind.NotApplicable
        }
        let unwrappedArg = if argIsTyped {
            MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(argumentType)
        } else {
            default(TypeSymbol?)
        }
        let paramSpecial = TryGetBuiltInOrMetadataSpecialType(unwrappedParam)
        let argSpecial = if unwrappedArg != nil {
            TryGetBuiltInOrMetadataSpecialType(unwrappedArg)
        } else {
            SpecialType.None
        }
        let argIsObject = argIsTyped && argSpecial == SpecialType.Object

        if paramSpecial == SpecialType.Object {
            if value == nil {
                return if argIsObject {
                    AttrArgConvKind.Exact
                } else if argIsTyped {
                    if TryGetVectorElementTypeForAttr(unwrappedArg, out _) {
                        AttrArgConvKind.BoxingArray
                    } else if IsSystemType(unwrappedArg) {
                        AttrArgConvKind.BoxingType
                    } else if IsEnumLikeType(unwrappedArg) {
                        AttrArgConvKind.BoxingEnum
                    } else {
                        AttrArgConvKind.BoxingPrimitive
                    }
                } else {
                    AttrArgConvKind.UntypedNullToObject
                }
            }
            if argIsObject {
                return AttrArgConvKind.Exact
            }
            if value is BoundAttributeArgument boxed {
                return ClassifyAttrArgConversion(imageSet, context, boxed.Value, parameterType, boxed.Type)
            }
            if value is System.Array {
                return AttrArgConvKind.BoxingArray
            }
            if value is Type || value is TypeSymbol {
                return AttrArgConvKind.BoxingType
            }
            if argIsTyped && IsEnumLikeType(unwrappedArg) {
                return AttrArgConvKind.BoxingEnum
            }
            if value is Enum {
                return AttrArgConvKind.BoxingEnum
            }
            if value is bool ||
                value is char ||
                value is int8 ||
                value is uint8 ||
                value is int16 ||
                value is uint16 ||
                value is int32 ||
                value is uint32 ||
                value is int64 ||
                value is uint64 ||
                value is float32 ||
                value is float64 ||
                value is string {
                return AttrArgConvKind.BoxingPrimitive
            }
            return AttrArgConvKind.NotApplicable
        }

        if argIsObject {
            return AttrArgConvKind.NotApplicable
        }
        let paramIsValueType = MetadataAssignability.IsValueType(imageSet, unwrappedParam)
        if argumentType?.IsStatedNullable == true && paramIsValueType {
            return AttrArgConvKind.NotApplicable
        }

        if value == nil {
            if paramIsValueType {
                return AttrArgConvKind.NotApplicable
            }
            if argIsTyped && unwrappedArg != nil {
                if AreSameImportedType(unwrappedParam, unwrappedArg) {
                    return AttrArgConvKind.Exact
                }
                if TryGetVectorElementTypeForAttr(unwrappedParam, out var nullParamElem) &&
                    TryGetBuiltInOrMetadataSpecialType(nullParamElem) == SpecialType.Object &&
                    TryGetVectorElementTypeForAttr(unwrappedArg, out var nullArgElem) &&
                    !MetadataAssignability.IsValueType(imageSet, nullArgElem) {
                    return AttrArgConvKind.CovariantArray
                }
                return AttrArgConvKind.NotApplicable
            }
            if TryGetVectorElementTypeForAttr(unwrappedParam, out var untypedNullElem) {
                return if TryGetBuiltInOrMetadataSpecialType(untypedNullElem) == SpecialType.Object {
                    AttrArgConvKind.UntypedNullToObjectArray
                } else {
                    AttrArgConvKind.UntypedNullToReferenceArray
                }
            }
            if paramSpecial == SpecialType.String || IsSystemType(unwrappedParam) {
                return AttrArgConvKind.UntypedNullToOtherReference
            }
            return AttrArgConvKind.NotApplicable
        }

        let paramIsEnum = IsEnumLikeType(unwrappedParam)
        let argIsEnum = argIsTyped && IsEnumLikeType(unwrappedArg)
        if argIsTyped {
            if paramIsEnum != argIsEnum {
                return AttrArgConvKind.NotApplicable
            }
            if paramIsEnum {
                return if AreSameImportedType(unwrappedParam, unwrappedArg) {
                    AttrArgConvKind.Exact
                } else {
                    AttrArgConvKind.NotApplicable
                }
            }
        } else if paramIsEnum && TryGetMetadataDefinition(unwrappedParam, out var enumDef) {
            return if ValueMatchesPrimitiveSpecialType(TryGetMetadataEnumUnderlyingSpecialType(enumDef), value) {
                AttrArgConvKind.Exact
            } else {
                AttrArgConvKind.NotApplicable
            }
        }

        if TryGetVectorElementTypeForAttr(unwrappedParam, out var paramElem) {
            if value is not System.Array rawArray {
                return AttrArgConvKind.NotApplicable
            }
            let unwrappedParamElem = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(paramElem)!!
            let paramElemIsObject = TryGetBuiltInOrMetadataSpecialType(unwrappedParamElem) == SpecialType.Object
            var arrayConv = AttrArgConvKind.Exact
            if argIsTyped {
                if !TryGetVectorElementTypeForAttr(unwrappedArg, out var argElem) {
                    return AttrArgConvKind.NotApplicable
                }
                let unwrappedArgElem = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(argElem)!!
                if paramElemIsObject {
                    if TryGetBuiltInOrMetadataSpecialType(unwrappedArgElem) == SpecialType.Object {
                        arrayConv = AttrArgConvKind.Exact
                    } else if !MetadataAssignability.IsValueType(imageSet, unwrappedArgElem) {
                        arrayConv = AttrArgConvKind.CovariantArray
                    } else {
                        return AttrArgConvKind.NotApplicable
                    }
                } else if !AreSameImportedType(unwrappedParamElem, unwrappedArgElem) {
                    return AttrArgConvKind.NotApplicable
                }
            }
            for var i = 0; i < rawArray.Length; i++ {
                let item = rawArray.GetValue(i)
                let inner = if item is BoundAttributeArgument argItem {
                    ClassifyAttrArgConversion(imageSet, context, argItem.Value, unwrappedParamElem, argItem.Type)
                } else {
                    ClassifyAttrArgConversion(imageSet, context, item, unwrappedParamElem, nil)
                }
                if inner == AttrArgConvKind.NotApplicable {
                    return AttrArgConvKind.NotApplicable
                }
            }
            return arrayConv
        }

        if IsSystemType(unwrappedParam) {
            return if value is Type || value is TypeSymbol {
                AttrArgConvKind.Exact
            } else {
                AttrArgConvKind.NotApplicable
            }
        }

        if paramSpecial == SpecialType.String {
            return if value is string {
                AttrArgConvKind.Exact
            } else {
                AttrArgConvKind.NotApplicable
            }
        }

        if paramSpecial != SpecialType.None && ValueMatchesPrimitiveSpecialType(paramSpecial, value) {
            if argIsTyped && argSpecial != SpecialType.None && argSpecial != paramSpecial {
                return AttrArgConvKind.NotApplicable
            }
            return AttrArgConvKind.Exact
        }

        return AttrArgConvKind.NotApplicable
    }

    internal func TryGetVectorElementTypeForAttr(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        switch bare {
            case mdArr is MetadataArrayTypeSymbol when mdArr.IsVector {
                elementType = mdArr.ElementType
                return true
            }
            case slice is SliceTypeSymbol {
                elementType = slice.ElementType
                return true
            }
            case fixedArr is ArrayTypeSymbol {
                elementType = fixedArr.ElementType
                return true
            }
            default {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
                    clr.IsSZArray &&
                    clr.GetElementType() is {} elemClr {
                    elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
                    return true
                }
                elementType = nil
                return false
            }
        }
    }

    private func ValueMatchesPrimitiveSpecialType(special SpecialType, value object) bool -> switch special {
        case SpecialType.Boolean: value is bool
        case SpecialType.Char: value is char
        case SpecialType.SByte: value is int8
        case SpecialType.Byte: value is uint8
        case SpecialType.Int16: value is int16
        case SpecialType.UInt16: value is uint16
        case SpecialType.Int32: value is int32
        case SpecialType.UInt32: value is uint32
        case SpecialType.Int64: value is int64
        case SpecialType.UInt64: value is uint64
        case SpecialType.Single: value is float32
        case SpecialType.Double: value is float64
        default: false
    }

    private func IsBetterAttrCtorCandidate(a AttrCtorCandidate, b AttrCtorCandidate) bool {
        var hasStrictlyBetter = false
        for var i = 0; i < a.Conversions.Length; i++ {
            let cmp = CompareAttrArgConversions(a.Conversions[i], b.Conversions[i])
            if cmp > 0 {
                return false
            }
            if cmp < 0 {
                hasStrictlyBetter = true
            }
        }
        if hasStrictlyBetter {
            return true
        }
        if a.Form != b.Form {
            return int32(a.Form) < int32(b.Form)
        }
        return a.Form == AttrCtorArgForm.ParamsExpanded && a.ParameterCount > b.ParameterCount
    }

    private func CompareAttrArgConversions(a AttrArgConvKind, b AttrArgConvKind) int32 {
        if a == b {
            return 0
        }
        if a == AttrArgConvKind.Exact {
            return -1
        }
        if b == AttrArgConvKind.Exact {
            return 1
        }
        if a == AttrArgConvKind.CovariantArray {
            return -1
        }
        if b == AttrArgConvKind.CovariantArray {
            return 1
        }
        if a == AttrArgConvKind.NullableLift {
            return -1
        }
        if b == AttrArgConvKind.NullableLift {
            return 1
        }
        let aIsSpecificNull = a == AttrArgConvKind.UntypedNullToOtherReference ||
            a == AttrArgConvKind.UntypedNullToReferenceArray ||
            a == AttrArgConvKind.UntypedNullToObjectArray
        let bIsSpecificNull = b == AttrArgConvKind.UntypedNullToOtherReference ||
            b == AttrArgConvKind.UntypedNullToReferenceArray ||
            b == AttrArgConvKind.UntypedNullToObjectArray
        if aIsSpecificNull && b == AttrArgConvKind.UntypedNullToObject {
            return -1
        }
        if bIsSpecificNull && a == AttrArgConvKind.UntypedNullToObject {
            return 1
        }
        if a == AttrArgConvKind.UntypedNullToReferenceArray && b == AttrArgConvKind.UntypedNullToObjectArray {
            return -1
        }
        if b == AttrArgConvKind.UntypedNullToReferenceArray && a == AttrArgConvKind.UntypedNullToObjectArray {
            return 1
        }
        return 0
    }

    private func TryFindPublicInstanceMetadataProperty(
        imageSet ReferenceImageSet,
        ownerType TypeSymbol,
        name string,
        context CompilationImportContext,
        @NotNullWhen(true) out property MetadataPropertySymbol?
    ) bool {
        var current TypeSymbol? = ownerType
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && TryGetMetadataDefinition(current, out var def) && visited.Add(def) {
            for prop in def.GetProperties(name) {
                let accessor = if !prop.Setter.IsNil {
                    def.Module.GetMethodSymbol(prop.Setter)
                } else if !prop.Getter.IsNil {
                    def.Module.GetMethodSymbol(prop.Getter)
                } else {
                    default(MetadataMethodSymbol?)
                }
                if accessor != nil &&
                    (accessor.Flags & MethodAttributes.Static) == 0 &&
                    (accessor.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                    property = prop
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
        }
        property = nil
        return false
    }

    private func TryFindPublicInstanceMetadataField(
        imageSet ReferenceImageSet,
        ownerType TypeSymbol,
        name string,
        context CompilationImportContext,
        @NotNullWhen(true) out field MetadataFieldSymbol?
    ) bool {
        var current TypeSymbol? = ownerType
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && TryGetMetadataDefinition(current, out var def) && visited.Add(def) {
            for candidate in def.GetFields(name) {
                if (candidate.Flags & FieldAttributes.Static) == 0 &&
                    (candidate.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                    field = candidate
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current, context)
        }
        field = nil
        return false
    }

    // -------------------------------------------------------------------------
    // RefKind, InitOnly, UnscopedRef, and event/property/method helpers
    // -------------------------------------------------------------------------

    /// Computes the G# (cref:RefKind) of a handle-backed (cref:MetadataParameter).
    internal func GetMetadataParameterRefKind(parameter MetadataParameter) RefKind {
        let stripped = MetadataModifiers.Strip(parameter.Type)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        if parameter.IsOut && !parameter.IsIn {
            return RefKind.Out
        }
        if (parameter.IsIn || HasRequiredModifier(parameter.Type, InAttributeFullName)) && !parameter.IsOut {
            return RefKind.In
        }
        return RefKind.Ref
    }

    /// Computes the return (cref:RefKind) of a handle-backed (cref:MetadataMethodSymbol).
    internal func GetMetadataMethodReturnRefKind(method MetadataMethodSymbol, returnType TypeSymbol) RefKind {
        let stripped = MetadataModifiers.Strip(returnType)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        if HasRequiredModifier(returnType, InAttributeFullName) {
            return RefKind.RefReadOnly
        }
        let module = method.Owner.Module
        let reader = module.Reader
        for paramHandle in reader.GetMethodDefinition(method.Handle).GetParameters() {
            if reader.GetParameter(paramHandle).SequenceNumber == 0 {
                if MetadataAttributes.HasAttribute(
                    reader,
                    paramHandle,
                    MetadataAttributes.CompilerServicesNamespace,
                    MetadataAttributes.IsReadOnlyName
                ) {
                    return RefKind.RefReadOnly
                }
                break
            }
        }
        return RefKind.Ref
    }

    /// Computes the return (cref:RefKind) of a handle-backed (cref:MetadataPropertySymbol).
    internal func GetMetadataPropertyReturnRefKind(property MetadataPropertySymbol, propertyType TypeSymbol) RefKind {
        let stripped = MetadataModifiers.Strip(propertyType)
        if stripped is not ByRefTypeSymbol {
            return RefKind.None
        }
        if HasRequiredModifier(propertyType, InAttributeFullName) {
            return RefKind.RefReadOnly
        }
        let module = property.Owner.Module
        if MetadataAttributes.HasAttribute(
            module.Reader,
            property.Handle,
            MetadataAttributes.CompilerServicesNamespace,
            MetadataAttributes.IsReadOnlyName
        ) {
            return RefKind.RefReadOnly
        }
        if !property.Getter.IsNil {
            let getter = module.GetMethodSymbol(property.Getter)
            return GetMetadataMethodReturnRefKind(getter, getter.Signature.ReturnType)
        }
        return RefKind.Ref
    }

    /// Tells whether a handle-backed property setter carries `modreq(System.Runtime.CompilerServices.IsExternalInit)`.
    internal func IsMetadataInitOnlySetter(setter MetadataMethodSymbol?) bool -> setter != nil &&
        HasRequiredModifier(setter.Signature.ReturnType, IsExternalInitFullName)

    /// Tells whether a handle-backed entity carries the platform runtime
    /// `[System.Diagnostics.CodeAnalysis.UnscopedRefAttribute]`, resolving the attribute constructor's
    /// declaring type and verifying platform assembly identity via (cref:KnownAttributes.IsUnscopedRefType).
    internal func HasMetadataUnscopedRef(module MetadataModule, entity EntityHandle) bool {
        if entity.IsNil {
            return false
        }
        let reader = module.Reader
        try {
            for handle in reader.GetCustomAttributes(entity) {
                let attribute = reader.GetCustomAttribute(handle)
                if MetadataAccessibility.TryResolveAttributeType(module, attribute.Constructor, out var attrType) &&
                    KnownAttributes.IsUnscopedRefType(attrType) {
                    return true
                }
            }
        } catch (BadImageFormatException) {
            return false
        }
        return false
    }

    /// Tells whether a handle-backed property or its accessor carries the platform runtime `[UnscopedRefAttribute]`.
    internal func HasMetadataPropertyUnscopedRef(
        property MetadataPropertySymbol,
        accessor MetadataMethodSymbol?
    ) bool -> HasMetadataUnscopedRef(property.Owner.Module, property.Handle) ||
        (accessor != nil && HasMetadataUnscopedRef(accessor.Owner.Module, accessor.Handle))

    /// Tells whether [`module`](paramref) opts into C# 11 updated ref-safety rules (`[module: RefSafetyRules(11)]`).
    internal func MetadataUsesUpdatedEscapeRules(module MetadataModule) bool {
        let reader = module.Reader
        try {
            for handle in reader.GetCustomAttributes(EntityHandle.ModuleDefinition) {
                let attribute = reader.GetCustomAttribute(handle)
                if !MetadataAccessibility.TryResolveAttributeType(module, attribute.Constructor, out var attrType) ||
                    !KnownAttributes.IsRefSafetyRulesType(attrType) {
                    continue
                }
                var blob = reader.GetBlobReader(attribute.Value)
                if blob.RemainingBytes >= 6 && blob.ReadUInt16() == 0x0001 && blob.ReadInt32() == 11 {
                    return true
                }
            }
        } catch (BadImageFormatException) {
            return false
        }
        return false
    }

    /// Unwraps a handle-backed or legacy `Task` / `Task<T>` / `ValueTask` / `ValueTask<T>` return type
    /// into its logical awaited result type.
    internal func TryUnwrapMetadataTaskReturnType(
        type TypeSymbol?,
        @NotNullWhen(true) out awaited TypeSymbol?,
        out isValueTask bool
    ) bool {
        awaited = nil
        isValueTask = false
        if type == nil {
            return false
        }
        let stripped = UnwrapModifiersAndPlatformKeepingStatedNullable(type)?.StripTopLevelReferenceNullability()
        if stripped == nil || stripped.IsValueTypeNullable {
            return false
        }
        if stripped is MetadataTypeSymbol md && md.GenericParameters.IsEmpty {
            if string.Equals(md.FullName, "System.Threading.Tasks.Task", StringComparison.Ordinal) {
                awaited = TypeSymbol.Void
                isValueTask = false
                return true
            }
            if string.Equals(md.FullName, ValueTaskFullName, StringComparison.Ordinal) {
                awaited = TypeSymbol.Void
                isValueTask = true
                return true
            }
        }
        if stripped is ConstructedMetadataTypeSymbol con && con.TypeArguments.Length == 1 {
            if string.Equals(con.Definition.FullName, "System.Threading.Tasks.Task`1", StringComparison.Ordinal) {
                awaited = con.TypeArguments[0].StripTopLevelPlatform()
                isValueTask = false
                return true
            }
            if string.Equals(con.Definition.FullName, GenericValueTaskFullName, StringComparison.Ordinal) {
                awaited = con.TypeArguments[0].StripTopLevelPlatform()
                isValueTask = true
                return true
            }
        }
        return AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(type, out awaited, out isValueTask)
    }

    /// Tells whether generic method parameter [`parameterIndex`](paramref) on [`method`](paramref)
    /// carries `[System.Runtime.CompilerServices.IsUnmanagedAttribute]`.
    internal func HasMetadataMethodParamUnmanagedConstraint(method MetadataMethodSymbol, parameterIndex int32) bool {
        let module = method.Owner.Module
        let reader = module.Reader
        let gpHandles = reader.GetMethodDefinition(method.Handle).GetGenericParameters()
        for gpHandle in gpHandles {
            let gp = reader.GetGenericParameter(gpHandle)
            if gp.Index == parameterIndex {
                return MetadataAttributes.HasAttribute(
                    reader,
                    gpHandle,
                    MetadataAttributes.CompilerServicesNamespace,
                    "IsUnmanagedAttribute"
                )
            }
        }
        return false
    }

    /// Reads the declared top-level nullability state of generic method parameter [`parameterIndex`](paramref)
    /// on [`method`](paramref) through the nullability funnel.
    internal func GetMetadataMethodParamNullabilityState(
        method MetadataMethodSymbol,
        parameterIndex int32
    ) ClrNullabilityState {
        let module = method.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(method.Handle)
        let holders = MetadataNullability.ContextHolders(module, method.Handle, methodDef.GetDeclaringType())
        for gpHandle in methodDef.GetGenericParameters() {
            if reader.GetGenericParameter(gpHandle).Index == parameterIndex {
                let flags = MetadataNullability.ReadFlags(module, gpHandle, holders)
                let applied = MetadataNullability.ApplyPositionSubstituted(
                    module.Set,
                    TypeSymbol.Object,
                    flags,
                    MetadataTypeMap.Empty
                )
                return switch applied.ReferenceNullability {
                    case ReferenceNullabilityKind.NotNull: ClrNullabilityState.NotAnnotated
                    case ReferenceNullabilityKind.Nullable: ClrNullabilityState.Annotated
                    default: ClrNullabilityState.Oblivious
                }
            }
        }
        return ClrNullabilityState.Oblivious
    }

    /// Tells whether generic method parameter [`parameterIndex`](paramref) on [`method`](paramref)
    /// carries a C# `notnull` constraint (`[Nullable(1)]` / `[NullableContext(1)]` without `class`/`struct`).
    internal func HasMetadataMethodParamNotNullConstraint(method MetadataMethodSymbol, parameterIndex int32) bool {
        let attrs = method.GenericParameters.Attributes[parameterIndex]
        if (
            attrs & (
                GenericParameterAttributes.ReferenceTypeConstraint |
                GenericParameterAttributes.NotNullableValueTypeConstraint
            )
        ) != 0 {
            return false
        }
        return GetMetadataMethodParamNullabilityState(method, parameterIndex) == ClrNullabilityState.NotAnnotated
    }

    /// Returns the substituted, nullability-applied constraint bounds of generic method parameter
    /// [`parameterIndex`](paramref) on [`method`](paramref) owned by a type with [`declaringArgs`](paramref).
    internal func GetMetadataMethodParamConstraintBounds(
        method MetadataMethodSymbol,
        parameterIndex int32,
        declaringArgs ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) ImmutableArray[TypeSymbol] {
        let rawConstraints = method.GenericParameters.Constraints[parameterIndex]
        if rawConstraints.IsDefaultOrEmpty {
            return ImmutableArray[TypeSymbol].Empty
        }
        let module = method.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(method.Handle)
        let holders = MetadataNullability.ContextHolders(module, method.Handle, methodDef.GetDeclaringType())
        var constraintHandles = default(GenericParameterConstraintHandleCollection)
        var hasHandles = false
        for gpHandle in methodDef.GetGenericParameters() {
            if reader.GetGenericParameter(gpHandle).Index == parameterIndex {
                constraintHandles = reader.GetGenericParameter(gpHandle).GetConstraints()
                hasHandles = true
                break
            }
        }
        let typeMap = if declaringArgs.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(method.Owner, declaringArgs)
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](rawConstraints.Length)
        var idx = 0
        if hasHandles {
            for cHandle in constraintHandles {
                if idx >= rawConstraints.Length {
                    break
                }
                let flags = MetadataNullability.ReadFlags(module, cHandle, holders)
                builder.Add(
                    MetadataNullability.ApplyPositionSubstituted(
                        imageSet,
                        rawConstraints[idx],
                        flags,
                        typeMap,
                        liftNullDefault: false,
                        context: context
                    )
                )
                idx++
            }
        }
        while idx < rawConstraints.Length {
            builder.Add(MetadataTypeSubstitution.Substitute(imageSet, rawConstraints[idx], typeMap, context))
            idx++
        }
        return builder.MoveToImmutable()
    }

    /// Peels top-level modifiers and `ByRefTypeSymbol` from a decoded signature type.
    internal func PeelMetadataByRef(type TypeSymbol) TypeSymbol {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is ByRefTypeSymbol byRef {
            return MetadataModifiers.Strip(byRef.PointeeType)
        }
        return stripped
    }

    /// Substitutes [`owner`](paramref)'s generic type arguments across [`type`](paramref),
    /// handling both source/legacy symbols and handle-backed metadata composites
    /// (`ConstructedMetadataTypeSymbol`, `MetadataArrayTypeSymbol`, `MetadataFunctionPointerTypeSymbol`,
    /// `MetadataModifiedTypeSymbol`, pointers, byrefs, tuples, and nullables).
    internal func SubstituteTypeForStructOwner(owner StructSymbol, type TypeSymbol) TypeSymbol {
        if owner.Definition is not{} def || object.ReferenceEquals(def, owner) {
            return type
        }
        var current = type
        if TryFindAnyOwnerImageSet(current, 0, out var imageSet) {
            let effectiveParams = StructSymbol.CollectEnclosingTypeParameters(def).AddRange(def.TypeParameters)
            let effectiveArgs = Conversion.GetEffectiveStructTypeArguments(owner)
            if !effectiveParams.IsDefaultOrEmpty &&
                !effectiveArgs.IsDefaultOrEmpty &&
                effectiveParams.Length == effectiveArgs.Length {
                let typeMap = MetadataTypeMap(
                    effectiveParams,
                    effectiveArgs,
                    ImmutableArray[TypeParameterSymbol].Empty,
                    ImmutableArray[TypeSymbol].Empty
                )
                let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, current)
                current = MetadataTypeSubstitution.Substitute(imageSet, current, typeMap, context)
            }
        }
        return owner.SubstituteMemberType(current) ?? current
    }

    private func TryFindAnyOwnerImageSet(
        type TypeSymbol?,
        depth int32,
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        if type == nil || depth > MaxHierarchyDepth {
            imageSet = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out imageSet) {
            return true
        }
        for wrapped in TypeSymbol.GetWrappedTypes(type) {
            if TryFindAnyOwnerImageSet(wrapped, depth + 1, out imageSet) {
                return true
            }
        }
        imageSet = nil
        return false
    }

    /// Tells whether [`method`](paramref) on [`ownerDef`](paramref) is an accessor of a static
    /// property or event.
    internal func IsHandleBackedStaticPropertyOrEventAccessor(
        ownerDef MetadataTypeSymbol,
        method MetadataMethodSymbol
    ) bool {
        for prop in ownerDef.Properties {
            if prop.Getter == method.Handle || prop.Setter == method.Handle {
                return true
            }
        }
        for ev in ownerDef.Events {
            if ev.Adder == method.Handle || ev.Remover == method.Handle || ev.Raiser == method.Handle {
                return true
            }
        }
        return false
    }

    /// Formats a handle-backed method signature for missing-interface-member diagnostics.
    internal func FormatMetadataMethodSignature(
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        imageSet ReferenceImageSet,
        context CompilationImportContext
    ) string {
        let sig = MetadataTypeSubstitution.SubstituteMethodSignature(
            imageSet,
            method,
            declaringTypeArguments,
            context: context
        )
        let sb = StringBuilder()
        sb.Append(method.Name)
        sb.Append('(')
        for var i = 0; i < sig.Parameters.Length; i++ {
            if i > 0 {
                sb.Append(", ")
            }
            sb.Append(SymbolDisplay.ToTypeDisplayString(PeelMetadataByRef(sig.Parameters[i].Type)))
        }
        sb.Append(')')
        return sb.ToString()
    }

    /// Enumerates substituted handler types of every public instance event named [`eventName`](paramref)
    /// across [`ifaceSymbol`](paramref) and its transitive base interfaces.
    internal func EnumerateImportedInterfaceEventHandlerTypes(ifaceSymbol TypeSymbol, eventName string) sequence[
        TypeSymbol
    ] {
        if TryGetMetadataDefinitionAndArgs(ifaceSymbol, out var ifaceDef, out var ifaceArgs, out var imageSet) &&
            ifaceDef.IsInterface {
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, ifaceSymbol)
            let interfaces = List[TypeSymbol]{ifaceSymbol}
            for inherited in MetadataAssignability.GetAllInterfaces(imageSet, ifaceSymbol, context) {
                interfaces.Add(inherited)
            }
            for candidateIface in interfaces {
                if !TryGetMetadataDefinitionAndArgs(candidateIface, out var curDef, out var curArgs, out _) ||
                    !curDef.IsInterface {
                    continue
                }
                for ev in curDef.GetEvents(eventName) {
                    let addMethod = if !ev.Adder.IsNil {
                        curDef.Module.GetMethodSymbol(ev.Adder)
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                    let removeMethod = if !ev.Remover.IsNil {
                        curDef.Module.GetMethodSymbol(ev.Remover)
                    } else {
                        default(MetadataMethodSymbol?)
                    }
                    let isPublicInstance = (
                        addMethod != nil &&
                            (addMethod.Flags & MethodAttributes.Static) == 0 &&
                            (addMethod.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                    ) ||
                        (
                        removeMethod != nil &&
                            (removeMethod.Flags & MethodAttributes.Static) == 0 &&
                            (removeMethod.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                    )
                    if isPublicInstance {
                        yield MetadataNullability.ApplyEventHandlerType(ev, curArgs, context)
                    }
                }
            }
            yield break
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(ifaceSymbol, out var declaredInterface) &&
            declaredInterface.IsInterface {
            let interfaces = List[Type]{declaredInterface}
            interfaces.AddRange(declaredInterface.GetInterfaces())
            for clrInterface in interfaces {
                let containingType = if object.ReferenceEquals(clrInterface, declaredInterface) {
                    ifaceSymbol
                } else {
                    TypeSymbol.FromClrTypeWithoutNullability(clrInterface, NullabilityFreeReason.TypeStructure)
                }
                for interfaceEvent in clrInterface.GetEvents(
                    BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
                ) {
                    if interfaceEvent.Name == eventName {
                        yield MemberLookup.GetClrEventHandlerTypeSymbol(containingType, interfaceEvent)
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Generic / natural function / interface closure helpers
    // -------------------------------------------------------------------------

    /// Extracts `IEnumerable<T>` / `IAsyncEnumerable<T>` shape across source sequence aliases,
    /// handle-backed metadata constructions, and legacy reflection types.
    internal func TryGetEnumerableInterfaceShape(
        type TypeSymbol,
        out isAsync bool,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is SequenceTypeSymbol seq {
            isAsync = false
            elementType = seq.ElementType
            return true
        }
        if stripped is AsyncSequenceTypeSymbol asyncSeq {
            isAsync = true
            elementType = asyncSeq.ElementType
            return true
        }
        if stripped is ConstructedMetadataTypeSymbol con && con.TypeArguments.Length == 1 {
            let fullName = con.Definition.FullName
            if string.Equals(fullName, "System.Collections.Generic.IEnumerable`1", StringComparison.Ordinal) {
                isAsync = false
                elementType = con.TypeArguments[0]
                return true
            }
            if string.Equals(fullName, "System.Collections.Generic.IAsyncEnumerable`1", StringComparison.Ordinal) {
                isAsync = true
                elementType = con.TypeArguments[0]
                return true
            }
        }
        if SequenceTypeSymbol.TryGetEnumerableInterfaceShape(type, out var legacyDef, out var legacyElem) &&
            legacyDef != nil &&
            legacyElem != nil {
            isAsync = string.Equals(
                legacyDef.FullName,
                "System.Collections.Generic.IAsyncEnumerable`1",
                StringComparison.Ordinal
            )
            elementType = legacyElem
            return true
        }
        isAsync = false
        elementType = nil
        return false
    }

    /// Extracts tuple element types across `TupleTypeSymbol`, handle-backed `System.ValueTuple`2..8`
    /// (flattening `TRest` chains), and legacy reflection shapes.
    internal func TryGetTupleShape(type TypeSymbol, out elementTypes ImmutableArray[TypeSymbol]) bool {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is TupleTypeSymbol tuple {
            elementTypes = tuple.ElementTypes
            return true
        }
        if stripped is ConstructedMetadataTypeSymbol con && TryFlattenMetadataValueTuple(con, out elementTypes) {
            return true
        }
        return TupleTypeSymbol.TryGetTupleShape(type, out elementTypes)
    }

    private func TryFlattenMetadataValueTuple(
        constructed ConstructedMetadataTypeSymbol,
        out elementTypes ImmutableArray[TypeSymbol]
    ) bool {
        elementTypes = default(ImmutableArray[TypeSymbol])
        let arity = constructed.TypeArguments.Length
        if arity < 2 || arity > 8 {
            return false
        }
        if !string.Equals(constructed.Definition.FullName, "System.ValueTuple`$arity", StringComparison.Ordinal) {
            return false
        }
        if arity < 8 {
            elementTypes = constructed.TypeArguments
            return true
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](8)
        var current ConstructedMetadataTypeSymbol = constructed
        var depth = 0
        while depth < 64 {
            let args = current.TypeArguments
            if args.Length < 8 {
                if !string.Equals(
                    current.Definition.FullName,
                    "System.ValueTuple`${args.Length}",
                    StringComparison.Ordinal
                ) {
                    return false
                }
                for arg in args {
                    builder.Add(arg)
                }
                elementTypes = builder.ToImmutable()
                return true
            }
            if args.Length != 8 || !string.Equals(
                current.Definition.FullName,
                "System.ValueTuple`8",
                StringComparison.Ordinal
            ) {
                return false
            }
            for var i = 0; i < 7; i++ {
                builder.Add(args[i])
            }
            let rest = MetadataModifiers.Strip(args[7])
            if rest is not ConstructedMetadataTypeSymbol nextTuple ||
                nextTuple.TypeArguments.Length < 1 ||
                nextTuple.TypeArguments.Length > 8 {
                return false
            }
            current = nextTuple
            depth++
        }
        return false
    }

    /// Extracts `map[K, V]` / `System.Collections.Generic.Dictionary`2` shape across source,
    /// handle-backed metadata, and legacy reflection symbols.
    internal func TryGetMapShape(
        type TypeSymbol,
        @NotNullWhen(true) out keyType TypeSymbol?,
        @NotNullWhen(true) out valueType TypeSymbol?
    ) bool {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is MapTypeSymbol mapSymbol {
            keyType = mapSymbol.KeyType
            valueType = mapSymbol.ValueType
            return true
        }
        if stripped is ConstructedMetadataTypeSymbol con && con.TypeArguments.Length == 2 && string.Equals(
            con.Definition.FullName,
            "System.Collections.Generic.Dictionary`2",
            StringComparison.Ordinal
        ) {
            keyType = con.TypeArguments[0]
            valueType = con.TypeArguments[1]
            return true
        }
        return MapTypeSymbol.TryGetMapShape(type, out keyType, out valueType)
    }

    /// Compares two function-pointer types across (cref:FunctionPointerTypeSymbol) and
    /// (cref:MetadataFunctionPointerTypeSymbol), preserving calling conventions, unmanaged conventions,
    /// ref kinds (`ByRefTypeSymbol` + `modreq(InAttribute)`), and caller-supplied type equivalence.
    internal func FunctionPointersEquivalent(
        left TypeSymbol,
        right TypeSymbol,
        equivalent(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        let a = MetadataModifiers.Strip(left)
        let b = MetadataModifiers.Strip(right)
        if a is FunctionPointerTypeSymbol srcA && b is FunctionPointerTypeSymbol srcB {
            return srcA.SignatureEquals(srcB, equivalent)
        }
        if a is MetadataFunctionPointerTypeSymbol metaA && b is MetadataFunctionPointerTypeSymbol metaB {
            if metaA.Header.RawValue != metaB.Header.RawValue ||
                metaA.RequiredParameterCount != metaB.RequiredParameterCount ||
                metaA.ParameterTypes.Length != metaB.ParameterTypes.Length ||
                metaA.UnmanagedConventions.Length != metaB.UnmanagedConventions.Length {
                return false
            }
            for var i = 0; i < metaA.UnmanagedConventions.Length; i++ {
                if !equivalent(metaA.UnmanagedConventions[i], metaB.UnmanagedConventions[i]) {
                    return false
                }
            }
            if HasRequiredModifier(metaA.ReturnType, InAttributeFullName) != HasRequiredModifier(
                metaB.ReturnType,
                InAttributeFullName
            ) ||
                !equivalent(MetadataModifiers.Strip(metaA.ReturnType), MetadataModifiers.Strip(metaB.ReturnType)) {
                return false
            }
            for var i = 0; i < metaA.ParameterTypes.Length; i++ {
                if HasRequiredModifier(metaA.ParameterTypes[i], InAttributeFullName) != HasRequiredModifier(
                    metaB.ParameterTypes[i],
                    InAttributeFullName
                ) ||
                    !equivalent(
                    MetadataModifiers.Strip(metaA.ParameterTypes[i]),
                    MetadataModifiers.Strip(metaB.ParameterTypes[i])
                ) {
                    return false
                }
            }
            return true
        }
        if a is FunctionPointerTypeSymbol srcLeft && b is MetadataFunctionPointerTypeSymbol metaRight {
            return SourceAndMetadataFunctionPointersEquivalent(srcLeft, metaRight, equivalent)
        }
        if a is MetadataFunctionPointerTypeSymbol metaLeft && b is FunctionPointerTypeSymbol srcRight {
            return SourceAndMetadataFunctionPointersEquivalent(srcRight, metaLeft, equivalent)
        }
        return false
    }

    private func SourceAndMetadataFunctionPointersEquivalent(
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
                if !CallingConventionTypeMatchesShortName(metaConvs[i], sourceFp.UnmanagedConventions[i]) {
                    return false
                }
            }
        } else {
            let expectedCc = switch sourceFp.CallingConvention {
                case System.Runtime.InteropServices.CallingConvention.Cdecl: SignatureCallingConvention.CDecl
                case System.Runtime.InteropServices.CallingConvention.StdCall: SignatureCallingConvention.StdCall
                case System.Runtime.InteropServices.CallingConvention.ThisCall: SignatureCallingConvention.ThisCall
                case System.Runtime.InteropServices.CallingConvention.FastCall: SignatureCallingConvention.FastCall
                default: SignatureCallingConvention.Default
            }
            if expectedCc == SignatureCallingConvention.Default || cc != expectedCc || !metaConvs.IsEmpty {
                return false
            }
        }
        if HasRequiredModifier(sourceFp.ReturnType, InAttributeFullName) != HasRequiredModifier(
            metaFp.ReturnType,
            InAttributeFullName
        ) ||
            !equivalent(MetadataModifiers.Strip(sourceFp.ReturnType), MetadataModifiers.Strip(metaFp.ReturnType)) {
            return false
        }
        for var i = 0; i < sourceFp.ParameterTypes.Length; i++ {
            if HasRequiredModifier(sourceFp.ParameterTypes[i], InAttributeFullName) != HasRequiredModifier(
                metaFp.ParameterTypes[i],
                InAttributeFullName
            ) ||
                !equivalent(
                MetadataModifiers.Strip(sourceFp.ParameterTypes[i]),
                MetadataModifiers.Strip(metaFp.ParameterTypes[i])
            ) {
                return false
            }
        }
        return true
    }

    private func CallingConventionTypeMatchesShortName(modifierType TypeSymbol, expectedShortName string) bool {
        const prefix = "System.Runtime.CompilerServices.CallConv"
        if !MetadataTypeSymbolQueries.TryGetFullName(modifierType, out var fullName) {
            return false
        }
        return fullName.StartsWith(prefix, StringComparison.Ordinal) && string.Equals(
            fullName.Substring(prefix.Length),
            expectedShortName,
            StringComparison.Ordinal
        )
    }

    /// Extracts natural `System.Action` / `System.Func` shape from a handle-backed metadata type.
    internal func TryGetMetadataNaturalFunctionShape(
        type TypeSymbol,
        out parameterTypes ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out returnType TypeSymbol?
    ) bool {
        parameterTypes = default(ImmutableArray[TypeSymbol])
        returnType = nil
        if !TryGetMetadataDefinitionAndArgs(type, out var def, out var typeArgs, out _) {
            return false
        }
        if !def.Kinds.IsDelegate {
            return false
        }
        let baseDef = TryGetMetadataBaseDefinition(def)
        if baseDef == nil || !string.Equals(baseDef.FullName, "System.MulticastDelegate", StringComparison.Ordinal) {
            return false
        }
        if !def.Module.Identity.Equals(baseDef.Module.Identity) &&
            !(def.Module.IsCoreLibrary && baseDef.Module.IsCoreLibrary) {
            return false
        }
        let fullName = def.FullName
        if string.Equals(fullName, "System.Action", StringComparison.Ordinal) && def.GenericParameters.IsEmpty {
            parameterTypes = ImmutableArray[TypeSymbol].Empty
            returnType = TypeSymbol.Void
            return true
        }
        if typeArgs.IsDefaultOrEmpty {
            return false
        }
        if fullName.StartsWith("System.Action`", StringComparison.Ordinal) {
            if typeArgs.Length is < 1 or > 16 {
                return false
            }
            parameterTypes = typeArgs
            returnType = TypeSymbol.Void
            return true
        }
        if fullName.StartsWith("System.Func`", StringComparison.Ordinal) {
            if typeArgs.Length is < 1 or > 17 {
                return false
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](typeArgs.Length - 1)
            for var i = 0; i < typeArgs.Length - 1; i++ {
                builder.Add(typeArgs[i])
            }
            parameterTypes = builder.MoveToImmutable()
            returnType = typeArgs[typeArgs.Length - 1]
            return true
        }
        return false
    }

    /// Tells whether a handle-backed metadata type implies a non-universal reference class bound
    /// (excluding `System.Object`, `System.ValueType`, `System.Enum`, interfaces, and value types).
    internal func MetadataTypeImpliesNonUniversalReferenceType(type TypeSymbol) bool {
        if !TryGetMetadataDefinition(type, out var def) {
            return false
        }
        return !def.IsInterface && !def.Kinds.IsValueType && !MetadataTypeSymbolQueries.IsObjectType(def) &&
            !string.Equals(def.FullName, "System.ValueType", StringComparison.Ordinal) && !string.Equals(
            def.FullName,
            "System.Enum",
            StringComparison.Ordinal
        )
    }

    /// Checks whether [`source`](paramref) implements [`targetInterface`](paramref) using
    /// handle-backed transitive interface closure with `CompilationImportContext`.
    internal func HandleBackedImplementsInterface(
        source TypeSymbol,
        targetInterface TypeSymbol,
        exactInterfaceMatches(TypeSymbol, TypeSymbol) -> bool
    ) bool {
        if !MetadataTypeSymbolQueries.IsImportedInterface(targetInterface) {
            return false
        }
        var imageSet ReferenceImageSet? = nil
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(source, out var srcSet) {
            imageSet = srcSet
        } else if MetadataTypeSymbolQueries.TryGetOwnerImageSet(targetInterface, out var dstSet) {
            imageSet = dstSet
        }
        if imageSet == nil {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, source)
        let allInterfaces = MetadataAssignability.GetAllInterfaces(imageSet, source, context)
        for candidate in allInterfaces {
            if exactInterfaceMatches(candidate, targetInterface) || MetadataAssignability.AreStructurallyEqual(
                imageSet,
                candidate,
                targetInterface,
                context
            ) {
                return true
            }
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Reflection bridges for legacy consumer slots (e.g. BaseConstructorInitializer / ExplicitInterfaceSlot)
    // -------------------------------------------------------------------------

    /// Resolves a reflection (cref:Type) for an imported type symbol (legacy fast-path, then MVID bridge).
    internal func TryGetImportedReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool {
        if type == nil {
            clrType = nil
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure)
    }

    /// Resolves a reflection (cref:MethodInfo) corresponding to handle-backed [`method`](paramref)
    /// on [`containingType`](paramref) when the declaring module is available in [`references`](paramref).
    internal func TryResolveMetadataMethodToReflection(
        containingType TypeSymbol,
        method MetadataMethodSymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrMethod MethodInfo?
    ) bool {
        clrMethod = nil
        if !TryGetImportedReflectionType(containingType, references, out var ownerClr, allowSymbolicErasure: true) {
            return false
        }
        let targetToken = MetadataTokens.GetToken(method.Handle)
        let flags = BindingFlags.Public |
        BindingFlags.NonPublic |
        BindingFlags.Instance |
        BindingFlags.Static |
        BindingFlags.DeclaredOnly
        for candidate in ClrTypeUtilities.SafeGetMethods(ownerClr, flags) {
            try {
                if candidate.MetadataToken == targetToken {
                    clrMethod = candidate
                    return true
                }
            } catch (Exception) {
                // Skip tokenless synthetic members.

            }
        }
        return false
    }

    /// Resolves a reflection (cref:PropertyInfo) corresponding to handle-backed [`property`](paramref)
    /// on [`containingType`](paramref) when available in [`references`](paramref).
    internal func TryResolveMetadataPropertyToReflection(
        containingType TypeSymbol,
        property MetadataPropertySymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrProperty PropertyInfo?
    ) bool {
        clrProperty = nil
        if !TryGetImportedReflectionType(containingType, references, out var ownerClr, allowSymbolicErasure: true) {
            return false
        }
        let targetToken = MetadataTokens.GetToken(property.Handle)
        let flags = BindingFlags.Public |
        BindingFlags.NonPublic |
        BindingFlags.Instance |
        BindingFlags.Static |
        BindingFlags.DeclaredOnly
        for candidate in ClrTypeUtilities.SafeGetProperties(ownerClr, flags) {
            try {
                if candidate.MetadataToken == targetToken {
                    clrProperty = candidate
                    return true
                }
            } catch (Exception) {
                // Skip tokenless synthetic members.

            }
        }
        return false
    }

    // -------------------------------------------------------------------------
    // Private helpers
    // -------------------------------------------------------------------------

    private func TryGetMetadataBaseDefinition(definition MetadataTypeSymbol) MetadataTypeSymbol? {
        if definition.BaseDefinition is {} baseRef && baseRef.IsResolved {
            return definition.Module.Set.GetTypeSymbol(baseRef)
        }
        return nil
    }

    private func TryGetBuiltInOrMetadataSpecialType(type TypeSymbol) SpecialType {
        let builtIn = LayoutHostTypes.TryGetSpecialType(type)
        if builtIn != SpecialType.None {
            return builtIn
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out var set) {
            return MetadataTypeSubstitution.TryGetSpecialType(set, type)
        }
        return SpecialType.None
    }

    private func IsPrimitiveSpecialType(special SpecialType) bool -> switch special {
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
        SpecialType.Single,
        SpecialType.Double,
        SpecialType.IntPtr,
        SpecialType.UIntPtr: true
        default: false
    }

    private func TryGetMetadataEnumUnderlyingSpecialType(enumDef MetadataTypeSymbol) SpecialType {
        let set = enumDef.Module.Set
        for field in enumDef.Fields {
            if (field.Flags & FieldAttributes.Static) == 0 && (field.Flags & FieldAttributes.SpecialName) != 0 {
                let special = MetadataTypeSubstitution.TryGetSpecialType(set, field.FieldType)
                if special != SpecialType.None {
                    return special
                }
            }
        }
        return SpecialType.Int32
    }

    private func MapSpecialTypeToRuntimeContainerType(special SpecialType) Type -> switch special {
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
        case SpecialType.Single: typeof(float32)
        case SpecialType.Double: typeof(float64)
        case SpecialType.String: typeof(string)
        case SpecialType.Object: typeof(object)
        default: typeof(object)
    }

    private func HasRequiredModifier(type TypeSymbol, expectedFullName string) bool {
        for modifier in MetadataModifiers.Of(type) {
            if modifier.IsRequired && MetadataTypeSymbolQueries.HasFullName(modifier.Type, expectedFullName) {
                return true
            }
        }
        if MetadataModifiers.Strip(type) is ByRefTypeSymbol byRef {
            for modifier in MetadataModifiers.Of(byRef.PointeeType) {
                if modifier.IsRequired && MetadataTypeSymbolQueries.HasFullName(modifier.Type, expectedFullName) {
                    return true
                }
            }
        }
        return false
    }

    private func MatchesRuntimeAssemblyIdentity(candidate AssemblyIdentity, expected AssemblyName) bool {
        let expectedToken = expected.GetPublicKeyToken() ?? Array.Empty[uint8]()
        let candidateToken = candidate.PublicKeyToken.AsSpan()
        if string.Equals(candidate.Name, expected.Name, StringComparison.OrdinalIgnoreCase) &&
            candidateToken.SequenceEqual(expectedToken) {
            return true
        }
        return IsPlatformAssemblyIdentity(candidate.Name, candidateToken) &&
            IsPlatformAssemblyIdentity(expected.Name, expectedToken)
    }

    private func MatchesRuntimeAssemblyIdentity(candidate Type, expected Type, expectedFullName string?) bool {
        if !string.Equals(candidate.FullName, expectedFullName ?? expected.FullName, StringComparison.Ordinal) {
            return false
        }
        let candidateAssembly = candidate.Assembly.GetName()
        let expectedAssembly = expected.Assembly.GetName()
        let candidateToken = candidateAssembly.GetPublicKeyToken() ?? Array.Empty[uint8]()
        let expectedToken = expectedAssembly.GetPublicKeyToken() ?? Array.Empty[uint8]()
        return (
            string.Equals(candidateAssembly.Name, expectedAssembly.Name, StringComparison.OrdinalIgnoreCase) &&
                candidateToken.AsSpan().SequenceEqual(expectedToken)
        ) ||
            (
            IsPlatformAssemblyIdentity(candidateAssembly.Name, candidateToken) &&
                IsPlatformAssemblyIdentity(expectedAssembly.Name, expectedToken)
        )
    }

    private func IsPlatformAssemblyName(assemblyName AssemblyName) bool -> IsPlatformAssemblyIdentity(
        assemblyName.Name,
        (assemblyName.GetPublicKeyToken() ?? Array.Empty[uint8]()).AsSpan()
    )

    private func IsPlatformAssemblyIdentity(name string?, publicKeyToken ReadOnlySpan[uint8]) bool -> switch (
        name?.ToLowerInvariant(),
        Convert.ToHexString(publicKeyToken).ToLowerInvariant()
    ) {
        case {Item1: "system.private.corelib", Item2: "7cec85d7bea7798e"}: true
        case {Item1: "system.runtime", Item2: "b03f5f7f11d50a3a"}: true
        case {Item1: "mscorlib", Item2: "b77a5c561934e089"}: true
        case {Item1: "netstandard", Item2: "cc7b13ffcd2ddd51"}: true
        default: false
    }

    private func TryReadModuleMvid(module MetadataModule) Guid {
        let mvidHandle = module.Reader.GetModuleDefinition().Mvid
        return if mvidHandle.IsNil {
            Guid.Empty
        } else {
            module.Reader.GetGuid(mvidHandle)
        }
    }

    private func TryReadAssemblyMvid(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }
}
