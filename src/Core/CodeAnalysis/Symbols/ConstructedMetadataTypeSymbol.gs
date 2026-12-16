// <copyright file="ConstructedMetadataTypeSymbol.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System.Collections.Immutable
import System.Threading

/// A generic type definition closed over type arguments (ADR-0209 section 5, "Constructions").
/// @remarks A (cref:ReferenceImageSet) interns one object for each definition and each list of argument objects.
/// The arguments are symbols, so a source type or a type parameter can be an argument.
internal class ConstructedMetadataTypeSymbol : TypeSymbol {
    private let decodedBase Lazy[TypeSymbol?]

    internal init(
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        ownerImageSet ReferenceImageSet? = nil,
        isCompilationOwned bool = false,
        ownerCompilationContext CompilationImportContext? = nil,
        isPermanentForSet bool = false
    ) : base(definition.Name) {
        Definition = definition
        TypeArguments = typeArguments
        OwnerImageSet = ownerImageSet
        IsCompilationOwned = isCompilationOwned
        OwnerCompilationContext = ownerCompilationContext
        IsPermanentForSet = isPermanentForSet
        decodedBase = Lazy[TypeSymbol?](DecodeBase, LazyThreadSafetyMode.ExecutionAndPublication)
    }

    /// Gets the generic definition.
    internal prop Definition MetadataTypeSymbol

    /// Gets the type arguments, in order.
    internal prop TypeArguments ImmutableArray[TypeSymbol]

    /// Gets the (cref:ReferenceImageSet) that validated and interns this construction, or `null` when compilation-owned.
    internal prop OwnerImageSet ReferenceImageSet?

    /// Gets whether this construction was interned in a (cref:CompilationImportContext) (never consumer-independent).
    internal prop IsCompilationOwned bool

    /// Gets the originating (cref:CompilationImportContext) for compilation-owned constructions, when available.
    internal prop OwnerCompilationContext CompilationImportContext?

    /// Gets whether all components of this set-owned construction are permanent (no cleared process-wide wrappers).
    internal prop IsPermanentForSet bool

    /// Reads the value-type kind from the generic definition.
    override prop IsValueType bool -> Definition.Kinds.IsValueType

    /// Reads the containing namespace from the generic definition.
    override prop ContainingNamespace string? -> Definition.ContainingNamespace

    /// Returns the constructed type arguments of this generic instantiation.
    override prop ConstructedTypeArguments ImmutableArray[TypeSymbol] -> TypeArguments

    /// Returns the open generic definition this instantiation was constructed from.
    override prop ConstructedFrom TypeSymbol -> Definition

    /// Returns the substituted immediate base type of this construction.
    override prop BaseType TypeSymbol? -> decodedBase.Value

    internal override func DefaultContainingType() TypeSymbol? -> Definition.EnclosingType

    private func DecodeBase() TypeSymbol? {
        let set = OwnerImageSet ?? Definition.Module.Set
        let context = if OwnerCompilationContext != nil {
            OwnerCompilationContext
        } else if IsCompilationOwned {
            CompilationImportContext(set)
        } else {
            default(CompilationImportContext?)
        }
        return MetadataTypeSubstitution.GetSubstitutedBaseType(set, this, context)
    }
}
