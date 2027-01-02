// <copyright file="Binder.IncrementalDelta.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.Suspension
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Relocated cached diagnostics for an unchanged member body whose SourceText or span shifted (#6442).
internal sealed class RelocatedMemberDiagnostics {
    internal init(
        member FunctionSymbol,
        orderIndex int32,
        bodyDiagnostics ImmutableArray[Diagnostic],
        hasBodyDiagnostics bool,
        rendezvousDiagnostics ImmutableArray[Diagnostic],
        hasRendezvousDiagnostics bool,
        managedRefDiagnostics ImmutableArray[Diagnostic],
        hasManagedRefDiagnostics bool,
        refStructDiagnostics ImmutableArray[Diagnostic],
        hasRefStructDiagnostics bool
    ) {
        Member = member
        OrderIndex = orderIndex
        BodyDiagnostics = bodyDiagnostics
        HasBodyDiagnostics = hasBodyDiagnostics
        RendezvousDiagnostics = rendezvousDiagnostics
        HasRendezvousDiagnostics = hasRendezvousDiagnostics
        ManagedRefDiagnostics = managedRefDiagnostics
        HasManagedRefDiagnostics = hasManagedRefDiagnostics
        RefStructDiagnostics = refStructDiagnostics
        HasRefStructDiagnostics = hasRefStructDiagnostics
    }

    internal prop Member FunctionSymbol {
        get;
    }

    internal prop OrderIndex int32 {
        get;
    }

    internal prop BodyDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop HasBodyDiagnostics bool {
        get;
    }

    internal prop RendezvousDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop HasRendezvousDiagnostics bool {
        get;
    }

    internal prop ManagedRefDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop HasManagedRefDiagnostics bool {
        get;
    }

    internal prop RefStructDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop HasRefStructDiagnostics bool {
        get;
    }
}

partial class Binder {
    /// Captures member bind order and per-analyzer diagnostics during a full (cref:BindProgram) (#6426).
    internal sealed class DeltaSnapshotRecorder {
        private var nextOrder int32
        internal let Descriptors Dictionary[FunctionSymbol, MemberBindDescriptor] = Dictionary[
            FunctionSymbol,
            MemberBindDescriptor
        ](ReferenceEqualityComparer.Instance)
        internal let BodyDiagnosticsByOrder ImmutableSortedDictionary[
            int32,
            ImmutableArray[Diagnostic]
        ].Builder = ImmutableSortedDictionary.CreateBuilder[int32, ImmutableArray[Diagnostic]]()
        internal let FixedPhaseDiagnosticsByOrder ImmutableSortedDictionary[
            int32,
            ImmutableArray[Diagnostic]
        ].Builder = ImmutableSortedDictionary.CreateBuilder[int32, ImmutableArray[Diagnostic]]()
        internal let SynthesisMembers HashSet[FunctionSymbol] = HashSet[FunctionSymbol](
            ReferenceEqualityComparer.Instance
        )
        internal var HasNullableSpecializationDuplicates bool

        internal func RecordMember(
            function FunctionSymbol,
            kind MemberBindKind,
            bodyDiagnostics ImmutableArray[Diagnostic],
            synthesized bool,
            owner StructSymbol? = nil,
            constructor ConstructorSymbol? = nil,
            property PropertySymbol? = nil,
            ev EventSymbol? = nil,
            isInferredRichAnonymousReturn bool = false
        ) {
            let order = nextOrder
            nextOrder++
            Descriptors[function] = MemberBindDescriptor(
                function,
                kind,
                order,
                owner,
                constructor,
                property,
                ev,
                isInferredRichAnonymousReturn
            )
            if !bodyDiagnostics.IsDefaultOrEmpty {
                BodyDiagnosticsByOrder[order] = bodyDiagnostics
                if function.NullableSequenceSpecialization != NullableSequenceSpecializationKind.None {
                    HasNullableSpecializationDuplicates = true
                }
            }
            if synthesized {
                SynthesisMembers.Add(function)
            }
        }

        internal func RecordFixedPhaseDiagnostics(slice ImmutableArray[Diagnostic]) {
            let order = nextOrder
            nextOrder++
            if !slice.IsDefaultOrEmpty {
                FixedPhaseDiagnosticsByOrder[order] = slice
            }
        }

        internal func Build(
            topLevelDiagnostics ImmutableArray[Diagnostic],
            nativeDiagnostics ImmutableArray[Diagnostic],
            hasAnySuspendingFunction bool,
            suspensionDiagnostics ImmutableArray[Diagnostic],
            rendezvousPerBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            managedRefPerBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            managedRefNonBody List[Diagnostic],
            refStructPerBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            refStructNonBody List[Diagnostic],
            compilerFeatureDeclDiagnostics ImmutableArray[Diagnostic],
            recordedBodyFailedCalls ConcurrentDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]]?,
            hasRequiredConstructorPathCheck bool,
            callEffects CallEffectDependencySnapshot,
            receiverPerBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]
        ) IncrementalDeltaSnapshot? {
            if !TryBuildAnalyzerMap(rendezvousPerBody, out var rendezvousDiags) ||
                !TryBuildAnalyzerMap(managedRefPerBody, out var managedRefDiags) ||
                !TryBuildAnalyzerMap(refStructPerBody, out var refStructDiags) {
                return nil
            }
            let nonEmptyFailedCalls = ImmutableDictionary
                .CreateBuilder[FunctionSymbol, ImmutableArray[BoundErrorExpression]](ReferenceEqualityComparer.Instance)
            if recordedBodyFailedCalls != nil {
                for pair in recordedBodyFailedCalls {
                    if !pair.Value.IsDefaultOrEmpty {
                        nonEmptyFailedCalls[pair.Key] = pair.Value
                    }
                }
            }
            let synthesisMembers = if SynthesisMembers.Count == 0 {
                ImmutableHashSet[FunctionSymbol].Empty.WithComparer(ReferenceEqualityComparer.Instance)
            } else {
                ImmutableHashSet.CreateRange[FunctionSymbol](ReferenceEqualityComparer.Instance, SynthesisMembers)
            }
            return IncrementalDeltaSnapshot(
                Descriptors,
                BodyDiagnosticsByOrder.ToImmutable(),
                FixedPhaseDiagnosticsByOrder.ToImmutable(),
                topLevelDiagnostics,
                nativeDiagnostics,
                hasAnySuspendingFunction,
                suspensionDiagnostics,
                rendezvousDiags,
                managedRefDiags,
                managedRefNonBody.ToImmutableArray(),
                refStructDiags,
                refStructNonBody.ToImmutableArray(),
                compilerFeatureDeclDiagnostics,
                synthesisMembers,
                nonEmptyFailedCalls.ToImmutable(),
                HasNullableSpecializationDuplicates,
                hasRequiredConstructorPathCheck,
                callEffects,
                receiverPerBody.ToImmutableDictionary(ReferenceEqualityComparer.Instance)
            )
        }

        private func TryBuildAnalyzerMap(
            perBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            out result ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]]
        ) bool {
            if perBody.Count == 0 {
                result = ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]].Empty.WithComparers(
                    ReferenceEqualityComparer.Instance
                )
                return true
            }
            let builder = ImmutableDictionary.CreateBuilder[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            for pair in perBody {
                if pair.Value.IsDefaultOrEmpty {
                    continue
                }
                if !Descriptors.ContainsKey(pair.Key) {
                    result = ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]].Empty
                    return false
                }
                builder[pair.Key] = pair.Value
            }
            result = builder.ToImmutable()
            return true
        }
    }

    shared {
        /// Snapshots the body spans of [`tree`](paramref)'s body functions before an in-place repoint (#6426).
        internal func SnapshotPrefixBodySpans(
            globalScope BoundGlobalScope?,
            tree SyntaxTree,
            overlay SymbolMemberOverlay?,
            program BoundProgram?
        ) Dictionary[FunctionSymbol, TextSpan]? {
            if globalScope == nil || program == nil {
                return nil
            }
            let delta = program.DeltaSnapshot
            if delta == nil {
                return nil
            }
            let treeMembers = globalScope.GetTreeMembers(tree)
            let spans = Dictionary[FunctionSymbol, TextSpan](
                treeMembers.BodyFunctions.Length,
                ReferenceEqualityComparer.Instance
            )
            using let overlayScope = SymbolMemberOverlayContext.Enter(overlay)
            for member in treeMembers.BodyFunctions {
                if !delta.Descriptors.TryGetValue(member, out var descriptor) {
                    return nil
                }
                if descriptor.GetCurrentBodySyntax() is {} body {
                    spans[member] = body.Span
                }
            }
            return spans
        }

        /// Computes the minimal set of dirty body functions inside an edited prefix tree (#6426, #6442).
        /// Returns `null` if exact per-member filtering cannot be applied safely.
        internal func ComputeDirtyPrefixMembers(
            globalScope BoundGlobalScope,
            previousTree SyntaxTree,
            newTree SyntaxTree,
            previousBodySpans Dictionary[FunctionSymbol, TextSpan]?,
            newOverlay SymbolMemberOverlay?,
            previousProgram BoundProgram?,
            recordMemberGroups bool,
            out relocatedDiagnostics ImmutableArray[RelocatedMemberDiagnostics]
        ) ImmutableHashSet[FunctionSymbol]? {
            relocatedDiagnostics = ImmutableArray[RelocatedMemberDiagnostics].Empty
            if previousProgram == nil || previousBodySpans == nil {
                return nil
            }
            let prevDelta = previousProgram.DeltaSnapshot
            if prevDelta == nil {
                return nil
            }
            if previousTree.Text == nil || newTree.Text == nil {
                return nil
            }
            let treeMembers = globalScope.GetTreeMembers(newTree)
            let prevCut = previousTree.Prefix
            let newCut = newTree.Prefix
            let sameSourceText = object.ReferenceEquals(previousTree.Text, newTree.Text)
            if !treeMembers.StaticInitializerStructs.IsDefaultOrEmpty {
                if !StaticInitializersUnchanged(previousTree, newTree, prevCut, newCut, sameSourceText, prevDelta) {
                    return nil
                }
            }
            let canRelocateUnchangedDiagnostics = newCut == nil ||
                (
                    newCut.Remainder == PrefixRemainder.KeepDeclarations &&
                        !newCut.LaterDeclarationsPossible &&
                        !newCut.LaterOverloadsPossible
                )
            let dirty = ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
            var relocatedBuilder ImmutableArray[RelocatedMemberDiagnostics].Builder? = nil

            using let overlayScope = SymbolMemberOverlayContext.Enter(newOverlay)
            for member in treeMembers.BodyFunctions {
                if !prevDelta.Descriptors.TryGetValue(member, out var descriptor) {
                    return nil
                }
                let newBody = descriptor.GetCurrentBodySyntax()
                if !previousBodySpans.TryGetValue(member, out var prevSpan) ||
                    newBody == nil ||
                    !previousProgram.Functions.ContainsKey(member) {
                    dirty.Add(member)
                    continue
                }
                // Always rebind any body that is open at either the previous or current cut so semantic
                // queries, open constructs, scope lookups, and provisional-call tracking bind fresh.
                if IsSpanTouchedByCut(prevSpan, prevCut) || IsOpenOrTouchedByCut(newBody, newCut) {
                    dirty.Add(member)
                    continue
                }
                // Compare body text directly without allocating substrings.
                if !HaveSameBodyText(previousTree.Text, prevSpan, newTree.Text, newBody.Span, sameSourceText) {
                    dirty.Add(member)
                    continue
                }
                // If this unchanged member produced any diagnostic in the previous program, reuse is only
                // sound when the SourceText reference and exact span are identical, or when every cached
                // diagnostic relocates cleanly to the shifted span in newTree.Text (#6442).
                let sameTextAndSpan = sameSourceText &&
                    prevSpan.Start == newBody.Span.Start &&
                    prevSpan.Length == newBody.Span.Length
                if !sameTextAndSpan && prevDelta.MemberHasAnyDiagnostic(member) {
                    if canRelocateUnchangedDiagnostics &&
                        TryBuildRelocatedMemberDiagnostics(
                            member,
                            descriptor,
                            prevDelta,
                            previousTree.Text,
                            newTree.Text,
                            prevSpan,
                            newBody.Span,
                            out var relocated
                        ) &&
                        relocated != nil {
                        relocatedBuilder ??= ImmutableArray.CreateBuilder[RelocatedMemberDiagnostics]()
                        relocatedBuilder.Add(relocated)
                    } else {
                        dirty.Add(member)
                        continue
                    }
                }
                if recordMemberGroups && !sameTextAndSpan && prevDelta.NonEmptyFailedCalls.ContainsKey(member) {
                    dirty.Add(member)
                    continue
                }
            }
            if relocatedBuilder != nil {
                relocatedDiagnostics = relocatedBuilder.ToImmutable()
            }
            return dirty.ToImmutable()
        }

        /// Computes the minimal set of dirty body functions across body-only fork tree pairs (#6442).
        /// Returns `null` if exact per-member filtering cannot be applied safely.
        internal func ComputeDirtyBodyOnlyMembers(
            forkScope BoundGlobalScope,
            oldTrees ImmutableArray[SyntaxTree],
            newTrees ImmutableArray[SyntaxTree],
            baseOverlay SymbolMemberOverlay?,
            newOverlay SymbolMemberOverlay?,
            baseProgram BoundProgram?,
            recordMemberGroups bool,
            out relocatedDiagnostics ImmutableArray[RelocatedMemberDiagnostics]
        ) ImmutableHashSet[FunctionSymbol]? {
            relocatedDiagnostics = ImmutableArray[RelocatedMemberDiagnostics].Empty
            if baseProgram == nil {
                return nil
            }
            let baseDelta = baseProgram.DeltaSnapshot
            if baseDelta == nil {
                return nil
            }
            let dirty = ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
            var relocatedBuilder ImmutableArray[RelocatedMemberDiagnostics].Builder? = nil

            for var i = 0; i < oldTrees.Length; i++ {
                let oldTree = oldTrees[i]
                let newTree = newTrees[i]
                if oldTree.Text == nil || newTree.Text == nil {
                    return nil
                }
                let treeMembers = forkScope.GetTreeMembers(newTree)
                let sameSourceText = object.ReferenceEquals(oldTree.Text, newTree.Text)
                if !treeMembers.StaticInitializerStructs.IsDefaultOrEmpty {
                    if !StaticInitializersUnchanged(oldTree, newTree, nil, nil, sameSourceText, baseDelta) {
                        return nil
                    }
                }
                let prevSpans = Dictionary[FunctionSymbol, TextSpan](
                    treeMembers.BodyFunctions.Length,
                    ReferenceEqualityComparer.Instance
                )
                using let baseOverlayScope = SymbolMemberOverlayContext.Enter(baseOverlay)
                for member in treeMembers.BodyFunctions {
                    if !baseDelta.Descriptors.TryGetValue(member, out var descriptor) {
                        return nil
                    }
                    if descriptor.GetCurrentBodySyntax() is {} oldBody {
                        prevSpans[member] = oldBody.Span
                    }
                }
                baseOverlayScope.Dispose()

                using let newOverlayScope = SymbolMemberOverlayContext.Enter(newOverlay)
                for member in treeMembers.BodyFunctions {
                    let descriptor = baseDelta.Descriptors[member]
                    let newBody = descriptor.GetCurrentBodySyntax()
                    if !prevSpans.TryGetValue(member, out var prevSpan) ||
                        newBody == nil ||
                        !baseProgram.Functions.ContainsKey(member) {
                        dirty.Add(member)
                        continue
                    }
                    if !HaveSameBodyText(oldTree.Text, prevSpan, newTree.Text, newBody.Span, sameSourceText) {
                        dirty.Add(member)
                        continue
                    }
                    let sameTextAndSpan = sameSourceText &&
                        prevSpan.Start == newBody.Span.Start &&
                        prevSpan.Length == newBody.Span.Length
                    if !sameTextAndSpan && baseDelta.MemberHasAnyDiagnostic(member) {
                        if TryBuildRelocatedMemberDiagnostics(
                            member,
                            descriptor,
                            baseDelta,
                            oldTree.Text,
                            newTree.Text,
                            prevSpan,
                            newBody.Span,
                            out var relocated
                        ) &&
                            relocated != nil {
                            relocatedBuilder ??= ImmutableArray.CreateBuilder[RelocatedMemberDiagnostics]()
                            relocatedBuilder.Add(relocated)
                        } else {
                            dirty.Add(member)
                            continue
                        }
                    }
                    if recordMemberGroups && !sameTextAndSpan && baseDelta.NonEmptyFailedCalls.ContainsKey(member) {
                        dirty.Add(member)
                        continue
                    }
                }
            }
            if relocatedBuilder != nil {
                relocatedDiagnostics = relocatedBuilder.ToImmutable()
            }
            return dirty.ToImmutable()
        }

        private func TryBuildRelocatedMemberDiagnostics(
            member FunctionSymbol,
            descriptor MemberBindDescriptor,
            prevDelta IncrementalDeltaSnapshot,
            oldText SourceText,
            newText SourceText,
            oldSpan TextSpan,
            newSpan TextSpan,
            out relocated RelocatedMemberDiagnostics?
        ) bool {
            relocated = nil
            let delta = newSpan.Start - oldSpan.Start
            let mapSpan = (span TextSpan) -> {
                if span.Start >= oldSpan.Start && span.End <= oldSpan.End {
                    return cast[TextSpan?](TextSpan(span.Start + delta, span.Length))
                }
                return default(TextSpan?)
            }
            var bodyDiags = ImmutableArray[Diagnostic].Empty
            var hasBody = false
            if prevDelta.BodyDiagnosticsByOrder.TryGetValue(descriptor.OrderIndex, out var prevBodyDiags) {
                if !TryRelocateMemberDiagnosticArray(prevBodyDiags, oldText, newText, mapSpan, out bodyDiags) {
                    return false
                }
                hasBody = true
            }
            var rvDiags = ImmutableArray[Diagnostic].Empty
            var hasRv = false
            if prevDelta.RendezvousDiagnostics.TryGetValue(member, out var prevRvDiags) {
                if !TryRelocateMemberDiagnosticArray(prevRvDiags, oldText, newText, mapSpan, out rvDiags) {
                    return false
                }
                hasRv = true
            }
            var mrDiags = ImmutableArray[Diagnostic].Empty
            var hasMr = false
            if prevDelta.ManagedRefBodyDiagnostics.TryGetValue(member, out var prevMrDiags) {
                if !TryRelocateMemberDiagnosticArray(prevMrDiags, oldText, newText, mapSpan, out mrDiags) {
                    return false
                }
                hasMr = true
            }
            var rsDiags = ImmutableArray[Diagnostic].Empty
            var hasRs = false
            if prevDelta.RefStructBodyDiagnostics.TryGetValue(member, out var prevRsDiags) {
                if !TryRelocateMemberDiagnosticArray(prevRsDiags, oldText, newText, mapSpan, out rsDiags) {
                    return false
                }
                hasRs = true
            }
            if !hasBody && !hasRv && !hasMr && !hasRs {
                return false
            }
            relocated = RelocatedMemberDiagnostics(
                member,
                descriptor.OrderIndex,
                bodyDiags,
                hasBody,
                rvDiags,
                hasRv,
                mrDiags,
                hasMr,
                rsDiags,
                hasRs
            )
            return true
        }

        private func TryRelocateMemberDiagnosticArray(
            diagnostics ImmutableArray[Diagnostic],
            oldText SourceText,
            newText SourceText,
            mapSpan(TextSpan) -> TextSpan?,
            out relocated ImmutableArray[Diagnostic]
        ) bool {
            let builder = ImmutableArray.CreateBuilder[Diagnostic](diagnostics.Length)
            for d in diagnostics {
                if d.PrefixFinality != DiagnosticFinality.Final {
                    relocated = ImmutableArray[Diagnostic].Empty
                    return false
                }
                if !IncrementalForkPlanner.TryRelocateDiagnostic(d, oldText, newText, mapSpan, out var moved) ||
                    moved == nil {
                    relocated = ImmutableArray[Diagnostic].Empty
                    return false
                }
                builder.Add(moved)
            }
            relocated = builder.MoveToImmutable()
            return true
        }

        private func StaticInitializersUnchanged(
            previousTree SyntaxTree,
            newTree SyntaxTree,
            prevCut PrefixCut?,
            newCut PrefixCut?,
            sameSourceText bool,
            prevDelta IncrementalDeltaSnapshot
        ) bool {
            let prevBlocks = SyntaxTreeDeclarationScan.Get(previousTree).StaticInitializers
            let newBlocks = SyntaxTreeDeclarationScan.Get(newTree).StaticInitializers
            if prevBlocks.Count != newBlocks.Count {
                return false
            }
            for var i = 0; i < prevBlocks.Count; i++ {
                let prevBody = prevBlocks[i].Body
                let newBody = newBlocks[i].Body
                if prevBody == nil || newBody == nil {
                    if prevBody != nil || newBody != nil {
                        return false
                    }
                    continue
                }
                if IsOpenOrTouchedByCut(prevBody, prevCut) || IsOpenOrTouchedByCut(newBody, newCut) {
                    return false
                }
                if !HaveSameBodyText(previousTree.Text, prevBody.Span, newTree.Text, newBody.Span, sameSourceText) {
                    return false
                }
                if (!sameSourceText || prevBody.Span.Start != newBody.Span.Start) &&
                    !prevDelta.FixedPhaseDiagnosticsByOrder.IsEmpty {
                    return false
                }
            }
            return true
        }

        private func IsSpanTouchedByCut(span TextSpan, cut PrefixCut?) bool {
            if cut == nil {
                return false
            }
            return span.End == cut.Cut || (span.Start <= cut.Cut && cut.Cut <= span.End)
        }

        private func IsOpenOrTouchedByCut(body StatementSyntax, cut PrefixCut?) bool {
            if cut == nil {
                return false
            }
            let span = body.Span
            if span.End == cut.Cut || (span.Start <= cut.Cut && cut.Cut <= span.End) {
                return true
            }
            return PrefixBindingContext.IsOpen(body)
        }

        private func HaveSameBodyText(
            leftText SourceText,
            leftSpan TextSpan,
            rightText SourceText,
            rightSpan TextSpan,
            sameText bool
        ) bool {
            if leftSpan.Length != rightSpan.Length {
                return false
            }
            if sameText && leftSpan.Start == rightSpan.Start {
                return true
            }
            let len = leftSpan.Length
            let leftStart = leftSpan.Start
            let rightStart = rightSpan.Start
            for var i = 0; i < len; i++ {
                if leftText[leftStart + i] != rightText[rightStart + i] {
                    return false
                }
            }
            return true
        }

        /// Fast O(dirty members) body-only delta bind over [`bodyOptions`](paramref)'s base program (#6426).
        /// Returns `null` when any precondition fails so (cref:BindProgram) seamlessly runs the full bind.
        /// When non-null, [`expandedFallbackDirty`](paramref) carries additional callers invalidated by
        /// cross-body effect/narrowing changes (or empty to disable body reuse conservatively) so any
        /// fallback pass still rebinds affected callers.
        internal func TryBindProgramDelta(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            bodyOptions BodyBindingOptions,
            workBudget CompilationWorkBudget?,
            out expandedFallbackDirty ImmutableHashSet[FunctionSymbol]?
        ) BoundProgram? {
            expandedFallbackDirty = nil
            if !bodyOptions.IsBodyOnlyDelta {
                return nil
            }
            let conservativeDisableReuse = ImmutableHashSet[FunctionSymbol].Empty.WithComparer(
                ReferenceEqualityComparer.Instance
            )
            let baseProgram = bodyOptions.BaseProgram
            let baseDelta = baseProgram?.DeltaSnapshot
            // Before dependency expansion completes, any early bailout on a body-only delta whose
            // prior program has unknown or non-empty cross-body dependencies must disable body reuse
            // in the fallback pass so callers cannot retain obsolete narrowing (#6426). Otherwise,
            // seed fallback invalidation with relocated-diagnostic members so an early return before
            // dependency expansion still rebinds them onto the new SourceText and shifted spans (#6442).
            let needsConservativeFallback = baseDelta == nil || !baseDelta.CallEffects.IsEmpty
            if needsConservativeFallback {
                expandedFallbackDirty = conservativeDisableReuse
            } else if !bodyOptions.RelocatedBodyDiagnostics.IsDefaultOrEmpty {
                let relocatedDirty = ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                for rel in bodyOptions.RelocatedBodyDiagnostics {
                    relocatedDirty.Add(rel.Member)
                }
                expandedFallbackDirty = relocatedDirty.ToImmutable()
            }
            if globalScope.HasNativeProtocols || baseProgram == nil || baseDelta == nil {
                return nil
            }
            if baseDelta.HasNullableSpecializationDuplicates ||
                !baseDelta.FixedPhaseDiagnosticsByOrder.IsEmpty ||
                !baseDelta.SuspensionDiagnostics.IsDefaultOrEmpty ||
                !baseDelta.ManagedRefNonBodyDiagnostics.IsDefaultOrEmpty ||
                !baseDelta.RefStructNonBodyDiagnostics.IsDefaultOrEmpty ||
                !baseDelta.CompilerFeatureDeclDiagnostics.IsDefaultOrEmpty ||
                !baseDelta.NativeDiagnostics.IsDefaultOrEmpty ||
                !baseDelta.TopLevelDiagnostics.IsDefaultOrEmpty {
                return nil
            }
            if CallCandidateRecorder.IsEnabled && !baseProgram.RecordedMemberGroups {
                return nil
            }
            // Collect the exact set of dirty members to rebind.
            let dirtyList = List[MemberBindDescriptor]()
            let dirtySet = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            if bodyOptions.DirtyMembersOnly {
                if bodyOptions.DirtyMembers is {} dirtyMembersOnlySet {
                    var e = dirtyMembersOnlySet.GetEnumerator()
                    while e.MoveNext() {
                        let member = e.Current
                        if dirtySet.Add(member) {
                            if !baseDelta.Descriptors.TryGetValue(member, out var descriptor) {
                                return nil
                            }
                            dirtyList.Add(descriptor)
                        }
                    }
                }
            } else {
                if bodyOptions.DirtyTrees is {} dirtyTreeSet {
                    var e = dirtyTreeSet.GetEnumerator()
                    while e.MoveNext() {
                        let dirtyTree = e.Current
                        let members = globalScope.GetTreeMembers(dirtyTree)
                        if !members.StaticInitializerStructs.IsDefaultOrEmpty {
                            return nil
                        }
                        for member in members.BodyFunctions {
                            if dirtySet.Add(member) {
                                if !baseDelta.Descriptors.TryGetValue(member, out var descriptor) {
                                    return nil
                                }
                                dirtyList.Add(descriptor)
                            }
                        }
                    }
                }
                if bodyOptions.DirtyMembers is {} dirtyMemberSet {
                    var e = dirtyMemberSet.GetEnumerator()
                    while e.MoveNext() {
                        let member = e.Current
                        if dirtySet.Add(member) {
                            if !baseDelta.Descriptors.TryGetValue(member, out var descriptor) {
                                return nil
                            }
                            dirtyList.Add(descriptor)
                        }
                    }
                }
            }

            let parentScope = CreateBodyPassScope(
                globalScope,
                references,
                bodyOptions,
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: false
            )

            // Attach the recorder BEFORE dependency probing so newly discovered callee edges (e.g.
            // `Touch` starting to call a pure `Leaf` without changing `Touch`'s summary) are retained
            // in the updated snapshot (#6426).
            let deltaCallEffectRecorder = CallEffectQueryRecorder()
            parentScope.GetBindingServices().CallEffectQueryRecorder = deltaCallEffectRecorder

            // Expand cross-body effect/narrowing/return-proof/callable-field dependents BEFORE checking
            // synthesis/delta bailouts so any fallback full pass still rebinds invalidated callers (#6426).
            let initialDirtyCount = dirtyList.Count
            let refreshedSummaries = Dictionary[FunctionSymbol, CallEffectSlotSnapshot](
                ReferenceEqualityComparer.Instance
            )
            let refreshedWrittenFields = Dictionary[string, bool](StringComparer.Ordinal)
            let refreshedNonNullReturns = Dictionary[FunctionSymbol, bool](ReferenceEqualityComparer.Instance)
            if !TryExpandDirtyListForCallEffectChanges(
                parentScope,
                baseDelta,
                dirtyList,
                dirtySet,
                refreshedSummaries,
                refreshedWrittenFields,
                refreshedNonNullReturns
            ) {
                expandedFallbackDirty = conservativeDisableReuse
                return nil
            }
            if dirtyList.Count > initialDirtyCount || !bodyOptions.RelocatedBodyDiagnostics.IsDefaultOrEmpty {
                let addedBuilder = ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                for var i = initialDirtyCount; i < dirtyList.Count; i++ {
                    addedBuilder.Add(dirtyList[i].Function)
                }
                if !bodyOptions.RelocatedBodyDiagnostics.IsDefaultOrEmpty {
                    for rel in bodyOptions.RelocatedBodyDiagnostics {
                        addedBuilder.Add(rel.Member)
                    }
                }
                expandedFallbackDirty = addedBuilder.ToImmutable()
            } else {
                expandedFallbackDirty = nil
            }

            // Sort dirty members in deterministic bind order.
            dirtyList.Sort((a MemberBindDescriptor, b MemberBindDescriptor) -> a.OrderIndex.CompareTo(b.OrderIndex))

            for descriptor in dirtyList {
                // Declaration-initializer diagnostics may have been seeded from a body that is now edited.
                if baseDelta.BodyDiagnosticsByOrder.TryGetValue(descriptor.OrderIndex, out var previousDiagnostics) &&
                    previousDiagnostics.Any(
                        (d Diagnostic) -> d.Id == DiagnosticDescriptors.RequiredMemberNotInitialized.Id
                    ) {
                    return nil
                }
                if descriptor.IsInferredRichAnonymousReturn ||
                    baseDelta.SynthesisMembers.Contains(descriptor.Function) ||
                    (
                        baseDelta.HasRequiredConstructorPathCheck &&
                            descriptor.Kind == MemberBindKind.ExplicitConstructor
                    ) {
                    return nil
                }
            }

            let anonCache = parentScope.GetAnonymousTypeCache()
            let refDelCache = parentScope.GetSynthesizedRefDelegateCache()
            let adapterReg = parentScope.GetStructuralAdapterRegistry()
            let anonBefore = anonCache.Symbols.Count
            let refDelBefore = refDelCache.Symbols.Count
            let adapterBefore = adapterReg.Types.Count + adapterReg.MethodBodies.Count

            let reboundBodies = List[KeyValuePair[FunctionSymbol, BoundBlockStatement]](dirtyList.Count)
            let updatedBodyDiags = List[KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]]](dirtyList.Count)
            let updatedBodyFailedCalls = List[KeyValuePair[FunctionSymbol, ImmutableArray[BoundErrorExpression]]](
                dirtyList.Count
            )
            let bodyDiagsByOrderBuilder = baseDelta.BodyDiagnosticsByOrder.ToBuilder()
            let nonEmptyFailedCallsBuilder = baseDelta.NonEmptyFailedCalls.ToBuilder()
            let dirtyOrderByFunction = Dictionary[FunctionSymbol, int32](
                dirtyList.Count,
                ReferenceEqualityComparer.Instance
            )
            let dirtyDiagsByFunction = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                dirtyList.Count,
                ReferenceEqualityComparer.Instance
            )
            var dirtyReportedCompilerFeature = false

            for descriptor in dirtyList {
                let member = descriptor.Function
                if member.NullableSequenceSpecialization != NullableSequenceSpecializationKind.None {
                    return nil
                }
                let bodySyntax = descriptor.GetCurrentBodySyntax()
                if bodySyntax == nil {
                    return nil
                }
                if (
                    descriptor.Kind == MemberBindKind.TopLevelFunction ||
                        descriptor.Kind == MemberBindKind.StructMethod ||
                        descriptor.Kind == MemberBindKind.StructStaticMethod
                ) &&
                    HasInferredRichAnonymousReturn(member, parentScope) {
                    return nil
                }
                if descriptor.Kind == MemberBindKind.StructMethod &&
                    descriptor.Owner != nil &&
                    parentScope.GetLatestRichAnonymousObjectPlans().TryGetValue(descriptor.Owner!!, out var richPlan) &&
                    richPlan.MethodBodies.ContainsKey(member) {
                    return nil
                }

                let (packageName, blockSyntax, owner, allPathsReturnLocation, convenienceCtor) = ResolveMemberBindArgs(
                    descriptor,
                    bodySyntax
                )
                let previousPackage = parentScope.SetCurrentDeclaringPackage(packageName)
                let previousTree = parentScope.SetCurrentReferencingSyntaxTree(bodySyntax.SyntaxTree)
                var bindResult BodyBindResult
                var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
                try {
                    let bodyFailedCalls = CallCandidateRecorder.BeginBody()
                    try {
                        bindResult = BindAndLowerMemberBody(
                            parentScope,
                            member,
                            bodySyntax,
                            blockSyntax,
                            owner,
                            allPathsReturnLocation,
                            convenienceCtor
                        )
                    } finally {
                        recordedFailedCalls = CallCandidateRecorder.EndBody(bodyFailedCalls)
                    }
                } finally {
                    parentScope.SetCurrentDeclaringPackage(previousPackage)
                    parentScope.SetCurrentReferencingSyntaxTree(previousTree)
                }

                // If binding this dirty body synthesized any anonymous type, ref-kind delegate, or structural
                // adapter, fall back to a full bind so ordinals and emitted metadata stay byte-identical.
                if anonCache.Symbols.Count > anonBefore ||
                    refDelCache.Symbols.Count > refDelBefore ||
                    adapterReg.Types.Count +
                    adapterReg.MethodBodies.Count > adapterBefore {
                    return nil
                }

                if bindResult.Diagnostics.Any(
                    (d Diagnostic) -> d.Id == DiagnosticDescriptors.RequiredMemberNotInitialized.Id
                ) {
                    return nil
                }
                SyntaxAnchoringWalker.Anchor(bindResult.Body, member.Declaration)
                reboundBodies.Add(KeyValuePair[FunctionSymbol, BoundBlockStatement](member, bindResult.Body))
                updatedBodyDiags.Add(
                    KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]](member, bindResult.Diagnostics)
                )
                dirtyOrderByFunction[member] = descriptor.OrderIndex
                dirtyDiagsByFunction[member] = bindResult.Diagnostics
                if bindResult.Diagnostics.IsEmpty {
                    bodyDiagsByOrderBuilder.Remove(descriptor.OrderIndex)
                } else {
                    bodyDiagsByOrderBuilder[descriptor.OrderIndex] = bindResult.Diagnostics
                    for d in bindResult.Diagnostics {
                        if d.Id == DiagnosticDescriptors.UnsupportedCompilerFeatureRequired.Id {
                            dirtyReportedCompilerFeature = true
                        }
                    }
                }
                if CallCandidateRecorder.IsEnabled {
                    updatedBodyFailedCalls.Add(
                        KeyValuePair[FunctionSymbol, ImmutableArray[BoundErrorExpression]](member, recordedFailedCalls)
                    )
                    if recordedFailedCalls.IsDefaultOrEmpty {
                        nonEmptyFailedCallsBuilder.Remove(member)
                    } else {
                        nonEmptyFailedCallsBuilder[member] = recordedFailedCalls
                    }
                }
                if bodyOptions.Cache != nil && !bodyOptions.IsFork {
                    bodyOptions.Cache.Store(
                        member,
                        bodySyntax,
                        bindResult.Body,
                        bindResult.Diagnostics,
                        recordedFailedCalls
                    )
                }
            }

            // Run incremental whole-program analyses only on the rebound bodies.
            let deltaSuspensionDiags = ImmutableArray.CreateBuilder[Diagnostic]()
            let inferenceBinders = Dictionary[FunctionSymbol, Binder]()
            if !SuspensionInference.TryRunDelta(
                reboundBodies,
                globalScope.EntryPoint,
                parentScope.References,
                baseDelta.HasAnySuspendingFunction,
                deltaSuspensionDiags,
                (container FunctionSymbol, group BoundMethodGroupExpression) -> {
                    if !inferenceBinders.TryGetValue(container, out var inferenceBinder) {
                        inferenceBinder = Binder(parentScope, container)
                        inferenceBinders.Add(container, inferenceBinder)
                    }
                    return inferenceBinder.Lambdas.CreateUserMethodGroupAdapter(group)
                },
                out var postSuspensionReboundBodies
            ) {
                return nil
            }
            if deltaSuspensionDiags.Count > 0 {
                // Any suspension diagnostic in a rebound body is rare; run full bind to keep exact ordering.
                return nil
            }

            // RendezvousBatchAnalyzer (per-body pure).
            let rendezvousBuilder = baseDelta.RendezvousDiagnostics.ToBuilder()
            for (member, body) in postSuspensionReboundBodies {
                let rvDiags = RendezvousBatchAnalyzer.AnalyzeBody(body)
                if rvDiags.IsDefaultOrEmpty {
                    rendezvousBuilder.Remove(member)
                } else {
                    rendezvousBuilder[member] = rvDiags
                }
            }

            // ManagedReferenceSafetyAnalyzer (per-body on dirty members).
            let managedRefBuilder = baseDelta.ManagedRefBodyDiagnostics.ToBuilder()
            let dirtyManagedRef = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](
                ReferenceEqualityComparer.Instance
            )
            ManagedReferenceSafetyAnalyzer.AnalyzeDeltaBodies(postSuspensionReboundBodies, dirtyManagedRef)
            if dirtyManagedRef.Count > 0 && !baseDelta.ManagedRefBodyDiagnostics.IsEmpty {
                // Fall back when both unchanged and dirty bodies report managed-ref diagnostics to avoid any
                // cross-function initializer deduplication drift.
                return nil
            }
            for (member, _) in postSuspensionReboundBodies {
                if dirtyManagedRef.TryGetValue(member, out var mDiags) && !mDiags.IsDefaultOrEmpty {
                    managedRefBuilder[member] = mDiags
                } else {
                    managedRefBuilder.Remove(member)
                }
            }

            // RefStructAsyncLivenessAnalyzer (per-body on dirty members).
            let refStructBuilder = baseDelta.RefStructBodyDiagnostics.ToBuilder()
            for (member, body) in postSuspensionReboundBodies {
                let existingForMember = dirtyDiagsByFunction[member]
                let livenessDiags = RefStructAsyncLivenessAnalyzer.AnalyzeDeltaBody(
                    member,
                    body,
                    existingForMember,
                    parentScope.References
                )
                if livenessDiags.IsDefaultOrEmpty {
                    refStructBuilder.Remove(member)
                } else {
                    refStructBuilder[member] = livenessDiags
                }
            }

            // CompilerFeatureRequiredAnalyzer declaration initializers: if a dirty body reported
            // UnsupportedCompilerFeatureRequired at a location that also exists in decl initializers, fall back.
            if dirtyReportedCompilerFeature && !baseDelta.CompilerFeatureDeclDiagnostics.IsDefaultOrEmpty {
                return nil
            }

            // Replay unchanged members' failed calls when CallCandidateRecorder is enabled.
            if CallCandidateRecorder.IsEnabled && !baseDelta.NonEmptyFailedCalls.IsEmpty {
                for pair in baseDelta.NonEmptyFailedCalls {
                    if !dirtySet.Contains(pair.Key) {
                        CallCandidateRecorder.ReplayFailedCalls(pair.Value)
                    }
                }
            }

            // Apply relocated cached diagnostics for unchanged members whose spans shifted cleanly (#6442).
            if !bodyOptions.RelocatedBodyDiagnostics.IsDefaultOrEmpty {
                for rel in bodyOptions.RelocatedBodyDiagnostics {
                    if dirtySet.Contains(rel.Member) {
                        continue
                    }
                    if rel.HasBodyDiagnostics {
                        bodyDiagsByOrderBuilder[rel.OrderIndex] = rel.BodyDiagnostics
                        updatedBodyDiags.Add(
                            KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]](rel.Member, rel.BodyDiagnostics)
                        )
                    }
                    if rel.HasRendezvousDiagnostics {
                        rendezvousBuilder[rel.Member] = rel.RendezvousDiagnostics
                    }
                    if rel.HasManagedRefDiagnostics {
                        managedRefBuilder[rel.Member] = rel.ManagedRefDiagnostics
                    }
                    if rel.HasRefStructDiagnostics {
                        refStructBuilder[rel.Member] = rel.RefStructDiagnostics
                    }
                }
            }

            let updatedBodyDiagsByOrder = bodyDiagsByOrderBuilder.ToImmutable()
            let updatedRendezvousDiags = rendezvousBuilder.ToImmutable()
            let updatedManagedRefDiags = managedRefBuilder.ToImmutable()
            let updatedRefStructDiags = refStructBuilder.ToImmutable()
            let updatedNonEmptyFailedCalls = nonEmptyFailedCallsBuilder.ToImmutable()

            let finalDiagnostics = AssembleDeltaDiagnostics(
                updatedBodyDiagsByOrder,
                baseDelta.FixedPhaseDiagnosticsByOrder,
                baseDelta.TopLevelDiagnostics,
                baseDelta.NativeDiagnostics,
                baseDelta.SuspensionDiagnostics,
                updatedRendezvousDiags,
                updatedManagedRefDiags,
                baseDelta.ManagedRefNonBodyDiagnostics,
                updatedRefStructDiags,
                baseDelta.RefStructNonBodyDiagnostics,
                baseDelta.CompilerFeatureDeclDiagnostics
            )

            let updatedFunctions = if postSuspensionReboundBodies.Count == 0 {
                baseProgram.Functions
            } else {
                baseProgram.Functions.SetItems(postSuspensionReboundBodies)
            }
            let receiverDiagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
            let updatedReceiverDiags = ReadonlyReceiverDiagnostics.AnalyzeDelta(
                baseProgram.Functions,
                updatedFunctions,
                postSuspensionReboundBodies,
                baseProgram.Statement,
                baseDelta.ReceiverBodyDiagnostics,
                receiverDiagnostics
            )
            // These warnings depend on other bodies. Rebind if analysis finds one on a reused, shifted tree.
            if bodyOptions.DirtyTrees is {} editedTrees &&
                receiverDiagnostics.Any(
                    d -> editedTrees.Any(
                        tree -> tree.Text.FileName == d.Location.Text?.FileName &&
                            !object.ReferenceEquals(tree.Text, d.Location.Text)
                    )
                ) {
                expandedFallbackDirty = conservativeDisableReuse
                return nil
            }
            let updatedBodyDiagnosticsMap = RootBackedReadOnlyDictionary[
                FunctionSymbol,
                ImmutableArray[Diagnostic]
            ].WithUpdates(baseProgram.BodyDiagnostics, updatedBodyDiags, ReferenceEqualityComparer.Instance)
            let updatedBodyFailedCallsMap = if CallCandidateRecorder.IsEnabled {
                RootBackedReadOnlyDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]].WithUpdates(
                    baseProgram.BodyFailedCalls,
                    updatedBodyFailedCalls,
                    ReferenceEqualityComparer.Instance
                )
            } else {
                default(IReadOnlyDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]]?)
            }

            let reusedCount = Math.Max(0, baseDelta.Descriptors.Count - dirtyList.Count)
            bodyOptions.ReuseCounter?.AddReused(reusedCount)
            bodyOptions.ReuseCounter?.AddRebound(dirtyList.Count)
            CompilationMeasurements.Count("bodies.delta-fast-path")
            if reusedCount > 0 {
                CompilationMeasurements.Count("bodies.cache-hits", int64(reusedCount))
                bodyOptions.Cache?.RecordExternalHits(int64(reusedCount))
            }

            let nextSnapshot = IncrementalDeltaSnapshot(
                baseDelta.Descriptors,
                updatedBodyDiagsByOrder,
                baseDelta.FixedPhaseDiagnosticsByOrder,
                baseDelta.TopLevelDiagnostics,
                baseDelta.NativeDiagnostics,
                baseDelta.HasAnySuspendingFunction,
                baseDelta.SuspensionDiagnostics,
                updatedRendezvousDiags,
                updatedManagedRefDiags,
                baseDelta.ManagedRefNonBodyDiagnostics,
                updatedRefStructDiags,
                baseDelta.RefStructNonBodyDiagnostics,
                baseDelta.CompilerFeatureDeclDiagnostics,
                baseDelta.SynthesisMembers,
                updatedNonEmptyFailedCalls,
                baseDelta.HasNullableSpecializationDuplicates,
                baseDelta.HasRequiredConstructorPathCheck,
                baseDelta.CallEffects.Merge(
                    refreshedSummaries,
                    refreshedWrittenFields,
                    refreshedNonNullReturns,
                    deltaCallEffectRecorder
                ),
                updatedReceiverDiags
            )

            // Sort directly from updatedFunctions without capturing baseProgram so superseded
            // BoundPrograms remain GC-eligible and shifted declaration spans sort identically to fresh binds.
            let lazyOrderedFactory = () -> BoundProgramOrder.SortFunctions(updatedFunctions)

            return BoundProgram(
                globalScope.Package,
                globalScope.Packages,
                finalDiagnostics.AddRange(receiverDiagnostics),
                updatedFunctions,
                globalScope.EntryPoint,
                baseProgram.Statement,
                baseProgram.Structs,
                baseProgram.Interfaces,
                baseProgram.Enums,
                baseProgram.Globals,
                baseProgram.Delegates
            ){
                OrderedFunctionsFactory = lazyOrderedFactory,
                BodyDiagnostics = updatedBodyDiagnosticsMap,
                InterceptionUseSites = RetainInterceptionUseSites(parentScope, updatedFunctions),
                BodyFailedCalls = updatedBodyFailedCallsMap,
                RecordedMemberGroups = CallCandidateRecorder.IsEnabled,
                BodyPassAnonymousTypeCache = baseProgram.BodyPassAnonymousTypeCache,
                BodyPassRefDelegateCache = baseProgram.BodyPassRefDelegateCache,
                DeltaSnapshot = nextSnapshot,
                Imports = globalScope.Imports,
                FriendAssemblies = globalScope.FriendAssemblies,
                AssemblyAttributes = globalScope.AssemblyAttributes,
                ModuleAttributes = globalScope.ModuleAttributes,
                ConsumerAssemblyName = parentScope.ConsumerAssemblyName,
                HasExplicitConsumerAssemblyName = parentScope.HasExplicitConsumerAssemblyName,
                NativeProtocols = baseProgram.NativeProtocols
            }
        }

        private func ResolveMemberBindArgs(descriptor MemberBindDescriptor, bodySyntax StatementSyntax)(
            PackageName string?,
            BlockSyntax BlockStatementSyntax?,
            Owner StructSymbol?,
            AllPathsReturnLocation TextLocation?,
            ConvenienceConstructor ConstructorSymbol?
        ) {
            let member = descriptor.Function
            switch descriptor.Kind {
                case MemberBindKind.TopLevelFunction {
                    let decl = member.Declaration!!
                    let retLoc = if member.Type != TypeSymbol.Void {
                        decl.Identifier.Location
                    } else {
                        default(TextLocation?)
                    }
                    return (member.Package?.Name, decl.Body, nil, retLoc, nil)
                }
                case MemberBindKind.StructMethod, MemberBindKind.StructStaticMethod {
                    let decl = member.Declaration!!
                    let retLoc = if member.Type != TypeSymbol.Void {
                        decl.Identifier.Location
                    } else {
                        default(TextLocation?)
                    }
                    return (
                        descriptor.Owner?.PackageName ?? member.Package?.Name,
                        decl.Body,
                        descriptor.Owner,
                        retLoc,
                        nil
                    )
                }
                case MemberBindKind.InterfaceMethod,
                MemberBindKind.InterfaceStaticMethod,
                MemberBindKind.InterfacePrivateMethod,
                MemberBindKind
                    .InterfaceStaticPrivateMethod {
                    let decl = member.Declaration!!
                    let retLoc = if member.Type != TypeSymbol.Void {
                        decl.Identifier.Location
                    } else {
                        default(TextLocation?)
                    }
                    return (member.Package?.Name, decl.Body, nil, retLoc, nil)
                }
                case MemberBindKind.InterfacePropertyGetter {
                    let block = cast[BlockStatementSyntax](bodySyntax)
                    return (member.Package?.Name, block, nil, block.OpenBraceToken.Location, nil)
                }
                case MemberBindKind.InterfacePropertySetter,
                MemberBindKind.InterfaceEventAdd,
                MemberBindKind
                    .InterfaceEventRemove {
                    let block = cast[BlockStatementSyntax](bodySyntax)
                    return (member.Package?.Name, block, nil, nil, nil)
                }
                case MemberBindKind.ExplicitConstructor {
                    let block = cast[BlockStatementSyntax](bodySyntax)
                    return (descriptor.Owner?.PackageName, block, descriptor.Owner, nil, descriptor.Constructor)
                }
                case MemberBindKind.Deinitializer {
                    return (descriptor.Owner?.PackageName, nil, descriptor.Owner, nil, nil)
                }
                case MemberBindKind.StructPropertyGetter, MemberBindKind.StructStaticPropertyGetter {
                    let block = cast[BlockStatementSyntax](bodySyntax)
                    return (descriptor.Owner?.PackageName, nil, descriptor.Owner, block.OpenBraceToken.Location, nil)
                }
                default {
                    return (descriptor.Owner?.PackageName, nil, descriptor.Owner, nil, nil)
                }
            }
        }

        /// Binds and anchors a single reused sibling member body on demand for SemanticModel queries (#6426).
        internal func BindSingleBodyForSemanticModel(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            program BoundProgram,
            member FunctionSymbol
        ) BoundBlockStatement? {
            if program.DeltaSnapshot is not{} delta || !delta.Descriptors.TryGetValue(member, out var descriptor) {
                return nil
            }
            let bodySyntax = descriptor.GetCurrentBodySyntax()
            if bodySyntax == nil {
                return nil
            }
            let parentScope = CreateBodyPassScope(
                globalScope,
                references,
                default(BodyBindingOptions),
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: true
            )
            // Seed with the bound program's synthesized type/delegate caches so on-demand sibling
            // rebinding resolves the exact same `<>AnonymousTypeN` / `<>RefDelegateN` symbols (#6426).
            if program.BodyPassAnonymousTypeCache is {} progAnonCache {
                parentScope.InstallAnonymousTypeCache(progAnonCache.CreateBodyPassCopy())
            }
            if program.BodyPassRefDelegateCache is {} progRefDelCache {
                parentScope.InstallSynthesizedRefDelegateCache(progRefDelCache.CreateSpeculativeCopy())
            }
            let (packageName, blockSyntax, owner, allPathsReturnLocation, convenienceCtor) = ResolveMemberBindArgs(
                descriptor,
                bodySyntax
            )
            let previousPackage = parentScope.SetCurrentDeclaringPackage(packageName)
            let previousTree = parentScope.SetCurrentReferencingSyntaxTree(bodySyntax.SyntaxTree)
            var result BodyBindResult
            try {
                result = BindAndLowerMemberBody(
                    parentScope,
                    member,
                    bodySyntax,
                    blockSyntax,
                    owner,
                    allPathsReturnLocation,
                    convenienceCtor
                )
            } finally {
                parentScope.SetCurrentDeclaringPackage(previousPackage)
                parentScope.SetCurrentReferencingSyntaxTree(previousTree)
            }
            SyntaxAnchoringWalker.Anchor(result.Body, member.Declaration)
            return result.Body
        }

        /// Binds a struct's `shared { init { ... } }` blocks on demand for SemanticModel queries (#6426)
        /// without mutating the compilation or symbol overlay.
        internal func BindStaticInitializersForSemanticModel(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            program BoundProgram,
            structSym StructSymbol
        ) ImmutableArray[BoundStatement] {
            let structDeclaration = structSym.Declaration
            let initBlocks = structDeclaration?.SharedBlock?.InitBlocks ??
                ImmutableArray[StaticInitializerBlockSyntax].Empty
            if structDeclaration == nil || initBlocks.IsDefaultOrEmpty || structSym.StaticInitializerFunction == nil {
                return ImmutableArray[BoundStatement].Empty
            }
            let context = structSym.StaticInitializerFunction!!
            let parentScope = CreateBodyPassScope(
                globalScope,
                references,
                default(BodyBindingOptions),
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: true
            )
            // Seed with the bound program's synthesized type/delegate caches so on-demand static-init
            // rebinding resolves the exact same `<>AnonymousTypeN` / `<>RefDelegateN` symbols (#6426).
            if program.BodyPassAnonymousTypeCache is {} progAnonCache {
                parentScope.InstallAnonymousTypeCache(progAnonCache.CreateBodyPassCopy())
            }
            if program.BodyPassRefDelegateCache is {} progRefDelCache {
                parentScope.InstallSynthesizedRefDelegateCache(progRefDelCache.CreateSpeculativeCopy())
            }
            let previousPackage = parentScope.SetCurrentDeclaringPackage(structSym.PackageName)
            let previousTree = parentScope.SetCurrentReferencingSyntaxTree(structDeclaration.SyntaxTree)
            try {
                let binder = Binder(parentScope, context)
                binder.binderCtx.FunctionContainsUserGotoOrLabel = initBlocks.Any(
                    (b StaticInitializerBlockSyntax) -> StatementBinder.ContainsUserGotoOrLabel(
                        b.Body,
                        binder.$scope.ConditionalCompilation
                    )
                )
                let staticInitBodies = initBlocks
                    .Select((b StaticInitializerBlockSyntax) -> cast[StatementSyntax](b.Body))
                    .ToImmutableArray()
                let boundBlocks = binder.statements.BindStatementList(
                    staticInitBodies,
                    (statement StatementSyntax) -> {
                        parentScope.SetCurrentReferencingSyntaxTree(statement.SyntaxTree)
                        return
                    },
                    isTopLevelOrStaticInitializer: true
                )
                binder.statements.FinalizeUserLabels()
                let combined = BoundBlockStatement(nil, boundBlocks)
                let lowered = Lowerer.Lower(combined, structSym, parentScope.References)
                return lowered.Statements
            } finally {
                parentScope.SetCurrentDeclaringPackage(previousPackage)
                parentScope.SetCurrentReferencingSyntaxTree(previousTree)
            }
        }

        /// Replays the compilation's path-ordered top-level statements on demand for SemanticModel
        /// queries (#6178) without mutating the compilation, global scope, preserved globals, or overlay.
        internal func BindTopLevelStatementsForSemanticModel(
            globalScope BoundGlobalScope,
            references ReferenceResolver?,
            program BoundProgram,
            syntaxTrees ImmutableArray[SyntaxTree],
            targetTree SyntaxTree,
            isLibrary bool,
            defaultPackageName string
        ) BoundBlockStatement? {
            if globalScope.EntryPoint is not{Declaration: nil} entryPoint {
                return nil
            }
            let activeTrees = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
            let packageByTree = Dictionary[SyntaxTree, string](ReferenceEqualityComparer.Instance)
            for st in syntaxTrees {
                activeTrees.Add(st)
                packageByTree[st] = PackageNameOfTree(st, defaultPackageName)
            }
            let orderedTrees = syntaxTrees
                .OrderBy((st SyntaxTree) -> st.Text?.FileName ?? string.Empty, StringComparer.Ordinal)
                .ToArray()
            let topLevelStatements = ImmutableArray.CreateBuilder[StatementSyntax]()
            var hasTargetGlobal = false
            for st in orderedTrees {
                for member in st.Root.Members {
                    if member is GlobalStatementSyntax global &&
                        globalScope.ConditionalCompilation?.IsActive(member) != false {
                        topLevelStatements.Add(global.Statement)
                        if object.ReferenceEquals(st, targetTree) {
                            hasTargetGlobal = true
                        }
                    }
                }
            }
            if !hasTargetGlobal || topLevelStatements.Count == 0 {
                return nil
            }
            let existingGlobals = Dictionary[SyntaxNode, VariableSymbol](ReferenceEqualityComparer.Instance)
            let preservedGlobals = HashSet[VariableSymbol](ReferenceEqualityComparer.Instance)
            for variable in globalScope.Variables {
                if variable.DeclaringSyntax is {} decl && activeTrees.Contains(decl.SyntaxTree) {
                    existingGlobals[decl] = variable
                    preservedGlobals.Add(variable)
                }
            }
            // Build replay parent without current-compilation globals so earlier statements cannot
            // resolve to later globals; preserved globals are introduced in source order as statements replay.
            let parentScope = CreateBodyPassScope(
                globalScope,
                references,
                default(BodyBindingOptions),
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: true,
                includeVariables: false
            )
            if program.BodyPassAnonymousTypeCache is {} progAnonCache {
                parentScope.InstallAnonymousTypeCache(progAnonCache.CreateBodyPassCopy())
            }
            if program.BodyPassRefDelegateCache is {} progRefDelCache {
                parentScope.InstallSynthesizedRefDelegateCache(progRefDelCache.CreateSpeculativeCopy())
            }
            let builtStatements = topLevelStatements.ToImmutable()
            let initialTree = builtStatements[0].SyntaxTree
            let initialPackage = if packageByTree.TryGetValue(initialTree, out var pkg) {
                pkg
            } else {
                defaultPackageName
            }
            let previousPackage = parentScope.SetCurrentDeclaringPackage(initialPackage)
            let previousTree = parentScope.SetCurrentReferencingSyntaxTree(initialTree)
            try {
                let tlsBinder = Binder(parentScope, entryPoint)
                tlsBinder.binderCtx.IsLibrary = isLibrary
                tlsBinder.binderCtx.PreexistingTopLevelGlobals = existingGlobals
                tlsBinder.binderCtx.PreservedTopLevelGlobals = preservedGlobals
                tlsBinder.binderCtx.FunctionContainsUserGotoOrLabel = builtStatements.Any(
                    (statement StatementSyntax) -> StatementBinder.ContainsUserGotoOrLabel(
                        statement,
                        tlsBinder.$scope.ConditionalCompilation
                    )
                )
                let boundStatements = tlsBinder.statements.BindStatementList(
                    builtStatements,
                    (statement StatementSyntax) -> {
                        let st = statement.SyntaxTree
                        let stmtPackage = if packageByTree.TryGetValue(st, out var resolvedPkg) {
                            resolvedPkg
                        } else {
                            defaultPackageName
                        }
                        parentScope.SetCurrentDeclaringPackage(stmtPackage)
                        parentScope.SetCurrentReferencingSyntaxTree(st)
                        return
                    },
                    isTopLevelOrStaticInitializer: true,
                    useStatementTreeRootAsEnclosingBlock: true
                )
                tlsBinder.statements.FinalizeUserLabels()
                return Lowerer.Lower(BoundBlockStatement(nil, boundStatements), references)
            } finally {
                parentScope.SetCurrentDeclaringPackage(previousPackage)
                parentScope.SetCurrentReferencingSyntaxTree(previousTree)
            }
        }

        /// Returns true when [`program`](paramref) retains any member body or `shared { init { ... } }`
        /// statement anchored to an older syntax tree than its current overlay declaration (#6442).
        internal func HasStaleTreeBodiesForEmit(program BoundProgram) bool -> HasStaleTreeBodiesForEmit(
            globalScope: nil,
            program,
            default(ImmutableArray[SyntaxTree])
        )

        /// Returns true when [`program`](paramref) retains any member body, `shared { init { ... } }`
        /// statement, or top-level statement anchored to an older syntax tree (#6178, #6442).
        internal func HasStaleTreeBodiesForEmit(
            globalScope BoundGlobalScope?,
            program BoundProgram,
            syntaxTrees ImmutableArray[SyntaxTree]
        ) bool {
            if globalScope != nil && !syntaxTrees.IsDefault && globalScope.EntryPoint is {Declaration: nil} {
                if !globalScope.GlobalStatementTrees.IsDefaultOrEmpty {
                    for boundTree in globalScope.GlobalStatementTrees {
                        if !ContainsSyntaxTreeRef(syntaxTrees, boundTree) {
                            return true
                        }
                    }
                }
                for stmt in globalScope.Statements {
                    if stmt.Syntax is {} stmtSyntax &&
                        stmtSyntax.SyntaxTree is {} stmtTree &&
                        !ContainsSyntaxTreeRef(syntaxTrees, stmtTree) {
                        return true
                    }
                }
                for stmt in program.Statement.Statements {
                    if stmt.Syntax is {} stmtSyntax &&
                        stmtSyntax.SyntaxTree is {} stmtTree &&
                        !ContainsSyntaxTreeRef(syntaxTrees, stmtTree) {
                        return true
                    }
                }
            }
            if program.DeltaSnapshot is not{} delta {
                return false
            }
            for (function, body) in program.Functions {
                if body.Syntax is {} bodySyntax &&
                    delta.Descriptors.TryGetValue(function, out var descriptor) &&
                    descriptor.GetCurrentBodySyntax() is {} currentBody &&
                    !object.ReferenceEquals(bodySyntax.SyntaxTree, currentBody.SyntaxTree) {
                    return true
                }
            }
            for structSym in program.Structs {
                if structSym.StaticInitializerStatements.IsDefaultOrEmpty {
                    continue
                }
                let initBlocks = structSym.Declaration?.SharedBlock?.InitBlocks ??
                    ImmutableArray[StaticInitializerBlockSyntax].Empty
                if initBlocks.IsDefaultOrEmpty {
                    continue
                }
                for stmt in structSym.StaticInitializerStatements {
                    if stmt.Syntax is {} stmtSyntax {
                        var matchesAnyCurrent = false
                        for initBlock in initBlocks {
                            if object.ReferenceEquals(stmtSyntax.SyntaxTree, initBlock.SyntaxTree) {
                                matchesAnyCurrent = true
                                break
                            }
                        }
                        if !matchesAnyCurrent {
                            return true
                        }
                    }
                }
            }
            return false
        }

        private func ContainsSyntaxTreeRef(trees ImmutableArray[SyntaxTree], target SyntaxTree) bool {
            for tree in trees {
                if object.ReferenceEquals(tree, target) {
                    return true
                }
            }
            return false
        }

        /// Checks whether any dirty member's call-effect summary or struct member-ref status changed
        /// relative to [`baseDelta`](paramref) and expands [`dirtyList`](paramref) with all affected
        /// callers so cross-body narrowing never uses stale summaries (#6426).
        private func TryExpandDirtyListForCallEffectChanges(
            parentScope BoundScope,
            baseDelta IncrementalDeltaSnapshot,
            dirtyList List[MemberBindDescriptor],
            dirtySet HashSet[FunctionSymbol],
            refreshedSummaries Dictionary[FunctionSymbol, CallEffectSlotSnapshot],
            refreshedWrittenFields Dictionary[string, bool],
            refreshedNonNullReturns Dictionary[FunctionSymbol, bool]
        ) bool {
            let callEffects = baseDelta.CallEffects
            if callEffects.IsEmpty {
                return true
            }
            let services = parentScope.GetBindingServices()
            let initialCount = dirtyList.Count
            let dependentQueue = Queue[FunctionSymbol]()
            var clearedSummaries = false

            for var i = 0; i < initialCount; i++ {
                let descriptor = dirtyList[i]
                let member = descriptor.Function
                if callEffects.Summaries.TryGetValue(member, out var prevSlots) {
                    let prevPkg = parentScope.SetCurrentDeclaringPackage(
                        descriptor.Owner?.PackageName ?? member.Package?.Name
                    )
                    let prevTree = parentScope.SetCurrentReferencingSyntaxTree(
                        descriptor.GetCurrentBodySyntax()?.SyntaxTree ?? member.Declaration?.SyntaxTree
                    )
                    try {
                        let probe = Binder(parentScope, member)
                        var d0 CallEffectSummary? = nil
                        var d1 CallEffectSummary? = nil
                        var o0 CallEffectSummary? = nil
                        var o1 CallEffectSummary? = nil
                        var anyCycle = false
                        if prevSlots.DirectNoSeq != nil {
                            d0 = probe.statements.GetFunctionEffectSummaryForSpeculation(
                                member,
                                includeOverrides: false,
                                rootTakesSequence: false,
                                out var cycle0
                            )
                            clearedSummaries = true
                            anyCycle = anyCycle || cycle0
                        }
                        if prevSlots.DirectSeq != nil {
                            d1 = probe.statements.GetFunctionEffectSummaryForSpeculation(
                                member,
                                includeOverrides: false,
                                rootTakesSequence: true,
                                out var cycle1
                            )
                            clearedSummaries = true
                            anyCycle = anyCycle || cycle1
                        }
                        if prevSlots.OverridesNoSeq != nil {
                            o0 = probe.statements.GetFunctionEffectSummaryForSpeculation(
                                member,
                                includeOverrides: true,
                                rootTakesSequence: false,
                                out var cycle2
                            )
                            clearedSummaries = true
                            anyCycle = anyCycle || cycle2
                        }
                        if prevSlots.OverridesSeq != nil {
                            o1 = probe.statements.GetFunctionEffectSummaryForSpeculation(
                                member,
                                includeOverrides: true,
                                rootTakesSequence: true,
                                out var cycle3
                            )
                            clearedSummaries = true
                            anyCycle = anyCycle || cycle3
                        }
                        let newSlots = CallEffectSlotSnapshot(d0, d1, o0, o1)
                        refreshedSummaries[member] = newSlots
                        if !prevSlots.EquivalentTo(newSlots) {
                            if anyCycle {
                                services.ClearCallEffectSummaries()
                                return false
                            }
                            dependentQueue.Enqueue(member)
                        }
                    } finally {
                        parentScope.SetCurrentReferencingSyntaxTree(prevTree)
                        parentScope.SetCurrentDeclaringPackage(prevPkg)
                    }
                }

                if callEffects.NonNullReturnQueries.TryGetValue(member, out var prevNonNull) {
                    let nowNonNull = if descriptor.GetCurrentBodySyntax() is {} currentNonNullBody {
                        Binder(parentScope, member).statements.ReturnsDefinitelyNonNullForSpeculation(
                            member,
                            currentNonNullBody
                        )
                    } else {
                        false
                    }
                    refreshedNonNullReturns[member] = nowNonNull
                    if nowNonNull != prevNonNull.ReturnsNonNull {
                        var e = prevNonNull.Consumers.GetEnumerator()
                        while e.MoveNext() {
                            let consumer = e.Current
                            if dirtySet.Add(consumer) {
                                if !baseDelta.Descriptors.TryGetValue(consumer, out var consumerDesc) {
                                    if clearedSummaries {
                                        services.ClearCallEffectSummaries()
                                    }
                                    return false
                                }
                                dirtyList.Add(consumerDesc)
                                dependentQueue.Enqueue(consumer)
                            }
                        }
                    }
                }

                if descriptor.Owner is {} ownerStruct &&
                    callEffects.StructRefDependents.TryGetValue(ownerStruct, out var structDeps) &&
                    descriptor.GetCurrentBodySyntax() is {} currentBody {
                    let probe = Binder(parentScope, member)
                    let returnsByRef = member.ReturnRefKind != RefKind.None
                    for dep in structDeps {
                        let takesRef = probe.statements.TakesReferenceToNameForSpeculation(
                            currentBody,
                            dep.MemberName,
                            returnsByRef
                        )
                        if takesRef != dep.RefTakingMembers.Contains(member) {
                            var e = dep.Consumers.GetEnumerator()
                            while e.MoveNext() {
                                let consumer = e.Current
                                if dirtySet.Add(consumer) {
                                    if !baseDelta.Descriptors.TryGetValue(consumer, out var consumerDesc) {
                                        if clearedSummaries {
                                            services.ClearCallEffectSummaries()
                                        }
                                        return false
                                    }
                                    dirtyList.Add(consumerDesc)
                                    dependentQueue.Enqueue(consumer)
                                } else {
                                    dependentQueue.Enqueue(consumer)
                                }
                            }
                        }
                    }
                }
            }

            if !callEffects.WrittenFieldNameQueries.IsEmpty {
                let probe = Binder(parentScope, function: nil)
                for pair in callEffects.WrittenFieldNameQueries {
                    let fieldName = pair.Key
                    let dep = pair.Value
                    var changed = false
                    var newValue = dep.WasWritten
                    if !dep.WasWritten {
                        for var i = 0; i < initialCount; i++ {
                            if dirtyList[i].GetCurrentBodySyntax() is {} dirtyBody &&
                                probe.statements.WritesFieldNameForSpeculation(dirtyBody, fieldName) {
                                changed = true
                                newValue = true
                                break
                            }
                        }
                    } else {
                        let stillWritten = probe.statements.CompilationWritesFieldNameForSpeculation(fieldName)
                        if !stillWritten {
                            changed = true
                            newValue = false
                        }
                    }
                    if changed {
                        refreshedWrittenFields[fieldName] = newValue
                        var e = dep.Consumers.GetEnumerator()
                        while e.MoveNext() {
                            let consumer = e.Current
                            if dirtySet.Add(consumer) {
                                if !baseDelta.Descriptors.TryGetValue(consumer, out var consumerDesc) {
                                    if clearedSummaries {
                                        services.ClearCallEffectSummaries()
                                    }
                                    return false
                                }
                                dirtyList.Add(consumerDesc)
                                dependentQueue.Enqueue(consumer)
                            } else {
                                dependentQueue.Enqueue(consumer)
                            }
                        }
                    }
                }
            }

            if clearedSummaries {
                services.ClearCallEffectSummaries()
            }

            let visitedCallees = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            while dependentQueue.Count > 0 {
                let changed = dependentQueue.Dequeue()
                if !visitedCallees.Add(changed) {
                    continue
                }
                if callEffects.Dependents.TryGetValue(changed, out var dependents) {
                    var e = dependents.GetEnumerator()
                    while e.MoveNext() {
                        let dep = e.Current
                        if dirtySet.Add(dep) {
                            if !baseDelta.Descriptors.TryGetValue(dep, out var depDesc) {
                                return false
                            }
                            dirtyList.Add(depDesc)
                        }
                        dependentQueue.Enqueue(dep)
                    }
                }
            }

            return true
        }

        private func AssembleDeltaDiagnostics(
            bodyDiags ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]],
            fixedPhaseDiags ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]],
            topLevelDiags ImmutableArray[Diagnostic],
            nativeDiags ImmutableArray[Diagnostic],
            suspensionDiags ImmutableArray[Diagnostic],
            rendezvousDiags ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            managedRefBodyDiags ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            managedRefNonBodyDiags ImmutableArray[Diagnostic],
            refStructBodyDiags ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
            refStructNonBodyDiags ImmutableArray[Diagnostic],
            compilerFeatureDeclDiags ImmutableArray[Diagnostic]
        ) ImmutableArray[Diagnostic] {
            let builder = ImmutableArray.CreateBuilder[Diagnostic]()
            // Merge bodyDiags and fixedPhaseDiags in exact ascending OrderIndex order.
            if fixedPhaseDiags.IsEmpty {
                for pair in bodyDiags {
                    builder.AddRange(pair.Value)
                }
            } else if bodyDiags.IsEmpty {
                for pair in fixedPhaseDiags {
                    builder.AddRange(pair.Value)
                }
            } else {
                let merged = List[KeyValuePair[int32, ImmutableArray[Diagnostic]]](
                    bodyDiags.Count + fixedPhaseDiags.Count
                )
                for pair in bodyDiags {
                    merged.Add(pair)
                }
                for pair in fixedPhaseDiags {
                    merged.Add(pair)
                }
                merged.Sort(
                    (
                        a KeyValuePair[int32, ImmutableArray[Diagnostic]],
                        b KeyValuePair[int32, ImmutableArray[Diagnostic]]
                    ) -> a
                        .Key
                        .CompareTo(b.Key)
                )
                for pair in merged {
                    builder.AddRange(pair.Value)
                }
            }
            if !topLevelDiags.IsDefaultOrEmpty {
                builder.AddRange(topLevelDiags)
            }
            if !nativeDiags.IsDefaultOrEmpty {
                builder.AddRange(nativeDiags)
            }
            if !suspensionDiags.IsDefaultOrEmpty {
                builder.AddRange(suspensionDiags)
            }
            AppendSortedBySymbolSourceOrder(builder, rendezvousDiags)
            AppendSortedBySymbolSourceOrder(builder, managedRefBodyDiags)
            if !managedRefNonBodyDiags.IsDefaultOrEmpty {
                builder.AddRange(managedRefNonBodyDiags)
            }
            AppendSortedBySymbolSourceOrder(builder, refStructBodyDiags)
            if !refStructNonBodyDiags.IsDefaultOrEmpty {
                builder.AddRange(refStructNonBodyDiags)
            }
            if !compilerFeatureDeclDiags.IsDefaultOrEmpty {
                builder.AddRange(compilerFeatureDeclDiags)
            }
            return builder.ToImmutable()
        }

        private func AppendSortedBySymbolSourceOrder(
            builder ImmutableArray[Diagnostic].Builder,
            perBody ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]]
        ) {
            if perBody.IsEmpty {
                return
            }
            if perBody.Count == 1 {
                for pair in perBody {
                    builder.AddRange(pair.Value)
                }
                return
            }
            let ordered = List[KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]]](perBody.Count)
            for pair in perBody {
                ordered.Add(pair)
            }
            ordered.Sort(
                (
                    a KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]],
                    b KeyValuePair[FunctionSymbol, ImmutableArray[Diagnostic]]
                ) -> SymbolSourceOrderComparer
                    .Instance
                    .Compare(a.Key, b.Key)
            )
            for pair in ordered {
                builder.AddRange(pair.Value)
            }
        }
    }
}
