// <copyright file="EffectiveTypeFunnelAttribute.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import System

/// ADR-0233 (GSA0010): marks a member inside the translator effective-type
/// funnel that reads raw Roslyn type information or internal projection tables
/// directly.
///
/// The exemption is per member, never per type. Every marked member carries a
/// non-empty reason explaining why it participates in the funnel boundary.
@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited = false)
internal class EffectiveTypeFunnelAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }

    /// Gets the one-line reason why this member participates in the effective-type funnel.
    prop Reason string {
        get;
    }
}
