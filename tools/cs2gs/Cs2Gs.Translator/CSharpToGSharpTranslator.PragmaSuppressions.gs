// <copyright file="CSharpToGSharpTranslator.PragmaSuppressions.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import Microsoft.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Runtime.CompilerServices

/// Carries supported C# pragma warning suppressions into G# diagnostic
/// suppressions at declaration, statement, and constant-pattern scope.
/// C# IDs are tracked separately because several can map to one G# ID.
/// Attribute-defined IDs are carried when the corresponding use is present.
partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        private sealed class CachedPragmaDirective {
            init(
                spanStart int32,
                isDisable bool,
                isRestoreAll bool,
                ids List[string],
                directive PragmaWarningDirectiveTriviaSyntax
            ) {
                SpanStart = spanStart
                IsDisable = isDisable
                IsRestoreAll = isRestoreAll
                Ids = ids
                Directive = directive
            }

            prop SpanStart int32 {
                get;
            }

            prop IsDisable bool {
                get;
            }

            prop IsRestoreAll bool {
                get;
            }

            prop Ids List[string] {
                get;
            }

            prop Directive PragmaWarningDirectiveTriviaSyntax {
                get;
            }
        }

        private let consumedGsaPragmas HashSet[(Microsoft.CodeAnalysis.SyntaxTree, int32, string)] = HashSet[
            (Microsoft.CodeAnalysis.SyntaxTree, int32, string)
        ]()
        private let droppedGsaPragmas HashSet[(Microsoft.CodeAnalysis.SyntaxTree, int32, string)] = HashSet[
            (Microsoft.CodeAnalysis.SyntaxTree, int32, string)
        ]()
        private let translatedAggregateParts Dictionary[Microsoft.CodeAnalysis.SyntaxTree, List[TextSpan]] = Dictionary[
            Microsoft.CodeAnalysis.SyntaxTree,
            List[TextSpan]
        ]()
        private let translatedAggregateTrees List[Microsoft.CodeAnalysis.SyntaxTree] = List[
            Microsoft.CodeAnalysis.SyntaxTree
        ]()
        private let skippedAggregateParts Dictionary[Microsoft.CodeAnalysis.SyntaxTree, List[TextSpan]] = Dictionary[
            Microsoft.CodeAnalysis.SyntaxTree,
            List[TextSpan]
        ]()

        internal func RecordTranslatedAggregatePart(node TypeDeclarationSyntax) {
            let tree = node.SyntaxTree
            if !this.translatedAggregateParts.TryGetValue(tree, out var spans) {
                spans = List[TextSpan]()
                this.translatedAggregateParts[tree] = spans
                this.translatedAggregateTrees.Add(tree)
            }
            spans.Add(node.Span)
        }

        internal func RecordSkippedAggregatePart(node TypeDeclarationSyntax) {
            let tree = node.SyntaxTree
            if !this.skippedAggregateParts.TryGetValue(tree, out var spans) {
                spans = List[TextSpan]()
                this.skippedAggregateParts[tree] = spans
            }
            spans.Add(node.Span)
        }

        /// Appends a `@SuppressDiagnostic` annotation to
        /// [`translated`](paramref) for each mapped identifier whose
        /// `#pragma warning disable` region covers the whole of
        /// [`source`](paramref).
        /// @param translated The translated G# member.
        /// @param source The C# member declaration it came from.
        internal func AttachPragmaSuppressions(
            translated GMember,
            source MemberDeclarationSyntax?,
            typeScope bool = false
        ) {
            if source == nil {
                return
            }
            let ids = CoveringGsaSuppressions(source, out var activeDirectives, out var interruptedDirectives)
            if typeScope {
                interruptedDirectives.Clear()
                for id in activeDirectives.Keys.ToList() {
                    let existingNestedSuppression = source.Parent is TypeDeclarationSyntax &&
                        (
                            id.StartsWith("GSA", StringComparison.Ordinal) ||
                                (CSharpPragmaDiagnosticIds.TryGetValue(id, out var target) && target == "GS0612")
                        )
                    if !existingNestedSuppression &&
                        (
                            id.StartsWith("GSA", StringComparison.Ordinal) ||
                                (CSharpPragmaDiagnosticIds.TryGetValue(id, out var mapped) && mapped == "GS0612") ||
                                (
                                    !this.HasSuppressedSourceDiagnostic(source.SyntaxTree, source.Span, id) &&
                                        !this.HasAttributeUseSiteId(source.SyntaxTree, source.Span, id)
                                )
                        ) {
                        activeDirectives.Remove(id)
                    }
                }
            }
            for interrupted in interruptedDirectives {
                if !activeDirectives.ContainsKey(interrupted.Id) &&
                    !IsInterruptionHandledInDescendantBlock(
                        source,
                        interrupted.DisableStart,
                        interrupted.InterruptionPosition
                    ) {
                    this.droppedGsaPragmas.Add((source.SyntaxTree, interrupted.DisableStart, interrupted.Id))
                }
            }
            this.FilterMappedSuppressions(source, ids, activeDirectives)
            let attributes List[AttributeUse]? = GetMemberAttributeList(translated)
            if attributes == nil {
                return
            }
            this.RecordConsumedGsaPragmas(source.SyntaxTree, activeDirectives, source.Span, EmptyStringList)
            if !typeScope {
                this.AddMemberFallbackSuppressions(source, ids)
            }
            if ids.Count == 0 {
                return
            }
            attributes.Add(
                AttributeUse(
                    "SuppressDiagnostic",
                    ids.Select((id string) -> AttributeArgument(LiteralExpression.String(id))).ToList()
                )
            )
            // Issue #6665: a use is covered only once the annotation that
            // contains it is on the emitted node.
            for id in ids {
                this.RecordCoveredPragmaSpan(source.SyntaxTree, id, source.Span)
            }
        }

        private let coveredPragmaUses Dictionary[
            (Microsoft.CodeAnalysis.SyntaxTree, string),
            List[TextSpan]
        ] = Dictionary[(Microsoft.CodeAnalysis.SyntaxTree, string), List[TextSpan]]()
        private let widenedPragmaMembers HashSet[(Microsoft.CodeAnalysis.SyntaxTree, int32)] = HashSet[
            (Microsoft.CodeAnalysis.SyntaxTree, int32)
        ]()
        private let memberFallbackSuppressions Dictionary[(Microsoft.CodeAnalysis.SyntaxTree, int32), List[string]] =
        Dictionary[(Microsoft.CodeAnalysis.SyntaxTree, int32), List[string]]()

        internal func RecordConsumedGsaPragmas(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            activeDirectives Dictionary[string, int32],
            span TextSpan,
            emittedIds IReadOnlyList[string]
        ) {
            for entry in activeDirectives {
                this.consumedGsaPragmas.Add((tree, entry.Value, entry.Key))
            }
            for id in emittedIds {
                this.RecordCoveredPragmaSpan(tree, id, span)
            }
        }

        private func RecordCoveredPragmaSpan(tree Microsoft.CodeAnalysis.SyntaxTree, id string, span TextSpan) {
            let key = (tree, id.ToUpperInvariant())
            if !this.coveredPragmaUses.TryGetValue(key, out var spans) {
                spans = List[TextSpan]()
                this.coveredPragmaUses[key] = spans
            }
            spans.Add(span)
        }

        /// Issue #6641: Roslyn reports a suppressed implicit base-constructor
        /// call at the class declaration, which has no G# annotation target of
        /// its own. The narrowest emitted member that contains the call is the
        /// parameterless constructor, so the suppression goes on it, made
        /// explicit when the class had none. Exactly one emitted part owns
        /// that constructor.
        /// @param node The class declaration.
        /// @param symbol The class symbol.
        /// @param members The translated instance members.
        /// @param typeScopeAttached Whether a pragma region over the whole
        /// declaration becomes an annotation on the type.
        /// @param mergedParts Whether [`node`](paramref) also emits the other
        /// partial parts.
        internal func AttachImplicitBaseConstructorSuppressions(
            node TypeDeclarationSyntax,
            symbol INamedTypeSymbol?,
            members List[GMember],
            typeScopeAttached bool,
            mergedParts bool
        ) {
            if node is not ClassDeclarationSyntax ||
                node.ParameterList != nil ||
                symbol == nil ||
                symbol.IsStatic ||
                !symbol.DeclaringSyntaxReferences.Any(
                    (reference SyntaxReference) -> HasDisablingPragma(reference.SyntaxTree)
                ) {
                return
            }
            // Exactly one emitted part carries the parameterless constructor:
            // the first part whose property initializers synthesize `init()`,
            // or else the first part. Every part decides the same way, so the
            // part that holds the pragma records the coverage that the owner
            // emits.
            var ownerNode TypeDeclarationSyntax = node
            if !mergedParts {
                if this.ImplicitBaseOwnerPart(symbol) is not TypeDeclarationSyntax ownerPart {
                    return
                }
                ownerNode = ownerPart
            }
            let isOwner = ownerNode.SyntaxTree == node.SyntaxTree && ownerNode.Span == node.Span
            let calls = List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Use PragmaUse)]()
            let trees = List[Microsoft.CodeAnalysis.SyntaxTree]()
            for reference in symbol.DeclaringSyntaxReferences {
                if trees.Contains(reference.SyntaxTree) {
                    continue
                }
                trees.Add(reference.SyntaxTree)
                for use in this.GetPragmaUses(reference.SyntaxTree) {
                    // The declaring type must match exactly: a nested class's
                    // implicit base call lies inside this declaration's span.
                    if use.ImplicitBase && SymbolEqualityComparer.Default.Equals(use.Owner, symbol) {
                        calls.Add((reference.SyntaxTree, use))
                    }
                }
            }
            let ids = List[string]()
            for (tree, use) in calls {
                if use.Disabled &&
                    IsSupportedSuppressionId(use.EmittedId) &&
                    !ids.Contains(use.EmittedId) &&
                    !(
                        typeScopeAttached &&
                            tree == ownerNode.SyntaxTree &&
                            ownerNode.Span.Contains(use.Start) &&
                            this.IsWholeSpanPragmaDisabled(tree, ownerNode.Span, use.SourceId) &&
                            // The type keeps the annotation only when its whole
                        // emitted scope is safe (RemoveUnmatchedSuppressions).
                        this.IsEmittedScopeSafe(
                            List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]{(tree, ownerNode.Span)},
                            use.EmittedId
                        )
                    ) {
                    ids.Add(use.EmittedId)
                }
            }
            // The emitted constructor also carries the moved property
            // initializers; a use there that C# reports keeps it unannotated.
            // They come from the syntax of every part, not from what this
            // unit has translated so far.
            let moved = List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]()
            for reference in symbol.DeclaringSyntaxReferences {
                if reference.GetSyntax() is TypeDeclarationSyntax part {
                    for property in part
                        .Members
                        .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax]() {
                        if this.IsConstructorMovedPropertyInitializer(property) {
                            moved.Add((reference.SyntaxTree, property.Initializer!!.Value.Span))
                        }
                    }
                }
            }
            if this.HasHiddenSelections(moved) {
                ids.Clear()
            }
            ids.RemoveAll(
                (id string) -> !this.IsEmittedScopeSafe(moved, id) ||
                    calls.Any(
                        (call(Tree Microsoft.CodeAnalysis.SyntaxTree, Use PragmaUse)) -> !call.Use.Disabled &&
                            GSharpDiagnosticIdsEqual(call.Use.EmittedId, id)
                    )
            )
            if ids.Count == 0 {
                return
            }
            if !isOwner {
                // The owner unit places exactly these IDs from the same
                // deterministic decision; the use lies in this unit's tree.
                this.RecordImplicitBaseCoverage(calls, ids)
                return
            }
            var constructor = members
                .OfType[ConstructorDeclaration]()
                .FirstOrDefault((c ConstructorDeclaration) -> c.Parameters.Count == 0)
            if constructor == nil {
                constructor = ConstructorDeclaration(
                    List[Parameter](),
                    BlockStatement(List[GStatement]()),
                    visibility: if symbol.IsAbstract { Visibility.Protected } else { Visibility.Default }
                )
                members.Insert(0, constructor)
            }
            ids.Sort(StringComparer.Ordinal)
            cast[List[AttributeUse]](constructor.Attributes).Add(
                AttributeUse(
                    "SuppressDiagnostic",
                    ids.Select((id string) -> AttributeArgument(LiteralExpression.String(id))).ToList()
                )
            )
            this.RecordImplicitBaseCoverage(calls, ids)
        }

        private func RecordImplicitBaseCoverage(
            calls List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Use PragmaUse)],
            ids List[string]
        ) {
            for (tree, use) in calls {
                if ids.Contains(use.EmittedId) {
                    this.RecordCoveredPragmaSpan(tree, use.EmittedId, TextSpan(use.Start, 1))
                }
            }
        }

        // Issue #6641: the part that emits the parameterless constructor: the
        // first part whose property initializers synthesize `init()`, or else
        // the first part. Every unit decides the same way.
        private func ImplicitBaseOwnerPart(symbol INamedTypeSymbol?) TypeDeclarationSyntax? {
            if symbol == nil {
                return nil
            }
            let parts = symbol.DeclaringSyntaxReferences
            var owner = parts.FirstOrDefault(
                (reference SyntaxReference) -> this.preservePartialParts &&
                    reference.GetSyntax() is TypeDeclarationSyntax part &&
                    part
                        .Members
                        .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax]()
                        .Any(
                            (
                                property Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax
                            ) -> this.IsConstructorMovedPropertyInitializer(property)
                        )
            )
            owner ??= parts.FirstOrDefault()
            return owner?.GetSyntax() as TypeDeclarationSyntax
        }

        private func IsWholeSpanPragmaDisabled(tree Microsoft.CodeAnalysis.SyntaxTree, span TextSpan, id string) bool {
            return CoveringSpanSuppressions(
                GetCachedPragmaWarningDirectives(tree.GetRoot()),
                span,
                out _,
                out _
            ).Contains(id)
        }

        // Issue #6665: C# spans whose code is emitted somewhere else, such as a
        // get-only auto-property initializer that moves into the constructors.
        private let movedPragmaSpans List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan, Owner ISymbol?)] =
        List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan, Owner ISymbol?)]()

        /// Issue #6665: records that the code at [`source`](paramref) is emitted
        /// in the constructors of [`owner`](paramref), and returns the
        /// suppressions that its emitted statement must carry.
        internal func MoveIntoConstructors(
            source ExpressionSyntax,
            owner ISymbol?,
            out activeDirectives Dictionary[string, int32]
        ) IReadOnlyList[string] {
            this.movedPragmaSpans.Add((source.SyntaxTree, source.Span, owner))
            return this.ScopedAttributeSuppressions(source, out activeDirectives)
        }

        // Issue #6665: a use is covered when a suppression was recorded at its
        // emitted site; a suppression on the C# declaration that a moved span
        // came from does not reach the code moved out of it.
        private func IsPragmaUseCovered(tree Microsoft.CodeAnalysis.SyntaxTree, use PragmaUse) bool {
            if use.Unknown ||
                !this.coveredPragmaUses.TryGetValue((tree, use.EmittedId.ToUpperInvariant()), out var spans) {
                return false
            }
            let position = use.Start
            // Issue #6641: an implicit base-constructor call is emitted in the
            // owner part's parameterless constructor; only an annotation on that
            // constructor, or on the owner part itself, reaches it.
            if use.ImplicitBase {
                let owner = this.ImplicitBaseOwnerPart(use.Owner as INamedTypeSymbol)
                return spans.Any(
                    (span TextSpan) -> span == TextSpan(position, 1) ||
                        (owner != nil && owner.SyntaxTree == tree && owner.Span == span)
                )
            }
            for span in spans {
                if span.Contains(position) &&
                    !this.movedPragmaSpans.Any(
                        (
                            moved(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan, Owner ISymbol?)
                        ) -> moved.Tree == tree &&
                            moved.Span.Contains(position) &&
                            !moved.Span.Contains(span)
                    ) {
                    return true
                }
            }
            return false
        }

        // Issue #6665: whether this unit emits the code at the position. A merged
        // partial part that another unit translates is not owned here.
        private func IsOwnedPragmaUse(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            position int32,
            ownedSpans List[TextSpan]?
        ) bool {
            if ownedSpans != nil && !ownedSpans.Any((span TextSpan) -> span.Contains(position)) {
                return false
            }
            return !this.skippedAggregateParts.TryGetValue(tree, out var skipped) ||
                !skipped.Any((span TextSpan) -> span.Contains(position))
        }

        internal func RecordDroppedGsaPragmas(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            activeDirectives Dictionary[string, int32]
        ) {
            for entry in activeDirectives {
                this.droppedGsaPragmas.Add((tree, entry.Value, entry.Key))
            }
        }

        /// Issues #4447 / #3824: reports a `CS2GS-PRAGMA-DROPPED` warning for
        /// every supported `#pragma warning disable` directive in [`root`](paramref)
        /// (or in a secondary partial-part tree merged into this unit) belonging
        /// to this unit that did not cover a whole member or a statement range
        /// that could be annotated with `@SuppressDiagnostic`, or that partially
        /// cut a construct in half.
        internal func ReportDroppedGsaPragmas(
            root SyntaxNode,
            allTopLevelDeclarations IReadOnlyList[MemberDeclarationSyntax],
            unitDeclarations IReadOnlyList[MemberDeclarationSyntax],
            globalStatements IReadOnlyList[GlobalStatementSyntax],
            hasNativeTopLevelStatements bool,
            packageFilter string?,
            includeGlobalNamespace bool
        ) {
            let rootTree = root.SyntaxTree
            let directives = GetCachedPragmaWarningDirectives(root)
            // Issue #6665: a region's uses count only where this unit emits them.
            var ownedSpans List[TextSpan]? = nil
            if packageFilter != nil {
                ownedSpans = unitDeclarations.Select((member MemberDeclarationSyntax) -> member.Span).ToList()
                if hasNativeTopLevelStatements {
                    ownedSpans.AddRange(globalStatements.Select((statement GlobalStatementSyntax) -> statement.Span))
                }
            }
            for var i = 0; i < directives.Count; i++ {
                let cached = directives[i]
                if !cached.IsDisable || cached.Ids.Count == 0 {
                    continue
                }
                for id in cached.Ids {
                    let regionEnd = FindGsaRegionEnd(directives, i, id, root.FullSpan.End)
                    if !IsKnownPragmaId(id) &&
                        !this.HasSuppressedSourceDiagnostic(
                            rootTree,
                            TextSpan.FromBounds(cached.SpanStart, regionEnd),
                            id
                        ) &&
                        !this.HasAttributeUseSiteId(rootTree, TextSpan.FromBounds(cached.SpanStart, regionEnd), id) {
                        continue
                    }
                    if packageFilter != nil &&
                        !UnitOwnsGsaPragmaRegion(
                            cached.SpanStart,
                            regionEnd,
                            allTopLevelDeclarations,
                            unitDeclarations,
                            globalStatements,
                            hasNativeTopLevelStatements,
                            includeGlobalNamespace
                        ) {
                        continue
                    }
                    if this.IsPragmaRegionSkippedInTree(rootTree, cached.SpanStart, regionEnd) {
                        continue
                    }
                    if this.ShouldReportDroppedPragma(rootTree, cached.SpanStart, regionEnd, id, ownedSpans) {
                        this.ReportDroppedGsaPragmaDirective(cached.Directive, id)
                    }
                }
            }
            for foreignTree in this.translatedAggregateTrees {
                if foreignTree == rootTree {
                    continue
                }
                let foreignSpans = this.translatedAggregateParts[foreignTree]
                let foreignRoot = foreignTree.GetRoot()
                let foreignDirectives = GetCachedPragmaWarningDirectives(foreignRoot)
                for var i = 0; i < foreignDirectives.Count; i++ {
                    let cached = foreignDirectives[i]
                    if !cached.IsDisable || cached.Ids.Count == 0 {
                        continue
                    }
                    for id in cached.Ids {
                        let regionEnd = FindGsaRegionEnd(foreignDirectives, i, id, foreignRoot.FullSpan.End)
                        if !IsKnownPragmaId(id) &&
                            !this.HasSuppressedSourceDiagnostic(
                                foreignTree,
                                TextSpan.FromBounds(cached.SpanStart, regionEnd),
                                id
                            ) &&
                            !this.HasAttributeUseSiteId(
                                foreignTree,
                                TextSpan.FromBounds(cached.SpanStart, regionEnd),
                                id
                            ) {
                            continue
                        }
                        if !OverlapsAnySpan(foreignSpans, cached.SpanStart, regionEnd) {
                            continue
                        }
                        if this.ShouldReportDroppedPragma(foreignTree, cached.SpanStart, regionEnd, id, foreignSpans) {
                            this.ReportDroppedGsaPragmaDirective(cached.Directive, id)
                        }
                    }
                }
            }
        }

        private func ShouldReportDroppedPragma(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            start int32,
            end int32,
            id string,
            ownedSpans List[TextSpan]?
        ) bool {
            let key = (tree, start, id)
            if !id.StartsWith("GSA", StringComparison.Ordinal) {
                let span = TextSpan.FromBounds(start, end)
                if IsNullabilityPragmaId(id) ||
                    this.HasSuppressedSourceDiagnostic(tree, span, id) ||
                    this.HasAttributeUseSiteId(tree, span, id) {
                    return this.HasUncoveredPragmaUse(tree, span, id, ownedSpans)
                }
            }
            return this.droppedGsaPragmas.Contains(key) || !this.consumedGsaPragmas.Contains(key)
        }

        private func ReportDroppedGsaPragmaDirective(directive PragmaWarningDirectiveTriviaSyntax, id string) {
            let message = "'#pragma warning disable $id' does not cover a whole declaration or statement " +
                "range that G# can annotate with '@SuppressDiagnostic(\"$id\")' and was dropped."
            this.context.Report(
                TranslationDiagnostic(
                    "pragma-suppression",
                    message,
                    directive.GetLocation(),
                    TranslationSeverity.Warning
                ){DiagnosticId = PragmaSuppressionDroppedDiagnosticId}
            )
        }

        private func IsPragmaRegionSkippedInTree(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            regionStart int32,
            regionEnd int32
        ) bool {
            if !this.skippedAggregateParts.TryGetValue(tree, out var skippedSpans) ||
                !OverlapsAnySpan(skippedSpans, regionStart, regionEnd) {
                return false
            }
            if this.translatedAggregateParts.TryGetValue(tree, out var translatedSpans) &&
                OverlapsAnySpan(translatedSpans, regionStart, regionEnd) {
                return false
            }
            return true
        }

        /// Issue #4447: returns the `GSA` identifiers disabled across the
        /// entire span of [`statement`](paramref) that do not already cover an
        /// enclosing member or outer statement, and records any `GSA` directive
        /// that starts or restores mid-statement outside a nested block.
        internal func StatementGsaSuppressions(
            statement Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax,
            out activeDirectives Dictionary[string, int32]
        ) List[string] {
            activeDirectives = EmptyDirectiveMap
            let root SyntaxNode? = statement.SyntaxTree?.GetRoot()
            let directives = GetCachedPragmaWarningDirectives(root)
            if directives.Count == 0 {
                return EmptyStringList
            }
            let candidates = CoveringSpanSuppressions(
                directives,
                statement.Span,
                out activeDirectives,
                out var interruptedDirectives
            )
            this.FilterMappedSuppressions(statement, candidates, activeDirectives)
            for interrupted in interruptedDirectives {
                if !IsInterruptionHandledInDescendantBlock(
                    statement,
                    interrupted.DisableStart,
                    interrupted.InterruptionPosition
                ) {
                    this.droppedGsaPragmas.Add((statement.SyntaxTree, interrupted.DisableStart, interrupted.Id))
                }
            }
            if candidates.Count == 0 {
                return candidates
            }
            let inherited = HashSet[string](StringComparer.Ordinal)
            for ancestor in statement.Ancestors() {
                if ancestor is MemberDeclarationSyntax member {
                    let memberIds = CoveringGsaSuppressions(member, out var memberDirectives, out _)
                    this.FilterMappedSuppressions(member, memberIds, memberDirectives)
                    for id in memberIds {
                        inherited.Add(id)
                    }
                } else if ancestor is Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax ancestorStatement &&
                    (!(ancestorStatement is BlockSyntax) || ancestorStatement.Parent is BlockSyntax) {
                    let ancestorIds = CoveringSpanSuppressions(
                        directives,
                        ancestorStatement.Span,
                        out var ancestorDirectives,
                        out _
                    )
                    this.FilterMappedSuppressions(ancestorStatement, ancestorIds, ancestorDirectives)
                    for id in ancestorIds {
                        inherited.Add(id)
                    }
                }
            }
            if inherited.Count == 0 {
                return candidates
            }
            let filtered = List[string](candidates.Count)
            for id in candidates {
                if inherited.Contains(id) && id.StartsWith("GSA", StringComparison.Ordinal) {
                    activeDirectives.Remove(id)
                } else {
                    filtered.Add(id)
                }
            }
            return filtered
        }

        private func IsPragmaDisabledAt(tree Microsoft.CodeAnalysis.SyntaxTree, position int32, id string) bool {
            var disabled = false
            for directive in GetCachedPragmaWarningDirectives(tree.GetRoot()) {
                if directive.SpanStart > position {
                    break
                }
                if directive.IsRestoreAll {
                    disabled = false
                } else if directive.Ids.Contains(id) {
                    disabled = directive.IsDisable
                }
            }
            return disabled
        }

        private func HasUncoveredPragmaUse(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            id string,
            ownedSpans List[TextSpan]?
        ) bool -> this
            .GetPragmaUses(tree)
            .Any(
                (use PragmaUse) -> (use.Unknown || (use.SourceId == id && use.Disabled)) &&
                    span.Contains(use.Start) &&
                    this.IsOwnedPragmaUse(tree, use.Start, ownedSpans) &&
                    !this.IsPragmaUseCovered(tree, use)
            )

        // Emitted G# suppressions match IDs without regard to case; C# pragma state remains source-specific.
        private func GSharpDiagnosticIdsEqual(left string, right string) bool -> string.Equals(
            left,
            right,
            StringComparison.OrdinalIgnoreCase
        )

        private func AddMemberFallbackSuppressions(source MemberDeclarationSyntax, ids List[string]) {
            let tree = source.SyntaxTree
            let key = (tree, source.SpanStart)
            if this.memberFallbackSuppressions.TryGetValue(key, out var cached) {
                for id in cached {
                    if !ids.Contains(id) {
                        ids.Add(id)
                    }
                }
                ids.Sort(StringComparer.Ordinal)
                return
            }
            let fallback = List[string]()
            this.memberFallbackSuppressions[key] = fallback
            let emittedScope = this.EmittedScope(source)
            // Member-wide fallback is opt-in by construction: only a member whose
            // operations all show every member they select may widen.
            if this.HasHiddenSelections(emittedScope) {
                return
            }
            let root = tree.GetRoot()
            let directives = GetCachedPragmaWarningDirectives(root)
            var widened = false
            for var i = 0; i < directives.Count; i++ {
                let directive = directives[i]
                if !directive.IsDisable {
                    continue
                }
                for id in directive.Ids {
                    if id.StartsWith("GSA", StringComparison.Ordinal) {
                        continue
                    }
                    let end = FindGsaRegionEnd(directives, i, id, root.FullSpan.End)
                    let start = Math.Max(source.Span.Start, directive.SpanStart)
                    let stop = Math.Min(source.Span.End, end)
                    if start >= stop || !this.HasUncoveredPragmaUse(tree, TextSpan.FromBounds(start, stop), id, nil) {
                        continue
                    }
                    // Issue #6665: widening is safe only when the whole emitted
                    // member, moved code included, has no use under the same G#
                    // ID that C# reports; otherwise the use stays uncovered and
                    // the pragma is reported as dropped.
                    let targets = this.EmittedSuppressionIds(tree, TextSpan.FromBounds(start, stop), id)
                    targets.RemoveAll((target string) -> !this.IsEmittedScopeSafe(emittedScope, target))
                    if targets.Count == 0 {
                        continue
                    }
                    for target in targets {
                        if !ids.Contains(target) {
                            ids.Add(target)
                        }
                        if !fallback.Contains(target) {
                            fallback.Add(target)
                        }
                    }
                    this.consumedGsaPragmas.Add((tree, directive.SpanStart, id))
                    widened = true
                }
            }
            ids.Sort(StringComparer.Ordinal)
            if widened && this.widenedPragmaMembers.Add((tree, source.SpanStart)) {
                this.context.Report(
                    TranslationDiagnostic(
                        "pragma-suppression",
                        "A diagnostic suppression was widened to the enclosing member to preserve syntax and scope.",
                        source.GetLocation(),
                        TranslationSeverity.Info
                    ){DiagnosticId = "CS2GS-PRAGMA-WIDENED"}
                )
            }
        }

        /// Issue #6665: the IDs under which gsc reports the C#-suppressed
        /// [`id`](paramref) uses in [`span`](paramref), one per use site.
        private func EmittedSuppressionIds(tree Microsoft.CodeAnalysis.SyntaxTree, span TextSpan, id string) List[
            string
        ] {
            let result = List[string]()
            for use in this.GetPragmaUses(tree) {
                if use.SourceId == id &&
                    use.Disabled &&
                    span.Contains(use.Start) &&
                    IsSupportedSuppressionId(use.EmittedId) &&
                    !result.Contains(use.EmittedId) {
                    result.Add(use.EmittedId)
                }
            }
            return result
        }

        private func FilterMappedSuppressions(
            source SyntaxNode,
            ids List[string],
            activeDirectives Dictionary[string, int32]
        ) {
            if ids.Count == 0 {
                return
            }
            ids.Clear()
            for sourceId in activeDirectives.Keys.ToList() {
                if sourceId.StartsWith("GSA", StringComparison.Ordinal) {
                    ids.Add(sourceId)
                    continue
                }
                var known = CSharpPragmaDiagnosticIds.TryGetValue(sourceId, out var mapped)
                if !known && !IsSupportedSuppressionId(sourceId) {
                    activeDirectives.Remove(sourceId)
                    continue
                }
                let attributeId = (!known || mapped != sourceId) &&
                    (
                        (!known && this.HasSuppressedSourceDiagnostic(source.SyntaxTree, source.Span, sourceId)) ||
                            this.HasAttributeUseSiteId(source.SyntaxTree, source.Span, sourceId)
                    )
                // Issue #6665: the nullable IDs map to GS0612 only at declaration
                // scope (issue #4422); elsewhere they match attribute uses only.
                if known && mapped == "GS0612" && source is not MemberDeclarationSyntax {
                    known = false
                }
                if known && !ids.Contains(mapped) {
                    ids.Add(mapped)
                }
                if attributeId && !ids.Contains(sourceId) {
                    ids.Add(sourceId)
                }
                if !known && !attributeId {
                    activeDirectives.Remove(sourceId)
                }
            }
            this.RemoveUnmatchedSuppressions(source, ids, activeDirectives)
            ids.Sort(StringComparer.Ordinal)
        }

        // Issue #6665: the C# pragma ID, the G# ID, and whether the use is an
        // error, that an attribute gives a use of the symbol carrying it.
        private func GetAttributePragmaIds(attribute AttributeData)(Source string?, Target string?, IsError bool) {
            let name = attribute.AttributeClass?.ToDisplayString()
            if name == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute" &&
                attribute.ConstructorArguments.Length > 0 &&
                attribute.ConstructorArguments[0].Value is string id {
                return (id, id, false)
            }
            if name == "System.ObsoleteAttribute" {
                let isError = attribute.ConstructorArguments.Length > 1 &&
                    attribute.ConstructorArguments[1].Value is bool error &&
                    error
                for argument in attribute.NamedArguments {
                    if argument.Key == "DiagnosticId" &&
                        argument.Value.Value is string id &&
                        !string.IsNullOrEmpty(id) {
                        return (id, id, isError)
                    }
                }
                if isError {
                    return ("CS0619", "GS0204", true)
                }
                let sourceId = if attribute.ConstructorArguments.Length > 0 &&
                    attribute.ConstructorArguments[0].Value is string {
                    "CS0618"
                } else {
                    "CS0612"
                }
                return (sourceId, CSharpPragmaDiagnosticIds[sourceId], false)
            }
            let sourceId = switch name {
                case "System.Diagnostics.CodeAnalysis.RequiresUnreferencedCodeAttribute": "IL2026"
                case "System.Diagnostics.CodeAnalysis.RequiresDynamicCodeAttribute": "IL3050"
                case "System.Diagnostics.CodeAnalysis.RequiresAssemblyFilesAttribute": "IL3002"
                default: default(string?)
            }
            return if sourceId == nil {
                (nil, nil, false)
            } else {
                (sourceId, CSharpPragmaDiagnosticIds[sourceId], false)
            }
        }

        /// Issue #6665: one diagnostic use in the C# source, in emitted terms.
        private sealed class PragmaUse {
            init(
                start int32,
                span TextSpan,
                sourceId string,
                emittedId string,
                disabled bool,
                fromAttribute bool,
                implicitBase bool
            ) {
                Start = start
                Span = span
                SourceId = sourceId
                EmittedId = emittedId
                Disabled = disabled
                FromAttribute = fromAttribute
                ImplicitBase = implicitBase
            }

            prop Start int32 {
                get;
            }

            prop Span TextSpan {
                get;
            }

            /// The ID that a C# `#pragma warning` names.
            prop SourceId string {
                get;
            }

            /// The ID under which gsc reports the use.
            prop EmittedId string {
                get;
            }

            /// Whether C# suppresses the use; an error never is.
            prop Disabled bool {
                get;
            }

            prop FromAttribute bool {
                get;
            }

            /// The implicit base-constructor call of a class without constructors.
            prop ImplicitBase bool {
                get;
            }

            /// The class whose implicit base-constructor call this is.
            prop Owner ISymbol? {
                get;
                set;
            }

            /// An operation whose member targets the inventory does not model.
            /// It matches every pragma over it and is never covered, so such a
            /// pragma is reported as dropped rather than trusted.
            prop Unknown bool {
                get;
                set;
            }

            /// An operation that selects members its child operations do not
            /// show (enumerator and await patterns, Deconstruct, Dispose, lock,
            /// query methods, pattern members, user-defined conversions). A
            /// member that contains one is not eligible for member-wide fallback.
            prop HiddenSelections bool {
                get;
                set;
            }
        }

        /// Issue #6665: the one inventory of the diagnostic uses in
        /// [`tree`](paramref) from which suppression placement, widening safety
        /// and coverage reporting are all decided. Attribute-defined uses
        /// (including those Roslyn does not report, such as a record clone, a
        /// selected accessor, or an implicit base-constructor call) come from
        /// the symbols; the other uses come from the Roslyn diagnostics.
        private func GetPragmaUses(tree Microsoft.CodeAnalysis.SyntaxTree) List[PragmaUse] {
            let compilation = this.context.Compilation
            // Shared by every document visitor of the compilation.
            let cache = PragmaUsesByCompilation.GetValue(
                compilation,
                (_ CSharpCompilation) -> System
                    .Collections
                    .Concurrent
                    .ConcurrentDictionary[Microsoft.CodeAnalysis.SyntaxTree, List[PragmaUse]]()
            )
            if cache.TryGetValue(tree, out var cached) {
                return cached
            }
            let uses = List[PragmaUse]()
            // Raw type queries below go through the context's model, which
            // must belong to this tree.
            using let modelScope = this.context.UseSemanticModelFor(tree)
            let model = this.context.SemanticModel
            let root = tree.GetRoot()
            let walked = HashSet[SyntaxNode]()
            for node in root.DescendantNodesAndSelf() {
                if node is ClassDeclarationSyntax type {
                    this.AddImplicitBaseUses(tree, model, type, uses)
                }
                // A type reference is not an operation; its own attributes
                // still give it a use.
                if (node is TypeSyntax || node is MemberAccessExpressionSyntax) &&
                    !IsResolvedByParent(node) &&
                    !IsImplicitlyTypedVar(model, node) &&
                    model.GetSymbolInfo(node).Symbol is ITypeSymbol referencedType {
                    this.AddAttributeUses(tree, referencedType, node.Span, false, uses)
                }
                if IsOperationRootCandidate(node) {
                    let operation = model.GetOperation(node)
                    if operation != nil && !walked.Contains(operation.Syntax) {
                        this.AddOperationUses(tree, operation, uses, walked)
                    }
                }
            }
            let attributeUseCount = uses.Count
            let options = compilation.Options.WithReportSuppressedDiagnostics(true)
            for diagnostic in compilation.WithOptions(options).GetSemanticModel(tree).GetDiagnostics() {
                if !diagnostic.Location.IsInSource ||
                    diagnostic.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Hidden ||
                    IsNullabilityPragmaId(diagnostic.Id) {
                    continue
                }
                let start = diagnostic.Location.SourceSpan.Start
                var represented = false
                for var i = 0; i < attributeUseCount; i++ {
                    if uses[i].SourceId == diagnostic.Id && uses[i].Span.Contains(start) {
                        represented = true
                        break
                    }
                }
                if represented {
                    continue
                }
                let emittedId = if diagnostic.Id is "CS0612" or "CS0618" or "CS0616" or "CS0619" {
                    "GS0204"
                } else {
                    diagnostic.Id
                }
                uses.Add(
                    PragmaUse(
                        start,
                        TextSpan(start, 0),
                        diagnostic.Id,
                        emittedId,
                        diagnostic.IsSuppressed,
                        false,
                        false
                    )
                )
            }
            return cache.GetOrAdd(tree, uses)
        }

        private func AddAttributeUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            symbol ISymbol,
            span TextSpan,
            implicitBase bool,
            uses List[PragmaUse]
        ) {
            for attribute in symbol.GetAttributes() {
                let (sourceId, targetId, isError) = GetAttributePragmaIds(attribute)
                if sourceId != nil && targetId != nil {
                    let disabled = !isError && this.IsPragmaDisabledAt(tree, span.Start, sourceId)
                    uses.Add(PragmaUse(span.Start, span, sourceId, targetId, disabled, true, implicitBase))
                }
            }
        }

        // Issue #6665: the symbols that Roslyn's operation tree says a use
        // calls; unevaluated operands (`nameof`, `typeof`, `sizeof`) call none.
        private func AddOperationUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            operation IOperation,
            uses List[PragmaUse],
            walked HashSet[SyntaxNode]
        ) {
            walked.Add(operation.Syntax)
            if operation is INameOfOperation || operation is ITypeOfOperation || operation is ISizeOfOperation {
                return
            }
            let span = DiagnosticAnchor(operation.Syntax)
            if !this.AddMemberUses(tree, operation, span, uses) {
                uses.Add(PragmaUse(span.Start, span, "", "", false, false, false){Unknown = true})
            }
            if HasHiddenMemberSelections(operation) {
                uses.Add(PragmaUse(span.Start, span, "", "", false, false, false){HiddenSelections = true})
            }
            for child in operation.ChildOperations {
                this.AddOperationUses(tree, child, uses, walked)
            }
        }

        // Issue #6665: the members that one operation calls, by operation kind.
        // Returns false for a kind that may call a member this inventory does
        // not model, so that the inventory fails closed.
        private func AddMemberUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            operation IOperation,
            span TextSpan,
            uses List[PragmaUse]
        ) bool {
            if operation is IForEachLoopOperation ||
                operation is IAwaitOperation ||
                operation is IDeconstructionAssignmentOperation {
                this.AddPatternMemberUses(tree, operation, uses)
                return true
            }
            switch operation {
                case reference is IPropertyReferenceOperation {
                    this.AddPropertyUses(tree, reference, reference.Property, span, uses)
                }
                // `value[^1]` and `value[1..]` call Length/Count and an indexer
                // or Slice that the operation names only as symbols.
                case implicitIndexer is IImplicitIndexerReferenceOperation {
                    this.AddReadUses(tree, implicitIndexer.LengthSymbol, span, uses)
                    if implicitIndexer.IndexerSymbol is IPropertySymbol indexer {
                        this.AddPropertyUses(tree, implicitIndexer, indexer, span, uses)
                    } else {
                        this.AddReadUses(tree, implicitIndexer.IndexerSymbol, span, uses)
                    }
                }
                // The list-pattern lowering reads Length, and the indexer only
                // for an element that is not a discard.
                case list is IListPatternOperation {
                    this.AddReadUses(tree, list.LengthSymbol, span, uses)
                    if list.Patterns.Any(
                        (element IPatternOperation) -> element is not ISlicePatternOperation &&
                            !this.IsDiscardPattern(element.Syntax as PatternSyntax)
                    ) {
                        this.AddReadUses(tree, list.IndexerSymbol, span, uses)
                    }
                }
                case slice is ISlicePatternOperation {
                    if slice.Pattern != nil && !this.IsDiscardPattern(slice.Pattern!!.Syntax as PatternSyntax) {
                        this.AddReadUses(tree, slice.SliceSymbol, span, uses)
                    }
                }
                case eventAssignment is IEventAssignmentOperation {
                    if eventAssignment.EventReference is IEventReferenceOperation eventReference {
                        let accessor = if eventAssignment.Adds {
                            eventReference.Event.AddMethod
                        } else {
                            eventReference.Event.RemoveMethod
                        }
                        this.AddReadUses(tree, accessor, DiagnosticAnchor(eventReference.Syntax), uses)
                    }
                }
                case invocation is IInvocationOperation {
                    this.AddReadUses(tree, invocation.TargetMethod, span, uses)
                }
                case creation is IObjectCreationOperation {
                    this.AddReadUses(tree, creation.Constructor, span, uses)
                }
                case fieldReference is IFieldReferenceOperation {
                    this.AddReadUses(tree, fieldReference.Field, span, uses)
                }
                case eventReference is IEventReferenceOperation {
                    this.AddReadUses(tree, eventReference.Event, span, uses)
                }
                case methodReference is IMethodReferenceOperation {
                    this.AddReadUses(tree, methodReference.Method, span, uses)
                }
                case clone is IWithOperation {
                    this.AddReadUses(tree, clone.CloneMethod, span, uses)
                }
                case binary is IBinaryOperation {
                    this.AddReadUses(tree, binary.OperatorMethod, span, uses)
                }
                case unary is IUnaryOperation {
                    this.AddReadUses(tree, unary.OperatorMethod, span, uses)
                }
                case conversion is IConversionOperation {
                    this.AddReadUses(tree, conversion.OperatorMethod, span, uses)
                }
                case step is IIncrementOrDecrementOperation {
                    this.AddReadUses(tree, step.OperatorMethod, span, uses)
                }
                case compound is ICompoundAssignmentOperation {
                    this.AddReadUses(tree, compound.OperatorMethod, span, uses)
                    this.AddReadUses(tree, compound.InConversion.MethodSymbol, span, uses)
                    this.AddReadUses(tree, compound.OutConversion.MethodSymbol, span, uses)
                }
                case coalesce is ICoalesceOperation {
                    this.AddReadUses(tree, coalesce.ValueConversion.MethodSymbol, span, uses)
                }
                case rangeOperation is IRangeOperation {
                    this.AddReadUses(tree, rangeOperation.Method, span, uses)
                }
                case spread is ISpreadOperation {
                    this.AddReadUses(tree, spread.ElementConversion.MethodSymbol, span, uses)
                }
                case recursive is IRecursivePatternOperation {
                    this.AddReadUses(tree, recursive.DeconstructSymbol, span, uses)
                }
                case collection is ICollectionExpressionOperation {
                    this.AddReadUses(tree, collection.ConstructMethod, span, uses)
                    // A collection-initializer target calls an `Add` per
                    // element that the operation does not name.
                    if collection.ConstructMethod?.MethodKind == MethodKind.Constructor &&
                        collection.Elements.Length > 0 &&
                        this.HasPragmaAttributedMember(
                            this.context.GetRawCSharpOperationType(collection, RawRoslynTypeReason.CoverageInventory),
                            "Add"
                        ) {
                        return false
                    }
                }
                case usingStatement is IUsingOperation {
                    return !this.HasPragmaAttributedDispose(usingStatement.Resources, usingStatement.IsAsynchronous)
                }
                case usingDeclaration is IUsingDeclarationOperation {
                    return !this.HasPragmaAttributedDispose(
                        usingDeclaration.DeclarationGroup,
                        usingDeclaration.IsAsynchronous
                    )
                }
                default {
                    if operation.Kind == OperationKind.None {
                        return this.AddUnmodeledOperationUses(tree, operation.Syntax, uses)
                    }
                    return MemberFreeOperationKinds.Contains(operation.Kind)
                }
            }
            return true
        }

        // Roslyn gives some C# constructs no operation kind. A `fixed`
        // statement calls GetPinnableReference on each pinned value; pointer
        // indirection and pointer element access call nothing.
        private func AddUnmodeledOperationUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            syntax SyntaxNode,
            uses List[PragmaUse]
        ) bool {
            switch syntax {
                case fixedStatement is FixedStatementSyntax {
                    for declarator in fixedStatement.Declaration.Variables {
                        if declarator.Initializer?.Value is ExpressionSyntax value {
                            let type = this.context.GetRawCSharpExpressionType(
                                value,
                                RawRoslynTypeReason.CoverageInventory
                            )
                            if type != nil {
                                for member in type.GetMembers("GetPinnableReference") {
                                    if member is IMethodSymbol method &&
                                        !method.IsStatic &&
                                        method.Parameters.Length == 0 {
                                        this.AddAttributeUses(tree, method, value.Span, false, uses)
                                    }
                                }
                            }
                        }
                    }
                    return true
                }
                case value is ExpressionSyntax when value.Parent is EqualsValueClauseSyntax{
                    Parent: VariableDeclaratorSyntax{Parent: VariableDeclarationSyntax{Parent: FixedStatementSyntax}}
                } {
                    // The pinned value's conversion; its fixed statement
                    // inventories GetPinnableReference.
                    return true
                }
                case unary is PrefixUnaryExpressionSyntax {
                    return unary.IsKind(SyntaxKind.PointerIndirectionExpression)
                }
                case access is ElementAccessExpressionSyntax {
                    return this.context.GetRawCSharpExpressionType(
                        access.Expression,
                        RawRoslynTypeReason.CoverageInventory
                    ) is IPointerTypeSymbol
                }
                default {
                    return false
                }
            }
        }

        // A symbol read as a value: a property or indexer through its getter.
        private func AddReadUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            symbol ISymbol?,
            span TextSpan,
            uses List[PragmaUse]
        ) {
            if symbol == nil {
                return
            }
            this.AddAttributeUses(tree, symbol, span, false, uses)
            if symbol is IPropertySymbol property && property.GetMethod is IMethodSymbol getter {
                this.AddAttributeUses(tree, getter, span, false, uses)
            }
        }

        // Whether a member that a lowering calls by name, and that the
        // operation does not expose, carries an attribute that gives a use.
        private func HasPragmaAttributedMember(type ITypeSymbol?, name string) bool {
            if type == nil {
                return false
            }
            let attributed Func[ISymbol, bool] = (member ISymbol) -> member
                .GetAttributes()
                .Any((attribute AttributeData) -> this.GetAttributePragmaIds(attribute).Source != nil)
            var current ITypeSymbol? = type
            while current != nil {
                if current.GetMembers(name).Any(attributed) {
                    return true
                }
                current = current.BaseType
            }
            return type.AllInterfaces.Any((face INamedTypeSymbol) -> face.GetMembers(name).Any(attributed))
        }

        private func HasPragmaAttributedDispose(resources IOperation?, isAsynchronous bool) bool {
            let name = if isAsynchronous { "DisposeAsync" } else { "Dispose" }
            if resources is IVariableDeclarationGroupOperation group {
                return group.Declarations.Any(
                    (declaration IVariableDeclarationOperation) -> declaration.Declarators.Any(
                        (declarator IVariableDeclaratorOperation) -> this.HasPragmaAttributedMember(
                            this.context.GetRawCSharpDeclarationType(
                                declarator.Symbol,
                                RawRoslynTypeReason.CoverageInventory
                            ),
                            name
                        )
                    )
                )
            }
            return this.HasPragmaAttributedMember(
                this.context.GetRawCSharpOperationType(resources, RawRoslynTypeReason.CoverageInventory),
                name
            )
        }

        private func AddPropertyUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            reference IOperation,
            property IPropertySymbol,
            span TextSpan,
            uses List[PragmaUse]
        ) {
            this.AddAttributeUses(tree, property, span, false, uses)
            let (reads, writes) = GetAccessorUse(reference, property)
            if reads && property.GetMethod is IMethodSymbol getter {
                this.AddAttributeUses(tree, getter, span, false, uses)
            }
            if writes && property.SetMethod is IMethodSymbol setter {
                this.AddAttributeUses(tree, setter, span, false, uses)
            }
        }

        // The pattern members that `foreach`, `await` and deconstruction call;
        // the public operation API exposes them only through the semantic model.
        private func AddPatternMemberUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            operation IOperation,
            uses List[PragmaUse]
        ) {
            let model = operation.SemanticModel
            if model == nil {
                return
            }
            let members = List[ISymbol?]()
            var span = operation.Syntax.Span
            if operation is IForEachLoopOperation && operation.Syntax is CommonForEachStatementSyntax loop {
                let info = model.GetForEachStatementInfo(loop)
                members.Add(info.GetEnumeratorMethod)
                members.Add(info.MoveNextMethod)
                members.Add(info.CurrentProperty)
                members.Add(info.CurrentProperty?.GetMethod)
                members.Add(info.DisposeMethod)
                span = loop.Expression.Span
                if loop is ForEachVariableStatementSyntax deconstructingLoop {
                    AddDeconstructMethods(model.GetDeconstructionInfo(deconstructingLoop), members)
                }
            } else if operation is IAwaitOperation && operation.Syntax is AwaitExpressionSyntax awaitExpression {
                let info = model.GetAwaitExpressionInfo(awaitExpression)
                members.Add(info.GetAwaiterMethod)
                members.Add(info.IsCompletedProperty)
                members.Add(info.IsCompletedProperty?.GetMethod)
                members.Add(info.GetResultMethod)
            } else if operation is IDeconstructionAssignmentOperation &&
                operation.Syntax is AssignmentExpressionSyntax assignment {
                AddDeconstructMethods(model.GetDeconstructionInfo(assignment), members)
            } else {
                return
            }
            for member in members {
                if member != nil {
                    this.AddAttributeUses(tree, member, span, false, uses)
                }
            }
        }

        // Issue #6641: Roslyn binds the implicit base-constructor call of a
        // class without constructors once, at its first declaration part.
        private func AddImplicitBaseUses(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            model SemanticModel,
            type ClassDeclarationSyntax,
            uses List[PragmaUse]
        ) {
            if type.ParameterList != nil {
                return
            }
            let symbol = model.GetDeclaredSymbol(type) as INamedTypeSymbol
            let baseType = symbol?.BaseType
            if symbol == nil ||
                baseType == nil ||
                symbol.IsStatic ||
                symbol.DeclaringSyntaxReferences.Length == 0 ||
                symbol.DeclaringSyntaxReferences[0].SyntaxTree != tree ||
                symbol.DeclaringSyntaxReferences[0].Span != type.Span ||
                !symbol.InstanceConstructors.All((c IMethodSymbol) -> c.IsImplicitlyDeclared) {
                return
            }
            if !baseType.InstanceConstructors.Any((c IMethodSymbol) -> c.GetAttributes().Length > 0) {
                return
            }
            let baseConstructor = this.BindImplicitBaseConstructor(tree, type)
            if baseConstructor == nil {
                return
            }
            let end = if type.OpenBraceToken.IsMissing { type.Span.End } else { type.OpenBraceToken.SpanStart }
            // Roslyn reports the use over the whole declaration, from its first
            // attribute list; C# suppresses it only if a pragma covers that start.
            let first = uses.Count
            this.AddAttributeUses(tree, baseConstructor, TextSpan.FromBounds(type.SpanStart, end), true, uses)
            for var i = first; i < uses.Count; i++ {
                uses[i].Owner = symbol
            }
        }

        // Roslyn exposes no bound body for an implicit constructor, so bind an
        // explicit `C() : base() {}` in a copy of the tree; overload resolution
        // is the one Roslyn performs for the implicit call.
        private func BindImplicitBaseConstructor(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            type ClassDeclarationSyntax
        ) IMethodSymbol? {
            let annotation = Microsoft.CodeAnalysis.SyntaxAnnotation()
            let constructor = SyntaxFactory
                .ConstructorDeclaration(type.Identifier.WithoutTrivia())
                .WithInitializer(
                    SyntaxFactory.ConstructorInitializer(
                        SyntaxKind.BaseConstructorInitializer,
                        SyntaxFactory.ArgumentList()
                    )
                )
                .WithBody(SyntaxFactory.Block())
                .WithAdditionalAnnotations(annotation)
            let root = tree.GetRoot().ReplaceNode(type, type.AddMembers(constructor))
            let copy = tree.WithRootAndOptions(root, tree.Options)
            let model = this.context.Compilation.ReplaceSyntaxTree(tree, copy).GetSemanticModel(copy)
            let initializer = copy
                .GetRoot()
                .GetAnnotatedNodes(annotation)
                .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax]()
                .Single()
                .Initializer
            return if initializer == nil { nil } else { model.GetSymbolInfo(initializer).Symbol as IMethodSymbol }
        }

        private func HasSuppressedSourceDiagnostic(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            id string
        ) bool -> this
            .GetPragmaUses(tree)
            .Any((use PragmaUse) -> use.SourceId == id && use.Disabled && span.Contains(use.Start))

        // An attribute-defined ID (`[Experimental("X")]`, an `[Obsolete]`
        // `DiagnosticId`, a `Requires*` attribute) is carried verbatim.
        private func HasAttributeUseSiteId(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            id string
        ) bool -> this
            .GetPragmaUses(tree)
            .Any(
                (use PragmaUse) -> use.FromAttribute &&
                    use.SourceId == id &&
                    use.EmittedId == id &&
                    span.Contains(use.Span)
            )

        /// Issue #6665: the G# code that the annotation on the member emitted
        /// from [`source`](paramref) covers: the member itself and, for an
        /// instance constructor that does not delegate to `this(...)`, the
        /// initializers moved into it.
        private func EmittedScope(source SyntaxNode) List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)] {
            let emittedScope = List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]{
                (source.SyntaxTree, source.Span)
            }
            if source is Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax constructor &&
                !constructor.Modifiers.Any(SyntaxKind.StaticKeyword) &&
                constructor.Initializer?.ThisOrBaseKeyword.IsKind(SyntaxKind.ThisKeyword) != true {
                let owner = this
                    .context
                    .Compilation
                    .GetSemanticModel(source.SyntaxTree)
                    .GetDeclaredSymbol(constructor)
                    ?.ContainingType
                this.AddMovedSpans(owner, emittedScope)
            }
            return emittedScope
        }

        private func AddMovedSpans(
            owner ISymbol?,
            target List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]
        ) {
            for moved in this.movedPragmaSpans {
                if owner != nil && SymbolEqualityComparer.Default.Equals(moved.Owner, owner) {
                    target.Add((moved.Tree, moved.Span))
                }
            }
        }

        /// Issue #6665: an annotation with [`emittedId`](paramref) may cover
        /// [`spans`](paramref) only when every use there that gsc reports under
        /// that ID is one that C# suppresses; otherwise it would hide a warning
        /// or an error.
        private func IsEmittedScopeSafe(
            spans List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)],
            emittedId string
        ) bool {
            for (tree, span) in spans {
                for use in this.GetPragmaUses(tree) {
                    if span.Contains(use.Start) &&
                        (use.Unknown || (!use.Disabled && GSharpDiagnosticIdsEqual(use.EmittedId, emittedId))) {
                        return false
                    }
                }
            }
            return true
        }

        private func HasHiddenSelections(spans List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]) bool {
            for (tree, span) in spans {
                for use in this.GetPragmaUses(tree) {
                    if use.HiddenSelections && span.Contains(use.Start) {
                        return true
                    }
                }
            }
            return false
        }

        private func RemoveUnmatchedSuppressions(
            source SyntaxNode,
            ids List[string],
            activeDirectives Dictionary[string, int32]
        ) {
            if ids.Count == 0 {
                return
            }
            let emittedScope = this.EmittedScope(source)
            ids.RemoveAll((id string) -> !this.IsEmittedScopeSafe(emittedScope, id))
            for sourceId in activeDirectives.Keys.ToList() {
                let target = if CSharpPragmaDiagnosticIds.TryGetValue(sourceId, out var mapped) {
                    mapped
                } else {
                    sourceId
                }
                if !ids.Contains(target) && !ids.Contains(sourceId) {
                    activeDirectives.Remove(sourceId)
                }
            }
        }

        private func SuppressionsForPatternConstant(
            source ExpressionSyntax,
            out activeDirectives Dictionary[string, int32]
        ) List[string] {
            let root = source.SyntaxTree.GetRoot()
            let ids = CoveringSpanSuppressions(
                GetCachedPragmaWarningDirectives(root),
                source.Span,
                out activeDirectives,
                out _
            )
            this.FilterMappedSuppressions(source, ids, activeDirectives)
            return ids
        }

        private func ScopedAttributeSuppressions(
            source ExpressionSyntax,
            out activeDirectives Dictionary[string, int32]
        ) List[string] {
            let possible = this.SuppressionsForPatternConstant(source, out activeDirectives)
            if possible.Count == 0 {
                return possible
            }
            let result = List[string]()
            let used = HashSet[string](StringComparer.Ordinal)
            for use in this.GetPragmaUses(source.SyntaxTree) {
                if use.Disabled &&
                    source.Span.Contains(use.Start) &&
                    activeDirectives.ContainsKey(use.SourceId) &&
                    possible.Any((id string) -> GSharpDiagnosticIdsEqual(id, use.EmittedId)) {
                    used.Add(use.SourceId)
                    if !result.Contains(use.EmittedId) {
                        result.Add(use.EmittedId)
                    }
                }
            }
            for sourceId in activeDirectives.Keys.ToList() {
                if !used.Contains(sourceId) {
                    activeDirectives.Remove(sourceId)
                }
            }
            result.Sort(StringComparer.Ordinal)
            return result
        }

        shared {
            // Issue #6665: the operation kinds that call no member themselves;
            // their operands are walked separately. Any other kind that
            // AddMemberUses does not handle (OperationKind.None, tuple
            // equality, ...) fails closed.
            private let MemberFreeOperationKinds HashSet[OperationKind] = HashSet[OperationKind]{
                OperationKind.Invalid,
                OperationKind.Block,
                OperationKind.VariableDeclarationGroup,
                OperationKind.Switch,
                OperationKind.Loop,
                OperationKind.Labeled,
                OperationKind.Branch,
                OperationKind.Empty,
                OperationKind.Return,
                OperationKind.YieldBreak,
                OperationKind.YieldReturn,
                OperationKind.Lock,
                OperationKind.Try,
                OperationKind.ExpressionStatement,
                OperationKind.LocalFunction,
                OperationKind.Stop,
                OperationKind.End,
                OperationKind.Literal,
                OperationKind.ArrayElementReference,
                OperationKind.LocalReference,
                OperationKind.ParameterReference,
                OperationKind.Conditional,
                OperationKind.AnonymousFunction,
                OperationKind.TypeParameterObjectCreation,
                OperationKind.ArrayCreation,
                OperationKind.InstanceReference,
                OperationKind.IsType,
                OperationKind.SimpleAssignment,
                OperationKind.Parenthesized,
                OperationKind.ConditionalAccess,
                OperationKind.ConditionalAccessInstance,
                OperationKind.InterpolatedString,
                OperationKind.AnonymousObjectCreation,
                OperationKind.ObjectOrCollectionInitializer,
                OperationKind.MemberInitializer,
                OperationKind.Tuple,
                OperationKind.DynamicObjectCreation,
                OperationKind.DynamicMemberReference,
                OperationKind.DynamicInvocation,
                OperationKind.DynamicIndexerAccess,
                OperationKind.TranslatedQuery,
                OperationKind.DelegateCreation,
                OperationKind.DefaultValue,
                OperationKind.AddressOf,
                OperationKind.IsPattern,
                OperationKind.Throw,
                OperationKind.DeclarationExpression,
                OperationKind.OmittedArgument,
                OperationKind.FieldInitializer,
                OperationKind.VariableInitializer,
                OperationKind.PropertyInitializer,
                OperationKind.ParameterInitializer,
                OperationKind.ArrayInitializer,
                OperationKind.VariableDeclarator,
                OperationKind.VariableDeclaration,
                OperationKind.Argument,
                OperationKind.CatchClause,
                OperationKind.SwitchCase,
                OperationKind.CaseClause,
                OperationKind.InterpolatedStringText,
                OperationKind.Interpolation,
                OperationKind.ConstantPattern,
                OperationKind.DeclarationPattern,
                OperationKind.MethodBody,
                OperationKind.ConstructorBody,
                OperationKind.Discard,
                OperationKind.FlowCapture,
                OperationKind.FlowCaptureReference,
                OperationKind.IsNull,
                OperationKind.CaughtException,
                OperationKind.StaticLocalInitializationSemaphore,
                OperationKind.FlowAnonymousFunction,
                OperationKind.CoalesceAssignment,
                OperationKind.DiscardPattern,
                OperationKind.SwitchExpression,
                OperationKind.SwitchExpressionArm,
                OperationKind.PropertySubpattern,
                OperationKind.NegatedPattern,
                OperationKind.BinaryPattern,
                OperationKind.TypePattern,
                OperationKind.RelationalPattern,
                OperationKind.InterpolatedStringHandlerCreation,
                OperationKind.InterpolatedStringAddition,
                OperationKind.InterpolatedStringAppendLiteral,
                OperationKind.InterpolatedStringAppendFormatted,
                OperationKind.InterpolatedStringAppendInvalid,
                OperationKind.InterpolatedStringHandlerArgumentPlaceholder,
                OperationKind.FunctionPointerInvocation,
                OperationKind.Utf8String,
                OperationKind.Attribute,
                OperationKind.InlineArrayAccess,
                OperationKind.CollectionExpressionElementsPlaceholder
            }
            private let EmptyCachedPragmaDirectives List[CachedPragmaDirective] = List[CachedPragmaDirective]()
            private let EmptyStringList List[string] = List[string]()
            private let EmptyDirectiveMap Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
            private let CachedDirectivesByRoot ConditionalWeakTable[
                SyntaxNode,
                List[CachedPragmaDirective]
            ] = ConditionalWeakTable[SyntaxNode, List[CachedPragmaDirective]]()
            private let PragmaUsesByCompilation ConditionalWeakTable[
                CSharpCompilation,
                System.Collections.Concurrent.ConcurrentDictionary[Microsoft.CodeAnalysis.SyntaxTree, List[PragmaUse]]
            ] = ConditionalWeakTable[
                CSharpCompilation,
                System.Collections.Concurrent.ConcurrentDictionary[Microsoft.CodeAnalysis.SyntaxTree, List[PragmaUse]]
            ]()

            private func HasDisablingPragma(
                tree Microsoft.CodeAnalysis.SyntaxTree
            ) bool -> GetCachedPragmaWarningDirectives(tree.GetRoot()).Any(
                (directive CachedPragmaDirective) -> directive.IsDisable
            )

            // Issue #4422: CS8600 (possible null converted to a non-null type),
            // CS8601 (possible null reference assignment), CS8604 (possible null
            // argument, the `in` direction) and CS8620 (nullability
            // differs in a nested type argument) — the csc warnings that match
            // gsc's GS0612 at a by-reference argument.
            private let CSharpPragmaDiagnosticIds Dictionary[string, string] = Dictionary[string, string](
                StringComparer.Ordinal
            ){
                ["CS0612"] = "GS0204",
                ["CS0618"] = "GS0204",
                ["CS8600"] = "GS0612",
                ["CS8601"] = "GS0612",
                ["CS8604"] = "GS0612",
                ["CS8620"] = "GS0612",
                ["IL2026"] = "IL2026",
                ["IL3050"] = "IL3050",
                ["IL3002"] = "IL3002"
            }

            // Issue #6648: the ADR-0175 identifier form that gsc accepts in
            // `@SuppressDiagnostic`: ASCII letters, digits and underscores,
            // not starting with a digit.
            private func IsSupportedSuppressionId(id string) bool {
                if id.Length == 0 || char.IsAsciiDigit(id[0]) {
                    return false
                }
                for c in id {
                    if !char.IsAsciiLetterOrDigit(c) && c != '_' {
                        return false
                    }
                }
                return true
            }

            private func IsNullabilityPragmaId(id string) bool -> CSharpPragmaDiagnosticIds.TryGetValue(
                id,
                out var target
            ) &&
                target == "GS0612"

            // A name whose parent access or qualified name resolves the same
            // symbol over a span that still excludes any arguments.
            private func AddDeconstructMethods(info DeconstructionInfo, members List[ISymbol?]) {
                members.Add(info.Method)
                for nested in info.Nested {
                    AddDeconstructMethods(nested, members)
                }
            }

            // Issue #6665: the operations whose selected members are not all
            // child operations, so their inventory cannot be trusted for a
            // member-wide annotation.
            private func HasHiddenMemberSelections(operation IOperation) bool -> switch operation {
                case _ is IForEachLoopOperation: true
                case _ is ISpreadOperation: true
                case _ is IDeconstructionAssignmentOperation: true
                case _ is IUsingOperation: true
                case _ is IUsingDeclarationOperation: true
                case _ is IAwaitOperation: true
                case _ is ILockOperation: true
                case _ is ITranslatedQueryOperation: true
                case _ is IRecursivePatternOperation: true
                case _ is IListPatternOperation: true
                case _ is ISlicePatternOperation: true
                case _ is IPropertySubpatternOperation: true
                // Element operators and conversions are not exposed.
                case _ is ITupleBinaryOperation: true
                // A user-defined `&&`/`||` also calls `operator false`/`true`.
                case binary is IBinaryOperation: binary.OperatorMethod != nil &&
                    (
                        binary.OperatorKind == BinaryOperatorKind.ConditionalAnd ||
                            binary.OperatorKind == BinaryOperatorKind.ConditionalOr
                    )
                case conversion is IConversionOperation: conversion.OperatorMethod != nil
                case compound is ICompoundAssignmentOperation: compound.InConversion.IsUserDefined ||
                    compound.OutConversion.IsUserDefined
                case coalesce is ICoalesceOperation: coalesce.ValueConversion.IsUserDefined
                default: false
            }

            // `var` that infers its type, rather than a type named `var`: the
            // inferred type is not referenced by the source.
            private func IsImplicitlyTypedVar(model SemanticModel, node SyntaxNode) bool -> node is TypeSyntax type &&
                type.IsVar &&
                model.LookupNamespacesAndTypes(type.SpanStart, nil, "var").IsEmpty

            private func IsResolvedByParent(node SyntaxNode) bool -> switch node.Parent {
                case access is MemberAccessExpressionSyntax: access.Name == node
                case qualified is QualifiedNameSyntax: qualified.Right == node
                case alias is AliasQualifiedNameSyntax: alias.Name == node
                case binding is MemberBindingExpressionSyntax: binding.Name == node
                default: false
            }

            // Issue #6665: which accessors of a property or indexer a use calls,
            // from the operation that consumes the reference. A ref-returning
            // property is always reached through its getter.
            private func GetAccessorUse(reference IOperation, property IPropertySymbol)(Reads bool, Writes bool) {
                if property.ReturnsByRef || property.ReturnsByRefReadonly {
                    return (true, false)
                }
                var target IOperation = reference
                var parent = reference.Parent
                while parent is ITupleOperation {
                    target = parent
                    parent = parent.Parent
                }
                if parent is IDeconstructionAssignmentOperation deconstruction && deconstruction.Target == target {
                    return (false, true)
                }
                if target != reference {
                    return (true, false)
                }
                return switch parent {
                    case simple is ISimpleAssignmentOperation: (simple.Target != reference, simple.Target == reference)
                    case compound is ICompoundAssignmentOperation: (true, compound.Target == reference)
                    case coalesce is ICoalesceAssignmentOperation: (true, coalesce.Target == reference)
                    case step is IIncrementOrDecrementOperation: (true, step.Target == reference)
                    default: (true, false)
                }
            }

            // The nodes whose operation can be the root of an operation tree:
            // member bodies, initializers, constructor initializers, attribute
            // arguments, and top-level statements.
            private func IsOperationRootCandidate(node SyntaxNode) bool -> node is BaseMethodDeclarationSyntax ||
                node is AccessorDeclarationSyntax ||
                node is ArrowExpressionClauseSyntax ||
                node is EqualsValueClauseSyntax ||
                node is AttributeSyntax ||
                node is PrimaryConstructorBaseTypeSyntax ||
                node is CompilationUnitSyntax ||
                node.Parent is GlobalStatementSyntax ||
                node is TypeDeclarationSyntax typeWithParameters &&
                typeWithParameters.ParameterList != nil

            // Where Roslyn reports a use: the called expression of an invocation,
            // and the constructor name of an implicit base-constructor call.
            private func DiagnosticAnchor(syntax SyntaxNode) TextSpan -> switch syntax {
                case invocation is InvocationExpressionSyntax: invocation.Expression.Span
                case constructor is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ConstructorDeclarationSyntax: constructor
                    .Identifier
                    .Span
                default: syntax.Span
            }

            private func IsKnownPragmaId(id string) bool -> id.StartsWith("GSA", StringComparison.Ordinal) ||
                CSharpPragmaDiagnosticIds.ContainsKey(id)

            private func GetMemberAttributeList(translated GMember?) List[AttributeUse]? {
                let declared IReadOnlyList[AttributeUse]? = switch translated {
                    case m is MethodDeclaration: m.Attributes
                    case p is PropertyDeclaration: p.Attributes
                    case f is FieldDeclaration: f.Attributes
                    case c is ConstructorDeclaration: c.Attributes
                    case e is EventDeclaration: e.Attributes
                    case d is DestructorDeclaration: d.Attributes
                    case t is TypeDeclaration: t.Attributes
                    default: default(IReadOnlyList[AttributeUse]?)
                }
                return declared as List[AttributeUse]
            }

            /// Issue #4422: puts the GS0612 suppressions that a member's
            /// statement-free code collected ([`suppressions`](paramref)) on
            /// the translated member. Only a member with no statement block at all
            /// — an expression-bodied method, property or operator, or an
            /// initializer — qualifies: its body IS the one expression the C#
            /// `!` covered, so the member scope is no wider. A member with a
            /// block got its suppressions from its statements; anything left over
            /// (a constructor initializer beside a body) is dropped rather than
            /// widened over the body. The set is cleared either way.
            /// @param translated The translated G# member, or null.
            /// @param source The C# member declaration it came from.
            /// @param suppressions The collected identifiers.
            internal func AttachExpressionBodySuppressions(
                translated GMember?,
                source MemberDeclarationSyntax?,
                suppressions HashSet[string]
            ) {
                if suppressions.Count == 0 {
                    return
                }
                let declared IReadOnlyList[AttributeUse]? = switch translated {
                    case m is MethodDeclaration: m.Attributes
                    case p is PropertyDeclaration: p.Attributes
                    case f is FieldDeclaration: f.Attributes
                    case c is ConstructorDeclaration: c.Attributes
                    default: default(IReadOnlyList[AttributeUse]?)
                }
                if declared is List[AttributeUse]attributes &&
                    source != nil &&
                    !source.DescendantNodes().OfType[BlockSyntax]().Any() {
                    attributes.Add(
                        AttributeUse(
                            "SuppressDiagnostic",
                            suppressions
                                .OrderBy((id string) -> id, StringComparer.Ordinal)
                                .Select((id string) -> AttributeArgument(LiteralExpression.String(id)))
                                .ToList()
                        )
                    )
                }
                suppressions.Clear()
            }

            /// Returns the `GSA` identifiers disabled across the entire span of
            /// [`source`](paramref).
            private func CoveringGsaSuppressions(
                source MemberDeclarationSyntax?,
                out activeDirectives Dictionary[string, int32],
                out interruptedDirectives List[(DisableStart int32, Id string, InterruptionPosition int32)]
            ) List[string] {
                activeDirectives = EmptyDirectiveMap
                interruptedDirectives = List[(DisableStart int32, Id string, InterruptionPosition int32)]()
                let root SyntaxNode? = source!!.SyntaxTree?.GetRoot()
                let directives = GetCachedPragmaWarningDirectives(root)
                if directives.Count == 0 {
                    return EmptyStringList
                }
                return CoveringSpanSuppressions(
                    directives,
                    source!!.Span,
                    out activeDirectives,
                    out interruptedDirectives
                )
            }

            private func IsInterruptionHandledInDescendantBlock(
                node SyntaxNode,
                disableStart int32,
                interruptionPosition int32
            ) bool {
                if node is BlockSyntax selfBlock {
                    return selfBlock.Span.Start <= interruptionPosition && interruptionPosition <= selfBlock.Span.End
                }
                for block in node.DescendantNodes().OfType[BlockSyntax]() {
                    if block.Span.Start <= disableStart &&
                        disableStart <= block.Span.End &&
                        block.Span.Start <= interruptionPosition &&
                        interruptionPosition <= block.Span.End {
                        return true
                    }
                }
                return false
            }

            private func OverlapsAnySpan(spans List[TextSpan], regionStart int32, regionEnd int32) bool {
                for span in spans {
                    if span.End > regionStart && span.Start < regionEnd {
                        return true
                    }
                }
                return false
            }

            private func FindGsaRegionEnd(
                directives List[CachedPragmaDirective],
                startIndex int32,
                id string,
                fullSpanEnd int32
            ) int32 {
                for var j = startIndex + 1; j < directives.Count; j++ {
                    if directives[j].IsRestoreAll || directives[j].Ids.Contains(id) {
                        return directives[j].SpanStart
                    }
                }
                return fullSpanEnd
            }

            private func UnitOwnsGsaPragmaRegion(
                regionStart int32,
                regionEnd int32,
                allTopLevelDeclarations IReadOnlyList[MemberDeclarationSyntax],
                unitDeclarations IReadOnlyList[MemberDeclarationSyntax],
                globalStatements IReadOnlyList[GlobalStatementSyntax],
                hasNativeTopLevelStatements bool,
                includeGlobalNamespace bool
            ) bool {
                for member in unitDeclarations {
                    if member.Span.End > regionStart && member.Span.Start < regionEnd {
                        return true
                    }
                }
                if hasNativeTopLevelStatements {
                    for globalStmt in globalStatements {
                        if globalStmt.Span.End > regionStart && globalStmt.Span.Start < regionEnd {
                            return true
                        }
                    }
                }
                for member in allTopLevelDeclarations {
                    if member.Span.End > regionStart && member.Span.Start < regionEnd {
                        return false
                    }
                }
                for globalStmt in globalStatements {
                    if globalStmt.Span.End > regionStart && globalStmt.Span.Start < regionEnd {
                        return false
                    }
                }
                return includeGlobalNamespace
            }

            /// Issue #4447: whether the translated statements of
            /// `ordered[startIndex..endIndex]` can be wrapped in a single
            /// `@SuppressDiagnostic("GSA####") { … }` block without hiding a
            /// variable or label used by a later statement in `ordered`, or
            /// shortening a `using` local's lifetime.
            internal func CanWrapSuppressedStatementRun(
                ordered IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax],
                startIndex int32,
                endIndex int32,
                translatedRun List[GStatement]
            ) bool {
                if translatedRun.Count == 0 || translatedRun.TrueForAll((s GStatement) -> s is RawStatement) {
                    return false
                }
                if translatedRun.Any(
                    (s GStatement) -> s is LabeledStatement or LocalFunctionStatement or DeferStatement
                ) {
                    return false
                }
                for var i = startIndex; i <= endIndex; i++ {
                    if ordered[i] is LocalFunctionStatementSyntax {
                        return false
                    }
                }
                if endIndex >= ordered.Count - 1 {
                    return true
                }
                let declaredNames = HashSet[string](StringComparer.Ordinal)
                for var i = startIndex; i <= endIndex; i++ {
                    let current = ordered[i]
                    if current is LocalDeclarationStatementSyntax localDecl {
                        if localDecl.UsingKeyword != default(SyntaxToken) {
                            return false
                        }
                        for variable in localDecl.Declaration.Variables {
                            declaredNames.Add(variable.Identifier.ValueText)
                        }
                    } else if current is LocalFunctionStatementSyntax localFunction {
                        declaredNames.Add(localFunction.Identifier.ValueText)
                    } else if current is LabeledStatementSyntax labeled {
                        declaredNames.Add(labeled.Identifier.ValueText)
                    }
                    for node in current.DescendantNodes(
                        (n SyntaxNode) -> n == current ||
                            (
                                !(n is Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax) &&
                                    !(n is AnonymousFunctionExpressionSyntax)
                            )
                    ) {
                        if node is SingleVariableDesignationSyntax designation {
                            declaredNames.Add(designation.Identifier.ValueText)
                        }
                    }
                }
                if declaredNames.Count == 0 {
                    return true
                }
                for var j = endIndex + 1; j < ordered.Count; j++ {
                    for identifier in ordered[j].DescendantNodesAndSelf().OfType[IdentifierNameSyntax]() {
                        if declaredNames.Contains(identifier.Identifier.ValueText) {
                            return false
                        }
                    }
                }
                return true
            }

            internal func CanAnnotateLocalDeclarationsInPlace(
                statement Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax,
                translated List[GStatement]
            ) bool {
                if statement is not LocalDeclarationStatementSyntax localDecl ||
                    localDecl.UsingKeyword != default(SyntaxToken) ||
                    DeclaresVariableVisibleAfter(statement) {
                    return false
                }
                var hasLocal = false
                for item in translated {
                    if item is LocalDeclarationStatement{IsUsing: false} {
                        hasLocal = true
                    } else if item is not RawStatement {
                        return false
                    }
                }
                return hasLocal
            }

            internal func MergeSuppressionIds(
                existing IReadOnlyList[string],
                added IReadOnlyList[string]
            ) IReadOnlyList[string] {
                if existing.Count == 0 {
                    return added
                }
                let merged = HashSet[string](existing, StringComparer.Ordinal)
                for id in added {
                    merged.Add(id)
                }
                return merged.OrderBy((id string) -> id, StringComparer.Ordinal).ToList()
            }

            private func GetCachedPragmaWarningDirectives(root SyntaxNode?) List[CachedPragmaDirective] {
                if root == nil || !root.ContainsDirectives {
                    return EmptyCachedPragmaDirectives
                }
                return CachedDirectivesByRoot.GetValue(root, BuildCachedPragmaWarningDirectives)
            }

            private func BuildCachedPragmaWarningDirectives(root SyntaxNode) List[CachedPragmaDirective] {
                let raw = root
                    .DescendantTrivia(descendIntoTrivia: true)
                    .Where((t SyntaxTrivia) -> t.IsKind(SyntaxKind.PragmaWarningDirectiveTrivia))
                    .Select((t SyntaxTrivia) -> cast[PragmaWarningDirectiveTriviaSyntax](t.GetStructure()))
                    .Where((d PragmaWarningDirectiveTriviaSyntax) -> d != nil && d.IsActive)
                    .OrderBy((d PragmaWarningDirectiveTriviaSyntax) -> d.SpanStart)
                    .ToList()
                if raw.Count == 0 {
                    return EmptyCachedPragmaDirectives
                }
                let cached = List[CachedPragmaDirective](raw.Count)
                for directive in raw {
                    let isDisable = directive.DisableOrRestoreKeyword.IsKind(SyntaxKind.DisableKeyword)
                    let isRestoreAll = !isDisable && directive.ErrorCodes.Count == 0
                    let ids = DirectiveIds(directive).ToList()
                    if !isRestoreAll && ids.Count == 0 {
                        continue
                    }
                    cached.Add(CachedPragmaDirective(directive.SpanStart, isDisable, isRestoreAll, ids, directive))
                }
                return if cached.Count == 0 { EmptyCachedPragmaDirectives } else { cached }
            }

            private func CoveringSpanSuppressions(
                directives List[CachedPragmaDirective],
                span TextSpan,
                out activeDirectives Dictionary[string, int32],
                out interruptedDirectives List[(DisableStart int32, Id string, InterruptionPosition int32)]
            ) List[string] {
                activeDirectives = Dictionary[string, int32](StringComparer.Ordinal)
                interruptedDirectives = List[(DisableStart int32, Id string, InterruptionPosition int32)]()
                let result = List[string]()
                if directives.Count == 0 {
                    return result
                }
                let state = Dictionary[string, bool](StringComparer.Ordinal)
                let directiveStarts = Dictionary[string, int32](StringComparer.Ordinal)
                let interrupted = HashSet[string](StringComparer.Ordinal)
                for directive in directives {
                    if directive.IsRestoreAll {
                        let keys = state.Keys.OrderBy((k string) -> k, StringComparer.Ordinal).ToList()
                        if directive.SpanStart <= span.Start {
                            for key in keys {
                                state[key] = false
                            }
                            directiveStarts.Clear()
                        } else if directive.SpanStart < span.End {
                            for key in keys {
                                if state[key] {
                                    interrupted.Add(key)
                                    if directiveStarts.TryGetValue(key, out var activeStart) {
                                        interruptedDirectives.Add((activeStart, key, directive.SpanStart))
                                    }
                                    state[key] = false
                                    directiveStarts.Remove(key)
                                }
                            }
                        }
                        continue
                    }
                    let disable = directive.IsDisable
                    for id in directive.Ids {
                        if directive.SpanStart <= span.Start {
                            state[id] = disable
                            if disable {
                                directiveStarts[id] = directive.SpanStart
                            } else {
                                directiveStarts.Remove(id)
                            }
                        } else if directive.SpanStart < span.End {
                            // A directive inside the span: the region does
                            // not cover it uniformly.
                            interrupted.Add(id)
                            if disable {
                                interruptedDirectives.Add((directive.SpanStart, id, directive.SpanStart))
                                state[id] = true
                                directiveStarts[id] = directive.SpanStart
                            } else if state.TryGetValue(id, out var wasActive) &&
                                wasActive &&
                                directiveStarts.TryGetValue(id, out var activeStart) {
                                interruptedDirectives.Add((activeStart, id, directive.SpanStart))
                                state[id] = false
                                directiveStarts.Remove(id)
                            }
                        }
                    }
                }
                for entry in state {
                    if entry.Value && !interrupted.Contains(entry.Key) {
                        let mapped = if CSharpPragmaDiagnosticIds.TryGetValue(entry.Key, out var target) {
                            target
                        } else {
                            entry.Key
                        }
                        if !result.Contains(mapped) {
                            result.Add(mapped)
                        }
                        if directiveStarts.TryGetValue(entry.Key, out var start) {
                            activeDirectives[entry.Key] = start
                        }
                    }
                }
                result.Sort(StringComparer.Ordinal)
                return result
            }

            /// Yields the identifiers a pragma directive names, with numeric
            /// codes spelled `CS####`. A bare `#pragma warning disable` (no
            /// identifier list) names none — it disables everything, which has
            /// no faithful scoped G# spelling and is deliberately not translated.
            /// @param directive The directive.
            /// @returns The identifiers.
            private func DirectiveIds(directive PragmaWarningDirectiveTriviaSyntax) sequence[string] {
                for code in directive.ErrorCodes {
                    var text string? = switch code {
                        case name is IdentifierNameSyntax: name.Identifier.ValueText
                        case literal is LiteralExpressionSyntax: literal.Token.ValueText
                        default: default(string?)
                    }
                    if code is LiteralExpressionSyntax && text != nil && int32.TryParse(text, out var numericId) {
                        text = "CS" + numericId.ToString("D4", CultureInfo.InvariantCulture)
                    }
                    if text != nil {
                        yield text
                    }
                }
            }
        }
    }
}
