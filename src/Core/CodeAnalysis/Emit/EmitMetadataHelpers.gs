// <copyright file="EmitMetadataHelpers.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis

/// Shared handle-backed metadata queries for `src/Core/CodeAnalysis/Emit/` consumers (ADR-0209 PR 6j).
internal shared class EmitMetadataHelpers {
    private const LazyVisitedThreshold int32 = 16

    /// Tells whether [`type`](paramref) is a same-compilation user-declared aggregate.
    internal func IsSameCompilationUserAggregate(type TypeSymbol?) bool {
        if type is StructSymbol structSym {
            return !MetadataTypeSymbolQueries.IsImportedAggregate(structSym)
        }
        if type is InterfaceSymbol or EnumSymbol or DelegateTypeSymbol {
            return !MetadataTypeSymbolQueries.HasLegacyClrType(type)
        }
        return false
    }

    /// Tells whether [`type`](paramref) denotes the authenticated Microsoft BCL type with [`expectedFullName`](paramref).
    internal func IsAuthenticatedBclType(type TypeSymbol?, expectedFullName string) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            return MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(md, expectedFullName)
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(cmd.Definition, expectedFullName)
        }
        if bare is ImportedTypeSymbol imp {
            return MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclAssembly(imp.Type.Assembly) && string.Equals(
                imp.Type.FullName,
                expectedFullName,
                StringComparison.Ordinal
            )
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) {
            return MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclAssembly(legacyClr.Assembly) && string.Equals(
                legacyClr.FullName,
                expectedFullName,
                StringComparison.Ordinal
            )
        }
        return false
    }

    /// Tells whether [`type`](paramref) denotes the authenticated `System.Type` class.
    internal func IsAuthenticatedBclSystemType(type TypeSymbol?) bool -> IsAuthenticatedBclType(type, "System.Type")

    /// Tells whether [`type`](paramref) denotes an enum across source, handle-backed, and legacy representations.
    internal func IsEnumType(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is EnumSymbol {
            return true
        }
        if bare is MetadataTypeSymbol md {
            return md.Kinds.IsEnum
        }
        if bare is ConstructedMetadataTypeSymbol cmd {
            return cmd.Definition.Kinds.IsEnum
        }
        if bare is ImportedTypeSymbol imp {
            return imp.Type.IsEnumSafe()
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) && legacyClr.IsEnumSafe()
    }

    /// Tells whether [`type`](paramref) denotes a `ref struct` (by-ref-like) type.
    internal func IsByRefLike(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is StructSymbol structSym {
            return structSym.IsRefStruct
        }
        if MetadataSymbolEmitter.IsHandleBackedByRefLike(bare) {
            return true
        }
        if bare is ImportedTypeSymbol imp {
            return ClrTypeUtilities.IsByRefLike(imp.Type)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) && ClrTypeUtilities.IsByRefLike(
            legacyClr
        )
    }

    /// Tells whether [`type`](paramref) is a handle-backed or legacy imported value type.
    internal func IsImportedOrBuiltInValueType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if MetadataSymbolEmitter.IsHandleBackedValueType(type) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) && legacyClr.IsValueTypeSafe()
    }

    /// Extracts the element type when handle-backed [`actual`](paramref) is an array or implements
    /// authenticated `System.Collections.Generic.IEnumerable`1`.
    internal func TryGetHandleBackedSequenceElementType(
        actual TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(actual)
        if bare is MetadataArrayTypeSymbol mdArray {
            elementType = mdArray.ElementType
            return true
        }
        return TryGetSingleArgGenericInterfaceElementType(
            bare,
            "System.Collections.Generic.IEnumerable`1",
            out elementType
        )
    }

    /// Extracts the element type when handle-backed [`actual`](paramref) implements
    /// authenticated `System.Collections.Generic.IAsyncEnumerable`1`.
    internal func TryGetHandleBackedAsyncSequenceElementType(
        actual TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool -> TryGetSingleArgGenericInterfaceElementType(
        MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(actual),
        "System.Collections.Generic.IAsyncEnumerable`1",
        out elementType
    )

    private func TryGetSingleArgGenericInterfaceElementType(
        bare TypeSymbol?,
        expectedInterfaceFullName string,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if bare == nil || !MetadataSymbolEmitter.IsHandleBackedImportedType(bare) {
            return false
        }
        if bare is ConstructedMetadataTypeSymbol direct &&
            direct.TypeArguments.Length == 1 &&
            MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(direct.Definition, expectedInterfaceFullName) {
            elementType = direct.TypeArguments[0]
            return true
        }
        if MetadataSymbolEmitter.TryGetOwnerImageSet(bare) is not{} ownerSet {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(ownerSet, bare)
        for iface in MetadataAssignability.GetAllInterfaces(ownerSet, bare, context) {
            if iface is ConstructedMetadataTypeSymbol candidate &&
                candidate.TypeArguments.Length == 1 &&
                MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                candidate.Definition,
                expectedInterfaceFullName
            ) {
                elementType = candidate.TypeArguments[0]
                return true
            }
        }
        return false
    }

    /// Extracts the element types when handle-backed [`actual`](paramref) is an authenticated
    /// `System.ValueTuple`1`..`8` instantiation.
    internal func TryGetHandleBackedValueTupleElements(
        actual TypeSymbol?,
        out elements ImmutableArray[TypeSymbol]
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(actual)
        if bare is ConstructedMetadataTypeSymbol cmd &&
            cmd.TypeArguments.Length >= 1 &&
            cmd.TypeArguments.Length <= 8 &&
            MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclModule(cmd.Definition.Module) {
            let expectedName = "System.ValueTuple`" + cmd.TypeArguments.Length.ToString()
            if string.Equals(cmd.Definition.FullName, expectedName, StringComparison.Ordinal) {
                elements = cmd.TypeArguments
                return true
            }
        }
        elements = default(ImmutableArray[TypeSymbol])
        return false
    }

    /// Tells whether [`definition`](paramref) is one of the authenticated 1-D vector generic interfaces.
    internal func IsAuthenticatedArrayVectorGenericInterface(definition MetadataTypeSymbol) bool {
        if !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclModule(definition.Module) {
            return false
        }
        return switch definition.FullName {
            case "System.Collections.Generic.IEnumerable`1" or
                "System.Collections.Generic.ICollection`1" or
                "System.Collections.Generic.IList`1" or
                "System.Collections.Generic.IReadOnlyCollection`1" or
                "System.Collections.Generic.IReadOnlyList`1": true
            default: false
        }
    }

    /// Tells whether [`arg`](paramref) contains a same-compilation user type, type parameter,
    /// function pointer, or symbolic tuple. Uses lazy reference-identity memoization and bounded
    /// depth so shared generic DAGs run in linear time and shallow checks allocate nothing.
    internal func IsSymbolicUserDefinedArg(arg TypeSymbol?) bool {
        var branchVisits = 0
        var visited HashSet[TypeSymbol]? = nil
        return IsSymbolicUserDefinedArgCore(arg, depth: 0, &branchVisits, &visited)
    }

    private func IsSymbolicUserDefinedArgCore(
        arg TypeSymbol?,
        depth int32,
        ref branchVisits int32,
        ref visited HashSet[TypeSymbol]?
    ) bool {
        if arg == nil {
            return false
        }
        if depth >= MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            return true
        }
        if visited != nil && !visited.Add(arg) {
            return false
        }
        if arg is StructSymbol or InterfaceSymbol or EnumSymbol or DelegateTypeSymbol {
            return IsSameCompilationUserAggregate(arg)
        }
        if arg is TypeParameterSymbol {
            return true
        }
        if arg is FunctionPointerTypeSymbol {
            return true
        }
        if arg is TupleTypeSymbol tuple && !MetadataTypeSymbolQueries.HasLegacyClrType(tuple) {
            return true
        }
        branchVisits++
        if visited == nil && branchVisits >= LazyVisitedThreshold {
            let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            let _ = set.Add(arg)
            visited = set
        }
        var hasWrapped = false
        for wrapped in TypeSymbol.GetWrappedTypes(arg) {
            hasWrapped = true
            if IsSymbolicUserDefinedArgCore(wrapped, depth + 1, &branchVisits, &visited) {
                return true
            }
        }
        if !hasWrapped {
            let mdParts = MetadataTypeKeys.Parts(arg)
            for part in mdParts {
                if IsSymbolicUserDefinedArgCore(part, depth + 1, &branchVisits, &visited) {
                    return true
                }
            }
        }
        return false
    }
}
