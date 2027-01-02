// <copyright file="DiagnosticDescriptors.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis

/// Diagnostic descriptors for G# internal source analyzers.
shared class DiagnosticDescriptors {
    /// Reports Emit-layer symbol-keyed metadata-reference caches whose key
    /// omits the generic-remap scope.
    let EmitCacheKeyMissingRemapScope DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0004",
        "Include RemapScope in Emit-layer symbol-keyed metadata caches",
        "Emit cache '{0}' maps symbols to scope-sensitive metadata rows but its key does not include RemapScope",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "The same symbol encodes to different VAR/MVAR ordinals under different active generic remaps, so a TypeSpec/MemberRef/MethodSpec cache keyed on symbols without the RemapScope reuses rows across scopes and emits an invalid assembly (issues #2930, #3057, #3065; invariant #3163)."
    )

    /// Reports a `BoundTreeRewriter` override that reconstructs its node
    /// while reading fewer of the node's members than the base rewriter does.
    let RewriterCloneDropsMember DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0005",
        "Preserve every member the base rewriter preserves when cloning a bound node",
        "'{0}' rebuilds {1} but never reads node.{2}, which BoundTreeRewriter.{3} preserves",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Bound nodes are discriminated unions over their constructors, so a member one constructor omits is silently lost when a rewriter rebuilds the node through the wrong one. The base BoundTreeRewriter branches on the discriminator; an override that does not drops it and mis-codegens (issues #1644, #3333)."
    )

    /// Reports a loop that walks `StructSymbol.BaseClass` by hand
    /// instead of through the guarded `GetHierarchy()` helper.
    let UnguardedBaseClassWalk DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0006",
        "Walk StructSymbol.BaseClass through GetHierarchy() instead of by hand",
        "'{0}' is reassigned from '{0}.BaseClass' inside a loop; call GetHierarchy() instead so a base-class cycle cannot hang or exhaust memory",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "A genuine base-class cycle (`class B : C` / `class C : B`) is normally caught by the post-bind cycle detector (issue #973), but any loop that re-walks the symbol-level BaseClass chain by hand runs before that detector on every struct's declaration body, and will spin or OOM if it lacks its own cycle guard. This recurred at least six times (issues #4162 and #4164's five call sites) as independent, unguarded copies of the same loop shape. StructSymbol.GetHierarchy() is the single already-guarded walk; every caller should go through it instead of re-deriving its own guard."
    )

    /// ADR-0193 §3: reports a call to a CLR-type-to-symbol conversion door
    /// outside a `[NullabilityFunnel]` member, a nullability-free
    /// conversion of a signature position, or a direct wrapper-factory call
    /// inside a funnel walker.
    let NullabilityFunnelBypass DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0007",
        "Route CLR type conversions through the nullability funnel",
        "{0}",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Every Core path from a CLR Type (or its nullability metadata) to a TypeSymbol is a conversion door. Outside the members declared [NullabilityFunnel], a signature position must be read through the funnel readers (ClrNullability.Get*TypeSymbol, MemberLookup.GetClr*TypeSymbol), which merge declaration nullability; a type with no declaration nullability to lose goes through TypeSymbol.FromClrTypeWithoutNullability with a stated NullabilityFreeReason. Two independent paths computing one position's nullability is the most recurring defect class of the ADR-0186 work (ADR-0193, issue #4363)."
    )

    /// ADR-0193 §3: reports direct inspection of `NullableTypeSymbol`,
    /// `PlatformTypeSymbol`, or `NullabilityAnnotatedTypeSymbol` outside
    /// `[NullabilityRepresentation]` members and those three wrapper classes.
    let NullabilityRepresentationBypass DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0008",
        "Query nullability through TypeSymbol instead of testing wrapper types directly",
        "{0}",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Nullability wrapper types (NullableTypeSymbol, PlatformTypeSymbol, NullabilityAnnotatedTypeSymbol) are the representation, not the consumer interface. Outside members annotated with [NullabilityRepresentation] (and the three wrapper classes themselves), use the TypeSymbol nullability query API (ReferenceNullability, AdmitsNil, IsStatedNullable, TryGetValueNullableUnderlying, StripReferenceNullability, GetElementPositions, JoinReferenceNullability, CoalesceReferenceNullability) so every consumer shares one source of truth (ADR-0193, issues #4363, #5133)."
    )

    /// ADR-0193 Phase 5: reports direct reads, comparisons, or references to
    /// Roslyn's `NullableAnnotation` or `ClrNullabilityState` in
    /// `Cs2Gs.Translator` outside `[NullabilityImportAdapterMember]` members of
    /// `NullabilityImportAdapter`.
    let TranslatorNullabilityImportBypass DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0009",
        "Route translator nullability reads and decisions through NullabilityImportAdapter",
        "{0}",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Cs2Gs.Translator must route every Roslyn NullableAnnotation read, comparison, or mutation and every ClrNullabilityState reference through NullabilityImportAdapter (which delegates import decisions to NullabilityImportRule) so cs2gs and gsc cannot disagree about imported nullability (ADR-0193 Phase 5, issue #4363)."
    )

    /// ADR-0233 Phase 3: reports direct unprojected Roslyn type reads or raw
    /// projection-table accesses in `Cs2Gs.Translator` outside
    /// `[EffectiveTypeFunnel]` members.
    let TranslatorEffectiveTypeFunnelBypass DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0010",
        "Route translator type reads through EffectiveTypeResolver or audited raw-type escape hatches",
        "{0}",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Cs2Gs.Translator projects C# types onto distinct G# storage and expression types across seven projection families. Outside [EffectiveTypeFunnel] members, read effective G# types through EffectiveTypeResolver (GetExpressionType, GetConvertedType, GetDeclarationType, GetArgumentType, GetProjectedCallable) or explicitly request pre-translation C# semantics via TranslationContext.GetRawCSharp*Type with a RawRoslynTypeReason (ADR-0233, issue #4570)."
    )

    /// Issue #6769: reports raw program output compared with an expected
    /// string that holds `\n`.
    let ProgramOutputNotNormalized DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0011",
        "Normalize program output before comparing it with a newline literal",
        "Program output holds Environment.NewLine; normalize it with ProgramOutput.Text(...), from test/Shared/ProgramOutput.gs, before comparing it with a string that holds '\\n'",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Console.WriteLine writes Environment.NewLine, which is \\r\\n on Windows, so a test that compares a program's raw console output with an expected string holding \\n passes on Linux and macOS and fails on Windows (issues #1011, #6659, #6755, #6758). Normalize the output with ProgramOutput.Text(...) first; a project without that helper links test/Shared/ProgramOutput.gs."
    )

    /// Reports `Environment.NewLine` in the text that a test compares.
    let PlatformNewlineInTestText DiagnosticDescriptor = DiagnosticDescriptor(
        "GSA0012",
        "Write newlines in the text of tests as '\\n'",
        "This text holds Environment.NewLine; write the newline as '\\n', and pass the program output that it is compared with through ProgramOutput.Text(...)",
        "GSharp.InternalAnalyzers",
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true,
        description: "Tests compare text in '\\n' on every platform. An expectation with Environment.NewLine passes on Linux and macOS next to output in '\\n', and fails on Windows."
    )
}
