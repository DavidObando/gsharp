// <copyright file="NullabilityImportAdapterMemberAttribute.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import System

/// ADR-0193 Phase 5 (GSA0009): marks a member of (cref:NullabilityImportAdapter)
/// that reads Roslyn's `NullableAnnotation` or classifies into
/// `ClrNullabilityState` directly.
///
/// The exemption is per member, never per type. Every marked member must reside
/// on (cref:NullabilityImportAdapter) and carry a non-empty reason. The
/// translator tests pin the full list of marked members.
@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited = false)
internal class NullabilityImportAdapterMemberAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }

    /// Gets the one-line reason why this adapter member reads raw nullability metadata.
    prop Reason string {
        get;
    }
}
