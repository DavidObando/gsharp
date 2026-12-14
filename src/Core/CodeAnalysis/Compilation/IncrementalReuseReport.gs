// <copyright file="IncrementalReuseReport.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Compilation

import System

/// Identifies the incremental binding strategy that a successor compilation used (#6269, #6270).
enum IncrementalReuseKind {
    /// The compilation is not an incremental successor.
    None,

    /// The successor reused the base global scope and unchanged member bodies.
    /// Only bodies in the edited trees bind again.
    BodyOnlyReuse,

    /// The successor reused the base global scope and unrelated member bodies.
    /// Only changed member declarations, their edited trees, and dependent bodies bind again.
    MemberLevelReuse,

    /// Incremental reuse did not apply and the successor binds from scratch.
    FullRebind
}

/// Explains why a successor compilation fell back to a full rebind (#6269, #6270).
enum IncrementalReuseMissReason {
    /// Incremental reuse applied, or the compilation is not a successor.
    None,

    /// The base compilation could not bind its declarations.
    BaseNotBound,

    /// A prior replacement retired the base compilation.
    BaseRetired,

    /// Interactive submission compilations always bind from scratch.
    SubmissionCompilation,

    /// The base compilation declares or imports native protocols.
    NativeProtocolsPresent,

    /// An edited syntax tree contains conditional-inclusion annotations.
    ConditionalInclusionPresent,

    /// An edited syntax tree contains a construct that incremental reuse does not support.
    UnsupportedConstruct,

    /// A package clause, import directive, or file-level annotation changed.
    PackageOrImportChanged,

    /// A top-level type, type header, base clause, generic parameter list, or non-method member changed.
    TypeHierarchyOrTopLevelTypeChanged,

    /// An edited syntax tree contains a parse error or declaration-level error.
    DeclarationErrorInEditedTree,

    /// A member change affects hierarchy, ABI, interface, extension, operator, or initializer contracts.
    MemberChangeRequiresFullRebind,

    /// An edit can change suspension inference or cross-body synthesis.
    SuspensionOrCrossBodyEffectChanged,

    /// Incremental symbol mapping did not match the base compilation structure.
    OverlayMappingFailed
}

/// Reports whether a successor compilation reused bindings from its base compilation (#6269, #6270).
class IncrementalReuseReport {
    internal init(
        kind IncrementalReuseKind,
        missReason IncrementalReuseMissReason,
        missDetail string?,
        changedTreeCount int32,
        changedMemberCount int32,
        dependentBodyCount int32,
        reusedBodyCount int32 = 0,
        reboundBodyCount int32 = 0
    ) {
        Kind = kind
        MissReason = missReason
        MissDetail = missDetail
        ChangedTreeCount = changedTreeCount
        ChangedMemberCount = changedMemberCount
        DependentBodyCount = dependentBodyCount
        ReusedBodyCount = reusedBodyCount
        ReboundBodyCount = reboundBodyCount
    }

    /// Gets the incremental reuse strategy that this successor selected.
    prop Kind IncrementalReuseKind {
        get;
    }

    /// Gets the reason why reuse fell back to (cref:IncrementalReuseKind.FullRebind), or (cref:IncrementalReuseMissReason.None).
    prop MissReason IncrementalReuseMissReason {
        get;
    }

    /// Gets a short explanation when (cref:Kind) is (cref:IncrementalReuseKind.FullRebind), or `null`.
    prop MissDetail string? {
        get;
    }

    /// Gets the number of syntax trees replaced from the base compilation.
    prop ChangedTreeCount int32 {
        get;
    }

    /// Gets the number of member declarations added, removed, or signature-changed.
    prop ChangedMemberCount int32 {
        get;
    }

    /// Gets the number of external dependent member bodies invalidated outside the edited trees.
    prop DependentBodyCount int32 {
        get;
    }

    /// Gets the number of member bodies reused from the base compilation or body cache.
    prop ReusedBodyCount int32 {
        get;
    }

    /// Gets the number of member bodies bound from source in this successor.
    prop ReboundBodyCount int32 {
        get;
    }

    /// Gets whether this successor reused base bindings instead of performing a full rebind.
    prop Reused bool -> Kind == IncrementalReuseKind.BodyOnlyReuse || Kind == IncrementalReuseKind.MemberLevelReuse

    internal func WithBodyCounts(reusedBodyCount int32, reboundBodyCount int32) IncrementalReuseReport ->
    IncrementalReuseReport(
        Kind,
        MissReason,
        MissDetail,
        ChangedTreeCount,
        ChangedMemberCount,
        DependentBodyCount,
        reusedBodyCount,
        reboundBodyCount
    )
}
