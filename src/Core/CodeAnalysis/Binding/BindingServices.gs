// <copyright file="BindingServices.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection

/// State that is keyed by the binding pass (the reference set, the imports and
/// the referencing syntax tree) and not by one body (ADR-0203 section 4,
/// issue #5140).
/// @remarks One instance lives on the root (cref:BoundScope) of a binding pass and is
/// reached through (cref:BoundScope.GetBindingServices). Every (cref:Binder) built
/// over that scope chain, one per body, shares it, so a view computed for one body is
/// reused by the next body with the same key instead of being rebuilt per body.
///
/// Each cache keeps exactly one entry and the same validation key that it had when it
/// lived on the per-body (cref:BinderContext): a different key recomputes the entry, so
/// a body never sees an import view built for another file or another import list.
/// Nothing here is enumerated in hash order. An independent-body worker scope owns
/// its own instance (see (cref:BoundScope.CreateIndependentBodyScope)) and never
/// touches the coordinator's. Only one thread binds against a given root scope.
internal class BindingServices {
    internal var EntryPoint FunctionSymbol?

    internal var SourceNullableAnnotationErrors ImmutableHashSet[TypeParameterSymbol] =
    ImmutableHashSet[TypeParameterSymbol].Empty

    /// Gets or sets the imported static `[Extension]` classes for instance-syntax
    /// extension-method dispatch (issue #294). Recomputed when any of the
    /// `CachedImportedExtension*` validation fields falls out of step.
    var CachedImportedExtensionClasses List[Type]?

    /// Gets or sets the import count of the entry in (cref:CachedImportedExtensionClasses).
    /// It starts at `-1` so the first lookup always misses.
    var CachedImportedExtensionImportCount int32 = -1

    var CachedImportedExtensionSyntaxTree SyntaxTree?
    var CachedImportedExtensionReferences ReferenceResolver?
    var CachedImportedExtensionAssemblyName string?
    var CachedImportedExtensionImports ImmutableArray[ImportSymbol]

    /// Gets or sets the per-method-name index over (cref:CachedImportedExtensionClasses).
    /// It is dropped whenever the class list is recomputed.
    var CachedImportedExtensionMethods Dictionary[string, ImmutableArray[MethodInfo]]?

    /// Cached per-name C# 14/15 instance extension properties over (cref:CachedImportedExtensionClasses) (#6335).
    var CachedImportedExtensionProperties Dictionary[string, ImmutableArray[ImportedExtensionProperty]]?

    /// Cached C# 15 instance extension indexers over (cref:CachedImportedExtensionClasses) (#6335).
    var CachedImportedExtensionIndexers ImmutableArray[ImportedExtensionIndexer]
    var HasCachedImportedExtensionIndexers bool

    /// Cached per-name C# 14 static extension properties over (cref:CachedImportedExtensionClasses) (#6335).
    var CachedImportedStaticExtensionProperties Dictionary[string, ImmutableArray[ImportedExtensionProperty]]?

    /// Cached per-name C# 14 static extension methods over (cref:CachedImportedExtensionClasses) (#6335).
    var CachedImportedStaticExtensionMethods Dictionary[string, ImmutableArray[ImportedStaticExtensionMethod]]?

    /// Issue #1201: the user-defined types brought into unqualified static-member scope
    /// by a non-alias type import, with the import sequence, canonical struct snapshot and
    /// referencing file that they were computed for.
    var CachedStaticImportTypes ImmutableArray[StructSymbol]

    var HasCachedStaticImportTypes bool
    var CachedStaticImportImports ImmutableArray[ImportSymbol]
    var CachedStaticImportStructs ImmutableArray[StructSymbol]
    var CachedStaticImportSyntaxTree SyntaxTree?

    /// Gets or sets the incremental body-binding options (body cache and dirty syntax trees)
    /// for a (cref:Binder.BindProgram) pass (ADR-0212 slice S8, issue #5312).
    var BodyBindingOptions BodyBindingOptions
    internal var AttributeUseSiteOptions BodyBindingOptions
    internal var AttributeUseSiteInterceptors ImmutableArray[FunctionSymbol] = ImmutableArray[FunctionSymbol].Empty
    internal var InterceptorIndex Dictionary[string, InterceptorMapping]?
    internal var InterceptorsInitialized bool

    internal func SetInterceptors(candidates ImmutableArray[FunctionSymbol]) {
        AttributeUseSiteInterceptors = candidates
        InterceptorIndex = if candidates.IsDefaultOrEmpty {
            nil
        } else {
            InvocationInterceptorLowerer.TargetIndex(candidates)
        }
        InterceptorsInitialized = true
    }

    // Constant-only declaration positions cannot contain a body. Do not bind one
    // before declaration discovery, even in malformed or incomplete source.
    internal func HasPrematureBody(syntax SyntaxNode) bool {
        if InterceptorsInitialized {
            return false
        }
        for node in syntax.DescendantNodesAndSelf() {
            if node is FunctionLiteralExpressionSyntax ||
                node is LambdaExpressionSyntax ||
                node is BlockExpressionSyntax {
                return true
            }
        }
        return false
    }

    internal func EnsureInterceptorDiscovery() {
        if !InterceptorsInitialized {
            throw InvalidOperationException("Interceptor discovery must precede body binding.")
        }
    }

    internal func MightIntercept(syntax SyntaxNode?) bool {
        EnsureInterceptorDiscovery()
        return InterceptorIndex is {} index && InvocationInterception.Key(syntax) is {} key && index.ContainsKey(key)
    }
    // A body-only delta pass seldom reads this table, and its size grows with the program (#7446).
    internal var AttributeUseSiteContextTable Lazy[Dictionary[SyntaxNode, Symbol]] = Lazy[
        Dictionary[SyntaxNode, Symbol]
    ](() -> Dictionary[SyntaxNode, Symbol](ReferenceEqualityComparer.Instance))
    internal prop AttributeUseSiteContexts Dictionary[SyntaxNode, Symbol] -> AttributeUseSiteContextTable.Value
    internal var AttributeUseSiteAssemblyAttributes ImmutableArray[BoundAttribute]
    internal var AttributeUseSiteModuleAttributes ImmutableArray[BoundAttribute]
    internal let AttributeUseSiteCache Dictionary[
        (Target object, Kind UseSiteAttributeKind),
        UseSiteAttributeInfo?
    ] = Dictionary[(object, UseSiteAttributeKind), UseSiteAttributeInfo?]()
    internal let AttributeUseSitePresenceCache Dictionary[
        (Member MemberInfo, EnableTrim bool, EnableAot bool, EnableSingleFile bool),
        bool
    ] = Dictionary[(MemberInfo, bool, bool, bool), bool]()
    internal let AttributeUseSiteModuleCache Dictionary[Module, UseSiteAttributeInfo?] =
    Dictionary[Module, UseSiteAttributeInfo?]()
    internal let DynamicallyAccessedMembersCache ConcurrentDictionary[object, ImmutableArray[int32]] =
    ConcurrentDictionary[object, ImmutableArray[int32]](ReferenceEqualityComparer.Instance)
    internal let DynamicallyAccessedMembersReturnCache ConcurrentDictionary[object, int32] =
    ConcurrentDictionary[object, int32](ReferenceEqualityComparer.Instance)

    /// Gets or sets the per-member body diagnostics of this pass, keyed by the member, for the
    /// body-local check of the diagnostic-delta gate (ADR-0227 D4, issue #6128). Independent-body
    /// workers share the instance of the coordinator.
    var RecordedBodyDiagnostics ConcurrentDictionary[FunctionSymbol, ImmutableArray[Diagnostic]]?

    internal var RecordedInterceptionUseSites ConcurrentDictionary[FunctionSymbol, ImmutableArray[InterceptionUseSite]]?

    /// Gets or sets per-member failed-call records collected while binding bodies when
    /// `RecordMemberGroups` is enabled, so fork body reuse replays only reused bodies' failed calls (#6269).
    var RecordedBodyFailedCalls ConcurrentDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]]?

    /// Gets or sets the member bodies that a speculative pass binds in place of the declared ones
    /// (ADR-0227 D4, issue #6128). The call-effect analysis reads a callee's body through
    /// (cref:BodyOf), so a recursive call in an edited body sees the edited body. `null` outside a
    /// speculative pass.
    /// The key is the declaration whose body is replaced, so a constructed generic member, which
    /// shares the declaration of its definition, sees the replacement too.
    var SpeculativeBodies Dictionary[FunctionDeclarationSyntax, BlockStatementSyntax]?

    /// Returns the body of [`function`](paramref) that this pass binds: the speculative body when
    /// one replaces the declared body, else the declared body.
    func BodyOf(function FunctionSymbol) BlockStatementSyntax? {
        let declaration FunctionDeclarationSyntax? = function.Declaration
        if declaration != nil &&
            SpeculativeBodies != nil &&
            SpeculativeBodies!!.TryGetValue(declaration, out var replacement) {
            return replacement
        }
        return declaration?.Body
    }

    /// Issue #5326: cached call-effect summaries by original function symbol, direct and
    /// virtual/interface-inclusive. Issue #6162: a summary can depend on whether the root of the
    /// traversal that computes it takes a sequence, so each answer has a cache of its own.
    private let directSummaries Dictionary[FunctionSymbol, CallEffectSummary] = Dictionary[
        FunctionSymbol,
        CallEffectSummary
    ](ReferenceEqualityComparer.Instance)
    private let directSummariesUnderSequenceRoot Dictionary[FunctionSymbol, CallEffectSummary] = Dictionary[
        FunctionSymbol,
        CallEffectSummary
    ](ReferenceEqualityComparer.Instance)
    private let overridesSummaries Dictionary[FunctionSymbol, CallEffectSummary] = Dictionary[
        FunctionSymbol,
        CallEffectSummary
    ](ReferenceEqualityComparer.Instance)
    private let overridesSummariesUnderSequenceRoot Dictionary[FunctionSymbol, CallEffectSummary] = Dictionary[
        FunctionSymbol,
        CallEffectSummary
    ](ReferenceEqualityComparer.Instance)

    /// Gets the cache of the call-effect summaries computed under a root with the given answer
    /// (issue #6162).
    /// @param includeOverrides Whether the summaries include the overrides and implementations.
    /// @param rootTakesSequence Whether the root of the traversal takes a sequence.
    /// @returns The cache.
    func CallEffectSummaryCache(includeOverrides bool, rootTakesSequence bool) Dictionary[
        FunctionSymbol,
        CallEffectSummary
    ] {
        if includeOverrides {
            return if rootTakesSequence { overridesSummariesUnderSequenceRoot } else { overridesSummaries }
        }
        return if rootTakesSequence { directSummariesUnderSequenceRoot } else { directSummaries }
    }

    /// Clears every cached call-effect summary.
    func ClearCallEffectSummaries() {
        directSummaries.Clear()
        directSummariesUnderSequenceRoot.Clear()
        overridesSummaries.Clear()
        overridesSummariesUnderSequenceRoot.Clear()
    }

    /// Issue #5326: per-compilation index of declared methods by name in declaration order.
    var CachedMethodsByName Dictionary[string, ImmutableArray[FunctionSymbol]]?

    var HasCachedMethodsByName bool
    var CachedMethodsByNameStructs ImmutableArray[StructSymbol]
    var CachedMethodsByNameInterfaces ImmutableArray[InterfaceSymbol]
    var CachedImportedComparerTargets List[(Target Type?, NonGeneric bool)]?
    let CachedComparerStorage Dictionary[Type, int32] = Dictionary[Type, int32]()
    let CachedTrustedFrameworkAssemblies Dictionary[Assembly, bool] = Dictionary[Assembly, bool]()
    let CachedIntrinsicFrameworkLayouts Dictionary[Type, bool] = Dictionary[Type, bool]()
    let CachedBoundCallEffectSummaries Dictionary[BoundExpression, CallEffectSummary] = Dictionary[
        BoundExpression,
        CallEffectSummary
    ](ReferenceEqualityComparer.Instance)
    var CachedComparerCreateCalls List[(ElemType TypeSymbol?, Call CallExpressionSyntax)]?
    var CachedDeferredLinqCalls List[(Call CallExpressionSyntax, IsStaticEnumerable bool)]?
    var CachedDeferredLinqOperatorNames HashSet[string]?
    var CachedDeferredLinqCallbackPositions Dictionary[string, HashSet[int32]]?
    var CachedYieldFunctionDecls List[FunctionDeclarationSyntax]?

    /// Tracks cross-body call-effect and struct-ref queries during a full or delta bind (#6426).
    internal var CallEffectQueryRecorder CallEffectQueryRecorder?

    /// The member body currently being bound on this thread/worker, for call-effect dependency tracking (#6426).
    internal var CurrentCallEffectConsumer FunctionSymbol?
}

/// Issue #5326: summarizes the storage locations (fields/globals and elements) that a callee may transitively write.
internal sealed class CallEffectSummary {
    init() {
        WrittenFieldTypes = List[TypeSymbol]()
        WrittenElementTypes = List[TypeSymbol]()
        WritesAnyStorage = false
        InvokesCallbackParameter = false
    }

    prop WrittenFieldTypes List[TypeSymbol] {
        get;
    }

    prop WrittenElementTypes List[TypeSymbol] {
        get;
    }

    prop WritesAnyStorage bool {
        get;
        set;
    }

    prop InvokesCallbackParameter bool {
        get;
        set;
    }

    prop IsEmpty bool -> !WritesAnyStorage &&
        !InvokesCallbackParameter &&
        WrittenFieldTypes.Count == 0 &&
        WrittenElementTypes.Count == 0

    func AddFieldType(type TypeSymbol?) {
        if WritesAnyStorage || type == nil {
            return
        }
        let stripped = type.UnwrapAnyNullability()
        if stripped == TypeSymbol.Error || stripped == TypeSymbol.Void {
            WritesAnyStorage = true
            return
        }
        for existing in WrittenFieldTypes {
            if object.Equals(existing, stripped) {
                return
            }
        }
        WrittenFieldTypes.Add(stripped)
    }

    func AddElementType(type TypeSymbol?) {
        if WritesAnyStorage || type == nil {
            return
        }
        let stripped = type.UnwrapAnyNullability()
        if stripped == TypeSymbol.Error || stripped == TypeSymbol.Void {
            WritesAnyStorage = true
            return
        }
        for existing in WrittenElementTypes {
            if object.Equals(existing, stripped) {
                return
            }
        }
        WrittenElementTypes.Add(stripped)
    }

    func MergeFrom(other CallEffectSummary?) {
        if other == nil || WritesAnyStorage {
            return
        }
        if other.WritesAnyStorage {
            WritesAnyStorage = true
            return
        }
        if other.InvokesCallbackParameter {
            InvokesCallbackParameter = true
        }
        for fieldType in other.WrittenFieldTypes {
            AddFieldType(fieldType)
        }
        for elementType in other.WrittenElementTypes {
            AddElementType(elementType)
        }
    }

    func EquivalentTo(other CallEffectSummary) bool {
        if WritesAnyStorage != other.WritesAnyStorage || InvokesCallbackParameter != other.InvokesCallbackParameter {
            return false
        }
        return SameTypeSet(WrittenFieldTypes, other.WrittenFieldTypes) &&
            SameTypeSet(WrittenElementTypes, other.WrittenElementTypes)
    }

    shared {
        private func SameTypeSet(left List[TypeSymbol], right List[TypeSymbol]) bool {
            if left.Count != right.Count {
                return false
            }
            for type in left {
                var found = false
                for other in right {
                    if object.Equals(type, other) {
                        found = true
                        break
                    }
                }
                if !found {
                    return false
                }
            }
            return true
        }
    }
}

/// Snapshot of the 4 optional (includeOverrides, rootTakesSequence) call-effect summary slots for one callee (#6426).
internal sealed class CallEffectSlotSnapshot {
    internal init(
        directNoSeq CallEffectSummary?,
        directSeq CallEffectSummary?,
        overridesNoSeq CallEffectSummary?,
        overridesSeq CallEffectSummary?
    ) {
        DirectNoSeq = directNoSeq
        DirectSeq = directSeq
        OverridesNoSeq = overridesNoSeq
        OverridesSeq = overridesSeq
    }

    internal prop DirectNoSeq CallEffectSummary? {
        get;
    }

    internal prop DirectSeq CallEffectSummary? {
        get;
    }

    internal prop OverridesNoSeq CallEffectSummary? {
        get;
    }

    internal prop OverridesSeq CallEffectSummary? {
        get;
    }

    internal func WithSlot(
        includeOverrides bool,
        rootTakesSequence bool,
        summary CallEffectSummary
    ) CallEffectSlotSnapshot {
        if includeOverrides {
            return if rootTakesSequence {
                CallEffectSlotSnapshot(DirectNoSeq, DirectSeq, OverridesNoSeq, summary)
            } else {
                CallEffectSlotSnapshot(DirectNoSeq, DirectSeq, summary, OverridesSeq)
            }
        }
        return if rootTakesSequence {
            CallEffectSlotSnapshot(DirectNoSeq, summary, OverridesNoSeq, OverridesSeq)
        } else {
            CallEffectSlotSnapshot(summary, DirectSeq, OverridesNoSeq, OverridesSeq)
        }
    }

    internal func EquivalentTo(other CallEffectSlotSnapshot) bool {
        if DirectNoSeq != nil && (other.DirectNoSeq == nil || !DirectNoSeq.EquivalentTo(other.DirectNoSeq)) {
            return false
        }
        if DirectSeq != nil && (other.DirectSeq == nil || !DirectSeq.EquivalentTo(other.DirectSeq)) {
            return false
        }
        if OverridesNoSeq != nil &&
            (other.OverridesNoSeq == nil || !OverridesNoSeq.EquivalentTo(other.OverridesNoSeq)) {
            return false
        }
        if OverridesSeq != nil && (other.OverridesSeq == nil || !OverridesSeq.EquivalentTo(other.OverridesSeq)) {
            return false
        }
        return true
    }
}

/// Recorded struct member-reference narrowing query (`StructTakesReferenceToMemberName`) (#6426).
internal sealed class StructRefMemberDependency {
    internal init(
        memberName string,
        refTakingMembers ImmutableHashSet[FunctionSymbol],
        consumers ImmutableHashSet[FunctionSymbol]
    ) {
        MemberName = memberName
        RefTakingMembers = refTakingMembers
        Consumers = consumers
    }

    internal prop MemberName string {
        get;
    }

    internal prop RefTakingMembers ImmutableHashSet[FunctionSymbol] {
        get;
    }

    internal prop Consumers ImmutableHashSet[FunctionSymbol] {
        get;
    }
}

/// Recorded compilation-wide written-field-name query (`CompilationWritesFieldName`) (#6426).
internal sealed class WrittenFieldNameDependency {
    internal init(fieldName string, wasWritten bool, consumers ImmutableHashSet[FunctionSymbol]) {
        FieldName = fieldName
        WasWritten = wasWritten
        Consumers = consumers
    }

    internal prop FieldName string {
        get;
    }

    internal prop WasWritten bool {
        get;
    }

    internal prop Consumers ImmutableHashSet[FunctionSymbol] {
        get;
    }
}

/// Recorded definite non-null return query (`FunctionReturnsDefinitelyNonNull`) (#6426).
internal sealed class NonNullReturnDependency {
    internal init(returnsNonNull bool, consumers ImmutableHashSet[FunctionSymbol]) {
        ReturnsNonNull = returnsNonNull
        Consumers = consumers
    }

    internal prop ReturnsNonNull bool {
        get;
    }

    internal prop Consumers ImmutableHashSet[FunctionSymbol] {
        get;
    }
}

/// Immutable cross-body call-effect and struct-ref dependency snapshot stored on IncrementalDeltaSnapshot (#6426).
internal sealed class CallEffectDependencySnapshot {
    shared {
        internal let Empty CallEffectDependencySnapshot = CallEffectDependencySnapshot(
            ImmutableDictionary[FunctionSymbol, CallEffectSlotSnapshot].Empty.WithComparers(
                ReferenceEqualityComparer.Instance
            ),
            ImmutableDictionary[FunctionSymbol, ImmutableHashSet[FunctionSymbol]].Empty.WithComparers(
                ReferenceEqualityComparer.Instance
            ),
            ImmutableDictionary[StructSymbol, ImmutableArray[StructRefMemberDependency]].Empty.WithComparers(
                ReferenceEqualityComparer.Instance
            ),
            ImmutableDictionary[string, WrittenFieldNameDependency].Empty.WithComparers(StringComparer.Ordinal),
            ImmutableDictionary[FunctionSymbol, NonNullReturnDependency].Empty.WithComparers(
                ReferenceEqualityComparer.Instance
            )
        )

        private func MergeSnapshot(
            baseSnap CallEffectDependencySnapshot,
            refreshedSummaries Dictionary[FunctionSymbol, CallEffectSlotSnapshot],
            refreshedWrittenFields Dictionary[string, bool],
            refreshedNonNullReturns Dictionary[FunctionSymbol, bool],
            deltaSnap CallEffectDependencySnapshot
        ) CallEffectDependencySnapshot {
            let summariesBuilder = baseSnap.Summaries.ToBuilder()
            for pair in refreshedSummaries {
                summariesBuilder[pair.Key] = pair.Value
            }
            for pair in deltaSnap.Summaries {
                if summariesBuilder.TryGetValue(pair.Key, out var existing) {
                    var merged = existing
                    if pair.Value.DirectNoSeq is {} s0 {
                        merged = merged.WithSlot(false, false, s0)
                    }
                    if pair.Value.DirectSeq is {} s1 {
                        merged = merged.WithSlot(false, true, s1)
                    }
                    if pair.Value.OverridesNoSeq is {} s2 {
                        merged = merged.WithSlot(true, false, s2)
                    }
                    if pair.Value.OverridesSeq is {} s3 {
                        merged = merged.WithSlot(true, true, s3)
                    }
                    summariesBuilder[pair.Key] = merged
                } else {
                    summariesBuilder[pair.Key] = pair.Value
                }
            }
            let dependentsBuilder = baseSnap.Dependents.ToBuilder()
            for pair in deltaSnap.Dependents {
                if dependentsBuilder.TryGetValue(pair.Key, out var existingDeps) {
                    dependentsBuilder[pair.Key] = existingDeps.Union(pair.Value)
                } else {
                    dependentsBuilder[pair.Key] = pair.Value
                }
            }
            let structRefsBuilder = baseSnap.StructRefDependents.ToBuilder()
            for pair in deltaSnap.StructRefDependents {
                if structRefsBuilder.TryGetValue(pair.Key, out var existingList) {
                    let mergedByMember = Dictionary[
                        string,
                        (RefTakers ImmutableHashSet[FunctionSymbol], Consumers HashSet[FunctionSymbol])
                    ](StringComparer.Ordinal)
                    for dep in existingList {
                        let set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                        var e = dep.Consumers.GetEnumerator()
                        while e.MoveNext() {
                            set.Add(e.Current)
                        }
                        mergedByMember[dep.MemberName] = (dep.RefTakingMembers, set)
                    }
                    for dep in pair.Value {
                        if mergedByMember.TryGetValue(dep.MemberName, out var entry) {
                            var e = dep.Consumers.GetEnumerator()
                            while e.MoveNext() {
                                entry.Consumers.Add(e.Current)
                            }
                            mergedByMember[dep.MemberName] = (dep.RefTakingMembers, entry.Consumers)
                        } else {
                            let set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                            var e = dep.Consumers.GetEnumerator()
                            while e.MoveNext() {
                                set.Add(e.Current)
                            }
                            mergedByMember[dep.MemberName] = (dep.RefTakingMembers, set)
                        }
                    }
                    let arr = ImmutableArray.CreateBuilder[StructRefMemberDependency](mergedByMember.Count)
                    for kv in mergedByMember {
                        arr.Add(
                            StructRefMemberDependency(
                                kv.Key,
                                kv.Value.RefTakers,
                                ImmutableHashSet.CreateRange[FunctionSymbol](
                                    ReferenceEqualityComparer.Instance,
                                    kv.Value.Consumers
                                )
                            )
                        )
                    }
                    structRefsBuilder[pair.Key] = arr.MoveToImmutable()
                } else {
                    structRefsBuilder[pair.Key] = pair.Value
                }
            }
            let writtenBuilder = baseSnap.WrittenFieldNameQueries.ToBuilder()
            for pair in refreshedWrittenFields {
                if writtenBuilder.TryGetValue(pair.Key, out var existing) {
                    writtenBuilder[pair.Key] = WrittenFieldNameDependency(pair.Key, pair.Value, existing.Consumers)
                }
            }
            for pair in deltaSnap.WrittenFieldNameQueries {
                if writtenBuilder.TryGetValue(pair.Key, out var existing) {
                    writtenBuilder[pair.Key] = WrittenFieldNameDependency(
                        pair.Key,
                        pair.Value.WasWritten,
                        existing.Consumers.Union(pair.Value.Consumers)
                    )
                } else {
                    writtenBuilder[pair.Key] = pair.Value
                }
            }
            let nonNullBuilder = baseSnap.NonNullReturnQueries.ToBuilder()
            for pair in refreshedNonNullReturns {
                if nonNullBuilder.TryGetValue(pair.Key, out var existing) {
                    nonNullBuilder[pair.Key] = NonNullReturnDependency(pair.Value, existing.Consumers)
                }
            }
            for pair in deltaSnap.NonNullReturnQueries {
                if nonNullBuilder.TryGetValue(pair.Key, out var existing) {
                    nonNullBuilder[pair.Key] = NonNullReturnDependency(
                        pair.Value.ReturnsNonNull,
                        existing.Consumers.Union(pair.Value.Consumers)
                    )
                } else {
                    nonNullBuilder[pair.Key] = pair.Value
                }
            }
            return CallEffectDependencySnapshot(
                summariesBuilder.ToImmutable(),
                dependentsBuilder.ToImmutable(),
                structRefsBuilder.ToImmutable(),
                writtenBuilder.ToImmutable(),
                nonNullBuilder.ToImmutable()
            )
        }
    }

    internal init(
        summaries ImmutableDictionary[FunctionSymbol, CallEffectSlotSnapshot],
        dependents ImmutableDictionary[FunctionSymbol, ImmutableHashSet[FunctionSymbol]],
        structRefDependents ImmutableDictionary[StructSymbol, ImmutableArray[StructRefMemberDependency]],
        writtenFieldNameQueries ImmutableDictionary[string, WrittenFieldNameDependency],
        nonNullReturnQueries ImmutableDictionary[FunctionSymbol, NonNullReturnDependency]
    ) {
        Summaries = summaries
        Dependents = dependents
        StructRefDependents = structRefDependents
        WrittenFieldNameQueries = writtenFieldNameQueries
        NonNullReturnQueries = nonNullReturnQueries
    }

    internal prop Summaries ImmutableDictionary[FunctionSymbol, CallEffectSlotSnapshot] {
        get;
    }

    internal prop Dependents ImmutableDictionary[FunctionSymbol, ImmutableHashSet[FunctionSymbol]] {
        get;
    }

    internal prop StructRefDependents ImmutableDictionary[StructSymbol, ImmutableArray[StructRefMemberDependency]] {
        get;
    }

    internal prop WrittenFieldNameQueries ImmutableDictionary[string, WrittenFieldNameDependency] {
        get;
    }

    internal prop NonNullReturnQueries ImmutableDictionary[FunctionSymbol, NonNullReturnDependency] {
        get;
    }

    internal prop IsEmpty bool -> Summaries.IsEmpty &&
        Dependents.IsEmpty &&
        StructRefDependents.IsEmpty &&
        WrittenFieldNameQueries.IsEmpty &&
        NonNullReturnQueries.IsEmpty

    internal func Merge(
        refreshedSummaries Dictionary[FunctionSymbol, CallEffectSlotSnapshot],
        refreshedWrittenFields Dictionary[string, bool],
        refreshedNonNullReturns Dictionary[FunctionSymbol, bool],
        deltaRecorder CallEffectQueryRecorder
    ) CallEffectDependencySnapshot {
        if refreshedSummaries.Count == 0 &&
            refreshedWrittenFields.Count == 0 &&
            refreshedNonNullReturns.Count == 0 &&
            deltaRecorder.IsEmpty {
            return this
        }
        let deltaSnap = deltaRecorder.ToSnapshot()
        return MergeSnapshot(this, refreshedSummaries, refreshedWrittenFields, refreshedNonNullReturns, deltaSnap)
    }

    /// Carries forward dependency records for bodies reused from a previous program during a full-program
    /// pass, overlaid with freshly recorded queries from bodies bound in the full pass (#6426).
    internal func CarryForwardForReusedBodies(
        reusedFromBase HashSet[FunctionSymbol],
        fullPassRecorder CallEffectQueryRecorder
    ) CallEffectDependencySnapshot {
        let freshSnap = fullPassRecorder.ToSnapshot()
        if reusedFromBase.Count == 0 || IsEmpty {
            return freshSnap
        }
        let emptySums = Dictionary[FunctionSymbol, CallEffectSlotSnapshot](ReferenceEqualityComparer.Instance)
        let emptyWritten = Dictionary[string, bool](StringComparer.Ordinal)
        let emptyNonNull = Dictionary[FunctionSymbol, bool](ReferenceEqualityComparer.Instance)
        // Filter this snapshot down to edges whose consumers were reused (or transitive callee edges
        // reachable from reused consumers), then overlay freshSnap from all newly bound bodies.
        let keptDeps = ImmutableDictionary.CreateBuilder[FunctionSymbol, ImmutableHashSet[FunctionSymbol]](
            ReferenceEqualityComparer.Instance
        )
        let keptCallees = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
        for pair in Dependents {
            var builder ImmutableHashSet[FunctionSymbol].Builder? = nil
            var e = pair.Value.GetEnumerator()
            while e.MoveNext() {
                let dep = e.Current
                if reusedFromBase.Contains(dep) || Summaries.ContainsKey(dep) {
                    builder ??= ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                    builder.Add(dep)
                }
            }
            if builder != nil {
                keptDeps[pair.Key] = builder.ToImmutable()
                keptCallees.Add(pair.Key)
            }
        }
        let keptSums = ImmutableDictionary.CreateBuilder[FunctionSymbol, CallEffectSlotSnapshot](
            ReferenceEqualityComparer.Instance
        )
        for pair in Summaries {
            if keptCallees.Contains(pair.Key) || reusedFromBase.Contains(pair.Key) {
                keptSums[pair.Key] = pair.Value
            }
        }
        let keptStructRefs = ImmutableDictionary.CreateBuilder[StructSymbol, ImmutableArray[StructRefMemberDependency]](
            ReferenceEqualityComparer.Instance
        )
        for pair in StructRefDependents {
            let arr = ImmutableArray.CreateBuilder[StructRefMemberDependency]()
            for dep in pair.Value {
                var builder ImmutableHashSet[FunctionSymbol].Builder? = nil
                var e = dep.Consumers.GetEnumerator()
                while e.MoveNext() {
                    if reusedFromBase.Contains(e.Current) || Summaries.ContainsKey(e.Current) {
                        builder ??= ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                        builder.Add(e.Current)
                    }
                }
                if builder != nil {
                    arr.Add(StructRefMemberDependency(dep.MemberName, dep.RefTakingMembers, builder.ToImmutable()))
                }
            }
            if arr.Count > 0 {
                keptStructRefs[pair.Key] = arr.ToImmutable()
            }
        }
        let keptWritten = ImmutableDictionary.CreateBuilder[string, WrittenFieldNameDependency](StringComparer.Ordinal)
        for pair in WrittenFieldNameQueries {
            var builder ImmutableHashSet[FunctionSymbol].Builder? = nil
            var e = pair.Value.Consumers.GetEnumerator()
            while e.MoveNext() {
                if reusedFromBase.Contains(e.Current) || Summaries.ContainsKey(e.Current) {
                    builder ??= ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                    builder.Add(e.Current)
                }
            }
            if builder != nil {
                keptWritten[pair.Key] = WrittenFieldNameDependency(
                    pair.Key,
                    pair.Value.WasWritten,
                    builder.ToImmutable()
                )
            }
        }
        let keptNonNull = ImmutableDictionary.CreateBuilder[FunctionSymbol, NonNullReturnDependency](
            ReferenceEqualityComparer.Instance
        )
        for pair in NonNullReturnQueries {
            var builder ImmutableHashSet[FunctionSymbol].Builder? = nil
            var e = pair.Value.Consumers.GetEnumerator()
            while e.MoveNext() {
                if reusedFromBase.Contains(e.Current) {
                    builder ??= ImmutableHashSet.CreateBuilder[FunctionSymbol](ReferenceEqualityComparer.Instance)
                    builder.Add(e.Current)
                }
            }
            if builder != nil {
                keptNonNull[pair.Key] = NonNullReturnDependency(pair.Value.ReturnsNonNull, builder.ToImmutable())
            }
        }
        let carried = CallEffectDependencySnapshot(
            keptSums.ToImmutable(),
            keptDeps.ToImmutable(),
            keptStructRefs.ToImmutable(),
            keptWritten.ToImmutable(),
            keptNonNull.ToImmutable()
        )
        return MergeSnapshot(carried, emptySums, emptyWritten, emptyNonNull, freshSnap)
    }
}

/// Thread-safe recorder of call-effect summaries and reverse caller edges during one bind pass (#6426).
internal sealed class CallEffectQueryRecorder {
    private let gate object = System.Object()
    private let summaries Dictionary[FunctionSymbol, CallEffectSlotSnapshot] = Dictionary[
        FunctionSymbol,
        CallEffectSlotSnapshot
    ](ReferenceEqualityComparer.Instance)
    private let dependents Dictionary[FunctionSymbol, HashSet[FunctionSymbol]] = Dictionary[
        FunctionSymbol,
        HashSet[FunctionSymbol]
    ](ReferenceEqualityComparer.Instance)
    private let structRefs Dictionary[
        StructSymbol,
        Dictionary[string, (RefTakers ImmutableHashSet[FunctionSymbol], Consumers HashSet[FunctionSymbol])]
    ] = Dictionary[
        StructSymbol,
        Dictionary[string, (RefTakers ImmutableHashSet[FunctionSymbol], Consumers HashSet[FunctionSymbol])]
    ](ReferenceEqualityComparer.Instance)
    private let writtenFields Dictionary[string, (WasWritten bool, Consumers HashSet[FunctionSymbol])] = Dictionary[
        string,
        (WasWritten bool, Consumers HashSet[FunctionSymbol])
    ](StringComparer.Ordinal)
    private let nonNullReturns Dictionary[
        FunctionSymbol,
        (ReturnsNonNull bool, Consumers HashSet[FunctionSymbol])
    ] = Dictionary[FunctionSymbol, (ReturnsNonNull bool, Consumers HashSet[FunctionSymbol])](
        ReferenceEqualityComparer.Instance
    )
    private let reusedFromBase HashSet[FunctionSymbol] = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
    private var hasUncapturedReuse bool

    internal prop IsEmpty bool {
        get {
            lock gate {
                return summaries.Count == 0 &&
                    dependents.Count == 0 &&
                    structRefs.Count == 0 &&
                    writtenFields.Count == 0 &&
                    nonNullReturns.Count == 0
            }
        }
    }

    internal prop HasUncapturedReuse bool {
        get {
            lock gate {
                return hasUncapturedReuse
            }
        }
    }

    internal func RecordReusedFromBase(member FunctionSymbol) {
        lock gate {
            reusedFromBase.Add(member)
        }
    }

    internal func MarkUncapturedReuse() {
        lock gate {
            hasUncapturedReuse = true
        }
    }

    internal func CopyReusedFromBase() HashSet[FunctionSymbol] {
        lock gate {
            return HashSet[FunctionSymbol](reusedFromBase, ReferenceEqualityComparer.Instance)
        }
    }

    internal func RecordSummary(
        callee FunctionSymbol,
        includeOverrides bool,
        rootTakesSequence bool,
        summary CallEffectSummary
    ) {
        let key = callee.OriginalDefinition ?? callee
        lock gate {
            let current = if summaries.TryGetValue(key, out var existing) {
                existing
            } else {
                CallEffectSlotSnapshot(nil, nil, nil, nil)
            }
            summaries[key] = current.WithSlot(includeOverrides, rootTakesSequence, summary)
        }
    }

    internal func RecordDependent(callee FunctionSymbol, dependent FunctionSymbol) {
        let key = callee.OriginalDefinition ?? callee
        let depKey = dependent.OriginalDefinition ?? dependent
        if object.ReferenceEquals(key, depKey) {
            return
        }
        lock gate {
            if !dependents.TryGetValue(key, out var set) {
                set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                dependents.Add(key, set)
            }
            set.Add(depKey)
        }
    }

    internal func RecordStructRefDependent(
        owner StructSymbol,
        memberName string,
        refTakingMembers ImmutableHashSet[FunctionSymbol],
        consumer FunctionSymbol
    ) {
        let consumerKey = consumer.OriginalDefinition ?? consumer
        lock gate {
            if !structRefs.TryGetValue(owner, out var byMember) {
                byMember = Dictionary[
                    string,
                    (RefTakers ImmutableHashSet[FunctionSymbol], Consumers HashSet[FunctionSymbol])
                ](StringComparer.Ordinal)
                structRefs.Add(owner, byMember)
            }
            if byMember.TryGetValue(memberName, out var entry) {
                entry.Consumers.Add(consumerKey)
                byMember[memberName] = (refTakingMembers, entry.Consumers)
            } else {
                let set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                set.Add(consumerKey)
                byMember.Add(memberName, (refTakingMembers, set))
            }
        }
    }

    internal func RecordWrittenFieldNameQuery(fieldName string, wasWritten bool, consumer FunctionSymbol) {
        let consumerKey = consumer.OriginalDefinition ?? consumer
        lock gate {
            if writtenFields.TryGetValue(fieldName, out var entry) {
                entry.Consumers.Add(consumerKey)
                writtenFields[fieldName] = (wasWritten, entry.Consumers)
            } else {
                let set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                set.Add(consumerKey)
                writtenFields.Add(fieldName, (wasWritten, set))
            }
        }
    }

    internal func RecordNonNullReturnQuery(callee FunctionSymbol, returnsNonNull bool, consumer FunctionSymbol) {
        let key = callee.OriginalDefinition ?? callee
        let consumerKey = consumer.OriginalDefinition ?? consumer
        if object.ReferenceEquals(key, consumerKey) {
            return
        }
        lock gate {
            if nonNullReturns.TryGetValue(key, out var entry) {
                entry.Consumers.Add(consumerKey)
                nonNullReturns[key] = (returnsNonNull, entry.Consumers)
            } else {
                let set = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
                set.Add(consumerKey)
                nonNullReturns.Add(key, (returnsNonNull, set))
            }
        }
    }

    internal func ToSnapshot() CallEffectDependencySnapshot {
        lock gate {
            if summaries.Count == 0 &&
                dependents.Count == 0 &&
                structRefs.Count == 0 &&
                writtenFields.Count == 0 &&
                nonNullReturns.Count == 0 {
                return CallEffectDependencySnapshot.Empty
            }
            let sumBuilder = ImmutableDictionary.CreateBuilder[FunctionSymbol, CallEffectSlotSnapshot](
                ReferenceEqualityComparer.Instance
            )
            for pair in summaries {
                sumBuilder[pair.Key] = pair.Value
            }
            let depBuilder = ImmutableDictionary.CreateBuilder[FunctionSymbol, ImmutableHashSet[FunctionSymbol]](
                ReferenceEqualityComparer.Instance
            )
            for pair in dependents {
                depBuilder[pair.Key] = ImmutableHashSet.CreateRange[FunctionSymbol](
                    ReferenceEqualityComparer.Instance,
                    pair.Value
                )
            }
            let refBuilder = ImmutableDictionary.CreateBuilder[StructSymbol, ImmutableArray[StructRefMemberDependency]](
                ReferenceEqualityComparer.Instance
            )
            for pair in structRefs {
                let arr = ImmutableArray.CreateBuilder[StructRefMemberDependency](pair.Value.Count)
                for kv in pair.Value {
                    arr.Add(
                        StructRefMemberDependency(
                            kv.Key,
                            kv.Value.RefTakers,
                            ImmutableHashSet.CreateRange[FunctionSymbol](
                                ReferenceEqualityComparer.Instance,
                                kv.Value.Consumers
                            )
                        )
                    )
                }
                refBuilder[pair.Key] = arr.MoveToImmutable()
            }
            let writtenBuilder = ImmutableDictionary.CreateBuilder[string, WrittenFieldNameDependency](
                StringComparer.Ordinal
            )
            for pair in writtenFields {
                writtenBuilder[pair.Key] = WrittenFieldNameDependency(
                    pair.Key,
                    pair.Value.WasWritten,
                    ImmutableHashSet.CreateRange[FunctionSymbol](
                        ReferenceEqualityComparer.Instance,
                        pair.Value.Consumers
                    )
                )
            }
            let nonNullBuilder = ImmutableDictionary.CreateBuilder[FunctionSymbol, NonNullReturnDependency](
                ReferenceEqualityComparer.Instance
            )
            for pair in nonNullReturns {
                nonNullBuilder[pair.Key] = NonNullReturnDependency(
                    pair.Value.ReturnsNonNull,
                    ImmutableHashSet.CreateRange[FunctionSymbol](
                        ReferenceEqualityComparer.Instance,
                        pair.Value.Consumers
                    )
                )
            }
            return CallEffectDependencySnapshot(
                sumBuilder.ToImmutable(),
                depBuilder.ToImmutable(),
                refBuilder.ToImmutable(),
                writtenBuilder.ToImmutable(),
                nonNullBuilder.ToImmutable()
            )
        }
    }
}

/// Tracks reused and rebound member body counts for an incremental bind (#6269, #6270).
internal class ForkBodyReuseCounter {
    private var reused int32
    private var rebound int32

    internal prop ReusedCount int32 -> System.Threading.Volatile.Read(&reused)

    internal prop ReboundCount int32 -> System.Threading.Volatile.Read(&rebound)

    internal func IncrementReused() {
        System.Threading.Interlocked.Increment(&reused)
    }

    internal func AddReused(count int32) {
        if count > 0 {
            System.Threading.Interlocked.Add(&reused, count)
        }
    }

    internal func IncrementRebound() {
        System.Threading.Interlocked.Increment(&rebound)
    }

    internal func AddRebound(count int32) {
        if count > 0 {
            System.Threading.Interlocked.Add(&rebound, count)
        }
    }
}

/// Options for incremental member-body binding in (cref:Binder.BindProgram) (ADR-0212 slice S8, issue #5312).
/// @param Cache The optional per-project bound-body cache.
/// @param DirtyTrees The freshly-parsed syntax trees whose member bodies must be re-bound from scratch.
/// @param BaseProgram The immutable bound program of the base compilation for read-only fork reuse (#6269).
/// @param DirtyMembers Specific member symbols outside dirty trees that must be re-bound (#6270).
/// @param IsFork True when binding a non-retiring fork that must not mutate base symbols or caches.
/// @param ReuseCounter Optional counter tracking reused and rebound member bodies.
/// @param IsBodyOnlyDelta True when declarations are unchanged and delta body binding may run (#6426).
/// @param DirtyMembersOnly True when only [`DirtyMembers`](paramref) need rebinding, ignoring [`DirtyTrees`](paramref) (#6426).
/// @param RelocatedBodyDiagnostics Cached diagnostics of unchanged members whose spans shifted cleanly (#6442).
internal data struct BodyBindingOptions(
    Cache BoundBodyCache?,
    DirtyTrees ImmutableHashSet[SyntaxTree]?,
    BaseProgram BoundProgram? = nil,
    DirtyMembers ImmutableHashSet[FunctionSymbol]? = nil,
    IsFork bool = false,
    ReuseCounter ForkBodyReuseCounter? = nil,
    IsBodyOnlyDelta bool = false,
    DirtyMembersOnly bool = false,
    RelocatedBodyDiagnostics ImmutableArray[RelocatedMemberDiagnostics] = default(
        ImmutableArray[RelocatedMemberDiagnostics]
    ),
    EnableTrimAnalyzer bool = false,
    EnableAotAnalyzer bool = false,
    EnableSingleFileAnalyzer bool = false,
    SeverityOptions DiagnosticSeverityOptions? = nil,
    DiagnosticSuppressions DiagnosticSuppressionMap? = nil,
    AssemblyAttributes ImmutableArray[BoundAttribute] = default(ImmutableArray[BoundAttribute]),
    ModuleAttributes ImmutableArray[BoundAttribute] = default(ImmutableArray[BoundAttribute])
) {
    func IsDirty(tree SyntaxTree?) bool -> !DirtyMembersOnly &&
        DirtyTrees != nil &&
        tree != nil &&
        DirtyTrees.Contains(tree)

    func IsDirty(tree SyntaxTree?, member FunctionSymbol?) bool -> IsDirty(tree) ||
        (DirtyMembers != nil && member != nil && DirtyMembers.Contains(member))
}
