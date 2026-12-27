// <copyright file="StatementBinder.Narrowing.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System.Threading

internal partial class StatementBinder {
    private let externalCallableAliases HashSet[VariableSymbol] = HashSet[VariableSymbol]()
    private var hasEverHadExternalCallableAliases bool
    private let pendingStatementEffects Dictionary[
        BoundStatement,
        (Aliases HashSet[VariableSymbol], Summary AssignedRootsCollector)
    ] = Dictionary[BoundStatement, (Aliases HashSet[VariableSymbol], Summary AssignedRootsCollector)](
        ReferenceEqualityComparer.Instance
    )
    // Alias-independent records survive consumption and compose enclosing statements without another subtree walk.
    private let composedStatementEffects Dictionary[BoundStatement, StatementEffects] = Dictionary[
        BoundStatement,
        StatementEffects
    ](ReferenceEqualityComparer.Instance)
    // Member-mutation facts are a pure function of a statement's syntax.
    private let memberMutationBySyntax Dictionary[SyntaxNode, bool] = Dictionary[SyntaxNode, bool]()
    // ADR-0208 R18: reused for each condition; read only before the branches are bound.
    private var conditionRemovedFacts Dictionary[AccessPath, TypeSymbol]?
    private var activeConditionRemovedFacts Dictionary[AccessPath, TypeSymbol]?
    private var lastConditionWhenTrueAliases HashSet[VariableSymbol]?
    private var lastConditionWhenFalseAliases HashSet[VariableSymbol]?
    // ADR-0208 R18 (#5534, #5654): the facts that the conditions and statements in the then-branch being bound
    // removed, so the sibling else-branch can be bound without them. `nil` outside such a branch.
    private var conditionKillJournal List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]?
    private let branchyArgumentEntries Dictionary[
        SyntaxNode,
        (
            EntryFrames[](Frame NarrowingFrame, Entries NarrowingFrameSnapshot),
            EntryAliases HashSet[VariableSymbol],
            ExitFrames[](Frame NarrowingFrame, Entries NarrowingFrameSnapshot),
            ExitAliases HashSet[VariableSymbol]
        )
    ] = Dictionary[
        SyntaxNode,
        (
            EntryFrames[](Frame NarrowingFrame, Entries NarrowingFrameSnapshot),
            EntryAliases HashSet[VariableSymbol],
            ExitFrames[](Frame NarrowingFrame, Entries NarrowingFrameSnapshot),
            ExitAliases HashSet[VariableSymbol]
        )
    ]()
    // ADR-0208 R18: the callable aliases at each operand of the condition being classified (cref:AliasesAtTests);
    // `nil` otherwise, and the current aliases apply.
    private var testAliasesAt Dictionary[BoundExpression, HashSet[VariableSymbol]]?
    private var syncExpressionCallableAliases((IReadOnlyCollection[VariableSymbol]) -> void)?

    internal func SetSyncExpressionCallableAliases(callback((IReadOnlyCollection[VariableSymbol]) -> void)?) {
        syncExpressionCallableAliases = callback
    }

    internal func SyncExpressionCallableAliasesNow() {
        if externalCallableAliases.Count > 0 {
            hasEverHadExternalCallableAliases = true
        }
        binderCtx.NarrowedVariables.SetExternalCallables(externalCallableAliases)
        syncExpressionCallableAliases?.Invoke(externalCallableAliases)
    }

    private let deferredArgumentSnapshots Dictionary[SyntaxNode, NarrowingBindSnapshot] = Dictionary[
        SyntaxNode,
        NarrowingBindSnapshot
    ]()
    private let initialArgumentBySyntax Dictionary[SyntaxNode, BoundExpression] = Dictionary[
        SyntaxNode,
        BoundExpression
    ]()
    private let syntaxByTrackedArgument Dictionary[BoundExpression, SyntaxNode] = Dictionary[
        BoundExpression,
        SyntaxNode
    ](ReferenceEqualityComparer.Instance)
    private let preConvertedEffectsBySyntax Dictionary[SyntaxNode, BoundExpression] = Dictionary[
        SyntaxNode,
        BoundExpression
    ]()
    private let verifyingArgumentSyntaxes HashSet[SyntaxNode] = HashSet[SyntaxNode](ReferenceEqualityComparer.Instance)
    private var pendingMultiAssignmentValueSyntax SyntaxNode?
    private var pendingMultiAssignmentValueSnapshot NarrowingBindSnapshot?
    private let expressionEntryAliases Dictionary[BoundExpression, IReadOnlyCollection[VariableSymbol]] = Dictionary[
        BoundExpression,
        IReadOnlyCollection[VariableSymbol]
    ](ReferenceEqualityComparer.Instance)
    private let appliedBinaryLefts HashSet[BoundBinaryExpression] = HashSet[BoundBinaryExpression](
        ReferenceEqualityComparer.Instance
    )
    private let appliedBinaryLeftsLog List[BoundBinaryExpression] = List[BoundBinaryExpression]()
    private let binaryRightEntryAliases Dictionary[
        BoundBinaryExpression,
        IReadOnlyCollection[VariableSymbol]
    ] = Dictionary[BoundBinaryExpression, IReadOnlyCollection[VariableSymbol]](ReferenceEqualityComparer.Instance)
    private let fullyAppliedSubExpressions HashSet[BoundExpression] = HashSet[BoundExpression](
        ReferenceEqualityComparer.Instance
    )
    private let fullyAppliedSubExpressionsLog List[BoundExpression] = List[BoundExpression]()
    private let fullyAppliedExitAliases Dictionary[BoundExpression, IReadOnlyCollection[VariableSymbol]] = Dictionary[
        BoundExpression,
        IReadOnlyCollection[VariableSymbol]
    ](ReferenceEqualityComparer.Instance)

    private func SnapshotAliasCollection(aliases IReadOnlyCollection[VariableSymbol]) IReadOnlyCollection[
        VariableSymbol
    ] -> if aliases.Count == 0 { Array.Empty[VariableSymbol]() } else { aliases.ToArray() }

    private func IsPureLeafExpression(expression BoundExpression) bool -> expression is BoundLiteralExpression ||
        expression is BoundVariableExpression ||
        expression is BoundDefaultExpression ||
        expression is BoundTypeOfExpression ||
        expression is BoundSizeOfExpression ||
        expression is BoundUtf8StringExpression ||
        expression is BoundFunctionPointerFromMethodExpression

    internal func RecordExpressionEntryAliases(expression BoundExpression?, entryAliases HashSet[VariableSymbol]?) {
        if expression == nil || entryAliases == nil {
            return
        }
        if entryAliases.Count > 0 {
            hasEverHadExternalCallableAliases = true
        } else if externalCallableAliases.Count == 0 &&
            (!hasEverHadExternalCallableAliases || IsPureLeafExpression(expression)) {
            return
        }
        expressionEntryAliases[expression] = SnapshotAliasCollection(entryAliases)
    }

    internal func RecordAppliedBinaryLeft(binary BoundBinaryExpression, rightEntryAliases HashSet[VariableSymbol]?) {
        if appliedBinaryLefts.Add(binary) {
            appliedBinaryLeftsLog.Add(binary)
            if rightEntryAliases != nil {
                binaryRightEntryAliases[binary] = SnapshotAliasCollection(rightEntryAliases)
            }
        }
    }

    internal data struct NarrowingBindSnapshot(
        Frames []?NarrowingFrameSnapshot?,
        Aliases []?VariableSymbol,
        JournalEntries []?(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol),
        AppliedBinaryLeftsCount int32 = 0,
        FullyAppliedCount int32 = 0,
        NonNullByRef []?VariableSymbol = nil
    ) { }

    internal func CaptureNarrowingBindSnapshot() NarrowingBindSnapshot {
        var frames []?NarrowingFrameSnapshot? = nil
        if HasAnyActiveNarrowings() {
            frames = [binderCtx.NarrowedVariables.Count]NarrowingFrameSnapshot?
            for var i = 0; i < binderCtx.NarrowedVariables.Count; i++ {
                let frame = binderCtx.NarrowedVariables[i]
                if frame.Count > 0 {
                    frames[i] = frame.SnapshotEntries()
                }
            }
        }
        let aliases = if externalCallableAliases.Count == 0 {
            default([]?VariableSymbol)
        } else {
            externalCallableAliases.ToArray()
        }
        let nonNullByRef = if binderCtx.NonNullByRefVariables.Count == 0 {
            default([]?VariableSymbol)
        } else {
            binderCtx.NonNullByRefVariables.ToArray()
        }
        let journalEntries = conditionKillJournal?.ToArray()
        return NarrowingBindSnapshot(
            frames,
            aliases,
            journalEntries,
            appliedBinaryLeftsLog.Count,
            fullyAppliedSubExpressionsLog.Count,
            nonNullByRef
        )
    }

    internal func RestoreNarrowingBindSnapshot(snapshot NarrowingBindSnapshot) {
        let count = binderCtx.NarrowedVariables.Count
        for var i = 0; i < count; i++ {
            let frame = binderCtx.NarrowedVariables[i]
            let savedFrame = if snapshot.Frames != nil && i < snapshot.Frames.Length {
                snapshot.Frames[i]
            } else {
                default(NarrowingFrameSnapshot?)
            }
            frame.RestoreTo(savedFrame)
        }
        externalCallableAliases.Clear()
        if snapshot.Aliases != nil {
            externalCallableAliases.UnionWith(snapshot.Aliases)
        }
        binderCtx.NonNullByRefVariables.Clear()
        if snapshot.NonNullByRef != nil {
            binderCtx.NonNullByRefVariables.UnionWith(snapshot.NonNullByRef)
        }
        SyncExpressionCallableAliasesNow()
        if conditionKillJournal is {} journal && snapshot.JournalEntries is {} entries {
            journal.Clear()
            for entry in entries {
                journal.Add(entry)
            }
        }
        while appliedBinaryLeftsLog.Count > snapshot.AppliedBinaryLeftsCount {
            let lastIdx = appliedBinaryLeftsLog.Count - 1
            let removed = appliedBinaryLeftsLog[lastIdx]
            appliedBinaryLeftsLog.RemoveAt(lastIdx)
            appliedBinaryLefts.Remove(removed)
            binaryRightEntryAliases.Remove(removed)
        }
        while fullyAppliedSubExpressionsLog.Count > snapshot.FullyAppliedCount {
            let lastIdx = fullyAppliedSubExpressionsLog.Count - 1
            let removed = fullyAppliedSubExpressionsLog[lastIdx]
            fullyAppliedSubExpressionsLog.RemoveAt(lastIdx)
            fullyAppliedSubExpressions.Remove(removed)
            fullyAppliedExitAliases.Remove(removed)
        }
    }

    internal func RecordDeferredArgumentSnapshot(syntax SyntaxNode) {
        if !HasAnyActiveNarrowings() &&
            externalCallableAliases.Count == 0 &&
            (deferredArgumentSnapshots.Count == 0 || !deferredArgumentSnapshots.ContainsKey(syntax)) {
            return
        }
        let snapshot = CaptureNarrowingBindSnapshot()
        var current SyntaxNode? = syntax
        while current != nil {
            deferredArgumentSnapshots[current] = snapshot
            if current is ParenthesizedExpressionSyntax paren {
                current = paren.Expression
            } else if current is CheckedExpressionSyntax checkedExpr {
                current = checkedExpr.Expression
            } else {
                break
            }
        }
    }

    internal func RecordConvertedArgument(original BoundExpression?, converted BoundExpression?) {
        if original == nil || converted == nil || object.ReferenceEquals(original, converted) {
            return
        }
        if syntaxByTrackedArgument.Count > 0 && syntaxByTrackedArgument.TryGetValue(original, out var originSyntax) {
            syntaxByTrackedArgument[converted] = originSyntax
        }
    }

    internal func RebindDeferredArgumentWithSnapshot(syntax SyntaxNode, bind() -> BoundExpression) BoundExpression {
        if (branchyArgumentEntries.Count > 0 && branchyArgumentEntries.ContainsKey(syntax)) ||
            deferredArgumentSnapshots.Count == 0 ||
            !deferredArgumentSnapshots.TryGetValue(syntax, out var atArgument) {
            let boundBranchy = bind()
            syntaxByTrackedArgument[boundBranchy] = syntax
            return boundBranchy
        }
        let afterArguments = CaptureNarrowingBindSnapshot()
        RestoreNarrowingBindSnapshot(atArgument)
        let bound = bind()
        syntaxByTrackedArgument[bound] = syntax
        ApplySubExpressionNarrowingEffectsCore(syntax, bound)
        let afterRebind = CaptureNarrowingBindSnapshot()
        RestoreNarrowingBindSnapshot(afterArguments)
        IntersectNarrowingWithSnapshot(afterRebind)
        return bound
    }

    internal func ApplyPendingMultiAssignmentValueSnapshot(syntax SyntaxNode) {
        if pendingMultiAssignmentValueSyntax != nil &&
            object.ReferenceEquals(syntax, pendingMultiAssignmentValueSyntax) &&
            pendingMultiAssignmentValueSnapshot is {} snapshot {
            pendingMultiAssignmentValueSyntax = nil
            pendingMultiAssignmentValueSnapshot = nil
            RestoreNarrowingBindSnapshot(snapshot)
        }
    }

    internal func JoinBranchNarrowingSnapshots(
        whenTrueType TypeSymbol?,
        afterWhenTrue NarrowingBindSnapshot,
        whenFalseType TypeSymbol?,
        afterWhenFalse NarrowingBindSnapshot
    ) {
        if whenTrueType == TypeSymbol.Never && whenFalseType != TypeSymbol.Never {
            RestoreNarrowingBindSnapshot(afterWhenFalse)
            return
        }
        if whenFalseType == TypeSymbol.Never && whenTrueType != TypeSymbol.Never {
            RestoreNarrowingBindSnapshot(afterWhenTrue)
            return
        }
        RestoreNarrowingBindSnapshot(afterWhenFalse)
        IntersectNarrowingWithSnapshot(afterWhenTrue)
    }

    internal func IntersectNarrowingWithSnapshot(other NarrowingBindSnapshot) {
        let count = binderCtx.NarrowedVariables.Count
        for var i = 0; i < count; i++ {
            let frame = binderCtx.NarrowedVariables[i]
            let otherFrame = if other.Frames != nil && i < other.Frames.Length {
                other.Frames[i]
            } else {
                default(NarrowingFrameSnapshot?)
            }
            frame.ForEachChangedKey(
                otherFrame,
                (
                    key AccessPath,
                    currentExists bool,
                    currentType TypeSymbol?,
                    otherExists bool,
                    otherType TypeSymbol?
                ) -> {
                    if currentExists &&
                        !IsNullableWidening(key, currentType!!) &&
                        (!otherExists || !object.Equals(currentType, otherType)) {
                        conditionKillJournal?.Add((frame, key, currentType!!))
                        frame.Remove(key)
                    } else if !currentExists && otherExists && IsNullableWidening(key, otherType!!) {
                        frame[key] = otherType!!
                    }
                }
            )
        }
        if externalCallableAliases.Count > 0 {
            if other.Aliases == nil {
                externalCallableAliases.Clear()
            } else {
                externalCallableAliases.IntersectWith(other.Aliases)
            }
            SyncExpressionCallableAliasesNow()
        }
        if binderCtx.NonNullByRefVariables.Count > 0 {
            if other.NonNullByRef == nil {
                binderCtx.NonNullByRefVariables.Clear()
            } else {
                binderCtx.NonNullByRefVariables.IntersectWith(other.NonNullByRef)
            }
        }
    }

    internal func IsolateExternalCallableAliases() HashSet[VariableSymbol] {
        let saved = HashSet[VariableSymbol](externalCallableAliases)
        externalCallableAliases.Clear()
        binderCtx.NarrowedVariables.SetExternalCallables(externalCallableAliases)
        return saved
    }

    internal func RestoreExternalCallableAliases(saved HashSet[VariableSymbol]) {
        externalCallableAliases.Clear()
        externalCallableAliases.UnionWith(saved)
        SyncExpressionCallableAliasesNow()
    }

    internal func SetExternalCallableAliasesFromExpression(aliases HashSet[VariableSymbol]) {
        if aliases.Count == 0 && externalCallableAliases.Count == 0 {
            return
        }
        externalCallableAliases.Clear()
        if aliases.Count > 0 {
            externalCallableAliases.UnionWith(aliases)
        }
        binderCtx.NarrowedVariables.SetExternalCallables(externalCallableAliases)
    }

    private func CaptureExternalCallableAliases() HashSet[VariableSymbol] -> HashSet[VariableSymbol](
        externalCallableAliases
    )

    internal func CaptureExternalCallableAliasesForExpression() HashSet[VariableSymbol] -> HashSet[VariableSymbol](
        externalCallableAliases
    )

    internal func EvolveCallableAliases(operand BoundExpression, before HashSet[VariableSymbol]) HashSet[
        VariableSymbol
    ] -> AliasesAfter(operand, before)

    internal func ApplyExpressionEffects(
        bound BoundExpression,
        state Dictionary[AccessPath, TypeSymbol],
        beforeAliases HashSet[VariableSymbol],
        alreadyProcessed HashSet[BoundExpression]?,
        exitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]]? = nil,
        commitProcessed bool = true
    ) HashSet[VariableSymbol] {
        if bound.Syntax is {} anchor {
            EnsureClosureAssignedNames(anchor)
        }
        let collector = NewCollector(nil, beforeAliases)
        collector.AlreadyProcessedExpressions = alreadyProcessed
        collector.ProcessedExpressionExitAliases = exitAliases
        collector.VisitExpression(bound)
        if commitProcessed && alreadyProcessed != nil {
            alreadyProcessed.UnionWith(collector.NewlyProcessedExpressions)
        }
        if state.Count > 0 {
            ClearAssignedRootsForConditionOperand(bound, state, collector)
        }
        let after = HashSet[VariableSymbol](collector.DefinitelyExternalFunctionValues)
        if collector.MayMutateAnyRootViaPointer {
            after.Clear()
        }
        RemoveCollectorFilterAffectedAliases(after, bound.Syntax, collector)
        return after
    }

    internal func RecordExpressionNarrowingKill(frame NarrowingFrame, path AccessPath, type TypeSymbol) {
        conditionKillJournal?.Add((frame, path, type))
        let removed = activeConditionRemovedFacts
        if removed != nil && !removed.ContainsKey(path) {
            removed[path] = type
        }
    }

    /// ADR-0208 R12 (#5171): creates an effect collector that decides storage sharing through
    /// (cref:MayShareStorage).
    private func NewCollector(
        assignmentPreservesNarrowing((BoundAssignmentExpression, TypeSymbol) -> bool)?,
        externalFunctionValues IEnumerable[VariableSymbol]? = nil,
        knownStatements Dictionary[BoundStatement, StatementEffects]? = nil
    ) AssignedRootsCollector -> AssignedRootsCollector(
        assignmentPreservesNarrowing,
        externalFunctionValues,
        (first VariableSymbol, second VariableSymbol) -> MayShareStorage(first, second),
        (variable VariableSymbol) -> NamesClosureAssignedStorage(variable),
        knownStatements,
        (call BoundExpression, root VariableSymbol?) -> CallMayWrite(call, root),
        binderCtx.References
    )

    /// ADR-0208 R12 (#5171): removes the callable aliases that [`collector`](paramref) assigns, and
    /// those that share storage with an assigned variable.
    private func RemoveAssignedAliases(aliases HashSet[VariableSymbol], collector AssignedRootsCollector) {
        aliases.ExceptWith(collector.Roots)
        aliases.RemoveWhere((alias VariableSymbol) -> collector.SharesStorageWithAssignedRoot(alias))
    }

    /// ADR-0208 R12 (#5171): whether [`first`](paramref) and [`second`](paramref) may name one
    /// storage: the same variable, an overlapping `ref` alias chain, two external-storage aliases, or
    /// an external-storage alias and a root whose address the function takes or a closure assigns.
    private func MayShareStorage(first VariableSymbol, second VariableSymbol) bool {
        if SharesStorage(first, second) {
            return true
        }
        let firstEnd = AliasChain(first).Last()
        let secondEnd = AliasChain(second).Last()
        return (IsExternalStorageAlias(first) && MayBeReachedByAlias(secondEnd)) ||
            (IsExternalStorageAlias(second) && MayBeReachedByAlias(firstEnd))
    }

    // A caller can pass any mutable global by reference; an address-taken or closure-assigned root can be
    // reached through an alias as well.
    private func MayBeReachedByAlias(root VariableSymbol) bool -> (
        !(root is LocalVariableSymbol) && !(root is ParameterSymbol) && !root.IsReadOnly
    ) ||
        binderCtx.MayBeAssignedByClosure(root)

    /// ADR-0208 R12 (#5171): removes every narrowing whose root may share storage with
    /// [`root`](paramref).
    private func RemoveSharingStorage(state Dictionary[AccessPath, TypeSymbol], root VariableSymbol) {
        for key in state.Keys.Where((key AccessPath) -> MayShareStorage(key.Root, root)).ToArray() {
            state.Remove(key)
        }
    }

    private func RestoreJoinedExternalCallableAliases(
        left HashSet[VariableSymbol],
        right IReadOnlyCollection[VariableSymbol]
    ) {
        left.IntersectWith(right)
        RestoreExternalCallableAliases(left)
    }

    private func CaptureNonNullByRefVariables() HashSet[VariableSymbol] -> HashSet[VariableSymbol](
        binderCtx.NonNullByRefVariables
    )

    private func RestoreNonNullByRefVariables(saved IReadOnlyCollection[VariableSymbol]) {
        binderCtx.NonNullByRefVariables.Clear()
        binderCtx.NonNullByRefVariables.UnionWith(saved)
    }

    private func RestoreJoinedNonNullByRefVariables(
        left HashSet[VariableSymbol],
        right IReadOnlyCollection[VariableSymbol],
        leftCompletes bool = true,
        rightCompletes bool = true
    ) {
        if leftCompletes && rightCompletes {
            left.IntersectWith(right)
            RestoreNonNullByRefVariables(left)
        } else if leftCompletes {
            RestoreNonNullByRefVariables(left)
        } else if rightCompletes {
            RestoreNonNullByRefVariables(right)
        } else {
            left.IntersectWith(right)
            RestoreNonNullByRefVariables(left)
        }
    }

    /// If [`statement`](paramref) is a call expression statement whose
    /// called function carries `[MemberNotNull("_f", …)]`, narrows each
    /// named field (via its (cref:ImplicitFieldVariableSymbol)) to its
    /// underlying non-nullable type in [`frame`](paramref).
    private func ApplyMemberNotNullNarrowings(statement BoundStatement?, frame NarrowingFrame) {
        var statement = statement
        while statement is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            statement = labeledBlock.Statements[1]
        }
        var callExpr BoundExpression? = nil
        if statement is BoundExpressionStatement exprStmt {
            callExpr = exprStmt.Expression
        }
        if callExpr == nil || callExpr is BoundCallOperationExpression{IsElidedConditionalCall: true} {
            return
        }
        var memberNames ImmutableArray[string]
        var receiver BoundExpression? = nil
        switch callExpr {
            case userCall is BoundCallExpression {
                if !KnownAttributes.TryGetMemberNotNullMembers(userCall.Function.Attributes, out memberNames) {
                    return
                }
            }
            case importedCall is BoundImportedCallExpression {
                if !ClrNullability.TryGetMemberNotNullMembers(importedCall.Function.Method, out memberNames) {
                    return
                }
            }
            case instanceCall is BoundImportedInstanceCallExpression {
                if !ClrNullability.TryGetMemberNotNullMembers(instanceCall.Method, out memberNames) {
                    return
                }
                receiver = instanceCall.Receiver
            }
            case userInstanceCall is BoundUserInstanceCallExpression {
                if !KnownAttributes.TryGetMemberNotNullMembers(userInstanceCall.Method.Attributes, out memberNames) {
                    return
                }
                receiver = userInstanceCall.Receiver
            }
            default {
                return
            }
        }
        for name in memberNames {
            NarrowFieldIfNullable(name, frame, receiver)
        }
    }

    /// Looks up [`fieldName`](paramref) in the current scope. If it
    /// resolves to an (cref:ImplicitFieldVariableSymbol) whose declared
    /// type is nullable, adds a narrowing entry to [`frame`](paramref)
    /// that maps the symbol to its underlying non-nullable type.
    private func NarrowFieldIfNullable(
        fieldName string,
        frame Dictionary[AccessPath, TypeSymbol],
        receiver BoundExpression? = nil
    ) {
        if $scope.TryLookupSymbol(fieldName) is ImplicitFieldVariableSymbol fieldVar &&
            (receiver == nil || TargetsImplicitThis(receiver, fieldVar)) &&
            fieldVar.Type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            SetPersistentNarrowing(frame, fieldVar, nullableUnderlying)
        }
    }

    private func NarrowFieldIfNullable(fieldName string, frame NarrowingFrame, receiver BoundExpression? = nil) {
        if $scope.TryLookupSymbol(fieldName) is ImplicitFieldVariableSymbol fieldVar &&
            (receiver == nil || TargetsImplicitThis(receiver, fieldVar)) &&
            fieldVar.Type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            SetPersistentNarrowing(frame, fieldVar, nullableUnderlying)
        }
    }

    private func SetPersistentNarrowing(frame NarrowingFrame, path AccessPath, narrowedType TypeSymbol) {
        frame[path] = narrowedType
    }

    private func SetPersistentNarrowing(
        frame Dictionary[AccessPath, TypeSymbol],
        path AccessPath,
        narrowedType TypeSymbol
    ) {
        frame[path] = narrowedType
    }

    private func InvalidateNarrowingsForAssignedVariables(
        statementSyntax SyntaxNode,
        boundStatement BoundStatement? = nil,
        removedFacts Dictionary[AccessPath, TypeSymbol]? = nil,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        EnsureClosureAssignedNames(statementSyntax)
        // Issue #1639: `NarrowedVariables.Count == 0` never fires in practice —
        // `BindBlockStatements` pushes a (usually empty) memberNotNullFrame for
        // every block, so the list always has at least one entry once binding
        // is inside any block. The real fast-path question is whether any
        // active frame actually holds a narrowing; if none do, no walk of the
        // statement's syntax subtree can possibly invalidate anything, so skip
        // both walks (and their HashSet/List allocations) entirely.
        if !HasAnyActiveNarrowings() && binderCtx.NonNullByRefVariables.Count == 0 {
            return
        }
        // ADR-0069 addendum / issue #1180: member-path narrowings are far more
        // fragile than local narrowings. Any call could mutate a field reached
        // through the chain, and any member/index/indirect assignment could too,
        // so — matching the Kotlin guarantee that a smart cast only survives
        // when the compiler can prove the value is unchanged — we conservatively
        // drop EVERY member-bearing path when the statement contains a call or a
        // member-mutating assignment. Plain variable narrowings keep their
        // existing, more permissive invalidation (reassignment only).
        //
        // Issue #1639: both the assigned-name collection and the member-mutation
        // check used to walk the full statement syntax subtree separately.
        // Issue #5128: with a bound statement, the assigned roots come from the
        // statement effect summary, so the syntax walk only answers the
        // member-mutation question and caches that answer per statement.
        let assignedNames = HashSet[string]()
        // Issue #5640: for a `defer`, `boundStatement` is the prefix only. The deferred call in `statementSyntax` runs when the block exits.
        var dropAllMemberPaths = if boundStatement != nil {
            statementSyntax is not DeferStatementSyntax &&
                !IsPatternContainerSyntax(statementSyntax) &&
                SyntaxMayMutateMemberPaths(statementSyntax)
        } else {
            CollectAssignedNamesAndMemberMutation(statementSyntax, assignedNames)
        }
        // Issue #2943: use bound assignment targets when available so symbol
        // identity, not a same-named variable in an enclosing scope, decides
        // which root and member paths are invalidated. Special lowering paths
        // that invalidate before producing one bound statement retain the
        // syntax-name fallback.
        var assignedRoots HashSet[VariableSymbol]? = nil
        var anyRootAssigned = false
        var dropAllRoots = false
        var dropGlobalRoots = false
        var runsEscapedClosure = false
        var statementCollector AssignedRootsCollector? = nil
        if boundStatement != nil {
            let collector = GetStatementEffects(boundStatement, aliasesAtEntry ?? externalCallableAliases)
            statementCollector = collector
            // A property getter with user code is no call expression in the syntax.
            dropAllMemberPaths = dropAllMemberPaths || collector.MayMutateMemberPaths
            dropAllRoots = collector.MayMutateAnyRoot
            dropGlobalRoots = collector.MayMutateGlobalRoots
            runsEscapedClosure = collector.MayRunEscapedClosure
            // The summary is shared, so read it without adding roots to it.
            anyRootAssigned = collector.Roots.Count > 0
            for frame in binderCtx.NarrowedVariables {
                for path in frame.Keys {
                    if collector.AssignsRoot(path.Root) {
                        anyRootAssigned = true
                    }
                }
            }
            for variable in binderCtx.NonNullByRefVariables {
                if collector.AssignsRoot(variable) {
                    anyRootAssigned = true
                }
            }
        } else {
            assignedRoots = HashSet[VariableSymbol]()
            for name in assignedNames {
                if $scope.TryLookupSymbol(name) is VariableSymbol v {
                    assignedRoots.Add(v)
                }
            }
            anyRootAssigned = assignedRoots.Count > 0
        }
        // ADR-0208 R10 (#5168): a statement that runs user code or catches a replacement exception can
        // run after a filter of an enclosing try, so the filter writes join the statement effects.
        let filterWrites = if statementCollector != nil {
            EnclosingFilterWrites(statementSyntax, statementCollector)
        } else {
            default(List[(TryBlock SyntaxNode?, Names HashSet[string])]?)
        }
        if !anyRootAssigned &&
            !dropAllMemberPaths &&
            (
                statementCollector == nil ||
                    (!statementCollector.MayMutateReferenceStorage && !statementCollector.HasCallReferenceEffects)
            ) &&
            !dropAllRoots &&
            !dropGlobalRoots &&
            !runsEscapedClosure &&
            filterWrites == nil {
            return
        }
        // Issue #208: iterate ALL frames (not just the top) because the
        // memberNotNullFrame sits above the if-condition frames; dropping from
        // only the top would miss narrowings added by if-condition analysis.
        for var i = binderCtx.NarrowedVariables.Count - 1; i >= 0; i-- {
            let frame = binderCtx.NarrowedVariables[i]
            if frame.Count == 0 {
                continue
            }
            var toRemove List[AccessPath]? = nil
            for key in frame.Keys {
                let drop = (
                    filterWrites != nil &&
                        (FilterWritesVariable(filterWrites, key.Root) || MayBeMutatedByUnknownCallable(key))
                ) ||
                    (
                        if statementCollector != nil {
                            StatementKillsPath(
                                statementCollector,
                                key,
                                dropAllMemberPaths,
                                statementCollector.MayWriteStorageOf(key)
                            )
                        } else {
                            assignedRoots!!.Any(
                                (assigned VariableSymbol) -> object.ReferenceEquals(assigned, key.Root) ||
                                    MayShareStorage(assigned, key.Root)
                            ) ||
                                DropsOnMemberMutation(key, dropAllMemberPaths, dropAllMemberPaths)
                        }
                    )
                if drop &&
                    (
                        !IsNullableWidening(key, frame[key]) ||
                            StatementDischargesNullableWidening(boundStatement, key, frame[key])
                    ) {
                    ((if toRemove == nil { (toRemove = List[AccessPath]()) } else { toRemove })!!).Add(key)
                }
            }
            if toRemove != nil {
                let targetRemovedFacts = removedFacts ?? activeConditionRemovedFacts
                for key in toRemove {
                    // The frames are visited innermost first, so the recorded type is the one a read saw.
                    if targetRemovedFacts != nil && !targetRemovedFacts.ContainsKey(key) {
                        targetRemovedFacts[key] = frame[key]
                    }
                    conditionKillJournal?.Add((frame, key, frame[key]))
                    frame.Remove(key)
                }
            }
        }
        // Issue #4454: invalidate non-null by-ref local facts on any statement that
        // may write a nullable value to the local, while keeping a local passed only
        // to a non-null `ref T` or `out T` parameter. Compound statements without
        // user gotos/labels already updated and joined `NonNullByRefVariables` per branch.
        if binderCtx.NonNullByRefVariables.Count > 0 &&
            !(
                filterWrites == nil &&
                    boundStatement is BoundIfStatement or
                    BoundPatternSwitchStatement or
                    BoundTryStatement or
                    BoundBlockStatement{Syntax: BlockStatementSyntax or IfStatementSyntax} &&
                    !ContainsUserGotoOrLabel(boundStatement)
            ) {
            for variable in binderCtx.NonNullByRefVariables.ToArray() {
                if boundStatement is BoundExpressionStatement callStmt &&
                    CallPreservesNonNullByRefVariable(callStmt.Expression, variable) &&
                    (statementCollector == nil || !statementCollector.MayMutateAnyRoot) {
                    continue
                }
                let varPath = AccessPath.ForVariable(variable)
                let killed = (filterWrites != nil && FilterWritesVariable(filterWrites, variable)) ||
                    (dropGlobalRoots && variable is GlobalVariableSymbol && !variable.IsReadOnly) ||
                    (
                        if statementCollector != nil {
                            StatementKillsPath(
                                statementCollector,
                                varPath,
                                dropAllMemberPaths,
                                statementCollector.MayWriteStorageOf(varPath)
                            )
                        } else {
                            assignedRoots!!.Any(
                                (assigned VariableSymbol) -> object.ReferenceEquals(assigned, variable) ||
                                    MayShareStorage(assigned, variable)
                            )
                        }
                    )
                if killed {
                    binderCtx.NonNullByRefVariables.Remove(variable)
                }
            }
        }
    }

    private func InvalidateNonNullByRefForEffects(
        effects AssignedRootsCollector,
        dropAllMemberPaths bool,
        filterWrites List[(TryBlock SyntaxNode?, Names HashSet[string])]? = nil
    ) {
        if binderCtx.NonNullByRefVariables.Count == 0 {
            return
        }
        for variable in binderCtx.NonNullByRefVariables.ToArray() {
            let varPath = AccessPath.ForVariable(variable)
            let killed = (filterWrites != nil && FilterWritesVariable(filterWrites, variable)) ||
                (effects.MayMutateGlobalRoots && variable is GlobalVariableSymbol && !variable.IsReadOnly) ||
                StatementKillsPath(effects, varPath, dropAllMemberPaths, effects.MayWriteStorageOf(varPath))
            if killed {
                binderCtx.NonNullByRefVariables.Remove(variable)
            }
        }
    }

    private func KillNonNullByRefExitEffects(
        statement BoundStatement,
        aliases IReadOnlyCollection[VariableSymbol],
        anchor SyntaxNode? = nil
    ) {
        if binderCtx.NonNullByRefVariables.Count == 0 {
            return
        }
        let effects = GetStatementEffects(statement, aliases)
        let syntax = anchor ?? statement.Syntax
        let filters = if syntax == nil {
            default(List[(TryBlock SyntaxNode?, Names HashSet[string])]?)
        } else {
            EnclosingFilterWrites(syntax, effects)
        }
        InvalidateNonNullByRefForEffects(effects, effects.MayMutateMemberPaths, filters)
    }

    // The writes that the filters of enclosing `try` statements make, when the statement
    // can run after one of them; otherwise `nil`.
    private func EnclosingFilterWrites(statementSyntax SyntaxNode, effects AssignedRootsCollector) List[
        (TryBlock SyntaxNode?, Names HashSet[string])
    ]? {
        if !effects.MayMutateMemberPaths && !effects.MayRunEscapedClosure && !effects.ContainsTry {
            return nil
        }
        let filters = CollectCatchFiltersAbove(statementSyntax)
        return if filters.Count > 0 {
            CollectEnclosingFilterWrites(filters)
        } else {
            default(List[(TryBlock SyntaxNode?, Names HashSet[string])]?)
        }
    }

    /// Issue #5000: returns a predicate that decides whether [`expression`](paramref)
    /// can reassign a variable or mutate its value-type contents.
    internal func CreateExpressionVariableMutationChecker(anchor SyntaxNode, expression BoundExpression)(
        VariableSymbol
    ) -> bool {
        var collector AssignedRootsCollector? = nil
        var dropAllMemberPaths = false
        var filterWrites List[(TryBlock SyntaxNode?, Names HashSet[string])]? = nil
        return func(variable VariableSymbol) bool {
            let strippedType = StripNullability(variable.Type) ?? variable.Type
            let isValueType = !Binder.IsReferenceTypeForConstraint(strippedType)
            if variable.IsReadOnly &&
                !isValueType &&
                !IsByReferenceRoot(variable) &&
                !IsExternalStorageAlias(variable) {
                return false
            }
            var effects = collector
            if effects == nil {
                EnsureClosureAssignedNames(anchor)
                effects = NewCollector(nil, nil)
                effects.VisitExpression(expression)
                collector = effects
                dropAllMemberPaths = (
                    expression.Syntax is {} exprSyntax &&
                        !IsPatternContainerSyntax(exprSyntax) &&
                        SyntaxMayMutateMemberPaths(exprSyntax)
                ) ||
                    effects.MayMutateMemberPaths
                filterWrites = EnclosingFilterWrites(anchor, effects)
            }
            let path = AccessPath.ForVariable(variable)
            return (
                filterWrites != nil &&
                    (FilterWritesVariable(filterWrites, variable) || MayBeMutatedByUnknownCallable(path))
            ) ||
                (
                    (isValueType || IsExternalStorageAlias(variable) || IsByReferenceRoot(variable)) &&
                        (dropAllMemberPaths || effects.MayWriteStorageOf(path) || effects.MayMutateGlobalRoots)
                ) ||
                StatementKillsPath(effects, path, dropAllMemberPaths, effects.MayWriteStorageOf(path))
        }
    }

    // The one rule for the facts that a statement kills: a root it assigns, a root
    // an unknown write reaches, a mutable global when it can write one, and every
    // member path when it can mutate one (ADR-0069 #1180, #2943).
    private func StatementKillsPath(
        effects AssignedRootsCollector,
        path AccessPath,
        dropAllMemberPaths bool,
        dropReferenceStorage bool
    ) bool -> MayBeMutatedByUnknownWrite(effects, path) ||
        (effects.MayMutateGlobalRoots && path.Root is GlobalVariableSymbol && !path.Root.IsReadOnly) ||
        effects.AssignsRoot(path.Root) ||
        DropsOnMemberMutation(path, dropAllMemberPaths || effects.ByReferenceWritesReach(path), dropReferenceStorage)

    private func UpdateExternalCallableAliases(
        statement BoundStatement,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]
    ) {
        var statement = statement
        var aliasesAtEntry = aliasesAtEntry
        while statement is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            statement = labeledBlock.Statements[1]
            aliasesAtEntry = Array.Empty[VariableSymbol]()
        }
        let collector = GetStatementEffects(statement, aliasesAtEntry)
        pendingStatementEffects.Remove(statement)
        ApplyCallableAliasExitState(externalCallableAliases, statement, aliasesAtEntry, collector)
        if externalCallableAliases.Count > 0 {
            hasEverHadExternalCallableAliases = true
        }
        // A filter of an enclosing try can run between any two statements of its protected block,
        // when a nested handler catches a replacement exception.
        RemoveCollectorFilterAffectedAliases(externalCallableAliases, statement.Syntax, collector)
        SyncExpressionCallableAliasesNow()
    }

    private func RemoveCollectorFilterAffectedAliases(
        aliases HashSet[VariableSymbol],
        syntax SyntaxNode?,
        collector AssignedRootsCollector
    ) {
        if aliases.Count == 0 || syntax == nil {
            if object.ReferenceEquals(aliases, externalCallableAliases) {
                SyncExpressionCallableAliasesNow()
            }
            return
        }
        let filters = if collector.MayMutateMemberPaths || collector.MayRunEscapedClosure || collector.ContainsTry {
            CollectCatchFiltersAbove(syntax)
        } else {
            List[ExpressionSyntax]()
        }
        filters.AddRange(collector.VisitedCatchFilters)
        if filters.Count > 0 {
            RemoveFilterAffectedAliases(aliases, filters)
        }
        if object.ReferenceEquals(aliases, externalCallableAliases) {
            SyncExpressionCallableAliasesNow()
        }
    }

    // Returns the effect summary of [`statement`](paramref) for the entry alias
    // set [`aliases`](paramref). The summary is a collector that has visited the
    // statement. Callers must treat it as read-only.
    private func GetStatementEffects(
        statement BoundStatement,
        aliases IReadOnlyCollection[VariableSymbol]
    ) AssignedRootsCollector {
        if pendingStatementEffects.TryGetValue(statement, out var recorded) && recorded.Aliases.SetEquals(aliases) {
            CompilationMeasurements.Count("narrowing.effect-reuses")
            return recorded.Summary
        }
        let collector = NewCollector(nil, aliases, composedStatementEffects)
        collector.MeasureStatementEffects = true
        collector.Visit(statement)
        CompilationMeasurements.Count("narrowing.effect-walks")
        pendingStatementEffects[statement] = (HashSet[VariableSymbol](aliases), collector)
        if collector.CanComposeRootEffects {
            composedStatementEffects[statement] = StatementEffects.Create(
                collector.Roots,
                Array.Empty[VariableSymbol](),
                false,
                false,
                false,
                false,
                false
            )
            CompilationMeasurements.Count("narrowing.effects-composed")
        }
        return collector
    }

    // Issue #5128: same member-mutation rule as CollectAssignedNamesAndMemberMutation,
    // without the name collection. The answer for a statement node is cached, so
    // an enclosing statement does not walk a nested statement again.
    private func SyntaxMayMutateMemberPaths(node SyntaxNode) bool {
        let cacheable = node is StatementSyntax
        if cacheable && memberMutationBySyntax.TryGetValue(node, out var cached) {
            return cached
        }
        var mayMutateMemberPaths = false
        switch node {
            // ADR-0208 R18 (#5534): creating a closure runs none of its body. A call of the closure is a call.
            case FunctionLiteralExpressionSyntax, LambdaExpressionSyntax {
                return false
            }
            case CallExpressionSyntax,
            MemberIndexAssignmentExpressionSyntax,
            IndexAssignmentExpressionSyntax,
            CompoundIndexAssignmentExpressionSyntax,
            IndirectAssignmentExpressionSyntax,
            IndirectCompoundAssignmentExpressionSyntax {
                mayMutateMemberPaths = true
            }
            case AssignmentExpressionSyntax, FieldAssignmentExpressionSyntax, MemberFieldAssignmentExpressionSyntax { }
            case coalescing is NullCoalescingAssignmentExpressionSyntax {
                mayMutateMemberPaths = coalescing.Target is not NameExpressionSyntax
            }
            // ADR-0208 R20 and R21 (#5832): an increment of a named member (`x.f++`) binds to a member write,
            // which the bound effects classify like `x.f = v`. Any other target keeps the syntax answer.
            case EventSubscriptionExpressionSyntax{IsIncrementDecrement: true} inc {
                mayMutateMemberPaths = inc.LeftHandSide is not NameExpressionSyntax &&
                    !(inc.LeftHandSide is AccessorExpressionSyntax{RightPart: NameExpressionSyntax})
            }
            case m is MultiAssignmentStatementSyntax {
                for t in m.Targets {
                    // Fresh locals do not mutate pre-existing storage.
                    if t is not NameExpressionSyntax && t is not MultiAssignmentDeclarationExpressionSyntax {
                        mayMutateMemberPaths = true
                    }
                }
            }
        }
        if !mayMutateMemberPaths {
            let count = node.ChildCount
            for var i = 0; i < count; i++ {
                let child = node.GetChild(i)
                if child is not SyntaxToken && SyntaxMayMutateMemberPaths(child) {
                    mayMutateMemberPaths = true
                    break
                }
            }
        }
        if cacheable {
            memberMutationBySyntax[node] = mayMutateMemberPaths
        }
        return mayMutateMemberPaths
    }

    private func ApplyCallableAliasExitState(
        aliases HashSet[VariableSymbol],
        statement BoundStatement,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol],
        collector AssignedRootsCollector
    ) {
        var statement = statement
        while statement is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            statement = labeledBlock.Statements[1]
        }
        let directAssignment BoundAssignmentExpression? = (
            statement as BoundExpressionStatement
        )?.Expression as BoundAssignmentExpression
        let assignsExternalCallable = directAssignment != nil &&
            IsExternalCallableSource(directAssignment.Expression, aliasesAtEntry)
        if UsesJoinedCallableExitState(statement) {
            aliases.Clear()
            aliases.UnionWith(collector.DefinitelyExternalFunctionValues)
        } else {
            RemoveAssignedAliases(aliases, collector)
            // ADR-0208 R15 (#5502): a call can run an escaped closure that replaces a callable alias which a closure
            // assigns; the collector updates the alias state in evaluation order so a later assignment restores it.
            if collector.MayMutateAnyRoot || collector.MayRunEscapedClosure {
                aliases.IntersectWith(collector.DefinitelyExternalFunctionValues)
            }
        }
        if assignsExternalCallable {
            aliases.Add(
                Invariant
                    .Required(
                        directAssignment,
                        "an external callable assignment has a target",
                        expression: "directAssignment"
                    )
                    .Variable
            )
        }
        if statement is BoundVariableDeclaration declaration &&
            collector.DefinitelyExternalFunctionValues.Contains(declaration.Variable) {
            aliases.Add(declaration.Variable)
        }
    }

    private func UsesJoinedCallableExitState(statement BoundStatement) bool -> switch statement {
        case block is BoundBlockStatement: block.Syntax != nil && !ContainsUserGotoOrLabel(block)
        case exprStmt is BoundExpressionStatement: !ContainsUserGotoOrLabel(exprStmt)
        case _ is BoundIfStatement or
            _ is BoundTryStatement or
            _ is BoundPatternSwitchStatement or
            _ is BoundForInfiniteStatement or
            _ is BoundForEllipsisStatement or
            _ is BoundForRangeStatement or
            _ is BoundAwaitForRangeStatement: !ContainsUserLabel(statement)
        default: false
    }

    /// Issue #1639: returns whether any currently active narrowing frame holds
    /// at least one entry. Used as the fast-path guard before walking a
    /// statement's syntax subtree for invalidation purposes — a block's
    /// persistent `memberNotNullFrame` is pushed unconditionally (even
    /// when empty), so testing (cref:BinderContext.NarrowedVariables)
    /// for emptiness alone never short-circuits. Frame counts are typically
    /// shallow (bounded by nesting depth), so this scan is cheap relative to a
    /// syntax subtree walk.
    private func HasAnyActiveNarrowings() bool {
        if binderCtx.NonNullByRefVariables.Count > 0 {
            return true
        }
        for var i = binderCtx.NarrowedVariables.Count - 1; i >= 0; i-- {
            if binderCtx.NarrowedVariables[i].Count > 0 {
                return true
            }
        }
        return false
    }

    private func InvalidateInheritedNarrowings(invalidations IReadOnlyList[(FrameIndex int32, Path AccessPath)]) {
        for (frameIndex, path) in invalidations {
            binderCtx.NarrowedVariables[frameIndex].Remove(path)
        }
    }

    /// Issue #1123: assignment-based smart cast. When the bound statement is a
    /// plain `x = rhs` assignment whose target is a nullable flow-tracked
    /// variable and whose right-hand side is statically <em>non-nullable</em>
    /// value assignable to the local's underlying type, record a narrowing of
    /// `x` to that underlying non-nullable type in
    /// [`persistentFrame`](paramref). Like a normal-exit proof, the entry persists for the rest
    /// of the enclosing block (and into nested blocks) until
    /// (cref:InvalidateNarrowingsForAssignedVariables) clears it on a
    /// subsequent mutation. Called after invalidation so the fresh narrowing
    /// supersedes the clearing pass for this same statement.
    private func ApplyAssignmentNarrowing(
        statement BoundStatement?,
        persistentFrame NarrowingFrame,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        var statement = statement
        while statement is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            statement = labeledBlock.Statements[1]
        }
        if statement is BoundExpressionStatement{Expression: BoundAssignmentExpression assign} &&
            TryClassifyNonNullAssignment(assign, out var variable, out var underlying) {
            let narrowedVariable = Invariant.Required(
                variable,
                "a successful assignment narrowing has a variable",
                expression: "variable"
            )
            SetPersistentNarrowing(
                persistentFrame,
                narrowedVariable,
                Invariant.Required(
                    underlying,
                    "a successful assignment narrowing has an underlying type",
                    expression: "underlying"
                )
            )
        }
        if TryExtractNullCoalescingAssignmentFromStatement(statement, out var ncaAssign) &&
            ncaAssign != nil &&
            TryClassifyNonNullAssignment(ncaAssign, out var ncaVariable, out var ncaUnderlying) {
            SetPersistentNarrowing(
                persistentFrame,
                Invariant.Required(
                    ncaVariable,
                    "a successful assignment narrowing has a variable",
                    expression: "ncaVariable"
                ),
                Invariant.Required(
                    ncaUnderlying,
                    "a successful assignment narrowing has an underlying type",
                    expression: "ncaUnderlying"
                )
            )
        }
        if statement != nil && !ContainsUserLabel(statement) {
            let expr BoundExpression? = switch statement {
                case exprStmt is BoundExpressionStatement: exprStmt.Expression
                case varDecl is BoundVariableDeclaration: varDecl.Initializer
                default: default(BoundExpression?)
            }
            if expr != nil &&
                TryClassifyNullCoalescingExpressionNonNullAssignments(expr, aliasesAtEntry) is {} narrowed {
                for kv in narrowed {
                    SetPersistentNarrowing(persistentFrame, kv.Key, kv.Value)
                }
            } else if statement is BoundBlockStatement{
                Syntax: ExpressionStatementSyntax{Expression: NullCoalescingAssignmentExpressionSyntax}
            } ncaBlock &&
                TryClassifyNullCoalescingBlockStatementNonNullAssignments(
                    ncaBlock,
                    aliasesAtEntry
                ) is {} blockNarrowed {
                for kv in blockNarrowed {
                    SetPersistentNarrowing(persistentFrame, kv.Key, kv.Value)
                }
            }
        }
        let nestedAssignments = switch statement {
            case expressionStatement is BoundExpressionStatement: expressionStatement.Expression
            case BoundVariableDeclaration{Initializer: {} initializer} when IsDirectCompoundWrite(initializer):
            initializer
            default: default(BoundExpression?)
        }
        if nestedAssignments != nil &&
            TryClassifyNestedAssignmentNarrowings(nestedAssignments, aliasesAtEntry) is {} assignments {
            for entry in assignments {
                if statement is BoundExpressionStatement || entry.Key.Root.Type.IsValueTypeNullable {
                    SetPersistentNarrowing(persistentFrame, entry.Key, entry.Value)
                }
            }
        }
        if statement is BoundExpressionStatement outCallStmt && !ContainsUserLabel(outCallStmt) {
            CollectNonNullOutCallVariables(outCallStmt.Expression, binderCtx.NonNullByRefVariables)
        }
    }

    private func CallPreservesNonNullByRefVariable(expr BoundExpression, target VariableSymbol) bool {
        if !SmartCastStability.IsAssignmentNarrowingRoot(target) ||
            !target.Type.TryGetStatedNullableUnderlying(out var underlying) ||
            !IsReferenceLikeType(underlying) {
            return false
        }
        switch expr {
            case call is BoundCallExpression {
                return UserCallPreservesNonNullByRefVariable(
                    call.Function.Parameters,
                    call.Arguments,
                    0,
                    target,
                    underlying
                )
            }
            case uic is BoundUserInstanceCallExpression {
                let offset = if uic.Method.Parameters.Length == uic.Arguments.Length + 1 { 1 } else { 0 }
                return UserCallPreservesNonNullByRefVariable(
                    uic.Method.Parameters,
                    uic.Arguments,
                    offset,
                    target,
                    underlying
                )
            }
            case ctorCall is BoundConstructorCallExpression {
                let parameters = ctorCall.SelectedConstructor?.Parameters ??
                    ctorCall.StructType.PrimaryConstructorParameters
                return !parameters.IsDefaultOrEmpty &&
                    UserCallPreservesNonNullByRefVariable(parameters, ctorCall.Arguments, 0, target, underlying)
            }
            default {
                return false
            }
        }
    }

    private func UserCallPreservesNonNullByRefVariable(
        parameters ImmutableArray[ParameterSymbol],
        arguments ImmutableArray[BoundExpression],
        parameterOffset int32,
        target VariableSymbol,
        underlying TypeSymbol
    ) bool {
        var matched = false
        for var i = 0; i < arguments.Length && i + parameterOffset < parameters.Length; i++ {
            let param = parameters[i + parameterOffset]
            if param.RefKind != RefKind.Ref && param.RefKind != RefKind.Out {
                continue
            }
            if arguments[i] is BoundAddressOfExpression{IsReadOnly: false, Operand: BoundVariableExpression v} &&
                object.ReferenceEquals(v.Variable, target) {
                if HasUserNullabilityContract(param) ||
                    !OutputTypeDischargesNullableWidening(param.Type, underlying) ||
                    HasCompetingWritableReferenceArgument(arguments, i, target) {
                    return false
                }
                matched = true
            }
        }
        return matched
    }

    private func CollectNonNullOutCallVariables(expr BoundExpression, sink HashSet[VariableSymbol]) {
        switch expr {
            case call is BoundCallExpression {
                CollectUserOutCallVariables(call.Function.Parameters, call.Arguments, 0, sink)
            }
            case uic is BoundUserInstanceCallExpression {
                let offset = if uic.Method.Parameters.Length == uic.Arguments.Length + 1 { 1 } else { 0 }
                CollectUserOutCallVariables(uic.Method.Parameters, uic.Arguments, offset, sink)
            }
            case ctorCall is BoundConstructorCallExpression {
                let parameters = ctorCall.SelectedConstructor?.Parameters ??
                    ctorCall.StructType.PrimaryConstructorParameters
                if !parameters.IsDefaultOrEmpty {
                    CollectUserOutCallVariables(parameters, ctorCall.Arguments, 0, sink)
                }
            }
        }
    }

    private func CollectUserOutCallVariables(
        parameters ImmutableArray[ParameterSymbol],
        arguments ImmutableArray[BoundExpression],
        parameterOffset int32,
        sink HashSet[VariableSymbol]
    ) {
        for var i = 0; i < arguments.Length && i + parameterOffset < parameters.Length; i++ {
            let param = parameters[i + parameterOffset]
            if param.RefKind != RefKind.Out || HasUserNullabilityContract(param) {
                continue
            }
            if arguments[i] is BoundAddressOfExpression{
                IsReadOnly: false,
                Operand: BoundVariableExpression{Variable: var outVar}
            } &&
                SmartCastStability.IsAssignmentNarrowingRoot(outVar) &&
                outVar.Type.TryGetStatedNullableUnderlying(out var outVarUnderlying) &&
                IsReferenceLikeType(outVarUnderlying) &&
                OutputTypeDischargesNullableWidening(param.Type, outVarUnderlying) &&
                !HasCompetingWritableReferenceArgument(arguments, i, outVar) {
                sink.Add(outVar)
            }
        }
    }

    private func IsNonNullByRefInitializer(expression BoundExpression?, underlying TypeSymbol) bool {
        var current = expression
        while current is BoundConversionExpression conv {
            current = conv.Expression
        }
        if current == nil || current is BoundDefaultExpression || current is BoundErrorExpression {
            return false
        }
        if current is BoundConditionalExpression cond {
            return IsNonNullByRefInitializer(cond.WhenTrue, underlying) &&
                IsNonNullByRefInitializer(cond.WhenFalse, underlying)
        }
        if current is BoundBlockExpression block {
            return IsNonNullByRefInitializer(block.Expression, underlying)
        }
        if current.Type.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return false
        }
        return AssignmentTypePreservesNarrowing(current.Type, underlying) ||
            NestedAssignmentPreservesNarrowing(current, underlying)
    }

    private func TryClassifyNestedAssignmentNarrowings(
        expression BoundExpression,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        var value = expression
        while value is BoundConversionExpression conversion {
            value = conversion.Expression
        }
        if value is BoundAssignmentExpression assignment {
            value = assignment.Expression
            while value is BoundConversionExpression conversion {
                value = conversion.Expression
            }
        }
        if (
            !IsDirectCompoundWrite(expression) &&
                value is not(
                    BoundAssignmentExpression or
                        BoundIndexAssignmentExpression or
                        BoundClrIndexAssignmentExpression or
                        BoundFieldAssignmentExpression or
                        BoundPropertyAssignmentExpression or
                        BoundClrPropertyAssignmentExpression or
                        BoundBlockExpression
                )
        ) ||
            ContainsUserLabel(expression) {
            return nil
        }
        // The operand transfer also applies setter effects after the assigned value.
        var entryAliases IReadOnlyCollection[VariableSymbol] = aliasesAtEntry ?? Array.Empty[VariableSymbol]()
        if expressionEntryAliases.Count > 0 && expressionEntryAliases.TryGetValue(expression, out var recordedEntry) {
            entryAliases = recordedEntry
        }
        return TryClassifyConditionNonNullAssignments(expression, entryAliases)
    }

    private func IsDirectCompoundWrite(expression BoundExpression) bool {
        var expression = expression
        while expression is BoundConversionExpression conversion {
            expression = conversion.Expression
        }
        if expression is BoundUnaryExpression{IsNarrowingUnwrap: true} prefix {
            expression = prefix.Operand
        }
        return expression.Syntax is EventSubscriptionExpressionSyntax &&
            expression is BoundAssignmentExpression or
            BoundBlockExpression
    }

    /// Issue #4519 / ADR-0213 section 11: joins the current narrowing state with forward jumps that
    /// can reach [`labelName`](paramref).
    private func JoinForwardJumpsAtLabel(labelName string, fallthroughReachesLabel bool) IReadOnlyList[
        NarrowingJumpState
    ]? {
        let incomingSnapshots = binderCtx.NarrowingFlow.TakeJumps(labelName)
        if incomingSnapshots != nil {
            let activeFinallySet = HashSet[FinallyClauseSyntax](activeFinallyClauses)
            let activeCleanupSet = HashSet[BoundStatement](activeCleanupStatements)
            for var i = incomingSnapshots.Count - 1; i >= 0; i-- {
                if !ApplyExitedFinallyEffects(incomingSnapshots[i], activeFinallySet, activeCleanupSet) {
                    incomingSnapshots.RemoveAt(i)
                }
            }
            if incomingSnapshots.Count == 0 {
                return incomingSnapshots
            }
        }
        if !(incomingSnapshots != nil && incomingSnapshots.Count > 0) {
            return incomingSnapshots
        }
        ApplyIncomingJumpJoin(incomingSnapshots, fallthroughReachesLabel)
        return incomingSnapshots
    }

    private func ApplyIncomingJumpJoin(
        incomingSnapshots IReadOnlyList[NarrowingJumpState],
        fallthroughReachesTarget bool
    ) {
        JoinExternalCallableAliases(incomingSnapshots, fallthroughReachesTarget)
        binderCtx.NonNullByRefVariables.Clear()
        if !fallthroughReachesTarget {
            let commonIncoming = Dictionary[AccessPath, TypeSymbol]()
            let commonFrameIndices = Dictionary[AccessPath, int32]()
            for entry in incomingSnapshots[0].GetNarrowedVariablesSnapshot() {
                let incomingTypes = List[TypeSymbol]{entry.Value}
                for var i = 1; i < incomingSnapshots.Count; i++ {
                    if !incomingSnapshots[i].TryGetNarrowedVariable(entry.Key, out var incomingType) {
                        incomingTypes.Clear()
                        break
                    }
                    incomingTypes.Add(incomingType)
                }
                let commonType TypeSymbol? = FindCommonImplicitSupertype(entry.Key, incomingTypes)
                if commonType != nil {
                    commonIncoming.Add(entry.Key, commonType)
                    if incomingSnapshots[0].TryGetNarrowingFrameIndex(entry.Key, out var frameIndex) &&
                        incomingSnapshots.All(
                            (snapshot NarrowingJumpState) -> snapshot.TryGetNarrowingFrameIndex(
                                entry.Key,
                                out var incomingFrame
                            ) &&
                                incomingFrame == frameIndex
                        ) {
                        commonFrameIndices.Add(entry.Key, frameIndex)
                    }
                }
            }
            for var i = binderCtx.NarrowedVariables.Count - 1; i >= 0; i-- {
                let frame = binderCtx.NarrowedVariables[i]
                for entry in frame {
                    conditionKillJournal?.Add((frame, entry.Key, entry.Value))
                }
                frame.Clear()
            }
            for entry in commonIncoming {
                let targetFrame = if commonFrameIndices.TryGetValue(entry.Key, out var frameIndex) &&
                    frameIndex < binderCtx.NarrowedVariables.Count {
                    binderCtx.NarrowedVariables[frameIndex]
                } else {
                    binderCtx.NarrowedVariables[binderCtx.NarrowedVariables.Count - 1]
                }
                targetFrame.Add(entry.Key, entry.Value)
            }
            return
        }
        let targetNarrowings = Dictionary[AccessPath, TypeSymbol]()
        for frame in binderCtx.NarrowedVariables {
            for entry in frame {
                targetNarrowings[entry.Key] = entry.Value
            }
        }
        let joinedTypes = Dictionary[AccessPath, TypeSymbol]()
        for entry in targetNarrowings {
            let types = List[TypeSymbol]{entry.Value}
            for snapshot in incomingSnapshots {
                if !snapshot.TryGetNarrowedVariable(entry.Key, out var sourceType) {
                    types.Clear()
                    break
                }
                types.Add(sourceType)
            }
            let commonType TypeSymbol? = FindCommonImplicitSupertype(entry.Key, types)
            if commonType != nil {
                joinedTypes.Add(entry.Key, commonType)
            }
        }
        for path in targetNarrowings.Keys {
            var targetFrameIndex = -1
            for var i = binderCtx.NarrowedVariables.Count - 1; i >= 0; i-- {
                let frame = binderCtx.NarrowedVariables[i]
                if frame.TryGetValue(path, out var removedType) {
                    if targetFrameIndex < 0 {
                        targetFrameIndex = i
                    }
                    conditionKillJournal?.Add((frame, path, removedType))
                }
                frame.Remove(path)
            }
            if targetFrameIndex >= 0 && joinedTypes.TryGetValue(path, out var joinedType) {
                binderCtx.NarrowedVariables[targetFrameIndex].Add(path, joinedType)
            }
        }
    }

    private func JoinExternalCallableAliases(
        incomingSnapshots IReadOnlyList[NarrowingJumpState],
        fallthroughReachesLabel bool
    ) {
        if !fallthroughReachesLabel {
            externalCallableAliases.Clear()
            externalCallableAliases.UnionWith(incomingSnapshots[0].ExternalCallableAliases)
        }
        for snapshot in incomingSnapshots {
            externalCallableAliases.IntersectWith(snapshot.ExternalCallableAliases)
        }
        SyncExpressionCallableAliasesNow()
    }

    private func ApplyExitedFinallyEffects(
        snapshot NarrowingJumpState,
        activeFinallySet HashSet[FinallyClauseSyntax],
        activeCleanupSet HashSet[BoundStatement]
    ) bool {
        for region in snapshot.ActiveCleanupRegions {
            var summary FinallyFlowSummary
            if region.FinallyClause is {} finallyClause {
                if activeFinallySet.Contains(finallyClause) ||
                    !boundFinallyBlocks.TryGetValue(finallyClause, out var finallyBlock) {
                    continue
                }
                summary = CreateFinallyFlowSummary(finallyClause, finallyBlock, snapshot.ExternalCallableAliases)
            } else if region.CleanupStatement is {} cleanup {
                if activeCleanupSet.Contains(cleanup) {
                    continue
                }
                let mutations = NewCollector(AssignmentPreservesNarrowing, snapshot.ExternalCallableAliases)
                mutations.Visit(cleanup)
                summary = FinallyFlowSummary(
                    mutations,
                    ComputeCleanupFallthroughNonNull(cleanup, snapshot.ExternalCallableAliases)
                )
            } else {
                continue
            }
            if summary.NonNullOnNormalExit == nil {
                return false
            }
            ApplyFlowSummary(snapshot, summary)
        }
        return true
    }

    private func GetFinallyFlowSummary(
        finallyClause FinallyClauseSyntax,
        finallyBlock BoundStatement
    ) FinallyFlowSummary {
        if finallyFlowSummaries.TryGetValue(finallyBlock, out var summary) {
            return summary
        }
        summary = CreateFinallyFlowSummary(
            finallyClause,
            finallyBlock,
            finallyEntryExternalCallableAliases[finallyClause]
        )
        if speculativeReturnDepth > 0 {
            speculativeFinallySummaryLog.Add(finallyBlock)
        }
        finallyFlowSummaries.Add(finallyBlock, summary)
        return summary
    }

    private func CreateFinallyFlowSummary(
        finallyClause FinallyClauseSyntax,
        finallyBlock BoundStatement,
        callableAliases IReadOnlyCollection[VariableSymbol]
    ) FinallyFlowSummary {
        let mutations = NewCollector(AssignmentPreservesNarrowing, callableAliases)
        mutations.Visit(finallyBlock)
        let nonNullOnNormalExit = if !CanCompleteNormally(finallyBlock) {
            default(Dictionary[AccessPath, TypeSymbol]?)
        } else {
            (
                if ContainsUserGotoOrLabel(finallyClause.Body) {
                    Dictionary[AccessPath, TypeSymbol]()
                } else {
                    ComputeCleanupFallthroughNonNull(finallyBlock, callableAliases)
                }
            )
        }
        return FinallyFlowSummary(mutations, nonNullOnNormalExit)
    }

    private func CanCompleteNormally(statement BoundStatement) bool -> switch statement {
        case block is BoundBlockStatement: CanStatementListCompleteNormally(block.Statements)
        case expression is BoundExpressionStatement: !ExpressionAlwaysExits(expression.Expression)
        case BoundTryStatement{FinallyBlock: {} finallyBlock} when !CanCompleteNormally(finallyBlock): false
        case infiniteLoop is BoundForInfiniteStatement when IsSyntacticallyInfiniteLoop(
            infiniteLoop
        ): internallyReachableLoopExits.Contains(infiniteLoop.BreakLabel)
        default: !EndsInUnconditionalExit(statement)
    }

    // Callable-alias flow must also join a path that leaves through a goto
    // (a switch's own `break` reaches code after the switch), so a statement
    // that ends only in a goto still contributes its state; return/throw do
    // not (fail-safe).
    private func CanReachCallableJoin(statement BoundStatement) bool -> CanCompleteNormally(statement) ||
        (EndsInUnconditionalExit(statement) && !EndsInUnconditionalExit(statement, gotoExits: false))

    private func CanStatementListCompleteNormally(statements ImmutableArray[BoundStatement]) bool {
        var fallsThrough = true
        let targets = HashSet[BoundLabel]()
        for statement in statements {
            let reachable = fallsThrough ||
                HasInternallyReachableFallthrough(statement) ||
                (statement is BoundLabelStatement label && targets.Contains(label.Label))
            if reachable {
                if statement is BoundGotoStatement jump {
                    targets.Add(jump.Label)
                } else if statement is BoundConditionalGotoStatement conditional {
                    targets.Add(conditional.Label)
                }
            }
            fallsThrough = reachable && CanCompleteNormally(statement)
        }
        return fallsThrough
    }

    private func ComputeCleanupFallthroughNonNull(
        cleanup BoundStatement,
        callableAliases IReadOnlyCollection[VariableSymbol]
    ) Dictionary[AccessPath, TypeSymbol]? -> ComputeCleanupFallthroughNonNull(cleanup, entry: nil, callableAliases)

    private func ApplyMutationsToState(state Dictionary[AccessPath, TypeSymbol], mutations AssignedRootsCollector) {
        for entry in state.ToArray() {
            if MayBeMutatedByUnknownWrite(mutations, entry.Key) ||
                mutations.MayMutateGlobalRoot(entry.Key.Root, entry.Value) ||
                DropsOnMemberMutation(entry.Key, mutations) ||
                mutations.InvalidatesNarrowing(entry.Key.Root, entry.Value) {
                state.Remove(entry.Key)
            }
        }
    }

    private func ApplyTryFinallyFallthroughNarrowings(statement BoundStatement, persistentFrame NarrowingFrame) {
        var statement = statement
        while statement is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            statement = labeledBlock.Statements[1]
        }
        if !(statement is BoundTryStatement{FinallyBlock: {} finallyBlock}) ||
            !(statement.Syntax is TryStatementSyntax{FinallyClause: {} finallyClause}) {
            return
        }
        let summary = GetFinallyFlowSummary(finallyClause, finallyBlock)
        if summary.NonNullOnNormalExit == nil {
            return
        }
        for frame in binderCtx.NarrowedVariables {
            for entry in frame.ToArray() {
                if !IsNullableWidening(entry.Key, entry.Value) &&
                    (
                        MayBeMutatedByUnknownWrite(summary.Mutations, entry.Key) ||
                            summary.Mutations.MayMutateGlobalRoot(entry.Key.Root, entry.Value) ||
                            DropsOnMemberMutation(entry.Key, summary.Mutations) ||
                            summary.Mutations.InvalidatesNarrowing(entry.Key.Root, entry.Value)
                    ) {
                    conditionKillJournal?.Add((frame, entry.Key, entry.Value))
                    frame.Remove(entry.Key)
                }
            }
        }
        for entry in summary.NonNullOnNormalExit!! {
            if !entry.Key.HasMembers {
                SetPersistentNarrowing(persistentFrame, entry.Key, entry.Value)
            }
        }
    }

    private func ApplyFlowSummary(snapshot NarrowingJumpState, summary FinallyFlowSummary) {
        for entry in snapshot.GetNarrowedVariablesSnapshot() {
            if !IsNullableWidening(entry.Key, entry.Value) &&
                (
                    MayBeMutatedByUnknownWrite(summary.Mutations, entry.Key) ||
                        summary.Mutations.MayMutateGlobalRoot(entry.Key.Root, entry.Value) ||
                        DropsOnMemberMutation(entry.Key, summary.Mutations) ||
                        summary.Mutations.InvalidatesNarrowing(entry.Key.Root, entry.Value)
                ) {
                snapshot.RemoveNarrowing(entry.Key)
            }
        }
        for entry in Invariant.Required(
            summary.NonNullOnNormalExit,
            "a completing cleanup summary has normal-exit facts",
            expression: "summary.NonNullOnNormalExit"
        ) {
            if !entry.Key.HasMembers {
                snapshot.SetNarrowing(entry.Key, entry.Value)
            }
        }
        snapshot.ReplaceExternalCallableAliases(summary.Mutations.DefinitelyExternalFunctionValues)
    }

    /// Issue #1123 / issue #2159: classifies whether [`assign`](paramref)
    /// assigns a statically <em>non-nullable</em> value to a nullable reference-like
    /// flow-tracked variable, proving the variable is non-null after the
    /// assignment. Shared by (cref:ApplyAssignmentNarrowing)
    /// (straight-line assignment narrowing) and the `if`-join narrowing
    /// pass (which consults it to decide whether a branch leaves the variable
    /// non-null).
    /// @param assign The bound assignment to classify.
    /// @param variable On success, the narrowed variable.
    /// @param underlying On success, the variable's underlying non-nullable type.
    /// @returns `true` when the assignment narrows the variable.
    private func TryClassifyNonNullAssignment(
        assign BoundAssignmentExpression,
        out variable VariableSymbol?,
        out underlying TypeSymbol?,
        includeNonNullableStorage bool = false
    ) bool {
        variable = nil
        underlying = nil
        if !SmartCastStability.IsAssignmentNarrowingRoot(assign.Variable) || assign.Variable.IsReadOnly {
            return false
        }
        var nullableUnderlying TypeSymbol? = nil
        if assign.Variable.Type.TryGetStatedNullableUnderlying(out var declaredUnderlying) {
            nullableUnderlying = declaredUnderlying
        } else if binderCtx.NarrowedVariables.Query(AccessPath.ForVariable(assign.Variable)) is {} queried &&
            queried.TryGetStatedNullableUnderlying(out var queriedUnderlying) {
            nullableUnderlying = queriedUnderlying
        }
        if nullableUnderlying == nil && !includeNonNullableStorage {
            return false
        }
        let u = nullableUnderlying ?? assign.Variable.Type
        if !IsReferenceLikeType(u) && !IsNonNilValueStore(assign, u) {
            return false
        }
        if !AssignmentTypePreservesNarrowing(assign.AssignedValueType, u) &&
            !NestedAssignmentPreservesNarrowing(assign.Expression, u) &&
            !(
                u is TypeParameterSymbol &&
                    assign.AssignedValueType == u &&
                    ExpressionBinder.IsProvenNonNullTypeParameterExpression(assign.Expression)
            ) {
            return false
        }
        variable = assign.Variable
        underlying = u
        return true
    }

    internal func DischargesNullableWidening(bound BoundExpression, path AccessPath, widenedType TypeSymbol) bool {
        if path.HasMembers || !widenedType.TryGetStatedNullableUnderlying(out var underlying) {
            return false
        }
        if !IsReferenceLikeType(underlying) ||
            !SmartCastStability.IsAssignmentNarrowingRoot(path.Root) ||
            path.Root.IsReadOnly {
            return false
        }
        var expr = bound
        while expr is BoundConversionExpression conversion {
            expr = conversion.Expression
        }
        if expr is BoundAssignmentExpression assign && object.ReferenceEquals(assign.Variable, path.Root) {
            return AssignmentTypePreservesNarrowing(assign.AssignedValueType, underlying) ||
                NestedAssignmentPreservesNarrowing(assign.Expression, underlying)
        }
        if TryExtractNullCoalescingAssignmentFromExpression(expr, out var ncaAssign) &&
            ncaAssign != nil &&
            object.ReferenceEquals(ncaAssign.Variable, path.Root) {
            return AssignmentTypePreservesNarrowing(ncaAssign.AssignedValueType, underlying) ||
                NestedAssignmentPreservesNarrowing(ncaAssign.Expression, underlying)
        }
        let assignments = TryClassifyNestedAssignmentNarrowings(expr)
        return (
            assignments != nil &&
                assignments.TryGetValue(path, out var assignedType) &&
                AssignmentTypePreservesNarrowing(assignedType, underlying)
        ) ||
            CallDischargesNullableWidening(expr, path.Root, underlying)
    }

    private func TryExtractNullCoalescingAssignmentFromStatement(
        statement BoundStatement?,
        out assign BoundAssignmentExpression?
    ) bool {
        assign = nil
        if statement == nil {
            return false
        }
        if statement is BoundExpressionStatement exprStmt {
            return TryExtractNullCoalescingAssignmentFromExpression(exprStmt.Expression, out assign)
        }
        var ifStmt = statement as BoundIfStatement
        if ifStmt == nil && statement is BoundBlockStatement blockStmt && blockStmt.Statements.Length > 0 {
            ifStmt = blockStmt.Statements[blockStmt.Statements.Length - 1] as BoundIfStatement
        }
        if ifStmt == nil ||
            ifStmt.ElseStatement != nil ||
            ifStmt.Syntax is not ExpressionStatementSyntax{Expression: NullCoalescingAssignmentExpressionSyntax} {
            return false
        }
        if ifStmt.ThenStatement is BoundExpressionStatement{Expression: BoundAssignmentExpression directAssign} {
            assign = directAssign
            return true
        }
        if ifStmt.ThenStatement is BoundBlockStatement thenBlock {
            for s in thenBlock.Statements {
                if s is BoundExpressionStatement{Expression: BoundAssignmentExpression blockAssign} {
                    assign = blockAssign
                    return true
                }
            }
        }
        return false
    }

    private func CallDischargesNullableWidening(
        expr BoundExpression,
        targetRoot VariableSymbol,
        underlying TypeSymbol
    ) bool {
        switch expr {
            case call is BoundCallExpression {
                return UserCallDischargesNullableWidening(
                    call.Function.Parameters,
                    call.Arguments,
                    0,
                    targetRoot,
                    underlying
                )
            }
            case uic is BoundUserInstanceCallExpression {
                let offset = if uic.Method.Parameters.Length == uic.Arguments.Length + 1 { 1 } else { 0 }
                return UserCallDischargesNullableWidening(
                    uic.Method.Parameters,
                    uic.Arguments,
                    offset,
                    targetRoot,
                    underlying
                )
            }
            case impCall is BoundImportedCallExpression {
                return ClrCallDischargesNullableWidening(
                    impCall.Function.Method,
                    impCall.Arguments,
                    impCall.StaticContainerType,
                    impCall.TypeArgumentSymbols,
                    targetRoot,
                    underlying
                )
            }
            case impInstCall is BoundImportedInstanceCallExpression {
                return ClrCallDischargesNullableWidening(
                    impInstCall.Method,
                    impInstCall.Arguments,
                    impInstCall.ConstrainedInterfaceType ?? impInstCall.Receiver.Type,
                    impInstCall.TypeArgumentSymbols,
                    targetRoot,
                    underlying
                )
            }
            case clrStaticCall is BoundClrStaticCallExpression {
                return ClrCallDischargesNullableWidening(
                    clrStaticCall.Method,
                    clrStaticCall.Arguments,
                    nil,
                    default(ImmutableArray[TypeSymbol?]),
                    targetRoot,
                    underlying
                )
            }
            default {
                return false
            }
        }
    }

    private func OutputTypeDischargesNullableWidening(paramType TypeSymbol?, underlying TypeSymbol) bool {
        var pointee = paramType
        if pointee is ByRefTypeSymbol byRefParam {
            pointee = byRefParam.PointeeType
        }
        if pointee == nil || pointee.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return false
        }
        return AssignmentTypePreservesNarrowing(pointee, underlying)
    }

    private func UserCallDischargesNullableWidening(
        parameters ImmutableArray[ParameterSymbol],
        arguments ImmutableArray[BoundExpression],
        parameterOffset int32,
        targetRoot VariableSymbol,
        underlying TypeSymbol
    ) bool {
        for var i = 0; i < arguments.Length && i + parameterOffset < parameters.Length; i++ {
            let param = parameters[i + parameterOffset]
            if param.RefKind != RefKind.Out || HasUserNullabilityContract(param) {
                continue
            }
            if arguments[i] is BoundAddressOfExpression{IsReadOnly: false, Operand: BoundVariableExpression v} &&
                object.ReferenceEquals(v.Variable, targetRoot) &&
                OutputTypeDischargesNullableWidening(param.Type, underlying) &&
                !HasCompetingWritableReferenceArgument(arguments, i, targetRoot) {
                return true
            }
        }
        return false
    }

    private func ClrCallDischargesNullableWidening(
        method MethodInfo,
        arguments ImmutableArray[BoundExpression],
        receiverType TypeSymbol?,
        methodTypeArguments ImmutableArray[TypeSymbol?],
        targetRoot VariableSymbol,
        underlying TypeSymbol
    ) bool {
        let parameters = method.GetParameters()
        for var i = 0; i < arguments.Length && i < parameters.Length; i++ {
            let param = parameters[i]
            if RefCapabilities.GetParameterRefKind(param) != RefKind.Out || HasClrNullabilityContract(param) {
                continue
            }
            let paramType = MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                receiverType,
                method,
                i,
                methodTypeArguments
            ) ??
                if receiverType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, method, i)
                } else {
                    ClrNullability.GetParameterTypeSymbol(param)
                }
            if arguments[i] is BoundAddressOfExpression{IsReadOnly: false, Operand: BoundVariableExpression v} &&
                object.ReferenceEquals(v.Variable, targetRoot) &&
                OutputTypeDischargesNullableWidening(paramType, underlying) &&
                !HasCompetingWritableReferenceArgument(arguments, i, targetRoot) {
                return true
            }
        }
        return false
    }

    private func HasCompetingWritableReferenceArgument(
        arguments ImmutableArray[BoundExpression],
        outIndex int32,
        targetRoot VariableSymbol
    ) bool {
        for var j = 0; j < arguments.Length; j++ {
            if j == outIndex {
                continue
            }
            if ArgumentSharesWritableStorageWith(arguments[j], targetRoot) {
                return true
            }
        }
        return false
    }

    private func ArgumentSharesWritableStorageWith(argument BoundExpression, targetRoot VariableSymbol) bool {
        switch argument {
            case BoundAddressOfExpression{IsReadOnly: false, Operand: BoundVariableExpression v} {
                return object.ReferenceEquals(v.Variable, targetRoot) || MayShareStorage(v.Variable, targetRoot)
            }
            case condAddr is BoundConditionalAddressExpression {
                return (
                    condAddr.WhenTrueOperand is BoundVariableExpression tv &&
                        (object.ReferenceEquals(tv.Variable, targetRoot) || MayShareStorage(tv.Variable, targetRoot))
                ) ||
                    (
                        condAddr.WhenFalseOperand is BoundVariableExpression fv &&
                            (
                                object.ReferenceEquals(fv.Variable, targetRoot) ||
                                    MayShareStorage(fv.Variable, targetRoot)
                            )
                    )
            }
            default {
                return false
            }
        }
    }

    private func StatementDischargesNullableWidening(
        statement BoundNode?,
        path AccessPath,
        widenedType TypeSymbol
    ) bool {
        var current = statement
        while current is BoundBlockStatement labeledBlock &&
            labeledBlock.Syntax is LabeledStatementSyntax &&
            labeledBlock.Statements.Length == 2 &&
            labeledBlock.Statements[0] is BoundLabelStatement {
            current = labeledBlock.Statements[1]
        }
        if current is BoundExpressionStatement exprStmt {
            return DischargesNullableWidening(exprStmt.Expression, path, widenedType)
        }
        if current is BoundExpression expression {
            return DischargesNullableWidening(expression, path, widenedType)
        }
        if current is BoundIfStatement ifStmt {
            if EndsInUnconditionalExit(ifStmt.ThenStatement) ||
                ifStmt.ElseStatement == nil ||
                EndsInUnconditionalExit(ifStmt.ElseStatement) {
                return false
            }
            if !normalStatementExits.TryGetValue(ifStmt, out var joined) {
                return false
            }
            let underlying = if widenedType.TryGetStatedNullableUnderlying(out var nullable) {
                nullable
            } else {
                widenedType
            }
            let joinedType = joined.NarrowedType(path)
            return joinedType != nil &&
                !IsNullableWidening(path, joinedType) &&
                AssignmentTypePreservesNarrowing(joinedType, underlying)
        }
        return false
    }

    private func AssignmentPreservesNarrowing(assignment BoundAssignmentExpression, narrowedType TypeSymbol) bool {
        // Loop back-edges need stronger proof than straight-line issue #1123
        // narrowing because the assigned value feeds a later iteration.
        return (
            AssignmentTypePreservesNarrowing(assignment.AssignedValueType, narrowedType) ||
                (narrowedType is TypeParameterSymbol && assignment.AssignedValueType == narrowedType)
        ) &&
            (IsNonNilValueStore(assignment, narrowedType) || IsDefinitelyNonNullValue(assignment.Expression))
    }

    private func IsNonNilValueStore(assignment BoundAssignmentExpression, underlying TypeSymbol) bool ->
    assignment.Syntax is not(
        NullCoalescingAssignmentExpressionSyntax or
            ExpressionStatementSyntax{Expression: NullCoalescingAssignmentExpressionSyntax}
    ) &&
        assignment.AssignedValueType == underlying &&
        assignment.Variable.Type.IsValueTypeNullable &&
        assignment.Expression is BoundConversionExpression lift &&
        lift.Type == assignment.Variable.Type &&
        lift.Expression.Type == underlying

    private func IsDefinitelyNonNullValue(expression BoundExpression) bool {
        var expression = expression
        while expression is BoundConversionExpression conversion {
            expression = conversion.Expression
        }
        return switch expression {
            case _ is BoundConstructorCallExpression: true
            case _ is BoundClrConstructorCallExpression: true
            case _ is BoundTypeParameterConstructionExpression: true
            case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}}: true
            case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.NullCoalesce:
            binary.Right.Type == TypeSymbol.Never || IsDefinitelyNonNullValue(binary.Right)
            case literal is BoundLiteralExpression: literal.Value != nil
            case BoundVariableExpression{NarrowedType: not nil} variable when(
                variable.Variable.Type.IsStatedNullable || variable.Variable.Type is TypeParameterSymbol
            ) &&
                variable.NarrowedType?.IsStatedNullable != true: true
            case BoundFieldAccessExpression{NarrowedType: not nil} field when field
                .NarrowedType
                ?.IsStatedNullable != true: true
            case BoundPropertyAccessExpression{NarrowedType: not nil} prop when prop
                .NarrowedType
                ?.IsStatedNullable != true: true
            case BoundClrPropertyAccessExpression{NarrowedType: not nil} clrProp when clrProp
                .NarrowedType
                ?.IsStatedNullable != true: true
            case _ when SmartCastStability.TryGetStableMemberPath(expression, out var path, out _) &&
                path != nil &&
                binderCtx.NarrowedVariables.Query(path) is {} pathNarrowed &&
                !pathNarrowed.IsStatedNullable: true
            case variable is BoundVariableExpression: IsDefinitelyNonNullVariable(variable.Variable)
            case call is BoundCallExpression: FunctionReturnsDefinitelyNonNull(call.Function)
            default: false
        }
    }

    private func FunctionReturnsDefinitelyNonNull(function FunctionSymbol) bool {
        if function?.Declaration?.Body == nil {
            return false
        }
        let result = BodyReturnsDefinitelyNonNull(function, function.Declaration!!.Body!!)
        let services = binderCtx.Services
        if services.CallEffectQueryRecorder is {} recorder && services.CurrentCallEffectConsumer is {} consumer {
            recorder.RecordNonNullReturnQuery(function, result, consumer)
        }
        return result
    }

    /// Returns a value that tells whether the narrowing of a caller proves that [`function`](paramref)
    /// returns a non-nil value when [`body`](paramref) is its body (ADR-0227 D4).
    internal func ReturnsDefinitelyNonNullForSpeculation(function FunctionSymbol, body SyntaxNode) bool ->
    BodyReturnsDefinitelyNonNull(function, body)

    private func BodyReturnsDefinitelyNonNull(function FunctionSymbol, body SyntaxNode) bool {
        if function.Type.IsStatedNullable {
            return false
        }
        let descendants = DescendantsAndSelf(body).ToArray()
        for node in descendants {
            if node is VariableDeclarationSyntax variable &&
                string.Equals(variable.Identifier.ValueText, function.Type.Name, StringComparison.Ordinal) {
                return false
            }
        }
        let returns = descendants.OfType[ReturnStatementSyntax]().ToArray()
        if returns.Length == 0 {
            return false
        }
        for statement in returns {
            if !IsDefinitelyNonNullSyntax(statement.Expression, function.Type) {
                return false
            }
        }
        return true
    }

    private func IsDefinitelyNonNullSyntax(expression ExpressionSyntax?, expectedType TypeSymbol) bool {
        if expression is LiteralExpressionSyntax literal {
            return literal.Value != nil
        }
        if expression is not CallExpressionSyntax call || call.Callee != nil || call.NullableQuestionToken != nil {
            return false
        }
        return expectedType is StructSymbol &&
            string.Equals(call.Identifier.ValueText, expectedType.Name, StringComparison.Ordinal) &&
            $scope.TryLookupFunctions(call.Identifier.ValueText).IsDefaultOrEmpty
    }

    /// Applies a conditional cleanup to the jump's entry facts.
    /// Cleanup runs after binding and must transfer the state supplied by each exiting edge.
    private func ComputeCleanupConditionalExit(
        ifStmt BoundIfStatement,
        entry Dictionary[AccessPath, TypeSymbol]?,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil,
        updatedAliases HashSet[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        var conditionEntry Dictionary[AccessPath, TypeSymbol]? = nil
        if entry != nil && entry.Count > 0 && !ContainsUserLabel(ifStmt.Condition) {
            conditionEntry = Dictionary[AccessPath, TypeSymbol](entry)
            ClearAssignedRoots(ifStmt.Condition, conditionEntry, callableAliases)
        }
        let initialAliases = HashSet[VariableSymbol](callableAliases ?? externalCallableAliases)
        let (thenNarrow, elseNarrow, trueAliases, falseAliases) = ComputeConditionNarrowingInOrder(
            ifStmt.Condition,
            initialAliases
        )
        let thenAliases = HashSet[VariableSymbol](trueAliases)
        let thenState Dictionary[AccessPath, TypeSymbol]? = ComputeCleanupFallthroughNonNull(
            ifStmt.ThenStatement,
            MergeLocalNonNull(conditionEntry, thenNarrow),
            thenAliases
        )
        let elseAliases = HashSet[VariableSymbol](falseAliases)
        let elseState Dictionary[AccessPath, TypeSymbol]? = if ifStmt.ElseStatement == nil {
            MergeLocalNonNull(conditionEntry, elseNarrow)
        } else {
            ComputeCleanupFallthroughNonNull(
                ifStmt.ElseStatement,
                MergeLocalNonNull(conditionEntry, elseNarrow),
                elseAliases
            )
        }
        if thenState == nil && elseState == nil {
            return nil
        }
        if updatedAliases != nil {
            updatedAliases.Clear()
            if thenState == nil {
                updatedAliases.UnionWith(elseAliases)
            } else if elseState == nil {
                updatedAliases.UnionWith(thenAliases)
            } else {
                updatedAliases.UnionWith(thenAliases)
                updatedAliases.IntersectWith(elseAliases)
            }
        }
        // When one branch exits, the join is reached only through the other, so
        // that branch's non-null set holds unconditionally at the join.
        if thenState == nil {
            return elseState
        }
        if elseState == nil {
            return thenState
        }
        return IntersectNonNull(thenState, elseState)
    }

    /// Transfers deferred cleanup in evaluation order from the supplied facts and callable aliases.
    private func ComputeCleanupFallthroughNonNull(
        branch BoundStatement,
        entry Dictionary[AccessPath, TypeSymbol]?,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        let state = entry ?? Dictionary[AccessPath, TypeSymbol]()
        let aliases = if callableAliases is HashSet[VariableSymbol]mutableAliases {
            mutableAliases
        } else {
            HashSet[VariableSymbol](callableAliases ?? externalCallableAliases)
        }
        return if TransferCleanupStatement(branch, state, aliases) {
            state
        } else {
            default(Dictionary[AccessPath, TypeSymbol]?)
        }
    }

    /// Transfers one deferred cleanup statement, returning whether it reaches the next statement.
    private func TransferCleanupStatement(
        stmt BoundStatement,
        state Dictionary[AccessPath, TypeSymbol],
        aliases HashSet[VariableSymbol]
    ) bool {
        switch stmt {
            case BoundReturnStatement, BoundThrowStatement, BoundRethrowStatement, BoundGotoStatement {
                return false
            }
            case expressionStatement is BoundExpressionStatement {
                if !CanCompleteNormally(stmt) {
                    return false
                }
                let hasLabel = ContainsUserLabel(stmt)
                if hasLabel {
                    state.Clear()
                    aliases.Clear()
                }
                let postconditions = if hasLabel {
                    default(Dictionary[AccessPath, TypeSymbol]?)
                } else {
                    TryClassifyConditionNonNullAssignments(expressionStatement.Expression, aliases)
                }
                ClearAssignedRootsAndUpdateAliases(stmt, state, aliases)
                if postconditions != nil {
                    for fact in postconditions {
                        state[fact.Key] = fact.Value
                    }
                }
                return true
            }
            case nested is BoundIfStatement {
                {
                    // The nested join is the exact post-if non-null set given the
                    // current state as entry, so it fully replaces the tracked
                    // state (it carries surviving entry facts through).
                    let nestedResult Dictionary[AccessPath, TypeSymbol]? = ComputeCleanupConditionalExit(
                        nested,
                        Dictionary[AccessPath, TypeSymbol](state),
                        aliases,
                        aliases
                    )
                    if nestedResult == nil {
                        return false
                    }
                    state.Clear()
                    for kv in nestedResult {
                        state[kv.Key] = kv.Value
                    }
                    return true
                }
            }
            case inner is BoundBlockStatement {
                if inner.Syntax is LabeledStatementSyntax &&
                    inner.Statements.Length == 2 &&
                    inner.Statements[0] is BoundLabelStatement {
                    // A user label can be reached by a goto from outside the branch,
                    // so only facts established after the label hold on all paths out.
                    state.Clear()
                    aliases.Clear()
                    return TransferCleanupStatement(inner.Statements[1], state, aliases)
                }
                if inner.Statements.Any((statement BoundStatement) -> statement is BoundLabelStatement) {
                    if ContainsUserLabel(inner) {
                        state.Clear()
                        aliases.Clear()
                    }
                    // Internal jumps do not exit the branch. Without a CFG,
                    // retain only entry facts untouched by the whole block.
                    ClearAssignedRootsAndUpdateAliases(inner, state, aliases)
                    return true
                }
                var fallsThrough = true
                for s in inner.Statements {
                    if !fallsThrough {
                        if !HasInternallyReachableFallthrough(s) {
                            continue
                        }
                        state.Clear()
                        aliases.Clear()
                        fallsThrough = true
                    }
                    if !TransferCleanupStatement(s, state, aliases) {
                        fallsThrough = false
                    }
                }
                return fallsThrough
            }
            case tryStatement is BoundTryStatement {
                if !CanCompleteNormally(tryStatement) {
                    return false
                }
                if ContainsUserLabel(tryStatement) {
                    state.Clear()
                    aliases.Clear()
                }
                if tryStatement.FinallyBlock is not{} finallyBlock {
                    ClearAssignedRootsAndUpdateAliases(tryStatement, state, aliases)
                    return true
                }
                let withoutFinally = BoundTryStatement(
                    tryStatement.Syntax,
                    tryStatement.TryBlock,
                    tryStatement.CatchClauses,
                    finallyBlock: nil
                )
                ClearAssignedRootsAndUpdateAliases(withoutFinally, state, aliases)
                if ContainsUserGotoOrLabel(finallyBlock) {
                    if !CanCompleteNormally(finallyBlock) {
                        return false
                    }
                    ClearAssignedRootsAndUpdateAliases(finallyBlock, state, aliases)
                    return true
                }
                return TransferCleanupStatement(finallyBlock, state, aliases)
            }
            default {
                if !CanCompleteNormally(stmt) {
                    return false
                }
                if ContainsUserLabel(stmt) {
                    state.Clear()
                    aliases.Clear()
                }
                // Loops, switches, and any other construct that could reassign a
                // tracked local: conservatively drop every narrowing on a local
                // the statement's subtree assigns anywhere.
                ClearAssignedRootsAndUpdateAliases(stmt, state, aliases)
                return true
            }
        }
    }

    private func ContainsUserLabel(statement BoundStatement?) bool {
        if !binderCtx.FunctionContainsUserGotoOrLabel || statement == nil {
            return false
        }
        let finder = UserLabelFinder($scope.ConditionalCompilation)
        finder.VisitStatement(statement)
        return finder.Found
    }

    private func ContainsUserLabel(expression BoundExpression?) bool {
        if !binderCtx.FunctionContainsUserGotoOrLabel || expression == nil {
            return false
        }
        let finder = UserLabelFinder($scope.ConditionalCompilation)
        finder.VisitExpression(expression)
        return finder.Found
    }

    private func ContainsUserGotoOrLabel(statement BoundStatement?) bool {
        if !binderCtx.FunctionContainsUserGotoOrLabel || statement == nil {
            return false
        }
        let finder = UserGotoOrLabelFinder()
        finder.VisitStatement(statement)
        return finder.Found
    }

    private class UserLabelFinder : BoundTreeWalker {
        private let activeCode ConditionalCompilationMap

        init(activeCode ConditionalCompilationMap) {
            this.activeCode = activeCode
        }

        prop Found bool {
            get;
            private set;
        }

        open override func VisitStatement(node BoundStatement?) {
            if Found || node == nil || node is BoundLocalFunctionDeclaration {
                return
            }
            if node.Syntax is LabeledStatementSyntax labeled && !IsLabelableLoop(labeled.Statement) {
                Found = true
                return
            }
            if node.Syntax != nil && ContainsUserLabel(node.Syntax, activeCode) {
                Found = true
                return
            }
            base.VisitStatement(node)
        }

        open override func VisitExpression(node BoundExpression?) {
            if Found || node == nil {
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument != nil {
                    VisitExpression(literal.ClosedFirstArgument)
                }
                return
            }
            if node.Syntax != nil && ContainsUserLabel(node.Syntax, activeCode) {
                Found = true
                return
            }
            base.VisitExpression(node)
        }
    }

    private class UserGotoOrLabelFinder : BoundTreeWalker {
        prop Found bool {
            get;
            private set;
        }

        open override func VisitStatement(node BoundStatement?) {
            if Found || node == nil || node is BoundLocalFunctionDeclaration {
                return
            }
            if node.Syntax != nil && ContainsUserGotoOrLabel(node.Syntax) {
                Found = true
                return
            }
            base.VisitStatement(node)
        }

        open override func VisitExpression(node BoundExpression?) {
            if Found || node == nil {
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument != nil {
                    VisitExpression(literal.ClosedFirstArgument)
                }
                return
            }
            if node.Syntax != nil && ContainsUserGotoOrLabel(node.Syntax) {
                Found = true
                return
            }
            base.VisitExpression(node)
        }
    }

    /// Issue #2159: recomputes the then / else condition-implied non-null
    /// narrowing frames for an `if` condition, mirroring the composition
    /// (cref:BindIfStatement) performs (nil guard, `[NotNullWhen]`
    /// bool call, and type-test), so the join analysis sees the same seeds the
    /// branches were bound under.
    private func ComputeConditionNarrowing(
        condition BoundExpression,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    )(Then Dictionary[AccessPath, TypeSymbol]?, Else Dictionary[AccessPath, TypeSymbol]?) {
        let aliases = HashSet[VariableSymbol](callableAliases ?? externalCallableAliases)
        let (thenNarrow, elseNarrow, _, _) = ComputeConditionNarrowingInOrder(
            condition,
            aliases,
            keepBoolCallInLogicalOps: true
        )
        return (thenNarrow, elseNarrow)
    }

    private func ComputeConditionNarrowingInOrder(
        condition BoundExpression,
        beforeAliases HashSet[VariableSymbol],
        removedFacts Dictionary[AccessPath, TypeSymbol]? = nil,
        forShortCircuitOperand bool = false,
        allowBoolCall bool = true,
        keepBoolCallInLogicalOps bool = true,
        shortCircuitInComposedOps bool = false,
        header SyntaxNode? = nil
    )(
        Then Dictionary[AccessPath, TypeSymbol]?,
        Else Dictionary[AccessPath, TypeSymbol]?,
        WhenTrueAliases HashSet[VariableSymbol],
        WhenFalseAliases HashSet[VariableSymbol]
    ) {
        if ContainsUserLabel(condition) {
            return (nil, nil, HashSet[VariableSymbol](), HashSet[VariableSymbol]())
        }
        let childShortCircuit = forShortCircuitOperand || shortCircuitInComposedOps
        switch condition {
            case block is BoundBlockExpression {
                let afterPrefix = AliasesAfterBlockPrefix(block, beforeAliases)
                var prefixRefinements Dictionary[AccessPath, TypeSymbol]? = nil
                if !block.Statements.IsDefaultOrEmpty {
                    let prefixShell = BoundBlockExpression(
                        block.Syntax,
                        block.Statements,
                        BoundLiteralExpression(nil, 0)
                    )
                    prefixRefinements = TryClassifyConditionNonNullAssignments(prefixShell, beforeAliases)
                    if prefixRefinements != nil && prefixRefinements.Count > 0 {
                        prefixRefinements = Dictionary[AccessPath, TypeSymbol](prefixRefinements)
                        ClearAssignedRoots(block.Expression, prefixRefinements, afterPrefix)
                        if prefixRefinements.Count == 0 {
                            prefixRefinements = nil
                        }
                    }
                }
                let (innerThen, innerElse, trueAliases, falseAliases) = ComputeConditionNarrowingInOrder(
                    block.Expression,
                    afterPrefix,
                    removedFacts,
                    childShortCircuit,
                    allowBoolCall,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                return (
                    MergeNarrowingFrames(prefixRefinements, innerThen),
                    MergeNarrowingFrames(prefixRefinements, innerElse),
                    trueAliases,
                    falseAliases
                )
            }
            case unary is BoundUnaryExpression when unary.Op.Kind == BoundUnaryOperatorKind.LogicalNegation {
                let (inThen, inElse, trueAliases, falseAliases) = ComputeConditionNarrowingInOrder(
                    unary.Operand,
                    beforeAliases,
                    removedFacts,
                    childShortCircuit,
                    allowBoolCall,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                return (inElse, inThen, falseAliases, trueAliases)
            }
            case bin is BoundBinaryExpression when bin.Op.Kind == BoundBinaryOperatorKind.LogicalAnd {
                let (leftThenRaw, leftElse, leftTrueAliases, leftFalseAliases) = ComputeConditionNarrowingInOrder(
                    bin.Left,
                    beforeAliases,
                    removedFacts,
                    childShortCircuit,
                    keepBoolCallInLogicalOps,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                var leftThen = leftThenRaw
                if leftThen != nil && leftThen.Count > 0 {
                    leftThen = Dictionary[AccessPath, TypeSymbol](leftThen)
                    ClearOperandFacts(bin.Right, leftThen, leftTrueAliases)
                    if leftThen.Count == 0 {
                        leftThen = nil
                    }
                }
                let (rightThen, rightElse, rightTrueAliases, rightFalseAliases) = ComputeConditionNarrowingInOrder(
                    bin.Right,
                    leftTrueAliases,
                    removedFacts,
                    childShortCircuit,
                    keepBoolCallInLogicalOps,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                let (combinedThen, combinedElse) = CombineLogicalAndNarrowings(
                    leftThenRaw,
                    leftThen,
                    leftElse,
                    rightThen,
                    rightElse
                )
                return (combinedThen, combinedElse, rightTrueAliases, JoinAliases(leftFalseAliases, rightFalseAliases))
            }
            case bin is BoundBinaryExpression when bin.Op.Kind == BoundBinaryOperatorKind.LogicalOr {
                let (leftThen, leftElseRaw, leftTrueAliases, leftFalseAliases) = ComputeConditionNarrowingInOrder(
                    bin.Left,
                    beforeAliases,
                    removedFacts,
                    childShortCircuit,
                    keepBoolCallInLogicalOps,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                var leftElse = leftElseRaw
                if leftElse != nil && leftElse.Count > 0 {
                    leftElse = Dictionary[AccessPath, TypeSymbol](leftElse)
                    ClearOperandFacts(bin.Right, leftElse, leftFalseAliases)
                    if leftElse.Count == 0 {
                        leftElse = nil
                    }
                }
                let (rightThen, rightElse, rightTrueAliases, rightFalseAliases) = ComputeConditionNarrowingInOrder(
                    bin.Right,
                    leftFalseAliases,
                    removedFacts,
                    childShortCircuit,
                    keepBoolCallInLogicalOps,
                    keepBoolCallInLogicalOps,
                    shortCircuitInComposedOps,
                    header
                )
                let (combinedThen, combinedElse) = CombineLogicalOrNarrowings(
                    leftThen,
                    leftElseRaw,
                    leftElse,
                    rightThen,
                    rightElse
                )
                return (combinedThen, combinedElse, JoinAliases(leftTrueAliases, rightTrueAliases), rightFalseAliases)
            }
        }
        var (thenNarrow, elseNarrow) = TryClassifyNilGuard(condition, forShortCircuitOperand)
        let (conditionalThen, conditionalElse) = TryClassifyNullConditionalNarrowing(
            condition,
            forShortCircuitOperand,
            beforeAliases,
            (node BoundNode, state Dictionary[AccessPath, TypeSymbol], aliases IReadOnlyCollection[VariableSymbol]?) ->
            ClearAssignedRootsForConditionOperand(node, state, aliases)
        )
        thenNarrow = MergeNarrowingFrames(thenNarrow, conditionalThen)
        elseNarrow = MergeNarrowingFrames(elseNarrow, conditionalElse)
        if !forShortCircuitOperand && allowBoolCall {
            let (boolThen, boolElse) = TryClassifyBoolCallNarrowing(condition, beforeAliases)
            thenNarrow = MergeNarrowingFrames(thenNarrow, boolThen)
            elseNarrow = MergeNarrowingFrames(elseNarrow, boolElse)
        }
        let (typeThen, typeElse) = TryClassifyTypeTestNarrowing(condition, removedFacts, beforeAliases)
        thenNarrow = MergeNarrowingFrames(thenNarrow, typeThen)
        elseNarrow = MergeNarrowingFrames(elseNarrow, typeElse)
        let assignRefinements = TryClassifyConditionNonNullAssignments(condition, beforeAliases)
        thenNarrow = MergeNarrowingFrames(assignRefinements, thenNarrow)
        elseNarrow = MergeNarrowingFrames(assignRefinements, elseNarrow)
        let afterAliases = AliasesAfter(condition, beforeAliases, header)
        return (thenNarrow, elseNarrow, afterAliases, afterAliases)
    }

    internal func TryClassifyConditionNonNullAssignments(
        condition BoundExpression,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        let state = Dictionary[AccessPath, TypeSymbol]()
        let aliases = HashSet[VariableSymbol](callableAliases ?? externalCallableAliases)
        let processed = HashSet[BoundExpression](ReferenceEqualityComparer.Instance)
        let exitAliases = Dictionary[BoundExpression, HashSet[VariableSymbol]](ReferenceEqualityComparer.Instance)
        CollectConditionNonNullAssignments(
            condition,
            state,
            aliases,
            processed,
            exitAliases,
            includeNullableNullCoalescing: true
        )
        return if state.Count > 0 { state } else { default(Dictionary[AccessPath, TypeSymbol]?) }
    }

    private func TryClassifyNullCoalescingExpressionNonNullAssignments(
        expression BoundExpression,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        if binderCtx.NullCoalescingAssignmentBindCount == 0 {
            return nil
        }
        var anchor = expression.Syntax ?? FindSyntaxAnchor(expression)
        if anchor == nil || !anchor.SyntaxTree.MayContainNullCoalescingAssignments {
            return nil
        }
        // A member's syntax excludes its receiver. Include the receiver when checking for assignment facts.
        while anchor?.Parent is AccessorExpressionSyntax accessor {
            anchor = accessor
        }
        if anchor == nil || !ContainsNullCoalescingAssignmentSyntax(anchor) {
            return nil
        }
        var entryAliases IReadOnlyCollection[VariableSymbol] = callableAliases ?? externalCallableAliases
        if expressionEntryAliases.Count > 0 && expressionEntryAliases.TryGetValue(expression, out var recordedEntry) {
            entryAliases = recordedEntry
        }
        let state = Dictionary[AccessPath, TypeSymbol]()
        let aliases = HashSet[VariableSymbol](entryAliases)
        let processed = HashSet[BoundExpression](ReferenceEqualityComparer.Instance)
        let exitAliases = Dictionary[BoundExpression, HashSet[VariableSymbol]](ReferenceEqualityComparer.Instance)
        CollectConditionNonNullAssignments(
            expression,
            state,
            aliases,
            processed,
            exitAliases,
            includeNullableNullCoalescing: true
        )
        return if state.Count > 0 { state } else { default(Dictionary[AccessPath, TypeSymbol]?) }
    }

    private func TryClassifyNullCoalescingBlockStatementNonNullAssignments(
        block BoundBlockStatement,
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        let state = Dictionary[AccessPath, TypeSymbol]()
        let aliases = HashSet[VariableSymbol](callableAliases ?? externalCallableAliases)
        let processed = HashSet[BoundExpression](ReferenceEqualityComparer.Instance)
        let exitAliases = Dictionary[BoundExpression, HashSet[VariableSymbol]](ReferenceEqualityComparer.Instance)
        for stmt in block.Statements {
            if stmt is BoundVariableDeclaration varDecl && varDecl.Initializer != nil {
                CollectConditionNonNullAssignments(
                    varDecl.Initializer,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing: true
                )
            } else {
                ClearAssignedRootsAndUpdateAliases(stmt, state, aliases)
            }
        }
        return if state.Count > 0 { state } else { default(Dictionary[AccessPath, TypeSymbol]?) }
    }

    private func ContainsNullCoalescingAssignmentSyntax(node SyntaxNode) bool {
        if node is NullCoalescingAssignmentExpressionSyntax {
            return true
        }
        if node is FunctionLiteralExpressionSyntax or LambdaExpressionSyntax {
            return false
        }
        for child in node.GetChildren() {
            if ContainsNullCoalescingAssignmentSyntax(child) {
                return true
            }
        }
        return false
    }

    private func CollectConditionNonNullAssignments(
        node BoundExpression?,
        state Dictionary[AccessPath, TypeSymbol],
        aliases HashSet[VariableSymbol],
        processed HashSet[BoundExpression],
        exitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]],
        includeNullableNullCoalescing bool = false
    ) {
        if node == nil ||
            node is BoundCallOperationExpression{IsElidedConditionalCall: true} ||
            processed.Contains(node) {
            return
        }
        switch node {
            case unary is BoundUnaryExpression {
                CollectConditionNonNullAssignments(
                    unary.Operand,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case binary is BoundBinaryExpression {
                CollectConditionNonNullAssignments(
                    binary.Left,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                if binary
                    .Op
                    .Kind is not(
                        BoundBinaryOperatorKind.LogicalAnd or
                            BoundBinaryOperatorKind.LogicalOr or
                            BoundBinaryOperatorKind.NullCoalesce
                    ) {
                    CollectConditionNonNullAssignments(
                        binary.Right,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case conv is BoundConversionExpression {
                CollectConditionNonNullAssignments(
                    conv.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case asExpr is BoundAsExpression {
                CollectConditionNonNullAssignments(
                    asExpr.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case isExpr is BoundIsExpression {
                CollectConditionNonNullAssignments(
                    isExpr.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case assign is BoundAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case indexExpr is BoundIndexExpression {
                CollectConditionNonNullAssignments(
                    indexExpr.Target,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for index in indexExpr.Indices {
                    CollectConditionNonNullAssignments(
                        index,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case clrIndexExpr is BoundClrIndexExpression {
                CollectConditionNonNullAssignments(
                    clrIndexExpr.Target,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in clrIndexExpr.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case assign is BoundIndexAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.TargetExpression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for index in assign.Indices {
                    CollectConditionNonNullAssignments(
                        index,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
                CollectConditionNonNullAssignments(
                    assign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case assign is BoundClrIndexAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.TargetExpression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for index in assign.Arguments {
                    CollectConditionNonNullAssignments(
                        index,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
                CollectConditionNonNullAssignments(
                    assign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case assign is BoundFieldAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.ReceiverExpression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    assign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case assign is BoundPropertyAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    assign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case assign is BoundClrPropertyAssignmentExpression {
                CollectConditionNonNullAssignments(
                    assign.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    assign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case tupleLit is BoundTupleLiteralExpression {
                for elem in tupleLit.Elements {
                    CollectConditionNonNullAssignments(
                        elem,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case arrayCreate is BoundArrayCreationExpression {
                if arrayCreate.DimensionExpressions.Length > 1 {
                    for dim in arrayCreate.DimensionExpressions {
                        CollectConditionNonNullAssignments(
                            dim,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    }
                } else if arrayCreate.LengthExpression != nil {
                    CollectConditionNonNullAssignments(
                        arrayCreate.LengthExpression,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
                for elem in arrayCreate.Elements {
                    CollectConditionNonNullAssignments(
                        elem,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case stackAlloc is BoundStackAllocExpression {
                CollectConditionNonNullAssignments(
                    stackAlloc.Count,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for elem in stackAlloc.InitializerElements {
                    CollectConditionNonNullAssignments(
                        elem,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case mapLit is BoundMapLiteralExpression {
                for entry in mapLit.Entries {
                    CollectConditionNonNullAssignments(
                        entry.Key,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                    CollectConditionNonNullAssignments(
                        entry.Value,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case lenExpr is BoundLenExpression {
                CollectConditionNonNullAssignments(
                    lenExpr.Operand,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case structLit is BoundStructLiteralExpression {
                CollectConditionNonNullAssignments(
                    structLit.CopySource,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for init in structLit.Initializers {
                    CollectConditionNonNullAssignments(
                        init.Value,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case interp is BoundInterpolatedStringExpression {
                if interp.Handler != nil && !interp.Handler.ForwardedArguments.IsDefaultOrEmpty {
                    for arg in interp.Handler.ForwardedArguments {
                        CollectConditionNonNullAssignments(
                            arg,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    }
                }
                for part in interp.Parts {
                    if !part.IsLiteral {
                        if interp.Handler != nil {
                            let skippedState = Dictionary[AccessPath, TypeSymbol](state)
                            let skippedAliases = HashSet[VariableSymbol](aliases)
                            let evalState = Dictionary[AccessPath, TypeSymbol](state)
                            let evalAliases = HashSet[VariableSymbol](aliases)
                            CollectConditionNonNullAssignments(
                                part.Value,
                                evalState,
                                evalAliases,
                                processed,
                                exitAliases,
                                includeNullableNullCoalescing
                            )
                            state.Clear()
                            for kv in skippedState {
                                if evalState.TryGetValue(kv.Key, out var evalType) &&
                                    FindCommonImplicitSupertype(
                                        kv.Key,
                                        List[TypeSymbol]{kv.Value, evalType}
                                    ) is {} common {
                                    state[kv.Key] = common
                                }
                            }
                            skippedAliases.IntersectWith(evalAliases)
                            aliases.Clear()
                            aliases.UnionWith(skippedAliases)
                            if part.Value != nil {
                                exitAliases[part.Value] = HashSet[VariableSymbol](aliases)
                            }
                        } else {
                            CollectConditionNonNullAssignments(
                                part.Value,
                                state,
                                aliases,
                                processed,
                                exitAliases,
                                includeNullableNullCoalescing
                            )
                        }
                    }
                }
            }
            case nullCond is BoundNullConditionalAccessExpression {
                CollectConditionNonNullAssignments(
                    nullCond.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case baseIfaceCall is BoundBaseInterfaceCallExpression {
                CollectConditionNonNullAssignments(
                    baseIfaceCall.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in baseIfaceCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case baseClassCall is BoundBaseClassCallExpression {
                CollectConditionNonNullAssignments(
                    baseClassCall.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in baseClassCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case clrBin is BoundClrBinaryOperatorExpression {
                CollectConditionNonNullAssignments(
                    clrBin.Left,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    clrBin.Right,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case clrUnary is BoundClrUnaryOperatorExpression {
                CollectConditionNonNullAssignments(
                    clrUnary.Operand,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case addr is BoundAddressOfExpression {
                CollectConditionNonNullAssignments(
                    addr.Operand,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case deref is BoundDereferenceExpression {
                CollectConditionNonNullAssignments(
                    deref.Operand,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case indirectAssign is BoundIndirectAssignmentExpression {
                CollectConditionNonNullAssignments(
                    indirectAssign.Pointer,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    indirectAssign.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case fnPtrCall is BoundFunctionPointerInvocationExpression {
                CollectConditionNonNullAssignments(
                    fnPtrCall.Pointer,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in fnPtrCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case awaitExpr is BoundAwaitExpression {
                CollectConditionNonNullAssignments(
                    awaitExpr.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case tupleAccess is BoundTupleElementAccessExpression {
                CollectConditionNonNullAssignments(
                    tupleAccess.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case fieldAccess is BoundFieldAccessExpression {
                CollectConditionNonNullAssignments(
                    fieldAccess.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case propAccess is BoundPropertyAccessExpression {
                CollectConditionNonNullAssignments(
                    propAccess.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case clrPropAccess is BoundClrPropertyAccessExpression {
                CollectConditionNonNullAssignments(
                    clrPropAccess.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case ctorCall is BoundConstructorCallExpression {
                for arg in ctorCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case clrCtorCall is BoundClrConstructorCallExpression {
                for arg in clrCtorCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case call is BoundCallExpression {
                for arg in call.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case impCall is BoundImportedCallExpression {
                for arg in impCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case clrStaticCall is BoundClrStaticCallExpression {
                for arg in clrStaticCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case constrainedCall is BoundConstrainedStaticCallExpression {
                for arg in constrainedCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case userInstCall is BoundUserInstanceCallExpression {
                CollectConditionNonNullAssignments(
                    userInstCall.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in userInstCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case impInstCall is BoundImportedInstanceCallExpression {
                CollectConditionNonNullAssignments(
                    impInstCall.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in impInstCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case indirectCall is BoundIndirectCallExpression {
                CollectConditionNonNullAssignments(
                    indirectCall.Target,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                for arg in indirectCall.Arguments {
                    CollectConditionNonNullAssignments(
                        arg,
                        state,
                        aliases,
                        processed,
                        exitAliases,
                        includeNullableNullCoalescing
                    )
                }
            }
            case clrConvCall is BoundClrConversionCallExpression {
                CollectConditionNonNullAssignments(
                    clrConvCall.Source,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case cond is BoundConditionalExpression {
                CollectConditionNonNullAssignments(
                    cond.Condition,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                let thenState = Dictionary[AccessPath, TypeSymbol](state)
                let thenAliases = HashSet[VariableSymbol](aliases)
                CollectConditionNonNullAssignments(
                    cond.WhenTrue,
                    thenState,
                    thenAliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                let elseState = Dictionary[AccessPath, TypeSymbol](state)
                let elseAliases = HashSet[VariableSymbol](aliases)
                CollectConditionNonNullAssignments(
                    cond.WhenFalse,
                    elseState,
                    elseAliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                state.Clear()
                aliases.Clear()
                if cond.WhenTrue.Type == TypeSymbol.Never && cond.WhenFalse.Type != TypeSymbol.Never {
                    for kv in elseState {
                        state[kv.Key] = kv.Value
                    }
                    aliases.UnionWith(elseAliases)
                } else if cond.WhenFalse.Type == TypeSymbol.Never && cond.WhenTrue.Type != TypeSymbol.Never {
                    for kv in thenState {
                        state[kv.Key] = kv.Value
                    }
                    aliases.UnionWith(thenAliases)
                } else {
                    for kv in thenState {
                        if elseState.TryGetValue(kv.Key, out var elseType) &&
                            FindCommonImplicitSupertype(kv.Key, List[TypeSymbol]{kv.Value, elseType}) is {} common {
                            state[kv.Key] = common
                        }
                    }
                    thenAliases.IntersectWith(elseAliases)
                    aliases.UnionWith(thenAliases)
                }
                processed.Add(cond)
                exitAliases[cond] = HashSet[VariableSymbol](aliases)
                return
            }
            case condAddr is BoundConditionalAddressExpression {
                CollectConditionNonNullAssignments(
                    condAddr.Condition,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                let thenState = Dictionary[AccessPath, TypeSymbol](state)
                let thenAliases = HashSet[VariableSymbol](aliases)
                CollectConditionNonNullAssignments(
                    condAddr.WhenTrueOperand,
                    thenState,
                    thenAliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                let elseState = Dictionary[AccessPath, TypeSymbol](state)
                let elseAliases = HashSet[VariableSymbol](aliases)
                CollectConditionNonNullAssignments(
                    condAddr.WhenFalseOperand,
                    elseState,
                    elseAliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                state.Clear()
                aliases.Clear()
                if condAddr.WhenTrueOperand.Type == TypeSymbol.Never &&
                    condAddr.WhenFalseOperand.Type != TypeSymbol.Never {
                    for kv in elseState {
                        state[kv.Key] = kv.Value
                    }
                    aliases.UnionWith(elseAliases)
                } else if condAddr.WhenFalseOperand.Type == TypeSymbol.Never &&
                    condAddr.WhenTrueOperand.Type != TypeSymbol.Never {
                    for kv in thenState {
                        state[kv.Key] = kv.Value
                    }
                    aliases.UnionWith(thenAliases)
                } else {
                    for kv in thenState {
                        if elseState.TryGetValue(kv.Key, out var elseType) &&
                            FindCommonImplicitSupertype(kv.Key, List[TypeSymbol]{kv.Value, elseType}) is {} common {
                            state[kv.Key] = common
                        }
                    }
                    thenAliases.IntersectWith(elseAliases)
                    aliases.UnionWith(thenAliases)
                }
                processed.Add(condAddr)
                exitAliases[condAddr] = HashSet[VariableSymbol](aliases)
                return
            }
            case switchExpr is BoundSwitchExpression {
                CollectConditionNonNullAssignments(
                    switchExpr.Discriminant,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case spill is BoundSpillSequenceExpression {
                for stmt in spill.SideEffects {
                    if stmt is BoundExpressionStatement exprStmt {
                        CollectConditionNonNullAssignments(
                            exprStmt.Expression,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    } else if stmt is BoundVariableDeclaration varDecl && varDecl.Initializer != nil {
                        CollectConditionNonNullAssignments(
                            varDecl.Initializer,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    } else {
                        ClearAssignedRootsAndUpdateAliases(stmt, state, aliases)
                    }
                }
                CollectConditionNonNullAssignments(
                    spill.Value,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case managedRef is BoundManagedReferenceExpression {
                CollectConditionNonNullAssignments(
                    managedRef.Location,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case evtSub is BoundEventSubscriptionExpression {
                CollectConditionNonNullAssignments(
                    evtSub.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    evtSub.Handler,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case clrEvtSub is BoundClrEventSubscriptionExpression {
                CollectConditionNonNullAssignments(
                    clrEvtSub.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
                CollectConditionNonNullAssignments(
                    clrEvtSub.Handler,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case methodGroup is BoundMethodGroupExpression {
                CollectConditionNonNullAssignments(
                    methodGroup.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case clrMethodGroup is BoundClrMethodGroupExpression {
                CollectConditionNonNullAssignments(
                    clrMethodGroup.Receiver,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case throwExpr is BoundThrowExpression {
                CollectConditionNonNullAssignments(
                    throwExpr.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
            case block is BoundBlockExpression {
                for stmt in block.Statements {
                    if stmt is BoundExpressionStatement exprStmt {
                        CollectConditionNonNullAssignments(
                            exprStmt.Expression,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    } else if stmt is BoundVariableDeclaration varDecl && varDecl.Initializer != nil {
                        CollectConditionNonNullAssignments(
                            varDecl.Initializer,
                            state,
                            aliases,
                            processed,
                            exitAliases,
                            includeNullableNullCoalescing
                        )
                    } else {
                        ClearAssignedRootsAndUpdateAliases(stmt, state, aliases)
                    }
                }
                CollectConditionNonNullAssignments(
                    block.Expression,
                    state,
                    aliases,
                    processed,
                    exitAliases,
                    includeNullableNullCoalescing
                )
            }
        }
        let nextAliases = ApplyExpressionEffects(node, state, aliases, processed, exitAliases)
        aliases.Clear()
        aliases.UnionWith(nextAliases)
        if node is BoundAssignmentExpression assigned &&
            TryClassifyNonNullAssignment(assigned, out var variable, out var type, includeNonNullableStorage: true) {
            state[AccessPath.ForVariable(variable!!)] = type!!
        } else if TryExtractNullCoalescingAssignmentFromExpression(node, out var ncaAssign) && ncaAssign != nil {
            if !ncaAssign.Variable.Type.IsStatedNullable {
                let path = AccessPath.ForVariable(ncaAssign.Variable)
                if DischargesNullableWidening(node, path, NullableTypeSymbol.Get(ncaAssign.Variable.Type)) {
                    state[path] = ncaAssign.Variable.Type
                }
            } else if includeNullableNullCoalescing &&
                TryClassifyNonNullAssignment(ncaAssign, out var ncaVar, out var ncaUnderlying) &&
                ncaVar != nil &&
                ncaUnderlying != nil {
                state[AccessPath.ForVariable(ncaVar)] = ncaUnderlying
            }
        } else if node is BoundCallOperationExpression callOp {
            for child in callOp.ChildNodes {
                if child is BoundAddressOfExpression{IsReadOnly: false, Operand: BoundVariableExpression outVar} &&
                    !outVar.Variable.Type.IsStatedNullable {
                    let path = AccessPath.ForVariable(outVar.Variable)
                    if DischargesNullableWidening(node, path, NullableTypeSymbol.Get(outVar.Variable.Type)) {
                        state[path] = outVar.Variable.Type
                    }
                }
            }
        }
        processed.Add(node)
        exitAliases[node] = HashSet[VariableSymbol](aliases)
    }

    // ADR-0208 R18 (#5545 shape 5): removes from [`state`](paramref) the facts of an earlier operand that the later
    // operand [`operand`](paramref) can invalidate. A stable member path's members are immutable, so only a write or
    // unknown write that can replace its root removes it.
    private func ClearOperandFacts(
        operand BoundExpression,
        state Dictionary[AccessPath, TypeSymbol],
        callableAliases IReadOnlyCollection[VariableSymbol]
    ) {
        if state.Count == 0 {
            return
        }
        let operandSyntax = operand.Syntax
        if operandSyntax != nil {
            EnsureClosureAssignedNames(operandSyntax)
        }
        let collector = NewCollector(nil, callableAliases)
        collector.VisitExpression(operand)
        let filterWrites = if operandSyntax != nil && (collector.MayMutateMemberPaths || collector.ContainsTry) {
            let filters = CollectCatchFiltersAbove(operandSyntax)
            if filters.Count > 0 {
                CollectEnclosingFilterWrites(filters)
            } else {
                default(List[(TryBlock SyntaxNode?, Names HashSet[string])]?)
            }
        } else {
            default(List[(TryBlock SyntaxNode?, Names HashSet[string])]?)
        }
        let syntaxMutatesMembers = operandSyntax != nil && SyntaxMayMutateMemberPaths(operandSyntax)
        for entry in state.ToArray() {
            let path = entry.Key
            let rootPath = AccessPath.ForVariable(path.Root)
            if filterWrites != nil &&
                (
                    FilterWritesVariable(filterWrites, path.Root) ||
                        MayBeMutatedByUnknownCallable(
                            if path.HasMembers &&
                                !IsExternalStorageAlias(path.Root) &&
                                HasSeparateMemberPathLinks(path) {
                                rootPath
                            } else {
                                path
                            }
                        )
                ) {
                state.Remove(path)
                continue
            }
            if path.HasMembers && !IsExternalStorageAlias(path.Root) {
                if OperandKillsStableMemberPath(collector, path, syntaxMutatesMembers) {
                    state.Remove(path)
                }
                continue
            }
            if MayBeMutatedByUnknownWrite(collector, path) ||
                collector.MayMutateGlobalRoot(path.Root, entry.Value) ||
                DropsOnMemberMutation(
                    path,
                    syntaxMutatesMembers || collector.MayMutateMemberPaths || collector.ByReferenceWritesReach(path),
                    collector.MayWriteStorageOf(path)
                ) ||
                collector.InvalidatesNarrowing(path.Root, entry.Value) ||
                collector.Roots.Contains(path.Root) {
                state.Remove(path)
            }
        }
    }

    // ADR-0208 R5, R12, R20 and R21 (#5832, #5843): the one rule for a fact on a member path whose root names no
    // external storage, at an operand of a condition. Its links are stable, so a call replaces the fact only by
    // replacing the root or when a link is declared in a type with explicit or unknown layout, where another field can
    // share the link's storage. A member write that is not separate (a type with explicit layout, an imported type, a
    // `let` link, an index, indirect or imported write: `HasMemberStorageWrite`) or a separate write through another
    // by-reference root (`ByReferenceWritesReach`) can store into a link, as in a statement (`StatementKillsPath`).
    internal func OperandKillsStableMemberPath(
        collector AssignedRootsCollector,
        path AccessPath,
        syntaxMutatesMembers bool
    ) bool {
        let rootPath = AccessPath.ForVariable(path.Root)
        return collector.AssignsRoot(path.Root) ||
            collector.HasMemberStorageWrite ||
            collector.ByReferenceWritesReach(path) ||
            MayBeMutatedByUnknownWrite(collector, rootPath) ||
            (
                (syntaxMutatesMembers || collector.MayMutateMemberPaths) &&
                    (MayBeMutatedByUnknownCallable(rootPath) || !HasSeparateMemberPathLinks(path))
            )
    }

    // An unknown callable can reach a member path, a global or an implicit
    // member, a by-reference parameter or local, and a plain local or
    // parameter only when some closure of the enclosing function assigns it.
    // Treating every mutable local as mutable dropped the narrowing of
    // unrelated locals after any call to a local lambda.
    private func MayBeMutatedByUnknownCallable(path AccessPath) bool -> path.HasMembers ||
        (
            (!path.Root.IsReadOnly || IsByReferenceRoot(path.Root)) &&
                (
                    path.Root is not(LocalVariableSymbol or ParameterSymbol) ||
                        IsByReferenceRoot(path.Root) ||
                        binderCtx.MayBeAssignedByClosure(path.Root)
                )
        )

    private func MayBeMutatedByUnknownWrite(mutations AssignedRootsCollector, path AccessPath) bool ->
    MayBeMutatedByUnknownWrite(mutations.MayMutateAnyRoot, mutations.MayMutateAnyRootViaPointer, path) ||
        (mutations.MayRunEscapedClosureOn(path.Root) && MayBeMutatedByEscapedClosure(path.Root))

    // ADR-0208 R15 (#5237): a node that runs source code can run a closure that escaped and assigns [`root`](paramref),
    // or the plain variable that a `ref` local names. A by-reference parameter keeps its fact (amendment A3).
    private func MayBeMutatedByEscapedClosure(root VariableSymbol) bool {
        // The common case: no closure of the function assigns anything.
        if binderCtx.HasNoClosureAssignedNames() {
            return false
        }
        // A plain variable is its own chain; only a `ref` local needs the alias walk.
        if root is not LocalVariableSymbol{RefKind: not RefKind.None} {
            return NarrowingState.OwnsClosureWritableStorage(root) && binderCtx.MayBeAssignedByClosure(root)
        }
        for member in AliasChain(root) {
            if NarrowingState.OwnsClosureWritableStorage(member) && binderCtx.MayBeAssignedByClosure(member) {
                return true
            }
        }
        return false
    }

    // ADR-0208 R15 (#5482): whether a closure of the function may assign [`alias`](paramref) or the plain variable
    // that a `ref` local names. The exit state of a statement and the header of a construct ask this about the storage an alias names, like
    // MayBeMutatedByEscapedClosure does for a narrowing fact, not about the alias's own name.
    private func NamesClosureAssignedStorage(alias VariableSymbol) bool {
        if binderCtx.HasNoClosureAssignedNames() {
            return false
        }
        if binderCtx.MayBeAssignedByClosure(alias) {
            return true
        }
        return alias is LocalVariableSymbol{RefKind: not RefKind.None} && MayBeMutatedByEscapedClosure(alias)
    }

    // The same decision from the two flags, for the region walker of ADR-0213 (slice L0).
    private func MayBeMutatedByUnknownWrite(mayMutateAnyRoot bool, viaPointer bool, path AccessPath) bool -> (
        viaPointer && (path.HasMembers || !path.Root.IsReadOnly || IsByReferenceRoot(path.Root))
    ) ||
        (mayMutateAnyRoot && MayBeMutatedByUnknownCallable(path))

    // Binding a header expression (an `if` condition, a switch discriminant or
    // guard, a catch filter) never runs the post-statement alias update, but
    // the expression can create or invoke a closure that reassigns a callable
    // alias before the nested bodies are bound. Fold its effects into the alias
    // state now: an alias the header assigns, or that an unknown callable in the
    // header can assign, is no longer known to be external (fail-safe).
    private func ApplyHeaderCallableEffects(header BoundExpression?) HashSet[VariableSymbol]? {
        if header == nil || externalCallableAliases.Count == 0 {
            return nil
        }
        let before = HashSet[VariableSymbol](externalCallableAliases)
        RemoveHeaderAffectedAliases(externalCallableAliases, header)
        SyncExpressionCallableAliasesNow()
        before.ExceptWith(externalCallableAliases)
        return before
    }

    // The one header rule: an alias that [`header`](paramref) assigns, or that an unknown callable in it can assign,
    // is no longer known to be external.
    private func RemoveHeaderAffectedAliases(aliases HashSet[VariableSymbol], header BoundExpression) {
        aliases.IntersectWith(AliasesAfter(header, aliases, header.Syntax))
    }

    /// ADR-0208 R9, R10, R11, R12, R14, R15 (#5637, #5238): applies the narrowing and callable-alias effects
    /// of [`operand`](paramref) before a later operand of the same expression is bound.
    internal func ApplySubExpressionNarrowingEffects(
        syntax SyntaxNode?,
        operand BoundExpression?,
        entryAliases HashSet[VariableSymbol]? = nil
    ) {
        if operand == nil {
            return
        }
        if syntax != nil &&
            deferredArgumentSnapshots.Count > 0 &&
            (verifyingArgumentSyntaxes.Count == 0 || !verifyingArgumentSyntaxes.Contains(syntax)) &&
            deferredArgumentSnapshots.ContainsKey(syntax) {
            initialArgumentBySyntax[syntax] = operand
            syntaxByTrackedArgument[operand] = syntax
        }
        let expression = if syntax != nil &&
            preConvertedEffectsBySyntax.Count > 0 &&
            preConvertedEffectsBySyntax.TryGetValue(syntax, out var preConverted) {
            preConverted
        } else {
            operand
        }
        ApplySubExpressionNarrowingEffectsCore(syntax, expression, entryAliases)
    }

    private func ApplySubExpressionNarrowingEffectsCore(
        syntax SyntaxNode?,
        operand BoundExpression?,
        entryAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        if operand == nil {
            return
        }
        var expression = operand
        while true {
            if expression is BoundAddressOfExpression address {
                expression = address.Operand
                continue
            }
            if expression is BoundConversionExpression conv && conv.Syntax is not CallExpressionSyntax {
                expression = conv.Expression
                continue
            }
            break
        }
        if expression is BoundConditionalAddressExpression conditionalAddress {
            ApplySubExpressionNarrowingEffectsCore(syntax, conditionalAddress.Condition)
            let postCondition = CaptureNarrowingBindSnapshot()
            ApplySubExpressionNarrowingEffectsCore(syntax, conditionalAddress.WhenTrueOperand)
            let afterTrue = CaptureNarrowingBindSnapshot()
            RestoreNarrowingBindSnapshot(postCondition)
            ApplySubExpressionNarrowingEffectsCore(syntax, conditionalAddress.WhenFalseOperand)
            let afterFalse = CaptureNarrowingBindSnapshot()
            JoinBranchNarrowingSnapshots(
                conditionalAddress.WhenTrueOperand.Type,
                afterTrue,
                conditionalAddress.WhenFalseOperand.Type,
                afterFalse
            )
            return
        }
        if fullyAppliedSubExpressions.Count > 0 && fullyAppliedSubExpressions.Contains(expression) {
            if fullyAppliedExitAliases.Count > 0 &&
                fullyAppliedExitAliases.TryGetValue(expression, out var exitAliases) {
                externalCallableAliases.Clear()
                externalCallableAliases.UnionWith(exitAliases)
                SyncExpressionCallableAliasesNow()
            }
            return
        }
        if expression is BoundConditionalExpression conditionalExpr {
            ApplySubExpressionNarrowingEffectsCore(
                conditionalExpr.Condition.Syntax ?? syntax,
                conditionalExpr.Condition
            )
            let postCondition = CaptureNarrowingBindSnapshot()
            if conditionalExpr.WhenTrue.Type != TypeSymbol.Never {
                ApplySubExpressionNarrowingEffectsCore(
                    conditionalExpr.WhenTrue.Syntax ?? syntax,
                    conditionalExpr.WhenTrue
                )
            }
            let afterTrue = CaptureNarrowingBindSnapshot()
            RestoreNarrowingBindSnapshot(postCondition)
            if conditionalExpr.WhenFalse.Type != TypeSymbol.Never {
                ApplySubExpressionNarrowingEffectsCore(
                    conditionalExpr.WhenFalse.Syntax ?? syntax,
                    conditionalExpr.WhenFalse
                )
            }
            let afterFalse = CaptureNarrowingBindSnapshot()
            JoinBranchNarrowingSnapshots(
                conditionalExpr.WhenTrue.Type,
                afterTrue,
                conditionalExpr.WhenFalse.Type,
                afterFalse
            )
            if fullyAppliedSubExpressions.Add(conditionalExpr) {
                fullyAppliedSubExpressionsLog.Add(conditionalExpr)
                fullyAppliedExitAliases[conditionalExpr] = SnapshotAliasCollection(externalCallableAliases)
            }
            return
        }
        if expression is BoundBinaryExpression binExpr &&
            appliedBinaryLefts.Count > 0 &&
            appliedBinaryLefts.Contains(binExpr) {
            binaryRightEntryAliases.TryGetValue(binExpr, out var rightAliases)
            ApplySubExpressionNarrowingEffectsCore(binExpr.Right.Syntax, binExpr.Right, rightAliases)
            if BinaryEqualityRunsUserCode(binExpr) {
                let eqAnchor = syntax ?? binExpr.Syntax ?? FindSyntaxAnchor(binExpr)
                if eqAnchor != nil && (HasAnyActiveNarrowings() || externalCallableAliases.Count > 0) {
                    let dummyEq = BoundBinaryExpression(
                        binExpr.Syntax,
                        BoundDefaultExpression(binExpr.Syntax, binExpr.Left.Type),
                        binExpr.Op,
                        BoundDefaultExpression(binExpr.Syntax, binExpr.Right.Type),
                        binExpr.IsChecked
                    )
                    let eqAliasesAtEntry = externalCallableAliases.ToArray()
                    let eqStmt = BoundExpressionStatement(eqAnchor, dummyEq)
                    InvalidateNarrowingsForAssignedVariables(eqAnchor, eqStmt)
                    UpdateExternalCallableAliases(eqStmt, eqAliasesAtEntry)
                }
            }
            if fullyAppliedSubExpressions.Add(binExpr) {
                fullyAppliedSubExpressionsLog.Add(binExpr)
                fullyAppliedExitAliases[binExpr] = SnapshotAliasCollection(externalCallableAliases)
            }
            return
        }
        var effectiveEntryAliases = entryAliases
        if effectiveEntryAliases == nil &&
            expressionEntryAliases.Count > 0 &&
            expressionEntryAliases.TryGetValue(expression, out var recordedEntry) {
            effectiveEntryAliases = recordedEntry
        }
        if effectiveEntryAliases != nil {
            externalCallableAliases.Clear()
            externalCallableAliases.UnionWith(effectiveEntryAliases)
            SyncExpressionCallableAliasesNow()
        }
        if !HasAnyActiveNarrowings() &&
            externalCallableAliases.Count == 0 &&
            expression is not BoundAssignmentExpression &&
            expression is not BoundBlockExpression &&
            expression.Syntax is not NullCoalescingAssignmentExpressionSyntax {
            if !hasEverHadExternalCallableAliases && IsPureLeafExpression(expression) {
                return
            }
            if expression is not BoundErrorExpression && fullyAppliedSubExpressions.Add(expression) {
                fullyAppliedSubExpressionsLog.Add(expression)
                fullyAppliedExitAliases[expression] = SnapshotAliasCollection(externalCallableAliases)
            }
            return
        }
        if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(expression, out var branchySyntax) &&
            branchySyntax != nil &&
            ExpressionBinder.IsTargetDependentBlockArgumentSyntax(branchySyntax) {
            ApplyDeferredBlockArgumentNarrowingEffects(branchySyntax)
            return
        }
        let anchor = syntax ?? expression.Syntax ?? FindSyntaxAnchor(expression)
        if anchor == nil || ExpressionHasNoNarrowingEffects(expression, anchor) {
            if expression is not BoundErrorExpression && fullyAppliedSubExpressions.Add(expression) {
                fullyAppliedSubExpressionsLog.Add(expression)
                fullyAppliedExitAliases[expression] = SnapshotAliasCollection(externalCallableAliases)
            }
            return
        }
        let aliasesAtEntry = externalCallableAliases.ToArray()
        let statement = BoundExpressionStatement(anchor, expression)
        InvalidateNarrowingsForAssignedVariables(anchor, statement)
        UpdateExternalCallableAliases(statement, aliasesAtEntry)
        if binderCtx.NarrowedVariables.Count > 0 &&
            TryClassifyNullCoalescingExpressionNonNullAssignments(expression, aliasesAtEntry) is {} ncaNarrowed {
            let topFrame = binderCtx.NarrowedVariables[binderCtx.NarrowedVariables.Count - 1]
            for kv in ncaNarrowed {
                SetPersistentNarrowing(topFrame, kv.Key, kv.Value)
            }
        }
        if expression is not BoundErrorExpression && fullyAppliedSubExpressions.Add(expression) {
            fullyAppliedSubExpressionsLog.Add(expression)
            fullyAppliedExitAliases[expression] = SnapshotAliasCollection(externalCallableAliases)
        }
    }

    private func FindSyntaxAnchor(node BoundExpression?) SyntaxNode? -> switch node {
        case nil: nil
        case nonNull is BoundExpression when nonNull.Syntax != nil: nonNull.Syntax
        case propAccess is BoundPropertyAccessExpression: FindSyntaxAnchor(propAccess.Receiver)
        case fieldAccess is BoundFieldAccessExpression: FindSyntaxAnchor(fieldAccess.Receiver)
        case clrProp is BoundClrPropertyAccessExpression: FindSyntaxAnchor(clrProp.Receiver)
        case clrIndex is BoundClrIndexExpression: FindSyntaxAnchor(clrIndex.Target)
        case index is BoundIndexExpression: FindSyntaxAnchor(index.Target)
        case conv is BoundConversionExpression: FindSyntaxAnchor(conv.Expression)
        case unary is BoundUnaryExpression: FindSyntaxAnchor(unary.Operand)
        case binary is BoundBinaryExpression: FindSyntaxAnchor(binary.Left) ?? FindSyntaxAnchor(binary.Right)
        case instCall is BoundUserInstanceCallExpression: FindSyntaxAnchor(instCall.Receiver)
        case impInstCall is BoundImportedInstanceCallExpression: FindSyntaxAnchor(impInstCall.Receiver)
        case cond is BoundConditionalExpression: FindSyntaxAnchor(cond.Condition) ??
            FindSyntaxAnchor(cond.WhenTrue) ??
            FindSyntaxAnchor(cond.WhenFalse)
        case condAddr is BoundConditionalAddressExpression: FindSyntaxAnchor(condAddr.Condition) ??
            FindSyntaxAnchor(condAddr.WhenTrueOperand) ??
            FindSyntaxAnchor(condAddr.WhenFalseOperand)
        case switchExpr is BoundSwitchExpression: FindSwitchSyntaxAnchor(switchExpr)
        case spill is BoundSpillSequenceExpression: FindSyntaxAnchor(spill.Value)
        case addr is BoundAddressOfExpression: FindSyntaxAnchor(addr.Operand)
        case deref is BoundDereferenceExpression: FindSyntaxAnchor(deref.Operand)
        case managedRef is BoundManagedReferenceExpression: FindSyntaxAnchor(managedRef.Location)
        default: nil
    }

    private func FindSwitchSyntaxAnchor(switchExpr BoundSwitchExpression) SyntaxNode? {
        var anchor = FindSyntaxAnchor(switchExpr.Discriminant)
        if anchor == nil {
            for arm in switchExpr.Arms {
                anchor = arm.Syntax ?? FindSyntaxAnchor(arm.Guard) ?? FindSyntaxAnchor(arm.Result)
                if anchor != nil {
                    break
                }
            }
        }
        var current = anchor
        while current != nil {
            if current is SwitchExpressionSyntax {
                return current
            }
            current = current.Parent
        }
        return anchor
    }

    private func ApplyDeferredBlockArgumentNarrowingEffects(syntax ExpressionSyntax) {
        var current = syntax
        while current is ParenthesizedExpressionSyntax paren {
            current = paren.Expression
        }
        if current is BlockExpressionSyntax block {
            let diagMark = Diagnostics.Count
            $scope = BoundScope($scope)
            try {
                if !block.Statements.IsDefaultOrEmpty {
                    let _ = BindStatementList(
                        block.Statements,
                        trailingStatement: nil,
                        trailingSyntax: nil,
                        enclosingBlock: block
                    )
                }
                if block.Expression != nil {
                    ApplyDeferredBlockArgumentNarrowingEffects(block.Expression)
                }
            } finally {
                $scope = $scope.Pop()
                Diagnostics.TruncateTo(diagMark)
            }
            return
        }
        if current is ConditionalExpressionSyntax conditional {
            ApplyDeferredBlockArgumentNarrowingEffects(conditional.Condition)
            let postCond = CaptureNarrowingBindSnapshot()
            ApplyDeferredBlockArgumentNarrowingEffects(conditional.WhenTrue)
            let afterTrue = CaptureNarrowingBindSnapshot()
            RestoreNarrowingBindSnapshot(postCond)
            ApplyDeferredBlockArgumentNarrowingEffects(conditional.WhenFalse)
            let afterFalse = CaptureNarrowingBindSnapshot()
            JoinBranchNarrowingSnapshots(nil, afterTrue, nil, afterFalse)
            return
        }
        if current is IfExpressionSyntax ifExpr {
            let diagMark = Diagnostics.Count
            $scope = BoundScope($scope)
            try {
                if ifExpr.Initializer is {} initStmt {
                    let _ = BindStatementList(
                        ImmutableArray.Create(initStmt),
                        trailingStatement: nil,
                        trailingSyntax: nil
                    )
                }
                ApplyDeferredBlockArgumentNarrowingEffects(ifExpr.Condition)
                let postCond = CaptureNarrowingBindSnapshot()
                ApplyDeferredBlockArgumentNarrowingEffects(ifExpr.ThenBlock)
                let afterTrue = CaptureNarrowingBindSnapshot()
                RestoreNarrowingBindSnapshot(postCond)
                if ifExpr.ElseExpression != nil {
                    ApplyDeferredBlockArgumentNarrowingEffects(ifExpr.ElseExpression)
                }
                let afterFalse = CaptureNarrowingBindSnapshot()
                JoinBranchNarrowingSnapshots(nil, afterTrue, nil, afterFalse)
            } finally {
                $scope = $scope.Pop()
                Diagnostics.TruncateTo(diagMark)
            }
            return
        }
        if current is IfLetExpressionSyntax ifLetExpr {
            let diagMark = Diagnostics.Count
            $scope = BoundScope($scope)
            try {
                for binding in ifLetExpr.Bindings {
                    ApplyDeferredBlockArgumentNarrowingEffects(binding.Initializer)
                    var initExpr = bindExpression(binding.Initializer, false)
                    if binding.TypeClause != nil &&
                        bindTypeClause(binding.TypeClause) is {} declaredType &&
                        initExpr is not BoundErrorExpression {
                        let declaredUnderlying = if declaredType.TryGetStatedNullableUnderlying(out var declNullable) {
                            declNullable
                        } else {
                            declaredType
                        }
                        initExpr = conversions.BindConversion(
                            binding.Initializer.Location,
                            initExpr,
                            NullableTypeSymbol.Get(declaredUnderlying)
                        )
                        ApplySubExpressionNarrowingEffects(binding.Initializer, initExpr)
                    }
                    let valueType = if initExpr.Type.TryGetStatedNullableUnderlying(out var initNullable) {
                        initNullable
                    } else {
                        initExpr.Type
                    }
                    if !IsDiscard(binding.Identifier) {
                        let local = LocalVariableSymbol(binding.Identifier.ValueText, true, valueType)
                        $scope.TryDeclareVariable(local)
                    }
                }
                if ifLetExpr.Guard != nil {
                    ApplyDeferredBlockArgumentNarrowingEffects(ifLetExpr.Guard)
                }
                let postHeader = CaptureNarrowingBindSnapshot()
                ApplyDeferredBlockArgumentNarrowingEffects(ifLetExpr.ThenBlock)
                let afterTrue = CaptureNarrowingBindSnapshot()
                RestoreNarrowingBindSnapshot(postHeader)
                if ifLetExpr.ElseExpression != nil {
                    ApplyDeferredBlockArgumentNarrowingEffects(ifLetExpr.ElseExpression)
                }
                let afterFalse = CaptureNarrowingBindSnapshot()
                JoinBranchNarrowingSnapshots(nil, afterTrue, nil, afterFalse)
            } finally {
                $scope = $scope.Pop()
                Diagnostics.TruncateTo(diagMark)
            }
            return
        }
        if current is SwitchExpressionSyntax switchExpr {
            let diagMark = Diagnostics.Count
            try {
                let discriminant = bindExpression(switchExpr.Expression, false)
                ApplyConditionEffectsAndHeaderAliases(switchExpr.Expression, discriminant)
                let armExitSnapshots = List[NarrowingBindSnapshot](switchExpr.Arms.Length)
                var hasDefault = false
                for arm in switchExpr.Arms {
                    $scope = BoundScope($scope)
                    try {
                        if arm.IsDefault {
                            hasDefault = true
                        } else if arm.Value is {} armValue {
                            if discriminant.Type != TypeSymbol.Error {
                                let header = BindSwitchArmHeader(
                                    armValue,
                                    arm.Guard,
                                    discriminant,
                                    discriminantStale: false
                                )
                                if header.Pattern is BoundDiscardPattern && arm.Guard == nil {
                                    hasDefault = true
                                }
                            } else if arm.Guard != nil {
                                ApplyDeferredBlockArgumentNarrowingEffects(arm.Guard)
                            }
                        }
                        let postHeader = CaptureNarrowingBindSnapshot()
                        ApplyDeferredBlockArgumentNarrowingEffects(arm.Result)
                        armExitSnapshots.Add(CaptureNarrowingBindSnapshot())
                        RestoreNarrowingBindSnapshot(postHeader)
                    } finally {
                        $scope = $scope.Pop()
                    }
                }
                if armExitSnapshots.Count > 0 {
                    let fallthroughNoMatch = CaptureNarrowingBindSnapshot()
                    RestoreNarrowingBindSnapshot(armExitSnapshots[0])
                    for var i = 1; i < armExitSnapshots.Count; i++ {
                        IntersectNarrowingWithSnapshot(armExitSnapshots[i])
                    }
                    if !hasDefault &&
                        (
                            discriminant.Type == TypeSymbol.Error ||
                                !ExhaustivenessAnalyzer.IsExhaustiveDiscriminant(discriminant.Type)
                        ) {
                        IntersectNarrowingWithSnapshot(fallthroughNoMatch)
                    }
                }
            } finally {
                Diagnostics.TruncateTo(diagMark)
            }
            return
        }
        if current is BinaryExpressionSyntax binaryExpr {
            ApplyDeferredBlockArgumentNarrowingEffects(binaryExpr.Left)
            ApplyDeferredBlockArgumentNarrowingEffects(binaryExpr.Right)
            return
        }
        if !ExpressionBinder.IsTargetDependentExpressionSyntax(current) {
            let diagMark = Diagnostics.Count
            try {
                let bound = bindExpression(current, false)
                ApplySubExpressionNarrowingEffects(current, bound)
            } finally {
                Diagnostics.TruncateTo(diagMark)
            }
        }
    }

    private func IsPatternContainerSyntax(syntax SyntaxNode) bool ->
    syntax is PropertyPatternFieldSyntax ||
        syntax is PropertyPatternSyntax ||
        syntax is ListPatternSyntax ||
        syntax is BinaryPatternSyntax

    internal func VerifyCallArgumentsAfterConversions(
        arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        boundCall BoundExpression?,
        rebindCall(() -> BoundExpression)? = nil
    ) BoundExpression? {
        if arguments.Count < 2 ||
            boundCall == nil ||
            boundCall is BoundErrorExpression ||
            initialArgumentBySyntax.Count == 0 ||
            (
                verifyingArgumentSyntaxes.Count > 0 &&
                    verifyingArgumentSyntaxes.Contains(OverloadResolver.UnwrapNamedArgumentValue(arguments[0]))
            ) {
            return boundCall
        }
        var targetSyntaxes HashSet[SyntaxNode]? = nil
        for var i = 0; i < arguments.Count; i++ {
            let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[i])
            if initialArgumentBySyntax.ContainsKey(argSyntax) {
                if targetSyntaxes == nil {
                    targetSyntaxes = HashSet[SyntaxNode]()
                }
                targetSyntaxes.Add(argSyntax)
            }
        }
        if targetSyntaxes == nil || targetSyntaxes.Count == 0 {
            return boundCall
        }
        let finalBySyntax = Dictionary[SyntaxNode, BoundExpression]()
        CollectFinalArgumentsByOriginSyntax(boundCall, targetSyntaxes, finalBySyntax)
        var firstChanged = -1
        for var i = 0; i < arguments.Count - 1; i++ {
            let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[i])
            if initialArgumentBySyntax.TryGetValue(argSyntax, out var initial) &&
                finalBySyntax.TryGetValue(argSyntax, out var finalArg) &&
                ConversionAddedNarrowingEffects(initial, finalArg, argSyntax) {
                firstChanged = i
                break
            }
        }
        if firstChanged < 0 {
            return boundCall
        }
        let firstSyntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[firstChanged])
        if !deferredArgumentSnapshots.TryGetValue(firstSyntax, out var snapshotAtFirst) {
            return boundCall
        }
        for var i = 0; i < arguments.Count; i++ {
            initialArgumentBySyntax.Remove(OverloadResolver.UnwrapNamedArgumentValue(arguments[i]))
        }
        let addedVerifying = List[SyntaxNode](arguments.Count)
        for var i = 0; i < arguments.Count; i++ {
            let unwrapped = OverloadResolver.UnwrapNamedArgumentValue(arguments[i])
            if verifyingArgumentSyntaxes.Add(unwrapped) {
                addedVerifying.Add(unwrapped)
            }
        }
        try {
            let arg0Syntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[0])
            if rebindCall != nil && deferredArgumentSnapshots.TryGetValue(arg0Syntax, out var snapshotAtZero) {
                for var i = 0; i < arguments.Count; i++ {
                    let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[i])
                    if finalBySyntax.TryGetValue(argSyntax, out var finalArg) {
                        preConvertedEffectsBySyntax[argSyntax] = finalArg
                    }
                }
                try {
                    for var j = 0; j < arguments.Count; j++ {
                        $scope.RemoveVariablesDeclaredInSpan(arguments[j].SyntaxTree, arguments[j].Span)
                        let _ = Diagnostics.ReplaceDiagnosticsIn(arguments[j].Location, () -> 0)
                    }
                    RestoreNarrowingBindSnapshot(snapshotAtZero)
                    return rebindCall()
                } finally {
                    for var i = 0; i < arguments.Count; i++ {
                        preConvertedEffectsBySyntax.Remove(OverloadResolver.UnwrapNamedArgumentValue(arguments[i]))
                    }
                }
            }
            let replacements = Dictionary[BoundExpression, BoundExpression](ReferenceEqualityComparer.Instance)
            RestoreNarrowingBindSnapshot(snapshotAtFirst)
            ApplySubExpressionNarrowingEffects(firstSyntax, finalBySyntax[firstSyntax])
            for var j = firstChanged + 1; j < arguments.Count; j++ {
                let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(arguments[j])
                if argSyntax is not RefArgumentExpressionSyntax{IsInlineDeclaration: true} {
                    $scope.RemoveVariablesDeclaredInSpan(arguments[j].SyntaxTree, arguments[j].Span)
                }
                var finalArg BoundExpression? = nil
                if !finalBySyntax.TryGetValue(argSyntax, out finalArg) {
                    initialArgumentBySyntax.TryGetValue(argSyntax, out finalArg)
                }
                if argSyntax is RefArgumentExpressionSyntax refArg {
                    if !refArg.IsInlineDeclaration && bindRefArgumentExpression != nil {
                        let reboundRef = Diagnostics.ReplaceDiagnosticsIn(
                            refArg.Location,
                            () -> bindRefArgumentExpression!!(refArg)
                        )
                        if finalArg is BoundAddressOfExpression finalAddr &&
                            reboundRef is BoundAddressOfExpression reboundAddr &&
                            !object.ReferenceEquals(reboundAddr.Operand, finalAddr.Operand) {
                            let rebuiltAddr = finalAddr.Update(reboundAddr.Operand)
                            replacements[finalAddr] = rebuiltAddr
                            finalArg = rebuiltAddr
                        } else if finalArg is BoundConditionalAddressExpression finalCondAddr &&
                            reboundRef is BoundConditionalAddressExpression {
                            replacements[finalCondAddr] = reboundRef
                            finalArg = reboundRef
                        }
                    }
                    if finalArg != nil {
                        ApplySubExpressionNarrowingEffects(argSyntax, finalArg)
                    }
                    continue
                }
                if argSyntax is LambdaExpressionSyntax {
                    if finalArg != nil {
                        ApplySubExpressionNarrowingEffects(argSyntax, finalArg)
                    }
                    continue
                }
                let targetType = finalArg?.Type
                let hasUsableTarget = targetType != nil &&
                    targetType != TypeSymbol.Error &&
                    targetType != TypeSymbol.Void &&
                    !TypeSymbol.ContainsTypeParameter(targetType)
                let convertedRebound = Diagnostics.ReplaceDiagnosticsIn(
                    argSyntax.Location,
                    () -> {
                        let rebound = if (
                            ExpressionBinder.IsTargetTypedBranchyArgumentSyntax(argSyntax) ||
                                ExpressionBinder.IsTargetDependentExpressionSyntax(argSyntax)
                        ) &&
                            hasUsableTarget {
                            bindExpressionWithTargetType(argSyntax, targetType!!)
                        } else {
                            bindExpression(argSyntax, false)
                        }
                        if rebound is not BoundErrorExpression && hasUsableTarget && rebound.Type != targetType {
                            return conversions.BindConversion(argSyntax.Location, rebound, targetType)
                        }
                        return rebound
                    }
                )
                if finalArg != nil && !object.ReferenceEquals(convertedRebound, finalArg) {
                    replacements[finalArg] = convertedRebound
                }
                ApplySubExpressionNarrowingEffects(argSyntax, convertedRebound)
            }
            if replacements.Count > 0 {
                return ReplaceCallArgumentRewriter(replacements).RewriteExpression(boundCall)
            }
            return boundCall
        } finally {
            for added in addedVerifying {
                verifyingArgumentSyntaxes.Remove(added)
            }
        }
    }

    private sealed class ReplaceCallArgumentRewriter : BoundTreeRewriter {
        private let replacements Dictionary[BoundExpression, BoundExpression]

        init(replacements Dictionary[BoundExpression, BoundExpression]) {
            this.replacements = replacements
        }

        open override func RewriteExpression(node BoundExpression) BoundExpression {
            if replacements.TryGetValue(node, out var replacement) {
                return replacement
            }
            return base.RewriteExpression(node)
        }
    }

    private func ConversionAddedNarrowingEffects(
        initial BoundExpression,
        finalArg BoundExpression,
        argSyntax SyntaxNode
    ) bool {
        if object.ReferenceEquals(initial, finalArg) {
            return false
        }
        if finalArg is BoundClrConversionCallExpression {
            return true
        }
        if finalArg is BoundCallExpression && object.ReferenceEquals(finalArg.ImplicitConversionOperand, initial) {
            return true
        }
        if ContainsConversionWithNarrowingEffects(finalArg, argSyntax) &&
            !ContainsConversionWithNarrowingEffects(initial, argSyntax) {
            return true
        }
        if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(initial, out _) {
            return false
        }
        return ExpressionHasNoNarrowingEffects(initial, argSyntax) &&
            !ExpressionHasNoNarrowingEffects(finalArg, argSyntax)
    }

    private func ContainsConversionWithNarrowingEffects(node BoundExpression?, argSyntax SyntaxNode) bool {
        if node == nil {
            return false
        }
        if node is BoundClrConversionCallExpression {
            return !ExpressionHasNoNarrowingEffects(node, argSyntax)
        }
        if node is BoundCallExpression call && call.ImplicitConversionOperand != nil {
            return !ExpressionHasNoNarrowingEffects(call, argSyntax)
        }
        switch node {
            case conv is BoundConversionExpression {
                return ContainsConversionWithNarrowingEffects(conv.Expression, argSyntax)
            }
            case block is BoundBlockExpression {
                return ContainsConversionWithNarrowingEffects(block.Expression, argSyntax)
            }
            case cond is BoundConditionalExpression {
                return ContainsConversionWithNarrowingEffects(cond.WhenTrue, argSyntax) ||
                    ContainsConversionWithNarrowingEffects(cond.WhenFalse, argSyntax)
            }
            case sw is BoundSwitchExpression {
                for arm in sw.Arms {
                    if ContainsConversionWithNarrowingEffects(arm.Result, argSyntax) {
                        return true
                    }
                }
                return false
            }
            case bin is BoundBinaryExpression {
                return ContainsConversionWithNarrowingEffects(bin.Left, argSyntax) ||
                    ContainsConversionWithNarrowingEffects(bin.Right, argSyntax)
            }
            default {
                return false
            }
        }
    }

    private func CollectFinalArgumentsByOriginSyntax(
        node BoundExpression?,
        targetSyntaxes HashSet[SyntaxNode],
        finalBySyntax Dictionary[SyntaxNode, BoundExpression]
    ) {
        if node == nil {
            return
        }
        if syntaxByTrackedArgument.TryGetValue(node, out var originSyntax) && targetSyntaxes.Contains(originSyntax) {
            finalBySyntax[originSyntax] = node
            return
        }
        if node.ImplicitConversionOperand is {} convOperand &&
            syntaxByTrackedArgument.TryGetValue(convOperand, out var convOrigin) &&
            targetSyntaxes.Contains(convOrigin) {
            finalBySyntax[convOrigin] = node
            return
        }
        if node is BoundClrConversionCallExpression clrConv &&
            syntaxByTrackedArgument.TryGetValue(clrConv.Source, out var clrOrigin) &&
            targetSyntaxes.Contains(clrOrigin) {
            finalBySyntax[clrOrigin] = node
            return
        }
        switch node {
            case block is BoundBlockExpression {
                for stmt in block.Statements {
                    switch stmt {
                        case decl is BoundVariableDeclaration {
                            CollectFinalArgumentsByOriginSyntax(decl.Initializer, targetSyntaxes, finalBySyntax)
                        }
                        case exprStmt is BoundExpressionStatement {
                            CollectFinalArgumentsByOriginSyntax(exprStmt.Expression, targetSyntaxes, finalBySyntax)
                        }
                    }
                }
                CollectFinalArgumentsByOriginSyntax(block.Expression, targetSyntaxes, finalBySyntax)
            }
            case call is BoundCallExpression {
                for arg in call.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case instCall is BoundUserInstanceCallExpression {
                for arg in instCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case ctorCall is BoundConstructorCallExpression {
                for arg in ctorCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case structLit is BoundStructLiteralExpression {
                for init in structLit.Initializers {
                    CollectFinalArgumentsByOriginSyntax(init.Value, targetSyntaxes, finalBySyntax)
                }
            }
            case impCall is BoundImportedCallExpression {
                for arg in impCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case impInstCall is BoundImportedInstanceCallExpression {
                for arg in impInstCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case clrStaticCall is BoundClrStaticCallExpression {
                for arg in clrStaticCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case clrCtorCall is BoundClrConstructorCallExpression {
                for arg in clrCtorCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case indirectCall is BoundIndirectCallExpression {
                for arg in indirectCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case fnPtrCall is BoundFunctionPointerInvocationExpression {
                for arg in fnPtrCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case nullCond is BoundNullConditionalAccessExpression {
                CollectFinalArgumentsByOriginSyntax(nullCond.WhenNotNull, targetSyntaxes, finalBySyntax)
            }
            case cond is BoundConditionalExpression {
                CollectFinalArgumentsByOriginSyntax(cond.WhenTrue, targetSyntaxes, finalBySyntax)
                CollectFinalArgumentsByOriginSyntax(cond.WhenFalse, targetSyntaxes, finalBySyntax)
            }
            case constrainedCall is BoundConstrainedStaticCallExpression {
                for arg in constrainedCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case baseClassCall is BoundBaseClassCallExpression {
                for arg in baseClassCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case baseIfaceCall is BoundBaseInterfaceCallExpression {
                for arg in baseIfaceCall.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case arr is BoundArrayCreationExpression {
                for elem in arr.Elements {
                    CollectFinalArgumentsByOriginSyntax(elem, targetSyntaxes, finalBySyntax)
                }
            }
            case tupleLit is BoundTupleLiteralExpression {
                for elem in tupleLit.Elements {
                    CollectFinalArgumentsByOriginSyntax(elem, targetSyntaxes, finalBySyntax)
                }
            }
            case clrIndex is BoundClrIndexExpression {
                for arg in clrIndex.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case clrIndexAssign is BoundClrIndexAssignmentExpression {
                for arg in clrIndexAssign.Arguments {
                    CollectFinalArgumentsByOriginSyntax(arg, targetSyntaxes, finalBySyntax)
                }
            }
            case deref is BoundDereferenceExpression {
                CollectFinalArgumentsByOriginSyntax(deref.Operand, targetSyntaxes, finalBySyntax)
            }
            case conv is BoundConversionExpression {
                CollectFinalArgumentsByOriginSyntax(conv.Expression, targetSyntaxes, finalBySyntax)
            }
            case addr is BoundAddressOfExpression {
                CollectFinalArgumentsByOriginSyntax(addr.Operand, targetSyntaxes, finalBySyntax)
            }
            case condAddr is BoundConditionalAddressExpression {
                CollectFinalArgumentsByOriginSyntax(condAddr.Condition, targetSyntaxes, finalBySyntax)
                CollectFinalArgumentsByOriginSyntax(condAddr.WhenTrueOperand, targetSyntaxes, finalBySyntax)
                CollectFinalArgumentsByOriginSyntax(condAddr.WhenFalseOperand, targetSyntaxes, finalBySyntax)
            }
            case unary is BoundUnaryExpression {
                CollectFinalArgumentsByOriginSyntax(unary.Operand, targetSyntaxes, finalBySyntax)
            }
        }
    }

    private let knownEffectFreeExpressions HashSet[BoundExpression] = HashSet[BoundExpression](
        ReferenceEqualityComparer.Instance
    )

    private func ExpressionHasNoNarrowingEffects(node BoundExpression?, syntax SyntaxNode? = nil) bool {
        if node == nil {
            return true
        }
        if syntax is CallExpressionSyntax {
            return false
        }
        if node is BoundLiteralExpression ||
            node is BoundDefaultExpression ||
            node is BoundVariableExpression ||
            node is BoundTypeOfExpression ||
            node is BoundSizeOfExpression ||
            node is BoundUtf8StringExpression ||
            node is BoundFunctionLiteralExpression ||
            node is BoundFunctionPointerFromMethodExpression ||
            node is BoundErrorExpression {
            return true
        }
        if knownEffectFreeExpressions.Count > 0 && knownEffectFreeExpressions.Contains(node) {
            return true
        }
        let isEffectFree = switch node {
            case methodGroup is BoundMethodGroupExpression: ExpressionHasNoNarrowingEffects(methodGroup.Receiver)
            case clrMethodGroup is BoundClrMethodGroupExpression: ExpressionHasNoNarrowingEffects(
                clrMethodGroup.Receiver
            )
            case conversion is BoundConversionExpression: conversion.Syntax is not CallExpressionSyntax &&
                ExpressionHasNoNarrowingEffects(conversion.Expression)
            case unary is BoundUnaryExpression: ExpressionHasNoNarrowingEffects(unary.Operand)
            case binary is BoundBinaryExpression: !BinaryEqualityRunsUserCode(binary) &&
                ExpressionHasNoNarrowingEffects(binary.Left) &&
                ExpressionHasNoNarrowingEffects(binary.Right)
            case field is BoundFieldAccessExpression: !StaticMemberAccessRunsUserCode(field) &&
                ExpressionHasNoNarrowingEffects(field.Receiver)
            case property is BoundPropertyAccessExpression: !SourcePropertyAccessRunsUserCode(property) &&
                !StaticMemberAccessRunsUserCode(property) &&
                ExpressionHasNoNarrowingEffects(property.Receiver)
            case clrAccess is BoundClrPropertyAccessExpression: !ClrAccessRunsUserCode(clrAccess) &&
                ExpressionHasNoNarrowingEffects(clrAccess.Receiver)
            case clrIndex is BoundClrIndexExpression: !ClrAccessRunsUserCode(clrIndex) &&
                ExpressionHasNoNarrowingEffects(clrIndex.Target) &&
                ExpressionsHaveNoNarrowingEffects(clrIndex.Arguments)
            case index is BoundIndexExpression: !NativeMapAccessRunsUserCode(index) &&
                ExpressionHasNoNarrowingEffects(index.Target) &&
                ExpressionsHaveNoNarrowingEffects(index.Indices)
            case tupleAccess is BoundTupleElementAccessExpression: ExpressionHasNoNarrowingEffects(tupleAccess.Receiver)
            case asExpr is BoundAsExpression: ExpressionHasNoNarrowingEffects(asExpr.Expression)
            case deref is BoundDereferenceExpression: ExpressionHasNoNarrowingEffects(deref.Operand)
            case nullCond is BoundNullConditionalAccessExpression: ExpressionHasNoNarrowingEffects(nullCond.Receiver) &&
                ExpressionHasNoNarrowingEffects(nullCond.WhenNotNull)
            case conditional is BoundConditionalExpression: ExpressionHasNoNarrowingEffects(conditional.Condition) &&
                ExpressionHasNoNarrowingEffects(conditional.WhenTrue) &&
                ExpressionHasNoNarrowingEffects(conditional.WhenFalse)
            case clrCtor is BoundClrConstructorCallExpression: IsStableSystemIndexOperation(clrCtor) &&
                ExpressionsHaveNoNarrowingEffects(clrCtor.Arguments)
            case impInstCall is BoundImportedInstanceCallExpression: IsStableSystemIndexOperation(impInstCall) &&
                ExpressionHasNoNarrowingEffects(impInstCall.Receiver) &&
                ExpressionsHaveNoNarrowingEffects(impInstCall.Arguments)
            case tupleLiteral is BoundTupleLiteralExpression: ExpressionsHaveNoNarrowingEffects(tupleLiteral.Elements)
            case arrayCreation is BoundArrayCreationExpression: ExpressionHasNoNarrowingEffects(
                arrayCreation.LengthExpression
            ) &&
                ExpressionsHaveNoNarrowingEffects(arrayCreation.DimensionExpressions) &&
                ExpressionsHaveNoNarrowingEffects(arrayCreation.Elements)
            default: false
        }
        if isEffectFree {
            knownEffectFreeExpressions.Add(node)
        }
        return isEffectFree
    }

    private func ExpressionsHaveNoNarrowingEffects(expressions ImmutableArray[BoundExpression]) bool {
        if expressions.IsDefaultOrEmpty {
            return true
        }
        for expression in expressions {
            if !ExpressionHasNoNarrowingEffects(expression) {
                return false
            }
        }
        return true
    }

    /// ADR-0208 section 9 and row R18 (#5534): the else-branch of an `if` statement is bound under the state after
    /// the condition, not after the then-branch. The condition of an `if` statement nested in the then-branch runs
    /// only on that path, so the facts it removed from the enclosing frames are put back for the else-branch
    /// (`if flag if Check(h) { } else { } else { return x.Value }`). Returns the journal of the enclosing branch.
    private func BeginThenBranchConditionKills() List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]? {
        let outer = conditionKillJournal
        conditionKillJournal = List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]()
        return outer
    }

    /// Puts back the facts that the then-branch's conditions removed from frames that are still on the stack,
    /// before the else-branch is bound, and restores the journal of the enclosing branch. Only a fact that held
    /// in [`entry`](paramref), the state the else-branch starts from, is put back.
    private func RestoreThenBranchConditionKills(
        outer List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]?,
        entry NarrowingState,
        header List[(Syntax SyntaxNode, Bound BoundExpression)]? = nil,
        aliasesBeforeHeader HashSet[VariableSymbol]? = nil
    ) List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)] {
        let thenKills = conditionKillJournal!!
        conditionKillJournal = outer
        let restored = List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]()
        // The effects of a header that the else path also runs and that are not applied before the branches
        // (the `if let` initializers and guard, #5545 shape 4).
        var headerEffects AssignedRootsCollector? = nil
        var headerMutatesMemberPaths = false
        if thenKills.Count > 0 && header != nil && header.Count > 0 {
            // The header is walked in evaluation order from the aliases it started with.
            let collector = NewCollector(nil, aliasesBeforeHeader ?? externalCallableAliases)
            for part in header {
                collector.VisitExpression(part.Bound)
                headerMutatesMemberPaths = headerMutatesMemberPaths || SyntaxMayMutateMemberPaths(part.Syntax)
            }
            headerEffects = collector
        }
        for kill in thenKills {
            if !kill.Frame.ContainsKey(kill.Path) &&
                IsOnNarrowingStack(kill.Frame) &&
                object.Equals(entry.NarrowedType(kill.Path), kill.Type) &&
                !(
                    headerEffects != nil &&
                        StatementKillsPath(
                            headerEffects,
                            kill.Path,
                            headerMutatesMemberPaths || headerEffects.MayMutateMemberPaths,
                            headerEffects.MayWriteStorageOf(kill.Path)
                        )
                ) {
                kill.Frame[kill.Path] = kill.Type
                restored.Add(kill)
            }
        }
        outer?.AddRange(thenKills)
        return restored
    }

    /// After the else-branch: the then-branch can have run, so the facts put back for the else-branch are removed
    /// again, unless the else-branch changed them.
    private func EndThenBranchConditionKills(restored List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]) {
        for entry in restored {
            if entry.Frame.TryGetValue(entry.Path, out var current) && current == entry.Type {
                entry.Frame.Remove(entry.Path)
            }
        }
    }

    /// ADR-0208 R18: applies the effects of the initializer of `if init; cond` before the condition is bound. Inside
    /// a then-branch the removed facts are recorded, as a condition's are, for the sibling else-branch.
    private func ApplyInitializerEffectsToNarrowings(
        syntax SyntaxNode,
        initializer BoundStatement,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        if !HasAnyActiveNarrowings() {
            return
        }
        InvalidateNarrowingsForAssignedVariables(syntax, initializer, aliasesAtEntry: aliasesAtEntry)
    }

    private func IsOnNarrowingStack(frame NarrowingFrame) bool {
        for var i = binderCtx.NarrowedVariables.Count - 1; i >= 0; i-- {
            if object.ReferenceEquals(binderCtx.NarrowedVariables[i], frame) {
                return true
            }
        }
        return false
    }

    private func EffectsAlreadyAppliedByShortCircuit(expression BoundExpression) bool {
        var current = expression
        while current is BoundUnaryExpression unary && unary.Op.Kind == BoundUnaryOperatorKind.LogicalNegation {
            current = unary.Operand
        }
        return current is BoundBinaryExpression binary &&
            (
                binary.Op.Kind == BoundBinaryOperatorKind.LogicalAnd ||
                    binary.Op.Kind == BoundBinaryOperatorKind.LogicalOr
            )
    }

    internal func ApplyShortCircuitOperandEffects(
        syntax SyntaxNode,
        expression BoundExpression,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]
    ) {
        if !HasAnyActiveNarrowings() || EffectsAlreadyAppliedByShortCircuit(expression) {
            return
        }
        InvalidateNarrowingsForAssignedVariables(
            expression.Syntax ?? syntax,
            BoundExpressionStatement(nil, expression),
            activeConditionRemovedFacts,
            aliasesAtEntry
        )
    }

    private func ApplyTrailingConditionEffects(
        syntax SyntaxNode,
        expression BoundExpression,
        removedFacts Dictionary[AccessPath, TypeSymbol]? = nil
    ) {
        if !HasAnyActiveNarrowings() || EffectsAlreadyAppliedByShortCircuit(expression) {
            return
        }
        InvalidateNarrowingsForAssignedVariables(
            expression.Syntax ?? syntax,
            BoundExpressionStatement(nil, expression),
            removedFacts
        )
    }

    /// ADR-0208 R18 (#5534, #5545): binds a boolean condition, applies its narrowing and callable-alias effects, and
    /// classifies the narrowing frames that hold when it is true and when it is false.
    internal func BindConditionWithEffects(conditionSyntax ExpressionSyntax, allowBoolCall bool = true)(
        Condition BoundExpression,
        WhenTrue Dictionary[AccessPath, TypeSymbol]?,
        WhenFalse Dictionary[AccessPath, TypeSymbol]?
    ) {
        let aliasesBefore = CaptureExternalCallableAliases()
        let outerRemoved = activeConditionRemovedFacts
        let removedFacts = Dictionary[AccessPath, TypeSymbol]()
        activeConditionRemovedFacts = removedFacts
        var condition BoundExpression
        try {
            condition = bindExpressionWithTargetType(conditionSyntax, TypeSymbol.Bool)
        } finally {
            activeConditionRemovedFacts = outerRemoved
        }
        RestoreExternalCallableAliases(aliasesBefore)
        ApplyTrailingConditionEffects(conditionSyntax, condition, removedFacts)
        if outerRemoved != nil {
            for entry in removedFacts {
                if !outerRemoved.ContainsKey(entry.Key) {
                    outerRemoved[entry.Key] = entry.Value
                }
            }
        }
        let effectiveRemoved = if removedFacts.Count == 0 {
            default(Dictionary[AccessPath, TypeSymbol]?)
        } else {
            removedFacts
        }
        conditionRemovedFacts = effectiveRemoved
        EnsureClosureAssignedNames(conditionSyntax)
        let (thenNarrow, elseNarrow, whenTrueAliases, whenFalseAliases) = ComputeConditionNarrowingInOrder(
            condition,
            aliasesBefore,
            effectiveRemoved,
            forShortCircuitOperand: false,
            allowBoolCall: allowBoolCall,
            keepBoolCallInLogicalOps: allowBoolCall,
            shortCircuitInComposedOps: !allowBoolCall,
            header: conditionSyntax
        )
        lastConditionWhenTrueAliases = whenTrueAliases
        lastConditionWhenFalseAliases = whenFalseAliases
        RestoreExternalCallableAliases(whenTrueAliases)
        return (condition, thenNarrow, elseNarrow)
    }

    /// ADR-0208 R18 (#5545): binds an initializer expression (of `if let` or `while let`) and applies its narrowing
    /// and callable-alias effects before the next binding, guard or branch is bound.
    internal func BindInitializerWithEffects(initializerSyntax ExpressionSyntax) BoundExpression {
        let aliasesBefore = CaptureExternalCallableAliases()
        let bound = bindExpression(initializerSyntax, false)
        RestoreExternalCallableAliases(aliasesBefore)
        ApplyTrailingConditionEffects(initializerSyntax, bound)
        RestoreExternalCallableAliases(AliasesAfter(bound, aliasesBefore, initializerSyntax))
        return bound
    }

    /// ADR-0208 R18 (#5545): binds the operands of `&&` or `||`, applying the left operand's narrowing and
    /// callable-alias effects before binding the right operand.
    internal func BindShortCircuitBinaryOperands(
        leftSyntax ExpressionSyntax,
        rightSyntax ExpressionSyntax,
        isAnd bool,
        bindLeft() -> BoundExpression,
        bindRight(BoundExpression, Dictionary[AccessPath, TypeSymbol]?) -> BoundExpression
    )(Left BoundExpression, Right BoundExpression) {
        let aliasesBeforeLeft = CaptureExternalCallableAliases()
        let nonNullByRefBeforeLeft = CaptureNonNullByRefVariables()
        let boundLeft = bindLeft()
        RestoreExternalCallableAliases(aliasesBeforeLeft)
        RestoreNonNullByRefVariables(nonNullByRefBeforeLeft)
        ApplyTrailingConditionEffects(leftSyntax, boundLeft)
        let nonNullByRefAfterLeft = CaptureNonNullByRefVariables()
        let (thenNarrow, elseNarrow, whenTrueAliases, whenFalseAliases) = ComputeConditionNarrowingInOrder(
            boundLeft,
            aliasesBeforeLeft,
            activeConditionRemovedFacts,
            forShortCircuitOperand: true,
            allowBoolCall: false,
            keepBoolCallInLogicalOps: false,
            header: leftSyntax
        )
        let rightAliases = if isAnd { whenTrueAliases } else { whenFalseAliases }
        let skippedAliases = if isAnd { whenFalseAliases } else { whenTrueAliases }
        RestoreExternalCallableAliases(rightAliases)
        var completed = false
        try {
            let rightFrame = if isAnd { thenNarrow } else { elseNarrow }
            let boundRight = bindRight(boundLeft, rightFrame)
            RestoreExternalCallableAliases(rightAliases)
            RestoreNonNullByRefVariables(nonNullByRefAfterLeft)
            ApplyTrailingConditionEffects(rightSyntax, boundRight)
            let nonNullByRefAfterRight = CaptureNonNullByRefVariables()
            let (_, _, rightWhenTrueAliases, rightWhenFalseAliases) = ComputeConditionNarrowingInOrder(
                boundRight,
                rightAliases,
                activeConditionRemovedFacts,
                forShortCircuitOperand: true,
                allowBoolCall: false,
                keepBoolCallInLogicalOps: false,
                header: rightSyntax
            )
            let rightExitAliases = JoinAliases(rightWhenTrueAliases, rightWhenFalseAliases)
            RestoreJoinedExternalCallableAliases(skippedAliases, rightExitAliases)
            RestoreJoinedNonNullByRefVariables(nonNullByRefAfterLeft, nonNullByRefAfterRight)
            completed = true
            return (boundLeft, boundRight)
        } finally {
            if !completed {
                RestoreExternalCallableAliases(aliasesBeforeLeft)
                RestoreNonNullByRefVariables(nonNullByRefBeforeLeft)
            }
        }
    }

    /// ADR-0208 R18 (#5545, #5654): binds the then- and else-arms of an `if`-expression or `?:` conditional
    /// expression, restoring for the else-arm any narrowing facts that the then-arm removed.
    internal func BindConditionalExpressionBranches(
        hasElse bool,
        bindWhenTrue() -> BoundExpression,
        bindWhenFalse() -> BoundExpression
    )(WhenTrue BoundExpression, WhenFalse BoundExpression) {
        let callableWhenTrue = lastConditionWhenTrueAliases ?? CaptureExternalCallableAliases()
        let callableWhenFalse = lastConditionWhenFalseAliases ?? CaptureExternalCallableAliases()
        lastConditionWhenTrueAliases = nil
        lastConditionWhenFalseAliases = nil
        let nonNullByRefEntry = CaptureNonNullByRefVariables()
        let joinEntry = binderCtx.Narrowing
        let outerConditionKills = if !hasElse { conditionKillJournal } else { BeginThenBranchConditionKills() }
        RestoreExternalCallableAliases(callableWhenTrue)
        let whenTrue = bindWhenTrue()
        let nonNullByRefThenExit = CaptureNonNullByRefVariables()
        let restoredConditionKills = if !hasElse {
            default(List[(Frame NarrowingFrame, Path AccessPath, Type TypeSymbol)]?)
        } else {
            RestoreThenBranchConditionKills(outerConditionKills, joinEntry)
        }
        let callableThenExit = CaptureExternalCallableAliases()
        RestoreExternalCallableAliases(callableWhenFalse)
        RestoreNonNullByRefVariables(nonNullByRefEntry)
        let whenFalse = bindWhenFalse()
        if restoredConditionKills != nil {
            EndThenBranchConditionKills(restoredConditionKills)
        }
        let callableElseExit = if !hasElse { callableWhenFalse } else { CaptureExternalCallableAliases() }
        let nonNullByRefElseExit = if !hasElse { nonNullByRefEntry } else { CaptureNonNullByRefVariables() }
        RestoreJoinedExternalCallableAliases(callableThenExit, callableElseExit)
        RestoreJoinedNonNullByRefVariables(
            nonNullByRefThenExit,
            nonNullByRefElseExit,
            whenTrue.Type != TypeSymbol.Never,
            !hasElse || whenFalse.Type != TypeSymbol.Never
        )
        return (whenTrue, whenFalse)
    }

    /// ADR-0208 R18 (#5545): records the entry narrowing and callable-alias state of a target-typeable branchy call
    /// argument on its first (targetless) pass while keeping its effects for subsequent arguments, and restores that
    /// entry state when `FinalizeBranchyArgument` or `BindConversion` re-binds the argument with its parameter target
    /// type.
    internal func BindDeferrableConditional(
        syntax SyntaxNode,
        deferOnFailure bool,
        bind() -> BoundExpression
    ) BoundExpression {
        if deferOnFailure {
            let entryFrames = CaptureNarrowingFramesSnapshot()
            let entryAliases = CaptureExternalCallableAliases()
            let result = bind()
            branchyArgumentEntries[syntax] = (
                EntryFrames: entryFrames,
                EntryAliases: entryAliases,
                ExitFrames: CaptureNarrowingFramesSnapshot(),
                ExitAliases: CaptureExternalCallableAliases()
            )
            return result
        }
        if !branchyArgumentEntries.TryGetValue(syntax, out var savedEntry) {
            return bind()
        }
        RemoveBranchyArgumentEntriesInSubtree(syntax)
        let postFrames = CaptureNarrowingFramesSnapshot()
        let postAliases = CaptureExternalCallableAliases()
        RestoreNarrowingFramesSnapshot(savedEntry.EntryFrames)
        RestoreExternalCallableAliases(savedEntry.EntryAliases)
        let outerJournal = BeginThenBranchConditionKills()
        var result BoundExpression
        try {
            result = bind()
        } finally {
            let rebindKills = conditionKillJournal!!
            conditionKillJournal = outerJournal
            var removedOnRebind HashSet[SpeculativeFrameKey]? = nil
            if rebindKills.Count > 0 {
                for var i = 0; i < savedEntry.ExitFrames.Length; i++ {
                    let savedFrame = savedEntry.ExitFrames[i].Frame
                    let savedExitEntries = savedEntry.ExitFrames[i].Entries
                    if !IsOnNarrowingStack(savedFrame) {
                        continue
                    }
                    savedFrame.ForEachChangedKey(
                        savedExitEntries,
                        (path AccessPath, currentExists bool, _ TypeSymbol?, otherExists bool, _ TypeSymbol?) -> {
                            if !currentExists && otherExists {
                                removedOnRebind ??= HashSet[SpeculativeFrameKey]()
                                removedOnRebind.Add(SpeculativeFrameKey(savedFrame, path))
                            }
                        }
                    )
                }
            }
            let rebindRemovedAliases = HashSet[VariableSymbol](savedEntry.ExitAliases)
            rebindRemovedAliases.ExceptWith(externalCallableAliases)
            let rebindAddedAliases = HashSet[VariableSymbol](externalCallableAliases)
            rebindAddedAliases.ExceptWith(savedEntry.ExitAliases)
            RestoreNarrowingFramesSnapshot(postFrames)
            if removedOnRebind is {} removedSet {
                for kill in rebindKills {
                    if IsOnNarrowingStack(kill.Frame) &&
                        removedSet.Contains(SpeculativeFrameKey(kill.Frame, kill.Path)) {
                        kill.Frame.Remove(kill.Path)
                        outerJournal?.Add(kill)
                    }
                }
            }
            postAliases.ExceptWith(rebindRemovedAliases)
            postAliases.UnionWith(rebindAddedAliases)
            RestoreExternalCallableAliases(postAliases)
        }
        return result
    }

    internal func CaptureCallArgumentPrebindRollback(callSyntax SyntaxNode) Action {
        let savedBindSnapshot = CaptureNarrowingBindSnapshot()
        let savedFrames = CaptureNarrowingFramesSnapshot()
        let savedAliases = CaptureExternalCallableAliases()
        let savedJournalCount = conditionKillJournal?.Count ?? -1
        return () -> {
            RestoreNarrowingBindSnapshot(savedBindSnapshot)
            RestoreNarrowingFramesSnapshot(savedFrames)
            RestoreExternalCallableAliases(savedAliases)
            let journal = conditionKillJournal
            if savedJournalCount >= 0 && journal != nil && journal.Count > savedJournalCount {
                journal.RemoveRange(savedJournalCount, journal.Count - savedJournalCount)
            }
            RemoveBranchyArgumentEntriesInSubtree(callSyntax)
        }
    }

    private func CaptureNarrowingFramesSnapshot() [](Frame NarrowingFrame, Entries NarrowingFrameSnapshot) -> binderCtx
        .NarrowedVariables
        .Select((frame NarrowingFrame) -> (Frame: frame, Entries: frame.SnapshotEntries()))
        .ToArray()

    private func RemoveBranchyArgumentEntriesInSubtree(root SyntaxNode) {
        branchyArgumentEntries.Remove(root)
        var toRemove List[SyntaxNode]? = nil
        for key in branchyArgumentEntries.Keys {
            if object.ReferenceEquals(key.SyntaxTree, root.SyntaxTree) &&
                key.Span.Start >= root.Span.Start &&
                key.Span.End <= root.Span.End {
                (toRemove ??= List[SyntaxNode]()).Add(key)
            }
        }
        if toRemove != nil {
            for key in toRemove {
                branchyArgumentEntries.Remove(key)
            }
        }
    }

    private func RestoreNarrowingFramesSnapshot(snapshot [](Frame NarrowingFrame, Entries NarrowingFrameSnapshot)) {
        let count = Math.Min(snapshot.Length, binderCtx.NarrowedVariables.Count)
        for var i = 0; i < count; i++ {
            let frame = binderCtx.NarrowedVariables[i]
            if !object.ReferenceEquals(frame, snapshot[i].Frame) {
                continue
            }
            frame.RestoreTo(snapshot[i].Entries)
        }
    }

    /// ADR-0208 section 9 and row R18 (#5534): the effects of a branching condition apply to the narrowing facts
    /// before either branch is bound. The condition runs first, so a call, a getter or an assignment in it can end a
    /// fact that the branches would otherwise read. The same rule as a catch filter (row R10) and the one rule of
    /// (cref:InvalidateNarrowingsForAssignedVariables). The facts that the condition itself proves are classified
    /// after this call, so a test after the effect (`Check(h) && x != nil`) still narrows its branch. The
    /// effects are read with the callable aliases from before the condition, as for a statement, so this runs
    /// before (cref:ApplyHeaderCallableEffects). Returns the removed facts with the type a read saw, or `nil`.
    internal func ApplyConditionEffectsAndHeaderAliases(syntax SyntaxNode, condition BoundExpression) {
        ApplyConditionEffectsToNarrowings(syntax, condition)
        ApplyHeaderCallableEffects(condition)
    }

    private func ApplyConditionEffectsToNarrowings(
        syntax SyntaxNode,
        condition BoundExpression,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil,
        removedFacts Dictionary[AccessPath, TypeSymbol]? = nil
    ) Dictionary[AccessPath, TypeSymbol]? {
        if !HasAnyActiveNarrowings() {
            return nil
        }
        let targetRemovedFacts = removedFacts ?? (conditionRemovedFacts ?? Dictionary[AccessPath, TypeSymbol]())
        if removedFacts == nil {
            conditionRemovedFacts = targetRemovedFacts
            targetRemovedFacts.Clear()
        }
        InvalidateNarrowingsForAssignedVariables(
            syntax,
            BoundExpressionStatement(syntax, condition),
            targetRemovedFacts,
            aliasesAtEntry
        )
        return if targetRemovedFacts.Count == 0 {
            default(Dictionary[AccessPath, TypeSymbol]?)
        } else {
            Dictionary[AccessPath, TypeSymbol](targetRemovedFacts)
        }
    }

    /// ADR-0208 R18 and R19 (#5629): a switch arm's test runs before its guard and its body or result, so its effects
    /// apply to the narrowing facts first, as a condition's do. The test is the `is` test of the arm's pattern on the
    /// value that the switch evaluated once, so the one collector classifies it as it classifies `if x is 1`. The
    /// discriminant's own evaluation is not part of the test.
    internal func ApplySwitchArmTestEffects(
        syntax SyntaxNode,
        discriminantType TypeSymbol,
        pattern BoundPattern,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        let evaluated = LocalVariableSymbol("<switch-value>", true, discriminantType)
        let isExpr = BoundIsExpression(syntax, BoundVariableExpression(nil, evaluated), pattern)
        ApplyConditionEffectsToNarrowings(syntax, isExpr, aliasesAtEntry)
        if aliasesAtEntry == nil {
            ApplyHeaderCallableEffects(isExpr)
        }
    }

    /// #5629: a switch arm's header, bound once in dispatch order: the pattern, the pattern narrowing frame, the
    /// arm-entry narrowing frame (pattern plus guard when-true, #5643), the guard, the callable aliases that the guard
    /// removed, and whether the header's effects can remove the discriminant's fact.
    internal sealed class SwitchArmHeader {
        init(
            pattern BoundPattern,
            patternFrame Dictionary[AccessPath, TypeSymbol]?,
            frame Dictionary[AccessPath, TypeSymbol]?,
            boundGuard BoundExpression?,
            removedAliases HashSet[VariableSymbol]?,
            removedNonNullByRef HashSet[VariableSymbol]?,
            mayRemoveDiscriminantFact bool
        ) {
            Pattern = pattern
            PatternFrame = patternFrame
            Frame = frame
            Guard = boundGuard
            RemovedAliases = removedAliases
            RemovedNonNullByRef = removedNonNullByRef
            MayRemoveDiscriminantFact = mayRemoveDiscriminantFact
        }

        prop Pattern BoundPattern {
            get;
        }

        prop PatternFrame Dictionary[AccessPath, TypeSymbol]? {
            get;
        }

        prop Frame Dictionary[AccessPath, TypeSymbol]? {
            get;
        }

        prop Guard BoundExpression? {
            get;
        }

        prop RemovedAliases HashSet[VariableSymbol]? {
            get;
        }

        prop RemovedNonNullByRef HashSet[VariableSymbol]? {
            get;
        }

        prop MayRemoveDiscriminantFact bool {
            get;
        }
    }

    /// ADR-0208 R18 and R19 (#5629, #5643): binds a switch arm's header in the current (arm) scope, after the headers
    /// before it. The test's effects apply first, as a condition's do. Its pattern proves a narrowing of the
    /// discriminant unless its own effects or those of a header before it ([`discriminantStale`](paramref)) can remove
    /// the tested fact, as for `if x is P`. The guard binds under that narrowing; its effects then apply with the
    /// pattern's frame on the stack, and its when-true narrowing merges into the arm frame. Both the switch statement
    /// and the switch expression bind their headers here.
    internal func BindSwitchArmHeader(
        valueSyntax PatternSyntax,
        guardSyntax ExpressionSyntax?,
        discriminant BoundExpression,
        discriminantStale bool
    ) SwitchArmHeader {
        // The aliases that the header removes, statements inside a guard's block included, against its entry.
        let aliasesBefore = CaptureExternalCallableAliases()
        let nonNullByRefBefore = CaptureNonNullByRefVariables()
        let pattern = patterns.BindPattern(valueSyntax, discriminant.Type)
        RestoreExternalCallableAliases(aliasesBefore)
        RestoreNonNullByRefVariables(nonNullByRefBefore)
        ApplySwitchArmTestEffects(valueSyntax, discriminant.Type, pattern, aliasesBefore)
        let evaluated = LocalVariableSymbol("<switch-value>", true, discriminant.Type)
        ApplyHeaderCallableEffects(BoundIsExpression(valueSyntax, BoundVariableExpression(nil, evaluated), pattern))
        let test = BoundIsExpression(valueSyntax, discriminant, pattern)
        let testMayRemove = TestMayRemoveItsOperandFact(test)
        let patternFrame = if discriminantStale || testMayRemove {
            default(Dictionary[AccessPath, TypeSymbol]?)
        } else {
            TryClassifyPatternNarrowing(discriminant, pattern)
        }
        var frame = patternFrame
        var boundGuard BoundExpression? = nil
        var removedAliases HashSet[VariableSymbol]? = nil
        var removedNonNullByRef HashSet[VariableSymbol]? = nil
        var guardMayRemove = false
        if guardSyntax != nil {
            let guardAliasesBefore = CaptureExternalCallableAliases()
            let guardNonNullByRefBefore = CaptureNonNullByRefVariables()
            let outerRemoved = activeConditionRemovedFacts
            let removedFacts = Dictionary[AccessPath, TypeSymbol]()
            activeConditionRemovedFacts = removedFacts
            var bound BoundExpression
            try {
                bound = BindGuardExpressionWithNarrowing(guardSyntax, patternFrame)
            } finally {
                activeConditionRemovedFacts = outerRemoved
            }
            RestoreExternalCallableAliases(guardAliasesBefore)
            RestoreNonNullByRefVariables(guardNonNullByRefBefore)
            ApplySwitchGuardEffects(guardSyntax, bound, patternFrame, guardAliasesBefore, removedFacts)
            ApplyHeaderCallableEffects(bound)
            guardMayRemove = EffectsMayRemoveFactOf(discriminant, bound, nil, guardAliasesBefore)
            if outerRemoved != nil {
                for entry in removedFacts {
                    if !outerRemoved.ContainsKey(entry.Key) {
                        outerRemoved[entry.Key] = entry.Value
                    }
                }
            }
            let effectiveRemoved = if removedFacts.Count == 0 {
                default(Dictionary[AccessPath, TypeSymbol]?)
            } else {
                removedFacts
            }
            EnsureClosureAssignedNames(guardSyntax)
            let (guardWhenTrue, _, _, _) = ComputeConditionNarrowingInOrder(
                bound,
                guardAliasesBefore,
                effectiveRemoved,
                forShortCircuitOperand: false,
                allowBoolCall: true,
                keepBoolCallInLogicalOps: true,
                shortCircuitInComposedOps: false,
                header: guardSyntax
            )
            frame = MergeNarrowingFrames(patternFrame, guardWhenTrue)
            boundGuard = bound
        }
        aliasesBefore.ExceptWith(externalCallableAliases)
        if aliasesBefore.Count > 0 {
            removedAliases = aliasesBefore
        }
        nonNullByRefBefore.ExceptWith(binderCtx.NonNullByRefVariables)
        if nonNullByRefBefore.Count > 0 {
            removedNonNullByRef = nonNullByRefBefore
        }
        return SwitchArmHeader(
            pattern,
            patternFrame,
            frame,
            boundGuard,
            removedAliases,
            removedNonNullByRef,
            testMayRemove || guardMayRemove
        )
    }

    /// #5629: applies a header that was bound before a `default` again where its arm is dispatched, since the
    /// default put its effects back. Returns the callable aliases that its guard removes.
    internal func ReapplySwitchArmHeaderEffects(
        valueSyntax PatternSyntax,
        guardSyntax ExpressionSyntax?,
        header SwitchArmHeader
    ) HashSet[VariableSymbol]? {
        ApplySwitchArmTestEffects(valueSyntax, header.Pattern.Type, header.Pattern)
        if guardSyntax != nil && header.Guard is {} boundGuard {
            ApplySwitchGuardEffects(guardSyntax, boundGuard, header.PatternFrame)
        }
        if header.RemovedAliases is {} removed {
            externalCallableAliases.ExceptWith(removed)
            SyncExpressionCallableAliasesNow()
        }
        if header.RemovedNonNullByRef is {} removedNonNull {
            binderCtx.NonNullByRefVariables.ExceptWith(removedNonNull)
        }
        return header.RemovedAliases
    }

    private func ApplySwitchGuardEffects(
        syntax SyntaxNode,
        boundGuard BoundExpression,
        frame Dictionary[AccessPath, TypeSymbol]?,
        aliasesAtEntry IReadOnlyCollection[VariableSymbol]? = nil,
        removedFacts Dictionary[AccessPath, TypeSymbol]? = nil
    ) {
        if frame == nil {
            ApplyConditionEffectsToNarrowings(syntax, boundGuard, aliasesAtEntry, removedFacts)
            return
        }
        binderCtx.PushNarrowingFrame(frame)
        try {
            ApplyConditionEffectsToNarrowings(syntax, boundGuard, aliasesAtEntry, removedFacts)
        } finally {
            binderCtx.EndNarrowingProof()
        }
    }

    /// #5629: a `default` that is not the last arm runs after the tests of the arms after it.
    /// [`bindLaterTests`](paramref) binds those arms' patterns in dispatch order, each after the tests before it, and
    /// applies their effects; [`bind`](paramref) then binds the default's body. The facts that the tests and the
    /// default's conditions removed are put back afterwards (as R18 does for an else-branch), and each of those arms
    /// applies its own test where it is dispatched. A default that falls through keeps them: the next arm's body also
    /// runs after the default, and that path removes at least what the arm's own dispatch removes.
    /// The callable aliases are put back the same way.
    internal func BindAfterLaterArmTests(bindLaterTests() -> void, fallsThrough bool, bind() -> BoundNode) BoundNode {
        let outer = BeginThenBranchConditionKills()
        let entry = binderCtx.Narrowing
        let entryAliases = CaptureExternalCallableAliases()
        let entryNonNullByRef = CaptureNonNullByRefVariables()
        bindLaterTests()
        let aliasesAfterLaterTests = CaptureExternalCallableAliases()
        let headerKills = conditionKillJournal!!
        conditionKillJournal = outer
        let bound = bind()
        if !fallsThrough {
            RestoreExternalCallableAliases(entryAliases)
            RestoreNonNullByRefVariables(entryNonNullByRef)
        }
        if fallsThrough {
            outer?.AddRange(headerKills)
        } else {
            conditionKillJournal = headerKills
            RestoreThenBranchConditionKills(outer, entry)
            if headerKills.Count > 0 && bound.Syntax is {} boundSyntax {
                let boundStatement = switch bound {
                    case statement is BoundStatement: statement
                    case expression is BoundExpression: BoundExpressionStatement(boundSyntax, expression)
                    default: default(BoundStatement?)
                }
                if boundStatement != nil {
                    InvalidateNarrowingsForAssignedVariables(
                        boundSyntax,
                        boundStatement,
                        aliasesAtEntry: aliasesAfterLaterTests
                    )
                }
            }
        }
        return bound
    }

    private func EnsureClosureAssignedNames(anchor SyntaxNode) -> binderCtx.EnsureClosureAssignedNames(
        (compoundNames HashSet[string]) -> ComputeClosureAssignedNames(anchor, compoundNames, binderCtx)
    )

    private func ClearAssignedRootsAndUpdateAliases(
        statement BoundStatement,
        state Dictionary[AccessPath, TypeSymbol],
        aliases HashSet[VariableSymbol]
    ) {
        let hasUserLabel = ContainsUserLabel(statement)
        if hasUserLabel {
            state.Clear()
            aliases.Clear()
        }
        let aliasesAtEntry = aliases.ToArray()
        let collector = NewCollector(nil, aliasesAtEntry)
        collector.Visit(statement)
        ClearAssignedRoots(statement, state, collector)
        ApplyCallableAliasExitState(aliases, statement, aliasesAtEntry, collector)
        if hasUserLabel {
            aliases.Clear()
        }
    }

    /// Issue #2159: conservatively drops every narrowing on a local that
    /// [`node`](paramref)'s bound subtree assigns anywhere.
    internal func ClearAssignedRoots(
        node BoundNode,
        state Dictionary[AccessPath, TypeSymbol],
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        if state.Count == 0 {
            return
        }
        if node.Syntax is {} anchor {
            EnsureClosureAssignedNames(anchor)
        }
        let collector = NewCollector(nil, callableAliases ?? externalCallableAliases)
        collector.Visit(node)
        ClearAssignedRoots(node, state, collector)
    }

    internal func ClearAssignedRootsForConditionOperand(
        node BoundNode,
        state Dictionary[AccessPath, TypeSymbol],
        callableAliases IReadOnlyCollection[VariableSymbol]? = nil
    ) {
        if state.Count == 0 {
            return
        }
        if node.Syntax is {} anchor {
            EnsureClosureAssignedNames(anchor)
        }
        let collector = NewCollector(nil, callableAliases ?? externalCallableAliases)
        collector.Visit(node)
        ClearAssignedRootsForConditionOperand(node, state, collector)
    }

    private func ClearAssignedRootsForConditionOperand(
        node BoundNode,
        state Dictionary[AccessPath, TypeSymbol],
        collector AssignedRootsCollector
    ) {
        if state.Count == 0 {
            return
        }
        var memberPaths Dictionary[AccessPath, TypeSymbol]? = nil
        for entry in state.ToArray() {
            if entry.Key.HasMembers && !IsExternalStorageAlias(entry.Key.Root) {
                if memberPaths == nil {
                    memberPaths = Dictionary[AccessPath, TypeSymbol]()
                }
                memberPaths[entry.Key] = entry.Value
                state.Remove(entry.Key)
            }
        }
        if state.Count > 0 {
            ClearAssignedRoots(node, state, collector)
        }
        if memberPaths != nil {
            var filterWrites List[(TryBlock SyntaxNode?, Names HashSet[string])]? = nil
            if node.Syntax is {} syntax && (collector.MayMutateMemberPaths || collector.ContainsTry) {
                let filters = CollectCatchFiltersAbove(syntax)
                if filters.Count > 0 {
                    filterWrites = CollectEnclosingFilterWrites(filters)
                }
            }
            for entry in memberPaths {
                let path = entry.Key
                let killedByFilter = filterWrites != nil &&
                    (FilterWritesVariable(filterWrites, path.Root) || MayBeMutatedByUnknownCallable(path))
                let killed = killedByFilter ||
                    OperandKillsStableMemberPath(collector, path, syntaxMutatesMembers: false)
                if !killed {
                    state[path] = entry.Value
                }
            }
        }
    }

    private func ClearAssignedRoots(
        node BoundNode,
        state Dictionary[AccessPath, TypeSymbol],
        collector AssignedRootsCollector
    ) {
        if state.Count == 0 {
            return
        }
        if node.Syntax is {} syntax && (collector.MayMutateMemberPaths || collector.ContainsTry) {
            let filters = CollectCatchFiltersAbove(syntax)
            if filters.Count > 0 {
                let filterWrites = CollectEnclosingFilterWrites(filters)
                for path in state
                    .Keys
                    .Where(
                        (path AccessPath) -> FilterWritesVariable(filterWrites, path.Root) ||
                            MayBeMutatedByUnknownCallable(path)
                    )
                    .ToArray() {
                    state.Remove(path)
                }
            }
        }
        ApplyMutationsToState(state, collector)
        for root in collector.Roots {
            RemoveByRoot(state, root)
        }
    }

    // #5456: lookup indexes for one closure-name collection. Each run owns one, so no state is shared between
    // compilations. One pass for each container keeps the collection linear in the number of writes.
    private sealed class ClosureScopeIndex {
        // Created on first use: most functions have no closure.
        private var declarations Dictionary[SyntaxNode, Dictionary[string, List[VariableDeclarationSyntax]]]?
        private var parameters Dictionary[SyntaxNode, HashSet[string]]?
        private var ordinaryFunctionValues Dictionary[SyntaxNode, HashSet[VariableDeclarationSyntax]]?

        func IsOrdinaryLocalFunctionValue(declaration VariableDeclarationSyntax) bool {
            let container = declaration.Parent
            if container == nil {
                return false
            }
            let index = ordinaryFunctionValues ?? Dictionary[SyntaxNode, HashSet[VariableDeclarationSyntax]]()
            ordinaryFunctionValues = index
            if !index.TryGetValue(container, out var values) {
                values = HashSet[VariableDeclarationSyntax]()
                let run = List[VariableDeclarationSyntax]()
                for child in container.GetChildren() {
                    if child is StatementSyntax statement {
                        if StatementBinder.IsNonGenericLocalFunctionLiteralDeclaration(statement) {
                            if run.Count > 0 && run[0].SyntaxTree != statement.SyntaxTree {
                                RecordOrdinaryFunctionValues(run, values)
                            }
                            run.Add(cast[VariableDeclarationSyntax](statement))
                        } else {
                            RecordOrdinaryFunctionValues(run, values)
                        }
                    }
                }
                RecordOrdinaryFunctionValues(run, values)
                index[container] = values
            }
            return values.Contains(declaration)
        }

        private func RecordOrdinaryFunctionValues(
            run List[VariableDeclarationSyntax],
            values HashSet[VariableDeclarationSyntax]
        ) {
            if run.Count == 0 {
                return
            }
            let names = HashSet[string](StringComparer.Ordinal)
            for declaration in run {
                names.Add(declaration.Identifier.ValueText)
            }
            // This is the same eligibility decision the binder consumes, not a capture-syntax guess.
            if !StatementBinder.HasLocalFunctionCrossReference(run, names) {
                values.UnionWith(run)
            }
            run.Clear()
        }

        /// The variable declarations that are children of [`container`](paramref), by name and in source order.
        func DeclarationsOf(container SyntaxNode) Dictionary[string, List[VariableDeclarationSyntax]] {
            let index = declarations ?? Dictionary[SyntaxNode, Dictionary[string, List[VariableDeclarationSyntax]]]()
            declarations = index
            if index.TryGetValue(container, out var known) {
                return known
            }
            let built = Dictionary[string, List[VariableDeclarationSyntax]](StringComparer.Ordinal)
            for child in container.GetChildren() {
                if child is VariableDeclarationSyntax variable &&
                    SyntaxFacts.BindingName(variable.Identifier) is {} key {
                    if !built.TryGetValue(key, out var list) {
                        list = List[VariableDeclarationSyntax]()
                        built[key] = list
                    }
                    list.Add(variable)
                }
            }
            index[container] = built
            return built
        }

        /// The names of the parameters that [`owner`](paramref) declares, without those of the closures nested in it.
        func ParametersOf(owner SyntaxNode) HashSet[string] {
            let index = parameters ?? Dictionary[SyntaxNode, HashSet[string]]()
            parameters = index
            if index.TryGetValue(owner, out var known) {
                return known
            }
            let built = HashSet[string](StringComparer.Ordinal)
            CollectParameters(owner, built)
            index[owner] = built
            return built
        }

        private func CollectParameters(node SyntaxNode, names HashSet[string]) {
            for child in node.GetChildren() {
                if child is ParameterSyntax parameter && SyntaxFacts.BindingName(parameter.Identifier) is {} name {
                    names.Add(name)
                }
                if !StatementBinder.IsScopeOwner(child) {
                    CollectParameters(child, names)
                }
            }
        }
    }

    /// Issue #2159: bound-tree walker collecting the root variable of every
    /// plain assignment target in a subtree, used to conservatively invalidate
    /// join narrowings across constructs the flow analysis does not model.
    private open class AssignedRootsCollector : BoundTreeWalker {
        private let assignmentPreservesNarrowing((BoundAssignmentExpression, TypeSymbol) -> bool)?
        private let assignedFields HashSet[FieldSymbol] = HashSet[FieldSymbol]()
        private let assignedProperties HashSet[PropertySymbol] = HashSet[PropertySymbol]()
        private let assignments Dictionary[VariableSymbol, List[BoundAssignmentExpression]] = Dictionary[
            VariableSymbol,
            List[BoundAssignmentExpression]
        ]()
        private let writableReferenceAliases Dictionary[VariableSymbol, BoundExpression] = Dictionary[
            VariableSymbol,
            BoundExpression
        ]()
        private var normalCallableState CallableAliasState = CallableAliasState.Empty
        private var allEntryCallableState CallableAliasState = CallableAliasState.Empty
        private let visitedFunctionLiterals HashSet[BoundFunctionLiteralExpression] = HashSet[
            BoundFunctionLiteralExpression
        ]()
        private let localProcessedExpressions HashSet[BoundExpression] = HashSet[BoundExpression](
            ReferenceEqualityComparer.Instance
        )
        private let pendingConditionalTargets HashSet[BoundLabel] = HashSet[BoundLabel]()
        private let visitedLabels HashSet[BoundLabel] = HashSet[BoundLabel]()
        private let declaredRegionLabels List[BoundLabel] = List[BoundLabel]()
        private let jumpedRegionLabels List[BoundLabel] = List[BoundLabel]()
        private let callableInvocationCountsAtLabel Dictionary[BoundLabel, int32] = Dictionary[BoundLabel, int32]()
        private let callableInvocations List[VariableSymbol] = List[VariableSymbol]()
        private let enclosingGlobalAssignments Stack[VariableSymbol] = Stack[VariableSymbol]()
        private var globalMutationProtectedRoots HashSet[VariableSymbol]?
        // ADR-0208 R15: the variables whose assignment encloses every node that can run an escaped closure. The
        // assignment replaces the value afterwards, so its own postcondition survives (`x = Make()`).
        private let enclosingAssignments Stack[VariableSymbol] = Stack[VariableSymbol]()
        private var escapedClosureProtectedRoots HashSet[VariableSymbol]?
        private var tryAssignedVariables HashSet[VariableSymbol]?
        private var functionLiteralReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?
        private var functionLiteralTryReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?
        private var functionLiteralFinallyDepth int32
        private let mayShareStorage((VariableSymbol, VariableSymbol) -> bool)?
        private let isClosureAssigned((VariableSymbol) -> bool)?
        private let knownStatements Dictionary[BoundStatement, StatementEffects]?
        private let callMayWrite((BoundExpression, VariableSymbol?) -> bool)?
        private let references ReferenceResolver?
        private let callExpressions List[BoundExpression] = List[BoundExpression]()
        private var hasAliasSensitiveOperations bool
        private var hasControlTransfer bool

        // Explicit heap stacks eliminate host-stack growth on arbitrarily deep closure-call chains and AST nesting.
        private let workStack List[WalkStep] = List[WalkStep]()
        private let savedStates List[(Normal CallableAliasState, AllEntry CallableAliasState)] = List[
            (Normal CallableAliasState, AllEntry CallableAliasState)
        ]()
        private let conditionResults List[
            (
                WhenTrue(Normal CallableAliasState, AllEntry CallableAliasState),
                WhenFalse(Normal CallableAliasState, AllEntry CallableAliasState)
            )
        ] = List[
            (
                WhenTrue(Normal CallableAliasState, AllEntry CallableAliasState),
                WhenFalse(Normal CallableAliasState, AllEntry CallableAliasState)
            )
        ]()
        private let literalFrames List[FunctionLiteralFrame] = List[FunctionLiteralFrame]()
        private var isProcessingWorkStack bool

        init(
            assignmentPreservesNarrowing((BoundAssignmentExpression, TypeSymbol) -> bool)?,
            externalFunctionValues IEnumerable[VariableSymbol]? = nil,
            mayShareStorage((VariableSymbol, VariableSymbol) -> bool)? = nil,
            isClosureAssigned((VariableSymbol) -> bool)? = nil,
            knownStatements Dictionary[BoundStatement, StatementEffects]? = nil,
            callMayWrite((BoundExpression, VariableSymbol?) -> bool)? = nil,
            references ReferenceResolver? = nil
        ) {
            this.knownStatements = knownStatements
            this.mayShareStorage = mayShareStorage
            this.isClosureAssigned = isClosureAssigned
            this.callMayWrite = callMayWrite
            this.references = references
            Roots = HashSet[VariableSymbol]()
            WritableReferenceRoots = HashSet[VariableSymbol]()
            VisitedCatchFilters = List[ExpressionSyntax]()
            this.assignmentPreservesNarrowing = assignmentPreservesNarrowing
            if externalFunctionValues != nil {
                this.normalCallableState = this.normalCallableState.WithInitialExternal(
                    externalFunctionValues,
                    isClosureAssigned
                )
                this.allEntryCallableState = this.allEntryCallableState.WithInitialExternal(
                    externalFunctionValues,
                    isClosureAssigned
                )
            }
        }

        private enum WalkStepKind {
            VisitStatement,
            VisitExpression,
            VisitPattern,
            VisitCondition,
            ConditionAndMid,
            ConditionAndEnd,
            ConditionOrMid,
            ConditionOrEnd,
            ConditionNegateEnd,
            ConditionLeafEnd,
            ConditionDiscardResult,
            PossiblySkippedStart,
            PossiblySkippedEnd,
            ExpressionPostChecks,
            VariableDeclarationEnd,
            AssignmentExpressionEnd,
            IndirectAssignmentEnd,
            BinaryRightAndCheck,
            BinaryEqualityCheck,
            ConstantPatternEnd,
            PropertyPatternField,
            ReturnStatementEnd,
            ConditionalGotoEnd,
            IfAfterCondition,
            IfAfterThen,
            IfAfterElse,
            IfLetStep,
            SwitchStep,
            TryStep,
            LoopStep,
            StructLiteralStep,
            CallSiteStep,
            IndirectCallEmptyArgsEnd,
            CallableInvokeEmptyArgsEnd,
            ApplyCallableArgsStep,
            ApplyCallableArgPost,
            CallableTargetsStep,
            GotoReplayStep,
            AnalyzeCallableVariablePost,
            FunctionLiteralExit
        }

        private sealed class GotoReplayFrame {
            let InitialEnd int32
            var Index int32
            let SeenStates Dictionary[VariableSymbol, (Normal CallableAliasState, AllEntry CallableAliasState)] =
            Dictionary[VariableSymbol, (Normal CallableAliasState, AllEntry CallableAliasState)]()

            init(start int32, initialEnd int32) {
                Index = start
                InitialEnd = initialEnd
            }
        }

        private data struct WalkStep(
            Kind WalkStepKind,
            Node object? = nil,
            State object? = nil,
            Flag bool = false,
            Index int32 = 0
        ) { }

        private data struct FunctionLiteralFrame(
            Literal BoundFunctionLiteralExpression,
            Body BoundStatement,
            DeclaredBefore int32,
            JumpedBefore int32,
            OuterReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?,
            OuterTryReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?,
            OuterFinallyDepth int32
        ) { }

        private sealed class IfBranchFrame {
            var AfterCondition(Normal CallableAliasState, AllEntry CallableAliasState)
            var WhenFalse(Normal CallableAliasState, AllEntry CallableAliasState)
            var ThenState(Normal CallableAliasState, AllEntry CallableAliasState)
            let Condition BoundExpression
            let ThenNode BoundNode?
            let ElseNode BoundNode?
            let IsStatement bool

            init(
                afterCondition(Normal CallableAliasState, AllEntry CallableAliasState),
                whenFalse(Normal CallableAliasState, AllEntry CallableAliasState),
                condition BoundExpression,
                thenNode BoundNode?,
                elseNode BoundNode?,
                isStatement bool
            ) {
                AfterCondition = afterCondition
                WhenFalse = whenFalse
                ThenState = afterCondition
                Condition = condition
                ThenNode = thenNode
                ElseNode = elseNode
                IsStatement = isStatement
            }
        }

        private sealed class IfLetFrame {
            let Statements ImmutableArray[BoundStatement]
            let ElseLabel BoundLabel
            var Index int32
            var Phase int32
            var ElseEntry(Normal CallableAliasState, AllEntry CallableAliasState)?
            var AfterHeader(Normal CallableAliasState, AllEntry CallableAliasState)
            var ThenState(Normal CallableAliasState, AllEntry CallableAliasState)

            init(
                statements ImmutableArray[BoundStatement],
                elseLabel BoundLabel,
                initial(Normal CallableAliasState, AllEntry CallableAliasState)
            ) {
                Statements = statements
                ElseLabel = elseLabel
                Index = 0
                Phase = 0
                ElseEntry = nil
                AfterHeader = initial
                ThenState = initial
            }
        }

        private sealed class SwitchFrame {
            let IsStatement bool
            let IsVoidExpression bool
            let SwitchArms []?BoundPatternSwitchArm
            let ExprArms []?BoundSwitchExpressionArm
            let BranchStart(Normal CallableAliasState, AllEntry CallableAliasState)
            var DispatchState(Normal CallableAliasState, AllEntry CallableAliasState)
            var Joined(Normal CallableAliasState, AllEntry CallableAliasState)?
            var CanMiss bool
            var ArmIndex int32
            var Phase int32
            var PatternFailure(Normal CallableAliasState, AllEntry CallableAliasState)
            var GuardFailure(Normal CallableAliasState, AllEntry CallableAliasState)

            init(
                isStatement bool,
                isVoidExpression bool,
                switchArms []?BoundPatternSwitchArm,
                exprArms []?BoundSwitchExpressionArm,
                branchStart(Normal CallableAliasState, AllEntry CallableAliasState),
                canMiss bool
            ) {
                IsStatement = isStatement
                IsVoidExpression = isVoidExpression
                SwitchArms = switchArms
                ExprArms = exprArms
                BranchStart = branchStart
                DispatchState = branchStart
                Joined = nil
                CanMiss = canMiss
                ArmIndex = 0
                Phase = 0
                PatternFailure = branchStart
                GuardFailure = branchStart
            }
        }

        private sealed class TryFrame {
            let Node BoundTryStatement
            let HasFinally bool
            let OuterTryReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?
            let BranchStart(Normal CallableAliasState, AllEntry CallableAliasState)
            let OuterTryAssignments HashSet[VariableSymbol]?
            let AssignedInTry HashSet[VariableSymbol]
            var TryState(Normal CallableAliasState, AllEntry CallableAliasState)
            var ExceptionalState(Normal CallableAliasState, AllEntry CallableAliasState)
            var FinallyEntries CallableAliasState
            var JoinedNormal CallableAliasState?
            var JoinedAllEntry CallableAliasState?
            var TryReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?
            var DeclaredStart int32
            var JumpedStart int32
            var ClauseIndex int32
            var Phase int32

            init(
                node BoundTryStatement,
                hasFinally bool,
                outerTryReturnState(Normal CallableAliasState, AllEntry CallableAliasState)?,
                branchStart(Normal CallableAliasState, AllEntry CallableAliasState),
                outerTryAssignments HashSet[VariableSymbol]?,
                assignedInTry HashSet[VariableSymbol]
            ) {
                Node = node
                HasFinally = hasFinally
                OuterTryReturnState = outerTryReturnState
                BranchStart = branchStart
                OuterTryAssignments = outerTryAssignments
                AssignedInTry = assignedInTry
                TryState = branchStart
                ExceptionalState = branchStart
                FinallyEntries = branchStart.AllEntry
                Phase = 0
            }
        }

        private sealed class LoopFrame {
            let Body BoundStatement
            let IterationRunsUserCode bool
            var Previous(Normal CallableAliasState, AllEntry CallableAliasState)

            init(
                body BoundStatement,
                iterationRunsUserCode bool,
                entry(Normal CallableAliasState, AllEntry CallableAliasState)
            ) {
                Body = body
                IterationRunsUserCode = iterationRunsUserCode
                Previous = entry
            }
        }

        private sealed class StructLiteralFrame {
            let Steps List[(Value BoundExpression, InvalidateAfter bool)]
            var Index int32

            init(steps List[(Value BoundExpression, InvalidateAfter bool)]) {
                Steps = steps
                Index = 0
            }
        }

        private enum CallSiteRefMode {
            None,
            RefKindsBeforeApply,
            ImportedParamsBeforeApply,
            ParametersAfterApply,
            ClrCtorAfterApply
        }

        private enum CallSiteIndirectMode {
            None,
            IndirectCall,
            CallableValueInvoke
        }

        private sealed class CallSiteFrame {
            let Arguments ImmutableArray[BoundExpression]
            let RefKinds ImmutableArray[RefKind]
            let Parameters ImmutableArray[ParameterSymbol]
            let ImportedParameters []?ParameterInfo
            let ApplyArguments bool
            let InvalidateUnknownAfter bool
            let RefMode CallSiteRefMode
            let IndirectMode CallSiteIndirectMode
            let IndirectTarget BoundExpression?
            var TargetState(Normal CallableAliasState, AllEntry CallableAliasState)?
            var Snapshots []?CallableProvenance?
            var ArgIndex int32
            var Phase int32

            init(
                arguments ImmutableArray[BoundExpression],
                applyArguments bool,
                refMode CallSiteRefMode = CallSiteRefMode.None,
                refKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind]),
                parameters ImmutableArray[ParameterSymbol] = default(ImmutableArray[ParameterSymbol]),
                importedParameters []?ParameterInfo = nil,
                invalidateUnknownAfter bool = false,
                indirectMode CallSiteIndirectMode = CallSiteIndirectMode.None,
                indirectTarget BoundExpression? = nil
            ) {
                Arguments = arguments
                ApplyArguments = applyArguments
                RefMode = refMode
                RefKinds = refKinds
                Parameters = parameters
                ImportedParameters = importedParameters
                InvalidateUnknownAfter = invalidateUnknownAfter
                IndirectMode = indirectMode
                IndirectTarget = indirectTarget
                ArgIndex = 0
                Phase = 0
            }
        }

        private sealed class ApplyCallableArgsFrame {
            let Snapshots []?CallableProvenance?
            var Previous(Normal CallableAliasState, AllEntry CallableAliasState)
            var Index int32

            init(snapshots []?CallableProvenance?, previous(Normal CallableAliasState, AllEntry CallableAliasState)) {
                Snapshots = snapshots
                Previous = previous
                Index = 0
            }
        }

        private sealed class CallableTargetsFrame {
            let EntryState(Normal CallableAliasState, AllEntry CallableAliasState)
            let Combined List[BoundFunctionLiteralExpression]
            let NormalSet HashSet[BoundFunctionLiteralExpression]?
            let AllSet HashSet[BoundFunctionLiteralExpression]?
            let ArgumentSnapshots []?CallableProvenance?
            var JoinedNormal CallableAliasState?
            var JoinedAllEntry CallableAliasState?
            var Index int32

            init(
                entryState(Normal CallableAliasState, AllEntry CallableAliasState),
                combined List[BoundFunctionLiteralExpression],
                normalSet HashSet[BoundFunctionLiteralExpression]?,
                allSet HashSet[BoundFunctionLiteralExpression]?,
                joinedNormal CallableAliasState?,
                joinedAllEntry CallableAliasState?,
                argumentSnapshots []?CallableProvenance?
            ) {
                EntryState = entryState
                Combined = combined
                NormalSet = normalSet
                AllSet = allSet
                JoinedNormal = joinedNormal
                JoinedAllEntry = joinedAllEntry
                ArgumentSnapshots = argumentSnapshots
                Index = 0
            }
        }

        private sealed class AnalyzeVariablePostState {
            let IsNormalUnknown bool
            let IsExternal bool
            let IsUnknown bool

            init(isNormalUnknown bool, isExternal bool, isUnknown bool) {
                IsNormalUnknown = isNormalUnknown
                IsExternal = isExternal
                IsUnknown = isUnknown
            }
        }

        prop Roots HashSet[VariableSymbol] {
            get;
        }

        // Roots written through an out/ref argument or an address-of operand;
        // always also present in Roots.
        prop WritableReferenceRoots HashSet[VariableSymbol] {
            get;
        }

        prop MayMutateMemberPaths bool {
            get;
            private set;
        }

        // ADR-0208 R12 (#5292): a member, index or indirect write, or user code that may run one
        // (a lambda, a loop header); unlike MayMutateMemberPaths, a plain call does not set it.
        prop MayMutateReferenceStorage bool {
            get;
            private set;
        }

        // ADR-0208 R20 (#5827): the member, index and indirect writes that set MayMutateReferenceStorage.
        // A write that is not in this list sets untypedReferenceStorageWrite.
        private let referenceStorageWrites List[BoundExpression] = List[BoundExpression]()

        // ADR-0208 R21 (#5786, #5832): the by-reference value roots (a struct `this`, a `ref` parameter or local)
        // through which a separate source field or property write stores (cref:StatementBinder.MemberWriteStorage).
        private let byReferenceWriteRoots HashSet[VariableSymbol] = HashSet[VariableSymbol]()

        /// ADR-0208 R21 (#5786, #5832): whether a separate write through a by-reference value receiver can reach the
        /// member facts of [`path`](paramref). Such a write stores a field of the root's own storage, so it keeps the
        /// member facts of that root. Another root can name storage that overlaps it through a type with explicit
        /// layout, so the write removes the member facts of every other root.
        /// @param path The path of the fact.
        /// @returns `true` when a by-reference write can change the members of the path.
        func ByReferenceWritesReach(path AccessPath) bool {
            if byReferenceWriteRoots.Count == 0 || !StatementBinder.HasMemberLinks(path) {
                return false
            }
            let root = StatementBinder.EffectiveMemberRoot(path)
            for writeRoot in byReferenceWriteRoots {
                if root == nil || !object.ReferenceEquals(writeRoot, root) {
                    return true
                }
            }
            return false
        }
        private var untypedReferenceStorageWrite bool = false

        prop HasCallReferenceEffects bool -> callExpressions.Count > 0

        /// ADR-0208 R12 and R20 (#5292, #5827, #5326): whether the statement can store into the storage that the root of
        /// [`path`](paramref) names. A fact on the root itself dies on every reference-storage write or call whose effect
        /// summary can overwrite the root's storage. Root replacement also removes descendant facts, including readonly links.
        /// Typed member writes use (cref:StatementBinder.StorageWriteMayOverwriteRoot); an untyped write remains conservative.
        /// @param path The path of the fact.
        /// @returns `true` when the statement can overwrite the storage of the root.
        func MayWriteStorageOf(path AccessPath) bool {
            if MayMutateReferenceStorage {
                if !StatementBinder.HasMemberLinks(path) || untypedReferenceStorageWrite {
                    return true
                }
                let root = StatementBinder.EffectiveMemberRoot(path)
                if root == nil {
                    return true
                }
                for write in referenceStorageWrites {
                    if StatementBinder.StorageWriteMayOverwriteRoot(write, root.Type) {
                        return true
                    }
                }
            }
            if callExpressions.Count > 0 && callMayWrite != nil {
                let root = StatementBinder.EffectiveMemberRoot(path)
                if root == nil {
                    return true
                }
                if !StatementBinder.IsExternalStorageAlias(root) {
                    return false
                }
                if StatementBinder.CallsMayWriteAliasedStorage(root) {
                    return true
                }
                let chain = StatementBinder.AliasChain(root)
                let targetRoot = chain[chain.Count - 1]
                for call in callExpressions {
                    if callMayWrite!!(call, root) ||
                        (!object.ReferenceEquals(targetRoot, root) && callMayWrite!!(call, targetRoot)) {
                        return true
                    }
                }
            }
            return false
        }

        private func RecordReferenceStorageWrite(write BoundExpression?) {
            MayMutateReferenceStorage = true
            if write != nil && StatementBinder.IsMemberStorageWriteExpression(write.Kind) {
                referenceStorageWrites.Add(write)
            } else {
                untypedReferenceStorageWrite = true
            }
        }

        prop HasMemberStorageWrite bool {
            get;
            private set;
        }

        // A nested try can catch a replacement exception, after the filters of an enclosing try ran.
        prop ContainsTry bool {
            get;
            private set;
        }

        prop VisitedCatchFilters List[ExpressionSyntax] {
            get;
        }

        internal var MeasureStatementEffects bool

        internal prop CanComposeRootEffects bool -> !hasAliasSensitiveOperations &&
            !hasControlTransfer &&
            !ContainsTry &&
            !MayMutateMemberPaths &&
            !MayMutateReferenceStorage &&
            !HasCallReferenceEffects &&
            !MayMutateAnyRoot &&
            !MayMutateGlobalRoots &&
            !MayRunEscapedClosure &&
            writableReferenceAliases.Count == 0 &&
            Roots.All((root VariableSymbol) -> root is LocalVariableSymbol{RefKind: RefKind.None})

        prop AlreadyProcessedExpressions HashSet[BoundExpression]? {
            get;
            set;
        }

        prop NewlyProcessedExpressions HashSet[BoundExpression] -> localProcessedExpressions

        prop ProcessedExpressionExitAliases Dictionary[BoundExpression, HashSet[VariableSymbol]]? {
            get;
            set;
        }

        prop MayMutateAnyRoot bool {
            get;
            private set;
        }

        // Subset of MayMutateAnyRoot: a write through a pointer or reference of
        // unknown origin can reach ANY address-taken local, not just locals a
        // closure assigns.
        prop MayMutateAnyRootViaPointer bool {
            get;
            private set;
        }

        // ADR-0208 R15 (#5237): the node runs source code, so it can run a closure that escaped. A call through a
        // callable value is not in this set.
        prop MayRunEscapedClosure bool {
            get;
            private set;
        }

        prop MayMutateGlobalRoots bool {
            get;
            private set;
        }

        prop MayMutateWritableReferenceRoots bool {
            get;
            private set;
        }

        // A variable with a known local target on any branch is a mixed alias;
        // the exported alias set forgets local bodies, so treat it as unknown
        // rather than external-only (fail-safe).
        prop DefinitelyExternalFunctionValues IEnumerable[VariableSymbol] {
            get {
                if normalCallableState.External.Count == 0 {
                    return Array.Empty[VariableSymbol]()
                }
                let result = List[VariableSymbol](normalCallableState.External.Count)
                for variable in normalCallableState.External {
                    if !normalCallableState.Unknown.Contains(variable) &&
                        !normalCallableState.Literals.ContainsKey(variable) {
                        result.Add(variable)
                    }
                }
                return result
            }
        }

        open override func VisitStatement(node BoundStatement?) {
            if node == nil {
                return
            }
            PushStatement(node)
            if !isProcessingWorkStack {
                ProcessWorkStack()
            }
        }

        open override func VisitExpression(node BoundExpression?) {
            if node == nil {
                return
            }
            PushExpression(node)
            if !isProcessingWorkStack {
                ProcessWorkStack()
            }
        }

        open override func VisitPattern(node BoundPattern?) {
            if node == nil {
                return
            }
            PushPattern(node)
            if !isProcessingWorkStack {
                ProcessWorkStack()
            }
        }

        private func PushStep(
            kind WalkStepKind,
            node object? = nil,
            state object? = nil,
            flag bool = false,
            index int32 = 0
        ) {
            workStack.Add(WalkStep(kind, node, state, flag, index))
        }

        private func PushStatement(node BoundStatement?) {
            if node != nil {
                workStack.Add(WalkStep(WalkStepKind.VisitStatement, node))
            }
        }

        private func PushExpression(node BoundExpression?) {
            if node != nil {
                workStack.Add(WalkStep(WalkStepKind.VisitExpression, node))
            }
        }

        private func PushPattern(node BoundPattern?) {
            if node != nil {
                workStack.Add(WalkStep(WalkStepKind.VisitPattern, node))
            }
        }

        private func PushCondition(node BoundExpression) {
            workStack.Add(WalkStep(WalkStepKind.VisitCondition, node))
        }

        private func PushExpressionList(items ImmutableArray[BoundExpression]) {
            if items.IsDefaultOrEmpty {
                return
            }
            for var i = items.Length - 1; i >= 0; i-- {
                PushExpression(items[i])
            }
        }

        private func PushStatementList(items ImmutableArray[BoundStatement]) {
            if items.IsDefaultOrEmpty {
                return
            }
            for var i = items.Length - 1; i >= 0; i-- {
                PushStatement(items[i])
            }
        }

        private func PushPossiblySkippedStatement(node BoundStatement) {
            PushStep(WalkStepKind.PossiblySkippedStart, node)
        }

        private func PushPossiblySkippedExpression(node BoundExpression?) {
            if node != nil {
                PushStep(WalkStepKind.PossiblySkippedStart, node)
            }
        }

        private func PushPossiblySkippedPattern(node BoundPattern) {
            PushStep(WalkStepKind.PossiblySkippedStart, node)
        }

        private func ProcessWorkStack() {
            let wasProcessing = isProcessingWorkStack
            isProcessingWorkStack = true
            try {
                while workStack.Count > 0 {
                    let topIndex = workStack.Count - 1
                    let step = workStack[topIndex]
                    workStack.RemoveAt(topIndex)
                    switch step.Kind {
                        case WalkStepKind.VisitStatement {
                            ProcessStatement(cast[BoundStatement](step.Node!!))
                        }
                        case WalkStepKind.VisitExpression {
                            ProcessExpression(cast[BoundExpression](step.Node!!))
                        }
                        case WalkStepKind.VisitPattern {
                            ProcessPattern(cast[BoundPattern](step.Node!!))
                        }
                        case WalkStepKind.VisitCondition {
                            ProcessCondition(cast[BoundExpression](step.Node!!))
                        }
                        case WalkStepKind.ConditionAndMid {
                            let (leftTrue, leftFalse) = PopConditionResult()
                            savedStates.Add(leftFalse)
                            RestoreCallableState(leftTrue)
                            PushStep(WalkStepKind.ConditionAndEnd)
                            PushCondition(cast[BoundExpression](step.Node!!))
                        }
                        case WalkStepKind.ConditionAndEnd {
                            let (rightTrue, rightFalse) = PopConditionResult()
                            let leftFalse = PopSavedState()
                            let whenFalse = JoinCallableStates(leftFalse, rightFalse)
                            RestoreCallableState(JoinCallableStates(rightTrue, whenFalse))
                            conditionResults.Add((rightTrue, whenFalse))
                        }
                        case WalkStepKind.ConditionOrMid {
                            let (leftTrue, leftFalse) = PopConditionResult()
                            savedStates.Add(leftTrue)
                            RestoreCallableState(leftFalse)
                            PushStep(WalkStepKind.ConditionOrEnd)
                            PushCondition(cast[BoundExpression](step.Node!!))
                        }
                        case WalkStepKind.ConditionOrEnd {
                            let (rightTrue, rightFalse) = PopConditionResult()
                            let leftTrue = PopSavedState()
                            let whenTrue = JoinCallableStates(leftTrue, rightTrue)
                            RestoreCallableState(JoinCallableStates(whenTrue, rightFalse))
                            conditionResults.Add((whenTrue, rightFalse))
                        }
                        case WalkStepKind.ConditionNegateEnd {
                            let (operandTrue, operandFalse) = PopConditionResult()
                            conditionResults.Add((operandFalse, operandTrue))
                        }
                        case WalkStepKind.ConditionLeafEnd {
                            let after = CaptureCallableState()
                            conditionResults.Add((after, after))
                        }
                        case WalkStepKind.ConditionDiscardResult {
                            PopConditionResult()
                        }
                        case WalkStepKind.PossiblySkippedStart {
                            savedStates.Add(CaptureCallableState())
                            PushStep(WalkStepKind.PossiblySkippedEnd)
                            switch step.Node {
                                case expr is BoundExpression {
                                    PushExpression(expr)
                                }
                                case pattern is BoundPattern {
                                    PushPattern(pattern)
                                }
                                case stmt is BoundStatement {
                                    PushStatement(stmt)
                                }
                            }
                        }
                        case WalkStepKind.PossiblySkippedEnd {
                            let branchStart = PopSavedState()
                            RestoreCallableState(JoinCallableStates(branchStart, CaptureCallableState()))
                        }
                        case WalkStepKind.ExpressionPostChecks {
                            ProcessExpressionPostChecks(cast[BoundExpression](step.Node!!), step.Flag)
                        }
                        case WalkStepKind.VariableDeclarationEnd {
                            let decl = cast[BoundVariableDeclaration](step.Node!!)
                            let inFunctionLiteral = visitedFunctionLiterals.Count > 0
                            normalCallableState = normalCallableState.ApplyVariableDeclaration(
                                decl,
                                inFunctionLiteral,
                                isClosureAssigned,
                                isPlainUnaliasedLocal: IsPlainUnaliasedLocal
                            )
                            allEntryCallableState = allEntryCallableState.ApplyVariableDeclaration(
                                decl,
                                inFunctionLiteral,
                                isClosureAssigned,
                                isPlainUnaliasedLocal: IsPlainUnaliasedLocal
                            )
                        }
                        case WalkStepKind.AssignmentExpressionEnd {
                            let assign = cast[BoundAssignmentExpression](step.Node!!)
                            let protectedGlobalRoot = step.State as GlobalVariableSymbol
                            if assign.Variable != nil {
                                enclosingAssignments.Pop()
                            }
                            if protectedGlobalRoot != nil {
                                enclosingGlobalAssignments.Pop()
                            }
                            if assign.Variable != nil {
                                writableReferenceAliases.Remove(assign.Variable)
                                tryAssignedVariables?.Add(assign.Variable)
                                normalCallableState = normalCallableState.ApplyAssignment(
                                    assign,
                                    pendingConditionalTargets.Count,
                                    mayShareStorage,
                                    tryAssignedVariables,
                                    isClosureAssigned,
                                    IsPlainUnaliasedLocal
                                )
                                allEntryCallableState = allEntryCallableState.ApplyAssignment(
                                    assign,
                                    pendingConditionalTargets.Count,
                                    mayShareStorage,
                                    tryAssignedVariables,
                                    isClosureAssigned,
                                    IsPlainUnaliasedLocal
                                )
                                Roots.Add(assign.Variable)
                                if !assignments.TryGetValue(assign.Variable, out var rootAssignments) {
                                    rootAssignments = List[BoundAssignmentExpression]()
                                    assignments.Add(assign.Variable, rootAssignments)
                                }
                                rootAssignments.Add(assign)
                            }
                        }
                        case WalkStepKind.IndirectAssignmentEnd {
                            let indirectAssign = cast[BoundIndirectAssignmentExpression](step.Node!!)
                            var pointer = indirectAssign.Pointer
                            while pointer is BoundConversionExpression conversion {
                                pointer = conversion.Expression
                            }
                            while pointer is BoundUnaryExpression{
                                Op: {Kind: BoundUnaryOperatorKind.NullAssertion}
                            } assertion {
                                pointer = assertion.Operand
                            }
                            if pointer is BoundAddressOfExpression address {
                                RecordWritableReference(
                                    address.Operand,
                                    invalidateCallableState: true,
                                    isDirectWrite: true
                                )
                            } else if pointer is BoundVariableExpression variable &&
                                writableReferenceAliases.TryGetValue(variable.Variable, out var operand) {
                                RecordWritableReference(operand, invalidateCallableState: true, isDirectWrite: true)
                            } else {
                                MayMutateAnyRoot = true
                                MayMutateAnyRootViaPointer = true
                            }
                        }
                        case WalkStepKind.BinaryRightAndCheck {
                            let bin = cast[BoundBinaryExpression](step.Node!!)
                            if step.Flag && AlreadyProcessedExpressions != nil && visitedFunctionLiterals.Count == 0 {
                                localProcessedExpressions.Add(bin)
                            }
                            PushStep(WalkStepKind.BinaryEqualityCheck, bin)
                            PushExpression(bin.Right)
                        }
                        case WalkStepKind.BinaryEqualityCheck {
                            let bin = cast[BoundBinaryExpression](step.Node!!)
                            if StatementBinder.BinaryEqualityRunsUserCode(bin) {
                                // ADR-0208 R19 (#5710, #5326): structural equality calls `Equals`, which can be user code.
                                MarkMayMutateGlobalRoots(writesReferenceStorage: false)
                                InvalidateCallableStateForUnknownClosure()
                                callExpressions.Add(bin)
                            }
                        }
                        case WalkStepKind.ConstantPatternEnd {
                            let pattern = cast[BoundConstantPattern](step.Node!!)
                            // ADR-0208 R19 (#5593, #5326): the test can call the input's `Equals`, which can be user code.
                            if StatementBinder.ConstantPatternRunsUserCode(pattern) {
                                MarkMayMutateGlobalRoots(writesReferenceStorage: false)
                                InvalidateCallableStateForUnknownClosure()
                                if BoundBinaryOperator.Bind(
                                    SyntaxKind.EqualsEqualsToken,
                                    TypeSymbol.Object,
                                    TypeSymbol.Object
                                ) is {} eqOp {
                                    callExpressions.Add(
                                        BoundBinaryExpression(
                                            pattern.Syntax,
                                            BoundDefaultExpression(pattern.Syntax, pattern.Type),
                                            eqOp,
                                            pattern.Value,
                                            isChecked: false
                                        )
                                    )
                                }
                            }
                        }
                        case WalkStepKind.PropertyPatternField {
                            let propPattern = cast[BoundPropertyPattern](step.Node!!)
                            let index = step.Index
                            if index < propPattern.Fields.Length {
                                let field = propPattern.Fields[index]
                                // A computed property of a pattern runs its getter.
                                if field.Property is {} property &&
                                    StatementBinder.SourcePropertyRunsUserCode(property, propPattern.Type) {
                                    MarkMayMutateGlobalRoots()
                                    InvalidateCallableStateForUnknownClosure()
                                }
                                // ADR-0208 R16 (#5231): so does an imported property that is not on the stable list.
                                if StatementBinder.ClrMemberReadRunsUserCode(field.ClrMember) {
                                    MarkMayMutateGlobalRoots()
                                    InvalidateCallableStateForUnknownClosure()
                                }
                                if index + 1 < propPattern.Fields.Length {
                                    PushStep(WalkStepKind.PropertyPatternField, propPattern, index: index + 1)
                                }
                                PushPossiblySkippedPattern(field.Pattern)
                            }
                        }
                        case WalkStepKind.ReturnStatementEnd {
                            RecordFunctionLiteralReturn()
                        }
                        case WalkStepKind.ConditionalGotoEnd {
                            let condGoto = cast[BoundConditionalGotoStatement](step.Node!!)
                            jumpedRegionLabels.Add(condGoto.Label)
                            if !visitedLabels.Contains(condGoto.Label) {
                                pendingConditionalTargets.Add(condGoto.Label)
                            }
                        }
                        case WalkStepKind.IfAfterCondition {
                            let frame = cast[IfBranchFrame](step.State!!)
                            let (whenTrue, whenFalse) = PopConditionResult()
                            frame.AfterCondition = CaptureCallableState()
                            frame.WhenFalse = whenFalse
                            RestoreCallableState(whenTrue)
                            PushStep(WalkStepKind.IfAfterThen, state: frame)
                            if frame.IsStatement {
                                PushStatement(frame.ThenNode as BoundStatement)
                            } else {
                                PushExpression(frame.ThenNode as BoundExpression)
                            }
                        }
                        case WalkStepKind.IfAfterThen {
                            let frame = cast[IfBranchFrame](step.State!!)
                            frame.ThenState = CaptureCallableState()
                            RestoreCallableState(frame.WhenFalse)
                            PushStep(WalkStepKind.IfAfterElse, state: frame)
                            if frame.IsStatement {
                                PushStatement(frame.ElseNode as BoundStatement)
                            } else {
                                PushExpression(frame.ElseNode as BoundExpression)
                            }
                        }
                        case WalkStepKind.IfAfterElse {
                            let frame = cast[IfBranchFrame](step.State!!)
                            let elseState = CaptureCallableState()
                            if frame.IsStatement {
                                let thenStatement = frame.ThenNode as BoundStatement
                                let elseStatement = frame.ElseNode as BoundStatement
                                var joined(Normal CallableAliasState, AllEntry CallableAliasState)? = nil
                                if !StatementBinder.EndsInUnconditionalExit(thenStatement, gotoExits: false) {
                                    joined = JoinCallableStates(joined, frame.ThenState)
                                }
                                if elseStatement == nil ||
                                    !StatementBinder.EndsInUnconditionalExit(elseStatement, gotoExits: false) {
                                    joined = JoinCallableStates(joined, elseState)
                                }
                                RestoreCallableState(joined ?? frame.AfterCondition)
                            } else {
                                RestoreCallableState(JoinCallableStates(frame.ThenState, elseState))
                            }
                        }
                        case WalkStepKind.IfLetStep {
                            ProcessIfLetStep(cast[IfLetFrame](step.State!!))
                        }
                        case WalkStepKind.SwitchStep {
                            ProcessSwitchStep(cast[SwitchFrame](step.State!!))
                        }
                        case WalkStepKind.TryStep {
                            ProcessTryStep(cast[TryFrame](step.State!!))
                        }
                        case WalkStepKind.LoopStep {
                            ProcessLoopStep(cast[LoopFrame](step.State!!), step.Flag)
                        }
                        case WalkStepKind.StructLiteralStep {
                            let frame = cast[StructLiteralFrame](step.State!!)
                            if step.Flag {
                                normalCallableState = normalCallableState.InvalidateClosureAssigned(
                                    isClosureAssigned,
                                    tryAssignedVariables
                                )
                                allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                                    isClosureAssigned,
                                    tryAssignedVariables
                                )
                            }
                            if frame.Index < frame.Steps.Count {
                                let entry = frame.Steps[frame.Index]
                                frame.Index++
                                PushStep(WalkStepKind.StructLiteralStep, state: frame, flag: entry.InvalidateAfter)
                                PushExpression(entry.Value)
                            }
                        }
                        case WalkStepKind.CallSiteStep {
                            ProcessCallSiteStep(cast[CallSiteFrame](step.State!!))
                        }
                        case WalkStepKind.IndirectCallEmptyArgsEnd {
                            let call = cast[BoundIndirectCallExpression](step.Node!!)
                            let targetState = CaptureCallableState()
                            InvalidateRefKindArguments(call.Arguments, call.ArgumentRefKinds)
                            AnalyzeCallableInvocation(call.Target, targetState, nil)
                        }
                        case WalkStepKind.CallableInvokeEmptyArgsEnd {
                            let call = cast[BoundImportedInstanceCallExpression](step.Node!!)
                            let targetState = CaptureCallableState()
                            InvalidateImportedParameterRefArguments(call.Arguments, call.Method.GetParameters())
                            AnalyzeCallableInvocation(call.Receiver, targetState, nil)
                        }
                        case WalkStepKind.ApplyCallableArgsStep {
                            ProcessApplyCallableArgsStep(cast[ApplyCallableArgsFrame](step.State!!))
                        }
                        case WalkStepKind.ApplyCallableArgPost {
                            let snapshots = cast[[]?CallableProvenance?](step.Node!!)
                            if snapshots!![step.Index] is {} snapshot {
                                if snapshot.IsExternal {
                                    MarkMayMutateGlobalRoots(runsSourceCode: false)
                                }
                                if snapshot.IsNormalUnknown {
                                    normalCallableState = normalCallableState.InvalidateClosureAssigned(
                                        isClosureAssigned,
                                        tryAssignedVariables
                                    )
                                }
                                if snapshot.IsUnknown {
                                    MayMutateAnyRoot = true
                                    allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                                        isClosureAssigned,
                                        tryAssignedVariables
                                    )
                                }
                            }
                        }
                        case WalkStepKind.CallableTargetsStep {
                            ProcessCallableTargetsStep(cast[CallableTargetsFrame](step.State!!))
                        }
                        case WalkStepKind.GotoReplayStep {
                            let frame = cast[GotoReplayFrame](step.State!!)
                            while frame.Index < callableInvocations.Count {
                                let idx = frame.Index
                                let variable = callableInvocations[idx]
                                frame.Index++
                                let currentState = CaptureCallableState()
                                if frame.SeenStates.TryGetValue(variable, out var seenState) {
                                    let joinedState = JoinCallableStates(seenState, currentState)
                                    if idx >= frame.InitialEnd && CallableStatesEqual(seenState, joinedState) {
                                        continue
                                    }
                                    frame.SeenStates[variable] = joinedState
                                } else {
                                    frame.SeenStates[variable] = currentState
                                }
                                PushStep(WalkStepKind.GotoReplayStep, state: frame)
                                AnalyzeCallableVariable(variable)
                                break
                            }
                        }
                        case WalkStepKind.AnalyzeCallableVariablePost {
                            let post = cast[AnalyzeVariablePostState](step.State!!)
                            MayMutateAnyRoot |= post.IsUnknown
                            if post.IsNormalUnknown {
                                normalCallableState = normalCallableState.InvalidateClosureAssigned(
                                    isClosureAssigned,
                                    tryAssignedVariables
                                )
                            }
                            if post.IsUnknown {
                                allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                                    isClosureAssigned,
                                    tryAssignedVariables
                                )
                            }
                            if post.IsExternal {
                                MarkMayMutateGlobalRoots(runsSourceCode: false)
                                MayMutateWritableReferenceRoots = true
                                RecordReferenceStorageWrite(nil)
                            }
                        }
                        case WalkStepKind.FunctionLiteralExit {
                            let frameIdx = literalFrames.Count - 1
                            let frame = literalFrames[frameIdx]
                            literalFrames.RemoveAt(frameIdx)
                            if !StatementBinder.EndsInUnconditionalExit(frame.Body, gotoExits: false) {
                                functionLiteralReturnState = JoinCallableStates(
                                    functionLiteralReturnState,
                                    CaptureCallableState()
                                )
                            }
                            if functionLiteralReturnState is {} exitState {
                                RestoreCallableState(exitState)
                            }
                            functionLiteralReturnState = frame.OuterReturnState
                            functionLiteralTryReturnState = frame.OuterTryReturnState
                            functionLiteralFinallyDepth = frame.OuterFinallyDepth
                            if declaredRegionLabels.Count > frame.DeclaredBefore {
                                declaredRegionLabels.RemoveRange(
                                    frame.DeclaredBefore,
                                    declaredRegionLabels.Count - frame.DeclaredBefore
                                )
                            }
                            if jumpedRegionLabels.Count > frame.JumpedBefore {
                                jumpedRegionLabels.RemoveRange(
                                    frame.JumpedBefore,
                                    jumpedRegionLabels.Count - frame.JumpedBefore
                                )
                            }
                            visitedFunctionLiterals.Remove(frame.Literal)
                        }
                    }
                }
            } finally {
                isProcessingWorkStack = wasProcessing
            }
        }

        private func PopSavedState()(Normal CallableAliasState, AllEntry CallableAliasState) {
            let idx = savedStates.Count - 1
            let state = savedStates[idx]
            savedStates.RemoveAt(idx)
            return state
        }

        private func PopConditionResult()(
            WhenTrue(Normal CallableAliasState, AllEntry CallableAliasState),
            WhenFalse(Normal CallableAliasState, AllEntry CallableAliasState)
        ) {
            let idx = conditionResults.Count - 1
            let result = conditionResults[idx]
            conditionResults.RemoveAt(idx)
            return result
        }

        private func RecordFunctionLiteralReturn() {
            if visitedFunctionLiterals.Count > 0 {
                if functionLiteralFinallyDepth > 0 {
                    functionLiteralTryReturnState = JoinCallableStates(
                        functionLiteralTryReturnState,
                        CaptureCallableState()
                    )
                } else {
                    functionLiteralReturnState = JoinCallableStates(functionLiteralReturnState, CaptureCallableState())
                }
            }
        }

        private func ProcessCondition(expression BoundExpression) {
            switch expression {
                case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.LogicalAnd {
                    PushStep(WalkStepKind.ConditionAndMid, binary.Right)
                    PushCondition(binary.Left)
                }
                case binary is BoundBinaryExpression when binary.Op.Kind == BoundBinaryOperatorKind.LogicalOr {
                    PushStep(WalkStepKind.ConditionOrMid, binary.Right)
                    PushCondition(binary.Left)
                }
                case unary is BoundUnaryExpression when unary.Op.Kind == BoundUnaryOperatorKind.LogicalNegation {
                    PushStep(WalkStepKind.ConditionNegateEnd)
                    PushCondition(unary.Operand)
                }
                default {
                    PushStep(WalkStepKind.ConditionLeafEnd)
                    PushExpression(expression)
                }
            }
        }

        private func ProcessStatement(node BoundStatement) {
            if MeasureStatementEffects {
                CompilationMeasurements.Count("narrowing.effect-node-visits")
            }
            if knownStatements != nil &&
                enclosingAssignments.Count == 0 &&
                enclosingGlobalAssignments.Count == 0 &&
                visitedFunctionLiterals.Count == 0 &&
                tryAssignedVariables == nil &&
                pendingConditionalTargets.Count == 0 &&
                normalCallableState.LocalParameters.Count == 0 &&
                allEntryCallableState.LocalParameters.Count == 0 &&
                writableReferenceAliases.Count == 0 &&
                knownStatements.TryGetValue(node, out var known) {
                Roots.UnionWith(known.AssignedRoots)
                for root in known.AssignedRoots {
                    normalCallableState = normalCallableState.InvalidateVariable(
                        root,
                        mayShareStorage,
                        isClosureAssigned: isClosureAssigned,
                        isPlainUnaliasedLocal: IsPlainUnaliasedLocal
                    )
                    allEntryCallableState = allEntryCallableState.InvalidateVariable(
                        root,
                        mayShareStorage,
                        isClosureAssigned: isClosureAssigned,
                        isPlainUnaliasedLocal: IsPlainUnaliasedLocal
                    )
                }
                CompilationMeasurements.Count("narrowing.effects-child-reuses")
                return
            }
            if node is BoundLoopStatement or
                BoundLabelStatement or
                BoundGotoStatement or
                BoundConditionalGotoStatement or
                BoundReturnStatement or
                BoundThrowStatement or
                BoundRethrowStatement {
                hasControlTransfer = true
            }
            if node is BoundLocalFunctionDeclaration or BoundVariableDeclaration {
                hasAliasSensitiveOperations = true
            }
            if node is BoundLoopStatement loop {
                declaredRegionLabels.Add(loop.BreakLabel)
                if loop.ContinueLabel is {} continueLabel {
                    declaredRegionLabels.Add(continueLabel)
                }
            }
            if node is BoundLabelStatement label {
                declaredRegionLabels.Add(label.Label)
                visitedLabels.Add(label.Label)
                pendingConditionalTargets.Remove(label.Label)
                callableInvocationCountsAtLabel[label.Label] = callableInvocations.Count
            } else if node is BoundGotoStatement gotoStatement {
                jumpedRegionLabels.Add(gotoStatement.Label)
                if !visitedLabels.Contains(gotoStatement.Label) {
                    pendingConditionalTargets.Add(gotoStatement.Label)
                } else if callableInvocationCountsAtLabel.TryGetValue(gotoStatement.Label, out var invocationStart) &&
                    invocationStart < callableInvocations.Count {
                    PushStep(
                        WalkStepKind.GotoReplayStep,
                        state: GotoReplayFrame(invocationStart, callableInvocations.Count)
                    )
                }
            }
            switch node.Kind {
                case BoundNodeKind.BlockStatement {
                    let block = cast[BoundBlockStatement](node)
                    let statements = block.Statements
                    let count = statements.Length
                    if block.Syntax is IfLetStatementSyntax &&
                        count >= 5 &&
                        statements[count - 4] is BoundGotoStatement endGoto &&
                        statements[count - 3] is BoundLabelStatement elseLabel &&
                        statements[count - 1] is BoundLabelStatement endLabel &&
                        endGoto.Label == endLabel.Label {
                        let frame = IfLetFrame(statements, elseLabel.Label, CaptureCallableState())
                        PushStep(WalkStepKind.IfLetStep, state: frame)
                    } else {
                        PushStatementList(statements)
                    }
                }
                case BoundNodeKind.VariableDeclaration {
                    let decl = cast[BoundVariableDeclaration](node)
                    if decl.Initializer != nil && TryGetWritableReferenceOperand(decl.Initializer, out var operand) {
                        writableReferenceAliases[decl.Variable] = operand
                    }
                    PushStep(WalkStepKind.VariableDeclarationEnd, decl)
                    if decl.Initializer != nil {
                        PushExpression(decl.Initializer)
                    }
                }
                case BoundNodeKind.LocalFunctionDeclaration {
                    PushExpression((cast[BoundLocalFunctionDeclaration](node)).Literal)
                }
                case BoundNodeKind.IfStatement {
                    let ifStmt = cast[BoundIfStatement](node)
                    let frame = IfBranchFrame(
                        CaptureCallableState(),
                        CaptureCallableState(),
                        ifStmt.Condition,
                        ifStmt.ThenStatement,
                        ifStmt.ElseStatement,
                        isStatement: true
                    )
                    PushStep(WalkStepKind.IfAfterCondition, state: frame)
                    PushCondition(ifStmt.Condition)
                }
                case BoundNodeKind.ForInfiniteStatement {
                    let loopStmt = cast[BoundForInfiniteStatement](node)
                    StartLoopBodyFixedPoint(loopStmt.Body, iterationRunsUserCode: false)
                }
                case BoundNodeKind.ForEllipsisStatement {
                    let loopStmt = cast[BoundForEllipsisStatement](node)
                    PushStep(
                        WalkStepKind.LoopStep,
                        state: LoopFrame(loopStmt.Body, false, CaptureCallableState()),
                        flag: false
                    )
                    PushExpression(loopStmt.UpperBound)
                    PushExpression(loopStmt.LowerBound)
                }
                case BoundNodeKind.ForRangeStatement {
                    let loopStmt = cast[BoundForRangeStatement](node)
                    let runsUserCode = loopStmt.IterationKind != ForRangeKind.Indexed
                    let frame = LoopFrame(loopStmt.Body, runsUserCode, CaptureCallableState())
                    // ADR-0208 R11 (#5170): lowering adds GetEnumerator, MoveNext and Current calls, and an
                    // iterator body runs inside them. Indexed iteration runs no user code.
                    PushStep(WalkStepKind.LoopStep, state: frame, flag: false)
                    PushExpression(loopStmt.Collection)
                }
                case BoundNodeKind.AwaitForRangeStatement {
                    let loopStmt = cast[BoundAwaitForRangeStatement](node)
                    let frame = LoopFrame(loopStmt.Body, true, CaptureCallableState())
                    PushStep(WalkStepKind.LoopStep, state: frame, flag: false)
                    PushExpression(loopStmt.Stream)
                }
                case BoundNodeKind.LabelStatement,
                BoundNodeKind.GotoStatement,
                BoundNodeKind.RethrowStatement,
                BoundNodeKind.AwaitYieldPoint,
                BoundNodeKind.AwaitResumePoint { }
                case BoundNodeKind.ConditionalGotoStatement {
                    let condGoto = cast[BoundConditionalGotoStatement](node)
                    PushStep(WalkStepKind.ConditionalGotoEnd, condGoto)
                    PushExpression(condGoto.Condition)
                }
                case BoundNodeKind.ReturnStatement {
                    let ret = cast[BoundReturnStatement](node)
                    if ret.Expression != nil {
                        if visitedFunctionLiterals.Count > 0 {
                            PushStep(WalkStepKind.ReturnStatementEnd)
                        }
                        PushExpression(ret.Expression)
                    } else {
                        RecordFunctionLiteralReturn()
                    }
                }
                case BoundNodeKind.ExpressionStatement {
                    PushExpression((cast[BoundExpressionStatement](node)).Expression)
                }
                case BoundNodeKind.TryStatement {
                    let tryStmt = cast[BoundTryStatement](node)
                    ContainsTry = true
                    if tryStmt.Syntax is TryStatementSyntax trySyntax {
                        for clause in trySyntax.CatchClauses {
                            if clause.Filter != nil {
                                VisitedCatchFilters.Add(clause.Filter)
                            }
                        }
                    }
                    let hasFinally = tryStmt.FinallyBlock != nil && visitedFunctionLiterals.Count > 0
                    let outerTryReturnState = functionLiteralTryReturnState
                    if hasFinally {
                        functionLiteralFinallyDepth++
                        functionLiteralTryReturnState = nil
                    }
                    let branchStart = CaptureCallableState()
                    let outerTryAssignments = tryAssignedVariables
                    let assignedInTry = HashSet[VariableSymbol]()
                    tryAssignedVariables = assignedInTry
                    let frame = TryFrame(
                        tryStmt,
                        hasFinally,
                        outerTryReturnState,
                        branchStart,
                        outerTryAssignments,
                        assignedInTry
                    )
                    frame.Phase = 1
                    PushStep(WalkStepKind.TryStep, state: frame)
                    PushStatement(tryStmt.TryBlock)
                }
                case BoundNodeKind.ThrowStatement {
                    PushExpression((cast[BoundThrowStatement](node)).Expression)
                }
                case BoundNodeKind.PatternSwitchStatement {
                    let sw = cast[BoundPatternSwitchStatement](node)
                    let frame = SwitchFrame(
                        isStatement: true,
                        isVoidExpression: false,
                        sw.GetDispatchArms().ToArray(),
                        nil,
                        CaptureCallableState(),
                        canMiss: !sw.IsExhaustive
                    )
                    PushStep(WalkStepKind.SwitchStep, state: frame)
                    PushExpression(sw.Discriminant)
                }
                case BoundNodeKind.GoStatement {
                    let goStmt = cast[BoundGoStatement](node)
                    if goStmt.Sink != nil {
                        PushExpression(goStmt.Sink)
                    }
                    PushExpression(goStmt.Expression)
                }
                case BoundNodeKind.FixedStatement {
                    let fixedStmt = cast[BoundFixedStatement](node)
                    PushStatement(fixedStmt.Body)
                    PushExpression(fixedStmt.PinnedSource)
                }
                case BoundNodeKind.YieldStatement {
                    PushExpression((cast[BoundYieldStatement](node)).Expression)
                }
                default {
                    throw InvalidOperationException("BoundTreeWalker: unexpected statement kind '${node.Kind}'.")
                }
            }
        }

        private func ProcessIfLetStep(frame IfLetFrame) {
            let statements = frame.Statements
            let count = statements.Length
            if frame.Phase == 0 {
                while frame.Index < count - 5 {
                    let current = statements[frame.Index]
                    frame.Index++
                    if current is BoundConditionalGotoStatement condGoto &&
                        condGoto.Label == frame.ElseLabel &&
                        !condGoto.JumpIfTrue {
                        frame.Phase = 1
                        PushStep(WalkStepKind.IfLetStep, state: frame)
                        PushCondition(condGoto.Condition)
                        return
                    }
                    frame.Phase = 0
                    PushStep(WalkStepKind.IfLetStep, state: frame)
                    PushStatement(current)
                    return
                }
                frame.AfterHeader = CaptureCallableState()
                frame.Phase = 2
                PushStep(WalkStepKind.IfLetStep, state: frame)
                PushStatement(statements[count - 5])
                return
            }
            if frame.Phase == 1 {
                let (whenTrue, whenFalse) = PopConditionResult()
                frame.ElseEntry = JoinCallableStates(frame.ElseEntry, whenFalse)
                RestoreCallableState(whenTrue)
                frame.Phase = 0
                PushStep(WalkStepKind.IfLetStep, state: frame)
                return
            }
            if frame.Phase == 2 {
                frame.ThenState = CaptureCallableState()
                RestoreCallableState(frame.ElseEntry ?? frame.AfterHeader)
                frame.Phase = 3
                PushStep(WalkStepKind.IfLetStep, state: frame)
                PushStatement(statements[count - 2])
                return
            }
            let elseState = CaptureCallableState()
            let thenStatement = statements[count - 5]
            let elseStatement = statements[count - 2]
            var joined(Normal CallableAliasState, AllEntry CallableAliasState)? = nil
            if !StatementBinder.EndsInUnconditionalExit(thenStatement, gotoExits: false) {
                joined = JoinCallableStates(joined, frame.ThenState)
            }
            if !StatementBinder.EndsInUnconditionalExit(elseStatement, gotoExits: false) {
                joined = JoinCallableStates(joined, elseState)
            }
            RestoreCallableState(joined ?? frame.AfterHeader)
        }

        private func ProcessSwitchStep(frame SwitchFrame) {
            if frame.Phase == 0 {
                let branchStart = CaptureCallableState()
                let updated = SwitchFrame(
                    frame.IsStatement,
                    frame.IsVoidExpression,
                    frame.SwitchArms,
                    frame.ExprArms,
                    branchStart,
                    frame.CanMiss
                )
                let armCount = if updated.IsStatement { updated.SwitchArms!!.Length } else { updated.ExprArms!!.Length }
                if armCount == 0 {
                    if updated.CanMiss && (updated.IsStatement || updated.IsVoidExpression) {
                        updated.Joined = JoinCallableStates(updated.Joined, updated.DispatchState)
                    }
                    RestoreCallableState(updated.Joined ?? updated.BranchStart)
                    return
                }
                updated.Phase = 1
                RestoreCallableState(updated.DispatchState)
                PushStep(WalkStepKind.SwitchStep, state: updated)
                PushPattern(
                    if updated.IsStatement { updated.SwitchArms!![0].Pattern } else { updated.ExprArms!![0].Pattern }
                )
                return
            }
            if frame.IsStatement {
                let arms = frame.SwitchArms!!
                let arm = arms[frame.ArmIndex]
                if frame.Phase == 1 {
                    frame.PatternFailure = CaptureCallableState()
                    frame.Phase = 2
                    PushStep(WalkStepKind.SwitchStep, state: frame)
                    PushExpression(arm.Guard)
                    return
                }
                if frame.Phase == 2 {
                    frame.GuardFailure = CaptureCallableState()
                    frame.Phase = 3
                    PushStep(WalkStepKind.SwitchStep, state: frame)
                    PushStatement(arm.Body)
                    return
                }
                if !StatementBinder.EndsInUnconditionalExit(arm.Body, gotoExits: false) {
                    frame.Joined = JoinCallableStates(frame.Joined, CaptureCallableState())
                }
                if arm.IsCatchAll {
                    frame.CanMiss = false
                } else {
                    frame.DispatchState = if arm.Guard == nil {
                        frame.PatternFailure
                    } else if arm.PatternMatchesAllInputs {
                        frame.GuardFailure
                    } else {
                        JoinCallableStates(frame.PatternFailure, frame.GuardFailure)
                    }
                }
                frame.ArmIndex++
                if frame.ArmIndex < arms.Length {
                    frame.Phase = 1
                    RestoreCallableState(frame.DispatchState)
                    PushStep(WalkStepKind.SwitchStep, state: frame)
                    PushPattern(arms[frame.ArmIndex].Pattern)
                    return
                }
                if frame.CanMiss {
                    frame.Joined = JoinCallableStates(frame.Joined, frame.DispatchState)
                }
                RestoreCallableState(frame.Joined ?? frame.BranchStart)
                return
            }
            let arms = frame.ExprArms!!
            let arm = arms[frame.ArmIndex]
            if frame.Phase == 1 {
                frame.PatternFailure = CaptureCallableState()
                frame.Phase = 2
                PushStep(WalkStepKind.SwitchStep, state: frame)
                PushExpression(arm.Guard)
                return
            }
            if frame.Phase == 2 {
                frame.GuardFailure = CaptureCallableState()
                frame.Phase = 3
                PushStep(WalkStepKind.SwitchStep, state: frame)
                PushExpression(arm.Result)
                return
            }
            var done = false
            frame.Joined = JoinCallableStates(frame.Joined, CaptureCallableState())
            if arm.IsCatchAll {
                frame.CanMiss = false
                done = true
            } else {
                frame.DispatchState = if arm.Guard == nil {
                    frame.PatternFailure
                } else if arm.PatternMatchesAllInputs {
                    frame.GuardFailure
                } else {
                    JoinCallableStates(frame.PatternFailure, frame.GuardFailure)
                }
            }
            frame.ArmIndex++
            if !done && frame.ArmIndex < arms.Length {
                frame.Phase = 1
                RestoreCallableState(frame.DispatchState)
                PushStep(WalkStepKind.SwitchStep, state: frame)
                PushPattern(arms[frame.ArmIndex].Pattern)
                return
            }
            if frame.CanMiss && frame.IsVoidExpression {
                frame.Joined = JoinCallableStates(frame.Joined, frame.DispatchState)
            }
            RestoreCallableState(frame.Joined ?? frame.BranchStart)
        }

        private func ProcessTryStep(frame TryFrame) {
            let node = frame.Node
            if frame.Phase == 1 {
                tryAssignedVariables = frame.OuterTryAssignments
                frame.OuterTryAssignments?.UnionWith(frame.AssignedInTry)
                frame.TryState = CaptureCallableState()
                frame.ExceptionalState = (
                    frame.BranchStart.Normal.InvalidateVariables(frame.AssignedInTry),
                    frame.BranchStart.AllEntry.InvalidateVariables(frame.AssignedInTry)
                )
                frame.ClauseIndex = 0
                frame.Phase = 2
                // Fall through to find first filter prepass.
            }
            if frame.Phase == 2 {
                while frame.ClauseIndex < node.CatchClauses.Length {
                    let clause = node.CatchClauses[frame.ClauseIndex]
                    frame.ClauseIndex++
                    if clause.Filter != nil {
                        RestoreCallableState(frame.ExceptionalState)
                        frame.Phase = 3
                        PushStep(WalkStepKind.TryStep, state: frame)
                        PushExpression(clause.Filter)
                        return
                    }
                }
                frame.Phase = 4
            } else if frame.Phase == 3 {
                frame.ExceptionalState = JoinCallableStates(frame.ExceptionalState, CaptureCallableState())
                frame.Phase = 2
                PushStep(WalkStepKind.TryStep, state: frame)
                return
            }
            if frame.Phase == 4 {
                frame.FinallyEntries = CallableAliasState.Join(frame.TryState.AllEntry, frame.ExceptionalState.AllEntry)
                let tryExits = StatementBinder.EndsInUnconditionalExit(node.TryBlock, gotoExits: false)
                frame.JoinedNormal = if tryExits { nil } else { frame.TryState.Normal }
                frame.JoinedAllEntry = if tryExits { nil } else { frame.TryState.AllEntry }
                frame.ClauseIndex = 0
                frame.Phase = 5
            }
            if frame.Phase == 5 {
                if frame.ClauseIndex < node.CatchClauses.Length {
                    let clause = node.CatchClauses[frame.ClauseIndex]
                    RestoreCallableState(frame.ExceptionalState)
                    frame.Phase = 6
                    PushStep(WalkStepKind.TryStep, state: frame)
                    PushStatement(clause.Body)
                    if clause.Filter != nil {
                        PushExpression(clause.Filter)
                    }
                    return
                }
                frame.Phase = 7
            } else if frame.Phase == 6 {
                let clause = node.CatchClauses[frame.ClauseIndex]
                frame.ClauseIndex++
                let catchState = CaptureCallableState()
                frame.FinallyEntries = CallableAliasState.Join(frame.FinallyEntries, catchState.AllEntry)
                if !StatementBinder.EndsInUnconditionalExit(clause.Body, gotoExits: false) {
                    frame.JoinedNormal = CallableAliasState.Join(frame.JoinedNormal, catchState.Normal)
                    frame.JoinedAllEntry = CallableAliasState.Join(frame.JoinedAllEntry, catchState.AllEntry)
                }
                if frame.ClauseIndex < node.CatchClauses.Length {
                    frame.Phase = 5
                    PushStep(WalkStepKind.TryStep, state: frame)
                    return
                }
                frame.Phase = 7
            }
            if frame.Phase == 7 {
                let tryReturnState = functionLiteralTryReturnState
                if frame.HasFinally {
                    functionLiteralFinallyDepth--
                    functionLiteralTryReturnState = frame.OuterTryReturnState
                    if tryReturnState is {} returningState {
                        frame.FinallyEntries = CallableAliasState.Join(frame.FinallyEntries, returningState.AllEntry)
                    }
                }
                if node.FinallyBlock != nil {
                    frame.TryReturnState = tryReturnState
                    frame.DeclaredStart = declaredRegionLabels.Count
                    frame.JumpedStart = jumpedRegionLabels.Count
                    let finallyNormalEntry = if tryReturnState is {} returningEntry {
                        CallableAliasState.Join(frame.JoinedNormal, returningEntry.Normal)
                    } else {
                        frame.JoinedNormal
                    }
                    normalCallableState = finallyNormalEntry ?? frame.FinallyEntries
                    allEntryCallableState = frame.FinallyEntries
                    frame.Phase = 8
                    PushStep(WalkStepKind.TryStep, state: frame)
                    PushStatement(node.FinallyBlock)
                } else {
                    normalCallableState = frame.JoinedNormal ?? frame.FinallyEntries
                    allEntryCallableState = frame.JoinedAllEntry ?? frame.FinallyEntries
                }
                return
            }
            if frame.HasFinally &&
                frame.TryReturnState != nil &&
                !StatementBinder.EndsInUnconditionalExit(node.FinallyBlock, gotoExits: false) {
                let returnAfterFinally = CaptureCallableState()
                if functionLiteralFinallyDepth > 0 {
                    functionLiteralTryReturnState = JoinCallableStates(
                        functionLiteralTryReturnState,
                        returnAfterFinally
                    )
                } else {
                    functionLiteralReturnState = JoinCallableStates(functionLiteralReturnState, returnAfterFinally)
                }
            }
            if frame.JoinedNormal == nil ||
                StatementBinder.EndsInUnconditionalExit(node.FinallyBlock, gotoExits: false) ||
                HasEscapingRegionJump(frame.DeclaredStart, frame.JumpedStart) {
                normalCallableState = allEntryCallableState
            }
        }

        private func StartLoopBodyFixedPoint(body BoundStatement, iterationRunsUserCode bool) {
            if iterationRunsUserCode {
                MarkMayMutateGlobalRoots()
            }
            let frame = LoopFrame(body, iterationRunsUserCode, CaptureCallableState())
            PushStep(WalkStepKind.LoopStep, state: frame, flag: true)
            PushStatement(body)
        }

        private func ProcessLoopStep(frame LoopFrame, afterIteration bool) {
            if !afterIteration {
                if frame.IterationRunsUserCode {
                    MarkMayMutateGlobalRoots()
                }
                frame.Previous = CaptureCallableState()
                PushStep(WalkStepKind.LoopStep, state: frame, flag: true)
                PushStatement(frame.Body)
                return
            }
            if frame.IterationRunsUserCode {
                MarkMayMutateGlobalRoots()
            }
            MergeCallableState(frame.Previous)
            let joined = CaptureCallableState()
            if CallableStatesEqual(frame.Previous, joined) {
                RestoreCallableState(joined)
                return
            }
            frame.Previous = joined
            RestoreCallableState(joined)
            PushStep(WalkStepKind.LoopStep, state: frame, flag: true)
            PushStatement(frame.Body)
        }

        private func ProcessExpression(node BoundExpression) {
            if node is BoundCallOperationExpression{IsElidedConditionalCall: true} {
                return
            }
            if IsCallableType(node.Type) ||
                node is BoundCallOperationExpression or
                BoundFunctionLiteralExpression or
                BoundFunctionPointerInvocationExpression or
                BoundAddressOfExpression or
                BoundConditionalAddressExpression {
                hasAliasSensitiveOperations = true
            }
            if AlreadyProcessedExpressions != nil &&
                visitedFunctionLiterals.Count == 0 &&
                (AlreadyProcessedExpressions!!.Contains(node) || !localProcessedExpressions.Add(node)) {
                if ProcessedExpressionExitAliases != nil &&
                    ProcessedExpressionExitAliases!!.TryGetValue(node, out var exitAliases) {
                    normalCallableState = normalCallableState.WithExternalOnly(exitAliases, isClosureAssigned)
                    allEntryCallableState = allEntryCallableState.WithExternalOnly(exitAliases, isClosureAssigned)
                }
                return
            }
            let isStableSystemIndexOp = StatementBinder.IsStableSystemIndexOperation(node)
            // ADR-0208 R20 and R21 (#5796, #5786): a source property or field write into storage that no other
            // field overlaps is classified below. Every other member write removes every member-bearing path.
            let storage = StatementBinder.MemberWriteStorage(node)
            let separateSourceWrite = storage.Separate
            if separateSourceWrite && storage.ByReferenceRoot is {} byReferenceRoot {
                byReferenceWriteRoots.Add(byReferenceRoot)
            }
            if !isStableSystemIndexOp &&
                StatementBinder.IsPotentiallyMutatingMemberPathExpression(node.Kind) &&
                !separateSourceWrite {
                MayMutateMemberPaths = true
            }
            if StatementBinder.IsMemberStorageWriteExpression(node.Kind) ||
                (
                    !isStableSystemIndexOp &&
                        StatementBinder.IsPotentiallyMutatingMemberPathExpression(node.Kind) &&
                        node is not BoundCallOperationExpression &&
                        node is not BoundConstructorCallExpression &&
                        node is not BoundBaseClassCallExpression{IsPropertyAccessor: false}
                ) {
                RecordReferenceStorageWrite(node)
            }
            // ADR-0208 R14 (#5215, #5599, #5786): a source accessor with user code is a call.
            // A constructor or init-accessor write to a get-only or init-only auto property can also
            // overwrite a stable property link (SmartCastStability.IsStableProperty).
            let sourcePropertyRunsUserCode = StatementBinder.SourcePropertyAccessRunsUserCode(node)
            let writesStableAutoProperty = node is BoundPropertyAssignmentExpression propAssign &&
                (!propAssign.Property.HasSetter || propAssign.Property.IsInitOnly)
            // ADR-0208 R21 (#5786): a write of a `var` field stores no link of a stable path
            // (SmartCastStability.IsStableField). A constructor write of a `let` field can store a link.
            let writesStableField = node is BoundFieldAssignmentExpression fieldAssign && fieldAssign.Field.IsReadOnly
            if sourcePropertyRunsUserCode || writesStableAutoProperty || writesStableField {
                MayMutateMemberPaths = true
            }
            if StatementBinder.IsMemberStorageWriteExpression(node.Kind) &&
                (!separateSourceWrite || sourcePropertyRunsUserCode || writesStableAutoProperty || writesStableField) {
                HasMemberStorageWrite = true
            }
            var runsEscapedClosureHere = false
            // ADR-0208 R16 and R17 (#5231, #5532): an imported accessor that is not on the stable list is a call,
            // like a source accessor.
            if StatementBinder.ClrAccessRunsUserCode(node) {
                MarkMayMutateGlobalRoots(invalidateCallableAliases: false)
                runsEscapedClosureHere = true
            }
            let sourceConstructionRunsUserCode = node is BoundConstructorCallExpression or
                BoundStructLiteralExpression &&
                StatementBinder.HasDirectCalleeEffects(node)
            // ADR-0208 R11 (#5170): any call, property getter or constructor
            // with user code may assign a mutable global. A static member access runs the type initializer (#5504).
            if sourcePropertyRunsUserCode ||
                sourceConstructionRunsUserCode ||
                StatementBinder.StaticMemberAccessRunsUserCode(node) ||
                node is BoundClrConversionCallExpression {
                MarkMayMutateGlobalRoots(invalidateCallableAliases: false)
                if node is not BoundStructLiteralExpression {
                    runsEscapedClosureHere = true
                }
            }
            // A custom interpolated-string handler constructs the handler and calls its AppendLiteral /
            // AppendFormatted methods; the default handler calls `ToString` on a hole of a type other than a
            // built-in value or a string.
            if node is BoundInterpolatedStringExpression interpolation {
                if interpolation.Handler != nil {
                    MarkMayMutateGlobalRoots(writesReferenceStorage: false, invalidateCallableAliases: false)
                    runsEscapedClosureHere = true
                    callExpressions.Add(interpolation)
                } else {
                    for part in interpolation.Parts {
                        if part.Value is {} hole &&
                            hole.Type != TypeSymbol.String &&
                            !TypeSymbol.IsLegalPointeeType(hole.Type) {
                            MarkMayMutateGlobalRoots(writesReferenceStorage: false, invalidateCallableAliases: false)
                            runsEscapedClosureHere = true
                            callExpressions.Add(interpolation)
                            break
                        }
                    }
                }
            }
            if StatementBinder.NativeMapAccessRunsUserCode(node) {
                MayMutateMemberPaths = true
                MarkMayMutateGlobalRoots(invalidateCallableAliases: false)
                runsEscapedClosureHere = true
            }
            if node is BoundFunctionLiteralExpression nestedLiteral &&
                !nestedLiteral.CapturedVariables.IsDefaultOrEmpty {
                normalCallableState = normalCallableState.AddCapturedVariables(nestedLiteral.CapturedVariables)
                allEntryCallableState = allEntryCallableState.AddCapturedVariables(nestedLiteral.CapturedVariables)
            }
            if StatementBinder.HasDirectCalleeEffects(node) && !IsCallableValueInvocation(node) {
                // Struct literals invalidate callable state at each execution phase in VisitStructLiteralExpression.
                if node is not BoundStructLiteralExpression {
                    MarkRunsEscapedClosure(invalidateCallableAliases: false)
                    runsEscapedClosureHere = true
                }
                callExpressions.Add(node)
            }
            if node is BoundBaseClassCallExpression baseClassCall {
                if !baseClassCall.IsPropertyAccessor && baseClassCall.Method != nil {
                    MarkMayMutateGlobalRoots(writesReferenceStorage: false, invalidateCallableAliases: false)
                    runsEscapedClosureHere = true
                }
            }
            if node is BoundCallOperationExpression call && callMayWrite != nil && callMayWrite(call, nil) {
                MarkMayMutateGlobalRoots(writesReferenceStorage: false, invalidateCallableAliases: false)
                runsEscapedClosureHere = true
            } else if node is BoundCallOperationExpression{CalledFunction: FunctionSymbol function} {
                // ADR-0208 R12 (#5292, #5663, #5665, amendment A3): a plain function call does not write by-reference storage.
                // A property accessor, an indexer accessor, or a conversion operator can write the storage.
                MarkMayMutateGlobalRoots(
                    writesReferenceStorage: (function.MethodKind is MethodKind.PropertyGet or MethodKind.PropertySet) ||
                        StatementBinder.IsConversionOperator(function),
                    invalidateCallableAliases: false
                )
                runsEscapedClosureHere = true
                if function.HasCaptures {
                    MayMutateAnyRoot = true
                }
            }
            if node is BoundCallOperationExpression call {
                RecordCallSiteAliasing(call)
            }

            let needsPostChecks = runsEscapedClosureHere || node is BoundCallOperationExpression
            if IsLeafExpression(node.Kind) {
                if needsPostChecks {
                    ProcessExpressionPostChecks(node, runsEscapedClosureHere)
                }
                return
            }
            if needsPostChecks {
                PushStep(WalkStepKind.ExpressionPostChecks, node, flag: runsEscapedClosureHere)
            }

            switch node.Kind {
                case BoundNodeKind.MethodGroupExpression {
                    PushExpression((cast[BoundMethodGroupExpression](node)).Receiver)
                }
                case BoundNodeKind.AssignmentExpression {
                    let assign = cast[BoundAssignmentExpression](node)
                    let assignedValue = UnwrapCallable(assign.Expression)
                    if !assignedValue.Type.IsValueType && !(assignedValue is BoundLiteralExpression{Value: nil}) {
                        // Erased callable copies still transfer provenance in evaluation order.
                        hasAliasSensitiveOperations = true
                    }
                    let protectedGlobalRoot GlobalVariableSymbol? = assign.Variable as GlobalVariableSymbol
                    if protectedGlobalRoot != nil {
                        enclosingGlobalAssignments.Push(protectedGlobalRoot)
                    }
                    if assign.Variable != nil {
                        enclosingAssignments.Push(assign.Variable)
                    }
                    PushStep(WalkStepKind.AssignmentExpressionEnd, assign, protectedGlobalRoot)
                    PushExpression(assign.Expression)
                }
                case BoundNodeKind.UnaryExpression {
                    PushExpression((cast[BoundUnaryExpression](node)).Operand)
                }
                case BoundNodeKind.BinaryExpression {
                    let bin = cast[BoundBinaryExpression](node)
                    if bin.Op.Kind is BoundBinaryOperatorKind.LogicalAnd or BoundBinaryOperatorKind.LogicalOr {
                        PushStep(WalkStepKind.ConditionDiscardResult)
                        PushCondition(bin)
                    } else if bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce {
                        PushPossiblySkippedExpression(bin.Right)
                        PushExpression(bin.Left)
                    } else if bin.Left is not BoundBinaryExpression {
                        PushStep(WalkStepKind.BinaryEqualityCheck, bin)
                        PushExpression(bin.Right)
                        PushExpression(bin.Left)
                    } else {
                        let spine = List[BoundBinaryExpression]()
                        var current BoundExpression = bin
                        while current is BoundBinaryExpression stepBin &&
                            stepBin
                                .Op
                                .Kind is not(
                                    BoundBinaryOperatorKind.LogicalAnd or
                                        BoundBinaryOperatorKind.LogicalOr or
                                        BoundBinaryOperatorKind.NullCoalesce
                                ) {
                            spine.Add(stepBin)
                            let left = stepBin.Left
                            if AlreadyProcessedExpressions != nil &&
                                visitedFunctionLiterals.Count == 0 &&
                                (
                                    AlreadyProcessedExpressions!!.Contains(left) ||
                                        localProcessedExpressions.Contains(left)
                                ) {
                                current = left
                                break
                            }
                            current = left
                        }
                        for var i = 0; i < spine.Count; i++ {
                            let stepBin = spine[i]
                            PushStep(
                                WalkStepKind.BinaryRightAndCheck,
                                stepBin,
                                flag: !object.ReferenceEquals(stepBin, bin)
                            )
                        }
                        PushExpression(current)
                    }
                }
                case BoundNodeKind.CallExpression {
                    let call = cast[BoundCallExpression](node)
                    PushCallableArguments(call.Arguments)
                }
                case BoundNodeKind.FunctionPointerInvocationExpression {
                    let call = cast[BoundFunctionPointerInvocationExpression](node)
                    if call.Arguments.Length > 0 || call.FunctionPointerType.ParameterTypes.Length > 0 {
                        let frame = CallSiteFrame(
                            call.Arguments,
                            applyArguments: true,
                            refMode: CallSiteRefMode.ParametersAfterApply,
                            parameters: call.FunctionPointerType.GetParameters()
                        )
                        PushStep(WalkStepKind.CallSiteStep, state: frame)
                    }
                    PushExpression(call.Pointer)
                }
                case BoundNodeKind.ConversionExpression {
                    PushExpression((cast[BoundConversionExpression](node)).Expression)
                }
                case BoundNodeKind.ImportedCallExpression {
                    let call = cast[BoundImportedCallExpression](node)
                    PushCallableArguments(call.Arguments, call.Function.Method)
                }
                case BoundNodeKind.ImportedInstanceCallExpression {
                    let call = cast[BoundImportedInstanceCallExpression](node)
                    if IsCallableValueInvocation(call) {
                        if call.Arguments.Length == 0 {
                            PushStep(WalkStepKind.CallableInvokeEmptyArgsEnd, call)
                        } else {
                            let frame = CallSiteFrame(
                                call.Arguments,
                                applyArguments: true,
                                refMode: CallSiteRefMode.ImportedParamsBeforeApply,
                                importedParameters: call.Method.GetParameters(),
                                indirectMode: CallSiteIndirectMode.CallableValueInvoke,
                                indirectTarget: call.Receiver
                            )
                            PushStep(WalkStepKind.CallSiteStep, state: frame)
                        }
                    } else {
                        PushCallableArguments(call.Arguments, call.Method)
                    }
                    PushExpression(call.Receiver)
                }
                case BoundNodeKind.ConstrainedStaticCallExpression {
                    let call = cast[BoundConstrainedStaticCallExpression](node)
                    PushCallableArguments(call.Arguments)
                }
                case BoundNodeKind.ArrayCreationExpression {
                    let arr = cast[BoundArrayCreationExpression](node)
                    PushExpressionList(arr.Elements)
                    if arr.DimensionExpressions.Length > 1 {
                        PushExpressionList(arr.DimensionExpressions)
                    } else if arr.LengthExpression != nil {
                        PushExpression(arr.LengthExpression)
                    }
                }
                case BoundNodeKind.StackAllocExpression {
                    let stackAlloc = cast[BoundStackAllocExpression](node)
                    PushExpressionList(stackAlloc.InitializerElements)
                    PushExpression(stackAlloc.Count)
                }
                case BoundNodeKind.MapLiteralExpression {
                    let mapLiteral = cast[BoundMapLiteralExpression](node)
                    for var i = mapLiteral.Entries.Length - 1; i >= 0; i-- {
                        let entry = mapLiteral.Entries[i]
                        PushExpression(entry.Value)
                        PushExpression(entry.Key)
                    }
                }
                case BoundNodeKind.IndexExpression {
                    let idx = cast[BoundIndexExpression](node)
                    PushExpressionList(idx.Indices)
                    PushExpression(idx.Target)
                }
                case BoundNodeKind.IndexAssignmentExpression {
                    let idx = cast[BoundIndexAssignmentExpression](node)
                    PushExpression(idx.Value)
                    PushExpressionList(idx.Indices)
                    PushExpression(idx.TargetExpression)
                }
                case BoundNodeKind.LenExpression {
                    PushExpression((cast[BoundLenExpression](node)).Operand)
                }
                case BoundNodeKind.StructLiteralExpression {
                    PushStructLiteral(cast[BoundStructLiteralExpression](node))
                }
                case BoundNodeKind.BlockExpression {
                    let block = cast[BoundBlockExpression](node)
                    PushExpression(block.Expression)
                    PushStatementList(block.Statements)
                }
                case BoundNodeKind.ConstructorCallExpression {
                    let ctor = cast[BoundConstructorCallExpression](node)
                    let parameters = ctor.SelectedConstructor?.Parameters ??
                        ctor.StructType.PrimaryConstructorParameters
                    if ctor.Arguments.Length > 0 {
                        let frame = CallSiteFrame(
                            ctor.Arguments,
                            applyArguments: true,
                            refMode: if parameters.IsDefaultOrEmpty {
                                CallSiteRefMode.None
                            } else {
                                CallSiteRefMode.ParametersAfterApply
                            },
                            parameters: parameters
                        )
                        PushStep(WalkStepKind.CallSiteStep, state: frame)
                    }
                }
                case BoundNodeKind.UserInstanceCallExpression {
                    let call = cast[BoundUserInstanceCallExpression](node)
                    PushCallableArguments(call.Arguments)
                    PushExpression(call.Receiver)
                }
                case BoundNodeKind.BaseInterfaceCallExpression {
                    let call = cast[BoundBaseInterfaceCallExpression](node)
                    PushCallableArguments(call.Arguments)
                    PushExpression(call.Receiver)
                }
                case BoundNodeKind.BaseClassCallExpression {
                    let call = cast[BoundBaseClassCallExpression](node)
                    // ADR-0208 R11 (#5170): a base method or computed accessor runs user code.
                    if call.Method != nil {
                        MarkMayMutateGlobalRoots(
                            writesReferenceStorage: call.IsPropertyAccessor,
                            invalidateCallableAliases: false
                        )
                    }
                    if call.Method is {} method {
                        let frame = CallSiteFrame(
                            call.Arguments,
                            applyArguments: true,
                            refMode: CallSiteRefMode.ParametersAfterApply,
                            parameters: method.Parameters,
                            invalidateUnknownAfter: true
                        )
                        PushStep(WalkStepKind.CallSiteStep, state: frame)
                    } else {
                        PushCallableArguments(call.Arguments)
                    }
                    PushExpression(call.Receiver)
                }
                case BoundNodeKind.FieldAccessExpression {
                    PushExpression((cast[BoundFieldAccessExpression](node)).Receiver)
                }
                case BoundNodeKind.FieldAssignmentExpression {
                    let assign = cast[BoundFieldAssignmentExpression](node)
                    assignedFields.Add(assign.Field.OriginalDefinition ?? assign.Field)
                    PushExpression(assign.Value)
                    PushExpression(assign.ReceiverExpression)
                }
                case BoundNodeKind.PropertyAccessExpression {
                    PushExpression((cast[BoundPropertyAccessExpression](node)).Receiver)
                }
                case BoundNodeKind.PropertyAssignmentExpression {
                    let assign = cast[BoundPropertyAssignmentExpression](node)
                    assignedProperties.Add(assign.Property.OriginalDefinition ?? assign.Property)
                    PushExpression(assign.Value)
                    PushExpression(assign.Receiver)
                }
                case BoundNodeKind.NullConditionalAccessExpression {
                    let nullCond = cast[BoundNullConditionalAccessExpression](node)
                    captureReceivers[nullCond.Capture] = nullCond.Receiver
                    PushPossiblySkippedExpression(nullCond.WhenNotNull)
                    PushExpression(nullCond.Receiver)
                }
                case BoundNodeKind.TupleLiteralExpression {
                    PushExpressionList((cast[BoundTupleLiteralExpression](node)).Elements)
                }
                case BoundNodeKind.TupleElementAccessExpression {
                    PushExpression((cast[BoundTupleElementAccessExpression](node)).Receiver)
                }
                case BoundNodeKind.ClrMethodGroupExpression {
                    PushExpression((cast[BoundClrMethodGroupExpression](node)).Receiver)
                }
                case BoundNodeKind.IndirectCallExpression {
                    let call = cast[BoundIndirectCallExpression](node)
                    if call.Arguments.Length == 0 {
                        PushStep(WalkStepKind.IndirectCallEmptyArgsEnd, call)
                    } else {
                        let frame = CallSiteFrame(
                            call.Arguments,
                            applyArguments: true,
                            refMode: CallSiteRefMode.RefKindsBeforeApply,
                            refKinds: call.ArgumentRefKinds,
                            indirectMode: CallSiteIndirectMode.IndirectCall,
                            indirectTarget: call.Target
                        )
                        PushStep(WalkStepKind.CallSiteStep, state: frame)
                    }
                    PushExpression(call.Target)
                }
                case BoundNodeKind.InterpolatedStringExpression {
                    let interp = cast[BoundInterpolatedStringExpression](node)
                    for var i = interp.Parts.Length - 1; i >= 0; i-- {
                        let part = interp.Parts[i]
                        if !part.IsLiteral {
                            if interp.Handler != nil {
                                PushPossiblySkippedExpression(part.Value)
                            } else {
                                PushExpression(part.Value)
                            }
                        }
                    }
                    if interp.Handler != nil && !interp.Handler.ForwardedArguments.IsDefaultOrEmpty {
                        PushExpressionList(interp.Handler.ForwardedArguments)
                    }
                }
                case BoundNodeKind.ClrConstructorCallExpression {
                    let ctor = cast[BoundClrConstructorCallExpression](node)
                    if ctor.Arguments.Length > 0 {
                        let frame = CallSiteFrame(
                            ctor.Arguments,
                            applyArguments: true,
                            refMode: CallSiteRefMode.ClrCtorAfterApply,
                            refKinds: ctor.ArgumentRefKinds,
                            importedParameters: ctor.Constructor.GetParameters()
                        )
                        PushStep(WalkStepKind.CallSiteStep, state: frame)
                    }
                }
                case BoundNodeKind.ClrStaticCallExpression {
                    let call = cast[BoundClrStaticCallExpression](node)
                    PushCallableArguments(call.Arguments, call.Method)
                }
                case BoundNodeKind.ClrPropertyAccessExpression {
                    PushExpression((cast[BoundClrPropertyAccessExpression](node)).Receiver)
                }
                case BoundNodeKind.ClrPropertyAssignmentExpression {
                    let assign = cast[BoundClrPropertyAssignmentExpression](node)
                    PushExpression(assign.Value)
                    PushExpression(assign.Receiver)
                }
                case BoundNodeKind.ClrEventSubscriptionExpression {
                    let sub = cast[BoundClrEventSubscriptionExpression](node)
                    PushExpression(sub.Handler)
                    PushExpression(sub.Receiver)
                }
                case BoundNodeKind.EventSubscriptionExpression {
                    let sub = cast[BoundEventSubscriptionExpression](node)
                    PushExpression(sub.Handler)
                    PushExpression(sub.Receiver)
                }
                case BoundNodeKind.ClrBinaryOperatorExpression {
                    let bin = cast[BoundClrBinaryOperatorExpression](node)
                    PushExpression(bin.Right)
                    PushExpression(bin.Left)
                }
                case BoundNodeKind.ClrUnaryOperatorExpression {
                    PushExpression((cast[BoundClrUnaryOperatorExpression](node)).Operand)
                }
                case BoundNodeKind.ClrConversionCallExpression {
                    let conv = cast[BoundClrConversionCallExpression](node)
                    PushCallableArguments(ImmutableArray.Create(conv.Source))
                }
                case BoundNodeKind.ClrIndexExpression {
                    let idx = cast[BoundClrIndexExpression](node)
                    PushExpressionList(idx.Arguments)
                    PushExpression(idx.Target)
                }
                case BoundNodeKind.ClrIndexAssignmentExpression {
                    let idx = cast[BoundClrIndexAssignmentExpression](node)
                    PushExpression(idx.Value)
                    PushExpressionList(idx.Arguments)
                    PushExpression(idx.TargetExpression)
                }
                case BoundNodeKind.AwaitExpression {
                    PushExpression((cast[BoundAwaitExpression](node)).Expression)
                }
                case BoundNodeKind.SwitchExpression {
                    let sw = cast[BoundSwitchExpression](node)
                    let frame = SwitchFrame(
                        isStatement: false,
                        isVoidExpression: sw.Type == TypeSymbol.Void,
                        nil,
                        sw.GetDispatchArms().ToArray(),
                        CaptureCallableState(),
                        canMiss: true
                    )
                    PushStep(WalkStepKind.SwitchStep, state: frame)
                    PushExpression(sw.Discriminant)
                }
                case BoundNodeKind.AddressOfExpression {
                    let addr = cast[BoundAddressOfExpression](node)
                    if !addr.IsReadOnly {
                        RecordWritableReference(addr.Operand)
                    }
                    PushExpression(addr.Operand)
                }
                case BoundNodeKind.ManagedReferenceExpression {
                    PushExpression((cast[BoundManagedReferenceExpression](node)).Location)
                }
                case BoundNodeKind.ManagedFieldKeyExpression {
                    PushExpression((cast[BoundManagedFieldKeyExpression](node)).Parent)
                }
                case BoundNodeKind.ConditionalAddressExpression {
                    let condAddr = cast[BoundConditionalAddressExpression](node)
                    let frame = IfBranchFrame(
                        CaptureCallableState(),
                        CaptureCallableState(),
                        condAddr.Condition,
                        condAddr.WhenTrueOperand,
                        condAddr.WhenFalseOperand,
                        isStatement: false
                    )
                    PushStep(WalkStepKind.IfAfterCondition, state: frame)
                    PushCondition(condAddr.Condition)
                }
                case BoundNodeKind.ConditionalExpression {
                    let cond = cast[BoundConditionalExpression](node)
                    let frame = IfBranchFrame(
                        CaptureCallableState(),
                        CaptureCallableState(),
                        cond.Condition,
                        cond.WhenTrue,
                        cond.WhenFalse,
                        isStatement: false
                    )
                    PushStep(WalkStepKind.IfAfterCondition, state: frame)
                    PushCondition(cond.Condition)
                }
                case BoundNodeKind.ThrowExpression {
                    PushExpression((cast[BoundThrowExpression](node)).Expression)
                }
                case BoundNodeKind.DereferenceExpression {
                    PushExpression((cast[BoundDereferenceExpression](node)).Operand)
                }
                case BoundNodeKind.IndirectAssignmentExpression {
                    let indirectAssign = cast[BoundIndirectAssignmentExpression](node)
                    PushStep(WalkStepKind.IndirectAssignmentEnd, indirectAssign)
                    PushExpression(indirectAssign.Value)
                    PushExpression(indirectAssign.Pointer)
                }
                case BoundNodeKind.SpillSequenceExpression {
                    let spill = cast[BoundSpillSequenceExpression](node)
                    PushExpression(spill.Value)
                    PushStatementList(spill.SideEffects)
                }
                case BoundNodeKind.IsExpression {
                    let isExpr = cast[BoundIsExpression](node)
                    PushPattern(isExpr.Pattern)
                    PushExpression(isExpr.Expression)
                }
                case BoundNodeKind.AsExpression {
                    PushExpression((cast[BoundAsExpression](node)).Expression)
                }
                case BoundNodeKind.ConstructorChainingExpression {
                    PushExpressionList((cast[BoundConstructorChainingExpression](node)).Arguments)
                }
                case BoundNodeKind.FunctionLiteralExpression {
                    if (cast[BoundFunctionLiteralExpression](node)).ClosedFirstArgument is {} closedArg {
                        PushExpression(closedArg)
                    }
                }
                default {
                    throw InvalidOperationException("BoundTreeWalker: unexpected expression kind '${node.Kind}'.")
                }
            }
        }

        private func IsLeafExpression(kind BoundNodeKind) bool -> switch kind {
            case BoundNodeKind.ErrorExpression,
            BoundNodeKind.Utf8StringExpression,
            BoundNodeKind.PatternOperandExpression,
            BoundNodeKind.LiteralExpression,
            BoundNodeKind.VariableExpression,
            BoundNodeKind.DefaultExpression,
            BoundNodeKind.TypeParameterConstructionExpression,
            BoundNodeKind.TypeOfExpression,
            BoundNodeKind.SizeOfExpression,
            BoundNodeKind.FunctionPointerFromMethodExpression,
            BoundNodeKind.StateMachineAwaitOnCompleted,
            BoundNodeKind.StateMachineBuilderMoveNext: true
            default: false
        }

        private func ProcessExpressionPostChecks(node BoundExpression, runsEscapedClosureHere bool) {
            if runsEscapedClosureHere {
                InvalidateCallableStateForUnknownClosure()
            }
            if node is BoundCallOperationExpression{
                CalledFunction: FunctionSymbol calledFunction,
                Arguments: var arguments
            } {
                let count = Math.Min(arguments.Length, calledFunction.Parameters.Length)
                for var i = 0; i < count; i++ {
                    if (calledFunction.Parameters[i].RefKind is RefKind.Ref or RefKind.Out) {
                        RecordWritableReference(arguments[i], invalidateCallableState: true)
                    }
                }
            }
            if node is BoundCallOperationExpression{
                CalledFunction: ImportedFunctionSymbol importedFunction
            } importedCall {
                // ADR-0208 R12 (#5292): a conditional address handed to a `ref`/`out` parameter of an imported
                // method is a write; one handed to an `in` parameter is a read.
                let parameters = importedFunction.Method.GetParameters()
                let count = Math.Min(importedCall.Arguments.Length, parameters.Length)
                for var i = 0; i < count; i++ {
                    var argument = importedCall.Arguments[i]
                    while argument is BoundConversionExpression conversion {
                        argument = conversion.Expression
                    }
                    if argument is BoundConditionalAddressExpression &&
                        RefCapabilities.GetParameterRefKind(parameters[i]) is RefKind.Ref or
                        RefKind.Out {
                        RecordWritableReference(argument, invalidateCallableState: true)
                    }
                }
            }
        }

        private func ProcessPattern(node BoundPattern) {
            switch node.Kind {
                case BoundNodeKind.DiscardPattern { }
                case BoundNodeKind.TypePattern {
                    let pattern = cast[BoundTypePattern](node)
                    if pattern.UnionUnwrap != nil {
                        MarkMayMutateGlobalRoots()
                        InvalidateCallableStateForUnknownClosure()
                    }
                    PushPattern(pattern.PropertyPattern)
                }
                case BoundNodeKind.ConstantPattern {
                    let pattern = cast[BoundConstantPattern](node)
                    if pattern.UnionUnwrap != nil {
                        MarkMayMutateGlobalRoots()
                        InvalidateCallableStateForUnknownClosure()
                    }
                    PushStep(WalkStepKind.ConstantPatternEnd, pattern)
                    PushExpression(pattern.Value)
                }
                case BoundNodeKind.RelationalPattern {
                    let pattern = cast[BoundRelationalPattern](node)
                    if pattern.UnionUnwrap != nil {
                        MarkMayMutateGlobalRoots()
                        InvalidateCallableStateForUnknownClosure()
                    }
                    PushExpression(pattern.Test ?? pattern.Value)
                }
                case BoundNodeKind.PropertyPattern {
                    let pattern = cast[BoundPropertyPattern](node)
                    if pattern.Fields.Length > 0 {
                        PushStep(WalkStepKind.PropertyPatternField, pattern, index: 0)
                    }
                }
                case BoundNodeKind.ListPattern {
                    let pattern = cast[BoundListPattern](node)
                    // ADR-0208 R19 (#5593): the `Length`/`Count` getter and the indexer of an indexable input (R16, R17).
                    if StatementBinder.ListPatternRunsUserCode(pattern) {
                        MarkMayMutateGlobalRoots()
                        InvalidateCallableStateForUnknownClosure()
                    }
                    for var i = pattern.Elements.Length - 1; i >= 0; i-- {
                        PushPossiblySkippedPattern(pattern.Elements[i])
                    }
                }
                case BoundNodeKind.SlicePattern {
                    PushPattern((cast[BoundSlicePattern](node)).Pattern)
                }
                case BoundNodeKind.BinaryPattern {
                    let pattern = cast[BoundBinaryPattern](node)
                    PushPossiblySkippedPattern(pattern.Right)
                    PushPattern(pattern.Left)
                }
                case BoundNodeKind.NotPattern {
                    PushPattern((cast[BoundNotPattern](node)).Pattern)
                }
                default {
                    throw InvalidOperationException("BoundTreeWalker: unexpected pattern kind '${node.Kind}'.")
                }
            }
        }

        private func PushStructLiteral(node BoundStructLiteralExpression) {
            let steps = List[(Value BoundExpression, InvalidateAfter bool)]()
            let consumed = HashSet[BoundFieldInitializer]()
            let type = node.StructType
            let definition = type.Definition ?? type
            let spillsPrimaryInLexicalOrder = !node.IsZeroInitialization &&
                node.CopySource == nil &&
                !node.CallsPrimaryConstructor &&
                type.HasDeclaredPrimaryConstructor &&
                definition.NeedsSynthesizedValueStructDefaultCtor
            if node.CallsPrimaryConstructor {
                for parameter in type.PrimaryConstructorParameters {
                    if node.GetPrimaryArgument(parameter.Name) is {} primaryArgument {
                        consumed.Add(primaryArgument)
                        steps.Add((primaryArgument.Value, false))
                    }
                }
            } else if spillsPrimaryInLexicalOrder {
                let primaryFields = HashSet[FieldSymbol]()
                for argument in node.GetPrimaryConstructorArguments() {
                    primaryFields.Add(argument.Field)
                }
                for initializer in node.Initializers {
                    if initializer.IsDeclarationInitializer {
                        consumed.Add(initializer)
                        continue
                    }
                    let target FieldSymbol? = initializer.Field ?? initializer.Property?.BackingField
                    if target != nil && primaryFields.Contains(target) {
                        consumed.Add(initializer)
                        steps.Add((initializer.Value, false))
                    }
                }
            }
            let invalidateAfterPrimary = (
                node.CallsDataConstructor ||
                    node.CallsPrimaryConstructor ||
                    spillsPrimaryInLexicalOrder ||
                    type.IsClass ||
                    definition.NeedsSynthesizedValueStructDefaultCtor
            ) &&
                StatementBinder.ConstructionRunsUserCode(type)
            let primaryEndIndex = steps.Count
            for initializer in node.Initializers {
                if !consumed.Contains(initializer) &&
                    !(initializer.IsDeclarationInitializer && definition.NeedsSynthesizedValueStructDefaultCtor) {
                    let invalidateAfter = initializer.Property is {} property &&
                        StatementBinder.SourcePropertyRunsUserCode(property, receiverType: nil)
                    steps.Add((initializer.Value, invalidateAfter))
                }
            }
            if steps.Count > 0 || invalidateAfterPrimary {
                // Invalidate after primary arguments (at primaryEndIndex), or immediately if primaryEndIndex == 0.
                if invalidateAfterPrimary && primaryEndIndex > 0 {
                    let primarySteps = steps.GetRange(0, primaryEndIndex)
                    let remainingSteps = steps.GetRange(primaryEndIndex, steps.Count - primaryEndIndex)
                    PushStep(WalkStepKind.StructLiteralStep, state: StructLiteralFrame(remainingSteps), flag: true)
                    PushStep(WalkStepKind.StructLiteralStep, state: StructLiteralFrame(primarySteps), flag: false)
                } else {
                    PushStep(
                        WalkStepKind.StructLiteralStep,
                        state: StructLiteralFrame(steps),
                        flag: invalidateAfterPrimary
                    )
                }
            }
            if node.CopySource != nil {
                PushExpression(node.CopySource)
            }
        }

        private func PushCallableArguments(
            arguments ImmutableArray[BoundExpression],
            method System.Reflection.MethodInfo? = nil
        ) {
            if arguments.IsDefaultOrEmpty {
                return
            }
            let applyArguments = method == nil || !StatementBinder.DefersImportedCallbackArguments(method, references)
            let frame = CallSiteFrame(arguments, applyArguments)
            PushStep(WalkStepKind.CallSiteStep, state: frame)
        }

        private func ProcessCallSiteStep(frame CallSiteFrame) {
            if frame.Phase == 0 {
                if frame.IndirectMode != CallSiteIndirectMode.None {
                    frame.TargetState = CaptureCallableState()
                }
                frame.Phase = 1
            }
            if frame.Phase == 1 {
                if frame.ArgIndex > 0 {
                    let visitedArg = frame.Arguments[frame.ArgIndex - 1]
                    if IsCallableType(visitedArg.Type) {
                        if frame.Snapshots == nil {
                            frame.Snapshots = [frame.Arguments.Length]CallableProvenance?
                        }
                        frame.Snapshots!![frame.ArgIndex - 1] = SnapshotCallableArgument(visitedArg)
                    }
                }
                if frame.ArgIndex < frame.Arguments.Length {
                    let nextArg = frame.Arguments[frame.ArgIndex]
                    frame.ArgIndex++
                    PushStep(WalkStepKind.CallSiteStep, state: frame)
                    PushExpression(nextArg)
                    return
                }
                for argument in frame.Arguments {
                    InvalidateWritableArgumentExpression(argument)
                }
                if frame.RefMode == CallSiteRefMode.RefKindsBeforeApply {
                    InvalidateRefKindArguments(frame.Arguments, frame.RefKinds)
                } else if frame.RefMode == CallSiteRefMode.ImportedParamsBeforeApply &&
                    frame.ImportedParameters != nil {
                    InvalidateImportedParameterRefArguments(frame.Arguments, frame.ImportedParameters)
                }
                frame.Phase = 2
                if frame.ApplyArguments && frame.Snapshots != nil {
                    PushStep(WalkStepKind.CallSiteStep, state: frame)
                    StartApplyCallableArguments(frame.Snapshots)
                    return
                }
            }
            if frame.Phase == 2 {
                if frame.RefMode == CallSiteRefMode.ParametersAfterApply {
                    InvalidateParameterRefArguments(frame.Arguments, frame.Parameters)
                } else if frame.RefMode == CallSiteRefMode.ClrCtorAfterApply {
                    InvalidateRefKindArguments(frame.Arguments, frame.RefKinds)
                    if frame.ImportedParameters != nil {
                        InvalidateImportedParameterRefArguments(frame.Arguments, frame.ImportedParameters)
                    }
                }
                if frame.InvalidateUnknownAfter {
                    InvalidateCallableStateForUnknownClosure()
                }
                if frame.IndirectMode != CallSiteIndirectMode.None && frame.IndirectTarget != nil {
                    AnalyzeCallableInvocation(frame.IndirectTarget, frame.TargetState, frame.Snapshots)
                }
            }
        }

        private func StartApplyCallableArguments(snapshots []?CallableProvenance?) {
            if snapshots == nil {
                return
            }
            let frame = ApplyCallableArgsFrame(snapshots, CaptureCallableState())
            PushStep(WalkStepKind.ApplyCallableArgsStep, state: frame)
        }

        private func ProcessApplyCallableArgsStep(frame ApplyCallableArgsFrame) {
            let snapshots = frame.Snapshots!!
            while frame.Index < snapshots.Length {
                let idx = frame.Index
                frame.Index++
                if snapshots[idx] is not{} snapshot {
                    continue
                }
                let hasTargets = (snapshot.NormalTargets != nil && snapshot.NormalTargets.Count > 0) ||
                    (snapshot.AllTargets != nil && snapshot.AllTargets.Count > 0)
                if hasTargets {
                    PushStep(WalkStepKind.ApplyCallableArgsStep, state: frame)
                    PushStep(WalkStepKind.ApplyCallableArgPost, snapshots, index: idx)
                    PushCallableTargets(
                        snapshot.NormalTargets,
                        normalKeepsEntry: true,
                        snapshot.AllTargets,
                        allKeepsEntry: true
                    )
                    return
                }
                if snapshot.IsExternal {
                    MarkMayMutateGlobalRoots(runsSourceCode: false)
                }
                if snapshot.IsNormalUnknown {
                    normalCallableState = normalCallableState.InvalidateClosureAssigned(
                        isClosureAssigned,
                        tryAssignedVariables
                    )
                }
                if snapshot.IsUnknown {
                    MayMutateAnyRoot = true
                    allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                        isClosureAssigned,
                        tryAssignedVariables
                    )
                }
            }
            MergeCallableState(frame.Previous)
            let joined = CaptureCallableState()
            if CallableStatesEqual(frame.Previous, joined) {
                RestoreCallableState(joined)
                return
            }
            frame.Previous = joined
            frame.Index = 0
            PushStep(WalkStepKind.ApplyCallableArgsStep, state: frame)
        }

        private func ProcessCallableTargetsStep(frame CallableTargetsFrame) {
            if frame.Index > 0 {
                let finished = frame.Combined[frame.Index - 1]
                let exitState = CaptureCallableState()
                if frame.NormalSet != nil && frame.NormalSet.Contains(finished) {
                    frame.JoinedNormal = CallableAliasState.Join(frame.JoinedNormal, exitState.Normal)
                }
                if frame.AllSet != nil && frame.AllSet.Contains(finished) {
                    frame.JoinedAllEntry = CallableAliasState.Join(frame.JoinedAllEntry, exitState.AllEntry)
                }
            }
            while frame.Index < frame.Combined.Count {
                let literal = frame.Combined[frame.Index]
                frame.Index++
                if literal.Body == nil || visitedFunctionLiterals.Contains(literal) {
                    if frame.NormalSet != nil && frame.NormalSet.Contains(literal) {
                        frame.JoinedNormal = CallableAliasState.Join(frame.JoinedNormal, frame.EntryState.Normal)
                    }
                    if frame.AllSet != nil && frame.AllSet.Contains(literal) {
                        frame.JoinedAllEntry = CallableAliasState.Join(frame.JoinedAllEntry, frame.EntryState.AllEntry)
                    }
                    continue
                }
                RestoreCallableState(frame.EntryState)
                PushStep(WalkStepKind.CallableTargetsStep, state: frame)
                PushFunctionLiteralBody(literal, frame.ArgumentSnapshots)
                return
            }
            normalCallableState = frame.JoinedNormal ?? frame.EntryState.Normal
            allEntryCallableState = frame.JoinedAllEntry ?? frame.EntryState.AllEntry
        }

        // ADR-0208 R12 (#5171): whether [`root`](paramref) may name the storage of another
        // assigned root: one decision for every invalidation site (StatementBinder.MayShareStorage).
        func SharesStorageWithAssignedRoot(root VariableSymbol) bool {
            for assigned in Roots {
                if object.ReferenceEquals(assigned, root) {
                    continue
                }
                // ADR-0208 R12 (#5292, amendment A3): a variable that a call only passes by `ref`/`out`, once, is
                // written through the callee and names no other by-reference parameter's storage that the call site
                // shows. Only a shared variable or an overlapping alias chain still shares.
                if IsCallArgumentOnly(assigned) {
                    if StatementBinder.ChainsOverlap(assigned, root) {
                        return true
                    }
                    continue
                }
                if mayShareStorage != nil {
                    if mayShareStorage(assigned, root) {
                        return true
                    }
                } else if StatementBinder.SharesStorage(assigned, root) {
                    return true
                }
            }
            return false
        }

        // Variables that one call passes twice by reference, or by reference and by value: the aliasing is visible at
        // the call site, so a write through the call is a write through every by-reference parameter.
        private let callAliasedRoots HashSet[VariableSymbol] = HashSet[VariableSymbol]()
        private let captureReceivers Dictionary[VariableSymbol, BoundExpression] = Dictionary[
            VariableSymbol,
            BoundExpression
        ]()

        private func IsCallArgumentOnly(assigned VariableSymbol) bool -> !assignments.ContainsKey(assigned) &&
            !callAliasedRoots.Contains(ResolveStorage(assigned))

        // ADR-0208 R12 (#5292): the storage a variable names, through `let ref` alias chains. Every place that
        // records or looks up an occurrence of a variable resolves it here.
        private func ResolveStorage(variable VariableSymbol) VariableSymbol {
            let chain = StatementBinder.AliasChain(variable)
            return chain[chain.Count - 1]
        }

        // ADR-0208 R12 (#5292, amendment A3): records the variables that this call passes more than once, at least
        // once by `ref`/`out`.
        func RecordCallSiteAliasing(call BoundCallOperationExpression) {
            let byReference = Dictionary[VariableSymbol, int32]()
            let byValue = Dictionary[VariableSymbol, int32]()
            for child in call.ChildNodes {
                if child is BoundExpression operand {
                    // The branches of one conditional are mutually exclusive: an operand counts a variable once.
                    let referenceUses = HashSet[VariableSymbol]()
                    let valueUses = HashSet[VariableSymbol]()
                    CollectOccurrences(operand, false, referenceUses, valueUses)
                    for variable in referenceUses {
                        byReference[variable] = CountOf(byReference, variable) + 1
                    }
                    for variable in valueUses {
                        byValue[variable] = CountOf(byValue, variable) + 1
                    }
                }
            }
            for entry in byReference {
                if entry.Value + CountOf(byValue, entry.Key) >= 2 {
                    callAliasedRoots.Add(entry.Key)
                }
            }
        }

        private func CountOf(counts Dictionary[VariableSymbol, int32], variable VariableSymbol) int32 {
            return if counts.TryGetValue(variable, out var seen) { seen } else { 0 }
        }

        // Every occurrence of a variable in one operand of the call (the receiver or an argument) is collected
        // through conversions, null assertions, address-of operands and each branch of a conditional.
        private func CollectOccurrences(
            expression BoundExpression,
            isReference bool,
            byReference HashSet[VariableSymbol],
            byValue HashSet[VariableSymbol]
        ) {
            switch expression {
                case address is BoundAddressOfExpression {
                    CollectOccurrences(address.Operand, true, byReference, byValue)
                }
                case conversion is BoundConversionExpression {
                    CollectOccurrences(conversion.Expression, isReference, byReference, byValue)
                }
                case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    CollectOccurrences(assertion.Operand, isReference, byReference, byValue)
                }
                case tuple is BoundTupleElementAccessExpression {
                    CollectOccurrences(tuple.Receiver, isReference, byReference, byValue)
                }
                case conditionalAddress is BoundConditionalAddressExpression {
                    CollectOccurrences(conditionalAddress.WhenTrueOperand, true, byReference, byValue)
                    CollectOccurrences(conditionalAddress.WhenFalseOperand, true, byReference, byValue)
                }
                case conditional is BoundConditionalExpression {
                    CollectOccurrences(conditional.WhenTrue, isReference, byReference, byValue)
                    CollectOccurrences(conditional.WhenFalse, isReference, byReference, byValue)
                }
                case variable is BoundVariableExpression {
                    if captureReceivers.TryGetValue(variable.Variable, out var original) {
                        // The receiver of a null-conditional access is bound on a synthetic capture.
                        CollectOccurrences(original, isReference, byReference, byValue)
                    } else {
                        // Resolve the variable to the storage it names, through `let ref` alias chains.
                        let root = ResolveStorage(variable.Variable)
                        if isReference {
                            byReference.Add(root)
                        } else {
                            byValue.Add(root)
                        }
                    }
                }
            }
        }

        func AssignsRoot(root VariableSymbol) bool {
            return Roots.Contains(root) ||
                SharesStorageWithAssignedRoot(root) ||
                (
                    root is ImplicitFieldVariableSymbol field &&
                        (
                            assignedFields.Contains(field.Field.OriginalDefinition ?? field.Field) ||
                                AssignsRoot(field.Receiver)
                        )
                ) ||
                (
                    root is ImplicitStaticFieldVariableSymbol staticField &&
                        assignedFields.Contains(staticField.Field.OriginalDefinition ?? staticField.Field)
                ) ||
                (
                    root is ImplicitPropertyVariableSymbol property &&
                        (
                            assignedProperties.Contains(property.Property.OriginalDefinition ?? property.Property) ||
                                AssignsRoot(property.Receiver)
                        )
                ) ||
                (
                    root is ImplicitStaticPropertyVariableSymbol staticProperty &&
                        assignedProperties.Contains(
                            staticProperty.Property.OriginalDefinition ?? staticProperty.Property
                        )
                )
        }

        func InvalidatesNarrowing(root VariableSymbol, narrowedType TypeSymbol) bool {
            if MayMutateWritableReferenceRoots &&
                root is ParameterSymbol &&
                (root.RefKind == RefKind.Ref || root.RefKind == RefKind.Out) {
                return true
            }
            if !Roots.Contains(root) {
                return AssignsRoot(root)
            }
            // Another assigned root may name the same storage, so the preserving proof of this
            // root alone is not enough.
            if SharesStorageWithAssignedRoot(root) {
                return true
            }
            return !SmartCastStability.IsAssignmentNarrowingRoot(root) ||
                assignmentPreservesNarrowing == nil ||
                !assignments.TryGetValue(root, out var rootAssignments) ||
                rootAssignments.Any(
                    (assignment BoundAssignmentExpression) -> !assignmentPreservesNarrowing!!(assignment, narrowedType)
                )
        }

        func MayMutateGlobalRoot(root VariableSymbol, narrowedType TypeSymbol) bool -> MayMutateGlobalRoots &&
            root is GlobalVariableSymbol &&
            !root.IsReadOnly &&
            (
                globalMutationProtectedRoots == nil ||
                    !globalMutationProtectedRoots!!.Contains(root) ||
                    InvalidatesNarrowing(root, narrowedType)
            )

        // `callback.Invoke()` on a delegate value: the explicit form of `callback()`.
        private func IsCallableValueInvocation(
            node BoundExpression
        ) bool -> node is BoundImportedInstanceCallExpression{
            Method: {Name: "Invoke"},
            Receiver: {Type: var receiverType}
        } &&
            IsCallableType(receiverType)

        private func InvalidateRefKindArguments(
            arguments ImmutableArray[BoundExpression],
            refKinds ImmutableArray[RefKind]
        ) {
            if refKinds.IsDefaultOrEmpty {
                return
            }
            let count = Math.Min(arguments.Length, refKinds.Length)
            for var i = 0; i < count; i++ {
                if refKinds[i] is RefKind.Ref or RefKind.Out {
                    RecordWritableReference(arguments[i], invalidateCallableState: true)
                }
            }
        }

        private func InvalidateParameterRefArguments(
            arguments ImmutableArray[BoundExpression],
            parameters ImmutableArray[ParameterSymbol]
        ) {
            let count = Math.Min(arguments.Length, parameters.Length)
            for var i = 0; i < count; i++ {
                if parameters[i].RefKind is RefKind.Ref or RefKind.Out {
                    RecordWritableReference(arguments[i], invalidateCallableState: true)
                }
            }
        }

        private func InvalidateImportedParameterRefArguments(
            arguments ImmutableArray[BoundExpression],
            parameters []ParameterInfo
        ) {
            let count = Math.Min(arguments.Length, parameters.Length)
            for var i = 0; i < count; i++ {
                if RefCapabilities.GetParameterRefKind(parameters[i]) is RefKind.Ref or RefKind.Out {
                    RecordWritableReference(arguments[i], invalidateCallableState: true)
                }
            }
        }

        private data struct CallableProvenance(
            NormalTargets ImmutableHashSet[BoundFunctionLiteralExpression]?,
            IsNormalExternal bool,
            IsNormalUnknown bool,
            AllTargets ImmutableHashSet[BoundFunctionLiteralExpression]?,
            IsExternal bool,
            IsUnknown bool
        ) { }

        private func SnapshotCallableArgument(argument BoundExpression) CallableProvenance {
            let hasNormalTargets = normalCallableState.TryGetFunctionLiterals(argument, out var normalLiterals)
            let isNormalExternal = normalCallableState.IsExternalCallable(argument)
            let isNormalUnknown = normalCallableState.IsUnknownCallable(argument) ||
                (!hasNormalTargets && !isNormalExternal)
            let hasAllTargets = allEntryCallableState.TryGetFunctionLiterals(argument, out var allLiterals)
            let isExternal = allEntryCallableState.IsExternalCallable(argument)
            let isUnknown = allEntryCallableState.IsUnknownCallable(argument) || (!hasAllTargets && !isExternal)
            return CallableProvenance(
                normalLiterals,
                isNormalExternal,
                isNormalUnknown,
                allLiterals,
                isExternal,
                isUnknown
            )
        }

        private func InvalidateWritableArgumentExpression(expression BoundExpression) {
            var current = expression
            while current is BoundConversionExpression conversion {
                current = conversion.Expression
            }
            while current is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                current = assertion.Operand
            }
            if current is BoundAddressOfExpression{IsReadOnly: false} address {
                RecordWritableReference(address.Operand, invalidateCallableState: true)
            } else if current is BoundConditionalExpression conditional {
                InvalidateWritableArgumentExpression(conditional.WhenTrue)
                InvalidateWritableArgumentExpression(conditional.WhenFalse)
            }
        }

        internal func HasEscapingJump() bool -> HasEscapingRegionJump(0, 0)

        private func HasEscapingRegionJump(declaredStart int32, jumpedStart int32) bool {
            if jumpedRegionLabels.Count <= jumpedStart {
                return false
            }
            for var i = jumpedStart; i < jumpedRegionLabels.Count; i++ {
                let target = jumpedRegionLabels[i]
                var isLocal = false
                for var j = declaredStart; j < declaredRegionLabels.Count; j++ {
                    if declaredRegionLabels[j] == target {
                        isLocal = true
                        break
                    }
                }
                if !isLocal {
                    return true
                }
            }
            return false
        }

        private func CaptureCallableState()(Normal CallableAliasState, AllEntry CallableAliasState) {
            // ADR-0238: a capture shares the two persistent states, so it copies two references, not their entries.
            CompilerEventSource.Log.Count("binder.callable-state-entries", 2)
            return (normalCallableState, allEntryCallableState)
        }

        private func RestoreCallableState(state(Normal CallableAliasState, AllEntry CallableAliasState)) {
            normalCallableState = state.Normal
            allEntryCallableState = state.AllEntry
        }

        private func MergeCallableState(state(Normal CallableAliasState, AllEntry CallableAliasState)) {
            normalCallableState = normalCallableState.MergeFrom(state.Normal)
            allEntryCallableState = allEntryCallableState.MergeFrom(state.AllEntry)
        }

        private func AnalyzeCallableInvocation(
            expression BoundExpression,
            targetState(Normal CallableAliasState, AllEntry CallableAliasState)? = nil,
            argumentSnapshots []?CallableProvenance? = nil
        ) {
            let callable = UnwrapCallable(expression)
            if callable is BoundFunctionLiteralExpression direct {
                PushFunctionLiteralBody(direct, argumentSnapshots)
                return
            }
            if callable is not BoundVariableExpression variable {
                MayMutateAnyRoot = true
                normalCallableState = normalCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
                allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
                return
            }
            callableInvocations.Add(variable.Variable)
            AnalyzeCallableVariable(variable.Variable, targetState, argumentSnapshots)
        }

        private func AnalyzeCallableVariable(
            variable VariableSymbol,
            targetState(Normal CallableAliasState, AllEntry CallableAliasState)? = nil,
            argumentSnapshots []?CallableProvenance? = nil
        ) {
            let normalSource = targetState?.Normal ?? normalCallableState
            let allSource = targetState?.AllEntry ?? allEntryCallableState
            let isReadonlyCallableParameter = variable is ParameterSymbol &&
                variable.IsReadOnly == true &&
                !normalSource.LocalParameters.Contains(variable) &&
                !allSource.LocalParameters.Contains(variable)
            normalSource.Literals.TryGetValue(variable, out var normalLiterals)
            let isNormalExternal = isReadonlyCallableParameter || normalSource.External.Contains(variable)
            let isNormalUnknown = normalSource.Unknown.Contains(variable) ||
                (!isNormalExternal && normalLiterals == nil)
            allSource.Literals.TryGetValue(variable, out var allLiterals)
            let isExternal = isReadonlyCallableParameter || allSource.External.Contains(variable)
            let isUnknown = allSource.Unknown.Contains(variable) || (!isExternal && allLiterals == nil)
            let hasTargets = (normalLiterals != nil && normalLiterals.Count > 0) ||
                (allLiterals != nil && allLiterals.Count > 0)
            if hasTargets {
                PushStep(
                    WalkStepKind.AnalyzeCallableVariablePost,
                    state: AnalyzeVariablePostState(isNormalUnknown, isExternal, isUnknown)
                )
                PushCallableTargets(
                    normalLiterals,
                    isNormalExternal || isNormalUnknown,
                    allLiterals,
                    isExternal || isUnknown,
                    argumentSnapshots
                )
                return
            }
            // A read-only callable parameter originates outside this function
            // and cannot capture this function's local slots.
            MayMutateAnyRoot |= isUnknown
            if isNormalUnknown {
                normalCallableState = normalCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
            }
            if isUnknown {
                allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
            }
            if isExternal {
                MarkMayMutateGlobalRoots(runsSourceCode: false)
                MayMutateWritableReferenceRoots = true
                RecordReferenceStorageWrite(nil)
            }
        }

        private func PushCallableTargets(
            normalTargets ImmutableHashSet[BoundFunctionLiteralExpression]?,
            normalKeepsEntry bool,
            allTargets ImmutableHashSet[BoundFunctionLiteralExpression]?,
            allKeepsEntry bool,
            argumentSnapshots []?CallableProvenance? = nil
        ) {
            let normalCount = normalTargets?.Count ?? 0
            let allCount = allTargets?.Count ?? 0
            if normalCount == 0 && allCount == 0 {
                return
            }
            // Single-target fast path avoids allocating HashSet/List/frame on straight-line closure chains.
            if !normalKeepsEntry && !allKeepsEntry && normalCount == 1 && allCount == 1 {
                var singleNormal BoundFunctionLiteralExpression? = nil
                for literal in normalTargets!! {
                    singleNormal = literal
                }
                var singleAll BoundFunctionLiteralExpression? = nil
                for literal in allTargets!! {
                    singleAll = literal
                }
                if singleNormal != nil && object.ReferenceEquals(singleNormal, singleAll) {
                    PushFunctionLiteralBody(singleNormal, argumentSnapshots)
                    return
                }
            }
            let entryState = CaptureCallableState()
            let normalSet = if normalTargets == nil {
                default(HashSet[BoundFunctionLiteralExpression]?)
            } else {
                HashSet[BoundFunctionLiteralExpression](normalTargets)
            }
            let allSet = if allTargets == nil {
                default(HashSet[BoundFunctionLiteralExpression]?)
            } else {
                HashSet[BoundFunctionLiteralExpression](allTargets)
            }
            let combined = List[BoundFunctionLiteralExpression](normalCount + allCount)
            let seen = HashSet[BoundFunctionLiteralExpression]()
            if normalTargets != nil {
                for literal in normalTargets {
                    if seen.Add(literal) {
                        combined.Add(literal)
                    }
                }
            }
            if allTargets != nil {
                for literal in allTargets {
                    if seen.Add(literal) {
                        combined.Add(literal)
                    }
                }
            }
            let joinedNormal CallableAliasState? = if normalKeepsEntry {
                entryState.Normal
            } else {
                default(CallableAliasState?)
            }
            let joinedAllEntry CallableAliasState? = if allKeepsEntry {
                entryState.AllEntry
            } else {
                default(CallableAliasState?)
            }
            let frame = CallableTargetsFrame(
                entryState,
                combined,
                normalSet,
                allSet,
                joinedNormal,
                joinedAllEntry,
                argumentSnapshots
            )
            PushStep(WalkStepKind.CallableTargetsStep, state: frame)
        }

        private func InvalidateCallableStateForUnknownClosure() {
            normalCallableState = normalCallableState.InvalidateClosureAssigned(isClosureAssigned, tryAssignedVariables)
            allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                isClosureAssigned,
                tryAssignedVariables
            )
        }

        // [`runsSourceCode`](paramref) is false for a call through a callable value: it keeps its own classification
        // (ADR-0208 row R15).
        private func MarkMayMutateGlobalRoots(
            writesReferenceStorage bool = true,
            runsSourceCode bool = true,
            invalidateCallableAliases bool = true
        ) {
            if runsSourceCode {
                MarkRunsEscapedClosure(invalidateCallableAliases)
            }
            // User code can also write members and the storage behind by-reference aliases.
            MayMutateMemberPaths = true
            if writesReferenceStorage {
                RecordReferenceStorageWrite(nil)
            }
            MayMutateGlobalRoots = true
            // No enclosing assignment: nothing is protected, so no set is built for every node.
            if enclosingGlobalAssignments.Count == 0 {
                if globalMutationProtectedRoots == nil {
                    globalMutationProtectedRoots = HashSet[VariableSymbol]()
                } else {
                    globalMutationProtectedRoots!!.Clear()
                }
                return
            }
            let protectedRoots = enclosingGlobalAssignments.ToHashSet()
            if globalMutationProtectedRoots == nil {
                globalMutationProtectedRoots = protectedRoots
            } else {
                globalMutationProtectedRoots!!.IntersectWith(protectedRoots)
            }
        }

        private func MarkRunsEscapedClosure(invalidateCallableAliases bool = true) {
            MayRunEscapedClosure = true
            if invalidateCallableAliases {
                normalCallableState = normalCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
                allEntryCallableState = allEntryCallableState.InvalidateClosureAssigned(
                    isClosureAssigned,
                    tryAssignedVariables
                )
            }
            if enclosingAssignments.Count == 0 {
                if escapedClosureProtectedRoots == nil {
                    escapedClosureProtectedRoots = HashSet[VariableSymbol]()
                } else {
                    escapedClosureProtectedRoots!!.Clear()
                }
                return
            }
            let protectedRoots = enclosingAssignments.ToHashSet()
            if escapedClosureProtectedRoots == nil {
                escapedClosureProtectedRoots = protectedRoots
            } else {
                escapedClosureProtectedRoots!!.IntersectWith(protectedRoots)
            }
        }

        /// Whether a node of this walk can run an escaped closure that writes [`root`](paramref) after the walk
        /// started. A root that every such node assigns afterwards is not in the set (ADR-0208 row R15).
        func MayRunEscapedClosureOn(root VariableSymbol) bool -> MayRunEscapedClosure &&
            (escapedClosureProtectedRoots == nil || !escapedClosureProtectedRoots!!.Contains(root))

        private func PushFunctionLiteralBody(
            literal BoundFunctionLiteralExpression,
            argumentSnapshots []?CallableProvenance? = nil
        ) {
            if literal.Body is not{} body || !visitedFunctionLiterals.Add(literal) {
                return
            }
            if !literal.CapturedVariables.IsDefaultOrEmpty {
                normalCallableState = normalCallableState.AddCapturedVariables(literal.CapturedVariables)
                allEntryCallableState = allEntryCallableState.AddCapturedVariables(literal.CapturedVariables)
            }
            let parameters = literal.Function.Parameters
            for var i = 0; i < parameters.Length; i++ {
                let parameter = parameters[i]
                if !IsCallableType(parameter.Type) {
                    continue
                }
                if argumentSnapshots != nil && i < argumentSnapshots.Length && argumentSnapshots[i] is {} snapshot {
                    normalCallableState = normalCallableState.ApplyParameterSnapshot(
                        parameter,
                        snapshot.NormalTargets,
                        snapshot.IsNormalExternal,
                        snapshot.IsNormalUnknown,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                    allEntryCallableState = allEntryCallableState.ApplyParameterSnapshot(
                        parameter,
                        snapshot.AllTargets,
                        snapshot.IsExternal,
                        snapshot.IsUnknown,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                } else {
                    normalCallableState = normalCallableState.ApplyParameterSnapshot(
                        parameter,
                        nil,
                        isExternal: false,
                        isUnknown: true,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                    allEntryCallableState = allEntryCallableState.ApplyParameterSnapshot(
                        parameter,
                        nil,
                        isExternal: false,
                        isUnknown: true,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                }
            }
            literalFrames.Add(
                FunctionLiteralFrame(
                    literal,
                    body,
                    declaredRegionLabels.Count,
                    jumpedRegionLabels.Count,
                    functionLiteralReturnState,
                    functionLiteralTryReturnState,
                    functionLiteralFinallyDepth
                )
            )
            functionLiteralReturnState = nil
            functionLiteralTryReturnState = nil
            functionLiteralFinallyDepth = 0
            PushStep(WalkStepKind.FunctionLiteralExit)
            PushStatement(body)
        }

        private func RecordWritableReference(
            expression BoundExpression,
            invalidateCallableState bool = false,
            isDirectWrite bool = false
        ) {
            var expression = expression
            while true {
                expression = switch expression {
                    case address is BoundAddressOfExpression: address.Operand
                    case conversion is BoundConversionExpression: conversion.Expression
                    case BoundUnaryExpression{
                        Op: {Kind: BoundUnaryOperatorKind.NullAssertion}
                    } assertion: assertion.Operand
                    case tuple is BoundTupleElementAccessExpression: tuple.Receiver
                    default: expression
                }
                if !(expression is BoundAddressOfExpression) &&
                    !(expression is BoundConversionExpression) &&
                    !(
                        expression is BoundUnaryExpression && expression.Op.Kind == BoundUnaryOperatorKind.NullAssertion
                    ) &&
                    !(expression is BoundTupleElementAccessExpression) {
                    break
                }
            }
            if expression is BoundVariableExpression variable {
                Roots.Add(variable.Variable)
                WritableReferenceRoots.Add(variable.Variable)
                if isDirectWrite {
                    callAliasedRoots.Add(ResolveStorage(variable.Variable))
                }
                if invalidateCallableState {
                    normalCallableState = normalCallableState.InvalidateVariable(
                        variable.Variable,
                        mayShareStorage,
                        tryAssignedVariables,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                    allEntryCallableState = allEntryCallableState.InvalidateVariable(
                        variable.Variable,
                        mayShareStorage,
                        tryAssignedVariables,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                }
                return
            }
            if expression is BoundConditionalAddressExpression conditional {
                RecordWritableReference(conditional.WhenTrueOperand, invalidateCallableState, isDirectWrite)
                RecordWritableReference(conditional.WhenFalseOperand, invalidateCallableState, isDirectWrite)
                return
            }
            if expression is BoundFieldAccessExpression fieldAccess && fieldAccess.Field != nil {
                assignedFields.Add(fieldAccess.Field.OriginalDefinition ?? fieldAccess.Field)
            }
            if !SmartCastStability.TryGetStableMemberPath(expression, out var path, out _) {
                if expression is BoundIndexExpression || expression is BoundClrIndexExpression {
                    MayMutateMemberPaths = true
                    RecordReferenceStorageWrite(nil)
                } else {
                    MayMutateAnyRoot = true
                    MayMutateAnyRootViaPointer = true
                }
                return
            }
            if path.HasMembers {
                MayMutateMemberPaths = true
                RecordReferenceStorageWrite(nil)
            } else {
                Roots.Add(path.Root)
                if invalidateCallableState {
                    normalCallableState = normalCallableState.InvalidateVariable(
                        path.Root,
                        mayShareStorage,
                        tryAssignedVariables,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                    allEntryCallableState = allEntryCallableState.InvalidateVariable(
                        path.Root,
                        mayShareStorage,
                        tryAssignedVariables,
                        isClosureAssigned,
                        IsPlainUnaliasedLocal
                    )
                }
            }
        }

        private func IsPlainUnaliasedLocal(variable VariableSymbol) bool -> variable is LocalVariableSymbol{
            RefKind: RefKind.None
        } &&
            (isClosureAssigned == nil || !isClosureAssigned(variable))

        // Immutable persistent callable-alias state; structural sharing makes Capture/Restore O(1) and prevents
        // quadratic copying across closure-call chains.
        private sealed class CallableAliasState {
            private init(
                literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]],
                unknown ImmutableHashSet[VariableSymbol],
                external ImmutableHashSet[VariableSymbol],
                localParameters ImmutableHashSet[VariableSymbol],
                capturedVariables ImmutableHashSet[VariableSymbol],
                closureAssignedKeys ImmutableHashSet[VariableSymbol],
                aliasedOrExternalKeys ImmutableHashSet[VariableSymbol]
            ) {
                Literals = literals
                Unknown = unknown
                External = external
                LocalParameters = localParameters
                CapturedVariables = capturedVariables
                ClosureAssignedKeys = closureAssignedKeys
                AliasedOrExternalKeys = aliasedOrExternalKeys
            }

            let Literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]]
            let Unknown ImmutableHashSet[VariableSymbol]
            let External ImmutableHashSet[VariableSymbol]
            let LocalParameters ImmutableHashSet[VariableSymbol]
            let CapturedVariables ImmutableHashSet[VariableSymbol]
            let ClosureAssignedKeys ImmutableHashSet[VariableSymbol]
            let AliasedOrExternalKeys ImmutableHashSet[VariableSymbol]

            func WithInitialExternal(
                externalFunctionValues IEnumerable[VariableSymbol],
                isClosureAssigned((VariableSymbol) -> bool)?
            ) CallableAliasState {
                var external = External
                var closureKeys = ClosureAssignedKeys
                var aliasedKeys = AliasedOrExternalKeys
                for variable in externalFunctionValues {
                    external = external.Add(variable)
                    if isClosureAssigned != nil && isClosureAssigned(variable) {
                        closureKeys = closureKeys.Add(variable)
                    }
                    if variable is not LocalVariableSymbol{RefKind: RefKind.None} ||
                        (isClosureAssigned != nil && isClosureAssigned(variable)) {
                        aliasedKeys = aliasedKeys.Add(variable)
                    }
                }
                return With(external: external, closureAssignedKeys: closureKeys, aliasedOrExternalKeys: aliasedKeys)
            }

            func WithExternalOnly(
                externalAliases HashSet[VariableSymbol],
                isClosureAssigned((VariableSymbol) -> bool)?
            ) CallableAliasState {
                var external = ImmutableHashSet[VariableSymbol].Empty
                var closureKeys = ImmutableHashSet[VariableSymbol].Empty
                var aliasedKeys = ImmutableHashSet[VariableSymbol].Empty
                for variable in externalAliases {
                    external = external.Add(variable)
                    if isClosureAssigned != nil && isClosureAssigned(variable) {
                        closureKeys = closureKeys.Add(variable)
                    }
                    if variable is not LocalVariableSymbol{RefKind: RefKind.None} ||
                        (isClosureAssigned != nil && isClosureAssigned(variable)) {
                        aliasedKeys = aliasedKeys.Add(variable)
                    }
                }
                return CallableAliasState(
                    ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    external,
                    LocalParameters,
                    CapturedVariables,
                    closureKeys,
                    aliasedKeys
                )
            }

            func AddCapturedVariables(captured ImmutableArray[VariableSymbol]) CallableAliasState {
                var set = CapturedVariables
                for variable in captured {
                    set = set.Add(variable)
                }
                return With(capturedVariables: set)
            }

            func MergeFrom(other CallableAliasState) CallableAliasState {
                if object.ReferenceEquals(this, other) {
                    return this
                }
                var literals = Literals
                if !object.ReferenceEquals(literals, other.Literals) && !other.Literals.IsEmpty {
                    for entry in other.Literals {
                        if !literals.TryGetValue(entry.Key, out var existing) {
                            literals = literals.Add(entry.Key, entry.Value)
                        } else if !object.ReferenceEquals(existing, entry.Value) {
                            let merged = existing.Union(entry.Value)
                            if !object.ReferenceEquals(merged, existing) {
                                literals = literals.SetItem(entry.Key, merged)
                            }
                        }
                    }
                }
                let unknown = UnionSet(Unknown, other.Unknown)
                let external = UnionSet(External, other.External)
                let localParameters = UnionSet(LocalParameters, other.LocalParameters)
                let capturedVariables = UnionSet(CapturedVariables, other.CapturedVariables)
                let closureAssignedKeys = UnionSet(ClosureAssignedKeys, other.ClosureAssignedKeys)
                let aliasedOrExternalKeys = UnionSet(AliasedOrExternalKeys, other.AliasedOrExternalKeys)
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    localParameters: localParameters,
                    capturedVariables: capturedVariables,
                    closureAssignedKeys: closureAssignedKeys,
                    aliasedOrExternalKeys: aliasedOrExternalKeys
                )
            }

            func ApplyParameterSnapshot(
                parameter ParameterSymbol,
                targets ImmutableHashSet[BoundFunctionLiteralExpression]?,
                isExternal bool,
                isUnknown bool,
                isClosureAssigned((VariableSymbol) -> bool)?,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)
            ) CallableAliasState {
                let localParameters = LocalParameters.Add(parameter)
                let preserveCaptured = CapturedVariables.Contains(parameter)
                var literals = Literals
                if targets != nil && targets.Count > 0 {
                    if preserveCaptured && literals.TryGetValue(parameter, out var existing) {
                        let merged = existing.Union(targets)
                        if !object.ReferenceEquals(merged, existing) {
                            literals = literals.SetItem(parameter, merged)
                        }
                    } else {
                        literals = literals.SetItem(parameter, targets)
                    }
                } else if !preserveCaptured {
                    literals = literals.Remove(parameter)
                }
                var external = External
                if isExternal {
                    external = external.Add(parameter)
                } else if !preserveCaptured {
                    external = external.Remove(parameter)
                }
                var unknown = Unknown
                if isUnknown || ((targets == nil || targets.Count == 0) && !isExternal) {
                    unknown = unknown.Add(parameter)
                } else if !preserveCaptured {
                    unknown = unknown.Remove(parameter)
                }
                let (closureKeys, aliasedKeys) = UpdateTrackingKeys(
                    parameter,
                    literals,
                    external,
                    unknown,
                    isClosureAssigned,
                    isPlainUnaliasedLocal
                )
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    localParameters: localParameters,
                    closureAssignedKeys: closureKeys,
                    aliasedOrExternalKeys: aliasedKeys
                )
            }

            func InvalidateVariable(
                variable VariableSymbol,
                mayShareStorage((VariableSymbol, VariableSymbol) -> bool)?,
                tryAssignedVariables HashSet[VariableSymbol]? = nil,
                isClosureAssigned((VariableSymbol) -> bool)? = nil,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)? = nil
            ) CallableAliasState {
                var literals = Literals.Remove(variable)
                var external = External.Remove(variable)
                var unknown = Unknown.Add(variable)
                var closureKeys = ClosureAssignedKeys.Remove(variable)
                var aliasedKeys = AliasedOrExternalKeys
                if isPlainUnaliasedLocal == nil || !isPlainUnaliasedLocal(variable) {
                    aliasedKeys = aliasedKeys.Add(variable)
                }
                tryAssignedVariables?.Add(variable)
                if mayShareStorage != nil {
                    let invalidated = InvalidateSharingVariables(
                        variable,
                        mayShareStorage,
                        tryAssignedVariables,
                        literals,
                        external,
                        unknown,
                        closureKeys,
                        aliasedKeys,
                        isPlainUnaliasedLocal
                    )
                    literals = invalidated.Literals
                    external = invalidated.External
                    unknown = invalidated.Unknown
                    closureKeys = invalidated.ClosureKeys
                }
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    closureAssignedKeys: closureKeys,
                    aliasedOrExternalKeys: aliasedKeys
                )
            }

            func InvalidateVariables(variables HashSet[VariableSymbol]) CallableAliasState {
                if variables.Count == 0 {
                    return this
                }
                var literals = Literals
                var external = External
                var unknown = Unknown
                var closureKeys = ClosureAssignedKeys
                for variable in variables {
                    literals = literals.Remove(variable)
                    external = external.Remove(variable)
                    unknown = unknown.Add(variable)
                    closureKeys = closureKeys.Remove(variable)
                }
                return With(literals: literals, unknown: unknown, external: external, closureAssignedKeys: closureKeys)
            }

            func EqualsState(other CallableAliasState) bool {
                if object.ReferenceEquals(this, other) {
                    return true
                }
                if Literals.Count != other.Literals.Count ||
                    Unknown.Count != other.Unknown.Count ||
                    External.Count != other.External.Count ||
                    LocalParameters.Count != other.LocalParameters.Count ||
                    CapturedVariables.Count != other.CapturedVariables.Count {
                    return false
                }
                if !object.ReferenceEquals(Unknown, other.Unknown) && !Unknown.SetEquals(other.Unknown) {
                    return false
                }
                if !object.ReferenceEquals(External, other.External) && !External.SetEquals(other.External) {
                    return false
                }
                if !object.ReferenceEquals(LocalParameters, other.LocalParameters) &&
                    !LocalParameters.SetEquals(other.LocalParameters) {
                    return false
                }
                if !object.ReferenceEquals(CapturedVariables, other.CapturedVariables) &&
                    !CapturedVariables.SetEquals(other.CapturedVariables) {
                    return false
                }
                if !object.ReferenceEquals(Literals, other.Literals) {
                    for entry in Literals {
                        if !other.Literals.TryGetValue(entry.Key, out var otherLiterals) {
                            return false
                        }
                        if !object.ReferenceEquals(entry.Value, otherLiterals) &&
                            !entry.Value.SetEquals(otherLiterals) {
                            return false
                        }
                    }
                }
                return true
            }

            func IsExternalCallable(expression BoundExpression) bool -> StatementBinder.IsExternalCallableSource(
                expression,
                External,
                LocalParameters
            )

            func InvalidateClosureAssigned(
                isClosureAssigned((VariableSymbol) -> bool)?,
                tryAssignedVariables HashSet[VariableSymbol]? = nil
            ) CallableAliasState {
                if isClosureAssigned == nil || ClosureAssignedKeys.IsEmpty {
                    return this
                }
                var literals = Literals
                var external = External
                var unknown = Unknown
                for variable in ClosureAssignedKeys {
                    literals = literals.Remove(variable)
                    external = external.Remove(variable)
                    unknown = unknown.Add(variable)
                    tryAssignedVariables?.Add(variable)
                }
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    closureAssignedKeys: ImmutableHashSet[VariableSymbol].Empty
                )
            }

            func IsUnknownCallable(expression BoundExpression) bool -> UnwrapCallable(
                expression
            ) is BoundVariableExpression variable &&
                Unknown.Contains(variable.Variable)

            func TryGetFunctionLiterals(
                expression BoundExpression,
                @System
                    .Diagnostics
                    .CodeAnalysis
                    .NotNullWhen(true) out literals ImmutableHashSet[BoundFunctionLiteralExpression]?
            ) bool {
                let callable = UnwrapCallable(expression)
                if callable is BoundFunctionLiteralExpression direct {
                    literals = ImmutableHashSet.Create(direct)
                    return true
                }
                if callable is BoundVariableExpression variable &&
                    Literals.TryGetValue(variable.Variable, out var stored) {
                    literals = stored
                    return true
                }
                literals = nil
                return false
            }

            func ApplyVariableDeclaration(
                node BoundVariableDeclaration,
                inFunctionLiteral bool = false,
                isClosureAssigned((VariableSymbol) -> bool)? = nil,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)? = nil
            ) CallableAliasState {
                var localParameters = LocalParameters
                if inFunctionLiteral {
                    localParameters = localParameters.Add(node.Variable)
                }
                if node.Initializer is not{} initializer {
                    return With(localParameters: localParameters)
                }
                let preserveCaptured = inFunctionLiteral && CapturedVariables.Contains(node.Variable)
                let externalCallable = IsExternalCallable(initializer)
                let unknownCallable = IsUnknownCallable(initializer)
                var literals = Literals
                var unknown = Unknown
                var external = External
                if TryGetFunctionLiterals(initializer, out var targetLiterals) {
                    if preserveCaptured && literals.TryGetValue(node.Variable, out var existing) {
                        let merged = existing.Union(targetLiterals)
                        if !object.ReferenceEquals(merged, existing) {
                            literals = literals.SetItem(node.Variable, merged)
                        }
                    } else {
                        literals = literals.SetItem(node.Variable, targetLiterals)
                    }
                    if unknownCallable {
                        unknown = unknown.Add(node.Variable)
                    } else if !preserveCaptured {
                        unknown = unknown.Remove(node.Variable)
                    }
                    if externalCallable {
                        external = external.Add(node.Variable)
                    } else if !preserveCaptured {
                        external = external.Remove(node.Variable)
                    }
                } else if externalCallable {
                    if !preserveCaptured {
                        literals = literals.Remove(node.Variable)
                    }
                    if unknownCallable {
                        unknown = unknown.Add(node.Variable)
                    } else if !preserveCaptured {
                        unknown = unknown.Remove(node.Variable)
                    }
                    external = external.Add(node.Variable)
                } else {
                    if !preserveCaptured {
                        literals = literals.Remove(node.Variable)
                        external = external.Remove(node.Variable)
                    }
                    unknown = unknown.Add(node.Variable)
                }
                let (closureKeys, aliasedKeys) = UpdateTrackingKeys(
                    node.Variable,
                    literals,
                    external,
                    unknown,
                    isClosureAssigned,
                    isPlainUnaliasedLocal
                )
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    localParameters: localParameters,
                    closureAssignedKeys: closureKeys,
                    aliasedOrExternalKeys: aliasedKeys
                )
            }

            func ApplyAssignment(
                node BoundAssignmentExpression,
                pendingConditionalTargetsCount int32,
                mayShareStorage((VariableSymbol, VariableSymbol) -> bool)?,
                tryAssignedVariables HashSet[VariableSymbol]? = nil,
                isClosureAssigned((VariableSymbol) -> bool)? = nil,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)? = nil
            ) CallableAliasState {
                if node.Variable == nil {
                    return this
                }
                var literals = Literals
                var unknown = Unknown
                var external = External
                var closureKeys = ClosureAssignedKeys
                var aliasedKeys = AliasedOrExternalKeys
                // ADR-0208 R12 (#5171): a callable stored through a `ref` alias is stored in every
                // variable that shares its storage, and the callee is unknown.
                if mayShareStorage != nil {
                    let invalidated = InvalidateSharingVariables(
                        node.Variable,
                        mayShareStorage,
                        tryAssignedVariables,
                        literals,
                        external,
                        unknown,
                        closureKeys,
                        aliasedKeys,
                        isPlainUnaliasedLocal
                    )
                    literals = invalidated.Literals
                    external = invalidated.External
                    unknown = invalidated.Unknown
                    closureKeys = invalidated.ClosureKeys
                }
                let preserveCaptured = LocalParameters.Contains(node.Variable) &&
                    CapturedVariables.Contains(node.Variable)
                let externalCallable = IsExternalCallable(node.Expression)
                let unknownCallable = IsUnknownCallable(node.Expression)
                if TryGetFunctionLiterals(node.Expression, out var targetLiterals) {
                    if (pendingConditionalTargetsCount > 0 || preserveCaptured) &&
                        literals.TryGetValue(node.Variable, out var existing) {
                        let merged = existing.Union(targetLiterals)
                        if !object.ReferenceEquals(merged, existing) {
                            literals = literals.SetItem(node.Variable, merged)
                        }
                    } else {
                        literals = literals.SetItem(node.Variable, targetLiterals)
                    }
                    if unknownCallable {
                        unknown = unknown.Add(node.Variable)
                    } else if pendingConditionalTargetsCount == 0 && !preserveCaptured {
                        unknown = unknown.Remove(node.Variable)
                    }
                    if externalCallable {
                        let marked = MarkExternalAssignment(
                            node.Variable,
                            pendingConditionalTargetsCount,
                            external,
                            unknown
                        )
                        external = marked.External
                        unknown = marked.Unknown
                    } else if pendingConditionalTargetsCount == 0 && !preserveCaptured {
                        external = external.Remove(node.Variable)
                    }
                } else if externalCallable {
                    if pendingConditionalTargetsCount == 0 && !preserveCaptured {
                        literals = literals.Remove(node.Variable)
                    }
                    if unknownCallable {
                        unknown = unknown.Add(node.Variable)
                    } else if pendingConditionalTargetsCount == 0 && !preserveCaptured {
                        unknown = unknown.Remove(node.Variable)
                    }
                    let marked = MarkExternalAssignment(
                        node.Variable,
                        pendingConditionalTargetsCount,
                        external,
                        unknown
                    )
                    external = marked.External
                    unknown = marked.Unknown
                } else {
                    if pendingConditionalTargetsCount == 0 && !preserveCaptured {
                        literals = literals.Remove(node.Variable)
                        external = external.Remove(node.Variable)
                    }
                    unknown = unknown.Add(node.Variable)
                }
                let tracked = UpdateTrackingKeysWithBases(
                    node.Variable,
                    literals,
                    external,
                    unknown,
                    closureKeys,
                    aliasedKeys,
                    isClosureAssigned,
                    isPlainUnaliasedLocal
                )
                closureKeys = tracked.ClosureKeys
                aliasedKeys = tracked.AliasedKeys
                return With(
                    literals: literals,
                    unknown: unknown,
                    external: external,
                    closureAssignedKeys: closureKeys,
                    aliasedOrExternalKeys: aliasedKeys
                )
            }

            private func With(
                literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]]? = nil,
                unknown ImmutableHashSet[VariableSymbol]? = nil,
                external ImmutableHashSet[VariableSymbol]? = nil,
                localParameters ImmutableHashSet[VariableSymbol]? = nil,
                capturedVariables ImmutableHashSet[VariableSymbol]? = nil,
                closureAssignedKeys ImmutableHashSet[VariableSymbol]? = nil,
                aliasedOrExternalKeys ImmutableHashSet[VariableSymbol]? = nil
            ) CallableAliasState {
                let nextLiterals = literals ?? Literals
                let nextUnknown = unknown ?? Unknown
                let nextExternal = external ?? External
                let nextLocalParameters = localParameters ?? LocalParameters
                let nextCapturedVariables = capturedVariables ?? CapturedVariables
                let nextClosureKeys = closureAssignedKeys ?? ClosureAssignedKeys
                let nextAliasedKeys = aliasedOrExternalKeys ?? AliasedOrExternalKeys
                if object.ReferenceEquals(nextLiterals, Literals) &&
                    object.ReferenceEquals(nextUnknown, Unknown) &&
                    object.ReferenceEquals(nextExternal, External) &&
                    object.ReferenceEquals(nextLocalParameters, LocalParameters) &&
                    object.ReferenceEquals(nextCapturedVariables, CapturedVariables) &&
                    object.ReferenceEquals(nextClosureKeys, ClosureAssignedKeys) &&
                    object.ReferenceEquals(nextAliasedKeys, AliasedOrExternalKeys) {
                    return this
                }
                // ADR-0238: the new state shares its seven persistent collections; it copies no entries.
                CompilerEventSource.Log.Count("binder.callable-state-entries", 7)
                return CallableAliasState(
                    nextLiterals,
                    nextUnknown,
                    nextExternal,
                    nextLocalParameters,
                    nextCapturedVariables,
                    nextClosureKeys,
                    nextAliasedKeys
                )
            }

            private func UpdateTrackingKeys(
                variable VariableSymbol,
                literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]],
                external ImmutableHashSet[VariableSymbol],
                unknown ImmutableHashSet[VariableSymbol],
                isClosureAssigned((VariableSymbol) -> bool)?,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)?
            )(ClosureKeys ImmutableHashSet[VariableSymbol], AliasedKeys ImmutableHashSet[VariableSymbol]) ->
            UpdateTrackingKeysWithBases(
                variable,
                literals,
                external,
                unknown,
                ClosureAssignedKeys,
                AliasedOrExternalKeys,
                isClosureAssigned,
                isPlainUnaliasedLocal
            )

            private func UpdateTrackingKeysWithBases(
                variable VariableSymbol,
                literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]],
                external ImmutableHashSet[VariableSymbol],
                unknown ImmutableHashSet[VariableSymbol],
                closureKeys ImmutableHashSet[VariableSymbol],
                aliasedKeys ImmutableHashSet[VariableSymbol],
                isClosureAssigned((VariableSymbol) -> bool)?,
                isPlainUnaliasedLocal((VariableSymbol) -> bool)?
            )(ClosureKeys ImmutableHashSet[VariableSymbol], AliasedKeys ImmutableHashSet[VariableSymbol]) {
                var nextClosure = closureKeys
                if isClosureAssigned != nil && isClosureAssigned(variable) {
                    if literals.ContainsKey(variable) || external.Contains(variable) {
                        nextClosure = nextClosure.Add(variable)
                    } else {
                        nextClosure = nextClosure.Remove(variable)
                    }
                }
                var nextAliased = aliasedKeys
                if isPlainUnaliasedLocal == nil || !isPlainUnaliasedLocal(variable) {
                    if literals.ContainsKey(variable) || external.Contains(variable) || unknown.Contains(variable) {
                        nextAliased = nextAliased.Add(variable)
                    } else {
                        nextAliased = nextAliased.Remove(variable)
                    }
                }
                return (nextClosure, nextAliased)
            }

            private func InvalidateSharingVariables(
                variable VariableSymbol,
                mayShareStorage((VariableSymbol, VariableSymbol) -> bool),
                tryAssignedVariables HashSet[VariableSymbol]?,
                literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]],
                external ImmutableHashSet[VariableSymbol],
                unknown ImmutableHashSet[VariableSymbol],
                closureKeys ImmutableHashSet[VariableSymbol],
                aliasedKeys ImmutableHashSet[VariableSymbol],
                isPlainUnaliasedLocal((VariableSymbol) -> bool)?
            )(
                Literals ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]],
                External ImmutableHashSet[VariableSymbol],
                Unknown ImmutableHashSet[VariableSymbol],
                ClosureKeys ImmutableHashSet[VariableSymbol]
            ) {
                var nextLiterals = literals
                var nextExternal = external
                var nextUnknown = unknown
                var nextClosureKeys = closureKeys
                // Plain unaliased locals can only share storage with tracked ref/external/closure-assigned variables.
                if isPlainUnaliasedLocal != nil && isPlainUnaliasedLocal(variable) {
                    if aliasedKeys.IsEmpty {
                        return (nextLiterals, nextExternal, nextUnknown, nextClosureKeys)
                    }
                    for other in aliasedKeys {
                        if !object.ReferenceEquals(other, variable) && mayShareStorage(variable, other) {
                            nextLiterals = nextLiterals.Remove(other)
                            nextExternal = nextExternal.Remove(other)
                            nextUnknown = nextUnknown.Add(other)
                            nextClosureKeys = nextClosureKeys.Remove(other)
                            tryAssignedVariables?.Add(other)
                        }
                    }
                    return (nextLiterals, nextExternal, nextUnknown, nextClosureKeys)
                }
                for entry in literals {
                    let other = entry.Key
                    if !object.ReferenceEquals(other, variable) && mayShareStorage(variable, other) {
                        nextLiterals = nextLiterals.Remove(other)
                        nextExternal = nextExternal.Remove(other)
                        nextUnknown = nextUnknown.Add(other)
                        nextClosureKeys = nextClosureKeys.Remove(other)
                        tryAssignedVariables?.Add(other)
                    }
                }
                for other in external {
                    if !object.ReferenceEquals(other, variable) && mayShareStorage(variable, other) {
                        nextExternal = nextExternal.Remove(other)
                        nextUnknown = nextUnknown.Add(other)
                        nextClosureKeys = nextClosureKeys.Remove(other)
                        tryAssignedVariables?.Add(other)
                    }
                }
                for other in unknown {
                    if !object.ReferenceEquals(other, variable) && mayShareStorage(variable, other) {
                        tryAssignedVariables?.Add(other)
                    }
                }
                return (nextLiterals, nextExternal, nextUnknown, nextClosureKeys)
            }

            // An assignment reached only on some paths (pendingConditionalTargetsCount > 0:
            // a conditional goto to a later label is still pending) leaves the other paths with whatever
            // the variable held before. Only a variable already known external
            // stays external; anything else becomes unknown (fail-safe).
            private func MarkExternalAssignment(
                variable VariableSymbol,
                pendingConditionalTargetsCount int32,
                external ImmutableHashSet[VariableSymbol],
                unknown ImmutableHashSet[VariableSymbol]
            )(External ImmutableHashSet[VariableSymbol], Unknown ImmutableHashSet[VariableSymbol]) {
                if pendingConditionalTargetsCount > 0 && !external.Contains(variable) {
                    return (external, unknown.Add(variable))
                }
                return (external.Add(variable), unknown)
            }

            shared {
                let Empty CallableAliasState = CallableAliasState(
                    ImmutableDictionary[VariableSymbol, ImmutableHashSet[BoundFunctionLiteralExpression]].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    ImmutableHashSet[VariableSymbol].Empty,
                    ImmutableHashSet[VariableSymbol].Empty
                )

                private func UnionSet(
                    left ImmutableHashSet[VariableSymbol],
                    right ImmutableHashSet[VariableSymbol]
                ) ImmutableHashSet[VariableSymbol] {
                    if object.ReferenceEquals(left, right) || right.IsEmpty {
                        return left
                    }
                    if left.IsEmpty {
                        return right
                    }
                    if CompilerEventSource.Log.IsEnabled() {
                        // ADR-0238: a union traverses the entries of its right operand.
                        CompilerEventSource.Log.Count("binder.callable-state-entries", right.Count)
                    }
                    return left.Union(right)
                }

                func Join(left CallableAliasState?, right CallableAliasState) CallableAliasState {
                    if left == nil || object.ReferenceEquals(left, right) {
                        return right
                    }
                    let sameLiterals = object.ReferenceEquals(left.Literals, right.Literals)
                    let sameUnknown = object.ReferenceEquals(left.Unknown, right.Unknown)
                    let sameExternal = object.ReferenceEquals(left.External, right.External)
                    var literals = left.Literals
                    var unknown = UnionSet(left.Unknown, right.Unknown)
                    let external = UnionSet(left.External, right.External)
                    if !sameLiterals || !sameUnknown || !sameExternal {
                        if !sameLiterals {
                            for entry in left.Literals {
                                if right.Literals.TryGetValue(entry.Key, out var rightSet) {
                                    if !object.ReferenceEquals(entry.Value, rightSet) {
                                        let merged = entry.Value.Union(rightSet)
                                        if !object.ReferenceEquals(merged, entry.Value) {
                                            literals = literals.SetItem(entry.Key, merged)
                                        }
                                    }
                                } else if !right.Unknown.Contains(entry.Key) && !right.External.Contains(entry.Key) {
                                    unknown = unknown.Add(entry.Key)
                                }
                            }
                            for entry in right.Literals {
                                if !left.Literals.ContainsKey(entry.Key) {
                                    literals = literals.SetItem(entry.Key, entry.Value)
                                    if !left.Unknown.Contains(entry.Key) && !left.External.Contains(entry.Key) {
                                        unknown = unknown.Add(entry.Key)
                                    }
                                }
                            }
                        }
                        if !sameExternal {
                            for variable in left.External {
                                if !right.External.Contains(variable) &&
                                    !right.Unknown.Contains(variable) &&
                                    !right.Literals.ContainsKey(variable) {
                                    unknown = unknown.Add(variable)
                                }
                            }
                            for variable in right.External {
                                if !left.External.Contains(variable) &&
                                    !left.Unknown.Contains(variable) &&
                                    !left.Literals.ContainsKey(variable) {
                                    unknown = unknown.Add(variable)
                                }
                            }
                        }
                    }
                    let localParameters = UnionSet(left.LocalParameters, right.LocalParameters)
                    let capturedVariables = UnionSet(left.CapturedVariables, right.CapturedVariables)
                    let closureAssignedKeys = UnionSet(left.ClosureAssignedKeys, right.ClosureAssignedKeys)
                    let aliasedOrExternalKeys = UnionSet(left.AliasedOrExternalKeys, right.AliasedOrExternalKeys)
                    return left.With(
                        literals: literals,
                        unknown: unknown,
                        external: external,
                        localParameters: localParameters,
                        capturedVariables: capturedVariables,
                        closureAssignedKeys: closureAssignedKeys,
                        aliasedOrExternalKeys: aliasedOrExternalKeys
                    )
                }
            }
        }

        shared {
            private func TryGetWritableReferenceOperand(
                expression BoundExpression,
                @NotNullWhen(true) out operand BoundExpression?
            ) bool {
                var expression = expression
                while expression is BoundConversionExpression conversion {
                    expression = conversion.Expression
                }
                while expression is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    expression = assertion.Operand
                }
                operand = (expression as BoundAddressOfExpression)?.Operand
                return operand != nil
            }

            private func CallableStatesEqual(
                left(Normal CallableAliasState, AllEntry CallableAliasState),
                right(Normal CallableAliasState, AllEntry CallableAliasState)
            ) bool -> left
                .Normal
                .EqualsState(right.Normal) && left.AllEntry.EqualsState(right.AllEntry)

            private func JoinCallableStates(
                left(Normal CallableAliasState, AllEntry CallableAliasState)?,
                right(Normal CallableAliasState, AllEntry CallableAliasState)
            )(Normal CallableAliasState, AllEntry CallableAliasState) -> (
                CallableAliasState.Join(left?.Normal, right.Normal),
                CallableAliasState.Join(left?.AllEntry, right.AllEntry)
            )

            private func IsCallableType(type TypeSymbol?) bool -> (type is FunctionTypeSymbol or DelegateTypeSymbol) ||
                StatementBinderHandleQueries.IsImportedDelegateType(type)

            private func UnwrapCallable(expression BoundExpression) BoundExpression {
                var expression = expression
                while expression is BoundConversionExpression conversion {
                    expression = conversion.Expression
                }
                while expression is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    expression = assertion.Operand
                }
                return expression
            }
        }
    }

    private data class FinallyFlowSummary(
        Mutations AssignedRootsCollector,
        NonNullOnNormalExit Dictionary[AccessPath, TypeSymbol]?
    ) : IEquatable[FinallyFlowSummary] { }

    private func HasInternallyReachableFallthrough(statement BoundStatement) bool {
        if internallyReachableFallthroughStatements.Contains(statement) {
            return true
        }
        switch statement {
            case label is BoundLabelStatement {
                return internallyReachableLoopExits.Contains(label.Label) ||
                    internallyReachableLoopBacks.Contains(label.Label)
            }
            case block is BoundBlockStatement {
                var fallsThrough = false
                for child in block.Statements {
                    fallsThrough = (fallsThrough || HasInternallyReachableFallthrough(child)) &&
                        !EndsInUnconditionalExit(child)
                }
                return fallsThrough
            }
            case ifStatement is BoundIfStatement {
                return (
                    HasInternallyReachableExpressionFallthrough(ifStatement.Condition) &&
                        CanCompleteNormally(ifStatement)
                ) ||
                    HasInternallyReachableFallthrough(ifStatement.ThenStatement) ||
                    (ifStatement.ElseStatement != nil && HasInternallyReachableFallthrough(ifStatement.ElseStatement))
            }
            case tryStatement is BoundTryStatement {
                return (tryStatement.FinallyBlock == nil || !EndsInUnconditionalExit(tryStatement.FinallyBlock)) &&
                    (
                        HasInternallyReachableFallthrough(tryStatement.TryBlock) ||
                            tryStatement.CatchClauses.Any(
                                (clause BoundCatchClause) -> HasInternallyReachableFallthrough(clause.Body)
                            )
                    )
            }
            case switchStatement is BoundPatternSwitchStatement {
                return (
                    HasInternallyReachableExpressionFallthrough(switchStatement.Discriminant) &&
                        CanCompleteNormally(switchStatement)
                ) ||
                    switchStatement.Arms.Any(
                        (arm BoundPatternSwitchArm) -> (
                            HasInternallyReachableExpressionFallthrough(arm.Guard) && !EndsInUnconditionalExit(arm.Body)
                        ) ||
                            HasInternallyReachableFallthrough(arm.Body)
                    )
            }
            case infiniteLoop is BoundForInfiniteStatement {
                return internallyReachableLoopExits.Contains(infiniteLoop.BreakLabel)
            }
            case ellipsisLoop is BoundForEllipsisStatement {
                return internallyReachableLoopExits.Contains(ellipsisLoop.BreakLabel) ||
                    internallyReachableLoopBacks.Contains(ellipsisLoop.ContinueLabel) ||
                    HasInternallyReachableFallthrough(ellipsisLoop.Body)
            }
            case rangeLoop is BoundForRangeStatement {
                return internallyReachableLoopExits.Contains(rangeLoop.BreakLabel) ||
                    internallyReachableLoopBacks.Contains(rangeLoop.ContinueLabel) ||
                    HasInternallyReachableFallthrough(rangeLoop.Body)
            }
            case awaitRangeLoop is BoundAwaitForRangeStatement {
                return internallyReachableLoopExits.Contains(awaitRangeLoop.BreakLabel) ||
                    internallyReachableLoopBacks.Contains(awaitRangeLoop.ContinueLabel) ||
                    HasInternallyReachableFallthrough(awaitRangeLoop.Body)
            }
            default {
                return HasInternallyReachableStatementExpressionFallthrough(statement) && CanCompleteNormally(statement)
            }
        }
    }

    private func HasInternallyReachableExpressionFallthrough(expression BoundExpression?) bool {
        if !binderCtx.FunctionContainsUserGotoOrLabel || expression == nil {
            return false
        }
        let finder = ExpressionFallthroughFinder(this)
        finder.VisitExpression(expression)
        return finder.Found
    }

    private func HasInternallyReachableStatementExpressionFallthrough(statement BoundStatement) bool {
        if !binderCtx.FunctionContainsUserGotoOrLabel {
            return false
        }
        let finder = ExpressionFallthroughFinder(this)
        finder.VisitStatement(statement)
        return finder.Found
    }

    private class ExpressionFallthroughFinder : BoundTreeWalker {
        private let owner StatementBinder

        init(owner StatementBinder) {
            this.owner = owner
        }

        prop Found bool {
            get;
            private set;
        }

        open override func VisitStatement(node BoundStatement?) {
            if Found || node == nil || node is BoundLocalFunctionDeclaration {
                return
            }
            base.VisitStatement(node)
        }

        open override func VisitExpression(node BoundExpression?) {
            if Found || node == nil {
                return
            }
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument != nil {
                    VisitExpression(literal.ClosedFirstArgument)
                }
                return
            }
            if node is BoundBlockExpression block {
                var fallsThrough = false
                for child in block.Statements {
                    fallsThrough = (fallsThrough || owner.HasInternallyReachableFallthrough(child)) &&
                        owner.CanCompleteNormally(child)
                }
                if fallsThrough {
                    Found = true
                    return
                }
            }
            base.VisitExpression(node)
        }
    }

    /// Issue #3501 A2: when the literal declares at least one
    /// `ref`/`out`/`in` parameter, returns the synthesized
    /// delegate type backing its shape (Func/Action cannot carry by-ref type
    /// arguments); `null` for a by-value-only literal, which
    /// keeps its (cref:FunctionTypeSymbol) natural type.
    private func SynthesizeRefDelegateForLiteral(function FunctionSymbol, functionType FunctionTypeSymbol) TypeSymbol? {
        return $scope.TryGetSynthesizedRefDelegateForLiteral(function, functionType.ReturnType)
    }

    // ADR-0174 D15: `async let name = expr` starts `expr` as a child of the
    // enclosing scope and binds `name` to its eventual result:
    //   let <cell> = AsyncLetCell[R].Start(<frame>)
    //   go <expr>            // sink and result cell are <cell>
    // The binding names `R`, not a handle, so a spawn cannot outlive the scope
    // that owns it. Every read is `await name`, which reads the cell.
    private func BindAsyncLetDeclaration(syntax VariableDeclarationSyntax) BoundStatement {
        let asyncKeyword = syntax.AsyncModifier ?? syntax.Identifier
        if syntax.Initializer == nil {
            Diagnostics.ReportAsyncLetOutsideScope(asyncKeyword.Location)
            return BindErrorStatement()
        }
        if binderCtx.ScopeFrames.Count == 0 {
            // GS0551: without an owner this is the unstructured Task that D15
            // exists to avoid. Recover as an ordinary `let` so the body's other
            // diagnostics still surface.
            Diagnostics.ReportAsyncLetOutsideScope(asyncKeyword.Location)
            return BindOrdinaryVariableDeclaration(syntax)
        }
        if !binderCtx.ChannelRuntime.IsAvailable {
            Diagnostics.ReportTargetFrameworkMemberUnavailable(asyncKeyword.Location, "Gsharp.Concurrency.AsyncLetCell")
            return BindErrorStatement()
        }
        // The initializer is bound the way a `go` operand is: the child, not the
        // spawning goroutine, consumes a suspending call's completion.
        var expression = bindExpression(syntax.Initializer!!, false)
        if expression is BoundErrorExpression {
            return BoundExpressionStatement(syntax, expression)
        }
        var resultType = expression.Type ?? TypeSymbol.Error
        if expression is BoundAwaitExpression awaited {
            expression = awaited.Expression
        } else if expression is BoundImportedCallExpression{Function: {Name: "Wait"}} bridge &&
            bridge.Function.ImportedClass.ClassType.FullName == "Gsharp.Concurrency.Blocking" &&
            bridge.Arguments.Length == 1 {
            expression = bridge.Arguments[0]
        } else if AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(resultType, out var produced) {
            // An `async func` call (ADR-0023) is typed `Task[R]` and carries no
            // caller-side await, and a CLR method may return `ValueTask[R]`
            // outright. The binding names `R` either way; the child consumes
            // the task on the goroutine, as `go` already does.
            resultType = produced
        }
        if !(expression is BoundCallExpression) &&
            !(expression is BoundIndirectCallExpression) &&
            !(expression is BoundUserInstanceCallExpression) &&
            !(expression is BoundImportedCallExpression) &&
            !(expression is BoundImportedInstanceCallExpression) &&
            !(expression is BoundBaseClassCallExpression) {
            Diagnostics.ReportGoOperandIsNotACall(syntax.Initializer!!.Location)
            return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
        }
        // Copilot review of PR #4273 / issue #4271: `async let` (ADR-0174 D15)
        // synthesizes its own BoundGoStatement directly, bypassing
        // BindGoStatement entirely — a fourth closure-synthesis path with the
        // identical capture-legality gap (see BindGoStatement's own comment
        // for the full explanation). Same fix: check the SAME expression
        // SynthesizeGoClosures will capture from.
        let asyncLetCaptured = GoCapturedVariableCollector.CollectCapturedVariables(expression)
        ClosureCaptureLegalityChecker.CheckCapturedVariables(
            asyncLetCaptured,
            Diagnostics,
            syntax.Initializer!!.Location
        )
        let runtime = binderCtx.ChannelRuntime
        let frame = binderCtx.ScopeFrames.Peek()
        let id = Interlocked.Increment(&binderCtx.SyntheticLocalCounter)
        let cell = LocalVariableSymbol("<asynclet$$cell$$$id>", isReadOnly: true, runtime.AsyncLetCellType)
        $scope.TryDeclareVariable(cell)
        let binding = AsyncLetVariableSymbol(syntax.Identifier.ValueText, resultType, cell, syntax.Identifier)
        if !$scope.TryDeclareVariable(binding) {
            Diagnostics.ReportSymbolAlreadyDeclared(syntax.Identifier.Location, syntax.Identifier.ValueText)
        }
        binderCtx.AsyncLetCells.Peek().Add(binding)
        return BoundBlockStatement(
            syntax,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(syntax, cell, runtime.BindAsyncLetStart(syntax, frame)),
                BoundGoStatement(
                    syntax,
                    expression,
                    BoundVariableExpression(nil, cell),
                    BoundVariableExpression(nil, cell),
                    resultType,
                    function?.ReceiverType ?? function?.StaticOwnerType ?? function?.LexicalEnclosingType
                )
            )
        )
    }

    private func BindVariableDeclaration(syntax VariableDeclarationSyntax) BoundStatement {
        if syntax.IsAsyncLet {
            return BindAsyncLetDeclaration(syntax)
        }
        return BindOrdinaryVariableDeclaration(syntax)
    }

    private func BindOrdinaryVariableDeclaration(
        syntax VariableDeclarationSyntax,
        sourceStatement StatementSyntax? = nil
    ) BoundStatement {
        // Issue #491 (ADR-0060 follow-up): a `let ref` / `var ref` declaration introduces a
        // ref-aliasing local. The local's IL slot stores a managed pointer (`T&`) into the
        // initializer's lvalue; the symbol's static type remains `T` and reads/writes through
        // the local are implicitly indirected by the lowering & emitter. The slot itself
        // never carries a `const` value, so the assignability of the alias matches the
        // mutability of the aliased lvalue (writes through the alias write the storage).
        if syntax.HasRefKindModifier {
            return BindRefAliasLocalDeclaration(syntax)
        }
        // Issue #1886: `let Name[T, ...] = func (...) ... { ... }` declares a generic local
        // function. Route to the dedicated LambdaBinder path instead of the ordinary
        // variable-declaration binder — a generic function value cannot be represented as a
        // delegate stored in a variable.
        if syntax.TypeParameterList != nil {
            return if prepareGenericLocalFunctionDeclaration != nil {
                prepareGenericLocalFunctionDeclaration(syntax)()
            } else {
                throw InvalidOperationException(
                    "Generic local-function declarations require prepareGenericLocalFunctionDeclaration to be wired."
                )
                default(BoundStatement)
            }
        }
        let isReadOnly = syntax.Keyword?.Kind == SyntaxKind.ConstKeyword ||
            syntax.Keyword?.Kind == SyntaxKind.LetKeyword
        let type TypeSymbol? = if syntax.TypeClause is {} typeClause {
            bindTypeClause(typeClause)
        } else {
            default(TypeSymbol?)
        }
        let accessibility = resolveAccessibility(syntax.AccessibilityModifier)
        // Issue #3501 A2: when the initializer is a function literal, the
        // variable is declared BEFORE the literal's body binds (from the
        // literal's own signature, or the explicit type clause when present)
        // so the body can reference the binding it is being assigned to —
        // `let fact = func(n int32) int32 { ... fact(n - 1) ... }` is the G#
        // local-function recursion idiom.
        var preDeclaredSelf VariableSymbol? = nil
        var convertedInitializer BoundExpression?
        var variableType TypeSymbol
        var channelSlotWithoutInitializer = false
        if syntax.Initializer == nil {
            // Bare `var x T` declaration: the variable is initialized to the
            // type's zero value. The parser only produces a null initializer
            // when a type clause is present. For the magic collection types
            // (map/slice/array/sequence) the zero value is a SOUND EMPTY
            // INSTANCE, not a null reference — the bare (non-`?`) spelling
            // promises non-null, and ADR-0159 (issue #3310, the #2262 NRE)
            // makes that promise true. Channels are carved out: an
            // auto-created channel has no sensible default, so a bare
            // `chan T` slot has no zero value at all — whether that is an
            // error, and where, depends on the declared symbol's kind and is
            // decided after the symbol is created below (issue #3316). All
            // other types keep the CLR default (0 / false / all-zero struct /
            // null for reference types) here — EXCEPT `string`, which is
            // patched to `""` below (issue #3324) once we know whether the
            // symbol is a true local or a global (see that comment for why
            // this can't be decided in this branch, before the symbol
            // exists).
            variableType = type ?? TypeSymbol.Error
            channelSlotWithoutInitializer = MagicCollectionZeroValue.RequiresExplicitInitializer(variableType)
            convertedInitializer = MagicCollectionZeroValue.TrySynthesizeEmptyInstance(
                syntax,
                variableType,
                out var missingDeclarationShape
            ) ??
                BoundDefaultExpression(syntax, variableType)
            if missingDeclarationShape {
                Diagnostics.ReportNoApplicableOverload(syntax.Location, variableType.ToString())
            }
        } else {
            var unwrappedInitializer = syntax.Initializer
            while unwrappedInitializer is ParenthesizedExpressionSyntax parenthesizedInitializer {
                unwrappedInitializer = parenthesizedInitializer.Expression
            }
            // ADR-0055 Tier 4: an interpolated-string initializer whose declared
            // type is IFormattable/FormattableString lowers to
            // FormattableStringFactory.Create rather than an eager string.
            if type != nil &&
                syntax.Initializer is InterpolatedStringExpressionSyntax interpolatedInit &&
                isFormattableStringTargetType(type) {
                variableType = type
                convertedInitializer = bindInterpolatedStringAsFormattable(interpolatedInit, type)
            } else if type != nil &&
                OverloadResolver.GetLambdaArgumentSyntax(syntax.Initializer) is {} targetTypedLambda &&
                bindLambdaWithTargetType != nil &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type, out var targetFnType) {
                // ADR-0076 / issue #716: when a binding has an explicit
                // function-type and is initialised with an arrow lambda,
                // bind the lambda with the target shape so omitted
                // parameter type clauses are filled in from the target's
                // slots. The conversion that follows is identity for a
                // matching lambda shape; for a mismatch the regular
                // conversion diagnostic still fires.
                //
                // Issue #951: the target shape is extracted via
                // TryGetDelegateFunctionTypeFromSymbol so it also covers an
                // explicit CLR delegate binding type (e.g.
                // `let f Func[int32, int32] = (x) -> x + 1`), not just the
                // canonical `(int32) -> int32` function-type clause.
                variableType = type
                convertedInitializer = bindExpressionWithTargetType(syntax.Initializer!!, variableType)
            } else if type is PointerTypeSymbol && syntax.Initializer is StackAllocExpressionSyntax {
                // ADR-0124 / issue #1024: `var p *T = stackalloc [n]T` inside
                // an unsafe context yields the raw `T*` pointer. The target
                // pointer type must be threaded into the stackalloc binder so
                // it selects the pointer form rather than the default Span<T>.
                variableType = type
                convertedInitializer = bindExpressionWithTargetType(syntax.Initializer, type)
            } else if type != nil && type != TypeSymbol.Error && unwrappedInitializer is TupleLiteralExpressionSyntax {
                variableType = TupleTypeSymbol.ResolveNilElements(type)
                convertedInitializer = bindExpressionWithTargetType(syntax.Initializer!!, variableType)
            } else if type != nil &&
                syntax.Initializer is DefaultExpressionSyntax defaultInit &&
                defaultInit.TypeClause == nil {
                // ADR-0100 / issue #795: bare `default` initializer takes
                // its type from the declared variable type. We bind to a
                // BoundDefaultExpression of that type directly so the
                // emitter sees the value-type zero-init shape and the
                // interpreter mirrors it. The eager
                // `bindExpression(syntax.Initializer)` path would report
                // GS0362 because the kind dispatch has no target type.
                variableType = type
                convertedInitializer = BoundDefaultExpression(defaultInit, variableType)
                if syntax.Keyword?.Kind == SyntaxKind.ConstKeyword {
                    variableType = ConstantExpressionEvaluator.GetDeclarationType(convertedInitializer, variableType)
                    convertedInitializer = BoundDefaultExpression(defaultInit, variableType)
                }
            } else if type != nil &&
                (
                    syntax.Initializer is IfExpressionSyntax ||
                        syntax.Initializer is IfLetExpressionSyntax ||
                        syntax.Initializer is ConditionalExpressionSyntax ||
                        syntax.Initializer is SwitchExpressionSyntax ||
                        syntax.Initializer is BlockExpressionSyntax ||
                        IsNullCoalescingExpression(syntax.Initializer) ||
                        conversions.ContainsNestedLambdaSyntax(syntax.Initializer!!)
                ) {
                // Issue #1158: when a typed local is initialised with an
                // if-/conditional-/switch-expression, thread the declared type
                // into the binder as the target type so sibling arms can unify
                // to it (C# 9+ target-typed conditional/switch), including a
                // target that is wider than the arms' natural least-upper-bound
                // (e.g. `object` or a shared interface). The conversion below is
                // identity for the chosen target; a genuine mismatch still
                // reports the regular conversion diagnostic.
                variableType = type
                let initializer = bindExpressionWithTargetType(syntax.Initializer!!, type)
                convertedInitializer = conversions.BindConversion(
                    syntax.Initializer!!.Location,
                    initializer,
                    variableType
                )
            } else {
                var initializer BoundExpression
                if syntax.Initializer is FunctionLiteralExpressionSyntax literalInitializer &&
                    bindFunctionLiteralWithSelfDeclaration != nil {
                    // Issue #3501 A2: bind the literal with a signature hook
                    // that declares the variable into the current scope before
                    // the body binds. The variable's type is the explicit type
                    // clause when present, else the literal's natural type.
                    initializer = bindFunctionLiteralWithSelfDeclaration(
                        literalInitializer,
                        (fn FunctionSymbol, fnType FunctionTypeSymbol) -> {
                            // Issue #3501 A2: a literal with `ref`/`out`/`in`
                            // parameters cannot live in a Func/Action-backed
                            // FunctionTypeSymbol — its inferred type is the
                            // synthesized ref-kind delegate for its shape.
                            let selfType = type ??
                                SynthesizeRefDelegateForLiteral(fn, fnType) ??
                                cast[TypeSymbol](fnType)
                            let declaredSelf = bindLocalVariableWithAccessibility(
                                syntax.Identifier,
                                isReadOnly,
                                selfType,
                                accessibility
                            )
                            if !fn.Parameters.IsDefaultOrEmpty && !binderCtx.IsPreservedTopLevelGlobal(declaredSelf) {
                                let selfNames = ImmutableArray.CreateBuilder[string](fn.Parameters.Length)
                                for parameter in fn.Parameters {
                                    selfNames.Add(parameter.CallSiteName)
                                }
                                declaredSelf.CallableParameterNames = selfNames.MoveToImmutable()
                                if isReadOnly &&
                                    syntax.TypeClause == nil &&
                                    syntax.Initializer is FunctionLiteralExpressionSyntax {
                                    declaredSelf.LocalFunctionCallerInfo = ExtractLocalFunctionCallerInfo(fn.Parameters)
                                }
                            }
                            preDeclaredSelf = declaredSelf
                        }
                    )
                } else {
                    initializer = bindExpression(syntax.Initializer!!, false)
                }
                let materializedInitializerType = TypeSymbol.MaterializeNeverFunctionReturns(initializer.Type)
                let synthesizedRefDelegateType = if type == nil &&
                    preDeclaredSelf == nil &&
                    initializer is BoundFunctionLiteralExpression refLiteral &&
                    materializedInitializerType is FunctionTypeSymbol materializedFunctionType {
                    SynthesizeRefDelegateForLiteral(refLiteral.Function, materializedFunctionType)
                } else {
                    default(TypeSymbol?)
                }
                variableType = type ??
                    preDeclaredSelf?.Type ??
                    synthesizedRefDelegateType ??
                    materializedInitializerType
                if syntax.TypeClause != nil && (type == nil || type == TypeSymbol.Error) {
                    convertedInitializer = BoundErrorExpression(initializer.Syntax)
                    variableType = TypeSymbol.Error
                } else if syntax.TypeClause == nil && MethodGroupDiagnostics.RequiresTarget(initializer) {
                    convertedInitializer = MethodGroupDiagnostics.ReportRequiresTarget(
                        Diagnostics,
                        initializer,
                        syntax.Initializer!!.Location
                    )
                    variableType = TypeSymbol.Error
                } else if syntax.TypeClause == nil && TypeSymbol.ContainsNeverType(variableType) {
                    // Issue #4965 (ADR-0202): an initializer that never produces
                    // a value (`let a = throw e`, or a block/if/switch every
                    // path of which exits) gives the local no type to infer.
                    // Report it like a void initializer rather than inferring the
                    // bottom type, which has no CLR representation (GS9998).
                    // `!!`: this branch is reached only when an initializer was
                    // bound (the `syntax.Initializer == nil` case is above).
                    Diagnostics.ReportExpressionMustHaveValue(syntax.Initializer!!.Location)
                    convertedInitializer = BoundErrorExpression(initializer.Syntax)
                    variableType = TypeSymbol.Error
                } else {
                    variableType = TupleTypeSymbol.ResolveNilElements(variableType)
                    if syntax.Keyword?.Kind == SyntaxKind.ConstKeyword {
                        variableType = ConstantExpressionEvaluator.GetDeclarationType(initializer, variableType)
                    }
                    convertedInitializer = conversions.BindConversion(
                        syntax.Initializer!!.Location,
                        initializer,
                        variableType
                    )
                }
                // Issue #4223: a NON-generic named local function (`let`/`var`/`const
                // Name = func (...) ... {...}`, no `[T, ...]` of its own) that
                // references an enclosing type parameter used to be rejected here
                // unconditionally (GS0468, issue #2016) on the assumption that the
                // zero-capture hoisting path could never give the enclosing type
                // parameter a valid emitted slot. That assumption was wrong for the
                // general case: UserTokenResolver.TryPromoteNonCapturingGenericLambda
                // (issue #2118) now promotes such a literal to a genuine generic
                // method, cloning every referenced enclosing type parameter as the
                // hoisted method's own — the same reification
                // ClosureEmitter.SynthesizeClosures's display-class path applies
                // when the literal is nested inside a user type for accessibility.
                //
                // One narrow combination is NOT proven safe yet and keeps the
                // diagnostic: an ASYNC zero-capture local function whose OWN
                // PARAMETER type references the enclosing type parameter. That
                // shape routes through the async "erased delegate" adapter (predates
                // #2118, used whenever a function-literal's declared type mentions an
                // open type parameter) rather than through
                // RegisterStateMachineEnclosingGenerics's reification, and the
                // adapter's parameter-unboxing conversion has a confirmed defect for
                // a value-typed instantiation (confirmed by direct repro:
                // `func Outer[U](seed U) U { let Local = async func (x U) U { return
                // x }; return Local(seed).Result }` compiles clean and then throws
                // `NullReferenceException` for `Outer(42)`, though `Outer("hi")`
                // succeeds — reproduced identically on an already-legal CAPTURING
                // async lambda of the same shape, so the adapter defect itself is
                // pre-existing and unrelated to #4223, but relaxing GS0468 here
                // would newly route a previously-rejected program through it). An
                // enclosing-type-parameter reference confined to the return type or
                // body (proven safe; see Issue4223EnclosingTypeParameterReificationTests)
                // and the GENERIC-own-type-parameter async case (which is hosted as a
                // real generic method, not the erased-delegate adapter) are unaffected.
                if initializer is BoundFunctionLiteralExpression functionLiteral &&
                    checkNonGenericLocalFunctionEnclosingTypeParameterReference != nil {
                    checkNonGenericLocalFunctionEnclosingTypeParameterReference(
                        syntax.Identifier.Location,
                        syntax.Identifier.ValueText,
                        functionLiteral
                    )
                }
            }
        }
        if syntax.Keyword?.Kind == SyntaxKind.ConstKeyword && convertedInitializer is {} constantInitializer {
            let constantType = ConstantExpressionEvaluator.GetDeclarationType(constantInitializer, variableType)
            if constantType != variableType {
                variableType = constantType
                convertedInitializer = conversions.BindConversion(
                    syntax.Initializer?.Location ?? syntax.Identifier.Location,
                    constantInitializer,
                    variableType
                )
            }
        }
        let variable VariableSymbol? = preDeclaredSelf ??
            bindLocalVariableWithAccessibility(syntax.Identifier, isReadOnly, variableType, accessibility)
        // Issue #3316 (ADR-0159 follow-up (a)): a bare `chan T` slot without an
        // initializer is only a declaration-site error (GS0520) for a GLOBAL —
        // a top-level declaration is emitted as a static field readable from
        // any function or REPL cell, which per-function flow analysis cannot
        // police. A genuine LOCAL declares freely; the definite-assignment
        // analysis (DefiniteAssignmentAnalyzer) instead reports GS0522 at any
        // use a path can reach without a preceding assignment — the C# CS0165
        // model, and Go's declare-then-assign shape becomes legal.
        if channelSlotWithoutInitializer && !(variable is LocalVariableSymbol) {
            if NativeProtocolMetadata.IsProtocol(variableType) {
                Diagnostics.ReportNativeProtocol(
                    syntax.Identifier.Location,
                    "a required protocol global must be initialized"
                )
            } else if ManagedReferenceTypes.TryGetElement(variableType, out _, out _) {
                Diagnostics.ReportManagedReference(
                    syntax.Identifier.Location,
                    "a non-null managed-reference global requires initialization"
                )
            } else {
                Diagnostics.ReportChannelRequiresInitializer(
                    syntax.Identifier.Location,
                    syntax.Identifier.ValueText,
                    variableType.Name
                )
            }
        }
        // Issue #3324 (ADR-0008): a bare `var s string` / `let s string`
        // LOCAL declared without an initializer zero-inits to `""`, per
        // ADR-0008's documented Go-style string zero value ("`""` for
        // string"). This is deliberately narrower than
        // MagicCollectionZeroValue's dispatch above (which only special-cases
        // the ADR-0159 magic collection types and otherwise falls back to
        // BoundDefaultExpression, i.e. the CLR default `null` for `string`):
        // class/struct FIELDS and the `default(string)` expression are a
        // separate, already-settled contract (issue #1714, PR #2788) that
        // deliberately keeps the CLR storage default (`null`) for
        // uninitialized reference-typed fields — see
        // Issue1714StringZeroValueEmitTests. A top-level `var` is emitted as
        // a static field (see the channel comment above), so only a genuine
        // LocalVariableSymbol gets the `""` treatment here; a
        // GlobalVariableSymbol falls through to the same CLR-default path
        // fields already use, keeping globals consistent with fields rather
        // than with true function locals.
        if syntax.Initializer == nil && variableType == TypeSymbol.String && variable is LocalVariableSymbol {
            convertedInitializer = BoundLiteralExpression(syntax, string.Empty, TypeSymbol.String)
        }
        if !binderCtx.IsPreservedTopLevelGlobal(variable) {
            variable!!.HasDefinitelyNonNullValue = isReadOnly &&
                !variableType.IsStatedNullable &&
                IsDefinitelyNonNullValue(convertedInitializer)
            variable!!.CallableParameterNameTree = BuildCallableParameterNameTree(convertedInitializer)
            if isReadOnly && syntax.TypeClause == nil && syntax.Initializer is FunctionLiteralExpressionSyntax {
                variable!!.LocalFunctionCallerInfo = ExtractLocalFunctionCallerInfoFromExpression(convertedInitializer)
            }
        }
        // ADR-0058 / issue #376: propagate `scoped` modifier from syntax to the local symbol,
        // or infer function-local escape scope from the initializer (STE data-flow propagation).
        if variable is LocalVariableSymbol localVar {
            localVar.HoldsScopedManagedReference |= ManagedReferenceOrigins.IsScopedHandle(convertedInitializer)
            localVar.IsScoped |= localVar.HoldsScopedManagedReference
            if localVar.IsReadOnly && variableType is ByRefTypeSymbol {
                localVar.ManagedReferenceOrigin = if convertedInitializer is BoundAddressOfExpression address {
                    address.Operand
                } else {
                    cast[BoundExpression](BoundDereferenceExpression(convertedInitializer.Syntax, convertedInitializer))
                }
            }
            if syntax.IsScoped {
                localVar.IsScoped = true
            } else if (TypeSymbol.IsByRefLike(variableType) || variableType is ByRefTypeSymbol) &&
                convertedInitializer != nil {
                // Infer scoped from initializer: if the initializer is rooted in a
                // scoped variable, the new local inherits function-local STE/RSTE.
                localVar.IsScoped = HasFunctionLocalEscapeScope(convertedInitializer)
            }
        }
        // Issue #367: a by-ref-like (`ref struct`) local is legal in an ordinary
        // function, but an iterator hoists every local into a heap-allocated
        // state machine, which the CLR forbids for a by-ref-like type. A
        // top-level (global) variable is emitted as a static field, which is
        // likewise heap-rooted and forbidden. Reject the declaration in those
        // contexts.
        //
        // Issue #2350: an async function's state machine also hoists locals,
        // but — unlike an iterator — it is legal for a by-ref-like local to
        // appear there as long as it never needs to survive an `await`
        // suspension point (the CLR forbids a by-ref-like *field*, but the
        // async lowering already never hoists such a local into one — see
        // AsyncCaptureWalker — so it is only unsafe when live across a
        // suspension). That is a per-local dataflow question this syntax-only
        // check cannot answer, so the coarse "any by-ref-like local in any
        // async function" rejection that used to live here has been replaced
        // by RefStructAsyncLivenessAnalyzer, which runs after lowering (see
        // its call sites in Binder.cs) and reports ReportByRefLikeEscape only
        // for a local actually proven live across a suspension (including via
        // unsafe try/finally interaction).
        ReportByRefLikeDeconstructOutputEscapeIfNeeded(syntax.Identifier, variableType, isDiscard: false)
        // Issue #187 / ADR-0047 §3: bind any `@Foo` annotations and attach
        // them to the variable symbol so #175 use-site diagnostics
        // (e.g. `@Obsolete`) fire when the variable is read or written.
        // Globals (`GlobalVariableSymbol`) will eventually round-trip these
        // to CLR `CustomAttribute` rows on their backing static field; for
        // locals the attributes carry compiler-recognised semantics only.
        if variable != nil && !syntax.Annotations.IsDefaultOrEmpty {
            let positionDescription = if variable is GlobalVariableSymbol {
                "a top-level variable declaration"
            } else {
                "a local variable declaration"
            }
            let boundAttrs = bindVariableDeclarationAttributes(syntax.Annotations, positionDescription)
            if !binderCtx.IsPreservedTopLevelGlobal(variable) {
                variable.SetAttributes(boundAttrs)
                let marshal = KnownAttributes.FindMarshalAs(boundAttrs)
                if marshal != nil {
                    if variable is GlobalVariableSymbol global && !global.RequiresEntryPointLocalStorage {
                        global.MarshalAsMetadata = PInvokeBinder.BindMarshalAsMetadata(
                            marshal,
                            global.Type,
                            global.Name,
                            marshal.Syntax.Location,
                            false,
                            true,
                            Diagnostics
                        )
                    } else {
                        Diagnostics.ReportMarshalAsRejected(
                            marshal.Syntax.Location,
                            variable.Name,
                            "local variables have no CLR marshalling descriptor"
                        )
                    }
                }
            }
        }
        let declaredVariable = Invariant.Required(
            variable,
            "a variable declaration produces a variable symbol",
            expression: "variable"
        )
        if SmartCastStability.IsAssignmentNarrowingRoot(declaredVariable) &&
            syntax.Initializer != nil &&
            convertedInitializer != nil &&
            declaredVariable.Type.TryGetStatedNullableUnderlying(out var nonNullTargetUnderlying) &&
            IsReferenceLikeType(nonNullTargetUnderlying) &&
            IsNonNullByRefInitializer(convertedInitializer, nonNullTargetUnderlying) {
            binderCtx.NonNullByRefVariables.Add(declaredVariable)
        }
        if convertedInitializer is {} callableInitializer && IsExternalCallableSource(callableInitializer) {
            externalCallableAliases.Add(declaredVariable)
            hasEverHadExternalCallableAliases = true
            binderCtx.NarrowedVariables.SetExternalCallables(externalCallableAliases)
        }
        // Issue #216 / #3519: a foldable `const` initializer carries its
        // target-typed compile-time value. Package constants also retain that
        // value on their symbol so every separately emitted body can inline it.
        var constValue object? = nil
        if syntax.Keyword?.Kind == SyntaxKind.ConstKeyword && convertedInitializer != nil {
            if TypeSymbol.IsByRefLike(convertedInitializer.Type) &&
                StatementBinderHandleQueries.IsReadOnlyByteSpanType(convertedInitializer.Type, $scope.References!!) {
                Diagnostics.ReportInvalidUtf8StringLiteral(
                    syntax.Initializer?.Location ?? syntax.Identifier.Location,
                    "A readonly byte span is not a constant."
                )
            } else if declaredVariable is GlobalVariableSymbol &&
                ConstantExpressionEvaluator.TryFindNativeInteger(convertedInitializer, out var nativeType) {
                Diagnostics.ReportConstNativeIntegerNotSupported(
                    syntax.Identifier.Location,
                    syntax.Identifier.ValueText,
                    Invariant
                        .Required(nativeType, "a detected native integer has a type", expression: "nativeType")
                        .Name
                )
            } else if ConstantExpressionEvaluator.TryFold(
                convertedInitializer,
                declaredVariable.Type,
                out constValue
            ) ||
                (
                    declaredVariable is LocalVariableSymbol &&
                        declaredVariable.Type.IsValueTypeNullable &&
                        ConstantExpressionEvaluator.TryEvaluate(convertedInitializer, out constValue) &&
                        constValue == nil
                ) {
                // Nullable value constants have no CLR Constant row. Keep their null payload on local symbols only.
                if declaredVariable is GlobalVariableSymbol global {
                    if !binderCtx.IsPreservedTopLevelGlobal(global) {
                        global.SetConstantValue(constValue)
                    }
                } else if declaredVariable is LocalVariableSymbol constLocal {
                    constLocal.IsConst = true
                    constLocal.ConstantValue = constValue
                }
            } else if (
                declaredVariable is GlobalVariableSymbol ||
                    (
                        !LambdaBinder.TryGetFunctionLiteral(convertedInitializer, out _) &&
                            Conversion.IsReferenceLikeTarget(declaredVariable.Type.StripToBareShape())
                    )
            ) &&
                !(convertedInitializer is BoundErrorExpression) &&
                !ConstantExpressionEvaluator.ContainsCheckedOutOfRangeFloatingConstantConversion(convertedInitializer) {
                // Issue #5767: the condition excludes an initializer that does not fold because of a checked
                // conversion of a value out of range. Its GS0635 gives the cause.
                Diagnostics.ReportConstFieldInitializerNotConstant(
                    syntax.Initializer?.Location ?? syntax.Identifier.Location,
                    syntax.Identifier.ValueText
                )
            }
        }
        return BoundVariableDeclaration(sourceStatement ?? syntax, declaredVariable, convertedInitializer, constValue)
    }

    private func IsExternalCallableSource(expression BoundExpression) bool -> IsExternalCallableSource(
        expression,
        externalCallableAliases
    )

    /// Issue #491 (ADR-0060 follow-up): binds a `let ref name [T] = lvalue` or
    /// `var ref name [T] = lvalue` declaration. The local is recorded with
    /// (cref:RefKind.Ref) and its initializer is normalized to a
    /// (cref:BoundAddressOfExpression) over the aliased lvalue so the emitter / interpreter
    /// can populate the alias slot with a managed pointer at the declaration site and
    /// route subsequent reads/writes through the indirection.
    private func BindRefAliasLocalDeclaration(syntax VariableDeclarationSyntax) BoundStatement {
        let isReadOnly = syntax.ReadOnlyRefModifier != nil
        let refModifierLoc = Invariant
            .Required(
                syntax.RefKindModifier,
                "a ref-alias declaration has a ref modifier",
                expression: "syntax.RefKindModifier"
            )
            .Location
        let declaredType TypeSymbol? = if syntax.TypeClause is {} declaredTypeClause {
            bindTypeClause(declaredTypeClause)
        } else {
            default(TypeSymbol?)
        }
        // `const ref` is rejected: a `const` binding is a compile-time constant,
        // not a runtime storage slot, so there is no storage to alias.
        if syntax.Keyword?.Kind == SyntaxKind.ConstKeyword {
            Diagnostics.ReportRefLocalCannotBeDeclaredHere(
                refModifierLoc,
                syntax.Identifier.ValueText,
                "a 'const' binding"
            )
        }
        // An initializer is required: the local must alias an existing lvalue.
        if syntax.Initializer == nil {
            Diagnostics.ReportRefLocalRhsMustBeLvalue(refModifierLoc, "<missing>")
            let errorVar = bindLocalVariableWithAccessibility(
                syntax.Identifier,
                false,
                declaredType ?? TypeSymbol.Error,
                resolveAccessibility(syntax.AccessibilityModifier)
            )
            return BoundVariableDeclaration(syntax, errorVar, BoundErrorExpression(nil))
        }
        let initializer = ExpressionBinder.UnwrapTerminalLvalueStorage(bindExpression(syntax.Initializer, false))
        if initializer is BoundErrorExpression {
            let errorVar = bindLocalVariableWithAccessibility(
                syntax.Identifier,
                false,
                declaredType ?? TypeSymbol.Error,
                resolveAccessibility(syntax.AccessibilityModifier)
            )
            return BoundVariableDeclaration(syntax, errorVar, initializer)
        }
        // Validate addressable storage and, for writable aliases, write permission.
        // The same restrictions that govern `&expr` apply here (issue #491 / ADR-0039 §3).
        var rhsValid = true
        if !isReadOnly &&
            (
                RefCapabilities.IsReadOnlyStorage(initializer) ||
                    RefCapabilities.IsCapturedValueTypeReceiverStorage(initializer, function?.ThisParameter)
            ) {
            // Aliasing a read-only binding would let the alias mutate it; mirror
            // the existing `&readonly` rejection (GS9005 / GS0237 for `in`).
            if initializer is BoundVariableExpression{Variable: ParameterSymbol inParam} &&
                RefCapabilities.IsReadOnlyParameterKind(inParam.RefKind) {
                Diagnostics.ReportCannotAssignToInParameter(refModifierLoc, inParam.Name)
            } else {
                Diagnostics.ReportCannotTakeAddressOfConstant(refModifierLoc, syntax.Initializer!!.SpanText)
            }
            rhsValid = false
        } else if !isLvalue(initializer) {
            let exprText = syntax.Initializer!!.SpanText
            Diagnostics.ReportRefLocalRhsMustBeLvalue(refModifierLoc, exprText)
            rhsValid = false
        }
        // A ref local aliases declared storage, not the narrowed value read.
        let pointeeType = if ExpressionBinder.TryGetAddressedStorageType(initializer, out var storageType) {
            storageType ?? TypeSymbol.Error
        } else {
            initializer.Type ?? TypeSymbol.Error
        }
        if declaredType != nil && rhsValid && pointeeType != TypeSymbol.Error && declaredType != pointeeType {
            Diagnostics.ReportCannotConvert(syntax.Initializer!!.Location, pointeeType, declaredType)
            rhsValid = false
        }
        let slotType = declaredType ?? pointeeType
        // Context restrictions: the CLR cannot encode a managed pointer as a static
        // field (top-level / `customize` partial). A hoisted state-machine field is
        // also forbidden, but async/iterator functions no longer get a blanket
        // rejection here — issue #4222 replaces that coarse rule with the same
        // per-local liveness treatment issue #2350 gave by-ref-like locals: an
        // alias declared in an async/iterator function is fine as long as it is
        // never live across an `await`/`yield` suspension point, which
        // RefStructAsyncLivenessAnalyzer (running after lowering) now proves,
        // reporting this same GS0258 only for a local actually caught crossing one.
        if function == nil || function!!.IsTopLevelEntryPoint {
            Diagnostics.ReportRefLocalCannotBeDeclaredHere(
                refModifierLoc,
                syntax.Identifier.ValueText,
                "a top-level variable (it would be emitted as a heap-rooted static field)"
            )
            rhsValid = false
        }
        let accessibility = resolveAccessibility(syntax.AccessibilityModifier)
        let variable VariableSymbol? = bindLocalVariableWithAccessibility(
            syntax.Identifier,
            isReadOnly,
            slotType,
            accessibility
        )
        if variable is LocalVariableSymbol localVar {
            localVar.RefKind = if isReadOnly { RefKind.RefReadOnly } else { RefKind.Ref }
            localVar.IsScoped = syntax.ScopedModifier != nil || HasFunctionLocalRefScope(initializer)
            localVar.ManagedReferenceOrigin = if rhsValid { initializer } else { default(BoundExpression?) }
        }
        // Annotations attach to the symbol unchanged (e.g. @Obsolete on a top-level
        // alias would still be observed if it ever became legal at top level).
        if variable != nil && !syntax.Annotations.IsDefaultOrEmpty {
            let positionDescription = "a local variable declaration"
            let boundAttrs = bindVariableDeclarationAttributes(syntax.Annotations, positionDescription)
            if !binderCtx.IsPreservedTopLevelGlobal(variable) {
                variable.SetAttributes(boundAttrs)
            }
        }
        // Lower the initializer to BoundAddressOfExpression so the emitter
        // populates the alias slot with the managed pointer (§5 / §6 of ADR-0060).
        // Issue #3247: an index-from-end initializer (`xs[^1]`) binds as a
        // BoundBlockExpression whose prefix statements spill the receiver and
        // offset into temps. Sink the address-of onto the trailing element
        // access (mirroring the `return ref` path in BindReturnStatement) so
        // the emitter runs the prefix once and then takes the element address
        // (ldelema) instead of ICEing on the block wrapper.
        var boundInitializer BoundExpression
        if !rhsValid {
            boundInitializer = BoundErrorExpression.WithFailedOperands(initializer)
        } else if initializer is BoundBlockExpression block {
            boundInitializer = BoundBlockExpression(
                syntax.Initializer,
                block.Statements,
                BoundAddressOfExpression(syntax.Initializer, block.Expression, unmanaged: false, isReadOnly)
            )
        } else {
            boundInitializer = BoundAddressOfExpression(syntax.Initializer, initializer, unmanaged: false, isReadOnly)
        }
        return BoundVariableDeclaration(
            syntax,
            Invariant.Required(variable, "a ref-alias declaration produces a variable symbol", expression: "variable"),
            boundInitializer
        )
    }

    private func BindTupleDeconstructionStatement(syntax TupleDeconstructionStatementSyntax) BoundStatement {
        // Phase 4.5: `let (a, b, ...) = expr`. Issue #3423 adds the mutable
        // `var (a, b, ...) = expr` counterpart. Phase 7.3 extends the RHS from
        // tuple-only to data structs, preserving single-eval via a synthetic local.
        let isReadOnly = syntax.Keyword.Kind == SyntaxKind.LetKeyword
        var initializer BoundExpression
        if IsChannelReceiveSyntax(syntax.Initializer, out var receive) {
            // ADR-0174 D3: `let (v, ok) = <-ch` is the two-value receive — the
            // element (its zero value once closed) and whether the channel
            // delivered it — bound as a `(T, bool)` tuple so the ordinary
            // deconstruction below does the rest.
            if syntax.Identifiers.Count != 2 {
                Diagnostics.ReportChannelBindingTargetCount(
                    syntax.CloseParenToken.Location,
                    "let (value, ok) = <-ch",
                    "two names",
                    syntax.Identifiers.Count
                )
                return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
            }
            let received BoundExpression? = BindTwoValueReceive(receive, out _)
            if received == nil {
                return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
            }
            initializer = received
        } else {
            initializer = bindExpression(syntax.Initializer, false)
        }
        if initializer.Type == TypeSymbol.Error {
            return BoundExpressionStatement(syntax, initializer)
        }
        let materializedInitializerType = TypeSymbol.MaterializeNeverFunctionReturns(initializer.Type)
        if !object.ReferenceEquals(materializedInitializerType, initializer.Type) {
            initializer = conversions.BindConversion(
                syntax.Initializer.Location,
                initializer,
                materializedInitializerType
            )
        }
        if TypeSymbol.ContainsNeverType(initializer.Type) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Initializer.Location)
            DeclareErrorTypedLocals(syntax.Identifiers)
            return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
        }
        // ADR-0186 §4/§5, issue #4325: deconstruction reads members out of
        // the source, so the source is a receiver and gets the same check and
        // unwrap every other receiver position gets. The unwrap is the half
        // that matters for binding: the dispatch below switches on
        // `initializer.Type is TupleTypeSymbol` / `is StructSymbol` and then
        // probes for an imported `Deconstruct`, none of which a platform
        // wrapper matches.
        initializer = binderCtx.InsertPlatformCheck(initializer, syntax.Initializer.Location, "a deconstruction source")
        // #6179: a later `Deconstruct` member or receiver function can be better than the one that types the
        // targets.
        PrefixRetarget.NoteImplicitLookup(syntax.Initializer, initializer.Type, deconstruction: true)
        if initializer.Type is TupleTypeSymbol rawTupleType {
            if syntax.Identifiers.Count != rawTupleType.Arity {
                // #6179: the source of the deconstruction can change type, although the report is on its pattern.
                let provisionalSource = Diagnostics.PushPremiseIf(
                    PrefixBindingContext.ProvisionalPremise(syntax.Initializer.Location) != nil,
                    PrefixPremise.LaterOverload
                )
                Diagnostics.ReportDeconstructionFieldCountMismatch(
                    syntax.CloseParenToken.Location,
                    rawTupleType.Arity,
                    syntax.Identifiers.Count
                )
                Diagnostics.PopPremiseIf(provisionalSource)
                return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
            }
            let tupleType = cast[TupleTypeSymbol](TupleTypeSymbol.ResolveNilElements(rawTupleType))
            initializer = conversions.BindConversion(syntax.Initializer.Location, initializer, tupleType)
            let (tempVar, elements) = CreateTupleDeconstructionPlan(syntax, tupleType)
            tempVar.CallableParameterNameTree = BuildCallableParameterNameTree(initializer)
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            statements.Add(BoundVariableDeclaration(syntax, tempVar, initializer))
            for var i = 0; i < syntax.Identifiers.Count; i++ {
                let idTok = syntax.Identifiers[i]
                if IsDiscard(idTok) {
                    continue
                }
                let elemType = tupleType.ElementTypes[i]
                let elemVar = bindLocalVariable(idTok, isReadOnly, elemType)
                if !binderCtx.IsPreservedTopLevelGlobal(elemVar) {
                    elemVar.CallableParameterNameTree = BuildCallableParameterNameTree(elements[i])
                }
                statements.Add(BoundVariableDeclaration(syntax, elemVar, elements[i]))
            }
            return BoundBlockStatement(syntax, statements.ToImmutable())
        }
        if TryResolveDeconstructionAggregate(initializer.Type, out var structType) {
            let aggregate = structType!!
            let members = if aggregate.IsData {
                TypeMemberModel.GetDataDeconstructionMembers(aggregate)
            } else {
                aggregate.Fields.Cast[Symbol]().ToImmutableArray()
            }
            if syntax.Identifiers.Count != members.Length {
                if TryBindDeconstruct(
                    initializer,
                    syntax.Identifiers,
                    syntax.OpenParenToken.Location,
                    isReadOnly,
                    out var dataExtensionStatements
                ) {
                    return BoundBlockStatement(syntax, dataExtensionStatements)
                }
                // #6179: the source of the deconstruction can change type, although the report is on its pattern.
                let provisionalSource = Diagnostics.PushPremiseIf(
                    PrefixBindingContext.ProvisionalPremise(syntax.Initializer.Location) != nil,
                    PrefixPremise.LaterOverload
                )
                Diagnostics.ReportDeconstructionFieldCountMismatch(
                    syntax.CloseParenToken.Location,
                    members.Length,
                    syntax.Identifiers.Count
                )
                Diagnostics.PopPremiseIf(provisionalSource)
                return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
            }
            let receiverType = initializer.Type
            let tempName = "<data${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
            let tempVar = LocalVariableSymbol(tempName, isReadOnly: true, receiverType)
            $scope.TryDeclareVariable(tempVar)
            if RequiresSynthesizedDeconstructCall(aggregate, members) {
                return BoundBlockStatement(
                    syntax,
                    BindDataDeconstructCallStatements(
                        syntax,
                        BoundVariableExpression(nil, tempVar),
                        receiverType,
                        aggregate,
                        members,
                        syntax.Identifiers,
                        isReadOnly,
                        BoundVariableDeclaration(syntax, tempVar, initializer)
                    )
                )
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            statements.Add(BoundVariableDeclaration(syntax, tempVar, initializer))
            for var i = 0; i < syntax.Identifiers.Count; i++ {
                let idTok = syntax.Identifiers[i]
                if IsDiscard(idTok) {
                    continue
                }
                let member = members[i]
                let memberType = GetDeconstructionMemberType(receiverType, aggregate, i, member, $scope)
                let elemVar = bindLocalVariable(idTok, isReadOnly, memberType)
                let access = BindDeconstructionMemberAccess(
                    BoundVariableExpression(nil, tempVar),
                    aggregate,
                    member,
                    memberType
                )
                statements.Add(BoundVariableDeclaration(syntax, elemVar, access))
            }
            return BoundBlockStatement(syntax, statements.ToImmutable())
        }
        if TryBindDeconstruct(
            initializer,
            syntax.Identifiers,
            syntax.OpenParenToken.Location,
            isReadOnly,
            out var deconstructStatements
        ) {
            return BoundBlockStatement(syntax, deconstructStatements)
        }
        // #6179: the source of the deconstruction can change type, although the report is on its pattern.
        let provisionalSource = Diagnostics.PushPremiseIf(
            PrefixBindingContext.ProvisionalPremise(syntax.Initializer.Location) != nil,
            PrefixPremise.LaterOverload
        )
        Diagnostics.ReportDeconstructionRequiresTupleOrDataStruct(syntax.OpenParenToken.Location, initializer.Type)
        Diagnostics.PopPremiseIf(provisionalSource)
        return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
    }

    private func CreateTupleDeconstructionPlan(syntax SyntaxNode, tupleType TupleTypeSymbol)(
        Temp LocalVariableSymbol,
        Elements ImmutableArray[BoundExpression]
    ) {
        let tempName = "<tuple${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        let temp = LocalVariableSymbol(tempName, isReadOnly: true, tupleType)
        $scope.TryDeclareVariable(temp)
        let receiver = BoundVariableExpression(nil, temp)
        let elements = ImmutableArray.CreateBuilder[BoundExpression](tupleType.Arity)
        for var i = 0; i < tupleType.Arity; i++ {
            elements.Add(BoundTupleElementAccessExpression(syntax, receiver, tupleType, i))
        }
        return (temp, elements.MoveToImmutable())
    }

    /// Issue #1922: the `for (a, b) in coll { ... }` loop-prelude hook
    /// passed to (cref:BindForRangeStatementCore). Declares one
    /// read-only local per identifier (visible to the loop body, matching
    /// (cref:BindTupleDeconstructionStatement)'s tuple/data-struct
    /// handling) and returns the field-extraction statements to prepend —
    /// reading each element straight off [`elementVariable`](paramref)
    /// instead of a redundant synthetic temp, since the loop variable already
    /// is one.
    /// @param identifiers The parenthesized loop-target identifiers.
    /// @param closeParenLocation Location used for an arity-mismatch diagnostic.
    /// @param openParenLocation Location used for a wrong-shape-initializer diagnostic.
    /// @param elementVariable The already-declared, single, hidden loop variable.
    /// @returns The bound field-extraction statements, or empty on error (identifiers still get error-typed
    /// locals so the body doesn't cascade "undefined variable" diagnostics).
    /// @remarks ADR-0185: also reused (via a callback wired through (cref:Binder))
    /// by (cref:LambdaBinder.BindLambdaExpression) for a destructured
    /// arrow-lambda parameter `(x T1, y T2, ...) -> body` — the
    /// destructured parameter symbol itself plays the role
    /// [`elementVariable`](paramref) already plays here (a variable that
    /// already holds the tuple, needing no extra synthetic temp), which is
    /// exactly why this helper — rather than
    /// (cref:BindTupleDeconstructionStatement)'s statement-position
    /// machinery, which always spills into its OWN synthetic temp — is the
    /// reusable one for parameter-bind time.
    internal func BindForTupleLoopPrelude(
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        closeParenLocation TextLocation,
        openParenLocation TextLocation,
        elementVariable VariableSymbol
    ) ImmutableArray[BoundStatement] {
        // ADR-0186 §4/§5, issue #4325 (Copilot review on the gates PR): this
        // is the SHARED deconstruction prelude — a tuple-deconstructing
        // `for … in` element and a destructured arrow-lambda parameter both
        // arrive here (ADR-0185) — and it needs the same receiver check and
        // unwrap as the statement form in
        // `BindTupleDeconstructionStatement`. Fixing only the statement form
        // would have been failure mode 1 of the ADR's catalogue in miniature:
        // one deconstruction path taught, its sibling not, and the difference
        // invisible until someone deconstructs in a loop.
        //
        // The unwrap is the half that decides binding: every arm below
        // dispatches on `elementType is TupleTypeSymbol` / `is StructSymbol`
        // and then probes for an imported `Deconstruct`, and a platform
        // wrapper matches none of them — it reaches the imported probe
        // through its relayed `ClrType` and binds with no check at all.
        let elementAccessBase = PlatformCoercion.InsertCheck(
            BoundVariableExpression(nil, elementVariable),
            openParenLocation,
            "a deconstruction source"
        )
        let elementType = elementAccessBase.Type ?? elementVariable.Type
        if elementType is TupleTypeSymbol tupleType {
            if identifiers.Count != tupleType.Arity {
                // #6179: the source of the deconstruction can change type, although the report is on its pattern.
                let provisionalSource = Diagnostics.PushPremiseIf(
                    PrefixBindingContext.IsProvisionalVariable(elementVariable),
                    PrefixPremise.LaterOverload
                )
                Diagnostics.ReportDeconstructionFieldCountMismatch(
                    closeParenLocation,
                    tupleType.Arity,
                    identifiers.Count
                )
                Diagnostics.PopPremiseIf(provisionalSource)
                DeclareErrorTypedLocals(identifiers)
                return ImmutableArray[BoundStatement].Empty
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            for var i = 0; i < identifiers.Count; i++ {
                if IsDiscard(identifiers[i]) {
                    continue
                }
                let elemType = tupleType.ElementTypes[i]
                let elemVar = bindLocalVariable(identifiers[i], true, elemType)
                let access = BoundTupleElementAccessExpression(nil, elementAccessBase, tupleType, i)
                elemVar.CallableParameterNameTree = BuildCallableParameterNameTree(access)
                // LanguageServer fix: carry the real declaring identifier
                // token as this declaration's Syntax (instead of null) so
                // SemanticLookup.MatchBoundLocals's exact-reference match
                // finds THIS declaration instead of falling back to a
                // same-named symbol from an unrelated enclosing scope.
                statements.Add(BoundVariableDeclaration(identifiers[i], elemVar, access))
            }
            return statements.ToImmutable()
        }
        if TryResolveDeconstructionAggregate(elementType, out var structType) {
            let aggregate = structType!!
            let members = if aggregate.IsData {
                TypeMemberModel.GetDataDeconstructionMembers(aggregate)
            } else {
                aggregate.Fields.Cast[Symbol]().ToImmutableArray()
            }
            if identifiers.Count != members.Length {
                if TryBindDeconstruct(
                    elementAccessBase,
                    identifiers,
                    openParenLocation,
                    isReadOnly: true,
                    out var dataExtensionStatements
                ) {
                    return dataExtensionStatements
                }
                // #6179: the source of the deconstruction can change type, although the report is on its pattern.
                let provisionalSource = Diagnostics.PushPremiseIf(
                    PrefixBindingContext.IsProvisionalVariable(elementVariable),
                    PrefixPremise.LaterOverload
                )
                Diagnostics.ReportDeconstructionFieldCountMismatch(
                    closeParenLocation,
                    members.Length,
                    identifiers.Count
                )
                Diagnostics.PopPremiseIf(provisionalSource)
                DeclareErrorTypedLocals(identifiers)
                return ImmutableArray[BoundStatement].Empty
            }
            if RequiresSynthesizedDeconstructCall(aggregate, members) {
                return BindDataDeconstructCallStatements(
                    nil,
                    elementAccessBase,
                    elementType,
                    aggregate,
                    members,
                    identifiers,
                    isReadOnly: true
                )
            }
            let statements = ImmutableArray.CreateBuilder[BoundStatement]()
            for var i = 0; i < identifiers.Count; i++ {
                if IsDiscard(identifiers[i]) {
                    continue
                }
                let member = members[i]
                let memberType = GetDeconstructionMemberType(elementType, aggregate, i, member, $scope)
                let elemVar = bindLocalVariable(identifiers[i], true, memberType)
                let access = BindDeconstructionMemberAccess(elementAccessBase, aggregate, member, memberType)
                // LanguageServer fix: see the matching comment in the tuple
                // branch above.
                statements.Add(BoundVariableDeclaration(identifiers[i], elemVar, access))
            }
            return statements.ToImmutable()
        }
        if TryBindDeconstruct(
            elementAccessBase,
            identifiers,
            openParenLocation,
            isReadOnly: true,
            out var deconstructStatements
        ) {
            return deconstructStatements
        }
        if elementType != TypeSymbol.Error {
            // #6179: the source of the deconstruction can change type, although the report is on its pattern.
            let provisionalSource = Diagnostics.PushPremiseIf(
                PrefixBindingContext.IsProvisionalVariable(elementVariable),
                PrefixPremise.LaterOverload
            )
            Diagnostics.ReportDeconstructionRequiresTupleOrDataStruct(openParenLocation, elementType)
            Diagnostics.PopPremiseIf(provisionalSource)
        }
        DeclareErrorTypedLocals(identifiers)
        return ImmutableArray[BoundStatement].Empty
    }

    private func TryBindDeconstruct(
        receiver BoundExpression,
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        location TextLocation,
        isReadOnly bool,
        out statements ImmutableArray[BoundStatement]
    ) bool {
        return TryBindSourceInstanceDeconstruct(receiver, identifiers, location, isReadOnly, out statements) ||
            TryBindImportedDeconstruct(
                receiver,
                identifiers,
                location,
                isReadOnly,
                out statements,
                includeInstance: true,
                includeExtensions: false
            ) ||
            TryBindSourceExtensionDeconstruct(receiver, identifiers, location, isReadOnly, out statements) ||
            TryBindImportedDeconstruct(
                receiver,
                identifiers,
                location,
                isReadOnly,
                out statements,
                includeInstance: false,
                includeExtensions: true
            )
    }

    private func TryBindSourceInstanceDeconstruct(
        receiver BoundExpression,
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        location TextLocation,
        isReadOnly bool,
        out statements ImmutableArray[BoundStatement]
    ) bool {
        statements = default(ImmutableArray[BoundStatement])
        let receiverType = receiver.Type
        if receiverType == nil ||
            receiverType == TypeSymbol.Error ||
            receiverType.ReferenceNullability == ReferenceNullabilityKind.Nullable ||
            receiverType.StripReferenceNullability(deep: false).IsValueTypeNullable {
            return false
        }
        let bareReceiverType = receiverType.StripNullabilityAnnotation()
        let instanceMatches = List[(Method FunctionSymbol, DeclaringInterface InterfaceSymbol?)]()
        let rootIface = (bareReceiverType as InterfaceSymbol) ??
            (bareReceiverType as TypeParameterSymbol)?.InterfaceConstraint
        if rootIface != nil {
            for iface in rootIface.SelfAndAllBaseInterfaces() {
                iface.EnsureMembersResolved()
                for candidate in iface.Methods {
                    if candidate.Name == "Deconstruct" &&
                        IsMatchingSourceInstanceDeconstruct(candidate, identifiers.Count, bareReceiverType, iface) {
                        AddUniqueInterfaceDeconstructMatch(instanceMatches, candidate, iface)
                    }
                }
            }
            if bareReceiverType is InterfaceSymbol &&
                AccessibilityChecker.IsAccessible(
                    Accessibility.Private,
                    rootIface.Definition ?? rootIface,
                    getCurrentFunction()
                ) {
                for candidate in rootIface.GetPrivateMethods("Deconstruct") {
                    if IsMatchingSourceInstanceDeconstruct(candidate, identifiers.Count, bareReceiverType, rootIface) {
                        AddUniqueInterfaceDeconstructMatch(instanceMatches, candidate, rootIface)
                    }
                }
            }
        } else {
            let instanceOverloads = MemberLookup.CollectSourceInstanceMethods(bareReceiverType, "Deconstruct")
            for candidate in instanceOverloads {
                if IsMatchingSourceInstanceDeconstruct(
                    candidate,
                    identifiers.Count,
                    bareReceiverType,
                    candidate.ReceiverType
                ) {
                    instanceMatches.Add((candidate, default(InterfaceSymbol?)))
                }
            }
            if instanceMatches.Count == 0 {
                let structRecv = (bareReceiverType as StructSymbol) ??
                    (bareReceiverType as TypeParameterSymbol)?.ClassConstraint as StructSymbol
                if structRecv != nil {
                    let seenInterfaces = HashSet[InterfaceSymbol]()
                    for current in structRecv.GetHierarchy() {
                        for iface in current.Interfaces {
                            if iface == nil {
                                continue
                            }
                            for baseIface in iface.SelfAndAllBaseInterfaces() {
                                if !seenInterfaces.Add(baseIface) {
                                    continue
                                }
                                baseIface.EnsureMembersResolved()
                                for candidate in baseIface.Methods {
                                    if candidate.Name == "Deconstruct" &&
                                        InterfaceSymbol.HasDefaultBody(candidate) &&
                                        IsMatchingSourceInstanceDeconstruct(
                                            candidate,
                                            identifiers.Count,
                                            bareReceiverType,
                                            baseIface
                                        ) {
                                        AddUniqueInterfaceDeconstructMatch(instanceMatches, candidate, baseIface)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if instanceMatches.Count == 0 {
            return false
        }
        if instanceMatches.Count > 1 && instanceMatches[0].Method.ReceiverType is StructSymbol firstOwner {
            let mostDerived = List[(Method FunctionSymbol, DeclaringInterface InterfaceSymbol?)]()
            for match in instanceMatches {
                if object.ReferenceEquals(match.Method.ReceiverType, firstOwner) {
                    mostDerived.Add(match)
                }
            }
            if mostDerived.Count > 0 {
                instanceMatches.Clear()
                instanceMatches.AddRange(mostDerived)
            }
        }
        if instanceMatches.Count > 1 {
            let signatures = [instanceMatches.Count]string
            for var i = 0; i < signatures.Length; i++ {
                signatures[i] = Binder.FormatOverloadSignature(instanceMatches[i].Method)
            }
            Diagnostics.ReportAmbiguousOverload(location, "Deconstruct", instanceMatches.Count, signatures)
            DeclareErrorTypedLocals(identifiers)
            statements = ImmutableArray[BoundStatement].Empty
            return true
        }
        let selected = instanceMatches[0]
        let method = selected.Method
        let substitution = OverloadResolver.TryBuildReceiverSubstitution(bareReceiverType)
        let parameterOffset = if method.ExplicitReceiverParameter == nil { 0 } else { 1 }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](identifiers.Count)
        let declarations = ImmutableArray.CreateBuilder[BoundStatement](identifiers.Count)
        let receiverScoped = HasFunctionLocalEscapeScope(receiver) ||
            (
                (method.HasUnscopedRef || method.ThisParameter?.IsUnscopedRefReceiver == true) &&
                    HasLocalOrSpilledReceiverStorageScope(receiver, bareReceiverType)
            )
        for var i = 0; i < identifiers.Count; i++ {
            let parameter = method.Parameters[i + parameterOffset]
            var elementType = parameter.Type
            if substitution != nil {
                elementType = Binder.SubstituteType(
                    elementType,
                    substitution,
                    $scope.References!!.MapClrTypeToReferences
                )
            }
            if elementType is ByRefTypeSymbol byRef {
                elementType = byRef.PointeeType
            }
            let outputScoped = TypeSymbol.IsByRefLike(elementType) && (receiverScoped || parameter.IsScoped)
            let temp = LocalVariableSymbol(
                "<deconstruct${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                isReadOnly: false,
                elementType
            )
            temp.IsScoped = outputScoped
            $scope.TryDeclareVariable(temp)
            arguments.Add(BoundAddressOfExpression(nil, BoundVariableExpression(nil, temp)))
            let isDiscard = IsDiscard(identifiers[i])
            ReportByRefLikeDeconstructOutputEscapeIfNeeded(identifiers[i], elementType, isDiscard)
            if !isDiscard {
                let variable = bindLocalVariable(identifiers[i], isReadOnly, elementType)
                if outputScoped && variable is LocalVariableSymbol localVariable {
                    localVariable.IsScoped = true
                }
                declarations.Add(BoundVariableDeclaration(identifiers[i], variable, BoundVariableExpression(nil, temp)))
            }
        }
        var declaringInterface = selected.DeclaringInterface
        if declaringInterface != nil && substitution != nil {
            declaringInterface = Binder.SubstituteType(
                declaringInterface,
                substitution,
                $scope.References!!.MapClrTypeToReferences
            ) as InterfaceSymbol ??
                declaringInterface
        }
        var callReceiver = receiver
        if declaringInterface != nil && bareReceiverType is StructSymbol && callReceiver.Type != declaringInterface {
            callReceiver = conversions.BindConversion(location, callReceiver, declaringInterface)
        }
        let constrainedTp = bareReceiverType as TypeParameterSymbol
        let call = BoundUserInstanceCallExpression(
            nil,
            callReceiver,
            method,
            arguments.MoveToImmutable(),
            nil,
            constrainedTp,
            declaringInterface ?? constrainedTp?.InterfaceConstraint
        )
        let result = ImmutableArray.CreateBuilder[BoundStatement](declarations.Count + 1)
        result.Add(BoundExpressionStatement(nil, call))
        result.AddRange(declarations)
        statements = result.ToImmutable()
        return true
    }

    private func HasLocalOrSpilledReceiverStorageScope(
        receiver BoundExpression,
        bareReceiverType TypeSymbol,
        isReadOnlyMember bool = false
    ) bool -> HasLocalOrSpilledReceiverStorageScope(receiver, bareReceiverType, function, isReadOnlyMember)

    private func ReportByRefLikeDeconstructOutputEscapeIfNeeded(
        identifier SyntaxToken,
        elementType TypeSymbol,
        isDiscard bool
    ) {
        if !TypeSymbol.IsByRefLike(elementType) {
            return
        }
        // ADR-0228 / #6169: executable top-level bindings live in entry-point
        // locals on <Main>$; only entry-point-less contexts (function == nil
        // or library compilations) reject them with GS0219.
        if !isDiscard && (function == nil || (function!!.IsTopLevelEntryPoint && binderCtx.IsLibrary)) {
            Diagnostics.ReportByRefLikeEscape(
                identifier.Location,
                elementType,
                "be declared as a top-level variable (it would be emitted as a heap-rooted static field)"
            )
        } else if function != nil && !function!!.IsAsync && isIteratorReturnType(function!!.Type) {
            Diagnostics.ReportByRefLikeEscape(
                identifier.Location,
                elementType,
                "be declared as a local in an iterator (it would be hoisted into the state machine)"
            )
        }
    }

    private func AddUniqueInterfaceDeconstructMatch(
        matches List[(Method FunctionSymbol, DeclaringInterface InterfaceSymbol?)],
        candidate FunctionSymbol,
        declaringInterface InterfaceSymbol
    ) {
        for existing in matches {
            if object.ReferenceEquals(existing.Method, candidate) ||
                BoundScope.FunctionSignaturesEqual(existing.Method, candidate) {
                return
            }
        }
        matches.Add((candidate, declaringInterface))
    }

    private func TryBindSourceExtensionDeconstruct(
        receiver BoundExpression,
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        location TextLocation,
        isReadOnly bool,
        out statements ImmutableArray[BoundStatement]
    ) bool {
        statements = default(ImmutableArray[BoundStatement])
        let receiverType = receiver.Type
        if receiverType == nil || receiverType == TypeSymbol.Error {
            return false
        }
        let extensionOverloads = $scope.TryLookupExtensionFunctions(receiverType, "Deconstruct")
        if extensionOverloads.IsDefaultOrEmpty {
            return false
        }
        let extensionMatches = List[
            (
                Method FunctionSymbol,
                Substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
                ReceiverParamType TypeSymbol
            )
        ]()
        for candidate in extensionOverloads {
            if TryMatchSourceExtensionDeconstruct(
                candidate,
                identifiers.Count,
                receiverType,
                out var substitution,
                out var receiverParamType
            ) {
                extensionMatches.Add((candidate, substitution, receiverParamType))
            }
        }
        if extensionMatches.Count == 0 {
            return false
        }
        var survivors = extensionMatches
        if survivors.Count > 1 {
            let dominatedFiltered = List[
                (
                    Method FunctionSymbol,
                    Substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
                    ReceiverParamType TypeSymbol
                )
            ](survivors.Count)
            for current in survivors {
                var dominated = false
                for other in survivors {
                    if object.ReferenceEquals(current.Method, other.Method) {
                        continue
                    }
                    if OverloadResolver.CompareExtensionReceiverConversions(
                        conversions,
                        receiverType,
                        other.ReceiverParamType,
                        current.ReceiverParamType
                    ) < 0 {
                        dominated = true
                        break
                    }
                }
                if !dominated {
                    dominatedFiltered.Add(current)
                }
            }
            if dominatedFiltered.Count > 0 {
                survivors = dominatedFiltered
            }
        }
        if survivors.Count > 1 {
            let nonGeneric = List[
                (
                    Method FunctionSymbol,
                    Substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
                    ReceiverParamType TypeSymbol
                )
            ]()
            for current in survivors {
                if !current.Method.IsGeneric {
                    nonGeneric.Add(current)
                }
            }
            if nonGeneric.Count > 0 && nonGeneric.Count < survivors.Count {
                survivors = nonGeneric
            }
        }
        if survivors.Count > 1 {
            let signatures = [survivors.Count]string
            for var i = 0; i < signatures.Length; i++ {
                signatures[i] = Binder.FormatOverloadSignature(survivors[i].Method)
            }
            Diagnostics.ReportAmbiguousOverload(location, "Deconstruct", survivors.Count, signatures)
            DeclareErrorTypedLocals(identifiers)
            statements = ImmutableArray[BoundStatement].Empty
            return true
        }
        let selected = survivors[0]
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](identifiers.Count + 1)
        let declarations = ImmutableArray.CreateBuilder[BoundStatement](identifiers.Count)
        let convertedReceiver = conversions.BindConversion(location, receiver, selected.ReceiverParamType)
        arguments.Add(convertedReceiver)
        let receiverScoped = !selected.Method.Parameters[0].IsScoped &&
            (HasFunctionLocalEscapeScope(receiver) || HasFunctionLocalEscapeScope(convertedReceiver))
        for var i = 0; i < identifiers.Count; i++ {
            let parameter = selected.Method.Parameters[i + 1]
            var elementType = parameter.Type
            if selected.Substitution != nil {
                elementType = Binder.SubstituteType(
                    elementType,
                    selected.Substitution!!,
                    $scope.References!!.MapClrTypeToReferences
                )
            }
            if elementType is ByRefTypeSymbol byRef {
                elementType = byRef.PointeeType
            }
            let outputScoped = TypeSymbol.IsByRefLike(elementType) && (receiverScoped || parameter.IsScoped)
            let temp = LocalVariableSymbol(
                "<deconstruct${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                isReadOnly: false,
                elementType
            )
            temp.IsScoped = outputScoped
            $scope.TryDeclareVariable(temp)
            arguments.Add(BoundAddressOfExpression(nil, BoundVariableExpression(nil, temp)))
            let isDiscard = IsDiscard(identifiers[i])
            ReportByRefLikeDeconstructOutputEscapeIfNeeded(identifiers[i], elementType, isDiscard)
            if !isDiscard {
                let variable = bindLocalVariable(identifiers[i], isReadOnly, elementType)
                if outputScoped && variable is LocalVariableSymbol localVariable {
                    localVariable.IsScoped = true
                }
                declarations.Add(BoundVariableDeclaration(identifiers[i], variable, BoundVariableExpression(nil, temp)))
            }
        }
        var methodTypeArguments = default(ImmutableArray[TypeSymbol])
        if selected.Method.IsGeneric && selected.Substitution != nil {
            let typeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](selected.Method.TypeParameters.Length)
            for tp in selected.Method.TypeParameters {
                typeArgsBuilder.Add(selected.Substitution!![tp])
            }
            methodTypeArguments = typeArgsBuilder.MoveToImmutable()
        }
        let call = BoundCallExpression(nil, selected.Method, arguments.MoveToImmutable(), TypeSymbol.Void){
            MethodTypeArguments = methodTypeArguments
        }
        let result = ImmutableArray.CreateBuilder[BoundStatement](declarations.Count + 1)
        result.Add(BoundExpressionStatement(nil, call))
        result.AddRange(declarations)
        statements = result.ToImmutable()
        return true
    }

    private func IsMatchingSourceInstanceDeconstruct(
        candidate FunctionSymbol,
        outCount int32,
        receiverType TypeSymbol,
        declaringType TypeSymbol?
    ) bool {
        let effectiveDeclaringType = declaringType ?? candidate.ReceiverType
        if candidate.Type != TypeSymbol.Void ||
            candidate.IsAsync ||
            candidate.IsSuspending ||
            !candidate.TypeParameters.IsDefaultOrEmpty {
            return false
        }
        if !AccessibilityChecker.IsAccessible(candidate.Accessibility, effectiveDeclaringType, getCurrentFunction()) {
            return false
        }
        if effectiveDeclaringType != nil &&
            AccessibilityChecker.ViolatesProtectedReceiverRule(
                candidate.Accessibility,
                effectiveDeclaringType,
                receiverType,
                getCurrentFunction()
            ) {
            return false
        }
        let parameterOffset = if candidate.ExplicitReceiverParameter == nil { 0 } else { 1 }
        if candidate.Parameters.Length != outCount + parameterOffset {
            return false
        }
        for var i = parameterOffset; i < candidate.Parameters.Length; i++ {
            if candidate.Parameters[i].RefKind != RefKind.Out || candidate.Parameters[i].IsVariadic {
                return false
            }
        }
        return true
    }

    private func TryMatchSourceExtensionDeconstruct(
        candidate FunctionSymbol,
        outCount int32,
        receiverType TypeSymbol,
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        @NotNullWhen(true) out receiverParamType TypeSymbol?
    ) bool {
        substitution = nil
        receiverParamType = nil
        if candidate.Type != TypeSymbol.Void || candidate.IsAsync || candidate.IsSuspending {
            return false
        }
        if !AccessibilityChecker.IsAccessible(
            candidate.Accessibility,
            candidate.StaticOwnerType,
            getCurrentFunction()
        ) {
            return false
        }
        if candidate.Parameters.Length != outCount + 1 {
            return false
        }
        for var i = 1; i < candidate.Parameters.Length; i++ {
            if candidate.Parameters[i].RefKind != RefKind.Out || candidate.Parameters[i].IsVariadic {
                return false
            }
        }
        if candidate.IsGeneric {
            let inferred = Dictionary[TypeParameterSymbol, TypeSymbol]()
            Binder.InferTypeArguments(
                candidate.Parameters[0].Type,
                RefCapabilities.GetInferenceType(candidate.Parameters[0], receiverType),
                inferred
            )
            for tp in candidate.TypeParameters {
                if !inferred.TryGetValue(tp, out var arg) {
                    continue
                }
                let strippedArg = PlatformTypeSymbol.StripTopLevel(arg)
                if tp.InterfaceConstraint is {} ifaceConstraint && TypeSymbol.ContainsTypeParameter(ifaceConstraint) {
                    if strippedArg is StructSymbol structArg {
                        for current in structArg.GetHierarchy() {
                            for implemented in current.Interfaces {
                                if implemented != nil {
                                    for baseIface in implemented.SelfAndAllBaseInterfaces() {
                                        Binder.InferTypeArguments(ifaceConstraint, baseIface, inferred)
                                    }
                                }
                            }
                        }
                    } else if strippedArg is InterfaceSymbol ifaceArg {
                        for baseIface in ifaceArg.SelfAndAllBaseInterfaces() {
                            Binder.InferTypeArguments(ifaceConstraint, baseIface, inferred)
                        }
                    }
                }
                if tp.ClassConstraint is StructSymbol classConstraint &&
                    TypeSymbol.ContainsTypeParameter(classConstraint) &&
                    strippedArg is StructSymbol classArg {
                    for current in classArg.GetHierarchy() {
                        Binder.InferTypeArguments(classConstraint, current, inferred)
                    }
                }
            }
            for tp in candidate.TypeParameters {
                if !inferred.TryGetValue(tp, out var typeArg) ||
                    TypeSymbol.IsByRefLike(typeArg) ||
                    !Binder.SatisfiesConstraint(typeArg, tp, inferred) {
                    return false
                }
            }
            substitution = inferred
        }
        let expectedReceiver = if substitution is {} receiverSubstitution {
            Binder.SubstituteType(
                candidate.Parameters[0].Type,
                receiverSubstitution,
                $scope.References!!.MapClrTypeToReferences
            )
        } else {
            candidate.Parameters[0].Type
        }
        if expectedReceiver != receiverType {
            let conversion = Conversion.Classify(receiverType, expectedReceiver)
            if !conversion.Exists || !conversion.IsImplicit {
                return false
            }
        }
        receiverParamType = expectedReceiver
        return true
    }

    internal func TryBindImportedDeconstruct(
        receiver BoundExpression,
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        location TextLocation,
        isReadOnly bool,
        out statements ImmutableArray[BoundStatement],
        includeInstance bool = true,
        includeExtensions bool = true
    ) bool {
        statements = default(ImmutableArray[BoundStatement])
        if !StatementBinderHandleQueries.TryGetDeconstructReceiverReflectionType(
            receiver.Type,
            binderCtx.References,
            out var receiverClrType
        ) {
            return false
        }
        if receiver.Type is ImportedTypeSymbol symbolicReceiver &&
            symbolicReceiver.OpenDefinition != nil &&
            !symbolicReceiver.TypeArguments.IsDefaultOrEmpty {
            receiverClrType = symbolicReceiver.ReifyClosedClrType() ?? receiverClrType
        }
        let probes = MemberLookup(binderCtx).CollectImportedMethodProbes(
            staticClassType: nil,
            if includeInstance { receiverClrType } else { default(Type?) },
            "Deconstruct",
            includeExtensions: includeExtensions
        )
        for probe in probes {
            let receiverOffset = probe.ReceiverParameterOffset
            var candidates = List[MethodInfo]()
            for candidate in probe.Methods {
                let candidateParameters = candidate.GetParameters()
                var parametersMatch = candidate.ReturnType.FullName == typeof(Void).FullName &&
                    candidateParameters.Length == identifiers.Count +
                    receiverOffset
                for var i = receiverOffset; parametersMatch && i < candidateParameters.Length; i++ {
                    parametersMatch &= RefCapabilities.GetParameterRefKind(candidateParameters[i]) == RefKind.Out
                }
                if parametersMatch {
                    candidates.Add(candidate)
                }
            }
            if candidates.Count == 0 {
                continue
            }
            let inferenceTypes = [identifiers.Count + receiverOffset]Type
            if receiverOffset == 1 {
                inferenceTypes[0] = receiverClrType!!
            }
            let closedCandidates = List[MethodInfo]()
            let isHandleBackedExtension = receiverOffset == 1 &&
                StatementBinderHandleQueries.IsHandleBacked(receiver.Type)
            for candidate in candidates {
                if !candidate.IsGenericMethodDefinition {
                    closedCandidates.Add(candidate)
                    continue
                }
                if !ClrOverloadResolution.TryInferTypeArguments(candidate, inferenceTypes, out var typeArguments) {
                    continue
                }
                if isHandleBackedExtension {
                    if !StatementBinderHandleQueries.TryInferHandleBackedExtensionDeconstructTypeArguments(
                        receiver.Type,
                        candidate,
                        identifiers.Count,
                        out _,
                        out var symbolicCandidateArgs
                    ) {
                        continue
                    }
                    if !StatementBinderHandleQueries.SatisfiesExtensionDeconstructGenericConstraints(
                        candidate,
                        typeArguments,
                        symbolicCandidateArgs,
                        $scope.References
                    ) {
                        continue
                    }
                }
                try {
                    for var i = 0; i < typeArguments.Length; i++ {
                        typeArguments[i] = $scope.References!!.MapClrTypeToReferences(typeArguments[i]) ??
                            typeArguments[i]
                    }
                    closedCandidates.Add(candidate.MakeGenericMethod(typeArguments))
                } catch (ArgumentException) {
                    /* An invalid construction is not a Deconstruct candidate. */
                }
            }
            candidates = closedCandidates
            if candidates.Count == 0 {
                continue
            }
            let argumentTypes = [identifiers.Count + receiverOffset]Type
            if receiverOffset == 1 {
                argumentTypes[0] = receiverClrType!!
            }
            Array.Fill(
                argumentTypes,
                ClrOverloadResolution.InlineOutVarArgumentType,
                startIndex: receiverOffset,
                count: identifiers.Count
            )
            let resolution = ClrOverloadResolution.Resolve[MethodInfo](
                candidates,
                argumentTypes,
                projectTypeArgument: $scope.References!!.MapClrTypeToReferences
            )
            if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                let signatures = [resolution.Ambiguous.Length]string
                for var i = 0; i < signatures.Length; i++ {
                    signatures[i] = ClrOverloadResolution.FormatMethodSignature(resolution.Ambiguous[i])
                }
                Diagnostics.ReportAmbiguousOverload(location, "Deconstruct", resolution.Ambiguous.Length, signatures)
                DeclareErrorTypedLocals(identifiers)
                statements = ImmutableArray[BoundStatement].Empty
                return true
            }
            if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved {
                continue
            }
            let method = Invariant.Required(
                resolution.Best,
                "a resolved overload has a best method",
                expression: "resolution.Best"
            )
            let parameters = method.GetParameters()
            let arguments = ImmutableArray.CreateBuilder[BoundExpression](parameters.Length)
            let refKinds = ImmutableArray.CreateBuilder[RefKind](parameters.Length)
            let declarations = ImmutableArray.CreateBuilder[BoundStatement](identifiers.Count)
            var symbolicExtMethodTypeArgs = default(ImmutableArray[TypeSymbol?])
            var openExtMethod MethodInfo? = nil
            if receiverOffset == 1 {
                let hasSymbolicExtArgs = StatementBinderHandleQueries
                    .TryInferHandleBackedExtensionDeconstructTypeArguments(
                        receiver.Type,
                        method,
                        identifiers.Count,
                        out openExtMethod,
                        out symbolicExtMethodTypeArgs
                    )
                let receiverTargetType = if hasSymbolicExtArgs && openExtMethod != nil {
                    StatementBinderHandleQueries
                        .GetHandleBackedExtensionParameterPointeeTypeSymbol(
                            openExtMethod.GetParameters()[0],
                            openExtMethod,
                            symbolicExtMethodTypeArgs
                        )
                        .StripToBareShape()
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameters[0]).StripToBareShape()
                }
                if isHandleBackedExtension &&
                    StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                        receiver.Type,
                        receiverTargetType,
                        out var needsBoxing
                    ) &&
                    !(needsBoxing && TypeSymbol.IsByRefLike(receiver.Type)) {
                    if needsBoxing {
                        arguments.Add(BoundConversionExpression(nil, receiverTargetType, receiver))
                    } else {
                        arguments.Add(receiver)
                    }
                } else {
                    arguments.Add(conversions.BindConversion(location, receiver, receiverTargetType))
                }
                refKinds.Add(RefKind.None)
            }
            let bareReceiverType = receiver.Type.StripToBareShape()
            let receiverScoped = if receiverOffset == 0 {
                HasFunctionLocalEscapeScope(receiver) ||
                    (
                        RefCapabilities.HasUnscopedRef(method) &&
                            HasLocalOrSpilledReceiverStorageScope(
                                receiver,
                                bareReceiverType,
                                RefCapabilities.IsReadOnlyMethod(method)
                            )
                    )
            } else {
                !RefCapabilities.IsScoped(parameters[0]) &&
                    (HasFunctionLocalEscapeScope(receiver) || HasFunctionLocalEscapeScope(arguments[0]))
            }
            for var i = 0; i < identifiers.Count; i++ {
                // Issue #3705 (family 2): the extension-`Deconstruct` arm used a
                // bare `FromClrType`, so a synthesised deconstruction local took
                // its type from an `out T` parameter with the declaration's
                // `[Nullable]` metadata dropped — while the instance arm reads it
                // through MemberLookup. `GetParameterTypeSymbol` peels `ByRef`
                // itself, so the element type falls out of both arms directly.
                let parameterType = if receiverOffset == 1 &&
                    openExtMethod != nil &&
                    !symbolicExtMethodTypeArgs.IsDefaultOrEmpty {
                    StatementBinderHandleQueries.GetHandleBackedExtensionParameterPointeeTypeSymbol(
                        openExtMethod.GetParameters()[i + 1],
                        openExtMethod,
                        symbolicExtMethodTypeArgs
                    )
                } else if StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                    receiver.Type,
                    method,
                    receiverOffset,
                    i,
                    identifiers.Count,
                    out var handleOutType
                ) {
                    handleOutType
                } else if receiverOffset == 0 {
                    MemberLookup.GetClrMethodParameterTypeSymbol(
                        Invariant.Required(
                            receiver.Type,
                            "a deconstruction receiver has a type",
                            expression: "receiver.Type"
                        ),
                        method,
                        i
                    )
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameters[i + receiverOffset])
                }
                let elementType = if parameterType is ByRefTypeSymbol byRef { byRef.PointeeType } else { parameterType }
                let outputScoped = TypeSymbol.IsByRefLike(elementType) &&
                    (receiverScoped || RefCapabilities.IsScoped(parameters[i + receiverOffset]))
                let temp = LocalVariableSymbol(
                    "<deconstruct${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                    isReadOnly: false,
                    elementType
                )
                temp.IsScoped = outputScoped
                $scope.TryDeclareVariable(temp)
                arguments.Add(BoundAddressOfExpression(nil, BoundVariableExpression(nil, temp)))
                refKinds.Add(RefKind.Out)
                let isDiscard = IsDiscard(identifiers[i])
                ReportByRefLikeDeconstructOutputEscapeIfNeeded(identifiers[i], elementType, isDiscard)
                if !isDiscard {
                    let variable = bindLocalVariable(identifiers[i], isReadOnly, elementType)
                    if outputScoped && variable is LocalVariableSymbol localVariable {
                        localVariable.IsScoped = true
                    }
                    declarations.Add(BoundVariableDeclaration(nil, variable, BoundVariableExpression(nil, temp)))
                }
            }
            let call BoundExpression = if receiverOffset == 1 {
                if !symbolicExtMethodTypeArgs.IsDefaultOrEmpty && method.DeclaringType is {} extDeclaringType {
                    let importedOwner = $scope.CreateImportedClassSymbol(extDeclaringType, declaration: nil)
                    let importedFn = ImportedFunctionSymbol(method.Name, importedOwner, method, declaration: nil)
                    cast[BoundExpression](
                        BoundImportedCallExpression(
                            nil,
                            importedFn,
                            arguments.MoveToImmutable(),
                            refKinds.MoveToImmutable(),
                            typeArgumentSymbols: symbolicExtMethodTypeArgs
                        )
                    )
                } else {
                    cast[BoundExpression](
                        BoundClrStaticCallExpression(
                            nil,
                            method,
                            TypeSymbol.Void,
                            arguments.MoveToImmutable(),
                            refKinds.MoveToImmutable()
                        )
                    )
                }
            } else {
                cast[BoundExpression](
                    BoundImportedInstanceCallExpression(
                        nil,
                        receiver,
                        MemberLookup.GetImportedMethodForEmission(method),
                        TypeSymbol.Void,
                        arguments.MoveToImmutable(),
                        refKinds.MoveToImmutable()
                    )
                )
            }
            let result = ImmutableArray.CreateBuilder[BoundStatement](identifiers.Count + 1)
            call.RecordSelectedUseSites(binderCtx.UseSiteSelections(location))
            result.Add(BoundExpressionStatement(nil, call))
            result.AddRange(declarations)
            statements = result.ToImmutable()
            return true
        }
        return false
    }

    /// Declares each identifier as an error-typed local so a deconstruction failure doesn't cascade
    /// "variable doesn't exist" diagnostics through the loop body.
    private func DeclareErrorTypedLocals(identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken]) {
        for var i = 0; i < identifiers.Count; i++ {
            if !IsDiscard(identifiers[i]) {
                bindLocalVariable(identifiers[i], true, TypeSymbol.Error)
            }
        }
    }

    private func BindNamedDeconstructionStatement(syntax NamedDeconstructionStatementSyntax) BoundStatement {
        var initializer = bindExpression(syntax.Initializer, false)
        if initializer.Type == TypeSymbol.Error {
            return BoundExpressionStatement(syntax, initializer)
        }
        if TypeSymbol.ContainsNeverType(TypeSymbol.MaterializeNeverFunctionReturns(initializer.Type)) {
            Diagnostics.ReportExpressionMustHaveValue(syntax.Initializer.Location)
            for fieldSyntax in syntax.Fields {
                if !IsDiscard(fieldSyntax.LocalIdentifier) {
                    bindLocalVariable(fieldSyntax.LocalIdentifier, true, TypeSymbol.Error)
                }
            }
            return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
        }
        // ADR-0186 §4/§5: named deconstruction reads each field off the
        // initializer, so a platform `DPt!` is used as non-null here, exactly
        // like the positional form's source (see the check in
        // BindTupleDeconstructionStatement). The same call unwraps the value, which
        // the symbol-kind test below needs: a platform wrapper is not a
        // StructSymbol, so `let { X = x } = obliviousCall()` reported GS0164
        // where `DPt` compiled.
        initializer = binderCtx.InsertPlatformCheck(initializer, syntax.Initializer.Location, "a deconstruction source")
        // #6179: a later `Deconstruct` member or receiver function can be better than the one that types the
        // targets.
        PrefixRetarget.NoteImplicitLookup(syntax.Initializer, initializer.Type, deconstruction: true)
        if !TryResolveDeconstructionAggregate(initializer.Type, out var structType) {
            // #6179: the source of the deconstruction can change type, although the report is on its pattern.
            let provisionalSource = Diagnostics.PushPremiseIf(
                PrefixBindingContext.ProvisionalPremise(syntax.Initializer.Location) != nil,
                PrefixPremise.LaterOverload
            )
            Diagnostics.ReportDeconstructionRequiresTupleOrDataStruct(syntax.OpenBraceToken.Location, initializer.Type)
            Diagnostics.PopPremiseIf(provisionalSource)
            return BoundExpressionStatement(syntax, BoundErrorExpression(nil))
        }
        let aggregate = structType!!
        let receiverType = initializer.Type
        let tempName = "<data${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        let tempVar = LocalVariableSymbol(tempName, isReadOnly: true, receiverType)
        $scope.TryDeclareVariable(tempVar)
        let seen = HashSet[string]()
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundVariableDeclaration(syntax, tempVar, initializer))
        for fieldSyntax in syntax.Fields {
            let fieldName = fieldSyntax.FieldIdentifier.ValueText
            if !seen.Add(fieldName) {
                Diagnostics.ReportSymbolAlreadyDeclared(fieldSyntax.FieldIdentifier.Location, fieldName)
                continue
            }
            if !TypeMemberModel.TryGetFieldIncludingInherited(
                aggregate,
                fieldName,
                MemberQuery.Instance(MemberKinds.Field),
                out var field,
                out var declaringType
            ) {
                Diagnostics.ReportUnableToFindMember(
                    fieldSyntax.FieldIdentifier.Location,
                    fieldName,
                    DiagnosticPayloads.ForMissingMember(fieldName, syntax.Initializer.Span, receiverType)
                )
                continue
            }
            if IsDiscard(fieldSyntax.LocalIdentifier) {
                continue
            }
            let fieldType = GetDeconstructionMemberType(receiverType, field, $scope)
            let variable = bindLocalVariable(fieldSyntax.LocalIdentifier, true, fieldType)
            let access = BindDeconstructionMemberAccess(
                BoundVariableExpression(nil, tempVar),
                declaringType,
                field,
                fieldType
            )
            statements.Add(BoundVariableDeclaration(syntax, variable, access))
        }
        return BoundBlockStatement(syntax, statements.ToImmutable())
    }

    private func TryResolveDeconstructionAggregate(type TypeSymbol, out structType StructSymbol?) bool {
        structType = nil
        if type.ReferenceNullability == ReferenceNullabilityKind.Nullable ||
            type.StripReferenceNullability(deep: false).IsValueTypeNullable {
            return false
        }
        structType = type.StripNullabilityAnnotation() as StructSymbol
        if structType == nil &&
            StatementBinderHandleQueries.TryGetSemanticAggregateReflectionType(
                type,
                binderCtx.References,
                out var clrType
            ) &&
            $scope.TryCreateSemanticAggregate(clrType, out var importedAggregate) {
            structType = importedAggregate
        }
        return structType != nil && (structType.IsData || structType.IsInline)
    }

    private func RequiresSynthesizedDeconstructCall(aggregate StructSymbol, members ImmutableArray[Symbol]) bool {
        if !aggregate.IsData {
            return false
        }
        for member in members {
            if member is PropertySymbol prop &&
                !aggregate.Properties.Contains(prop) &&
                prop.GetterAccessibility != Accessibility.Public {
                return true
            }
        }
        return false
    }

    private func BindDataDeconstructCallStatements(
        syntax SyntaxNode?,
        receiver BoundExpression,
        receiverType TypeSymbol,
        aggregate StructSymbol,
        members ImmutableArray[Symbol],
        identifiers GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[SyntaxToken],
        isReadOnly bool,
        prefixStatement BoundStatement? = nil
    ) ImmutableArray[BoundStatement] {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if prefixStatement != nil {
            statements.Add(prefixStatement)
        }
        if MetadataTypeSymbolQueries.IsImportedAggregate(aggregate) &&
            TryBindImportedDeconstruct(
                receiver,
                identifiers,
                syntax?.Location ?? default(TextLocation),
                isReadOnly,
                out var importedStatements
            ) {
            statements.AddRange(importedStatements)
            return statements.ToImmutable()
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](members.Length)
        let declarations = ImmutableArray.CreateBuilder[BoundStatement](members.Length)
        for var i = 0; i < identifiers.Count; i++ {
            let memberType = GetDeconstructionMemberType(receiverType, aggregate, i, members[i], $scope)
            let temp = LocalVariableSymbol(
                "<deconstruct${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                isReadOnly: false,
                memberType
            )
            $scope.TryDeclareVariable(temp)
            arguments.Add(BoundAddressOfExpression(nil, BoundVariableExpression(nil, temp)))
            if !IsDiscard(identifiers[i]) {
                let elemVar = bindLocalVariable(identifiers[i], isReadOnly, memberType)
                declarations.Add(
                    BoundVariableDeclaration(syntax ?? identifiers[i], elemVar, BoundVariableExpression(nil, temp))
                )
            }
        }
        let call = BoundUserInstanceCallExpression(
            nil,
            receiver,
            aggregate.DataDeconstruct,
            arguments.MoveToImmutable()
        )
        statements.Add(BoundExpressionStatement(nil, call))
        statements.AddRange(declarations)
        return statements.ToImmutable()
    }

    private class ReturnCallableParameterNameCollector : BoundTreeWalker {
        var Found bool
        var Conflict bool
        var Result CallableParameterNameNode?

        protected override func VisitReturnStatement(node BoundReturnStatement) {
            if Conflict {
                return
            }
            if node.Expression is {} returnExpression {
                if !IsVacuousCallableBranch(returnExpression) {
                    let tree = BuildCallableParameterNameTree(returnExpression)
                    if !Found {
                        Found = true
                        Result = tree
                        if Result == nil {
                            Conflict = true
                            return
                        }
                    } else {
                        Result = CallableParameterNameNode.Merge(Result, tree)
                        if Result == nil {
                            Conflict = true
                            return
                        }
                    }
                }
                VisitExpression(returnExpression)
            }
        }
    }

    shared {
        internal func IsScopeOwner(node SyntaxNode) bool -> node is FunctionLiteralExpressionSyntax or
            LambdaExpressionSyntax or
            AnonymousClassExpressionSyntax or
            FunctionDeclarationSyntax or
            ConstructorDeclarationSyntax or
            PropertyAccessorSyntax or
            EventAccessorSyntax or
            DeinitDeclarationSyntax

        private func JoinExternalCallableAliases(
            joined HashSet[VariableSymbol]?,
            next IReadOnlyCollection[VariableSymbol]
        ) HashSet[VariableSymbol] {
            if joined == nil {
                return HashSet[VariableSymbol](next)
            }
            joined.IntersectWith(next)
            return joined
        }

        /// ADR-0069 addendum / issue #1180 / issue #1639: combined single-pass walk
        /// that collects both facts previously gathered by two separate full
        /// subtree walks: (a) the set of plain-variable names reassigned anywhere
        /// in [`node`](paramref), added to [`assigned`](paramref), and
        /// (b) whether the subtree contains a construct that could change a value
        /// reached through a stable member path — a call (whose callee could
        /// mutate a field), or a member / index / indirect assignment — returned
        /// as the method result. Such statements conservatively invalidate all
        /// member-path smart casts.
        private func CollectAssignedNamesAndMemberMutation(node SyntaxNode, assigned HashSet[string]) bool {
            var mayMutateMemberPaths = false
            switch node {
                case CallExpressionSyntax,
                MemberIndexAssignmentExpressionSyntax,
                IndexAssignmentExpressionSyntax,
                CompoundIndexAssignmentExpressionSyntax,
                IndirectAssignmentExpressionSyntax,
                IndirectCompoundAssignmentExpressionSyntax {
                    mayMutateMemberPaths = true
                }
                case mfa is MemberFieldAssignmentExpressionSyntax {
                    mayMutateMemberPaths = true
                    assigned.Add(mfa.FieldIdentifier.ValueText)
                }
                case fa is FieldAssignmentExpressionSyntax {
                    mayMutateMemberPaths = true
                    assigned.Add(fa.FieldIdentifier.ValueText)
                }
                case a is AssignmentExpressionSyntax when !IsDiscard(a.IdentifierToken) {
                    assigned.Add(a.IdentifierToken.ValueText)
                }
                case coalescing is NullCoalescingAssignmentExpressionSyntax {
                    if coalescing.Target is NameExpressionSyntax target {
                        assigned.Add(target.IdentifierToken.ValueText)
                    } else if coalescing.Target is AccessorExpressionSyntax{RightPart: NameExpressionSyntax field} {
                        mayMutateMemberPaths = true
                        assigned.Add(field.IdentifierToken.ValueText)
                    } else {
                        mayMutateMemberPaths = true
                    }
                }
                case EventSubscriptionExpressionSyntax{IsIncrementDecrement: true} inc {
                    if inc.LeftHandSide is NameExpressionSyntax incName {
                        assigned.Add(incName.IdentifierToken.ValueText)
                    } else {
                        mayMutateMemberPaths = true
                    }
                }
                case m is MultiAssignmentStatementSyntax {
                    for t in m.Targets {
                        if t is NameExpressionSyntax ne && SyntaxFacts.BindingName(ne.IdentifierToken) is {} name {
                            assigned.Add(name)
                        } else if t is MultiAssignmentDeclarationExpressionSyntax {
                            // Fresh locals do not mutate pre-existing storage.
                        } else {
                            mayMutateMemberPaths = true
                        }
                    }
                }
            }
            for child in node.GetChildren() {
                mayMutateMemberPaths |= CollectAssignedNamesAndMemberMutation(child, assigned)
            }
            return mayMutateMemberPaths
        }

        // ADR-0208 section 6: the forward-`goto` join and the shadow join share
        // one rule, which lives on NarrowingState.
        private func FindCommonImplicitSupertype(path AccessPath, sourceTypes IReadOnlyList[TypeSymbol]) TypeSymbol? {
            return NarrowingState.JoinTypes(path, sourceTypes)
        }

        /// Whether a value of static type [`assignedType`](paramref) proves a
        /// target non-nil whose non-nullable type is [`narrowedType`](paramref):
        /// it is not nullable and converts implicitly. Shared by assignment
        /// narrowing (issue #1123) and the `??=` result type (issue #4967).
        /// @param assignedType The assigned value's pre-conversion type.
        /// @param narrowedType The target's underlying non-nullable type.
        /// @returns `true` when the value is statically non-nil.
        internal func AssignmentTypePreservesNarrowing(assignedType TypeSymbol?, narrowedType TypeSymbol) bool {
            if assignedType == nil ||
                assignedType == TypeSymbol.Error ||
                assignedType == TypeSymbol.Null ||
                assignedType.IsStatedNullable ||
                (assignedType is TypeParameterSymbol assignedTp && !Binder.SatisfiesNotNullConstraint(assignedTp)) {
                return false
            }
            let conversion = Conversion.Classify(assignedType, narrowedType)
            return conversion.Exists && conversion.IsImplicit
        }

        internal func NestedAssignmentPreservesNarrowing(value BoundExpression?, narrowedType TypeSymbol) bool {
            var value = value
            while value is BoundConversionExpression conversion {
                value = conversion.Expression
            }
            if value == nil {
                return false
            }
            if value.Syntax is NullCoalescingAssignmentExpressionSyntax &&
                value.Type.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                AssignmentTypePreservesNarrowing(value.Type, narrowedType) {
                return true
            }
            if TryExtractNullCoalescingAssignmentFromExpression(value, out var nestedNca) && nestedNca != nil {
                return (
                    nestedNca.AssignedValueType.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                        AssignmentTypePreservesNarrowing(nestedNca.AssignedValueType, narrowedType)
                ) ||
                    NestedAssignmentPreservesNarrowing(nestedNca.Expression, narrowedType)
            }
            let coalesce BoundBinaryExpression? = if value.Syntax is NullCoalescingAssignmentExpressionSyntax {
                switch value {
                    case bin is BoundBinaryExpression when bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce: bin
                    case block is BoundBlockExpression when block.Expression is BoundBinaryExpression bin &&
                        bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce: bin
                    default: default(BoundBinaryExpression?)
                }
            } else {
                default(BoundBinaryExpression?)
            }
            if coalesce != nil {
                var right = coalesce.Right
                while right is BoundConversionExpression conv {
                    right = conv.Expression
                }
                if right is BoundBlockExpression rightBlock {
                    for stmt in rightBlock.Statements {
                        if stmt is BoundVariableDeclaration{Initializer: {} initExpr} &&
                            NestedAssignmentPreservesNarrowing(initExpr, narrowedType) {
                            return true
                        }
                    }
                }
                return false
            }
            let inner BoundExpression? = switch value {
                case nestedLocal is BoundAssignmentExpression: if nestedLocal
                    .AssignedValueType
                    .ReferenceNullability != ReferenceNullabilityKind.Platform &&
                    AssignmentTypePreservesNarrowing(nestedLocal.AssignedValueType, narrowedType) {
                    return true
                } else {
                    nestedLocal.Expression
                }
                case nestedField is BoundFieldAssignmentExpression: nestedField.Value
                default: default(BoundExpression?)
            }
            if inner == nil {
                return false
            }
            if !inner.Type.IsStatedNullable &&
                inner.Type.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                (
                    AssignmentTypePreservesNarrowing(inner.Type, narrowedType) ||
                        (
                            narrowedType is TypeParameterSymbol &&
                                inner.Type == narrowedType &&
                                ExpressionBinder.IsProvenNonNullTypeParameterExpression(inner)
                        )
                ) {
                return true
            }
            var innerValue = inner
            while innerValue is BoundConversionExpression innerConversion {
                innerValue = innerConversion.Expression
            }
            return (
                innerValue.Type.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                    (
                        AssignmentTypePreservesNarrowing(innerValue.Type, narrowedType) ||
                            (
                                narrowedType is TypeParameterSymbol &&
                                    innerValue.Type == narrowedType &&
                                    ExpressionBinder.IsProvenNonNullTypeParameterExpression(innerValue)
                            )
                    )
            ) ||
                NestedAssignmentPreservesNarrowing(innerValue, narrowedType)
        }

        internal func TryExtractNullCoalescingAssignmentFromExpression(
            expression BoundExpression?,
            out assign BoundAssignmentExpression?
        ) bool {
            assign = nil
            var current = expression
            while current is BoundConversionExpression conv && conv.Syntax is not CallExpressionSyntax {
                current = conv.Expression
            }
            if current == nil || current.Syntax is not NullCoalescingAssignmentExpressionSyntax {
                return false
            }
            let coalesce BoundBinaryExpression? = switch current {
                case bin is BoundBinaryExpression when bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce: bin
                case block is BoundBlockExpression when block.Expression is BoundBinaryExpression bin &&
                    bin.Op.Kind == BoundBinaryOperatorKind.NullCoalesce: bin
                default: default(BoundBinaryExpression?)
            }
            if coalesce == nil {
                return false
            }
            var left = coalesce.Left
            while left is BoundConversionExpression conv {
                left = conv.Expression
            }
            if left is not BoundVariableExpression targetVar {
                return false
            }
            var right = coalesce.Right
            while right is BoundConversionExpression conv {
                right = conv.Expression
            }
            if right.Type == TypeSymbol.Never {
                assign = BoundAssignmentExpression(current.Syntax, targetVar.Variable, right, TypeSymbol.Never)
                return true
            }
            if right is BoundBlockExpression rightBlock {
                for stmt in rightBlock.Statements {
                    if stmt is BoundExpressionStatement{Expression: BoundAssignmentExpression writeAssign} &&
                        object.ReferenceEquals(writeAssign.Variable, targetVar.Variable) {
                        assign = writeAssign
                        return true
                    }
                }
            }
            return false
        }

        private func IsDefinitelyNonNullVariable(variable VariableSymbol) bool {
            if variable is ParameterSymbol {
                return false
            }
            if !SmartCastStability.IsAssignmentNarrowingRoot(variable) ||
                !variable.IsReadOnly ||
                variable.Type.IsStatedNullable {
                return false
            }
            return variable.HasDefinitelyNonNullValue
        }

        private func DescendantsAndSelf(node SyntaxNode) sequence[SyntaxNode] {
            yield node
            for child in node.GetChildren() {
                for descendant in DescendantsAndSelf(child) {
                    yield descendant
                }
            }
        }

        /// Issue #2159: returns a fresh dictionary combining [`baseState`](paramref)
        /// with the plain-variable entries of [`add`](paramref) (a
        /// condition-narrowing frame). Member paths and by-reference roots are
        /// outside the join pass's lift scope.
        private func MergeLocalNonNull(
            baseState Dictionary[AccessPath, TypeSymbol]?,
            add Dictionary[AccessPath, TypeSymbol]?
        ) Dictionary[AccessPath, TypeSymbol] {
            let result = if baseState == nil {
                Dictionary[AccessPath, TypeSymbol]()
            } else {
                Dictionary[AccessPath, TypeSymbol](baseState)
            }
            if add != nil {
                for kv in add {
                    if !kv.Key.HasMembers && SmartCastStability.IsAssignmentNarrowingRoot(kv.Key.Root) {
                        result[kv.Key] = kv.Value
                    }
                }
            }
            return result
        }

        /// Issue #2159: intersects two branch-exit non-null maps, keeping a local
        /// only when both branches prove it non-null with the same underlying type.
        private func IntersectNonNull(
            a Dictionary[AccessPath, TypeSymbol],
            b Dictionary[AccessPath, TypeSymbol]
        ) Dictionary[AccessPath, TypeSymbol] {
            let result = Dictionary[AccessPath, TypeSymbol]()
            for kv in a {
                if b.TryGetValue(kv.Key, out var other) && object.Equals(other, kv.Value) {
                    result[kv.Key] = kv.Value
                }
            }
            return result
        }

        /// Issue #2159: removes every narrowing whose access path is rooted at
        /// [`root`](paramref) from [`state`](paramref).
        private func RemoveByRoot(state Dictionary[AccessPath, TypeSymbol], root VariableSymbol) {
            var toRemove List[AccessPath]? = nil
            for key in state.Keys {
                if object.ReferenceEquals(key.Root, root) {
                    ((if toRemove == nil { (toRemove = List[AccessPath]()) } else { toRemove })!!).Add(key)
                }
            }
            if toRemove != nil {
                for key in toRemove {
                    state.Remove(key)
                }
            }
        }

        private func IsByReferenceRoot(root VariableSymbol) bool -> root is LocalVariableSymbol local &&
            (local.RefKind != RefKind.None || local.ManagedReferenceOrigin != nil)

        // Returns null (any name may be assigned) when the anchor is not inside a
        // function: a binder that spans several syntax trees (top-level code,
        // merged static initializers) cannot be scanned from one anchor.
        private func ComputeClosureAssignedNames(
            anchor SyntaxNode,
            compoundNames HashSet[string],
            binderCtx BinderContext? = nil
        ) HashSet[string]? {
            var root SyntaxNode? = binderCtx?.EnclosingMemberDeclaration
            if root == nil {
                for var current SyntaxNode? = cast[SyntaxNode?](anchor); current != nil; current = current!!.Parent {
                    if (
                        current is FunctionDeclarationSyntax or
                            ConstructorDeclarationSyntax or
                            PropertyAccessorSyntax or
                            EventAccessorSyntax or
                            DeinitDeclarationSyntax
                    ) {
                        root = current
                    }
                }
            }
            if root == nil {
                return nil
            }
            let names = HashSet[string]()
            let ancestors = List[SyntaxNode]()
            CollectClosureAssignedNames(root, root, names, compoundNames, ClosureScopeIndex(), ancestors)
            let knownUnsafe = binderCtx != nil && (binderCtx.InUnsafeContext || binderCtx.EnclosingMemberInUnsafeType)
            let unsafeKnownFromRoot = knownUnsafe || binderCtx?.EnclosingMemberDeclaration != nil
            CollectAddressTakenNames(
                root,
                names,
                binderCtx,
                parent: nil,
                grandParent: nil,
                inUnsafe: knownUnsafe,
                unsafeKnownFromRoot: unsafeKnownFromRoot
            )
            return names
        }

        private func CollectClosureAssignedNames(
            node SyntaxNode,
            root SyntaxNode,
            names HashSet[string],
            compoundNames HashSet[string],
            index ClosureScopeIndex,
            ancestors List[SyntaxNode]
        ) {
            if node is FunctionLiteralExpressionSyntax ||
                node is LambdaExpressionSyntax ||
                node is AnonymousClassExpressionSyntax ||
                (node is FunctionDeclarationSyntax && !object.ReferenceEquals(node, root)) {
                CollectEscapingAssignedNames(node, names, compoundNames, index, ancestors)
                CollectRefArgumentNames(node, names)
                CollectAddressOfNames(node, names)
                return
            }
            ancestors.Add(node)
            let count = node.ChildCount
            for var i = 0; i < count; i++ {
                let child = node.GetChild(i)
                if !(child is SyntaxToken) {
                    CollectClosureAssignedNames(child, root, names, compoundNames, index, ancestors)
                }
            }
            ancestors.RemoveAt(ancestors.Count - 1)
        }

        // #5456: the names that a closure assigns and that another closure or the enclosing function can see. A
        // name that resolves to a declaration inside the assigning closure is private to one run of that closure
        // (a nested closure is another closure), so no escaped closure can write it. A name without such a
        // declaration counts, as does every shape this walk does not model.
        private func CollectEscapingAssignedNames(
            node SyntaxNode,
            names HashSet[string],
            compoundNames HashSet[string],
            index ClosureScopeIndex,
            ancestors List[SyntaxNode]
        ) {
            switch node {
                case a is AssignmentExpressionSyntax when !IsDiscard(a.IdentifierToken) {
                    AddIfEscaping(a.IdentifierToken.ValueText, a, names, index, ancestors)
                }
                case EventSubscriptionExpressionSyntax{LeftHandSide: NameExpressionSyntax target} compound {
                    AddIfEscaping(
                        target.IdentifierToken.ValueText,
                        compound,
                        if compound.IsIncrementDecrement { names } else { compoundNames },
                        index,
                        ancestors
                    )
                }
                case m is MultiAssignmentStatementSyntax {
                    ancestors.Add(m)
                    for t in m.Targets {
                        if t is NameExpressionSyntax ne && SyntaxFacts.BindingName(ne.IdentifierToken) is {} name {
                            AddIfEscaping(name, ne, names, index, ancestors)
                        }
                    }
                    ancestors.RemoveAt(ancestors.Count - 1)
                }
                // `x ??= v` is a write the shared assigned-name walker does not model.
                case coalescing is NullCoalescingAssignmentExpressionSyntax {
                    if coalescing.Target is NameExpressionSyntax target {
                        AddIfEscaping(target.IdentifierToken.ValueText, coalescing, names, index, ancestors)
                    } else {
                        CollectAllNames(coalescing.Target, names)
                    }
                }
            }
            ancestors.Add(node)
            let count = node.ChildCount
            for var i = 0; i < count; i++ {
                let child = node.GetChild(i)
                if !(child is SyntaxToken) {
                    CollectEscapingAssignedNames(child, names, compoundNames, index, ancestors)
                }
            }
            ancestors.RemoveAt(ancestors.Count - 1)
        }

        private func AddIfEscaping(
            name string,
            site SyntaxNode,
            names HashSet[string],
            index ClosureScopeIndex,
            ancestors List[SyntaxNode]
        ) {
            if !IsDeclaredByAssigningClosure(name, site, index, ancestors) {
                names.Add(name)
            }
        }

        private func ScopeOwnerInAncestors(ancestors List[SyntaxNode], upToExclusive int32) SyntaxNode? {
            for var i = upToExclusive - 1; i >= 0; i-- {
                if IsScopeOwner(ancestors[i]) {
                    return ancestors[i]
                }
            }
            return nil
        }

        // Whether the nearest declaration of [`name`](paramref) that is in scope at [`site`](paramref) is a local or
        // a parameter of the closure that holds the site. A local is in scope after its initializer, so a write inside
        // the initializer names an enclosing variable. Only a variable declaration and a parameter count: an
        // unmodelled declaration (a pattern variable, a loop variable) gives false and keeps the name.
        private func IsDeclaredByAssigningClosure(
            name string,
            site SyntaxNode,
            index ClosureScopeIndex,
            ancestors List[SyntaxNode]
        ) bool {
            let assigning = ScopeOwnerInAncestors(ancestors, ancestors.Count)
            if assigning == nil {
                return false
            }
            let siteStart = site.Span.Start
            for var i = ancestors.Count - 1; i >= 0; i-- {
                let ancestor = ancestors[i]
                var declaration SyntaxNode? = nil
                // A declaration is in scope for the later children of a block or of a `for` clause only. A statement
                // that holds a declaration as its body (`do var x ... while (x = ...)`) does not scope it over its
                // condition.
                if ancestor is BlockStatementSyntax or
                    BlockExpressionSyntax or
                    ForClauseStatementSyntax &&
                    index.DeclarationsOf(ancestor).TryGetValue(name, out var declared) {
                    for candidate in declared {
                        if candidate.Span.End <= siteStart {
                            declaration = candidate
                        }
                    }
                }
                if declaration == nil && IsScopeOwner(ancestor) && index.ParametersOf(ancestor).Contains(name) {
                    return object.ReferenceEquals(ancestor, assigning)
                }
                if declaration != nil {
                    return object.ReferenceEquals(ScopeOwnerInAncestors(ancestors, i + 1), assigning)
                }
            }
            return false
        }

        // `out x` / `ref x` inside a closure lets the callee write the local.
        private func CollectRefArgumentNames(node SyntaxNode, names HashSet[string]) {
            if node is RefArgumentExpressionSyntax {
                CollectAllNames(node, names)
                return
            }
            for child in node.GetChildren() {
                CollectRefArgumentNames(child, names)
            }
        }

        // Inside a closure every `&x` (including a by-reference call argument) lets
        // the callee write the local while the closure runs.
        private func CollectAddressOfNames(node SyntaxNode, names HashSet[string]) {
            if node is UnaryExpressionSyntax{OperatorToken: {Kind: SyntaxKind.AmpersandToken}} addressOf {
                CollectAllNames(addressOf.Operand, names)
            }
            for child in node.GetChildren() {
                CollectAddressOfNames(child, names)
            }
        }

        // An address that is stored (`let p = &x`, `ref y = x`) outlives the
        // statement and lets an unknown callable write the local, wherever in the
        // function it appears. An `&x` passed directly as a call argument is a
        // by-reference argument that cannot outlive the call, so it is not
        // collected unless the call is a type conversion (`*void(&x)`,
        // `cast[*void](&x)`) or may pass a raw pointer (`*T`) in an unsafe context.
        private func CollectAddressTakenNames(
            node SyntaxNode,
            names HashSet[string],
            binderCtx BinderContext? = nil,
            parent SyntaxNode? = nil,
            grandParent SyntaxNode? = nil,
            inUnsafe bool = false,
            unsafeKnownFromRoot bool = false
        ) {
            let nodeInUnsafe = inUnsafe ||
                (node is BlockStatementSyntax block && block.IsUnsafe) ||
                (node is FunctionDeclarationSyntax fn && fn.IsUnsafe) ||
                (node is StructDeclarationSyntax structDecl && structDecl.IsUnsafe)
            switch node {
                case UnaryExpressionSyntax{
                    OperatorToken: {Kind: SyntaxKind.AmpersandToken}
                } addressOf when !IsTransientByRefCallArgument(
                    addressOf,
                    binderCtx,
                    parent,
                    grandParent,
                    nodeInUnsafe,
                    unsafeKnownFromRoot
                ) {
                    CollectAllNames(addressOf.Operand, names)
                }
                case VariableDeclarationSyntax{HasRefKindModifier: true, Initializer: {} initializer} {
                    CollectAllNames(initializer, names)
                }
                // `managed(x)` makes a persistent address of its operand.
                case persistent is CallExpressionSyntax when persistent.Identifier.Text == "managed" {
                    for argument in persistent.Arguments {
                        CollectAllNames(argument, names)
                    }
                }
            }
            let count = node.ChildCount
            for var i = 0; i < count; i++ {
                let child = node.GetChild(i)
                if !(child is SyntaxToken) {
                    CollectAddressTakenNames(child, names, binderCtx, node, parent, nodeInUnsafe, unsafeKnownFromRoot)
                }
            }
        }

        private func IsTransientByRefCallArgument(
            addressOf UnaryExpressionSyntax,
            binderCtx BinderContext?,
            parent SyntaxNode? = nil,
            grandParent SyntaxNode? = nil,
            inUnsafe bool = false,
            unsafeKnownFromRoot bool = false
        ) bool {
            var call CallExpressionSyntax? = nil
            var argName string? = nil
            let effectiveParent = parent ?? addressOf.Parent
            if effectiveParent is CallExpressionSyntax directCall {
                call = directCall
            } else if effectiveParent is NamedArgumentExpressionSyntax namedArg &&
                (grandParent ?? namedArg.Parent) is CallExpressionSyntax namedCall {
                call = namedCall
                argName = namedArg.NameToken.ValueText
            }
            if call == nil {
                return false
            }
            if call.ConversionTypeClause != nil {
                return false
            }
            if call.Identifier.Text == "cast" && call.TypeArgumentList != nil {
                return false
            }
            var argIndex = -1
            if argName == nil {
                for var i = 0; i < call.Arguments.Count; i++ {
                    if object.ReferenceEquals(call.Arguments[i], addressOf) {
                        argIndex = i
                        break
                    }
                }
                if argIndex < 0 {
                    return false
                }
            }
            let boundScope = binderCtx?.RootScope
            if call.Callee == nil &&
                binderCtx != nil &&
                boundScope != nil &&
                binderCtx.TryLookupSourceType(boundScope, call.Identifier.ValueText, -1, nil, out _, out _) {
                return false
            }
            let isUnsafe = if unsafeKnownFromRoot {
                inUnsafe
            } else {
                inUnsafe || IsInUnsafeSyntaxContext(addressOf, binderCtx)
            }
            if !isUnsafe {
                return true
            }
            if call.Callee == nil && boundScope != nil {
                let fnName = call.Identifier.ValueText
                if boundScope.TryLookupSymbol(fnName) is VariableSymbol {
                    return false
                }
                var foundByRefParam = false
                for candidate in boundScope.TryLookupFunctions(fnName) {
                    if CandidateParameterIsPointer(candidate, argIndex, argName, ref foundByRefParam) {
                        return false
                    }
                }
                if binderCtx?.CurrentContainingType is StructSymbol currentStruct {
                    for method in currentStruct.Methods {
                        if method.Name == fnName &&
                            CandidateParameterIsPointer(method, argIndex, argName, ref foundByRefParam) {
                            return false
                        }
                    }
                    for staticFn in currentStruct.StaticMethods {
                        if staticFn.Name == fnName &&
                            CandidateParameterIsPointer(staticFn, argIndex, argName, ref foundByRefParam) {
                            return false
                        }
                    }
                }
                return foundByRefParam
            }
            if call.Callee is AccessorExpressionSyntax accessor &&
                accessor.LeftPart is NameExpressionSyntax leftName &&
                binderCtx != nil &&
                boundScope != nil &&
                binderCtx.TryLookupSourceType(
                    boundScope,
                    leftName.IdentifierToken.ValueText,
                    -1,
                    nil,
                    out var ownerType,
                    out _
                ) &&
                ownerType != nil {
                if ownerType is StructSymbol ownerStruct {
                    let memberName = accessor.RightPart.GetFirstToken().ValueText
                    var foundByRefParam = false
                    for method in ownerStruct.Methods {
                        if method.Name == memberName &&
                            CandidateParameterIsPointer(method, argIndex, argName, ref foundByRefParam) {
                            return false
                        }
                    }
                    for staticFn in ownerStruct.StaticMethods {
                        if staticFn.Name == memberName &&
                            CandidateParameterIsPointer(staticFn, argIndex, argName, ref foundByRefParam) {
                            return false
                        }
                    }
                    return foundByRefParam
                }
            }
            return false
        }

        private func CandidateParameterIsPointer(
            fn FunctionSymbol,
            argIndex int32,
            argName string?,
            ref foundByRefParam bool
        ) bool {
            var param ParameterSymbol? = nil
            if argName != nil {
                for p in fn.Parameters {
                    if p.Name == argName {
                        param = p
                        break
                    }
                }
            } else if argIndex >= 0 && argIndex < fn.Parameters.Length {
                param = fn.Parameters[argIndex]
            }
            if param == nil {
                return false
            }
            if param.Type is PointerTypeSymbol {
                return true
            }
            if param.RefKind != RefKind.None {
                foundByRefParam = true
            }
            return false
        }

        private func IsInUnsafeSyntaxContext(node SyntaxNode, binderCtx BinderContext?) bool {
            if binderCtx != nil && binderCtx.InUnsafeContext {
                return true
            }
            for var current SyntaxNode? = node; current != nil; current = current!!.Parent {
                if (current is BlockStatementSyntax block && block.IsUnsafe) ||
                    (current is FunctionDeclarationSyntax fn && fn.IsUnsafe) ||
                    (current is StructDeclarationSyntax structDecl && structDecl.IsUnsafe) {
                    return true
                }
            }
            return false
        }

        private func CollectAllNames(node SyntaxNode, names HashSet[string]) {
            if node is NameExpressionSyntax name {
                names.Add(name.IdentifierToken.ValueText)
            }
            for child in node.GetChildren() {
                CollectAllNames(child, names)
            }
        }

        /// ADR-0208 R12 (#5171, #5858): the variable whose storage the `ref` local
        /// [`root`](paramref) names in its initializer, or `null` when
        /// [`root`](paramref) is not such a local.
        internal func TryGetAliasedRoot(root VariableSymbol) VariableSymbol? {
            if !(root is LocalVariableSymbol local) || local.RefKind == RefKind.None {
                return nil
            }
            var origin BoundExpression? = local.ManagedReferenceOrigin
            while true {
                if origin is BoundConversionExpression conversion {
                    origin = conversion.Expression
                } else if origin is BoundUnaryExpression unary &&
                    unary.Op.Kind == BoundUnaryOperatorKind.NullAssertion {
                    origin = unary.Operand
                } else if origin is BoundTupleElementAccessExpression tuple {
                    origin = tuple.Receiver
                } else if origin is BoundBlockExpression block {
                    origin = block.Expression
                } else {
                    break
                }
            }
            return (origin as BoundVariableExpression)?.Variable
        }

        // The receiver of a struct method is the caller's storage, although its RefKind is None.
        private func IsValueTypeReceiver(parameter ParameterSymbol) bool -> parameter.IsReceiverParameter &&
            parameter.Type is StructSymbol{IsClass: false}

        /// ADR-0208 R12 (#5171): [`root`](paramref) followed by the variables
        /// it aliases through variable and tuple-element `ref` local initializers.
        internal func AliasChain(root VariableSymbol) List[VariableSymbol] {
            let chain = List[VariableSymbol]()
            chain.Add(root)
            var current = TryGetAliasedRoot(root)
            while current != nil && !chain.Contains(current) {
                chain.Add(current)
                current = TryGetAliasedRoot(current)
            }
            return chain
        }

        /// ADR-0208 R12 (#5171): whether [`root`](paramref) may name storage
        /// that no other root names: a by-reference parameter, whose caller may
        /// pass an element or a member, or a `ref` local whose initializer is
        /// not rooted in variable or tuple-element storage. A member, index or indirect write and any call
        /// can change that storage.
        internal func IsExternalStorageAlias(root VariableSymbol) bool {
            if root is ParameterSymbol parameter {
                return parameter.RefKind != RefKind.None || IsValueTypeReceiver(parameter)
            }
            if !(root is LocalVariableSymbol local) || local.RefKind == RefKind.None {
                return false
            }
            let chain = AliasChain(root)
            let last = chain[chain.Count - 1]
            if last is ParameterSymbol lastParameter {
                return lastParameter.RefKind != RefKind.None || IsValueTypeReceiver(lastParameter)
            }
            if last is LocalVariableSymbol lastLocal {
                return lastLocal.RefKind != RefKind.None
            }
            // A mutable global or field can be written by any call.
            return !last.IsReadOnly
        }

        /// ADR-0208 R12 (#5171): whether [`first`](paramref) and [`second`](paramref) may name one
        /// storage: the same variable, an overlapping alias chain, or two external-storage aliases.
        internal func SharesStorage(first VariableSymbol, second VariableSymbol) bool {
            if IsExternalStorageAlias(first) &&
                IsExternalStorageAlias(second) &&
                ByReferenceTypesMayOverlap(first.Type, second.Type) {
                return true
            }
            return ChainsOverlap(first, second)
        }

        private func StripNullability(type TypeSymbol?) TypeSymbol? -> type?.UnwrapAnyNullability()

        /// ADR-0208 R12 (#5292, amendment A3): whether two by-reference storages of these types can be one
        /// storage. The answer is "no" only when the types are provably disjoint: both are plain named class
        /// types that are not generic and mention no type parameter (a source or imported class), or a
        /// primitive or a string, after the outer nullability is stripped, and they are different types.
        /// Everything else overlaps: the same type, any generic instantiation (annotations nested in a
        /// construction are not told apart), a tuple, a struct or other value aggregate, an array, an
        /// interface, `object`, a type parameter, and any type that cannot be classified.
        internal func ByReferenceTypesMayOverlap(first TypeSymbol?, second TypeSymbol?) bool {
            let left = StripNullability(first)
            let right = StripNullability(second)
            if left == nil || right == nil || object.Equals(left, right) {
                return true
            }
            return !(IsPlainClassOrScalar(left) && IsPlainClassOrScalar(right))
        }

        private func IsPlainClassOrScalar(type TypeSymbol) bool {
            if TypeSymbol.ContainsTypeParameter(type) {
                return false
            }
            if type is StructSymbol structure {
                return structure.IsClass &&
                    structure.TypeParameters.IsDefaultOrEmpty &&
                    structure.TypeArguments.IsDefaultOrEmpty &&
                    !structure.IsConstructedNestedType &&
                    !TypeSymbol.IsUnboundGenericDefinition(structure)
            }
            return StatementBinderHandleQueries.IsImportedPlainClassOrScalar(type)
        }

        // ADR-0208 R5 (#5843): whether every link of [`path`](paramref) is declared in a type whose layout is known
        // not to be explicit. In a type with explicit layout, a `let` field can share storage with a `var` field.
        internal func HasSeparateMemberPathLinks(path AccessPath) bool {
            if !path.HasMembers {
                return true
            }
            for member in path.Members {
                if !IsSeparateMemberPathLink(member) {
                    return false
                }
            }
            return true
        }

        private func IsSeparateMemberPathLink(member PathMember) bool -> switch member.SourceSymbol {
            case field is FieldSymbol: if field.ExplicitOffset != nil {
                false
            } else if field.ImportedMember is FieldInfo importedField {
                importedField.DeclaringType is Type declaringType && !declaringType.IsExplicitLayout
            } else {
                ((field.OriginalDefinition ?? field).ContainingType ?? field.ContainingType) is StructSymbol owner &&
                    (owner.IsAnonymousLiteral || IsSeparateStorageOwner(owner))
            }
            case property is PropertySymbol: if property.ImportedMember is PropertyInfo importedProperty {
                importedProperty.DeclaringType is Type declaringType && !declaringType.IsExplicitLayout
            } else {
                (
                    property.BackingFieldDeclaringType ??
                        ((property.OriginalDefinition ?? property).ContainingType ?? property.ContainingType) as
                    StructSymbol ?? property.GetterSymbol?.ReceiverType as StructSymbol
                ) is StructSymbol owner &&
                    (owner.IsAnonymousLiteral || IsSeparateStorageOwner(owner))
            }
            default: switch member.ClrMember {
                case clrMember is MemberInfo: clrMember.DeclaringType is Type declaringType &&
                    !declaringType.IsExplicitLayout
                default: false
            }
        }

        /// ADR-0208 R20 and R21 (#5796, #5786, #5832): whether the source field or property write
        /// [`write`](paramref) stores into storage that no other field overlaps, and the by-reference value root
        /// through which it stores, if any. This is an allow-list. The written member must be declared in a source type
        /// of this compilation whose layout is known not to be explicit (cref:IsSeparateStorageOwner); a field of a type
        /// with explicit layout can share bytes with another field. Its receiver must be an object, a value-type
        /// variable, or a value-type field of such a receiver in such a type. A by-reference value variable (a struct
        /// `this`, a `ref` parameter or a `ref` local) is returned as the root: the write stores a field of that root's
        /// own storage, but the root can name a field of a type with explicit layout that overlaps another root
        /// (`ByReferenceWritesReach`). An imported type (G# or CLR), an interface field and every other write are not
        /// separate.
        /// @param write The bound node of the write.
        /// @returns Whether the storage is separate, and the by-reference root of the receiver.
        internal func MemberWriteStorage(write BoundExpression)(Separate bool, ByReferenceRoot VariableSymbol?) ->
        switch write {
            case field is BoundFieldAssignmentExpression: if field.StructType is {} fieldOwner &&
                IsSeparateStorageOwner(fieldOwner) {
                if field.ReceiverExpression != nil {
                    ReceiverStorage(field.ReceiverExpression)
                } else if field.Receiver is {} receiverVariable {
                    VariableStorage(receiverVariable)
                } else {
                    (true, default(VariableSymbol?))
                }
            } else {
                (false, default(VariableSymbol?))
            }
            case property is BoundPropertyAssignmentExpression: if property.StructType is {} propertyOwner &&
                IsSeparateStorageOwner(propertyOwner) {
                ReceiverStorage(property.Receiver)
            } else {
                (false, default(VariableSymbol?))
            }
            default: (false, default(VariableSymbol?))
        }

        // A source type of this compilation whose layout is known not to be explicit. An imported type has no
        // declaration, and its layout metadata is not read.
        private func IsSeparateStorageOwner(type StructSymbol) bool {
            let definition = type.Definition ?? type
            return definition.Declaration != nil && !HasExplicitStructLayout(definition)
        }

        // Whether a source type definition has explicit layout, so that its fields can share storage. One without
        // layout metadata has no `StructLayout` annotation, or one with an error: the layout is resolved before
        // bodies are bound.
        private func HasExplicitStructLayout(definition StructSymbol) bool ->
        definition.LayoutMetadata?.Layout == System.Runtime.InteropServices.LayoutKind.Explicit

        private func VariableStorage(variable VariableSymbol)(Separate bool, ByReferenceRoot VariableSymbol?) {
            let variableType = StripNullability(variable.Type)
            if (variableType != nil && Binder.IsReferenceTypeForConstraint(variableType)) ||
                !IsExternalStorageAlias(variable) {
                return (true, nil)
            }
            return (true, variable)
        }

        private func ReceiverStorage(receiver BoundExpression?)(Separate bool, ByReferenceRoot VariableSymbol?) {
            if receiver == nil {
                return (true, nil)
            }
            let receiverType = StripNullability(receiver.Type)
            if receiverType != nil && Binder.IsReferenceTypeForConstraint(receiverType) {
                return (true, nil)
            }
            return switch receiver {
                case variable is BoundVariableExpression: VariableStorage(variable.Variable)
                case field is BoundFieldAccessExpression: if field.StructType is {} fieldOwner &&
                    IsSeparateStorageOwner(fieldOwner) {
                    ReceiverStorage(field.Receiver)
                } else {
                    (false, default(VariableSymbol?))
                }
                default: (false, default(VariableSymbol?))
            }
        }

        /// ADR-0208 R20 (#5827): whether the member, index or indirect write [`write`](paramref) can store into the
        /// storage of a by-reference root of type [`rootType`](paramref). A by-reference root (a struct `this`, a `ref`
        /// parameter or a `ref` local) can name a field, an array element or the backing field of an auto property.
        /// The written location holds that storage when it has the root's type, or when it is a value type that can
        /// contain the root's type in a field, a tuple element or a type argument. A scalar location (a primitive, an
        /// enum or a pointer) holds only its own value. A reference location holds one reference, so it holds the
        /// root's storage only when the root is a reference of an overlapping type
        /// (cref:ByReferenceTypesMayOverlap). Every other location is assumed to hold it.
        /// @param write A member storage write (cref:IsMemberStorageWriteExpression).
        /// @param rootType The type of the by-reference root.
        /// @returns `true` when the write can overwrite the storage of the root.
        internal func StorageWriteMayOverwriteRoot(write BoundExpression, rootType TypeSymbol?) bool -> switch write {
            case clrProperty is BoundClrPropertyAssignmentExpression: ClrLocationMayHoldRoot(
                switch clrProperty.Member {
                    case property is PropertyInfo: property.PropertyType
                    case field is FieldInfo: field.FieldType
                    default: default(Type?)
                },
                rootType
            )
            case clrIndex is BoundClrIndexAssignmentExpression: ClrLocationMayHoldRoot(
                clrIndex.Indexer.PropertyType,
                rootType
            )
            case _ is BoundFieldAssignmentExpression or
                BoundPropertyAssignmentExpression or
                BoundIndexAssignmentExpression or
                BoundIndirectAssignmentExpression: LocationMayHoldRoot(write.Type, rootType)
            default: true
        }

        private func LocationMayHoldRoot(locationType TypeSymbol?, rootType TypeSymbol?) bool {
            let location = StripNullability(locationType)
            let root = StripNullability(rootType)
            if location == nil || root == nil || location == TypeSymbol.Error || object.Equals(location, root) {
                return true
            }
            if location is EnumSymbol ||
                (
                    !TypeSymbol.ContainsTypeParameter(location) &&
                        StatementBinderHandleQueries.IsPrimitiveEnumOrPointer(location)
                ) {
                return false
            }
            if Binder.IsReferenceTypeForConstraint(location) {
                return Binder.IsReferenceTypeForConstraint(root) && ByReferenceTypesMayOverlap(location, root)
            }
            return true
        }

        private func ClrLocationMayHoldRoot(locationType Type?, rootType TypeSymbol?) bool {
            let root = StripNullability(rootType)
            if locationType == nil || root == nil || locationType.ContainsGenericParameters || locationType.IsByRef {
                return true
            }
            if StatementBinderHandleQueries.MatchesReflectionType(root, locationType) {
                return true
            }
            if locationType.IsPrimitive || locationType.IsEnum || locationType.IsPointer {
                return false
            }
            return locationType.IsValueType || Binder.IsReferenceTypeForConstraint(root)
        }

        /// ADR-0208 R12 (#5292): whether [`first`](paramref) and [`second`](paramref) are one variable or have
        /// overlapping `ref` alias chains. This is the sharing that a `ref`/`out` call argument can create.
        internal func ChainsOverlap(first VariableSymbol, second VariableSymbol) bool {
            if object.ReferenceEquals(first, second) {
                return true
            }
            let secondChain = AliasChain(second)
            for member in AliasChain(first) {
                if secondChain.Contains(member) {
                    return true
                }
            }
            return false
        }

        /// ADR-0208 R11 (#5504, #5520, #5832): whether the first access of a static field of the interface
        /// [`type`](paramref) can run user code. An interface has no `init` block, so its type initializer runs only
        /// its `shared` field initializers. The test is the one of a struct or class
        /// (cref:TypeInitializationRunsUserCode): a field initializer that is not a literal of its field type counts,
        /// and a `const` or a field with no initializer does not. The declaration pass sets the flag on the generic
        /// definition.
        internal func InterfaceInitializationRunsUserCode(type InterfaceSymbol) bool ->
        (type.Definition ?? type).DeclaresNonLiteralSharedFieldInitializer

        /// ADR-0208 R11 (#5170), R15 (#5237), #5483 and #5504: the one definition of whether initializing
        /// [`type`](paramref) runs user code. R11 (mutable globals) and R15 (closure-assigned locals) both read it,
        /// for the two events that can trigger the type initializer. The generic definition of a constructed type
        /// is checked.
        ///
        /// | type initializer                                                  | at construction (`newobj`) | at a static member access |
        /// | ----------------------------------------------------------------- | -------------------------- | ------------------------- |
        /// | `shared { init { ... } }` of a class (not `beforefieldinit`)       | yes                        | yes                       |
        /// | `shared { init { ... } }` of a value type (a literal is `initobj`) | no                         | yes                       |
        /// | `shared` field initializers only, one not a literal (`beforefieldinit`) | no                   | yes (#5520) |
        /// | `shared` field initializers only, all literals                      | no                         | no                        |
        ///
        /// The test reads the declaration (`DeclaresStaticInitializerBlock`), not the bound statements, which exist
        /// only after the body of the type is bound.
        internal func TypeInitializationRunsUserCode(type StructSymbol, atStaticMemberAccess bool) bool {
            let definition = type.Definition ?? type
            if definition.DeclaresStaticInitializerBlock && (atStaticMemberAccess || definition.IsClass) {
                return true
            }
            return atStaticMemberAccess && definition.DeclaresNonLiteralSharedFieldInitializer
        }

        // Native map hashing and equality run after the key and stored value.
        // Indexed maps can carry CLR custom comparers, even with primitive keys.
        private func NativeMapAccessRunsUserCode(node BoundExpression) bool -> switch node {
            case literal is BoundMapLiteralExpression: !literal.Entries.IsDefaultOrEmpty &&
                literal.MapType.KeyType != TypeSymbol.String &&
                !TypeSymbol.IsLegalPointeeType(literal.MapType.KeyType)
            case read is BoundIndexExpression: StripNullability(read.Target.Type) is MapTypeSymbol
            case write is BoundIndexAssignmentExpression: StripNullability(
                write.TargetExpression?.Type ?? write.Target?.Type
            ) is MapTypeSymbol
            default: false
        }

        /// ADR-0208 R14 (#5215, #5599): the one predicate for a source property accessor. It is true when
        /// [`node`](paramref) reads or writes a source property (cref:SourcePropertyRunsUserCode) whose accessor can
        /// run user code. The collector reads this, and so do the loop and `finally` summaries.
        internal func SourcePropertyAccessRunsUserCode(node BoundExpression) bool -> switch node {
            case read is BoundPropertyAccessExpression: SourcePropertyRunsUserCode(
                read.Property,
                read.Receiver?.Type,
                read.InterfaceType != nil
            )
            case write is BoundPropertyAssignmentExpression: SourcePropertyRunsUserCode(
                write.Property,
                write.Receiver?.Type,
                write.InterfaceType != nil,
                isWrite: true
            )
            default: false
        }

        /// ADR-0208 R14 (#5215, #5599): whether an accessor of the source [`property`](paramref) can run user code
        /// when it is called on a receiver of static type [`receiverType`](paramref) (`null` for a static property
        /// or for the initializer of a construction, whose type is exact). A computed accessor runs user code. An
        /// auto accessor runs none unless the call can dispatch to an override: the property is `open` or an
        /// `override` (a property override is itself overridable, #3223), or it is reached through an interface, and
        /// the receiver type can have a subclass. A value type, and a class that is neither `open` nor `sealed`
        /// (`TypeAttributes.Sealed` in `TypeDefEmitter`), cannot. A `base.` access is a call node of its own. A
        /// write ([`isWrite`](paramref)) of an auto property without a setter, which only a constructor can make,
        /// stores the backing field and calls no accessor.
        internal func SourcePropertyRunsUserCode(
            property PropertySymbol,
            receiverType TypeSymbol?,
            throughInterface bool = false,
            isWrite bool = false
        ) bool {
            if !property.IsAutoProperty || throughInterface {
                return true
            }
            if (isWrite && !property.HasSetter) ||
                property.IsStatic ||
                receiverType == nil ||
                !(property.IsVirtual || property.IsOverride) {
                return false
            }
            let type = receiverType.UnwrapAnyNullability()
            return !(
                type is StructSymbol structType &&
                    (!structType.IsClass || (!structType.IsOpen && !structType.IsSealedHierarchy))
            )
        }

        /// ADR-0208 R16 and R17 (#5231, #5532): the one predicate that every imported accessor goes through. It is
        /// true when [`node`](paramref) reads or writes an imported property or indexer whose accessor can run user
        /// code and is not on the stable list (cref:IsStableClrAccessor): a property read, a property write, an
        /// indexer read or an indexer write. The collector reads this, and so do the loop and `finally` summaries.
        internal func ClrAccessRunsUserCode(node BoundExpression) bool -> (
            node is BoundClrPropertyAccessExpression{Member: var member} && ClrMemberReadRunsUserCode(member)
        ) ||
            (
                node is BoundClrPropertyAssignmentExpression{Member: PropertyInfo setter} &&
                    !IsStableClrAccessor(setter, isSetter: true)
            ) ||
            (
                node is BoundClrIndexExpression{Indexer: var getter} indexRead &&
                    (!IsStableClrAccessor(getter, isSetter: false) || ClrIndexReadIsErasedInterfaceCall(indexRead))
            ) ||
            (
                node is BoundClrIndexAssignmentExpression{Indexer: var indexer} &&
                    !IsStableClrAccessor(indexer, isSetter: true)
            )

        /// ADR-0208 R17 (#5532): an index read on a receiver of an erased generic type (`List[T]` over a type
        /// parameter) is emitted as a call through the non-generic `IList` or `IDictionary` interface, which a
        /// subclass can reimplement. The listed accessor is then not the one that runs. This mirrors the test of
        /// `EmitClrIndex`: only a read, only a type that satisfies `IList` (with an `int32` index) or `IDictionary`
        /// (so not a `Span<T>`), and only one index argument. A write is always emitted on the concrete setter.
        private func ClrIndexReadIsErasedInterfaceCall(node BoundClrIndexExpression) bool {
            if node.Target.Type is not ImportedTypeSymbol{HasTypeParameterArgument: true} erased ||
                !MetadataTypeSymbolQueries.TryGetLegacyClrType(erased, out var clrType) ||
                node.Arguments.Length != 1 {
                return false
            }
            return (ClrLoadContext.Satisfies(clrType, typeof(IList)) && node.Arguments[0].Type == TypeSymbol.Int32) ||
                ClrLoadContext.Satisfies(clrType, typeof(IDictionary))
        }

        /// ADR-0208 R16 (#5231): the same decision for a member that is read without an access node, such as the
        /// member of an imported property pattern (`lazy is { Value: 1 }`).
        internal func ClrMemberReadRunsUserCode(member MemberInfo?) bool -> member is PropertyInfo property &&
            !IsStableClrGetter(property)

        internal func IsStableClrGetter(property PropertyInfo) bool -> IsStableClrAccessor(property, isSetter: false)

        /// ADR-0208 R19 (#5593): a list pattern over an indexable input (not an array) calls its `Length`/`Count`
        /// getter, and its `this[int]` getter for each element that reads the value. A slice is a discard there, and
        /// a discard element (`_`) reads nothing. Both getters follow the one accessor rule of R16 and R17.
        internal func ListPatternRunsUserCode(node BoundListPattern) bool -> ClrMemberReadRunsUserCode(
            node.LengthProperty
        ) ||
            (
                node.IndexerProperty is {} indexer &&
                    !IsStableClrAccessor(indexer, isSetter: false) &&
                    node.Elements.Any(
                        (element BoundPattern) -> element is not BoundSlicePattern && PatternReadsInput(element)
                    )
            )

        /// ADR-0208 R19 (#5593): whether the emitted test of [`pattern`](paramref) loads its input value, as
        /// `EmitPattern` decides it. A discard without a variable loads nothing. Nor does `{}` on a value type that
        /// is not nullable, which `EmitPropertyPattern` emits as nothing (no input local, no null test, no member).
        /// `and`, `or` and `not` load it only through an operand that does. Every other pattern loads it.
        private func PatternReadsInput(pattern BoundPattern) bool -> switch pattern {
            case BoundDiscardPattern{Variable: nil}: false
            case property is BoundPropertyPattern: property.InputVariable != nil ||
                property.Fields.Length > 0 ||
                property.Type.IsStatedNullable ||
                !GSharp.Core.CodeAnalysis.Emit.ReflectionMetadataEmitter.IsValueTypeSymbol(property.Type)
            case binary is BoundBinaryPattern: PatternReadsInput(binary.Left) || PatternReadsInput(binary.Right)
            case negation is BoundNotPattern: PatternReadsInput(negation.Pattern)
            default: true
        }

        internal func IsNullOperand(operand BoundExpression) bool {
            var value = operand
            while value is BoundConversionExpression conversion {
                if conversion.Type.StripToBareShape() is PointerTypeSymbol or FunctionPointerTypeSymbol {
                    break
                }
                if !Conversion.PreservesNull(conversion.Expression.Type, conversion.Type) {
                    return false
                }
                value = conversion.Expression
            }
            return value.Type == TypeSymbol.Null ||
                value is BoundLiteralExpression{Value: nil} ||
                (
                    value is BoundFieldAccessExpression field &&
                        ConstantExpressionEvaluator.IsNullConstantSymbol(field.Field)
                ) ||
                (
                    value is BoundVariableExpression variable &&
                        ConstantExpressionEvaluator.IsNullConstantSymbol(variable.Variable)
                ) ||
                (value is BoundDefaultExpression && Conversion.IsNullDefault(value.Type))
        }

        /// ADR-0208 R19 (#5710): whether a binary `==` or `!=` emits `object.Equals(object, object)` on an operand
        /// whose `Equals` can be user code (structural equality on a data or inline type, or a type parameter). A null
        /// operand never reaches `Equals`.
        internal func BinaryEqualityRunsUserCode(node BoundBinaryExpression) bool {
            if node.Op.Kind is not(BoundBinaryOperatorKind.Equals or BoundBinaryOperatorKind.NotEquals) ||
                IsNullOperand(node.Left) ||
                IsNullOperand(node.Right) {
                return false
            }
            if node.Left.Type is TypeParameterSymbol && node.Right.Type is TypeParameterSymbol {
                return true
            }
            if node.Op.IsReferenceEquality {
                return false
            }
            let leftType = if node.Left.Type.TryGetStatedNullableUnderlying(out var leftNullable) {
                leftNullable
            } else {
                node.Left.Type
            }
            let rightType = if node.Right.Type.TryGetStatedNullableUnderlying(out var rightNullable) {
                rightNullable
            } else {
                node.Right.Type
            }
            return leftType is StructSymbol structural &&
                structural == rightType &&
                (structural.IsData || structural.IsInline)
        }

        /// ADR-0208 R19 (#5593): whether the test of a constant pattern can run user code. Only an `ObjectEquals`
        /// test (cref:BoundConstantPattern.ClassifyTest) can: `object.Equals(object, object)` calls the virtual
        /// `Equals` of the input when both values are not null. An `object` input can hold any type, so its `Equals`
        /// can be a user override, even for a literal pattern value. A null value (the `nil` literal, or the default
        /// of a reference or nullable type) never reaches it. A nullable value input holds its underlying type,
        /// whose `Equals` runs no user code only for a primitive, an enum or `decimal`.
        internal func ConstantPatternRunsUserCode(node BoundConstantPattern) bool {
            return ConstantPatternTestRunsUserCode(
                BoundConstantPattern.ClassifyTest(node.Type, node.Value),
                node.Type,
                IsNullOperand(node.Value)
            )
        }

        /// The one R19 decision for a constant pattern's test of an input of type [`inputType`](paramref), which the
        /// bound pattern and the loop walker (ADR-0213) both use. `valueIsNull` is whether the pattern value is null
        /// for every instantiation.
        internal func ConstantPatternTestRunsUserCode(
            test ConstantPatternTestKind,
            inputType TypeSymbol,
            valueIsNull bool
        ) bool {
            if test != ConstantPatternTestKind.ObjectEquals || valueIsNull {
                return false
            }
            if !inputType.TryGetStatedNullableUnderlying(out var underlying) {
                return true
            }
            if underlying is EnumSymbol {
                return false
            }
            return !StatementBinderHandleQueries.IsPrimitiveEnumOrDecimal(underlying)
        }

        /// ADR-0208 R16 and R17 (#5231, #5532): the explicit list of imported accessors that run no user code. An
        /// accessor is stable when the declaring type is in a core library assembly, the accessor cannot be
        /// overridden (the type is sealed or the accessor is not overridable: not virtual, or `final` as an
        /// interface implementation is, so a call through an interface or an overridable member never qualifies),
        /// and the property is in this list. The list is small on purpose: add a property only when its accessor
        /// reads or writes a field and calls nothing, and name the corpus row that needs it. `Dictionary<K,V>`
        /// indexers are not on it: they call `GetHashCode` and `Equals` of the key.
        internal func IsStableClrAccessor(property PropertyInfo, isSetter bool) bool {
            // The name test comes first: it costs one string compare, and almost every imported property is not on the
            // list. The reflection reads below run only for a name that is.
            let name = property.Name
            if name != "Length" &&
                name != "IsEmpty" &&
                name != "Count" &&
                name != "Key" &&
                name != "Value" &&
                name != "HasValue" &&
                name != "Item" &&
                name != "Chars" &&
                name != "Capacity" {
                return false
            }
            let declaring = property.DeclaringType
            if declaring == nil {
                return false
            }
            let typeName = if declaring.IsGenericType {
                declaring.GetGenericTypeDefinition().FullName
            } else {
                declaring.FullName
            }
            var listed = false
            if name == "Length" {
                listed = if isSetter {
                    typeName == "System.Text.StringBuilder"
                } else {
                    typeName is "System.String" or
                        "System.Text.StringBuilder" or
                        "System.Array" or
                        "System.Span`1" or
                        "System.ReadOnlySpan`1"
                }
            } else if name == "IsEmpty" {
                listed = !isSetter && typeName is "System.Span`1" or "System.ReadOnlySpan`1"
            } else if name == "Count" {
                listed = !isSetter &&
                    typeName is "System.Collections.Generic.List`1" or
                    "System.Collections.Generic.Dictionary`2" or
                    "System.Collections.Generic.HashSet`1"
            } else if name == "Key" || name == "Value" {
                listed = !isSetter && typeName == "System.Collections.Generic.KeyValuePair`2"
            } else if name == "HasValue" {
                listed = !isSetter && typeName == "System.Nullable`1"
            } else if name == "Item" {
                listed = typeName == "System.Collections.Generic.List`1" ||
                    typeName == "System.Span`1" ||
                    (!isSetter && typeName == "System.ReadOnlySpan`1")
            } else if name == "Chars" {
                listed = typeName == "System.Text.StringBuilder" || (!isSetter && typeName == "System.String")
            } else {
                listed = isSetter && typeName == "System.Collections.Generic.List`1"
            }
            if !listed {
                return false
            }
            // A `Span<T>` indexer has no setter: a write goes through the ref-returning getter, so the accessor
            // that runs is the getter.
            let accessor = if isSetter && property.SetMethod != nil { property.SetMethod } else { property.GetMethod }
            if accessor == nil || (accessor.IsVirtual && !accessor.IsFinal && !declaring.IsSealed) {
                return false
            }
            let assemblyName = declaring.Assembly.GetName().Name
            return assemblyName == "System.Private.CoreLib" ||
                assemblyName == "System.Runtime" ||
                assemblyName == "System.Collections" ||
                assemblyName == "netstandard" ||
                assemblyName == "mscorlib"
        }

        /// ADR-0208 R11 and R15 (#5504): whether [`node`](paramref) reads, writes or subscribes a static member
        /// whose declaring type runs user code in its initializer (see (cref:TypeInitializationRunsUserCode)). The
        /// `StructType` of these nodes is the type that declares the member, so an inherited member triggers the
        /// base type and a derived type that hides it triggers the hiding type (corpus rows s08, s09, s22, s23,
        /// s25, s26). A constant has no access node: it is a literal.
        internal func StaticMemberAccessRunsUserCode(node BoundExpression) bool {
            var owner StructSymbol? = nil
            switch node.Kind {
                case BoundNodeKind.FieldAccessExpression:
                if node is BoundFieldAccessExpression{
                    Field: {IsStatic: true, IsConst: false},
                    StructType: {} fieldOwner
                } {
                    owner = fieldOwner
                } else if node is BoundFieldAccessExpression{
                    Field: {IsStatic: true, IsConst: false},
                    InterfaceType: {} interfaceOwner
                } {
                    return InterfaceInitializationRunsUserCode(interfaceOwner)
                }
                case BoundNodeKind.FieldAssignmentExpression:
                if node is BoundFieldAssignmentExpression{
                    Field: {IsStatic: true, IsConst: false},
                    StructType: {} fieldOwner
                } {
                    owner = fieldOwner
                } else if node is BoundFieldAssignmentExpression{
                    Field: {IsStatic: true, IsConst: false},
                    InterfaceType: {} interfaceOwner
                } {
                    return InterfaceInitializationRunsUserCode(interfaceOwner)
                }
                case BoundNodeKind.PropertyAccessExpression:
                if node is BoundPropertyAccessExpression{Property: {IsStatic: true}, StructType: {} propertyOwner} {
                    owner = propertyOwner
                }
                case BoundNodeKind.PropertyAssignmentExpression:
                if node is BoundPropertyAssignmentExpression{Property: {IsStatic: true}, StructType: {} propertyOwner} {
                    owner = propertyOwner
                }
                case BoundNodeKind.EventSubscriptionExpression:
                if node is BoundEventSubscriptionExpression{
                    Event: {IsStatic: true},
                    StructType: StructSymbol eventOwner
                } {
                    owner = eventOwner
                }
            }
            return owner != nil && TypeInitializationRunsUserCode(owner, atStaticMemberAccess: true)
        }

        /// ADR-0208 R11 (#5170), R15 (#5237), #5483 and #5562: the one definition of whether constructing
        /// [`type`](paramref) can run user code. The type, the generic definition of a constructed type, and
        /// every base class are checked for
        ///
        /// | member                                              | runs at construction |
        /// | --------------------------------------------------- | -------------------- |
        /// | instance field initializer                          | yes                  |
        /// | primary constructor                                 | yes                  |
        /// | explicit constructor                                | yes                  |
        /// | imported base class                                 | yes                  |
        /// | the type initializer (see (cref:TypeInitializationRunsUserCode)) | per that table |
        /// | none of the above                                   | no                   |
        internal func ConstructionRunsUserCode(type StructSymbol) bool {
            var current StructSymbol? = type
            for var depth = 0; current != nil && depth < 64; depth++ {
                let definition = current.Definition ?? current
                if definition.DeclaresInstanceFieldInitializer ||
                    !definition.InstanceFieldInitializers.IsEmpty ||
                    definition.HasPrimaryConstructor ||
                    !definition.EffectiveExplicitConstructors.IsDefaultOrEmpty ||
                    definition.ImportedBaseType != nil ||
                    TypeInitializationRunsUserCode(definition, atStaticMemberAccess: false) {
                    return true
                }
                current = definition.BaseClass
            }
            return current != nil
        }

        /// ADR-0208 R12 (#5171, #5292, amendment A3): whether the effects of a node invalidate the narrowing of
        /// [`path`](paramref). A member-bearing path drops when the node may run user code or write a member
        /// (`mayMutateMemberPaths`). A root that may name storage no other root names drops, with every path on it,
        /// when the node writes through a member, index or indirect target that can hold that storage
        /// (`mayMutateReferenceStorage`; a collector answers it for one path with `MayWriteStorageOf`, R20), and a `ref` local
        /// that does not alias a by-reference parameter also drops on any call (see
        /// (cref:CallsMayWriteAliasedStorage)). A plain call does not drop the narrowing of a by-reference
        /// parameter, as in 0.5.212 and in C#.
        internal func IsImplicitMemberRoot(root VariableSymbol) bool -> root is ImplicitFieldVariableSymbol or
            ImplicitPropertyVariableSymbol or
            ImplicitStaticFieldVariableSymbol or
            ImplicitStaticPropertyVariableSymbol

        internal func IsTupleElementAlias(root VariableSymbol) bool {
            var current VariableSymbol? = root
            let visited = List[VariableSymbol]()
            while current is LocalVariableSymbol local && local.RefKind != RefKind.None && !visited.Contains(current) {
                visited.Add(current)
                var origin BoundExpression? = local.ManagedReferenceOrigin
                while true {
                    if origin is BoundConversionExpression conversion {
                        origin = conversion.Expression
                    } else if origin is BoundUnaryExpression unary &&
                        unary.Op.Kind == BoundUnaryOperatorKind.NullAssertion {
                        origin = unary.Operand
                    } else if origin is BoundTupleElementAccessExpression {
                        return true
                    } else if origin is BoundBlockExpression block {
                        origin = block.Expression
                    } else {
                        break
                    }
                }
                current = (origin as BoundVariableExpression)?.Variable
            }
            return false
        }

        internal func DropsOnMemberMutation(
            path AccessPath,
            mayMutateMemberPaths bool,
            mayMutateReferenceStorage bool
        ) bool -> (HasMemberLinks(path) && mayMutateMemberPaths) ||
            (
                EffectiveMemberRoot(path) is {} root &&
                    (
                        (IsTupleElementAlias(root) && mayMutateReferenceStorage) ||
                            (
                                IsExternalStorageAlias(root) &&
                                    (
                                        mayMutateReferenceStorage ||
                                            (mayMutateMemberPaths && CallsMayWriteAliasedStorage(root))
                                    )
                            )
                    )
            )

        /// ADR-0208 R21 (#5786, #5830): a fact on a bare member name (an implicit member symbol) is a fact on the
        /// member of `this`, so it has member links like a member path.
        internal func HasMemberLinks(path AccessPath) bool -> path.HasMembers || IsImplicitMemberRoot(path.Root)

        /// ADR-0208 R21 (#5786, #5830): the variable whose storage holds the first link of [`path`](paramref): the
        /// receiver of an implicit instance member, the root of any other path, and `nil` for an implicit static
        /// member.
        internal func EffectiveMemberRoot(path AccessPath) VariableSymbol? -> switch path.Root {
            case field is ImplicitFieldVariableSymbol: field.Receiver
            case property is ImplicitPropertyVariableSymbol: property.Receiver
            case _ is ImplicitStaticFieldVariableSymbol or
                ImplicitStaticPropertyVariableSymbol: default(VariableSymbol?)
            default: path.Root
        }

        internal func DropsOnMemberMutation(
            path AccessPath,
            mutations AssignedRootsCollector
        ) bool -> DropsOnMemberMutation(
            path,
            mutations.MayMutateMemberPaths || mutations.ByReferenceWritesReach(path),
            mutations.MayWriteStorageOf(path)
        )

        /// ADR-0208 R12 (#5292): whether a call can write the storage that the external-storage alias
        /// [`root`](paramref) names. A by-reference parameter (or a `ref` local that aliases one) names
        /// storage that the caller owns and the callee cannot name; any other alias (a `ref` local of an
        /// element or member, or of a mutable global) can be reached through the shared heap or global.
        internal func CallsMayWriteAliasedStorage(root VariableSymbol) bool {
            let chain = AliasChain(root)
            return !(chain[chain.Count - 1] is ParameterSymbol)
        }

        internal func IsConversionOperator(function FunctionSymbol) bool -> function.IsSpecialName &&
            (function.Name == "op_Implicit" || function.Name == "op_Explicit")

        internal func IsStableSystemIndexOperation(node BoundExpression) bool -> switch node {
            case ctor is BoundClrConstructorCallExpression: StatementBinderHandleQueries.IsCoreIndexOrRangeType(
                ctor.Type
            )
            case call is BoundImportedInstanceCallExpression: call.Method.Name == "GetOffset" &&
                call.Method.DeclaringType is {} declaring &&
                ClrTypeInspector.IsSameAs(declaring, typeof(Index))
            default: false
        }

        internal func HasShallowExpressionEffects(node BoundExpression) bool {
            if node is BoundCallOperationExpression{IsElidedConditionalCall: true} {
                return false
            }
            if IsStableSystemIndexOperation(node) {
                return false
            }
            if HasDirectCalleeEffects(node) ||
                node is BoundAssignmentExpression or
                BoundCallOperationExpression or
                BoundEventSubscriptionExpression or
                BoundClrEventSubscriptionExpression or
                BoundStructLiteralExpression or
                BoundInterpolatedStringExpression or
                BoundIsExpression or
                BoundNullConditionalAccessExpression {
                return true
            }

            if node is BoundAddressOfExpression{IsReadOnly: false} {
                return true
            }
            if node is BoundBinaryExpression bin {
                return BinaryEqualityRunsUserCode(bin)
            }
            return IsPotentiallyMutatingMemberPathExpression(node.Kind) ||
                IsMemberStorageWriteExpression(node.Kind) ||
                SourcePropertyAccessRunsUserCode(node) ||
                ClrAccessRunsUserCode(node) ||
                StaticMemberAccessRunsUserCode(node)
        }

        /// Identifies expressions whose own operation executes a callee, separately from their operands.
        internal func HasDirectCalleeEffects(node BoundExpression) bool {
            if IsStableSystemIndexOperation(node) {
                return false
            }
            return switch node {
                case _ is BoundCallOperationExpression{IsElidedConditionalCall: true}: false
                case _ is BoundCallOperationExpression or
                    BoundClrConstructorCallExpression or
                    BoundConstructorChainingExpression or
                    BoundClrConversionCallExpression or
                    BoundClrBinaryOperatorExpression or
                    BoundClrUnaryOperatorExpression or
                    BoundFunctionPointerInvocationExpression or
                    BoundTypeParameterConstructionExpression or
                    BoundClrEventSubscriptionExpression: true
                case subscription is BoundEventSubscriptionExpression: !subscription.Event.IsFieldLike
                case construction is BoundConstructorCallExpression: construction.SelectedConstructor != nil ||
                    ConstructionRunsUserCode(construction.StructType)
                case literal is BoundStructLiteralExpression: ConstructionRunsUserCode(literal.StructType) ||
                    literal.Initializers.Any(
                        (initializer BoundFieldInitializer) -> initializer.Property is {} property &&
                            SourcePropertyRunsUserCode(property, receiverType: nil, isWrite: true)
                    )
                case call is BoundBaseClassCallExpression: call.IsSetterAccessor ||
                    (!call.IsPropertyAccessor && call.Method != nil)
                default: false
            }
        }

        /// Returns whether an expression kind can invoke user code or assign
        /// through a member-bearing path.
        /// @param kind Bound expression kind.
        /// @returns `true` when member-path narrowings must be invalidated.
        internal func IsPotentiallyMutatingMemberPathExpression(
            kind BoundNodeKind
        ) bool -> kind == BoundNodeKind.CallExpression ||
            kind == BoundNodeKind.FunctionPointerInvocationExpression ||
            kind == BoundNodeKind.ImportedCallExpression ||
            kind == BoundNodeKind.ImportedInstanceCallExpression ||
            kind == BoundNodeKind.ConstrainedStaticCallExpression ||
            kind == BoundNodeKind.ConstructorCallExpression ||
            kind == BoundNodeKind.UserInstanceCallExpression ||
            kind == BoundNodeKind.BaseInterfaceCallExpression ||
            kind == BoundNodeKind.BaseClassCallExpression ||
            kind == BoundNodeKind.IndirectCallExpression ||
            kind == BoundNodeKind.ClrConstructorCallExpression ||
            kind == BoundNodeKind.ClrStaticCallExpression ||
            kind == BoundNodeKind.ClrConversionCallExpression ||
            IsMemberStorageWriteExpression(kind)

        /// ADR-0208 R12 (#5292): whether an expression kind writes through a member, index or indirect
        /// target, which can change the storage that a by-reference parameter names.
        internal func IsMemberStorageWriteExpression(
            kind BoundNodeKind
        ) bool -> kind == BoundNodeKind.FieldAssignmentExpression ||
            kind == BoundNodeKind.PropertyAssignmentExpression ||
            kind == BoundNodeKind.IndexAssignmentExpression ||
            kind == BoundNodeKind.ClrPropertyAssignmentExpression ||
            kind == BoundNodeKind.ClrIndexAssignmentExpression ||
            kind == BoundNodeKind.IndirectAssignmentExpression

        /// Issue #1123: whether [`type`](paramref) is a reference-like type,
        /// which is what scopes assignment narrowing to shapes whose narrowed read
        /// needs no special emit — reference nullability being purely an
        /// annotation. User value structs (null `ClrType` during binding,
        /// `IsClass == false`) and CLR value types / pointers / by-refs stay
        /// excluded, because the narrowed-read emit path does not unwrap
        /// `Nullable<T>`.
        /// @remarks Issue #3988: this was the FOURTH hand-copy of
        /// (cref:Conversion.IsReferenceLikeTarget) — its own comment said it
        /// mirrored "the reference-likeness rule the conversion classifier uses" —
        /// and it had drifted the same way the overload resolver's copy had. It
        /// named interfaces, user classes and reference-constrained type parameters
        /// but no STRUCTURAL shape, so a slice, array, named delegate, function
        /// type or channel whose element leaves its `ClrType` null did not
        /// narrow. That became load-bearing the moment #3988 made a nullable
        /// argument at an open non-nullable parameter an ERROR: the diagnostic
        /// names narrowing as one of its remedies, and for exactly those shapes
        /// `s = source` did not lift while `if s != nil` did — measured, `var s
        /// chan[T]? = nil; s = source; takesOpen[T](s)` reported GS0154 with no way
        /// to satisfy it. Every shape this adds is a genuine CLR reference, so the
        /// narrowed read stays the metadata-only no-op the #2159 arm below already
        /// relied on. The copy is gone; this DELEGATES.
        /// @param type The candidate type.
        /// @returns `true` when [`type`](paramref) is reference-like.
        private func IsReferenceLikeType(type TypeSymbol?) bool -> type != nil && Conversion.IsReferenceLikeTarget(type)

        /// Issue #4965 (ADR-0202): whether the end of a block whose bound
        /// statements are [`statements`](paramref) is unreachable, so that a
        /// value block ending this way has the bottom (`never`) type instead
        /// of needing a trailing value (GS0277). The last statement must be a
        /// `return`, `throw` or `rethrow`, a direct `break`/`continue`/`goto`
        /// (bound as a goto, which always leaves the block because the block
        /// ends right after it) — also when it sits in the tail of a nested
        /// block, an if/else, or a try (which is how a `defer` or `using let`
        /// prefix wraps the rest of the block) — or a structured statement
        /// every branch of which ends in `return`/`throw` (see
        /// EndsInUnconditionalExit). Gotos inside a switch statement are
        /// deliberately not counted: a `break` in a switch-statement arm
        /// targets the switch's own exit label and falls through to the end of
        /// the block, so counting it would type a block that completes normally
        /// as `never` (fail-safe; a tail if-else is an if-expression and is
        /// typed by its own branches instead).
        /// @param statements The bound statements of the block.
        /// @returns `true` when control can never reach the block's end.
        internal func BlockEndIsUnreachable(statements ImmutableArray[BoundStatement]) bool {
            if statements.IsDefaultOrEmpty {
                return false
            }
            return EndsInEscapingExit(statements[statements.Length - 1])
        }

        /// Issue #4965 (ADR-0202): the tail-position walk behind
        /// (cref:BlockEndIsUnreachable). A goto counts as an exit everywhere
        /// except inside a switch statement, where it may target the switch's
        /// own exit label.
        /// @param statement The statement to classify.
        /// @returns `true` when the statement never completes normally.
        private func EndsInEscapingExit(statement BoundStatement?) bool {
            switch statement {
                case nil {
                    return false
                }
                case BoundGotoStatement {
                    return true
                }
                case block is BoundBlockStatement {
                    return !block.Statements.IsDefaultOrEmpty &&
                        EndsInEscapingExit(block.Statements[block.Statements.Length - 1])
                }
                case nested is BoundIfStatement {
                    return nested.ElseStatement != nil &&
                        EndsInEscapingExit(nested.ThenStatement) &&
                        EndsInEscapingExit(nested.ElseStatement)
                }
                case nestedTry is BoundTryStatement {
                    if nestedTry.FinallyBlock != nil && EndsInEscapingExit(nestedTry.FinallyBlock) {
                        return true
                    }
                    return EndsInEscapingExit(nestedTry.TryBlock) &&
                        nestedTry.CatchClauses.All((clause BoundCatchClause) -> EndsInEscapingExit(clause.Body))
                }
                default {
                    return EndsInUnconditionalExit(statement, gotoExits: false)
                }
            }
        }

        private func ExpressionAlwaysExits(expression BoundExpression) bool {
            var expression = expression
            while true {
                if expression.Type == TypeSymbol.Never {
                    return true
                }
                if expression is BoundConversionExpression conversion {
                    expression = conversion.Expression
                } else if expression is BoundAssignmentExpression assignment {
                    expression = assignment.Expression
                } else {
                    return false
                }
            }
        }

        /// Classifies return, throw, mandatory `never` evaluation, and unconditional jump exits.
        /// @param statement The statement to classify.
        /// @param gotoExits Whether an unconditional goto counts as exiting this construct.
        /// @returns Whether the statement always leaves its block.
        internal func EndsInUnconditionalExit(statement BoundStatement?, gotoExits bool = true) bool {
            switch statement {
                case nil {
                    return false
                }
                case BoundReturnStatement, BoundThrowStatement, BoundRethrowStatement {
                    return true
                }
                case expression is BoundExpressionStatement {
                    return ExpressionAlwaysExits(expression.Expression)
                }
                case BoundGotoStatement {
                    // `break`/`continue` lower to BoundGotoStatement before this
                    // helper runs; an explicit `goto` likewise transfers
                    // control unconditionally. Callable-alias joins pass
                    // gotoExits: false because a goto (notably a switch's own
                    // break label) can still reach code after the construct, so
                    // only return/throw are proven to leave it (fail-safe).
                    return gotoExits
                }
                case block is BoundBlockStatement {
                    if block.Statements.IsDefaultOrEmpty {
                        return false
                    }
                    return EndsInUnconditionalExit(block.Statements[block.Statements.Length - 1], gotoExits)
                }
                case nested is BoundIfStatement {
                    if nested.ElseStatement == nil {
                        return false
                    }
                    return EndsInUnconditionalExit(nested.ThenStatement, gotoExits) &&
                        EndsInUnconditionalExit(nested.ElseStatement, gotoExits)
                }
                case nestedTry is BoundTryStatement {
                    if nestedTry.FinallyBlock != nil && EndsInUnconditionalExit(nestedTry.FinallyBlock, gotoExits) {
                        return true
                    }
                    return EndsInUnconditionalExit(nestedTry.TryBlock, gotoExits) &&
                        nestedTry.CatchClauses.All(
                            (clause BoundCatchClause) -> EndsInUnconditionalExit(clause.Body, gotoExits)
                        )
                }
                case nestedSwitch is BoundPatternSwitchStatement {
                    {
                        // ADR-0069 addendum / issue #712: a switch unconditionally
                        // exits when every arm (including default) does, and it
                        // covers every input the discriminator can take — i.e.,
                        // a default arm exists. Without a default the switch
                        // can fall through past every arm without entering any.
                        // Issue #4965: a GUARDED discard (`case _ when …`) can
                        // fail, so it is not a default; SwitchHandlesAllValues
                        // is the shared test.
                        for arm in nestedSwitch.Arms {
                            if !EndsInUnconditionalExit(arm.Body, gotoExits) {
                                return false
                            }
                        }
                        return SwitchHandlesAllValues(nestedSwitch.Arms, nestedSwitch.Discriminant.Type)
                    }
                }
                default {
                    return false
                }
            }
        }

        /// Issue #1480: returns `true` when the expression is a
        /// null-coalescing (`??`) binary expression. Such expressions honor the
        /// contextual target type in target-typed positions (typed local, return,
        /// assignment, argument) so sibling operands can unify to a common interface
        /// or base class supplied by the consumer.
        /// @param syntax The candidate expression syntax.
        /// @returns `true` for a `??` binary expression.
        private func IsNullCoalescingExpression(
            syntax ExpressionSyntax?
        ) bool -> syntax is BinaryExpressionSyntax binary &&
            binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken

        private func IsExternalCallableSource(
            expression BoundExpression,
            externalAliases IReadOnlyCollection[VariableSymbol],
            localParameters IReadOnlyCollection[VariableSymbol]? = nil
        ) bool {
            var expression = expression
            if IsMethodCallableSource(expression) {
                return true
            }
            while expression is BoundConversionExpression conversion {
                expression = conversion.Expression
            }
            while expression is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                expression = assertion.Operand
            }
            return expression is BoundVariableExpression variable &&
                (
                    (
                        variable.Variable is ParameterSymbol and
                            {IsReadOnly: true} &&
                            (localParameters == nil || !localParameters.Contains(variable.Variable))
                    ) ||
                        externalAliases.Contains(variable.Variable)
                )
        }

        private func IsMethodCallableSource(expression BoundExpression) bool {
            var expression = expression
            while expression is BoundConversionExpression conversion {
                expression = conversion.Expression
            }
            while expression is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                expression = assertion.Operand
            }
            return expression is BoundFunctionPointerFromMethodExpression || expression is BoundMethodGroupExpression
        }

        internal func GetCallableParameterNames(initializer BoundExpression) ImmutableArray[string] ->
        BuildCallableParameterNameTree(initializer)?.Names ?? default(ImmutableArray[string])

        internal func CopyCallableMetadata(source BoundExpression, target VariableSymbol) {
            target.CallableParameterNameTree = BuildCallableParameterNameTree(source)
            target.LocalFunctionCallerInfo = GetLocalFunctionCallerInfo(source)
        }

        internal func GetLocalFunctionCallerInfo(expression BoundExpression) ImmutableArray[CallerInfoAttributes] {
            var current = expression
            while true {
                if current is BoundConversionExpression conversion {
                    current = conversion.Expression
                    continue
                }
                if current is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    current = assertion.Operand
                    continue
                }
                if current is BoundBlockExpression{Expression: {} blockExpression} {
                    current = blockExpression
                    continue
                }
                break
            }
            if current is BoundVariableExpression variableExpression {
                return variableExpression.Variable.LocalFunctionCallerInfo
            }
            return default(ImmutableArray[CallerInfoAttributes])
        }

        internal func GetTupleElementCallableParameterNames(expression BoundExpression, index int32) ImmutableArray[
            string
        ] {
            let tree = BuildCallableParameterNameTree(expression)
            if tree == nil || tree.Elements.IsDefaultOrEmpty || index < 0 || index >= tree.Elements.Length {
                return default(ImmutableArray[string])
            }
            return tree.Elements[index]?.Names ?? default(ImmutableArray[string])
        }

        internal func ExtractLocalFunctionCallerInfo(parameters ImmutableArray[ParameterSymbol]) ImmutableArray[
            CallerInfoAttributes
        ] {
            if parameters.IsDefaultOrEmpty {
                return default(ImmutableArray[CallerInfoAttributes])
            }
            var hasAny = false
            for parameter in parameters {
                if parameter.CallerInfo.HasAny {
                    hasAny = true
                    break
                }
            }
            if !hasAny {
                return default(ImmutableArray[CallerInfoAttributes])
            }
            let builder = ImmutableArray.CreateBuilder[CallerInfoAttributes](parameters.Length)
            for parameter in parameters {
                builder.Add(parameter.CallerInfo)
            }
            return builder.MoveToImmutable()
        }

        internal func ExtractLocalFunctionCallerInfoFromExpression(expression BoundExpression) ImmutableArray[
            CallerInfoAttributes
        ] {
            var current = expression
            while current is BoundConversionExpression conversion {
                current = conversion.Expression
            }
            return if current is BoundFunctionLiteralExpression literal {
                ExtractLocalFunctionCallerInfo(literal.Function.Parameters)
            } else {
                default(ImmutableArray[CallerInfoAttributes])
            }
        }

        internal func BuildCallableParameterNameTree(expression BoundExpression) CallableParameterNameNode? {
            var current = expression
            while true {
                if current is BoundConversionExpression conversion {
                    current = conversion.Expression
                    continue
                }
                if current is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    current = assertion.Operand
                    continue
                }
                if current is BoundBlockExpression{Expression: {} blockExpression} {
                    current = blockExpression
                    continue
                }
                break
            }
            if current is BoundConditionalExpression conditional {
                return MergeBranchCallableParameterNameTrees(conditional.WhenTrue, conditional.WhenFalse)
            }
            if current is BoundSwitchExpression switchExpression {
                var hasArm = false
                var merged CallableParameterNameNode? = nil
                for arm in switchExpression.Arms {
                    if IsVacuousCallableBranch(arm.Result) {
                        continue
                    }
                    let armTree = BuildCallableParameterNameTree(arm.Result)
                    if !hasArm {
                        hasArm = true
                        merged = armTree
                        if merged == nil {
                            return nil
                        }
                    } else {
                        merged = CallableParameterNameNode.Merge(merged, armTree)
                        if merged == nil {
                            return nil
                        }
                    }
                }
                return merged
            }
            if current is BoundBinaryExpression{Op: {Kind: BoundBinaryOperatorKind.NullCoalesce}} coalesce {
                return MergeBranchCallableParameterNameTrees(coalesce.Left, coalesce.Right)
            }
            if current is BoundVariableExpression variable {
                return variable.Variable.CallableParameterNameTree
            }
            if current is BoundIndirectCallExpression indirectCall {
                return BuildCallableParameterNameTree(indirectCall.Target)?.ReturnValue
            }
            if current is BoundTupleElementAccessExpression tupleAccess {
                let parentTree = BuildCallableParameterNameTree(tupleAccess.Receiver)
                if parentTree == nil ||
                    parentTree.Elements.IsDefaultOrEmpty ||
                    tupleAccess.Index < 0 ||
                    tupleAccess.Index >= parentTree.Elements.Length {
                    return nil
                }
                return parentTree.Elements[tupleAccess.Index]
            }
            if current is BoundTupleLiteralExpression tupleLiteral {
                var anyElement = false
                let builder = ImmutableArray.CreateBuilder[CallableParameterNameNode?](tupleLiteral.Elements.Length)
                for element in tupleLiteral.Elements {
                    let child = BuildCallableParameterNameTree(element)
                    anyElement |= child != nil
                    builder.Add(child)
                }
                return if anyElement {
                    CallableParameterNameNode(default(ImmutableArray[string]), builder.MoveToImmutable())
                } else {
                    nil
                }
            }
            if current is BoundFunctionLiteralExpression literal {
                let parameters = literal.Function.Parameters
                let names = if parameters.IsDefaultOrEmpty {
                    default(ImmutableArray[string])
                } else {
                    let builder = ImmutableArray.CreateBuilder[string](parameters.Length)
                    for parameter in parameters {
                        builder.Add(parameter.CallSiteName)
                    }
                    builder.MoveToImmutable()
                }
                let returnValue = BuildBodyReturnCallableParameterNameTree(literal.Body)
                if names.IsDefaultOrEmpty && returnValue == nil {
                    return nil
                }
                return CallableParameterNameNode(names, returnValue: returnValue)
            }
            if current is BoundFunctionPointerFromMethodExpression pointer {
                let parameters = pointer.Method.Parameters
                if parameters.IsDefaultOrEmpty {
                    return nil
                }
                let names = ImmutableArray.CreateBuilder[string](parameters.Length)
                for parameter in parameters {
                    names.Add(parameter.CallSiteName)
                }
                return CallableParameterNameNode(names.MoveToImmutable())
            }
            return nil
        }

        internal func BuildBodyReturnCallableParameterNameTree(body BoundBlockStatement?) CallableParameterNameNode? {
            if body == nil {
                return nil
            }
            let collector = ReturnCallableParameterNameCollector()
            collector.Visit(body)
            return collector.Result
        }

        private func IsVacuousCallableBranch(branch BoundExpression?) bool {
            if branch == nil {
                return true
            }
            var current = branch
            while true {
                if current is BoundConversionExpression conversion {
                    current = conversion.Expression
                    continue
                }
                if current is BoundBlockExpression{Expression: {} blockExpression} {
                    current = blockExpression
                    continue
                }
                break
            }
            return object.ReferenceEquals(current.Type, TypeSymbol.Never) ||
                current.Type == TypeSymbol.Null ||
                current is BoundLiteralExpression{Value: nil} ||
                current is BoundDefaultExpression ||
                current is BoundThrowExpression
        }

        private func MergeBranchCallableParameterNameTrees(
            thenBranch BoundExpression?,
            elseBranch BoundExpression?
        ) CallableParameterNameNode? {
            if IsVacuousCallableBranch(thenBranch) {
                return if IsVacuousCallableBranch(elseBranch) {
                    nil
                } else {
                    BuildCallableParameterNameTree(elseBranch!!)
                }
            }
            if IsVacuousCallableBranch(elseBranch) {
                return BuildCallableParameterNameTree(thenBranch!!)
            }
            let thenTree = BuildCallableParameterNameTree(thenBranch!!)
            let elseTree = BuildCallableParameterNameTree(elseBranch!!)
            return CallableParameterNameNode.Merge(thenTree, elseTree)
        }

        private func GetDeconstructionMemberType(
            receiverType TypeSymbol,
            aggregate StructSymbol,
            index int32,
            member Symbol,
            scope_ BoundScope
        ) TypeSymbol {
            let memberType = GetDeconstructionMemberType(receiverType, member, scope_)
            if aggregate.IsData &&
                aggregate.HasPrimaryConstructor &&
                index >= 0 &&
                index < aggregate.PrimaryConstructorParameters.Length {
                if !MetadataTypeSymbolQueries.TryGetLegacyClrType(aggregate, out var aggregateClrType) {
                    let positionalType = aggregate.PrimaryConstructorParameters[index].Type
                    return if TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(memberType, positionalType) {
                        positionalType
                    } else {
                        memberType
                    }
                }
                if member is PropertySymbol{ImportedMember: PropertyInfo importedProperty} &&
                    !ClrTypeUtilities.AreSame(importedProperty.DeclaringType, aggregateClrType) {
                    let positionalType = if receiverType is ImportedTypeSymbol{
                        TypeArguments: {IsDefaultOrEmpty: false}
                    } &&
                        ImportedTypeSymbol.FindPrimaryConstructor(
                            aggregateClrType,
                            aggregate.PrimaryConstructorParameters
                        ) is {} primaryCtor {
                        scope_.NormalizeSemanticAggregate(
                            MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, primaryCtor, index),
                            importedProperty.PropertyType
                        )
                    } else {
                        scope_.NormalizeSemanticAggregate(
                            aggregate.PrimaryConstructorParameters[index].Type,
                            importedProperty.PropertyType
                        )
                    }
                    return if TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(memberType, positionalType) {
                        positionalType
                    } else {
                        memberType
                    }
                }
            }
            return memberType
        }

        private func GetDeconstructionMemberType(
            receiverType TypeSymbol,
            member Symbol,
            scope_ BoundScope
        ) TypeSymbol -> switch member {
            case field is FieldSymbol: if field.ImportedMember is FieldInfo importedField {
                scope_.NormalizeSemanticAggregate(
                    MemberLookup.GetClrFieldTypeSymbol(receiverType, importedField),
                    importedField.FieldType
                )
            } else {
                field.Type
            }
            case property is PropertySymbol: if !(
                receiverType is StructSymbol srcStruct && !MetadataTypeSymbolQueries.IsImportedAggregate(srcStruct)
            ) &&
                property.ImportedMember is PropertyInfo importedProperty {
                let projected = MemberLookup.GetClrPropertyTypeSymbol(receiverType, importedProperty)
                let pointee = if projected is ByRefTypeSymbol byRefProperty {
                    byRefProperty.PointeeType
                } else {
                    projected
                }
                let clrPropertyType = if importedProperty.PropertyType.IsByRef {
                    importedProperty.PropertyType.GetElementType()
                } else {
                    importedProperty.PropertyType
                }
                scope_.NormalizeSemanticAggregate(pointee, clrPropertyType)
            } else {
                property.Type
            }
            default: TypeSymbol.Error
        }

        private func BindDeconstructionMemberAccess(
            receiver BoundExpression,
            type StructSymbol,
            member Symbol,
            memberType TypeSymbol? = nil
        ) BoundExpression -> switch member {
            case field is FieldSymbol: if field.ImportedMember is FieldInfo importedField {
                cast[BoundExpression](
                    BoundClrPropertyAccessExpression(nil, receiver, importedField, memberType ?? field.Type)
                )
            } else {
                cast[BoundExpression](
                    BoundFieldAccessExpression(
                        nil,
                        receiver,
                        type,
                        field,
                        substitutedType: memberType,
                        narrowedType: nil
                    )
                )
            }
            case property is PropertySymbol: if property.ImportedMember is PropertyInfo importedProperty {
                let effectiveType = memberType ?? property.Type
                let accessType = if property.ReturnRefKind != RefKind.None && effectiveType is not ByRefTypeSymbol {
                    cast[TypeSymbol](ByRefTypeSymbol.Get(effectiveType))
                } else {
                    effectiveType
                }
                ConversionClassifier.AutoDereferenceRefReturn(
                    BoundClrPropertyAccessExpression(nil, receiver, importedProperty, accessType)
                )
            } else {
                cast[BoundExpression](
                    BoundPropertyAccessExpression(
                        nil,
                        receiver,
                        type,
                        property,
                        substitutedType: memberType,
                        narrowedType: nil
                    )
                )
            }
            default: cast[BoundExpression](BoundErrorExpression(nil))
        }
    }
}
