// <copyright file="NullabilityRepresentationAttribute.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System

/// ADR-0193 §3 (GSA0008): marks a member whose job is the nullability
/// representation itself, and so may inspect (cref:NullableTypeSymbol),
/// (cref:PlatformTypeSymbol), or (cref:NullabilityAnnotatedTypeSymbol)
/// directly.
///
/// The exemption is <b>per member, never per type</b>: other members of the
/// same type are checked like any other code. Each attribute carries a
/// one-line reason. The analyzer's tests pin the full list of attributed
/// members, so a new one fails a test until that list is updated.
@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited = false)
internal class NullabilityRepresentationAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }

    /// Gets the one-line reason why this member inspects the wrapper representation directly.
    prop Reason string {
        get;
    }
}
