// <copyright file="DiagnosticBag.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices

/// Represents a collection of code analysis diagnostics information.
partial class DiagnosticBag : IEnumerable[Diagnostic] {
    private const NilLambdaNoTargetMessage string = "Cannot infer the return type of a lambda that returns only 'nil'. Supply a function or delegate type, or give a result an explicit type."

    private let diagnostics ImmutableArray[Diagnostic].Builder = ImmutableArray.CreateBuilder[Diagnostic]()
    private let diagnosticSerials List[int32] = List[int32]()
    private var nextDiagnosticSerial int32
    private let duplicateSuppressions Stack[DuplicateSuppressionFrame] = Stack[DuplicateSuppressionFrame]()
    private var duplicateIndex Dictionary[Diagnostic, List[(Diagnostic Diagnostic, Serial int32)]]?
    private var duplicateIndexCount int32
    private var duplicateSuppressionIndexedCount int32

    internal prop DuplicateSuppressionIndexedCount int32 -> duplicateSuppressionIndexedCount

    private sealed class DuplicateSuppressionFrame {
        private let maxSerial int32
        private let hasOwner bool
        private let owner TextLocation
        private var consumed HashSet[int32]?

        init(maxSerial int32, hasOwner bool, owner TextLocation) {
            this.maxSerial = maxSerial
            this.hasOwner = hasOwner
            this.owner = owner
        }

        prop MaxSerial int32 -> maxSerial

        func IsConsumed(serial int32) bool -> consumed != nil && consumed!!.Contains(serial)

        func Consume(serial int32) {
            consumed ??= HashSet[int32]()
            consumed!!.Add(serial)
        }

        func MatchesOwner(diagnostic Diagnostic) bool {
            if !hasOwner {
                return true
            }
            return object.ReferenceEquals(diagnostic.Location.Text, owner.Text) &&
                diagnostic.Location.Span.Start >= owner.Span.Start &&
                diagnostic.Location.Span.End <= owner.Span.End
        }
    }

    // Issue #3734: one GS0547 per (file, offset, name) — a bare imported
    // homonym is looked up many times while binding a single reference.
    private let reportedImportedTypeAmbiguities HashSet[string] = HashSet[string](StringComparer.Ordinal)

    private let transactions Stack[List[Diagnostic]] = Stack[List[Diagnostic]]()

    // Issue #3887: the GS0158/GS0159 diagnostics raised by a member lookup on a
    // receiver that is already error-typed. They stay in `diagnostics` — the
    // binder's speculative-rebind paths use Count deltas and TruncateTo as
    // their success signal, so removing an entry outright silently changes
    // which overload/lookup path the binder commits to — and are filtered only
    // when diagnostics are READ.
    private let cascadeSuppressed HashSet[Diagnostic] = HashSet[Diagnostic](ReferenceEqualityComparer.Instance)
    private let reboundSuppressed HashSet[Diagnostic] = HashSet[Diagnostic](ReferenceEqualityComparer.Instance)
    private let reboundSuppressionLog List[(Diagnostic Diagnostic, CountAtSuppression int32)] = List[
        (Diagnostic, int32)
    ]()
    private let reboundDiagnosticDepth Dictionary[Diagnostic, int32] = Dictionary[Diagnostic, int32](
        ReferenceEqualityComparer.Instance
    )
    private let transactionSuppressed Stack[List[Diagnostic]] = Stack[List[Diagnostic]]()

    // Issue #3887: nesting depth of member lookups performed on a receiver
    // whose type is already TypeSymbol.Error. See
    // SuppressMemberLookupCascadeIn.
    private var memberLookupCascadeDepth int32
    private var siblingRebindDepth int32

    internal prop SuppressionCount int32 -> reboundSuppressionLog.Count

    internal prop SiblingRebindDepth int32 -> siblingRebindDepth

    internal func EnterSiblingRebind() {
        siblingRebindDepth++
    }

    internal func LeaveSiblingRebind() {
        siblingRebindDepth--
    }

    internal func RestoreSuppressionsTo(suppressionCount int32) {
        let target = Math.Clamp(suppressionCount, 0, reboundSuppressionLog.Count)
        while reboundSuppressionLog.Count > target {
            let lastIndex = reboundSuppressionLog.Count - 1
            let entry = reboundSuppressionLog[lastIndex]
            reboundSuppressionLog.RemoveAt(lastIndex)
            reboundSuppressed.Remove(entry.Diagnostic)
        }
    }

    private func RemoveDiagnosticAt(index int32) {
        let removed = diagnostics[index]
        callResolution?.Forget(removed)
        diagnostics.RemoveAt(index)
        diagnosticSerials.RemoveAt(index)
        duplicateIndex = nil
        duplicateIndexCount = 0
        reboundDiagnosticDepth.Remove(removed)
        if reboundSuppressed.Remove(removed) {
            for var i = reboundSuppressionLog.Count - 1; i >= 0; i-- {
                if object.ReferenceEquals(reboundSuppressionLog[i].Diagnostic, removed) {
                    reboundSuppressionLog.RemoveAt(i)
                    break
                }
            }
        }
    }

    /// Gets the number of diagnostics currently held in the bag. Used together
    /// with (cref:TruncateTo) to discard speculative diagnostics emitted
    /// while binding an expression that is subsequently re-bound (e.g. issue
    /// #1238 target-typed conditional arguments).
    prop Count int32 -> diagnostics.Count

    internal func HasErrorsSince(start int32) bool {
        for var i = start; i < diagnostics.Count; i++ {
            if diagnostics[i].IsError {
                return true
            }
        }
        return false
    }

    private var callResolution CallResolution?
    private var reportingCallRejection CallResolution?

    internal func TrackCallResolution(call CallExpressionSyntax) CallResolution {
        let frame = CallResolution(this, call, callResolution)
        callResolution = frame
        return frame
    }

    internal func IsTrackingCallResolution(call CallExpressionSyntax) bool -> callResolution?.Accepts(call) == true

    // Only the call-resolution exit owns this diagnostic, not its argument binders.
    internal func ReportInapplicableCall(call CallExpressionSyntax, report() -> void, candidate object? = nil) {
        let current = callResolution
        if current == nil || !current.Accepts(call) {
            report()
            return
        }

        let previous = reportingCallRejection
        reportingCallRejection = current
        try {
            current.Reject(candidate)
            report()
        } finally {
            reportingCallRejection = previous
        }
    }

    internal func DeferUntargetedCallArgument(call CallExpressionSyntax, bind() -> void) bool {
        let current = callResolution
        if current == nil || !current.Accepts(call) {
            return false
        }
        current.Defer(bind)
        return true
    }

    internal class CallResolution : IDisposable {
        private let owner DiagnosticBag
        private let call CallExpressionSyntax
        private let parent CallResolution?
        private var complete bool = false
        private var untargetedArguments List[Action]?

        internal init(owner DiagnosticBag, call CallExpressionSyntax, parent CallResolution?) {
            this.owner = owner
            this.call = call
            this.parent = parent
        }

        internal prop RejectedCandidate object?
        internal prop RejectionDiagnostics List[Diagnostic]?

        internal func Accepts(syntax CallExpressionSyntax) bool -> !complete && object.ReferenceEquals(call, syntax)

        internal func Reject(candidate object?) {
            RejectedCandidate ??= candidate
        }

        internal func Record(diagnostic Diagnostic) {
            (RejectionDiagnostics ??= List[Diagnostic]()).Add(diagnostic)
        }

        internal func Forget(diagnostic Diagnostic) {
            if RejectionDiagnostics is {} rejected &&
                rejected.RemoveAll((item Diagnostic) -> object.ReferenceEquals(item, diagnostic)) != 0 &&
                rejected.Count == 0 {
                RejectionDiagnostics = nil
                RejectedCandidate = nil
            }
            parent?.Forget(diagnostic)
        }

        internal func Reset() {
            RejectedCandidate = nil
            RejectionDiagnostics = nil
            untargetedArguments = nil
        }

        internal func Defer(bind() -> void) {
            (untargetedArguments ??= List[Action]()).Add(bind)
        }

        internal func BindUntargetedArguments() {
            if untargetedArguments is {} pending {
                for bind in pending {
                    bind()
                }
            }
        }

        internal func Complete() {
            complete = true
        }

        func Dispose() {
            owner.callResolution = parent
        }
    }

    /// Gets the diagnostic added last, or `null` when the bag is empty.
    /// (cref:TruncateTo) removes rolled-back entries, so this is never a speculative diagnostic.
    internal prop LastAdded Diagnostic? -> if diagnostics.Count == 0 {
        default(Diagnostic?)
    } else {
        diagnostics[diagnostics.Count - 1]
    }

    /// Gets a value that tells whether [`diagnostic`](paramref) is still at [`index`](paramref).
    /// It is `false` after (cref:TruncateTo) or a duplicate suppression removes that entry.
    /// @param index The index where the diagnostic was added.
    /// @param diagnostic The diagnostic that was added.
    /// @returns `true` when the same diagnostic object is at the index.
    internal func ContainsAt(index int32, diagnostic Diagnostic) bool -> index >= 0 &&
        index < diagnostics.Count &&
        object.ReferenceEquals(diagnostics[index], diagnostic)

    /// Creates an immutable snapshot of the diagnostics currently held in the bag.
    /// @returns An immutable array of diagnostics in insertion order.
    func ToImmutableArray() ImmutableArray[Diagnostic] -> Visible().ToImmutableArray()

    /// Removes every diagnostic added after the bag reached [`count`](paramref)
    /// entries, restoring it to an earlier marked state. Used to roll back the
    /// speculative diagnostics produced while eagerly binding an expression that
    /// will be re-bound against a now-known target type.
    /// @param count The diagnostic count to truncate back to. Values
    /// outside the current range are clamped.
    func TruncateTo(count int32) {
        var count = count
        if count < 0 {
            count = 0
        }
        if count < diagnostics.Count {
            while diagnostics.Count > count {
                let lastIndex = diagnostics.Count - 1
                RemoveDiagnosticAt(lastIndex)
            }
        }
        if siblingRebindDepth == 0 {
            while reboundSuppressionLog.Count > 0 &&
                reboundSuppressionLog[reboundSuppressionLog.Count - 1].CountAtSuppression > count {
                let lastIndex = reboundSuppressionLog.Count - 1
                let entry = reboundSuppressionLog[lastIndex]
                reboundSuppressionLog.RemoveAt(lastIndex)
                reboundSuppressed.Remove(entry.Diagnostic)
            }
        }
    }

    internal func TruncateNonReboundSince(startCount int32) {
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        for var i = diagnostics.Count - 1; i >= start; i-- {
            let diagnostic = diagnostics[i]
            let depth = if reboundDiagnosticDepth.TryGetValue(diagnostic, out var recordedDepth) {
                recordedDepth
            } else {
                0
            }
            if depth <= siblingRebindDepth {
                RemoveDiagnosticAt(i)
            }
        }
    }

    /// Issue #5596: moves diagnostics added since [`startCount`](paramref) into [`sink`](paramref)
    /// and truncates back to [`startCount`](paramref) so declaration-initializer diagnostics survive
    /// outer speculative rollbacks.
    internal func DrainSince(startCount int32, sink List[Diagnostic]) {
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        for var i = start; i < diagnostics.Count; i++ {
            let diagnostic = diagnostics[i]
            if !cascadeSuppressed.Contains(diagnostic) && !reboundSuppressed.Contains(diagnostic) {
                sink.Add(diagnostic)
            }
        }
        if start < diagnostics.Count {
            while diagnostics.Count > start {
                let lastIndex = diagnostics.Count - 1
                RemoveDiagnosticAt(lastIndex)
            }
        }
    }

    internal func VisibleSince(startCount int32) ImmutableArray[Diagnostic] {
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        if start >= diagnostics.Count {
            return ImmutableArray[Diagnostic].Empty
        }
        let builder = ImmutableArray.CreateBuilder[Diagnostic](diagnostics.Count - start)
        for var i = start; i < diagnostics.Count; i++ {
            let diagnostic = diagnostics[i]
            if !cascadeSuppressed.Contains(diagnostic) && !reboundSuppressed.Contains(diagnostic) {
                builder.Add(diagnostic)
            }
        }
        return builder.ToImmutable()
    }

    internal func HasErrorSince(startCount int32) bool {
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        for var i = start; i < diagnostics.Count; i++ {
            let diagnostic = diagnostics[i]
            if !cascadeSuppressed.Contains(diagnostic) &&
                !reboundSuppressed.Contains(diagnostic) &&
                diagnostic.Severity == DiagnosticSeverity.Error {
                return true
            }
        }
        return false
    }

    internal func HasErrorIn(owner TextLocation) bool {
        for diagnostic in diagnostics {
            if diagnostic.Severity == DiagnosticSeverity.Error &&
                object.ReferenceEquals(diagnostic.Location.Text, owner.Text) &&
                diagnostic.Location.Span.Start >= owner.Span.Start &&
                diagnostic.Location.Span.End <= owner.Span.End &&
                !cascadeSuppressed.Contains(diagnostic) &&
                !reboundSuppressed.Contains(diagnostic) {
                return true
            }
        }
        return false
    }

    internal func RemoveDiagnosticsIn(owner TextLocation) {
        let existingCount = diagnostics.Count
        for var i = existingCount - 1; i >= 0; i-- {
            let diagnostic = diagnostics[i]
            if object.ReferenceEquals(diagnostic.Location.Text, owner.Text) &&
                diagnostic.Location.Span.Start >= owner.Span.Start &&
                diagnostic.Location.Span.End <= owner.Span.End &&
                reboundSuppressed.Add(diagnostic) {
                reboundSuppressionLog.Add((diagnostic, existingCount))
                for txSuppressed in transactionSuppressed {
                    txSuppressed.Add(diagnostic)
                }
            }
        }
    }

    internal func SuppressRecoveredDiagnostic(diagnostic Diagnostic) {
        if reboundSuppressed.Add(diagnostic) {
            reboundSuppressionLog.Add((diagnostic, diagnostics.Count))
            for suppressed in transactionSuppressed {
                suppressed.Add(diagnostic)
            }
        }
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    func GetEnumerator() IEnumerator[Diagnostic] -> Visible().GetEnumerator()

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    private func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()

    /// Adds the diagnotics contained by the specified diagnostics bag into
    /// this instance.
    /// @param diagnostics The diagnostics bag to copy from.
    func AddRange(diagnostics DiagnosticBag) {
        for suppressed in diagnostics.reboundSuppressed {
            if reboundSuppressed.Add(suppressed) {
                reboundSuppressionLog.Add((suppressed, this.diagnostics.Count))
            }
        }
        AddRange(diagnostics.diagnostics)
    }

    /// Adds a sequence of already-constructed diagnostics into this instance.
    /// Used to surface inner diagnostics (e.g. an interpolation hole's syntax
    /// errors) whose locations have already been mapped to the outer file.
    /// @param diagnostics The diagnostics to copy in.
    func AddRange(diagnostics IEnumerable[Diagnostic]) {
        for diagnostic in diagnostics {
            Add(diagnostic)
        }
    }

    /// Adds an already-constructed diagnostic to the bag. This is the public
    /// reporting entry point used by the analyzer framework (ADR-0169);
    /// compiler-internal reports go through the typed partial methods.
    /// @param diagnostic The diagnostic to add.
    func Report(diagnostic Diagnostic) {
        Add(diagnostic)
    }

    /// Runs a contextual rebind while suppressing only diagnostics already
    /// reported for the same syntax subtree. Each existing diagnostic can
    /// suppress one exact duplicate, preserving legitimate repeated reports.
    /// @typeparam T The result type of the binding operation.
    /// @param owner The syntax subtree whose existing diagnostics own
    /// any exact duplicates emitted by the rebind.
    /// @param bind The contextual binding operation.
    /// @returns The result of [`bind`](paramref).
    internal func SuppressDuplicateDiagnosticsIn[T](owner TextLocation, bind() -> T) T ->
    SuppressDuplicateDiagnostics(hasOwner: true, owner, bind)

    internal func ReplaceDiagnosticsIn[T](owner TextLocation, bind() -> T) T {
        RemoveDiagnosticsIn(owner)
        return bind()
    }

    /// Suppresses exact existing reports during a whole-program analysis rerun.
    /// @typeparam T The operation result.
    /// @param bind The analysis operation.
    /// @returns The operation result.
    internal func SuppressDuplicateDiagnostics[T](bind() -> T) T -> SuppressDuplicateDiagnostics(
        hasOwner: false,
        default(TextLocation),
        bind
    )

    private func SuppressDuplicateDiagnostics[T](hasOwner bool, owner TextLocation, bind() -> T) T {
        if diagnostics.Count == 0 {
            return bind()
        }
        duplicateSuppressions.Push(DuplicateSuppressionFrame(nextDiagnosticSerial, hasOwner, owner))
        try {
            return bind()
        } finally {
            duplicateSuppressions.Pop()
        }
    }

    /// Issue #3887: runs a member lookup whose receiver is already error-typed,
    /// dropping only the `GS0158 Cannot find member` / `GS0159 Cannot
    /// find function` that such a lookup is guaranteed to produce.
    ///
    /// The receiver can only carry `TypeSymbol.Error` downstream of an
    /// expression that was already diagnosed, so those two reports are always
    /// redundant with that earlier diagnostic — and actively misdirecting,
    /// since they name members that exist on the type the user meant. Every
    /// other diagnostic the lookup raises is kept.
    ///
    /// Nothing about BINDING changes — this alters which diagnostics are
    /// emitted, never what binds. Two narrower-looking designs were tried and
    /// are wrong:
    ///
    /// 1. Returning an error expression instead of performing the lookup. Member resolution has
    /// load-bearing side effects, and skipping it made an unrelated type stop resolving in a REPL session
    /// (`Issue710NullConditionalIndexingEmittedSessionTests`).
    /// 2. Dropping the diagnostic in `Add`. The binder's speculative rebinds use (cref:Count) deltas and
    /// (cref:TruncateTo) as their success signal, so never adding an entry silently changes which lookup
    /// path the binder COMMITS to — the same session tests failed again, for a second, different reason.
    ///
    /// So the entry is added exactly as before and merely marked; the filter
    /// happens when diagnostics are read. Count, TruncateTo and every binding
    /// decision see the bag unchanged.
    /// @typeparam T The result type of the binding operation.
    /// @param bind The member-lookup operation.
    /// @returns The result of [`bind`](paramref).
    internal func SuppressMemberLookupCascadeIn[T](bind() -> T) T {
        memberLookupCascadeDepth++
        try {
            return bind()
        } finally {
            memberLookupCascadeDepth--
        }
    }

    internal func BeginTransaction() Transaction {
        let added = List[Diagnostic]()
        transactions.Push(added)
        transactionSuppressed.Push(List[Diagnostic]())
        return Transaction(this, added)
    }

    /// Issue #3887: the diagnostics a caller should SEE — everything in the bag
    /// except the redundant member-lookup cascade recorded by
    /// (cref:SuppressMemberLookupCascadeIn{T}). The bag itself keeps
    /// those entries so (cref:Count) and (cref:TruncateTo) retain
    /// their exact meaning for the binder's speculative-rebind paths.
    /// Issue #6396: the argument cascade (see (cref:IsArgumentCascade)) is
    /// filtered here in the same way.
    private func Visible() IEnumerable[Diagnostic] {
        let unsuppressed = if cascadeSuppressed.Count == 0 && reboundSuppressed.Count == 0 {
            cast[IEnumerable[Diagnostic]](diagnostics)
        } else {
            diagnostics.Where((d Diagnostic) -> !cascadeSuppressed.Contains(d) && !reboundSuppressed.Contains(d))
        }
        // Issue #6396: one pass finds the marked lambda parameter mismatches. A bag
        // without one (the usual case) or without a GS0159 is returned as is, so
        // reading it stays linear.
        var mismatches List[Diagnostic]? = nil
        var nilTargets List[Diagnostic]? = nil
        var hasUnableToFindFunction = false
        for diagnostic in unsuppressed {
            if diagnostic.Id == DiagnosticDescriptors.UnableToFindFunction.Id {
                hasUnableToFindFunction = true
            } else if diagnostic.Severity == DiagnosticSeverity.Error &&
                LambdaParameterMismatches.TryGetValue(diagnostic, out _) {
                mismatches ??= List[Diagnostic]()
                mismatches.Add(diagnostic)
            }
            if NilLambdaTargetFailures.TryGetValue(diagnostic, out _) {
                nilTargets ??= List[Diagnostic]()
                nilTargets.Add(diagnostic)
            }
        }
        if hasUnableToFindFunction && (mismatches != nil || nilTargets != nil) {
            return unsuppressed
                .Where(
                    (d Diagnostic) -> !(mismatches != nil && IsArgumentCascade(d, mismatches)) &&
                        !(
                            d.Id == DiagnosticDescriptors.UnableToFindFunction.Id &&
                                nilTargets != nil &&
                                nilTargets.Any((failure Diagnostic) -> IsNilLambdaCallCascade(d, failure))
                        )
                )
                .ToList()
        }
        return unsuppressed
    }

    private func IsNilLambdaCallCascade(candidate Diagnostic, failure Diagnostic) bool ->
    NilLambdaTargetFailures.TryGetValue(failure, out var marked) &&
        marked is TextLocation call &&
        object.ReferenceEquals(call.Text, candidate.Location.Text) &&
        call.Span.Start == candidate.Location.Span.Start &&
        call.Span.End == candidate.Location.Span.End

    // The target of a candidate rejected a return in its direct lambda argument.
    internal func MarkLambdaResultFailureSince(mark int32, call TextLocation?) {
        if call == nil {
            return
        }
        for diagnostic in VisibleSince(mark) {
            if diagnostic.Id == DiagnosticDescriptors.InvalidReturnExpression.Id {
                NilLambdaTargetFailures.AddOrUpdate(diagnostic, call)
            }
        }
    }

    /// Issue #6396: marks the errors reported since [`startCount`](paramref) as
    /// the rejection of an explicitly typed lambda parameter by the delegate
    /// parameter of a candidate of the call at [`owningCall`](paramref). That
    /// candidate exists, so a GS0159 for that call only repeats this error (see
    /// (cref:IsArgumentCascade)). The mark and its call are kept on the
    /// diagnostic itself, so they hold after the binder moves the diagnostic to
    /// another bag or holds it for a literal target. A literal that is not a
    /// call argument has no call to repeat, so nothing is marked.
    /// @param startCount The diagnostic count before the parameter was reported.
    /// @param owningCall The call whose argument list holds the literal.
    internal func MarkLambdaParameterMismatchSince(startCount int32, owningCall TextLocation?) {
        if owningCall == nil {
            return
        }
        let call object = owningCall
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        for var i = start; i < diagnostics.Count; i++ {
            if diagnostics[i].Severity == DiagnosticSeverity.Error {
                LambdaParameterMismatches.AddOrUpdate(diagnostics[i], call)
                hasMarkedLambdaMismatch = true
            }
        }
    }

    private var hasMarkedLambdaMismatch bool = false

    /// Issue #6405: whether an unsuppressed GS0159 at [`callLocation`](paramref)
    /// was added since [`startCount`](paramref) and is not already hidden by a
    /// marked lambda parameter mismatch in the bag.
    internal func HasUnexplainedUnableToFindFunctionSince(startCount int32, callLocation TextLocation) bool {
        let start = Math.Clamp(startCount, 0, diagnostics.Count)
        var found Diagnostic? = nil
        for var i = start; i < diagnostics.Count; i++ {
            let diagnostic = diagnostics[i]
            if !cascadeSuppressed.Contains(diagnostic) &&
                !reboundSuppressed.Contains(diagnostic) &&
                diagnostic.Id == DiagnosticDescriptors.UnableToFindFunction.Id &&
                object.ReferenceEquals(diagnostic.Location.Text, callLocation.Text) &&
                diagnostic.Location.Span.Start == callLocation.Span.Start &&
                diagnostic.Location.Span.Length == callLocation.Span.Length {
                found = diagnostic
                break
            }
        }
        if found == nil {
            return false
        }
        if !hasMarkedLambdaMismatch {
            return true
        }
        for diagnostic in diagnostics {
            if !cascadeSuppressed.Contains(diagnostic) &&
                !reboundSuppressed.Contains(diagnostic) &&
                diagnostic.Severity == DiagnosticSeverity.Error &&
                IsArgumentCascadeOf(found, diagnostic) {
                return false
            }
        }
        return true
    }

    /// Issue #6405: whether [`diagnostic`](paramref) was marked as a lambda
    /// parameter mismatch owned by [`callLocation`](paramref).
    internal func IsLambdaParameterMismatchForCall(diagnostic Diagnostic, callLocation TextLocation) bool {
        if !LambdaParameterMismatches.TryGetValue(diagnostic, out var marked) {
            return false
        }
        return marked is TextLocation call &&
            object.ReferenceEquals(call.Text, callLocation.Text) &&
            call.Span.Start == callLocation.Span.Start &&
            call.Span.Length == callLocation.Span.Length
    }

    /// Issue #6396: whether [`candidate`](paramref) is a GS0159 that only
    /// repeats an explicitly typed lambda parameter mismatch in the same call.
    /// A call reports GS0159 at the call syntax when no candidate takes its
    /// arguments. When a lambda parameter mismatch (see
    /// (cref:MarkLambdaParameterMismatchSince)) is reported strictly inside that
    /// span, and the GS0159 lies within the call that owns the literal, a
    /// candidate exists and the lambda is why it does not apply, so GS0159
    /// would name a function that exists. A GS0159 for an enclosing call is
    /// not within the owning call, so it is kept. Every call path that reports
    /// GS0159 shares this rule. Other errors inside the call, such as an unknown
    /// type argument or a lambda arity mismatch, keep GS0159. As with
    /// (cref:SuppressMemberLookupCascadeIn{T}), the entry stays in the bag, so
    /// (cref:Count), (cref:TruncateTo) and (cref:HasErrorSince), and so every
    /// binding decision, are unchanged.
    /// @param candidate The diagnostic to test.
    /// @param mismatches The visible marked mismatches of the bag.
    /// @returns `true` when the diagnostic is hidden as a cascade.
    private func IsArgumentCascade(candidate Diagnostic, mismatches List[Diagnostic]) bool {
        if candidate.Id != DiagnosticDescriptors.UnableToFindFunction.Id {
            return false
        }
        for other in mismatches {
            if IsArgumentCascadeOf(candidate, other) {
                return true
            }
        }
        return false
    }

    private func IsArgumentCascadeOf(candidate Diagnostic, other Diagnostic) bool {
        if !LambdaParameterMismatches.TryGetValue(other, out var marked) {
            return false
        }
        let owner = candidate.Location
        return marked is TextLocation call &&
            object.ReferenceEquals(other.Location.Text, owner.Text) &&
            object.ReferenceEquals(call.Text, owner.Text) &&
            other.Location.Span.Start >= owner.Span.Start &&
            other.Location.Span.End <= owner.Span.End &&
            other.Location.Span.Length < owner.Span.Length &&
            owner.Span.Start >= call.Span.Start &&
            owner.Span.End <= call.Span.End
    }

    private func Add(diagnostic Diagnostic) {
        // Issue #3887: mark — do NOT drop — the "cannot find member/function"
        // pair raised inside a lookup on an already-error-typed receiver. It
        // still enters the bag so Count keeps its exact current meaning (see
        // cascadeSuppressed), and is filtered out when diagnostics are read.
        if memberLookupCascadeDepth > 0 &&
            (
                diagnostic.Id == DiagnosticDescriptors.UnableToFindMember.Id ||
                    diagnostic.Id == DiagnosticDescriptors.UnableToFindFunction.Id
            ) {
            cascadeSuppressed.Add(diagnostic)
        }
        if duplicateSuppressions.TryPeek(out var frame) {
            if duplicateIndex == nil {
                duplicateIndex = Dictionary[Diagnostic, List[(Diagnostic Diagnostic, Serial int32)]](
                    EquivalenceComparer
                )
                duplicateIndexCount = 0
            }
            while duplicateIndexCount < diagnostics.Count && diagnosticSerials[duplicateIndexCount] <= frame.MaxSerial {
                let existing = diagnostics[duplicateIndexCount]
                let serial = diagnosticSerials[duplicateIndexCount]
                if !cascadeSuppressed.Contains(existing) {
                    if !duplicateIndex!!.TryGetValue(existing, out var bucket) {
                        bucket = List[(Diagnostic, int32)](1)
                        duplicateIndex!![existing] = bucket
                    }
                    bucket.Add((existing, serial))
                }
                duplicateIndexCount++
                duplicateSuppressionIndexedCount++
            }
            if duplicateIndex!!.TryGetValue(diagnostic, out var matchingEntries) {
                for var i = 0; i < matchingEntries.Count; i++ {
                    let entry = matchingEntries[i]
                    if entry.Serial > frame.MaxSerial {
                        break
                    }
                    if frame.IsConsumed(entry.Serial) {
                        continue
                    }
                    let candidate = entry.Diagnostic
                    if !reboundSuppressed.Contains(candidate) &&
                        !cascadeSuppressed.Contains(candidate) &&
                        frame.MatchesOwner(candidate) &&
                        AreEquivalent(candidate, diagnostic) {
                        frame.Consume(entry.Serial)
                        return
                    }
                }
            }
        }
        diagnostics.Add(diagnostic)
        if reportingCallRejection is {} rejection && object.ReferenceEquals(rejection, callResolution) {
            rejection.Record(diagnostic)
        }
        if diagnostic.Severity == DiagnosticSeverity.Error && LambdaParameterMismatches.TryGetValue(diagnostic, out _) {
            hasMarkedLambdaMismatch = true
        }
        nextDiagnosticSerial++
        diagnosticSerials.Add(nextDiagnosticSerial)
        if siblingRebindDepth > 0 {
            reboundDiagnosticDepth[diagnostic] = siblingRebindDepth
        }
        for transaction in transactions {
            transaction.Add(diagnostic)
        }
    }

    private func CompleteTransaction(added List[Diagnostic], commit bool) {
        let suppressedInTx = if transactionSuppressed.Count > 0 {
            transactionSuppressed.Pop()
        } else {
            default(List[Diagnostic]?)
        }
        if !object.ReferenceEquals(transactions.Pop(), added) || commit {
            return
        }
        if suppressedInTx != nil {
            for diag in suppressedInTx {
                if reboundSuppressed.Remove(diag) {
                    for var i = reboundSuppressionLog.Count - 1; i >= 0; i-- {
                        if object.ReferenceEquals(reboundSuppressionLog[i].Diagnostic, diag) {
                            reboundSuppressionLog.RemoveAt(i)
                            break
                        }
                    }
                }
            }
        }
        for var addedIndex = added.Count - 1; addedIndex >= 0; addedIndex-- {
            for var diagnosticIndex = diagnostics.Count - 1; diagnosticIndex >= 0; diagnosticIndex-- {
                if object.ReferenceEquals(diagnostics[diagnosticIndex], added[addedIndex]) {
                    RemoveDiagnosticAt(diagnosticIndex)
                    break
                }
            }
        }
    }

    private func Report(location TextLocation, descriptor DiagnosticDescriptor, messageArguments ...object?) {
        Report(location, descriptor, descriptor.Severity, messageArguments)
    }

    private func ReportWithErrorPromotion(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        promoteToError bool,
        messageArguments ...object?
    ) {
        let severity = if promoteToError { DiagnosticSeverity.Error } else { descriptor.Severity }
        Report(location, descriptor, severity, messageArguments)
    }

    private func Report(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        severity DiagnosticSeverity,
        messageArguments []object?
    ) -> ReportWithSuggestions(
        location,
        descriptor,
        severity,
        ImmutableArray[DiagnosticSuggestion].Empty,
        messageArguments
    )

    private func ReportWithProperties(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        properties ImmutableDictionary[string, string?],
        messageArguments ...object?
    ) -> ReportWithSuggestions(
        location,
        descriptor,
        descriptor.Severity,
        ImmutableArray[DiagnosticSuggestion].Empty,
        messageArguments,
        properties
    )

    // ADR-0227 D2: a report with the fixes that the report site already knows.
    private func ReportWithSuggestions(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        severity DiagnosticSeverity,
        suggestions ImmutableArray[DiagnosticSuggestion],
        messageArguments []object?,
        properties ImmutableDictionary[string, string?]? = nil
    ) {
        let created = Diagnostic.CreateReported(
            descriptor,
            location,
            severity,
            messageArguments,
            suggestions,
            properties
        )
        // ADR-0225: the binder states the premise when it reports, so the finality is fixed at
        // creation. A copy after Add would break the reference identity that the bag tracks.
        let premise = GetReportPremise(location, descriptor)
        Add(if premise == nil { created } else { created.WithPrefixFinality(premise.Finality, premise.Reason) })
    }

    internal func GetReportPremise(location TextLocation, descriptor DiagnosticDescriptor) PrefixPremise? {
        let stack = premises
        if standaloneTypeReceiverDepth > 0 && IsStandaloneTypeReceiverDiagnostic(descriptor) {
            return PrefixPremise.RestOfStatement
        }
        if stack != nil && stack.Count > 0 {
            return stack[stack.Count - 1]
        }
        if callFrames is {Count: > 0} {
            return ArgumentPremise(location) ??
                CalleePremise(location) ??
                PrefixBindingContext.ProvisionalPremise(location)
        }
        return PrefixBindingContext.ProvisionalPremise(location)
    }

    // ADR-0225 D6.5: the chosen candidate of a call converts each argument and types the arguments that
    // have no type of their own (a function literal, `nil`, a collection). A report of such an argument
    // has the premise of the call. A function literal's frame passes the report to the call around it, and
    // a call in a typed argument passes it on in the same way.
    private func ArgumentPremise(location TextLocation) PrefixPremise? {
        let frames = callFrames!!
        var span = location.Span
        for var index = frames.Count - 1; index >= 0; index-- {
            let frame = frames[index]
            if frame.Kind == PrefixCallKind.Body {
                continue
            }
            let arguments = if frame.Syntax is CallExpressionSyntax call {
                call.Arguments
            } else if frame.Syntax is BaseInterfaceCallExpressionSyntax baseInterfaceCall {
                baseInterfaceCall.Arguments
            } else if frame.Syntax is BaseClassCallExpressionSyntax baseClassCall {
                baseClassCall.Call.Arguments
            } else {
                return nil
            }
            var dependsOnCandidate = false
            var found = false
            var skipSubtree SyntaxNode? = nil
            for argument in arguments {
                let argumentSpan = argument.Span
                if argumentSpan.Start <= span.Start && span.End <= argumentSpan.End {
                    found = true
                    var value = if argument is NamedArgumentExpressionSyntax named {
                        named.Expression
                    } else {
                        argument
                    }
                    while value is RefArgumentExpressionSyntax ||
                        value is ParenthesizedExpressionSyntax ||
                        value is CheckedExpressionSyntax {
                        if value is RefArgumentExpressionSyntax{Expression: {} refInner} {
                            value = refInner
                        } else if value is ParenthesizedExpressionSyntax paren {
                            value = paren.Expression
                        } else if value is CheckedExpressionSyntax checkedExpr {
                            value = checkedExpr.Expression
                        } else {
                            break
                        }
                    }
                    skipSubtree = PrefixBindingContext.FindContainingContextualLambda(value, span)
                    let strictFunctionLiteral = HasStrictEnclosingFunctionLiteral(value, span)
                    dependsOnCandidate = !strictFunctionLiteral &&
                        (
                            (argumentSpan.Start == span.Start && argumentSpan.End == span.End) ||
                                (value.Span.Start == span.Start && value.Span.End == span.End) ||
                                PrefixBindingContext.IsBodyTypedByCandidate(value)
                        )
                    break
                }
            }
            if !found || !dependsOnCandidate {
                return nil
            }
            if PrefixBindingContext.ClassifyCallResolution(location, frame.Kind) is {} premise {
                return premise
            }
            if PrefixBindingContext.ProvisionalPremise(
                frame.Syntax.Location,
                skipSubtree,
                excludeCallLambdas: true
            ) is {} framePremise {
                return framePremise
            }
            // A fixed callee does not change, but the call itself can be a typed argument of an outer call.
            span = frame.Syntax.Span
        }
        return nil
    }

    private func HasStrictEnclosingFunctionLiteral(root ExpressionSyntax, span TextSpan) bool {
        if root is FunctionLiteralExpressionSyntax && !(root.Span.Start == span.Start && root.Span.End == span.End) {
            return true
        }
        var node SyntaxNode = root
        while true {
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child is not SyntaxToken &&
                    child.Span.Start <= span.Start &&
                    span.End <= child.Span.End &&
                    child.Span.Length > 0 {
                    next = child
                    break
                }
            }
            if next == nil {
                return false
            }
            if next is FunctionLiteralExpressionSyntax &&
                !(next.Span.Start == span.Start && next.Span.End == span.End) {
                return true
            }
            node = next
        }
        return false
    }

    // #6179, #6229: a report on the call itself, outside its arguments, while the binder resolves it (an
    // obsolete or experimental candidate): a later, better candidate can remove it. The binder reports it
    // before it knows whether the call can change, so any call whose callee can get a candidate counts.
    private func CalleePremise(location TextLocation) PrefixPremise? {
        if PrefixBindingContext.Current is not{} cut {
            return nil
        }
        let frames = callFrames!!
        let frame = frames[frames.Count - 1]
        if frame.Kind == PrefixCallKind.Body || frame.Kind == PrefixCallKind.Fixed {
            return nil
        }
        let span = location.Span
        let callSpan = frame.Syntax.Span
        if span.Start < callSpan.Start || span.End > callSpan.End {
            return nil
        }
        let arguments = if frame.Syntax is CallExpressionSyntax call {
            call.Arguments
        } else if frame.Syntax is BaseClassCallExpressionSyntax baseClassCall {
            baseClassCall.Call.Arguments
        } else if frame.Syntax is BaseInterfaceCallExpressionSyntax baseInterfaceCall {
            baseInterfaceCall.Arguments
        } else {
            return nil
        }
        for argument in arguments {
            if argument.Span.Start <= span.Start && span.End <= argument.Span.End {
                return nil
            }
        }
        if cut.LaterOverloadsPossible {
            return PrefixPremise.LaterOverload
        }
        if frame.Kind == PrefixCallKind.Name {
            if PrefixBindingContext.LaterLocalCanHide(location) {
                return PrefixPremise.LaterOverload
            }
            if PrefixBindingContext.LaterGlobalCanHide(frame.Syntax) &&
                !(
                    frame.Syntax is CallExpressionSyntax simpleCall &&
                        PrefixBindingContext.HasTopLevelFunction(cut, simpleCall.Identifier.ValueText)
                ) {
                return PrefixPremise.LaterOverload
            }
        }
        return nil
    }

    // ADR-0225: the premises of the reports in progress, innermost last. It is null outside a prefix bind.
    private var premises List[PrefixPremise]?

    /// Starts a premise for the diagnostics that this bag reports until (cref:PopPremise) (ADR-0225).
    /// A binder calls it only when the premise holds at the cut of a prefix bind.
    /// @param premise The finality and the reason of the diagnostics.
    internal func PushPremise(premise PrefixPremise) {
        if premises == nil {
            premises = List[PrefixPremise]()
        }
        premises!!.Add(premise)
    }

    /// Gets or sets a value that tells whether the type that the binder verifies can still get members
    /// after the cut of a prefix bind (ADR-0225). A missing-member report is then future-dependent.
    internal prop MissingMembersCanFollow bool {
        get;
        set;
    }

    // ADR-0225: a report that a type misses a member. Another member that a later declaration adds can
    // remove it; a mismatch or a duplicate cannot, so those reports do not use this funnel.
    private func ReportMissingMember(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        messageArguments ...object?
    ) {
        let pushed = PushPremiseIf(MissingMembersCanFollow, PrefixPremise.RestOfType)
        Report(location, descriptor, descriptor.Severity, messageArguments)
        PopPremiseIf(pushed)
    }

    /// Starts [`premise`](paramref) when [`holds`](paramref) is true (ADR-0225).
    /// @param holds Whether the premise holds at the cut.
    /// @param premise The premise.
    /// @returns [`holds`](paramref), for (cref:PopPremiseIf).
    internal func PushPremiseIf(holds bool, premise PrefixPremise) bool {
        if holds {
            PushPremise(premise)
        }
        return holds
    }

    /// Stops the premise that (cref:PushPremiseIf) started when it returned `true`.
    /// @param pushed The value that (cref:PushPremiseIf) returned.
    internal func PopPremiseIf(pushed bool) {
        if pushed {
            PopPremise()
        }
    }

    /// Stops the premise that the last (cref:PushPremise) started.
    internal func PopPremise() {
        premises!!.RemoveAt(premises!!.Count - 1)
    }

    // ADR-0225 D3 (#6452): nesting depth of a standalone type, namespace, or alias receiver at the
    // last source token before the cut. Only standalone-value receiver errors receive `RestOfStatement`;
    // unrelated diagnostics such as `@Obsolete` warnings (GS0204), accessibility errors (GS0472),
    // ambiguity (GS0547), or constraint violations (GS0152) keep their own finality.
    private var standaloneTypeReceiverDepth int32

    internal func PushStandaloneTypeReceiverContinuationIf(holds bool) bool {
        if holds {
            standaloneTypeReceiverDepth++
        }
        return holds
    }

    internal func PopStandaloneTypeReceiverContinuationIf(pushed bool) {
        if pushed {
            standaloneTypeReceiverDepth--
        }
    }

    private func IsStandaloneTypeReceiverDiagnostic(descriptor DiagnosticDescriptor) bool ->
    object.ReferenceEquals(descriptor, DiagnosticDescriptors.UndefinedVariable) ||
        object.ReferenceEquals(descriptor, DiagnosticDescriptors.NotAVariable) ||
        object.ReferenceEquals(descriptor, DiagnosticDescriptors.UnableToFindType) ||
        object.ReferenceEquals(descriptor, DiagnosticDescriptors.UnableToFindMember) ||
        object.ReferenceEquals(descriptor, DiagnosticDescriptors.ExpressionMustHaveValue)

    // ADR-0225: a report for a failed lookup. A premise of the binder wins. Otherwise the open
    // declarations at the cut decide whether a later declaration can declare the name.
    private func ReportFailedLookup(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        kind PrefixLookupKind,
        messageArguments ...object?
    ) -> ReportFailedLookupWithProperties(location, descriptor, kind, nil, messageArguments)

    private func ReportFailedLookupWithProperties(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        kind PrefixLookupKind,
        properties ImmutableDictionary[string, string?]?,
        messageArguments ...object?
    ) {
        let stack List[PrefixPremise]? = premises
        let premise PrefixPremise? = if standaloneTypeReceiverDepth > 0 &&
            IsStandaloneTypeReceiverDiagnostic(descriptor) {
            PrefixPremise.RestOfStatement
        } else if stack == nil || stack.Count == 0 {
            PrefixBindingContext.ClassifyFailedLookup(location, kind)
        } else {
            default(PrefixPremise?)
        }
        if premise != nil {
            PushPremise(premise)
            try {
                ReportWithSuggestions(
                    location,
                    descriptor,
                    descriptor.Severity,
                    ImmutableArray[DiagnosticSuggestion].Empty,
                    messageArguments,
                    properties
                )
            } finally {
                PopPremise()
            }
        } else {
            ReportWithSuggestions(
                location,
                descriptor,
                descriptor.Severity,
                ImmutableArray[DiagnosticSuggestion].Empty,
                messageArguments,
                properties
            )
        }
    }

    // ADR-0225 D6.5: the calls that the binder resolves, innermost last. It is null outside a prefix bind.
    private var callFrames List[(Syntax SyntaxNode, Kind PrefixCallKind)]?

    /// Starts a call frame for the overload and argument reports of [`syntax`](paramref) (ADR-0225 D6.5).
    /// The frame does nothing outside a prefix bind.
    /// @param syntax The call that the binder resolves.
    /// @param kind The callee of the call.
    /// @returns `true` when the frame started, for (cref:PopCallFrame).
    internal func PushCallFrame(syntax SyntaxNode?, kind PrefixCallKind) bool {
        if syntax == nil || PrefixBindingContext.Current == nil {
            return false
        }
        if callFrames == nil {
            callFrames = List[(Syntax SyntaxNode, Kind PrefixCallKind)]()
        }
        callFrames!!.Add((syntax, kind))
        return true
    }

    /// Stops the call frame that (cref:PushCallFrame) started when it returned `true`.
    /// @param pushed The value that (cref:PushCallFrame) returned.
    internal func PopCallFrame(pushed bool) {
        if pushed {
            callFrames!!.RemoveAt(callFrames!!.Count - 1)
        }
    }

    /// Replaces the kind of the active call frame when its syntax matches [`syntax`](paramref),
    /// returning the previous kind so the caller can restore it.
    /// @param syntax The call syntax node.
    /// @param kind The updated call kind.
    /// @returns The previous call kind when replaced, or `null`.
    internal func ReplaceCallFrameKind(syntax SyntaxNode?, kind PrefixCallKind) PrefixCallKind? {
        if syntax == nil || callFrames is not{Count: > 0} frames {
            return nil
        }
        let lastIndex = frames.Count - 1
        let frame = frames[lastIndex]
        if !object.ReferenceEquals(frame.Syntax, syntax) || frame.Kind == kind {
            return nil
        }
        frames[lastIndex] = (frame.Syntax, kind)
        return frame.Kind
    }

    // ADR-0225 D6.5: the callee of the innermost call frame. A report outside a frame, or inside a
    // function literal of a call, has a simple-name premise, which holds whenever a member premise holds.
    // A fixed callee covers its own reports only: a report inside one of its arguments has another source.
    private func CallKindAt(location TextLocation) PrefixCallKind {
        let frames = callFrames
        if frames == nil || frames.Count == 0 {
            return PrefixCallKind.Name
        }
        let frame = frames[frames.Count - 1]
        if frame.Kind == PrefixCallKind.Body {
            return PrefixCallKind.Name
        }
        if frame.Kind == PrefixCallKind.Fixed && frame.Syntax is CallExpressionSyntax call {
            let span = location.Span
            for argument in call.Arguments {
                let argumentSpan = if argument is NamedArgumentExpressionSyntax named {
                    named.Expression.Span
                } else {
                    argument.Span
                }
                if argumentSpan.Start <= span.Start &&
                    span.End <= argumentSpan.End &&
                    (argumentSpan.Start != span.Start || argumentSpan.End != span.End) {
                    return PrefixCallKind.Name
                }
            }
        }
        return frame.Kind
    }

    // ADR-0225 D6.5: a report of overload resolution or of an argument check. A later declaration can
    // add a candidate unless the callee is fixed. A premise of the binder wins.
    private func ReportCallResolution(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        messageArguments ...object?
    ) -> ReportCallResolutionWithProperties(location, descriptor, nil, messageArguments)

    private func ReportCallResolutionWithProperties(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        properties ImmutableDictionary[string, string?]?,
        messageArguments ...object?
    ) {
        let stack List[PrefixPremise]? = premises
        let premise PrefixPremise? = if (stack == nil || stack.Count == 0) && PrefixBindingContext.Current != nil {
            PrefixBindingContext.ClassifyCallResolution(location, CallKindAt(location))
        } else {
            default(PrefixPremise?)
        }
        if premise != nil {
            PushPremise(premise)
            try {
                ReportWithSuggestions(
                    location,
                    descriptor,
                    descriptor.Severity,
                    ImmutableArray[DiagnosticSuggestion].Empty,
                    messageArguments,
                    properties
                )
            } finally {
                PopPremise()
            }
        } else {
            ReportWithSuggestions(
                location,
                descriptor,
                descriptor.Severity,
                ImmutableArray[DiagnosticSuggestion].Empty,
                messageArguments,
                properties
            )
        }
    }

    // Active call-target contexts for structured GS0154 payloads, innermost last.
    private var callDiagnosticContexts List[CallDiagnosticContext]?

    internal struct CallDiagnosticContext {
        internal init(
            callText SourceText?,
            callSpan TextSpan,
            calleeName string?,
            calleeFunction FunctionSymbol? = nil,
            calleeIdentityFunction FunctionSymbol? = nil,
            calleeMethod MethodBase? = nil,
            calleeProperty PropertySymbol? = nil,
            calleePropertyOwner TypeSymbol? = nil,
            calleeType TypeSymbol? = nil,
            functionCandidates ImmutableArray[FunctionSymbol] = default(ImmutableArray[FunctionSymbol]),
            methodCandidates IReadOnlyList[MethodBase]? = nil,
            receiverSpan TextSpan? = nil,
            receiverMemberNode SyntaxNode? = nil,
            receiverSyntax SyntaxNode? = nil,
            receiverStart int32? = nil,
            receiverType TypeSymbol? = nil,
            clrReceiverType Type? = nil,
            symbolicDeclaringType TypeSymbol? = nil,
            symbolicMethodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
            sourceTypeSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
        ) {
            CallText = callText
            CallSpan = callSpan
            CalleeName = calleeName
            CalleeFunction = calleeFunction
            CalleeIdentityFunction = calleeIdentityFunction
            CalleeMethod = calleeMethod
            CalleeProperty = calleeProperty
            CalleePropertyOwner = calleePropertyOwner
            CalleeType = calleeType
            FunctionCandidates = functionCandidates
            MethodCandidates = methodCandidates
            ReceiverSpan = receiverSpan
            ReceiverMemberNode = receiverMemberNode
            ReceiverSyntax = receiverSyntax
            ReceiverStart = receiverStart
            ReceiverType = receiverType
            ClrReceiverType = clrReceiverType
            SymbolicDeclaringType = symbolicDeclaringType
            SymbolicMethodTypeArguments = symbolicMethodTypeArguments
            SourceTypeSubstitution = sourceTypeSubstitution
        }

        internal prop CallText SourceText? {
            get;
        }

        internal prop CallSpan TextSpan {
            get;
        }

        internal prop CalleeName string? {
            get;
        }

        internal prop CalleeFunction FunctionSymbol? {
            get;
        }

        internal prop CalleeIdentityFunction FunctionSymbol? {
            get;
        }

        internal prop CalleeMethod MethodBase? {
            get;
        }

        internal prop CalleeProperty PropertySymbol? {
            get;
        }

        internal prop CalleePropertyOwner TypeSymbol? {
            get;
        }

        internal prop CalleeType TypeSymbol? {
            get;
        }

        internal prop FunctionCandidates ImmutableArray[FunctionSymbol] {
            get;
        }

        internal prop MethodCandidates IReadOnlyList[MethodBase]? {
            get;
        }

        internal prop ReceiverSpan TextSpan? {
            get;
        }

        internal prop ReceiverMemberNode SyntaxNode? {
            get;
        }

        internal prop ReceiverSyntax SyntaxNode? {
            get;
        }

        internal prop ReceiverStart int32? {
            get;
        }

        internal prop ReceiverType TypeSymbol? {
            get;
        }

        internal prop ClrReceiverType Type? {
            get;
        }

        internal prop SymbolicDeclaringType TypeSymbol? {
            get;
        }

        internal prop SymbolicMethodTypeArguments ImmutableArray[TypeSymbol?] {
            get;
        }

        internal prop SourceTypeSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? {
            get;
        }
    }

    internal struct CallDiagnosticContextScope : IDisposable {
        private let bag DiagnosticBag?

        internal init(bag DiagnosticBag) {
            this.bag = bag
        }

        func Dispose() {
            bag?.PopCallDiagnosticContext()
        }
    }

    /// Starts a call diagnostic context scope so nested GS0154 reports capture callee metadata.
    /// @param context The call target metadata.
    /// @returns A scope that pops the context when disposed.
    internal func PushCallDiagnosticContext(context CallDiagnosticContext) CallDiagnosticContextScope {
        if callDiagnosticContexts == nil {
            callDiagnosticContexts = List[CallDiagnosticContext]()
        }
        callDiagnosticContexts!!.Add(context)
        return CallDiagnosticContextScope(this)
    }

    internal func PopCallDiagnosticContext() {
        callDiagnosticContexts!!.RemoveAt(callDiagnosticContexts!!.Count - 1)
    }

    internal func TryGetActiveCallDiagnosticContext(location TextLocation) CallDiagnosticContext? {
        let contexts = callDiagnosticContexts
        if contexts == nil || contexts.Count == 0 {
            return nil
        }
        for var i = contexts.Count - 1; i >= 0; i-- {
            let candidate = contexts[i]
            if candidate.CallText == nil ||
                (
                    object.ReferenceEquals(candidate.CallText, location.Text) &&
                        candidate.CallSpan.Start <= location.Span.Start &&
                        location.Span.End <= candidate.CallSpan.End
                ) {
                return candidate
            }
        }
        return nil
    }

    // ADR-0225 D6.5: a later top-level `func operator implicit` can convert to or from a type of this
    // package (ADR-0120), so the report of a missing conversion depends on the later declarations.
    private func ReportConversion(
        location TextLocation,
        descriptor DiagnosticDescriptor,
        fromType TypeSymbol,
        toType TypeSymbol,
        messageArguments ...object?
    ) {
        let stack List[PrefixPremise]? = premises
        let pushed = (stack == nil || stack.Count == 0) &&
            PushPremiseIf(
                PrefixBindingContext.LaterConversionCanFollow(fromType, toType),
                PrefixPremise.LaterDeclaration
            )
        Report(location, descriptor, descriptor.Severity, messageArguments)
        PopPremiseIf(pushed)
    }

    internal class Transaction : IDisposable {
        private let owner DiagnosticBag
        private let added List[Diagnostic]
        private var completed bool

        internal init(owner DiagnosticBag, added List[Diagnostic]) {
            this.owner = owner
            this.added = added
        }

        func Dispose() {
            Complete(commit: false)
        }

        internal func Commit() {
            Complete(commit: true)
        }

        private func Complete(commit bool) {
            if completed {
                return
            }
            completed = true
            owner.CompleteTransaction(added, commit)
        }
    }

    shared {
        private let NilLambdaTargetFailures ConditionalWeakTable[Diagnostic, object] = ConditionalWeakTable[
            Diagnostic,
            object
        ]()

        // Issue #6396: the diagnostics that (cref:MarkLambdaParameterMismatchSince) marked.
        private let LambdaParameterMismatches ConditionalWeakTable[Diagnostic, object] = ConditionalWeakTable[
            Diagnostic,
            object
        ]()

        internal let EquivalenceComparer IEqualityComparer[Diagnostic] = EqualityComparer[Diagnostic].Create(
            (left Diagnostic?, right Diagnostic?) -> object.ReferenceEquals(left, right) ||
                (left != nil && right != nil && AreEquivalent(left, right)),
            (diagnostic Diagnostic) -> HashCode.Combine(
                diagnostic.Id,
                diagnostic.Severity,
                diagnostic.Message,
                if diagnostic.Location.Text is {} text { RuntimeHelpers.GetHashCode(text) } else { 0 },
                diagnostic.Location.Span.Start,
                diagnostic.Location.Span.Length
            )
        )

        private func AreEquivalent(left Diagnostic, right Diagnostic) bool {
            return left.Id == right.Id &&
                left.Severity == right.Severity &&
                left.Message == right.Message &&
                object.ReferenceEquals(left.Location.Text, right.Location.Text) &&
                left.Location.Span.Start == right.Location.Span.Start &&
                left.Location.Span.Length == right.Location.Span.Length &&
                left.AdditionalLocations.SequenceEqual(right.AdditionalLocations) &&
                left.Properties.Count == right.Properties.Count &&
                left.Properties.All(
                    (property KeyValuePair[string, string?]) -> right.Properties.TryGetValue(
                        property.Key,
                        out var value
                    ) &&
                        property.Value == value
                )
        }
    }
}
