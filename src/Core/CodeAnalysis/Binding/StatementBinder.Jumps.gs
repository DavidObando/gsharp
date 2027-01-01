// <copyright file="StatementBinder.Jumps.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Threading

internal partial class StatementBinder {
    internal prop HasInvalidUserGoto bool {
        get;
        private set;
    }

    private func BindGotoStatement(syntax GotoStatementSyntax) BoundStatement {
        let labelName = syntax.LabelIdentifier.ValueText
        let labelDefined = binderCtx.DefinedUserLabels.Contains(labelName)
        // ADR-0213 section 11 (J4, J7, J8): a reachable forward `goto` records its state; a backward
        // `goto` and an unreachable `goto` record nothing.
        if currentStatementListFallsThrough && !labelDefined {
            binderCtx.NarrowingFlow.RecordJump(labelName, CaptureJumpState())
        }
        let label = GetOrCreateUserLabelForGoto(labelName, syntax.LabelIdentifier.Location)
        userGotoHandlerRegions.Add(
            (labelName, syntax.LabelIdentifier.Location, exceptionHandlerRegions.Reverse().ToImmutableArray())
        )
        binderCtx.UserGotoBlockRegions.Add(
            (labelName, syntax.LabelIdentifier.Location, GetEnclosingBlockExpressions(syntax))
        )
        return BoundGotoStatement(syntax, label)
    }

    /// Issue #1884: resolves the (cref:BoundLabel) a `goto`
    /// targets, creating a placeholder up front when the label has not been
    /// declared yet (a forward reference — the label may appear later in the
    /// same function). The placeholder is recorded in
    /// (cref:BinderContext.UnresolvedGotoLabels) until
    /// (cref:DefineUserLabel) declares it; (cref:FinalizeUserLabels)
    /// reports GS0469 for any name still unresolved once the function finishes
    /// binding.
    private func GetOrCreateUserLabelForGoto(labelName string, location TextLocation) BoundLabel {
        if binderCtx.UserLabels.TryGetValue(labelName, out var label) {
            return label
        }
        NoteSpeculativeLabelTouched(labelName)
        label = CreateUserLabel(labelName)
        binderCtx.UserLabels[labelName] = label
        binderCtx.UnresolvedGotoLabels[labelName] = location
        return label
    }

    // Issue #5569: creates the label object of a user label name, reusing the one that the first pass of a
    // retried return value created for the same name.
    private func CreateUserLabel(labelName string) BoundLabel {
        if retriedValueUserLabels?.TryGetValue(labelName, out var label) == true {
            return label
        }
        return BoundLabel(labelName)
    }

    /// Issue #1884: declares a `goto` label at a `label: statement`
    /// site, reusing any placeholder created by an earlier forward-referencing
    /// `goto` ((cref:GetOrCreateUserLabelForGoto)). A second
    /// declaration of the same name in the same function is GS0470.
    private func DefineUserLabel(
        labelName string,
        location TextLocation,
        syntax LabeledStatementSyntax? = nil
    ) BoundLabel {
        if binderCtx.DefinedUserLabels.Contains(labelName) {
            Diagnostics.ReportDuplicateGotoLabel(location, labelName)
            // Keep each recovered declaration distinct without changing the canonical goto target.
            return BoundLabel(labelName)
        }
        NoteSpeculativeLabelTouched(labelName)
        binderCtx.DefinedUserLabels.Add(labelName)
        userLabelHandlerRegions[labelName] = exceptionHandlerRegions.Reverse().ToImmutableArray()
        binderCtx.UserLabelBlockRegions[labelName] = GetEnclosingBlockExpressions(syntax)
        let wasReachable = currentStatementListFallsThrough
        let incomingJumps = JoinForwardJumpsAtLabel(labelName, currentStatementListFallsThrough)
        let hadIncomingForwardJump = incomingJumps != nil && incomingJumps.Count > 0
        let span = if syntax == nil { default(BackwardJumpSpan?) } else { GetEnclosingBackwardJumpSpan(syntax) }
        let isParticipant = span != nil && span.Labels.Contains(labelName)
        currentStatementListFallsThrough = currentStatementListFallsThrough ||
            hadIncomingForwardJump ||
            (isParticipant && span!!.TargetedLabels.Contains(labelName))
        if isParticipant {
            ApplySpanLabelLowerBound(span!!, labelName, wasReachable, hadIncomingForwardJump)
        }
        if !wasReachable && currentStatementListFallsThrough {
            internalReachabilityGeneration++
        }
        binderCtx.UnresolvedGotoLabels.Remove(labelName)
        if !binderCtx.UserLabels.TryGetValue(labelName, out var label) {
            label = CreateUserLabel(labelName)
            binderCtx.UserLabels[labelName] = label
        }
        return label
    }

    /// Issue #1884: reports GS0469 for every `goto` target that is still
    /// unresolved once the enclosing function has finished binding. Called
    /// once per function-equivalent binding session (a plain function/method/
    /// constructor/accessor body, or — for top-level statements — once after
    /// all global statements share the synthesized entry point's body).
    internal func FinalizeUserLabels() {
        var hasInvalidGoto = false
        for entry in binderCtx.UnresolvedGotoLabels {
            Diagnostics.ReportUndefinedGotoLabel(entry.Value, entry.Key)
            hasInvalidGoto = true
        }
        for branch in userGotoHandlerRegions {
            if userLabelHandlerRegions.TryGetValue(branch.LabelName, out var targetRegions) &&
                !IsHandlerRegionPrefix(targetRegions, branch.SourceRegions) {
                Diagnostics.ReportGotoIntoExceptionHandler(branch.Location, branch.LabelName)
                hasInvalidGoto = true
            }
        }
        for branch in binderCtx.UserGotoBlockRegions {
            if binderCtx.UserLabelBlockRegions.TryGetValue(branch.LabelName, out var targetRegions) &&
                !IsHandlerRegionPrefix(targetRegions, branch.SourceRegions) {
                Diagnostics.ReportGotoIntoNestedBlock(branch.Location, branch.LabelName)
                hasInvalidGoto = true
            }
        }
        HasInvalidUserGoto = hasInvalidGoto
        binderCtx.UnresolvedGotoLabels.Clear()
        binderCtx.UserGotoBlockRegions.Clear()
        binderCtx.UserLabelBlockRegions.Clear()
        binderCtx.NarrowingFlow.Clear()
        branchyArgumentEntries.Clear()
        boundStatementEntries.Clear()
        trailingSyntaxEntries.Clear()
        loopExitFacts.Clear()
        ClearBackwardJumpSpanCaches()
        boundFinallyBlocks.Clear()
        finallyEntryExternalCallableAliases.Clear()
        finallyFlowSummaries.Clear()
        activeCleanupStatements.Clear()
        activeCleanupRegions.Clear()
        userGotoHandlerRegions.Clear()
        userLabelHandlerRegions.Clear()
        speculativeLabelUndoLog.Clear()
        speculativeFinallyLog.Clear()
        speculativeFinallySummaryLog.Clear()
        speculativeSpanEntryLog.Clear()
    }

    private func CaptureJumpState(breakNode BoundStatement? = nil) NarrowingJumpState {
        var frameSnapshots = ImmutableArray[NarrowingFrameSnapshot?].Empty
        if HasAnyActiveNarrowings() {
            let builder = ImmutableArray.CreateBuilder[NarrowingFrameSnapshot?](binderCtx.NarrowedVariables.Count)
            for var i = 0; i < binderCtx.NarrowedVariables.Count; i++ {
                let frame = binderCtx.NarrowedVariables[i]
                builder.Add(if frame.Count > 0 { frame.SnapshotEntries() } else { default(NarrowingFrameSnapshot?) })
            }
            frameSnapshots = builder.MoveToImmutable()
        }
        return NarrowingJumpState(
            frameSnapshots,
            externalCallableAliases,
            activeCleanupRegions.ToImmutableArray(),
            breakNode
        )
    }

    private let boundStatementEntries Dictionary[
        BoundStatement,
        (FrameIndex int32, Aliases ImmutableArray[VariableSymbol])
    ] = Dictionary[BoundStatement, (FrameIndex int32, Aliases ImmutableArray[VariableSymbol])]()
    private let trailingSyntaxEntries Dictionary[
        SyntaxNode,
        (FrameIndex int32, Aliases ImmutableArray[VariableSymbol])
    ] = Dictionary[SyntaxNode, (FrameIndex int32, Aliases ImmutableArray[VariableSymbol])]()

    /// Binds a loop body while pushing the loop's break/continue labels (and
    /// optional ADR-0070 label name) onto (cref:BinderContext.LoopStack).
    /// @remarks ADR-0213 section 6 (slice L1): when a fact or an external callable alias is in force
    /// at the loop, the lower bound of the loop is applied to the state first
    /// (cref:ApplyLoopEntryLowerBound), and the header and the body are bound once. A fact or an
    /// alias that survives holds on every iteration, so nothing is bound a second time and no
    /// state is saved or restored.
    /// @param body The loop body statement.
    /// @param labelName The ADR-0070 label, or `null`.
    /// @param breakLabel The synthesized break label.
    /// @param continueLabel The synthesized continue label.
    /// @param bindIteration Optional binder for the header and the body of the loop, which runs
    /// inside the loop's label scope and returns the bound body.
    /// @param iterationRunsUserCode Whether the loop header calls user code before every body run, as an
    /// enumerator `MoveNext` does (ADR-0208 R11, #5170). Syntax does not show it: the binder reads it from
    /// the type of the collection, and an array, a slice or a string has no such call.
    /// @param loopCondition Optional callback returning the bound loop condition for exit-fact recording.
    /// @param enumeratorDisposalRunsUserCode Whether exiting the loop disposes an enumerator in a lowered
    /// `finally` block (`for ... in` over an enumerable/dictionary/pattern enumerator and `await for`).
    private func BindLoopBody(
        body StatementSyntax,
        labelName string?,
        out breakLabel BoundLabel,
        out continueLabel BoundLabel,
        bindIteration(() -> BoundStatement)? = nil,
        iterationRunsUserCode bool = false,
        loopCondition(() -> BoundExpression?)? = nil,
        enumeratorDisposalRunsUserCode bool = false,
        loopPost(() -> BoundStatement?)? = nil,
        loopSyntax SyntaxNode? = nil
    ) BoundStatement {
        // ADR-0213 section 13 (#5461): the external callable aliases are part of the entry state.
        // A loop that reassigns an alias must remove it even when no fact is in force.
        // ADR-0213 section 6 (J6): a forward `goto` into the loop body is also an entry edge.
        if HasAnyActiveNarrowings() || externalCallableAliases.Count > 0 || binderCtx.NarrowingFlow.HasPendingJumps {
            ApplyLoopEntryLowerBound(body, iterationRunsUserCode, loopSyntax)
        }
        let loopEntryState = binderCtx.Narrowing
        let loopEntryAliases = externalCallableAliases.ToImmutableArray()
        binderCtx.LabelCounter++
        let breakLabelValue = BoundLabel("break${binderCtx.LabelCounter}")
        let continueLabelValue = BoundLabel("continue${binderCtx.LabelCounter}")
        breakLabel = breakLabelValue
        continueLabel = continueLabelValue
        binderCtx.LoopStack.Push((labelName, breakLabelValue, continueLabelValue))
        let BindBodyCore = func() BoundStatement {
            return if bindIteration != nil {
                bindIteration()
            } else {
                Invariant.Required(
                    BindStatement(body),
                    "a loop body has a bound statement",
                    expression: "BindStatement(body)"
                )
            }
        }
        var boundBody BoundStatement
        try {
            boundBody = if enumeratorDisposalRunsUserCode {
                let enumeratorCleanup = BoundForRangeStatement(
                    nil,
                    keyVariable: nil,
                    valueVariable: LocalVariableSymbol("<enumCleanup>", isReadOnly: true, TypeSymbol.Object),
                    collection: BoundLiteralExpression(nil, value: 0, TypeSymbol.Void),
                    ForRangeKind.Enumerable,
                    BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
                    breakLabelValue,
                    continueLabelValue,
                    nil
                )
                BindWithinSynthesizedCleanup(enumeratorCleanup, BindBodyCore)
            } else {
                BindBodyCore()
            }
        } finally {
            binderCtx.LoopStack.Pop()
        }
        RecordLoopExitFacts(
            body,
            loopCondition?(),
            breakLabelValue,
            continueLabelValue,
            boundBody,
            loopEntryState,
            loopEntryAliases,
            loopPost?(),
            loopSyntax
        )
        return boundBody
    }

    private var speculativeReturnDepth int32
    private var currentSpeculativeFrameWatermark int32
    private var currentSpeculativeLabelWatermark int32
    private let speculativeFrameUndoLog List[SpeculativeFrameEntrySnapshot] = List[SpeculativeFrameEntrySnapshot]()
    private let speculativeFrameSnapshotIndex Dictionary[SpeculativeFrameKey, int32] = Dictionary[
        SpeculativeFrameKey,
        int32
    ]()
    private let speculativeLabelUndoLog List[SpeculativeLabelSnapshot] = List[SpeculativeLabelSnapshot]()
    private let speculativeLabelSnapshotIndex Dictionary[string, int32] = Dictionary[string, int32](
        StringComparer.Ordinal
    )
    private let speculativeFinallyLog List[FinallyClauseSyntax] = List[FinallyClauseSyntax]()
    private let speculativeFinallySummaryLog List[BoundStatement] = List[BoundStatement]()
    private let speculativeSpanEntryLog List[BackwardJumpSpan] = List[BackwardJumpSpan]()

    private struct SpeculativeFrameKey : IEquatable[SpeculativeFrameKey] {
        internal let Frame NarrowingFrame
        internal let Path AccessPath

        init(frame NarrowingFrame, path AccessPath) {
            Frame = frame
            Path = path
        }

        func Equals(other SpeculativeFrameKey) bool -> object.ReferenceEquals(Frame, other.Frame) &&
            Path.Equals(other.Path)

        override func Equals(obj object?) bool -> obj is SpeculativeFrameKey other && Equals(other)

        override func GetHashCode() int32 -> HashCode.Combine(
            ReferenceEqualityComparer.Instance.GetHashCode(Frame),
            Path.GetHashCode()
        )
    }

    private struct SpeculativeFrameEntrySnapshot {
        internal let Key SpeculativeFrameKey
        internal let PreviousSnapshotIndex int32
        internal let HadValue bool
        internal let Value TypeSymbol?

        init(key SpeculativeFrameKey, previousSnapshotIndex int32, hadValue bool, value TypeSymbol?) {
            Key = key
            PreviousSnapshotIndex = previousSnapshotIndex
            HadValue = hadValue
            Value = value
        }
    }

    private struct SpeculativeTargetFrameDelta {
        internal let Frame NarrowingFrame
        internal let Path AccessPath
        internal let HasValue bool
        internal let Value TypeSymbol?

        init(frame NarrowingFrame, path AccessPath, hasValue bool, value TypeSymbol?) {
            Frame = frame
            Path = path
            HasValue = hasValue
            Value = value
        }
    }

    private sealed class SpeculativeLabelSnapshot {
        internal let LabelName string
        internal let PreviousSnapshotIndex int32
        internal let WasDefined bool
        internal let HadUserLabel bool
        internal let UserLabel BoundLabel?
        internal let HadUnresolved bool
        internal let UnresolvedLocation TextLocation
        internal let HadHandlerRegions bool
        internal let HandlerRegions ImmutableArray[SyntaxNode]
        internal let HadBlockRegions bool
        internal let BlockRegions ImmutableArray[SyntaxNode]
        internal let PendingJumpCount int32
        internal var RemovedPreExisting bool
        internal var RemovedJumps []?NarrowingJumpState

        init(
            labelName string,
            previousSnapshotIndex int32,
            wasDefined bool,
            hadUserLabel bool,
            userLabel BoundLabel?,
            hadUnresolved bool,
            unresolvedLocation TextLocation,
            hadHandlerRegions bool,
            handlerRegions ImmutableArray[SyntaxNode],
            hadBlockRegions bool,
            blockRegions ImmutableArray[SyntaxNode],
            pendingJumpCount int32
        ) {
            LabelName = labelName
            PreviousSnapshotIndex = previousSnapshotIndex
            WasDefined = wasDefined
            HadUserLabel = hadUserLabel
            UserLabel = userLabel
            HadUnresolved = hadUnresolved
            UnresolvedLocation = unresolvedLocation
            HadHandlerRegions = hadHandlerRegions
            HandlerRegions = handlerRegions
            HadBlockRegions = hadBlockRegions
            BlockRegions = blockRegions
            PendingJumpCount = pendingJumpCount
        }
    }

    private sealed class SpeculativeTargetLabelDelta {
        internal let LabelName string
        internal let WasDefined bool
        internal let HadUserLabel bool
        internal let UserLabel BoundLabel?
        internal let HadUnresolved bool
        internal let UnresolvedLocation TextLocation
        internal let HadHandlerRegions bool
        internal let HandlerRegions ImmutableArray[SyntaxNode]
        internal let HadBlockRegions bool
        internal let BlockRegions ImmutableArray[SyntaxNode]
        internal let RemovedPreExisting bool
        internal let HadTargetList bool
        internal let AddedJumps []?NarrowingJumpState

        init(
            labelName string,
            wasDefined bool,
            hadUserLabel bool,
            userLabel BoundLabel?,
            hadUnresolved bool,
            unresolvedLocation TextLocation,
            hadHandlerRegions bool,
            handlerRegions ImmutableArray[SyntaxNode],
            hadBlockRegions bool,
            blockRegions ImmutableArray[SyntaxNode],
            removedPreExisting bool,
            hadTargetList bool,
            addedJumps []?NarrowingJumpState
        ) {
            LabelName = labelName
            WasDefined = wasDefined
            HadUserLabel = hadUserLabel
            UserLabel = userLabel
            HadUnresolved = hadUnresolved
            UnresolvedLocation = unresolvedLocation
            HadHandlerRegions = hadHandlerRegions
            HandlerRegions = handlerRegions
            HadBlockRegions = hadBlockRegions
            BlockRegions = blockRegions
            RemovedPreExisting = removedPreExisting
            HadTargetList = hadTargetList
            AddedJumps = addedJumps
        }
    }

    internal func NoteSpeculativeFrameEntryChanging(
        frame NarrowingFrame,
        path AccessPath,
        hadValue bool,
        previousType TypeSymbol?
    ) {
        if speculativeReturnDepth == 0 {
            return
        }
        let key = SpeculativeFrameKey(frame, path)
        var previousIndex = -1
        if speculativeFrameSnapshotIndex.TryGetValue(key, out var existingIndex) {
            if existingIndex >= currentSpeculativeFrameWatermark {
                return
            }
            previousIndex = existingIndex
        }
        RecordSpeculativeRollbackWork()
        speculativeFrameSnapshotIndex[key] = speculativeFrameUndoLog.Count
        speculativeFrameUndoLog.Add(SpeculativeFrameEntrySnapshot(key, previousIndex, hadValue, previousType))
    }

    private func PopSpeculativeFrameSnapshotIndex(snapshot SpeculativeFrameEntrySnapshot) {
        if snapshot.PreviousSnapshotIndex >= 0 {
            speculativeFrameSnapshotIndex[snapshot.Key] = snapshot.PreviousSnapshotIndex
        } else {
            speculativeFrameSnapshotIndex.Remove(snapshot.Key)
        }
    }

    internal func NoteSpeculativeLabelTouched(labelName string) {
        if speculativeReturnDepth == 0 {
            return
        }
        var previousIndex = -1
        if speculativeLabelSnapshotIndex.TryGetValue(labelName, out var existingIndex) {
            if existingIndex >= currentSpeculativeLabelWatermark {
                return
            }
            previousIndex = existingIndex
        }
        speculativeLabelSnapshotIndex[labelName] = speculativeLabelUndoLog.Count
        speculativeLabelUndoLog.Add(CaptureLabelSnapshot(labelName, previousIndex))
    }

    internal func NoteSpeculativeLabelRemoving(labelName string, states IReadOnlyList[NarrowingJumpState]) {
        if speculativeReturnDepth == 0 {
            return
        }
        NoteSpeculativeLabelTouched(labelName)
        let snapshot = speculativeLabelUndoLog[speculativeLabelSnapshotIndex[labelName]]
        if snapshot.RemovedPreExisting {
            return
        }
        snapshot.RemovedPreExisting = true
        if snapshot.PendingJumpCount > 0 {
            RecordSpeculativeRollbackWork(snapshot.PendingJumpCount)
            let copy = [snapshot.PendingJumpCount]NarrowingJumpState
            for var i = 0; i < snapshot.PendingJumpCount; i++ {
                copy[i] = states[i].Clone()
            }
            snapshot.RemovedJumps = copy
        }
    }

    private func PopSpeculativeLabelSnapshotIndex(snapshot SpeculativeLabelSnapshot) {
        if snapshot.PreviousSnapshotIndex >= 0 {
            speculativeLabelSnapshotIndex[snapshot.LabelName] = snapshot.PreviousSnapshotIndex
        } else {
            speculativeLabelSnapshotIndex.Remove(snapshot.LabelName)
        }
    }

    internal func DiscardSpeculativeLogs(
        frameLogMark int32,
        labelLogMark int32,
        finallyLogMark int32,
        finallySummaryLogMark int32,
        spanEntryLogMark int32
    ) {
        for var i = speculativeFrameUndoLog.Count - 1; i >= frameLogMark; i-- {
            PopSpeculativeFrameSnapshotIndex(speculativeFrameUndoLog[i])
            speculativeFrameUndoLog.RemoveAt(i)
        }
        for var i = speculativeLabelUndoLog.Count - 1; i >= labelLogMark; i-- {
            PopSpeculativeLabelSnapshotIndex(speculativeLabelUndoLog[i])
            speculativeLabelUndoLog.RemoveAt(i)
        }
        if speculativeFinallyLog.Count > finallyLogMark {
            speculativeFinallyLog.RemoveRange(finallyLogMark, speculativeFinallyLog.Count - finallyLogMark)
        }
        if speculativeFinallySummaryLog.Count > finallySummaryLogMark {
            speculativeFinallySummaryLog.RemoveRange(
                finallySummaryLogMark,
                speculativeFinallySummaryLog.Count - finallySummaryLogMark
            )
        }
        if speculativeSpanEntryLog.Count > spanEntryLogMark {
            speculativeSpanEntryLog.RemoveRange(spanEntryLogMark, speculativeSpanEntryLog.Count - spanEntryLogMark)
        }
    }

    private func CaptureLabelSnapshot(labelName string, previousSnapshotIndex int32 = -1) SpeculativeLabelSnapshot {
        RecordSpeculativeRollbackWork()
        let pendingJumpCount = binderCtx.NarrowingFlow.GetJumpCount(labelName)
        if labelName.StartsWith("#", StringComparison.Ordinal) {
            return SpeculativeLabelSnapshot(
                labelName,
                previousSnapshotIndex,
                false,
                false,
                nil,
                false,
                default(TextLocation),
                false,
                default(ImmutableArray[SyntaxNode]),
                false,
                default(ImmutableArray[SyntaxNode]),
                pendingJumpCount
            )
        }
        let wasDefined = binderCtx.DefinedUserLabels.Contains(labelName)
        let hadUserLabel = binderCtx.UserLabels.TryGetValue(labelName, out var userLabel)
        let hadUnresolved = binderCtx.UnresolvedGotoLabels.TryGetValue(labelName, out var unresolvedLocation)
        let hadHandlerRegions = userLabelHandlerRegions.TryGetValue(labelName, out var handlerRegions)
        let hadBlockRegions = binderCtx.UserLabelBlockRegions.TryGetValue(labelName, out var blockRegions)
        return SpeculativeLabelSnapshot(
            labelName,
            previousSnapshotIndex,
            wasDefined,
            hadUserLabel,
            userLabel,
            hadUnresolved,
            unresolvedLocation,
            hadHandlerRegions,
            handlerRegions,
            hadBlockRegions,
            blockRegions,
            pendingJumpCount
        )
    }

    private func CaptureTargetLabelDelta(beforeSnapshot SpeculativeLabelSnapshot) SpeculativeTargetLabelDelta {
        let labelName = beforeSnapshot.LabelName
        let currentCount = binderCtx.NarrowingFlow.GetJumpCount(labelName)
        let startIndex = if beforeSnapshot.RemovedPreExisting || beforeSnapshot.PendingJumpCount < 0 {
            0
        } else {
            beforeSnapshot.PendingJumpCount
        }
        let addedJumps = binderCtx.NarrowingFlow.CloneRange(labelName, startIndex)
        RecordSpeculativeRollbackWork(1 + (addedJumps?.Length ?? 0))
        if labelName.StartsWith("#", StringComparison.Ordinal) {
            return SpeculativeTargetLabelDelta(
                labelName,
                false,
                false,
                nil,
                false,
                default(TextLocation),
                false,
                default(ImmutableArray[SyntaxNode]),
                false,
                default(ImmutableArray[SyntaxNode]),
                beforeSnapshot.RemovedPreExisting,
                currentCount >= 0,
                addedJumps
            )
        }
        let wasDefined = binderCtx.DefinedUserLabels.Contains(labelName)
        let hadUserLabel = binderCtx.UserLabels.TryGetValue(labelName, out var userLabel)
        let hadUnresolved = binderCtx.UnresolvedGotoLabels.TryGetValue(labelName, out var unresolvedLocation)
        let hadHandlerRegions = userLabelHandlerRegions.TryGetValue(labelName, out var handlerRegions)
        let hadBlockRegions = binderCtx.UserLabelBlockRegions.TryGetValue(labelName, out var blockRegions)
        return SpeculativeTargetLabelDelta(
            labelName,
            wasDefined,
            hadUserLabel,
            userLabel,
            hadUnresolved,
            unresolvedLocation,
            hadHandlerRegions,
            handlerRegions,
            hadBlockRegions,
            blockRegions,
            beforeSnapshot.RemovedPreExisting,
            currentCount >= 0,
            addedJumps
        )
    }

    private func RestoreLabelSnapshot(snapshot SpeculativeLabelSnapshot) {
        RecordSpeculativeRollbackWork(1 + (snapshot.RemovedJumps?.Length ?? 0))
        let labelName = snapshot.LabelName
        if snapshot.RemovedPreExisting {
            binderCtx.NarrowingFlow.RestoreTarget(labelName, snapshot.RemovedJumps, snapshot.PendingJumpCount >= 0)
        } else {
            binderCtx.NarrowingFlow.TruncateTarget(labelName, snapshot.PendingJumpCount)
        }
        if labelName.StartsWith("#", StringComparison.Ordinal) {
            return
        }
        if snapshot.WasDefined {
            binderCtx.DefinedUserLabels.Add(labelName)
        } else {
            binderCtx.DefinedUserLabels.Remove(labelName)
        }
        if snapshot.HadUserLabel {
            binderCtx.UserLabels[labelName] = snapshot.UserLabel!!
        } else {
            binderCtx.UserLabels.Remove(labelName)
        }
        if snapshot.HadUnresolved {
            binderCtx.UnresolvedGotoLabels[labelName] = snapshot.UnresolvedLocation
        } else {
            binderCtx.UnresolvedGotoLabels.Remove(labelName)
        }
        if snapshot.HadHandlerRegions {
            userLabelHandlerRegions[labelName] = snapshot.HandlerRegions
        } else {
            userLabelHandlerRegions.Remove(labelName)
        }
        if snapshot.HadBlockRegions {
            binderCtx.UserLabelBlockRegions[labelName] = snapshot.BlockRegions
        } else {
            binderCtx.UserLabelBlockRegions.Remove(labelName)
        }
    }

    private func ApplyTargetLabelDelta(delta SpeculativeTargetLabelDelta) {
        RecordSpeculativeRollbackWork(1 + (delta.AddedJumps?.Length ?? 0))
        let labelName = delta.LabelName
        if delta.RemovedPreExisting {
            binderCtx.NarrowingFlow.RestoreTarget(labelName, delta.AddedJumps, delta.HadTargetList)
        } else if !delta.HadTargetList {
            binderCtx.NarrowingFlow.TruncateTarget(labelName, -1)
        } else {
            binderCtx.NarrowingFlow.AppendTarget(labelName, delta.AddedJumps)
        }
        if labelName.StartsWith("#", StringComparison.Ordinal) {
            return
        }
        if delta.WasDefined {
            binderCtx.DefinedUserLabels.Add(labelName)
        } else {
            binderCtx.DefinedUserLabels.Remove(labelName)
        }
        if delta.HadUserLabel {
            binderCtx.UserLabels[labelName] = delta.UserLabel!!
        } else {
            binderCtx.UserLabels.Remove(labelName)
        }
        if delta.HadUnresolved {
            binderCtx.UnresolvedGotoLabels[labelName] = delta.UnresolvedLocation
        } else {
            binderCtx.UnresolvedGotoLabels.Remove(labelName)
        }
        if delta.HadHandlerRegions {
            userLabelHandlerRegions[labelName] = delta.HandlerRegions
        } else {
            userLabelHandlerRegions.Remove(labelName)
        }
        if delta.HadBlockRegions {
            binderCtx.UserLabelBlockRegions[labelName] = delta.BlockRegions
        } else {
            binderCtx.UserLabelBlockRegions.Remove(labelName)
        }
    }

    /// Issue #5569 / #5604: the binder state before a speculative return value binds, using watermarks for
    /// function-wide append/mutation logs so sequential retried returns cost linear work.
    private sealed class SpeculativeBindState {
        internal let DiagnosticCount int32
        internal let SuppressionCount int32
        internal let FrameLogMark int32
        internal let ExternalCallableAliases []?VariableSymbol
        internal let ActiveFinallyClauses []?FinallyClauseSyntax
        internal let ActiveCleanupStatements []?BoundStatement
        internal let ActiveCleanupRegions []?GotoCleanupRegion
        internal let LabelLogMark int32
        internal let GotoRegionCount int32
        internal let GotoBlockRegionCount int32
        internal let FinallyLogMark int32
        internal let FinallySummaryLogMark int32
        internal let SpanEntryLogMark int32
        internal let CurrentStatementListFallsThrough bool
        internal let SyntheticLocalCounter int32
        internal let DeferredReturns LambdaBinder.DeferredReturnState?
        internal let DeferredOperandCount int32
        internal let DeferredConversionCount int32

        init(
            diagnosticCount int32,
            suppressionCount int32,
            frameLogMark int32,
            externalCallableAliases []?VariableSymbol,
            activeFinallyClauses []?FinallyClauseSyntax,
            activeCleanupStatements []?BoundStatement,
            activeCleanupRegions []?GotoCleanupRegion,
            labelLogMark int32,
            gotoRegionCount int32,
            gotoBlockRegionCount int32,
            finallyLogMark int32,
            finallySummaryLogMark int32,
            spanEntryLogMark int32,
            currentStatementListFallsThrough bool,
            syntheticLocalCounter int32,
            deferredReturns LambdaBinder.DeferredReturnState?
        ) {
            DiagnosticCount = diagnosticCount
            SuppressionCount = suppressionCount
            FrameLogMark = frameLogMark
            ExternalCallableAliases = externalCallableAliases
            ActiveFinallyClauses = activeFinallyClauses
            ActiveCleanupStatements = activeCleanupStatements
            ActiveCleanupRegions = activeCleanupRegions
            LabelLogMark = labelLogMark
            GotoRegionCount = gotoRegionCount
            GotoBlockRegionCount = gotoBlockRegionCount
            FinallyLogMark = finallyLogMark
            FinallySummaryLogMark = finallySummaryLogMark
            SpanEntryLogMark = spanEntryLogMark
            CurrentStatementListFallsThrough = currentStatementListFallsThrough
            SyntheticLocalCounter = syntheticLocalCounter
            DeferredReturns = deferredReturns
            DeferredOperandCount = deferredReturns?.OperandCount ?? 0
            DeferredConversionCount = deferredReturns?.ConversionCount ?? 0
        }
    }

    /// Issue #5604: the operand-local delta produced by the target pass of a retried return value.
    private sealed class SpeculativeAfterTargetState {
        internal let BaseState SpeculativeBindState
        internal let TargetFrames []?SpeculativeTargetFrameDelta
        internal let TargetLabels []?SpeculativeTargetLabelDelta
        internal let TargetUserLabels Dictionary[string, BoundLabel]?
        internal let AddedGotoRegions []?(
            LabelName string,
            Location TextLocation,
            SourceRegions ImmutableArray[SyntaxNode]
        )
        internal let AddedGotoBlockRegions []?(
            LabelName string,
            Location TextLocation,
            SourceRegions ImmutableArray[SyntaxNode]
        )
        internal let AddedFinallyClauses []?(
            Clause FinallyClauseSyntax,
            HadBlock bool,
            Block BoundStatement?,
            Aliases ImmutableArray[VariableSymbol]
        )
        internal let AddedFinallySummaries []?(Block BoundStatement, Summary FinallyFlowSummary)
        internal let AddedSpanEntries []?(Span BackwardJumpSpan, Snapshot SpanEntrySnapshot)
        internal let DeferredReturnDelta LambdaBinder.DeferredReturnSnapshot?

        init(
            baseState SpeculativeBindState,
            targetFrames []?SpeculativeTargetFrameDelta,
            targetLabels []?SpeculativeTargetLabelDelta,
            targetUserLabels Dictionary[string, BoundLabel]?,
            addedGotoRegions []?(LabelName string, Location TextLocation, SourceRegions ImmutableArray[SyntaxNode]),
            addedGotoBlockRegions []?(
                LabelName string,
                Location TextLocation,
                SourceRegions ImmutableArray[SyntaxNode]
            ),
            addedFinallyClauses []?(
                Clause FinallyClauseSyntax,
                HadBlock bool,
                Block BoundStatement?,
                Aliases ImmutableArray[VariableSymbol]
            ),
            addedFinallySummaries []?(Block BoundStatement, Summary FinallyFlowSummary),
            addedSpanEntries []?(Span BackwardJumpSpan, Snapshot SpanEntrySnapshot),
            deferredReturnDelta LambdaBinder.DeferredReturnSnapshot?
        ) {
            BaseState = baseState
            TargetFrames = targetFrames
            TargetLabels = targetLabels
            TargetUserLabels = targetUserLabels
            AddedGotoRegions = addedGotoRegions
            AddedGotoBlockRegions = addedGotoBlockRegions
            AddedFinallyClauses = addedFinallyClauses
            AddedFinallySummaries = addedFinallySummaries
            AddedSpanEntries = addedSpanEntries
            DeferredReturnDelta = deferredReturnDelta
        }
    }

    /// Captures the binder state that (cref:RestoreSpeculativeBindState) puts back.
    /// @returns The captured state.
    private func CaptureSpeculativeBindState() SpeculativeBindState -> SpeculativeBindState(
        Diagnostics.Count,
        Diagnostics.SuppressionCount,
        speculativeFrameUndoLog.Count,
        if externalCallableAliases.Count == 0 { default([]?VariableSymbol) } else { externalCallableAliases.ToArray() },
        if activeFinallyClauses.Count == 0 { default([]?FinallyClauseSyntax) } else { activeFinallyClauses.ToArray() },
        if activeCleanupStatements.Count == 0 { default([]?BoundStatement) } else { activeCleanupStatements.ToArray() },
        if activeCleanupRegions.Count == 0 { default([]?GotoCleanupRegion) } else { activeCleanupRegions.ToArray() },
        speculativeLabelUndoLog.Count,
        userGotoHandlerRegions.Count,
        binderCtx.UserGotoBlockRegions.Count,
        speculativeFinallyLog.Count,
        speculativeFinallySummaryLog.Count,
        speculativeSpanEntryLog.Count,
        currentStatementListFallsThrough,
        binderCtx.SyntheticLocalCounter,
        function?.DeferredReturns
    )

    private func CaptureSpeculativeAfterTarget(beforeValue SpeculativeBindState) SpeculativeAfterTargetState {
        let baseState = CaptureSpeculativeBindState()
        var targetFrames []?SpeculativeTargetFrameDelta = nil
        if speculativeFrameUndoLog.Count > beforeValue.FrameLogMark {
            let count = speculativeFrameUndoLog.Count - beforeValue.FrameLogMark
            let deltas = [count]SpeculativeTargetFrameDelta
            for var i = 0; i < count; i++ {
                let key = speculativeFrameUndoLog[beforeValue.FrameLogMark + i].Key
                let hasValue = key.Frame.TryGetValue(key.Path, out var currentType)
                deltas[i] = SpeculativeTargetFrameDelta(key.Frame, key.Path, hasValue, currentType)
            }
            RecordSpeculativeRollbackWork(count)
            targetFrames = deltas
        }
        var targetLabels []?SpeculativeTargetLabelDelta = nil
        var targetUserLabels Dictionary[string, BoundLabel]? = nil
        if speculativeLabelUndoLog.Count > beforeValue.LabelLogMark {
            let count = speculativeLabelUndoLog.Count - beforeValue.LabelLogMark
            let deltas = [count]SpeculativeTargetLabelDelta
            for var i = 0; i < count; i++ {
                let beforeSnapshot = speculativeLabelUndoLog[beforeValue.LabelLogMark + i]
                let labelName = beforeSnapshot.LabelName
                deltas[i] = CaptureTargetLabelDelta(beforeSnapshot)
                if !labelName.StartsWith("#", StringComparison.Ordinal) &&
                    binderCtx.UserLabels.TryGetValue(labelName, out var userLabel) {
                    targetUserLabels ??= Dictionary[string, BoundLabel](StringComparer.Ordinal)
                    targetUserLabels[labelName] = userLabel
                }
            }
            targetLabels = deltas
        }
        let addedGotoRegions = if userGotoHandlerRegions.Count > beforeValue.GotoRegionCount {
            let slice = [userGotoHandlerRegions.Count - beforeValue.GotoRegionCount](
                LabelName string,
                Location TextLocation,
                SourceRegions ImmutableArray[SyntaxNode]
            )
            userGotoHandlerRegions.CopyTo(beforeValue.GotoRegionCount, slice, 0, slice.Length)
            slice
        } else {
            default([]?(LabelName string, Location TextLocation, SourceRegions ImmutableArray[SyntaxNode]))
        }
        let addedGotoBlockRegions = if binderCtx.UserGotoBlockRegions.Count > beforeValue.GotoBlockRegionCount {
            let slice = [binderCtx.UserGotoBlockRegions.Count - beforeValue.GotoBlockRegionCount](
                LabelName string,
                Location TextLocation,
                SourceRegions ImmutableArray[SyntaxNode]
            )
            binderCtx.UserGotoBlockRegions.CopyTo(beforeValue.GotoBlockRegionCount, slice, 0, slice.Length)
            slice
        } else {
            default([]?(LabelName string, Location TextLocation, SourceRegions ImmutableArray[SyntaxNode]))
        }
        var addedFinallyClauses []?(
            Clause FinallyClauseSyntax,
            HadBlock bool,
            Block BoundStatement?,
            Aliases ImmutableArray[VariableSymbol]
        ) = nil
        if speculativeFinallyLog.Count > beforeValue.FinallyLogMark {
            let clauses = List[
                (
                    Clause FinallyClauseSyntax,
                    HadBlock bool,
                    Block BoundStatement?,
                    Aliases ImmutableArray[VariableSymbol]
                )
            ]()
            for var i = beforeValue.FinallyLogMark; i < speculativeFinallyLog.Count; i++ {
                let clause = speculativeFinallyLog[i]
                let hadBlock = boundFinallyBlocks.TryGetValue(clause, out var block)
                finallyEntryExternalCallableAliases.TryGetValue(clause, out var aliases)
                clauses.Add((clause, hadBlock, block, aliases))
            }
            addedFinallyClauses = clauses.ToArray()
        }
        var addedFinallySummaries []?(Block BoundStatement, Summary FinallyFlowSummary) = nil
        if speculativeFinallySummaryLog.Count > beforeValue.FinallySummaryLogMark {
            let summaries = List[(Block BoundStatement, Summary FinallyFlowSummary)]()
            for var i = beforeValue.FinallySummaryLogMark; i < speculativeFinallySummaryLog.Count; i++ {
                let block = speculativeFinallySummaryLog[i]
                if finallyFlowSummaries.TryGetValue(block, out var summary) {
                    summaries.Add((block, summary))
                }
            }
            addedFinallySummaries = summaries.ToArray()
        }
        var addedSpanEntries []?(Span BackwardJumpSpan, Snapshot SpanEntrySnapshot) = nil
        if speculativeSpanEntryLog.Count > beforeValue.SpanEntryLogMark {
            let entries = List[(Span BackwardJumpSpan, Snapshot SpanEntrySnapshot)]()
            for var i = beforeValue.SpanEntryLogMark; i < speculativeSpanEntryLog.Count; i++ {
                let span = speculativeSpanEntryLog[i]
                if spanEntryStates.TryGetValue(span, out var snapshot) {
                    entries.Add((span, snapshot))
                }
            }
            addedSpanEntries = entries.ToArray()
        }
        let deferredDelta = beforeValue.DeferredReturns?.CaptureDelta(
            beforeValue.DeferredOperandCount,
            beforeValue.DeferredConversionCount
        )
        RecordSpeculativeRollbackWork(
            (addedGotoRegions?.Length ?? 0) +
                (addedFinallyClauses?.Length ?? 0) +
                (addedFinallySummaries?.Length ?? 0) +
                (addedSpanEntries?.Length ?? 0) +
                ((beforeValue.DeferredReturns?.OperandCount ?? 0) - beforeValue.DeferredOperandCount) +
                ((beforeValue.DeferredReturns?.ConversionCount ?? 0) - beforeValue.DeferredConversionCount)
        )
        return SpeculativeAfterTargetState(
            baseState,
            targetFrames,
            targetLabels,
            targetUserLabels,
            addedGotoRegions,
            addedGotoBlockRegions,
            addedFinallyClauses,
            addedFinallySummaries,
            addedSpanEntries,
            deferredDelta
        )
    }

    private func ApplyBaseSpeculativeBindState(state SpeculativeBindState) {
        Diagnostics.TruncateTo(state.DiagnosticCount)
        Diagnostics.RestoreSuppressionsTo(state.SuppressionCount)
        if externalCallableAliases.Count > 0 || state.ExternalCallableAliases != nil {
            RestoreItems(externalCallableAliases, state.ExternalCallableAliases)
            SyncExpressionCallableAliasesNow()
        }
        RestoreStack(activeFinallyClauses, state.ActiveFinallyClauses)
        RestoreStack(activeCleanupStatements, state.ActiveCleanupStatements)
        RestoreStack(activeCleanupRegions, state.ActiveCleanupRegions)
        currentStatementListFallsThrough = state.CurrentStatementListFallsThrough
        this.binderCtx.SyntheticLocalCounter = state.SyntheticLocalCounter
    }

    /// Puts back the state that (cref:CaptureSpeculativeBindState) captured, and removes the diagnostics
    /// reported after it. The narrowing frames must be the frames of the capture.
    /// @param state The captured state.
    private func RestoreSpeculativeBindState(state SpeculativeBindState) {
        RecordSpeculativeRollbackWork()
        ApplyBaseSpeculativeBindState(state)
        if speculativeFrameUndoLog.Count > state.FrameLogMark {
            let savedDepth = speculativeReturnDepth
            try {
                speculativeReturnDepth = 0
                for var i = speculativeFrameUndoLog.Count - 1; i >= state.FrameLogMark; i-- {
                    let snapshot = speculativeFrameUndoLog[i]
                    RecordSpeculativeRollbackWork()
                    if snapshot.HadValue {
                        snapshot.Key.Frame[snapshot.Key.Path] = snapshot.Value!!
                    } else {
                        snapshot.Key.Frame.Remove(snapshot.Key.Path)
                    }
                    PopSpeculativeFrameSnapshotIndex(snapshot)
                    speculativeFrameUndoLog.RemoveAt(i)
                }
            } finally {
                speculativeReturnDepth = savedDepth
            }
        }
        for var i = speculativeLabelUndoLog.Count - 1; i >= state.LabelLogMark; i-- {
            let snapshot = speculativeLabelUndoLog[i]
            RestoreLabelSnapshot(snapshot)
            PopSpeculativeLabelSnapshotIndex(snapshot)
            speculativeLabelUndoLog.RemoveAt(i)
        }
        if userGotoHandlerRegions.Count > state.GotoRegionCount {
            userGotoHandlerRegions.RemoveRange(
                state.GotoRegionCount,
                userGotoHandlerRegions.Count - state.GotoRegionCount
            )
        }
        if binderCtx.UserGotoBlockRegions.Count > state.GotoBlockRegionCount {
            binderCtx.UserGotoBlockRegions.RemoveRange(
                state.GotoBlockRegionCount,
                binderCtx.UserGotoBlockRegions.Count - state.GotoBlockRegionCount
            )
        }
        for var i = speculativeFinallyLog.Count - 1; i >= state.FinallyLogMark; i-- {
            let clause = speculativeFinallyLog[i]
            boundFinallyBlocks.Remove(clause)
            finallyEntryExternalCallableAliases.Remove(clause)
            speculativeFinallyLog.RemoveAt(i)
        }
        for var i = speculativeFinallySummaryLog.Count - 1; i >= state.FinallySummaryLogMark; i-- {
            finallyFlowSummaries.Remove(speculativeFinallySummaryLog[i])
            speculativeFinallySummaryLog.RemoveAt(i)
        }
        for var i = speculativeSpanEntryLog.Count - 1; i >= state.SpanEntryLogMark; i-- {
            spanEntryStates.Remove(speculativeSpanEntryLog[i])
            speculativeSpanEntryLog.RemoveAt(i)
        }
        state.DeferredReturns?.TruncateTo(state.DeferredOperandCount, state.DeferredConversionCount)
    }

    private func RestoreSpeculativeAfterTarget(
        beforeValue SpeculativeBindState,
        afterTarget SpeculativeAfterTargetState
    ) {
        RestoreSpeculativeBindState(beforeValue)
        ApplyBaseSpeculativeBindState(afterTarget.BaseState)
        let targetFrames = afterTarget.TargetFrames
        if targetFrames != nil {
            let savedDepth = speculativeReturnDepth
            try {
                speculativeReturnDepth = 0
                for delta in targetFrames {
                    RecordSpeculativeRollbackWork()
                    if delta.HasValue {
                        if savedDepth > 0 {
                            let hadValue = delta.Frame.TryGetValue(delta.Path, out var previous)
                            speculativeReturnDepth = savedDepth
                            NoteSpeculativeFrameEntryChanging(delta.Frame, delta.Path, hadValue, previous)
                            speculativeReturnDepth = 0
                        }
                        delta.Frame[delta.Path] = delta.Value!!
                    } else {
                        if savedDepth > 0 && delta.Frame.TryGetValue(delta.Path, out var previous) {
                            speculativeReturnDepth = savedDepth
                            NoteSpeculativeFrameEntryChanging(delta.Frame, delta.Path, true, previous)
                            speculativeReturnDepth = 0
                        }
                        delta.Frame.Remove(delta.Path)
                    }
                }
            } finally {
                speculativeReturnDepth = savedDepth
            }
        }
        let targetLabels = afterTarget.TargetLabels
        if targetLabels != nil {
            let savedDepth = speculativeReturnDepth
            try {
                // ApplyTargetLabelDelta mutates NarrowingFlow; do not log each internal step twice.
                speculativeReturnDepth = 0
                for delta in targetLabels {
                    if savedDepth > 0 {
                        speculativeReturnDepth = savedDepth
                        NoteSpeculativeLabelTouched(delta.LabelName)
                        if delta.RemovedPreExisting &&
                            speculativeLabelSnapshotIndex.TryGetValue(delta.LabelName, out var idx) {
                            let outerSnapshot = speculativeLabelUndoLog[idx]
                            if !outerSnapshot.RemovedPreExisting {
                                outerSnapshot.RemovedPreExisting = true
                                outerSnapshot.RemovedJumps = binderCtx.NarrowingFlow.CloneRange(delta.LabelName, 0)
                            }
                        }
                        speculativeReturnDepth = 0
                    }
                    ApplyTargetLabelDelta(delta)
                }
            } finally {
                speculativeReturnDepth = savedDepth
            }
        }
        let addedGotoRegions = afterTarget.AddedGotoRegions
        if addedGotoRegions != nil {
            for region in addedGotoRegions {
                userGotoHandlerRegions.Add(region)
            }
        }
        let addedGotoBlockRegions = afterTarget.AddedGotoBlockRegions
        if addedGotoBlockRegions != nil {
            for region in addedGotoBlockRegions {
                binderCtx.UserGotoBlockRegions.Add(region)
            }
        }
        let addedFinallyClauses = afterTarget.AddedFinallyClauses
        if addedFinallyClauses != nil {
            for item in addedFinallyClauses {
                if speculativeReturnDepth > 0 {
                    speculativeFinallyLog.Add(item.Clause)
                }
                finallyEntryExternalCallableAliases[item.Clause] = item.Aliases
                let itemBlock = item.Block
                if item.HadBlock && itemBlock != nil {
                    boundFinallyBlocks[item.Clause] = itemBlock
                }
            }
        }
        let addedFinallySummaries = afterTarget.AddedFinallySummaries
        if addedFinallySummaries != nil {
            for item in addedFinallySummaries {
                if speculativeReturnDepth > 0 {
                    speculativeFinallySummaryLog.Add(item.Block)
                }
                finallyFlowSummaries[item.Block] = item.Summary
            }
        }
        let addedSpanEntries = afterTarget.AddedSpanEntries
        if addedSpanEntries != nil {
            for item in addedSpanEntries {
                if speculativeReturnDepth > 0 {
                    speculativeSpanEntryLog.Add(item.Span)
                }
                spanEntryStates[item.Span] = item.Snapshot
            }
        }
        let deferredReturnDelta = afterTarget.DeferredReturnDelta
        if deferredReturnDelta != nil {
            Invariant
                .Required(
                    beforeValue.DeferredReturns,
                    "captured delta has a state",
                    expression: "beforeValue.DeferredReturns"
                )
                .Restore(deferredReturnDelta)
        }
    }

    private func RestoreItems[T](destination HashSet[T], snapshot []?T) {
        if destination.Count == 0 && snapshot == nil {
            return
        }
        destination.Clear()
        if snapshot != nil {
            for item in snapshot {
                destination.Add(item)
            }
        }
    }

    // A stack copies to an array top first, so the pushes run from the bottom.
    private func RestoreStack[T](destination Stack[T], snapshot []?T) {
        if destination.Count == 0 && snapshot == nil {
            return
        }
        destination.Clear()
        if snapshot != nil {
            for var i = snapshot.Length - 1; i >= 0; i-- {
                destination.Push(snapshot[i])
            }
        }
    }

    private func BindBreakStatement(syntax BreakStatementSyntax) BoundStatement {
        if binderCtx.LoopStack.Count == 0 {
            Diagnostics.ReportInvalidBreakOrContinue(syntax.Keyword.Location, syntax.Keyword.Text)
            return BindErrorStatement()
        }
        var breakLabel BoundLabel
        if syntax.LabelIdentifier != nil {
            let name = syntax.LabelIdentifier.ValueText
            for frame in binderCtx.LoopStack {
                if frame.LabelName == name {
                    breakLabel = frame.BreakLabel
                    let gotoStatement = BoundGotoStatement(syntax, breakLabel)
                    if currentStatementListFallsThrough {
                        internallyReachableLoopExits.Add(breakLabel)
                        if frame.ContinueLabel != nil {
                            binderCtx.NarrowingFlow.RecordBreak(breakLabel, CaptureJumpState(gotoStatement))
                        }
                    }
                    return gotoStatement
                }
            }
            Diagnostics.ReportUnknownLoopLabel(syntax.LabelIdentifier!!.Location, syntax.Keyword.Text, name)
            return BindErrorStatement()
        }
        // Issue #3501 A3: the top frame may be a switch (C#/Go alignment —
        // an unlabeled `break` in a switch arm exits the switch, not the
        // enclosing loop). Record the target so the switch appends its
        // break-label statement only when actually jumped to.
        let topFrame = binderCtx.LoopStack.Peek()
        breakLabel = topFrame.BreakLabel
        binderCtx.UsedBreakLabels.Add(breakLabel)
        let gotoStatement = BoundGotoStatement(syntax, breakLabel)
        if currentStatementListFallsThrough {
            internallyReachableLoopExits.Add(breakLabel)
            binderCtx.NarrowingFlow.RecordBreak(breakLabel, CaptureJumpState(gotoStatement))
        }
        return gotoStatement
    }

    private sealed class BoundNodePathFinder : BoundTreeWalker {
        private let targets HashSet[BoundNode] = HashSet[BoundNode](ReferenceEqualityComparer.Instance)
        private let targetGotos Dictionary[SyntaxNode, List[BoundGotoStatement]] = Dictionary[
            SyntaxNode,
            List[BoundGotoStatement]
        ](ReferenceEqualityComparer.Instance)
        private let path List[BoundNode] = List[BoundNode]()
        private let stopAfterFirst bool
        internal let Paths Dictionary[BoundNode, List[BoundNode]] = Dictionary[BoundNode, List[BoundNode]](
            ReferenceEqualityComparer.Instance
        )
        internal prop Found bool -> Paths.Count > 0

        init(targets IEnumerable[BoundNode], stopAfterFirst bool) {
            this.stopAfterFirst = stopAfterFirst
            for target in targets {
                this.targets.Add(target)
                if target is BoundGotoStatement gotoNode && target.Syntax is {} syntax {
                    if !targetGotos.TryGetValue(syntax, out var gotos) {
                        gotos = List[BoundGotoStatement]()
                        targetGotos[syntax] = gotos
                    }
                    gotos.Add(gotoNode)
                }
            }
        }

        private func Enter(node BoundNode?) bool {
            if (stopAfterFirst && Found) || node == nil {
                return false
            }
            CompilationMeasurements.Count("narrowing.break-path-visits")
            path.Add(node)
            if targets.Contains(node) {
                Record(node)
            }
            if node is BoundGotoStatement gotoNode &&
                node.Syntax is {} syntax &&
                targetGotos.TryGetValue(syntax, out var gotos) {
                for target in gotos {
                    if gotoNode.Label == target.Label {
                        Record(target)
                    }
                }
            }
            return !stopAfterFirst || !Found
        }

        private func Record(target BoundNode) {
            if !Paths.ContainsKey(target) {
                Paths[target] = List[BoundNode](path)
            }
        }

        private func Leave() -> path.RemoveAt(path.Count - 1)

        override func VisitStatement(node BoundStatement?) {
            if !Enter(node) {
                return
            }
            base.VisitStatement(node)
            Leave()
        }

        override func VisitExpression(node BoundExpression?) {
            if !Enter(node) {
                return
            }
            base.VisitExpression(node)
            Leave()
        }

        override func VisitPattern(node BoundPattern?) {
            if !Enter(node) {
                return
            }
            base.VisitPattern(node)
            Leave()
        }
    }

    private sealed class DirectChildrenBeforeTargetCollector : BoundTreeWalker {
        private let root BoundNode
        private let targetChild BoundNode
        internal let Prefixes List[(Node BoundNode, ConditionBranch bool?)] = List[
            (Node BoundNode, ConditionBranch bool?)
        ]()
        private var stopped bool

        init(root BoundNode, targetChild BoundNode) {
            this.root = root
            this.targetChild = targetChild
        }

        override func VisitStatement(node BoundStatement?) {
            if stopped || node == nil {
                return
            }
            if object.ReferenceEquals(node, root) {
                base.VisitStatement(node)
                return
            }
            if object.ReferenceEquals(node, targetChild) {
                stopped = true
                return
            }
            Prefixes.Add((node, default(bool?)))
        }

        override func VisitExpression(node BoundExpression?) {
            if stopped || node == nil {
                return
            }
            if object.ReferenceEquals(node, root) {
                base.VisitExpression(node)
                return
            }
            if object.ReferenceEquals(node, targetChild) {
                stopped = true
                return
            }
            Prefixes.Add((node, default(bool?)))
        }

        override func VisitPattern(node BoundPattern?) {
            if stopped || node == nil {
                return
            }
            if object.ReferenceEquals(node, root) {
                base.VisitPattern(node)
                return
            }
            if object.ReferenceEquals(node, targetChild) {
                stopped = true
                return
            }
            Prefixes.Add((node, default(bool?)))
        }
    }

    private func IsUserBlockExpression(blockExpr BoundBlockExpression) bool ->
    blockExpr.Statements.Length == 0 || boundStatementEntries.ContainsKey(blockExpr.Statements[0])

    private func TryGetChildBlockEntryState(
        parent BoundNode,
        child BoundNode,
        out entry(FrameIndex int32, Aliases ImmutableArray[VariableSymbol])
    ) bool {
        if child is BoundStatement childStmt && boundStatementEntries.TryGetValue(childStmt, out entry) {
            return true
        }
        if parent is BoundBlockExpression blockExpr &&
            IsUserBlockExpression(blockExpr) &&
            object.ReferenceEquals(child, blockExpr.Expression) &&
            child.Syntax is {} childSyntax &&
            trailingSyntaxEntries.TryGetValue(childSyntax, out entry) {
            return true
        }
        entry = (0, default(ImmutableArray[VariableSymbol]))
        return false
    }

    internal func ApplyBreakPrefixEffects(
        snapshot NarrowingJumpState,
        loopBody SyntaxNode,
        boundBody BoundStatement,
        condition BoundExpression?,
        loopEntryAliases ImmutableArray[VariableSymbol],
        boundPost BoundStatement? = nil,
        indexedPaths Dictionary[BoundNode, List[BoundNode]]? = nil
    ) {
        if snapshot.BreakNode is not{} breakNode {
            return
        }
        var path List[BoundNode]? = nil
        if indexedPaths != nil {
            indexedPaths.TryGetValue(breakNode, out path)
        } else {
            let finder = BoundNodePathFinder([]BoundNode{breakNode}, stopAfterFirst: true)
            finder.Visit(boundBody)
            if !finder.Found && condition != nil {
                finder.Visit(condition)
            }
            if !finder.Found && boundPost != nil {
                finder.Visit(boundPost)
            }
            finder.Paths.TryGetValue(breakNode, out path)
        }
        if path == nil || path.Count < 2 {
            return
        }
        let stepCount = path.Count - 1
        let childMinFrames = [stepCount]int32
        var minFrame = int32.MaxValue
        for var i = stepCount - 1; i >= 0; i-- {
            let parent = path[i]
            let stepChild = path[i + 1]
            if TryGetChildBlockEntryState(parent, stepChild, out var childEntry) && childEntry.FrameIndex < minFrame {
                minFrame = childEntry.FrameIndex
            }
            childMinFrames[i] = minFrame
        }
        let rootNode = path[0]
        var currentAliases = if rootNode is BoundStatement rootStmt &&
            boundStatementEntries.TryGetValue(rootStmt, out var rootEntry) {
            HashSet[VariableSymbol](rootEntry.Aliases)
        } else if !loopEntryAliases.IsDefault {
            HashSet[VariableSymbol](loopEntryAliases)
        } else {
            HashSet[VariableSymbol](snapshot.ExternalCallableAliases)
        }
        for var i = 0; i < stepCount; i++ {
            let parent = path[i]
            let stepChild = path[i + 1]
            let childMinFrame = childMinFrames[i]
            if (
                parent is BoundBlockStatement || (parent is BoundBlockExpression bExpr && IsUserBlockExpression(bExpr))
            ) &&
                TryGetChildBlockEntryState(parent, stepChild, out var stmtEntry) {
                currentAliases = HashSet[VariableSymbol](stmtEntry.Aliases)
                continue
            }
            let prefixes = EnumerateBoundPrefixesBeforeChild(parent, stepChild)
            for (prefix, conditionBranch) in prefixes {
                ApplyEvaluatedBoundPrefixToSnapshot(
                    snapshot,
                    prefix.Syntax ?? parent.Syntax ?? loopBody,
                    prefix,
                    conditionBranch,
                    childMinFrame,
                    currentAliases
                )
            }
            if TryGetChildBlockEntryState(parent, stepChild, out var enteredEntry) {
                currentAliases = HashSet[VariableSymbol](enteredEntry.Aliases)
            }
        }
    }

    private func EnumerateBoundPrefixesBeforeChild(parent BoundNode, child BoundNode) List[
        (Node BoundNode, ConditionBranch bool?)
    ] {
        let prefixes = List[(Node BoundNode, ConditionBranch bool?)]()
        switch parent {
            case _ is BoundIfStatement or _ is BoundTryStatement { }
            case switchStmt is BoundPatternSwitchStatement {
                if !object.ReferenceEquals(child, switchStmt.Discriminant) {
                    prefixes.Add((switchStmt.Discriminant, default(bool?)))
                }
            }
            case switchExpr is BoundSwitchExpression {
                if !object.ReferenceEquals(child, switchExpr.Discriminant) {
                    prefixes.Add((switchExpr.Discriminant, default(bool?)))
                }
            }
            case condExpr is BoundConditionalExpression {
                if !object.ReferenceEquals(child, condExpr.Condition) {
                    prefixes.Add((condExpr.Condition, cast[bool?](object.ReferenceEquals(child, condExpr.WhenTrue))))
                }
            }
            case binExpr is BoundBinaryExpression {
                if object.ReferenceEquals(child, binExpr.Right) {
                    let branch = switch binExpr.Op.Kind {
                        case BoundBinaryOperatorKind.LogicalAnd: cast[bool?](true)
                        case BoundBinaryOperatorKind.LogicalOr: cast[bool?](false)
                        default: default(bool?)
                    }
                    prefixes.Add((binExpr.Left, branch))
                }
            }
            case interp is BoundInterpolatedStringExpression {
                if interp.Handler != nil && !interp.Handler.ForwardedArguments.IsDefaultOrEmpty {
                    for forwarded in interp.Handler.ForwardedArguments {
                        if object.ReferenceEquals(forwarded, child) {
                            return prefixes
                        }
                        prefixes.Add((forwarded, default(bool?)))
                    }
                }
                if interp.Handler != nil {
                    prefixes.Add(
                        (
                            BoundInterpolatedStringExpression(
                                interp.Syntax,
                                ImmutableArray[BoundInterpolatedStringPart].Empty,
                                interp.Handler
                            ),
                            default(bool?)
                        )
                    )
                }
                for part in interp.Parts {
                    if part.IsLiteral || part.Value == nil {
                        continue
                    }
                    if object.ReferenceEquals(part.Value, child) {
                        break
                    }
                    prefixes.Add(
                        (
                            BoundInterpolatedStringExpression(
                                interp.Syntax,
                                ImmutableArray.Create(part),
                                interp.Handler
                            ),
                            default(bool?)
                        )
                    )
                }
            }
            case structLit is BoundStructLiteralExpression {
                if structLit.CopySource is {} copySource {
                    if object.ReferenceEquals(child, copySource) {
                        return prefixes
                    }
                    prefixes.Add((copySource, default(bool?)))
                }
                let primaryInits = HashSet[BoundFieldInitializer]()
                if structLit.CallsPrimaryConstructor {
                    for parameter in structLit.StructType.PrimaryConstructorParameters {
                        if structLit.GetPrimaryArgument(parameter.Name) is {} primaryInit {
                            primaryInits.Add(primaryInit)
                            if object.ReferenceEquals(primaryInit.Value, child) {
                                return prefixes
                            }
                            prefixes.Add((primaryInit.Value, default(bool?)))
                        }
                    }
                }
                if structLit.CopySource == nil {
                    prefixes.Add(
                        (
                            BoundStructLiteralExpression(
                                structLit.Syntax,
                                structLit.StructType,
                                ImmutableArray[BoundFieldInitializer].Empty
                            ),
                            default(bool?)
                        )
                    )
                }
                for init in structLit.Initializers {
                    if primaryInits.Contains(init) {
                        continue
                    }
                    if object.ReferenceEquals(init.Value, child) {
                        break
                    }
                    if !init.IsDeclarationInitializer {
                        prefixes.Add(
                            (
                                BoundStructLiteralExpression(
                                    structLit.Syntax,
                                    structLit.StructType,
                                    ImmutableArray.Create(init)
                                ),
                                default(bool?)
                            )
                        )
                    }
                }
            }
            case mapLit is BoundMapLiteralExpression {
                for entry in mapLit.Entries {
                    if object.ReferenceEquals(entry.Key, child) {
                        break
                    }
                    if object.ReferenceEquals(entry.Value, child) {
                        prefixes.Add((entry.Key, default(bool?)))
                        break
                    }
                    prefixes.Add(
                        (
                            BoundMapLiteralExpression(mapLit.Syntax, mapLit.MapType, ImmutableArray.Create(entry)),
                            default(bool?)
                        )
                    )
                }
            }
            case propPattern is BoundPropertyPattern {
                for field in propPattern.Fields {
                    if object.ReferenceEquals(field.Pattern, child) {
                        let discard = BoundDiscardPattern(field.Syntax, field.Type)
                        let getterOnlyField = if field.Field is {} matchedField {
                            BoundPropertyPatternField(field.Syntax, matchedField, field.DeclaringType, discard)
                        } else if field.Property is {} matchedProp {
                            BoundPropertyPatternField(field.Syntax, matchedProp, field.DeclaringType, discard)
                        } else if field.ClrMember is {} clrMember {
                            BoundPropertyPatternField(field.Syntax, clrMember, field.Type, discard)
                        } else {
                            default(BoundPropertyPatternField?)
                        }
                        if getterOnlyField != nil {
                            prefixes.Add(
                                (
                                    BoundPropertyPattern(
                                        propPattern.Syntax,
                                        propPattern.Type,
                                        ImmutableArray.Create(getterOnlyField)
                                    ),
                                    default(bool?)
                                )
                            )
                        }
                        break
                    }
                    prefixes.Add(
                        (
                            BoundPropertyPattern(propPattern.Syntax, propPattern.Type, ImmutableArray.Create(field)),
                            default(bool?)
                        )
                    )
                }
            }
            case listPattern is BoundListPattern {
                prefixes.Add(
                    (
                        BoundListPattern(
                            listPattern.Syntax,
                            listPattern.Type,
                            ImmutableArray[BoundPattern].Empty,
                            listPattern.ElementType,
                            listPattern.LengthProperty,
                            nil,
                            listPattern.InputVariable
                        ),
                        default(bool?)
                    )
                )
                for element in listPattern.Elements {
                    if element is BoundSlicePattern {
                        continue
                    }
                    if object.ReferenceEquals(element, child) {
                        if PatternReadsInput(element) {
                            prefixes.Add(
                                (
                                    BoundListPattern(
                                        listPattern.Syntax,
                                        listPattern.Type,
                                        ImmutableArray.Create[BoundPattern](
                                            BoundDiscardPattern(
                                                element.Syntax,
                                                listPattern.ElementType,
                                                LocalVariableSymbol(
                                                    "<list-pattern-element>",
                                                    isReadOnly: true,
                                                    listPattern.ElementType
                                                )
                                            )
                                        ),
                                        listPattern.ElementType,
                                        nil,
                                        listPattern.IndexerProperty,
                                        listPattern.InputVariable
                                    ),
                                    default(bool?)
                                )
                            )
                        }
                        return prefixes
                    }
                    prefixes.Add(
                        (
                            BoundListPattern(
                                listPattern.Syntax,
                                listPattern.Type,
                                ImmutableArray.Create(element),
                                listPattern.ElementType,
                                nil,
                                listPattern.IndexerProperty,
                                listPattern.InputVariable
                            ),
                            default(bool?)
                        )
                    )
                }
                for element in listPattern.Elements {
                    if element is not BoundSlicePattern {
                        continue
                    }
                    if object.ReferenceEquals(element, child) {
                        return prefixes
                    }
                    prefixes.Add(
                        (
                            BoundListPattern(
                                listPattern.Syntax,
                                listPattern.Type,
                                ImmutableArray.Create[BoundPattern](element),
                                listPattern.ElementType,
                                nil,
                                listPattern.IndexerProperty,
                                listPattern.InputVariable
                            ),
                            default(bool?)
                        )
                    )
                }
            }
            case blockStmt is BoundBlockStatement {
                for s in blockStmt.Statements {
                    if object.ReferenceEquals(s, child) {
                        break
                    }
                    let isForInitializer = blockStmt.Syntax is ForClauseStatementSyntax forClause &&
                        forClause.Initializer != nil &&
                        object.ReferenceEquals(s.Syntax, forClause.Initializer)
                    if (!boundStatementEntries.ContainsKey(s) && s is BoundVariableDeclaration) || isForInitializer {
                        prefixes.Add((s, default(bool?)))
                    }
                }
                let childIsForInitializer = blockStmt.Syntax is ForClauseStatementSyntax forSyntax &&
                    forSyntax.Initializer != nil &&
                    object.ReferenceEquals(child.Syntax, forSyntax.Initializer)
                if !childIsForInitializer &&
                    blockStmt.Syntax is WhileStatementSyntax or
                    ForConditionStatementSyntax or
                    ForClauseStatementSyntax {
                    for s in blockStmt.Statements {
                        if s is BoundConditionalGotoStatement condGoto && !object.ReferenceEquals(condGoto, child) {
                            prefixes.Add((condGoto.Condition, default(bool?)))
                        }
                    }
                }
            }
            case blockExpr is BoundBlockExpression when IsUserBlockExpression(blockExpr) { }
            default {
                let collector = DirectChildrenBeforeTargetCollector(parent, child)
                collector.Visit(parent)
                prefixes.AddRange(collector.Prefixes)
            }
        }
        return prefixes
    }

    private func ApplyEvaluatedBoundPrefixToSnapshot(
        snapshot NarrowingJumpState,
        syntax SyntaxNode,
        prefix BoundNode,
        conditionBranch bool?,
        childMinFrame int32,
        prefixAliases HashSet[VariableSymbol]
    ) {
        EnsureClosureAssignedNames(syntax)
        let aliasesBefore = HashSet[VariableSymbol](prefixAliases)
        let collector = NewCollector(AssignmentPreservesNarrowing, aliasesBefore)
        collector.Visit(prefix)
        let dropAllMemberPaths = (prefix.Syntax is {} prefixSyntax && SyntaxMayMutateMemberPaths(prefixSyntax)) ||
            collector.MayMutateMemberPaths ||
            collector.MayMutateGlobalRoots
        var survivingBranchFacts Dictionary[AccessPath, TypeSymbol]? = nil
        if conditionBranch is {} whenTrue && prefix is BoundExpression condExpr {
            let (thenNarrow, elseNarrow) = ComputeConditionNarrowing(condExpr, aliasesBefore)
            survivingBranchFacts = if whenTrue { thenNarrow } else { elseNarrow }
        }
        let filterWrites = EnclosingFilterWrites(syntax, collector)
        for entry in snapshot.GetNarrowedVariablesSnapshot() {
            let key = entry.Key
            if snapshot.TryGetNarrowingFrameIndex(key, out var frameIndex) && frameIndex >= childMinFrame {
                continue
            }
            if survivingBranchFacts != nil &&
                survivingBranchFacts.TryGetValue(key, out var survivingType) &&
                survivingType == entry.Value {
                continue
            }
            let drop = (
                filterWrites != nil &&
                    (FilterWritesVariable(filterWrites, key.Root) || MayBeMutatedByUnknownCallable(key))
            ) ||
                StatementKillsPath(collector, key, dropAllMemberPaths, collector.MayWriteStorageOf(key))
            if drop &&
                (
                    !IsNullableWidening(key, entry.Value) ||
                        StatementDischargesNullableWidening(prefix, key, entry.Value)
                ) {
                snapshot.RemoveNarrowing(key)
            }
        }
        prefixAliases.Clear()
        for alias in collector.DefinitelyExternalFunctionValues {
            prefixAliases.Add(alias)
        }
        let updatedSnapshotAliases = HashSet[VariableSymbol](snapshot.ExternalCallableAliases)
        updatedSnapshotAliases.IntersectWith(prefixAliases)
        snapshot.ReplaceExternalCallableAliases(updatedSnapshotAliases)
    }

    /// Issue #3501 A3: binds a `fallthrough` statement (Go semantics).
    /// Legal only as the LAST statement of a non-final switch arm's body —
    /// `BindSwitchStatement` arms the anchor/target context per arm —
    /// and lowers to a goto targeting the next arm's body-entry label,
    /// skipping that arm's pattern test and guard.
    private func BindFallthroughStatement(syntax FallthroughStatementSyntax) BoundStatement {
        if !object.ReferenceEquals(syntax, binderCtx.CurrentFallthroughAnchor) {
            Diagnostics.ReportFallthroughNotSupported(syntax.Keyword.Location)
            return BindErrorStatement()
        }
        if binderCtx.CurrentFallthroughTarget is not{} target {
            // Well-placed, but this is the switch's final arm — there is no
            // next body to fall into.
            // ADR-0225: another arm can follow in a switch that is open at the cut.
            let pushed = Diagnostics.PushPremiseIf(
                PrefixBindingContext.IsInOpen(syntax, SyntaxKind.SwitchStatement),
                PrefixPremise.RestOfStatement
            )
            Diagnostics.ReportFallthroughInFinalArm(syntax.Keyword.Location)
            Diagnostics.PopPremiseIf(pushed)
            return BindErrorStatement()
        }
        if currentStatementListFallsThrough {
            internallyReachableLoopBacks.Add(target)
        }
        return BoundGotoStatement(syntax, target)
    }

    private func BindContinueStatement(syntax ContinueStatementSyntax) BoundStatement {
        if binderCtx.LoopStack.Count == 0 {
            Diagnostics.ReportInvalidBreakOrContinue(syntax.Keyword.Location, syntax.Keyword.Text)
            return BindErrorStatement()
        }
        if syntax.LabelIdentifier != nil {
            let name = syntax.LabelIdentifier.ValueText
            for frame in binderCtx.LoopStack {
                if frame.LabelName == name && frame.ContinueLabel is {} labeledContinue {
                    if currentStatementListFallsThrough {
                        internallyReachableLoopBacks.Add(labeledContinue)
                    }
                    return BoundGotoStatement(syntax, labeledContinue)
                }
            }
            Diagnostics.ReportUnknownLoopLabel(syntax.LabelIdentifier!!.Location, syntax.Keyword.Text, name)
            return BindErrorStatement()
        }
        // Issue #3501 A3: skip switch frames (null ContinueLabel) — `continue`
        // inside a switch arm still targets the enclosing loop, as in C#/Go.
        for frame in binderCtx.LoopStack {
            if frame.ContinueLabel is {} continueLabel {
                if currentStatementListFallsThrough {
                    internallyReachableLoopBacks.Add(continueLabel)
                }
                return BoundGotoStatement(syntax, continueLabel)
            }
        }
        Diagnostics.ReportInvalidBreakOrContinue(syntax.Keyword.Location, syntax.Keyword.Text)
        return BindErrorStatement()
    }

    /// Issue #5569 / #5578 / #5604: binds a target-typed return value of a speculative lambda body in two passes:
    /// with the target type, then with its natural type from the binder state before the value (see
    /// (cref:CaptureSpeculativeBindState)). The body keeps the natural value. The target-typed value and the
    /// diagnostics of both passes wait in [`deferredReturns`](paramref) for the lambda binder's decision, so
    /// another return that fails the target can still use this value's natural type. When the natural pass
    /// fails, the target-typed value stays with its diagnostics. The binder keeps the state of the target pass
    /// when that pass succeeds, and of the natural pass otherwise. A return nested in the value binds in the pass
    /// of the value without its own passes, and a function literal in the value is cached across the two passes,
    /// so nested values and nested literals cost linear work. Each pass has its own scope, so a variable that the
    /// value declares is not declared twice. A user label keeps one object in both passes, so a `goto` after the
    /// value refers to the label of whichever value the lambda binder selects.
    /// @param syntax The return statement or expression body.
    /// @param value The return value.
    /// @param targetType The lambda's target return type.
    /// @param deferredReturns The state of the lambda body.
    /// @param bindTarget Binds the target pass, when it is not the value bound with the target type.
    /// @returns The bound value for the body: the natural one, or the target-typed one when the natural pass fails.
    private func BindDeferredTargetTypedReturn(
        syntax SyntaxNode,
        value ExpressionSyntax,
        targetType TypeSymbol,
        deferredReturns LambdaBinder.DeferredReturnState,
        bindTarget(() -> BoundExpression)? = nil
    ) BoundExpression {
        let createdRetriedCaches = binderCtx.BeginRetriedBindingCaches()
        let savedFrameWatermark = currentSpeculativeFrameWatermark
        let savedLabelWatermark = currentSpeculativeLabelWatermark
        let savedFrameLogMark = speculativeFrameUndoLog.Count
        let savedLabelLogMark = speculativeLabelUndoLog.Count
        let savedFinallyLogMark = speculativeFinallyLog.Count
        let savedFinallySummaryLogMark = speculativeFinallySummaryLog.Count
        let savedSpanEntryLogMark = speculativeSpanEntryLog.Count
        speculativeReturnDepth++
        try {
            let beforeValue = CaptureSpeculativeBindState()
            currentSpeculativeFrameWatermark = beforeValue.FrameLogMark
            currentSpeculativeLabelWatermark = beforeValue.LabelLogMark
            let targetTyped = BindReturnValuePass(
                deferredReturns,
                true,
                bindTarget ?? (() -> bindExpressionWithTargetType(value, targetType))
            )
            HoldDeferredReturnConversion(deferredReturns, value.Location, targetTyped, targetType)
            let targetDiagnostics = Diagnostics.VisibleSince(beforeValue.DiagnosticCount)
            let afterTarget = CaptureSpeculativeAfterTarget(beforeValue)
            RestoreSpeculativeBindState(beforeValue)
            // Synthetic local names stay unique across both passes.
            this.binderCtx.SyntheticLocalCounter = afterTarget.BaseState.SyntheticLocalCounter
            // Each user label keeps one object in both passes, so the kept state and either bound value agree.
            let outerRetriedLabels = retriedValueUserLabels
            let targetUserLabels = afterTarget.TargetUserLabels
            if targetUserLabels != nil {
                if outerRetriedLabels == nil {
                    retriedValueUserLabels = targetUserLabels
                } else {
                    let merged = Dictionary[string, BoundLabel](outerRetriedLabels, StringComparer.Ordinal)
                    for entry in targetUserLabels {
                        merged[entry.Key] = entry.Value
                    }
                    retriedValueUserLabels = merged
                }
            }
            var natural BoundExpression
            try {
                natural = BindReturnValuePass(deferredReturns, false, () -> bindExpression(value, false))
            } finally {
                retriedValueUserLabels = outerRetriedLabels
            }
            let naturalDiagnostics = Diagnostics.VisibleSince(beforeValue.DiagnosticCount)
            let naturalCounter = binderCtx.SyntheticLocalCounter
            let naturalFailed = naturalDiagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError)
            Diagnostics.TruncateTo(beforeValue.DiagnosticCount)
            if naturalFailed || !targetDiagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
                RestoreSpeculativeAfterTarget(beforeValue, afterTarget)
                this.binderCtx.SyntheticLocalCounter = naturalCounter
            }
            if naturalFailed {
                Diagnostics.AddRange(targetDiagnostics)
                return targetTyped
            }
            deferredReturns.Hold(syntax, targetTyped, targetDiagnostics, naturalDiagnostics)
            return natural
        } finally {
            currentSpeculativeFrameWatermark = savedFrameWatermark
            currentSpeculativeLabelWatermark = savedLabelWatermark
            speculativeReturnDepth--
            if speculativeReturnDepth == 0 {
                DiscardSpeculativeLogs(
                    savedFrameLogMark,
                    savedLabelLogMark,
                    savedFinallyLogMark,
                    savedFinallySummaryLogMark,
                    savedSpanEntryLogMark
                )
            }
            binderCtx.EndRetriedBindingCaches(createdRetriedCaches)
        }
    }

    /// Issue #5604: binds an interpolated string return or expression body when the function's target return type
    /// is `IFormattable` or `FormattableString`, keeping both the formattable and natural `string` binds in a
    /// speculative lambda body.
    internal func BindFormattableReturnValue(
        syntax SyntaxNode,
        interpolatedReturn InterpolatedStringExpressionSyntax,
        formattableType TypeSymbol
    ) BoundExpression {
        let deferredReturns = function?.DeferredReturns
        if deferredReturns != nil && !deferredReturns.InTargetPass && !deferredReturns.InNaturalPass {
            return BindDeferredTargetTypedReturn(
                syntax,
                interpolatedReturn,
                formattableType,
                deferredReturns,
                () -> bindInterpolatedStringAsFormattable(interpolatedReturn, formattableType)
            )
        }
        if deferredReturns?.InNaturalPass != true {
            return bindInterpolatedStringAsFormattable(interpolatedReturn, formattableType)
        }
        return bindExpression(interpolatedReturn, false)
    }

    // Issue #5569: converts a return value of a speculative lambda body to the target where the value binds, as an
    // eager bind does. The result and its diagnostics wait in the body's state for the lambda binder's decision.
    private func HoldDeferredReturnConversion(
        deferredReturns LambdaBinder.DeferredReturnState,
        location TextLocation,
        value BoundExpression,
        targetType TypeSymbol
    ) {
        let mark = Diagnostics.Count
        let converted = conversions.BindConversion(location, value, targetType)
        deferredReturns.HoldConversion(value, converted, Diagnostics.VisibleSince(mark))
        Diagnostics.TruncateTo(mark)
    }

    // Binds one pass of a speculative return value in its own scope, with the pass recorded for nested returns.
    private func BindReturnValuePass(
        deferredReturns LambdaBinder.DeferredReturnState,
        targetPass bool,
        bind() -> BoundExpression
    ) BoundExpression {
        $scope = BoundScope($scope)
        if targetPass {
            deferredReturns.InTargetPass = true
        } else {
            deferredReturns.InNaturalPass = true
        }
        try {
            return bind()
        } finally {
            deferredReturns.InTargetPass = false
            deferredReturns.InNaturalPass = false
            $scope = $scope.Pop()
        }
    }

    /// Issue #5044 / ADR-0040 §3: returns `true` when the current callable is an iterator
    /// function, where a bare `return` terminates enumeration (`yield break`).
    private func IsIteratorFunction(syntax ReturnStatementSyntax) bool {
        if function == nil || !isIteratorReturnType(function!!.Type) {
            return false
        }
        if function!!.IsAsync && AsyncIteratorDetection.IsAsyncIteratorReturnType(function!!.Type) {
            return true
        }
        var current SyntaxNode? = syntax.Parent
        while current != nil {
            switch current {
                case fn is FunctionDeclarationSyntax {
                    return fn.Body != nil &&
                        IteratorDetection.ContainsActiveYield(fn.Body, $scope.ConditionalCompilation)
                }
                case lit is FunctionLiteralExpressionSyntax {
                    return IteratorDetection.ContainsActiveYield(lit.Body, $scope.ConditionalCompilation)
                }
                case lam is LambdaExpressionSyntax {
                    return IteratorDetection.ContainsActiveYield(lam.Body, $scope.ConditionalCompilation)
                }
                case acc is PropertyAccessorSyntax {
                    return acc.Body != nil &&
                        IteratorDetection.ContainsActiveYield(acc.Body, $scope.ConditionalCompilation)
                }
                default {
                    current = current.Parent
                }
            }
        }
        return function!!.Declaration?.Body is {} declaredBody &&
            IteratorDetection.ContainsActiveYield(declaredBody, $scope.ConditionalCompilation)
    }

    private func BindReturnStatement(syntax ReturnStatementSyntax) BoundStatement {
        // ADR-0055 Tier 4: returning an interpolated string where the function's
        // declared type is IFormattable/FormattableString lowers to
        // FormattableStringFactory.Create instead of an eager string.
        if syntax.Expression is InterpolatedStringExpressionSyntax interpolatedReturn &&
            function != nil &&
            function!!.Type != TypeSymbol.Void &&
            isFormattableStringTargetType(function!!.Type) {
            let deferredReturns = function!!.DeferredReturns
            if deferredReturns?.InNaturalPass != true {
                return BoundReturnStatement(
                    syntax,
                    BindFormattableReturnValue(syntax, interpolatedReturn, function!!.Type)
                )
            }
        }
        // ADR-0100 / issue #795: a bare `return default` takes its type
        // from the enclosing function's declared return type. We special-
        // case it here so the kind dispatcher does not see a bare default
        // without a target and report GS0362. Inferred-return lambdas
        // (function.IsReturnTypeInferred) cannot resolve a target yet, so
        // GS0362 still fires there — the user must write the explicit
        // `default(T)` form when the lambda's return type is being
        // inferred.
        var expression BoundExpression?
        if syntax.Expression is DefaultExpressionSyntax bareReturnDefault &&
            bareReturnDefault.TypeClause == nil &&
            function != nil &&
            !function!!.IsReturnTypeInferred &&
            function!!.Type != TypeSymbol.Void {
            expression = BoundDefaultExpression(bareReturnDefault, function!!.Type)
        } else {
            // Issue #1112 / #1158: a `return switch { … }`, `return if … `, or
            // `return cond ? … : …` honors the function's declared return type
            // as the target type so the result type can unify to the return type
            // (C#-style target-typing) before the conversion below.
            var returnExpression = syntax.Expression
            while returnExpression is ParenthesizedExpressionSyntax || returnExpression is CheckedExpressionSyntax {
                returnExpression = if returnExpression is ParenthesizedExpressionSyntax parenthesized {
                    parenthesized.Expression
                } else {
                    cast[CheckedExpressionSyntax](returnExpression).Expression
                }
            }
            let targetTypesLambdaReturn = returnExpression is LambdaExpressionSyntax lambdaReturn &&
                (
                    function == nil ||
                        !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(function!!.Type, out _) ||
                        OverloadResolver.ContainsTargetDependentLambda(lambdaReturn)
                )
            if (
                targetTypesLambdaReturn ||
                    returnExpression is SwitchExpressionSyntax ||
                    returnExpression is IfExpressionSyntax ||
                    returnExpression is IfLetExpressionSyntax ||
                    returnExpression is ConditionalExpressionSyntax ||
                    returnExpression is BlockExpressionSyntax ||
                    returnExpression is TupleLiteralExpressionSyntax ||
                    IsNullCoalescingExpression(returnExpression)
            ) &&
                function != nil &&
                !function!!.IsReturnTypeInferred &&
                function!!.Type != TypeSymbol.Void &&
                function!!.Type != TypeSymbol.Error {
                let value = Invariant.Required(
                    syntax.Expression,
                    "a target-typed return has an expression",
                    expression: "syntax.Expression"
                )
                let deferredReturns = function!!.DeferredReturns
                expression = if deferredReturns?.InNaturalPass == true {
                    // Issue #5569: a return nested in a value that binds with its natural type does the same.
                    BindNaturalReturnExpression(value)
                } else if deferredReturns != nil && !deferredReturns.InTargetPass && !targetTypesLambdaReturn {
                    BindDeferredTargetTypedReturn(syntax, value, function!!.Type, deferredReturns)
                } else {
                    bindExpressionWithTargetType(value, function!!.Type)
                }
            } else {
                expression = if syntax.Expression == nil {
                    default(BoundExpression?)
                } else {
                    BindNaturalReturnExpression(syntax.Expression)
                }
            }
        }
        // Issue #490 (ADR-0060 follow-up): validate the `return ref` / `return` form
        // against the function's declared return ref-kind. Then, for ref returns, wrap
        // the operand in a BoundAddressOfExpression and run lvalue + escape-scope checks.
        var isRefReturn = false
        if function != nil && !function!!.IsExpressionInitializer {
            let fnIsRefReturning = function!!.ReturnRefKind != RefKind.None
            if syntax.IsRefReturn && !fnIsRefReturning {
                Diagnostics.ReportRefReturnInNonRefReturningFunction(
                    Invariant
                        .Required(syntax.RefKeyword, "a ref return has a ref keyword", expression: "syntax.RefKeyword")
                        .Location,
                    function!!.Name
                )
            } else if !syntax.IsRefReturn && fnIsRefReturning && syntax.Expression != nil {
                // The function is ref-returning but the statement omits `ref`.
                Diagnostics.ReportRefReturnRequiredOnRefReturningFunction(
                    syntax.ReturnKeyword.Location,
                    function!!.Name
                )
            } else if syntax.IsRefReturn && fnIsRefReturning {
                isRefReturn = true
                if expression != nil {
                    expression = ManagedReferenceOrigins.StorageLocation(expression)
                }
            }
        }
        if function?.IsExpressionInitializer == true {
            if syntax.Expression is {} returnExpr {
                Diagnostics.ReportInvalidReturnExpression(returnExpr.Location, function!!.Name)
            } else {
                Diagnostics.ReportInvalidReturn(syntax.ReturnKeyword.Location)
            }
        } else if function == nil {
            Diagnostics.ReportInvalidReturn(syntax.ReturnKeyword.Location)
        } else if function!!.DefersReturnConversion {
            // Issue #5569: the lambda binder decides the conversion, and reports a missing value, after the body.
            // A value that has no held target-typed value converts to the target now, in the eager bind's state.
            let deferredReturns = Invariant.Required(
                function!!.DeferredReturns,
                "a deferred return conversion has a state",
                expression: "function.DeferredReturns"
            )
            if expression != nil && !deferredReturns.Holds(syntax) && !deferredReturns.HasConversion(expression) {
                HoldDeferredReturnConversion(
                    deferredReturns,
                    Invariant
                        .Required(syntax.Expression, "a return expression is present", expression: "syntax.Expression")
                        .Location,
                    expression,
                    function!!.Type
                )
            }
        } else if function!!.IsReturnTypeInferred {
            // ADR-0076 / issue #716: arrow-lambda binding deferred return-type
            // resolution to a post-bind pass. The expression has been bound,
            // but we deliberately skip the void / declared-return-type check
            // and the eager conversion; the lambda binder collects the bound
            // expressions, computes the inferred return type (common-type
            // across all return paths and the trailing block expression, if
            // any), and applies a single conversion pass to each return-
            // statement expression once the return type is known.
            if expression != nil {
                expression = DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(expression, conversions)
            }
        } else {
            if function!!.Type == TypeSymbol.Void || IsIteratorFunction(syntax) {
                if expression != nil {
                    Diagnostics.ReportInvalidReturnExpression(
                        Invariant
                            .Required(
                                syntax.Expression,
                                "a return expression is present",
                                expression: "syntax.Expression"
                            )
                            .Location,
                        function!!.Name
                    )
                }
            } else {
                if expression == nil {
                    Diagnostics.ReportMissingReturnExpression(syntax.ReturnKeyword.Location, function!!.Type)
                } else {
                    let returnValue = expression
                    if isRefReturn &&
                        IsLvalueForRefReturn(returnValue) &&
                        returnValue.Type != TypeSymbol.Error &&
                        function!!.Type != TypeSymbol.Error &&
                        !ByRefStorageMatching.AreSameStorageType(
                            returnValue.Type,
                            function!!.Type,
                            out _,
                            out _,
                            out _
                        ) {
                        Diagnostics.ReportCannotConvert(
                            Invariant
                                .Required(
                                    syntax.Expression,
                                    "a return expression is present",
                                    expression: "syntax.Expression"
                                )
                                .Location,
                            returnValue.Type,
                            function!!.Type
                        )
                        expression = BoundErrorExpression.WithFailedOperands(returnValue)
                    } else {
                        expression = conversions.BindConversion(
                            Invariant
                                .Required(
                                    syntax.Expression,
                                    "a return expression is present",
                                    expression: "syntax.Expression"
                                )
                                .Location,
                            returnValue,
                            function!!.Type
                        )
                    }
                }
            }
        }
        if expression != nil {
            if ManagedReferenceOrigins.IsScopedHandle(expression) {
                Diagnostics.ReportManagedReference(
                    syntax.Location,
                    "a scoped managed-reference value cannot escape its function"
                )
            }
            // ADR-0039 §4 / ADR-0058: a managed-pointer (*T) value cannot be returned from
            // a function — the callee's stack frame (containing the pointed-to variable) is
            // invalid after the function returns. Diagnose with GS9004.
            // Exception (issue #490): a ref-returning function legitimately yields T&; the
            // managed-pointer wrap happens via the synthesized BoundAddressOfExpression below.
            if expression.Type is ByRefTypeSymbol && !isRefReturn {
                Diagnostics.ReportByRefCannotEscape(
                    Invariant
                        .Required(
                            syntax.Expression,
                            "a by-ref return expression is present",
                            expression: "syntax.Expression"
                        )
                        .Location,
                    "a managed pointer (*T) cannot be returned from a function; managed references must not outlive their declaring scope"
                )
            }
            // ADR-0058 / issue #376 / #6393: by-value ref struct return and store
            // escape checks run after the full body finishes binding in
            // ValidateByRefLikeEscapes (invoked by ValidateRefReturnEscapes).
        }
        // Issue #490: convert a `return ref <lvalue>` into a BoundAddressOfExpression so the
        // emitter knows to take the address (ldloca / ldarga / ldflda / ldelema) and the
        // method signature returns T&. Validate lvalue-ness here; ValidateRefReturnEscapes
        // checks ref-safe-to-escape scope after the full body finishes binding.
        if isRefReturn && expression != nil && expression.Type != TypeSymbol.Error {
            if !IsLvalueForRefReturn(expression) ||
                (function?.ReturnRefKind == RefKind.Ref && RefCapabilities.IsReadOnlyStorage(expression)) {
                Diagnostics.ReportRefReturnRequiresLvalue(
                    Invariant
                        .Required(
                            syntax.Expression,
                            "a ref return expression is present",
                            expression: "syntax.Expression"
                        )
                        .Location
                )
            }
            expression = if expression is BoundBlockExpression block {
                cast[BoundExpression](
                    BoundBlockExpression(
                        syntax.Expression,
                        block.Statements,
                        BoundAddressOfExpression(
                            syntax.Expression,
                            block.Expression,
                            unmanaged: false,
                            isReadOnly: function?.ReturnRefKind == RefKind.RefReadOnly
                        )
                    )
                )
            } else {
                cast[BoundExpression](
                    BoundAddressOfExpression(
                        syntax.Expression,
                        expression,
                        unmanaged: false,
                        isReadOnly: function?.ReturnRefKind == RefKind.RefReadOnly
                    )
                )
            }
        }
        return BoundReturnStatement(syntax, expression, isRefReturn)
    }

    private func BindNaturalReturnExpression(value ExpressionSyntax) BoundExpression {
        let awaitsOverloadTarget = function?.DeferredReturns?.InNaturalPass == true ||
            function?.IsReturnTypeInferred == true &&
            value.FirstAncestorOrSelf[LambdaExpressionSyntax]() is {} lambda &&
            LambdaBinder.GetOwningCallLocation(lambda) != nil
        return ExpressionBinder.BindPotentiallyPendingResult(
            binderCtx,
            value,
            awaitsOverloadTarget,
            () -> bindExpression(value, false)
        )
    }

    private func HasFunctionLocalRefScope(expr BoundExpression) bool -> HasFunctionLocalRefScope(
        expr,
        function,
        callerSafeLocals: nil,
        poisonedLocals: nil,
        definiteReads: nil,
        visited: nil
    )

    private func HasFunctionLocalReferentScope(expr BoundExpression) bool -> HasFunctionLocalReferentScope(
        expr,
        function,
        callerSafeLocals: nil,
        poisonedLocals: nil,
        definiteReads: nil,
        visited: nil
    )

    private sealed class RefReturnEscapeCollector : BoundTreeWalker {
        internal let RefReturns List[(Target BoundExpression, Location TextLocation)] = List[
            (Target BoundExpression, Location TextLocation)
        ]()
        internal let EligibleLocals List[LocalVariableSymbol] = List[LocalVariableSymbol]()
        internal let LocalWrites Dictionary[LocalVariableSymbol, List[BoundExpression]] = Dictionary[
            LocalVariableSymbol,
            List[BoundExpression]
        ](ReferenceEqualityComparer.Instance)
        internal let PoisonedLocals HashSet[LocalVariableSymbol] = HashSet[LocalVariableSymbol](
            ReferenceEqualityComparer.Instance
        )
        private let declaredLocals HashSet[LocalVariableSymbol] = HashSet[LocalVariableSymbol](
            ReferenceEqualityComparer.Instance
        )

        override func VisitExpression(node BoundExpression?) {
            if node is BoundCallOperationExpression{IsElidedConditionalCall: true} {
                return
            }
            base.VisitExpression(node)
        }

        protected override func VisitForRangeStatement(node BoundForRangeStatement) {
            CheckReceiverMutation(node.Collection, RefCapabilities.IsReadOnlyType(node.Collection.Type))
            base.VisitForRangeStatement(node)
        }

        protected override func VisitAwaitForRangeStatement(node BoundAwaitForRangeStatement) {
            CheckReceiverMutation(node.Stream, RefCapabilities.IsReadOnlyType(node.Stream.Type))
            base.VisitAwaitForRangeStatement(node)
        }

        protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
            if node.Variable is LocalVariableSymbol local &&
                local is not ParameterSymbol &&
                local.RefKind == RefKind.None &&
                TypeSymbol.IsByRefLike(local.Type) {
                if declaredLocals.Add(local) {
                    EligibleLocals.Add(local)
                }
                if local.IsScoped || node.Initializer == nil {
                    PoisonedLocals.Add(local)
                } else {
                    RecordWrite(local, node.Initializer)
                }
            }
            base.VisitVariableDeclaration(node)
        }

        protected override func VisitAssignmentExpression(node BoundAssignmentExpression) {
            if node.Variable is ParameterSymbol param && TypeSymbol.IsByRefLike(param.Type) {
                PoisonedLocals.Add(param)
            } else if node.Variable is LocalVariableSymbol local &&
                local.RefKind == RefKind.None &&
                TypeSymbol.IsByRefLike(local.Type) {
                RecordWrite(local, node.Expression)
            } else if node.Variable is LocalVariableSymbol alias &&
                alias.RefKind != RefKind.None &&
                alias.ManagedReferenceOrigin is {} origin {
                PoisonValueTypeRoot(origin)
            }
            base.VisitAssignmentExpression(node)
        }

        protected override func VisitAddressOfExpression(node BoundAddressOfExpression) {
            if !node.IsReadOnly {
                PoisonValueTypeRoot(node.Operand)
            }
            base.VisitAddressOfExpression(node)
        }

        protected override func VisitConditionalAddressExpression(node BoundConditionalAddressExpression) {
            if !node.IsReadOnly {
                PoisonValueTypeRoot(node.WhenTrueOperand)
                PoisonValueTypeRoot(node.WhenFalseOperand)
            }
            base.VisitConditionalAddressExpression(node)
        }

        protected override func VisitManagedReferenceExpression(node BoundManagedReferenceExpression) {
            if !node.IsReadOnly {
                PoisonValueTypeRoot(node.Location)
            }
            base.VisitManagedReferenceExpression(node)
        }

        protected override func VisitFieldAssignmentExpression(node BoundFieldAssignmentExpression) {
            if node.Receiver is {} receiverVar {
                PoisonVariable(receiverVar)
            }
            if node.ReceiverExpression is {} receiverExpr {
                PoisonValueTypeRoot(receiverExpr)
            }
            base.VisitFieldAssignmentExpression(node)
        }

        protected override func VisitPropertyAssignmentExpression(node BoundPropertyAssignmentExpression) {
            if node.Receiver is {} receiver {
                PoisonValueTypeRoot(receiver)
            }
            base.VisitPropertyAssignmentExpression(node)
        }

        protected override func VisitClrPropertyAssignmentExpression(node BoundClrPropertyAssignmentExpression) {
            if node.Receiver is {} receiver {
                PoisonValueTypeRoot(receiver)
            }
            base.VisitClrPropertyAssignmentExpression(node)
        }

        protected override func VisitIndexAssignmentExpression(node BoundIndexAssignmentExpression) {
            if node.Target is {} targetVar {
                PoisonVariable(targetVar)
            }
            if node.TargetExpression is {} targetExpr {
                PoisonValueTypeRoot(targetExpr)
            }
            base.VisitIndexAssignmentExpression(node)
        }

        protected override func VisitClrIndexAssignmentExpression(node BoundClrIndexAssignmentExpression) {
            let isReadOnlySetter = node.Indexer.GetSetMethod(nonPublic: true) is {} setter &&
                RefCapabilities.IsReadOnlyMethod(setter)
            if !isReadOnlySetter {
                if node.Target is {} targetVar {
                    PoisonVariable(targetVar)
                }
                if node.TargetExpression is {} targetExpr {
                    PoisonValueTypeRoot(targetExpr)
                }
            }
            base.VisitClrIndexAssignmentExpression(node)
        }

        protected override func VisitIndirectAssignmentExpression(node BoundIndirectAssignmentExpression) {
            PoisonValueTypeRoot(node.Pointer)
            base.VisitIndirectAssignmentExpression(node)
        }

        protected override func VisitFixedStatement(node BoundFixedStatement) {
            PoisonValueTypeRoot(node.PinnedSource)
            base.VisitFixedStatement(node)
        }

        protected override func VisitUserInstanceCallExpression(node BoundUserInstanceCallExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: false)
            base.VisitUserInstanceCallExpression(node)
        }

        protected override func VisitImportedInstanceCallExpression(node BoundImportedInstanceCallExpression) {
            // Never gate mutation detection on RefSafetyRulesAttribute(11): legacy-module
            // methods can mutate a value-type receiver even without updated escape metadata.
            CheckReceiverMutation(node.Receiver, RefCapabilities.IsReadOnlyMethod(node.Method))
            base.VisitImportedInstanceCallExpression(node)
        }

        protected override func VisitPropertyAccessExpression(node BoundPropertyAccessExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: node.Property.IsAutoProperty)
            base.VisitPropertyAccessExpression(node)
        }

        protected override func VisitClrPropertyAccessExpression(node BoundClrPropertyAccessExpression) {
            if node.Member is PropertyInfo property {
                let isReadOnlyGetter = property.GetGetMethod(nonPublic: true) is {} getter &&
                    RefCapabilities.IsReadOnlyMethod(getter)
                CheckReceiverMutation(node.Receiver, isReadOnlyGetter)
            }
            base.VisitClrPropertyAccessExpression(node)
        }

        protected override func VisitClrIndexExpression(node BoundClrIndexExpression) {
            let isReadOnlyGetter = node.Indexer.GetGetMethod(nonPublic: true) is {} getter &&
                RefCapabilities.IsReadOnlyMethod(getter)
            CheckReceiverMutation(node.Target, isReadOnlyGetter)
            base.VisitClrIndexExpression(node)
        }

        protected override func VisitBaseClassCallExpression(node BoundBaseClassCallExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: false)
            base.VisitBaseClassCallExpression(node)
        }

        protected override func VisitBaseInterfaceCallExpression(node BoundBaseInterfaceCallExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: false)
            base.VisitBaseInterfaceCallExpression(node)
        }

        protected override func VisitEventSubscriptionExpression(node BoundEventSubscriptionExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: false)
            base.VisitEventSubscriptionExpression(node)
        }

        protected override func VisitClrEventSubscriptionExpression(node BoundClrEventSubscriptionExpression) {
            CheckReceiverMutation(node.Receiver, isReadOnlyMember: false)
            base.VisitClrEventSubscriptionExpression(node)
        }

        protected override func VisitIsExpression(node BoundIsExpression) {
            if PatternMayMutateSubject(node.Pattern, node.Expression.Type) {
                CheckReceiverMutation(node.Expression, isReadOnlyMember: false)
            }
            base.VisitIsExpression(node)
        }

        protected override func VisitPatternSwitchStatement(node BoundPatternSwitchStatement) {
            for arm in node.Arms {
                if PatternMayMutateSubject(arm.Pattern, node.Discriminant.Type) {
                    CheckReceiverMutation(node.Discriminant, isReadOnlyMember: false)
                    break
                }
            }
            base.VisitPatternSwitchStatement(node)
        }

        protected override func VisitSwitchExpression(node BoundSwitchExpression) {
            for arm in node.Arms {
                if PatternMayMutateSubject(arm.Pattern, node.Discriminant.Type) {
                    CheckReceiverMutation(node.Discriminant, isReadOnlyMember: false)
                    break
                }
            }
            base.VisitSwitchExpression(node)
        }

        protected override func VisitReturnStatement(node BoundReturnStatement) {
            if node.IsRef && node.Expression is {} expr {
                let location = if node.Syntax is ReturnStatementSyntax retSyntax && retSyntax.Expression != nil {
                    retSyntax.Expression.Location
                } else {
                    node.Syntax?.Location ?? default(TextLocation)
                }
                if expr is BoundAddressOfExpression addr {
                    RefReturns.Add((addr.Operand, location))
                    VisitExpression(addr.Operand)
                    return
                }
                if expr is BoundBlockExpression block && block.Expression is BoundAddressOfExpression blockAddr {
                    RefReturns.Add((BoundBlockExpression(block.Syntax, block.Statements, blockAddr.Operand), location))
                    for s in block.Statements {
                        VisitStatement(s)
                    }
                    VisitExpression(blockAddr.Operand)
                    return
                }
            }
            base.VisitReturnStatement(node)
        }

        private func CheckReceiverMutation(receiver BoundExpression?, isReadOnlyMember bool) {
            if receiver != nil &&
                RefCapabilities.ReceiverMayBeMutatedByMemberAccess(receiver, isReadOnlyMember) &&
                RefCapabilities.CanHoldRetargetableReferent(receiver.Type) {
                PoisonValueTypeRoot(receiver)
            }
        }

        private func PatternMayMutateSubject(pattern BoundPattern?, subjectType TypeSymbol?) bool {
            if pattern == nil {
                return false
            }
            switch pattern {
                case pp is BoundPropertyPattern {
                    if pp.Fields.IsDefaultOrEmpty {
                        return false
                    }
                    for field in pp.Fields {
                        if field.Property is {} prop {
                            if StatementBinder.SourcePropertyRunsUserCode(
                                prop,
                                subjectType,
                                throughInterface: false,
                                isWrite: false
                            ) {
                                return true
                            }
                        } else if field.ClrMember is PropertyInfo clrProp {
                            let isReadOnlyGetter = clrProp.GetGetMethod(nonPublic: true) is {} getter &&
                                RefCapabilities.IsReadOnlyMethod(getter)
                            if !isReadOnlyGetter {
                                return true
                            }
                        } else if field.Field == nil && field.ClrMember is not FieldInfo {
                            return true
                        }
                        if TypeSymbol.IsByRefLike(field.Type) && PatternMayMutateSubject(field.Pattern, field.Type) {
                            return true
                        }
                    }
                    return false
                }
                case tp is BoundTypePattern {
                    return tp.PropertyPattern != nil && PatternMayMutateSubject(tp.PropertyPattern, tp.TargetType)
                }
                case BoundListPattern {
                    return !RefCapabilities.IsReadOnlyType(subjectType)
                }
                case binary is BoundBinaryPattern {
                    return PatternMayMutateSubject(binary.Left, subjectType) ||
                        PatternMayMutateSubject(binary.Right, subjectType)
                }
                case negated is BoundNotPattern {
                    return PatternMayMutateSubject(negated.Pattern, subjectType)
                }
                default {
                    return false
                }
            }
        }

        private func RecordWrite(local LocalVariableSymbol, expression BoundExpression) {
            if !LocalWrites.TryGetValue(local, out var writes) {
                writes = List[BoundExpression]()
                LocalWrites[local] = writes
            }
            writes.Add(expression)
        }

        private func PoisonVariable(variable VariableSymbol) {
            if variable is LocalVariableSymbol local {
                if local.RefKind != RefKind.None && local.ManagedReferenceOrigin is {} origin {
                    PoisonValueTypeRoot(origin)
                } else if TypeSymbol.IsByRefLike(local.Type) {
                    PoisonedLocals.Add(local)
                }
            }
        }

        private func PoisonValueTypeRoot(expression BoundExpression, visited HashSet[LocalVariableSymbol]? = nil) {
            switch expression {
                case v is BoundVariableExpression {
                    if v.Variable is LocalVariableSymbol local {
                        if local.RefKind != RefKind.None && local.ManagedReferenceOrigin is {} origin {
                            let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                            if seen.Add(local) {
                                try {
                                    PoisonValueTypeRoot(origin, seen)
                                } finally {
                                    seen.Remove(local)
                                }
                            }
                        } else if TypeSymbol.IsByRefLike(local.Type) {
                            PoisonedLocals.Add(local)
                        }
                    }
                }
                case fa is BoundFieldAccessExpression when fa.Receiver != nil &&
                    !Binder.IsReferenceTypeForConstraint(fa.Receiver.Type) {
                    PoisonValueTypeRoot(fa.Receiver, visited)
                }
                case clrField is BoundClrPropertyAccessExpression when clrField.Member is FieldInfo &&
                    clrField.Receiver != nil &&
                    !Binder.IsReferenceTypeForConstraint(clrField.Receiver.Type) {
                    PoisonValueTypeRoot(clrField.Receiver, visited)
                }
                case tuple is BoundTupleElementAccessExpression {
                    PoisonValueTypeRoot(tuple.Receiver, visited)
                }
                case block is BoundBlockExpression {
                    PoisonValueTypeRoot(block.Expression, visited)
                }
                case addr is BoundAddressOfExpression {
                    PoisonValueTypeRoot(addr.Operand, visited)
                }
                case deref is BoundDereferenceExpression {
                    PoisonValueTypeRoot(deref.Operand, visited)
                }
                case condAddr is BoundConditionalAddressExpression {
                    PoisonValueTypeRoot(condAddr.WhenTrueOperand, visited)
                    PoisonValueTypeRoot(condAddr.WhenFalseOperand, visited)
                }
                case conditional is BoundConditionalExpression {
                    PoisonValueTypeRoot(conditional.WhenTrue, visited)
                    PoisonValueTypeRoot(conditional.WhenFalse, visited)
                }
            }
        }
    }

    private func BindExpressionStatement(syntax ExpressionStatementSyntax) BoundStatement {
        if syntax.Expression is AssignmentExpressionSyntax assignment && IsDiscard(assignment.IdentifierToken) {
            return BindOrdinaryVariableDeclaration(
                VariableDeclarationSyntax(
                    assignment.SyntaxTree,
                    nil,
                    SyntaxToken.Missing(
                        assignment.SyntaxTree,
                        SyntaxKind.LetKeyword,
                        assignment.IdentifierToken.Position
                    ),
                    assignment.IdentifierToken,
                    nil,
                    assignment.EqualsToken,
                    assignment.Expression
                ),
                syntax
            )
        }
        // ADR-0072 / issue #4967: a `??=` statement discards its value, so it
        // keeps the statement lowering (`if read == nil { write }`) instead
        // of the value-producing one; both share one operand binder.
        if syntax.Expression is NullCoalescingAssignmentExpressionSyntax coalescing &&
            bindNullCoalescingAssignmentStatement is {} bindCoalescingStatement {
            return bindCoalescingStatement(syntax, coalescing)
        }
        var expression = bindExpression(syntax.Expression, true)
        expression = conversions.MaterializeUntargetedValue(syntax.Expression.Location, expression)
        if expression.Type != TypeSymbol.Never && TypeSymbol.ContainsNeverType(expression.Type) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Expression.Location)
            expression = BoundErrorExpression(nil)
        }
        return BoundExpressionStatement(syntax, expression)
    }

    private sealed class ByRefLikePresenceScanner : BoundTreeWalker {
        private let includeManagedPointers bool

        init(includeManagedPointers bool = false) {
            this.includeManagedPointers = includeManagedPointers
        }
        internal var Found bool

        override func VisitExpression(node BoundExpression?) {
            if Found || node == nil {
                return
            }
            let type = if node.Type is ByRefTypeSymbol byRef { byRef.PointeeType } else { node.Type }
            if node is BoundStackAllocExpression ||
                TypeSymbol.IsByRefLike(type) ||
                (includeManagedPointers && node.Type is ByRefTypeSymbol) {
                Found = true
                return
            }
            base.VisitExpression(node)
        }

        protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
            if Found {
                return
            }
            let type = if node.Variable.Type is ByRefTypeSymbol byRef { byRef.PointeeType } else { node.Variable.Type }
            if TypeSymbol.IsByRefLike(type) ||
                (
                    includeManagedPointers &&
                        (
                            node.Variable.Type is ByRefTypeSymbol ||
                                node.Variable is LocalVariableSymbol{RefKind: not RefKind.None}
                        )
                ) {
                Found = true
                return
            }
            base.VisitVariableDeclaration(node)
        }
    }

    private struct EscapeScope {
        internal var Depth int32

        shared {
            func operator implicit(valueScope EscapeScope) bool -> valueScope.Depth != 0

            func operator implicit(restricted bool) EscapeScope -> EscapeScope{Depth: if restricted { 1 } else { 0 }}

            func operator | (left EscapeScope, right EscapeScope) EscapeScope -> if left.Depth >= right.Depth {
                left
            } else {
                right
            }

            func operator !(valueScope EscapeScope) bool -> valueScope.Depth == 0

            func operator & (include bool, valueScope EscapeScope) EscapeScope -> if include {
                valueScope
            } else {
                default(EscapeScope)
            }

            func operator & (valueScope EscapeScope, include bool) EscapeScope -> include & valueScope
        }
    }

    private sealed class ByRefLikeEscapeAnalyzer {
        private sealed class CapturedAddress {
            internal let Targets HashSet[LocalVariableSymbol] = HashSet[LocalVariableSymbol](
                ReferenceEqualityComparer.Instance
            )
            internal var HasCallerTarget bool
            internal var HasScopedTarget EscapeScope = false
            internal var IsPartialTarget bool

            internal prop SingleWholeLocal LocalVariableSymbol? -> if !HasCallerTarget &&
                (HasScopedTarget.Depth == 0) &&
                !IsPartialTarget &&
                Targets.Count == 1 {
                Targets.First()
            } else {
                default(LocalVariableSymbol?)
            }
        }

        private sealed class FlowState {
            internal let ScopedLocals Dictionary[VariableSymbol, EscapeScope] = Dictionary[VariableSymbol, EscapeScope](
                ReferenceEqualityComparer.Instance
            )
            internal let PointerTargets Dictionary[LocalVariableSymbol, HashSet[LocalVariableSymbol]] = Dictionary[
                LocalVariableSymbol,
                HashSet[LocalVariableSymbol]
            ](ReferenceEqualityComparer.Instance)
            internal let CallerScopedPointers HashSet[LocalVariableSymbol] = HashSet[LocalVariableSymbol](
                ReferenceEqualityComparer.Instance
            )
            internal let PartialPointers HashSet[LocalVariableSymbol] = HashSet[LocalVariableSymbol](
                ReferenceEqualityComparer.Instance
            )

            internal prop IsEmpty bool -> ScopedLocals.Count == 0 &&
                PointerTargets.Count == 0 &&
                CallerScopedPointers.Count == 0 &&
                PartialPointers.Count == 0
        }

        private let function FunctionSymbol?
        private let diagnostics DiagnosticBag?
        private let fallbackLocalIsScoped bool
        // The lexical pass tracks the deepest borrowed slot. The function pass uses depths 0 and 1.
        private let trackLexicalSlots bool
        private let trackReturnOnly bool
        private var tryTaintedAccumulator FlowState?
        private var enclosingCatchFilterTaints FlowState = FlowState()
        private let tryFilterPrepassCache Dictionary[
            BoundTryStatement,
            (Input FlowState, Taints FlowState)
        ] = Dictionary[BoundTryStatement, (Input FlowState, Taints FlowState)](ReferenceEqualityComparer.Instance)
        private let evaluatedRefReturnTargets Dictionary[BoundExpression, CapturedAddress] = Dictionary[
            BoundExpression,
            CapturedAddress
        ](ReferenceEqualityComparer.Instance)

        internal init(
            function FunctionSymbol?,
            diagnostics DiagnosticBag?,
            fallbackLocalIsScoped bool = false,
            trackLexicalSlots bool = false,
            reportedStores HashSet[TextLocation]? = nil,
            trackReturnOnly bool = false,
            returnOnlyReceiverErrors List[Diagnostic]? = nil
        ) {
            this.function = function
            this.diagnostics = diagnostics
            this.fallbackLocalIsScoped = fallbackLocalIsScoped
            this.trackLexicalSlots = trackLexicalSlots
            this.reportedStores = reportedStores
            this.trackReturnOnly = trackReturnOnly
            this.returnOnlyReceiverErrors = returnOnlyReceiverErrors
        }

        private let reportedStores HashSet[TextLocation]?
        private let returnOnlyReceiverErrors List[Diagnostic]?

        internal func Analyze(block BoundBlockStatement) {
            let _ = AnalyzeBlock(block, NewState(), emitDiagnostics: true)
        }

        internal func ValidateFieldInitializer(field FieldSymbol, initializer BoundExpression) {
            let state = NewState()
            let initScoped = EvaluateExpression(
                Lowerer.LowerInitializerExpression(initializer),
                state,
                emitDiagnostics: true
            )
            if (initScoped.Depth != 0) &&
                (TypeSymbol.IsByRefLike(UnwrapByRefType(initializer.Type)) || TypeSymbol.IsByRefLike(field.Type)) {
                let location = initializer.Syntax?.Location ?? default(TextLocation)
                ReportStoreEscape(location, initializer.Type)
            }
        }

        internal func EvaluatePure(expression BoundExpression) bool -> EvaluateExpression(
            expression,
            NewState(),
            emitDiagnostics: false
        )

        private let syntaxDepths Dictionary[SyntaxNode, int32] = Dictionary[SyntaxNode, int32](
            ReferenceEqualityComparer.Instance
        )
        private let slotDepths Dictionary[VariableSymbol, int32] = Dictionary[VariableSymbol, int32](
            ReferenceEqualityComparer.Instance
        )

        private func SyntaxDepth(node SyntaxNode?) int32 {
            if node == nil {
                return 0
            }
            if syntaxDepths.TryGetValue(node, out var depth) {
                return depth
            }
            depth = SyntaxDepth(node.Parent) + (if IsSlotScope(node) { 1 } else { 0 })
            syntaxDepths.Add(node, depth)
            return depth
        }

        private func SlotDepth(variable VariableSymbol) int32 {
            if slotDepths.TryGetValue(variable, out var depth) {
                return depth
            }
            depth = SyntaxDepth(variable.DeclaringSyntax?.Parent)
            slotDepths.Add(variable, depth)
            return depth
        }

        private func ReadLocalStorageScope(local LocalVariableSymbol, syntax SyntaxNode?) EscapeScope ->
        EscapeScope{
            Depth: if syntax != nil && local.DeclaringSyntax == nil && ConversionClassifier.IsImplicitInTemp(local) {
                ImplicitInTemporaryDepth(syntax.Parent)
            } else {
                SlotDepth(local)
            }
        }

        private func ImplicitInTemporaryDepth(node SyntaxNode?) int32 {
            var current = node
            // A value arm does not own the temporary that supplies its result.
            while current != nil &&
                (
                    !IsSlotScope(current) ||
                        current.Kind is SyntaxKind.BlockExpression or
                        SyntaxKind.SwitchExpressionArm or
                        SyntaxKind.IfLetExpression
                ) {
                current = current.Parent
            }
            return SyntaxDepth(current)
        }

        private func IsFunctionScopedLocal(local LocalVariableSymbol) bool ->
        !trackLexicalSlots && IsExplicitlyScopedLocal(local)

        private func CheckSlotBorrowStore(local VariableSymbol, borrowed EscapeScope, location TextLocation) {
            if !trackLexicalSlots || trackReturnOnly || borrowed.Depth == 0 {
                return
            }
            let destinationDepth = SlotDepth(local)
            if destinationDepth == 0 || borrowed.Depth <= destinationDepth {
                return
            }
            if (local is LocalVariableSymbol alias && alias.RefKind != RefKind.None) || local.Type is ByRefTypeSymbol {
                diagnostics?.ReportRefLocalRhsHasNarrowerEscapeScope(location, local.Name)
            } else if reportedStores?.Contains(location) != true {
                diagnostics?.ReportByRefLikeEscape(
                    location,
                    local.Type,
                    "be assigned to '${local.Name}' because it borrows a slot in a narrower block"
                )
            }
        }

        private func ReadSlotBorrowScope(
            expression BoundExpression,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope {
            switch expression {
                case BoundVariableExpression{Variable: ParameterSymbol parameter} {
                    return trackReturnOnly && IsReturnOnlyBorrowParameter(parameter)
                }
                case BoundVariableExpression{Variable: LocalVariableSymbol local} variable {
                    if local.RefKind == RefKind.None && local.Type is not ByRefTypeSymbol {
                        return !trackReturnOnly & ReadLocalStorageScope(local, variable.Syntax)
                    }
                    if TryReadCapturedAliasFromState(local, state) is {} captured {
                        return captured.HasScopedTarget
                    }
                    if local.ManagedReferenceOrigin is {} origin {
                        let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                        if seen.Add(local) {
                            try {
                                return ReadSlotBorrowScope(origin, state, seen)
                            } finally {
                                seen.Remove(local)
                            }
                        }
                    }
                    return false
                }
                case addr is BoundAddressOfExpression {
                    return !addr.IsUnmanaged & ReadSlotBorrowScope(addr.Operand, state, visited)
                }
                case deref is BoundDereferenceExpression {
                    return ReadSlotBorrowScope(deref.Operand, state, visited)
                }
                case field is BoundFieldAccessExpression {
                    return if field.Receiver is {} recv {
                        !Binder.IsReferenceTypeForConstraint(recv.Type) & ReadSlotBorrowScope(recv, state, visited)
                    } else {
                        false
                    }
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo, Type: ByRefTypeSymbol, Receiver: {} recv} {
                    return ReadPostArgumentRefTargetEscapeScope(recv, state, visited)
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: {} recv} {
                    return !Binder.IsReferenceTypeForConstraint(recv.Type) & ReadSlotBorrowScope(recv, state, visited)
                }
                case tuple is BoundTupleElementAccessExpression {
                    return ReadSlotBorrowScope(tuple.Receiver, state, visited)
                }
                case block is BoundBlockExpression {
                    return ReadSlotBorrowScope(block.Expression, state, visited)
                }
                case spill is BoundSpillSequenceExpression {
                    return ReadSlotBorrowScope(spill.Value, state, visited)
                }
                case cond is BoundConditionalExpression {
                    return ReadSlotBorrowScope(cond.WhenTrue, state, visited) |
                    ReadSlotBorrowScope(cond.WhenFalse, state, visited)
                }
                case cond is BoundConditionalAddressExpression {
                    return ReadSlotBorrowScope(cond.WhenTrueOperand, state, visited) |
                    ReadSlotBorrowScope(cond.WhenFalseOperand, state, visited)
                }
                default {
                    if evaluatedRefReturnTargets.TryGetValue(expression, out var captured) {
                        return captured.HasScopedTarget
                    }
                    return false
                }
            }
        }

        private func NewState() FlowState -> FlowState()

        private func CloneState(source FlowState) FlowState {
            let clone = FlowState()
            for local in source.ScopedLocals {
                clone.ScopedLocals.Add(local.Key, local.Value)
            }
            for ptr in source.CallerScopedPointers {
                clone.CallerScopedPointers.Add(ptr)
            }
            for ptr in source.PartialPointers {
                clone.PartialPointers.Add(ptr)
            }
            for entry in source.PointerTargets {
                if entry.Value.Count > 0 {
                    clone.PointerTargets[entry.Key] = HashSet[LocalVariableSymbol](
                        entry.Value,
                        ReferenceEqualityComparer.Instance
                    )
                }
            }
            return clone
        }

        private func ClearState(target FlowState) {
            target.ScopedLocals.Clear()
            target.PointerTargets.Clear()
            target.CallerScopedPointers.Clear()
            target.PartialPointers.Clear()
        }

        private func StateEquals(left FlowState, right FlowState) bool {
            if left.ScopedLocals.Count != right.ScopedLocals.Count ||
                !left.CallerScopedPointers.SetEquals(right.CallerScopedPointers) ||
                !left.PartialPointers.SetEquals(right.PartialPointers) ||
                left.PointerTargets.Count != right.PointerTargets.Count {
                return false
            }
            for entry in left.ScopedLocals {
                if ReadLocalScope(right, entry.Key).Depth != entry.Value.Depth {
                    return false
                }
            }
            for entry in left.PointerTargets {
                if !right.PointerTargets.TryGetValue(entry.Key, out var other) || !entry.Value.SetEquals(other) {
                    return false
                }
            }
            return true
        }

        private func ReadLocalScope(state FlowState, local VariableSymbol) EscapeScope -> state
            .ScopedLocals
            .GetValueOrDefault(local)

        private func StoreLocalScope(state FlowState, local VariableSymbol, valueScope EscapeScope) {
            if valueScope {
                state.ScopedLocals[local] = valueScope
                if tryTaintedAccumulator is {} acc {
                    acc.ScopedLocals[local] = ReadLocalScope(acc, local) | valueScope
                }
            } else {
                state.ScopedLocals.Remove(local)
            }
        }

        private func MarkLocalScoped(state FlowState, local VariableSymbol, valueScope EscapeScope) {
            state.ScopedLocals[local] = ReadLocalScope(state, local) | valueScope
            if tryTaintedAccumulator is {} acc {
                acc.ScopedLocals[local] = ReadLocalScope(acc, local) | valueScope
            }
        }

        private func UnionIntoChanged(target FlowState, source FlowState) bool {
            var changed = false
            for item in source.ScopedLocals {
                if item.Value.Depth > ReadLocalScope(target, item.Key).Depth {
                    target.ScopedLocals[item.Key] = item.Value
                    changed = true
                }
            }
            for ptr in source.CallerScopedPointers {
                if target.CallerScopedPointers.Add(ptr) {
                    changed = true
                }
            }
            for ptr in source.PartialPointers {
                if target.PartialPointers.Add(ptr) {
                    changed = true
                }
            }
            for entry in source.PointerTargets {
                if entry.Value.Count == 0 {
                    continue
                }
                if !target.PointerTargets.TryGetValue(entry.Key, out var existing) {
                    target.PointerTargets[entry.Key] = HashSet[LocalVariableSymbol](
                        entry.Value,
                        ReferenceEqualityComparer.Instance
                    )
                    changed = true
                } else {
                    for targetLocal in entry.Value {
                        if existing.Add(targetLocal) {
                            changed = true
                        }
                    }
                }
            }
            return changed
        }

        private func UnionInto(target FlowState, source FlowState) {
            let _ = UnionIntoChanged(target, source)
        }

        private func ReplaceState(target FlowState, source FlowState) {
            if !object.ReferenceEquals(target, source) {
                ClearState(target)
                UnionInto(target, source)
            }
        }

        private func ApplyPointerAssignment(state FlowState, pointer LocalVariableSymbol, captured CapturedAddress) {
            if captured.Targets.Count > 0 {
                state.PointerTargets[pointer] = HashSet[LocalVariableSymbol](
                    captured.Targets,
                    ReferenceEqualityComparer.Instance
                )
            } else {
                state.PointerTargets.Remove(pointer)
            }
            if captured.HasCallerTarget {
                state.CallerScopedPointers.Add(pointer)
            } else {
                state.CallerScopedPointers.Remove(pointer)
            }
            if captured.IsPartialTarget {
                state.PartialPointers.Add(pointer)
            } else {
                state.PartialPointers.Remove(pointer)
            }
            let pointerScope = captured.HasScopedTarget | IsFunctionScopedLocal(pointer)
            if pointerScope {
                state.ScopedLocals[pointer] = pointerScope
            } else {
                state.ScopedLocals.Remove(pointer)
            }
            if tryTaintedAccumulator is {} acc {
                if captured.Targets.Count > 0 {
                    if !acc.PointerTargets.TryGetValue(pointer, out var accTargets) {
                        acc.PointerTargets[pointer] = HashSet[LocalVariableSymbol](
                            captured.Targets,
                            ReferenceEqualityComparer.Instance
                        )
                    } else {
                        for targetLocal in captured.Targets {
                            accTargets.Add(targetLocal)
                        }
                    }
                }
                if captured.HasCallerTarget {
                    acc.CallerScopedPointers.Add(pointer)
                }
                if captured.IsPartialTarget {
                    acc.PartialPointers.Add(pointer)
                }
                if pointerScope {
                    acc.ScopedLocals[pointer] = ReadLocalScope(acc, pointer) | pointerScope
                }
            }
        }

        private func MergeCapturedAddress(target CapturedAddress, source CapturedAddress) {
            for t in source.Targets {
                target.Targets.Add(t)
            }
            if source.HasCallerTarget {
                target.HasCallerTarget = true
            }
            target.HasScopedTarget = target.HasScopedTarget | source.HasScopedTarget
            if source.IsPartialTarget {
                target.IsPartialTarget = true
            }
        }

        private func ContainsPointerIndirection(
            expression BoundExpression
        ) bool -> evaluatedRefReturnTargets.ContainsKey(expression) || switch expression {
            case BoundDereferenceExpression: true
            case BoundVariableExpression{Variable: {Type: ByRefTypeSymbol}}: true
            case BoundFieldAccessExpression{Receiver: {} recv}: ContainsPointerIndirection(recv)
            case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: {} recv}: ContainsPointerIndirection(
                recv
            )
            case tuple is BoundTupleElementAccessExpression: ContainsPointerIndirection(tuple.Receiver)
            case addr is BoundAddressOfExpression: ContainsPointerIndirection(addr.Operand)
            case condAddr is BoundConditionalAddressExpression: ContainsPointerIndirection(condAddr.WhenTrueOperand) ||
                ContainsPointerIndirection(condAddr.WhenFalseOperand)
            case cond is BoundConditionalExpression: ContainsPointerIndirection(cond.WhenTrue) ||
                ContainsPointerIndirection(cond.WhenFalse)
            case block is BoundBlockExpression: ContainsPointerIndirection(block.Expression)
            case spill is BoundSpillSequenceExpression: ContainsPointerIndirection(spill.Value)
            case conv is BoundConversionExpression: ContainsPointerIndirection(conv.Expression)
            default: false
        }

        private func TryCapturePointerTarget(
            operand BoundExpression,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?,
            fallbackScoped EscapeScope = default(EscapeScope)
        ) CapturedAddress? {
            if !ContainsPointerIndirection(operand) {
                return nil
            }
            let captured = CapturedAddress()
            if operand.Type is ByRefTypeSymbol {
                ExtractPointerTargetInfo(operand, fallbackScoped, state, captured, visited)
            } else {
                ExtractAddressTarget(operand, fallbackScoped, state, captured, visited)
            }
            return captured
        }

        private func ReadCapturedAddressEscapeScope(
            captured CapturedAddress,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope {
            var result = captured.HasScopedTarget
            for target in captured.Targets {
                result = result | HasFunctionLocalVariableEscapeScope(target, state, visited)
            }
            return result
        }

        private func ApplyCapturedAddressStore(
            captured CapturedAddress,
            sourceIsFunctionLocal EscapeScope,
            isWholeOverwrite bool,
            valueType TypeSymbol,
            location TextLocation,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]? = nil
        ) {
            if sourceIsFunctionLocal {
                for target in captured.Targets {
                    ApplyVariableStore(
                        target,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                if (
                    captured.HasCallerTarget || (captured.Targets.Count == 0 && (captured.HasScopedTarget.Depth == 0))
                ) &&
                    emitDiagnostics {
                    ReportStoreEscape(location, valueType)
                }
                return
            }
            if isWholeOverwrite && captured.SingleWholeLocal is {} wholeTarget {
                ApplyVariableStore(
                    wholeTarget,
                    sourceIsFunctionLocal: false,
                    isWholeOverwrite: true,
                    valueType,
                    location,
                    state,
                    emitDiagnostics,
                    visited
                )
            }
        }

        private func TryReadCapturedAliasFromState(local LocalVariableSymbol, state FlowState) CapturedAddress? {
            let hasTargets = state.PointerTargets.TryGetValue(local, out var ptrTargets)
            let hasCaller = state.CallerScopedPointers.Contains(local)
            let hasScoped = ReadLocalScope(state, local)
            let hasPartial = state.PartialPointers.Contains(local)
            if !hasTargets && !hasCaller && (hasScoped.Depth == 0) && !hasPartial {
                return nil
            }
            let captured = CapturedAddress()
            if hasTargets && ptrTargets != nil {
                for target in ptrTargets {
                    captured.Targets.Add(target)
                }
            }
            captured.HasCallerTarget = hasCaller
            captured.HasScopedTarget = hasScoped
            captured.IsPartialTarget = hasPartial
            return captured
        }

        private func ExtractPointerTargetInfo(
            expression BoundExpression,
            fallbackScoped EscapeScope,
            state FlowState,
            captured CapturedAddress,
            visited HashSet[LocalVariableSymbol]? = nil
        ) {
            if evaluatedRefReturnTargets.TryGetValue(expression, out var evalRefTarget) {
                MergeCapturedAddress(captured, evalRefTarget)
                return
            }
            switch expression {
                case addr is BoundAddressOfExpression {
                    ExtractAddressTarget(addr.Operand, fallbackScoped, state, captured, visited)
                }
                case condAddr is BoundConditionalAddressExpression {
                    captured.IsPartialTarget = true
                    ExtractAddressTarget(condAddr.WhenTrueOperand, fallbackScoped, state, captured, visited)
                    ExtractAddressTarget(condAddr.WhenFalseOperand, fallbackScoped, state, captured, visited)
                }
                case varExpr is BoundVariableExpression when varExpr.Variable is LocalVariableSymbol srcLocal &&
                    srcLocal is not ParameterSymbol &&
                    srcLocal.Type is ByRefTypeSymbol {
                    let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                    if !seen.Add(srcLocal) {
                        captured.HasScopedTarget = true
                        return
                    }
                    try {
                        if state.PointerTargets.TryGetValue(srcLocal, out var srcTargets) {
                            for targetLocal in srcTargets {
                                captured.Targets.Add(targetLocal)
                            }
                        }
                        if state.CallerScopedPointers.Contains(srcLocal) {
                            captured.HasCallerTarget = true
                        }
                        if state.PartialPointers.Contains(srcLocal) {
                            captured.IsPartialTarget = true
                        }
                        captured.HasScopedTarget = captured.HasScopedTarget | ReadLocalScope(
                            state,
                            srcLocal
                        ) | IsFunctionScopedLocal(srcLocal)
                        if !state.PointerTargets.ContainsKey(srcLocal) &&
                            !state.CallerScopedPointers.Contains(srcLocal) &&
                            !state.ScopedLocals.ContainsKey(srcLocal) &&
                            !IsFunctionScopedLocal(srcLocal) {
                            captured.HasCallerTarget = true
                        }
                    } finally {
                        seen.Remove(srcLocal)
                    }
                }
                case cond is BoundConditionalExpression {
                    captured.IsPartialTarget = true
                    ExtractPointerTargetInfo(cond.WhenTrue, fallbackScoped, state, captured, visited)
                    ExtractPointerTargetInfo(cond.WhenFalse, fallbackScoped, state, captured, visited)
                }
                case block is BoundBlockExpression {
                    ExtractPointerTargetInfo(block.Expression, fallbackScoped, state, captured, visited)
                }
                case spill is BoundSpillSequenceExpression {
                    ExtractPointerTargetInfo(spill.Value, fallbackScoped, state, captured, visited)
                }
                case conv is BoundConversionExpression {
                    ExtractPointerTargetInfo(conv.Expression, fallbackScoped, state, captured, visited)
                }
                case assign is BoundAssignmentExpression {
                    ExtractPointerTargetInfo(assign.Expression, fallbackScoped, state, captured, visited)
                }
                default {
                    captured.HasCallerTarget = true
                    captured.HasScopedTarget = captured.HasScopedTarget | fallbackScoped
                }
            }
        }

        private func ExtractAddressTarget(
            operand BoundExpression,
            fallbackScoped EscapeScope,
            state FlowState,
            captured CapturedAddress,
            visited HashSet[LocalVariableSymbol]?
        ) {
            if evaluatedRefReturnTargets.TryGetValue(operand, out var evalRefTarget) {
                MergeCapturedAddress(captured, evalRefTarget)
                return
            }
            switch operand {
                case varExpr is BoundVariableExpression {
                    switch varExpr.Variable {
                        case parameter is ParameterSymbol {
                            if trackReturnOnly && IsReturnChannel(parameter) {
                                captured.Targets.Add(parameter)
                            } else if trackLexicalSlots {
                                captured.HasCallerTarget = true
                            } else if parameter.IsReceiverParameter {
                                if IsExplicitlyScopedReceiver(parameter) {
                                    captured.HasScopedTarget = true
                                } else {
                                    captured.HasCallerTarget = true
                                }
                            } else {
                                if parameter.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal {
                                    captured.HasScopedTarget = true
                                }
                                let destinationIsScoped = parameter.RefKind == RefKind.None && parameter.IsScoped
                                if !destinationIsScoped {
                                    captured.HasCallerTarget = true
                                }
                            }
                        }
                        case local is LocalVariableSymbol {
                            if trackLexicalSlots && ConversionClassifier.IsImplicitInTemp(local) {
                                captured.HasScopedTarget = captured.HasScopedTarget |
                                ReadLocalStorageScope(local, varExpr.Syntax)
                            }
                            if IsFunctionScopedLocal(local) {
                                captured.HasScopedTarget = true
                            }
                            if local.RefKind != RefKind.None &&
                                TryReadCapturedAliasFromState(local, state) is {} refAlias {
                                MergeCapturedAddress(captured, refAlias)
                            } else if !IsFunctionScopedLocal(local) {
                                if local.RefKind != RefKind.None {
                                    captured.IsPartialTarget = true
                                }
                                captured.Targets.Add(local)
                            }
                        }
                        default {
                            captured.HasCallerTarget = true
                        }
                    }
                }
                case fa is BoundFieldAccessExpression {
                    captured.IsPartialTarget = true
                    if fa.Receiver is {} recv && !Binder.IsReferenceTypeForConstraint(recv.Type) {
                        ExtractAddressTarget(recv, fallbackScoped, state, captured, visited)
                    } else {
                        captured.HasCallerTarget = true
                    }
                }
                case clrField is BoundClrPropertyAccessExpression when clrField.Member is FieldInfo {
                    captured.IsPartialTarget = true
                    if clrField.Receiver is {} recv && !Binder.IsReferenceTypeForConstraint(recv.Type) {
                        ExtractAddressTarget(recv, fallbackScoped, state, captured, visited)
                    } else {
                        captured.HasCallerTarget = true
                    }
                }
                case tuple is BoundTupleElementAccessExpression {
                    captured.IsPartialTarget = true
                    ExtractAddressTarget(tuple.Receiver, fallbackScoped, state, captured, visited)
                }
                case deref is BoundDereferenceExpression {
                    ExtractPointerTargetInfo(deref.Operand, fallbackScoped, state, captured, visited)
                }
                case condAddr is BoundConditionalAddressExpression {
                    captured.IsPartialTarget = true
                    ExtractAddressTarget(condAddr.WhenTrueOperand, fallbackScoped, state, captured, visited)
                    ExtractAddressTarget(condAddr.WhenFalseOperand, fallbackScoped, state, captured, visited)
                }
                case cond is BoundConditionalExpression {
                    captured.IsPartialTarget = true
                    ExtractAddressTarget(cond.WhenTrue, fallbackScoped, state, captured, visited)
                    ExtractAddressTarget(cond.WhenFalse, fallbackScoped, state, captured, visited)
                }
                case block is BoundBlockExpression {
                    ExtractAddressTarget(block.Expression, fallbackScoped, state, captured, visited)
                }
                case spill is BoundSpillSequenceExpression {
                    ExtractAddressTarget(spill.Value, fallbackScoped, state, captured, visited)
                }
                case conv is BoundConversionExpression {
                    ExtractAddressTarget(conv.Expression, fallbackScoped, state, captured, visited)
                }
                default {
                    if RefCapabilities.TryGetRefReturnEscapeSources(
                        operand,
                        out var callReceiver,
                        out _,
                        out var byRefArgs,
                        out var byValByRefLikeArgs,
                        out _,
                        widenUnverifiedOut: true
                    ) {
                        captured.IsPartialTarget = true
                        var foundAny = false
                        if callReceiver != nil && TypeSymbol.IsByRefLike(UnwrapByRefType(callReceiver.Type)) {
                            foundAny = true
                            ExtractAddressTarget(callReceiver, fallbackScoped, state, captured, visited)
                        }
                        for arg in byRefArgs {
                            if TypeSymbol.IsByRefLike(UnwrapByRefType(arg.Type)) {
                                foundAny = true
                                ExtractAddressTarget(arg, fallbackScoped, state, captured, visited)
                            }
                        }
                        for arg in byValByRefLikeArgs {
                            foundAny = true
                            ExtractAddressTarget(arg, fallbackScoped, state, captured, visited)
                        }
                        if !foundAny {
                            captured.HasCallerTarget = true
                        }
                        captured.HasScopedTarget = captured.HasScopedTarget | fallbackScoped
                        return
                    }
                    captured.HasCallerTarget = true
                    captured.HasScopedTarget = captured.HasScopedTarget | fallbackScoped
                }
            }
        }

        private func ContainsControlFlowTransfer(statement BoundStatement?) bool {
            if statement == nil {
                return false
            }
            switch statement {
                case BoundLabelStatement or BoundGotoStatement or BoundConditionalGotoStatement {
                    return true
                }
                case block is BoundBlockStatement {
                    for stmt in block.Statements {
                        if ContainsControlFlowTransfer(stmt) {
                            return true
                        }
                    }
                    return false
                }
                case ifStmt is BoundIfStatement {
                    return ContainsControlFlowTransfer(ifStmt.ThenStatement) ||
                        ContainsControlFlowTransfer(ifStmt.ElseStatement)
                }
                case sw is BoundPatternSwitchStatement {
                    for arm in sw.Arms {
                        if ContainsControlFlowTransfer(arm.Body) {
                            return true
                        }
                    }
                    return false
                }
                case tryStmt is BoundTryStatement {
                    if ContainsControlFlowTransfer(tryStmt.TryBlock) ||
                        ContainsControlFlowTransfer(tryStmt.FinallyBlock) {
                        return true
                    }
                    for clause in tryStmt.CatchClauses {
                        if ContainsControlFlowTransfer(clause.Body) {
                            return true
                        }
                    }
                    return false
                }
                case fixedStmt is BoundFixedStatement {
                    return ContainsControlFlowTransfer(fixedStmt.Body)
                }
                case loop is BoundLoopStatement {
                    switch loop {
                        case forRange is BoundForRangeStatement {
                            return ContainsControlFlowTransfer(forRange.Body)
                        }
                        case awaitForRange is BoundAwaitForRangeStatement {
                            return ContainsControlFlowTransfer(awaitForRange.Body)
                        }
                        case forInf is BoundForInfiniteStatement {
                            return ContainsControlFlowTransfer(forInf.Body)
                        }
                        case forEllipsis is BoundForEllipsisStatement {
                            return ContainsControlFlowTransfer(forEllipsis.Body)
                        }
                        default {
                            return true
                        }
                    }
                }
                default {
                    return false
                }
            }
        }

        private func RecordJumpState(jumps Dictionary[BoundLabel, FlowState]?, target BoundLabel, source FlowState) {
            if jumps == nil {
                return
            }
            if !jumps.TryGetValue(target, out var existing) {
                jumps[target] = CloneState(source)
                return
            }
            UnionInto(existing, source)
        }

        private func CollectNestedLabels(statement BoundStatement?, sink HashSet[BoundLabel]) {
            if statement == nil {
                return
            }
            switch statement {
                case lbl is BoundLabelStatement {
                    sink.Add(lbl.Label)
                }
                case block is BoundBlockStatement {
                    for s in block.Statements {
                        CollectNestedLabels(s, sink)
                    }
                }
                case ifStmt is BoundIfStatement {
                    CollectNestedLabels(ifStmt.ThenStatement, sink)
                    CollectNestedLabels(ifStmt.ElseStatement, sink)
                }
                case sw is BoundPatternSwitchStatement {
                    for arm in sw.Arms {
                        CollectNestedLabels(arm.Body, sink)
                    }
                }
                case tryStmt is BoundTryStatement {
                    CollectNestedLabels(tryStmt.TryBlock, sink)
                    for clause in tryStmt.CatchClauses {
                        CollectNestedLabels(clause.Body, sink)
                    }
                    CollectNestedLabels(tryStmt.FinallyBlock, sink)
                }
                case fixedStmt is BoundFixedStatement {
                    CollectNestedLabels(fixedStmt.Body, sink)
                }
                case loop is BoundLoopStatement {
                    switch loop {
                        case forRange is BoundForRangeStatement {
                            CollectNestedLabels(forRange.Body, sink)
                        }
                        case awaitForRange is BoundAwaitForRangeStatement {
                            CollectNestedLabels(awaitForRange.Body, sink)
                        }
                        case forInf is BoundForInfiniteStatement {
                            CollectNestedLabels(forInf.Body, sink)
                        }
                        case forEllipsis is BoundForEllipsisStatement {
                            CollectNestedLabels(forEllipsis.Body, sink)
                        }
                    }
                }
            }
        }

        private func StatementContainsAnyLabel(
            statement BoundStatement?,
            labels Dictionary[BoundLabel, FlowState]?
        ) bool {
            if statement == nil || labels == nil || labels.Count == 0 {
                return false
            }
            let found = HashSet[BoundLabel]()
            CollectNestedLabels(statement, found)
            for lbl in found {
                if labels.ContainsKey(lbl) {
                    return true
                }
            }
            return false
        }

        private func StatementCanThrow(statement BoundStatement?) bool {
            if statement == nil {
                return false
            }
            switch statement {
                case block is BoundBlockStatement {
                    for s in block.Statements {
                        if StatementCanThrow(s) {
                            return true
                        }
                    }
                    return false
                }
                case decl is BoundVariableDeclaration {
                    return decl.Initializer != nil && ExpressionCanThrow(decl.Initializer)
                }
                case exprStmt is BoundExpressionStatement {
                    return ExpressionCanThrow(exprStmt.Expression)
                }
                case ret is BoundReturnStatement {
                    return ret.Expression != nil && ExpressionCanThrow(ret.Expression)
                }
                case BoundLabelStatement or BoundGotoStatement {
                    return false
                }
                case condGoto is BoundConditionalGotoStatement {
                    return ExpressionCanThrow(condGoto.Condition)
                }
                case ifStmt is BoundIfStatement {
                    return ExpressionCanThrow(ifStmt.Condition) ||
                        StatementCanThrow(ifStmt.ThenStatement) ||
                        StatementCanThrow(ifStmt.ElseStatement)
                }
                case tryStmt is BoundTryStatement {
                    return StatementCanThrow(tryStmt.TryBlock) || StatementCanThrow(tryStmt.FinallyBlock)
                }
                default {
                    return true
                }
            }
        }

        private func ConversionCanThrow(conv BoundConversionExpression) bool {
            let source = conv.Expression.Type
            let target = conv.Type
            if source == TypeSymbol.Never {
                return true
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
                return false
            }
            if source == TypeSymbol.Null {
                return !Binder.IsReferenceTypeForConstraint(target) &&
                    !target.IsStatedNullable &&
                    target is not PointerTypeSymbol &&
                    target is not FunctionPointerTypeSymbol
            }
            if StatementBinderHandleQueries.TryGetCoreNumericPrimitiveFullName(source, out _) &&
                StatementBinderHandleQueries.TryGetCoreNumericPrimitiveFullName(target, out _) {
                return conv.IsChecked
            }
            if target.TryGetStatedNullableUnderlying(out var targetUnderlying) &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, targetUnderlying) {
                return false
            }
            if Binder.IsReferenceTypeForConstraint(source) && Binder.IsReferenceTypeForConstraint(target) {
                let classification = Conversion.Classify(source, target)
                return !(classification.Exists && (classification.IsIdentity || classification.IsImplicit))
            }
            return true
        }

        private func ExpressionCanThrow(expression BoundExpression?) bool {
            if expression == nil {
                return false
            }
            if StatementBinder.StaticMemberAccessRunsUserCode(expression) {
                return true
            }
            switch expression {
                case BoundLiteralExpression or
                    BoundDefaultExpression or
                    BoundUtf8StringExpression or
                    BoundVariableExpression or
                    BoundTypeOfExpression or
                    BoundSizeOfExpression or
                    BoundErrorExpression {
                    return false
                }
                case literal is BoundFunctionLiteralExpression {
                    return literal.ClosedFirstArgument != nil && ExpressionCanThrow(literal.ClosedFirstArgument)
                }
                case addr is BoundAddressOfExpression {
                    return ExpressionCanThrow(addr.Operand)
                }
                case assign is BoundAssignmentExpression {
                    return ExpressionCanThrow(assign.Expression)
                }
                case fieldAssign is BoundFieldAssignmentExpression {
                    if fieldAssign.ReceiverExpression is {} recvExpr {
                        if Binder.IsReferenceTypeForConstraint(UnwrapByRefType(recvExpr.Type)) ||
                            ExpressionCanThrow(recvExpr) {
                            return true
                        }
                    } else if fieldAssign.Receiver is {} recvVar &&
                        Binder.IsReferenceTypeForConstraint(UnwrapByRefType(recvVar.Type)) {
                        return true
                    }
                    return ExpressionCanThrow(fieldAssign.Value)
                }
                case fa is BoundFieldAccessExpression {
                    return fa.Receiver != nil &&
                        (
                            Binder.IsReferenceTypeForConstraint(UnwrapByRefType(fa.Receiver.Type)) ||
                                ExpressionCanThrow(fa.Receiver)
                        )
                }
                case conv is BoundConversionExpression {
                    return ExpressionCanThrow(conv.Expression) || ConversionCanThrow(conv)
                }
                case cond is BoundConditionalExpression {
                    return ExpressionCanThrow(cond.Condition) ||
                        ExpressionCanThrow(cond.WhenTrue) ||
                        ExpressionCanThrow(cond.WhenFalse)
                }
                case block is BoundBlockExpression {
                    for s in block.Statements {
                        if StatementCanThrow(s) {
                            return true
                        }
                    }
                    return ExpressionCanThrow(block.Expression)
                }
                default {
                    return true
                }
            }
        }

        private func StatementContainsThrowingFinally(statement BoundStatement?) bool {
            if statement == nil {
                return false
            }
            switch statement {
                case block is BoundBlockStatement {
                    for s in block.Statements {
                        if StatementContainsThrowingFinally(s) {
                            return true
                        }
                    }
                    return false
                }
                case tryStmt is BoundTryStatement {
                    if tryStmt.FinallyBlock != nil && StatementCanThrow(tryStmt.FinallyBlock) {
                        return true
                    }
                    if StatementContainsThrowingFinally(tryStmt.TryBlock) {
                        return true
                    }
                    for clause in tryStmt.CatchClauses {
                        if StatementContainsThrowingFinally(clause.Body) {
                            return true
                        }
                    }
                    return StatementContainsThrowingFinally(tryStmt.FinallyBlock)
                }
                case ifStmt is BoundIfStatement {
                    return StatementContainsThrowingFinally(ifStmt.ThenStatement) ||
                        StatementContainsThrowingFinally(ifStmt.ElseStatement)
                }
                case sw is BoundPatternSwitchStatement {
                    for arm in sw.Arms {
                        if StatementContainsThrowingFinally(arm.Body) {
                            return true
                        }
                    }
                    return false
                }
                case fixedStmt is BoundFixedStatement {
                    return StatementContainsThrowingFinally(fixedStmt.Body)
                }
                default {
                    return false
                }
            }
        }

        private func AnalyzeBlock(
            block BoundBlockStatement,
            entryState FlowState,
            emitDiagnostics bool,
            outerJumpExits Dictionary[BoundLabel, FlowState]? = nil,
            incomingLabelJumps Dictionary[BoundLabel, FlowState]? = nil,
            allowNormalEntry bool = true,
            reuseEntryState bool = false
        )(ExitState FlowState, NormalFallthrough bool) {
            if !ContainsControlFlowTransfer(block) && (incomingLabelJumps == nil || incomingLabelJumps.Count == 0) {
                if !allowNormalEntry {
                    return (NewState(), false)
                }
                let state = if reuseEntryState { entryState } else { CloneState(entryState) }
                var fallsThrough = true
                for stmt in block.Statements {
                    if !SimulateStatement(stmt, state, emitDiagnostics, outerJumpExits) {
                        fallsThrough = false
                        break
                    }
                }
                return (state, fallsThrough)
            }
            let flattened = Lowerer.Flatten(block)
            let externalEntries = if incomingLabelJumps != nil && incomingLabelJumps.Count > 0 {
                cast[IEnumerable[BoundLabel]?](incomingLabelJumps.Keys)
            } else {
                default(IEnumerable[BoundLabel]?)
            }
            let graph = ControlFlowGraph.CreateWithCompoundGotoReachability(flattened, externalEntries)
            let localLabelBlocks = Dictionary[BoundLabel, ControlFlowGraph.BasicBlock]()
            let nestedLabelBlocks = Dictionary[BoundLabel, ControlFlowGraph.BasicBlock]()
            for b in graph.Blocks {
                if b.Statements.Count > 0 && b.Statements[0] is BoundLabelStatement lbl {
                    localLabelBlocks[lbl.Label] = b
                }
                for stmt in b.Statements {
                    if stmt is BoundPatternSwitchStatement or
                        BoundTryStatement or
                        BoundFixedStatement or
                        BoundLoopStatement {
                        let nested = HashSet[BoundLabel]()
                        CollectNestedLabels(stmt, nested)
                        for lbl in nested {
                            if !localLabelBlocks.ContainsKey(lbl) {
                                nestedLabelBlocks[lbl] = b
                            }
                        }
                    }
                }
            }
            let localExternalJumps = Dictionary[BoundLabel, FlowState]()
            let nestedIncomingJumps = Dictionary[BoundLabel, FlowState]()
            if incomingLabelJumps != nil {
                for entry in incomingLabelJumps {
                    if localLabelBlocks.ContainsKey(entry.Key) {
                        RecordJumpState(localExternalJumps, entry.Key, entry.Value)
                    } else if nestedLabelBlocks.ContainsKey(entry.Key) {
                        RecordJumpState(nestedIncomingJumps, entry.Key, entry.Value)
                    }
                }
            }
            let inStates = Dictionary[ControlFlowGraph.BasicBlock, FlowState](ReferenceEqualityComparer.Instance)
            let inHasNormalFlow = Dictionary[ControlFlowGraph.BasicBlock, bool](ReferenceEqualityComparer.Instance)
            let outStates = Dictionary[ControlFlowGraph.BasicBlock, FlowState](ReferenceEqualityComparer.Instance)
            let blockFallsThrough = Dictionary[ControlFlowGraph.BasicBlock, bool](ReferenceEqualityComparer.Instance)
            let worklist = Queue[ControlFlowGraph.BasicBlock]()
            let queued = HashSet[ControlFlowGraph.BasicBlock](ReferenceEqualityComparer.Instance)
            if allowNormalEntry {
                let startState = CloneState(entryState)
                inStates[graph.Start] = startState
                inHasNormalFlow[graph.Start] = true
                outStates[graph.Start] = CloneState(startState)
                blockFallsThrough[graph.Start] = true
                for edge in graph.Start.Outgoing {
                    if queued.Add(edge.To) {
                        worklist.Enqueue(edge.To)
                    }
                }
            }
            for entry in localExternalJumps {
                if localLabelBlocks.TryGetValue(entry.Key, out var targetBlock) && queued.Add(targetBlock) {
                    worklist.Enqueue(targetBlock)
                }
            }
            for entry in nestedIncomingJumps {
                if nestedLabelBlocks.TryGetValue(entry.Key, out var targetBlock) && queued.Add(targetBlock) {
                    worklist.Enqueue(targetBlock)
                }
            }
            while worklist.Count > 0 {
                let current = worklist.Dequeue()
                queued.Remove(current)
                let merged = NewState()
                var hasNormalPred = false
                for edge in current.Incoming {
                    if outStates.TryGetValue(edge.From, out var predOut) {
                        UnionInto(merged, predOut)
                        hasNormalPred = true
                    }
                }
                if current.Statements.Count > 0 &&
                    current.Statements[0] is BoundLabelStatement leadingLabel &&
                    localExternalJumps.TryGetValue(leadingLabel.Label, out var extJump) {
                    UnionInto(merged, extJump)
                    hasNormalPred = true
                }
                let blockNestedJumps = Dictionary[BoundLabel, FlowState]()
                for entry in nestedIncomingJumps {
                    if nestedLabelBlocks.TryGetValue(entry.Key, out var ownerBlock) &&
                        object.ReferenceEquals(ownerBlock, current) {
                        blockNestedJumps[entry.Key] = CloneState(entry.Value)
                    }
                }
                let hasNestedJump = blockNestedJumps.Count > 0
                if !hasNormalPred && !hasNestedJump {
                    continue
                }
                let prevNormal = inHasNormalFlow.TryGetValue(current, out var existingNormal) && existingNormal
                if inStates.TryGetValue(current, out var existingIn) &&
                    StateEquals(existingIn, merged) &&
                    prevNormal == hasNormalPred &&
                    !hasNestedJump {
                    continue
                }
                inStates[current] = merged
                inHasNormalFlow[current] = hasNormalPred
                let blockOut = CloneState(merged)
                let blockOuterJumps = Dictionary[BoundLabel, FlowState]()
                var currentFallsThrough = hasNormalPred
                if !current.IsStart && !current.IsEnd {
                    var active = hasNormalPred
                    for stmt in current.Statements {
                        let hasStmtNested = hasNestedJump && StatementContainsAnyLabel(stmt, blockNestedJumps)
                        if !active && !hasStmtNested {
                            continue
                        }
                        let stmtJumps = if hasStmtNested {
                            blockNestedJumps
                        } else {
                            default(Dictionary[BoundLabel, FlowState]?)
                        }
                        if !active {
                            ClearState(blockOut)
                        }
                        active = SimulateStatement(
                            stmt,
                            blockOut,
                            emitDiagnostics: false,
                            blockOuterJumps,
                            stmtJumps,
                            allowNormalEntry: active
                        )
                    }
                    currentFallsThrough = active
                    if active && current.Statements.Count > 0 {
                        let lastStmt = current.Statements[current.Statements.Count - 1]
                        if lastStmt is BoundGotoStatement g && !localLabelBlocks.ContainsKey(g.Label) {
                            RecordJumpState(blockOuterJumps, g.Label, blockOut)
                            currentFallsThrough = false
                        } else if lastStmt is BoundConditionalGotoStatement cg &&
                            !localLabelBlocks.ContainsKey(cg.Label) {
                            RecordJumpState(blockOuterJumps, cg.Label, blockOut)
                        }
                    }
                }
                blockFallsThrough[current] = currentFallsThrough
                for entry in blockOuterJumps {
                    if localLabelBlocks.TryGetValue(entry.Key, out var targetBlock) {
                        var grew = false
                        if !localExternalJumps.TryGetValue(entry.Key, out var existingExt) {
                            localExternalJumps[entry.Key] = CloneState(entry.Value)
                            grew = true
                        } else {
                            grew = UnionIntoChanged(existingExt, entry.Value)
                        }
                        if (grew || !inStates.ContainsKey(targetBlock)) && queued.Add(targetBlock) {
                            worklist.Enqueue(targetBlock)
                        }
                    } else if nestedLabelBlocks.TryGetValue(entry.Key, out var nestedBlock) {
                        var grew = false
                        if !nestedIncomingJumps.TryGetValue(entry.Key, out var existingNested) {
                            nestedIncomingJumps[entry.Key] = CloneState(entry.Value)
                            grew = true
                        } else {
                            grew = UnionIntoChanged(existingNested, entry.Value)
                        }
                        if grew && queued.Add(nestedBlock) {
                            worklist.Enqueue(nestedBlock)
                        }
                    } else {
                        RecordJumpState(outerJumpExits, entry.Key, entry.Value)
                    }
                }
                if currentFallsThrough &&
                    (!outStates.TryGetValue(current, out var existingOut) || !StateEquals(existingOut, blockOut)) {
                    outStates[current] = blockOut
                    for edge in current.Outgoing {
                        if queued.Add(edge.To) {
                            worklist.Enqueue(edge.To)
                        }
                    }
                }
            }
            if emitDiagnostics {
                for current in graph.Blocks {
                    if current.IsStart || current.IsEnd {
                        continue
                    }
                    let hasNormal = inHasNormalFlow.TryGetValue(current, out var norm) && norm
                    let blockNestedJumps = Dictionary[BoundLabel, FlowState]()
                    for entry in nestedIncomingJumps {
                        if nestedLabelBlocks.TryGetValue(entry.Key, out var ownerBlock) &&
                            object.ReferenceEquals(ownerBlock, current) {
                            blockNestedJumps[entry.Key] = CloneState(entry.Value)
                        }
                    }
                    let hasNested = blockNestedJumps.Count > 0
                    if !hasNormal && !hasNested {
                        // Still check unreachable top-level blocks with empty state so direct scoped escapes report.
                        let savedAcc = tryTaintedAccumulator
                        tryTaintedAccumulator = nil
                        try {
                            let emptyState = NewState()
                            for stmt in current.Statements {
                                if !SimulateStatement(stmt, emptyState, emitDiagnostics: true, outerJumpExits: nil) {
                                    break
                                }
                            }
                        } finally {
                            tryTaintedAccumulator = savedAcc
                        }
                        continue
                    }
                    let blockIn = if hasNormal && inStates.TryGetValue(current, out var convergedIn) {
                        CloneState(convergedIn)
                    } else {
                        NewState()
                    }
                    var active = hasNormal
                    for stmt in current.Statements {
                        let hasStmtNested = hasNested && StatementContainsAnyLabel(stmt, blockNestedJumps)
                        if !active && !hasStmtNested {
                            continue
                        }
                        let stmtJumps = if hasStmtNested {
                            blockNestedJumps
                        } else {
                            default(Dictionary[BoundLabel, FlowState]?)
                        }
                        if !active {
                            ClearState(blockIn)
                        }
                        active = SimulateStatement(
                            stmt,
                            blockIn,
                            emitDiagnostics: true,
                            outerJumpExits: nil,
                            stmtJumps,
                            allowNormalEntry: active
                        )
                    }
                }
            }
            let normalExit = NewState()
            var hasNormalExit = false
            for edge in graph.End.Incoming {
                if !outStates.TryGetValue(edge.From, out var predOut) {
                    continue
                }
                if blockFallsThrough.TryGetValue(edge.From, out var fell) && !fell {
                    continue
                }
                if edge.From.Statements.Count > 0 {
                    let lastStmt = edge.From.Statements[edge.From.Statements.Count - 1]
                    if lastStmt is BoundReturnStatement or BoundThrowStatement or BoundRethrowStatement {
                        continue
                    }
                    if lastStmt is BoundGotoStatement g && !localLabelBlocks.ContainsKey(g.Label) {
                        continue
                    }
                    if lastStmt is BoundConditionalGotoStatement cg &&
                        !localLabelBlocks.ContainsKey(cg.Label) &&
                        edge.Condition != nil {
                        continue
                    }
                }
                hasNormalExit = true
                UnionInto(normalExit, predOut)
            }
            return (normalExit, hasNormalExit)
        }

        private func SimulateLoopBody(
            body BoundStatement,
            continueLabel BoundLabel?,
            breakLabel BoundLabel?,
            state FlowState,
            emitDiagnostics bool,
            outerJumpExits Dictionary[BoundLabel, FlowState]?
        ) {
            let loopIn = CloneState(state)
            let loopBreakExit = NewState()
            var changed = true
            while changed {
                changed = false
                let iterState = CloneState(loopIn)
                let bodyJumps = Dictionary[BoundLabel, FlowState]()
                let fellThrough = SimulateStatement(body, iterState, emitDiagnostics: false, bodyJumps)
                if fellThrough && UnionIntoChanged(loopIn, iterState) {
                    changed = true
                }
                for entry in bodyJumps {
                    if continueLabel != nil && entry.Key == continueLabel {
                        if UnionIntoChanged(loopIn, entry.Value) {
                            changed = true
                        }
                    } else if breakLabel != nil && entry.Key == breakLabel {
                        UnionInto(loopBreakExit, entry.Value)
                    } else {
                        RecordJumpState(outerJumpExits, entry.Key, entry.Value)
                    }
                }
            }
            if emitDiagnostics {
                let checkState = CloneState(loopIn)
                let _ = SimulateStatement(body, checkState, emitDiagnostics: true, outerJumpExits: nil)
                UnionInto(loopIn, checkState)
            }
            UnionInto(loopIn, loopBreakExit)
            ReplaceState(state, loopIn)
        }

        private func SimulateStatement(
            statement BoundStatement,
            state FlowState,
            emitDiagnostics bool,
            outerJumpExits Dictionary[BoundLabel, FlowState]? = nil,
            incomingLabelJumps Dictionary[BoundLabel, FlowState]? = nil,
            allowNormalEntry bool = true
        ) bool {
            switch statement {
                case block is BoundBlockStatement {
                    let (outState, fallsThrough) = AnalyzeBlock(
                        block,
                        state,
                        emitDiagnostics,
                        outerJumpExits,
                        incomingLabelJumps,
                        allowNormalEntry,
                        reuseEntryState: true
                    )
                    ReplaceState(state, outState)
                    return fallsThrough
                }
                case decl is BoundVariableDeclaration {
                    var initScoped EscapeScope = false
                    if decl.Initializer is {} init {
                        initScoped = EvaluateExpression(init, state, emitDiagnostics)
                    }
                    if decl.Variable is LocalVariableSymbol local && local is not ParameterSymbol {
                        if local.RefKind != RefKind.None {
                            let origin = local.ManagedReferenceOrigin ?? decl.Initializer
                            if origin != nil {
                                let captured = CapturedAddress()
                                ExtractAddressTarget(origin, initScoped, state, captured, visited: nil)
                                if trackLexicalSlots {
                                    captured.HasScopedTarget = ReadSlotBorrowScope(origin, state, nil)
                                    if emitDiagnostics {
                                        CheckSlotBorrowStore(
                                            local,
                                            captured.HasScopedTarget,
                                            origin.Syntax?.Location ?? decl.Syntax?.Location ?? default(TextLocation)
                                        )
                                    }
                                }
                                ApplyPointerAssignment(state, local, captured)
                            } else if initScoped {
                                MarkLocalScoped(state, local, initScoped)
                            } else {
                                state.ScopedLocals.Remove(local)
                            }
                        } else if TypeSymbol.IsByRefLike(UnwrapByRefType(local.Type)) ||
                            (trackLexicalSlots && local.Type is ByRefTypeSymbol) {
                            if emitDiagnostics {
                                CheckSlotBorrowStore(
                                    local,
                                    initScoped,
                                    decl.Initializer?.Syntax?.Location ?? decl.Syntax?.Location ?? default(TextLocation)
                                )
                            }
                            if local.Type is ByRefTypeSymbol {
                                let captured = CapturedAddress()
                                if decl.Initializer is {} initExpr {
                                    ExtractPointerTargetInfo(initExpr, initScoped, state, captured)
                                }
                                if trackLexicalSlots {
                                    captured.HasScopedTarget = initScoped
                                }
                                ApplyPointerAssignment(state, local, captured)
                            } else if (initScoped.Depth != 0) || IsFunctionScopedLocal(local) {
                                MarkLocalScoped(state, local, initScoped | IsFunctionScopedLocal(local))
                            } else {
                                state.ScopedLocals.Remove(local)
                            }
                        }
                    }
                    if trackLexicalSlots &&
                        decl.Variable is GlobalVariableSymbol{RequiresEntryPointLocalStorage: true} global {
                        if emitDiagnostics {
                            CheckSlotBorrowStore(
                                global,
                                initScoped,
                                decl.Initializer?.Syntax?.Location ?? decl.Syntax?.Location ?? default(TextLocation)
                            )
                        }
                        StoreLocalScope(state, global, initScoped)
                    }
                    return decl.Initializer?.Type != TypeSymbol.Never
                }
                case exprStmt is BoundExpressionStatement {
                    let _ = EvaluateExpression(exprStmt.Expression, state, emitDiagnostics)
                    return exprStmt.Expression.Type != TypeSymbol.Never
                }
                case ret is BoundReturnStatement {
                    if ret.Expression is {} expr {
                        let valueScoped = EvaluateExpression(expr, state, emitDiagnostics)
                        if emitDiagnostics &&
                            !ret.IsRef &&
                            TypeSymbol.IsByRefLike(expr.Type) &&
                            (valueScoped.Depth != 0) &&
                            expr is not BoundVariableExpression{Variable: LocalVariableSymbol{Name: "$$returnTemp"}} {
                            let location = if ret.Syntax is ReturnStatementSyntax retSyntax &&
                                retSyntax.Expression != nil {
                                retSyntax.Expression.Location
                            } else {
                                expr.Syntax?.Location ?? ret.Syntax?.Location ?? default(TextLocation)
                            }
                            ReportReturnEscape(location, expr.Type)
                        }
                    }
                    return false
                }
                case condGoto is BoundConditionalGotoStatement {
                    let _ = EvaluateExpression(condGoto.Condition, state, emitDiagnostics)
                    return true
                }
                case ifStmt is BoundIfStatement {
                    let _ = EvaluateExpression(ifStmt.Condition, state, emitDiagnostics)
                    let thenState = CloneState(state)
                    let thenFalls = SimulateStatement(ifStmt.ThenStatement, thenState, emitDiagnostics, outerJumpExits)
                    let elseState = CloneState(state)
                    let elseFalls = if ifStmt.ElseStatement is {} elseStmt {
                        SimulateStatement(elseStmt, elseState, emitDiagnostics, outerJumpExits)
                    } else {
                        true
                    }
                    let merged = NewState()
                    if thenFalls {
                        UnionInto(merged, thenState)
                    }
                    if elseFalls {
                        UnionInto(merged, elseState)
                    }
                    ReplaceState(state, merged)
                    return thenFalls || elseFalls
                }
                case sw is BoundPatternSwitchStatement {
                    let joined = NewState()
                    let fallthroughState = CloneState(state)
                    let armMatchEntries = Dictionary[BoundPatternSwitchArm, FlowState](
                        ReferenceEqualityComparer.Instance
                    )
                    var hasCatchAll = false
                    if allowNormalEntry {
                        let discScoped = EvaluateExpression(sw.Discriminant, state, emitDiagnostics)
                        ReplaceState(fallthroughState, state)
                        for arm in sw.GetDispatchArms() {
                            let armState = CloneState(fallthroughState)
                            EvaluatePattern(
                                arm.Pattern,
                                sw.Discriminant.Type,
                                discScoped,
                                armState,
                                emitDiagnostics,
                                visited: nil,
                                out var patternFailState
                            )
                            if arm.Guard is {} guardExpr {
                                if !arm.PatternMatchesAllInputs {
                                    ReplaceState(fallthroughState, patternFailState)
                                }
                                let _ = EvaluateExpression(guardExpr, armState, emitDiagnostics)
                                if arm.PatternMatchesAllInputs {
                                    ReplaceState(fallthroughState, armState)
                                } else {
                                    UnionInto(fallthroughState, armState)
                                }
                            } else if !arm.PatternMatchesAllInputs {
                                ReplaceState(fallthroughState, patternFailState)
                            }
                            armMatchEntries[arm] = CloneState(armState)
                            if arm.IsCatchAll {
                                hasCatchAll = true
                                break
                            }
                        }
                    }
                    let pendingFallthrough = Dictionary[BoundLabel, FlowState]()
                    var anyArmFallsThrough = false
                    for var i = 0; i < sw.Arms.Length; i++ {
                        let arm = sw.Arms[i]
                        let hasDispatchEntry = armMatchEntries.TryGetValue(arm, out var dispatchState)
                        let entryLabel = TryGetFallthroughEntryLabel(arm)
                        var ftState FlowState? = nil
                        let hasFallthroughEntry = entryLabel != nil &&
                            pendingFallthrough.TryGetValue(entryLabel, out ftState)
                        let hasNestedEntry = StatementContainsAnyLabel(arm.Body, incomingLabelJumps)
                        if !hasDispatchEntry && !hasFallthroughEntry && !hasNestedEntry {
                            continue
                        }
                        let bodyNormalEntry = hasDispatchEntry || hasFallthroughEntry
                        let bodyState = NewState()
                        if hasDispatchEntry && dispatchState != nil {
                            UnionInto(bodyState, dispatchState)
                        }
                        if hasFallthroughEntry && ftState != nil {
                            UnionInto(bodyState, ftState)
                        }
                        let armJumps = Dictionary[BoundLabel, FlowState]()
                        let nextEntryLabel = if i + 1 < sw.Arms.Length {
                            TryGetFallthroughEntryLabel(sw.Arms[i + 1])
                        } else {
                            default(BoundLabel?)
                        }
                        let armIncoming = if hasNestedEntry {
                            incomingLabelJumps
                        } else {
                            default(Dictionary[BoundLabel, FlowState]?)
                        }
                        if SimulateStatement(
                            arm.Body,
                            bodyState,
                            emitDiagnostics,
                            armJumps,
                            armIncoming,
                            bodyNormalEntry
                        ) {
                            anyArmFallsThrough = true
                            UnionInto(joined, bodyState)
                        }
                        for entry in armJumps {
                            if nextEntryLabel != nil && entry.Key == nextEntryLabel {
                                RecordJumpState(pendingFallthrough, entry.Key, entry.Value)
                            } else {
                                RecordJumpState(outerJumpExits, entry.Key, entry.Value)
                            }
                        }
                    }
                    if allowNormalEntry && !hasCatchAll {
                        anyArmFallsThrough = true
                        UnionInto(joined, fallthroughState)
                    }
                    ReplaceState(state, joined)
                    return anyArmFallsThrough
                }
                case tryStmt is BoundTryStatement {
                    let prevAcc = tryTaintedAccumulator
                    let savedEnclosingFilterTaints = enclosingCatchFilterTaints
                    let tryCanThrow = StatementCanThrow(tryStmt.TryBlock)
                    var hasCatchFilter = false
                    for clause in tryStmt.CatchClauses {
                        if clause.Filter != nil {
                            hasCatchFilter = true
                            break
                        }
                    }
                    if hasCatchFilter && tryCanThrow {
                        let preFilterTaints = CloneState(savedEnclosingFilterTaints)
                        if tryFilterPrepassCache.TryGetValue(tryStmt, out var cached) &&
                            StateEquals(cached.Input, state) {
                            UnionInto(preFilterTaints, cached.Taints)
                        } else {
                            let preTryAny = CloneState(state)
                            let preTryState = CloneState(state)
                            tryTaintedAccumulator = preTryAny
                            try {
                                let _ = SimulateStatement(
                                    tryStmt.TryBlock,
                                    preTryState,
                                    emitDiagnostics: false,
                                    outerJumpExits: nil
                                )
                            } finally {
                                tryTaintedAccumulator = prevAcc
                            }
                            let preFilterEntry = CloneState(preTryAny)
                            let computedTaints = NewState()
                            for clause in tryStmt.CatchClauses {
                                if clause.Filter is {} filterExpr {
                                    let filterAny = CloneState(preFilterEntry)
                                    let filterState = CloneState(preFilterEntry)
                                    tryTaintedAccumulator = filterAny
                                    try {
                                        let _ = EvaluateExpression(filterExpr, filterState, emitDiagnostics: false)
                                    } finally {
                                        tryTaintedAccumulator = prevAcc
                                    }
                                    UnionInto(preFilterEntry, filterState)
                                    UnionInto(preFilterEntry, filterAny)
                                    UnionInto(computedTaints, filterState)
                                    UnionInto(computedTaints, filterAny)
                                }
                            }
                            tryFilterPrepassCache[tryStmt] = (CloneState(state), computedTaints)
                            UnionInto(preFilterTaints, computedTaints)
                        }
                        enclosingCatchFilterTaints = preFilterTaints
                    }
                    let tryAnyState = CloneState(state)
                    let tryOuterJumps = Dictionary[BoundLabel, FlowState]()
                    tryTaintedAccumulator = tryAnyState
                    let tryState = CloneState(state)
                    var tryFallsThrough = true
                    try {
                        tryFallsThrough = SimulateStatement(
                            tryStmt.TryBlock,
                            tryState,
                            emitDiagnostics,
                            tryOuterJumps,
                            incomingLabelJumps,
                            allowNormalEntry
                        )
                    } finally {
                        tryTaintedAccumulator = prevAcc
                        enclosingCatchFilterTaints = savedEnclosingFilterTaints
                    }
                    if prevAcc != nil {
                        UnionInto(prevAcc, tryAnyState)
                    }
                    let normalAfterTryCatch = NewState()
                    var anyNormal = false
                    if tryFallsThrough {
                        anyNormal = true
                        UnionInto(normalAfterTryCatch, tryState)
                    }
                    let catchEntryState = CloneState(tryAnyState)
                    if tryCanThrow &&
                        !savedEnclosingFilterTaints.IsEmpty &&
                        StatementContainsThrowingFinally(tryStmt.TryBlock) {
                        UnionInto(catchEntryState, savedEnclosingFilterTaints)
                    }
                    let allCatchAny = CloneState(catchEntryState)
                    if tryCanThrow {
                        for clause in tryStmt.CatchClauses {
                            let catchState = CloneState(catchEntryState)
                            if clause.Filter is {} filterExpr {
                                let filterAny = CloneState(catchEntryState)
                                tryTaintedAccumulator = filterAny
                                try {
                                    let _ = EvaluateExpression(filterExpr, catchState, emitDiagnostics)
                                } finally {
                                    tryTaintedAccumulator = prevAcc
                                }
                                UnionInto(catchEntryState, catchState)
                                UnionInto(catchEntryState, filterAny)
                                UnionInto(allCatchAny, catchEntryState)
                                if prevAcc != nil {
                                    UnionInto(prevAcc, filterAny)
                                    UnionInto(prevAcc, catchState)
                                }
                            }
                            let catchAny = CloneState(catchState)
                            tryTaintedAccumulator = catchAny
                            var catchFalls = true
                            try {
                                catchFalls = SimulateStatement(clause.Body, catchState, emitDiagnostics, tryOuterJumps)
                            } finally {
                                tryTaintedAccumulator = prevAcc
                            }
                            UnionInto(allCatchAny, catchAny)
                            if prevAcc != nil {
                                UnionInto(prevAcc, catchAny)
                            }
                            if catchFalls {
                                anyNormal = true
                                UnionInto(normalAfterTryCatch, catchState)
                            }
                        }
                    } else if emitDiagnostics {
                        // Still validate direct escapes inside unreachable catch filters/bodies.
                        tryTaintedAccumulator = nil
                        try {
                            for clause in tryStmt.CatchClauses {
                                let unreachableState = NewState()
                                if clause.Filter is {} filterExpr {
                                    let _ = EvaluateExpression(filterExpr, unreachableState, emitDiagnostics: true)
                                }
                                let _ = SimulateStatement(
                                    clause.Body,
                                    unreachableState,
                                    emitDiagnostics: true,
                                    outerJumpExits: nil
                                )
                            }
                        } finally {
                            tryTaintedAccumulator = prevAcc
                        }
                    }
                    if tryStmt.FinallyBlock is {} finallyBlock {
                        var normalFinallyFalls = anyNormal
                        let normalAfterFinally = CloneState(normalAfterTryCatch)
                        if anyNormal {
                            let finallyAny = CloneState(normalAfterFinally)
                            tryTaintedAccumulator = finallyAny
                            try {
                                normalFinallyFalls = SimulateStatement(
                                    finallyBlock,
                                    normalAfterFinally,
                                    emitDiagnostics: false,
                                    outerJumpExits
                                )
                            } finally {
                                tryTaintedAccumulator = prevAcc
                            }
                            if prevAcc != nil {
                                UnionInto(prevAcc, finallyAny)
                            }
                        }
                        for entry in tryOuterJumps {
                            let jumpThroughFinally = CloneState(entry.Value)
                            let jumpFinallyAny = CloneState(jumpThroughFinally)
                            tryTaintedAccumulator = jumpFinallyAny
                            var jumpFalls = true
                            try {
                                jumpFalls = SimulateStatement(
                                    finallyBlock,
                                    jumpThroughFinally,
                                    emitDiagnostics: false,
                                    outerJumpExits
                                )
                            } finally {
                                tryTaintedAccumulator = prevAcc
                            }
                            if prevAcc != nil {
                                UnionInto(prevAcc, jumpFinallyAny)
                            }
                            if jumpFalls {
                                RecordJumpState(outerJumpExits, entry.Key, jumpThroughFinally)
                            }
                        }
                        let hasExceptionalFinallyExit = tryCanThrow
                        if hasExceptionalFinallyExit {
                            let excFinallyState = CloneState(allCatchAny)
                            UnionInto(excFinallyState, savedEnclosingFilterTaints)
                            let excFinallyAny = CloneState(excFinallyState)
                            tryTaintedAccumulator = excFinallyAny
                            try {
                                let _ = SimulateStatement(
                                    finallyBlock,
                                    excFinallyState,
                                    emitDiagnostics: false,
                                    outerJumpExits
                                )
                            } finally {
                                tryTaintedAccumulator = prevAcc
                            }
                            if prevAcc != nil {
                                UnionInto(prevAcc, excFinallyAny)
                                UnionInto(prevAcc, excFinallyState)
                            }
                        }
                        if emitDiagnostics {
                            let diagFinallyState = CloneState(normalAfterTryCatch)
                            if hasExceptionalFinallyExit {
                                UnionInto(diagFinallyState, allCatchAny)
                                UnionInto(diagFinallyState, savedEnclosingFilterTaints)
                            }
                            for entry in tryOuterJumps {
                                UnionInto(diagFinallyState, entry.Value)
                            }
                            let _ = SimulateStatement(
                                finallyBlock,
                                diagFinallyState,
                                emitDiagnostics: true,
                                outerJumpExits: nil
                            )
                        }
                        ReplaceState(state, normalAfterFinally)
                        return normalFinallyFalls
                    }
                    for entry in tryOuterJumps {
                        RecordJumpState(outerJumpExits, entry.Key, entry.Value)
                    }
                    ReplaceState(state, normalAfterTryCatch)
                    return anyNormal
                }
                case forRange is BoundForRangeStatement {
                    let collScoped = EvaluateExpression(forRange.Collection, state, emitDiagnostics)
                    if forRange.ValueVariable is LocalVariableSymbol valLocal &&
                        TypeSymbol.IsByRefLike(valLocal.Type) &&
                        ((collScoped.Depth != 0) || IsFunctionScopedLocal(valLocal)) {
                        MarkLocalScoped(state, valLocal, collScoped | IsFunctionScopedLocal(valLocal))
                    }
                    SimulateLoopBody(
                        forRange.Body,
                        forRange.ContinueLabel,
                        forRange.BreakLabel,
                        state,
                        emitDiagnostics,
                        outerJumpExits
                    )
                    return true
                }
                case awaitForRange is BoundAwaitForRangeStatement {
                    let _ = EvaluateExpression(awaitForRange.Stream, state, emitDiagnostics)
                    SimulateLoopBody(
                        awaitForRange.Body,
                        awaitForRange.ContinueLabel,
                        awaitForRange.BreakLabel,
                        state,
                        emitDiagnostics,
                        outerJumpExits
                    )
                    return true
                }
                case forInf is BoundForInfiniteStatement {
                    SimulateLoopBody(
                        forInf.Body,
                        forInf.ContinueLabel,
                        forInf.BreakLabel,
                        state,
                        emitDiagnostics,
                        outerJumpExits
                    )
                    return true
                }
                case forEllipsis is BoundForEllipsisStatement {
                    let _ = EvaluateExpression(forEllipsis.LowerBound, state, emitDiagnostics)
                    let _ = EvaluateExpression(forEllipsis.UpperBound, state, emitDiagnostics)
                    SimulateLoopBody(
                        forEllipsis.Body,
                        forEllipsis.ContinueLabel,
                        forEllipsis.BreakLabel,
                        state,
                        emitDiagnostics,
                        outerJumpExits
                    )
                    return true
                }
                case fixedStmt is BoundFixedStatement {
                    let _ = EvaluateExpression(fixedStmt.PinnedSource, state, emitDiagnostics)
                    return SimulateStatement(fixedStmt.Body, state, emitDiagnostics, outerJumpExits)
                }
                case throwStmt is BoundThrowStatement {
                    if throwStmt.Expression is {} expr {
                        let _ = EvaluateExpression(expr, state, emitDiagnostics)
                    }
                    return false
                }
                case BoundRethrowStatement {
                    return false
                }
                case yieldStmt is BoundYieldStatement {
                    if yieldStmt.Expression is {} expr {
                        let _ = EvaluateExpression(expr, state, emitDiagnostics)
                    }
                    return true
                }
                case goStmt is BoundGoStatement {
                    let _ = EvaluateExpression(goStmt.Expression, state, emitDiagnostics)
                    return true
                }
                default {
                    return true
                }
            }
        }

        private func PropertyPatternMemberHasLocalScope(
            field BoundPropertyPatternField,
            subjectType TypeSymbol?,
            subjectIsFunctionLocal EscapeScope
        ) EscapeScope {
            let pointeeType = UnwrapByRefType(field.Type)
            if !TypeSymbol.IsByRefLike(pointeeType) {
                return false
            }
            if (subjectIsFunctionLocal.Depth != 0) && subjectType != nil && TypeSymbol.IsByRefLike(subjectType) {
                return subjectIsFunctionLocal
            }
            if trackLexicalSlots {
                return false
            }
            if !field.IsProperty || (subjectType != nil && Binder.IsReferenceTypeForConstraint(subjectType)) {
                return false
            }
            if field.Property is {} prop {
                let isRefReturning = prop.ReturnRefKind != RefKind.None
                if isRefReturning && !RefCapabilities.MayContainByRefLikeRefField(pointeeType) {
                    return false
                }
                let getter = prop.GetterSymbol
                return subjectType is not(StructSymbol and {IsClass: false}) || getter == nil || getter.HasUnscopedRef
            }
            if field.ClrMember is PropertyInfo clrProp {
                let isRefReturning = RefCapabilities.GetReturnRefKind(clrProp) != RefKind.None
                if isRefReturning && !RefCapabilities.MayContainByRefLikeRefField(pointeeType) {
                    return false
                }
                let getter = clrProp.GetGetMethod(nonPublic: true)
                return getter == nil ||
                    !RefCapabilities.UsesUpdatedEscapeRules(getter) ||
                    RefCapabilities.HasUnscopedRef(getter)
            }
            return false
        }

        private func PropertyPatternGetterMayTaintReceiverCopy(
            field BoundPropertyPatternField,
            subjectType TypeSymbol?
        ) bool {
            if !field.IsProperty || subjectType == nil || !TypeSymbol.IsByRefLike(subjectType) {
                return false
            }
            if field.Property is {} prop {
                let getter = prop.GetterSymbol
                return !prop.IsAutoProperty &&
                    (subjectType is not(StructSymbol and {IsClass: false}) || getter == nil || getter.HasUnscopedRef)
            }
            if field.ClrMember is PropertyInfo clrProp {
                let getter = clrProp.GetGetMethod(nonPublic: true)
                return getter == nil ||
                    (
                        !RefCapabilities.IsReadOnlyMethod(getter) &&
                            (!RefCapabilities.UsesUpdatedEscapeRules(getter) || RefCapabilities.HasUnscopedRef(getter))
                    )
            }
            return false
        }

        private func PatternCanFail(pattern BoundPattern?, subjectType TypeSymbol?) bool {
            if pattern == nil {
                return false
            }
            switch pattern {
                case BoundDiscardPattern {
                    return false
                }
                case propPattern is BoundPropertyPattern {
                    let effectiveType = subjectType ?? propPattern.Type
                    if effectiveType == nil ||
                        Binder.IsReferenceTypeForConstraint(effectiveType) ||
                        effectiveType.IsStatedNullable ||
                        effectiveType is TypeParameterSymbol {
                        return true
                    }
                    for field in propPattern.Fields {
                        if PatternCanFail(field.Pattern, field.Type) {
                            return true
                        }
                    }
                    return false
                }
                case binary is BoundBinaryPattern {
                    if binary.IsConjunction {
                        return PatternCanFail(binary.Left, subjectType) || PatternCanFail(binary.Right, subjectType)
                    }
                    return PatternCanFail(binary.Left, subjectType) && PatternCanFail(binary.Right, subjectType)
                }
                default {
                    return true
                }
            }
        }

        private func EvaluateListPatternElement(
            listPattern BoundListPattern,
            elem BoundPattern,
            receiverVar BoundVariableExpression?,
            subjectIsFunctionLocal EscapeScope,
            state FlowState,
            accumulatedFail FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]?
        ) {
            var elemScoped = subjectIsFunctionLocal
            if listPattern.IndexerProperty is {} indexerProp && receiverVar != nil {
                let itemGetter = indexerProp.GetGetMethod(nonPublic: true)
                let isReadOnlyItem = itemGetter != nil && RefCapabilities.IsReadOnlyMethod(itemGetter)
                let itemParams = if itemGetter != nil {
                    RefCapabilities.ImportParameters(itemGetter.GetParameters())
                } else {
                    ImmutableArray[ParameterSymbol].Empty
                }
                let indexArgs = ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, 0))
                let itemAccess = BoundClrIndexExpression(
                    listPattern.Syntax,
                    receiverVar,
                    indexerProp,
                    indexArgs,
                    listPattern.ElementType
                )
                elemScoped = EvaluateCallLike(
                    itemAccess,
                    receiverVar,
                    isReadOnlyItem,
                    itemParams,
                    paramOffset: 0,
                    indexArgs,
                    listPattern.ElementType,
                    state,
                    emitDiagnostics,
                    visited
                ) |
                (TypeSymbol.IsByRefLike(listPattern.ElementType) & subjectIsFunctionLocal)
            }
            EvaluatePattern(
                elem,
                listPattern.ElementType,
                elemScoped,
                state,
                emitDiagnostics,
                visited,
                out var elemFail
            )
            UnionInto(accumulatedFail, elemFail)
        }

        private func EvaluatePattern(
            pattern BoundPattern?,
            subjectType TypeSymbol?,
            subjectIsFunctionLocal EscapeScope,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]?,
            out failState FlowState
        ) {
            if pattern == nil {
                failState = CloneState(state)
                return
            }
            switch pattern {
                case constPattern is BoundConstantPattern {
                    let _ = EvaluateExpression(constPattern.Value, state, emitDiagnostics, visited)
                    failState = CloneState(state)
                }
                case relPattern is BoundRelationalPattern {
                    let expr = relPattern.Test ?? relPattern.Value
                    let _ = EvaluateExpression(expr, state, emitDiagnostics, visited)
                    failState = CloneState(state)
                }
                case discard is BoundDiscardPattern {
                    if (subjectIsFunctionLocal.Depth != 0) &&
                        discard.Variable is {} v &&
                        TypeSymbol.IsByRefLike(v.Type) {
                        MarkLocalScoped(state, v, subjectIsFunctionLocal)
                    }
                    failState = CloneState(state)
                }
                case typePattern is BoundTypePattern {
                    let preFail = CloneState(state)
                    if (subjectIsFunctionLocal.Depth != 0) && TypeSymbol.IsByRefLike(typePattern.Variable.Type) {
                        MarkLocalScoped(state, typePattern.Variable, subjectIsFunctionLocal)
                    }
                    if typePattern.PropertyPattern is {} pp {
                        EvaluatePattern(
                            pp,
                            typePattern.TargetType,
                            subjectIsFunctionLocal,
                            state,
                            emitDiagnostics,
                            visited,
                            out var ppFail
                        )
                        UnionInto(preFail, ppFail)
                    }
                    failState = preFail
                }
                case propPattern is BoundPropertyPattern {
                    let effectiveSubjectType = subjectType ?? propPattern.Type
                    let canFailNullCheck = effectiveSubjectType == nil ||
                        Binder.IsReferenceTypeForConstraint(effectiveSubjectType) ||
                        effectiveSubjectType.IsStatedNullable ||
                        effectiveSubjectType is TypeParameterSymbol
                    let accumulatedFail = if canFailNullCheck { CloneState(state) } else { NewState() }
                    var hasFailState = canFailNullCheck
                    var currentSubjectScoped = subjectIsFunctionLocal
                    for field in propPattern.Fields {
                        if !trackLexicalSlots &&
                            PropertyPatternGetterMayTaintReceiverCopy(field, effectiveSubjectType) {
                            currentSubjectScoped = true
                        }
                        let memberScoped = PropertyPatternMemberHasLocalScope(
                            field,
                            effectiveSubjectType,
                            currentSubjectScoped
                        )
                        EvaluatePattern(
                            field.Pattern,
                            field.Type,
                            memberScoped,
                            state,
                            emitDiagnostics,
                            visited,
                            out var fieldFail
                        )
                        if PatternCanFail(field.Pattern, field.Type) {
                            if !hasFailState {
                                ReplaceState(accumulatedFail, fieldFail)
                                hasFailState = true
                            } else {
                                UnionInto(accumulatedFail, fieldFail)
                            }
                        }
                    }
                    failState = if hasFailState { accumulatedFail } else { CloneState(state) }
                }
                case listPattern is BoundListPattern {
                    let effectiveSubjectType = subjectType ?? listPattern.Type
                    var receiverLocal LocalVariableSymbol? = nil
                    var receiverVar BoundVariableExpression? = nil
                    if listPattern.LengthProperty != nil || listPattern.IndexerProperty != nil {
                        receiverLocal = listPattern.InputVariable ??
                            LocalVariableSymbol("<list-pattern-input>", isReadOnly: false, effectiveSubjectType)
                        receiverVar = BoundVariableExpression(listPattern.Syntax, receiverLocal)
                        if (subjectIsFunctionLocal.Depth != 0) && TypeSymbol.IsByRefLike(effectiveSubjectType) {
                            MarkLocalScoped(state, receiverLocal, subjectIsFunctionLocal)
                        } else {
                            state.ScopedLocals.Remove(receiverLocal)
                        }
                        if listPattern.LengthProperty is {} lengthProp {
                            let lengthGetter = lengthProp.GetGetMethod(nonPublic: true)
                            let isReadOnlyLength = lengthGetter != nil && RefCapabilities.IsReadOnlyMethod(lengthGetter)
                            let lengthAccess = BoundClrPropertyAccessExpression(
                                listPattern.Syntax,
                                receiverVar,
                                lengthProp,
                                TypeSymbol.Int32
                            )
                            let _ = EvaluateCallLike(
                                lengthAccess,
                                receiverVar,
                                isReadOnlyLength,
                                ImmutableArray[ParameterSymbol].Empty,
                                paramOffset: 0,
                                ImmutableArray[BoundExpression].Empty,
                                TypeSymbol.Int32,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        }
                    }
                    let accumulatedFail = CloneState(state)
                    var sliceIndex = -1
                    for var i = 0; i < listPattern.Elements.Length; i++ {
                        if listPattern.Elements[i] is BoundSlicePattern {
                            sliceIndex = i
                            break
                        }
                    }
                    if sliceIndex < 0 {
                        for elem in listPattern.Elements {
                            EvaluateListPatternElement(
                                listPattern,
                                elem,
                                receiverVar,
                                subjectIsFunctionLocal,
                                state,
                                accumulatedFail,
                                emitDiagnostics,
                                visited
                            )
                        }
                    } else {
                        for var i = 0; i < sliceIndex; i++ {
                            EvaluateListPatternElement(
                                listPattern,
                                listPattern.Elements[i],
                                receiverVar,
                                subjectIsFunctionLocal,
                                state,
                                accumulatedFail,
                                emitDiagnostics,
                                visited
                            )
                        }
                        for var i = sliceIndex + 1; i < listPattern.Elements.Length; i++ {
                            EvaluateListPatternElement(
                                listPattern,
                                listPattern.Elements[i],
                                receiverVar,
                                subjectIsFunctionLocal,
                                state,
                                accumulatedFail,
                                emitDiagnostics,
                                visited
                            )
                        }
                        let sliceSubjectScoped = subjectIsFunctionLocal | (
                            if receiverLocal != nil {
                                ReadLocalScope(state, receiverLocal)
                            } else {
                                default(EscapeScope)
                            }
                        )
                        EvaluatePattern(
                            listPattern.Elements[sliceIndex],
                            listPattern.ElementType,
                            sliceSubjectScoped,
                            state,
                            emitDiagnostics,
                            visited,
                            out var sliceFail
                        )
                        UnionInto(accumulatedFail, sliceFail)
                    }
                    if receiverLocal != nil {
                        state.ScopedLocals.Remove(receiverLocal)
                        accumulatedFail.ScopedLocals.Remove(receiverLocal)
                        if tryTaintedAccumulator is {} acc {
                            acc.ScopedLocals.Remove(receiverLocal)
                        }
                    }
                    failState = accumulatedFail
                }
                case slicePattern is BoundSlicePattern {
                    if (subjectIsFunctionLocal.Depth != 0) &&
                        slicePattern.Variable is {} sliceVar &&
                        TypeSymbol.IsByRefLike(sliceVar.Type) {
                        MarkLocalScoped(state, sliceVar, subjectIsFunctionLocal)
                    }
                    if slicePattern.Pattern is {} subPattern {
                        EvaluatePattern(
                            subPattern,
                            slicePattern.Type,
                            subjectIsFunctionLocal,
                            state,
                            emitDiagnostics,
                            visited,
                            out failState
                        )
                    } else {
                        failState = CloneState(state)
                    }
                }
                case binary is BoundBinaryPattern {
                    if binary.IsConjunction {
                        EvaluatePattern(
                            binary.Left,
                            subjectType,
                            subjectIsFunctionLocal,
                            state,
                            emitDiagnostics,
                            visited,
                            out var leftFail
                        )
                        EvaluatePattern(
                            binary.Right,
                            subjectType,
                            subjectIsFunctionLocal,
                            state,
                            emitDiagnostics,
                            visited,
                            out var rightFail
                        )
                        UnionInto(leftFail, rightFail)
                        failState = leftFail
                    } else {
                        let leftMatch = CloneState(state)
                        EvaluatePattern(
                            binary.Left,
                            subjectType,
                            subjectIsFunctionLocal,
                            leftMatch,
                            emitDiagnostics,
                            visited,
                            out var leftFail
                        )
                        let rightMatch = CloneState(leftFail)
                        EvaluatePattern(
                            binary.Right,
                            subjectType,
                            subjectIsFunctionLocal,
                            rightMatch,
                            emitDiagnostics,
                            visited,
                            out var rightFail
                        )
                        UnionInto(leftMatch, rightMatch)
                        ReplaceState(state, leftMatch)
                        failState = rightFail
                    }
                }
                case negated is BoundNotPattern {
                    let matchCopy = CloneState(state)
                    EvaluatePattern(
                        negated.Pattern,
                        subjectType,
                        subjectIsFunctionLocal,
                        matchCopy,
                        emitDiagnostics,
                        visited,
                        out var innerFail
                    )
                    ReplaceState(state, innerFail)
                    failState = matchCopy
                }
                default {
                    failState = CloneState(state)
                }
            }
        }

        private func IsExplicitlyScopedReceiver(parameter ParameterSymbol) bool -> parameter.IsReceiverParameter &&
            parameter.DeclaringSyntax is ParameterSyntax{IsScoped: true}

        private func HasFunctionLocalVariableEscapeScope(
            variable VariableSymbol,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope {
            switch variable {
                case parameter is ParameterSymbol {
                    if trackLexicalSlots {
                        return if trackReturnOnly { ReadLocalScope(state, parameter) } else { false }
                    }
                    if parameter.IsReceiverParameter {
                        return IsExplicitlyScopedReceiver(parameter)
                    }
                    return parameter.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal
                }
                case local is LocalVariableSymbol {
                    if IsFunctionScopedLocal(local) {
                        return true
                    }
                    if local.RefKind != RefKind.None {
                        if TryReadCapturedAliasFromState(local, state) is {} refAlias {
                            let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                            if !seen.Add(local) {
                                return !trackLexicalSlots
                            }
                            try {
                                return ReadCapturedAddressEscapeScope(refAlias, state, seen)
                            } finally {
                                seen.Remove(local)
                            }
                        }
                        if local.ManagedReferenceOrigin is {} origin {
                            let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                            if !seen.Add(local) {
                                return true
                            }
                            try {
                                return ReadPostArgumentRefTargetEscapeScope(origin, state, seen)
                            } finally {
                                seen.Remove(local)
                            }
                        }
                        return false
                    }
                    if local.Type is ByRefTypeSymbol {
                        if state.ScopedLocals.ContainsKey(local) {
                            return ReadLocalScope(state, local)
                        }
                        if state.PointerTargets.TryGetValue(local, out var ptrTargets) {
                            let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                            if !seen.Add(local) {
                                return true
                            }
                            try {
                                for target in ptrTargets {
                                    let targetScope = HasFunctionLocalVariableEscapeScope(target, state, seen)
                                    if targetScope {
                                        return targetScope
                                    }
                                }
                            } finally {
                                seen.Remove(local)
                            }
                        }
                        return fallbackLocalIsScoped && local.IsScoped
                    }
                    return ReadLocalScope(state, local) | (fallbackLocalIsScoped && local.IsScoped)
                }
                default {
                    return ReadLocalScope(state, variable)
                }
            }
        }

        private func TryGetFallthroughEntryLabel(arm BoundPatternSwitchArm) BoundLabel? -> switch arm.Body {
            case BoundBlockStatement{Statements: [BoundLabelStatement{Label: {Name: {} labelName} label}, ..]}
            when labelName.StartsWith("switchArm", StringComparison.Ordinal): label
            default: default(BoundLabel?)
        }

        private func UnwrapByRefType(type TypeSymbol) TypeSymbol -> if type is ByRefTypeSymbol byRef {
            byRef.PointeeType
        } else {
            type
        }

        private func IsPureAddressableStorage(expression BoundExpression) bool -> switch expression {
            case BoundVariableExpression: true
            case BoundFieldAccessExpression{Receiver: {} recv}: Binder.IsReferenceTypeForConstraint(recv.Type) ||
                IsPureAddressableStorage(recv)
            case BoundClrPropertyAccessExpression{
                Member: FieldInfo,
                Receiver: {} recv
            }: Binder.IsReferenceTypeForConstraint(recv.Type) || IsPureAddressableStorage(recv)
            case tuple is BoundTupleElementAccessExpression: IsPureAddressableStorage(tuple.Receiver)
            case addr is BoundAddressOfExpression: IsPureAddressableStorage(addr.Operand)
            case condAddr is BoundConditionalAddressExpression: IsPureAddressableStorage(condAddr.WhenTrueOperand) &&
                IsPureAddressableStorage(condAddr.WhenFalseOperand)
            default: false
        }

        private func ReadAddressBackedEscapeScope(
            expression BoundExpression,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope -> switch expression {
            case varExpr is BoundVariableExpression: HasFunctionLocalVariableEscapeScope(
                varExpr.Variable,
                state,
                visited
            )
            case BoundFieldAccessExpression{Receiver: {} recv}: TypeSymbol.IsByRefLike(recv.Type) &
            ReadAddressBackedEscapeScope(recv, state, visited)
            case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: {} recv}: TypeSymbol.IsByRefLike(
                recv.Type
            ) &
            ReadAddressBackedEscapeScope(recv, state, visited)
            case tuple is BoundTupleElementAccessExpression: ReadAddressBackedEscapeScope(
                tuple.Receiver,
                state,
                visited
            )
            case addr is BoundAddressOfExpression: ReadAddressBackedEscapeScope(addr.Operand, state, visited)
            case condAddr is BoundConditionalAddressExpression: ReadAddressBackedEscapeScope(
                condAddr.WhenTrueOperand,
                state,
                visited
            ) |
            ReadAddressBackedEscapeScope(condAddr.WhenFalseOperand, state, visited)
            default: false
        }

        private func ReadPostArgumentRefTargetEscapeScope(
            expression BoundExpression,
            state FlowState,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope {
            if evaluatedRefReturnTargets.TryGetValue(expression, out var evalRefTarget) {
                return ReadCapturedAddressEscapeScope(evalRefTarget, state, visited)
            }
            if IsPureAddressableStorage(expression) {
                return ReadAddressBackedEscapeScope(expression, state, visited)
            }
            switch expression {
                case deref is BoundDereferenceExpression {
                    return ReadPostArgumentRefTargetEscapeScope(deref.Operand, state, visited)
                }
                case block is BoundBlockExpression {
                    return ReadPostArgumentRefTargetEscapeScope(block.Expression, state, visited)
                }
                case spill is BoundSpillSequenceExpression {
                    return ReadPostArgumentRefTargetEscapeScope(spill.Value, state, visited)
                }
                case cond is BoundConditionalExpression {
                    return ReadPostArgumentRefTargetEscapeScope(cond.WhenTrue, state, visited) |
                    ReadPostArgumentRefTargetEscapeScope(cond.WhenFalse, state, visited)
                }
                case conv is BoundConversionExpression {
                    return ReadPostArgumentRefTargetEscapeScope(conv.Expression, state, visited)
                }
                case BoundClrConstructorCallExpression{FunctionLocalEscape: true} {
                    return !trackLexicalSlots
                }
                default {
                    if RefCapabilities.TryGetRefReturnEscapeSources(
                        expression,
                        out var callReceiver,
                        out _,
                        out var byRefArgs,
                        out var byValByRefLikeArgs,
                        out _,
                        widenUnverifiedOut: true
                    ) {
                        var result EscapeScope = false
                        if callReceiver != nil && TypeSymbol.IsByRefLike(UnwrapByRefType(callReceiver.Type)) {
                            result = ReadPostArgumentRefTargetEscapeScope(callReceiver, state, visited)
                        }
                        for arg in byRefArgs {
                            if TypeSymbol.IsByRefLike(UnwrapByRefType(arg.Type)) {
                                result = result | ReadPostArgumentRefTargetEscapeScope(arg, state, visited)
                            }
                        }
                        for arg in byValByRefLikeArgs {
                            result = result | ReadPostArgumentRefTargetEscapeScope(arg, state, visited)
                        }
                        return result
                    }
                    return false
                }
            }
        }

        private func EvaluateExpression(
            expression BoundExpression,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]? = nil
        ) EscapeScope {
            if expression is BoundCallOperationExpression{IsElidedConditionalCall: true} {
                return false
            }
            switch expression {
                case stackAlloc is BoundStackAllocExpression {
                    let _ = EvaluateExpression(stackAlloc.Count, state, emitDiagnostics, visited)
                    if !stackAlloc.InitializerElements.IsDefaultOrEmpty {
                        for elem in stackAlloc.InitializerElements {
                            let _ = EvaluateExpression(elem, state, emitDiagnostics, visited)
                        }
                    }
                    return !trackLexicalSlots
                }
                case varExpr is BoundVariableExpression {
                    return HasFunctionLocalVariableEscapeScope(varExpr.Variable, state, visited)
                }
                case conv is BoundConversionExpression {
                    let innerScoped = EvaluateExpression(conv.Expression, state, emitDiagnostics, visited)
                    return innerScoped &
                    (
                        TypeSymbol.IsByRefLike(conv.Expression.Type) ||
                            conv.Expression is BoundStackAllocExpression ||
                            conv.Expression.Type is ByRefTypeSymbol ||
                            conv.Expression.Type is PointerTypeSymbol
                    )
                }
                case asExpr is BoundAsExpression {
                    return EvaluateExpression(asExpr.Expression, state, emitDiagnostics, visited)
                }
                case unary is BoundUnaryExpression {
                    let operandScoped = EvaluateExpression(unary.Operand, state, emitDiagnostics, visited)
                    return TypeSymbol.IsByRefLike(unary.Type) & operandScoped
                }
                case binary is BoundBinaryExpression {
                    let leftScoped = EvaluateExpression(binary.Left, state, emitDiagnostics, visited)
                    if binary.Op.Kind is BoundBinaryOperatorKind.LogicalAnd or
                        BoundBinaryOperatorKind.LogicalOr or
                        BoundBinaryOperatorKind.NullCoalesce {
                        let rightState = CloneState(state)
                        let rightScoped = EvaluateExpression(binary.Right, rightState, emitDiagnostics, visited)
                        UnionInto(state, rightState)
                        return TypeSymbol.IsByRefLike(binary.Type) & (leftScoped | rightScoped)
                    }
                    let rightScoped = EvaluateExpression(binary.Right, state, emitDiagnostics, visited)
                    return TypeSymbol.IsByRefLike(binary.Type) & (leftScoped | rightScoped)
                }
                case cond is BoundConditionalExpression {
                    let _ = EvaluateExpression(cond.Condition, state, emitDiagnostics, visited)
                    let trueState = CloneState(state)
                    let trueScoped = EvaluateExpression(cond.WhenTrue, trueState, emitDiagnostics, visited)
                    let falseState = CloneState(state)
                    let falseScoped = EvaluateExpression(cond.WhenFalse, falseState, emitDiagnostics, visited)
                    UnionInto(trueState, falseState)
                    ReplaceState(state, trueState)
                    return trueScoped | falseScoped
                }
                case condAddr is BoundConditionalAddressExpression {
                    let _ = EvaluateExpression(condAddr.Condition, state, emitDiagnostics, visited)
                    let trueState = CloneState(state)
                    let trueScoped = EvaluateExpression(condAddr.WhenTrueOperand, trueState, emitDiagnostics, visited)
                    let condCaptured = CapturedAddress(){IsPartialTarget = true}
                    ExtractAddressTarget(condAddr.WhenTrueOperand, trueScoped, trueState, condCaptured, visited)
                    let falseState = CloneState(state)
                    let falseScoped = EvaluateExpression(
                        condAddr.WhenFalseOperand,
                        falseState,
                        emitDiagnostics,
                        visited
                    )
                    ExtractAddressTarget(condAddr.WhenFalseOperand, falseScoped, falseState, condCaptured, visited)
                    if trackLexicalSlots {
                        condCaptured.HasScopedTarget = ReadSlotBorrowScope(
                            condAddr.WhenTrueOperand,
                            trueState,
                            visited
                        ) |
                        ReadSlotBorrowScope(condAddr.WhenFalseOperand, falseState, visited)
                    }
                    evaluatedRefReturnTargets[condAddr] = condCaptured
                    UnionInto(trueState, falseState)
                    ReplaceState(state, trueState)
                    return if trackLexicalSlots { condCaptured.HasScopedTarget } else { trueScoped | falseScoped }
                }
                case block is BoundBlockExpression {
                    if !block.Statements.IsDefaultOrEmpty {
                        let (outState, _) = AnalyzeBlock(
                            BoundBlockStatement(block.Syntax, block.Statements),
                            state,
                            emitDiagnostics,
                            reuseEntryState: true
                        )
                        ReplaceState(state, outState)
                    }
                    return EvaluateExpression(block.Expression, state, emitDiagnostics, visited)
                }
                case spill is BoundSpillSequenceExpression {
                    if !spill.SideEffects.IsDefaultOrEmpty {
                        let (outState, _) = AnalyzeBlock(
                            BoundBlockStatement(spill.Syntax, spill.SideEffects),
                            state,
                            emitDiagnostics,
                            reuseEntryState: true
                        )
                        ReplaceState(state, outState)
                    }
                    return EvaluateExpression(spill.Value, state, emitDiagnostics, visited)
                }
                case sw is BoundSwitchExpression {
                    let discScoped = EvaluateExpression(sw.Discriminant, state, emitDiagnostics, visited)
                    let joined = NewState()
                    let fallthroughState = CloneState(state)
                    var resultScoped EscapeScope = false
                    var reachedCatchAll = false
                    for var pass = 0; pass < 2 && !reachedCatchAll; pass++ {
                        let visitDefault = pass == 1
                        for arm in sw.Arms {
                            if arm.IsDefault != visitDefault {
                                continue
                            }
                            let armState = CloneState(fallthroughState)
                            EvaluatePattern(
                                arm.Pattern,
                                sw.Discriminant.Type,
                                discScoped,
                                armState,
                                emitDiagnostics,
                                visited,
                                out var patternFailState
                            )
                            if arm.Guard is {} guardExpr {
                                if !arm.PatternMatchesAllInputs {
                                    ReplaceState(fallthroughState, patternFailState)
                                }
                                let _ = EvaluateExpression(guardExpr, armState, emitDiagnostics, visited)
                                if arm.PatternMatchesAllInputs {
                                    ReplaceState(fallthroughState, armState)
                                } else {
                                    UnionInto(fallthroughState, armState)
                                }
                            } else if !arm.PatternMatchesAllInputs {
                                ReplaceState(fallthroughState, patternFailState)
                            }
                            resultScoped = resultScoped | EvaluateExpression(
                                arm.Result,
                                armState,
                                emitDiagnostics,
                                visited
                            )
                            UnionInto(joined, armState)
                            if arm.IsCatchAll {
                                reachedCatchAll = true
                                break
                            }
                        }
                    }
                    if !sw.Arms.IsDefaultOrEmpty {
                        ReplaceState(state, joined)
                    }
                    return resultScoped
                }
                case nullCond is BoundNullConditionalAccessExpression {
                    let recvScoped = EvaluateExpression(nullCond.Receiver, state, emitDiagnostics, visited)
                    let notNullState = CloneState(state)
                    if (recvScoped.Depth != 0) &&
                        nullCond.Capture is LocalVariableSymbol captureLocal &&
                        TypeSymbol.IsByRefLike(captureLocal.Type) {
                        MarkLocalScoped(notNullState, captureLocal, recvScoped)
                    }
                    let whenNotNullScoped = EvaluateExpression(
                        nullCond.WhenNotNull,
                        notNullState,
                        emitDiagnostics,
                        visited
                    )
                    UnionInto(state, notNullState)
                    return whenNotNullScoped
                }
                case isExpr is BoundIsExpression {
                    let subjectScoped = EvaluateExpression(isExpr.Expression, state, emitDiagnostics, visited)
                    EvaluatePattern(
                        isExpr.Pattern,
                        isExpr.Expression.Type,
                        subjectScoped,
                        state,
                        emitDiagnostics,
                        visited,
                        out var patternFailState
                    )
                    UnionInto(state, patternFailState)
                    return false
                }
                case lit is BoundStructLiteralExpression {
                    var resultScoped EscapeScope = false
                    if lit.CopySource is {} copySource {
                        resultScoped = TypeSymbol.IsByRefLike(lit.Type) & EvaluateExpression(
                            copySource,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    }
                    let primaryParams = if lit.CallsPrimaryConstructor {
                        lit.StructType.PrimaryConstructorParameters
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    for init in lit.Initializers {
                        let valScoped = EvaluateExpression(init.Value, state, emitDiagnostics, visited)
                        if TypeSymbol.IsByRefLike(lit.Type) {
                            var setterValueParam ParameterSymbol? = nil
                            if init.Property is {} prop {
                                if prop.ImportedMember is PropertyInfo clrProp {
                                    let setter = clrProp.GetSetMethod(nonPublic: true)
                                    if !trackLexicalSlots &&
                                        (
                                            setter == nil ||
                                                (
                                                    !RefCapabilities.IsReadOnlyMethod(setter) &&
                                                        (
                                                            !RefCapabilities.UsesUpdatedEscapeRules(setter) ||
                                                                RefCapabilities.HasUnscopedRef(setter)
                                                        )
                                                )
                                        ) {
                                        resultScoped = true
                                    }
                                    if setter != nil {
                                        let importedParams = RefCapabilities.ImportParameters(setter.GetParameters())
                                        if !importedParams.IsDefaultOrEmpty {
                                            setterValueParam = importedParams[^1]
                                        }
                                    }
                                } else if !prop.IsAutoProperty {
                                    let nativeSetter = prop.SetterSymbol
                                    if !trackLexicalSlots && (nativeSetter == nil || nativeSetter.HasUnscopedRef) {
                                        resultScoped = true
                                    }
                                    if nativeSetter != nil && !nativeSetter.Parameters.IsDefaultOrEmpty {
                                        setterValueParam = nativeSetter.Parameters[^1]
                                    }
                                }
                            }
                            if (valScoped.Depth != 0) &&
                                (TypeSymbol.IsByRefLike(init.MemberType) || TypeSymbol.IsByRefLike(init.Value.Type)) {
                                var paramScoped = setterValueParam != nil &&
                                    !setterValueParam.CanEscapeIncomingValueToCaller()
                                if !paramScoped && !primaryParams.IsDefaultOrEmpty {
                                    for p in primaryParams {
                                        if p.Name == init.MemberName {
                                            paramScoped = !p.CanEscapeIncomingValueToCaller()
                                            break
                                        }
                                    }
                                }
                                if !paramScoped {
                                    resultScoped = resultScoped | valScoped
                                }
                            }
                        }
                    }
                    return resultScoped
                }
                case fa is BoundFieldAccessExpression {
                    if fa.Receiver is {} recv {
                        let recvScoped = EvaluateExpression(recv, state, emitDiagnostics, visited)
                        return (
                            TypeSymbol.IsByRefLike(UnwrapByRefType(fa.Type)) && TypeSymbol.IsByRefLike(recv.Type)
                        ) & recvScoped
                    }
                    return false
                }
                case prop is BoundPropertyAccessExpression {
                    if prop.Property.IsAutoProperty {
                        if prop.Receiver is {} recv {
                            let recvScoped = EvaluateExpression(recv, state, emitDiagnostics, visited)
                            return (
                                TypeSymbol.IsByRefLike(UnwrapByRefType(prop.Type)) && TypeSymbol.IsByRefLike(recv.Type)
                            ) & recvScoped
                        }
                        return false
                    }
                    return EvaluateCallLike(
                        prop,
                        prop.Receiver,
                        isReadOnlyMember: false,
                        ImmutableArray[ParameterSymbol].Empty,
                        paramOffset: 0,
                        ImmutableArray[BoundExpression].Empty,
                        prop.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrProp is BoundClrPropertyAccessExpression {
                    if clrProp.Member is PropertyInfo propertyInfo {
                        let isReadOnlyGetter = propertyInfo.GetGetMethod(nonPublic: true) is {} getter &&
                            RefCapabilities.IsReadOnlyMethod(getter)
                        return EvaluateCallLike(
                            clrProp,
                            clrProp.Receiver,
                            isReadOnlyGetter,
                            ImmutableArray[ParameterSymbol].Empty,
                            paramOffset: 0,
                            ImmutableArray[BoundExpression].Empty,
                            clrProp.Type,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    }
                    if clrProp.Receiver is {} recv {
                        let recvScoped = EvaluateExpression(recv, state, emitDiagnostics, visited)
                        return (
                            TypeSymbol.IsByRefLike(UnwrapByRefType(clrProp.Type)) && TypeSymbol.IsByRefLike(recv.Type)
                        ) & recvScoped
                    }
                    return false
                }
                case idx is BoundIndexExpression {
                    let targetScoped = EvaluateExpression(idx.Target, state, emitDiagnostics, visited)
                    var argScoped EscapeScope = false
                    for indexExpr in idx.Indices {
                        argScoped = argScoped | (
                            TypeSymbol.IsByRefLike(indexExpr.Type) & EvaluateExpression(
                                indexExpr,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        )
                    }
                    return TypeSymbol.IsByRefLike(UnwrapByRefType(idx.Type)) & (
                        (TypeSymbol.IsByRefLike(idx.Target.Type) & targetScoped) | argScoped
                    )
                }
                case clrIdx is BoundClrIndexExpression {
                    let getter = clrIdx.Indexer.GetGetMethod(nonPublic: true)
                    let parameters = if getter != nil {
                        RefCapabilities.ImportParameters(getter.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    let isReadOnlyGetter = getter != nil && RefCapabilities.IsReadOnlyMethod(getter)
                    return EvaluateCallLike(
                        clrIdx,
                        clrIdx.Target,
                        isReadOnlyGetter,
                        parameters,
                        paramOffset: 0,
                        clrIdx.Arguments,
                        clrIdx.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case deref is BoundDereferenceExpression {
                    let innerScoped = EvaluateExpression(deref.Operand, state, emitDiagnostics, visited)
                    if deref.Operand is BoundVariableExpression{Variable: ParameterSymbol pointerParam} {
                        return !trackLexicalSlots &&
                            (
                                pointerParam.IsScoped ||
                                    pointerParam.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal
                            )
                    }
                    return innerScoped
                }
                case addr is BoundAddressOfExpression {
                    let operandScoped = EvaluateExpression(addr.Operand, state, emitDiagnostics, visited)
                    return if !trackLexicalSlots {
                        operandScoped
                    } else {
                        !addr.IsUnmanaged & ReadSlotBorrowScope(addr.Operand, state, visited)
                    }
                }
                case assign is BoundAssignmentExpression {
                    let valScoped = EvaluateExpression(assign.Expression, state, emitDiagnostics, visited)
                    if assign.Variable is LocalVariableSymbol{Name: "$$returnTemp"} {
                        if emitDiagnostics && TypeSymbol.IsByRefLike(assign.Expression.Type) && (valScoped.Depth != 0) {
                            let loc = assign.Expression.Syntax?.Location ??
                                assign.Syntax?.Location ??
                                default(TextLocation)
                            ReportReturnEscape(loc, assign.Expression.Type)
                        }
                        return valScoped
                    }
                    if trackLexicalSlots &&
                        assign.Variable is GlobalVariableSymbol{RequiresEntryPointLocalStorage: true} global {
                        if emitDiagnostics {
                            CheckSlotBorrowStore(
                                global,
                                valScoped,
                                assign.Expression.Syntax?.Location ?? assign.Syntax?.Location ?? default(TextLocation)
                            )
                        }
                        StoreLocalScope(state, global, valScoped)
                        return valScoped
                    }
                    if TypeSymbol.IsByRefLike(UnwrapByRefType(assign.Expression.Type)) ||
                        TypeSymbol.IsByRefLike(UnwrapByRefType(assign.Variable.Type)) ||
                        (trackLexicalSlots && assign.Variable.Type is ByRefTypeSymbol) {
                        if assign.Variable is LocalVariableSymbol ptrLocal &&
                            ptrLocal is not ParameterSymbol &&
                            ptrLocal.RefKind == RefKind.None &&
                            ptrLocal.Type is ByRefTypeSymbol {
                            let captured = CapturedAddress()
                            ExtractPointerTargetInfo(assign.Expression, valScoped, state, captured, visited)
                            if trackLexicalSlots {
                                captured.HasScopedTarget = valScoped
                            }
                            if emitDiagnostics {
                                CheckSlotBorrowStore(
                                    ptrLocal,
                                    valScoped,
                                    assign.Expression.Syntax?.Location ??
                                        assign.Syntax?.Location ??
                                        default(TextLocation)
                                )
                            }
                            ApplyPointerAssignment(state, ptrLocal, captured)
                        } else {
                            let loc = assign.Expression.Syntax?.Location ??
                                assign.Syntax?.Location ??
                                default(TextLocation)
                            ApplyVariableStore(
                                assign.Variable,
                                valScoped,
                                isWholeOverwrite: true,
                                assign.Expression.Type,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        }
                    }
                    return valScoped
                }
                case fieldAssign is BoundFieldAssignmentExpression {
                    var capturedRecv CapturedAddress? = nil
                    if fieldAssign.ReceiverExpression is {} recvExpr {
                        let _ = EvaluateExpression(recvExpr, state, emitDiagnostics, visited)
                        capturedRecv = TryCapturePointerTarget(recvExpr, state, visited)
                    }
                    let valScoped = EvaluateExpression(fieldAssign.Value, state, emitDiagnostics, visited)
                    if (valScoped.Depth != 0) &&
                        (
                            TypeSymbol.IsByRefLike(fieldAssign.Value.Type) ||
                                TypeSymbol.IsByRefLike(fieldAssign.Field.Type)
                        ) {
                        let loc = fieldAssign.Value.Syntax?.Location ??
                            fieldAssign.Syntax?.Location ??
                            default(TextLocation)
                        if capturedRecv != nil {
                            ApplyCapturedAddressStore(
                                capturedRecv,
                                sourceIsFunctionLocal: valScoped,
                                isWholeOverwrite: false,
                                fieldAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        } else if fieldAssign.ReceiverExpression is {} recvExpr {
                            ApplyExpressionStore(
                                recvExpr,
                                sourceIsFunctionLocal: valScoped,
                                isWholeOverwrite: false,
                                fieldAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if fieldAssign.Receiver is {} recvVar {
                            ApplyVariableStore(
                                recvVar,
                                sourceIsFunctionLocal: valScoped,
                                isWholeOverwrite: false,
                                fieldAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if emitDiagnostics {
                            ReportStoreEscape(loc, fieldAssign.Value.Type)
                        }
                    }
                    return valScoped
                }
                case propAssign is BoundPropertyAssignmentExpression {
                    if propAssign.Property.IsAutoProperty {
                        var capturedRecv CapturedAddress? = nil
                        if propAssign.Receiver is {} recv {
                            let _ = EvaluateExpression(recv, state, emitDiagnostics, visited)
                            capturedRecv = TryCapturePointerTarget(recv, state, visited)
                        }
                        let valScoped = EvaluateExpression(propAssign.Value, state, emitDiagnostics, visited)
                        if (valScoped.Depth != 0) &&
                            (
                                TypeSymbol.IsByRefLike(propAssign.Value.Type) ||
                                    TypeSymbol.IsByRefLike(propAssign.Property.Type)
                            ) {
                            let loc = propAssign.Value.Syntax?.Location ??
                                propAssign.Syntax?.Location ??
                                default(TextLocation)
                            if capturedRecv != nil {
                                ApplyCapturedAddressStore(
                                    capturedRecv,
                                    sourceIsFunctionLocal: valScoped,
                                    isWholeOverwrite: false,
                                    propAssign.Value.Type,
                                    loc,
                                    state,
                                    emitDiagnostics,
                                    visited
                                )
                            } else if propAssign.Receiver is {} recv {
                                ApplyExpressionStore(
                                    recv,
                                    sourceIsFunctionLocal: valScoped,
                                    isWholeOverwrite: false,
                                    propAssign.Value.Type,
                                    loc,
                                    state,
                                    emitDiagnostics
                                )
                            } else if emitDiagnostics {
                                ReportStoreEscape(loc, propAssign.Value.Type)
                            }
                        }
                        return valScoped
                    }
                    let setter = propAssign.Property.SetterSymbol
                    let setterParams = setter?.Parameters ?? ImmutableArray[ParameterSymbol].Empty
                    let paramOffset = if setter?.ExplicitReceiverParameter != nil && setterParams.Length == 2 {
                        1
                    } else {
                        0
                    }
                    let _ = EvaluateCallLike(
                        propAssign,
                        propAssign.Receiver,
                        isReadOnlyMember: false,
                        setterParams,
                        paramOffset,
                        ImmutableArray.Create(propAssign.Value),
                        TypeSymbol.Void,
                        state,
                        emitDiagnostics,
                        visited,
                        out var valScoped
                    )
                    if propAssign.Receiver == nil &&
                        (valScoped.Depth != 0) &&
                        TypeSymbol.IsByRefLike(propAssign.Value.Type) &&
                        (setterParams.IsDefaultOrEmpty || setterParams[^1].CanEscapeIncomingValueToCaller()) &&
                        emitDiagnostics {
                        let loc = propAssign.Value.Syntax?.Location ??
                            propAssign.Syntax?.Location ??
                            default(TextLocation)
                        ReportStoreEscape(loc, propAssign.Value.Type)
                    }
                    return valScoped
                }
                case clrPropAssign is BoundClrPropertyAssignmentExpression {
                    if clrPropAssign.Member is PropertyInfo propInfo {
                        let setter = propInfo.GetSetMethod(nonPublic: true)
                        if setter != nil {
                            let parameters = RefCapabilities.ImportParameters(setter.GetParameters())
                            let isReadOnlySetter = RefCapabilities.IsReadOnlyMethod(setter)
                            let _ = EvaluateCallLike(
                                clrPropAssign,
                                clrPropAssign.Receiver,
                                isReadOnlySetter,
                                parameters,
                                paramOffset: 0,
                                ImmutableArray.Create(clrPropAssign.Value),
                                TypeSymbol.Void,
                                state,
                                emitDiagnostics,
                                visited,
                                out var valScoped
                            )
                            if clrPropAssign.Receiver == nil &&
                                (valScoped.Depth != 0) &&
                                TypeSymbol.IsByRefLike(clrPropAssign.Value.Type) &&
                                (parameters.IsDefaultOrEmpty || parameters[^1].CanEscapeIncomingValueToCaller()) &&
                                emitDiagnostics {
                                let loc = clrPropAssign.Value.Syntax?.Location ??
                                    clrPropAssign.Syntax?.Location ??
                                    default(TextLocation)
                                ReportStoreEscape(loc, clrPropAssign.Value.Type)
                            }
                            return valScoped
                        }
                        let getter = propInfo.GetGetMethod(nonPublic: true)
                        let isReadOnlyGetter = getter != nil && RefCapabilities.IsReadOnlyMethod(getter)
                        let _ = EvaluateCallLike(
                            clrPropAssign,
                            clrPropAssign.Receiver,
                            isReadOnlyGetter,
                            ImmutableArray[ParameterSymbol].Empty,
                            paramOffset: 0,
                            ImmutableArray[BoundExpression].Empty,
                            TypeSymbol.Void,
                            state,
                            emitDiagnostics,
                            visited
                        )
                        let valScoped = EvaluateExpression(clrPropAssign.Value, state, emitDiagnostics, visited)
                        if (valScoped.Depth != 0) && TypeSymbol.IsByRefLike(clrPropAssign.Value.Type) {
                            let loc = clrPropAssign.Value.Syntax?.Location ??
                                clrPropAssign.Syntax?.Location ??
                                default(TextLocation)
                            if clrPropAssign.Receiver is {} recv {
                                ApplyExpressionStore(
                                    recv,
                                    sourceIsFunctionLocal: valScoped,
                                    isWholeOverwrite: false,
                                    clrPropAssign.Value.Type,
                                    loc,
                                    state,
                                    emitDiagnostics
                                )
                            } else if emitDiagnostics {
                                ReportStoreEscape(loc, clrPropAssign.Value.Type)
                            }
                        }
                        return valScoped
                    }
                    var capturedRecv CapturedAddress? = nil
                    if clrPropAssign.Receiver is {} recv {
                        let _ = EvaluateExpression(recv, state, emitDiagnostics, visited)
                        capturedRecv = TryCapturePointerTarget(recv, state, visited)
                    }
                    let valScoped = EvaluateExpression(clrPropAssign.Value, state, emitDiagnostics, visited)
                    if (valScoped.Depth != 0) && TypeSymbol.IsByRefLike(clrPropAssign.Value.Type) {
                        let loc = clrPropAssign.Value.Syntax?.Location ??
                            clrPropAssign.Syntax?.Location ??
                            default(TextLocation)
                        if capturedRecv != nil {
                            ApplyCapturedAddressStore(
                                capturedRecv,
                                sourceIsFunctionLocal: valScoped,
                                isWholeOverwrite: false,
                                clrPropAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        } else if clrPropAssign.Receiver is {} recv {
                            ApplyExpressionStore(
                                recv,
                                sourceIsFunctionLocal: valScoped,
                                isWholeOverwrite: false,
                                clrPropAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if emitDiagnostics {
                            ReportStoreEscape(loc, clrPropAssign.Value.Type)
                        }
                    }
                    return valScoped
                }
                case idxAssign is BoundIndexAssignmentExpression {
                    var capturedTarget CapturedAddress? = nil
                    if idxAssign.TargetExpression is {} targetExpr {
                        let _ = EvaluateExpression(targetExpr, state, emitDiagnostics, visited)
                        capturedTarget = TryCapturePointerTarget(targetExpr, state, visited)
                    }
                    var escapingIndexType TypeSymbol? = nil
                    var escapingScope EscapeScope = false
                    var escapingIndexLocation = default(TextLocation)
                    for indexExpr in idxAssign.Indices {
                        let indexScope = EvaluateExpression(indexExpr, state, emitDiagnostics, visited)
                        if TypeSymbol.IsByRefLike(indexExpr.Type) && indexScope.Depth > escapingScope.Depth {
                            escapingScope = indexScope
                            escapingIndexType = indexExpr.Type
                            escapingIndexLocation = indexExpr.Syntax?.Location ??
                                idxAssign.Syntax?.Location ??
                                default(TextLocation)
                        }
                    }
                    let valScoped = EvaluateExpression(idxAssign.Value, state, emitDiagnostics, visited)
                    let escapingType = if (valScoped.Depth != 0) && TypeSymbol.IsByRefLike(idxAssign.Value.Type) {
                        cast[TypeSymbol?](idxAssign.Value.Type)
                    } else {
                        escapingIndexType
                    }
                    if escapingType != nil {
                        let storeScope = valScoped | escapingScope
                        let loc = if (valScoped.Depth != 0) && TypeSymbol.IsByRefLike(idxAssign.Value.Type) {
                            idxAssign.Value.Syntax?.Location ?? idxAssign.Syntax?.Location ?? default(TextLocation)
                        } else {
                            escapingIndexLocation
                        }
                        if capturedTarget != nil {
                            ApplyCapturedAddressStore(
                                capturedTarget,
                                sourceIsFunctionLocal: storeScope,
                                isWholeOverwrite: false,
                                escapingType,
                                loc,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        } else if idxAssign.TargetExpression is {} targetExpr {
                            ApplyExpressionStore(
                                targetExpr,
                                sourceIsFunctionLocal: storeScope,
                                isWholeOverwrite: false,
                                escapingType,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if idxAssign.Target is {} targetVar {
                            ApplyVariableStore(
                                targetVar,
                                sourceIsFunctionLocal: storeScope,
                                isWholeOverwrite: false,
                                escapingType,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if emitDiagnostics {
                            ReportStoreEscape(loc, escapingType)
                        }
                    }
                    return valScoped
                }
                case clrIdxAssign is BoundClrIndexAssignmentExpression {
                    let setter = clrIdxAssign.Indexer.GetSetMethod(nonPublic: true)
                    let receiver = clrIdxAssign.TargetExpression ?? if clrIdxAssign.Target is {} targetVar {
                        cast[BoundExpression?](BoundVariableExpression(clrIdxAssign.Syntax, targetVar))
                    } else {
                        default(BoundExpression?)
                    }
                    if setter != nil {
                        let parameters = RefCapabilities.ImportParameters(setter.GetParameters())
                        let isReadOnlySetter = RefCapabilities.IsReadOnlyMethod(setter)
                        let allArgsBuilder = ImmutableArray.CreateBuilder[BoundExpression](
                            clrIdxAssign.Arguments.Length + 1
                        )
                        allArgsBuilder.AddRange(clrIdxAssign.Arguments)
                        allArgsBuilder.Add(clrIdxAssign.Value)
                        let _ = EvaluateCallLike(
                            clrIdxAssign,
                            receiver,
                            isReadOnlySetter,
                            parameters,
                            paramOffset: 0,
                            allArgsBuilder.MoveToImmutable(),
                            TypeSymbol.Void,
                            state,
                            emitDiagnostics,
                            visited,
                            out var valueScoped
                        )
                        return valueScoped
                    }
                    let getter = clrIdxAssign.Indexer.GetGetMethod(nonPublic: true)
                    let getterParams = if getter != nil {
                        RefCapabilities.ImportParameters(getter.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    let isReadOnlyGetter = getter != nil && RefCapabilities.IsReadOnlyMethod(getter)
                    let _ = EvaluateCallLike(
                        clrIdxAssign,
                        receiver,
                        isReadOnlyGetter,
                        getterParams,
                        paramOffset: 0,
                        clrIdxAssign.Arguments,
                        TypeSymbol.Void,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    let valueScoped = EvaluateExpression(clrIdxAssign.Value, state, emitDiagnostics, visited)
                    if (valueScoped.Depth != 0) && TypeSymbol.IsByRefLike(clrIdxAssign.Value.Type) {
                        let loc = clrIdxAssign.Value.Syntax?.Location ??
                            clrIdxAssign.Syntax?.Location ??
                            default(TextLocation)
                        if receiver != nil {
                            ApplyExpressionStore(
                                receiver,
                                sourceIsFunctionLocal: valueScoped,
                                isWholeOverwrite: false,
                                clrIdxAssign.Value.Type,
                                loc,
                                state,
                                emitDiagnostics
                            )
                        } else if emitDiagnostics {
                            ReportStoreEscape(loc, clrIdxAssign.Value.Type)
                        }
                    }
                    return valueScoped
                }
                case indirectAssign is BoundIndirectAssignmentExpression {
                    let _ = EvaluateExpression(indirectAssign.Pointer, state, emitDiagnostics, visited)
                    let preCaptured = CapturedAddress()
                    ExtractPointerTargetInfo(indirectAssign.Pointer, fallbackScoped: false, state, preCaptured, visited)
                    let valScoped = EvaluateExpression(indirectAssign.Value, state, emitDiagnostics, visited)
                    if TypeSymbol.IsByRefLike(indirectAssign.Value.Type) {
                        let loc = indirectAssign.Value.Syntax?.Location ??
                            indirectAssign.Syntax?.Location ??
                            default(TextLocation)
                        ApplyCapturedAddressStore(
                            preCaptured,
                            sourceIsFunctionLocal: valScoped,
                            isWholeOverwrite: true,
                            indirectAssign.Value.Type,
                            loc,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    }
                    return valScoped
                }
                case call is BoundCallExpression {
                    return EvaluateCallLike(
                        call,
                        receiver: nil,
                        isReadOnlyMember: false,
                        call.Function.Parameters,
                        paramOffset: 0,
                        call.Arguments,
                        call.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case userCall is BoundUserInstanceCallExpression {
                    let offset = if userCall.Method.ExplicitReceiverParameter != nil &&
                        userCall.Method.Parameters.Length == userCall.Arguments.Length +
                        1 {
                        1
                    } else {
                        0
                    }
                    return EvaluateCallLike(
                        userCall,
                        userCall.Receiver,
                        isReadOnlyMember: false,
                        userCall.Method.Parameters,
                        offset,
                        userCall.Arguments,
                        userCall.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case importedStatic is BoundImportedCallExpression {
                    return EvaluateCallLike(
                        importedStatic,
                        receiver: nil,
                        isReadOnlyMember: false,
                        RefCapabilities.ImportParameters(importedStatic.Function.Method.GetParameters()),
                        paramOffset: 0,
                        importedStatic.Arguments,
                        importedStatic.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case importedCall is BoundImportedInstanceCallExpression {
                    return EvaluateCallLike(
                        importedCall,
                        importedCall.Receiver,
                        RefCapabilities.IsReadOnlyMethod(importedCall.Method),
                        RefCapabilities.ImportParameters(importedCall.Method.GetParameters()),
                        paramOffset: 0,
                        importedCall.Arguments,
                        importedCall.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrStatic is BoundClrStaticCallExpression {
                    return EvaluateCallLike(
                        clrStatic,
                        receiver: nil,
                        isReadOnlyMember: false,
                        RefCapabilities.ImportParameters(clrStatic.Method.GetParameters()),
                        paramOffset: 0,
                        clrStatic.Arguments,
                        clrStatic.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case constrained is BoundConstrainedStaticCallExpression {
                    let parameters = if constrained.InterfaceMethod is {} ifaceMethod {
                        ifaceMethod.Parameters
                    } else if constrained.ClrMethod is {} clrMethod {
                        RefCapabilities.ImportParameters(clrMethod.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    return EvaluateCallLike(
                        constrained,
                        receiver: nil,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset: 0,
                        constrained.Arguments,
                        constrained.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case baseCall is BoundBaseClassCallExpression {
                    let parameters = baseCall.Method?.Parameters ?? ImmutableArray[ParameterSymbol].Empty
                    return EvaluateCallLike(
                        baseCall,
                        baseCall.Receiver,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset: 0,
                        baseCall.Arguments,
                        baseCall.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case baseIface is BoundBaseInterfaceCallExpression {
                    let isRefReturn = baseIface.Method.ReturnRefKind != RefKind.None
                    let receiver = if !isRefReturn &&
                        !Binder.IsReferenceTypeForConstraint(baseIface.Receiver.Type) &&
                        !TypeSymbol.IsByRefLike(baseIface.Receiver.Type) {
                        default(BoundExpression?)
                    } else {
                        baseIface.Receiver
                    }
                    let offset = if baseIface.Method.ExplicitReceiverParameter != nil &&
                        baseIface.Method.Parameters.Length == baseIface.Arguments.Length +
                        1 {
                        1
                    } else {
                        0
                    }
                    return EvaluateCallLike(
                        baseIface,
                        receiver,
                        isReadOnlyMember: false,
                        baseIface.Method.Parameters,
                        offset,
                        baseIface.Arguments,
                        baseIface.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case ctor is BoundConstructorCallExpression {
                    let parameters = ctor.SelectedConstructor?.Parameters ??
                        ctor.StructType.PrimaryConstructorParameters
                    return EvaluateCallLike(
                        ctor,
                        receiver: nil,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset: 0,
                        ctor.Arguments,
                        ctor.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrCtor is BoundClrConstructorCallExpression {
                    let scoped = EvaluateCallLike(
                        clrCtor,
                        receiver: nil,
                        isReadOnlyMember: false,
                        RefCapabilities.ImportParameters(clrCtor.Constructor.GetParameters()),
                        paramOffset: 0,
                        clrCtor.Arguments,
                        clrCtor.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    return scoped | (!trackLexicalSlots && clrCtor.FunctionLocalEscape)
                }
                case chain is BoundConstructorChainingExpression {
                    let thisReceiver = if function?.ThisParameter is {} thisParam {
                        cast[BoundExpression?](BoundVariableExpression(chain.Syntax, thisParam))
                    } else {
                        default(BoundExpression?)
                    }
                    return EvaluateCallLike(
                        chain,
                        thisReceiver,
                        isReadOnlyMember: false,
                        chain.SelectedConstructor.Parameters,
                        paramOffset: 0,
                        chain.Arguments,
                        chain.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrConv is BoundClrConversionCallExpression {
                    let parameters = if clrConv.Function is {} fn {
                        fn.Parameters
                    } else if clrConv.Method is {} method {
                        RefCapabilities.ImportParameters(method.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    return EvaluateCallLike(
                        clrConv,
                        receiver: nil,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset: 0,
                        ImmutableArray.Create(clrConv.Source),
                        clrConv.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrUnary is BoundClrUnaryOperatorExpression {
                    return EvaluateCallLike(
                        clrUnary,
                        receiver: nil,
                        isReadOnlyMember: false,
                        RefCapabilities.ImportParameters(clrUnary.Method.GetParameters()),
                        paramOffset: 0,
                        ImmutableArray.Create(clrUnary.Operand),
                        clrUnary.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case clrBin is BoundClrBinaryOperatorExpression {
                    let parameters = if clrBin.Function is {} fn {
                        fn.Parameters
                    } else if clrBin.Method is {} method {
                        RefCapabilities.ImportParameters(method.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    return EvaluateCallLike(
                        clrBin,
                        receiver: nil,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset: 0,
                        ImmutableArray.Create(clrBin.Left, clrBin.Right),
                        clrBin.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case indirectCall is BoundIndirectCallExpression {
                    let _ = EvaluateExpression(indirectCall.Target, state, emitDiagnostics, visited)
                    return EvaluateCallLike(
                        indirectCall,
                        receiver: nil,
                        isReadOnlyMember: false,
                        indirectCall.FunctionType.Parameters,
                        paramOffset: 0,
                        indirectCall.Arguments,
                        indirectCall.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case fnPtr is BoundFunctionPointerInvocationExpression {
                    let _ = EvaluateExpression(fnPtr.Pointer, state, emitDiagnostics, visited)
                    return EvaluateCallLike(
                        fnPtr,
                        receiver: nil,
                        isReadOnlyMember: false,
                        fnPtr.FunctionPointerType.GetParameters(),
                        paramOffset: 0,
                        fnPtr.Arguments,
                        fnPtr.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case arrayCreate is BoundArrayCreationExpression {
                    if arrayCreate.LengthExpression is {} lenExpr {
                        let _ = EvaluateExpression(lenExpr, state, emitDiagnostics, visited)
                    }
                    for dim in arrayCreate.DimensionExpressions {
                        let _ = EvaluateExpression(dim, state, emitDiagnostics, visited)
                    }
                    for elem in arrayCreate.Elements {
                        let _ = EvaluateExpression(elem, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case mapLit is BoundMapLiteralExpression {
                    for entry in mapLit.Entries {
                        let _ = EvaluateExpression(entry.Key, state, emitDiagnostics, visited)
                        let _ = EvaluateExpression(entry.Value, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case tupleLit is BoundTupleLiteralExpression {
                    for elem in tupleLit.Elements {
                        let _ = EvaluateExpression(elem, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case tupleAccess is BoundTupleElementAccessExpression {
                    let _ = EvaluateExpression(tupleAccess.Receiver, state, emitDiagnostics, visited)
                    return false
                }
                case interp is BoundInterpolatedStringExpression {
                    return EvaluateInterpolatedString(interp, state, emitDiagnostics, visited)
                }
                case awaitExpr is BoundAwaitExpression {
                    let _ = EvaluateExpression(awaitExpr.Expression, state, emitDiagnostics, visited)
                    return false
                }
                case lenExpr is BoundLenExpression {
                    let _ = EvaluateExpression(lenExpr.Operand, state, emitDiagnostics, visited)
                    return false
                }
                case throwExpr is BoundThrowExpression {
                    let _ = EvaluateExpression(throwExpr.Expression, state, emitDiagnostics, visited)
                    return false
                }
                case evSub is BoundEventSubscriptionExpression {
                    let accessor = if evSub.IsAdd {
                        evSub.Event.AddMethodSymbol
                    } else {
                        evSub.Event.RemoveMethodSymbol
                    }
                    let parameters = accessor?.Parameters ?? ImmutableArray[ParameterSymbol].Empty
                    let paramOffset = if accessor?.ExplicitReceiverParameter != nil && parameters.Length == 2 {
                        1
                    } else {
                        0
                    }
                    let _ = EvaluateCallLike(
                        evSub,
                        evSub.Receiver,
                        isReadOnlyMember: false,
                        parameters,
                        paramOffset,
                        ImmutableArray.Create(evSub.Handler),
                        TypeSymbol.Void,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    return false
                }
                case clrEvSub is BoundClrEventSubscriptionExpression {
                    let accessor = if clrEvSub.IsAdd {
                        clrEvSub.Event.GetAddMethod(nonPublic: true)
                    } else {
                        clrEvSub.Event.GetRemoveMethod(nonPublic: true)
                    }
                    let parameters = if accessor != nil {
                        RefCapabilities.ImportParameters(accessor.GetParameters())
                    } else {
                        ImmutableArray[ParameterSymbol].Empty
                    }
                    let isReadOnlyAccessor = accessor != nil && RefCapabilities.IsReadOnlyMethod(accessor)
                    let _ = EvaluateCallLike(
                        clrEvSub,
                        clrEvSub.Receiver,
                        isReadOnlyAccessor,
                        parameters,
                        paramOffset: 0,
                        ImmutableArray.Create(clrEvSub.Handler),
                        TypeSymbol.Void,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    return false
                }
                case mg is BoundMethodGroupExpression {
                    if mg.Receiver is {} recv {
                        let _ = EvaluateExpression(recv, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case clrMg is BoundClrMethodGroupExpression {
                    if clrMg.Receiver is {} recv {
                        let _ = EvaluateExpression(recv, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case literal is BoundFunctionLiteralExpression {
                    if literal.ClosedFirstArgument is {} closedArg {
                        let _ = EvaluateExpression(closedArg, state, emitDiagnostics, visited)
                    }
                    return false
                }
                case managedRef is BoundManagedReferenceExpression {
                    let _ = EvaluateExpression(managedRef.Location, state, emitDiagnostics, visited)
                    return false
                }
                case fieldKey is BoundManagedFieldKeyExpression {
                    let _ = EvaluateExpression(fieldKey.Parent, state, emitDiagnostics, visited)
                    let _ = EvaluateExpression(fieldKey.Field, state, emitDiagnostics, visited)
                    return false
                }
                default {
                    return false
                }
            }
        }

        private func EvaluateCallLike(
            callExpression BoundExpression,
            receiver BoundExpression?,
            isReadOnlyMember bool,
            parameters ImmutableArray[ParameterSymbol],
            paramOffset int32,
            arguments ImmutableArray[BoundExpression],
            resultType TypeSymbol,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope -> EvaluateCallLike(
            callExpression,
            receiver,
            isReadOnlyMember,
            parameters,
            paramOffset,
            arguments,
            resultType,
            state,
            emitDiagnostics,
            visited,
            out _
        )

        private func EvaluateCallLike(
            callExpression BoundExpression,
            receiver BoundExpression?,
            isReadOnlyMember bool,
            parameters ImmutableArray[ParameterSymbol],
            paramOffset int32,
            arguments ImmutableArray[BoundExpression],
            resultType TypeSymbol,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]?,
            out lastArgumentScoped EscapeScope
        ) EscapeScope {
            lastArgumentScoped = false
            let resultPointeeType = UnwrapByRefType(resultType)
            let isRefReturning = resultType is ByRefTypeSymbol || RefCapabilities.IsRefReturningAccess(callExpression)
            var receiverValueScoped EscapeScope = false
            var receiverRefScoped EscapeScope = false
            var capturedReceiver CapturedAddress? = nil
            var receiverRefReturnCapture CapturedAddress? = nil
            if receiver != nil {
                receiverValueScoped = EvaluateExpression(receiver, state, emitDiagnostics, visited)
                capturedReceiver = TryCapturePointerTarget(receiver, state, visited, receiverValueScoped)
                if isRefReturning && !Binder.IsReferenceTypeForConstraint(receiver.Type) {
                    if capturedReceiver != nil {
                        receiverRefReturnCapture = capturedReceiver
                    } else {
                        let recvCap = CapturedAddress()
                        ExtractAddressTarget(receiver, receiverValueScoped, state, recvCap, visited)
                        receiverRefReturnCapture = recvCap
                    }
                }
                if !Binder.IsReferenceTypeForConstraint(receiver.Type) &&
                    RefCapabilities.ReceiverContributesRefScope(callExpression, receiver) {
                    receiverRefScoped = if trackLexicalSlots {
                        ReadSlotBorrowScope(receiver, state, visited)
                    } else {
                        cast[EscapeScope](
                            HasLocalOrSpilledReceiverStorageScope(
                                receiver,
                                receiver.Type.StripToBareShape(),
                                function,
                                isReadOnlyMember,
                                visited
                            )
                        )
                    }
                }
            }
            let argCount = if arguments.IsDefault { 0 } else { arguments.Length }
            let paramCount = if parameters.IsDefault { 0 } else { parameters.Length }
            let evaluatedArgs = List[
                (
                    ArgIndex int32,
                    Arg BoundExpression,
                    Operand BoundExpression,
                    Parameter ParameterSymbol?,
                    IsByRef bool,
                    PointeeType TypeSymbol,
                    IsByRefLike bool,
                    PreValScoped EscapeScope,
                    CapturedTarget CapturedAddress?,
                    RefReturnCapture CapturedAddress?
                )
            ](argCount)
            for var i = 0; i < argCount; i++ {
                let arg = arguments[i]
                let paramIndex = i + paramOffset
                let parameter = if paramIndex >= 0 && paramIndex < paramCount {
                    parameters[paramIndex]
                } else {
                    default(ParameterSymbol?)
                }
                let isByRef = (parameter != nil && parameter.RefKind != RefKind.None) ||
                    arg is BoundAddressOfExpression ||
                    arg.Type is ByRefTypeSymbol
                let argOperand = if isByRef && arg is BoundAddressOfExpression addr { addr.Operand } else { arg }
                if trackLexicalSlots &&
                    isByRef &&
                    argOperand is BoundBlockExpression{
                        Syntax: nil,
                        Expression: BoundVariableExpression{Variable: LocalVariableSymbol temp}
                    } &&
                    ConversionClassifier.IsImplicitInTemp(temp) {
                    // An omitted argument has no syntax of its own.
                    slotDepths[temp] = ImplicitInTemporaryDepth(callExpression.Syntax)
                }
                let argPointeeType = UnwrapByRefType(argOperand.Type)
                let argValScoped = EvaluateExpression(argOperand, state, emitDiagnostics, visited)
                let capturedTarget = if isByRef {
                    TryCapturePointerTarget(argOperand, state, visited, argValScoped)
                } else {
                    default(CapturedAddress?)
                }
                var refReturnCapture CapturedAddress? = nil
                if isRefReturning && isByRef {
                    if capturedTarget != nil {
                        refReturnCapture = capturedTarget
                    } else {
                        let argCap = CapturedAddress()
                        if argOperand.Type is ByRefTypeSymbol {
                            ExtractPointerTargetInfo(argOperand, argValScoped, state, argCap, visited)
                        } else {
                            ExtractAddressTarget(argOperand, argValScoped, state, argCap, visited)
                        }
                        refReturnCapture = argCap
                    }
                }
                if i == argCount - 1 {
                    lastArgumentScoped = argValScoped
                }
                let isByRefLikeArg = TypeSymbol.IsByRefLike(argPointeeType) ||
                    (parameter != nil && TypeSymbol.IsByRefLike(parameter.Type))
                evaluatedArgs.Add(
                    (
                        i,
                        arg,
                        argOperand,
                        parameter,
                        isByRef,
                        argPointeeType,
                        isByRefLikeArg,
                        argValScoped,
                        capturedTarget,
                        refReturnCapture
                    )
                )
            }
            let trustParameterScopedContract = RefCapabilities.HasVerifiedParameterScopedContract(callExpression)
            var refReturnTarget CapturedAddress? = nil
            if isRefReturning {
                let target = CapturedAddress(){IsPartialTarget = true}
                let resultIsByRefLike = TypeSymbol.IsByRefLike(resultPointeeType)
                if receiver != nil &&
                    receiverRefReturnCapture != nil &&
                    (!resultIsByRefLike || TypeSymbol.IsByRefLike(receiver.Type)) &&
                    (
                        RefCapabilities.ReceiverContributesRefScope(callExpression, receiver) ||
                            TypeSymbol.IsByRefLike(receiver.Type)
                    ) {
                    MergeCapturedAddress(target, receiverRefReturnCapture)
                }
                for entry in evaluatedArgs {
                    if entry.IsByRef && entry.RefReturnCapture is {} argCap {
                        let refScope = if entry.Parameter is {} p {
                            RefCapabilities.GetEffectiveParameterRefScope(p, trustParameterScopedContract)
                        } else {
                            ParameterRefScope.ReturnOnly
                        }
                        if refScope != ParameterRefScope.FunctionLocal && (!resultIsByRefLike || entry.IsByRefLike) {
                            MergeCapturedAddress(target, argCap)
                        }
                    }
                }
                if target.Targets.Count == 0 && !target.HasCallerTarget && (target.HasScopedTarget.Depth == 0) {
                    target.HasCallerTarget = true
                }
                refReturnTarget = target
                evaluatedRefReturnTargets[callExpression] = target
            }
            // Re-read address-backed receiver and by-ref arguments against post-argument state
            // without replaying side effects; by-value copies keep their pre-argument snapshot.
            if receiver != nil &&
                TypeSymbol.IsByRefLike(receiver.Type) &&
                !RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy(receiver, isReadOnlyMember) {
                if capturedReceiver != nil {
                    receiverValueScoped = ReadCapturedAddressEscapeScope(capturedReceiver, state, visited)
                } else if IsPureAddressableStorage(receiver) {
                    receiverValueScoped = ReadAddressBackedEscapeScope(receiver, state, visited)
                } else {
                    receiverValueScoped = receiverValueScoped |
                    ReadPostArgumentRefTargetEscapeScope(receiver, state, visited)
                }
            }
            let escapeInputs = List[
                (
                    SourceIndex int32,
                    IsRefStorage bool,
                    Location TextLocation,
                    Type TypeSymbol,
                    Scope EscapeScope,
                    ReturnOnly bool
                )
            ]()
            if receiver != nil {
                let recvLoc = receiver.Syntax?.Location ?? callExpression.Syntax?.Location ?? default(TextLocation)
                if TypeSymbol.IsByRefLike(receiver.Type) && (receiverValueScoped.Depth != 0) {
                    escapeInputs.Add((-1, false, recvLoc, receiver.Type, receiverValueScoped, false))
                }
                if receiverRefScoped {
                    escapeInputs.Add((-1, true, recvLoc, receiver.Type, receiverRefScoped, false))
                }
            }
            var returnFromArgsScoped EscapeScope = false
            var nonTrackedRefReturnScoped EscapeScope = false
            let outputArgs = List[
                (
                    ArgIndex int32,
                    Operand BoundExpression,
                    IsOut bool,
                    PointeeType TypeSymbol,
                    CapturedTarget CapturedAddress?
                )
            ]()
            for entry in evaluatedArgs {
                let param = entry.Parameter
                let argValScoped = if entry.IsByRef && param?.RefKind != RefKind.Out {
                    if entry.CapturedTarget is {} capturedArg {
                        ReadCapturedAddressEscapeScope(capturedArg, state, visited)
                    } else if IsPureAddressableStorage(entry.Operand) {
                        ReadAddressBackedEscapeScope(entry.Operand, state, visited)
                    } else {
                        entry.PreValScoped | ReadPostArgumentRefTargetEscapeScope(entry.Operand, state, visited)
                    }
                } else {
                    entry.PreValScoped
                }
                let hasScopedContract = trackLexicalSlots && (param?.IsScoped ?? false)
                let canEscapeValue = param == nil ||
                    (
                        !(hasScopedContract && param.RefKind == RefKind.None) &&
                            RefCapabilities.CanParameterEscapeIncomingValueToCaller(param, trustParameterScopedContract)
                    )
                let argLoc = entry.Arg.Syntax?.Location ??
                    entry.Operand.Syntax?.Location ??
                    callExpression.Syntax?.Location ??
                    default(TextLocation)
                let effectiveRefScope = if hasScopedContract {
                    ParameterRefScope.FunctionLocal
                } else if param != nil {
                    RefCapabilities.GetEffectiveParameterRefScope(param, trustParameterScopedContract)
                } else {
                    ParameterRefScope.ReturnOnly
                }
                if entry.IsByRefLike && canEscapeValue && (argValScoped.Depth != 0) {
                    returnFromArgsScoped = returnFromArgsScoped | argValScoped
                    escapeInputs.Add((entry.ArgIndex, false, argLoc, entry.PointeeType, argValScoped, false))
                    if !entry.IsByRef || effectiveRefScope == ParameterRefScope.FunctionLocal {
                        nonTrackedRefReturnScoped = true
                    }
                }
                if entry.IsByRef {
                    let refScope = effectiveRefScope
                    let storageScope EscapeScope = if refScope == ParameterRefScope.FunctionLocal ||
                        (trackLexicalSlots && entry.Arg is BoundAddressOfExpression{IsUnmanaged: true}) {
                        false
                    } else if trackLexicalSlots {
                        ReadSlotBorrowScope(entry.Operand, state, visited)
                    } else {
                        HasFunctionLocalRefScope(
                            entry.Operand,
                            function,
                            nil,
                            nil,
                            nil,
                            visited,
                            widenUnverifiedOut: true
                        )
                    }
                    if storageScope {
                        if !isRefReturning ||
                            !RefCapabilities.IsDescriptorForwardingRefReturn(
                                requireRefReturn: true,
                                resultType,
                                entry.PointeeType
                            ) {
                            returnFromArgsScoped = returnFromArgsScoped | storageScope
                        }
                        escapeInputs.Add(
                            (
                                entry.ArgIndex,
                                true,
                                argLoc,
                                entry.PointeeType,
                                storageScope,
                                refScope == ParameterRefScope.ReturnOnly
                            )
                        )
                    }
                    let refKind = if param != nil {
                        param.RefKind
                    } else if entry.Arg is BoundAddressOfExpression{IsReadOnly: true} {
                        RefKind.In
                    } else {
                        RefKind.Ref
                    }
                    if (refKind is RefKind.Ref or RefKind.Out) && entry.IsByRefLike {
                        outputArgs.Add(
                            (
                                entry.ArgIndex,
                                entry.Operand,
                                refKind == RefKind.Out,
                                entry.PointeeType,
                                entry.CapturedTarget
                            )
                        )
                    }
                }
            }
            var receiverTaintedByCall EscapeScope = false
            if receiver != nil &&
                TypeSymbol.IsByRefLike(receiver.Type) &&
                RefCapabilities.ReceiverMayBeMutatedByMemberAccess(receiver, isReadOnlyMember) {
                let receiverMayStoreOwnStorage = (receiverRefScoped.Depth != 0) &&
                    RefCapabilities.ReceiverMayStoreOwnStorage(callExpression, receiver)
                var otherScope EscapeScope = false
                var otherLoc = default(TextLocation)
                var otherType TypeSymbol? = nil
                var hasOtherBorrow = false
                for input in escapeInputs {
                    if !input.ReturnOnly && input.SourceIndex != -1 && input.Scope.Depth != 0 {
                        hasOtherBorrow = true
                    }
                    if !input.ReturnOnly &&
                        (input.SourceIndex != -1 || (input.IsRefStorage && receiverMayStoreOwnStorage)) &&
                        input.Scope.Depth > otherScope.Depth {
                        otherScope = input.Scope
                        otherLoc = input.Location
                        otherType = input.Type
                    }
                }
                if otherScope {
                    receiverTaintedByCall = otherScope
                    let diagnosticCount = diagnostics?.Count ?? 0
                    let loc = if otherLoc.Text != nil {
                        otherLoc
                    } else {
                        callExpression.Syntax?.Location ?? default(TextLocation)
                    }
                    if capturedReceiver != nil {
                        ApplyCapturedAddressStore(
                            capturedReceiver,
                            sourceIsFunctionLocal: otherScope,
                            isWholeOverwrite: false,
                            otherType ?? receiver.Type,
                            loc,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    } else {
                        ApplyExpressionStore(
                            receiver,
                            sourceIsFunctionLocal: otherScope,
                            isWholeOverwrite: false,
                            otherType ?? receiver.Type,
                            loc,
                            state,
                            emitDiagnostics
                        )
                    }
                    if returnOnlyReceiverErrors != nil &&
                        !hasOtherBorrow &&
                        diagnostics != nil &&
                        diagnostics.Count > diagnosticCount &&
                        diagnostics.LastAdded is {} receiverError {
                        returnOnlyReceiverErrors.Add(receiverError)
                    }
                }
            }
            for output in outputArgs {
                var otherScope EscapeScope = false
                var otherLoc = default(TextLocation)
                var otherType TypeSymbol? = nil
                for input in escapeInputs {
                    // An out value is a return channel; an ordinary ref write is not.
                    if (!input.ReturnOnly || output.IsOut) &&
                        (input.SourceIndex != output.ArgIndex || input.IsRefStorage) &&
                        input.Scope.Depth > otherScope.Depth {
                        otherScope = input.Scope
                        otherLoc = input.Location
                        otherType = if input.IsRefStorage { output.PointeeType } else { input.Type }
                    }
                }
                if otherScope {
                    let loc = if otherLoc.Text != nil {
                        otherLoc
                    } else {
                        output.Operand.Syntax?.Location ?? callExpression.Syntax?.Location ?? default(TextLocation)
                    }
                    if output.CapturedTarget is {} capturedOut {
                        ApplyCapturedAddressStore(
                            capturedOut,
                            sourceIsFunctionLocal: otherScope,
                            isWholeOverwrite: output.IsOut,
                            otherType ?? output.PointeeType,
                            loc,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    } else {
                        ApplyExpressionStore(
                            output.Operand,
                            sourceIsFunctionLocal: otherScope,
                            isWholeOverwrite: output.IsOut,
                            otherType ?? output.PointeeType,
                            loc,
                            state,
                            emitDiagnostics
                        )
                    }
                } else if output.IsOut {
                    if output.CapturedTarget is {} capturedOut {
                        ApplyCapturedAddressStore(
                            capturedOut,
                            sourceIsFunctionLocal: false,
                            isWholeOverwrite: true,
                            output.PointeeType,
                            output.Operand.Syntax?.Location ?? default(TextLocation),
                            state,
                            emitDiagnostics,
                            visited
                        )
                    } else {
                        ApplyExpressionStore(
                            output.Operand,
                            sourceIsFunctionLocal: false,
                            isWholeOverwrite: true,
                            output.PointeeType,
                            output.Operand.Syntax?.Location ?? default(TextLocation),
                            state,
                            emitDiagnostics
                        )
                    }
                }
            }
            if trackLexicalSlots {
                let hasNarrowOrigin = returnFromArgsScoped | receiverRefScoped |
                (
                    (receiver != nil && TypeSymbol.IsByRefLike(receiver.Type)) & (
                        receiverValueScoped | receiverTaintedByCall
                    )
                )
                if refReturnTarget != nil {
                    refReturnTarget.HasScopedTarget = hasNarrowOrigin
                }
                return (isRefReturning || TypeSymbol.IsByRefLike(resultPointeeType)) & hasNarrowOrigin
            }
            if !TypeSymbol.IsByRefLike(resultPointeeType) {
                return false
            }
            var postCallByRefArgScoped EscapeScope = false
            for entry in evaluatedArgs {
                if entry.IsByRef && entry.IsByRefLike && (entry.Parameter?.RefKind != RefKind.Out || isRefReturning) {
                    let postScoped = if entry.CapturedTarget is {} capturedArg {
                        ReadCapturedAddressEscapeScope(capturedArg, state, visited)
                    } else if IsPureAddressableStorage(entry.Operand) {
                        ReadAddressBackedEscapeScope(entry.Operand, state, visited)
                    } else {
                        ReadPostArgumentRefTargetEscapeScope(entry.Operand, state, visited)
                    }
                    if postScoped {
                        postCallByRefArgScoped = true
                        break
                    }
                }
            }
            let postCallReceiverValueScoped = receiverValueScoped | receiverTaintedByCall
            let receiverStorageEscapesReturn = (receiverRefScoped.Depth != 0) &&
                (!isRefReturning || RefCapabilities.MayContainByRefLikeRefField(resultPointeeType))
            if refReturnTarget != nil &&
                (
                    ((nonTrackedRefReturnScoped.Depth != 0) && refReturnTarget.HasCallerTarget) ||
                        receiverStorageEscapesReturn
                ) {
                refReturnTarget.HasScopedTarget = true
            }
            return (returnFromArgsScoped.Depth != 0) ||
                (postCallByRefArgScoped.Depth != 0) ||
                (
                    receiver != nil && TypeSymbol.IsByRefLike(receiver.Type) && (postCallReceiverValueScoped.Depth != 0)
                ) ||
                receiverStorageEscapesReturn
        }

        private func EvaluateInterpolatedString(
            interp BoundInterpolatedStringExpression,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]?
        ) EscapeScope {
            if interp.Handler is not{} handler {
                for part in interp.Parts {
                    if !part.IsLiteral && part.Value is {} partVal {
                        if TypeSymbol.IsByRefLike(partVal.Type) &&
                            StatementBinderHandleQueries.TryFindByRefLikeParameterlessToString(
                                partVal.Type,
                                references: nil,
                                out var toStringMethod,
                                out var isHandleBackedOnly,
                                out var isHandleBackedReadOnly
                            ) {
                            let toStringCall BoundExpression = if toStringMethod != nil {
                                BoundImportedInstanceCallExpression(
                                    interp.Syntax,
                                    partVal,
                                    toStringMethod,
                                    TypeSymbol.String,
                                    ImmutableArray[BoundExpression].Empty
                                )
                            } else {
                                interp
                            }
                            let isReadOnly = if toStringMethod != nil {
                                RefCapabilities.IsReadOnlyMethod(toStringMethod)
                            } else {
                                isHandleBackedOnly && isHandleBackedReadOnly
                            }
                            let _ = EvaluateCallLike(
                                toStringCall,
                                partVal,
                                isReadOnly,
                                ImmutableArray[ParameterSymbol].Empty,
                                paramOffset: 0,
                                ImmutableArray[BoundExpression].Empty,
                                TypeSymbol.String,
                                state,
                                emitDiagnostics,
                                visited
                            )
                        } else {
                            let _ = EvaluateExpression(partVal, state, emitDiagnostics, visited)
                        }
                    }
                }
                return false
            }
            var literalLength = 0
            var formattedCount = 0
            for part in interp.Parts {
                if part.IsLiteral {
                    literalLength += part.Literal?.Length ?? 0
                } else {
                    formattedCount++
                }
            }
            let handlerLocal = LocalVariableSymbol("<>interpEscape", isReadOnly: false, handler.HandlerType)
            let handlerVar = BoundVariableExpression(interp.Syntax, handlerLocal)
            let ctorArgsBuilder = ImmutableArray.CreateBuilder[BoundExpression](
                2 + if handler.ForwardedArguments.IsDefault { 0 } else { handler.ForwardedArguments.Length }
            )
            ctorArgsBuilder.Add(BoundLiteralExpression(nil, literalLength))
            ctorArgsBuilder.Add(BoundLiteralExpression(nil, formattedCount))
            if !handler.ForwardedArguments.IsDefaultOrEmpty {
                ctorArgsBuilder.AddRange(handler.ForwardedArguments)
            }
            let ctorParams = RefCapabilities.ImportParameters(handler.Constructor.GetParameters())
            let ctorScoped = EvaluateCallLike(
                interp,
                receiver: nil,
                isReadOnlyMember: false,
                ctorParams,
                paramOffset: 0,
                ctorArgsBuilder.MoveToImmutable(),
                handler.HandlerType,
                state,
                emitDiagnostics,
                visited
            )
            if (ctorScoped.Depth != 0) && TypeSymbol.IsByRefLike(handler.HandlerType) {
                MarkLocalScoped(state, handlerLocal, ctorScoped)
            }
            var gated = handler.HasTrailingOutBool
            let joinedState = if gated { CloneState(state) } else { NewState() }
            for part in interp.Parts {
                if part.IsLiteral {
                    let text = part.Literal
                    if string.IsNullOrEmpty(text) {
                        continue
                    }
                    if InterpolatedStringHandlerInfo.TryResolveAppendLiteral(
                        handler.HandlerClrType,
                        out var appendLiteral
                    ) {
                        let appendArgs = ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, text))
                        let appendCall = BoundImportedInstanceCallExpression(
                            interp.Syntax,
                            handlerVar,
                            appendLiteral,
                            ClrNullability.GetReturnTypeSymbol(appendLiteral),
                            appendArgs
                        )
                        let _ = EvaluateCallLike(
                            appendCall,
                            handlerVar,
                            RefCapabilities.IsReadOnlyMethod(appendLiteral),
                            RefCapabilities.ImportParameters(appendLiteral.GetParameters()),
                            paramOffset: 0,
                            appendArgs,
                            appendCall.Type,
                            state,
                            emitDiagnostics,
                            visited
                        )
                        if string.Equals(
                            appendLiteral.ReturnType.FullName,
                            "System.Boolean",
                            StringComparison.Ordinal
                        ) {
                            if !gated {
                                gated = true
                                ReplaceState(joinedState, state)
                            } else {
                                UnionInto(joinedState, state)
                            }
                        }
                    }
                    continue
                }
                if part.Value is not{} partVal {
                    continue
                }
                if InterpolatedStringHandlerInfo.TryResolveAppendFormatted(
                    handler.HandlerClrType,
                    part,
                    partVal.Type,
                    out var appendMethod,
                    out _
                ) {
                    let argsBuilder = ImmutableArray.CreateBuilder[BoundExpression]()
                    argsBuilder.Add(partVal)
                    if part.Alignment is {} alignment {
                        argsBuilder.Add(BoundLiteralExpression(nil, alignment))
                    }
                    if part.Format is {} format {
                        argsBuilder.Add(BoundLiteralExpression(nil, format))
                    }
                    let appendArgs = argsBuilder.ToImmutable()
                    let appendCall = BoundImportedInstanceCallExpression(
                        interp.Syntax,
                        handlerVar,
                        appendMethod,
                        ClrNullability.GetReturnTypeSymbol(appendMethod),
                        appendArgs
                    )
                    let _ = EvaluateCallLike(
                        appendCall,
                        handlerVar,
                        RefCapabilities.IsReadOnlyMethod(appendMethod),
                        RefCapabilities.ImportParameters(appendMethod.GetParameters()),
                        paramOffset: 0,
                        appendArgs,
                        appendCall.Type,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    if string.Equals(appendMethod.ReturnType.FullName, "System.Boolean", StringComparison.Ordinal) {
                        if !gated {
                            gated = true
                            ReplaceState(joinedState, state)
                        } else {
                            UnionInto(joinedState, state)
                        }
                    }
                } else {
                    let partScoped = EvaluateExpression(partVal, state, emitDiagnostics, visited)
                    if (partScoped.Depth != 0) &&
                        TypeSymbol.IsByRefLike(partVal.Type) &&
                        TypeSymbol.IsByRefLike(handler.HandlerType) {
                        MarkLocalScoped(state, handlerLocal, partScoped)
                    }
                }
            }
            if gated {
                UnionInto(state, joinedState)
            }
            let handlerScoped = TypeSymbol.IsByRefLike(handler.HandlerType) & ReadLocalScope(state, handlerLocal)
            state.ScopedLocals.Remove(handlerLocal)
            if tryTaintedAccumulator is {} acc {
                acc.ScopedLocals.Remove(handlerLocal)
            }
            return handlerScoped
        }

        private func IsReturnChannel(parameter ParameterSymbol) bool -> parameter.RefKind == RefKind.Out ||
            (parameter.IsReceiverParameter && function?.Name == ".ctor")

        private func ApplyVariableStore(
            variable VariableSymbol,
            sourceIsFunctionLocal EscapeScope,
            isWholeOverwrite bool,
            valueType TypeSymbol,
            location TextLocation,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]? = nil
        ) {
            switch variable {
                case parameter is ParameterSymbol {
                    if trackReturnOnly && IsReturnChannel(parameter) {
                        if isWholeOverwrite {
                            StoreLocalScope(state, parameter, sourceIsFunctionLocal)
                        } else {
                            MarkLocalScoped(state, parameter, sourceIsFunctionLocal)
                        }
                        return
                    }
                    if sourceIsFunctionLocal.Depth == 0 {
                        return
                    }
                    let destinationIsScoped = (
                        parameter.RefKind == RefKind.None && !parameter.IsReceiverParameter && parameter.IsScoped
                    ) ||
                        IsExplicitlyScopedReceiver(parameter)
                    if !destinationIsScoped && emitDiagnostics {
                        ReportStoreEscape(location, valueType)
                    }
                }
                case local is LocalVariableSymbol {
                    if local.RefKind != RefKind.None {
                        let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                        if !seen.Add(local) {
                            return
                        }
                        try {
                            if TryReadCapturedAliasFromState(local, state) is {} refAlias {
                                ApplyCapturedAddressStore(
                                    refAlias,
                                    sourceIsFunctionLocal,
                                    isWholeOverwrite,
                                    valueType,
                                    location,
                                    state,
                                    emitDiagnostics,
                                    seen
                                )
                            } else if local.ManagedReferenceOrigin is {} origin {
                                ApplyExpressionStore(
                                    origin,
                                    sourceIsFunctionLocal,
                                    isWholeOverwrite,
                                    valueType,
                                    location,
                                    state,
                                    emitDiagnostics,
                                    seen
                                )
                            } else if (sourceIsFunctionLocal.Depth != 0) && emitDiagnostics {
                                ReportStoreEscape(location, valueType)
                            }
                        } finally {
                            seen.Remove(local)
                        }
                        return
                    }
                    if sourceIsFunctionLocal {
                        if isWholeOverwrite {
                            StoreLocalScope(state, local, sourceIsFunctionLocal)
                        } else {
                            MarkLocalScoped(state, local, sourceIsFunctionLocal)
                        }
                        if emitDiagnostics {
                            CheckSlotBorrowStore(local, sourceIsFunctionLocal, location)
                        }
                    } else if isWholeOverwrite && !IsFunctionScopedLocal(local) {
                        state.ScopedLocals.Remove(local)
                    }
                }
                case global is GlobalVariableSymbol when trackLexicalSlots && global.RequiresEntryPointLocalStorage {
                    if emitDiagnostics {
                        CheckSlotBorrowStore(global, sourceIsFunctionLocal, location)
                    }
                    if isWholeOverwrite {
                        StoreLocalScope(state, global, sourceIsFunctionLocal)
                    } else if sourceIsFunctionLocal {
                        MarkLocalScoped(state, global, sourceIsFunctionLocal)
                    }
                }
                default {
                    if (sourceIsFunctionLocal.Depth != 0) && emitDiagnostics {
                        ReportStoreEscape(location, valueType)
                    }
                }
            }
        }

        private func ApplyPointerStore(
            pointer BoundExpression,
            sourceIsFunctionLocal EscapeScope,
            valueType TypeSymbol,
            location TextLocation,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]? = nil
        ) {
            if sourceIsFunctionLocal.Depth == 0 {
                return
            }
            if pointer is BoundAddressOfExpression addr {
                ApplyExpressionStore(
                    addr.Operand,
                    sourceIsFunctionLocal,
                    isWholeOverwrite: false,
                    valueType,
                    location,
                    state,
                    emitDiagnostics,
                    visited
                )
            } else if pointer is BoundVariableExpression{Variable: LocalVariableSymbol ptrLocal} &&
                ptrLocal is not ParameterSymbol &&
                ptrLocal.Type is ByRefTypeSymbol {
                if state.PointerTargets.TryGetValue(ptrLocal, out var ptrTargets) {
                    for target in ptrTargets {
                        ApplyVariableStore(
                            target,
                            sourceIsFunctionLocal,
                            isWholeOverwrite: false,
                            valueType,
                            location,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    }
                }
                if (
                    state.CallerScopedPointers.Contains(ptrLocal) ||
                        (!state.PointerTargets.ContainsKey(ptrLocal) && !state.ScopedLocals.ContainsKey(ptrLocal))
                ) &&
                    emitDiagnostics {
                    ReportStoreEscape(location, valueType)
                }
            } else if emitDiagnostics {
                ReportStoreEscape(location, valueType)
            }
        }

        private func ApplyExpressionStore(
            target BoundExpression,
            sourceIsFunctionLocal EscapeScope,
            isWholeOverwrite bool,
            valueType TypeSymbol,
            location TextLocation,
            state FlowState,
            emitDiagnostics bool,
            visited HashSet[LocalVariableSymbol]? = nil
        ) {
            switch target {
                case varExpr is BoundVariableExpression {
                    ApplyVariableStore(
                        varExpr.Variable,
                        sourceIsFunctionLocal,
                        isWholeOverwrite,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case fa is BoundFieldAccessExpression {
                    if fa.Receiver is {} recv && !Binder.IsReferenceTypeForConstraint(recv.Type) {
                        ApplyExpressionStore(
                            recv,
                            sourceIsFunctionLocal,
                            isWholeOverwrite: false,
                            valueType,
                            location,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    } else if (sourceIsFunctionLocal.Depth != 0) && emitDiagnostics {
                        ReportStoreEscape(location, valueType)
                    }
                }
                case clrField is BoundClrPropertyAccessExpression when clrField.Member is FieldInfo {
                    if clrField.Receiver is {} recv && !Binder.IsReferenceTypeForConstraint(recv.Type) {
                        ApplyExpressionStore(
                            recv,
                            sourceIsFunctionLocal,
                            isWholeOverwrite: false,
                            valueType,
                            location,
                            state,
                            emitDiagnostics,
                            visited
                        )
                    } else if (sourceIsFunctionLocal.Depth != 0) && emitDiagnostics {
                        ReportStoreEscape(location, valueType)
                    }
                }
                case tuple is BoundTupleElementAccessExpression {
                    ApplyExpressionStore(
                        tuple.Receiver,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case block is BoundBlockExpression {
                    ApplyExpressionStore(
                        block.Expression,
                        sourceIsFunctionLocal,
                        isWholeOverwrite,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case spill is BoundSpillSequenceExpression {
                    ApplyExpressionStore(
                        spill.Value,
                        sourceIsFunctionLocal,
                        isWholeOverwrite,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case addr is BoundAddressOfExpression {
                    ApplyExpressionStore(
                        addr.Operand,
                        sourceIsFunctionLocal,
                        isWholeOverwrite,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case deref is BoundDereferenceExpression {
                    ApplyPointerStore(
                        deref.Operand,
                        sourceIsFunctionLocal,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case condAddr is BoundConditionalAddressExpression {
                    ApplyExpressionStore(
                        condAddr.WhenTrueOperand,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    ApplyExpressionStore(
                        condAddr.WhenFalseOperand,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                case cond is BoundConditionalExpression {
                    ApplyExpressionStore(
                        cond.WhenTrue,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                    ApplyExpressionStore(
                        cond.WhenFalse,
                        sourceIsFunctionLocal,
                        isWholeOverwrite: false,
                        valueType,
                        location,
                        state,
                        emitDiagnostics,
                        visited
                    )
                }
                default {
                    if (sourceIsFunctionLocal.Depth != 0) && emitDiagnostics {
                        ReportStoreEscape(location, valueType)
                    }
                }
            }
        }

        private func ReportReturnEscape(location TextLocation, type TypeSymbol) {
            if trackReturnOnly {
                return
            }
            if trackLexicalSlots {
                return
            }
            diagnostics?.ReportByRefLikeEscape(
                location,
                type,
                "be returned from a function (value has function-local safe-to-escape scope due to a `scoped` source)"
            )
        }

        private func ReportStoreEscape(location TextLocation, type TypeSymbol) {
            if trackLexicalSlots && (!trackReturnOnly || reportedStores?.Contains(location) == true) {
                return
            }
            reportedStores?.Add(location)
            diagnostics?.ReportByRefLikeEscape(
                location,
                type,
                if trackReturnOnly {
                    "be stored outside a return channel because it borrows a return-only input"
                } else {
                    "be assigned to a target with wider safe-to-escape scope (value has function-local safe-to-escape scope)"
                }
            )
        }
    }

    shared {
        private func IsReturnOnlyBorrowParameter(parameter ParameterSymbol) bool ->
        !parameter.IsReceiverParameter && parameter.GetEffectiveRefScope() == ParameterRefScope.ReturnOnly

        private func IsSlotScope(node SyntaxNode) bool -> node.Kind is SyntaxKind.BlockStatement or
            SyntaxKind.BlockExpression or
            SyntaxKind.CompilationUnit or
            SyntaxKind.ForClauseStatement or
            SyntaxKind.ForRangeStatement or
            SyntaxKind.ForTupleRangeStatement or
            SyntaxKind.AwaitForRangeStatement or
            SyntaxKind.SwitchCase or
            SyntaxKind.SwitchExpressionArm or
            SyntaxKind.CatchClause or
            SyntaxKind.IfLetStatement or
            SyntaxKind.IfLetExpression or
            SyntaxKind.WhileLetStatement

        internal var SpeculativeRollbackWorkCount int64

        internal func RecordSpeculativeRollbackWork(units int32 = 1) {
            if units > 0 {
                Interlocked.Add(&SpeculativeRollbackWorkCount, units)
            }
        }

        /// Issue #4285: syntactic (pre-binding) check for whether
        /// [`node`](paramref) — a function/lambda/local-function BODY, or
        /// any subtree of one — contains any user-written `goto` statement
        /// or non-loop `label:` declaration, i.e. any construct that
        /// participates in this function's own goto/label namespace (see
        /// (cref:DefineUserLabel) / (cref:GetOrCreateUserLabelForGoto)).
        /// A `label:` on a loop (ADR-0070, (cref:IsLabelableLoop)) is
        /// excluded: it only names the loop for `break`/`continue` and
        /// is never a valid `goto` target — only (cref:DefineUserLabel)
        /// populates (cref:BinderContext.UserLabels), and
        /// `BindLabeledStatement` never calls it for a loop label — so a
        /// loop label alone cannot create the reachability hazard this check
        /// guards against.
        ///
        /// Does not descend into a nested function-literal or arrow-lambda body
        /// ((cref:FunctionLiteralExpressionSyntax),
        /// (cref:LambdaExpressionSyntax)): those get their own fresh
        /// goto/label namespace and their own fresh
        /// (cref:BinderContext.FunctionContainsUserGotoOrLabel), computed
        /// separately by `LambdaBinder.EnterNestedFrame` when THEIR body is
        /// bound, matching ADR-0070's "label namespace is local to the enclosing
        /// function" rule.
        ///
        /// Likewise does not descend into a (cref:FunctionDeclarationSyntax)
        /// or (cref:EventDeclarationSyntax) (ADR-0146 "rich" anonymous
        /// object literal method/event members, still present as raw syntax
        /// inline in the enclosing expression even though
        /// `Binder.IsRichAnonymousObject` binds them via a synthesized
        /// struct declaration): those members are bound as their own,
        /// independent functions through the ordinary struct-method bind path
        /// (one of the `Binder.cs` call sites that already computes its own
        /// (cref:BinderContext.FunctionContainsUserGotoOrLabel)), so a
        /// `goto`/label inside one must not mark the syntactically
        /// enclosing OUTER function as goto-bearing too — that would
        /// incorrectly over-suppress the outer function's own, otherwise-valid
        /// narrowing lifts.
        ///
        /// Used to populate (cref:BinderContext.FunctionContainsUserGotoOrLabel)
        /// once per function-equivalent binding session for pattern-variable scope
        /// leaks ((cref:ApplyEarlyExitPatternVariables)), backward-jump span lookup
        /// ((cref:EnterBackwardJumpSpanIfFirstStatement)), and loop-exit facts
        /// ((cref:RecordLoopExitFacts)).
        internal func ContainsUserGotoOrLabel(node SyntaxNode?, activeCode ConditionalCompilationMap? = nil) bool {
            if node != nil && activeCode?.IsActive(node) == false {
                return false
            }
            switch node {
                case nil {
                    return false
                }
                case GotoStatementSyntax {
                    return true
                }
                case labeled is LabeledStatementSyntax when !IsLabelableLoop(labeled.Statement) {
                    return true
                }
                case FunctionLiteralExpressionSyntax,
                LambdaExpressionSyntax,
                FunctionDeclarationSyntax,
                EventDeclarationSyntax {
                    return false
                }
            }
            for child in node!!.GetChildren() {
                if ContainsUserGotoOrLabel(child, activeCode) {
                    return true
                }
            }
            return false
        }

        private func ContainsUserLabel(node SyntaxNode?, activeCode ConditionalCompilationMap? = nil) bool {
            if node != nil && activeCode?.IsActive(node) == false {
                return false
            }
            switch node {
                case nil {
                    return false
                }
                case labeled is LabeledStatementSyntax when !IsLabelableLoop(labeled.Statement) {
                    return true
                }
                case FunctionLiteralExpressionSyntax,
                LambdaExpressionSyntax,
                FunctionDeclarationSyntax,
                EventDeclarationSyntax {
                    return false
                }
            }
            return node!!.GetChildren().Any((child SyntaxNode) -> ContainsUserLabel(child, activeCode))
        }

        internal func IsHandlerRegionPrefix(
            targetRegions ImmutableArray[SyntaxNode],
            sourceRegions ImmutableArray[SyntaxNode]
        ) bool {
            if targetRegions.Length > sourceRegions.Length {
                return false
            }
            for var i = 0; i < targetRegions.Length; i++ {
                if !object.ReferenceEquals(targetRegions[i], sourceRegions[i]) {
                    return false
                }
            }
            return true
        }

        // Issue #5588: records enclosing value-producing block expressions (`BlockExpressionSyntax`)
        // within the current function/lambda frame. Ordinary statement blocks (`BlockStatementSyntax`)
        // are lowered to method-level jump targets by `Lowerer` and are explicitly permitted by
        // ADR-0213 §6/§10 (rules J6 and J7, probes q6, q11, m05, m07–m10, m15–m16).
        private func GetEnclosingBlockExpressions(node SyntaxNode?) ImmutableArray[SyntaxNode] {
            if node == nil {
                return ImmutableArray[SyntaxNode].Empty
            }
            var builder ImmutableArray[SyntaxNode].Builder? = nil
            var current = node.Parent
            var stop = false
            while current != nil && !stop {
                switch current {
                    case FunctionLiteralExpressionSyntax,
                    LambdaExpressionSyntax,
                    FunctionDeclarationSyntax,
                    EventDeclarationSyntax {
                        stop = true
                    }
                    case BlockExpressionSyntax {
                        if current.Parent is not LambdaExpressionSyntax {
                            builder ??= ImmutableArray.CreateBuilder[SyntaxNode]()
                            builder.Add(current)
                        }
                    }
                }
                current = current.Parent
            }
            if builder == nil {
                return ImmutableArray[SyntaxNode].Empty
            }
            builder.Reverse()
            return builder.ToImmutable()
        }

        /// Issue #490: returns true when [`expr`](paramref) denotes a stable lvalue whose
        /// address can be safely taken for a `return ref`.
        private func IsLvalueForRefReturn(expr BoundExpression) bool {
            switch expr {
                case BoundVariableExpression {
                    return true
                }
                case BoundFieldAccessExpression {
                    return ExpressionBinder.IsLvalue(expr)
                }
                case BoundTupleElementAccessExpression {
                    return ExpressionBinder.IsLvalue(expr)
                }
                case boundClrPropertyAccessExpression is BoundClrPropertyAccessExpression when boundClrPropertyAccessExpression.Member is FieldInfo {
                    return ExpressionBinder.IsLvalue(expr)
                }
                case BoundIndexExpression {
                    return ExpressionBinder.IsLvalue(expr)
                }
                case BoundDereferenceExpression {
                    return true
                }
                case block is BoundBlockExpression {
                    return IsLvalueForRefReturn(block.Expression)
                }
                case BoundCallExpression,
                BoundUserInstanceCallExpression,
                BoundPropertyAccessExpression,
                BoundConstrainedStaticCallExpression {
                    return ExpressionBinder.IsLvalue(expr)
                }
                default {
                    return false
                }
            }
        }

        /// ADR-0184: returns true when [`expr`](paramref) ultimately reads the
        /// enclosing member's own receiver — `this.<field>`, a nested
        /// `this.a.b` chain, or the bare-name spelling that lowers to one — as
        /// opposed to a local, a parameter, or heap storage. Distinguishes the
        /// `@UnscopedRef`-shaped rejection (GS0589) from the generic
        /// escaping-local rejection (GS0254); the walk mirrors
        /// (cref:HasFunctionLocalRefScope)'s own value-type receiver
        /// recursion, so the two agree on which root a reference came from.
        /// @param expr The bound `return ref` operand.
        /// @returns `true` when the reference is rooted at the receiver.
        private func IsRootedAtReceiver(expr BoundExpression) bool -> IsRootedAtReceiverWhere(
            expr,
            capturedOnly: false,
            ownReceiver: nil
        )

        /// Issue #4580: true when [`expr`](paramref) is rooted (per
        /// (cref:IsRootedAtReceiver)'s walk) at a VALUE-TYPE receiver that
        /// is not [`function`](paramref)'s own — i.e. a function literal's
        /// reference into the enclosing struct member's `this`, which the
        /// closure holds as a by-value copy. Such a reference can never alias the
        /// caller's storage, whatever the enclosing member's `@UnscopedRef`
        /// opt-out says about its own receiver.
        /// @param expr The bound `return ref` operand.
        /// @param function The function whose `return ref` is being bound.
        /// @returns `true` when the reference is rooted at a captured receiver.
        private func IsRootedAtCapturedReceiver(
            expr BoundExpression,
            function FunctionSymbol?
        ) bool -> IsRootedAtReceiverWhere(expr, capturedOnly: true, ownReceiver: function?.ThisParameter)

        private func IsRootedAtReceiverWhere(
            expr BoundExpression,
            capturedOnly bool,
            ownReceiver ParameterSymbol?
        ) bool -> switch expr {
            case BoundVariableExpression{
                Variable: ParameterSymbol{IsReceiverParameter: true} receiver
            }: !capturedOnly ||
                !object.ReferenceEquals(receiver, ownReceiver)
            case BoundFieldAccessExpression{Receiver: {} fieldReceiver}: !Binder.IsReferenceTypeForConstraint(
                fieldReceiver.Type
            ) &&
                IsRootedAtReceiverWhere(fieldReceiver, capturedOnly, ownReceiver)
            case BoundClrPropertyAccessExpression{
                Member: FieldInfo,
                Receiver: {} clrReceiver
            }: !Binder.IsReferenceTypeForConstraint(clrReceiver.Type) &&
                IsRootedAtReceiverWhere(clrReceiver, capturedOnly, ownReceiver)
            case tuple is BoundTupleElementAccessExpression: IsRootedAtReceiverWhere(
                tuple.Receiver,
                capturedOnly,
                ownReceiver
            )
            case block is BoundBlockExpression: IsRootedAtReceiverWhere(block.Expression, capturedOnly, ownReceiver)
            case conditional is BoundConditionalAddressExpression: IsRootedAtReceiverWhere(
                conditional.WhenTrueOperand,
                capturedOnly,
                ownReceiver
            ) ||
                IsRootedAtReceiverWhere(conditional.WhenFalseOperand, capturedOnly, ownReceiver)
            default: false
        }

        /// ADR-0184 amendment (caller side): true when [`expr`](paramref)
        /// forwards a reference out of a ref-returning member whose VALUE-TYPE
        /// receiver the emitter replaces with a defensive COPY in a function-local
        /// temp — see (cref:RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy),
        /// the single rule this and the three emitter copy sites now share. The
        /// member's own `return ref` was validated against ITS receiver, which
        /// the caller then substitutes; any reference into the receiver's own
        /// storage therefore points at a temp that dies at function exit. Real csc
        /// rejects the C# analogue (CS8156).
        ///
        /// Deliberately EXCLUDES the Span-shaped CLR indexer branch: that result
        /// points into the ENCAPSULATED BUFFER the receiver merely wraps, not into
        /// the receiver's own storage, so copying the receiver (its pointer and
        /// length) does not disturb the referent at all — issue #4265's premise,
        /// still correct. The exclusion lapses exactly when the CLR author marked
        /// the indexer `[UnscopedRef]`, which declares the opposite.
        ///
        /// The `BoundDereferenceExpression` arm is load bearing for DIAGNOSTIC
        /// SELECTION only, never for soundness: `ConversionClassifier.AutoDereferenceRefReturn`
        /// wraps every imported/CLR ref-returning member read in one, so without it
        /// the CLR-indexer case below is still correctly REJECTED (hook A sees the
        /// unwrapped node through (cref:HasFunctionLocalRefScope)'s own
        /// dereference recursion) but is reported as the generic GS0254 instead of
        /// GS0591. Adding it cannot over-reject: this predicate is consulted only
        /// after (cref:HasFunctionLocalRefScope) has already said no.
        /// @param expr The bound `return ref` operand.
        /// @returns `true` when the forward crosses a defensively copied receiver.
        private func IsDefensivelyCopiedReceiverForwarding(expr BoundExpression) bool {
            switch expr {
                case block is BoundBlockExpression {
                    return IsDefensivelyCopiedReceiverForwarding(block.Expression)
                }
                case dereference is BoundDereferenceExpression {
                    return IsDefensivelyCopiedReceiverForwarding(dereference.Operand)
                }
                case conditional is BoundConditionalAddressExpression {
                    return IsDefensivelyCopiedReceiverForwarding(conditional.WhenTrueOperand) ||
                        IsDefensivelyCopiedReceiverForwarding(conditional.WhenFalseOperand)
                }
                default {
                    // ADR-0187: a copy matters only when the member may return a
                    // reference into its receiver at all (@UnscopedRef, or a
                    // receiver shape that cannot prove it does not).
                    return RefCapabilities.TryGetRefReturnEscapeSources(
                        expr,
                        out var receiver,
                        out var isReadOnlyMember,
                        out _,
                        out _,
                        out _
                    ) &&
                        receiver != nil &&
                        !Binder.IsReferenceTypeForConstraint(receiver.Type) &&
                        RefCapabilities.ReceiverContributesRefScope(expr, receiver) &&
                        RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy(receiver, isReadOnlyMember)
                }
            }
        }

        /// Validates every `return ref` escape boundary over a complete bound body using
        /// whole-body referent-origin proof and CFG definite-initialization facts
        /// (ADR-0211 §6 / #5242). Runs after lowering so `DefiniteAssignmentAnalyzer`
        /// proves all-path initialization for both ordinary locals and ref-alias locals.
        internal func ValidateRefReturnEscapes(
            body BoundNode?,
            lowered BoundBlockStatement?,
            function FunctionSymbol?,
            diagnostics DiagnosticBag
        ) {
            let returnOnlyReceiverErrors = if function != nil && function.ReturnRefKind != RefKind.None {
                List[Diagnostic]()
            } else {
                default(List[Diagnostic]?)
            }
            ValidateByRefLikeEscapes(lowered, function, diagnostics, returnOnlyReceiverErrors)
            if body == nil || function == nil || function.ReturnRefKind == RefKind.None {
                return
            }
            let collector = RefReturnEscapeCollector()
            collector.Visit(body)
            if collector.RefReturns.Count == 0 {
                return
            }
            let definiteReads = DefiniteAssignmentAnalyzer.CollectDefinitelyAssignedReads(lowered, function)
            let callerSafeLocals = ComputeCallerSafeReferentLocals(collector, function, definiteReads)
            for entry in collector.RefReturns {
                let target = entry.Target
                if target.Type == TypeSymbol.Error ||
                    !IsLvalueForRefReturn(target) ||
                    (function.ReturnRefKind == RefKind.Ref && RefCapabilities.IsReadOnlyStorage(target)) {
                    continue
                }
                if HasFunctionLocalRefScope(
                    target,
                    function,
                    callerSafeLocals,
                    collector.PoisonedLocals,
                    definiteReads,
                    visited: nil
                ) {
                    if IsRootedAtCapturedReceiver(target, function) {
                        diagnostics.ReportRefReturnEscapesLocalScope(entry.Location)
                    } else if IsRootedAtReceiver(target) {
                        diagnostics.ReportUnscopedRefRequiredForInstanceState(entry.Location)
                    } else if IsDefensivelyCopiedReceiverForwarding(target) {
                        diagnostics.ReportRefReturnThroughDefensivelyCopiedReceiver(entry.Location)
                    } else {
                        diagnostics.ReportRefReturnEscapesLocalScope(entry.Location)
                        // The return error covers the implicit self-borrow of the same access chain.
                        if returnOnlyReceiverErrors != nil {
                            for receiverError in returnOnlyReceiverErrors {
                                let receiver = receiverError.Location
                                let result = entry.Location
                                if receiver.Text != nil &&
                                    object.ReferenceEquals(receiver.Text, result.Text) &&
                                    receiver.Span.Start == result.Span.Start &&
                                    receiver.Span.End <= result.Span.End {
                                    diagnostics.SuppressRecoveredDiagnostic(receiverError)
                                }
                            }
                        }
                    }
                }
            }
        }

        /// Computes the greatest fixed point of ordinary by-ref-like locals whose
        /// encapsulated referent is proven caller-safe on every initialization and write.
        private func ComputeCallerSafeReferentLocals(
            collector RefReturnEscapeCollector,
            function FunctionSymbol,
            definiteReads DefiniteAssignmentAnalyzer.ReadInitializationState
        ) HashSet[LocalVariableSymbol] {
            let callerSafe = HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
            for local in collector.EligibleLocals {
                if !collector.PoisonedLocals.Contains(local) &&
                    collector.LocalWrites.TryGetValue(local, out var writes) &&
                    writes.Count > 0 {
                    callerSafe.Add(local)
                }
            }
            if callerSafe.Count == 0 {
                return callerSafe
            }
            var changed = true
            while changed {
                changed = false
                for local in collector.EligibleLocals {
                    if !callerSafe.Contains(local) {
                        continue
                    }
                    let writes = collector.LocalWrites[local]
                    for write in writes {
                        if HasFunctionLocalReferentScope(
                            write,
                            function,
                            callerSafe,
                            collector.PoisonedLocals,
                            definiteReads,
                            visited: nil
                        ) {
                            callerSafe.Remove(local)
                            changed = true
                            break
                        }
                    }
                }
            }
            return callerSafe
        }

        /// Issue #490: returns true when [`expr`](paramref)'s ref-safe-to-escape scope is
        /// function-local — i.e. the underlying storage dies at function exit and cannot be
        /// returned as a managed pointer.
        private func HasFunctionLocalRefScope(
            expr BoundExpression,
            function FunctionSymbol?,
            callerSafeLocals HashSet[LocalVariableSymbol]?,
            poisonedLocals HashSet[LocalVariableSymbol]?,
            definiteReads DefiniteAssignmentAnalyzer.ReadInitializationState?,
            visited HashSet[LocalVariableSymbol]?,
            widenUnverifiedOut bool = false
        ) bool {
            switch expr {
                case v is BoundVariableExpression {
                    if v.Variable is ParameterSymbol p {
                        return p.GetEffectiveRefScope() == ParameterRefScope.FunctionLocal ||
                            (
                                p.RefKind == RefKind.None &&
                                    !(p.IsUnscopedRefReceiver && object.ReferenceEquals(p, function?.ThisParameter))
                            )
                    }
                    if v.Variable is GlobalVariableSymbol {
                        return false
                    }
                    if v.Variable is LocalVariableSymbol local {
                        if local.RefKind == RefKind.None {
                            return true
                        }
                        if IsExplicitlyScopedLocal(local) {
                            return true
                        }
                        if definiteReads != nil && !definiteReads.IsDefinitelyAssigned(v) {
                            return true
                        }
                        if local.ManagedReferenceOrigin is {} origin {
                            let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                            if !seen.Add(local) {
                                return true
                            }
                            try {
                                return HasFunctionLocalRefScope(
                                    origin,
                                    function,
                                    callerSafeLocals,
                                    poisonedLocals,
                                    definiteReads,
                                    seen,
                                    widenUnverifiedOut
                                )
                            } finally {
                                seen.Remove(local)
                            }
                        }
                        return local.IsScoped
                    }
                    return false
                }
                case tuple is BoundTupleElementAccessExpression {
                    return HasFunctionLocalRefScope(
                        tuple.Receiver,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited,
                        widenUnverifiedOut
                    )
                }
                case fa is BoundFieldAccessExpression {
                    if fa.Receiver is {Type: StructSymbol s} && s.IsClass {
                        return false
                    }
                    if fa.Receiver == nil {
                        return false
                    }
                    return HasFunctionLocalRefScope(
                        fa.Receiver,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited,
                        widenUnverifiedOut
                    )
                }
                case idx is BoundIndexExpression {
                    return false
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo, Type: ByRefTypeSymbol, Receiver: {} receiver} {
                    // The field contains a reference; it is not the receiver's own storage.
                    return HasFunctionLocalReferentScope(
                        receiver,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited
                    )
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo} field {
                    return field.Receiver != nil &&
                        !Binder.IsReferenceTypeForConstraint(field.Receiver.Type) &&
                        HasFunctionLocalRefScope(
                            field.Receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut
                        )
                }
                case clrIndex is BoundClrIndexExpression when NativeSliceTypes.TryGetElement(
                    clrIndex.Target.Type,
                    out _,
                    out _
                ) {
                    return false
                }
                case call is BoundImportedInstanceCallExpression when ManagedReferenceOrigins.IsHandleBorrow(call) {
                    return ManagedReferenceOrigins.IsScopedHandle(call.Receiver)
                }
                case deref is BoundDereferenceExpression {
                    return if deref.Operand is BoundVariableExpression{Variable: ParameterSymbol pointerParameter} {
                        pointerParameter.IsScoped
                    } else {
                        HasFunctionLocalRefScope(
                            deref.Operand,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut
                        )
                    }
                }
                case block is BoundBlockExpression {
                    return HasFunctionLocalRefScope(
                        block.Expression,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited,
                        widenUnverifiedOut
                    )
                }
                case condAddr is BoundConditionalAddressExpression {
                    return HasFunctionLocalRefScope(
                        condAddr.WhenTrueOperand,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited,
                        widenUnverifiedOut
                    ) ||
                        HasFunctionLocalRefScope(
                            condAddr.WhenFalseOperand,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut
                        )
                }
                case conditional is BoundConditionalExpression {
                    return HasFunctionLocalRefScope(
                        conditional.WhenTrue,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited,
                        widenUnverifiedOut
                    ) ||
                        HasFunctionLocalRefScope(
                            conditional.WhenFalse,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut
                        )
                }
                default {
                    if RefCapabilities.TryGetRefReturnEscapeSources(
                        expr,
                        out var callReceiver,
                        out _,
                        out var byRefArguments,
                        out var byValueByRefLikeArguments,
                        out var hasUnsafePointerArgument,
                        widenUnverifiedOut
                    ) {
                        if hasUnsafePointerArgument || IsDefensivelyCopiedReceiverForwarding(expr) {
                            return true
                        }
                        if callReceiver != nil && !Binder.IsReferenceTypeForConstraint(callReceiver.Type) {
                            let receiverContributesRefScope = RefCapabilities.ReceiverContributesRefScope(
                                expr,
                                callReceiver
                            )
                            if receiverContributesRefScope &&
                                HasFunctionLocalRefScope(
                                    callReceiver,
                                    function,
                                    callerSafeLocals,
                                    poisonedLocals,
                                    definiteReads,
                                    visited,
                                    widenUnverifiedOut
                                ) {
                                return true
                            }
                            if TypeSymbol.IsByRefLike(callReceiver.Type) &&
                                (
                                    !receiverContributesRefScope ||
                                        RefCapabilities.CanHoldRetargetableReferent(callReceiver.Type)
                                ) &&
                                !RefCapabilities.IsDescriptorForwardingRefReturn(
                                    requireRefReturn: true,
                                    expr.Type,
                                    callReceiver.Type
                                ) &&
                                HasFunctionLocalReferentScope(
                                    callReceiver,
                                    function,
                                    callerSafeLocals,
                                    poisonedLocals,
                                    definiteReads,
                                    visited
                                ) {
                                return true
                            }
                        }
                        for argument in byRefArguments {
                            if HasFunctionLocalRefScope(
                                argument,
                                function,
                                callerSafeLocals,
                                poisonedLocals,
                                definiteReads,
                                visited,
                                widenUnverifiedOut
                            ) {
                                return true
                            }
                        }
                        for argument in byValueByRefLikeArguments {
                            if HasFunctionLocalReferentScope(
                                argument,
                                function,
                                callerSafeLocals,
                                poisonedLocals,
                                definiteReads,
                                visited
                            ) {
                                return true
                            }
                        }
                        return false
                    }
                    return true
                }
            }
        }

        /// Canonical proof for the encapsulated referent scope of a by-value byref-like
        /// expression (ADR-0211 §6 / #4265 / #5242). Fails closed (`true`) unless every
        /// contributing origin is proven caller-safe (static RVA literal, unmutated
        /// caller-scoped parameter, definitely-initialized proven local alias, or derived
        /// call/conversion/member/join over proven inputs).
        private func HasFunctionLocalReferentScope(
            expr BoundExpression,
            function FunctionSymbol?,
            callerSafeLocals HashSet[LocalVariableSymbol]?,
            poisonedLocals HashSet[LocalVariableSymbol]?,
            definiteReads DefiniteAssignmentAnalyzer.ReadInitializationState?,
            visited HashSet[LocalVariableSymbol]?
        ) bool {
            switch expr {
                case BoundUtf8StringExpression {
                    return false
                }
                case v is BoundVariableExpression {
                    if v.Variable is ParameterSymbol p {
                        return p.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal ||
                            (poisonedLocals != nil && poisonedLocals.Contains(p))
                    }
                    if v.Variable is GlobalVariableSymbol {
                        return false
                    }
                    if v.Variable is LocalVariableSymbol local {
                        if definiteReads != nil && !definiteReads.IsDefinitelyAssigned(v) {
                            return true
                        }
                        if local.RefKind != RefKind.None {
                            if IsExplicitlyScopedLocal(local) {
                                return true
                            }
                            if local.ManagedReferenceOrigin is {} origin {
                                let seen = visited ?? HashSet[LocalVariableSymbol](ReferenceEqualityComparer.Instance)
                                if !seen.Add(local) {
                                    return true
                                }
                                try {
                                    return HasFunctionLocalReferentScope(
                                        origin,
                                        function,
                                        callerSafeLocals,
                                        poisonedLocals,
                                        definiteReads,
                                        seen
                                    )
                                } finally {
                                    seen.Remove(local)
                                }
                            }
                            return true
                        }
                        return callerSafeLocals == nil || !callerSafeLocals.Contains(local)
                    }
                    return true
                }
                case conv is BoundConversionExpression {
                    return !TypeSymbol.IsByRefLike(conv.Expression.Type) ||
                        HasFunctionLocalReferentScope(
                            conv.Expression,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                }
                case block is BoundBlockExpression {
                    return HasFunctionLocalReferentScope(
                        block.Expression,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited
                    )
                }
                case condAddr is BoundConditionalAddressExpression {
                    return HasFunctionLocalReferentScope(
                        condAddr.WhenTrueOperand,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited
                    ) ||
                        HasFunctionLocalReferentScope(
                            condAddr.WhenFalseOperand,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                }
                case conditional is BoundConditionalExpression {
                    return HasFunctionLocalReferentScope(
                        conditional.WhenTrue,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited
                    ) ||
                        HasFunctionLocalReferentScope(
                            conditional.WhenFalse,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                }
                case selection is BoundSwitchExpression {
                    if selection.Arms.IsDefaultOrEmpty {
                        return true
                    }
                    for arm in selection.Arms {
                        if HasFunctionLocalReferentScope(
                            arm.Result,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        ) {
                            return true
                        }
                    }
                    return false
                }
                case fa is BoundFieldAccessExpression {
                    if fa.Receiver is not{} receiver || Binder.IsReferenceTypeForConstraint(receiver.Type) {
                        return false
                    }
                    return if TypeSymbol.IsByRefLike(receiver.Type) {
                        HasFunctionLocalReferentScope(
                            receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                    } else {
                        HasFunctionLocalRefScope(
                            receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut: true
                        )
                    }
                }
                case prop is BoundPropertyAccessExpression when RefCapabilities.IsVerifiedNativeAutoPropertyAccess(
                    prop
                ) {
                    if prop.Receiver is {} receiver && TypeSymbol.IsByRefLike(receiver.Type) {
                        return HasFunctionLocalReferentScope(
                            receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                    }
                    return true
                }
                case BoundClrPropertyAccessExpression{Member: FieldInfo} field {
                    if field.Receiver is not{} receiver || Binder.IsReferenceTypeForConstraint(receiver.Type) {
                        return false
                    }
                    return if TypeSymbol.IsByRefLike(receiver.Type) {
                        HasFunctionLocalReferentScope(
                            receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                    } else {
                        HasFunctionLocalRefScope(
                            receiver,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited,
                            widenUnverifiedOut: true
                        )
                    }
                }
                case deref is BoundDereferenceExpression {
                    return if deref.Operand is BoundVariableExpression{Variable: ParameterSymbol pointerParameter} {
                        pointerParameter.IsScoped ||
                            pointerParameter.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal ||
                            pointerParameter.Type is PointerTypeSymbol ||
                            (pointerParameter.Type is ByRefTypeSymbol && !pointerParameter.HasUnscopedRef) ||
                            (poisonedLocals != nil && poisonedLocals.Contains(pointerParameter))
                    } else {
                        HasFunctionLocalReferentScope(
                            deref.Operand,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        )
                    }
                }
                case lit is BoundStructLiteralExpression when TypeSymbol.IsByRefLike(lit.Type) {
                    return HasFunctionLocalStructLiteralReferentScope(
                        lit,
                        function,
                        callerSafeLocals,
                        poisonedLocals,
                        definiteReads,
                        visited
                    )
                }
                default {
                    if RefCapabilities.TryGetByRefLikeValueEscapeSources(
                        expr,
                        out var callReceiver,
                        out var isReadOnlyMember,
                        out var byRefArguments,
                        out var byValueByRefLikeArguments,
                        out var hasUnsafePointerArgument
                    ) {
                        if hasUnsafePointerArgument {
                            return true
                        }
                        var hasProvenSource = false
                        if callReceiver != nil && !Binder.IsReferenceTypeForConstraint(callReceiver.Type) {
                            if RefCapabilities.ReceiverContributesRefScope(expr, callReceiver) {
                                if RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy(
                                    callReceiver,
                                    isReadOnlyMember
                                ) ||
                                    HasFunctionLocalRefScope(
                                        callReceiver,
                                        function,
                                        callerSafeLocals,
                                        poisonedLocals,
                                        definiteReads,
                                        visited,
                                        widenUnverifiedOut: true
                                    ) {
                                    return true
                                }
                                hasProvenSource = true
                            }
                            if TypeSymbol.IsByRefLike(callReceiver.Type) {
                                if HasFunctionLocalReferentScope(
                                    callReceiver,
                                    function,
                                    callerSafeLocals,
                                    poisonedLocals,
                                    definiteReads,
                                    visited
                                ) {
                                    return true
                                }
                                hasProvenSource = true
                            }
                        }
                        for argument in byRefArguments {
                            if HasFunctionLocalRefScope(
                                argument,
                                function,
                                callerSafeLocals,
                                poisonedLocals,
                                definiteReads,
                                visited,
                                widenUnverifiedOut: true
                            ) {
                                return true
                            }
                            hasProvenSource = true
                        }
                        for argument in byValueByRefLikeArguments {
                            if HasFunctionLocalReferentScope(
                                argument,
                                function,
                                callerSafeLocals,
                                poisonedLocals,
                                definiteReads,
                                visited
                            ) {
                                return true
                            }
                            hasProvenSource = true
                        }
                        return !hasProvenSource
                    }
                    return true
                }
            }
        }

        private func IsExplicitlyScopedLocal(local LocalVariableSymbol) bool ->
        local.DeclaringSyntax is VariableDeclarationSyntax{ScopedModifier: not nil} ||
            (
                local.DeclaringSyntax is {} decl &&
                    decl.SyntaxTree.MayContainScopedDeclarations &&
                    decl.Parent is VariableDeclarationSyntax{ScopedModifier: not nil}
            )

        private func HasFunctionLocalStructLiteralReferentScope(
            lit BoundStructLiteralExpression,
            function FunctionSymbol?,
            callerSafeLocals HashSet[LocalVariableSymbol]?,
            poisonedLocals HashSet[LocalVariableSymbol]?,
            definiteReads DefiniteAssignmentAnalyzer.ReadInitializationState?,
            visited HashSet[LocalVariableSymbol]?
        ) bool {
            // Imported struct literals can hide private fields or call unverified
            // constructors or setters. Verify native construction and non-`@UnscopedRef`
            // setters (#5242, #6393).
            if lit.CopySource == nil {
                if !RefCapabilities.HasVerifiedNativeStructLiteralConstruction(lit) {
                    return true
                }
            } else if MetadataTypeSymbolQueries.IsImportedAggregate(lit.StructType) ||
                MetadataTypeSymbolQueries.IsImportedAggregate(lit.StructType.Definition ?? lit.StructType) {
                return true
            }
            var hasProvenSource = false
            if lit.CopySource is {} copySource {
                if HasFunctionLocalReferentScope(
                    copySource,
                    function,
                    callerSafeLocals,
                    poisonedLocals,
                    definiteReads,
                    visited
                ) {
                    return true
                }
                hasProvenSource = true
            }
            let primaryParams = if lit.CallsPrimaryConstructor {
                lit.StructType.PrimaryConstructorParameters
            } else {
                ImmutableArray[ParameterSymbol].Empty
            }
            let initializedMembers = HashSet[string](StringComparer.Ordinal)
            for init in lit.Initializers {
                if init.Value.Type is PointerTypeSymbol {
                    return true
                }
                var setterValueParam ParameterSymbol? = nil
                if init.Property is {} prop {
                    if !RefCapabilities.IsVerifiedNativeStructLiteralPropertyWrite(
                        prop,
                        lit.StructType,
                        out setterValueParam
                    ) {
                        return true
                    }
                } else if init.Field == nil {
                    return true
                }
                var canEscapeValue = setterValueParam == nil || setterValueParam.CanEscapeIncomingValueToCaller()
                if canEscapeValue && !primaryParams.IsDefaultOrEmpty {
                    for p in primaryParams {
                        if p.Name == init.MemberName {
                            canEscapeValue = p.CanEscapeIncomingValueToCaller()
                            break
                        }
                    }
                }
                if TypeSymbol.IsByRefLike(init.MemberType) || TypeSymbol.IsByRefLike(init.Value.Type) {
                    if canEscapeValue {
                        if HasFunctionLocalReferentScope(
                            init.Value,
                            function,
                            callerSafeLocals,
                            poisonedLocals,
                            definiteReads,
                            visited
                        ) {
                            return true
                        }
                        hasProvenSource = true
                        initializedMembers.Add(init.MemberName)
                        if init.Property?.BackingField is {} backingField {
                            initializedMembers.Add(backingField.Name)
                        }
                    }
                }
            }
            if lit.CopySource == nil {
                for field in lit.StructType.Fields {
                    if !field.IsStatic &&
                        TypeSymbol.IsByRefLike(field.Type) &&
                        !initializedMembers.Contains(field.Name) {
                        return true
                    }
                }
                for propSym in lit.StructType.Properties {
                    if !propSym.IsStatic &&
                        propSym.IsAutoProperty &&
                        TypeSymbol.IsByRefLike(propSym.Type) &&
                        !initializedMembers.Contains(propSym.Name) {
                        return true
                    }
                }
            }
            return !hasProvenSource
        }

        /// Returns whether a body or signature can produce or store a by-ref-like value.
        internal func MayNeedByRefLikeEscapeAnalysis(
            body BoundNode?,
            function FunctionSymbol?,
            includeManagedPointers bool = false
        ) bool {
            if body == nil {
                return false
            }
            if function != nil {
                if TypeSymbol.IsByRefLike(function.Type) || TypeSymbol.IsByRefLike(function.ReceiverType) {
                    return true
                }
                if !function.Parameters.IsDefaultOrEmpty {
                    for p in function.Parameters {
                        if TypeSymbol.IsByRefLike(p.Type) {
                            return true
                        }
                    }
                }
            }
            let scanner = ByRefLikePresenceScanner(includeManagedPointers)
            scanner.Visit(body)
            return scanner.Found
        }

        /// Validates synthesized primary-constructor parameter stores and declared
        /// field initializers for by-value ref struct escapes (#6393).
        internal func ValidateByRefLikeStructInitialization(
            structSym StructSymbol,
            diagnostics ImmutableArray[Diagnostic].Builder
        ) {
            let bag = DiagnosticBag()
            if TypeSymbol.IsByRefLike(structSym) && !structSym.PrimaryConstructorParameters.IsDefaultOrEmpty {
                for param in structSym.PrimaryConstructorParameters {
                    if TypeSymbol.IsByRefLike(param.Type) &&
                        param.GetEffectiveValueScope() == ParameterValueScope.FunctionLocal {
                        let location = param.DeclaringSyntax?.Location ??
                            structSym.Declaration?.Identifier.Location ??
                            default(TextLocation)
                        bag.ReportByRefLikeEscape(
                            location,
                            param.Type,
                            "be assigned to a target with wider safe-to-escape scope (value has function-local safe-to-escape scope)"
                        )
                    }
                }
            }
            if !structSym.InstanceFieldInitializers.IsEmpty {
                let analyzer = ByRefLikeEscapeAnalyzer(function: nil, bag)
                for (field, initializer) in BoundProgramOrder.FieldInitializers(structSym.InstanceFieldInitializers) {
                    analyzer.ValidateFieldInitializer(field, initializer)
                }
            }
            if !structSym.StaticFieldInitializers.IsEmpty {
                let analyzer = ByRefLikeEscapeAnalyzer(function: nil, bag)
                for (field, initializer) in BoundProgramOrder.FieldInitializers(structSym.StaticFieldInitializers) {
                    analyzer.ValidateFieldInitializer(field, initializer)
                }
            }
            diagnostics.AddRange(bag.ToImmutableArray())
        }

        /// Validates every by-value ref struct return, field/parameter store, and
        /// call-site receiver/ref/out mutation over a complete lowered callable body
        /// (ADR-0058 / #6393).
        internal func ValidateByRefLikeEscapes(
            lowered BoundBlockStatement?,
            function FunctionSymbol?,
            diagnostics DiagnosticBag,
            returnOnlyReceiverErrors List[Diagnostic]? = nil
        ) {
            if lowered == nil {
                return
            }
            let reportedStores = HashSet[TextLocation]()
            if MayNeedByRefLikeEscapeAnalysis(lowered, function) {
                ByRefLikeEscapeAnalyzer(function, diagnostics, reportedStores: reportedStores).Analyze(lowered)
            }
            let scanner = ByRefLikePresenceScanner(includeManagedPointers: true)
            scanner.Visit(lowered)
            if scanner.Found {
                ByRefLikeEscapeAnalyzer(
                    function,
                    diagnostics,
                    trackLexicalSlots: true,
                    reportedStores: reportedStores
                ).Analyze(lowered)
                // A source body must keep the same return-only promise that callers read from metadata.
                if reportedStores.Count == 0 &&
                    function != nil &&
                    function.Parameters.Any((p ParameterSymbol) -> IsReturnOnlyBorrowParameter(p)) &&
                    (
                        function.Parameters.Any(p -> p.RefKind == RefKind.Ref && TypeSymbol.IsByRefLike(p.Type)) ||
                            TypeSymbol.IsByRefLike(function.ReceiverType)
                    ) {
                    ByRefLikeEscapeAnalyzer(
                        function,
                        diagnostics,
                        trackLexicalSlots: true,
                        reportedStores: reportedStores,
                        trackReturnOnly: true,
                        returnOnlyReceiverErrors: returnOnlyReceiverErrors
                    ).Analyze(lowered)
                }
            }
        }

        private func HasLocalOrSpilledReceiverStorageScope(
            receiver BoundExpression,
            bareReceiverType TypeSymbol,
            function FunctionSymbol?,
            isReadOnlyMember bool = false,
            visited HashSet[LocalVariableSymbol]? = nil
        ) bool {
            if Binder.IsReferenceTypeForConstraint(receiver.Type) {
                return false
            }
            if HasFunctionLocalRefScope(receiver, function, nil, nil, nil, visited, widenUnverifiedOut: true) ||
                RefCapabilities.RequiresReadOnlyReceiverDefensiveCopy(
                    receiver,
                    isReadOnlyMember && bareReceiverType is not TypeParameterSymbol
                ) {
                return true
            }
            if !RefCapabilities.IsDirectlyAddressableForImplicitIn(receiver) {
                let unboxedInPlace = (
                    bareReceiverType is StructSymbol{IsClass: false} ||
                        StatementBinderHandleQueries.IsImportedOrBuiltInValueType(bareReceiverType)
                ) &&
                    receiver is BoundVariableExpression{NarrowedType: not nil} bve &&
                    Binder.IsReferenceTypeForConstraint(bve.Variable.Type)
                if !unboxedInPlace {
                    return true
                }
            }
            return false
        }

        // ADR-0058 / issue #376 / #6393: determines whether a bound expression has
        // function-local safe-to-escape scope using the shared expression evaluator.
        private func HasFunctionLocalEscapeScope(expression BoundExpression) bool -> ByRefLikeEscapeAnalyzer(
            function: nil,
            diagnostics: nil,
            fallbackLocalIsScoped: true
        ).EvaluatePure(expression)
    }
}
