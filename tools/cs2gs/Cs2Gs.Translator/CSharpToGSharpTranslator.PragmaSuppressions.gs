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
            this.RecordConsumedGsaPragmas(source.SyntaxTree, activeDirectives, source.Span)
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
            span TextSpan
        ) {
            for entry in activeDirectives {
                this.consumedGsaPragmas.Add((tree, entry.Value, entry.Key))
                this.RecordCoveredPragmaSpan(tree, entry.Key, span)
            }
        }

        private func RecordCoveredPragmaSpan(tree Microsoft.CodeAnalysis.SyntaxTree, id string, span TextSpan) {
            let key = (tree, id)
            if !this.coveredPragmaUses.TryGetValue(key, out var spans) {
                spans = List[TextSpan]()
                this.coveredPragmaUses[key] = spans
            }
            spans.Add(span)
        }

        /// Issue #6641: Roslyn reports a suppressed implicit base-constructor
        /// call at the start of the class declaration, which has no G#
        /// annotation target of its own. The narrowest emitted member that
        /// contains the call is the parameterless constructor, so the
        /// suppression goes on it, made explicit when the class had none.
        /// @param node The class declaration.
        /// @param symbol The class symbol.
        /// @param members The translated instance members.
        /// @param typeScopeAttached Whether a pragma region over the whole
        /// declaration becomes an annotation on the type.
        internal func AttachImplicitBaseConstructorSuppressions(
            node TypeDeclarationSyntax,
            symbol INamedTypeSymbol?,
            members List[GMember],
            typeScopeAttached bool
        ) {
            if node is not ClassDeclarationSyntax ||
                node.ParameterList != nil ||
                symbol == nil ||
                symbol.IsStatic ||
                !symbol.InstanceConstructors.All((c IMethodSymbol) -> c.IsImplicitlyDeclared) {
                return
            }
            let ids = List[string]()
            let covered = List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Start int32, Id string)]()
            for reference in symbol.DeclaringSyntaxReferences {
                let tree = reference.SyntaxTree
                let start = reference.Span.Start
                let typeCovered = typeScopeAttached &&
                    reference.Span == node.Span &&
                    reference.SyntaxTree == node.SyntaxTree
                for entry in this.GetSuppressedSourceDiagnostics(tree) {
                    if entry.Start != start ||
                        (typeCovered && this.IsWholeSpanPragmaDisabled(tree, node.Span, entry.Id)) {
                        continue
                    }
                    for target in this.EmittedSuppressionIds(tree, TextSpan(start, 1), entry.Id) {
                        if !ids.Contains(target) {
                            ids.Add(target)
                        }
                    }
                    covered.Add((tree, start, entry.Id))
                }
            }
            if ids.Count == 0 {
                return
            }
            var constructor = members
                .OfType[ConstructorDeclaration]()
                .FirstOrDefault((c ConstructorDeclaration) -> c.Parameters.Count == 0)
            if constructor != nil {
                // A synthesized constructor also carries the moved property
                // initializers; their unsuppressed uses keep it unannotated.
                for moved in this.movedPragmaSpans {
                    if SymbolEqualityComparer.Default.Equals(moved.Owner, symbol) {
                        this.RemoveIdsOfUnsuppressedDiagnostics(moved.Tree, moved.Span, ids)
                    }
                }
                if ids.Count == 0 {
                    return
                }
            } else {
                constructor = ConstructorDeclaration(
                    List[Parameter](),
                    BlockStatement(List[GStatement]()),
                    visibility: if symbol.IsAbstract {
                        Visibility.Protected
                    } else {
                        Visibility.Default
                    }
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
            for (tree, start, id) in covered {
                this.RecordCoveredPragmaSpan(tree, id, TextSpan(start, 1))
            }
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
        internal func MoveIntoConstructors(source ExpressionSyntax, owner ISymbol?) IReadOnlyList[string] {
            this.movedPragmaSpans.Add((source.SyntaxTree, source.Span, owner))
            let ids = this.ScopedAttributeSuppressions(source, out var activeDirectives)
            this.RecordConsumedGsaPragmas(source.SyntaxTree, activeDirectives, source.Span)
            return ids
        }

        // Issue #6665: a use is covered when a suppression was recorded at its
        // emitted site; a suppression on the C# declaration that a moved span
        // came from does not reach the code moved out of it.
        private func IsPragmaUseCovered(tree Microsoft.CodeAnalysis.SyntaxTree, id string, position int32) bool {
            if !this.coveredPragmaUses.TryGetValue((tree, id), out var spans) {
                return false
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
            ownedSpans List[TextSpan]? = nil
        ) bool {
            // The nullable IDs have no statement-scope GS0612 mapping (issue
            // #4422), so only their attribute-defined uses are tracked here.
            if !IsNullabilityPragmaId(id) {
                for diagnostic in this.GetSuppressedSourceDiagnostics(tree) {
                    if diagnostic.Id == id &&
                        span.Contains(diagnostic.Start) &&
                        this.IsOwnedPragmaUse(tree, diagnostic.Start, ownedSpans) &&
                        !this.IsPragmaUseCovered(tree, id, diagnostic.Start) {
                        return true
                    }
                }
            }
            for site in this.GetAttributeUseSites(tree) {
                if site.Id == id &&
                    span.Contains(site.Span.Start) &&
                    this.IsOwnedPragmaUse(tree, site.Span.Start, ownedSpans) &&
                    this.IsPragmaDisabledAt(tree, site.Span.Start, id) &&
                    !this.IsPragmaUseCovered(tree, id, site.Span.Start) {
                    return true
                }
            }
            return false
        }

        // Emitted G# suppressions match IDs without regard to case; C# pragma state remains source-specific.
        private func GSharpDiagnosticIdsEqual(left string, right string) bool -> string.Equals(
            left,
            right,
            StringComparison.OrdinalIgnoreCase
        )

        private func HasConflictingPragmaError(source SyntaxNode, target string) bool {
            let model = this.context.Compilation.GetSemanticModel(source.SyntaxTree)
            for diagnostic in model.GetDiagnostics(source.Span) {
                if diagnostic.Severity != Microsoft.CodeAnalysis.DiagnosticSeverity.Error {
                    continue
                }
                let mapped = if diagnostic.Id is "CS0619" or "CS0616" {
                    "GS0204"
                } else if CSharpPragmaDiagnosticIds.TryGetValue(diagnostic.Id, out var value) {
                    value
                } else {
                    diagnostic.Id
                }
                // A custom obsolete DiagnosticId is reported under its own ID.
                if GSharpDiagnosticIdsEqual(mapped, target) || GSharpDiagnosticIdsEqual(diagnostic.Id, target) {
                    return true
                }
            }
            return false
        }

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
                    if start >= stop || !this.HasUncoveredPragmaUse(tree, TextSpan.FromBounds(start, stop), id) {
                        continue
                    }
                    let targets = this.EmittedSuppressionIds(tree, TextSpan.FromBounds(start, stop), id)
                    targets.RemoveAll((target string) -> this.HasConflictingPragmaError(source, target))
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
                    this.RecordCoveredPragmaSpan(tree, id, source.Span)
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

        /// Issue #6665: the IDs under which gsc reports the Roslyn-suppressed
        /// [`id`](paramref) uses in [`span`](paramref). An attribute-defined ID
        /// (`[Experimental("X")]`, an `[Obsolete]` `DiagnosticId`) keeps its own
        /// spelling; another use takes the mapped G# ID. The nullable IDs have
        /// no GS0612 mapping here (issue #4422).
        private func EmittedSuppressionIds(tree Microsoft.CodeAnalysis.SyntaxTree, span TextSpan, id string) List[
            string
        ] {
            let result = List[string]()
            let sites = this
                .GetAttributeUseSites(tree)
                .Where((site(Id string, Span TextSpan)) -> site.Id == id && span.Contains(site.Span.Start))
                .ToList()
            if sites.Count > 0 && IsSupportedSuppressionId(id) {
                result.Add(id)
            }
            let known = CSharpPragmaDiagnosticIds.TryGetValue(id, out var mapped)
            if known &&
                mapped != "GS0612" &&
                !result.Contains(mapped) &&
                this
                    .GetSuppressedSourceDiagnostics(tree)
                    .Any(
                        (entry(Id string, Start int32)) -> entry.Id == id &&
                            span.Contains(entry.Start) &&
                            !sites.Any((site(Id string, Span TextSpan)) -> site.Span.Contains(entry.Start))
                    ) {
                result.Add(mapped)
            }
            if !known && result.Count == 0 && IsSupportedSuppressionId(id) {
                result.Add(id)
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

        private func GetAttributePragmaIds(attribute AttributeData)(Source string?, Target string?) {
            let name = attribute.AttributeClass?.ToDisplayString()
            if name == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute" &&
                attribute.ConstructorArguments.Length > 0 &&
                attribute.ConstructorArguments[0].Value is string id {
                return (id, id)
            }
            if name == "System.ObsoleteAttribute" {
                if attribute.ConstructorArguments.Length > 1 &&
                    attribute.ConstructorArguments[1].Value is bool isError &&
                    isError {
                    return (nil, nil)
                }
                for argument in attribute.NamedArguments {
                    if argument.Key == "DiagnosticId" &&
                        argument.Value.Value is string id &&
                        !string.IsNullOrEmpty(id) {
                        return (id, id)
                    }
                }
                let sourceId = if attribute.ConstructorArguments.Length > 0 &&
                    attribute.ConstructorArguments[0].Value is string {
                    "CS0618"
                } else {
                    "CS0612"
                }
                return (sourceId, CSharpPragmaDiagnosticIds[sourceId])
            }
            let sourceId = switch name {
                case "System.Diagnostics.CodeAnalysis.RequiresUnreferencedCodeAttribute": "IL2026"
                case "System.Diagnostics.CodeAnalysis.RequiresDynamicCodeAttribute": "IL3050"
                case "System.Diagnostics.CodeAnalysis.RequiresAssemblyFilesAttribute": "IL3002"
                default: default(string?)
            }
            return if sourceId == nil {
                (nil, nil)
            } else {
                (sourceId, CSharpPragmaDiagnosticIds[sourceId])
            }
        }

        private let suppressedSourceDiagnostics Dictionary[
            (CSharpCompilation, Microsoft.CodeAnalysis.SyntaxTree),
            List[(Id string, Start int32)]
        ] = Dictionary[(CSharpCompilation, Microsoft.CodeAnalysis.SyntaxTree), List[(Id string, Start int32)]]()

        private func GetSuppressedSourceDiagnostics(tree Microsoft.CodeAnalysis.SyntaxTree) List[
            (Id string, Start int32)
        ] {
            let compilation = this.context.Compilation
            let key = (compilation, tree)
            if !this.suppressedSourceDiagnostics.TryGetValue(key, out var diagnostics) {
                diagnostics = List[(Id string, Start int32)]()
                let options = compilation.Options.WithReportSuppressedDiagnostics(true)
                let model = compilation.WithOptions(options).GetSemanticModel(tree)
                for diagnostic in model.GetDiagnostics() {
                    if diagnostic.IsSuppressed && diagnostic.Location.IsInSource {
                        diagnostics.Add((diagnostic.Id, diagnostic.Location.SourceSpan.Start))
                    }
                }
                this.suppressedSourceDiagnostics[key] = diagnostics
            }
            return diagnostics
        }

        private func HasSuppressedSourceDiagnostic(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            id string
        ) bool -> this
            .GetSuppressedSourceDiagnostics(tree)
            .Any((entry(Id string, Start int32)) -> entry.Id == id && span.Contains(entry.Start))

        private let attributeUseSites Dictionary[
            (CSharpCompilation, Microsoft.CodeAnalysis.SyntaxTree),
            List[(Id string, Span TextSpan)]
        ] = Dictionary[(CSharpCompilation, Microsoft.CodeAnalysis.SyntaxTree), List[(Id string, Span TextSpan)]]()

        private func GetAttributeUseSites(tree Microsoft.CodeAnalysis.SyntaxTree) List[(Id string, Span TextSpan)] {
            let compilation = this.context.Compilation
            let key = (compilation, tree)
            if !this.attributeUseSites.TryGetValue(key, out var sites) {
                sites = List[(Id string, Span TextSpan)]()
                let model = compilation.GetSemanticModel(tree)
                for expression in tree.GetRoot().DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                    let symbol = model.GetSymbolInfo(expression).Symbol
                    if symbol != nil {
                        CollectAttributeUseSites(symbol, expression.Span, sites)
                    }
                    if expression is WithExpressionSyntax {
                        let clone = (model.GetOperation(expression) as IWithOperation)?.CloneMethod
                        if clone != nil {
                            CollectAttributeUseSites(clone, expression.Span, sites)
                        }
                    }
                }
                this.attributeUseSites[key] = sites
            }
            return sites
        }

        private func HasAttributeUseSiteId(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            id string
        ) bool -> this
            .GetAttributeUseSites(tree)
            .Any((site(Id string, Span TextSpan)) -> site.Id == id && span.Contains(site.Span))

        private func CollectAttributeUseSites(symbol ISymbol, span TextSpan, sites List[(Id string, Span TextSpan)]) {
            for attribute in symbol.GetAttributes() {
                let (sourceId, targetId) = GetAttributePragmaIds(attribute)
                if sourceId != nil && sourceId == targetId {
                    sites.Add((sourceId, span))
                }
            }
        }

        private func RemoveUnmatchedSuppressions(
            source SyntaxNode,
            ids List[string],
            activeDirectives Dictionary[string, int32]
        ) {
            if ids.Count == 0 {
                return
            }
            // Issue #6665: a constructor also emits the initializers moved into
            // it, so their unsuppressed uses keep the constructor unannotated.
            let emitted = List[(Tree Microsoft.CodeAnalysis.SyntaxTree, Span TextSpan)]{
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
                for moved in this.movedPragmaSpans {
                    if owner != nil && SymbolEqualityComparer.Default.Equals(moved.Owner, owner) {
                        emitted.Add((moved.Tree, moved.Span))
                    }
                }
            }
            for (tree, span) in emitted {
                this.RemoveIdsOfUnsuppressedDiagnostics(tree, span, ids)
            }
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

        private func RemoveIdsOfUnsuppressedDiagnostics(
            tree Microsoft.CodeAnalysis.SyntaxTree,
            span TextSpan,
            ids List[string]
        ) {
            let model = if tree == this.context.SemanticModel.SyntaxTree {
                this.context.SemanticModel
            } else {
                this.context.Compilation.GetSemanticModel(tree)
            }
            for diagnostic in model.GetDiagnostics(span) {
                let csharpId = diagnostic.Id
                let target = if csharpId is "CS0612" or "CS0618" or "CS0616" or "CS0619" {
                    "GS0204"
                } else {
                    csharpId
                }
                ids.RemoveAll(
                    (id string) -> GSharpDiagnosticIdsEqual(id, target) || GSharpDiagnosticIdsEqual(id, csharpId)
                )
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
            for expression in source.DescendantNodesAndSelf().OfType[ExpressionSyntax]() {
                let symbol = this.context.GetSymbolInfo(expression).Symbol
                if symbol == nil {
                    continue
                }
                for attribute in symbol.GetAttributes() {
                    let (sourceId, targetId) = GetAttributePragmaIds(attribute)
                    if sourceId != nil &&
                        targetId != nil &&
                        activeDirectives.ContainsKey(sourceId) &&
                        possible.Contains(targetId) {
                        used.Add(sourceId)
                        if !result.Contains(targetId) {
                            result.Add(targetId)
                        }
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
            private let EmptyCachedPragmaDirectives List[CachedPragmaDirective] = List[CachedPragmaDirective]()
            private let EmptyStringList List[string] = List[string]()
            private let EmptyDirectiveMap Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
            private let CachedDirectivesByRoot ConditionalWeakTable[
                SyntaxNode,
                List[CachedPragmaDirective]
            ] = ConditionalWeakTable[SyntaxNode, List[CachedPragmaDirective]]()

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
                return if cached.Count == 0 {
                    EmptyCachedPragmaDirectives
                } else {
                    cached
                }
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
