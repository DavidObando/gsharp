// <copyright file="MemberLookupHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Shared handle-backed and model-agnostic type, hierarchy, nullability, and member queries for
/// `MemberLookup`, `ExpressionBinder.Access.*`, `ExpressionBinder.ImportedExtensionMembers`, and
/// `Binder*` (ADR-0209 PR 6e-iv).
internal shared class MemberLookupHandleQueries {
    private const MaxHierarchyDepth int32 = 256

    // -------------------------------------------------------------------------
    // Core legacy/reflection delegates (0 direct `.ClrType` reads in Binding)
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) carries a legacy reflection (cref:Type).
    internal func HasLegacyClrType(type TypeSymbol?) bool -> MetadataTypeSymbolQueries.HasLegacyClrType(type)

    /// Reads the legacy reflection (cref:Type) backing [`type`](paramref), if any.
    internal func TryGetLegacyClrType(type TypeSymbol?, @NotNullWhen(true) out clrType Type?) bool ->
    MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType)

    /// Resolves a reflection (cref:Type) for [`type`](paramref), bridging handle-backed symbols by MVID.
    internal func TryGetReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        allowSymbolicErasure bool = false
    ) bool -> MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure)

    /// Tells whether [`type`](paramref) exposes an imported CLR member surface (handle-backed or legacy).
    internal func HasImportedClrMemberSurface(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.HasLegacyClrType(type) {
            return true
        }
        return ConversionMetadataHelpers.IsHandleBackedType(type)
    }

    /// Resolves the reflection (cref:Type) of [`type`](paramref) when available via legacy `ClrType`
    /// or MVID-authenticated handle bridging.
    internal func GetReflectionTypeOrNull(
        type TypeSymbol?,
        references ReferenceResolver? = nil,
        allowSymbolicErasure bool = false
    ) Type? {
        if type == nil {
            return nil
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacy) {
            return legacy
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out var bridged, allowSymbolicErasure) {
            return bridged
        }
        return nil
    }

    /// Tells whether two types denote the same underlying CLR runtime type across handle-backed
    /// and legacy representations (used by narrowing checks in (cref:BinderContext)).
    internal func HaveSameRuntimeClrType(left TypeSymbol, right TypeSymbol) bool {
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) {
            return leftClr == rightClr
        }
        if ConversionMetadataHelpers.IsHandleBackedType(left) && ConversionMetadataHelpers.IsHandleBackedType(right) {
            return DeclarationBinderHandleQueries.AreSameImportedType(left, right)
        }
        return false
    }

    /// Returns a deterministic assembly display name for sorting imported types.
    internal func GetAssemblyFullNameOrEmpty(type TypeSymbol) string {
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var def) {
            return def.Module.Identity.ToString()
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return clr.Assembly.FullName ?? string.Empty
        }
        return string.Empty
    }

    // -------------------------------------------------------------------------
    // Well-known & shape predicates (authenticated provenance, never name-only)
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) represents core-library `System.Index`.
    internal func IsWellKnownSystemIndex(type TypeSymbol?) bool -> IsWellKnownCoreLibType(
        type,
        "System.Index",
        typeof(Index)
    )

    /// Tells whether [`type`](paramref) represents core-library `System.Range`.
    internal func IsWellKnownSystemRange(type TypeSymbol?) bool -> IsWellKnownCoreLibType(
        type,
        "System.Range",
        typeof(Range)
    )

    private func IsWellKnownCoreLibType(type TypeSymbol?, fullName string, hostType Type) bool {
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return ClrTypeUtilities.AreSame(clr, hostType)
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        return bare is MetadataTypeSymbol md && ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && string.Equals(
            md.FullName,
            fullName,
            StringComparison.Ordinal
        )
    }

    /// Tells whether [`type`](paramref) represents `System.Object`, `System.Delegate`, or `System.MulticastDelegate`.
    internal func AcceptsDelegateValueType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let stripped = type.StripToBareShape()
        if stripped == TypeSymbol.Object {
            return true
        }
        return ConversionMetadataHelpers.IsObjectType(stripped) || ConversionMetadataHelpers.IsSystemDelegateBaseType(
            stripped
        )
    }

    /// Tells whether [`type`](paramref) is an imported delegate type (handle-backed or legacy).
    internal func IsImportedDelegateType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.Kinds.IsDelegate
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return con.Definition.Kinds.IsDelegate
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && ClrTypeUtilities.IsDelegateType(clr)
    }

    /// Tells whether [`type`](paramref) is an imported static (`abstract sealed`) class.
    internal func IsImportedStaticClass(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return !md.IsInterface && md.Kinds.IsAbstract && md.Kinds.IsSealed
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return !con.Definition.IsInterface && con.Definition.Kinds.IsAbstract && con.Definition.Kinds.IsSealed
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsAbstract && clr.IsSealed
    }

    /// Tells whether [`type`](paramref) is an imported value type (excluding reference-nullable wrappers).
    internal func IsImportedValueType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.Kinds.IsValueType
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return con.Definition.Kinds.IsValueType
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsValueType
    }

    /// Tells whether [`type`](paramref) is an imported non-generic, non-enum, non-interface,
    /// non-byref-like sealed class or struct eligible as a native protocol payload.
    internal func IsSupportedNativeProtocolImportedPayload(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.GenericParameters.IsEmpty &&
                !md.Kinds.IsEnum &&
                !md.IsInterface &&
                !md.IsByRefLike &&
                (md.Kinds.IsValueType || md.Kinds.IsSealed)
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) &&
            !imported.IsGenericType &&
            !imported.IsEnum &&
            !imported.IsInterface &&
            !imported.IsByRefLike &&
            (imported.IsValueType || imported.IsSealed)
    }

    /// Tells whether [`type`](paramref) is an SZ-array (`T[]`), including handle-backed `MetadataArrayTypeSymbol`.
    internal func IsSzArrayType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is SliceTypeSymbol or ArrayTypeSymbol {
            return true
        }
        if bare is MetadataArrayTypeSymbol arr {
            return arr.IsVector
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsSZArray
    }

    /// Extracts the array shape (`rank`, `isSzArray`, `elementType`) when [`type`](paramref) is an
    /// imported/CLR array (handle-backed or legacy).
    internal func TryGetImportedArrayShape(
        type TypeSymbol?,
        out rank int32,
        out isSzArray bool,
        out elementType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataArrayTypeSymbol metaArr {
            rank = 1
            isSzArray = metaArr.IsVector
            elementType = metaArr.ElementType
            return true
        }
        if bare is RectangularArrayTypeSymbol rect {
            rank = rect.Rank
            isSzArray = false
            elementType = rect.ElementType
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsArray {
            rank = clr.GetArrayRank()
            isSzArray = clr.IsSZArray
            elementType = if clr.GetElementType() is {} elemClr {
                TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
            } else {
                nil
            }
            return true
        }
        rank = 0
        isSzArray = false
        elementType = nil
        return false
    }

    /// Tells whether [`type`](paramref) is a core-library `System.ValueTuple` generic construction.
    internal func IsCoreLibValueTuple(type TypeSymbol) bool {
        if type is TupleTypeSymbol {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type.StripToBareShape())
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
        }
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName.StartsWith(
                "System.ValueTuple`",
                StringComparison.Ordinal
            )
        }
        if bare is ImportedTypeSymbol imp {
            let clr = imp.OpenDefinition ?? GetLegacyOrNull(imp)
            if clr is {IsGenericType: true} genericClr {
                let def = if genericClr.IsGenericTypeDefinition {
                    genericClr
                } else {
                    genericClr.GetGenericTypeDefinition()
                }
                return def.FullName is {} name && name.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) && legacyClr.IsGenericType {
            let def = if legacyClr.IsGenericTypeDefinition {
                legacyClr
            } else {
                legacyClr.GetGenericTypeDefinition()
            }
            return def.FullName is {} name && name.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a core-library `System.Tuple` generic construction.
    internal func IsCoreLibReferenceTuple(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName.StartsWith("System.Tuple`", StringComparison.Ordinal)
        }
        if bare is MetadataTypeSymbol md && !md.GenericParameters.IsEmpty {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName.StartsWith(
                "System.Tuple`",
                StringComparison.Ordinal
            )
        }
        if bare is ImportedTypeSymbol imp {
            let openDef = imp.OpenDefinition ??
                (
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) && impClr.IsGenericType {
                    impClr.GetGenericTypeDefinition()
                } else {
                    default(Type?)
                }
            )
            return openDef?.FullName?.StartsWith("System.Tuple`", StringComparison.Ordinal) == true
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a rank-1 non-SZ array (`T[*]`).
    internal func IsRankOneNonSzArray(type TypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataArrayTypeSymbol metaArr {
            return !metaArr.IsVector
        }
        if bare is ImportedTypeSymbol imp && MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) &&
            impClr.IsArray &&
            !impClr.IsSZArray &&
            impClr.GetArrayRank() == 1 {
            return true
        }
        return false
    }

    /// Extracts the `TDelegate` argument from a handle-backed `System.Linq.Expressions.Expression<TDelegate>`.
    internal func TryGetMetadataExpressionTreeDelegateType(
        type TypeSymbol,
        @NotNullWhen(true) out delegateType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol con && con.TypeArguments.Length == 1 && string.Equals(
            con.Definition.FullName,
            "System.Linq.Expressions.Expression`1",
            StringComparison.Ordinal
        ) &&
            IsExpressionTreeAssembly(con.Definition.Module) {
            delegateType = con.TypeArguments[0]
            return true
        }
        delegateType = nil
        return false
    }

    private func IsExpressionTreeAssembly(module MetadataModule) bool -> module.IsCoreLibrary || string.Equals(
        module.Identity.Name,
        "System.Linq.Expressions",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(module.Identity.Name, "System.Core", StringComparison.OrdinalIgnoreCase) || string.Equals(
        module.Identity.Name,
        "netstandard",
        StringComparison.OrdinalIgnoreCase
    )

    /// Tells whether [`target`](paramref) is the canonical `System.Action`/`System.Func` delegate type
    /// matching [`sourceFunction`](paramref) (handle-backed or legacy).
    internal func IsNaturalStructuralDelegateTarget(sourceFunction FunctionTypeSymbol, target TypeSymbol) bool {
        if sourceFunction.Arity > 16 {
            return false
        }
        let naturalFullName = if FunctionTypeSymbol.IsVoidReturn(sourceFunction.ReturnType) {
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
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(target, out var targetDef) {
            if !ConversionMetadataHelpers.IsCoreLibrarySymbol(targetDef) || !string.Equals(
                targetDef.FullName,
                naturalFullName,
                StringComparison.Ordinal
            ) {
                return false
            }
            if targetDef.BaseType is MetadataTypeSymbol baseDef && ConversionMetadataHelpers.IsCoreLibrarySymbol(
                baseDef
            ) &&
                string.Equals(baseDef.FullName, "System.MulticastDelegate", StringComparison.Ordinal) {
                return object.ReferenceEquals(targetDef.Module, baseDef.Module) ||
                    (targetDef.Module.IsCoreLibrary && baseDef.Module.IsCoreLibrary)
            }
            return false
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
            return false
        }
        let targetDefinition = if targetClr.IsGenericType {
            targetClr.GetGenericTypeDefinition()
        } else {
            targetClr
        }
        let baseType Type? = ClrTypeUtilities.SafeGetBaseType(targetDefinition)
        return string.Equals(targetDefinition.FullName, naturalFullName, StringComparison.Ordinal) &&
            baseType != nil &&
            string.Equals(baseType.FullName, "System.MulticastDelegate", StringComparison.Ordinal) && string.Equals(
            targetDefinition.Assembly.FullName,
            baseType.Assembly.FullName,
            StringComparison.Ordinal
        )
    }

    // -------------------------------------------------------------------------
    // Iterator / Async / Task return shape checks (handle-backed + legacy)
    // -------------------------------------------------------------------------

    internal func IsIteratorReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(md) &&
                (md.FullName == "System.Collections.IEnumerable" || md.FullName == "System.Collections.IEnumerator")
        }
        if bare is ConstructedMetadataTypeSymbol con {
            let name = con.Definition.FullName
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                (
                name == "System.Collections.Generic.IEnumerable`1" ||
                    name == "System.Collections.Generic.IEnumerator`1" ||
                    name == "System.Collections.Generic.IAsyncEnumerable`1" ||
                    name == "System.Collections.Generic.IAsyncEnumerator`1"
            )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return false
        }
        if clr.FullName == "System.Collections.IEnumerable" || clr.FullName == "System.Collections.IEnumerator" {
            return true
        }
        if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            let defName = clr.GetGenericTypeDefinition().FullName
            return defName == "System.Collections.Generic.IEnumerable`1" ||
                defName == "System.Collections.Generic.IEnumerator`1" ||
                defName == "System.Collections.Generic.IAsyncEnumerable`1" ||
                defName == "System.Collections.Generic.IAsyncEnumerator`1"
        }
        return false
    }

    internal func IsAsyncIteratorReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol con {
            let name = con.Definition.FullName
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                (
                name == "System.Collections.Generic.IAsyncEnumerable`1" ||
                    name == "System.Collections.Generic.IAsyncEnumerator`1"
            )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) ||
            !clr.IsGenericType ||
            clr.IsGenericTypeDefinition {
            return false
        }
        let fullName = clr.GetGenericTypeDefinition()?.FullName
        return fullName == "System.Collections.Generic.IAsyncEnumerable`1" ||
            fullName == "System.Collections.Generic.IAsyncEnumerator`1"
    }

    internal func IsAsyncSequenceReturnTypeImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                con.Definition.FullName == "System.Collections.Generic.IAsyncEnumerable`1"
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) ||
            !clr.IsGenericType ||
            clr.IsGenericTypeDefinition {
            return false
        }
        return clr.GetGenericTypeDefinition()?.FullName == "System.Collections.Generic.IAsyncEnumerable`1"
    }

    internal func IsTaskShapedReturnImported(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return IsTaskAssembly(md.Module) &&
                (md.FullName == "System.Threading.Tasks.Task" || md.FullName == "System.Threading.Tasks.ValueTask")
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return IsTaskAssembly(con.Definition.Module) &&
                (
                con.Definition.FullName == "System.Threading.Tasks.Task`1" ||
                    con.Definition.FullName == "System.Threading.Tasks.ValueTask`1"
            )
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            return false
        }
        let fullName = if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            clr.GetGenericTypeDefinition()?.FullName
        } else {
            clr.FullName
        }
        return fullName == "System.Threading.Tasks.Task" ||
            fullName == "System.Threading.Tasks.Task`1" ||
            fullName == "System.Threading.Tasks.ValueTask" ||
            fullName == "System.Threading.Tasks.ValueTask`1"
    }

    private func IsTaskAssembly(module MetadataModule) bool -> module.IsCoreLibrary || string.Equals(
        module.Identity.Name,
        "System.Private.CoreLib",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(module.Identity.Name, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
        module.Identity.Name,
        "mscorlib",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(module.Identity.Name, "netstandard", StringComparison.OrdinalIgnoreCase) || string.Equals(
        module.Identity.Name,
        "System.Threading.Tasks",
        StringComparison.OrdinalIgnoreCase
    ) ||
        string.Equals(module.Identity.Name, "System.Threading.Tasks.Extensions", StringComparison.OrdinalIgnoreCase)

    // -------------------------------------------------------------------------
    // Handle-backed static member & base-hierarchy queries
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) (handle-backed or legacy) exposes a public static member named [`name`](paramref).
    internal func ImportedTypeExposesStaticMember(type TypeSymbol?, name string) bool {
        if type == nil {
            return false
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var startDef) {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = startDef
            var depth = 0
            while current != nil && depth < MaxHierarchyDepth && visited.Add(current) {
                let index = current.MemberIndex
                for method in index.GetMethods(name) {
                    if (method.Flags & MethodAttributes.Static) != 0 &&
                        (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                        (method.Flags & MethodAttributes.SpecialName) == 0 {
                        return true
                    }
                }
                for propSym in index.GetProperties(name) {
                    if !propSym.Getter.IsNil {
                        let getter = current.Module.GetMethodSymbol(propSym.Getter)
                        if (getter.Flags & MethodAttributes.Static) != 0 &&
                            (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                            return true
                        }
                    }
                    if !propSym.Setter.IsNil {
                        let setter = current.Module.GetMethodSymbol(propSym.Setter)
                        if (setter.Flags & MethodAttributes.Static) != 0 &&
                            (setter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                            return true
                        }
                    }
                }
                for field in index.GetFields(name) {
                    if (field.Flags & FieldAttributes.Static) != 0 &&
                        (field.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                        return true
                    }
                }
                for ev in index.GetEvents(name) {
                    if !ev.Adder.IsNil {
                        let adder = current.Module.GetMethodSymbol(ev.Adder)
                        if (adder.Flags & MethodAttributes.Static) != 0 &&
                            (adder.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                            return true
                        }
                    }
                }
                current = if current.BaseType is MetadataTypeSymbol nextDef {
                    nextDef
                } else if current.BaseType is ConstructedMetadataTypeSymbol nextCon {
                    nextCon.Definition
                } else {
                    nil
                }
                depth++
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return BinderContext.ClrTypeExposesStaticMember(clr, name)
        }
        return false
    }

    /// Tells whether an imported base type [`importedBase`](paramref) derives from or matches
    /// [`declaringType`](paramref) / [`declaringDefinition`](paramref).
    internal func IsImportedBaseDerivedFromReflectionType(
        importedBase TypeSymbol?,
        declaringType Type,
        declaringDefinition Type
    ) bool {
        if importedBase == nil {
            return false
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(importedBase, out var startDef) {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = startDef
            var depth = 0
            while current != nil && depth < MaxHierarchyDepth && visited.Add(current) {
                if MetadataDefinitionMatchesReflectionType(current, declaringDefinition) ||
                    MetadataDefinitionMatchesReflectionType(current, declaringType) {
                    return true
                }
                current = if current.BaseType is MetadataTypeSymbol nextDef {
                    nextDef
                } else if current.BaseType is ConstructedMetadataTypeSymbol nextCon {
                    nextCon.Definition
                } else {
                    nil
                }
                depth++
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBase, out var startClr) {
            var currentClr Type? = startClr
            while currentClr != nil {
                let currentDef = if currentClr.IsGenericType {
                    currentClr.GetGenericTypeDefinition()
                } else {
                    currentClr
                }
                if currentClr.IsSameAs(declaringType) || currentDef.IsSameAs(declaringDefinition) {
                    return true
                }
                try {
                    currentClr = currentClr.BaseType
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    break
                }
            }
        }
        return false
    }

    /// Compares a handle-backed (cref:MetadataTypeSymbol) definition against a reflection (cref:Type)
    /// using module MVID + handle/full name (or core-library equivalence), never unverified name-only.
    internal func MetadataDefinitionMatchesReflectionType(definition MetadataTypeSymbol, reflectionType Type?) bool {
        if reflectionType == nil {
            return false
        }
        let targetDef = if reflectionType.IsGenericType && !reflectionType.IsGenericTypeDefinition {
            reflectionType.GetGenericTypeDefinition()
        } else {
            reflectionType
        }
        if !string.Equals(definition.FullName, targetDef.FullName, StringComparison.Ordinal) {
            return false
        }
        let defMvid = TryGetMetadataModuleMvid(definition.Module)
        let refMvid = TryGetReflectionAssemblyMvid(targetDef.Assembly)
        if defMvid != Guid.Empty && refMvid != Guid.Empty {
            if defMvid == refMvid {
                return true
            }
            return definition.Module.IsCoreLibrary && IsCoreLibraryReflectionAssembly(targetDef.Assembly)
        }
        return definition.Module.IsCoreLibrary && IsCoreLibraryReflectionAssembly(targetDef.Assembly) || string.Equals(
            definition.Module.Identity.Name,
            targetDef.Assembly.GetName().Name,
            StringComparison.OrdinalIgnoreCase
        )
    }

    private func TryGetMetadataModuleMvid(module MetadataModule) Guid {
        try {
            let mvidHandle = module.Reader.GetModuleDefinition().Mvid
            return if mvidHandle.IsNil {
                Guid.Empty
            } else {
                module.Reader.GetGuid(mvidHandle)
            }
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func TryGetReflectionAssemblyMvid(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func IsCoreLibraryReflectionAssembly(assembly Assembly) bool {
        let name = assembly.GetName().Name
        return string.Equals(name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "System.Runtime",
            StringComparison.OrdinalIgnoreCase
        ) ||
            string.Equals(name, "mscorlib", StringComparison.OrdinalIgnoreCase) || string.Equals(
            name,
            "netstandard",
            StringComparison.OrdinalIgnoreCase
        )
    }

    // -------------------------------------------------------------------------
    // Handle-backed declaring-context & receiver-aware nullability (ADR-0193)
    // -------------------------------------------------------------------------

    /// Resolves the handle-backed declaring definition and substituted receiver arguments matching
    /// [`declaringReflectionType`](paramref) across [`targetType`](paramref)'s hierarchy.
    internal func TryGetMetadataDeclaringContext(
        targetType TypeSymbol,
        declaringReflectionType Type?,
        @NotNullWhen(true) out openDefinition MetadataTypeSymbol?,
        out declaringTypeArguments ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out imageSet ReferenceImageSet?,
        @NotNullWhen(true) out context CompilationImportContext?
    ) bool {
        openDefinition = nil
        declaringTypeArguments = ImmutableArray[TypeSymbol].Empty
        imageSet = nil
        context = nil
        if declaringReflectionType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(targetType)
        if bare == nil {
            return false
        }
        let seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bare, seeds)
        if seeds.Count == 0 {
            return false
        }
        var fallbackDef MetadataTypeSymbol? = nil
        var fallbackArgs = ImmutableArray[TypeSymbol].Empty
        var fallbackSet ReferenceImageSet? = nil
        var fallbackCtx CompilationImportContext? = nil
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            if TryFindMetadataDeclaringContextCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                declaringReflectionType,
                activePath,
                depth: 0,
                requireExactGenericArgs: declaringReflectionType.IsGenericType &&
                    !declaringReflectionType.IsGenericTypeDefinition,
                out openDefinition,
                out declaringTypeArguments
            ) {
                imageSet = seed.Set
                context = seed.Context
                return true
            }
            if fallbackDef == nil &&
                declaringReflectionType.IsGenericType &&
                !declaringReflectionType.IsGenericTypeDefinition &&
                TryFindMetadataDeclaringContextCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                declaringReflectionType,
                activePath,
                depth: 0,
                requireExactGenericArgs: false,
                out var looseDef,
                out var looseArgs
            ) {
                fallbackDef = looseDef
                fallbackArgs = looseArgs
                fallbackSet = seed.Set
                fallbackCtx = seed.Context
            }
        }
        if fallbackDef != nil && fallbackSet != nil && fallbackCtx != nil {
            openDefinition = fallbackDef
            declaringTypeArguments = fallbackArgs
            imageSet = fallbackSet
            context = fallbackCtx
            return true
        }
        return false
    }

    private func TryFindMetadataDeclaringContextCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetReflectionType Type,
        activePath HashSet[MetadataTypeSymbol],
        depth int32,
        requireExactGenericArgs bool,
        @NotNullWhen(true) out foundDefinition MetadataTypeSymbol?,
        out foundArguments ImmutableArray[TypeSymbol]
    ) bool {
        foundDefinition = nil
        foundArguments = ImmutableArray[TypeSymbol].Empty
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            if MetadataDefinitionMatchesReflectionType(definition, targetReflectionType) &&
                (
                !requireExactGenericArgs || MetadataArgumentsMatchReflectionArgs(typeArguments, targetReflectionType)
            ) {
                foundDefinition = definition
                foundArguments = typeArguments
                return true
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) {
                    if TryFindMetadataDeclaringContextCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetReflectionType,
                        activePath,
                        depth + 1,
                        requireExactGenericArgs,
                        out foundDefinition,
                        out foundArguments
                    ) {
                        return true
                    }
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    private func MetadataArgumentsMatchReflectionArgs(
        typeArguments ImmutableArray[TypeSymbol],
        targetReflectionType Type
    ) bool {
        if !targetReflectionType.IsGenericType || targetReflectionType.IsGenericTypeDefinition {
            return true
        }
        let refArgs = targetReflectionType.GetGenericArguments()
        if typeArguments.IsDefaultOrEmpty || typeArguments.Length != refArgs.Length {
            return false
        }
        for var i = 0; i < refArgs.Length; i++ {
            let symArg = typeArguments[i]
            let refArg = refArgs[i]
            if refArg.IsGenericParameter {
                continue
            }
            if TypeSymbol.RequiresSymbolicProjection(symArg) && refArg.IsSameAs(typeof(object)) {
                continue
            }
            if !MetadataTypeMatchesReflectionArg(symArg, refArg) {
                return false
            }
        }
        return true
    }

    private func MetadataTypeMatchesReflectionArg(sym TypeSymbol, refType Type) bool {
        let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sym)
        if unwrapped == nil {
            return false
        }
        if unwrapped.TryGetValueNullableUnderlying(out var valueUnderlying) {
            return NullableLifting.GetValueTypeNullableUnderlyingClr(refType) is {} refUnderlying &&
                MetadataTypeMatchesReflectionArg(valueUnderlying, refUnderlying)
        }
        if unwrapped is MetadataTypeSymbol md {
            return MetadataDefinitionMatchesReflectionType(md, refType) &&
                (!refType.IsGenericType || refType.IsGenericTypeDefinition)
        }
        if unwrapped is ConstructedMetadataTypeSymbol con {
            return MetadataDefinitionMatchesReflectionType(con.Definition, refType) &&
                MetadataArgumentsMatchReflectionArgs(con.TypeArguments, refType)
        }
        if unwrapped is MetadataArrayTypeSymbol arr {
            return refType.IsArray && refType.GetArrayRank() == 1 &&
                refType.IsSZArray == arr.IsVector &&
                refType.GetElementType() is {} refElem && MetadataTypeMatchesReflectionArg(arr.ElementType, refElem)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var legacyClr) {
            return ClrTypeUtilities.AreSame(legacyClr, refType)
        }
        return false
    }

    /// Reads direct base and interface relationships of a handle-backed type with receiver arguments
    /// substituted and declaration-site nullability applied (ADR-0193).
    internal func TryGetMetadataRelationshipTypeSymbols(
        targetType TypeSymbol,
        out relationships ImmutableArray[TypeSymbol]
    ) bool {
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            targetType,
            out var definition,
            out var typeArguments,
            out var imageSet
        ) {
            relationships = ImmutableArray[TypeSymbol].Empty
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, targetType)
        relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
        return true
    }

    private func ReadSubstitutedRelationships(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ImmutableArray[TypeSymbol] {
        let module = definition.Module
        let reader = module.Reader
        let typeDef = reader.GetTypeDefinition(definition.Handle)
        let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), definition.Handle)
        let typeMap = if typeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(definition, typeArguments)
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        if definition.BaseType is {} rawBase {
            let baseFlags = MetadataNullability.ReadFlags(module, definition.Handle, holders)
            let appliedBase = ApplyRelationshipNullability(imageSet, rawBase, baseFlags, typeMap, context)
            builder.Add(appliedBase)
        }
        let implHandles = typeDef.GetInterfaceImplementations()
        let rawInterfaces = definition.Interfaces
        var idx = 0
        for implHandle in implHandles {
            if idx >= rawInterfaces.Length {
                break
            }
            let ifaceFlags = MetadataNullability.ReadFlags(module, implHandle, holders)
            let appliedIface = ApplyRelationshipNullability(imageSet, rawInterfaces[idx], ifaceFlags, typeMap, context)
            builder.Add(appliedIface)
            idx++
        }
        while idx < rawInterfaces.Length {
            let appliedIface = ApplyRelationshipNullability(
                imageSet,
                rawInterfaces[idx],
                ImmutableArray[uint8].Empty,
                typeMap,
                context
            )
            builder.Add(appliedIface)
            idx++
        }
        return builder.ToImmutable()
    }

    private func ApplyRelationshipNullability(
        imageSet ReferenceImageSet,
        openRelationship TypeSymbol,
        flags ImmutableArray[uint8],
        typeMap MetadataTypeMap,
        context CompilationImportContext
    ) TypeSymbol {
        let applied = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            openRelationship,
            flags,
            typeMap,
            liftNullDefault: false,
            context
        )
        // Base classes and implemented interfaces are never null at their top-level reference slot.
        let stripped = applied.StripTopLevelPlatform()
        if stripped.TryGetReferenceNullableUnderlying(out var nonNullRef) {
            return nonNullRef
        }
        return stripped
    }

    /// Resolves a property's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataPropertyTypeSymbol(
        targetType TypeSymbol,
        closedProperty PropertyInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedProperty.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out _,
            out var ctx
        ) {
            return false
        }
        let metaProp = FindMetadataProperty(openDef, closedProperty)
        if metaProp == nil {
            return false
        }
        result = MetadataNullability.ApplyPropertyType(metaProp, declaringArgs, ctx)
        return true
    }

    /// Resolves an indexer parameter's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataIndexerParameterTypeSymbol(
        targetType TypeSymbol,
        closedIndexer PropertyInfo,
        parameterIndex int32,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedIndexer.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaProp = FindMetadataProperty(openDef, closedIndexer)
        if metaProp == nil {
            return false
        }
        // Indexer parameter attributes live on the getter/setter method's Param rows.
        let accessorHandle = if !metaProp.Getter.IsNil {
            metaProp.Getter
        } else {
            metaProp.Setter
        }
        if !accessorHandle.IsNil {
            let accessor = openDef.Module.GetMethodSymbol(accessorHandle)
            let (_, parameters) = MetadataNullability.ApplyMethodSignature(accessor, declaringArgs, ctx)
            if parameterIndex >= 0 && parameterIndex < parameters.Length {
                result = parameters[parameterIndex].Type
                return true
            }
        }
        let sigParams = metaProp.Signature.Parameters
        if parameterIndex >= 0 && parameterIndex < sigParams.Length {
            let typeMap = if declaringArgs.IsDefaultOrEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(openDef, declaringArgs)
            }
            let holders = MetadataNullability.ContextHolders(openDef.Module, default(EntityHandle), openDef.Handle)
            let flags = MetadataNullability.ReadFlags(openDef.Module, sigParams[parameterIndex].Handle, holders)
            result = MetadataNullability.ApplyPositionSubstituted(
                imageSet,
                sigParams[parameterIndex].Type,
                flags,
                typeMap,
                sigParams[parameterIndex].IsNullDefault,
                ctx
            )
            return true
        }
        return false
    }

    /// Resolves a field's receiver-substituted, nullability-applied type for a handle-backed receiver.
    internal func TryGetMetadataFieldTypeSymbol(
        targetType TypeSymbol,
        closedField FieldInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedField.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out _,
            out var ctx
        ) {
            return false
        }
        let metaField = FindMetadataField(openDef, closedField)
        if metaField == nil {
            return false
        }
        result = MetadataNullability.ApplyFieldType(metaField, declaringArgs, ctx)
        return true
    }

    /// Resolves an event's receiver-substituted, nullability-applied handler type for a handle-backed receiver.
    internal func TryGetMetadataEventHandlerTypeSymbol(
        targetType TypeSymbol,
        closedEvent EventInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedEvent.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out _,
            out var ctx
        ) {
            return false
        }
        let metaEvent = FindMetadataEvent(openDef, closedEvent)
        if metaEvent == nil {
            return false
        }
        let applied = MetadataNullability.ApplyEventHandlerType(metaEvent, declaringArgs, ctx)
        result = if applied.TryGetStatedNullableUnderlying(out var nonNullHandler) {
            nonNullHandler
        } else {
            applied
        }
        return true
    }

    /// Resolves a method's receiver- and method-argument-substituted return type for a handle-backed receiver.
    internal func TryGetMetadataMethodReturnTypeSymbol(
        targetType TypeSymbol,
        closedMethod MethodInfo,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedMethod.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaMethod = FindMetadataMethod(openDef, closedMethod)
        if metaMethod == nil {
            return false
        }
        let module = metaMethod.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(metaMethod.Handle)
        let holders = MetadataNullability.ContextHolders(module, metaMethod.Handle, methodDef.GetDeclaringType())
        var returnRow = default(EntityHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let flags = MetadataNullability.ReadFlags(module, returnRow, holders)
        let materializedMethodArgs = MaterializeMethodTypeArguments(metaMethod, methodTypeArguments)
        let typeMap = MetadataTypeMap.ForMethod(metaMethod, declaringArgs, materializedMethodArgs)
        result = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            metaMethod.Signature.ReturnType,
            flags,
            typeMap,
            liftNullDefault: false,
            ctx
        )
        return true
    }

    /// Resolves a method or constructor parameter's substituted type for a handle-backed receiver.
    internal func TryGetMetadataMethodParameterTypeSymbol(
        targetType TypeSymbol,
        closedMethod MethodBase,
        parameterIndex int32,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            closedMethod.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        let metaMethod = FindMetadataMethod(openDef, closedMethod)
        if metaMethod == nil || parameterIndex < 0 || parameterIndex >= metaMethod.Signature.Parameters.Length {
            return false
        }
        let parameter = metaMethod.Signature.Parameters[parameterIndex]
        let module = metaMethod.Owner.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(metaMethod.Handle)
        let holders = MetadataNullability.ContextHolders(module, metaMethod.Handle, methodDef.GetDeclaringType())
        let flags = MetadataNullability.ReadFlags(module, parameter.Handle, holders)
        let materializedMethodArgs = MaterializeMethodTypeArguments(metaMethod, methodTypeArguments)
        let typeMap = MetadataTypeMap.ForMethod(metaMethod, declaringArgs, materializedMethodArgs)
        result = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            parameter.Type,
            flags,
            typeMap,
            parameter.IsNullDefault,
            ctx
        )
        return true
    }

    private func MaterializeMethodTypeArguments(
        method MetadataMethodSymbol,
        supplied ImmutableArray[TypeSymbol?]
    ) ImmutableArray[TypeSymbol] {
        let methodParams = method.GenericParameters.Parameters
        if supplied.IsDefaultOrEmpty || methodParams.IsEmpty {
            return ImmutableArray[TypeSymbol].Empty
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](methodParams.Length)
        for var i = 0; i < methodParams.Length; i++ {
            let arg TypeSymbol = if i < supplied.Length && supplied[i] is {} resolved {
                resolved
            } else {
                methodParams[i]
            }
            builder.Add(arg)
        }
        return builder.MoveToImmutable()
    }

    /// Reconstructs the handle-backed declaring type symbol for [`member`](paramref) reached through [`targetType`](paramref).
    internal func TryGetMetadataMemberDeclaringTypeSymbol(
        targetType TypeSymbol,
        member MemberInfo,
        @NotNullWhen(true) out result TypeSymbol?
    ) bool {
        result = nil
        if !TryGetMetadataDeclaringContext(
            targetType,
            member.DeclaringType,
            out var openDef,
            out var declaringArgs,
            out var imageSet,
            out var ctx
        ) {
            return false
        }
        if openDef.GenericParameters.IsEmpty || declaringArgs.IsDefaultOrEmpty {
            result = openDef
            return true
        }
        return MetadataTypeSubstitution.TryConstruct(imageSet, openDef, declaringArgs, out result, ctx)
    }

    private func FindMetadataProperty(owner MetadataTypeSymbol, reflected PropertyInfo) MetadataPropertySymbol? {
        let token = reflected.MetadataToken
        for candidate in owner.MemberIndex.GetProperties(reflected.Name) {
            if MetadataTokens.GetToken(candidate.Handle) == token {
                return candidate
            }
        }
        let paramCount = reflected.GetIndexParameters().Length
        for candidate in owner.MemberIndex.GetProperties(reflected.Name) {
            if candidate.Signature.Parameters.Length == paramCount {
                return candidate
            }
        }
        return nil
    }

    private func FindMetadataField(owner MetadataTypeSymbol, reflected FieldInfo) MetadataFieldSymbol? {
        let token = reflected.MetadataToken
        for candidate in owner.MemberIndex.GetFields(reflected.Name) {
            if MetadataTokens.GetToken(candidate.Handle) == token {
                return candidate
            }
        }
        let byName = owner.MemberIndex.GetFields(reflected.Name)
        return if !byName.IsEmpty {
            byName[0]
        } else {
            nil
        }
    }

    private func FindMetadataEvent(owner MetadataTypeSymbol, reflected EventInfo) MetadataEventSymbol? {
        let token = reflected.MetadataToken
        for candidate in owner.MemberIndex.GetEvents(reflected.Name) {
            if MetadataTokens.GetToken(candidate.Handle) == token {
                return candidate
            }
        }
        let byName = owner.MemberIndex.GetEvents(reflected.Name)
        return if !byName.IsEmpty {
            byName[0]
        } else {
            nil
        }
    }

    private func FindMetadataMethod(owner MetadataTypeSymbol, reflected MethodBase) MetadataMethodSymbol? {
        let token = reflected.MetadataToken
        let isCtor = reflected is ConstructorInfo
        let candidates = if isCtor {
            owner.Constructors
        } else {
            owner.MemberIndex.GetMethods(reflected.Name)
        }
        for candidate in candidates {
            if MetadataTokens.GetToken(candidate.Handle) == token {
                return candidate
            }
        }
        let paramCount = reflected.GetParameters().Length
        let genericArity = if reflected is MethodInfo mi && mi.IsGenericMethod {
            mi.GetGenericArguments().Length
        } else {
            0
        }
        var uniqueMatch MetadataMethodSymbol? = nil
        for candidate in candidates {
            if candidate.Signature.Parameters.Length == paramCount &&
                candidate.GenericParameters.Parameters.Length == genericArity {
                if uniqueMatch != nil {
                    return nil
                }
                uniqueMatch = candidate
            }
        }
        return uniqueMatch
    }

    // -------------------------------------------------------------------------
    // Handle-backed hierarchy enumeration, async-enumerable, and substitution
    // -------------------------------------------------------------------------

    /// Enumerates substituted generic argument vectors matching [`targetOpenDefinition`](paramref)
    /// across a handle-backed type's hierarchy, with per-path cycle safety.
    internal func TryEnumerateMetadataHierarchyArguments(
        source TypeSymbol,
        targetOpenDefinition Type,
        out results List[ImmutableArray[TypeSymbol]]
    ) bool {
        results = List[ImmutableArray[TypeSymbol]]()
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(source)
        if bare == nil {
            return false
        }
        var seeds = List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]()
        CollectMetadataHierarchySeeds(bare, seeds)
        if seeds.Count == 0 {
            return false
        }
        for seed in seeds {
            let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            CollectMatchingHierarchyArgumentsCore(
                seed.Set,
                seed.Context,
                seed.Definition,
                seed.Args,
                targetOpenDefinition,
                activePath,
                depth: 0,
                results
            )
        }
        return true
    }

    private func CollectMetadataHierarchySeeds(
        source TypeSymbol,
        seeds List[
            (
                Definition MetadataTypeSymbol,
                Args ImmutableArray[TypeSymbol],
                Set ReferenceImageSet,
                Context CompilationImportContext
            )
        ]
    ) {
        if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            source,
            out var def,
            out var args,
            out var set
        ) {
            seeds.Add((def, args, set, MetadataTypeSymbolQueries.GetOrCreateImportContext(set, source)))
            return
        }
        if source is StructSymbol userStruct {
            for level in userStruct.GetHierarchy() {
                for implemented in level.ImplementedClrInterfaces {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        implemented,
                        out var iDef,
                        out var iArgs,
                        out var iSet
                    ) {
                        seeds.Add(
                            (iDef, iArgs, iSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(iSet, implemented))
                        )
                    }
                }
                for userIface in level.Interfaces {
                    for baseUserIface in userIface.SelfAndAllBaseInterfaces() {
                        for baseClr in baseUserIface.BaseClrInterfaces {
                            if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                                baseClr,
                                out var bDef,
                                out var bArgs,
                                out var bSet
                            ) {
                                seeds.Add(
                                    (
                                        bDef,
                                        bArgs,
                                        bSet,
                                        MetadataTypeSymbolQueries.GetOrCreateImportContext(bSet, baseClr)
                                    )
                                )
                            }
                        }
                    }
                }
                if level.ImportedBaseType is {} importedBase &&
                    DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    importedBase,
                    out var baseDef,
                    out var baseArgs,
                    out var baseSet
                ) {
                    seeds.Add(
                        (
                            baseDef,
                            baseArgs,
                            baseSet,
                            MetadataTypeSymbolQueries.GetOrCreateImportContext(baseSet, importedBase)
                        )
                    )
                }
            }
        } else if source is InterfaceSymbol userInterface {
            for baseUserIface in userInterface.SelfAndAllBaseInterfaces() {
                for baseClr in baseUserIface.BaseClrInterfaces {
                    if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        baseClr,
                        out var bDef,
                        out var bArgs,
                        out var bSet
                    ) {
                        seeds.Add(
                            (bDef, bArgs, bSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(bSet, baseClr))
                        )
                    }
                }
            }
        } else if source is TypeParameterSymbol tpSource {
            for chainParam in Binder.EnumerateForwardedParameterChain(tpSource) {
                if chainParam.ClrInterfaceConstraint is {} clrIface &&
                    DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    clrIface,
                    out var iDef,
                    out var iArgs,
                    out var iSet
                ) {
                    seeds.Add((iDef, iArgs, iSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(iSet, clrIface)))
                }
                if chainParam.EffectiveClassConstraint is {} clsBound {
                    let unwrappedCls = clsBound.StripTopLevelReferenceNullability()
                    if !(unwrappedCls is TypeParameterSymbol) &&
                        DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                        unwrappedCls,
                        out var cDef,
                        out var cArgs,
                        out var cSet
                    ) {
                        seeds.Add(
                            (cDef, cArgs, cSet, MetadataTypeSymbolQueries.GetOrCreateImportContext(cSet, unwrappedCls))
                        )
                    }
                }
            }
        }
    }

    private func CollectMatchingHierarchyArgumentsCore(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        targetOpenDefinition Type,
        activePath HashSet[MetadataTypeSymbol],
        depth int32,
        results List[ImmutableArray[TypeSymbol]]
    ) {
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return
        }
        try {
            if !definition.GenericParameters.IsEmpty &&
                MetadataDefinitionMatchesReflectionType(definition, targetOpenDefinition) &&
                !typeArguments.IsDefaultOrEmpty {
                results.Add(typeArguments)
            }
            if definition.FullName == "System.Object" && definition.Module.IsCoreLibrary {
                return
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) {
                    CollectMatchingHierarchyArgumentsCore(
                        imageSet,
                        context,
                        relDef,
                        relArgs,
                        targetOpenDefinition,
                        activePath,
                        depth + 1,
                        results
                    )
                }
            }
        } finally {
            activePath.Remove(definition)
        }
    }

    /// Resolves `IAsyncEnumerable<T>` or pattern-based `GetAsyncEnumerator` element type for a handle-backed type.
    internal func TryGetMetadataAsyncEnumerableElementType(
        type TypeSymbol,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out var imageSet) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, type)
        if MetadataPatternShapes.TryResolveAsyncEnumerableShape(imageSet, type, out var shape, context) &&
            shape != nil {
            elementType = shape.ElementType
            return true
        }
        return false
    }

    /// Resolves `Current` element type of a handle-backed enumerator type.
    internal func TryGetMetadataEnumeratorElementType(
        enumeratorType TypeSymbol,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
            enumeratorType,
            out var def,
            out var args,
            out var imageSet
        ) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, enumeratorType)
        let activePath = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        return TryFindMetadataCurrentPropertyType(imageSet, context, def, args, activePath, depth: 0, out elementType)
    }

    private func TryFindMetadataCurrentPropertyType(
        imageSet ReferenceImageSet,
        context CompilationImportContext,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        activePath HashSet[MetadataTypeSymbol],
        depth int32,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if depth >= MaxHierarchyDepth || !activePath.Add(definition) {
            return false
        }
        try {
            for propSym in definition.MemberIndex.GetProperties("Current") {
                if propSym.Signature.Parameters.IsEmpty && !propSym.Getter.IsNil {
                    let getter = definition.Module.GetMethodSymbol(propSym.Getter)
                    if (getter.Flags & MethodAttributes.Static) == 0 &&
                        (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                        elementType = MetadataNullability.ApplyPropertyType(propSym, typeArguments, context)
                        return true
                    }
                }
            }
            for fieldSym in definition.MemberIndex.GetFields("Current") {
                if (fieldSym.Flags & FieldAttributes.Static) == 0 &&
                    (fieldSym.Flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                    elementType = MetadataNullability.ApplyFieldType(fieldSym, typeArguments, context)
                    return true
                }
            }
            let relationships = ReadSubstitutedRelationships(imageSet, context, definition, typeArguments)
            for rel in relationships {
                let relBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rel)
                if DeclarationBinderHandleQueries.TryGetMetadataDefinitionAndArgs(
                    relBare,
                    out var relDef,
                    out var relArgs,
                    out _
                ) &&
                    TryFindMetadataCurrentPropertyType(
                    imageSet,
                    context,
                    relDef,
                    relArgs,
                    activePath,
                    depth + 1,
                    out elementType
                ) {
                    return true
                }
            }
            return false
        } finally {
            activePath.Remove(definition)
        }
    }

    /// Checks whether a handle-backed type satisfies a handle-backed class or interface constraint.
    internal func TryCheckMetadataConstraintAssignability(
        candidate TypeSymbol,
        constraint TypeSymbol,
        out result bool
    ) bool {
        result = false
        if !ConversionMetadataHelpers.TryGetSharedImageSetAndContext(
            candidate,
            constraint,
            out var imageSet,
            out var context
        ) {
            return false
        }
        result = MetadataAssignability.IsAssignableTo(imageSet, candidate, constraint, context)
        return true
    }

    /// Tells whether a handle-backed type satisfies a `new()` parameterless constructor constraint.
    internal func TryCheckMetadataDefaultConstructorConstraint(type TypeSymbol, out result bool) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = HasPublicParameterlessConstructor(md)
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = HasPublicParameterlessConstructor(con.Definition)
            return true
        }
        result = false
        return false
    }

    private func HasPublicParameterlessConstructor(definition MetadataTypeSymbol) bool {
        if definition.IsInterface || definition.Kinds.IsAbstract {
            return false
        }
        for ctor in definition.Constructors {
            if (ctor.Flags & MethodAttributes.Static) == 0 &&
                (ctor.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                ctor.Signature.Parameters.IsEmpty {
                if CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(
                    ctor.Owner.Module,
                    ctor.Handle,
                    out _
                ) {
                    return false
                }
                return true
            }
        }
        return definition.Kinds.IsValueType
    }

    /// Tells whether a handle-backed type satisfies `where T : class` (reference type).
    internal func TryIsMetadataReferenceType(type TypeSymbol, out result bool) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = !md.Kinds.IsValueType
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = !con.Definition.Kinds.IsValueType
            return true
        }
        if bare is MetadataArrayTypeSymbol {
            result = true
            return true
        }
        result = false
        return false
    }

    /// Tells whether a handle-backed type satisfies `where T : struct` (non-nullable value type).
    internal func TryIsMetadataNonNullableValueType(type TypeSymbol, out result bool) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            result = md.Kinds.IsValueType &&
                !(ConversionMetadataHelpers.IsCoreLibrarySymbol(md) && md.FullName == "System.Nullable`1")
            return true
        }
        if bare is ConstructedMetadataTypeSymbol con {
            result = con.Definition.Kinds.IsValueType &&
                !(
                ConversionMetadataHelpers.IsCoreLibrarySymbol(con.Definition) &&
                    con.Definition.FullName == "System.Nullable`1"
            )
            return true
        }
        result = false
        return false
    }

    private func GetLegacyOrNull(type TypeSymbol?) Type? -> if MetadataTypeSymbolQueries.TryGetLegacyClrType(
        type,
        out var clr
    ) {
        clr
    } else {
        nil
    }
}
