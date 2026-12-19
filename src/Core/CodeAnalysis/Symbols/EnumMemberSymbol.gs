// <copyright file="EnumMemberSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Syntax

/// Represents a member declared by a user-defined enum.
class EnumMemberSymbol : Symbol {
    /// Initializes a new instance of the (cref:EnumMemberSymbol) class.
    /// @param name The enum member name.
    /// @param enumType The owning enum type.
    /// @param value The auto-numbered integer value.
    init(name string, enumType EnumSymbol, value int32) : base(name) {
        EnumType = enumType
        Value = value
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override prop Kind SymbolKind -> SymbolKind.EnumMember

    internal prop MarshalAsMetadata MarshalAsMetadata? {
        get;
        set;
    }

    /// Gets the owning enum type.
    prop EnumType EnumSymbol {
        get;
        private set;
    }

    /// Gets the auto-numbered integer value.
    prop Value int32 {
        get;
    }

    internal prop Declaration EnumMemberSyntax? {
        get;
        set;
    }

    internal func CloneForForkView(overlay SymbolMemberOverlay) EnumMemberSymbol {
        let clone = cast[EnumMemberSymbol](MemberwiseClone())
        overlay.RegisterMaterialized_Locked(this, clone)
        clone.EnumType = overlay.MaterializeSymbol_Locked(EnumType) as EnumSymbol ?? EnumType
        clone.RemapContainingTypeForForkView(overlay)
        return clone
    }
}
