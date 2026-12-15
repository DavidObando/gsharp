// <copyright file="MetadataArrayTypeSymbol.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

/// A rank-one array of an imported signature, length-free (ADR-0209 section 6, row "Array").
/// @remarks It is not (cref:ArrayTypeSymbol), the fixed-length source array, and not (cref:SliceTypeSymbol).
internal class MetadataArrayTypeSymbol : TypeSymbol {
    internal init(
        elementType TypeSymbol,
        isVector bool,
        ownerImageSet ReferenceImageSet? = nil,
        isCompilationOwned bool = false,
        isPermanentForSet bool = false
    ) : base(
        elementType.Name + if isVector {
            "[]"
        } else {
            "[*]"
        }
    ) {
        ElementType = elementType
        IsVector = isVector
        OwnerImageSet = ownerImageSet
        IsCompilationOwned = isCompilationOwned
        IsPermanentForSet = isPermanentForSet
    }

    /// Gets whether this is a vector (`SZARRAY`). A rank-one `ARRAY` is not: it keeps its bounds and is a distinct type.
    internal prop IsVector bool

    /// Gets the element type.
    internal prop ElementType TypeSymbol

    /// Gets the (cref:ReferenceImageSet) that validated and interns this array, or `null` when compilation-owned.
    internal prop OwnerImageSet ReferenceImageSet?

    /// Gets whether this array was interned in a (cref:CompilationImportContext) (never consumer-independent).
    internal prop IsCompilationOwned bool

    /// Gets whether this set-owned array's element is permanent (contains no cleared process-wide wrappers).
    internal prop IsPermanentForSet bool
}
