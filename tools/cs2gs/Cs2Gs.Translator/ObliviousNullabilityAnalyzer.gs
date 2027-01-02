// <copyright file="ObliviousNullabilityAnalyzer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Runtime.CompilerServices
import System.Threading

/// Issue #6730: the flow position through which a read hands its value to a slot.
/// (cref:ObliviousNullabilityAnalyzer) classifies every position through one
/// argument -> parameter contract; a position it does not model is a fixed sink.
internal enum NullFlowPosition {
    Argument = 0,
    ExpandedParamsElement = 1,
    ConversionOperand = 2,
    OperatorOperand = 3,
    ExtensionReceiver = 4,
    Return = 5,
    AssignmentTarget = 6,
    Initializer = 7,
    Unmodelled = 8
}

/// Issue #6730: what a null-argument read proves. There is no neutral state: a read that is
/// not proved `Safe`, and does not forward to a widening `Slot`, is a `Fixed` sink that both
/// blocks widening and pins its hierarchy.
internal enum NullArgumentReadKind {
    Safe = 0,
    Slot = 1,
    Fixed = 2
}

/// Issue #2113: a whole-program, symbol-keyed null-TAINT analysis for a
/// nullable-<em>oblivious</em> compilation (one whose
/// (cref:CSharpCompilationOptions.NullableContextOptions) is
/// (cref:NullableContextOptions.Disable)).
///
/// In oblivious C# Roslyn reports every reference type as
/// `NullableAnnotation.None` with no flow state, so the translator
/// cannot tell a "definitely non-null" declaration apart from a "maybe null"
/// one (`NullableAnnotation.None` with no flow state). Mapping every
/// oblivious reference `T` to a non-null G# `T` then collides
/// with the `T?` values cs2gs legitimately introduces (`?.`, `= null` defaults,
/// nullable-returning BCL members), producing a cluster of GS0154/0155/0156
/// "T? vs T" errors. Mapping every oblivious reference to `T?` instead over-
/// promotes and forces a use-site explosion of `!!` assertions and idiomatic
/// non-null decls become nullable.
///
/// This analyzer instead decides, per reference-type declaration symbol S
/// (field / auto-property / parameter / method-return / local), whether S is
/// null-TAINTED. A tainted S is rendered `T?`; an untainted S stays non-null
/// `T` (the idiomatic default). Taint is seeded from direct null evidence
/// (== null, = null, ??=, is null, `?.`, `= null|default` initializers,
/// nullable-returning BCL members, and `return null` paths) and then propagated
/// to a fixpoint along assignment / initializer / return edges: if S is
/// assigned/initialized/returned a value that reads a tainted symbol or calls a
/// tainted method's return, S becomes tainted too.
///
/// The whole result is keyed on the declaration's (cref:ISymbol) and is
/// consulted at declaration and corresponding value-sink sites (see
/// `CSharpToGSharpTranslator.DeclarationVisitor.IsPromotedToNullableReference`
/// and the method-return path). Tuple positions use their own declaration's
/// annotation and writable contract, including oblivious islands in enabled
/// projects; explicitly non-null leaves and frozen metadata stay unchanged.
internal shared class ObliviousNullabilityAnalyzer {
    // Flow the captured domain through existing recursive readers without duplicating nullability rules.
    private let CurrentAnalysis AsyncLocal[AnalysisScope?] = AsyncLocal[AnalysisScope?]()
    private let AnalysisScopes ConditionalWeakTable[object, AnalysisScope] = ConditionalWeakTable[
        object,
        AnalysisScope
    ]()
    private let DirectAnalysisScopes ConditionalWeakTable[
        Compilation,
        ConditionalWeakTable[object, AnalysisPublication]
    ] =
    ConditionalWeakTable[Compilation, ConditionalWeakTable[object, AnalysisPublication]]()
    private let UnboundAnalysisScopes ConditionalWeakTable[object, AnalysisPublication] =
    ConditionalWeakTable[object, AnalysisPublication]()
    private let DefaultAnalysisIdentity object = System.Object()
    private let AnalysisDomains ConditionalWeakTable[Compilation, List[WeakReference[AnalysisDomain]]] =
    ConditionalWeakTable[Compilation, List[WeakReference[AnalysisDomain]]]()

    private class AnalysisScope {
        init(
            identity object,
            sources IEnumerable[CSharpCompilation],
            first object?,
            second object?,
            special object? = nil,
            suppliedModel SemanticModel? = nil
        ) {
            this.Identity = identity
            this.SourceCompilations = sources.Distinct().ToImmutableArray()
            this.SourceNames = this
                .SourceCompilations
                .Select((source CSharpCompilation) -> source.Assembly.Identity.GetDisplayName())
                .Distinct(StringComparer.Ordinal)
                .ToImmutableArray()
            this.FirstCatalog = first
            this.SecondCatalog = second
            this.Special = special
            this.SuppliedModel = suppliedModel
        }
        let Identity object
        let SourceCompilations IReadOnlyList[CSharpCompilation]
        let SourceNames IReadOnlyList[string]
        let FirstCatalog object?
        let SecondCatalog object?
        let Special object?
        let SuppliedModel SemanticModel?
        private let domains ConditionalWeakTable[Compilation, AnalysisDomain] =
        ConditionalWeakTable[Compilation, AnalysisDomain]()

        func CacheIdentity(compilation Compilation) object -> this.domains.GetValue(
            compilation,
            (current Compilation) -> SharedAnalysisDomain(current, this)
        )
    }

    private class AnalysisDomain {
        init(sources SourceAssemblySet, special object?) {
            this.Sources = sources
            this.Special = special
        }
        let Sources SourceAssemblySet
        let Special object?
    }

    private func SharedAnalysisDomain(compilation Compilation, catalogScope AnalysisScope) AnalysisDomain {
        // Only source classifications reachable through this compilation affect its cached analysis.
        let sources = SourceAssemblySet(compilation, catalogScope.SourceNames)
        let pending = Queue[CSharpCompilation](sources.Compilations.Values)
        while pending.Count != 0 {
            let dependencies = SourceAssemblySet(pending.Dequeue(), catalogScope.SourceNames)
            sources.Names.UnionWith(dependencies.Names)
            for dependency in dependencies.Compilations {
                if sources.Compilations.TryAdd(dependency.Key, dependency.Value) {
                    pending.Enqueue(dependency.Value)
                }
            }
        }
        let domains = AnalysisDomains.GetOrCreateValue(compilation)
        lock domains {
            for var index = domains.Count - 1; index >= 0; index-- {
                if !domains[index].TryGetTarget(out var existing) {
                    domains.RemoveAt(index)
                } else if object.ReferenceEquals(existing.Special, catalogScope.Special) &&
                    existing.Sources.Names.SetEquals(sources.Names) &&
                    existing.Sources.Compilations.Count == sources.Compilations.Count &&
                    sources.Compilations.All(
                        (item KeyValuePair[AssemblyIdentity, CSharpCompilation]) ->
                        existing.Sources.Compilations.TryGetValue(item.Key, out var owner) &&
                            object.ReferenceEquals(owner, item.Value)
                    ) {
                    return existing
                }
            }
            let domain = AnalysisDomain(sources, catalogScope.Special)
            domains.Add(WeakReference[AnalysisDomain](domain))
            return domain
        }
    }

    private class RestoreAnalysis : IDisposable {
        private let previous AnalysisScope?
        init(previous AnalysisScope?) {
            this.previous = previous
        }

        func Dispose() {
            CurrentAnalysis.Value = this.previous
        }
    }

    private class NoOpAnalysis : IDisposable {
        func Dispose() { }
        shared {
            let Instance NoOpAnalysis = NoOpAnalysis()
        }
    }

    private class AnalysisPublication {
        var Catalog IReadOnlyList[CSharpCompilation]?
        var Analysis AnalysisScope?
        let Models ConditionalWeakTable[object, AnalysisPublication] =
        ConditionalWeakTable[object, AnalysisPublication]()
    }

    internal class ScopedCompilationCache[T class] {
        private let scopes ConditionalWeakTable[object, ConditionalWeakTable[Compilation, T]] =
        ConditionalWeakTable[object, ConditionalWeakTable[Compilation, T]]()
        private func Table(compilation Compilation) ConditionalWeakTable[Compilation, T] ->
        this.scopes.GetOrCreateValue(
            (CurrentAnalysis.Value ?? DefaultAnalysisScope(compilation)).CacheIdentity(compilation)
        )

        func GetValue(compilation Compilation, factory Func[Compilation, T]) T ->
        this.Table(compilation).GetValue(compilation, (current Compilation) -> factory(current))

        func TryGetValue(compilation Compilation, out result T?) bool -> this
            .Table(compilation)
            .TryGetValue(compilation, out result)

        func Remove(compilation Compilation) bool -> this.Table(compilation).Remove(compilation)
    }

    internal prop ScopedSemanticModel SemanticModel? -> CurrentAnalysis.Value?.SuppliedModel

    private func DefaultAnalysisScope(compilation Compilation) AnalysisScope -> AnalysisScopes.GetValue(
        compilation,
        (key object) -> AnalysisScope(
            key,
            if compilation is CSharpCompilation source {
                []CSharpCompilation{source}
            } else {
                Array.Empty[CSharpCompilation]()
            },
            nil,
            nil
        )
    )

    internal func UseCatalogScope(context TranslationContext) IDisposable {
        let prior = CurrentAnalysis.Value
        let identity = context.CatalogIdentity
        if prior != nil && object.ReferenceEquals(prior.Identity, identity) {
            return NoOpAnalysis.Instance
        }
        let selected = AnalysisScopes.GetValue(
            identity,
            (key object) -> AnalysisScope(
                key,
                []CSharpCompilation{context.RootCompilation}
                    .Concat(context.RepositoryCompilations ?? Array.Empty[CSharpCompilation]())
                    .Concat(context.SiblingCompilations ?? Array.Empty[CSharpCompilation]()),
                context.RepositoryCompilations,
                context.SiblingCompilations,
                if context.HasNonstandardSemanticModel { identity } else { nil },
                context.SuppliedNonstandardModel
            )
        )
        CurrentAnalysis.Value = selected
        return RestoreAnalysis(prior)
    }

    private func UseCatalogScope(compilation Compilation?, catalog IReadOnlyList[CSharpCompilation]?) IDisposable {
        let prior = CurrentAnalysis.Value
        if prior != nil &&
            (
                catalog == nil ||
                    object.ReferenceEquals(prior.FirstCatalog, catalog) ||
                    object.ReferenceEquals(prior.SecondCatalog, catalog)
            ) {
            return NoOpAnalysis.Instance
        }
        if catalog == nil && compilation is CSharpCompilation own {
            CurrentAnalysis.Value = DefaultAnalysisScope(own)
            return RestoreAnalysis(prior)
        }
        let scopes = if compilation == nil {
            UnboundAnalysisScopes
        } else {
            DirectAnalysisScopes.GetOrCreateValue(compilation)
        }
        let identity = if catalog == nil { DefaultAnalysisIdentity } else { cast[object](catalog) }
        var publication = scopes.GetOrCreateValue(identity)
        if prior?.Special is {} special {
            publication = publication.Models.GetOrCreateValue(special)
        }
        var selected AnalysisScope
        lock publication {
            if publication.Analysis == nil || !SameCatalog(publication.Catalog, catalog) {
                let snapshot IReadOnlyList[CSharpCompilation]? = if catalog == nil {
                    nil
                } else {
                    catalog.ToImmutableArray()
                }
                let analysis = AnalysisScope(
                    System.Object(),
                    (
                        if compilation is CSharpCompilation source {
                            []CSharpCompilation{source}
                        } else {
                            Array.Empty[CSharpCompilation]()
                        }
                    ).Concat(snapshot ?? Array.Empty[CSharpCompilation]()),
                    catalog,
                    nil,
                    prior?.Special,
                    prior?.SuppliedModel
                )
                publication.Catalog = snapshot
                publication.Analysis = analysis
            }
            selected = publication.Analysis ?? throw InvalidOperationException("analysis catalog was not captured")
        }
        CurrentAnalysis.Value = selected
        return RestoreAnalysis(prior)
    }

    private func SameCatalog(left IReadOnlyList[CSharpCompilation]?, right IReadOnlyList[CSharpCompilation]?) bool {
        if (left?.Count ?? 0) != (right?.Count ?? 0) {
            return false
        }
        for var index = 0; index < (left?.Count ?? 0); index++ {
            if !object.ReferenceEquals(left!![index], right!![index]) {
                return false
            }
        }
        return true
    }

    // Which source expressions a transitive return/forwarding edge follows.
    private enum SourceScope {
        AllSources,
        CallsOnly,
        CallsAndNonPropertyDeclarations
    }

    private enum ScalarFlowPosition {
        Value,
        AwaitedResult
    }

    private struct TupleElementKey {
        init(symbol ISymbol?, path string) {
            this.ContractSymbol = symbol
            this.ContractPath = path
            let (owner, projectedPath) = ObliviousNullabilityAnalyzer.ProjectTupleContractPosition(symbol, path)
            this.Symbol = if owner is INamedTypeSymbol named {
                cast[ISymbol](ObliviousNullabilityAnalyzer.NormalizeContractTupleNames(named))
            } else {
                ObliviousNullabilityAnalyzer.Canonical(owner)
            }
            this.Path = projectedPath
        }

        prop Symbol ISymbol? {
            get;
        }

        prop Path string {
            get;
        }

        prop ContractSymbol ISymbol? {
            get;
        }

        prop ContractPath string {
            get;
        }
    }

    private struct ScalarQuery {
        init(compilation CSharpCompilation?, symbol ISymbol?) {
            this.Compilation = compilation
            this.Symbol = ObliviousNullabilityAnalyzer.Canonical(symbol)
        }

        prop Compilation CSharpCompilation? {
            get;
        }

        prop Symbol ISymbol? {
            get;
        }
    }

    private struct TupleElementQuery {
        init(compilation CSharpCompilation?, key TupleElementKey) {
            this.Compilation = compilation
            this.Key = key
        }

        prop Compilation CSharpCompilation? {
            get;
        }

        prop Key TupleElementKey {
            get;
        }
    }

    private class TupleElementKeyComparer : IEqualityComparer[TupleElementKey] {
        func Equals(x TupleElementKey, y TupleElementKey) bool -> SymbolEqualityComparer.Default.Equals(
            x.Symbol,
            y.Symbol
        ) &&
            string.Equals(x.Path, y.Path, StringComparison.Ordinal)

        func GetHashCode(obj TupleElementKey) int32 {
            let symbolHash = if obj.Symbol == nil { 0 } else { SymbolEqualityComparer.Default.GetHashCode(obj.Symbol) }
            return HashCode.Combine(symbolHash, obj.Path)
        }

        shared {
            private let _instance TupleElementKeyComparer = TupleElementKeyComparer()

            prop Instance TupleElementKeyComparer {
                get {
                    return _instance
                }
            }
        }
    }

    private class TupleContractKeyComparer : IEqualityComparer[TupleElementKey] {
        func Equals(x TupleElementKey, y TupleElementKey) bool -> SymbolEqualityComparer.IncludeNullability.Equals(
            Owner(x),
            Owner(y)
        ) &&
            string.Equals(x.ContractPath, y.ContractPath, StringComparison.Ordinal)

        func GetHashCode(obj TupleElementKey) int32 {
            let owner ISymbol? = Owner(obj)
            return HashCode.Combine(
                if owner == nil { 0 } else { SymbolEqualityComparer.IncludeNullability.GetHashCode(owner) },
                obj.ContractPath
            )
        }

        shared {
            private let _instance2 TupleContractKeyComparer = TupleContractKeyComparer()

            prop Instance TupleContractKeyComparer {
                get {
                    return _instance2
                }
            }

            private func Owner(key TupleElementKey) ISymbol? -> if ObliviousNullabilityAnalyzer.OwningMember(
                key.ContractSymbol
            ) is INamedTypeSymbol named {
                cast[ISymbol](ObliviousNullabilityAnalyzer.NormalizeContractTupleNames(named))
            } else {
                ObliviousNullabilityAnalyzer.OwningMember(key.ContractSymbol)
            }
        }
    }

    private class ScalarQueryComparer : IEqualityComparer[ScalarQuery] {
        func Equals(x ScalarQuery, y ScalarQuery) bool -> object.ReferenceEquals(x.Compilation, y.Compilation) &&
            SymbolEqualityComparer.Default.Equals(x.Symbol, y.Symbol)

        func GetHashCode(obj ScalarQuery) int32 {
            let symbolHash = if obj.Symbol == nil { 0 } else { SymbolEqualityComparer.Default.GetHashCode(obj.Symbol) }
            return HashCode.Combine(RuntimeHelpers.GetHashCode(obj.Compilation), symbolHash)
        }

        shared {
            private let _instance3 ScalarQueryComparer = ScalarQueryComparer()

            prop Instance ScalarQueryComparer {
                get {
                    return _instance3
                }
            }
        }
    }

    private class TupleElementQueryComparer : IEqualityComparer[TupleElementQuery] {
        private let keys IEqualityComparer[TupleElementKey]

        private init(keys IEqualityComparer[TupleElementKey]) {
            this.keys = keys
        }

        func Equals(x TupleElementQuery, y TupleElementQuery) bool -> object.ReferenceEquals(
            x.Compilation,
            y.Compilation
        ) &&
            this.keys.Equals(x.Key, y.Key)

        func GetHashCode(obj TupleElementQuery) int32 -> HashCode.Combine(
            RuntimeHelpers.GetHashCode(obj.Compilation),
            this.keys.GetHashCode(obj.Key)
        )

        shared {
            private let _instance4 TupleElementQueryComparer = TupleElementQueryComparer(
                TupleElementKeyComparer.Instance
            )

            prop Instance TupleElementQueryComparer {
                get {
                    return _instance4
                }
            }

            private let _contractInstance TupleElementQueryComparer = TupleElementQueryComparer(
                TupleContractKeyComparer.Instance
            )

            prop ContractInstance TupleElementQueryComparer {
                get {
                    return _contractInstance
                }
            }
        }
    }

    private class TaintResult {
        init(
            tainted HashSet[ISymbol],
            tupleTainted HashSet[TupleElementKey],
            fixedTupleContracts HashSet[TupleElementKey],
            tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)],
            tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
            tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
            scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
            delegateReturnEdges List[(Target ISymbol, Source ISymbol)],
            paramsElementTainted HashSet[string],
            paramsElementEdges List[(Target string, Source ISymbol)]
        ) {
            this.Tainted = tainted
            this.TupleTainted = tupleTainted
            this.FixedTupleContracts = fixedTupleContracts
            this.TupleContractEdges = tupleContractEdges
            this.TupleEdges = tupleEdges
            this.TupleScalarEdges = tupleScalarEdges
            this.ScalarTupleEdges = scalarTupleEdges
            this.DelegateReturnEdges = delegateReturnEdges
            this.ParamsElementTainted = paramsElementTainted
            this.ParamsElementEdges = paramsElementEdges
            let contractByTarget = Dictionary[TupleElementKey, List[TupleElementKey]](TupleContractKeyComparer.Instance)
            for (target, source) in tupleContractEdges {
                if !contractByTarget.TryGetValue(target, out var sources) {
                    sources = List[TupleElementKey]()
                    contractByTarget.Add(target, sources)
                }
                sources.Add(source)
            }
            this.TupleContractEdgesByTarget = contractByTarget
            let tupleByTarget = Dictionary[TupleElementKey, List[TupleElementKey]](TupleElementKeyComparer.Instance)
            for (target, source) in tupleEdges {
                if !tupleByTarget.TryGetValue(target, out var sources) {
                    sources = List[TupleElementKey]()
                    tupleByTarget.Add(target, sources)
                }
                sources.Add(source)
            }
            this.TupleEdgesByTarget = tupleByTarget
            let tupleScalarByTarget = Dictionary[TupleElementKey, List[ISymbol]](TupleElementKeyComparer.Instance)
            for (target, source) in tupleScalarEdges {
                if !tupleScalarByTarget.TryGetValue(target, out var sources) {
                    sources = List[ISymbol]()
                    tupleScalarByTarget.Add(target, sources)
                }
                sources.Add(source)
            }
            this.TupleScalarEdgesByTarget = tupleScalarByTarget
            let scalarTupleByTarget = Dictionary[ISymbol, List[TupleElementKey]](SymbolEqualityComparer.Default)
            for (target, source) in scalarTupleEdges {
                if !scalarTupleByTarget.TryGetValue(target, out var sources) {
                    sources = List[TupleElementKey]()
                    scalarTupleByTarget.Add(target, sources)
                }
                sources.Add(source)
            }
            this.ScalarTupleEdgesByTarget = scalarTupleByTarget
            let delegateByTarget = Dictionary[ISymbol, List[ISymbol]](SymbolEqualityComparer.Default)
            for (target, source) in delegateReturnEdges {
                if !delegateByTarget.TryGetValue(target, out var sources) {
                    sources = List[ISymbol]()
                    delegateByTarget.Add(target, sources)
                }
                sources.Add(source)
            }
            this.DelegateReturnEdgesByTarget = delegateByTarget
        }

        prop Tainted HashSet[ISymbol] {
            get;
        }

        prop TupleTainted HashSet[TupleElementKey] {
            get;
        }

        prop FixedTupleContracts HashSet[TupleElementKey] {
            get;
        }

        prop TupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)] {
            get;
        }

        prop TupleContractEdgesByTarget Dictionary[TupleElementKey, List[TupleElementKey]] {
            get;
        }

        prop TupleEdges List[(Target TupleElementKey, Source TupleElementKey)] {
            get;
        }

        prop TupleEdgesByTarget Dictionary[TupleElementKey, List[TupleElementKey]] {
            get;
        }

        prop TupleScalarEdges List[(Target TupleElementKey, Source ISymbol)] {
            get;
        }

        prop TupleScalarEdgesByTarget Dictionary[TupleElementKey, List[ISymbol]] {
            get;
        }

        prop ScalarTupleEdges List[(Target ISymbol, Source TupleElementKey)] {
            get;
        }

        prop ScalarTupleEdgesByTarget Dictionary[ISymbol, List[TupleElementKey]] {
            get;
        }

        prop DelegateReturnEdges List[(Target ISymbol, Source ISymbol)] {
            get;
        }

        prop DelegateReturnEdgesByTarget Dictionary[ISymbol, List[ISymbol]] {
            get;
        }

        prop ParamsElementTainted HashSet[string] {
            get;
        }

        prop ParamsElementEdges List[(Target string, Source ISymbol)] {
            get;
        }
    }

    // Issue #5508: one compilation's null-ARGUMENT evidence. `Seeds` are the
    // declaration keys some call passes a `null` / `null!` literal into;
    // `Incoming` maps a declaration key to the keys of the PARAMETERS whose
    // value it receives unchanged (`Parent = parent`, `base(header, parent)`).
    // A params key describes its expanded element, not the collection instance.
    // `Forwarding` is filled on first request (see `EnsureForwardingEdges`).
    private class NullArgumentGraph {
        init(owner Compilation, seeds HashSet[string]) {
            this.Owner = owner
            this.Seeds = seeds
            this.WriteSeeds = HashSet[string](StringComparer.Ordinal)
            this.LiteralPropertyWrites = HashSet[string](StringComparer.Ordinal)
            this.NullableHierarchySeeds = HashSet[string](StringComparer.Ordinal)
            this.Incoming = Dictionary[string, List[string]](StringComparer.Ordinal)
            this.Symbols = Dictionary[string, ISymbol](StringComparer.Ordinal)
            this.UnsafeIncoming = HashSet[string](StringComparer.Ordinal)
            this.NullLeafContracts = Dictionary[SyntaxNode, ITypeSymbol]()
        }

        prop UnsafeIncoming HashSet[string] {
            get;
        }

        // Issue #6687: each typed null leaf that a container value accepts, with the
        // storage it fills. The emitter lowers the leaf with that storage's contract.
        prop NullLeafContracts Dictionary[SyntaxNode, ITypeSymbol] {
            get;
        }

        // Issue #5574: the declaration each seed and edge key stands for, so the
        // run can find the reads of a declaration it is about to widen.
        prop Symbols Dictionary[string, ISymbol] {
            get;
        }

        // Issue #5574: the run-wide answer this graph took part in (see
        // `NullArgumentRunFor`).
        prop Run NullArgumentRun? {
            get;
            set;
        }

        prop Owner Compilation {
            get;
        }

        prop Seeds HashSet[string] {
            get;
        }

        prop WriteSeeds HashSet[string] {
            get;
        }

        prop LiteralPropertyWrites HashSet[string] {
            get;
        }

        prop NullableHierarchySeeds HashSet[string] {
            get;
        }

        prop Incoming Dictionary[string, List[string]] {
            get;
        }

        prop ForwardingBuilt bool {
            get;
            set;
        }
    }

    // Issue #5574: the null-argument decision for one run (a set of
    // compilations): the canonical keys of the declarations that are widened,
    // and the alias classes the keys were reduced to.
    private class NullArgumentRun {
        init(members List[NullArgumentGraph]) {
            this.Members = members
            this.Widened = HashSet[string](StringComparer.Ordinal)
            this.Pinned = HashSet[string](StringComparer.Ordinal)
            this.PinnedHierarchy = HashSet[string](StringComparer.Ordinal)
            this.ContractPinnedHierarchy = HashSet[string](StringComparer.Ordinal)
            this.LiteralPropertyWrites = HashSet[string](StringComparer.Ordinal)
            this.Canonical = Dictionary[string, string](StringComparer.Ordinal)
            this.Forwarding = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            this.Slots = Dictionary[string, ISymbol](StringComparer.Ordinal)
        }

        prop Members List[NullArgumentGraph] {
            get;
        }

        prop Widened HashSet[string] {
            get;
        }

        prop Pinned HashSet[string] {
            get;
        }

        prop PinnedHierarchy HashSet[string] {
            get;
        }

        // The subset of PinnedHierarchy connected to a fixed contract (an
        // imported or non-candidate member) that no rule may widen. The rest
        // failed only this run's null-argument proof and stays open to
        // independent evidence (taint, the EF entity model).
        prop ContractPinnedHierarchy HashSet[string] {
            get;
        }

        prop LiteralPropertyWrites HashSet[string] {
            get;
        }

        prop Canonical Dictionary[string, string] {
            get;
        }

        prop Forwarding Dictionary[string, HashSet[string]] {
            get;
        }

        prop Slots Dictionary[string, ISymbol] {
            get;
        }
    }

    private class SourceAssemblySet {
        init(current Compilation, sources IEnumerable[string]? = nil) {
            let currentAssembly = current.Assembly.Identity.GetDisplayName()
            this.Names = HashSet[string](StringComparer.Ordinal){currentAssembly}
            let referenced = HashSet[string](StringComparer.Ordinal){currentAssembly}
            for assembly in current.SourceModule.ReferencedAssemblySymbols {
                referenced.Add(assembly.Identity.GetDisplayName())
            }
            this.ReferencedNames = referenced
            if current is CSharpCompilation csharp {
                this.Compilations.Add(csharp.Assembly.Identity, csharp)
            }
            for name in sources ?? CurrentAnalysis.Value?.SourceNames ?? Array.Empty[string]() {
                if referenced.Contains(name) {
                    this.Names.Add(name)
                }
            }
            for source in CurrentAnalysis.Value?.SourceCompilations ?? Array.Empty[CSharpCompilation]() {
                if referenced.Contains(source.Assembly.Identity.GetDisplayName()) &&
                    !source.Assembly.Identity.Equals(current.Assembly.Identity) {
                    this.Compilations.TryAdd(source.Assembly.Identity, source)
                }
            }
        }

        let Compilations Dictionary[AssemblyIdentity, CSharpCompilation] = Dictionary[
            AssemblyIdentity,
            CSharpCompilation
        ]()

        prop Names HashSet[string] {
            get;
        }

        prop ReferencedNames HashSet[string] {
            get;
        }
    }

    // Issue #3694: the metadata name of the attribute that states "null is an
    // accepted input for this declaration" (`System.Diagnostics.CodeAnalysis`).
    // Matched by name rather than by symbol so the lookup needs no compilation
    // and answers identically in every compilation a migration run loads.
    private const AllowNullAttributeName string = "AllowNullAttribute"

    // Issue #3848: how far a promotion may travel along pure forwarding edges.
    // Four hops covers the real shapes — an overload chain forwarder → forwarder
    // → real method, plus the generated sink the last one flows into — while
    // keeping the relation a BOUNDED closure rather than the whole-graph
    // fixpoint #3676 rejected for nullable-enabled compilations. Raising it is a
    // deliberate widening, not a tuning knob.
    private const MaxForwardingHops int32 = 4

    // Keyed by Compilation identity so an edited/new compilation naturally gets
    // a fresh entry and stale ones are collectible — same pattern as the
    // subclassed-base-types / partial-type-parts caches in the translator.
    private let Cache ScopedCompilationCache[TaintResult] = ScopedCompilationCache[TaintResult]()
    private let ReturnContracts ScopedCompilationCache[ReturnContractGraph] = ScopedCompilationCache[
        ReturnContractGraph
    ]()
    private let OwnerReturnSummaries ScopedCompilationCache[ReturnContractGraph] = ScopedCompilationCache[
        ReturnContractGraph
    ]()

    private class ReturnContractGraph {
        let Owners HashSet[Compilation] = HashSet[Compilation]()
        let Nullable HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
        let PromotedFlow HashSet[ISymbol] = HashSet[ISymbol](SymbolEqualityComparer.Default)
        let Nodes Dictionary[ISymbol, ReturnContractNode] = Dictionary[ISymbol, ReturnContractNode](
            SymbolEqualityComparer.Default
        )
        let TupleNodes Dictionary[TupleElementKey, ReturnContractNode] = Dictionary[
            TupleElementKey,
            ReturnContractNode
        ](TupleContractKeyComparer.Instance)
        let OrderedNodes List[ReturnContractNode] = List[ReturnContractNode]()
        let ContractEdges List[(Owner CSharpCompilation, Target ISymbol, Source ISymbol)] = List[
            (Owner CSharpCompilation, Target ISymbol, Source ISymbol)
        ]()
        let ExternallyAffectedOwners HashSet[CSharpCompilation] = HashSet[CSharpCompilation]()
        let ProjectedAnswers Dictionary[ProjectedQueryKey, bool] = Dictionary[ProjectedQueryKey, bool](
            ProjectedQueryKeyComparer.Instance
        )
        var IsFinalized bool = false
    }

    private struct ProjectedQueryKey {
        init(node ReturnContractNode, awaitDepth int32, requirePromotion bool) {
            this.Node = node
            this.AwaitDepth = awaitDepth
            this.RequirePromotion = requirePromotion
        }

        let Node ReturnContractNode
        let AwaitDepth int32
        let RequirePromotion bool
    }

    private class ProjectedQueryKeyComparer : IEqualityComparer[ProjectedQueryKey] {
        func Equals(x ProjectedQueryKey, y ProjectedQueryKey) bool -> object.ReferenceEquals(x.Node, y.Node) &&
            x.AwaitDepth == y.AwaitDepth &&
            x.RequirePromotion == y.RequirePromotion

        func GetHashCode(obj ProjectedQueryKey) int32 -> HashCode.Combine(
            RuntimeHelpers.GetHashCode(obj.Node),
            obj.AwaitDepth,
            obj.RequirePromotion
        )

        shared {
            let Instance ProjectedQueryKeyComparer = ProjectedQueryKeyComparer()
        }
    }

    private class ProjectedQueryState {
        init(node ReturnContractNode, awaitDepth int32, requirePromotion bool) {
            this.Node = node
            this.AwaitDepth = awaitDepth
            this.RequirePromotion = requirePromotion
        }

        let Node ReturnContractNode
        let AwaitDepth int32
        let RequirePromotion bool
        var Satisfied bool
        let DependentStates List[ProjectedQueryState] = List[ProjectedQueryState]()
        let DependentNodes List[(Target ReturnContractNode, ForPromotion bool)] = List[
            (Target ReturnContractNode, ForPromotion bool)
        ]()
    }

    private class ReturnContractNode {
        init(owner CSharpCompilation, symbol ISymbol, seed bool, canBeNullable bool) {
            this.Owner = owner
            this.Symbol = symbol
            this.Seed = seed
            this.CanBeNullable = canBeNullable
        }

        let Owner CSharpCompilation
        let Symbol ISymbol
        var Seed bool
        var UncheckedSeed bool
        var ResultSeed bool
        var Nullable bool
        var Promoted bool
        var TuplePath string = ""
        let TupleSources List[(Source TupleElementKey, Guarded bool)] = List[(Source TupleElementKey, Guarded bool)]()
        let CanBeNullable bool
        // AwaitDepth projects the source; async return edges subtract the construction envelope.
        let Sources List[(Owner Compilation, Symbol ISymbol, Narrowed bool, AwaitDepth int32, Guarded bool)] = List[
            (Owner Compilation, Symbol ISymbol, Narrowed bool, AwaitDepth int32, Guarded bool)
        ]()
    }
    private let RefArraySources ScopedCompilationCache[RefArraySourceIndex] = ScopedCompilationCache[
        RefArraySourceIndex
    ]()

    private class RefArraySourceIndex {
        let Outputs Dictionary[ISymbol, Dictionary[int32, List[ISymbol]]] = Dictionary[
            ISymbol,
            Dictionary[int32, List[ISymbol]]
        ](SymbolEqualityComparer.Default)
        let Sources Dictionary[ISymbol, Dictionary[int32, List[ISymbol]]] = Dictionary[
            ISymbol,
            Dictionary[int32, List[ISymbol]]
        ](SymbolEqualityComparer.Default)
        let Writes Dictionary[ISymbol, Dictionary[int32, List[ExpressionSyntax]]] = Dictionary[
            ISymbol,
            Dictionary[int32, List[ExpressionSyntax]]
        ](SymbolEqualityComparer.Default)
    }

    private class RefArraySourceSlot {
        var Parent RefArraySourceSlot? = nil
        var Size int32 = 1
        let Sources List[ISymbol] = List[ISymbol]()
        let Writes List[ExpressionSyntax] = List[ExpressionSyntax]()
        let Outputs List[ISymbol] = List[ISymbol]()

        func Root() RefArraySourceSlot {
            var root = this
            while root.Parent != nil {
                root = root.Parent!!
            }
            return root
        }
    }

    private let ComputeCounts ConditionalWeakTable[Compilation, StrongBox[int32]] = ConditionalWeakTable[
        Compilation,
        StrongBox[int32]
    ]()

    private let SourceAssemblies ScopedCompilationCache[SourceAssemblySet] = ScopedCompilationCache[SourceAssemblySet]()
    private let SourceTrees ConditionalWeakTable[Compilation, Dictionary[string, []SyntaxTree]] = ConditionalWeakTable[
        Compilation,
        Dictionary[string, []SyntaxTree]
    ]()

    private let LocalFunctionReadNames ConditionalWeakTable[IMethodSymbol, ILookup[string, SimpleNameSyntax]] =
    ConditionalWeakTable[IMethodSymbol, ILookup[string, SimpleNameSyntax]]()
    private let LocalFunctionNullArgumentIds ConditionalWeakTable[IMethodSymbol, StrongBox[string?]] =
    ConditionalWeakTable[IMethodSymbol, StrongBox[string?]]()
    private let NullArgumentTreeChecksums ConditionalWeakTable[SyntaxTree, StrongBox[string]] =
    ConditionalWeakTable[SyntaxTree, StrongBox[string]]()

    // Issue #3676: `<auto-generated/>`-ness is a property of a whole syntax tree
    // and is asked once per declaration query, so the (root-materializing) trivia
    // scan is memoized per tree. Keyed on tree identity so a reparsed tree gets a
    // fresh entry and stale ones stay collectible, exactly like `Cache` above.
    private let GeneratedTrees ConditionalWeakTable[SyntaxTree, StrongBox[bool]] = ConditionalWeakTable[
        SyntaxTree,
        StrongBox[bool]
    ]()

    // Issue #3676: per-compilation set of members some source directly writes
    // `null` into, keyed like `Cache` above so it is computed at most once.
    private let NullTargets ScopedCompilationCache[HashSet[string]] = ScopedCompilationCache[HashSet[string]]()

    // Issue #3848: per-compilation set of declarations a PURE FORWARDING chain
    // from a promoted generated declaration reaches. Cached like `NullTargets`.
    private let ForwardedTargets ScopedCompilationCache[HashSet[string]] = ScopedCompilationCache[HashSet[string]]()

    // Issue #5508: the file paths each compilation compiles, for linked-source aliases.
    private let SourcePaths ConditionalWeakTable[Compilation, HashSet[string]] = ConditionalWeakTable[
        Compilation,
        HashSet[string]
    ]()

    // Issue #5508: per-compilation null-ARGUMENT evidence graph, cached like
    // `NullTargets`. The seeds are cheap (a syntactic scan for `null` / `null!`
    // arguments); the forwarding edges are built lazily, only once some
    // compilation of the run actually has a seed.
    private let NullArguments ScopedCompilationCache[NullArgumentGraph] = ScopedCompilationCache[NullArgumentGraph]()

    // Issue #3848 (family B): per-compilation set of generated ARRAY-typed
    // declarations some source writes a maybe-null ELEMENT into. Cached like
    // `NullTargets`.
    private let NullElementTargets ScopedCompilationCache[HashSet[string]] = ScopedCompilationCache[HashSet[string]]()

    private let EfEntities ScopedCompilationCache[HashSet[INamedTypeSymbol]] = ScopedCompilationCache[
        HashSet[INamedTypeSymbol]
    ]()

    private let PromotedImplementedInterfaces ScopedCompilationCache[
        ImplementedInterfacePromotionSeeds
    ] = ScopedCompilationCache[ImplementedInterfacePromotionSeeds]()

    private class ImplementedInterfacePromotionSeeds {
        let DemandedSlots Dictionary[string, Dictionary[string, HashSet[int32]]] = Dictionary[
            string,
            Dictionary[string, HashSet[int32]]
        ](StringComparer.Ordinal)

        func AddDemand(typeKey string, interfaceKey string, ordinal int32) {
            if !this.DemandedSlots.TryGetValue(typeKey, out var byInterface) {
                byInterface = Dictionary[string, HashSet[int32]](StringComparer.Ordinal)
                this.DemandedSlots[typeKey] = byInterface
            }
            if !byInterface.TryGetValue(interfaceKey, out var ordinals) {
                ordinals = HashSet[int32]()
                byInterface[interfaceKey] = ordinals
            }
            ordinals.Add(ordinal)
        }
    }

    private func CanonicalInterfaceSourcePath(path string) string {
        var full = path
        try {
            full = System.IO.Path.GetFullPath(path)
        } catch (Exception) {
            /* Use the given path when it cannot be expanded to a full path. */
        }
        return if OperatingSystem.IsWindows() { full.ToUpperInvariant() } else { full }
    }

    private func InterfaceDefinitionKey(interfaceDefinition INamedTypeSymbol) string? {
        let id string? = interfaceDefinition.OriginalDefinition.GetDocumentationCommentId()
        if id == nil {
            return nil
        }
        return (interfaceDefinition.OriginalDefinition.ContainingAssembly?.Identity.GetDisplayName() ?? "") + "|" + id
    }

    private func CollectCatalogCompilations(
        compilation CSharpCompilation?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) List[CSharpCompilation] {
        let list = List[CSharpCompilation]()
        if compilation != nil {
            list.Add(compilation)
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil &&
                    !list.Any((existing CSharpCompilation) -> object.ReferenceEquals(existing, sibling)) {
                    list.Add(sibling)
                }
            }
        }
        return list
    }

    private func CollectOwnerCanonicalKeys(ownerType INamedTypeSymbol, compilations List[CSharpCompilation]) List[
        string
    ] {
        let keys = List[string]()
        let original = ownerType.OriginalDefinition
        let id string? = original.GetDocumentationCommentId()
        if id == nil {
            return keys
        }
        let assemblyName = original.ContainingAssembly?.Identity.GetDisplayName() ?? ""
        keys.Add(assemblyName + "|" + id)
        let seenPaths = HashSet[string](StringComparer.Ordinal)
        let AddSourcePathsFor = func(sourceType INamedTypeSymbol) {
            for syntaxRef in sourceType.DeclaringSyntaxReferences {
                let rawPath = syntaxRef.SyntaxTree.FilePath
                if string.IsNullOrEmpty(rawPath) {
                    continue
                }
                let canonicalPath = CanonicalInterfaceSourcePath(rawPath)
                if !seenPaths.Add(canonicalPath) {
                    continue
                }
                keys.Add("@" + canonicalPath + "|" + id)
                for other in compilations {
                    if SourcePaths.GetValue(other, ComputeSourcePaths).Contains(rawPath) {
                        let aliasKey = other.Assembly.Identity.GetDisplayName() + "|" + id
                        if !keys.Contains(aliasKey) {
                            keys.Add(aliasKey)
                        }
                    }
                }
            }
        }
        if original.DeclaringSyntaxReferences.Length > 0 {
            AddSourcePathsFor(original)
        } else {
            for other in compilations {
                if other.Assembly.Identity.GetDisplayName() == assemblyName &&
                    ResolveTypeByDocumentationId(other, id) is {} resolvedSource &&
                    resolvedSource.DeclaringSyntaxReferences.Length > 0 {
                    AddSourcePathsFor(resolvedSource)
                    break
                }
            }
        }
        return keys
    }

    private func ResolveTypeByDocumentationId(compilation CSharpCompilation, docId string) INamedTypeSymbol? {
        for type in EnumerateSourceNamedTypes(compilation) {
            if string.Equals(type.OriginalDefinition.GetDocumentationCommentId(), docId, StringComparison.Ordinal) {
                return type.OriginalDefinition
            }
        }
        return nil
    }

    private func ResolveSourceDeclarationOfType(
        ownerType INamedTypeSymbol,
        compilations List[CSharpCompilation]
    ) INamedTypeSymbol? {
        let original = ownerType.OriginalDefinition
        if original.DeclaringSyntaxReferences.Length > 0 {
            return original
        }
        let id string? = original.GetDocumentationCommentId()
        let assemblyName = original.ContainingAssembly?.Identity.GetDisplayName()
        if id == nil || assemblyName == nil {
            return nil
        }
        for comp in compilations {
            if comp.Assembly.Identity.GetDisplayName() == assemblyName &&
                ResolveTypeByDocumentationId(comp, id) is {} resolved &&
                resolved.DeclaringSyntaxReferences.Length > 0 {
                return resolved
            }
        }
        return nil
    }

    private func IsPromotableImplementedInterfaceSlot(
        declaredInterface INamedTypeSymbol,
        ordinal int32,
        ownerAssembly IAssemblySymbol?
    ) bool {
        if !declaredInterface.IsGenericType ||
            ordinal < 0 ||
            ordinal >= declaredInterface.TypeArguments.Length ||
            ordinal >= declaredInterface.OriginalDefinition.TypeParameters.Length {
            return false
        }
        if ownerAssembly != nil &&
            SymbolEqualityComparer.Default.Equals(
                declaredInterface.OriginalDefinition.ContainingAssembly,
                ownerAssembly
            ) {
            return false
        }
        let arg = declaredInterface.TypeArguments[ordinal]
        let tp = declaredInterface.OriginalDefinition.TypeParameters[ordinal]
        return arg.IsReferenceType &&
            !(arg is ITypeParameterSymbol) &&
            NullabilityImportAdapter.IsDeclaredOblivious(arg) &&
            CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(arg) &&
            !tp.HasValueTypeConstraint &&
            !tp.HasNotNullConstraint &&
            !(tp.HasReferenceTypeConstraint && NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNonNull(tp)) &&
            tp.ConstraintTypes.IsDefaultOrEmpty
    }

    /// Returns promoted generic type-parameter ordinals on [`implementedInterface`](paramref)
    /// for [`ownerType`](paramref), combining evidence across all compilations in the run so
    /// linked source files agree identically across projects.
    internal func GetPromotedImplementedInterfaceOrdinals(
        compilation CSharpCompilation?,
        ownerType INamedTypeSymbol?,
        implementedInterface INamedTypeSymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) HashSet[int32]? {
        if compilation == nil ||
            ownerType == nil ||
            implementedInterface == nil ||
            !implementedInterface.IsGenericType ||
            implementedInterface.TypeArguments.IsDefaultOrEmpty {
            return nil
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        let compilations = CollectCatalogCompilations(compilation, siblingCompilations)
        let sourceOwner = ResolveSourceDeclarationOfType(ownerType, compilations)
        if sourceOwner == nil {
            return nil
        }
        let ifaceKey string? = InterfaceDefinitionKey(implementedInterface)
        if ifaceKey == nil {
            return nil
        }
        let sourceIface = sourceOwner.Interfaces.FirstOrDefault(
            (candidate INamedTypeSymbol) -> string.Equals(
                InterfaceDefinitionKey(candidate),
                ifaceKey,
                StringComparison.Ordinal
            )
        )
        if sourceIface == nil {
            return nil
        }
        let ownerKeys = CollectOwnerCanonicalKeys(sourceOwner, compilations)
        if ownerKeys.Count == 0 {
            return nil
        }
        var promoted HashSet[int32]? = nil
        for comp in compilations {
            let seeds = PromotedImplementedInterfaces.GetValue(comp, ComputePromotedImplementedInterfaceSeeds)
            if seeds.DemandedSlots.Count == 0 {
                continue
            }
            for key in ownerKeys {
                if seeds.DemandedSlots.TryGetValue(key, out var byInterface) &&
                    byInterface.TryGetValue(ifaceKey, out var demanded) {
                    for ordinal in demanded {
                        if IsPromotableImplementedInterfaceSlot(sourceIface, ordinal, sourceOwner.ContainingAssembly) {
                            promoted ??= HashSet[int32]()
                            promoted.Add(ordinal)
                        }
                    }
                }
            }
        }
        return promoted
    }

    /// Returns flat generic-argument position strings promoted to nullable on [`implementedInterface`](paramref)
    /// for [`ownerType`](paramref).
    internal func GetPromotedImplementedInterfacePositions(
        compilation CSharpCompilation?,
        ownerType INamedTypeSymbol?,
        implementedInterface INamedTypeSymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) HashSet[string]? {
        if implementedInterface == nil ||
            GetPromotedImplementedInterfaceOrdinals(
                compilation,
                ownerType,
                implementedInterface,
                siblingCompilations
            ) is not{} ordinals ||
            ordinals.Count == 0 {
            return nil
        }
        var parentArgCount = 0
        for var enclosing = implementedInterface.OriginalDefinition.ContainingType;
            enclosing != nil;
            enclosing = enclosing!!.ContainingType {
            parentArgCount += enclosing.TypeParameters.Length
        }
        let positions = HashSet[string](StringComparer.Ordinal)
        for ordinal in ordinals {
            positions.Add((parentArgCount + ordinal).ToString(CultureInfo.InvariantCulture))
        }
        return positions
    }

    /// Returns whether [`type`](paramref) or any base class in its hierarchy has a promoted
    /// implemented-interface contract.
    internal func HasPromotedImplementedInterface(
        compilation CSharpCompilation?,
        type ITypeSymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) bool {
        if compilation == nil || type is not INamedTypeSymbol named {
            return false
        }
        for var cur INamedTypeSymbol? = named; cur != nil; cur = cur!!.BaseType {
            for iface in cur.OriginalDefinition.Interfaces {
                if GetPromotedImplementedInterfaceOrdinals(compilation, cur, iface, siblingCompilations) != nil {
                    return true
                }
            }
        }
        return false
    }

    /// Returns whether any compilation in the run has at least one promoted implemented-interface demand.
    internal func HasAnyPromotedImplementedInterface(
        compilation CSharpCompilation?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) bool {
        if compilation == nil {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        for comp in CollectCatalogCompilations(compilation, siblingCompilations) {
            if PromotedImplementedInterfaces
                .GetValue(comp, ComputePromotedImplementedInterfaceSeeds)
                .DemandedSlots
                .Count > 0 {
                return true
            }
        }
        return false
    }

    /// Returns all signature positions (`""` for top-level, `"0"` for `T[]`/`List<T>`, etc.)
    /// on [`symbol`](paramref) that correspond to promoted type parameters of an implemented
    /// interface on its declaring type (or an overridden base-class implementation).
    internal func GetPromotedImplementedInterfaceMemberPositions(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) HashSet[string]? {
        if compilation == nil ||
            symbol == nil ||
            !HasAnyPromotedImplementedInterface(compilation, siblingCompilations) {
            return nil
        }
        var positions HashSet[string]? = nil
        let CollectFromOwnerMember = func(ownerDef INamedTypeSymbol, memberSymbol ISymbol, parameterOrdinal int32) {
            for concreteIface in ownerDef.Interfaces {
                if GetPromotedImplementedInterfaceOrdinals(
                    compilation,
                    ownerDef,
                    concreteIface,
                    siblingCompilations
                ) is not{} ordinals {
                    continue
                }
                let ifaceDef = concreteIface.OriginalDefinition
                let promotedTypeParams = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                for ordinal in ordinals {
                    if ordinal < ifaceDef.TypeParameters.Length {
                        promotedTypeParams.Add(ifaceDef.TypeParameters[ordinal])
                    }
                }
                let CheckTargetInterface = func(
                    targetIface INamedTypeSymbol,
                    mappedPromoted HashSet[ITypeParameterSymbol]
                ) {
                    if mappedPromoted.Count == 0 {
                        return
                    }
                    for ifaceMember in targetIface.GetMembers() {
                        let impl ISymbol? = ownerDef.FindImplementationForInterfaceMember(ifaceMember)
                        if impl == nil ||
                            !SymbolEqualityComparer.Default.Equals(impl.OriginalDefinition, memberSymbol) {
                            continue
                        }
                        var openSignatureType ITypeSymbol? = nil
                        if ifaceMember is IMethodSymbol ifaceMethod {
                            let origIface = ifaceMethod.OriginalDefinition
                            openSignatureType = if parameterOrdinal >= 0 {
                                if parameterOrdinal < origIface.Parameters.Length {
                                    TranslationContext.GetRawCSharpParameterType(
                                        origIface.Parameters[parameterOrdinal],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                } else {
                                    nil
                                }
                            } else {
                                TranslationContext.GetRawCSharpReturnType(
                                    origIface,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            }
                        } else if ifaceMember is IPropertySymbol ifaceProp {
                            let origProp = ifaceProp.OriginalDefinition
                            openSignatureType = if parameterOrdinal >= 0 {
                                if parameterOrdinal < origProp.Parameters.Length {
                                    TranslationContext.GetRawCSharpParameterType(
                                        origProp.Parameters[parameterOrdinal],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                } else {
                                    nil
                                }
                            } else {
                                TranslationContext.GetRawCSharpPropertyType(
                                    origProp,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            }
                        }
                        if openSignatureType != nil {
                            positions ??= HashSet[string](StringComparer.Ordinal)
                            CollectTypeParameterPositionPaths(openSignatureType, mappedPromoted, "", positions)
                        }
                    }
                }
                CheckTargetInterface(concreteIface, promotedTypeParams)
                for baseDef in ifaceDef.AllInterfaces {
                    let basePromoted = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                    let baseOpenParams = baseDef.OriginalDefinition.TypeParameters
                    for var b = 0; b < baseDef.TypeArguments.Length && b < baseOpenParams.Length; b++ {
                        if baseDef.TypeArguments[b] is ITypeParameterSymbol mappedTp &&
                            promotedTypeParams.Contains(mappedTp) {
                            basePromoted.Add(baseOpenParams[b])
                        }
                    }
                    if basePromoted.Count > 0 {
                        let concreteBase = concreteIface.AllInterfaces.FirstOrDefault(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                baseDef.OriginalDefinition
                            )
                        )
                        if concreteBase != nil {
                            CheckTargetInterface(concreteBase, basePromoted)
                        }
                    }
                }
            }
        }
        if symbol is IParameterSymbol parameter {
            let ordinal = parameter.Ordinal
            if parameter.ContainingSymbol is IMethodSymbol method {
                for var cur IMethodSymbol? = method.OriginalDefinition;
                    cur != nil;
                    cur = cur!!.OverriddenMethod?.OriginalDefinition {
                    if cur.ContainingType is {} owner {
                        CollectFromOwnerMember(owner.OriginalDefinition, cur, ordinal)
                    }
                }
            } else if parameter.ContainingSymbol is IPropertySymbol prop {
                for var cur IPropertySymbol? = prop.OriginalDefinition;
                    cur != nil;
                    cur = cur!!.OverriddenProperty?.OriginalDefinition {
                    if cur.ContainingType is {} owner {
                        CollectFromOwnerMember(owner.OriginalDefinition, cur, ordinal)
                    }
                }
            }
        } else if symbol is IMethodSymbol method {
            for var cur IMethodSymbol? = method.OriginalDefinition;
                cur != nil;
                cur = cur!!.OverriddenMethod?.OriginalDefinition {
                if cur.ContainingType is {} owner {
                    CollectFromOwnerMember(owner.OriginalDefinition, cur, -1)
                }
            }
        } else if symbol is IPropertySymbol prop {
            for var cur IPropertySymbol? = prop.OriginalDefinition;
                cur != nil;
                cur = cur!!.OverriddenProperty?.OriginalDefinition {
                if cur.ContainingType is {} owner {
                    CollectFromOwnerMember(owner.OriginalDefinition, cur, -1)
                }
            }
        }
        return positions
    }

    private func CollectTypeParameterPositionPaths(
        type ITypeSymbol,
        promotedTypeParams HashSet[ITypeParameterSymbol],
        prefix string,
        result HashSet[string]
    ) {
        if type is ITypeParameterSymbol tp {
            if promotedTypeParams.Contains(tp) {
                result.Add(prefix)
            }
            return
        }
        if type is IArrayTypeSymbol array {
            let nextPrefix = if prefix == "" { "0" } else { prefix + ".0" }
            CollectTypeParameterPositionPaths(array.ElementType, promotedTypeParams, nextPrefix, result)
            return
        }
        if type is INamedTypeSymbol{IsTupleType: true} tuple {
            for var i = 0; i < tuple.TupleElements.Length; i++ {
                var elemPath = ""
                var idx = i
                while idx >= 7 {
                    elemPath = if elemPath == "" { "7" } else { elemPath + ".7" }
                    idx -= 7
                }
                let leaf = idx.ToString(CultureInfo.InvariantCulture)
                elemPath = if elemPath == "" { leaf } else { elemPath + "." + leaf }
                let nextPrefix = if prefix == "" { elemPath } else { prefix + "." + elemPath }
                CollectTypeParameterPositionPaths(
                    TranslationContext.GetRawCSharpFieldType(
                        tuple.TupleElements[i],
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    promotedTypeParams,
                    nextPrefix,
                    result
                )
            }
            return
        }
        if type is INamedTypeSymbol named {
            let flatArgs = List[ITypeSymbol]()
            let chain = List[INamedTypeSymbol]()
            for var node INamedTypeSymbol? = named; node != nil; node = node!!.ContainingType {
                chain.Add(node)
            }
            for var c = chain.Count - 1; c >= 0; c-- {
                flatArgs.AddRange(chain[c].TypeArguments)
            }
            for var i = 0; i < flatArgs.Count; i++ {
                let idx = i.ToString(CultureInfo.InvariantCulture)
                let nextPrefix = if prefix == "" { idx } else { prefix + "." + idx }
                CollectTypeParameterPositionPaths(flatArgs[i], promotedTypeParams, nextPrefix, result)
            }
        }
    }

    /// Returns whether [`symbol`](paramref) implements a top-level member slot whose open
    /// interface type parameter was promoted on its declaring type's implemented interface.
    internal func IsImplementedInterfacePromotedMemberOrParameter(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) bool -> GetPromotedImplementedInterfaceMemberPositions(compilation, symbol, siblingCompilations)?.Contains(
        ""
    ) == true

    private func ComputePromotedImplementedInterfaceSeeds(compilation Compilation) ImplementedInterfacePromotionSeeds {
        let seeds = ImplementedInterfacePromotionSeeds()
        if compilation is not CSharpCompilation csharpCompilation {
            return seeds
        }
        let catalog IReadOnlyList[CSharpCompilation]? = CurrentAnalysis.Value?.SourceCompilations
        for tree in compilation.SyntaxTrees {
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for invocation in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                if model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol invoked ||
                    !invoked.IsGenericMethod ||
                    invoked.TypeArguments.IsDefaultOrEmpty ||
                    SymbolEqualityComparer.Default.Equals(invoked.ContainingAssembly, compilation.Assembly) {
                    continue
                }
                let originalMethod = (invoked.ReducedFrom ?? invoked).OriginalDefinition
                let arguments = CallArgumentOperations(invocation, model)
                if arguments.IsDefaultOrEmpty {
                    continue
                }
                let nullableTypeParams = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                for argOp in arguments {
                    if TranslationContext.GetRawCSharpSymbolType(
                        argOp.Parameter?.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is not ITypeParameterSymbol tm ||
                        tm.TypeParameterKind != TypeParameterKind.Method ||
                        !SymbolEqualityComparer.Default.Equals(tm.DeclaringMethod, originalMethod) {
                        continue
                    }
                    var isNullableArg = IsDirectlyNullable(argOp.Value, model, respectNullGuards: true)
                    if !isNullableArg {
                        let argExpr ExpressionSyntax? = switch argOp.Syntax {
                            case argSyntax is ArgumentSyntax: argSyntax.Expression
                            case exprSyntax is ExpressionSyntax: exprSyntax
                            default: argOp.Value?.Syntax as ExpressionSyntax
                        }
                        if argExpr != nil && model.GetSymbolInfo(argExpr).Symbol is {} argSym {
                            isNullableArg = IsNullArgumentTarget(csharpCompilation, argSym, catalog) ||
                                IsTainted(csharpCompilation, argSym, catalog)
                        }
                    }
                    if isNullableArg {
                        nullableTypeParams.Add(tm)
                    }
                }
                if nullableTypeParams.Count == 0 {
                    continue
                }
                for argOp in arguments {
                    if TranslationContext.GetRawCSharpSymbolType(
                        argOp.Parameter?.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is not INamedTypeSymbol{TypeKind: TypeKind.Interface, IsGenericType: true} paramIface {
                        continue
                    }
                    let paramIfaceDef = paramIface.OriginalDefinition
                    let paramIfaceParams = paramIfaceDef.TypeParameters
                    let demandedSlots = List[int32]()
                    for var pIdx = 0; pIdx < paramIface.TypeArguments.Length && pIdx < paramIfaceParams.Length; pIdx++ {
                        if paramIfaceParams[pIdx].Variance == VarianceKind.None &&
                            paramIface.TypeArguments[pIdx] is ITypeParameterSymbol slotTp &&
                            nullableTypeParams.Contains(slotTp) {
                            demandedSlots.Add(pIdx)
                        }
                    }
                    if demandedSlots.Count == 0 {
                        continue
                    }
                    var rawOp IOperation? = argOp.Value
                    while rawOp is IConversionOperation conv && conv.IsImplicit {
                        rawOp = conv.Operand
                    }
                    for var cur INamedTypeSymbol? = TranslationContext.GetRawCSharpOpType(
                        rawOp,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol;
                        cur != nil;
                        cur = cur!!.BaseType {
                        let ownerDef = cur.OriginalDefinition
                        if ownerDef.TypeKind != TypeKind.Class && ownerDef.TypeKind != TypeKind.Struct {
                            continue
                        }
                        let ownerDocId string? = ownerDef.GetDocumentationCommentId()
                        if ownerDocId == nil {
                            continue
                        }
                        let ownerAssemblyKey = (ownerDef.ContainingAssembly?.Identity.GetDisplayName() ?? "") +
                            "|" +
                            ownerDocId
                        for declaredIface in ownerDef.Interfaces {
                            if !declaredIface.IsGenericType ||
                                declaredIface.TypeArguments.IsDefaultOrEmpty ||
                                SymbolEqualityComparer.Default.Equals(
                                    declaredIface.OriginalDefinition.ContainingAssembly,
                                    ownerDef.ContainingAssembly
                                ) {
                                continue
                            }
                            let declaredDef = declaredIface.OriginalDefinition
                            let declaredIfaceKey string? = InterfaceDefinitionKey(declaredDef)
                            if declaredIfaceKey == nil {
                                continue
                            }
                            for demandedSlot in demandedSlots {
                                var matchedOrdinal = -1
                                if SymbolEqualityComparer.Default.Equals(declaredDef, paramIfaceDef) {
                                    matchedOrdinal = demandedSlot
                                } else {
                                    for baseIface in declaredDef.AllInterfaces {
                                        if SymbolEqualityComparer.Default.Equals(
                                            baseIface.OriginalDefinition,
                                            paramIfaceDef
                                        ) &&
                                            demandedSlot < baseIface.TypeArguments.Length &&
                                            baseIface.TypeArguments[demandedSlot] is ITypeParameterSymbol mappedTp &&
                                            SymbolEqualityComparer.Default.Equals(
                                                mappedTp.ContainingSymbol,
                                                declaredDef
                                            ) {
                                            matchedOrdinal = mappedTp.Ordinal
                                            break
                                        }
                                    }
                                }
                                if matchedOrdinal >= 0 &&
                                    matchedOrdinal < declaredIface.TypeArguments.Length &&
                                    declaredIface.TypeArguments[matchedOrdinal].IsReferenceType {
                                    seeds.AddDemand(ownerAssemblyKey, declaredIfaceKey, matchedOrdinal)
                                    for syntaxRef in ownerDef.DeclaringSyntaxReferences {
                                        let rawPath = syntaxRef.SyntaxTree.FilePath
                                        if !string.IsNullOrEmpty(rawPath) {
                                            seeds.AddDemand(
                                                "@" + CanonicalInterfaceSourcePath(rawPath) + "|" + ownerDocId,
                                                declaredIfaceKey,
                                                matchedOrdinal
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return seeds
    }

    /// Whether [`symbol`](paramref) (a declaration symbol: field / property
    /// / parameter / local, or a method whose RETURN is under test) is
    /// null-tainted in [`compilation`](paramref). Always returns
    /// `false` for a non-oblivious (nullable-enabled) compilation
    /// — the analysis never runs there, so enabled projects are untouched.
    /// @param compilation The C# compilation being translated.
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when the symbol is null-tainted.
    func IsTainted(compilation CSharpCompilation?, symbol ISymbol?) bool {
        if symbol == nil ||
            compilation == nil ||
            compilation.Options.NullableContextOptions != NullableContextOptions.Disable {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, nil)
        return Cache.GetValue(compilation, Compute).Tainted.Contains(Canonical(symbol)!!)
    }

    /// Issue #6447: whether [`symbol`](paramref) is null-tainted in its own
    /// declaring sibling compilation (and that compilation's own upstream
    /// references, or repository-wide compilations for stored members and
    /// shared documents), excluding downstream consumer-side taint (#2521).
    /// @param ownerCompilation The sibling compilation that declares [`symbol`](paramref).
    /// @param symbol The symbol resolved from a downstream compilation.
    /// @param allCompilations Other compilations loaded in the same migration run.
    /// @param includeAllCompilations True for stored members whose promotion uses the whole run.
    /// @param sharedDocumentPaths File paths linked into multiple repository compilations, or `null`.
    /// @returns `true` when the declaring compilation promotes [`symbol`](paramref).
    func IsTaintedInOwnerCompilation(
        ownerCompilation CSharpCompilation?,
        symbol ISymbol?,
        allCompilations IReadOnlyList[CSharpCompilation]?,
        includeAllCompilations bool,
        sharedDocumentPaths IReadOnlySet[string]? = nil
    ) bool {
        if ownerCompilation == nil ||
            symbol == nil ||
            ownerCompilation.Options.NullableContextOptions != NullableContextOptions.Disable {
            return false
        }
        let normalizedSymbol ISymbol = if symbol is IParameterSymbol parameter {
            ReducedExtensionParameter(parameter)
        } else {
            symbol
        }
        let remapped ISymbol? = RemapToCompilation(ownerCompilation, Canonical(normalizedSymbol))
        if remapped == nil {
            return false
        }
        let isSharedDocument = sharedDocumentPaths != nil &&
            sharedDocumentPaths.Count > 0 &&
            remapped.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> reference.SyntaxTree?.FilePath is {} path &&
                    !string.IsNullOrEmpty(path) &&
                    sharedDocumentPaths.Contains(path)
            )
        var ownerSiblings IReadOnlyList[CSharpCompilation]? = nil
        if allCompilations != nil {
            if includeAllCompilations || isSharedDocument {
                ownerSiblings = allCompilations
                    .Where((c CSharpCompilation) -> c != nil && !object.ReferenceEquals(c, ownerCompilation))
                    .ToList()
            } else {
                let ownerRefs = HashSet[AssemblyIdentity](ownerCompilation.ReferencedAssemblyNames)
                ownerSiblings = allCompilations
                    .Where(
                        (c CSharpCompilation) -> c != nil &&
                            !object.ReferenceEquals(c, ownerCompilation) &&
                            ownerRefs.Contains(c.Assembly.Identity)
                    )
                    .ToList()
            }
        }
        using let catalogScope = UseCatalogScope(ownerCompilation, ownerSiblings)
        return IsTaintedCore(
            ownerCompilation,
            Canonical(remapped),
            ownerSiblings,
            HashSet[ScalarQuery](ScalarQueryComparer.Instance),
            HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
        )
    }

    /// Issue #3676: whether [`symbol`](paramref)'s declaring source is
    /// marked `<auto-generated/>`. The C# compiler SUPPRESSES its
    /// nullable diagnostics (CS8600-CS8655) inside such a file — verified
    /// empirically: an identical `public string Get() => null;` reports
    /// CS8603 in a hand-authored file and reports NOTHING in one carrying the
    /// header — so a generated file's reference annotations are unenforced and
    /// routinely contradicted by the very code that declares them. gsc has no
    /// matching suppression, so translating those annotations at face value
    /// emits G# the C# compiler never had to justify.
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when any declaring tree carries the header.
    func IsDeclaredInGeneratedCode(symbol ISymbol?) bool {
        if symbol == nil {
            return false
        }
        for reference in symbol.DeclaringSyntaxReferences {
            if HasAutoGeneratedHeader(reference.SyntaxTree) {
                return true
            }
        }
        return false
    }

    /// Issue #3676: whether [`symbol`](paramref) is a generated-code
    /// declaration whose G# type this translator may decide from taint evidence
    /// instead of from its (compiler-unenforced) C# annotation.
    ///
    /// Being declared in generated code is necessary but not sufficient: a
    /// member that OVERRIDES or IMPLEMENTS another declaration does not own its
    /// own signature. Its parameter and return types are fixed by the base, and
    /// repainting one of them nullable produces a signature that no longer
    /// matches what it overrides — gsc's GS0185/GS0386/GS0387, which is how the
    /// `<auto-generated />` LSP `JsonConverter<T>` subclasses
    /// (`Read`/`Write`/`ReadAsPropertyName`) first failed. Those
    /// members keep their declared types and rely on the ordinary use-site
    /// forgiveness pass, exactly as they do today.
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when evidence, not the annotation, decides the symbol.
    func IsEvidenceDecidedGeneratedDeclaration(symbol ISymbol?) bool -> IsDeclaredInGeneratedCode(symbol) &&
        !IsSignatureFixedByAnotherDeclaration(symbol)

    /// Issue #3676: whether [`symbol`](paramref) is an evidence-decided
    /// generated-code declaration (see
    /// (cref:IsEvidenceDecidedGeneratedDeclaration)) that some source in
    /// [`compilation`](paramref) or [`siblingCompilations`](paramref)
    /// DIRECTLY writes `null` (or `default`) into — an assignment, an
    /// object-initializer member, a field/property initializer, or a
    /// `return`.
    ///
    /// Deliberately DIRECT evidence rather than #2113's transitive taint
    /// fixpoint. That fixpoint reasons about a compilation where every
    /// annotation is oblivious and it therefore has nothing else to go on;
    /// applied to a nullable-ENABLED compilation, whose
    /// graph is mostly annotated, its forwarding edges over-promote — it marked
    /// the LSP `LspJson.Options` chain nullable although
    /// `Create()` only ever returns a fresh `new
    /// JsonSerializerOptions`, which then failed to bind at the non-null
    /// StreamJsonRpc formatter property. The narrow rule states exactly what
    /// the suppression licenses and nothing more: where the compiler stopped
    /// checking, believe the code that writes `null`, not the annotation
    /// it silently contradicts.
    /// @param compilation The compilation being translated.
    /// @param symbol The declaration symbol to test.
    /// @param siblingCompilations Other projects loaded in the same run, or `null`.
    /// @returns `true` when null is written into the declaration.
    func IsGeneratedDeclarationAssignedNull(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if compilation == nil ||
            !IsEvidenceDecidedGeneratedDeclaration(symbol) ||
            symbol!!.OriginalDefinition.GetDocumentationCommentId() is not{} id {
            return false
        }
        // A declaration must translate identically no matter which project is
        // being emitted, so the evidence is the union over every compilation
        // known to the run — an existential OR, order-independent, each side
        // computed and cached once.
        if NullAssignmentTargets(compilation).Contains(id) {
            return true
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil && NullAssignmentTargets(sibling).Contains(id) {
                    return true
                }
            }
        }
        return false
    }

    /// Issue #5508: whether [`symbol`](paramref) is a declaration that the
    /// author's own code writes `null` into by way of an ARGUMENT — a call that
    /// passes the literal `null` / `null!` (or `default`) to a parameter the C#
    /// declares non-nullable, or a parameter, field or property that such a
    /// parameter's value reaches unchanged.
    ///
    /// <b>Why the author's `null!` is evidence.</b> `Frame(Header header, Frame
    /// parent)` called as `base(header, null!)` is the C# author saying "null
    /// goes here": `!` silences exactly the CS8625 the compiler would have raised
    /// for the unannotated slot. G# has one nullability per declaration and gsc
    /// rejects `nil` at a non-nullable reference slot (#4316, GS0155/GS0154), so
    /// the only rendering that still admits the call is `parent Frame?`.
    ///
    /// <b>Direct evidence plus pure forwarding only.</b> Like #3676's rule this
    /// does not use #2113's transitive taint fixpoint (which over-promotes on an
    /// annotated graph). A seed is a syntactic null argument; the promotion then
    /// follows a value that is passed on UNCHANGED — `Parent = parent`,
    /// `: base(header, parent)` — because a promoted parameter stored into a
    /// slot that kept its non-null contract would be bridged with a `!!` that
    /// throws on the very null the C# stores. A forwarded read through `q!`, a
    /// local, or any expression is not forwarding: the author asserted or
    /// changed it.
    ///
    /// <b>Every read of a widened declaration must take the null.</b> A
    /// declaration widens only when each read of it is a dereference or a null
    /// test (where C# and G# fail or branch alike) or hands the value to a slot
    /// that is nullable or widens too; any other read would need a `!!` that
    /// throws on the null C# passes on (#5574: `ContainsTypeParameter(null)`
    /// forwarded `type` to a local function and threw). The run decides this
    /// once, as a greatest fixed point (`ComputeNullArgumentRun`).
    ///
    /// <b>Hierarchy declarations are decided together.</b> Related parameters and
    /// properties in the run widen together, unless an imported contract or an
    /// unsafe read pins the component.
    ///
    /// The answer is the existential union over every compilation in the run,
    /// so a declaration translates identically whichever project is emitted.
    /// @param compilation The compilation being translated.
    /// @param symbol The parameter, field or property to test.
    /// @param siblingCompilations Other projects loaded in the same run, or `null`.
    /// @returns `true` when `null` is passed into the declaration.
    func IsNullArgumentTarget(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool -> !(symbol is IParameterSymbol{IsParams: true}) &&
        IsNullArgumentTargetCore(compilation, symbol, siblingCompilations, false)

    /// Whether this run widens a params element, never the collection instance.
    /// @param compilation The compilation being translated.
    /// @param parameter The params parameter.
    /// @param siblingCompilations Other projects in this run.
    /// @returns True when every read admits the widened element contract.
    func IsNullArgumentParamsElementTarget(
        compilation CSharpCompilation?,
        parameter IParameterSymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool -> parameter?.IsParams == true &&
        IsNullArgumentTargetCore(compilation, parameter, siblingCompilations, false)

    /// Whether a translated-source collection declaration widens its element type.
    func IsNullArgumentCollectionElementTarget(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool -> IsNullArgumentTargetCore(compilation, symbol, siblingCompilations, true)

    /// Whether a null-flow candidate was explicitly rejected, not merely unseeded.
    func IsNullArgumentElementPinned(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool -> IsNullArgumentTargetCore(
        compilation,
        symbol,
        siblingCompilations,
        !(symbol is IParameterSymbol{IsParams: true}),
        pinned: true
    )

    private func IsNullArgumentTargetCore(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        collectionElement bool,
        pinned bool = false
    ) bool {
        let run = NullArgumentRunForSymbol(compilation, symbol, siblingCompilations, collectionElement, pinned)
        if run == nil {
            return false
        }
        let original = if collectionElement {
            NullArgumentCollectionElementDeclaration(symbol)
        } else {
            OriginalNullArgumentDeclaration(symbol)
        }
        let keys = if collectionElement {
            NullArgumentCollectionElementKeys(original)
        } else {
            NullArgumentKeys(original)
        }
        return keys.Count > 0 &&
            (if pinned { run.Pinned } else { run.Widened }).Contains(CanonicalNullArgumentKey(keys[0], run))
    }

    // Other parameter-forwarding decisions must honor the same component pin.
    // `contractOnly` restricts the answer to hierarchies pinned by a fixed contract.
    internal func IsNullArgumentHierarchyPinned(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        contractOnly bool = false
    ) bool {
        let run = NullArgumentRunForSymbol(compilation, symbol, siblingCompilations)
        let keys = NullArgumentKeys(OriginalNullArgumentDeclaration(symbol))
        return run != nil &&
            keys.Count > 0 &&
            (if contractOnly { run.ContractPinnedHierarchy } else { run.PinnedHierarchy }).Contains(
                CanonicalNullArgumentKey(keys[0], run)
            )
    }

    // Use the declaring project's catalog. A consumer-only write cannot change the producer's metadata.
    internal func HasPinnedLiteralPropertyWrite(
        owner CSharpCompilation,
        property IPropertySymbol,
        repository IReadOnlyList[CSharpCompilation]?
    ) bool {
        let run = NullArgumentRunForSymbol(owner, property, repository)
        let keys = NullArgumentKeys(OriginalNullArgumentDeclaration(property))
        if run == nil || keys.Count == 0 {
            return false
        }
        let key = CanonicalNullArgumentKey(keys[0], run)
        return run.ContractPinnedHierarchy.Contains(key) && run.LiteralPropertyWrites.Contains(key)
    }

    private func NullArgumentRunForSymbol(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        collectionElement bool = false,
        pinned bool = false
    ) NullArgumentRun? {
        // Only a declaration this migration emits can be repainted. The seed
        // side needs no such test: a sibling project that binds the callee
        // through its emitted reference assembly still records the call.
        let original ISymbol? = if collectionElement {
            NullArgumentCollectionElementDeclaration(symbol)
        } else {
            OriginalNullArgumentDeclaration(symbol)
        }
        if compilation == nil ||
            original == nil ||
            !pinned &&
            !(
                if collectionElement {
                    IsNullArgumentCollectionElementCandidate(original)
                } else {
                    IsNullArgumentCandidate(original)
                }
            ) ||
            !IsDeclaredInThisRun(compilation, original, siblingCompilations) {
            return nil
        }
        let keys = if collectionElement {
            NullArgumentCollectionElementKeys(original)
        } else {
            NullArgumentKeys(original)
        }
        if keys.Count == 0 {
            return nil
        }
        let graphs = NullArgumentGraphsFor(compilation, siblingCompilations)
        return if graphs == nil { nil } else { NullArgumentRunFor(graphs) }
    }

    private func NullArgumentGraphsFor(
        compilation CSharpCompilation,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        requireSeeds bool = true
    ) List[NullArgumentGraph]? {
        // The compilation being translated first, then the siblings in the
        // order the run supplied them: the answer is an existential OR, so the
        // order cannot change it, and no hash order is ever iterated.
        let graphs = List[NullArgumentGraph]()
        graphs.Add(NullArguments.GetValue(compilation, ComputeNullArgumentSeeds))
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil && !object.ReferenceEquals(sibling, compilation) {
                    graphs.Add(NullArguments.GetValue(sibling, ComputeNullArgumentSeeds))
                }
            }
        }
        if requireSeeds &&
            !graphs.Any((g NullArgumentGraph) -> g.Seeds.Count != 0 || g.NullableHierarchySeeds.Count != 0) {
            return nil
        }
        // Some compilation has a null argument, so the forwarding edges can
        // matter. They are built once per compilation and only now.
        for graph in graphs {
            EnsureNullArgumentForwarding(graph, graphs)
        }
        return graphs
    }

    /// Issue #3848 (family B): whether [`symbol`](paramref) is an
    /// evidence-decided generated declaration of ARRAY type whose ELEMENT slot
    /// some source writes a maybe-null value into — `Command.Arguments`
    /// (a generated `object[]`) written `[uri, range.Start]` with
    /// `uri` a hand-authored `string?`.
    ///
    /// <b>This is #3676/#3851's rule at element granularity, NOT #3930's
    /// forwarding rule.</b> Nothing is forwarded here and nothing is seeded from
    /// a promoted declaration: `uri` is an ordinary, compiler-CHECKED
    /// `string?` parameter, and (cref:IsPromotedByPureForwarding)
    /// rejects a parameter read outright (clause 6). What makes the write
    /// admissible in C# and inadmissible in G# is the same single fact #3676
    /// found: the sink is declared in an `<auto-generated/>` file, so
    /// the compiler suppressed the CS8601 it would otherwise have raised for
    /// storing a maybe-null value into a non-null element slot, and the
    /// annotation was therefore never checked against this write. Believe the
    /// write.
    ///
    /// <b>The ELEMENT, never the array (ADR-0132).</b> The promotion this
    /// evidence licenses is `object[]` → `[]object?`, an
    /// element-nullable array. It is emphatically not `[]object` →
    /// `([]object)?`: the array reference itself is not null here, one of
    /// the values in it is. Declaration-level promotion
    /// ((cref:IsGeneratedDeclarationAssignedNull)) answers the other
    /// question and is deliberately left alone — a collection expression's own
    /// flow state is `NotNull`, so it never fires on this shape at all.
    ///
    /// <b>Scope.</b> Fields and properties only, whose declared type is an
    /// array of an unannotated REFERENCE element type, written by an
    /// array-shaped literal (a collection expression, or an array creation with
    /// an initializer) in an assignment — which is also the object-initializer
    /// member shape — or in a field/property initializer. That is exactly the
    /// node population (cref:IsGeneratedDeclarationAssignedNull) already
    /// collects; only the granularity of the evidence differs. A spread element
    /// (`[..xs]`) contributes no evidence: its elements are not visible
    /// here, so the conservative answer is "no".
    /// @param compilation The compilation being translated.
    /// @param symbol The declaration symbol to test.
    /// @param siblingCompilations Other projects loaded in the same run, or `null`.
    /// @returns `true` when a maybe-null element is written into the declaration.
    func IsGeneratedArrayElementAssignedNull(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if compilation == nil ||
            !((symbol is IFieldSymbol || symbol is IPropertySymbol)) ||
            !IsEvidenceDecidedGeneratedDeclaration(symbol) ||
            !HasPromotableArrayElement(symbol) ||
            symbol!!.OriginalDefinition.GetDocumentationCommentId() is not{} id {
            return false
        }
        // The same existential union `IsGeneratedDeclarationAssignedNull` takes,
        // and for the same reason: a declaration must translate identically
        // whichever project of the run is being emitted.
        if NullArrayElementTargets(compilation).Contains(id) {
            return true
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil && NullArrayElementTargets(sibling).Contains(id) {
                    return true
                }
            }
        }
        return false
    }

    /// Issue #3848 (family B): whether [`symbol`](paramref) declares an
    /// array whose element type is an unannotated reference type — the only
    /// shape whose element slot there is anything to widen.
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when the element slot is promotable.
    func HasPromotableArrayElement(symbol ISymbol?) bool -> switch symbol {
        case field is IFieldSymbol: IsPromotableArrayElement(
            TranslationContext.GetRawCSharpFieldType(field, RawRoslynTypeReason.PrePassAnalysis)
        )
        case property is IPropertySymbol: IsPromotableArrayElement(
            TranslationContext.GetRawCSharpPropertyType(property, RawRoslynTypeReason.PrePassAnalysis)
        )
        default: false
    }

    /// Issue #3848 (family A): whether [`symbol`](paramref) is promoted to
    /// `T?` because a promoted GENERATED declaration's nullability reaches
    /// it along one or more <em>pure forwarding edges</em>.
    ///
    /// <b>The rule, stated exactly.</b> A method `F` is a PURE
    /// FORWARDER of a promoted source when every one of the following holds.
    /// Each clause is a restriction; drop any one and the rule admits a shape
    /// whose value set is not the target's.
    ///
    /// 1. `F` is a `MethodDeclarationSyntax` in source — not a property getter (a property forwarding
    /// another property must keep its declared type; see the `SourceScope` remarks and #1354/#2167), not a
    /// lambda, not a local function.
    /// 2. `F`'s return type is an unannotated reference type: there is something to promote and it is not
    /// already `T?`.
    /// 3. `F` OWNS its signature — not an override, not an explicit or implicit interface implementation.
    /// Repainting an inherited return type desynchronises the two G# signatures (gsc GS0185/GS0386/GS0387),
    /// the same guard (cref:IsEvidenceDecidedGeneratedDeclaration) applies.
    /// 4. `F` is not `async`, does not return by `ref`, and contains no `yield`: in each of those the
    /// declared type is not the type of the forwarded value.
    /// 5. `F` has AT LEAST ONE exit — an arrow body, or `return` statements of its own (those inside a
    /// nested lambda or local function belong to that nested body, not to `F`). Without this clause a
    /// `=> throw new …` method would satisfy "every exit forwards" vacuously.
    /// 6. EVERY exit expression is, after stripping parentheses, DIRECTLY a call of, or a field/property
    /// read of, a symbol that is already promoted — a generated declaration with direct null evidence
    /// ((cref:IsGeneratedDeclarationAssignedNull)) or a pure forwarder found in an earlier hop. Nothing
    /// else qualifies. Not a local or parameter read (a different slot, written who-knows-where), not a
    /// conditional or switch expression (an arm may substitute a value), not `??` (which REMOVES null and
    /// would promote a method that provably never returns one), not an object creation, cast, or any other
    /// operation. If the body does anything to the value other than hand it straight back, the edge is not
    /// pure and promotion stops.
    ///
    /// <b>Multiple targets are allowed.</b> Clause 6 is per-exit, so a
    /// method with two `return`s forwarding two DIFFERENT promoted callees
    /// qualifies — its value set is the union of two promoted value sets, which
    /// is promoted. This is not a loosening: it is what the motivating site
    /// needs. `CodeLensComputer.GetDocumentUri` returns
    /// `DocumentUri.FromFileSystemPath(…)` on one path and
    /// `DocumentUri.From(fallback)` on the other, both generated and both
    /// promoted.
    ///
    /// <b>The second half: a promoted forward is write evidence, but only
    /// for GENERATED STORAGE sinks.</b> A pure-forward expression written into a
    /// FIELD or PROPERTY that (cref:IsEvidenceDecidedGeneratedDeclaration)
    /// accepts promotes that declaration too — this is what carries
    /// `GetDocumentUri`'s nullability into the generated
    /// `Location.Uri` slot instead of parking a `!!` one frame up.
    /// The generated restriction is the whole safety boundary: in generated
    /// code the C# compiler suppressed its nullable diagnostics, so the
    /// annotation was never checked against this write and the write is the
    /// better evidence. In hand-authored, nullable-ENABLED code the compiler
    /// DID check, so the annotation stands and the ordinary use-site
    /// forgiveness pass still emits its `!!` there.
    ///
    /// <b>Bounded, and seeded only from generated code.</b> The closure
    /// iterates at most (cref:MaxForwardingHops) times, so an overload
    /// chain forwarder→forwarder→real method propagates, and an arbitrarily
    /// long one does not. Every chain must terminate at a generated
    /// declaration with direct null evidence; nothing in a fully hand-authored
    /// graph can seed it. That is what keeps this from being #2113's
    /// whole-program taint fixpoint, which #3676 rejected for nullable-enabled
    /// compilations after it over-promoted the `LspJson.Options` chain
    /// across ordinary argument edges.
    /// @param compilation The compilation being translated.
    /// @param symbol The declaration symbol to test.
    /// @param siblingCompilations Other projects loaded in the same run, or `null`.
    /// @returns `true` when forwarded generated-null evidence promotes the symbol.
    func IsPromotedByPureForwarding(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if compilation == nil || symbol == nil || symbol.OriginalDefinition.GetDocumentationCommentId() is not{} id {
            return false
        }
        // Same existential union as `IsGeneratedDeclarationAssignedNull`: a
        // declaration must translate identically whichever project is being
        // emitted, so the answer is the OR over every compilation in the run.
        if ForwardingPromotions(compilation).Contains(id) {
            return true
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil && ForwardingPromotions(sibling).Contains(id) {
                    return true
                }
            }
        }
        return false
    }

    /// Issue #3694: whether [`symbol`](paramref) declares — with
    /// (cref:AllowNullAttributeName) — that `null` is an accepted
    /// INPUT even though its type is annotated non-nullable. C# splits a
    /// declaration's nullability into an input and an output contract, so
    /// `[AllowNull] T P { get; set; }` means "the setter takes
    /// `T?`, the getter returns `T`". G#, like Kotlin, has ONE
    /// nullability per declaration, so the only rendering that admits the
    /// writes the C# genuinely accepts is `T?`.
    ///
    /// The answer is a property of the DECLARATION alone — no consumer
    /// evidence and no taint fixpoint — so every compilation in a run that
    /// sees the symbol computes the same result, which is what lets a
    /// cross-project write site trust that the referenced project's migrated
    /// declaration really will be nullable.
    ///
    /// The attribute is looked up on the symbol itself, on a property setter's
    /// `value` parameter (where the C# compiler also accepts it), and on
    /// the SOURCE base or interface declaration an overriding/implementing
    /// member inherits its signature from — a member whose base is
    /// `[AllowNull]` must be promoted with it or the two G# signatures no
    /// longer match (gsc GS0185/GS0386).
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when null is an accepted input for the declaration.
    func HasAllowNullWriteContract(symbol ISymbol?) bool {
        // Scoped to declarations this migration EMITS. A metadata-only symbol
        // (the BCL, a NuGet package) keeps whatever contract its assembly
        // already carries — gsc imports `[AllowNull] T` as plain `T` — so
        // widening the translator's view of it would only manufacture
        // mismatches at sites gsc still binds non-nullably.
        if symbol == nil || symbol.OriginalDefinition.DeclaringSyntaxReferences.Length == 0 {
            return false
        }
        for candidate in AllowNullContractSites(symbol.OriginalDefinition) {
            if candidate != nil && CarriesAllowNull(candidate) {
                return true
            }
        }
        return false
    }

    /// Reads the nullable output contract of a source method and its inherited source signatures.
    internal func HasMaybeNullReturnContract(compilation Compilation?, symbol ISymbol?) bool {
        var compilation = compilation
        if symbol is not IMethodSymbol method {
            return false
        }
        var definition = Canonical(method) as IMethodSymbol
        if TryGetSourceMember(compilation, definition, out var owner, out var source) {
            compilation = owner
            definition = source as IMethodSymbol
        }
        if definition == nil {
            return false
        }
        if definition.DeclaringSyntaxReferences.Length == 0 {
            return false
        }
        if CarriesMaybeNullReturn(definition) {
            return true
        }
        for inherited in InheritedDeclarations(definition).OfType[IMethodSymbol]() {
            let contract = if TryGetSourceMember(compilation, inherited, out _, out var inheritedSource) {
                inheritedSource as IMethodSymbol
            } else {
                inherited
            }
            if contract != nil && CarriesMaybeNullReturn(contract) {
                return true
            }
        }
        return false
    }

    /// Resolves a member only when its full assembly identity belongs to this migration.
    internal func TryGetSourceMember(
        compilation Compilation?,
        symbol ISymbol?,
        out owner CSharpCompilation?,
        out source ISymbol?
    ) bool {
        owner = nil
        source = nil
        if compilation == nil || symbol?.ContainingAssembly is not{} assembly {
            return false
        }
        let known = SourceAssemblies.GetValue(compilation, (current Compilation) -> SourceAssemblySet(current))
        lock known.Names {
            if !known.Compilations.TryGetValue(assembly.Identity, out var candidate) {
                return false
            }
            owner = candidate
        }
        source = RunSourceDeclarations(Canonical(symbol)!!, []Compilation{owner!!}).FirstOrDefault()
        let sourceOwner = owner!!
        if source == nil &&
            (
                symbol.DeclaringSyntaxReferences.Any(
                    (reference SyntaxReference) -> sourceOwner.ContainsSyntaxTree(reference.SyntaxTree)
                ) ||
                    (
                        symbol is IMethodSymbol{MethodKind: MethodKind.DelegateInvoke} &&
                            symbol
                                .ContainingType
                                .DeclaringSyntaxReferences
                                .Any(
                                    (reference SyntaxReference) -> sourceOwner.ContainsSyntaxTree(reference.SyntaxTree)
                                )
                    )
            ) {
            source = Canonical(symbol)
        }
        return source != nil
    }

    /// Reads the emitted reference-return contract, independently from its awaited result.
    internal func ReturnContractIsNullable(compilation Compilation, method IMethodSymbol) bool {
        if HasDeclaredNullableReferenceReturn(method) {
            return true
        }
        if TryGetSourceMember(compilation, method, out var owner, out var source) {
            return ReturnContracts.GetValue(owner!!, ComputeReturnContracts).Nullable.Contains(source!!)
        }
        return TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType &&
            IsImportedStatedNullablePosition(method, compilation)
    }

    private func HasDeclaredNullableReferenceReturn(method IMethodSymbol) bool ->
    !method.IsAsync &&
        TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType &&
        IsDeclaredNullablePosition(
            TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
        )

    internal func ReturnContractIsPromoted(compilation Compilation, method IMethodSymbol) bool ->
    ValueContractIsPromoted(compilation, method)

    internal func ValueContractIsPromoted(compilation Compilation, symbol ISymbol) bool {
        if !TryGetSourceMember(compilation, symbol, out var owner, out var source) {
            return false
        }
        let graph = ReturnContracts.GetValue(owner!!, ComputeReturnContracts)
        return if source is IMethodSymbol {
            !IsDeclaredNullablePosition(SymbolDeclaredType(source)) && graph.Nullable.Contains(source)
        } else {
            graph.PromotedFlow.Contains(source!!)
        }
    }

    internal func ValueFlowIsPromoted(compilation Compilation, symbol ISymbol) bool ->
    TryGetSourceMember(compilation, symbol, out var owner, out var source) &&
        ReturnContracts.GetValue(owner!!, ComputeReturnContracts).PromotedFlow.Contains(source!!)

    internal func StoredAwaitedResultIsTainted(
        compilation CSharpCompilation,
        symbol ISymbol,
        siblings IReadOnlyList[CSharpCompilation]?
    ) bool {
        let target = Canonical(symbol)!!
        let pending = Queue[(Owner Compilation, Symbol ISymbol, AwaitDepth int32)]()
        pending.Enqueue((compilation, target, 1))
        let tainted = HashSet[ISymbol](SymbolEqualityComparer.Default)
        let edges = List[(Target ISymbol, Source ISymbol)]()
        CollectSourceEdges(target, pending, tainted, edges)
        return AwaitedSourcesAreTainted(compilation, target, tainted, edges, siblings)
    }

    internal func AwaitedExpressionResultIsNullable(
        compilation CSharpCompilation,
        value ExpressionSyntax,
        model SemanticModel,
        siblings IReadOnlyList[CSharpCompilation]?
    ) bool {
        let unwrapped = UnwrapConfigureAwait(value, model)
        let type = TranslationContext.GetRawCSharpExpressionType(model, unwrapped, RawRoslynTypeReason.PrePassAnalysis)
        if type is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} || !IsTaskLike(type) {
            return false
        }
        let result = UnwrapAwaitedType(type)
        if !result.IsReferenceType {
            return false
        }
        if IsDeclaredNullablePosition(result) {
            return true
        }
        if !IsEligibleTupleLeaf(result) {
            return false
        }
        let target = model.GetEnclosingSymbol(unwrapped.SpanStart) ?? compilation.Assembly
        let tainted = HashSet[ISymbol](SymbolEqualityComparer.Default)
        let edges = List[(Target ISymbol, Source ISymbol)]()
        AddEdges(target, unwrapped, model, tainted, edges, position: ScalarFlowPosition.AwaitedResult)
        return AwaitedSourcesAreTainted(compilation, target, tainted, edges, siblings)
    }

    private func AwaitedSourcesAreTainted(
        compilation CSharpCompilation,
        target ISymbol,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        siblings IReadOnlyList[CSharpCompilation]?
    ) bool {
        return tainted.Contains(target) ||
            edges.Any(
                (edge(Target ISymbol, Source ISymbol)) ->
                if TryGetSourceMember(compilation, edge.Source, out var owner, out var source) {
                    IsTainted(owner, source, siblings)
                } else {
                    IsTainted(compilation, edge.Source, siblings)
                }
            )
    }

    internal func IsReferenceReturnEnvelope(method IMethodSymbol) bool -> TranslationContext
        .GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
        .IsReferenceType &&
        HasProjectedReturnResult(method)

    private func HasProjectedReturnResult(method IMethodSymbol) bool ->
    !SymbolEqualityComparer.Default.Equals(
        TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis),
        SymbolValueType(method)
    )

    // A C# iterator method (`yield return`) always returns a non-null state-machine
    // `IEnumerable<T>`; its taint in this analyzer represents its yielded element `T`,
    // never a nullable outer `IEnumerable<T>?` envelope.
    private func IsSourceIteratorEnvelope(owner Compilation, method IMethodSymbol) bool {
        let original = method.OriginalDefinition
        if TranslationContext.GetRawCSharpReturnType(
            original,
            RawRoslynTypeReason.PrePassAnalysis
        ) is not INamedTypeSymbol enumerable ||
            !enumerable.IsGenericType ||
            enumerable.Name != "IEnumerable" {
            return false
        }
        let bodySource = original.PartialImplementationPart ?? original
        if bodySource.DeclaringSyntaxReferences.IsDefaultOrEmpty {
            return false
        }
        for reference in bodySource.DeclaringSyntaxReferences {
            if reference.GetSyntax() is MethodDeclarationSyntax methodDecl {
                let effective = TranslationContext.GetEffectiveDeclaration(
                    methodDecl,
                    owner
                ) as MethodDeclarationSyntax ??
                    methodDecl
                let body SyntaxNode? = cast[SyntaxNode](effective.Body) ?? effective.ExpressionBody
                if body != nil &&
                    body
                        .DescendantNodes((n SyntaxNode) -> !(n is LocalFunctionStatementSyntax))
                        .OfType[YieldStatementSyntax]()
                        .Any() {
                    return true
                }
            }
        }
        return false
    }

    private func CollectSourceOwnerClosure(compilation Compilation) List[CSharpCompilation] {
        let owners = List[CSharpCompilation]()
        let pending = Queue[Compilation]()
        let visited = HashSet[Compilation]()
        pending.Enqueue(compilation)
        while pending.Count != 0 {
            let current = pending.Dequeue()
            if !visited.Add(current) {
                continue
            }
            if current is CSharpCompilation csharp {
                owners.Add(csharp)
            }
            let known = SourceAssemblies.GetValue(current, (item Compilation) -> SourceAssemblySet(item))
            lock known.Names {
                for owner in known.Compilations.Values {
                    if !visited.Contains(owner) {
                        pending.Enqueue(owner)
                    }
                }
            }
        }
        return owners
    }

    private func CollectOwnerReturnSummary(compilation Compilation) ReturnContractGraph {
        CompilationMeasurements.Count("translation.return_contract_owner_scans")
        let summary = ReturnContractGraph()
        if compilation is not CSharpCompilation owner {
            return summary
        }
        summary.Owners.UnionWith(CollectSourceOwnerClosure(owner))
        let tupleEdges = List[(Target TupleElementKey, Source TupleElementKey)]()
        for root in TranslationContext.GetEffectiveSyntaxRoots(owner) {
            for candidate in TranslationContext.GetEffectiveNodes(root, owner) {
                CompilationMeasurements.Count("translation.return_contract_syntax_node_visits")
                let syntax = TranslationContext.GetEffectiveDeclaration(candidate, owner, out var model)
                if syntax is RefExpressionSyntax reference && RefStorageDestination(reference, model) is {} target {
                    CollectRefValueContractEdges(target, reference.Expression, model, tupleEdges)
                }
                for (parameter, value) in EnumerateArgumentValueFlows(syntax, model, includeGuarded: true) {
                    if parameter.RefKind == RefKind.Out {
                        CollectRefValueContractEdges(parameter, value, model, tupleEdges)
                    } else {
                        AddValueContractFlows(owner, parameter, value, model, summary, tupleEdges, isCallBoundary: true)
                    }
                }
                for (receiver, parameter) in EnumerateRefOutputFlows(syntax, model) {
                    if GetValueContractNode(owner, receiver, summary) is {} receiverNode {
                        receiverNode.Sources.Add((owner, parameter, false, 0, false))
                    }
                }
                let methodDeclaration = syntax is MethodDeclarationSyntax or
                    LocalFunctionStatementSyntax or
                    AnonymousFunctionExpressionSyntax or
                    DelegateDeclarationSyntax
                let propertyDeclaration = syntax is PropertyDeclarationSyntax or IndexerDeclarationSyntax
                let assignment = syntax as AssignmentExpressionSyntax
                if assignment != nil &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    TryResolveTupleElementSource(assignment.Left, model, out var tupleTarget) &&
                    GetValueContractNode(
                        owner,
                        tupleTarget.ContractSymbol,
                        summary,
                        tupleTarget.ContractPath
                    ) is {} tupleStorage {
                    AddValueContractFlow(tupleStorage, assignment.Right, model)
                }
                if assignment != nil &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    assignment.Left is TupleExpressionSyntax or
                    DeclarationExpressionSyntax {
                    let tupleReads = List[(Target ISymbol, Source TupleElementKey)]()
                    CollectDeconstructionFlow(
                        assignment.Left,
                        assignment.Right,
                        model,
                        HashSet[ISymbol](SymbolEqualityComparer.Default),
                        List[(Target ISymbol, Source ISymbol)](),
                        tupleReads,
                        valueFlow: (target ISymbol?, value ExpressionSyntax?) -> {
                            if value != nil && GetValueContractNode(owner, target, summary) is {} storage {
                                AddValueContractFlow(storage, value, model)
                            }
                        }
                    )
                    for (target, source) in tupleReads {
                        GetValueContractNode(owner, target, summary)?.TupleSources.Add((source, false))
                    }
                }
                if !methodDeclaration &&
                    !propertyDeclaration &&
                    syntax is not VariableDeclaratorSyntax and
                    not ParameterSyntax &&
                    (assignment == nil || !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression)) {
                    continue
                }
                let declared = switch syntax {
                    case lambda is AnonymousFunctionExpressionSyntax: model.GetSymbolInfo(lambda).Symbol
                    case declaration is DelegateDeclarationSyntax: (
                        model.GetDeclaredSymbol(declaration) as INamedTypeSymbol
                    )?.DelegateInvokeMethod
                    case write is AssignmentExpressionSyntax: model.GetSymbolInfo(write.Left).Symbol
                    default: TranslationContext.GetEffectiveDeclaredSymbol(model, syntax)
                }
                GetValueContractNode(owner, declared, summary)
                let expressions = List[ExpressionSyntax]()
                switch syntax {
                    case declaration is MethodDeclarationSyntax {
                        expressions.AddRange(
                            EnumerateReturnValues(declaration.ExpressionBody?.Expression, declaration.Body)
                        )
                    }
                    case local is LocalFunctionStatementSyntax {
                        expressions.AddRange(EnumerateReturnValues(local.ExpressionBody?.Expression, local.Body))
                    }
                    case lambda is AnonymousFunctionExpressionSyntax {
                        expressions.AddRange(
                            EnumerateReturnValues(lambda.Body as ExpressionSyntax, lambda.Body as BlockSyntax)
                        )
                    }
                    case property is PropertyDeclarationSyntax {
                        expressions.AddRange(
                            EnumeratePropertyReturnValues(property.ExpressionBody?.Expression, property.AccessorList)
                        )
                        if property.Initializer is {} initializer {
                            expressions.Add(initializer.Value)
                        }
                    }
                    case indexer is IndexerDeclarationSyntax {
                        expressions.AddRange(
                            EnumeratePropertyReturnValues(indexer.ExpressionBody?.Expression, indexer.AccessorList)
                        )
                    }
                    case variable is VariableDeclaratorSyntax {
                        if variable.Initializer is {} initializer {
                            expressions.Add(initializer.Value)
                        }
                    }
                    case write is AssignmentExpressionSyntax {
                        expressions.Add(write.Right)
                    }
                }
                for expression in expressions {
                    AddValueContractFlows(owner, declared, expression, model, summary, tupleEdges)
                }
            }
        }
        for (target, source) in tupleEdges {
            GetValueContractNode(owner, target.ContractSymbol, summary, target.ContractPath)?.TupleSources.Add(
                (source, false)
            )
            GetValueContractNode(owner, source.ContractSymbol, summary, source.ContractPath)
        }
        let contractEdges = List[(Target ISymbol, Source ISymbol)]()
        CollectInterfaceImplementationEdges(owner, contractEdges, ScalarFlowPosition.Value)
        CollectOverrideContractEdges(owner, contractEdges, ScalarFlowPosition.Value)
        for root in TranslationContext.GetEffectiveSyntaxRoots(owner) {
            let model = TranslationContext.GetEffectiveSemanticModel(owner, root.SyntaxTree)
            for (delegateType, invoke, source) in EnumerateDelegateReturnFlows(root, model) {
                if IsSourceDelegateType(owner, delegateType) &&
                    GetValueContractNode(owner, invoke, summary) != nil &&
                    GetValueContractNode(owner, source, summary) != nil {
                    AddReturnContractEdges(invoke, source, contractEdges, ScalarFlowPosition.Value)
                }
            }
        }
        for (target, source) in contractEdges {
            if target is not IMethodSymbol and not IPropertySymbol and not IParameterSymbol {
                continue
            }
            if TryGetSourceMember(owner, target, out var targetOwner, out var targetDeclaration) &&
                TryGetSourceMember(owner, source, out var sourceOwner, out var sourceDeclaration) &&
                object.ReferenceEquals(targetOwner, sourceOwner) {
                summary.ContractEdges.Add((targetOwner!!, targetDeclaration!!, sourceDeclaration!!))
                if !object.ReferenceEquals(targetOwner, owner) {
                    summary.ExternallyAffectedOwners.Add(targetOwner!!)
                }
            }
        }
        for template in summary.OrderedNodes {
            if !object.ReferenceEquals(template.Owner, owner) &&
                (
                    template.Seed ||
                        template.UncheckedSeed ||
                        template.ResultSeed ||
                        template.Sources.Count != 0 ||
                        template.TupleSources.Count != 0
                ) {
                summary.ExternallyAffectedOwners.Add(template.Owner)
            }
        }
        return summary
    }

    // #7457: annotated code must not observe the new nullable result. The translator would assert it
    // in a non-null slot, where C# passes the null on. Such a method keeps its declared type.
    private func ApplyUncheckedSeeds(graph ReturnContractGraph, owners List[CSharpCompilation]) {
        if !graph.OrderedNodes.Any((node ReturnContractNode) -> node.UncheckedSeed) {
            return
        }
        let names = HashSet[string](
            graph.OrderedNodes.Select((node ReturnContractNode) -> node.Symbol.Name),
            StringComparer.Ordinal
        )
        let observed = HashSet[ISymbol](SymbolEqualityComparer.Default)
        let pending = Queue[ISymbol]()
        for owner in owners {
            for root in TranslationContext.GetEffectiveSyntaxRoots(owner) {
                let model = TranslationContext.GetEffectiveSemanticModel(owner, root.SyntaxTree)
                for name in TranslationContext.GetEffectiveNodes(root, owner).OfType[SimpleNameSyntax]() {
                    if !names.Contains(name.Identifier.ValueText) {
                        continue
                    }
                    let symbol = model.GetSymbolInfo(name).Symbol
                    if symbol != nil &&
                        (
                            model.GetNullableContext(name.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) ||
                                FillsAnnotatedSlot(name, model)
                        ) &&
                        TryGetSourceMember(owner, symbol, out _, out var source) &&
                        observed.Add(source!!) {
                        pending.Enqueue(source!!)
                    }
                }
            }
        }
        while pending.Count != 0 {
            if graph.Nodes.TryGetValue(pending.Dequeue(), out var node) {
                for item in node.Sources {
                    if TryGetSourceMember(item.Owner, item.Symbol, out _, out var source) && observed.Add(source!!) {
                        pending.Enqueue(source!!)
                    }
                }
            }
        }
        for node in graph.OrderedNodes {
            if node.UncheckedSeed && !observed.Contains(node.Symbol) {
                node.Seed = true
            }
        }
    }

    // Whether oblivious code passes or assigns this value to a slot that is declared non-null.
    private func FillsAnnotatedSlot(name SimpleNameSyntax, model SemanticModel) bool {
        var value ExpressionSyntax = name
        while value.Parent is ExpressionSyntax parent &&
            (
                parent is ParenthesizedExpressionSyntax ||
                    parent is MemberAccessExpressionSyntax member &&
                    member.Name == value ||
                    parent is InvocationExpressionSyntax call &&
                    call.Expression == value
            ) {
            value = parent
        }
        let slot ITypeSymbol? = switch value.Parent {
            case argument is ArgumentSyntax: SymbolDeclaredType(
                (model.GetOperation(argument) as IArgumentOperation)?.Parameter
            )
            case assignment is AssignmentExpressionSyntax when assignment.Right == value: SymbolDeclaredType(
                model.GetSymbolInfo(assignment.Left).Symbol
            )
            default: default(ITypeSymbol?)
        }
        return slot != nil &&
            slot.IsReferenceType &&
            !NullabilityImportAdapter.IsDeclaredOblivious(slot) &&
            !NullabilityImportAdapter.IsDeclaredNullable(slot)
    }

    private func ComputeReturnContracts(compilation Compilation) ReturnContractGraph {
        CompilationMeasurements.Count("translation.return_contract_graph_builds")
        let owners = CollectSourceOwnerClosure(compilation)
        let summaries = List[ReturnContractGraph](owners.Count)
        let dirtyOwners = HashSet[Compilation]()
        if compilation is CSharpCompilation rootOwner {
            dirtyOwners.Add(rootOwner)
        }
        for owner in owners {
            let summary = OwnerReturnSummaries.GetValue(owner, CollectOwnerReturnSummary)
            summaries.Add(summary)
            if summary.ExternallyAffectedOwners.Count != 0 {
                dirtyOwners.UnionWith(summary.ExternallyAffectedOwners)
            }
        }
        let activeOwners = List[CSharpCompilation]()
        let activeSummaries = List[ReturnContractGraph]()
        for var i = 0; i < owners.Count; i++ {
            let owner = owners[i]
            let summary = summaries[i]
            if dirtyOwners.Contains(owner) || summary.Owners.Overlaps(dirtyOwners) {
                activeOwners.Add(owner)
                activeSummaries.Add(summary)
            }
        }
        let graph = ReturnContractGraph()
        graph.Owners.UnionWith(activeOwners)
        let nodes = graph.Nodes
        let valueNodes = graph.OrderedNodes
        let sourceContractEdges = List[(Target ISymbol, Source ISymbol)]()
        for summary in activeSummaries {
            for template in summary.OrderedNodes {
                var targetNode ReturnContractNode
                if template.TuplePath.Length == 0 {
                    if nodes.TryGetValue(template.Symbol, out var existing) {
                        targetNode = existing
                        targetNode.Seed |= template.Seed
                        targetNode.UncheckedSeed |= template.UncheckedSeed
                        targetNode.ResultSeed |= template.ResultSeed
                    } else {
                        targetNode = ReturnContractNode(
                            template.Owner,
                            template.Symbol,
                            template.Seed,
                            template.CanBeNullable
                        )
                        targetNode.ResultSeed = template.ResultSeed
                        targetNode.UncheckedSeed = template.UncheckedSeed
                        nodes.Add(template.Symbol, targetNode)
                        valueNodes.Add(targetNode)
                    }
                } else {
                    let tupleKey = TupleElementKey(template.Symbol, template.TuplePath)
                    if graph.TupleNodes.TryGetValue(tupleKey, out var existingTuple) {
                        targetNode = existingTuple
                        targetNode.Seed |= template.Seed
                        targetNode.UncheckedSeed |= template.UncheckedSeed
                        targetNode.ResultSeed |= template.ResultSeed
                    } else {
                        targetNode = ReturnContractNode(
                            template.Owner,
                            template.Symbol,
                            template.Seed,
                            template.CanBeNullable
                        )
                        targetNode.ResultSeed = template.ResultSeed
                        targetNode.TuplePath = template.TuplePath
                        graph.TupleNodes.Add(tupleKey, targetNode)
                        valueNodes.Add(targetNode)
                    }
                }
                if template.Sources.Count != 0 {
                    targetNode.Sources.AddRange(template.Sources)
                }
                if template.TupleSources.Count != 0 {
                    targetNode.TupleSources.AddRange(template.TupleSources)
                }
            }
        }
        for summary in activeSummaries {
            for (_, targetDeclaration, sourceDeclaration) in summary.ContractEdges {
                if nodes.TryGetValue(targetDeclaration, out var targetNode) &&
                    nodes.TryGetValue(sourceDeclaration, out var sourceNode) &&
                    object.ReferenceEquals(targetNode.Owner, sourceNode.Owner) {
                    targetNode.Sources.Add((sourceNode.Owner, sourceNode.Symbol, false, 0, false))
                    sourceContractEdges.Add((targetDeclaration, sourceDeclaration))
                }
            }
        }
        ApplyUncheckedSeeds(graph, activeOwners)
        let fixedReturns = HashSet[ReturnContractNode]()
        let fixedQueue = Queue[ReturnContractNode]()
        for node in valueNodes {
            if node.TuplePath.Length != 0 {
                if !IsDeclaredNullablePosition(TuplePositionType(node.Symbol, node.TuplePath)) &&
                    !CanPromoteTuplePosition(node.Owner, node.Symbol, node.TuplePath) {
                    if fixedReturns.Add(node) {
                        fixedQueue.Enqueue(node)
                    }
                }
                continue
            }
            if HasFixedReturnContract(node, graph) && fixedReturns.Add(node) {
                fixedQueue.Enqueue(node)
            }
        }
        let fixedDependents = Dictionary[ReturnContractNode, List[ReturnContractNode]]()
        for (target, source) in sourceContractEdges {
            if nodes.TryGetValue(source, out var sourceNode) && nodes.TryGetValue(target, out var targetNode) {
                if !fixedDependents.TryGetValue(sourceNode, out var targets) {
                    targets = List[ReturnContractNode]()
                    fixedDependents.Add(sourceNode, targets)
                }
                targets.Add(targetNode)
            }
        }
        CompilationMeasurements.Count("translation.return_contract_fixed_iterations")
        while fixedQueue.Count != 0 {
            let sourceNode = fixedQueue.Dequeue()
            if fixedDependents.TryGetValue(sourceNode, out var targets) {
                for targetNode in targets {
                    CompilationMeasurements.Count("translation.return_contract_fixed_edge_visits")
                    if fixedReturns.Add(targetNode) {
                        fixedQueue.Enqueue(targetNode)
                    }
                }
            }
        }
        let dependents = Dictionary[ReturnContractNode, List[(Target ReturnContractNode, RequiresPromotion bool)]]()
        let projectedDependentsOfNode = Dictionary[
            ReturnContractNode,
            List[(State ProjectedQueryState, RequiresPromotion bool)]
        ]()
        let projectedStates = Dictionary[ProjectedQueryKey, ProjectedQueryState](ProjectedQueryKeyComparer.Instance)
        let expandQueue = Queue[ProjectedQueryState]()
        let stateQueue = Queue[ProjectedQueryState]()
        let initialNullableSeeds = HashSet[ReturnContractNode]()
        let initialPromotedSeeds = HashSet[ReturnContractNode]()
        let nodeProjectedNullable = Dictionary[ReturnContractNode, List[ProjectedQueryState]]()
        let nodeProjectedPromoted = Dictionary[ReturnContractNode, List[ProjectedQueryState]]()
        for node in valueNodes {
            if !node.CanBeNullable || fixedReturns.Contains(node) {
                continue
            }
            let autoPromotesMethod = node.Symbol is IMethodSymbol &&
                !IsDeclaredNullablePosition(
                    if node.TuplePath.Length == 0 {
                        SymbolDeclaredType(node.Symbol)
                    } else {
                        TuplePositionType(node.Symbol, node.TuplePath)
                    }
                )
            for item in node.Sources {
                if item.Guarded {
                    continue
                }
                if item.AwaitDepth == 0 {
                    if TryGetSourceMember(item.Owner, item.Symbol, out var srcOwner, out var srcSymbol) &&
                        graph.Owners.Contains(srcOwner!!) &&
                        nodes.TryGetValue(srcSymbol!!, out var depNode) {
                        AddReturnContractDependency(dependents, depNode, node, item.Narrowed)
                    }
                } else {
                    WireNodeProjectedSource(
                        item.Owner,
                        item.Symbol,
                        graph,
                        item.AwaitDepth,
                        item.Narrowed,
                        node,
                        forPromotion: false,
                        projectedStates,
                        expandQueue,
                        stateQueue,
                        initialNullableSeeds,
                        nodeProjectedNullable
                    )
                    if !autoPromotesMethod {
                        WireNodeProjectedSource(
                            item.Owner,
                            item.Symbol,
                            graph,
                            item.AwaitDepth,
                            true,
                            node,
                            forPromotion: true,
                            projectedStates,
                            expandQueue,
                            stateQueue,
                            initialPromotedSeeds,
                            nodeProjectedPromoted
                        )
                    }
                }
            }
            for item in node.TupleSources {
                if item.Guarded {
                    continue
                }
                if TryGetSourceMember(node.Owner, item.Source.ContractSymbol, out var srcOwner, out var srcSymbol) &&
                    graph.Owners.Contains(srcOwner!!) {
                    var depNode ReturnContractNode?
                    if item.Source.ContractPath.Length == 0 {
                        let _ = nodes.TryGetValue(srcSymbol!!, out depNode)
                    } else {
                        let _ = graph.TupleNodes.TryGetValue(
                            TupleElementKey(srcSymbol, item.Source.ContractPath),
                            out depNode
                        )
                    }
                    if depNode != nil {
                        AddReturnContractDependency(dependents, depNode, node, false)
                    }
                }
            }
        }
        while expandQueue.Count != 0 {
            let state = expandQueue.Dequeue()
            CompilationMeasurements.Count("translation.return_contract_node_visits")
            if state.Satisfied {
                continue
            }
            let atValueRoot = state.Node.TuplePath.Length == 0 &&
                state.Node.Symbol is IMethodSymbol{IsAsync: true} &&
                state.AwaitDepth == 1
            for item in state.Node.Sources {
                CompilationMeasurements.Count("translation.return_contract_edge_visits")
                if atValueRoot && item.Guarded {
                    continue
                }
                let nextDepth = state.AwaitDepth + item.AwaitDepth
                let nextReq = state.RequirePromotion || (atValueRoot && item.Narrowed)
                if nextDepth == 0 {
                    if !nextReq && item.Symbol is IMethodSymbol method && HasDeclaredNullableReferenceReturn(method) {
                        MarkProjectedStateSatisfied(state, stateQueue)
                        break
                    }
                    if TryGetSourceMember(item.Owner, item.Symbol, out var depOwner, out var depSymbol) &&
                        graph.Owners.Contains(depOwner!!) {
                        if nodes.TryGetValue(depSymbol!!, out var depNode) {
                            AddProjectedNodeDependency(projectedDependentsOfNode, depNode, state, nextReq)
                        } else if !nextReq &&
                            depSymbol is not IMethodSymbol &&
                            !IsInferredStorage(depSymbol) &&
                            IsDeclaredNullablePosition(SymbolDeclaredType(depSymbol)) {
                            MarkProjectedStateSatisfied(state, stateQueue)
                            break
                        }
                    } else if ReturnSourceIsNullable(item.Owner, item.Symbol, graph, nextReq, 0) {
                        MarkProjectedStateSatisfied(state, stateQueue)
                        break
                    }
                } else {
                    if ProjectedSourceType(item.Symbol, nextDepth, string.Empty) == nil {
                        continue
                    }
                    if !nextReq && ProjectedSourceTypeIsNullable(item.Symbol, nextDepth, string.Empty) {
                        MarkProjectedStateSatisfied(state, stateQueue)
                        break
                    }
                    if !TryGetSourceMember(item.Owner, item.Symbol, out var nextOwner, out var nextSymbol) {
                        continue
                    }
                    if !graph.Owners.Contains(nextOwner!!) {
                        if ReturnSourceIsNullable(item.Owner, item.Symbol, graph, nextReq, nextDepth) {
                            MarkProjectedStateSatisfied(state, stateQueue)
                            break
                        }
                    } else if nodes.TryGetValue(nextSymbol!!, out var nextNode) {
                        let child = GetOrCreateProjectedState(
                            nextNode,
                            nextDepth,
                            nextReq,
                            projectedStates,
                            expandQueue,
                            stateQueue
                        )
                        child.DependentStates.Add(state)
                        if child.Satisfied {
                            MarkProjectedStateSatisfied(state, stateQueue)
                            break
                        }
                    }
                }
            }
            if state.Satisfied {
                continue
            }
            for item in state.Node.TupleSources {
                CompilationMeasurements.Count("translation.return_contract_edge_visits")
                if atValueRoot && item.Guarded {
                    continue
                }
                let nextDepth = state.AwaitDepth
                let nextReq = state.RequirePromotion
                let nextSym = item.Source.ContractSymbol!!
                let nextPath = item.Source.ContractPath
                if ProjectedSourceType(nextSym, nextDepth, nextPath) == nil {
                    continue
                }
                if !nextReq && ProjectedSourceTypeIsNullable(nextSym, nextDepth, nextPath) {
                    MarkProjectedStateSatisfied(state, stateQueue)
                    break
                }
                if !TryGetSourceMember(state.Node.Owner, nextSym, out var nextOwner, out var nextSymbol) {
                    continue
                }
                if !graph.Owners.Contains(nextOwner!!) {
                    if ReturnSourceIsNullable(
                        state.Node.Owner,
                        nextSym,
                        graph,
                        nextReq,
                        nextDepth,
                        tuplePath: nextPath
                    ) {
                        MarkProjectedStateSatisfied(state, stateQueue)
                        break
                    }
                } else {
                    var nextNode ReturnContractNode?
                    if nextPath.Length == 0 {
                        let _ = nodes.TryGetValue(nextSymbol!!, out nextNode)
                    } else {
                        let _ = graph.TupleNodes.TryGetValue(TupleElementKey(nextSymbol, nextPath), out nextNode)
                    }
                    if nextNode != nil {
                        let child = GetOrCreateProjectedState(
                            nextNode,
                            nextDepth,
                            nextReq,
                            projectedStates,
                            expandQueue,
                            stateQueue
                        )
                        child.DependentStates.Add(state)
                        if child.Satisfied {
                            MarkProjectedStateSatisfied(state, stateQueue)
                            break
                        }
                    }
                }
            }
        }
        let nullableReturns = graph.Nullable
        let worklist = Queue[ReturnContractNode]()
        let inQueue = HashSet[ReturnContractNode]()
        for node in valueNodes {
            if node.CanBeNullable &&
                !fixedReturns.Contains(node) &&
                (
                    node.Seed ||
                        initialNullableSeeds.Contains(node) ||
                        initialPromotedSeeds.Contains(node) ||
                        node.Sources.Count != 0 ||
                        node.TupleSources.Count != 0
                ) {
                worklist.Enqueue(node)
                inQueue.Add(node)
            }
        }
        let DrainProjectedStates = func() {
            while stateQueue.Count != 0 {
                let satisfied = stateQueue.Dequeue()
                CompilationMeasurements.Count("translation.return_contract_node_visits")
                for parentState in satisfied.DependentStates {
                    if !parentState.Satisfied {
                        parentState.Satisfied = true
                        stateQueue.Enqueue(parentState)
                    }
                }
                for (targetNode, forPromotion) in satisfied.DependentNodes {
                    let shouldWake = (forPromotion && !targetNode.Promoted) || (!forPromotion && !targetNode.Nullable)
                    if shouldWake && inQueue.Add(targetNode) {
                        worklist.Enqueue(targetNode)
                    }
                }
            }
        }
        CompilationMeasurements.Count("translation.return_contract_propagation_iterations")
        DrainProjectedStates()
        while worklist.Count != 0 {
            let node = worklist.Dequeue()
            inQueue.Remove(node)
            CompilationMeasurements.Count("translation.return_contract_node_visits")
            if node.Promoted {
                continue
            }
            var nullableChanged = false
            var promotedChanged = false
            if !node.Nullable {
                var nullableSource = node.Seed || initialNullableSeeds.Contains(node)
                if !nullableSource {
                    for item in node.Sources {
                        if !item.Guarded &&
                            item.AwaitDepth == 0 &&
                            ReturnSourceIsNullable(item.Owner, item.Symbol, graph, item.Narrowed, 0) {
                            nullableSource = true
                            break
                        }
                    }
                }
                if !nullableSource {
                    for item in node.TupleSources {
                        if !item.Guarded && ReturnTupleSourceIsNullable(node.Owner, item.Source, graph) {
                            nullableSource = true
                            break
                        }
                    }
                }
                if !nullableSource && nodeProjectedNullable.TryGetValue(node, out var projectedDeps) {
                    for depState in projectedDeps {
                        if depState.Satisfied {
                            nullableSource = true
                            break
                        }
                    }
                }
                if !nullableSource {
                    continue
                }
                node.Nullable = true
                nullableChanged = true
                if node.TuplePath.Length == 0 {
                    nullableReturns.Add(node.Symbol)
                }
            }
            if !node.Promoted {
                var shouldPromote = initialPromotedSeeds.Contains(node) ||
                    (
                        node.Symbol is IMethodSymbol &&
                            !IsDeclaredNullablePosition(
                                if node.TuplePath.Length == 0 {
                                    SymbolDeclaredType(node.Symbol)
                                } else {
                                    TuplePositionType(node.Symbol, node.TuplePath)
                                }
                            )
                    )
                if !shouldPromote {
                    for item in node.Sources {
                        if !item.Guarded &&
                            item.AwaitDepth == 0 &&
                            ReturnSourceIsNullable(
                                item.Owner,
                                item.Symbol,
                                graph,
                                requirePromotion: true,
                                awaitDepth: 0
                            ) {
                            shouldPromote = true
                            break
                        }
                    }
                }
                if !shouldPromote {
                    for item in node.TupleSources {
                        if !item.Guarded &&
                            ReturnTupleSourceIsNullable(node.Owner, item.Source, graph, requirePromotion: true) {
                            shouldPromote = true
                            break
                        }
                    }
                }
                if !shouldPromote && nodeProjectedPromoted.TryGetValue(node, out var projectedPromDeps) {
                    for depState in projectedPromDeps {
                        if depState.Satisfied {
                            shouldPromote = true
                            break
                        }
                    }
                }
                if shouldPromote {
                    node.Promoted = true
                    promotedChanged = true
                    if node.TuplePath.Length == 0 {
                        graph.PromotedFlow.Add(node.Symbol)
                    }
                }
            }
            if (nullableChanged || promotedChanged) && dependents.TryGetValue(node, out var targets) {
                for (target, requiresPromotion) in targets {
                    let shouldWake = (promotedChanged && !target.Promoted) ||
                        (nullableChanged && !requiresPromotion && !target.Nullable)
                    if shouldWake && inQueue.Add(target) {
                        worklist.Enqueue(target)
                    }
                }
            }
            if (nullableChanged || promotedChanged) &&
                projectedDependentsOfNode.TryGetValue(node, out var waitingStates) {
                for (waitingState, requiresPromotion) in waitingStates {
                    if !waitingState.Satisfied && (if requiresPromotion { node.Promoted } else { node.Nullable }) {
                        waitingState.Satisfied = true
                        stateQueue.Enqueue(waitingState)
                    }
                }
                DrainProjectedStates()
            }
        }
        graph.IsFinalized = true
        return graph
    }

    private func WireNodeProjectedSource(
        compilation Compilation,
        symbol ISymbol,
        graph ReturnContractGraph,
        awaitDepth int32,
        requirePromotion bool,
        targetNode ReturnContractNode,
        forPromotion bool,
        projectedStates Dictionary[ProjectedQueryKey, ProjectedQueryState],
        expandQueue Queue[ProjectedQueryState],
        stateQueue Queue[ProjectedQueryState],
        initialSeeds HashSet[ReturnContractNode],
        nodeProjectedDeps Dictionary[ReturnContractNode, List[ProjectedQueryState]]
    ) {
        if ProjectedSourceType(symbol, awaitDepth, string.Empty) == nil {
            return
        }
        if !requirePromotion && ProjectedSourceTypeIsNullable(symbol, awaitDepth, string.Empty) {
            initialSeeds.Add(targetNode)
            return
        }
        if !TryGetSourceMember(compilation, symbol, out var projectedOwner, out var projectedSource) {
            return
        }
        if !graph.Owners.Contains(projectedOwner!!) {
            if ReturnSourceIsNullable(compilation, symbol, graph, requirePromotion, awaitDepth) {
                initialSeeds.Add(targetNode)
            }
            return
        }
        if !graph.Nodes.TryGetValue(projectedSource!!, out var projectedNode) {
            return
        }
        let state = GetOrCreateProjectedState(
            projectedNode,
            awaitDepth,
            requirePromotion,
            projectedStates,
            expandQueue,
            stateQueue
        )
        state.DependentNodes.Add((targetNode, forPromotion))
        if !nodeProjectedDeps.TryGetValue(targetNode, out var list) {
            list = List[ProjectedQueryState]()
            nodeProjectedDeps.Add(targetNode, list)
        }
        list.Add(state)
    }

    private func GetOrCreateProjectedState(
        node ReturnContractNode,
        awaitDepth int32,
        requirePromotion bool,
        projectedStates Dictionary[ProjectedQueryKey, ProjectedQueryState],
        expandQueue Queue[ProjectedQueryState],
        stateQueue Queue[ProjectedQueryState]
    ) ProjectedQueryState {
        let key = ProjectedQueryKey(node, awaitDepth, requirePromotion)
        if projectedStates.TryGetValue(key, out var existing) {
            return existing
        }
        let state = ProjectedQueryState(node, awaitDepth, requirePromotion)
        projectedStates.Add(key, state)
        if awaitDepth == 1 && node.ResultSeed {
            state.Satisfied = true
            stateQueue.Enqueue(state)
            return state
        }
        let atValueRoot = node.TuplePath.Length == 0 && node.Symbol is IMethodSymbol{IsAsync: true} && awaitDepth == 1
        if atValueRoot && !IsEligibleTupleLeaf(SymbolValueType(node.Symbol)) {
            if !requirePromotion && ProjectedSourceTypeIsNullable(node.Symbol, awaitDepth) {
                state.Satisfied = true
                stateQueue.Enqueue(state)
            }
            return state
        }
        expandQueue.Enqueue(state)
        return state
    }

    private func MarkProjectedStateSatisfied(state ProjectedQueryState, stateQueue Queue[ProjectedQueryState]) {
        if !state.Satisfied {
            state.Satisfied = true
            stateQueue.Enqueue(state)
        }
    }

    private func AddProjectedNodeDependency(
        projectedDependentsOfNode Dictionary[
            ReturnContractNode,
            List[(State ProjectedQueryState, RequiresPromotion bool)]
        ],
        dependency ReturnContractNode,
        target ProjectedQueryState,
        requiresPromotion bool
    ) {
        if !projectedDependentsOfNode.TryGetValue(dependency, out var targets) {
            targets = List[(State ProjectedQueryState, RequiresPromotion bool)]()
            projectedDependentsOfNode.Add(dependency, targets)
        }
        if targets.Count != 0 {
            let lastIndex = targets.Count - 1
            let last = targets[lastIndex]
            if object.ReferenceEquals(last.State, target) {
                if last.RequiresPromotion && !requiresPromotion {
                    targets[lastIndex] = (target, false)
                }
                return
            }
        }
        targets.Add((target, requiresPromotion))
    }

    private func HasFixedReturnContract(node ReturnContractNode, graph ReturnContractGraph) bool {
        for contract in TupleContractDeclarations(node.Owner, node.Symbol) {
            if contract != nil &&
                !TupleContractPositionAcceptsNil(node.Owner, contract, node.TuplePath, declaredReturn: true) &&
                !SourceContractCanPromote(node.Owner, contract, graph) {
                return true
            }
        }
        return false
    }

    private func AddReturnContractDependency(
        dependents Dictionary[ReturnContractNode, List[(Target ReturnContractNode, RequiresPromotion bool)]],
        dependency ReturnContractNode,
        target ReturnContractNode,
        requiresPromotion bool
    ) {
        if object.ReferenceEquals(dependency, target) {
            return
        }
        if !dependents.TryGetValue(dependency, out var targets) {
            targets = List[(Target ReturnContractNode, RequiresPromotion bool)]()
            dependents.Add(dependency, targets)
        }
        if targets.Count != 0 {
            let lastIndex = targets.Count - 1
            let last = targets[lastIndex]
            if object.ReferenceEquals(last.Target, target) {
                if last.RequiresPromotion && !requiresPromotion {
                    targets[lastIndex] = (target, false)
                }
                return
            }
        }
        targets.Add((target, requiresPromotion))
    }

    private func CollectRefValueContractEdges(
        target ISymbol,
        expression ExpressionSyntax,
        model SemanticModel,
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let tupleScalarEdges = List[(Target TupleElementKey, Source ISymbol)]()
        let scalarTupleEdges = List[(Target ISymbol, Source TupleElementKey)]()
        CollectRefTupleStorage(
            target,
            expression,
            model,
            HashSet[TupleElementKey](TupleContractKeyComparer.Instance),
            tupleEdges,
            tupleEdges,
            tupleScalarEdges,
            scalarTupleEdges,
            position: ScalarFlowPosition.Value
        )
        for (tuple, scalar) in tupleScalarEdges {
            tupleEdges.Add((tuple, TupleElementKey(scalar, "")))
        }
        for (scalar, tuple) in scalarTupleEdges {
            tupleEdges.Add((TupleElementKey(scalar, ""), tuple))
        }
    }

    private func AddValueContractFlows(
        owner CSharpCompilation,
        declared ISymbol?,
        expression ExpressionSyntax,
        model SemanticModel,
        graph ReturnContractGraph,
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        isCallBoundary bool = false
    ) {
        if !(isCallBoundary && declared is IParameterSymbol && IsSubstitutableMethodPosition(declared, "")) &&
            GetValueContractNode(owner, declared, graph) is {} node {
            AddValueContractFlow(node, expression, model)
        }
        if declared != nil && SymbolValueType(declared) is INamedTypeSymbol{IsTupleType: true} tuple {
            let direct = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
            CollectTupleValueFlow(
                declared,
                tuple,
                expression,
                model,
                "",
                direct,
                tupleEdges,
                List[(Target TupleElementKey, Source ISymbol)](),
                isCallBoundary: isCallBoundary,
                valueFlow: (target TupleElementKey, value ExpressionSyntax) -> {
                    if isCallBoundary &&
                        target.ContractSymbol is IParameterSymbol &&
                        IsSubstitutableMethodPosition(target.ContractSymbol, target.ContractPath) {
                        return
                    }
                    if GetValueContractNode(owner, target.ContractSymbol, graph, target.ContractPath) is {} element {
                        AddValueContractFlow(element, value, model)
                    }
                }
            )
            for key in direct {
                if GetValueContractNode(owner, key.ContractSymbol, graph, key.ContractPath) is {} element {
                    element.Seed = true
                }
            }
        }
    }

    private func ReturnTupleSourceIsNullable(
        compilation Compilation,
        key TupleElementKey,
        graph ReturnContractGraph,
        requirePromotion bool = false
    ) bool {
        return ReturnSourceIsNullable(
            compilation,
            key.ContractSymbol!!,
            graph,
            requirePromotion,
            tuplePath: key.ContractPath
        )
    }

    private func SourceContractCanPromote(
        askingOwner CSharpCompilation,
        contract ISymbol,
        graph ReturnContractGraph
    ) bool {
        if !TryGetSourceMember(askingOwner, contract, out var owner, out var source) {
            return false
        }
        if object.ReferenceEquals(askingOwner, owner) {
            return graph.Nodes.TryGetValue(source!!, out var node) && node.CanBeNullable
        }
        if source is IMethodSymbol method {
            return ReturnContractIsNullable(owner!!, method)
        }
        return IsDeclaredNullablePosition(SymbolDeclaredType(source)) ||
            ReturnContracts.GetValue(owner!!, ComputeReturnContracts).Nullable.Contains(source!!)
    }

    private func GetValueContractNode(
        owner CSharpCompilation,
        declared ISymbol?,
        graph ReturnContractGraph,
        path string = ""
    ) ReturnContractNode? {
        if declared == nil || !TryGetSourceMember(owner, declared, out var sourceOwner, out var source) {
            return nil
        }
        let tupleKey = TupleElementKey(source, path)
        if path.Length == 0 && graph.Nodes.TryGetValue(source!!, out var existing) {
            return existing
        }
        if path.Length != 0 && graph.TupleNodes.TryGetValue(tupleKey, out var existingTuple) {
            return existingTuple
        }
        let type = if path.Length == 0 { SymbolDeclaredType(source) } else { TuplePositionType(source, path) }
        if type == nil {
            return nil
        }
        let method = if path.Length == 0 { source as IMethodSymbol } else { default(IMethodSymbol?) }
        let annotated = method != nil && HasMaybeNullReturnContract(sourceOwner, method)
        let nullable = IsDeclaredNullablePosition(type)
        let acceptsNull = path.Length == 0 && HasRunAllowNullWriteContract(source, graph.Owners)
        let canBeNullable = type.IsReferenceType &&
            (method == nil || !method.IsAsync) &&
            (nullable || annotated || acceptsNull || IsEligibleTupleLeaf(type))
        if !canBeNullable && !IsTaskLike(type) {
            return nil
        }
        let node = ReturnContractNode(
            sourceOwner!!,
            source!!,
            (nullable && !IsInferredStorage(source)) || annotated || acceptsNull,
            canBeNullable
        )
        node.TuplePath = path
        if path.Length == 0 {
            graph.Nodes.Add(source, node)
        } else {
            graph.TupleNodes.Add(tupleKey, node)
        }
        graph.OrderedNodes.Add(node)
        return node
    }

    private func AddValueContractFlow(node ReturnContractNode, expression ExpressionSyntax, model SemanticModel) {
        if IsCallableValueExpression(expression, model) {
            return
        }
        let flowNotNull = TranslationContext.IsFlowNonNull(model, expression)
        let guarded = IsNullGuardDominatedRead(expression, model) || IsNullGuardDominatedExpression(expression, model)
        if node.TuplePath.Length == 0 &&
            node.Symbol is IMethodSymbol{IsAsync: true} method &&
            IsEligibleTupleLeaf(SymbolValueType(method)) &&
            !flowNotNull &&
            !guarded &&
            IsDirectlyNullable(expression, model) {
            node.ResultSeed = true
        }
        if (node.Symbol is not IMethodSymbol || node.TuplePath.Length != 0) &&
            node.CanBeNullable &&
            !flowNotNull &&
            IsDirectlyNullable(expression, model) {
            node.Seed = true
        }
        // #7457: C# does not check an oblivious return annotation, so a returned null can decide it.
        // A disabled compilation keeps the decision in the taint graph.
        if node.Symbol is IMethodSymbol &&
            node.TuplePath.Length == 0 &&
            node.Owner.Options.NullableContextOptions != NullableContextOptions.Disable &&
            NullabilityImportAdapter.IsDeclaredOblivious(SymbolDeclaredType(node.Symbol)) &&
            node.CanBeNullable &&
            !flowNotNull &&
            IsDirectlyNullable(expression, model) {
            node.UncheckedSeed = true
        }
        if node.Symbol is IPropertySymbol property && ImplementsBaseOrInterfaceMember(property) {
            return
        }
        if TryResolveTupleElementSource(expression, model, out var tupleSource) {
            node.TupleSources.Add((tupleSource, guarded))
        }
        let sourceScope = if node.Symbol is IPropertySymbol {
            SourceScope.CallsAndNonPropertyDeclarations
        } else {
            SourceScope.AllSources
        }
        for item in ResolveSourceFlows(expression, model, sourceScope) {
            // Narrowed declared slots contribute only nullability from changed return contracts.
            node.Sources.Add(
                (
                    model.Compilation,
                    item.Symbol,
                    item.RootNarrowed ||
                        (
                            flowNotNull &&
                                !IsInferredStorage(item.Symbol) &&
                                IsDeclaredNullablePosition(SymbolDeclaredType(item.Symbol))
                        ),
                    item.AwaitDepth - (
                        if node.TuplePath.Length == 0 && node.Symbol is IMethodSymbol{IsAsync: true} { 1 } else { 0 }
                    ),
                    guarded || item.RootGuarded
                )
            )
        }
    }

    private func ReturnSourceIsNullable(
        compilation Compilation,
        symbol ISymbol,
        graph ReturnContractGraph,
        requirePromotion bool = false,
        awaitDepth int32 = 0,
        visited HashSet[(Symbol ISymbol, Path string, Depth int32, RequirePromotion bool)]? = nil,
        tuplePath string = ""
    ) bool {
        var hitCycle = false
        return ReturnSourceIsNullableCore(
            compilation,
            symbol,
            graph,
            requirePromotion,
            awaitDepth,
            visited,
            tuplePath,
            out hitCycle
        )
    }

    private func ReturnSourceIsNullableCore(
        compilation Compilation,
        symbol ISymbol,
        graph ReturnContractGraph,
        requirePromotion bool,
        awaitDepth int32,
        visited HashSet[(Symbol ISymbol, Path string, Depth int32, RequirePromotion bool)]?,
        tuplePath string,
        out hitCycle bool
    ) bool {
        hitCycle = false
        CompilationMeasurements.Count("translation.return_contract_edge_visits")
        if awaitDepth != 0 {
            if ProjectedSourceType(symbol, awaitDepth, tuplePath) == nil {
                return false
            }
            if !requirePromotion && ProjectedSourceTypeIsNullable(symbol, awaitDepth, tuplePath) {
                return true
            }
            if !TryGetSourceMember(compilation, symbol, out var projectedOwner, out var projectedSource) {
                return false
            }
            let sourceKey = TupleElementKey(projectedSource, tuplePath)
            let projectedGraph = if graph.Owners.Contains(projectedOwner!!) {
                graph
            } else {
                ReturnContracts.GetValue(projectedOwner!!, ComputeReturnContracts)
            }
            var projectedNode ReturnContractNode?
            if !(
                if tuplePath.Length == 0 {
                    projectedGraph.Nodes.TryGetValue(projectedSource!!, out projectedNode)
                } else {
                    projectedGraph.TupleNodes.TryGetValue(sourceKey, out projectedNode)
                }
            ) {
                return false
            }
            if projectedNode is not{} node {
                return false
            }
            let cacheKey = ProjectedQueryKey(node, awaitDepth, requirePromotion)
            if projectedGraph.IsFinalized {
                lock projectedGraph.ProjectedAnswers {
                    if projectedGraph.ProjectedAnswers.TryGetValue(cacheKey, out var cached) {
                        return cached
                    }
                }
            }
            // Issue #6038: Include requirePromotion so a narrowed branch cannot suppress a later unnarrowed traversal of the same source.
            let isRoot = visited == nil
            let seen = visited ?? HashSet[(Symbol ISymbol, Path string, Depth int32, RequirePromotion bool)]()
            if !seen.Add((symbol, tuplePath, awaitDepth, requirePromotion)) {
                hitCycle = true
                return false
            }
            var result = false
            var localCycle = false
            if awaitDepth == 1 && node.ResultSeed {
                result = true
            } else {
                let atValueRoot = node.TuplePath.Length == 0 &&
                    node.Symbol is IMethodSymbol{IsAsync: true} &&
                    awaitDepth == 1
                if atValueRoot && !IsEligibleTupleLeaf(SymbolValueType(node.Symbol)) {
                    result = !requirePromotion && ProjectedSourceTypeIsNullable(node.Symbol, awaitDepth)
                } else {
                    for item in node.Sources {
                        if atValueRoot && item.Guarded {
                            continue
                        }
                        var branchCycle = false
                        if ReturnSourceIsNullableCore(
                            item.Owner,
                            item.Symbol,
                            projectedGraph,
                            requirePromotion || (atValueRoot && item.Narrowed),
                            awaitDepth + item.AwaitDepth,
                            seen,
                            string.Empty,
                            out branchCycle
                        ) {
                            result = true
                            break
                        }
                        localCycle |= branchCycle
                    }
                    if !result {
                        for item in node.TupleSources {
                            if atValueRoot && item.Guarded {
                                continue
                            }
                            var branchCycle = false
                            if ReturnSourceIsNullableCore(
                                node.Owner,
                                item.Source.ContractSymbol!!,
                                projectedGraph,
                                requirePromotion,
                                awaitDepth,
                                seen,
                                item.Source.ContractPath,
                                out branchCycle
                            ) {
                                result = true
                                break
                            }
                            localCycle |= branchCycle
                        }
                    }
                }
            }
            if !result {
                hitCycle = localCycle
            }
            if projectedGraph.IsFinalized && (result || !localCycle || isRoot) {
                lock projectedGraph.ProjectedAnswers {
                    projectedGraph.ProjectedAnswers[cacheKey] = result
                }
            }
            return result
        }
        if tuplePath.Length == 0 &&
            !requirePromotion &&
            symbol is IMethodSymbol method &&
            HasDeclaredNullableReferenceReturn(method) {
            return true
        }
        if TryGetSourceMember(compilation, symbol, out var owner, out var source) {
            let sourceKey = TupleElementKey(source, tuplePath)
            let emittedGraph = if graph.Owners.Contains(owner!!) {
                graph
            } else {
                ReturnContracts.GetValue(owner!!, ComputeReturnContracts)
            }
            if tuplePath.Length != 0 {
                return emittedGraph.TupleNodes.TryGetValue(sourceKey, out var tupleNode) &&
                    (if requirePromotion { tupleNode.Promoted } else { tupleNode.Nullable })
            }
            if requirePromotion {
                return emittedGraph.PromotedFlow.Contains(source!!)
            }
            return emittedGraph.Nullable.Contains(source!!) ||
                (
                    !emittedGraph.Nodes.ContainsKey(source!!) &&
                        source is not IMethodSymbol &&
                        !IsInferredStorage(source) &&
                        IsDeclaredNullablePosition(SymbolDeclaredType(source))
                )
        }
        return !requirePromotion &&
            (
                if tuplePath.Length == 0 {
                    IsImportedStatedNullablePosition(symbol, compilation)
                } else {
                    IsDeclaredNullablePosition(TuplePositionType(symbol, tuplePath))
                }
            )
    }

    private func IsInferredStorage(symbol ISymbol?) bool -> symbol is ILocalSymbol &&
        symbol.DeclaringSyntaxReferences.Any(
            (reference SyntaxReference) -> reference.GetSyntax() is VariableDeclaratorSyntax{
                Parent: VariableDeclarationSyntax{Type: {IsVar: true}}
            }
        )

    private func CarriesMaybeNullReturn(method IMethodSymbol) bool -> method.DeclaringSyntaxReferences.Length > 0 &&
        method
            .GetReturnTypeAttributes()
            .Any(
                (attribute AttributeData) ->
                attribute.AttributeClass?.ToDisplayString() == "System.Diagnostics.CodeAnalysis.MaybeNullAttribute"
            )

    /// Issue #3726: whether [`symbol`](paramref) is a parameter some
    /// DATA-DRIVING attribute on its own method supplies `null` for. An
    /// xunit theory's `[InlineData(null, "x")]` states outright that the
    /// theory really is invoked with `null` for its first parameter, so
    /// the parameter is nullable however its type is spelled — and cs2gs emits
    /// the attribute with a literal `nil` beside the declaration it
    /// renders, so leaving the parameter non-nullable makes the two sides of
    /// one file contradict each other (gsc GS0274).
    ///
    /// The match is mechanical rather than xunit-specific: an attribute whose
    /// constructor is a single `params` array, applied to a method, lines
    /// its arguments up with that method's parameters positionally — the shape
    /// every data-row attribute has. `[MemberData]`/`[ClassData]`
    /// carry no literal arguments and are unaffected. A whole-array `null`
    /// (`[InlineData(null)]`, which C# binds as "the array itself is
    /// null") names no position and is likewise no evidence.
    ///
    /// Like (cref:HasAllowNullWriteContract) this is a property of the
    /// DECLARATION alone — no consumer evidence, no taint fixpoint — so every
    /// compilation in a run computes the same answer for it.
    /// @param symbol The declaration symbol to test.
    /// @returns `true` when a data attribute supplies null for the parameter.
    func HasNullDataRowArgument(symbol ISymbol?) bool {
        // Scoped to declarations this migration EMITS, for the same reason
        // HasAllowNullWriteContract is: a metadata-only method keeps whatever
        // contract its assembly already carries.
        if !(symbol is IParameterSymbol{ContainingSymbol: IMethodSymbol method} parameter) ||
            method.OriginalDefinition.DeclaringSyntaxReferences.Length == 0 {
            return false
        }
        // Issue #3804: not every IParameterSymbol hanging off a method occupies
        // a position in that method's parameter list. Roslyn models `this` as a
        // parameter of the enclosing method with Ordinal **-1** — and
        // SemanticModel.GetSymbolInfo hands back exactly that symbol for a
        // `this` expression, which the translator asks about whenever it
        // translates a `this.…` receiver. A data row lines its values up with
        // the declared parameters positionally, so the receiver is simply not a
        // row column and there is nothing to look up; without this guard the
        // row lookup below indexed at -1 and took the whole translate stage
        // down with an IndexOutOfRangeException (the ordinal test there guards
        // only the upper bound).
        if parameter.Ordinal < 0 {
            return false
        }
        for attribute in method.GetAttributes() {
            if attribute.AttributeConstructor is not{Parameters: {Length: 1}} constructor ||
                !constructor.Parameters[0].IsParams ||
                attribute.ConstructorArguments.Length != 1 {
                continue
            }
            let row = attribute.ConstructorArguments[0]
            if row.Kind != TypedConstantKind.Array {
                continue
            }
            // Issue #3880: `[InlineData(null)]` is a WHOLE-ARRAY null — C#
            // binds the lone `null` as the params array itself rather than as
            // one element — and #3726 read that as naming no position and
            // therefore as no evidence. That left cs2gs and gsc contradicting
            // each other over the same source: gsc's GS0274 check reads the
            // EMITTED `@InlineData(nil)` positionally and flags parameter 0,
            // which is also what xunit does at run time for the single-column
            // theories this spelling is used on. Match gsc exactly — position
            // 0 only, so a longer parameter list gains no unsupported claim.
            if row.IsNull {
                if parameter.Ordinal == 0 {
                    return true
                }
                continue
            }
            // A data ROW never supplies more values than the method has
            // parameters; a params attribute that means something else — e.g.
            // `[MemberNotNull("Field")]`, whose strings name members rather
            // than line up with parameters — is filtered out by that shape
            // check plus the "the value must be a literal null" test below.
            if row.Values.Length > method.Parameters.Length || parameter.Ordinal >= row.Values.Length {
                continue
            }
            if row.Values[parameter.Ordinal].IsNull {
                return true
            }
        }
        return false
    }

    /// Whether [`tree`](paramref) opens with an `<auto-generated>`
    /// marker, matching the leading-trivia test the C# compiler itself uses to
    /// decide a tree is generated code. Memoized per tree.
    /// @param tree The syntax tree to test.
    /// @returns `true` when the tree is marked generated.
    func HasAutoGeneratedHeader(tree SyntaxTree?) bool {
        if tree == nil {
            return false
        }
        return GeneratedTrees
            .GetValue(
                tree,
                (scanned SyntaxTree) -> StrongBox[bool](
                    scanned
                        .GetRoot()
                        .GetLeadingTrivia()
                        .Any(
                            (trivia SyntaxTrivia) -> trivia
                                .ToString()
                                .Contains("<auto-generated", StringComparison.OrdinalIgnoreCase)
                        )
                )
            )
            .Value
    }

    /// Issue #2412: cross-project overload of (cref:IsTainted(CSharpCompilation, ISymbol)).
    /// [`compilation`](paramref)'s own whole-program taint fixpoint only
    /// walks ITS OWN syntax trees, so it never sees a referenced sibling
    /// project's tainting evidence — even for a symbol DECLARED in
    /// [`compilation`](paramref) itself, when that evidence is an
    /// interface-implementation edge (issue #2285) recorded only inside a
    /// sibling project's own fixpoint (the sibling's own source types are the
    /// ones implementing the interface). This tries [`compilation`](paramref)
    /// first (byte-identical to the two-argument overload for every existing,
    /// single-compilation caller — an empty or `null`
    /// [`siblingCompilations`](paramref) reduces to exactly that), then
    /// each of [`siblingCompilations`](paramref) in the supplied
    /// (deterministic) order, returning `true` on the first
    /// compilation whose OWN cached (cref:Compute) result proves the
    /// symbol tainted. A symbol declared in — or seeded/propagated from — ANY
    /// ONE known project's own source is a single global fact once true, so
    /// this is a plain existential OR: each candidate's result is computed
    /// (and cached, same (cref:Cache)) independently and exactly once
    /// regardless of how many times this overload is called, keeping repeated
    /// per-document queries within one run, and across a project translated
    /// both standalone and as a sibling, consistent and cheap.
    ///
    /// Deliberately scoped to [`symbol`](paramref) ITSELF (plus its
    /// remapped counterpart in each sibling) — never a same-compilation
    /// backward walk through ordinary assignment edges to some OTHER,
    /// indirectly-connected declaration. The sole exception is issue #2504's
    /// explicitly tracked named-delegate return-contract edge, whose source
    /// callable may be declared in a referenced sibling. Issue #2412's
    /// own worked example is explicit that the fix must insert `!!`
    /// forgiveness AT THE CONSUMPTION SITE while leaving the consuming
    /// project's OWN declarations (e.g. an object-initializer target
    /// property) untouched — confirmed empirically: even a fully MERGED
    /// single-compilation version of the exact LibA/LibB repro promotes the
    /// object-initializer TARGET property's own declared type too (the
    /// existing, pre-#2412 edge-based fixpoint already treats "declaration
    /// type is the join of every direct assignment" uniformly for locals,
    /// fields, AND properties alike) — a broader, transitively-propagating
    /// design here would branch further from that minimal, explicitly-scoped
    /// request than necessary, and would let ONE cross-project call site's
    /// taint silently repaint an unrelated declaration's own type everywhere
    /// else it is used in the consuming project.
    /// @param compilation The compilation of the translation unit asking about [`symbol`](paramref).
    /// @param symbol The declaration symbol to test.
    /// @param siblingCompilations Every other project's own compilation loaded in the same migration run
    /// ((cref:TranslationContext.SiblingCompilations)), or
    /// `null` when none is known.
    /// @returns `true` when any known compilation's own analysis proves the symbol null-tainted.
    func IsTainted(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        // Issue #4262: `compilation` is the ASKING translation unit's own
        // compilation, which may be nullable-ENABLED even when `symbol` is
        // declared in an oblivious SIBLING project loaded in the same
        // migration run (a nullable-enabled app calling into a
        // nullable-oblivious library project it references — e.g. Oahu's
        // nullable-enabled CLI app calling a delegate parameter declared in
        // its nullable-oblivious Core project). Bailing here purely on
        // `compilation`'s own nullable setting skipped `IsTaintedCore`'s
        // sibling walk entirely (that walk already remaps into, and checks
        // the obliviousness of, each SIBLING independently — see the loop
        // below), so a cross-project call into an oblivious sibling's
        // taint-promoted (but declared non-null) parameter never widened,
        // forcing a spurious `!!` onto a value the source legitimately
        // passes as null. Only bail when NEITHER `compilation` NOR any
        // sibling is oblivious: an oblivious-only fixpoint has nothing to
        // find anywhere in that set.
        let anyObliviousCompilation = compilation?.Options.NullableContextOptions == NullableContextOptions.Disable ||
            siblingCompilations?.Any(
                (sibling CSharpCompilation) -> sibling?.Options.NullableContextOptions == NullableContextOptions.Disable
            ) == true
        if symbol == nil || compilation == nil || !anyObliviousCompilation {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        return IsTaintedCore(
            compilation,
            Canonical(symbol),
            siblingCompilations,
            HashSet[ScalarQuery](ScalarQueryComparer.Instance),
            HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
        )
    }

    /// Issue #3888: whether a `params T[]` parameter's expanded ELEMENT
    /// position receives direct or transitive null evidence. This is deliberately
    /// separate from (cref:IsTainted(CSharpCompilation, ISymbol, IReadOnlyList{CSharpCompilation})),
    /// which describes the nullable array/carrier position.
    /// @param compilation The compilation containing the declaration or call evidence.
    /// @param parameter The params-array declaration whose element position is queried.
    /// @param siblingCompilations Other compilations loaded in the same translation run.
    /// @returns `true` when an expanded element can be null.
    func IsParamsElementTainted(
        compilation CSharpCompilation?,
        parameter IParameterSymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        // Issue #4262 (same shape as the sibling fix on `IsTainted` above): a
        // nullable-ENABLED consumer calling a `params T[]` declared in an
        // oblivious SIBLING must still see that sibling's own expanded-
        // element taint evidence. The candidate loop below already gates
        // each candidate — `compilation` included — on its OWN obliviousness
        // before ever touching `Cache.GetValue`, so (unlike `IsTainted`) no
        // further inner guard is needed; only this entry bail, which used to
        // fire purely on `compilation`'s own (enabled) setting before the
        // loop ran, needs widening.
        let anyObliviousCompilation = compilation?.Options.NullableContextOptions == NullableContextOptions.Disable ||
            siblingCompilations?.Any(
                (sibling CSharpCompilation) -> sibling?.Options.NullableContextOptions == NullableContextOptions.Disable
            ) == true
        if parameter == nil || compilation == nil || !anyObliviousCompilation {
            return false
        }
        // Issue #4262 follow-up: unlike `IsTainted`'s sibling walk (which
        // remaps `symbol` INTO each candidate compilation's own symbol table
        // by metadata identity before trusting that candidate's cache),
        // `ParamsElementId` matches candidates by a compilation-INDEPENDENT
        // documentation-comment-ID string. That means ANY oblivious candidate
        // in this run whose own syntax happens to call the SAME target
        // method with a literal `null` can answer this query — even an
        // oblivious project entirely unrelated to `parameter`'s actual
        // declaring project, and even when `parameter` itself is declared in
        // a nullable-ENABLED project with a genuinely non-nullable element
        // (`NullableAnnotation.NotAnnotated`, never `None` — #2113's taint
        // fixpoint is an oblivious-only heuristic with nothing trustworthy to
        // say about an explicitly-annotated declaration). Verified empirically:
        // an unrelated oblivious sibling calling an unrelated enabled
        // project's `params` method with `null` in its own source suppressed
        // the `!!` bridge (and would have repainted the enabled declaration's
        // own emitted element type nullable) for a completely different,
        // genuinely non-nullable caller elsewhere in the same run. `IsTainted`
        // avoids this by construction (a symbol query only ever resolves
        // against a candidate that remaps to the SAME declaration); mirror
        // that guarantee here the simple way, since `parameter`'s own
        // annotation is already known before any candidate is consulted:
        // only trust ANY candidate's evidence when `parameter`'s own declared
        // element position is itself oblivious.
        // Issue #4127/#4129/#4153: deliberately NOT a nested property pattern
        // (`is not IArrayTypeSymbol { ElementType.NullableAnnotation: ... }`)
        // — gsc's pattern matcher does not reliably evaluate an enum-constant
        // sub-pattern against an imported-interface-typed scrutinee
        // (`parameter.Type` is `ITypeSymbol`) once this file is itself
        // translated to G# and self-hosted; see `CSharpToGSharpTranslator
        // .Constructors.cs`'s own explicit decomposition for the identical
        // hazard. Decomposed into a plain cast plus an ordinary `!=` check.
        if TranslationContext.GetRawCSharpParameterType(
            parameter,
            RawRoslynTypeReason.PrePassAnalysis
        ) is not IArrayTypeSymbol elementArrayType ||
            !NullabilityImportAdapter.IsDeclaredOblivious(elementArrayType.ElementType) {
            return false
        }
        let parameterId string? = ParamsElementId(parameter)
        if parameterId == nil {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        let candidates = []CSharpCompilation{compilation}.Concat(
            siblingCompilations ?? Enumerable.Empty[CSharpCompilation]()
        )
        for candidateCompilation in candidates.Distinct() {
            if candidateCompilation == nil ||
                candidateCompilation.Options.NullableContextOptions != NullableContextOptions.Disable {
                continue
            }
            let result = Cache.GetValue(candidateCompilation, Compute)
            if result.ParamsElementTainted.Contains(parameterId) ||
                result.ParamsElementEdges.Any(
                    (edge(Target string, Source ISymbol)) -> edge.Target == parameterId &&
                        IsTainted(candidateCompilation, edge.Source, siblingCompilations)
                ) {
                return true
            }
        }
        return false
    }

    /// Whether one reference-typed leaf inside a tuple-valued declaration is
    /// null-tainted. Tuple leaves are tracked independently so evidence for
    /// one element never widens its siblings. Only writable, genuinely
    /// oblivious source positions may be promoted.
    /// @param compilation The compilation containing the query.
    /// @param symbol The tuple-valued declaration symbol.
    /// @param elementPath Zero-based indexes from the outer tuple to the leaf.
    /// @param siblingCompilations Other compilations loaded in the same translation run.
    /// @returns `true` when the selected tuple leaf is null-tainted.
    func IsTupleElementTainted(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        elementPath IReadOnlyList[int32]?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if symbol == nil || elementPath == nil || elementPath.Count == 0 || compilation == nil {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        return IsTupleElementTaintedCore(
            compilation,
            symbol,
            EncodeTuplePath(elementPath),
            siblingCompilations,
            HashSet[ScalarQuery](ScalarQueryComparer.Instance),
            HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
        )
    }

    /// Whether [`expression`](paramref) reads a null-tainted tuple leaf.
    /// @param compilation The compilation containing the expression.
    /// @param expression A named or positional tuple-member expression.
    /// @param model The semantic model for the expression.
    /// @param siblingCompilations Other compilations loaded in the same translation run.
    /// @returns `true` when the selected tuple leaf is null-tainted.
    func IsTupleElementTainted(
        compilation CSharpCompilation?,
        expression ExpressionSyntax?,
        model SemanticModel?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        elementPath IReadOnlyList[int32]? = nil
    ) bool {
        if compilation == nil || expression == nil || model == nil {
            return false
        }
        var source TupleElementKey
        if elementPath != nil && elementPath.Count > 0 {
            if !TryResolveTupleStorageSource(expression, model, out var symbol, out var tupleType, out var prefix) {
                return false
            }
            var current ITypeSymbol? = tupleType
            for index in elementPath {
                while current is INamedTypeSymbol nullableNamed &&
                    nullableNamed.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    nullableNamed.TypeArguments.Length == 1 {
                    prefix = AppendTuplePath(prefix, 0)
                    current = nullableNamed.TypeArguments[0]
                }
                prefix = AppendTuplePath(prefix, index)
                current = if current is INamedTypeSymbol{IsTupleType: true} tuple &&
                    index >= 0 &&
                    index < tuple.TupleElements.Length {
                    TranslationContext.GetRawCSharpFieldType(
                        tuple.TupleElements[index],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                } else {
                    default(ITypeSymbol?)
                }
            }
            source = TupleElementKey(symbol, prefix)
        } else if !TryResolveTupleElementSource(expression, model, out source) {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        return IsTupleElementTaintedCore(
            compilation,
            source.ContractSymbol,
            source.ContractPath,
            siblingCompilations,
            HashSet[ScalarQuery](ScalarQueryComparer.Instance),
            HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
        )
    }

    /// Issue #3663: whether [`expression`](paramref) reads a variable bound
    /// by a DECONSTRUCTING `foreach` header
    /// (`foreach ((A a, B b) in items)`) whose corresponding tuple leaf is
    /// null-tainted. Such a variable has no declared type of its own on the G#
    /// side — `for (a, b) in items` infers each name from the sequence's
    /// element tuple — so when #3641's nested-tuple promotion renders that
    /// element `A?`, every read of the variable is a nullable value the
    /// translator must bridge with `!!` at its non-null sinks. The sibling
    /// (cref:IsTupleElementTainted(CSharpCompilation, ExpressionSyntax, SemanticModel,
    /// IReadOnlyList{CSharpCompilation}))
    /// only recognizes an explicit member read (`pair.Item1`), which a
    /// deconstruction never writes.
    /// @param compilation The compilation containing the expression.
    /// @param expression A read of a deconstruction-bound variable.
    /// @param model The semantic model for the expression.
    /// @param siblingCompilations Other compilations loaded in the same translation run.
    /// @returns `true` when the bound tuple leaf is null-tainted.
    func IsDeconstructedForEachElementTainted(
        compilation CSharpCompilation?,
        expression ExpressionSyntax?,
        model SemanticModel?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if compilation == nil ||
            expression == nil ||
            model == nil ||
            !TryResolveForEachDeconstructionSource(expression, model, out var source) {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        return IsTupleElementTaintedCore(
            compilation,
            source.ContractSymbol,
            source.ContractPath,
            siblingCompilations,
            HashSet[ScalarQuery](ScalarQueryComparer.Instance),
            HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
        )
    }

    func CollectEfEntityTypes(compilation Compilation) HashSet[INamedTypeSymbol] -> EfEntities.GetValue(
        compilation,
        ComputeEfEntityTypes
    )

    private func ComputeEfEntityTypes(compilation Compilation) HashSet[INamedTypeSymbol] {
        let entities = HashSet[INamedTypeSymbol](SymbolEqualityComparer.Default)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for property in TranslationContext
                .GetEffectiveNodes(root, compilation)
                .OfType[PropertyDeclarationSyntax]() {
                let dbSet INamedTypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                    model.GetDeclaredSymbol(property),
                    RawRoslynTypeReason.PrePassAnalysis
                ) as INamedTypeSymbol
                if dbSet?.Name != "DbSet" ||
                    dbSet!!.Arity != 1 ||
                    dbSet!!.ContainingNamespace?.ToDisplayString() != "Microsoft.EntityFrameworkCore" ||
                    dbSet!!.TypeArguments[0] is not INamedTypeSymbol entity {
                    continue
                }
                entities.Add(entity.OriginalDefinition)
            }
        }
        return entities
    }

    internal func TryGetGenericReceiverTuplePath(
        receiverType INamedTypeSymbol,
        parameter IParameterSymbol?,
        out tupleType INamedTypeSymbol?,
        out tuplePath IReadOnlyList[int32]?
    ) bool -> TryGetGenericReceiverTuplePath(
        receiverType,
        TranslationContext.GetRawCSharpSymbolType(parameter?.OriginalDefinition, RawRoslynTypeReason.PrePassAnalysis),
        out tupleType,
        out tuplePath
    )

    internal func TryGetGenericReceiverTuplePath(
        receiverType INamedTypeSymbol?,
        contractType ITypeSymbol?,
        out tupleType INamedTypeSymbol?,
        out tuplePath IReadOnlyList[int32]?
    ) bool {
        tupleType = nil
        tuplePath = nil
        if receiverType == nil ||
            contractType is not ITypeParameterSymbol typeParameter ||
            typeParameter.TypeParameterKind != TypeParameterKind.Type ||
            typeParameter.ContainingType is not INamedTypeSymbol declaringType {
            return false
        }
        if !TryResolveReceiverTypeParameterPath(
            receiverType,
            declaringType.OriginalDefinition,
            typeParameter.Ordinal,
            out var actualTuple,
            out var path
        ) {
            return false
        }
        tupleType = actualTuple
        tuplePath = path
        return true
    }

    /// The type of the value a declaration symbol denotes — a method's
    /// (awaited) return type, otherwise the declared type. Returns
    /// `null` for symbols that are not value declarations.
    /// @param symbol The candidate declaration symbol.
    /// @returns The denoted value type, or `null`.
    internal func SymbolValueType(symbol ISymbol?) ITypeSymbol? -> if symbol is IMethodSymbol method {
        UnwrapAwaitedType(TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis))
    } else {
        SymbolDeclaredType(symbol)
    }

    /// Reads a declaration's type without projecting a method's awaited result.
    internal func SymbolDeclaredType(symbol ISymbol?) ITypeSymbol? -> switch symbol {
        case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
            method,
            RawRoslynTypeReason.PrePassAnalysis
        )
        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
            property,
            RawRoslynTypeReason.PrePassAnalysis
        )
        case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(field, RawRoslynTypeReason.PrePassAnalysis)
        case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
        case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
            parameter,
            RawRoslynTypeReason.PrePassAnalysis
        )
        default: default(ITypeSymbol?)
    }

    internal func HasNestedTupleSlots(type ITypeSymbol?) bool -> NestedTupleSlots(type).Count != 0

    private func TryProjectTupleSlot(
        valueType ITypeSymbol?,
        storageType ITypeSymbol?,
        storagePath string,
        out valuePath string
    ) bool {
        valuePath = storagePath
        if SymbolEqualityComparer.Default.Equals(valueType, storageType) {
            return true
        }
        if valueType is IArrayTypeSymbol array &&
            storageType is INamedTypeSymbol envelope &&
            envelope.TypeArguments.Length == 1 &&
            (storagePath == "0" || storagePath.StartsWith("0.", StringComparison.Ordinal)) &&
            TryProjectTupleSlot(
                array.ElementType,
                envelope.TypeArguments[0],
                if storagePath.Length == 1 { "" } else { storagePath.Substring(2) },
                out var elementPath
            ) {
            valuePath = if elementPath.Length == 0 { "0" } else { "0." + elementPath }
            return true
        }
        if valueType is not INamedTypeSymbol named || storageType is not INamedTypeSymbol storage {
            return false
        }
        var template INamedTypeSymbol? = named.OriginalDefinition
        if !SymbolEqualityComparer.Default.Equals(template, storage.OriginalDefinition) {
            template = named
                .OriginalDefinition
                .AllInterfaces
                .FirstOrDefault(
                    (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                        candidate.OriginalDefinition,
                        storage.OriginalDefinition
                    )
                )
            if template == nil {
                for var baseType = named.OriginalDefinition.BaseType; baseType != nil; baseType = baseType!!.BaseType {
                    if SymbolEqualityComparer.Default.Equals(baseType.OriginalDefinition, storage.OriginalDefinition) {
                        template = baseType
                        break
                    }
                }
            }
        }
        if template == nil {
            return false
        }
        let (owner, projected) = ProjectTupleContractPosition(named, storagePath, template, named)
        if !SymbolEqualityComparer.Default.Equals(owner, named) || TuplePositionType(named, projected) == nil {
            return false
        }
        valuePath = projected
        return true
    }

    // A construction owns value evidence even when no declaration receives it.
    internal func NullableTupleConstructionPositions(
        compilation CSharpCompilation,
        value ExpressionSyntax,
        valueType ITypeSymbol,
        sink ISymbol?,
        sinkPrefix IReadOnlyList[int32],
        model SemanticModel,
        siblings IReadOnlyList[CSharpCompilation]?
    ) HashSet[string] {
        let positions = HashSet[string](StringComparer.Ordinal)
        let valueSlots = NestedTupleSlots(valueType)
        if valueSlots.Count == 0 {
            return positions
        }
        let direct = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
        let tupleEdges = List[(Target TupleElementKey, Source TupleElementKey)]()
        let scalarEdges = List[(Target TupleElementKey, Source ISymbol)]()
        CollectDeclarationTupleFlow(valueType, valueType, value, model, direct, tupleEdges, scalarEdges)
        let AddPosition = func(key TupleElementKey) {
            if IsEligibleTupleLeaf(TuplePositionType(valueType, key.ContractPath)) {
                positions.Add(key.ContractPath)
            }
        }
        for key in direct {
            AddPosition(key)
        }
        for (target, source) in tupleEdges {
            if IsTupleElementTainted(
                compilation,
                source.ContractSymbol,
                source
                    .ContractPath
                    .Split('.')
                    .Select((index string) -> int32.Parse(index, CultureInfo.InvariantCulture))
                    .ToList(),
                siblings
            ) {
                AddPosition(target)
            }
        }
        for (target, source) in scalarEdges {
            if IsTainted(compilation, source, siblings) {
                AddPosition(target)
            }
        }
        if sink == nil {
            return positions
        }
        let prefix = EncodeTuplePath(sinkPrefix)
        let storageSlots = NestedTupleSlots(TuplePositionType(sink, prefix))
        let storageType = TuplePositionType(sink, prefix)
        for storageSlot in storageSlots {
            if !TryProjectTupleSlot(valueType, storageType, storageSlot.Path, out var valuePath) {
                continue
            }
            let i = valueSlots.FindIndex((slot(Path string, Tuple INamedTypeSymbol)) -> slot.Path == valuePath)
            if i < 0 || valueSlots[i].Tuple.TupleElements.Length != storageSlot.Tuple.TupleElements.Length {
                continue
            }
            let leaves = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
            TaintAllTupleLeaves(valueType, valueSlots[i].Tuple, valueSlots[i].Path, leaves)
            for leaf in leaves {
                let relative = leaf.ContractPath.Substring(valueSlots[i].Path.Length)
                let storagePath = storageSlot.Path + relative
                let path = if prefix.Length == 0 { storagePath } else { prefix + "." + storagePath }
                if IsDeclaredNullablePosition(TuplePositionType(sink, path)) ||
                    IsTupleElementTainted(
                        compilation,
                        sink,
                        path
                            .Split('.')
                            .Select((index string) -> int32.Parse(index, CultureInfo.InvariantCulture))
                            .ToList(),
                        siblings
                    ) {
                    positions.Add(leaf.ContractPath)
                }
            }
        }
        return positions
    }

    internal func GetResultConversion(expression ExpressionSyntax?, model SemanticModel) IConversionOperation? {
        if expression == nil {
            return nil
        }
        var value ExpressionSyntax? = expression
        while value is ParenthesizedExpressionSyntax || value is CheckedExpressionSyntax {
            value = if value is ParenthesizedExpressionSyntax parenthesized {
                parenthesized.Expression
            } else {
                (cast[CheckedExpressionSyntax](value)).Expression
            }
        }
        var operation IOperation? = model.GetOperation(value!!)
        while operation?.Parent is IConversionOperation parent &&
            (parent.Syntax == value || parent.Syntax == expression) {
            operation = parent
        }
        return if operation?.Syntax == value || operation?.Syntax == expression {
            operation as IConversionOperation
        } else {
            default(IConversionOperation?)
        }
    }

    internal func GetContextualOperator(
        expression ExpressionSyntax?,
        model SemanticModel,
        resultType ITypeSymbol?
    ) IMethodSymbol? {
        let operandType ITypeSymbol? = if expression == nil {
            default(ITypeSymbol?)
        } else {
            TranslationContext.GetRawCSharpExpressionType(model, expression, RawRoslynTypeReason.PrePassAnalysis)
        }
        if operandType == nil || resultType == nil {
            return nil
        }
        // Aggregate tuple conversions bind at the envelope, not each leaf.
        let conversion = model.Compilation.ClassifyConversion(operandType, resultType)
        return if conversion.IsUserDefined { conversion.MethodSymbol } else { default(IMethodSymbol?) }
    }

    internal func IsDirectlyNullable(value IOperation?, model SemanticModel, respectNullGuards bool) bool {
        if value is IConversionOperation conversion {
            // Read the converted result before the operand, including contextual
            // implicit operators. Only genuinely lifted inputs can bypass them.
            return conversion.IsTryCast ||
                (
                    CanForwardCastOperandNullability(conversion) &&
                        IsDirectlyNullable(conversion.Operand, model, respectNullGuards)
                ) ||
                (
                    conversion.OperatorMethod != nil &&
                        !IsNonNullableValueType(
                            TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis)
                        ) &&
                        IsDeclaredNullablePosition(
                            TranslationContext.GetRawCSharpReturnType(
                                conversion.OperatorMethod!!,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        )
                )
        }
        return value?.Syntax is ExpressionSyntax expression &&
            IsDirectlyNullable(expression, model, respectNullGuards, readConversion: false)
    }

    internal func IsSemanticallyNullableInitializer(expression ExpressionSyntax?, model SemanticModel) bool {
        if TranslationContext.IsFlowNonNull(model, expression!!) || IsNullGuardDominatedRead(expression, model) {
            return false
        }
        let symbol ISymbol? = model.GetSymbolInfo(expression!!).Symbol
        return IsDirectlyNullable(expression, model, respectNullGuards: true) ||
            (symbol != nil && model.Compilation is CSharpCompilation compilation && IsTainted(compilation, symbol))
    }

    /// Reads the declared concrete-reference obliviousness used by imported contract readers.
    /// @param type The original signature position, before type-argument substitution.
    /// @returns Whether the position is oblivious; open slots retain their type argument's contract.
    internal func IsObliviousConcreteReferencePosition(type ITypeSymbol?) bool -> type != nil &&
        type.IsReferenceType == true &&
        !(type is ITypeParameterSymbol) &&
        NullabilityImportAdapter.IsDeclaredOblivious(type)

    // A disabled consumer reports every imported reference position as
    // Annotation.None, including metadata that explicitly says `T?`. Read the
    // top-level Nullable/NullableContext byte that gsc imports so ADR-0186's
    // `T!` shortcut applies only to genuinely oblivious values.
    internal func IsImportedStatedNullablePosition(symbol ISymbol?, compilation Compilation) bool {
        if symbol is IMethodSymbol constructorMethod && constructorMethod.MethodKind == MethodKind.Constructor {
            return false
        }
        if !((symbol is IMethodSymbol || symbol is IPropertySymbol || symbol is IFieldSymbol)) ||
            SymbolEqualityComparer.Default.Equals(symbol!!.ContainingAssembly, compilation.Assembly) {
            return false
        }
        if IsDeclaredNullablePosition(EffectiveImportedPositionType(symbol)) {
            return true
        }
        let positionAttributes = switch symbol {
            case method is IMethodSymbol: method.GetReturnTypeAttributes()
            case property is IPropertySymbol: property.GetAttributes()
            case field is IFieldSymbol: field.GetAttributes()
            default: default(ImmutableArray[AttributeData])
        }
        if MetadataNullabilityFlag(
            positionAttributes,
            "System.Runtime.CompilerServices.NullableAttribute"
        ) is uint8 positionFlag {
            return positionFlag == uint8(2)
        }
        for var current ISymbol? = symbol; current != nil; current = current!!.ContainingSymbol {
            if MetadataNullabilityFlag(
                current.GetAttributes(),
                "System.Runtime.CompilerServices.NullableContextAttribute"
            ) is uint8 contextFlag {
                return contextFlag == uint8(2)
            }
        }
        return false
    }

    internal func IsReturnSignatureFixedByAnotherDeclaration(
        method IMethodSymbol?
    ) bool -> IsSignatureFixedByAnotherDeclaration(method)

    private func EffectiveImportedPositionType(symbol ISymbol?) ITypeSymbol? {
        let type ITypeSymbol? = switch symbol {
            case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                method,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
        if IsDeclaredNullablePosition(type) {
            return type
        }
        let originalType ITypeSymbol? = switch symbol {
            case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                method.OriginalDefinition,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property.OriginalDefinition,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field.OriginalDefinition,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
        if originalType is not ITypeParameterSymbol parameter {
            return type
        }
        if parameter.TypeParameterKind == TypeParameterKind.Method &&
            symbol is IMethodSymbol methodSymbol &&
            parameter.Ordinal < methodSymbol.TypeArguments.Length {
            return methodSymbol.TypeArguments[parameter.Ordinal]
        }
        for var containingType INamedTypeSymbol? = symbol!!.ContainingType;
            containingType != nil;
            containingType = containingType!!.ContainingType {
            if parameter.TypeParameterKind == TypeParameterKind.Type &&
                SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, parameter.ContainingSymbol) &&
                parameter.Ordinal < containingType.TypeArguments.Length {
                return containingType.TypeArguments[parameter.Ordinal]
            }
        }
        return type
    }

    private func MetadataNullabilityFlag(attributes ImmutableArray[AttributeData], attributeName string) uint8? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        let attribute AttributeData? = attributes.FirstOrDefault(
            (candidate AttributeData) -> candidate.AttributeClass?.ToDisplayString() == attributeName
        )
        if attribute == nil || attribute.ConstructorArguments.Length != 1 {
            return nil
        }
        let argument = attribute.ConstructorArguments[0]
        if argument.Kind != TypedConstantKind.Array && argument.Value is uint8 scalar {
            return scalar
        }
        return if argument.Kind == TypedConstantKind.Array &&
            argument.Values.Length > 0 &&
            argument.Values[0].Value is uint8 first {
            first
        } else {
            nil
        }
    }

    private func IsTaintedCore(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        scalarVisited HashSet[ScalarQuery],
        tupleVisited HashSet[TupleElementQuery]
    ) bool {
        let query = ScalarQuery(compilation, Canonical(symbol))
        if !scalarVisited.Add(query) {
            return false
        }
        // Issue #4262: `Compute`'s heuristics (a bare `= null` assignment
        // taints its target, an argument-to-parameter edge propagates that
        // taint into the callee) read raw SYNTAX because oblivious code
        // carries no trustworthy nullable annotation to read instead. Running
        // them against a nullable-ENABLED `compilation` is unsound — its own
        // `T?` locals are LEGITIMATELY, deliberately null-initialized (that is
        // what the annotation means), and an edge from such a local into a
        // cross-project call argument would self-taint the callee's
        // parameter from evidence that was never oblivious in the first
        // place, defeating the callee's OWN (correctly gated) taint result.
        // Only ever consult `compilation`'s own cached fixpoint when
        // `compilation` ITSELF is oblivious; an enabled `compilation` reaches
        // this frame only as the top-level query's asking compilation (see
        // `IsTainted`) — every RECURSIVE call below (`DelegateReturnEdges`,
        // `ScalarTupleEdges`, and the sibling walk's own re-entry) is already
        // nested inside this very `Disable` check, so only the SIBLING walk
        // further down can ever answer for an enabled `compilation`.
        if compilation!!.Options.NullableContextOptions == NullableContextOptions.Disable {
            let result = Cache.GetValue(compilation!!, Compute)
            let scalarKey = TupleElementKey(query.Symbol, string.Empty)
            let hasOtherSiblings = siblingCompilations != nil &&
                siblingCompilations.Any(
                    (sibling CSharpCompilation) -> sibling != nil && !object.ReferenceEquals(sibling, compilation)
                )
            if result.FixedTupleContracts.Contains(scalarKey) ||
                (
                    hasOtherSiblings &&
                        IsTupleContractFixedCore(
                            compilation,
                            query.Symbol,
                            string.Empty,
                            siblingCompilations,
                            HashSet[TupleElementQuery](TupleElementQueryComparer.ContractInstance)
                        )
                ) {
                return false
            }
            if result.Tainted.Contains(query.Symbol!!) {
                return true
            }
            if result.ScalarTupleEdgesByTarget.TryGetValue(query.Symbol!!, out var scalarTupleSources) {
                for source in scalarTupleSources {
                    if IsTupleElementTaintedCore(
                        compilation,
                        source.ContractSymbol,
                        source.ContractPath,
                        siblingCompilations,
                        scalarVisited,
                        tupleVisited
                    ) {
                        return true
                    }
                }
            }
            if result.DelegateReturnEdgesByTarget.TryGetValue(query.Symbol!!, out var delegateSources) {
                for source in delegateSources {
                    if IsTaintedCore(compilation, source, siblingCompilations, scalarVisited, tupleVisited) {
                        return true
                    }
                }
            }
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling == nil ||
                    object.ReferenceEquals(sibling, compilation) ||
                    sibling.Options.NullableContextOptions != NullableContextOptions.Disable ||
                    !CanRemapToCompilation(sibling, query.Symbol) {
                    continue
                }
                // Remap identical linked-source declarations first, then fall
                // back to stable metadata identity before testing the sibling
                // compilation's own cached graph.
                let remapped ISymbol? = RemapToCompilation(sibling, query.Symbol)
                if remapped != nil &&
                    IsTaintedCore(sibling, Canonical(remapped), siblingCompilations, scalarVisited, tupleVisited) {
                    return true
                }
            }
        }
        return false
    }

    private func IsTupleElementTaintedCore(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        path string,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        scalarVisited HashSet[ScalarQuery],
        tupleVisited HashSet[TupleElementQuery]
    ) bool {
        CompilationMeasurements.Count("translation.tuple_element_query_visits")
        var symbol = symbol
        symbol = OwningMember(symbol)
        if !CanPromoteTuplePosition(compilation, symbol, path) {
            return false
        }
        let key = TupleElementKey(symbol, path)
        if !tupleVisited.Add(TupleElementQuery(compilation, key)) {
            return false
        }
        let result = Cache.GetValue(compilation!!, Compute)
        let hasOtherSiblings = siblingCompilations != nil &&
            siblingCompilations.Any(
                (sibling CSharpCompilation) -> sibling != nil && !object.ReferenceEquals(sibling, compilation)
            )
        if result.FixedTupleContracts.Contains(key) ||
            (
                hasOtherSiblings &&
                    IsTupleContractFixedCore(
                        compilation,
                        symbol,
                        path,
                        siblingCompilations,
                        HashSet[TupleElementQuery](TupleElementQueryComparer.ContractInstance)
                    )
            ) {
            return false
        }
        if result.TupleTainted.Contains(key) {
            return true
        }
        if ReturnTupleSourceIsNullable(
            compilation!!,
            key,
            ReturnContracts.GetValue(compilation!!, ComputeReturnContracts)
        ) {
            return true
        }
        if result.TupleScalarEdgesByTarget.TryGetValue(key, out var tupleScalarSources) {
            for source in tupleScalarSources {
                if IsTaintedCore(compilation, source, siblingCompilations, scalarVisited, tupleVisited) {
                    return true
                }
            }
        }
        if result.TupleEdgesByTarget.TryGetValue(key, out var tupleSources) {
            for source in tupleSources {
                if IsTupleElementTaintedCore(
                    compilation,
                    source.ContractSymbol,
                    source.ContractPath,
                    siblingCompilations,
                    scalarVisited,
                    tupleVisited
                ) {
                    return true
                }
            }
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling == nil ||
                    object.ReferenceEquals(sibling, compilation) ||
                    !CanRemapToCompilation(sibling, symbol) {
                    continue
                }
                let remapped ISymbol? = RemapToCompilation(sibling, symbol)
                if remapped != nil &&
                    IsTupleElementTaintedCore(
                        sibling,
                        Canonical(remapped),
                        path,
                        siblingCompilations,
                        scalarVisited,
                        tupleVisited
                    ) {
                    return true
                }
            }
        }
        return false
    }

    internal func IsTupleContractFixed(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        path string,
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
    ) bool {
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        if compilation == nil || symbol == nil || IsSubstitutableMethodPosition(symbol, path) {
            return false
        }
        return IsTupleContractFixedCore(
            compilation,
            symbol,
            path,
            siblingCompilations,
            HashSet[TupleElementQuery](TupleElementQueryComparer.ContractInstance)
        )
    }

    private func IsTupleContractFixedCore(
        compilation CSharpCompilation?,
        symbol ISymbol?,
        path string,
        siblingCompilations IReadOnlyList[CSharpCompilation]?,
        visited HashSet[TupleElementQuery]
    ) bool {
        CompilationMeasurements.Count("translation.tuple_contract_closure_visits")
        var symbol = symbol
        symbol = OwningMember(symbol)
        if IsSubstitutableMethodPosition(symbol, path) || IsDeclaredNullablePosition(TuplePositionType(symbol, path)) {
            return false
        }
        let key = TupleElementKey(symbol, path)
        if !visited.Add(TupleElementQuery(compilation, key)) {
            return false
        }
        let result = Cache.GetValue(compilation!!, Compute)
        if result.FixedTupleContracts.Contains(key) {
            return true
        }
        if result.TupleContractEdgesByTarget.TryGetValue(key, out var contractSources) {
            for source in contractSources {
                if IsTupleContractFixedCore(
                    compilation,
                    source.ContractSymbol,
                    source.ContractPath,
                    siblingCompilations,
                    visited
                ) {
                    return true
                }
            }
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling == nil ||
                    object.ReferenceEquals(sibling, compilation) ||
                    !CanRemapToCompilation(sibling, symbol) {
                    continue
                }
                let remapped ISymbol? = RemapToCompilation(sibling, symbol)
                if remapped != nil && IsTupleContractFixedCore(sibling, remapped, path, siblingCompilations, visited) {
                    return true
                }
            }
        }
        return false
    }

    private func CanRemapToCompilation(targetCompilation Compilation, symbol ISymbol?) bool {
        if symbol == nil {
            return false
        }
        let targetPaths = SourcePaths.GetValue(targetCompilation, ComputeSourcePaths)
        for declaration in symbol.OriginalDefinition.DeclaringSyntaxReferences {
            let path = declaration.SyntaxTree.FilePath
            if !string.IsNullOrEmpty(path) && targetPaths.Contains(path) {
                return true
            }
        }
        if symbol is ILocalSymbol ||
            symbol is IMethodSymbol{MethodKind: MethodKind.LocalFunction or MethodKind.AnonymousFunction} ||
            (
                symbol is IParameterSymbol parameter &&
                    parameter.ContainingSymbol is IMethodSymbol{
                        MethodKind: MethodKind.LocalFunction or MethodKind.AnonymousFunction
                    }
            ) {
            return false
        }
        let assembly = (symbol as ITypeSymbol)?.OriginalDefinition.ContainingAssembly ??
            symbol.OriginalDefinition.ContainingAssembly
        if assembly == nil {
            return true
        }
        return SourceAssemblies
            .GetValue(targetCompilation, (c Compilation) -> SourceAssemblySet(c))
            .ReferencedNames
            .Contains(assembly.Identity.GetDisplayName())
    }

    /// Finds the symbol in [`targetCompilation`](paramref)'s own symbol
    /// table that is the "same" declaration as [`symbol`](paramref),
    /// which may have been resolved through an entirely different
    /// (cref:CSharpCompilation). A declaration from an identical linked
    /// source is matched first by path, file content and source span. Other
    /// symbols fall back to stable metadata identity (assembly, constructed
    /// containing type and original member signature). Cross-compilation
    /// matching never uses (cref:SymbolEqualityComparer) or CLR object
    /// identity, since those do not hold across independently bound
    /// compilations (see the long comment on the calling overload). Returns
    /// `null` when no matching declaration exists in
    /// [`targetCompilation`](paramref) (e.g. `symbol` is unrelated to it).
    private func RemapToCompilation(targetCompilation Compilation?, symbol ISymbol?) ISymbol? {
        if symbol is ITypeSymbol type {
            if type is IArrayTypeSymbol array {
                let element ITypeSymbol? = RemapToCompilation(targetCompilation, array.ElementType) as ITypeSymbol
                return if element == nil {
                    default(ITypeSymbol?)
                } else {
                    NullabilityImportAdapter.WithAnnotationFrom(
                        NullabilityImportAdapter.CreateArrayTypeSymbolPreservingElementNullability(
                            targetCompilation!!,
                            element,
                            array
                        ),
                        array
                    )
                }
            }
            let sourceDeclaration ISymbol? = RemapSourceDeclaration(targetCompilation, symbol)
            var remapped ITypeSymbol? = sourceDeclaration as ITypeSymbol
            if remapped == nil {
                let reference string? = DocumentationCommentId.CreateReferenceId(symbol)
                remapped = if reference == nil {
                    default(ITypeSymbol?)
                } else {
                    DocumentationCommentId
                        .GetSymbolsForReferenceId(reference, targetCompilation!!)
                        .OfType[ITypeSymbol]()
                        .FirstOrDefault(
                            (candidate ITypeSymbol) -> object.Equals(
                                candidate.ContainingAssembly?.Identity,
                                symbol.ContainingAssembly?.Identity
                            )
                        )
                }
            }
            if type is INamedTypeSymbol nested && nested.ContainingType is {IsDefinition: false} containing {
                let mappedOwner INamedTypeSymbol? = RemapToCompilation(
                    targetCompilation,
                    containing
                ) as INamedTypeSymbol
                remapped = mappedOwner?.GetTypeMembers(nested.Name, nested.Arity).FirstOrDefault()
            }
            if type is INamedTypeSymbol named &&
                !named.IsDefinition &&
                remapped is INamedTypeSymbol mappedNamed &&
                named.Arity != 0 {
                let arguments = [named.TypeArguments.Length]ITypeSymbol
                for var index = 0; index < arguments.Length; index++ {
                    let mappedArgument ITypeSymbol? = RemapToCompilation(
                        targetCompilation,
                        named.TypeArguments[index]
                    ) as ITypeSymbol
                    if mappedArgument == nil {
                        return nil
                    }
                    arguments[index] = mappedArgument
                }
                remapped = NullabilityImportAdapter.ConstructPreservingTypeArgumentNullability(
                    mappedNamed.ConstructedFrom,
                    arguments.ToImmutableArray(),
                    named
                )
            }
            return if remapped != nil { NullabilityImportAdapter.WithAnnotationFrom(remapped, type) } else { nil }
        }
        if symbol is IParameterSymbol parameter {
            let sourceDeclaration ISymbol? = RemapSourceDeclaration(targetCompilation, symbol)
            let remappedOwner ISymbol? = RemapMemberOwner(targetCompilation, parameter.ContainingSymbol)
            // Issue #3804: the ordinal is bounded on BOTH sides, defensively.
            // Roslyn's `this` parameter hangs off its method with Ordinal -1
            // and holds no position in the parameter list, so there is nothing
            // to remap it to; an upper-bound-only test would index at -1, the
            // exact shape of the #3804 translate crash.
            if parameter.Ordinal < 0 {
                return nil
            }
            return switch remappedOwner {
                case method is IMethodSymbol when parameter.Ordinal < method
                    .Parameters
                    .Length: method.Parameters[parameter.Ordinal]
                case indexer is IPropertySymbol when parameter.Ordinal < indexer
                    .Parameters
                    .Length: indexer.Parameters[parameter.Ordinal]
                default: sourceDeclaration as IParameterSymbol
            }
        }
        return RemapMemberOwner(targetCompilation, symbol)
    }

    private func RemapSourceDeclaration(targetCompilation Compilation?, symbol ISymbol?) ISymbol? {
        let pathComparer = if OperatingSystem.IsWindows() {
            StringComparer.OrdinalIgnoreCase
        } else {
            StringComparer.Ordinal
        }
        let targetTrees = SourceTrees.GetValue(
            targetCompilation!!,
            func(compilation Compilation) Dictionary[string, []SyntaxTree] {
                return compilation
                    .SyntaxTrees
                    .Where((tree SyntaxTree) -> !string.IsNullOrEmpty(tree.FilePath))
                    .GroupBy((tree SyntaxTree) -> tree.FilePath, pathComparer)
                    .ToDictionary(
                        func(group IGrouping[string, SyntaxTree]) string {
                            return group.Key
                        },
                        (group IGrouping[string, SyntaxTree]) -> group.ToArray(),
                        pathComparer
                    )
            }
        )
        for declaration in symbol!!.OriginalDefinition.DeclaringSyntaxReferences {
            let path = declaration.SyntaxTree.FilePath
            if string.IsNullOrEmpty(path) || !targetTrees.TryGetValue(path, out var candidates) {
                continue
            }
            for targetTree in candidates {
                if !declaration.SyntaxTree.GetText().ContentEquals(targetTree.GetText()) {
                    continue
                }
                let node = targetTree.GetRoot().FindNode(declaration.Span, getInnermostNodeForTie: true)
                let sourceNode = declaration.GetSyntax()
                if node.Span != declaration.Span || node.RawKind != sourceNode.RawKind {
                    continue
                }
                let remapped ISymbol? = TranslationContext
                    .GetEffectiveSemanticModel(targetCompilation!!, targetTree)
                    .GetDeclaredSymbol(node)
                if remapped != nil {
                    return remapped
                }
            }
        }
        return nil
    }

    /// Remaps a field/property/method/local-owning member symbol (everything
    /// (cref:RemapToCompilation) handles other than parameters
    /// themselves) into [`targetCompilation`](paramref)'s own symbol
    /// table by identical linked source or by original signature and
    /// constructed containing type. Locals and local functions have no metadata
    /// identity, so only the linked-source path can remap them.
    private func RemapMemberOwner(targetCompilation Compilation?, symbol ISymbol?) ISymbol? {
        if symbol == nil {
            return nil
        }
        let sourceDeclaration ISymbol? = RemapSourceDeclaration(targetCompilation, symbol)
        let declarationId string? = symbol.OriginalDefinition.GetDocumentationCommentId()
        var remapped ISymbol?
        if sourceDeclaration != nil &&
            (
                declarationId == nil ||
                    symbol is ILocalSymbol ||
                    (symbol is IMethodSymbol localFunction && localFunction.MethodKind == MethodKind.LocalFunction)
            ) {
            remapped = sourceDeclaration
        } else {
            let containingType INamedTypeSymbol? = symbol.ContainingType
            if containingType == nil {
                return nil
            }
            let remappedType INamedTypeSymbol? = RemapToCompilation(
                targetCompilation,
                containingType
            ) as INamedTypeSymbol
            if remappedType == nil || declarationId == nil {
                return nil
            }
            remapped = remappedType
                .GetMembers(symbol.Name)
                .FirstOrDefault(
                    (candidate ISymbol) -> candidate.Kind == symbol.Kind &&
                        (
                            sourceDeclaration != nil ||
                                object.Equals(
                                    candidate.ContainingAssembly?.Identity,
                                    symbol.ContainingAssembly?.Identity
                                )
                        ) &&
                        string.Equals(
                            candidate.OriginalDefinition.GetDocumentationCommentId(),
                            declarationId,
                            StringComparison.Ordinal
                        )
                )
        }
        if remapped is IMethodSymbol remappedMethod &&
            symbol is IMethodSymbol method &&
            !SymbolEqualityComparer.Default.Equals(method, method.ConstructedFrom) {
            let arguments = [method.TypeArguments.Length]ITypeSymbol
            for var index = 0; index < arguments.Length; index++ {
                let argument = method.TypeArguments[index]
                let mappedArgument ITypeSymbol? = RemapToCompilation(targetCompilation, argument) as ITypeSymbol
                if mappedArgument == nil {
                    return nil
                }
                arguments[index] = mappedArgument
            }
            return remappedMethod.Construct(arguments)
        }
        return remapped
    }

    // Every member of `compilation` that some source in it directly writes
    // `null`/`default` into, keyed by documentation-comment id so the answer is
    // comparable across the separate compilations one migration run loads.
    // Computed once per compilation.
    private func NullAssignmentTargets(compilation CSharpCompilation?) HashSet[string] -> NullTargets.GetValue(
        compilation!!,
        ComputeNullAssignmentTargets
    )

    private func ComputeNullAssignmentTargets(compilation Compilation) HashSet[string] {
        let targets = HashSet[string](StringComparer.Ordinal)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            var model SemanticModel? = nil
            for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                let Model = func() SemanticModel {
                    return (
                        if model == nil {
                            (model = TranslationContext.GetEffectiveSemanticModel(compilation, tree))
                        } else {
                            model
                        }
                    )!!
                }
                let target ISymbol? = switch node {
                    case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                        SyntaxKind.SimpleAssignmentExpression
                    ) &&
                        WritesNull(Model(), assignment.Right): Model().GetSymbolInfo(assignment.Left).Symbol
                    case initializer is EqualsValueClauseSyntax when WritesNull(Model(), initializer.Value) &&
                        (
                            initializer.Parent is VariableDeclaratorSyntax or PropertyDeclarationSyntax
                        ): Model().GetDeclaredSymbol(initializer.Parent!!)
                    case returned is ReturnStatementSyntax when WritesNull(Model(), returned.Expression): OwningMember(
                        Model().GetEnclosingSymbol(returned.SpanStart)
                    )
                    case arrow is ArrowExpressionClauseSyntax when WritesNull(Model(), arrow.Expression): OwningMember(
                        Model().GetDeclaredSymbol(arrow.Parent!!)
                    )
                    default: default(ISymbol?)
                }
                if target?.OriginalDefinition.GetDocumentationCommentId() is {} id {
                    targets.Add(id)
                }
            }
        }
        return targets
    }

    // Issue #5574: the run-wide decision for `graphs`, computed once and shared
    // by every graph of the same set (the set, not the order, identifies a run).
    private func NullArgumentRunFor(graphs List[NullArgumentGraph]) NullArgumentRun {
        if graphs[0].Run is {} cached &&
            cached.Members.Count == graphs.Count &&
            graphs.All((g NullArgumentGraph) -> cached.Members.Contains(g)) {
            return cached
        }
        let run = NullArgumentRun(List[NullArgumentGraph](graphs))
        ComputeNullArgumentRun(run)
        for graph in graphs {
            graph.Run = run
        }
        return run
    }

    // Issue #5574: the canonical key of the declaration `key` stands for: the
    // least key of its alias class (its assembly key, the linked-source path key,
    // and the source declaration an emitted-reference key resolves to).
    private func CanonicalNullArgumentKey(key string, run NullArgumentRun) string {
        var baseKey = key
        let originalKey = baseKey
        var prefix = ""
        while baseKey.StartsWith("element:", StringComparison.Ordinal) {
            prefix += "element:"
            baseKey = baseKey.Substring(8)
        }
        if run.Canonical.TryGetValue(baseKey, out var known) {
            let result = prefix + known
            run.Canonical[originalKey] = result
            return result
        }
        let members = List[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let pending = Stack[string]()
        pending.Push(baseKey)
        while pending.Count != 0 {
            let current = pending.Pop()
            if !seen.Add(current) {
                continue
            }
            members.Add(current)
            for alias in NullArgumentAliasKeys(current, run.Members) {
                pending.Push(alias)
            }
            if !current.StartsWith("@", StringComparison.Ordinal) {
                let split = current.IndexOf('|')
                if split > 0 {
                    for sourceKey in SourceDeclarationKeys(
                        current.Substring(0, split),
                        current.Substring(split + 1),
                        run.Members
                    ) {
                        pending.Push(sourceKey)
                    }
                }
            }
        }
        var canonical = members[0]
        for member in members {
            if string.CompareOrdinal(member, canonical) < 0 {
                canonical = member
            }
        }
        for member in members {
            run.Canonical[member] = canonical
        }
        let result = prefix + canonical
        run.Canonical[originalKey] = result
        return result
    }

    // Related parameters and properties form undirected components. Imported
    // endpoints and unsupported declaration shapes pin their entire component.
    private func CollectNullArgumentHierarchy(
        run NullArgumentRun,
        declarations Dictionary[string, List[ISymbol]],
        blocked HashSet[string],
        alreadyNullable HashSet[string],
        imported HashSet[string]
    ) Dictionary[string, HashSet[string]] {
        let hierarchy = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let IsNullableSlot = func(declaration ISymbol?) bool {
            let type ITypeSymbol? = switch declaration {
                case slot is IParameterSymbol: ParamsElementType(slot) ??
                    TranslationContext.GetRawCSharpParameterType(slot, RawRoslynTypeReason.PrePassAnalysis)
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                default: default(ITypeSymbol?)
            }
            return type != nil && type.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(type)
        }
        // An imported contract that already accepts null (including a
        // nullable type-parameter slot constructed over a reference type,
        // e.g. `IEqualityComparer<T>.Equals(T? x, T? y)`) cannot conflict
        // with widening its source implementations, so it does not pin them.
        let Accepts = func(symbol ISymbol) bool {
            return IsNullableSlot(OriginalNullArgumentDeclaration(symbol)) || IsNullableSlot(symbol)
        }
        let Register = func(symbol ISymbol) string? {
            let original = OriginalNullArgumentDeclaration(symbol)
            let keys = NullArgumentKeys(original)
            if original == nil || keys.Count == 0 {
                return default(string?)
            }
            let key = CanonicalNullArgumentKey(keys[0], run)
            if !declarations.ContainsKey(key) {
                declarations[key] = NullArgumentDeclarationsInRun(original, run)
            }
            let nullable = IsNullableSlot(original)
            if nullable {
                alreadyNullable.Add(key)
            }
            if SourceDeclarationKeys(original, run.Members).Count == 0 {
                imported.Add(key)
            } else if !nullable && !IsNullArgumentCandidate(original) {
                blocked.Add(key)
            }
            return key
        }
        let AddMembers = func(first ISymbol, second ISymbol) {
            let a = Register(first)
            let b = Register(second)
            if a == nil || b == nil {
                if a != nil {
                    blocked.Add(a)
                }
                if b != nil {
                    blocked.Add(b)
                }
                return
            }
            if !hierarchy.TryGetValue(a, out var aPeers) {
                aPeers = HashSet[string](StringComparer.Ordinal)
                hierarchy[a] = aPeers
            }
            if !hierarchy.TryGetValue(b, out var bPeers) {
                bPeers = HashSet[string](StringComparer.Ordinal)
                hierarchy[b] = bPeers
            }
            aPeers.Add(b)
            bPeers.Add(a)
            // One imported member is shared by every construction in the run,
            // so a construction that rejects null pins only its own source peer.
            if imported.Contains(a) && !imported.Contains(b) && !Accepts(first) {
                blocked.Add(b)
            } else if imported.Contains(b) && !imported.Contains(a) && !Accepts(second) {
                blocked.Add(a)
            }
        }
        let AddPair = func(first ImmutableArray[IParameterSymbol], second ImmutableArray[IParameterSymbol]) {
            let count = Math.Min(first.Length, second.Length)
            for var i = 0; i < count; i++ {
                AddMembers(first[i], second[i])
                let firstParams = if first[i].DeclaringSyntaxReferences.Length == 0 {
                    first[i].IsParams
                } else {
                    first[i].DeclaringSyntaxReferences.Any(
                        (reference SyntaxReference) ->
                        reference.GetSyntax() is ParameterSyntax syntax &&
                            syntax.Modifiers.Any(SyntaxKind.ParamsKeyword)
                    )
                }
                let secondParams = if second[i].DeclaringSyntaxReferences.Length == 0 {
                    second[i].IsParams
                } else {
                    second[i].DeclaringSyntaxReferences.Any(
                        (reference SyntaxReference) ->
                        reference.GetSyntax() is ParameterSyntax syntax &&
                            syntax.Modifiers.Any(SyntaxKind.ParamsKeyword)
                    )
                }
                if firstParams != secondParams {
                    let a = Register(first[i])
                    let b = Register(second[i])
                    if a != nil {
                        blocked.Add(a)
                    }
                    if b != nil {
                        blocked.Add(b)
                    }
                }
            }
        }
        for graph in run.Members {
            for type in EnumerateSourceNamedTypes(graph.Owner) {
                for method in type.GetMembers().OfType[IMethodSymbol]() {
                    if method.OverriddenMethod is {} overridden {
                        AddPair(method.Parameters, overridden.Parameters)
                    }
                    for implemented in method.ExplicitInterfaceImplementations {
                        AddPair(method.Parameters, implemented.Parameters)
                    }
                }
                for property in type.GetMembers().OfType[IPropertySymbol]() {
                    if property.OverriddenProperty is {} overridden {
                        AddMembers(property, overridden)
                        AddPair(property.Parameters, overridden.Parameters)
                    }
                    for implemented in property.ExplicitInterfaceImplementations {
                        AddMembers(property, implemented)
                        AddPair(property.Parameters, implemented.Parameters)
                    }
                }
                for contract in type.AllInterfaces {
                    for member in contract.GetMembers() {
                        let implementation = type.FindImplementationForInterfaceMember(member)
                        if member is IMethodSymbol{MethodKind: MethodKind.Ordinary} method &&
                            implementation is IMethodSymbol implementationMethod {
                            AddPair(method.Parameters, implementationMethod.Parameters)
                        } else if member is IPropertySymbol property &&
                            implementation is IPropertySymbol implementationProperty {
                            AddMembers(property, implementationProperty)
                            AddPair(property.Parameters, implementationProperty.Parameters)
                        }
                    }
                }
            }
        }
        return hierarchy
    }

    // Issue #5574: the widened declarations of a run, as a greatest fixed point.
    // Start from every declaration that forwarding edges reach from a null argument.
    // Classified handoffs extend that closure before safety pruning starts.
    // Then repeatedly drop a declaration that has a read the null
    // cannot pass (see `ClassifyNullArgumentRead`, whose slot reads depend on
    // what else stays widened) and every declaration no longer reachable from a
    // seed through declarations that stay. Each step only removes, so the result
    // does not depend on the order of declarations, files or queries.
    private func ComputeNullArgumentRun(run NullArgumentRun) {
        let forward = run.Forwarding
        let seeds = HashSet[string](StringComparer.Ordinal)
        let nullableHierarchySeeds = HashSet[string](StringComparer.Ordinal)
        let writeSeeds = HashSet[string](StringComparer.Ordinal)
        let declarations = Dictionary[string, List[ISymbol]](StringComparer.Ordinal)
        for graph in run.Members {
            for seed in graph.Seeds {
                seeds.Add(CanonicalNullArgumentKey(seed, run))
            }
            for seed in graph.NullableHierarchySeeds {
                nullableHierarchySeeds.Add(CanonicalNullArgumentKey(seed, run))
            }
            for seed in graph.WriteSeeds {
                writeSeeds.Add(CanonicalNullArgumentKey(seed, run))
            }
            for key in graph.LiteralPropertyWrites {
                run.LiteralPropertyWrites.Add(CanonicalNullArgumentKey(key, run))
            }
            for entry in graph.Incoming {
                let target = CanonicalNullArgumentKey(entry.Key, run)
                for source in entry.Value {
                    let from = CanonicalNullArgumentKey(source, run)
                    if !forward.TryGetValue(from, out var targets) {
                        targets = HashSet[string](StringComparer.Ordinal)
                        forward[from] = targets
                    }
                    targets.Add(target)
                }
            }
            for entry in graph.Symbols {
                let canonical = CanonicalNullArgumentKey(entry.Key, run)
                if !declarations.TryGetValue(canonical, out var symbols) {
                    symbols = NullArgumentDeclarationsInRun(entry.Value, run)
                    declarations[canonical] = symbols
                } else {
                    symbols.Add(entry.Value)
                }
            }
        }
        let blocked = HashSet[string](StringComparer.Ordinal)
        let alreadyNullable = HashSet[string](StringComparer.Ordinal)
        let imported = HashSet[string](StringComparer.Ordinal)
        let hierarchy = CollectNullArgumentHierarchy(run, declarations, blocked, alreadyNullable, imported)
        let PinContract = func(keys IEnumerable[string]) {
            let pinned = Stack[string](keys)
            while pinned.Count != 0 {
                let key = pinned.Pop()
                if !hierarchy.TryGetValue(key, out var peers) || !run.ContractPinnedHierarchy.Add(key) {
                    continue
                }
                run.PinnedHierarchy.Add(key)
                // A pin never crosses an imported member: it would join unrelated
                // implementations of the same imported contract.
                if !imported.Contains(key) {
                    for peer in peers {
                        pinned.Push(peer)
                    }
                }
            }
        }
        PinContract(blocked)
        for seed in nullableHierarchySeeds {
            if hierarchy.ContainsKey(seed) {
                seeds.Add(seed)
            }
        }
        for entry in hierarchy {
            if !forward.TryGetValue(entry.Key, out var targets) {
                targets = HashSet[string](StringComparer.Ordinal)
                forward[entry.Key] = targets
            }
            targets.UnionWith(entry.Value)
        }
        let IsEmitted = func(canonical string) bool {
            if !declarations.TryGetValue(canonical, out var symbols) {
                return false
            }
            return symbols.Any((symbol ISymbol) -> IsEmittedByRun(symbol, run.Members))
        }
        let Reach = func(allowed HashSet[string]?) HashSet[string] {
            let reached = HashSet[string](StringComparer.Ordinal)
            let pending = Stack[string]()
            for seed in seeds {
                if (allowed == nil || allowed.Contains(seed)) && IsEmitted(seed) {
                    pending.Push(seed)
                }
            }
            while pending.Count != 0 {
                let current = pending.Pop()
                if !reached.Add(current) || !forward.TryGetValue(current, out var targets) {
                    continue
                }
                for target in targets {
                    if (allowed == nil || allowed.Contains(target)) && IsEmitted(target) {
                        pending.Push(target)
                    }
                }
            }
            return reached
        }
        let widened = Reach(nil)
        if widened.Count == 0 {
            forward.Clear()
            return
        }
        let reads = Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]](StringComparer.Ordinal)
        let complete = HashSet[string](StringComparer.Ordinal)
        let unsafeIncoming = HashSet[string](StringComparer.Ordinal)
        for graph in run.Members {
            for key in graph.UnsafeIncoming {
                unsafeIncoming.Add(CanonicalNullArgumentKey(key, run))
            }
        }
        // Declarations that another declaration forwards to; filled once the reads have
        // registered their slots, before the fixed point evaluates (cref:CanWiden).
        let forwardedTargets = HashSet[string](StringComparer.Ordinal)
        let CanWiden = func(candidate string) bool {
            return !blocked.Contains(candidate) &&
                (
                    !hierarchy.TryGetValue(candidate, out var peers) ||
                        peers.All((peer string) -> widened.Contains(peer))
                ) &&
                !unsafeIncoming.Contains(candidate) &&
                (
                    !candidate.StartsWith("element:", StringComparison.Ordinal) ||
                        !forward.TryGetValue(candidate, out var targets) ||
                        targets.All((target string) -> widened.Contains(CanonicalNullArgumentKey(target, run)))
                ) &&
                (
                    alreadyNullable.Contains(candidate) ||
                        complete.Contains(candidate) &&
                        reads.TryGetValue(candidate, out var candidateReads) &&
                        // Keep initializer-only storage pinned when it has no reads or incoming handoffs.
                    (
                        candidate.StartsWith("element:", StringComparison.Ordinal) ||
                            hierarchy.ContainsKey(candidate) ||
                            !seeds.Contains(candidate) ||
                            writeSeeds.Contains(candidate) ||
                            candidateReads.Count != 0 ||
                            forwardedTargets.Contains(candidate) ||
                            !declarations.TryGetValue(candidate, out var storageDeclarations) ||
                            !storageDeclarations.All((symbol ISymbol) -> symbol is IFieldSymbol or IPropertySymbol)
                    ) &&
                        candidateReads.All(
                            (read(Kind NullArgumentReadKind, Slot string?)) -> NullArgumentReadTakesNull(read, widened)
                        )
                )
        }
        // Discover handoffs through the same candidate-filtered reads that decide safety.
        // Classify each declaration once, without binding unrelated call arguments.
        let readNames = Dictionary[(Compilation, SyntaxNode), ILookup[string, SimpleNameSyntax]]()
        var pending = HashSet[string](widened, StringComparer.Ordinal)
        while pending.Count != 0 {
            for entry in CollectNullArgumentReads(run, pending, declarations, complete, readNames) {
                reads[entry.Key] = entry.Value
            }
            let next = HashSet[string](StringComparer.Ordinal)
            for source in pending {
                if !forward.TryGetValue(source, out var targets) {
                    continue
                }
                for target in targets {
                    if widened.Contains(target) {
                        continue
                    }
                    if !declarations.ContainsKey(target) && run.Slots.TryGetValue(target, out var slot) {
                        declarations[target] = NullArgumentDeclarationsInRun(slot, run)
                    }
                    if !IsEmitted(target) {
                        continue
                    }
                    widened.Add(target)
                    next.Add(target)
                }
            }
            pending = next
        }
        for entry in forward {
            for target in entry.Value {
                if target != entry.Key {
                    forwardedTargets.Add(target)
                }
            }
        }
        let considered = HashSet[string](widened, StringComparer.Ordinal)
        var changed = true
        while changed {
            changed = false
            let dropped = List[string]()
            for candidate in widened {
                if !CanWiden(candidate) {
                    dropped.Add(candidate)
                }
            }
            for candidate in dropped {
                widened.Remove(candidate)
                changed = true
            }
            let reachable = Reach(widened)
            if reachable.Count != widened.Count {
                widened.IntersectWith(reachable)
                changed = true
            }
        }
        run.Widened.UnionWith(widened)
        considered.ExceptWith(widened)
        run.Pinned.UnionWith(considered)
        // A value handed to a slot this run leaves non-null, a fixed sink or a declaration
        // that did not widen, is held by that contract; so is every hierarchy peer. The pin
        // applies to hierarchies, whose peers must agree. A plain parameter keeps its
        // call-site promotion: a `null` argument must still bind.
        PinContract(
            considered.Where(
                (candidate string) -> hierarchy.ContainsKey(candidate) &&
                    reads.TryGetValue(candidate, out var candidateReads) &&
                    candidateReads.Any(
                        (read(Kind NullArgumentReadKind, Slot string?)) -> !NullArgumentReadTakesNull(read, widened)
                    )
            )
        )
        for candidate in considered {
            if hierarchy.ContainsKey(candidate) && !widened.Contains(candidate) {
                run.PinnedHierarchy.Add(candidate)
            }
        }
        forward.Clear()
        run.Slots.Clear()
    }

    // Scalar and element keys share one name filter and a complete walk of every run scope.
    private func CollectNullArgumentReads(
        run NullArgumentRun,
        candidates HashSet[string],
        declarations Dictionary[string, List[ISymbol]],
        complete HashSet[string],
        readNames Dictionary[(Compilation, SyntaxNode), ILookup[string, SimpleNameSyntax]]
    ) Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]] {
        let reads = Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]](StringComparer.Ordinal)
        let names = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let references = Dictionary[string, List[SyntaxReference]](StringComparer.Ordinal)
        let covered = HashSet[SyntaxTree]()
        var readsIndexers = false
        var readsPositional = false
        let localParameters = List[(Key string, Parameter IParameterSymbol, Method IMethodSymbol)]()
        let seenLocalParameters = HashSet[ISymbol](ReferenceEqualityComparer.Instance)
        let AddName = func(candidate string, name string) {
            if !names.TryGetValue(name, out var keys) {
                keys = HashSet[string](StringComparer.Ordinal)
                names[name] = keys
            }
            keys.Add(candidate)
        }
        for candidate in candidates {
            reads[candidate] = List[(Kind NullArgumentReadKind, Slot string?)]()
            let sourceReferences = List[SyntaxReference]()
            references[candidate] = sourceReferences
            if !declarations.TryGetValue(candidate, out var symbols) {
                continue
            }
            for symbol in symbols {
                sourceReferences.AddRange(symbol.DeclaringSyntaxReferences)
                if symbol is IParameterSymbol{
                    ContainingSymbol: IMethodSymbol{MethodKind: MethodKind.LocalFunction} function
                } local {
                    if seenLocalParameters.Add(local) {
                        localParameters.Add((candidate, local, function))
                    }
                    continue
                }
                AddName(candidate, symbol.Name)
                if symbol is IPropertySymbol property {
                    readsIndexers |= property.IsIndexer
                    AddName(candidate, "value")
                }
                if symbol is not IParameterSymbol parameter {
                    continue
                }
                if parameter.IsParams {
                    AddName(candidate, parameter.ContainingSymbol.Name)
                }
                if parameter.ContainingSymbol is IMethodSymbol method {
                    readsPositional |= PositionalProperty(parameter, method) != nil
                }
                for part in TupleContractDeclarations(nil, OwningMember(parameter.ContainingSymbol)) {
                    let alias IParameterSymbol? = switch part {
                        case methodPart is IMethodSymbol when parameter.Ordinal < methodPart.Parameters.Length:
                        methodPart.Parameters[parameter.Ordinal]
                        case propertyPart is IPropertySymbol when parameter.Ordinal < propertyPart.Parameters.Length:
                        propertyPart.Parameters[parameter.Ordinal]
                        default: default(IParameterSymbol?)
                    }
                    if alias != nil {
                        AddName(candidate, alias.Name)
                        sourceReferences.AddRange(alias.DeclaringSyntaxReferences)
                    }
                }
            }
        }
        for graph in run.Members {
            for root in TranslationContext.GetEffectiveSyntaxRoots(graph.Owner) {
                covered.Add(root.SyntaxTree)
                if names.Count == 0 && !readsPositional && !readsIndexers {
                    continue
                }
                var nodes = TranslationContext.GetEffectiveNodes(root, graph.Owner)
                if !readsPositional && !readsIndexers {
                    // Index the effective tree once per run. Unbound names must still
                    // block widening across the same trees as the full scan (#6692).
                    let treeKey = (graph.Owner, root)
                    if !readNames.TryGetValue(treeKey, out var indexed) {
                        indexed = IndexNullArgumentReadNames(nodes)
                        readNames[treeKey] = indexed
                    }
                    nodes = names
                        .Keys
                        .SelectMany((name string) -> indexed[name])
                        .OrderBy((name SimpleNameSyntax) -> name.SpanStart)
                }
                var model SemanticModel? = nil
                for node in nodes {
                    CompilationMeasurements.Count("translation.null_argument_read_scan_nodes")
                    if readsPositional && node is RecursivePatternSyntax{PositionalPatternClause: not nil} pattern {
                        model = model ?? TranslationContext.GetEffectiveSemanticModel(graph.Owner, node.SyntaxTree)
                        CollectNullArgumentPositionalPatternReads(pattern, model, run, candidates, reads)
                    }
                    if readsPositional &&
                        (
                            node is SingleVariableDesignationSyntax ||
                                node is IdentifierNameSyntax ||
                                node is MemberAccessExpressionSyntax ||
                                node is ElementAccessExpressionSyntax
                        ) {
                        model = model ?? TranslationContext.GetEffectiveSemanticModel(graph.Owner, node.SyntaxTree)
                        CollectNullArgumentDeconstructedReads(node, model, run, candidates, reads)
                    }
                    if readsIndexers && node is ElementAccessExpressionSyntax element {
                        model = model ?? TranslationContext.GetEffectiveSemanticModel(graph.Owner, element.SyntaxTree)
                        CollectNullArgumentRead(element, model, run, candidates, reads)
                        continue
                    }
                    if node is not SimpleNameSyntax name ||
                        !names.TryGetValue(name.Identifier.ValueText, out var keys) ||
                        name.Parent is NameColonSyntax{Parent: not SubpatternSyntax} ||
                        name.Parent is NameEqualsSyntax {
                        continue
                    }
                    model = model ?? TranslationContext.GetEffectiveSemanticModel(graph.Owner, name.SyntaxTree)
                    if model.GetSymbolInfo(name).Symbol == nil && !IsInsideNameof(name, model) {
                        // Unbound/dynamic reads cannot prove which visible declaration they consume.
                        for key in keys {
                            AddNullArgumentRead(reads, key, FixedNullArgumentRead())
                        }
                    } else {
                        CollectNullArgumentRead(name, model, run, candidates, reads)
                    }
                }
            }
        }
        for (key, parameter, function) in localParameters {
            if function.DeclaringSyntaxReferences.FirstOrDefault() is not{} declaration ||
                !covered.Contains(declaration.SyntaxTree) ||
                run.Members.FirstOrDefault(
                    (graph NullArgumentGraph) ->
                    graph.Owner.ContainsSyntaxTree(declaration.SyntaxTree) &&
                        SymbolEqualityComparer.Default.Equals(graph.Owner.Assembly, function.ContainingAssembly)
                ) is not{} graph {
                references[key].Clear()
                continue
            }
            let model = TranslationContext.GetEffectiveSemanticModel(graph.Owner, declaration.SyntaxTree)
            let functionNames = LocalFunctionReadNames.GetValue(
                function,
                (owner IMethodSymbol) ->
                owner
                    .DeclaringSyntaxReferences[0]
                    .GetSyntax()
                    .DescendantNodes()
                    .OfType[SimpleNameSyntax]()
                    .ToLookup((name SimpleNameSyntax) -> name.Identifier.ValueText, StringComparer.Ordinal)
            )
            for name in functionNames[parameter.Name] {
                if name.Parent is NameColonSyntax{Parent: not SubpatternSyntax} || name.Parent is NameEqualsSyntax {
                    continue
                }
                if model.GetSymbolInfo(name).Symbol == nil && !IsInsideNameof(name, model) {
                    AddNullArgumentRead(reads, key, FixedNullArgumentRead())
                } else {
                    CollectNullArgumentRead(name, model, run, candidates, reads)
                }
            }
        }
        for candidate in candidates {
            if references[candidate] is {Count: > 0} sourceReferences &&
                sourceReferences.All((reference SyntaxReference) -> covered.Contains(reference.SyntaxTree)) {
                complete.Add(candidate)
            }
        }
        return reads
    }

    private func IndexNullArgumentReadNames(nodes IEnumerable[SyntaxNode]) ILookup[string, SimpleNameSyntax] {
        let names = List[SimpleNameSyntax]()
        for node in nodes {
            CompilationMeasurements.Count("translation.null_argument_read_scan_nodes")
            if node is SimpleNameSyntax name {
                names.Add(name)
            }
        }
        return names.ToLookup((name SimpleNameSyntax) -> name.Identifier.ValueText, StringComparer.Ordinal)
    }

    private func CollectNullArgumentPositionalPatternReads(
        pattern RecursivePatternSyntax,
        model SemanticModel,
        run NullArgumentRun,
        candidates HashSet[string],
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]]
    ) {
        if model.GetOperation(pattern) is not IRecursivePatternOperation operation {
            return
        }
        let method = operation.DeconstructSymbol as IMethodSymbol
        let record = if method != nil {
            SynthesizedDeconstructRecord(method, run)
        } else {
            operation.MatchedType as INamedTypeSymbol
        }
        if record?.IsRecord != true {
            return
        }
        for property in record.GetMembers().OfType[IPropertySymbol]() {
            if PositionalParameter(property) == nil &&
                method?.Parameters.Any((parameter IParameterSymbol) -> parameter.Name == property.Name) != true {
                continue
            }
            if NullArgumentKeys(OriginalNullArgumentDeclaration(property)) is not{Count: > 0} keys {
                continue
            }
            for key in[]string{keys[0], "element:" + keys[0]} {
                let candidate = CanonicalNullArgumentKey(key, run)
                if candidates.Contains(candidate) {
                    // Pattern captures are implicit reads; no consumer proof means no widening.
                    RecordNullArgumentRead(reads, candidate, FixedNullArgumentRead(), run)
                }
            }
        }
    }

    private func CollectNullArgumentDeconstructedReads(
        target SyntaxNode,
        model SemanticModel,
        run NullArgumentRun,
        candidates HashSet[string],
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]]
    ) {
        let compilations = run
            .Members
            .Select((graph NullArgumentGraph) -> cast[CSharpCompilation](graph.Owner))
            .ToArray()
        let source = OriginalNullArgumentDeclaration(DeconstructedElementDeclaration(target, model, compilations))
        let destination = if target is ExpressionSyntax expression {
            model.GetSymbolInfo(expression).Symbol
        } else {
            model.GetDeclaredSymbol(target)
        }
        if source == nil || NullArgumentKeys(source) is not{Count: > 0} keys {
            return
        }
        let elementCandidate = CanonicalNullArgumentKey("element:" + keys[0], run)
        if candidates.Contains(elementCandidate) {
            // Captured collection elements need their own consumer proof, not the scalar property's proof.
            RecordNullArgumentRead(reads, elementCandidate, FixedNullArgumentRead(), run)
        }
        let candidate = CanonicalNullArgumentKey(keys[0], run)
        if !candidates.Contains(candidate) {
            return
        }
        let conversion = DeconstructedElementConversionOperator(target, model)
        if conversion != nil || target is ExpressionSyntax || destination is not ILocalSymbol {
            let classified = ClassifyNullArgumentSlot(
                conversion?.Parameters.FirstOrDefault() ?? destination,
                if conversion != nil { NullFlowPosition.ConversionOperand } else { NullFlowPosition.AssignmentTarget },
                model,
                run
            )
            RecordNullArgumentRead(reads, candidate, classified, run)
            return
        }
        if destination is not ILocalSymbol local {
            return
        }
        let enclosing = target
            .Ancestors()
            .FirstOrDefault(
                (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                    node is AccessorDeclarationSyntax ||
                    node is LocalFunctionStatementSyntax ||
                    node is AnonymousFunctionExpressionSyntax
            )
        if enclosing == nil {
            AddNullArgumentRead(reads, candidate, FixedNullArgumentRead())
            return
        }
        for name in enclosing.DescendantNodes().OfType[IdentifierNameSyntax]() {
            if !SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(name).Symbol, local) ||
                IsInsideNameof(name, model) {
                continue
            }
            if name == target {
                continue
            }
            if DeconstructedElementDeclaration(name, model, compilations) != nil {
                continue
            }
            RecordNullArgumentRead(reads, candidate, ClassifyNullArgumentRead(name, model, run), run)
        }
    }

    private func SafeNullArgumentRead()(Kind NullArgumentReadKind, Slot string?) {
        return (NullArgumentReadKind.Safe, default(string?))
    }

    private func FixedNullArgumentRead()(Kind NullArgumentReadKind, Slot string?) {
        return (NullArgumentReadKind.Fixed, default(string?))
    }

    // A slot registration that yields no key cannot widen, so it is a fixed sink.
    private func ForwardNullArgumentRead(slot string?)(Kind NullArgumentReadKind, Slot string?) {
        return if slot == nil { FixedNullArgumentRead() } else { (NullArgumentReadKind.Slot, slot) }
    }

    // Whether a read takes the null once `widened` holds: a `Slot` read only if its slot widens.
    private func NullArgumentReadTakesNull(
        read(Kind NullArgumentReadKind, Slot string?),
        widened HashSet[string]
    ) bool {
        return switch read.Kind {
            case NullArgumentReadKind.Safe: true
            case NullArgumentReadKind.Slot: read.Slot != nil && widened.Contains(read.Slot)
            case NullArgumentReadKind.Fixed: false
            default: throw InvalidOperationException("unclassified null-argument read")
        }
    }

    // The slot a read forwards to, if any.
    private func NullArgumentReadForward(read(Kind NullArgumentReadKind, Slot string?)) string? {
        return if read.Kind == NullArgumentReadKind.Slot { read.Slot } else { default(string?) }
    }

    private func RecordNullArgumentRead(
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]],
        candidate string,
        classified(Kind NullArgumentReadKind, Slot string?),
        run NullArgumentRun
    ) {
        AddNullArgumentRead(reads, candidate, classified)
        if NullArgumentReadForward(classified) is {} slot && run.Slots.ContainsKey(slot) {
            if !run.Forwarding.TryGetValue(candidate, out var targets) {
                targets = HashSet[string](StringComparer.Ordinal)
                run.Forwarding[candidate] = targets
            }
            targets.Add(slot)
        }
    }

    private func OuterNullArgumentValue(expression ExpressionSyntax, unwrapSuppressions bool = true) ExpressionSyntax {
        var value = expression
        while true {
            if value.Parent is ParenthesizedExpressionSyntax parenthesized {
                value = parenthesized
            } else if unwrapSuppressions &&
                value.Parent is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                value = suppression
            } else {
                return value
            }
        }
    }

    private func ClassifyNullArgumentCollectionSlot(slot ISymbol?, model SemanticModel, run NullArgumentRun)(
        Kind NullArgumentReadKind,
        Slot string?
    ) {
        let original = NullArgumentCollectionElementDeclaration(slot)
        let element = NullArgumentCollectionElementType(original)
        if element == nil {
            return if SymbolValueType(slot)?.SpecialType == SpecialType.System_Object {
                SafeNullArgumentRead()
            } else {
                FixedNullArgumentRead()
            }
        }
        if NullabilityImportAdapter.IsDeclaredNullable(element) {
            return SafeNullArgumentRead()
        }
        if original is IParameterSymbol{IsParams: true} parameter &&
            IsNullArgumentCandidate(parameter) &&
            IsEmittedByRun(parameter, run.Members) &&
            NullArgumentKeys(parameter) is {Count: > 0} paramsKeys {
            return ForwardNullArgumentRead(RegisterNullArgumentSlot(parameter, paramsKeys[0], run))
        }
        if original != nil &&
            IsNullArgumentCollectionElementCandidate(original) &&
            IsEmittedByRun(original, run.Members) &&
            NullArgumentCollectionElementKeys(original) is {Count: > 0} keys {
            return ForwardNullArgumentRead(RegisterNullArgumentElementSlot(original, keys[0], run))
        }
        return FixedNullArgumentRead()
    }

    private func ClassifyNullArgumentCollectionRead(
        expression ExpressionSyntax,
        model SemanticModel,
        run NullArgumentRun
    )(Kind NullArgumentReadKind, Slot string?) {
        let fixedSink = FixedNullArgumentRead()
        let (value, boundary) = NullArgumentBranchRoot(expression, model)
        if boundary {
            return fixedSink
        }
        if IsInsideNameof(value, model) {
            return SafeNullArgumentRead()
        }
        if value
            .Ancestors()
            .Any(
                (node SyntaxNode) -> node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax
            ) {
            return fixedSink
        }
        if value.Parent is ElementAccessExpressionSyntax element && element.Expression == value {
            return ClassifyNullArgumentRead(element, model, run)
        }
        if value.Parent is MemberAccessExpressionSyntax access && access.Expression == value {
            if access.Name.Identifier.ValueText == "Count" &&
                model.GetSymbolInfo(access).Symbol is IPropertySymbol property &&
                property.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" {
                return SafeNullArgumentRead()
            }
            if access.Parent is InvocationExpressionSyntax call &&
                IsNullArgumentParamsCardinalityCall(call, model, run) {
                return SafeNullArgumentRead()
            }
            return fixedSink
        }
        if value.Parent is ArgumentSyntax argument && model.GetOperation(argument) is IArgumentOperation passed {
            if argument.Parent?.Parent is InvocationExpressionSyntax call &&
                IsNullArgumentParamsCardinalityCall(call, model, run) {
                return SafeNullArgumentRead()
            }
            return ClassifyNullArgumentCollectionSlot(passed.Parameter, model, run)
        }
        if value.Parent is ReturnStatementSyntax returned && ReturnOwner(returned) is {} owner {
            return ClassifyNullArgumentCollectionSlot(model.GetDeclaredSymbol(owner), model, run)
        }
        if value.Parent is ArrowExpressionClauseSyntax arrow && arrow.Parent is {} owner {
            return ClassifyNullArgumentCollectionSlot(model.GetDeclaredSymbol(owner), model, run)
        }
        if value.Parent is EqualsValueClauseSyntax equals && equals.Parent is {} owner {
            return ClassifyNullArgumentCollectionSlot(model.GetDeclaredSymbol(owner), model, run)
        }
        if value.Parent is AssignmentExpressionSyntax assignment &&
            assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
            return if assignment.Left == value {
                SafeNullArgumentRead()
            } else {
                ClassifyNullArgumentCollectionSlot(model.GetSymbolInfo(assignment.Left).Symbol, model, run)
            }
        }
        if value.Parent is ExpressionStatementSyntax {
            return SafeNullArgumentRead()
        }
        if value.Parent is BinaryExpressionSyntax binary &&
            (binary.IsKind(SyntaxKind.EqualsExpression) || binary.IsKind(SyntaxKind.NotEqualsExpression)) &&
            model.GetSymbolInfo(binary).Symbol is not IMethodSymbol {
            return SafeNullArgumentRead()
        }
        // Every other shape, including enumeration, patterns and generic escapes, is unproven.
        return fixedSink
    }

    private func CollectNullArgumentRead(
        name ExpressionSyntax,
        model SemanticModel,
        run NullArgumentRun,
        candidates HashSet[string],
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]]
    ) {
        if IsInsideNameof(name, model) || model.GetSymbolInfo(name).Symbol is not{} read {
            return
        }
        if read is IMethodSymbol called {
            CollectNullArgumentParamsCall(name, called, model, run, candidates, reads)
        }
        if NullArgumentCollectionElementDeclaration(read) is {} collection &&
            NullArgumentCollectionElementKeys(collection) is {Count: > 0} collectionKeys {
            let elementCandidate = CanonicalNullArgumentKey(collectionKeys[0], run)
            if candidates.Contains(elementCandidate) {
                var collectionValue ExpressionSyntax = name
                if name.Parent is MemberAccessExpressionSyntax collectionAccess && collectionAccess.Name == name {
                    collectionValue = collectionAccess
                }
                if collectionValue.Parent is InvocationExpressionSyntax collectionCall &&
                    collectionCall.Expression == collectionValue {
                    collectionValue = collectionCall
                }
                collectionValue = OuterNullArgumentValue(collectionValue)
                RecordNullArgumentRead(
                    reads,
                    elementCandidate,
                    ClassifyNullArgumentCollectionRead(collectionValue, model, run),
                    run
                )
            }
        }
        if read is ILocalSymbol local && !IsNullArgumentCandidate(local) {
            return
        }
        if OriginalNullArgumentDeclaration(read) is not{} original ||
            NullArgumentKeys(original) is not{Count: > 0} keys {
            return
        }
        let candidate = CanonicalNullArgumentKey(keys[0], run)
        if !candidates.Contains(candidate) {
            return
        }
        // The whole read: `holder.Stored`, and a call's result for a method.
        var expression ExpressionSyntax = name
        if name.Parent is MemberAccessExpressionSyntax access && access.Name == name {
            expression = access
        }
        // A plain store into the declaration is a write, whichever compilation sees the declaration.
        if expression.Parent is AssignmentExpressionSyntax store &&
            store.Left == expression &&
            store.IsKind(SyntaxKind.SimpleAssignmentExpression) {
            if original is IParameterSymbol{IsParams: true} || original is ILocalSymbol {
                AddNullArgumentRead(reads, candidate, FixedNullArgumentRead())
            }
            return
        }
        if !IsEmittedByRun(original, run.Members) {
            AddNullArgumentRead(reads, candidate, FixedNullArgumentRead())
            return
        }
        // A run-emitted member read through metadata (an oblivious import, or an image without a
        // stated translated-source contract) is still classified by its consumer, but its value
        // is not forwarded across that boundary: a forward is a fixed sink.
        let imported = !SymbolEqualityComparer.Default.Equals(read.ContainingAssembly, model.Compilation.Assembly)
        let sourceContract = !NullabilityImportAdapter.IsDeclaredOblivious(SymbolDeclaredType(original)) &&
            (
                original.DeclaringSyntaxReferences.Length != 0 ||
                    read
                        .ContainingAssembly
                        ?.GetAttributes()
                        .Any(
                            (attribute AttributeData) -> attribute.AttributeClass?.ToDisplayString() ==
                            "System.Runtime.CompilerServices.ReferenceAssemblyAttribute"
                        ) == true
            )
        let crossesContract = imported && !sourceContract
        if read is IMethodSymbol {
            if expression.Parent is not InvocationExpressionSyntax invocation || invocation.Expression != expression {
                AddNullArgumentRead(reads, candidate, FixedNullArgumentRead())
                return
            }
            expression = invocation
        }
        if DeconstructedElementDeclaration(
            expression,
            model,
            run.Members.Select((graph NullArgumentGraph) -> cast[CSharpCompilation](graph.Owner)).ToArray()
        ) != nil {
            return
        }
        let collectionCreation = expression
            .Ancestors()
            .OfType[BaseObjectCreationExpressionSyntax]()
            .FirstOrDefault(
                (creation BaseObjectCreationExpressionSyntax) ->
                creation.Initializer is {} initializer &&
                    initializer.IsKind(SyntaxKind.CollectionInitializerExpression) &&
                    initializer.Expressions.Any(
                        (element ExpressionSyntax) ->
                        OuterNullArgumentValue(element) == OuterNullArgumentValue(expression)
                    )
            )
        if collectionCreation != nil &&
            !model.GetConversion(expression).IsUserDefined &&
            !model.GetConversion(OuterNullArgumentValue(expression)).IsUserDefined &&
            NullArgumentCollectionStorageTarget(collectionCreation, model) is {} collectionTarget &&
            IsNullArgumentCollectionElementCandidate(collectionTarget) &&
            NullArgumentAllowedContainerElement(
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    collectionCreation,
                    RawRoslynTypeReason.PrePassAnalysis
                )
            ) != nil &&
            NullArgumentCollectionElementKeys(collectionTarget) is {Count: > 0} elementKeys {
            AddNullArgumentRead(
                reads,
                candidate,
                if crossesContract {
                    FixedNullArgumentRead()
                } else {
                    ForwardNullArgumentRead(RegisterNullArgumentElementSlot(collectionTarget, elementKeys[0], run))
                }
            )
            return
        }
        var classified = if original is IParameterSymbol{IsParams: true} parameter {
            ClassifyNullArgumentParamsRead(expression, parameter, model, run)
        } else {
            ClassifyNullArgumentRead(expression, model, run, source: original)
        }
        if crossesContract && classified.Kind == NullArgumentReadKind.Slot {
            classified = FixedNullArgumentRead()
        }
        AddNullArgumentRead(reads, candidate, classified)
        // Carry only value reads, not the reverse compatibility checks on params calls.
        if NullArgumentReadForward(classified) is {} target && run.Slots.ContainsKey(target) {
            if !run.Forwarding.TryGetValue(candidate, out var targets) {
                targets = HashSet[string](StringComparer.Ordinal)
                run.Forwarding[candidate] = targets
            }
            targets.Add(target)
        }
    }

    private func CollectNullArgumentParamsCall(
        name ExpressionSyntax,
        method IMethodSymbol,
        model SemanticModel,
        run NullArgumentRun,
        candidates HashSet[string],
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]]
    ) {
        let parameter = OriginalNullArgumentDeclaration(method.Parameters.LastOrDefault()) as IParameterSymbol
        if parameter?.IsParams != true || NullArgumentKeys(parameter) is not{Count: > 0} keys {
            return
        }
        let key = CanonicalNullArgumentKey(keys[0], run)
        if !candidates.Contains(key) || IsInsideNameof(name, model) {
            return
        }
        let target ExpressionSyntax = if name.Parent is MemberAccessExpressionSyntax access && access.Name == name {
            access
        } else {
            name
        }
        if target.Parent is not InvocationExpressionSyntax invocation || invocation.Expression != target {
            AddNullArgumentRead(reads, key, FixedNullArgumentRead())
            return
        }
        for argument in CallArgumentOperations(invocation, model) {
            if argument.Parameter?.IsParams != true || argument.ArgumentKind != ArgumentKind.Explicit {
                continue
            }
            let argumentValue = ArgumentValueExpression(argument.Value)
            if argumentValue == nil || model.GetConversion(argumentValue).IsUserDefined {
                AddNullArgumentRead(reads, key, FixedNullArgumentRead())
                continue
            }
            for (value, boundary, eliminated) in NullArgumentBranchLeaves(argumentValue, model) {
                if boundary {
                    AddNullArgumentRead(reads, key, FixedNullArgumentRead())
                    continue
                }
                if eliminated {
                    continue
                }
                let sourceSymbol = NullArgumentCollectionElementDeclaration(model.GetSymbolInfo(value).Symbol)
                if sourceSymbol != nil &&
                    IsNullArgumentCollectionElementCandidate(sourceSymbol) &&
                    IsEmittedByRun(sourceSymbol, run.Members) &&
                    NullArgumentCollectionElementKeys(sourceSymbol) is {Count: > 0} elementKeys {
                    AddNullArgumentRead(
                        reads,
                        key,
                        ForwardNullArgumentRead(RegisterNullArgumentElementSlot(sourceSymbol, elementKeys[0], run))
                    )
                    continue
                }
                let source = sourceSymbol as IParameterSymbol
                if source != nil &&
                    SameParamsElement(source, parameter) &&
                    IsNullArgumentCandidate(source.OriginalDefinition) &&
                    IsEmittedByRun(source, run.Members) &&
                    NullArgumentKeys(source) is {Count: > 0} sourceKeys {
                    AddNullArgumentRead(
                        reads,
                        key,
                        ForwardNullArgumentRead(CanonicalNullArgumentKey(sourceKeys[0], run))
                    )
                } else {
                    // Do not rely on unchecked invariant C[T] -> C[T?] conversions.
                    let element = ParamsArgumentElementType(
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            value,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                    )
                    let expected = ParamsElementType(parameter)
                    AddNullArgumentRead(
                        reads,
                        key,
                        if NullabilityImportAdapter.IsDeclaredNullable(element) &&
                            expected != nil &&
                            SymbolEqualityComparer.IncludeNullability.Equals(
                                element,
                                NullabilityImportAdapter.WithDeclaredNullable(expected)
                            ) {
                            SafeNullArgumentRead()
                        } else {
                            FixedNullArgumentRead()
                        }
                    )
                }
            }
        }
    }

    private func ArgumentValueExpression(operation IOperation?) ExpressionSyntax? {
        var current = operation
        while current is IConversionOperation conversion && conversion.IsImplicit {
            current = conversion.Operand
        }
        return current?.Syntax as ExpressionSyntax
    }

    /// Issue #5508/#5561: the declaration whose value a deconstruction target receives.
    /// @param target A target of a deconstruction or a deconstructing `foreach`: the designation of a
    /// local that it declares (`var (a, b) = e`, `(T a, U b) = e`), or an existing variable, field or
    /// property that it assigns (`(a, b) = e`).
    /// @param model The semantic model of the target's tree.
    /// @param compilations The compilations of the run, which identify a record's synthesized
    /// `Deconstruct` seen through another project's emitted reference; null when there are none.
    /// @returns The `Deconstruct` out parameter at the target's position or, for a record's synthesized
    /// `Deconstruct`, the positional property that the emitted G# record deconstructs. A tuple
    /// deconstruction has no such declaration and gives null.
    func DeconstructedElementDeclaration(
        target SyntaxNode,
        model SemanticModel,
        compilations IReadOnlyList[CSharpCompilation]? = nil
    ) ISymbol? {
        if !TryResolveDeconstructionElement(target, model, out var element, out var index) ||
            element.Method is not IMethodSymbol deconstruct {
            return nil
        }
        // An unreduced extension `Deconstruct(this T value, out …)` starts its outputs at ordinal 1.
        let ordinal = if deconstruct.IsExtensionMethod && deconstruct.ReducedFrom == nil { index + 1 } else { index }
        if ordinal >= deconstruct.Parameters.Length {
            return nil
        }
        let parameter = deconstruct.Parameters[ordinal]
        if SynthesizedDeconstructRecord(deconstruct, compilations) is {} record {
            return record.GetMembers(parameter.Name).OfType[IPropertySymbol]().FirstOrDefault() ?? parameter
        }
        return parameter.OriginalDefinition
    }

    /// Issue #5561: the user-defined conversion that a deconstruction applies to the element before it
    /// stores the result into [`target`](paramref) (`(box, i) = entry` with `implicit operator Box(Node)`).
    /// @param target A deconstruction target, as for `DeconstructedElementDeclaration`.
    /// @param model The semantic model of the target's tree.
    /// @returns The conversion operator, or null for any other conversion.
    func DeconstructedElementConversionOperator(target SyntaxNode, model SemanticModel) IMethodSymbol? {
        if !TryResolveDeconstructionElement(target, model, out var element, out var index) {
            return nil
        }
        let conversion = element.Nested[index].Conversion
        return if conversion != nil && conversion.Value.IsUserDefined {
            conversion.Value.MethodSymbol
        } else {
            default(IMethodSymbol?)
        }
    }

    // Issue #5561: climbs from a deconstruction target to its root and walks the
    // root's `DeconstructionInfo` back down. `element` is the level whose
    // `Deconstruct` produces the target's value and `index` the target's
    // position in it.
    private func TryResolveDeconstructionElement(
        target SyntaxNode,
        model SemanticModel,
        out element DeconstructionInfo,
        out index int32
    ) bool {
        element = default(DeconstructionInfo)
        index = -1
        let indexes = List[int32]()
        var current SyntaxNode = target
        var climbing = true
        while climbing {
            if current is ExpressionSyntax expression {
                current = OuterNullArgumentValue(expression)
            }
            switch current.Parent {
                case nested is ParenthesizedVariableDesignationSyntax when current is VariableDesignationSyntax variable {
                    indexes.Insert(0, nested.Variables.IndexOf(variable))
                    current = nested
                }
                case declaration is DeclarationExpressionSyntax {
                    current = declaration
                }
                case argument is ArgumentSyntax when argument.Parent is TupleExpressionSyntax tuple {
                    indexes.Insert(0, tuple.Arguments.IndexOf(argument))
                    current = tuple
                }
                default {
                    climbing = false
                }
            }
        }
        var info DeconstructionInfo
        if current.Parent is AssignmentExpressionSyntax assignment && assignment.Left == current {
            info = model.GetDeconstructionInfo(assignment)
        } else if current.Parent is ForEachVariableStatementSyntax forEach && forEach.Variable == current {
            info = model.GetDeconstructionInfo(forEach)
        } else {
            return false
        }
        for var level = 0; level < indexes.Count; level++ {
            let position = indexes[level]
            if position < 0 || position >= info.Nested.Length {
                return false
            }
            if level == indexes.Count - 1 {
                element = info
                index = position
                return true
            }
            info = info.Nested[position]
        }
        return false
    }

    // Issue #5574/#5561: the record whose synthesized `Deconstruct` `method`
    // is, or null. Seen through a run project's emitted reference the method is
    // not marked implicitly declared. With the run's `compilations` (the
    // translator's widening queries), it is matched through the record's source
    // declaration in that project (`RunSourceDeclarations`, #5577), which is the
    // record returned: its positional
    // properties carry the producer's widening. Without them (the taint of one
    // compilation, whose edges are keyed on what its own reads bind), it is the
    // compiler-generated method, and the metadata record is returned.
    private func SynthesizedDeconstructRecord(
        method IMethodSymbol,
        compilations IReadOnlyList[CSharpCompilation]?
    ) INamedTypeSymbol? {
        if method.ContainingType is not{IsRecord: true} record {
            return nil
        }
        if method.IsImplicitlyDeclared {
            return record
        }
        if method.DeclaringSyntaxReferences.Length != 0 {
            return nil
        }
        if compilations == nil {
            return if method
                .GetAttributes()
                .Any(
                    (attribute AttributeData) -> attribute.AttributeClass?.ToDisplayString() ==
                    "System.Runtime.CompilerServices.CompilerGeneratedAttribute"
                ) {
                record
            } else {
                default(INamedTypeSymbol?)
            }
        }
        for source in RunSourceDeclarations(record.OriginalDefinition, compilations) {
            if source is INamedTypeSymbol sourceRecord &&
                sourceRecord
                    .GetMembers(method.Name)
                    .Any(
                        (member ISymbol) -> member is IMethodSymbol{IsImplicitlyDeclared: true} synthesized &&
                            synthesized.Parameters.Length == method.Parameters.Length
                    ) {
                return sourceRecord
            }
        }
        return nil
    }

    // Issue #5561: a deconstruction through a `Deconstruct` method stores each
    // element into its target, as `target = element` does. The local, field,
    // property or parameter that it declares or assigns therefore gets the same
    // flow from the element's declaration, or from a user-defined conversion's
    // result. Tuple elements flow through `CollectDeconstructionFlow` instead,
    // so they have no element declaration here.
    private func CollectDeconstructedElementEdges(
        target SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)]
    ) {
        switch target {
            case tuple is TupleExpressionSyntax {
                for argument in tuple.Arguments {
                    CollectDeconstructedElementEdges(argument.Expression, model, tainted, edges)
                }
            }
            case declaration is DeclarationExpressionSyntax {
                CollectDeconstructedElementEdges(declaration.Designation, model, tainted, edges)
            }
            case parenthesized is ParenthesizedVariableDesignationSyntax {
                for variable in parenthesized.Variables {
                    CollectDeconstructedElementEdges(variable, model, tainted, edges)
                }
            }
            case single is SingleVariableDesignationSyntax {
                AddDeconstructedElementEdge(model.GetDeclaredSymbol(single), single, model, tainted, edges)
            }
            case expression is ExpressionSyntax {
                AddDeconstructedElementEdge(ResolveAssignable(expression, model), expression, model, tainted, edges)
            }
        }
    }

    private func AddDeconstructedElementEdge(
        receiver ISymbol?,
        target SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)]
    ) {
        if !IsValueDeclarationSymbol(receiver) || !IsEligibleScalarTarget(receiver) {
            return
        }
        if DeconstructedElementConversionOperator(target, model) is {} conversion {
            CollectConversionResultFlow(Canonical(receiver), conversion, tainted, edges)
        } else if DeconstructedElementDeclaration(target, model) is {} element {
            edges.Add((Canonical(receiver)!!, Canonical(element)!!))
        }
    }

    // A user-defined conversion stores its result: a declared-nullable result
    // taints the target, and the operator's return taint flows into it.
    private func CollectConversionResultFlow(
        target ISymbol?,
        conversion IMethodSymbol,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)]
    ) {
        if target == nil {
            return
        }
        if IsDeclaredNullablePosition(
            TranslationContext.GetRawCSharpReturnType(conversion, RawRoslynTypeReason.PrePassAnalysis)
        ) {
            tainted.Add(target)
        }
        edges.Add((target, CanonicalNonNull(conversion)))
    }

    // Issue #5574: the source record whose synthesized `Deconstruct` `method`
    // is, or null, matched across the run's compilations.
    private func SynthesizedDeconstructRecord(
        method IMethodSymbol,
        run NullArgumentRun
    ) INamedTypeSymbol? -> SynthesizedDeconstructRecord(
        method,
        run.Members.Select((graph NullArgumentGraph) -> graph.Owner).OfType[CSharpCompilation]().ToList()
    )?.OriginalDefinition

    private func AddNullArgumentRead(
        reads Dictionary[string, List[(Kind NullArgumentReadKind, Slot string?)]],
        candidate string,
        read(Kind NullArgumentReadKind, Slot string?)
    ) {
        if !reads.TryGetValue(candidate, out var list) {
            list = List[(Kind NullArgumentReadKind, Slot string?)]()
            reads[candidate] = list
        }
        list.Add(read)
    }

    private func IsInsideNameof(expression ExpressionSyntax, model SemanticModel) bool -> expression
        .Ancestors()
        .OfType[InvocationExpressionSyntax]()
        .Any(
            (invocation InvocationExpressionSyntax) -> invocation.Expression is IdentifierNameSyntax{
                Identifier: {ValueText: "nameof"}
            } &&
                model.GetConstantValue(invocation) is {HasValue: true, Value: string}
        )

    // Issue #5574: what a read of a widened declaration does with the value. A
    // dereference that preserves evaluation before its null check, a comparison or null test
    // (`x == y`, `x is …`, `x ?? y`, `x?.M`, `switch (x)`) and the author's own
    // `x!` take the null as C# does or are asserted either way: G#'s `!!`
    // before a dereference must not skip argument or store effects. A read that a null test
    // guards (`if (x != null) …`) takes it too; a pattern that captures the
    // value (`x is var y`) does not. A read handed to a slot (an argument, a store, a
    // `return`, an arrow body, a reduced extension's receiver, a user-defined
    // operator's operand) takes the null
    // when the slot is nullable — `Safe` — or when the slot is a
    // declaration this rule widens too — `Slot`, decided by the fixed
    // point. Anything else — a local, a lambda result, an interpolation, a `!`,
    // a cast — is `Fixed`: the translation would assert it.
    private func ClassifyNullArgumentRead(
        expression ExpressionSyntax,
        model SemanticModel,
        run NullArgumentRun,
        localSafety Dictionary[ISymbol, bool]? = nil,
        source ISymbol? = nil
    )(Kind NullArgumentReadKind, Slot string?) {
        // A `nameof` operand reads no value.
        if IsInsideNameof(expression, model) {
            return SafeNullArgumentRead()
        }
        var value SyntaxNode = OuterNullArgumentValue(expression)
        // A dereference, or a local's own overwrite, takes no value: C# throws or
        // discards as G# does. Every other unmodelled position is a fixed sink.
        let fixedSink = FixedNullArgumentRead()
        let unmodelled = ClassifyNullArgumentSlot(nil, NullFlowPosition.Unmodelled, model, run)
        let nested = expression
            .Ancestors()
            .FirstOrDefault(
                (node SyntaxNode) -> node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax
            )
        // A local function can classify reads of its own slots, but not captures.
        if nested != nil &&
            !(
                (source is IParameterSymbol or ILocalSymbol) &&
                    source?.ContainingSymbol is IMethodSymbol{MethodKind: MethodKind.LocalFunction} owner &&
                    owner.DeclaringSyntaxReferences.FirstOrDefault() is {} declaration &&
                    declaration.SyntaxTree == nested.SyntaxTree &&
                    declaration.Span == nested.Span
            ) {
            return unmodelled
        }
        if source is ILocalSymbol &&
            (
                value.Parent is AssignmentExpressionSyntax write &&
                    write.Left == value ||
                    value.Parent is ArgumentSyntax argument &&
                    !argument.RefKindKeyword.IsKind(SyntaxKind.None)
            ) {
            return fixedSink
        }
        // A read that a null test guards never sees the null, in C# or in G#.
        if IsNullGuardDominatedRead(expression, model) {
            return SafeNullArgumentRead()
        }
        while true {
            // A user-defined conversion receives the value first: its input is the slot.
            if value is ExpressionSyntax converted &&
                model.GetConversion(converted) is {IsUserDefined: true, MethodSymbol: {} conversionOperator} &&
                conversionOperator.Parameters.Length > 0 {
                return ClassifyNullArgumentSlot(
                    conversionOperator.Parameters[0],
                    NullFlowPosition.ConversionOperand,
                    model,
                    run,
                    localSafety
                )
            }
            if value is ExpressionSyntax wrapped && OuterNullArgumentValue(wrapped) is {} outer && outer != value {
                value = outer
                continue
            }
            if value.Parent is SwitchExpressionArmSyntax arm &&
                arm.Expression == value &&
                arm.Parent is SwitchExpressionSyntax switchParent {
                value = switchParent
                continue
            }
            if value.Parent is ConditionalExpressionSyntax conditional &&
                (conditional.WhenTrue == value || conditional.WhenFalse == value) {
                value = conditional
                continue
            }
            if value.Parent is BinaryExpressionSyntax coalesce &&
                coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                coalesce.Right == value {
                value = coalesce
                continue
            }
            break
        }
        switch value.Parent {
            case _ is ExpressionStatementSyntax {
                // A discarded result (`Identity(p);`) goes nowhere.
                return SafeNullArgumentRead()
            }
            case access is MemberAccessExpressionSyntax when access.Expression == value {
                // `x.Ext()` hands `x` to the extension's `this` parameter.
                if access.Parent is InvocationExpressionSyntax call &&
                    call.Expression == access &&
                    model.GetSymbolInfo(call).Symbol is IMethodSymbol{ReducedFrom: {} unreduced} &&
                    unreduced.Parameters.Length > 0 {
                    return ClassifyNullArgumentSlot(
                        unreduced.Parameters[0],
                        NullFlowPosition.ExtensionReceiver,
                        model,
                        run,
                        localSafety
                    )
                }
                // A dereference whose order G# cannot preserve (`x.Value = Effect()`) is a fixed sink:
                // `x!!` would throw before the effect C# runs first.
                return if NullArgumentDereferencePreservesEvaluation(access, model) {
                    SafeNullArgumentRead()
                } else {
                    FixedNullArgumentRead()
                }
            }
            case element is ElementAccessExpressionSyntax when element.Expression == value {
                // A dereference whose order G# cannot preserve (`x.Value = Effect()`) is a fixed sink:
                // `x!!` would throw before the effect C# runs first.
                return if NullArgumentDereferencePreservesEvaluation(element, model) {
                    SafeNullArgumentRead()
                } else {
                    FixedNullArgumentRead()
                }
            }
            case conditional is ConditionalAccessExpressionSyntax when conditional.Expression == value {
                return SafeNullArgumentRead()
            }
            case binary is BinaryExpressionSyntax {
                // A user-defined operator is a call: the operand is its argument.
                if model
                    .GetSymbolInfo(binary)
                    .Symbol is IMethodSymbol{MethodKind: MethodKind.UserDefinedOperator} userOperator &&
                    userOperator.Parameters.Length == 2 {
                    let operand = if binary.Left == value {
                        userOperator.Parameters[0]
                    } else {
                        userOperator.Parameters[1]
                    }
                    return ClassifyNullArgumentSlot(operand, NullFlowPosition.OperatorOperand, model, run, localSafety)
                }
                // Comparisons and `is` tests admit nil inputs; `x ?? y` tests `x`.
                return if binary.IsKind(SyntaxKind.EqualsExpression) ||
                    binary.IsKind(SyntaxKind.NotEqualsExpression) ||
                    binary.IsKind(SyntaxKind.IsExpression) &&
                    binary.Left == value ||
                    binary.IsKind(SyntaxKind.CoalesceExpression) &&
                    binary.Left == value {
                    SafeNullArgumentRead()
                } else {
                    unmodelled
                }
            }
            case suppression is PostfixUnaryExpressionSyntax when suppression.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                // The author's `x!` is asserted (`x!!`) whether or not `x` widens.
                return SafeNullArgumentRead()
            }
            case coalesceAssignment is AssignmentExpressionSyntax when coalesceAssignment.IsKind(
                SyntaxKind.CoalesceAssignmentExpression
            ) &&
                coalesceAssignment.Left == value {
                return SafeNullArgumentRead()
            }
            // A pattern tests the value, but a `var` pattern also captures it, null
            // included, into a local.
            case pattern is IsPatternExpressionSyntax when pattern.Expression == value {
                return if CapturesTheInput(pattern.Pattern) { unmodelled } else { SafeNullArgumentRead() }
            }
            case subpattern is NameColonSyntax when subpattern.Parent is SubpatternSyntax property {
                return if CapturesTheInput(property.Pattern) { unmodelled } else { SafeNullArgumentRead() }
            }
            case switchStatement is SwitchStatementSyntax when switchStatement.Expression == value {
                return if switchStatement.Sections.Any(
                    (section SwitchSectionSyntax) -> section.Labels.Any(
                        (label SwitchLabelSyntax) -> label is CasePatternSwitchLabelSyntax casePattern &&
                            CapturesTheInput(casePattern.Pattern)
                    )
                ) {
                    unmodelled
                } else {
                    SafeNullArgumentRead()
                }
            }
            case switchExpression is SwitchExpressionSyntax when switchExpression.GoverningExpression == value {
                return if switchExpression.Arms.Any((arm SwitchExpressionArmSyntax) -> CapturesTheInput(arm.Pattern)) {
                    unmodelled
                } else {
                    SafeNullArgumentRead()
                }
            }
            case loop is ForEachStatementSyntax when loop.Expression == value {
                return SafeNullArgumentRead()
            }
            case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                SyntaxKind.SimpleAssignmentExpression
            ) &&
                assignment.Right == value {
                return ClassifyNullArgumentSlot(
                    model.GetSymbolInfo(assignment.Left).Symbol,
                    NullFlowPosition.AssignmentTarget,
                    model,
                    run,
                    localSafety
                )
            }
            case equalsValue is EqualsValueClauseSyntax when equalsValue.Value == value {
                if equalsValue.Parent is not{} declarator {
                    return unmodelled
                }
                let slot = model.GetDeclaredSymbol(declarator)
                if source != nil &&
                    slot is ILocalSymbol local &&
                    IsNullArgumentCandidate(local) &&
                    NullArgumentKeys(local) is {Count: > 0} keys {
                    return ForwardNullArgumentRead(RegisterNullArgumentSlot(local, keys[0], run))
                }
                return ClassifyNullArgumentSlot(slot, NullFlowPosition.Initializer, model, run, localSafety)
            }
            case argument is ArgumentSyntax when argument.RefKindKeyword.IsKind(SyntaxKind.None) {
                if model.GetOperation(argument) is IArgumentOperation{
                    ArgumentKind: ArgumentKind.Explicit,
                    Parameter: {} parameter
                } {
                    return ClassifyNullArgumentSlot(parameter, NullFlowPosition.Argument, model, run, localSafety)
                }
                // An expanded `params` element is stored in the collection under the element contract.
                return ClassifyNullArgumentSlot(
                    ExpandedParamsSlot(argument, model),
                    NullFlowPosition.ExpandedParamsElement,
                    model,
                    run,
                    localSafety
                )
            }
            case returnStatement is ReturnStatementSyntax {
                let function = returnStatement
                    .Ancestors()
                    .FirstOrDefault(
                        (n SyntaxNode) -> n is BaseMethodDeclarationSyntax ||
                            n is AccessorDeclarationSyntax ||
                            n is LocalFunctionStatementSyntax ||
                            n is AnonymousFunctionExpressionSyntax
                    )
                return if function is AnonymousFunctionExpressionSyntax || function == nil {
                    unmodelled
                } else {
                    ClassifyNullArgumentSlot(
                        model.GetDeclaredSymbol(function),
                        NullFlowPosition.Return,
                        model,
                        run,
                        localSafety
                    )
                }
            }
            case arrow is ArrowExpressionClauseSyntax {
                return if arrow.Parent is {} owner {
                    ClassifyNullArgumentSlot(
                        model.GetDeclaredSymbol(owner),
                        NullFlowPosition.Return,
                        model,
                        run,
                        localSafety
                    )
                } else {
                    unmodelled
                }
            }
            default {
                return unmodelled
            }
        }
    }

    // A receiver assertion must not skip arguments or stores that C# evaluates before its null check.
    private func NullArgumentDereferencePreservesEvaluation(expression ExpressionSyntax, model SemanticModel) bool {
        var whole = expression
        while whole.Parent is ParenthesizedExpressionSyntax parenthesized {
            whole = parenthesized
        }
        if whole.Parent is InvocationExpressionSyntax call && call.Expression == whole {
            return model.GetOperation(call) is IInvocationOperation invocation &&
                invocation.Arguments.All((argument IArgumentOperation) -> IsInertNullArgumentEvaluation(argument.Value))
        }
        let operation = model.GetOperation(expression)
        if operation == nil {
            return false
        }
        let argumentsAreInert = switch operation {
            case _ is IFieldReferenceOperation or IEventReferenceOperation: true
            case property is IPropertyReferenceOperation: property.Arguments.All(
                (argument IArgumentOperation) -> IsInertNullArgumentEvaluation(argument.Value)
            )
            case element is IArrayElementReferenceOperation: element.Indices.All(IsInertNullArgumentEvaluation)
            default: false
        }
        if !argumentsAreInert {
            return false
        }
        var target = whole
        while true {
            if target.Parent is ParenthesizedExpressionSyntax parenthesized {
                target = parenthesized
            } else if target.Parent is ArgumentSyntax argument && argument.Parent is TupleExpressionSyntax tuple {
                target = tuple
            } else {
                break
            }
        }
        if target != whole && target.Parent is AssignmentExpressionSyntax tupleStore && tupleStore.Left == target {
            return false
        }
        if whole.Parent is AssignmentExpressionSyntax store && store.Left == whole {
            return switch model.GetOperation(store) {
                case assignment is ISimpleAssignmentOperation: IsInertNullArgumentEvaluation(assignment.Value)
                case assignment is IEventAssignmentOperation: IsInertNullArgumentEvaluation(assignment.HandlerValue)
                default: true
            }
        }
        return true
    }

    private func IsInertNullArgumentEvaluation(operation IOperation?) bool {
        if operation == nil {
            return false
        }
        if operation.ConstantValue.HasValue {
            return true
        }
        return switch operation {
            case parameter is IParameterReferenceOperation: parameter.Parameter.RefKind == RefKind.None
            case local is ILocalReferenceOperation: local.Local.RefKind == RefKind.None
            case _ is IInstanceReferenceOperation or IDefaultValueOperation: true
            case parenthesized is IParenthesizedOperation: IsInertNullArgumentEvaluation(parenthesized.Operand)
            case conversion is IConversionOperation when conversion.IsImplicit &&
                !conversion.IsChecked &&
                conversion.OperatorMethod == nil &&
                (
                    conversion.Conversion.IsIdentity ||
                        conversion.Conversion.IsReference ||
                        conversion.Conversion.IsNumeric
                ): IsInertNullArgumentEvaluation(conversion.Operand)
            default: false
        }
    }

    // The params parameter that receives this expanded element, never a whole collection.
    private func ExpandedParamsParameter(argument ArgumentSyntax, model SemanticModel) IParameterSymbol? {
        if ExpandedParamsSlot(argument, model) is not{} parameter ||
            MentionsTypeParameter(
                TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
            ) {
            return nil
        }
        return parameter
    }

    // The params parameter that receives this expanded element, generic or not.
    private func ExpandedParamsSlot(argument ArgumentSyntax, model SemanticModel) IParameterSymbol? {
        if argument.NameColon != nil ||
            argument.Parent is not BaseArgumentListSyntax arguments ||
            arguments.Parent is not{} call ||
            model.GetSymbolInfo(call).Symbol is not IMethodSymbol method ||
            method.Parameters.LastOrDefault() is not{IsParams: true} parameter ||
            arguments.Arguments.IndexOf(argument) < parameter.Ordinal {
            return nil
        }
        if model.GetOperation(argument) is IArgumentOperation{ArgumentKind: ArgumentKind.Explicit} {
            return nil
        }
        return OriginalNullArgumentDeclaration(parameter) as IParameterSymbol
    }

    /// Gets the element position separately from the params collection instance.
    /// @param parameter The params parameter.
    /// @returns Its element type, or nil for another parameter shape.
    func ParamsElementType(parameter IParameterSymbol?) ITypeSymbol? -> if parameter?.IsParams == true {
        ParamsCollectionElementType(
            TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
        )
    } else {
        nil
    }

    private func ParamsCollectionElementType(type ITypeSymbol?) ITypeSymbol? -> switch type {
        case array is IArrayTypeSymbol: array.ElementType
        case collection is INamedTypeSymbol when collection.TypeArguments.Length == 1: collection.TypeArguments[0]
        default: default(ITypeSymbol?)
    }

    // A normal-form value contributes its selected carrier view, not its own type arguments.
    private func ParamsArgumentElementType(value ITypeSymbol?, carrier ITypeSymbol) ITypeSymbol? {
        if value is IArrayTypeSymbol array {
            if carrier is IArrayTypeSymbol targetArray &&
                array.Rank == targetArray.Rank ||
                carrier is INamedTypeSymbol &&
                array.AllInterfaces.Any(
                    (view INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(view, carrier)
                ) {
                return array.ElementType
            }
            return nil
        }
        if value is not INamedTypeSymbol named || carrier is not INamedTypeSymbol {
            return nil
        }
        var element ITypeSymbol? = nil
        for view in ContainerViews(named) {
            if !SymbolEqualityComparer.Default.Equals(view, carrier) {
                continue
            }
            let projected = ParamsCollectionElementType(view)
            if element != nil && !SymbolEqualityComparer.IncludeNullability.Equals(element, projected) {
                return nil
            }
            element = projected
        }
        return element
    }

    /// Gets the type, its base types, and its interfaces in their established order.
    /// @param type The constructed collection type.
    /// @returns The available constructed views.
    func ContainerViews(type INamedTypeSymbol) List[INamedTypeSymbol] {
        let views = List[INamedTypeSymbol]()
        var current INamedTypeSymbol? = type
        while current != nil {
            views.Add(current)
            current = current.BaseType
        }
        views.AddRange(type.AllInterfaces)
        return views
    }

    // Element contracts admit cardinality reads, not element reads or unknown escapes.
    private func ClassifyNullArgumentParamsRead(
        expression ExpressionSyntax,
        parameter IParameterSymbol,
        model SemanticModel,
        run NullArgumentRun
    )(Kind NullArgumentReadKind, Slot string?) {
        if IsInsideNameof(expression, model) {
            return SafeNullArgumentRead()
        }
        let (value, boundary) = NullArgumentBranchRoot(expression, model)
        if boundary {
            return FixedNullArgumentRead()
        }
        if value.Parent is MemberAccessExpressionSyntax access && access.Expression == value {
            let member = model.GetSymbolInfo(access).Symbol
            if member is IPropertySymbol property &&
                !property.IsIndexer &&
                property.Parameters.Length == 0 &&
                !MentionsTypeParameter(
                    TranslationContext.GetRawCSharpPropertyType(
                        property.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                ) &&
                !IsEmittedByRun(property, run.Members) &&
                (
                    TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is IArrayTypeSymbol &&
                        (property.Name is "Length" or "LongLength") ||
                        ParamsElementType(parameter) != nil &&
                        (property.Name is "Count" or "Length") &&
                        property.ContainingType is INamedTypeSymbol collection &&
                        SymbolEqualityComparer.Default.Equals(
                            collection.OriginalDefinition,
                            model.Compilation.GetTypeByMetadataName(
                                "System.Collections.Generic." + collection.MetadataName
                            )
                        ) &&
                        (
                            SymbolEqualityComparer.Default.Equals(
                                property.ContainingType.OriginalDefinition,
                                TranslationContext
                                    .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                                    .OriginalDefinition
                            ) ||
                                TranslationContext.GetRawCSharpParameterType(
                                    parameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ) is INamedTypeSymbol named &&
                                named.AllInterfaces.Any(
                                    (view INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                        view,
                                        property.ContainingType
                                    )
                                )
                        )
                ) {
                return SafeNullArgumentRead()
            }
            if access.Parent is InvocationExpressionSyntax invocation &&
                IsNullArgumentParamsCardinalityCall(invocation, model, run) {
                return SafeNullArgumentRead()
            }
        }
        if value.Parent is ArgumentSyntax cardinalityArgument &&
            cardinalityArgument.Parent?.Parent is InvocationExpressionSyntax cardinalityCall &&
            IsNullArgumentParamsCardinalityCall(cardinalityCall, model, run) {
            return SafeNullArgumentRead()
        }
        // A whole collection can forward only to the same emitted element contract.
        if value.Parent is ArgumentSyntax argument &&
            model.GetOperation(argument) is IArgumentOperation{
                ArgumentKind: ArgumentKind.Explicit,
                Parameter: {IsParams: true} target
            } &&
            SameParamsElement(parameter, target) &&
            OriginalNullArgumentDeclaration(target) is IParameterSymbol original &&
            IsNullArgumentCandidate(original) &&
            IsEmittedByRun(target, run.Members) &&
            NullArgumentKeys(original) is {Count: > 0} keys {
            return ForwardNullArgumentRead(RegisterNullArgumentSlot(original, keys[0], run))
        }
        return FixedNullArgumentRead()
    }

    private func IsNullArgumentParamsCardinalityCall(
        call InvocationExpressionSyntax,
        model SemanticModel,
        run NullArgumentRun
    ) bool {
        if call.Expression is GenericNameSyntax ||
            call.Expression is MemberAccessExpressionSyntax{Name: GenericNameSyntax} ||
            model.GetSymbolInfo(call).Symbol is not IMethodSymbol method {
            return false
        }
        let declaration = method.ReducedFrom ?? method
        return declaration.Parameters.Length == 1 &&
            (declaration.Name is "Count" or "LongCount" or "Any") &&
            !IsEmittedByRun(declaration, run.Members) &&
            SymbolEqualityComparer.Default.Equals(
                declaration.ContainingType,
                model.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
            )
    }

    private func SameParamsElement(left IParameterSymbol, right IParameterSymbol) bool -> SymbolEqualityComparer
        .IncludeNullability
        .Equals(ParamsElementType(left), ParamsElementType(right))

    // Extension collection-params calls do not expand yet (#6002).
    private func IsNullArgumentParamsCandidate(parameter IParameterSymbol) bool -> parameter.IsParams &&
        ParamsElementType(parameter) is {} element &&
        IsRepaintableReference(element) &&
        !MentionsTypeParameter(
            TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
        ) &&
        (
            TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.PrePassAnalysis
            ) is IArrayTypeSymbol ||
                TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol named &&
                (
                    named.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" &&
                        named.Name is "List" or
                        "IEnumerable" or
                        "ICollection" or
                        "IList" or
                        "IReadOnlyList" or
                        "IReadOnlyCollection"
                )
        ) &&
        parameter.ContainingSymbol is IMethodSymbol{MethodKind: MethodKind.Ordinary, IsExtensionMethod: false}

    // Issue #5574: whether `pattern` binds the value it tests itself to a
    // variable (`var x`, also under `or` or parentheses), which then holds a
    // null the test let through. A subpattern binds a part, which is a read
    // of its own.
    private func CapturesTheInput(pattern PatternSyntax) bool -> switch pattern {
        case capture is VarPatternSyntax: capture.Designation is not DiscardDesignationSyntax
        case binaryPattern is BinaryPatternSyntax: CapturesTheInput(binaryPattern.Left) ||
            CapturesTheInput(binaryPattern.Right)
        case parenthesized is ParenthesizedPatternSyntax: CapturesTheInput(parenthesized.Pattern)
        default: false
    }

    // Issue #5574: the one argument -> parameter contract for the slot that a read
    // hands its value to through `position`. A nullable slot takes the null; a
    // declaration the rule may widen takes it exactly when it stays widened. Every
    // other non-null slot is a fixed sink, so a null reaching it vetoes the widening
    // that would assert it (`!!`): a generic slot, a slot the run does not emit, a
    // whole `params` carrier, a return or store the rule does not widen, a
    // non-nullable local, and every position this classifier does not model (#6730).
    private func ClassifyNullArgumentSlot(
        slot ISymbol?,
        position NullFlowPosition,
        model SemanticModel,
        run NullArgumentRun,
        localSafety Dictionary[ISymbol, bool]? = nil
    )(Kind NullArgumentReadKind, Slot string?) {
        let fixed = FixedNullArgumentRead()
        if slot == nil || position == NullFlowPosition.Unmodelled || !Enum.IsDefined(position) {
            return fixed
        }
        let element = position == NullFlowPosition.ExpandedParamsElement
        if slot is ILocalSymbol local {
            return if IsSafeExplicitlyNullableReferenceLocal(local, model, run, localSafety) {
                SafeNullArgumentRead()
            } else {
                fixed
            }
        }
        let declaration = OriginalNullArgumentDeclaration(slot) ?? slot.OriginalDefinition
        // A slot typed by a type parameter (`this T x`, `T? x`, `List<T> xs`, `params T[]`)
        // is bound to the inferred argument, which the translation asserts with `!!`
        // whatever the slot's annotation or owner (#5254).
        if MentionsTypeParameter(SymbolValueType(declaration)) {
            return fixed
        }
        if !KeepsNonNullContract(slot, run.Members, element) {
            return SafeNullArgumentRead()
        }
        if !IsEmittedByRun(declaration, run.Members) {
            return fixed
        }
        if element {
            return if IsNullArgumentCandidate(declaration) && NullArgumentKeys(slot) is {Count: > 0} keys {
                ForwardNullArgumentRead(RegisterNullArgumentSlot(slot, keys[0], run))
            } else {
                fixed
            }
        }
        // A non-null whole carrier cannot depend on its element's widening key.
        if slot is IParameterSymbol{IsParams: true} {
            return fixed
        }
        if OriginalNullArgumentDeclaration(slot) is {} original &&
            IsNullArgumentCandidate(original) &&
            IsEmittedByRun(original, run.Members) &&
            NullArgumentKeys(original) is {Count: > 0} keys {
            return ForwardNullArgumentRead(RegisterNullArgumentSlot(original, keys[0], run))
        }
        return fixed
    }

    private func RegisterNullArgumentSlot(slot ISymbol, key string, run NullArgumentRun) string {
        let declaration = OriginalNullArgumentDeclaration(slot) ?? slot
        // A slot first seen during read collection links its linked-source aliases
        // here, as seeded declarations do before collection.
        for alias in NullArgumentKeys(declaration) {
            if alias != key {
                CanonicalNullArgumentKey(alias, run)
            }
        }
        let canonical = CanonicalNullArgumentKey(key, run)
        run.Slots.TryAdd(canonical, declaration)
        return canonical
    }

    private func RegisterNullArgumentElementSlot(slot ISymbol, key string, run NullArgumentRun) string {
        let canonical = CanonicalNullArgumentKey(key, run)
        run.Slots.TryAdd(canonical, OriginalNullArgumentDeclaration(slot) ?? slot)
        return canonical
    }

    private func IsSafeExplicitlyNullableReferenceLocal(
        local ILocalSymbol,
        model SemanticModel,
        run NullArgumentRun,
        localSafety Dictionary[ISymbol, bool]?
    ) bool {
        if !IsExplicitlyNullableReferenceLocal(local) {
            return false
        }
        let memo = localSafety ?? Dictionary[ISymbol, bool](SymbolEqualityComparer.Default)
        if memo.TryGetValue(local, out var cached) {
            return cached
        }
        // Seed as false while on the active recursion stack so a cycle fails closed.
        memo[local] = false
        if local.DeclaringSyntaxReferences.Length != 1 ||
            local.DeclaringSyntaxReferences[0].GetSyntax() is not VariableDeclaratorSyntax declarator {
            return false
        }
        let enclosingScope SyntaxNode? = declarator
            .Ancestors()
            .FirstOrDefault(
                (n SyntaxNode) -> n is BaseMethodDeclarationSyntax ||
                    n is AccessorDeclarationSyntax ||
                    n is LocalFunctionStatementSyntax ||
                    n is AnonymousFunctionExpressionSyntax
            )
        if enclosingScope == nil {
            return false
        }
        for id in enclosingScope.DescendantNodes().OfType[IdentifierNameSyntax]() {
            if IsInsideNameof(id, model) ||
                !SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(id).Symbol, local) {
                continue
            }
            if id.Parent is AssignmentExpressionSyntax assignment && assignment.Left == id {
                return false
            }
            if ClassifyNullArgumentRead(id, model, run, memo).Kind != NullArgumentReadKind.Safe {
                return false
            }
        }
        memo[local] = true
        return true
    }

    private func IsExplicitlyNullableReferenceLocal(local ILocalSymbol) bool -> TranslationContext
        .GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
        .IsReferenceType &&
        NullabilityImportAdapter.IsDeclaredNullable(
            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
        ) &&
        !MentionsTypeParameter(TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)) &&
        local.DeclaringSyntaxReferences.Any(
            (r SyntaxReference) -> r.GetSyntax() is VariableDeclaratorSyntax{
                Parent: VariableDeclarationSyntax{Type: NullableTypeSyntax}
            }
        )

    private func MentionsTypeParameter(type ITypeSymbol?) bool -> switch type {
        case _ is ITypeParameterSymbol: true
        case array is IArrayTypeSymbol: MentionsTypeParameter(array.ElementType)
        case named is INamedTypeSymbol: named.TypeArguments.Any(
            (argument ITypeSymbol) -> MentionsTypeParameter(argument)
        )
        default: false
    }

    // Issue #5574: whether `slot` (as the call or store binds it) is a non-null
    // reference in the emitted G#: not `T?`, not a value or open type, not a
    // declaration whose attribute contract widens it (`[AllowNull]`, a `null`
    // data row), and not an oblivious contract this run does not emit (G# reads
    // that as `T!`, which takes `nil`). `[AllowNull]` is read with the store
    // bridge's query, so a sibling's `[AllowNull]` seen through its emitted
    // reference takes the null here as it does there (#5577). An async result
    // is the awaited value.
    private func KeepsNonNullContract(slot ISymbol, graphs List[NullArgumentGraph], element bool = false) bool {
        let declaration ISymbol? = OriginalNullArgumentDeclaration(slot) ?? slot.OriginalDefinition
        if HasRunAllowNullWriteContract(declaration, graphs.Select((graph NullArgumentGraph) -> graph.Owner)) ||
            HasNullDataRowArgument(declaration) {
            return false
        }
        let type ITypeSymbol? = switch slot {
            case parameter is IParameterSymbol when element: ParamsElementType(parameter)
            case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case method is IMethodSymbol when method.IsAsync ||
                IsTaskLike(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                ): if TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol{TypeArguments: {Length: 1} arguments} {
                    arguments[0]
                } else {
                    default(ITypeSymbol?)
                }
            case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                method,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
        if type is not{IsReferenceType: true} reference || NullabilityImportAdapter.IsDeclaredNullable(reference) {
            return false
        }
        return !NullabilityImportAdapter.IsDeclaredOblivious(reference) ||
            IsEmittedByRun(slot.OriginalDefinition, graphs)
    }

    // Resolve every canonical declaration's aliases, regardless of how its first symbol enters the run.
    private func NullArgumentDeclarationsInRun(symbol ISymbol, run NullArgumentRun) List[ISymbol] {
        let declarations = List[ISymbol]{symbol}
        let declaration = OriginalNullArgumentDeclaration(symbol) ?? symbol
        let keys = NullArgumentKeys(declaration)
        if keys.Count == 0 || NullArgumentId(declaration) is not{} id {
            return declarations
        }
        let canonical = CanonicalNullArgumentKey(keys[0], run)
        // Canonicalization records every assembly and linked-source alias before read collection.
        for graph in run.Members {
            let key = graph.Owner.Assembly.Identity.GetDisplayName() + "|" + id
            if run.Canonical.TryGetValue(key, out var candidate) &&
                candidate == canonical &&
                graph.Owner is CSharpCompilation compilation {
                let source = if declaration is ILocalSymbol ||
                    declaration is IParameterSymbol{
                        ContainingSymbol: IMethodSymbol{MethodKind: MethodKind.LocalFunction}
                    } {
                    RemapSourceDeclaration(compilation, declaration)
                } else {
                    DeclarationOfNullArgumentId(id, compilation)
                }
                if source != nil &&
                    source.DeclaringSyntaxReferences.Length != 0 &&
                    !declarations.Any((known ISymbol) -> SymbolEqualityComparer.Default.Equals(known, source)) {
                    declarations.Add(OriginalNullArgumentDeclaration(source) ?? source)
                }
            }
        }
        return declarations
    }

    // Issue #5577: the source declarations that `symbol` stands for when it is
    // seen through the emitted reference of a run project. They are found by
    // documentation id in each run compilation with the same assembly identity.
    // A linked source file gives one declaration for each such compilation.
    internal func RunSourceDeclarations(symbol ISymbol, compilations IEnumerable[Compilation]) List[ISymbol] {
        let sources = List[ISymbol]()
        let identity = symbol.ContainingAssembly?.Identity
        if identity == nil {
            return sources
        }
        var id string? = nil
        for compilation in compilations {
            if compilation is not CSharpCompilation csharp || !csharp.Assembly.Identity.Equals(identity) {
                continue
            }
            id = id ?? NullArgumentId(symbol)
            if id == nil {
                return sources
            }
            if DeclarationOfNullArgumentId(id, csharp) is {} source && source.DeclaringSyntaxReferences.Length != 0 {
                sources.Add(source)
            }
        }
        return sources
    }

    // Issue #5577: the declaration that `id` (a `NullArgumentId`) names in
    // `compilation`. A parameter id is `P:` and its owner's id (a method or an
    // indexer) and `#` and its ordinal.
    private func DeclarationOfNullArgumentId(id string, compilation Compilation) ISymbol? {
        if id.StartsWith("L:", StringComparison.Ordinal) {
            return nil
        }
        if !(id.Length > 4 && id.StartsWith("P:", StringComparison.Ordinal) && id[3] == ':') {
            return DocumentationCommentId.GetFirstSymbolForDeclarationId(id, compilation)
        }
        let separator = id.LastIndexOf('#')
        let ordinal = int32.Parse(id.Substring(separator + 1), CultureInfo.InvariantCulture)
        let ownerId = id.Substring(2, separator - 2)
        if ownerId.StartsWith("F:", StringComparison.Ordinal) {
            return nil
        }
        let parameters ImmutableArray[IParameterSymbol] = switch DocumentationCommentId.GetFirstSymbolForDeclarationId(
            ownerId,
            compilation
        ) {
            case method is IMethodSymbol: method.Parameters
            case indexer is IPropertySymbol: indexer.Parameters
            default: ImmutableArray[IParameterSymbol].Empty
        }
        return if ordinal >= 0 && ordinal < parameters.Length { parameters[ordinal] } else { default(ISymbol?) }
    }

    /// Issue #5577: (cref:HasAllowNullWriteContract) for a slot as a
    /// migration run binds it. A consumer sees a field, property or parameter
    /// of another run project through that project's emitted reference, which
    /// has no source attributes. The producer's translation emits the slot
    /// `T?` from its source `[AllowNull]` (#3694), so the answer comes from
    /// that source declaration. The store bridge and the null-argument pin rule
    /// (#5574) both use this query, so they read the same contract.
    ///
    /// The query answers as the producer emits the slot. The slot's declared
    /// type must be a reference type, so a `T` that is not constrained to a
    /// class stays `T`. A `params` carrier stays `...T`, because its attribute
    /// admits a null array, not a null element. A reduced extension parameter
    /// is read at its unreduced ordinal.
    /// @param symbol The slot as the call or store binds it.
    /// @param runCompilations Every compilation of the run, or `nil`.
    /// @returns `true` when the run emits the slot with null as an accepted input.
    func HasRunAllowNullWriteContract(symbol ISymbol?, runCompilations IEnumerable[Compilation]?) bool {
        let slot ISymbol? = if symbol is IParameterSymbol parameter {
            ReducedExtensionParameter(parameter)
        } else {
            symbol
        }
        let declared ITypeSymbol? = switch slot?.OriginalDefinition {
            case parameter is IParameterSymbol when !parameter.IsParams: TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
        if declared?.IsReferenceType != true {
            return false
        }
        if HasAllowNullWriteContract(slot) {
            return true
        }
        if runCompilations == nil || slot!!.OriginalDefinition.DeclaringSyntaxReferences.Length != 0 {
            return false
        }
        for source in RunSourceDeclarations(slot!!, runCompilations) {
            if HasAllowNullWriteContract(source) {
                return true
            }
        }
        return false
    }

    // Issue #5574: `IsDeclaredInThisRun` for the run as a whole: a source
    // declaration, or one whose assembly identity is a run compilation's.
    private func IsEmittedByRun(symbol ISymbol, graphs List[NullArgumentGraph]) bool {
        if symbol.DeclaringSyntaxReferences.Length != 0 {
            return true
        }
        let identity = symbol.ContainingAssembly?.Identity
        return identity != nil && graphs.Any((g NullArgumentGraph) -> g.Owner.Assembly.Identity.Equals(identity))
    }

    // Issue #5508: whether this run EMITS the declaration. A source declaration
    // is; so is a declaration another project of the run owns that this
    // compilation sees through that project's emitted reference assembly (its
    // full assembly identity is a run compilation's). An external contract (the
    // BCL, a package) is neither, and keeps the contract its assembly carries.
    private func IsDeclaredInThisRun(
        compilation CSharpCompilation,
        symbol ISymbol,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) bool {
        if symbol.DeclaringSyntaxReferences.Length != 0 {
            return true
        }
        let identity = symbol.ContainingAssembly?.Identity
        if identity == nil {
            return false
        }
        if compilation.Assembly.Identity.Equals(identity) {
            return true
        }
        if siblingCompilations != nil {
            for sibling in siblingCompilations {
                if sibling != nil && sibling.Assembly.Identity.Equals(identity) {
                    return true
                }
            }
        }
        return false
    }

    // Issue #5508: the DECLARATION a null-argument decision is about. A call
    // binds the constructed member (`Box<string>(string value)`), whose
    // substituted `string` hides that the declaration is a bare `T` that can
    // never be repainted `T?`; every eligibility test reads the original.
    private func OriginalNullArgumentDeclaration(symbol ISymbol?) ISymbol? -> switch symbol {
        // Indexer accessor parameters are the indexer's input slots; only the
        // implicit setter value is the property output/storage contract.
        case parameter is IParameterSymbol{
            ContainingSymbol: IMethodSymbol{AssociatedSymbol: IPropertySymbol indexer}
        } when parameter.Ordinal >= 0 &&
            parameter.Ordinal < indexer.Parameters.Length: indexer.Parameters[parameter.Ordinal].OriginalDefinition
        case parameter is IParameterSymbol{
            ContainingSymbol: IMethodSymbol{AssociatedSymbol: IPropertySymbol setterProperty}
        }: setterProperty.OriginalDefinition
        case parameter is IParameterSymbol: ReducedExtensionParameter(parameter).OriginalDefinition
        // A getter's return IS the property.
        case method is IMethodSymbol{
            MethodKind: MethodKind.PropertyGet,
            AssociatedSymbol: IPropertySymbol getterProperty
        }: OriginalNullArgumentDeclaration(getterProperty)
        case method is IMethodSymbol: (method.ReducedFrom ?? method).OriginalDefinition
        // A positional record's property and its constructor parameter are one declaration.
        case property is IPropertySymbol: PositionalParameter(property.OriginalDefinition) ??
            property.OriginalDefinition
        case field is IFieldSymbol: field.OriginalDefinition
        case local is ILocalSymbol: local.OriginalDefinition
        default: default(ISymbol?)
    }

    // A call `receiver.Keep(value)` binds the REDUCED extension method, whose
    // parameter list drops the `this` parameter: its ordinal 0 is the
    // unreduced method's ordinal 1. The declaration (and its key) is the
    // unreduced one.
    private func ReducedExtensionParameter(parameter IParameterSymbol) IParameterSymbol {
        if parameter.ContainingSymbol is IMethodSymbol{ReducedFrom: {} unreduced} &&
            parameter.Ordinal +
            1 < unreduced.Parameters.Length {
            return unreduced.Parameters[parameter.Ordinal + 1]
        }
        return parameter
    }

    // A `var` alias reads a parameter of an enclosing method or lambda, or a local declared
    // earlier in an enclosing block. A bare member read (`var item = Item`) is not an alias.
    private func IsDirectReadInitializer(local ILocalSymbol, value ExpressionSyntax) bool {
        switch value {
            case parenthesized is ParenthesizedExpressionSyntax {
                return IsDirectReadInitializer(local, parenthesized.Expression)
            }
            case identifier is IdentifierNameSyntax {
                let name = identifier.Identifier.ValueText
                var owner ISymbol? = local.ContainingSymbol
                while owner is IMethodSymbol method {
                    if method.Parameters.Any((parameter IParameterSymbol) -> parameter.Name == name) {
                        return true
                    }
                    owner = method.ContainingSymbol
                }
                var node SyntaxNode? = value.FirstAncestorOrSelf[StatementSyntax]()
                while node != nil {
                    if node.Parent is BlockSyntax block {
                        for statement in block.Statements.TakeWhile((candidate StatementSyntax) -> candidate != node) {
                            if statement is LocalDeclarationStatementSyntax declaration &&
                                declaration
                                    .Declaration
                                    .Variables
                                    .Any((variable VariableDeclaratorSyntax) -> variable.Identifier.ValueText == name) {
                                return true
                            }
                        }
                    }
                    node = node.Parent
                }
                return false
            }
            default {
                return false
            }
        }
    }

    // Input slots can be widened as a hierarchy component; output members
    // remain subject to their existing fixed-signature restrictions.
    private func IsNullArgumentCandidate(symbol ISymbol?) bool {
        if symbol is ILocalSymbol local {
            // An explicit initializer can take part only when the closure discovers its producer.
            // C# annotates every `var` local, so its storage is the unannotated inferred type. A
            // `var` local takes part only when its initializer reads a parameter or local, whose
            // G# type the local infers as is. A member read stays asserted at its hand-off (#5561);
            // a composite initializer (`switch`, `?:`) keeps C#'s type. Deconstruction and
            // pattern locals have no declarator and never take part.
            return local.RefKind == RefKind.None && local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            is VariableDeclaratorSyntax{
                Initializer: {} initializer,
                Parent: VariableDeclarationSyntax{
                    Type: {} declaredType,
                    Parent: LocalDeclarationStatementSyntax{UsingKeyword: {RawKind: 0}}
                }
            } &&
                (!declaredType.IsVar || IsDirectReadInitializer(local, initializer.Value)) &&
                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis) is {} type &&
                (
                    IsRepaintableReference(type) ||
                        IsInferredStorage(local) &&
                        type.IsReferenceType &&
                        !IsTaskLike(type)
                ) &&
                !MentionsTypeParameter(type) &&
                !IsSdkRuntimeDeclaration(local)
        }
        if IsSdkRuntimeDeclaration(symbol) {
            return false
        }
        switch symbol {
            case parameter is IParameterSymbol {
                if parameter.Ordinal < 0 ||
                    !(
                        IsRepaintableReference(
                            TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                        ) ||
                            IsNullArgumentParamsCandidate(parameter)
                    ) ||
                    parameter.RefKind != RefKind.None ||
                    (parameter.IsParams && !IsNullArgumentParamsCandidate(parameter)) {
                    return false
                }
                if parameter.ContainingSymbol is IMethodSymbol{
                    MethodKind: MethodKind.Constructor or
                        MethodKind.Ordinary or
                        MethodKind.LocalFunction or
                        MethodKind.ExplicitInterfaceImplementation
                } method {
                    // A positional record parameter shares its output property contract.
                    if PositionalProperty(parameter, method) is {} positional {
                        return IsNullArgumentCandidate(positional)
                    }
                    return true
                }
                return parameter.ContainingSymbol is IPropertySymbol{IsIndexer: true}
            }
            case method is IMethodSymbol {
                return method.MethodKind == MethodKind.Ordinary &&
                    !method.IsAsync &&
                    !method.IsVirtual &&
                    !method.IsAbstract &&
                    !method.ReturnsByRef &&
                    IsRepaintableReference(
                        TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                    ) &&
                    !IsSignatureFixedByAnotherDeclaration(method)
            }
            case property is IPropertySymbol {
                return !property.ReturnsByRef &&
                    !property.ReturnsByRefReadonly &&
                    IsRepaintableReference(
                        TranslationContext.GetRawCSharpPropertyType(property, RawRoslynTypeReason.PrePassAnalysis)
                    )
            }
            case field is IFieldSymbol {
                return IsRepaintableReference(
                    TranslationContext.GetRawCSharpFieldType(field, RawRoslynTypeReason.PrePassAnalysis)
                )
            }
            default {
                return false
            }
        }
    }

    private func IsNullArgumentCollectionElementCandidate(symbol ISymbol?, normalFormParams bool = false) bool {
        let original = NullArgumentCollectionElementDeclaration(symbol)
        if original == nil ||
            !normalFormParams &&
            original is IParameterSymbol{IsParams: true} ||
            !IsRepaintableReference(NullArgumentCollectionElementType(original)) {
            return false
        }
        if IsSdkRuntimeDeclaration(original) {
            return false
        }
        return switch original {
            case local is ILocalSymbol: local.DeclaringSyntaxReferences.Length != 0
            case parameter is IParameterSymbol: parameter.RefKind == RefKind.None &&
                parameter.ContainingSymbol is IMethodSymbol owner &&
                !owner.IsVirtual &&
                !owner.IsAbstract &&
                (owner.MethodKind == MethodKind.Constructor || owner.MethodKind == MethodKind.Ordinary) &&
                !IsSignatureFixedByAnotherDeclaration(parameter) &&
                (
                    PositionalProperty(parameter, owner) is not{} positional ||
                        !positional.IsVirtual &&
                        !positional.IsAbstract &&
                        !IsSignatureFixedByAnotherDeclaration(positional)
                )
            case method is IMethodSymbol: method.MethodKind == MethodKind.Ordinary &&
                !method.IsAsync &&
                !method.IsVirtual &&
                !method.IsAbstract &&
                !method.ReturnsByRef &&
                !IsSignatureFixedByAnotherDeclaration(method)
            case property is IPropertySymbol: !property.IsVirtual &&
                !property.IsAbstract &&
                !IsSignatureFixedByAnotherDeclaration(property)
            case _ is IFieldSymbol: true
            default: false
        }
    }

    private func NullArgumentCollectionElementDeclaration(symbol ISymbol?) ISymbol? -> if symbol is ILocalSymbol local {
        local.OriginalDefinition
    } else {
        OriginalNullArgumentDeclaration(symbol)
    }

    private func NullArgumentCollectionElementType(symbol ISymbol?) ITypeSymbol? -> NullArgumentAllowedContainerElement(
        NullArgumentStorageType(symbol)
    )

    private func NullArgumentStorageType(symbol ISymbol?) ITypeSymbol? {
        return switch symbol {
            case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                method,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                property,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                field,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                local,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
    }

    internal func NullArgumentAllowedContainerElement(type ITypeSymbol?) ITypeSymbol? {
        if type is IArrayTypeSymbol{Rank: 1} array {
            return array.ElementType
        }
        if type is INamedTypeSymbol{TypeArguments: {Length: 1}} named &&
            named.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" &&
            named.Name is ("List" or "IEnumerable") &&
            named
                .ContainingAssembly
                ?.Name is ("System.Private.CoreLib" or "mscorlib" or "System.Runtime" or "System.Collections") &&
            Convert.ToHexString(named.ContainingAssembly.Identity.PublicKeyToken.ToArray()) is
        ("7CEC85D7BEA7798E" or "B77A5C561934E089" or "B03F5F7F11D50A3A") {
            return named.TypeArguments[0]
        }
        return nil
    }

    // Issue #6687: the single branch walk of null-flow analysis. It descends through
    // `?:` arms, switch-expression arms, `??` operands, parentheses and suppressions,
    // and yields each leaf. `Boundary` marks a leaf whose path from the value crosses a
    // user-defined conversion: such a leaf is never an accepted null or handoff.
    // Issue #6725: `Eliminated` marks a null or default leaf on the left of a `??`: the
    // coalesce replaces it before the value flows anywhere. Only the params-read
    // classification skips such a leaf; every other consumer sees it, so a boundary still
    // pins and a typed default still records its lowering contract.
    private func NullArgumentBranchLeaves(value ExpressionSyntax, model SemanticModel) List[
        (Leaf ExpressionSyntax, Boundary bool, Eliminated bool)
    ] {
        let branches = List[(Leaf ExpressionSyntax, Boundary bool, Eliminated bool)]()
        let pending = Stack[(Value ExpressionSyntax, Boundary bool, Eliminated bool)]()
        pending.Push((value, false, false))
        while pending.Count > 0 {
            let (next, inherited, eliminated) = pending.Pop()
            var expression = next
            var boundary = inherited || model.GetConversion(expression).IsUserDefined
            while Unwrap(expression, unwrapSuppressions: true) != expression {
                expression = switch expression {
                    case parenthesized is ParenthesizedExpressionSyntax: parenthesized.Expression
                    default: cast[PostfixUnaryExpressionSyntax](expression).Operand
                }
                boundary = boundary || model.GetConversion(expression).IsUserDefined
            }
            switch expression {
                case conditional is ConditionalExpressionSyntax {
                    pending.Push((conditional.WhenFalse, boundary, eliminated))
                    pending.Push((conditional.WhenTrue, boundary, eliminated))
                }
                case switched is SwitchExpressionSyntax {
                    for var i = switched.Arms.Count - 1; i >= 0; i-- {
                        pending.Push((switched.Arms[i].Expression, boundary, eliminated))
                    }
                }
                case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    pending.Push((coalesce.Right, boundary, eliminated))
                    pending.Push((coalesce.Left, boundary, true))
                }
                default {
                    branches.Add((expression, boundary, eliminated && ArgumentWritesNullValue(model, expression)))
                }
            }
        }
        return branches
    }

    // Issue #6702: whether a branch of [`value`](paramref) that the branch walk reaches
    // is an authored null (`null` or a reference-type `default`). A `??` left operand
    // that the coalesce eliminates when null is never the value.
    func HasAuthoredNullBranch(value ExpressionSyntax, model SemanticModel) bool {
        for (leaf, _, eliminated) in NullArgumentBranchLeaves(value, model) {
            if !eliminated && IsAuthoredNullValue(model, leaf) {
                return true
            }
        }
        return false
    }

    // Issue #6687: the outermost value that [`leaf`](paramref) reaches through the
    // branches that (cref:NullArgumentBranchLeaves) walks, and whether the leaf is a
    // conversion boundary on the way there. The boundary reads the conversions on the
    // leaf's own ancestor path, the same nodes that the branch walk checks for it.
    private func NullArgumentBranchRoot(leaf ExpressionSyntax, model SemanticModel)(
        Root ExpressionSyntax,
        Boundary bool
    ) {
        let target = Unwrap(leaf, unwrapSuppressions: true)
        // A branching node is not a leaf of the walk, so it is never an accepted leaf.
        var boundary = target is ConditionalExpressionSyntax or
            SwitchExpressionSyntax ||
            target is BinaryExpressionSyntax targetCoalesce &&
            targetCoalesce.IsKind(SyntaxKind.CoalesceExpression)
        var root = target
        while true {
            boundary = boundary || model.GetConversion(root).IsUserDefined
            let parent = root.Parent
            if parent is ParenthesizedExpressionSyntax parenthesized {
                root = parenthesized
            } else if parent is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                root = suppression
            } else if parent is ConditionalExpressionSyntax conditional && conditional.Condition != root {
                root = conditional
            } else if parent is SwitchExpressionArmSyntax arm &&
                arm.Expression == root &&
                arm.Parent is SwitchExpressionSyntax switched {
                root = switched
            } else if parent is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                root = coalesce
            } else {
                break
            }
        }
        return (root, boundary)
    }

    // Whether the callee of a parameter has another candidate that overload
    // resolution could select once an argument changes its static type.
    private func NullArgumentHasOverloads(target ISymbol?) bool {
        if target is not IParameterSymbol parameter {
            return false
        }
        let callee = parameter.ContainingSymbol
        if callee is IMethodSymbol method {
            if method.IsExtensionMethod || method.MethodKind == MethodKind.ReducedExtension {
                return true
            }
            if method.MethodKind is (
                MethodKind.LocalFunction or MethodKind.AnonymousFunction or MethodKind.DelegateInvoke
            ) {
                return false
            }
            if method.MethodKind == MethodKind.Constructor {
                return method.ContainingType.InstanceConstructors.Length > 1
            }
        }
        var count = 0
        var type INamedTypeSymbol? = callee.ContainingType
        while type != nil {
            for member in type.GetMembers(callee.Name) {
                if member.Kind == callee.Kind {
                    count++
                }
            }
            type = type.BaseType
        }
        return count > 1
    }

    /// Issue #6687: the storage type that an accepted typed null leaf
    /// ([`leaf`](paramref), a `default(T)`) is lowered with, when that storage widens.
    /// Null-flow analysis records it when it accepts the leaf, so acceptance and
    /// lowering read one fact.
    /// @param compilation The compilation being translated.
    /// @param leaf The typed default.
    /// @param siblingCompilations Other projects in this run.
    /// @returns The storage type, or null when the leaf keeps its own type.
    func NullArgumentNullLeafContract(
        compilation CSharpCompilation?,
        leaf ExpressionSyntax,
        siblingCompilations IReadOnlyList[CSharpCompilation]?
    ) ITypeSymbol? {
        if compilation == nil {
            return nil
        }
        // Element widening can come from any analysis, so the facts are needed even
        // when this run has no null-argument seed.
        let graphs = NullArgumentGraphsFor(compilation, siblingCompilations, requireSeeds: false)
        return if graphs != nil && graphs[0].NullLeafContracts.TryGetValue(leaf, out var storage) {
            storage
        } else {
            nil
        }
    }

    // Issue #6687: the one rule for a typed default that flows into container storage.
    // An accepted leaf must be lowerable once the storage widens: an authored null is
    // retyped with the storage's contract (recorded here for the emitter), unless that
    // retyping could change which overload a call selects. A struct-capable `default(T)`
    // keeps its own type, so it is accepted only where the widened contract is covariant
    // (`IEnumerable<>`); any other storage pins.
    private func AcceptNullArgumentTypedDefault(
        target ISymbol?,
        leaf DefaultExpressionSyntax,
        model SemanticModel,
        graph NullArgumentGraph
    ) bool {
        let storage = NullArgumentStorageType(target)
        if storage == nil {
            return false
        }
        if !IsAuthoredNullValue(model, leaf) {
            return storage is INamedTypeSymbol named &&
                named.OriginalDefinition.SpecialType == SpecialType.System_Collections_Generic_IEnumerable_T
        }
        if NullArgumentHasOverloads(target) {
            return false
        }
        graph.NullLeafContracts[leaf] = storage
        return true
    }

    private func NullArgumentSourceContainerValue(
        target ISymbol?,
        value ExpressionSyntax,
        model SemanticModel,
        graph NullArgumentGraph,
        graphs List[NullArgumentGraph]
    ) bool {
        let pending = Stack[(Leaf ExpressionSyntax, Boundary bool)]()
        for (leaf, boundary, _) in NullArgumentBranchLeaves(value, model) {
            pending.Push((leaf, boundary))
        }
        while pending.Count > 0 {
            let (expression, boundary) = pending.Pop()
            if boundary {
                return false
            }
            if ArgumentWritesNullValue(model, expression) {
                if expression is DefaultExpressionSyntax typedDefault &&
                    !AcceptNullArgumentTypedDefault(target, typedDefault, model, graph) {
                    return false
                }
                continue
            }
            if expression is BaseObjectCreationExpressionSyntax creation {
                if NullArgumentAllowedContainerElement(
                    TranslationContext.GetRawCSharpExpressionType(model, creation, RawRoslynTypeReason.PrePassAnalysis)
                ) == nil {
                    return false
                }
                if creation.ArgumentList is {} arguments {
                    for argument in arguments.Arguments {
                        let argumentType = TranslationContext.GetRawCSharpExpressionType(
                            model,
                            argument.Expression,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if argumentType is IArrayTypeSymbol or
                            INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}, IsReferenceType: true} {
                            for (leaf, boundary, _) in NullArgumentBranchLeaves(argument.Expression, model) {
                                pending.Push((leaf, boundary))
                            }
                        }
                    }
                }
                continue
            }
            if expression is ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax {
                continue
            }
            let symbol = model.GetSymbolInfo(expression).Symbol
            if symbol == nil ||
                !IsEmittedByRun(symbol, graphs) ||
                !IsNullArgumentCollectionElementCandidate(NullArgumentCollectionElementDeclaration(symbol)) {
                return false
            }
        }
        return true
    }

    private func CollectNullArgumentContainerIncoming(
        target ISymbol?,
        value ExpressionSyntax,
        model SemanticModel,
        graph NullArgumentGraph,
        graphs List[NullArgumentGraph],
        normalFormParams bool = false
    ) {
        let declaration = NullArgumentCollectionElementDeclaration(target)
        if normalFormParams {
            // The params parameter's own eligibility rule decides whether its typed defaults need
            // a recorded contract, so the two decisions cannot disagree.
            if declaration == nil || !IsNullArgumentCandidate(declaration) {
                return
            }
            // The params argument classification owns every other leaf; a typed default
            // whose widened contract cannot be recorded pins the parameter's own key.
            for (leaf, _, _) in NullArgumentBranchLeaves(value, model) {
                if leaf is DefaultExpressionSyntax typedDefault &&
                    ArgumentWritesNullValue(model, typedDefault) &&
                    !AcceptNullArgumentTypedDefault(target, typedDefault, model, graph) {
                    for key in NullArgumentKeys(declaration) {
                        graph.Symbols[key] = declaration
                        graph.UnsafeIncoming.Add(key)
                    }
                }
            }
            return
        }
        if declaration == nil || !IsNullArgumentCollectionElementCandidate(declaration) {
            return
        }
        if !NullArgumentSourceContainerValue(target, value, model, graph, graphs) {
            for key in NullArgumentCollectionElementKeys(declaration) {
                graph.Symbols[key] = declaration
                graph.UnsafeIncoming.Add(key)
            }
        }
    }

    private func NullArgumentCollectionElementKeys(symbol ISymbol?) List[string] {
        let keys = List[string]()
        for key in NullArgumentKeys(symbol) {
            keys.Add("element:" + key)
        }
        return keys
    }

    private func NullArgumentCollectionStorageTarget(
        creation BaseObjectCreationExpressionSyntax,
        model SemanticModel
    ) ISymbol? {
        let (value, boundary) = NullArgumentBranchRoot(creation, model)
        if boundary {
            return nil
        }
        if value.Parent is EqualsValueClauseSyntax equals {
            if equals.Parent is VariableDeclaratorSyntax variable {
                return model.GetDeclaredSymbol(variable)
            }
            if equals.Parent is PropertyDeclarationSyntax property {
                return model.GetDeclaredSymbol(property)
            }
        }
        if value.Parent is ArgumentSyntax argument && argument.Parent?.Parent is {} call {
            for operation in CallArgumentOperations(call, model) {
                if operation.Syntax == argument && operation.ArgumentKind == ArgumentKind.Explicit {
                    return operation.Parameter
                }
            }
        }
        if value.Parent is ReturnStatementSyntax returned && ReturnOwner(returned) is {} owner {
            return model.GetDeclaredSymbol(owner)
        }
        if value.Parent is ArrowExpressionClauseSyntax arrow && arrow.Parent is {} owner {
            return model.GetDeclaredSymbol(owner)
        }
        if value.Parent is AssignmentExpressionSyntax assignment && assignment.Right == value {
            return model.GetSymbolInfo(assignment.Left).Symbol
        }
        return nil
    }

    // Issue #5574: a declaration of a runtime assembly that the G# SDK places on
    // every compilation's references (`Gsharp.Runtime.Values`,
    // `Gsharp.Runtime.Channels`, `Gsharp.Extensions`). A G# consumer can bind to
    // the SDK's copy instead of the migrated project (`slice[string].FromArray`
    // binds to the SDK's `Slice`, ADR-0187 section 6), whose signature this
    // migration does not change, so a call's null cannot widen the declaration.
    private func IsSdkRuntimeDeclaration(symbol ISymbol?) bool {
        let name = symbol?.ContainingAssembly?.Name
        return name == "Gsharp.Runtime.Values" || name == "Gsharp.Runtime.Channels" || name == "Gsharp.Extensions"
    }

    // The primary-constructor parameter a positional record property is
    // synthesized from, or null for any other property.
    private func PositionalParameter(property IPropertySymbol) ISymbol? {
        if property.ContainingType is not{IsRecord: true} record ||
            property.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is not ParameterSyntax declaring {
            return default(ISymbol?)
        }
        for constructor in record.InstanceConstructors {
            for parameter in constructor.Parameters {
                if parameter.Name == property.Name &&
                    parameter.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() == declaring {
                    return parameter
                }
            }
        }
        return default(ISymbol?)
    }

    // The property a positional-record constructor parameter synthesizes: same
    // name, declared by the very `ParameterSyntax` the parameter is. Null for
    // every other parameter.
    private func PositionalProperty(parameter IParameterSymbol, method IMethodSymbol) IPropertySymbol? {
        if method.MethodKind != MethodKind.Constructor || !method.ContainingType.IsRecord {
            return default(IPropertySymbol?)
        }
        let syntax = parameter.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
        if syntax == nil {
            // Seen through an emitted reference assembly there is no syntax: a
            // record constructor parameter that has a same-named, same-typed
            // property is taken as positional (conservative: it only ever makes
            // the parameter ineligible).
            for member in method.ContainingType.GetMembers(parameter.Name) {
                if member is IPropertySymbol metadataProperty &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpPropertyType(
                            metadataProperty,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                    ) {
                    return metadataProperty
                }
            }
            return default(IPropertySymbol?)
        }
        for member in method.ContainingType.GetMembers(parameter.Name) {
            if member is IPropertySymbol property &&
                property.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() == syntax {
                return property
            }
        }
        return default(IPropertySymbol?)
    }

    // Issue #5508 follow-up: a slot this rule can repaint `T?` is a reference type the C#
    // declares NOT annotated. An already-`T?` parameter is no seed (its null is
    // the declaration's own), and — the Adr0169 GSA0005 witness — it is no
    // forwarding source either: `FollowHelper(.., model, ..)` under
    // `when model != null` hands a value the C# flow proved non-null to a `T`
    // parameter, and widening that parameter would make its body read a `T?`.
    private func IsRepaintableReference(type ITypeSymbol?) bool -> type is {IsReferenceType: true} reference &&
        !NullabilityImportAdapter.IsDeclaredNullable(reference) &&
        !IsTaskLike(reference)

    // Issue #5508: the compilation-independent identities of a candidate, every
    // one of which stands for the same declaration. The documentation id alone
    // is not an identity across a run — two unrelated projects can declare the
    // same fully qualified type and method — so the first key is qualified by
    // the declaring assembly's full IDENTITY (name and version: a project's
    // source and its emitted reference assembly agree on it, two versions of one
    // package do not). A declaration compiled from a LINKED
    // source file is one declaration in several assemblies and must decide the
    // same everywhere (the repository mirror rejects divergent outputs), so a
    // source declaration also answers to a key qualified by its file path.
    // A parameter is its method's id plus its ordinal; a method's RETURN is the
    // method id alone.
    private func NullArgumentKeys(symbol ISymbol?) List[string] {
        let keys = List[string]()
        if symbol == nil || NullArgumentId(symbol) is not{} id {
            return keys
        }
        let owner ISymbol = if symbol is IParameterSymbol{ContainingSymbol: {} container} { container } else { symbol }
        keys.Add((symbol.ContainingAssembly?.Identity.GetDisplayName() ?? "") + "|" + id)
        let path string? = owner.OriginalDefinition.DeclaringSyntaxReferences.FirstOrDefault()?.SyntaxTree.FilePath
        if !string.IsNullOrEmpty(path) {
            keys.Add("@" + path + "|" + id)
        }
        return keys
    }

    // The assembly-independent part of a key: a parameter is its method's
    // documentation id plus its ordinal, a method's RETURN the method id alone.
    private func NullArgumentId(symbol ISymbol?) string? {
        if symbol is ILocalSymbol local {
            let syntax = local.DeclaringSyntaxReferences.FirstOrDefault()
            return if syntax != nil {
                "L:" +
                    (
                        if !string.IsNullOrEmpty(syntax.SyntaxTree.FilePath) {
                            syntax.SyntaxTree.FilePath
                        } else {
                            "tree:" +
                                local.ContainingAssembly.Identity.GetDisplayName() +
                                ":" +
                                NullArgumentTreeChecksum(syntax.SyntaxTree)
                        }
                    ) +
                    ":" +
                    (local.ContainingSymbol.GetDocumentationCommentId() ?? "") +
                    ":" +
                    syntax.Span.Start.ToString(CultureInfo.InvariantCulture) +
                    ":" +
                    local.Name
            } else {
                default(string?)
            }
        }
        let owner ISymbol? = if symbol is IParameterSymbol{ContainingSymbol: {} container} { container } else { symbol }
        let ownerId = if owner?.OriginalDefinition is IMethodSymbol{MethodKind: MethodKind.LocalFunction} function {
            LocalFunctionNullArgumentIds
                .GetValue(
                    function,
                    (method IMethodSymbol) -> {
                        let reference = method.DeclaringSyntaxReferences.FirstOrDefault()
                        return StrongBox[string?](
                            if reference == nil {
                                default(string?)
                            } else {
                                let path = reference.SyntaxTree.FilePath
                                "F:" +
                                    (
                                        if string.IsNullOrEmpty(path) {
                                            NullArgumentTreeChecksum(reference.SyntaxTree)
                                        } else {
                                            path
                                        }
                                    ) +
                                    ":" +
                                    reference.Span.Start.ToString(CultureInfo.InvariantCulture)
                            }
                        )
                    }
                )
                .Value
        } else {
            owner?.OriginalDefinition.GetDocumentationCommentId()
        }
        if ownerId == nil {
            return default(string?)
        }
        return if symbol is IParameterSymbol parameter {
            "P:" + ownerId + "#" + parameter.Ordinal.ToString(CultureInfo.InvariantCulture)
        } else {
            ownerId
        }
    }

    private func NullArgumentTreeChecksum(tree SyntaxTree) string -> NullArgumentTreeChecksums
        .GetValue(
            tree,
            (source SyntaxTree) -> StrongBox[string](Convert.ToHexString(source.GetText().GetChecksum().AsSpan()))
        )
        .Value

    // Every compilation of the run that compiles the SAME source file also
    // declares a file-keyed declaration under its own assembly identity, and a
    // call bound through THAT project's emitted reference assembly records only
    // that assembly's key (a metadata symbol has no file). The aliases connect
    // the two, so the linked file decides identically wherever it is compiled.
    // Applied to EVERY visited key, not only the queried one: a forwarding
    // parameter in the middle of a chain is a linked declaration too.
    private func NullArgumentAliasKeys(key string, graphs List[NullArgumentGraph]) List[string] {
        let keys = List[string]()
        let separator = key.LastIndexOf('|')
        if !key.StartsWith("@", StringComparison.Ordinal) || separator < 0 {
            return keys
        }
        let path = key.Substring(1, separator - 1)
        let id = key.Substring(separator + 1)
        for graph in graphs {
            if SourcePaths.GetValue(graph.Owner, ComputeSourcePaths).Contains(path) {
                keys.Add(graph.Owner.Assembly.Identity.GetDisplayName() + "|" + id)
            }
        }
        return keys
    }

    // The keys of the source declaration that `metadataSymbol` (an emitted
    // reference assembly's view) stands for, found by documentation id in the run
    // compilation with the same assembly identity.
    private func SourceDeclarationKeys(metadataSymbol ISymbol, graphs List[NullArgumentGraph]) List[string] {
        let identity = metadataSymbol.ContainingAssembly?.Identity.GetDisplayName()
        let id = NullArgumentId(metadataSymbol)
        return if identity == nil || id == nil { List[string]() } else { SourceDeclarationKeys(identity, id, graphs) }
    }

    private func SourceDeclarationKeys(identity string, id string, graphs List[NullArgumentGraph]) List[string] {
        let keys = List[string]()
        for graph in graphs {
            if graph.Owner is not CSharpCompilation csharp ||
                graph.Owner.Assembly.Identity.GetDisplayName() != identity {
                continue
            }
            if DeclarationOfNullArgumentId(id, csharp) is {} source && source.DeclaringSyntaxReferences.Length != 0 {
                keys.AddRange(NullArgumentKeys(OriginalNullArgumentDeclaration(source)))
            }
        }
        return keys
    }

    private func ComputeSourcePaths(compilation Compilation) HashSet[string] {
        let pathComparer = if OperatingSystem.IsWindows() {
            StringComparer.OrdinalIgnoreCase
        } else {
            StringComparer.Ordinal
        }
        let paths = HashSet[string](pathComparer)
        for tree in compilation.SyntaxTrees {
            if !string.IsNullOrEmpty(tree.FilePath) {
                paths.Add(tree.FilePath)
            }
        }
        return paths
    }

    // `Task`, `Task<T>`, `ValueTask`, `ValueTask<T>`: G# renders a task return
    // through its awaited result, so the task reference's own nullability has
    // no spelling the return rendering carries (a separate decision).
    private func IsTaskLike(type ITypeSymbol) bool -> type is INamedTypeSymbol named &&
        named.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" &&
        (named.OriginalDefinition.Name == "Task" || named.OriginalDefinition.Name == "ValueTask")

    private func UnwrapConfigureAwait(expression ExpressionSyntax, model SemanticModel) ExpressionSyntax {
        let unwrapped = Unwrap(expression)
        if unwrapped is InvocationExpressionSyntax{
            Expression: MemberAccessExpressionSyntax{Name: {Identifier: {ValueText: "ConfigureAwait"}}} configured
        } configureAwaitCall &&
            model.GetSymbolInfo(configureAwaitCall).Symbol is IMethodSymbol{ContainingType: {} owner} &&
            IsTaskLike(owner) {
            return Unwrap(configured.Expression)
        }
        return unwrapped
    }

    internal func TryGetSynchronousAwaiterTarget(
        expression ExpressionSyntax?,
        model SemanticModel,
        out taskExpression ExpressionSyntax?
    ) bool {
        taskExpression = nil
        if expression == nil {
            return false
        }
        if Unwrap(expression) is not InvocationExpressionSyntax getResultCall ||
            getResultCall.ArgumentList.Arguments.Count != 0 ||
            getResultCall.Expression is not MemberAccessExpressionSyntax{
                Name: {Identifier: {ValueText: "GetResult"}}
            } getResultAccess {
            return false
        }
        if model.GetSymbolInfo(getResultCall).Symbol is not IMethodSymbol getResultMethod ||
            getResultMethod
                .ContainingType
                ?.ContainingNamespace
                ?.ToDisplayString() != "System.Runtime.CompilerServices" {
            return false
        }
        if Unwrap(getResultAccess.Expression) is not InvocationExpressionSyntax getAwaiterCall ||
            getAwaiterCall.ArgumentList.Arguments.Count != 0 ||
            getAwaiterCall.Expression is not MemberAccessExpressionSyntax{
                Name: {Identifier: {ValueText: "GetAwaiter"}}
            } getAwaiterAccess ||
            model.GetSymbolInfo(getAwaiterCall).Symbol is not IMethodSymbol getAwaiterMethod ||
            getAwaiterMethod.Name != "GetAwaiter" {
            return false
        }
        let candidate = UnwrapConfigureAwait(getAwaiterAccess.Expression, model)
        if TranslationContext.GetRawCSharpExpressionType(
            model,
            candidate,
            RawRoslynTypeReason.PrePassAnalysis
        ) is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} taskType ||
            !IsTaskLike(taskType) {
            return false
        }
        taskExpression = candidate
        return true
    }

    // `null`, `null!`, `default`, a parenthesized form, or a conditional with
    // such an arm: the argument shapes in which the AUTHOR writes null. Purely
    // syntactic on purpose — a `T?`-typed local passed to a `T` parameter is
    // the C# compiler's warning to act on, not an author's declaration.
    private func ArgumentWritesNull(expression ExpressionSyntax?) bool {
        switch expression {
            case parenthesized is ParenthesizedExpressionSyntax {
                return ArgumentWritesNull(parenthesized.Expression)
            }
            case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                return ArgumentWritesNull(suppress.Operand)
            }
            case conditional is ConditionalExpressionSyntax {
                return ArgumentWritesNull(conditional.WhenTrue) || ArgumentWritesNull(conditional.WhenFalse)
            }
            case literal is LiteralExpressionSyntax {
                return literal.IsKind(SyntaxKind.NullLiteralExpression) ||
                    literal.IsKind(SyntaxKind.DefaultLiteralExpression)
            }
            case _ is DefaultExpressionSyntax {
                return true
            }
            default {
                return false
            }
        }
    }

    /// A literal or a default of a known reference type is authored nil, not a checked
    /// dereference. A type parameter counts only when its constraints make it a reference
    /// type (`class` or a class-type bound); otherwise `default(T)` can be a struct.
    func IsAuthoredNullValue(model SemanticModel, expression ExpressionSyntax) bool {
        let value = Unwrap(expression, unwrapSuppressions: true)
        if value.IsKind(SyntaxKind.NullLiteralExpression) {
            return true
        }
        let type = TranslationContext.GetRawCSharpExpressionType(model, value, RawRoslynTypeReason.PrePassAnalysis)
        return (value is DefaultExpressionSyntax || value.IsKind(SyntaxKind.DefaultLiteralExpression)) &&
            type?.IsReferenceType == true
    }

    // The semantic half of `ArgumentWritesNull`: `default(int)` boxed into an
    // `object` parameter is not a null, so a `default` counts only where the
    // value it produces is a reference.
    private func ArgumentWritesNullValue(model SemanticModel, expression ExpressionSyntax) bool {
        switch expression {
            case parenthesized is ParenthesizedExpressionSyntax {
                return ArgumentWritesNullValue(model, parenthesized.Expression)
            }
            case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                return ArgumentWritesNullValue(model, suppress.Operand)
            }
            case conditional is ConditionalExpressionSyntax {
                return ArgumentWritesNullValue(model, conditional.WhenTrue) ||
                    ArgumentWritesNullValue(model, conditional.WhenFalse)
            }
            case literal is LiteralExpressionSyntax when literal.IsKind(SyntaxKind.DefaultLiteralExpression) {
                return TranslationContext
                    .GetRawCSharpExpressionType(model, literal, RawRoslynTypeReason.PrePassAnalysis)
                    ?.IsValueType != true
            }
            case defaultExpression is DefaultExpressionSyntax {
                return TranslationContext
                    .GetRawCSharpExpressionType(model, defaultExpression, RawRoslynTypeReason.PrePassAnalysis)
                    ?.IsValueType != true
            }
            default {
                return ArgumentWritesNull(expression)
            }
        }
    }

    internal func CallArgumentList(node SyntaxNode) ArgumentListSyntax? -> switch node {
        case invocation is InvocationExpressionSyntax: invocation.ArgumentList
        case creation is BaseObjectCreationExpressionSyntax: creation.ArgumentList
        case initializer is ConstructorInitializerSyntax: initializer.ArgumentList
        default: default(ArgumentListSyntax?)
    }

    private func NullArgumentList(node SyntaxNode) BaseArgumentListSyntax? -> switch node {
        case access is ElementAccessExpressionSyntax: access.ArgumentList
        case binding is ElementBindingExpressionSyntax: binding.ArgumentList
        default: CallArgumentList(node)
    }

    // `GetCallArguments` answers a DEFAULT array (not an empty one) when the node
    // binds to no call, and enumerating a default array throws.
    private func CallArgumentOperations(node SyntaxNode, model SemanticModel) ImmutableArray[IArgumentOperation] {
        let arguments = GetCallArguments(node, model)
        return if arguments.IsDefault { ImmutableArray[IArgumentOperation].Empty } else { arguments }
    }

    private func IsNullableHierarchyInput(original ISymbol) bool {
        if original is IPropertySymbol property &&
            !property.ReturnsByRef &&
            !property.ReturnsByRefReadonly &&
            TranslationContext.GetRawCSharpPropertyType(property, RawRoslynTypeReason.PrePassAnalysis) is {} type &&
            type.IsReferenceType &&
            NullabilityImportAdapter.IsDeclaredNullable(type) &&
            (
                property.IsVirtual ||
                    property.IsOverride ||
                    property.IsAbstract ||
                    property.ContainingType.TypeKind == TypeKind.Interface ||
                    property.ContainingType.AllInterfaces.Length != 0
            ) {
            return true
        }
        return original is IParameterSymbol slot &&
            slot.RefKind == RefKind.None &&
            !slot.IsParams &&
            TranslationContext.GetRawCSharpParameterType(slot, RawRoslynTypeReason.PrePassAnalysis) is {} type &&
            type.IsReferenceType &&
            NullabilityImportAdapter.IsDeclaredNullable(type) &&
            (
                slot.ContainingSymbol is IMethodSymbol{
                    MethodKind: MethodKind.Ordinary or MethodKind.ExplicitInterfaceImplementation
                } method &&
                    (
                        method.IsVirtual ||
                            method.IsOverride ||
                            method.IsAbstract ||
                            method.ContainingType.TypeKind == TypeKind.Interface ||
                            method.ContainingType.AllInterfaces.Length != 0
                    ) ||
                    slot.ContainingSymbol is IPropertySymbol{IsIndexer: true} property &&
                    (
                        property.IsVirtual ||
                            property.IsOverride ||
                            property.IsAbstract ||
                            property.ContainingType.TypeKind == TypeKind.Interface ||
                            property.ContainingType.AllInterfaces.Length != 0
                    )
            )
    }

    // Pass 1 (cheap): the declarations some call passes a null literal into.
    // The syntactic prefilter keeps `GetOperation` off every call that has no
    // such argument.
    private func ComputeNullArgumentSeeds(compilation Compilation) NullArgumentGraph {
        let seeds = HashSet[string](StringComparer.Ordinal)
        let nullableHierarchySeeds = HashSet[string](StringComparer.Ordinal)
        let writeSeeds = HashSet[string](StringComparer.Ordinal)
        let literalPropertyWrites = HashSet[string](StringComparer.Ordinal)
        let symbols = Dictionary[string, ISymbol](StringComparer.Ordinal)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                if node is BaseObjectCreationExpressionSyntax creation &&
                    creation.Initializer is {} initializer &&
                    initializer.IsKind(SyntaxKind.CollectionInitializerExpression) &&
                    NullArgumentCollectionStorageTarget(creation, model) is {} collectionTarget &&
                    // Main already projects literal-null local initializers; they are not new seeds.
                collectionTarget is not ILocalSymbol && IsNullArgumentCollectionElementCandidate(collectionTarget) {
                    for element in initializer.Expressions {
                        if ArgumentWritesNullValue(model, element) {
                            for key in NullArgumentCollectionElementKeys(collectionTarget) {
                                seeds.Add(key)
                                symbols[key] = collectionTarget
                            }
                        }
                    }
                }
                let (written, value) = switch node {
                    case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                        SyntaxKind.SimpleAssignmentExpression
                    ) &&
                        ArgumentWritesNull(assignment.Right):
                    (model.GetSymbolInfo(assignment.Left).Symbol, assignment.Right as ExpressionSyntax)
                    case initializer is EqualsValueClauseSyntax when
                    initializer.Parent is VariableDeclaratorSyntax or
                        PropertyDeclarationSyntax &&
                        ArgumentWritesNull(initializer.Value):
                    (model.GetDeclaredSymbol(initializer.Parent!!), initializer.Value as ExpressionSyntax)
                    default: (default(ISymbol?), default(ExpressionSyntax?))
                }
                if (
                    written is IFieldSymbol or
                        IPropertySymbol ||
                        written is IParameterSymbol parameter &&
                        (
                            parameter.ContainingSymbol is IMethodSymbol{AssociatedSymbol: nil} ||
                                parameter.ContainingSymbol is IPropertySymbol{IsIndexer: true} ||
                                parameter.ContainingSymbol is IMethodSymbol{
                                    AssociatedSymbol: IPropertySymbol indexer
                                } &&
                                parameter.Ordinal >= 0 &&
                                parameter.Ordinal < indexer.Parameters.Length
                        )
                ) &&
                    value != nil &&
                    ArgumentWritesNullValue(model, value) &&
                    OriginalNullArgumentDeclaration(written) is {} target {
                    let candidate = IsNullArgumentCandidate(target)
                    let targetType ITypeSymbol? = switch target {
                        case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                            parameter,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                            property,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        default: default(ITypeSymbol?)
                    }
                    let nullableHierarchyMember = targetType != nil &&
                        targetType.IsReferenceType &&
                        NullabilityImportAdapter.IsDeclaredNullable(targetType)
                    if candidate || nullableHierarchyMember {
                        for key in NullArgumentKeys(target) {
                            if candidate {
                                seeds.Add(key)
                                if node is AssignmentExpressionSyntax {
                                    writeSeeds.Add(key)
                                    if target is IPropertySymbol &&
                                        IsNullOrSuppressedNull(value) &&
                                        !HasAutoGeneratedHeader(tree) &&
                                        (
                                            !TranslationContext.IsFlowNonNull(model, value) ||
                                                Unwrap(value, unwrapSuppressions: false) is PostfixUnaryExpressionSyntax
                                        ) {
                                        literalPropertyWrites.Add(key)
                                    }
                                }
                            } else {
                                nullableHierarchySeeds.Add(key)
                            }
                            symbols[key] = target
                        }
                    }
                }
                let list = NullArgumentList(node)
                if list == nil ||
                    !list.Arguments.Any(
                        (a ArgumentSyntax) -> a.RefKindKeyword.IsKind(SyntaxKind.None) &&
                            ArgumentWritesNull(a.Expression)
                    ) {
                    continue
                }
                for argument in CallArgumentOperations(node, model) {
                    if argument.Parameter is {} parameter &&
                        !parameter.IsParams &&
                        argument.Value?.Syntax is ExpressionSyntax value &&
                        ArgumentWritesNullValue(model, value) &&
                        OriginalNullArgumentDeclaration(parameter) is {} original {
                        let candidate = IsNullArgumentCandidate(original)
                        let nullableHierarchyInput = IsNullableHierarchyInput(original)
                        if candidate || nullableHierarchyInput {
                            for key in NullArgumentKeys(original) {
                                if candidate {
                                    seeds.Add(key)
                                } else {
                                    nullableHierarchySeeds.Add(key)
                                }
                                symbols[key] = original
                            }
                        }
                    }
                }
                for argument in list.Arguments {
                    if ArgumentWritesNullValue(model, argument.Expression) &&
                        ExpandedParamsParameter(argument, model) is {} expanded &&
                        IsNullArgumentCandidate(expanded.OriginalDefinition) {
                        for key in NullArgumentKeys(expanded.OriginalDefinition) {
                            seeds.Add(key)
                            symbols[key] = expanded.OriginalDefinition
                        }
                    }
                }
            }
        }
        let graph = NullArgumentGraph(compilation, seeds)
        graph.NullableHierarchySeeds.UnionWith(nullableHierarchySeeds)
        graph.WriteSeeds.UnionWith(writeSeeds)
        graph.LiteralPropertyWrites.UnionWith(literalPropertyWrites)
        for entry in symbols {
            graph.Symbols[entry.Key] = entry.Value
        }
        return graph
    }

    // Pass 2: the pure-forwarding edges, built once per compilation, and only
    // when some compilation of the run has a seed. An edge `target <- source`
    // records that `source`, a PARAMETER, hands its value on unchanged to
    // `target` (a parameter, field or property).
    private func EnsureNullArgumentForwarding(graph NullArgumentGraph, graphs List[NullArgumentGraph]) {
        if graph.ForwardingBuilt {
            return
        }
        let owner = graph.Owner
        graph.ForwardingBuilt = true
        let AddElementEdge = func(target ISymbol?, source ISymbol?) {
            if NullArgumentCollectionElementDeclaration(target) is {} targetOriginal &&
                OriginalNullArgumentDeclaration(source) is {} sourceOriginal &&
                IsNullArgumentCollectionElementCandidate(targetOriginal) &&
                IsNullArgumentCandidate(sourceOriginal) {
                let sourceKeys = NullArgumentKeys(sourceOriginal)
                for sourceKey in sourceKeys {
                    graph.Symbols[sourceKey] = sourceOriginal
                }
                for targetKey in NullArgumentCollectionElementKeys(targetOriginal) {
                    graph.Symbols[targetKey] = targetOriginal
                    if !graph.Incoming.TryGetValue(targetKey, out var sources) {
                        sources = List[string]()
                        graph.Incoming[targetKey] = sources
                    }
                    for sourceKey in sourceKeys {
                        if !sources.Contains(sourceKey) {
                            sources.Add(sourceKey)
                        }
                    }
                }
            }
        }
        let AddCollectionElementEdge = func(target ISymbol?, source ISymbol?) {
            if NullArgumentCollectionElementDeclaration(target) is {} targetOriginal &&
                NullArgumentCollectionElementDeclaration(source) is {} sourceOriginal &&
                IsNullArgumentCollectionElementCandidate(targetOriginal) &&
                IsNullArgumentCollectionElementCandidate(sourceOriginal) &&
                IsEmittedByRun(targetOriginal, graphs) &&
                IsEmittedByRun(sourceOriginal, graphs) {
                let sourceKeys = NullArgumentCollectionElementKeys(sourceOriginal)
                for sourceKey in sourceKeys {
                    graph.Symbols[sourceKey] = sourceOriginal
                }
                for targetKey in NullArgumentCollectionElementKeys(targetOriginal) {
                    graph.Symbols[targetKey] = targetOriginal
                    if !graph.Incoming.TryGetValue(targetKey, out var sources) {
                        sources = List[string]()
                        graph.Incoming[targetKey] = sources
                    }
                    for sourceKey in sourceKeys {
                        if !sources.Contains(sourceKey) {
                            sources.Add(sourceKey)
                        }
                        if !graph.Incoming.TryGetValue(sourceKey, out var reverseSources) {
                            reverseSources = List[string]()
                            graph.Incoming[sourceKey] = reverseSources
                        }
                        for targetKey in NullArgumentCollectionElementKeys(targetOriginal) {
                            if !reverseSources.Contains(targetKey) {
                                reverseSources.Add(targetKey)
                            }
                        }
                    }
                }
            }
        }
        let AddParamsElementEdge = func(target ISymbol?, source ISymbol?) {
            if OriginalNullArgumentDeclaration(target) is IParameterSymbol{IsParams: true} targetOriginal &&
                NullArgumentCollectionElementDeclaration(source) is {} sourceOriginal &&
                IsNullArgumentCandidate(targetOriginal) &&
                IsNullArgumentCollectionElementCandidate(sourceOriginal) &&
                IsEmittedByRun(sourceOriginal, graphs) {
                let sourceKeys = NullArgumentCollectionElementKeys(sourceOriginal)
                for sourceKey in sourceKeys {
                    graph.Symbols[sourceKey] = sourceOriginal
                }
                for targetKey in NullArgumentKeys(targetOriginal) {
                    graph.Symbols[targetKey] = targetOriginal
                    if !graph.Incoming.TryGetValue(targetKey, out var sources) {
                        sources = List[string]()
                        graph.Incoming[targetKey] = sources
                    }
                    for sourceKey in sourceKeys {
                        if !sources.Contains(sourceKey) {
                            sources.Add(sourceKey)
                        }
                        if !graph.Incoming.TryGetValue(sourceKey, out var reverseSources) {
                            reverseSources = List[string]()
                            graph.Incoming[sourceKey] = reverseSources
                        }
                        for reverseTarget in NullArgumentKeys(targetOriginal) {
                            if !reverseSources.Contains(reverseTarget) {
                                reverseSources.Add(reverseTarget)
                            }
                        }
                    }
                }
            }
        }
        let AddEdge = func(
            target ISymbol?,
            source ISymbol?,
            paramsElement bool,
            value ExpressionSyntax,
            model SemanticModel
        ) {
            if IsNullGuardDominatedRead(value, model) {
                return
            }
            let targetOriginal = OriginalNullArgumentDeclaration(target)
            let sourceOriginal = OriginalNullArgumentDeclaration(source)
            if targetOriginal is {} targetDeclaration &&
                sourceOriginal is {} sourceDeclaration &&
                targetDeclaration is not ILocalSymbol &&
                sourceDeclaration is not ILocalSymbol &&
                targetDeclaration.DeclaringSyntaxReferences.Length != 0 &&
                sourceDeclaration.DeclaringSyntaxReferences.Length != 0 &&
                SymbolEqualityComparer.Default.Equals(targetDeclaration.ContainingAssembly, owner.Assembly) &&
                SymbolEqualityComparer.Default.Equals(sourceDeclaration.ContainingAssembly, owner.Assembly) &&
                (IsNullArgumentCandidate(targetDeclaration) || IsNullableHierarchyInput(targetDeclaration)) &&
                IsNullArgumentCandidate(sourceDeclaration) &&
                (!(targetDeclaration is IParameterSymbol{IsParams: true}) || paramsElement) &&
                (
                    sourceDeclaration is not IParameterSymbol{IsParams: true} sourceParams ||
                        paramsElement &&
                        targetDeclaration is IParameterSymbol{IsParams: true} targetParams &&
                        SameParamsElement(sourceParams, targetParams)
                ) {
                let sourceKeys = NullArgumentKeys(sourceDeclaration)
                for sourceKey in sourceKeys {
                    graph.Symbols[sourceKey] = sourceDeclaration
                }
                for targetKey in NullArgumentKeys(targetDeclaration) {
                    graph.Symbols[targetKey] = targetDeclaration
                    if !graph.Incoming.TryGetValue(targetKey, out var sources) {
                        sources = List[string]()
                        graph.Incoming[targetKey] = sources
                    }
                    for sourceKey in sourceKeys {
                        if !sources.Contains(sourceKey) {
                            sources.Add(sourceKey)
                        }
                    }
                }
            }
        }
        let AddContainerAliases = func(target ISymbol?, value ExpressionSyntax, model SemanticModel) {
            for (branch, boundary, _) in NullArgumentBranchLeaves(value, model) {
                if boundary {
                    continue
                }
                let source = model.GetSymbolInfo(branch).Symbol
                if target is IParameterSymbol{IsParams: true} {
                    AddParamsElementEdge(target, source)
                } else {
                    AddCollectionElementEdge(target, source)
                }
            }
        }
        for root in TranslationContext.GetEffectiveSyntaxRoots(owner) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(owner, tree)
            for node in TranslationContext.GetEffectiveNodes(root, owner) {
                if node is EqualsValueClauseSyntax equals && equals.Parent is {} declaredOwner {
                    let target = model.GetDeclaredSymbol(declaredOwner)
                    CollectNullArgumentContainerIncoming(target, equals.Value, model, graph, graphs)
                    AddContainerAliases(target, equals.Value, model)
                }
                if node is AssignmentExpressionSyntax store && store.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                    CollectNullArgumentContainerIncoming(
                        model.GetSymbolInfo(store.Left).Symbol,
                        store.Right,
                        model,
                        graph,
                        graphs
                    )
                    AddContainerAliases(model.GetSymbolInfo(store.Left).Symbol, store.Right, model)
                }
                if node is ReturnStatementSyntax{Expression: {} incomingReturn} &&
                    ReturnOwner(node) is {} incomingOwner {
                    CollectNullArgumentContainerIncoming(
                        model.GetDeclaredSymbol(incomingOwner),
                        incomingReturn,
                        model,
                        graph,
                        graphs
                    )
                    AddContainerAliases(model.GetDeclaredSymbol(incomingOwner), incomingReturn, model)
                }
                if node is ArrowExpressionClauseSyntax incomingArrow && incomingArrow.Parent is {} incomingOwner {
                    CollectNullArgumentContainerIncoming(
                        model.GetDeclaredSymbol(incomingOwner),
                        incomingArrow.Expression,
                        model,
                        graph,
                        graphs
                    )
                    AddContainerAliases(model.GetDeclaredSymbol(incomingOwner), incomingArrow.Expression, model)
                }
                if CallArgumentList(node) != nil || node is ElementAccessExpressionSyntax {
                    for incoming in CallArgumentOperations(node, model) {
                        if incoming.Parameter is {} incomingParameter &&
                            incoming.Value.Syntax is ExpressionSyntax incomingValue {
                            // Issue #6725: a normal-form params argument is the parameter's
                            // whole value, so it is container storage like any other parameter.
                            CollectNullArgumentContainerIncoming(
                                incoming.Parameter,
                                incomingValue,
                                model,
                                graph,
                                graphs,
                                normalFormParams: incomingParameter.IsParams &&
                                    incoming.ArgumentKind == ArgumentKind.Explicit
                            )
                            AddContainerAliases(incoming.Parameter, incomingValue, model)
                        }
                    }
                }
                if node is BaseObjectCreationExpressionSyntax creation &&
                    creation.Initializer is {} initializer &&
                    initializer.IsKind(SyntaxKind.CollectionInitializerExpression) &&
                    NullArgumentCollectionStorageTarget(creation, model) is {} collectionTarget {
                    for element in initializer.Expressions {
                        AddElementEdge(
                            collectionTarget,
                            model.GetSymbolInfo(Unwrap(element, unwrapSuppressions: true)).Symbol
                        )
                    }
                }
                if node is AssignmentExpressionSyntax assignment &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    IsForwardedValueShape(assignment.Right) {
                    let target ISymbol? = model.GetSymbolInfo(assignment.Left).Symbol
                    if target is IFieldSymbol or IPropertySymbol or ILocalSymbol {
                        let source = model.GetSymbolInfo(Unwrap(assignment.Right)).Symbol
                        AddEdge(target, source, false, assignment.Right, model)
                        AddCollectionElementEdge(target, source)
                    }
                } else if (node is ReturnStatementSyntax{Expression: {} returned} && IsForwardedValueShape(returned)) {
                    // `return p;` / `return stored;` / `return Other(..);` hands a
                    // value on as the member's result: the result must be as
                    // nullable as what it returns.
                    if ReturnOwner(node) is {} declaration && model.GetDeclaredSymbol(declaration) is {} member {
                        let source = model.GetSymbolInfo(Unwrap(returned)).Symbol
                        AddEdge(member, source, false, returned, model)
                        AddCollectionElementEdge(member, source)
                    }
                } else if (node is ArrowExpressionClauseSyntax arrow && IsForwardedValueShape(arrow.Expression)) {
                    if arrow.Parent is {} arrowOwner &&
                        (
                            arrowOwner is MethodDeclarationSyntax ||
                                arrowOwner is PropertyDeclarationSyntax ||
                                arrowOwner is IndexerDeclarationSyntax ||
                                arrowOwner is AccessorDeclarationSyntax
                        ) &&
                        model.GetDeclaredSymbol(arrowOwner) is {} member {
                        let source = model.GetSymbolInfo(Unwrap(arrow.Expression)).Symbol
                        AddEdge(member, source, false, arrow.Expression, model)
                        AddCollectionElementEdge(member, source)
                    }
                } else if NullArgumentList(node) is {} list &&
                    list.Arguments.Any(
                        (a ArgumentSyntax) -> a.RefKindKeyword.IsKind(SyntaxKind.None) &&
                            ReadsEnclosingParameterByName(a.Expression)
                    ) {
                    for argument in CallArgumentOperations(node, model) {
                        if argument.Parameter is {} parameter &&
                            argument.Value?.Syntax is ExpressionSyntax value &&
                            ReadsEnclosingParameterByName(value) {
                            let source = model.GetSymbolInfo(Unwrap(value)).Symbol
                            AddEdge(
                                parameter,
                                source,
                                source is IParameterSymbol{IsParams: true} sourceParams &&
                                    parameter.IsParams &&
                                    SameParamsElement(sourceParams, parameter),
                                value,
                                model
                            )
                        }
                    }
                    for argument in list.Arguments {
                        if ReadsEnclosingParameterByName(argument.Expression) &&
                            ExpandedParamsParameter(argument, model) is {} expanded {
                            AddEdge(
                                expanded,
                                model.GetSymbolInfo(Unwrap(argument.Expression)).Symbol,
                                true,
                                argument.Expression,
                                model
                            )
                        }
                    }
                }
                // `p.Ignore()` on a reduced extension has no argument to inspect:
                // the receiver is the unreduced method's `this` parameter.
                if CallArgumentList(node) != nil {
                    for argument in CallArgumentOperations(node, model) {
                        if argument.ArgumentKind == ArgumentKind.Explicit &&
                            argument.Parameter is {} parameter &&
                            argument.Value?.Syntax is ExpressionSyntax value {
                            let source = model.GetSymbolInfo(Unwrap(value, unwrapSuppressions: true)).Symbol
                            if parameter is IParameterSymbol{IsParams: true} {
                                AddParamsElementEdge(parameter, source)
                            } else {
                                AddCollectionElementEdge(parameter, source)
                            }
                        }
                    }
                }
                if node is InvocationExpressionSyntax{
                    Expression: MemberAccessExpressionSyntax{Expression: {} receiver}
                } invocation &&
                    ReadsEnclosingParameterByName(receiver) &&
                    model.GetSymbolInfo(invocation).Symbol is IMethodSymbol{ReducedFrom: {} unreduced} &&
                    unreduced.Parameters.Length > 0 {
                    AddEdge(
                        unreduced.Parameters[0],
                        model.GetSymbolInfo(Unwrap(receiver)).Symbol,
                        false,
                        receiver,
                        model
                    )
                }
            }
        }
    }

    // The shapes whose value is a symbol read rather than a computation: a
    // parameter, field or property read, or the result of a call. Used only at
    // an assignment's right side and a method's returned value, where the lookup
    // is cheap and the candidate guards decide.
    private func IsForwardedValueShape(expression ExpressionSyntax) bool -> Unwrap(
        expression
    ) is IdentifierNameSyntax or
        MemberAccessExpressionSyntax or
        InvocationExpressionSyntax

    // The member declaration whose body directly contains the `return` `node`:
    // a method, or an accessor (whose symbol normalizes to its property).
    private func ReturnOwner(node SyntaxNode) SyntaxNode? {
        let function = node
            .Ancestors()
            .FirstOrDefault(
                (n SyntaxNode) -> n is BaseMethodDeclarationSyntax ||
                    n is AccessorDeclarationSyntax ||
                    n is LocalFunctionStatementSyntax ||
                    n is AnonymousFunctionExpressionSyntax
            )
        return if function is MethodDeclarationSyntax || function is AccessorDeclarationSyntax {
            function
        } else {
            default(SyntaxNode?)
        }
    }

    // The method declaration whose body directly contains `node`: not a lambda
    // or a local function nested in it, whose `return` is not the method's.
    private func EnclosingNamedMethod(node SyntaxNode) MethodDeclarationSyntax? {
        let function = node
            .Ancestors()
            .FirstOrDefault(
                (n SyntaxNode) -> n is BaseMethodDeclarationSyntax ||
                    n is LocalFunctionStatementSyntax ||
                    n is AnonymousFunctionExpressionSyntax
            )
        return function as MethodDeclarationSyntax
    }

    // Value forwarding retains suppressions. Ref initializers unwrap them to identify the shared storage.
    private func Unwrap(expression ExpressionSyntax, unwrapSuppressions bool = false) ExpressionSyntax {
        var current = expression
        while true {
            if current is ParenthesizedExpressionSyntax parenthesized {
                current = parenthesized.Expression
            } else if unwrapSuppressions &&
                current is PostfixUnaryExpressionSyntax suppress &&
                suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                current = suppress.Operand
            } else {
                return current
            }
        }
    }

    // An identity or widening reference conversion cannot make a non-null value nil.
    // Quoted code is excluded: a cast would replace the TypeAs node of the tree.
    internal func IsNonNullReferenceAsConversion(expression BinaryExpressionSyntax, model SemanticModel) bool {
        let operand = Unwrap(expression.Left, unwrapSuppressions: true)
        let source = TranslationContext.GetRawCSharpExpressionType(model, operand, RawRoslynTypeReason.PrePassAnalysis)
        let target = TranslationContext.GetRawCSharpExpressionType(
            model,
            expression.Right,
            RawRoslynTypeReason.PrePassAnalysis
        )
        if source is not{IsReferenceType: true} || target is not{IsReferenceType: true} {
            return false
        }
        let conversion = model.Compilation.ClassifyConversion(source, target)
        return conversion.IsImplicit &&
            (conversion.IsReference || conversion.IsIdentity) &&
            (operand is BaseObjectCreationExpressionSyntax || TranslationContext.IsFlowNonNull(model, operand)) &&
            !IsQuotedCode(expression, model)
    }

    private func IsQuotedCode(node SyntaxNode, model SemanticModel) bool {
        var inQuery = false
        for ancestor in node.Ancestors() {
            if ancestor is AnonymousFunctionExpressionSyntax lambda &&
                CSharpTypeMapper.IsExpressionTreeType(
                    TranslationContext.GetRawCSharpConvertedType(model, lambda, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return true
            }
            inQuery = inQuery || ancestor is QueryExpressionSyntax
        }
        if !inQuery {
            return false
        }
        // Roslyn represents quoted query selectors as implicit anonymous functions.
        for var operation = model.GetOperation(node); operation != nil; operation = operation?.Parent {
            if operation is IAnonymousFunctionOperation &&
                operation.Parent is IConversionOperation conversion &&
                CSharpTypeMapper.IsExpressionTreeType(
                    TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return true
            }
        }
        return false
    }

    // Syntactic prefilter for a forwarding edge: a bare identifier that names a
    // parameter of the enclosing method or constructor. The semantic check that
    // follows decides; this only keeps the semantic model off other nodes.
    private func ReadsEnclosingParameterByName(expression ExpressionSyntax) bool {
        if Unwrap(expression) is not IdentifierNameSyntax name {
            return false
        }
        // The implicit `value` of a `set` / `init` accessor.
        if name.Identifier.ValueText == "value" &&
            name.Ancestors().OfType[AccessorDeclarationSyntax]().FirstOrDefault() is {} accessor &&
            (accessor.Keyword.IsKind(SyntaxKind.SetKeyword) || accessor.Keyword.IsKind(SyntaxKind.InitKeyword)) {
            return true
        }
        let method = name.Ancestors().OfType[BaseMethodDeclarationSyntax]().FirstOrDefault()
        return method
            ?.ParameterList
            .Parameters
            .Any((p ParameterSyntax) -> p.Identifier.ValueText == name.Identifier.ValueText) ??
            false
    }

    // Issue #3848 (family B): every generated ARRAY-typed member of
    // `compilation` that some source writes an array-shaped literal with a
    // maybe-null ELEMENT into. Keyed and cached exactly like `NullTargets`.
    private func NullArrayElementTargets(compilation CSharpCompilation?) HashSet[string] -> NullElementTargets.GetValue(
        compilation!!,
        ComputeNullArrayElementTargets
    )

    private func ComputeNullArrayElementTargets(compilation Compilation) HashSet[string] {
        let targets = HashSet[string](StringComparer.Ordinal)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            var model SemanticModel? = nil
            for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                let Model = func() SemanticModel {
                    return (
                        if model == nil {
                            (model = TranslationContext.GetEffectiveSemanticModel(compilation, tree))
                        } else {
                            model
                        }
                    )!!
                }
                // The same two node shapes `ComputeNullAssignmentTargets`
                // collects — `x.Member = […]`, which is also the
                // object-initializer member `new T { Member = […] }`, and a
                // field/property initializer. Only the granularity of the
                // evidence read out of them differs.
                let write(Target ISymbol?, Value ExpressionSyntax?) = switch node {
                    case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                        SyntaxKind.SimpleAssignmentExpression
                    ): (Model().GetSymbolInfo(assignment.Left).Symbol, assignment.Right)
                    case EqualsValueClauseSyntax{
                        Parent: VariableDeclaratorSyntax or PropertyDeclarationSyntax
                    } initializer: (Model().GetDeclaredSymbol(initializer.Parent!!), initializer.Value)
                    default: (nil, nil)
                }
                if (write.Target is IFieldSymbol or IPropertySymbol) &&
                    IsEvidenceDecidedGeneratedDeclaration(write.Target) &&
                    HasPromotableArrayElement(write.Target) &&
                    write.Target!!.OriginalDefinition.GetDocumentationCommentId() is {} id &&
                    !targets.Contains(id) {
                    for element in ArrayLiteralElements(write.Value) {
                        if WritesNull(Model(), element) {
                            targets.Add(id)
                            break
                        }
                    }
                }
            }
        }
        return targets
    }

    // The element expressions of an array-shaped literal: a C# 12 collection
    // expression, or an explicit/implicit array creation carrying an
    // initializer. Nested initializers (a rectangular or jagged literal) are
    // flattened to their leaves. A SPREAD element contributes nothing — its
    // elements are not visible here, so it is no evidence either way.
    // Anything that is not one of those shapes yields no elements at all,
    // which is what keeps this evidence to writes whose element values this
    // translator can actually see.
    private func ArrayLiteralElements(value ExpressionSyntax?) sequence[ExpressionSyntax] {
        switch value {
            case parenthesized is ParenthesizedExpressionSyntax {
                for element in ArrayLiteralElements(parenthesized.Expression) {
                    yield element
                }
            }
            case collection is CollectionExpressionSyntax {
                for element in collection.Elements {
                    if element is ExpressionElementSyntax expression {
                        yield expression.Expression
                    }
                }
            }
            case ArrayCreationExpressionSyntax{Initializer: {} explicitInitializer} {
                for element in InitializerLeaves(explicitInitializer) {
                    yield element
                }
            }
            case implicitCreation is ImplicitArrayCreationExpressionSyntax {
                for element in InitializerLeaves(implicitCreation.Initializer) {
                    yield element
                }
            }
        }
    }

    private func InitializerLeaves(initializer InitializerExpressionSyntax) sequence[ExpressionSyntax] {
        for element in initializer.Expressions {
            if element is InitializerExpressionSyntax nested {
                for leaf in InitializerLeaves(nested) {
                    yield leaf
                }
            } else {
                yield element
            }
        }
    }

    // An array of an unannotated REFERENCE element type: the only shape whose
    // element slot there is anything to widen. A value-typed element never
    // receives a null, and an already-`T?` element already renders nullable.
    private func IsPromotableArrayElement(type ITypeSymbol) bool -> type is IArrayTypeSymbol{
        ElementType: {IsReferenceType: true} element
    } &&
        !NullabilityImportAdapter.IsDeclaredNullable(element)

    // Issue #3848: the pure-forwarding closure for one compilation, keyed like
    // `NullTargets` above so it is computed at most once per compilation.
    private func ForwardingPromotions(compilation CSharpCompilation?) HashSet[string] -> ForwardedTargets.GetValue(
        compilation!!,
        ComputeForwardingPromotions
    )

    // Issue #3848: the closure described on `IsPromotedByPureForwarding`.
    //
    // Two node populations are collected once, then relaxed to a fixed point
    // bounded by `MaxForwardingHops`:
    //   * candidate FORWARDERS — methods that satisfy clauses 1-5 of the rule,
    //     paired with their own exit expressions;
    //   * candidate generated SINKS — writes into a declaration that
    //     `IsEvidenceDecidedGeneratedDeclaration` accepts, paired with the
    //     written expression.
    // Each round admits a forwarder whose every exit is now a pure forward, and
    // a generated sink whose written value is now a pure forward. The seed is
    // never computed here: it is `IsGeneratedDeclarationAssignedNull`, so every
    // member of the closure traces back to generated code the C# compiler
    // stopped checking.
    private func ComputeForwardingPromotions(compilation Compilation) HashSet[string] {
        let promoted = HashSet[string](StringComparer.Ordinal)
        if compilation is not CSharpCompilation csharp {
            return promoted
        }
        let forwarders = List[(Model SemanticModel, Id string, Exits IReadOnlyList[ExpressionSyntax])]()
        let sinks = List[(Model SemanticModel, Id string, Value ExpressionSyntax?)]()
        for root in TranslationContext.GetEffectiveSyntaxRoots(csharp) {
            let tree = root.SyntaxTree
            var model SemanticModel? = nil
            for node in TranslationContext.GetEffectiveNodes(root, csharp) {
                let Model = func() SemanticModel {
                    return (
                        if model == nil {
                            (model = TranslationContext.GetEffectiveSemanticModel(csharp, tree))
                        } else {
                            model
                        }
                    )!!
                }
                if node is MethodDeclarationSyntax method {
                    CollectForwarderCandidate(Model(), method, forwarders)
                    continue
                }
                // A generated STORAGE sink: an assignment (which is also the
                // object-initializer member shape, `Location { Uri = … }`) or a
                // field/property initializer.
                //
                // Deliberately fields and properties ONLY. A method's return
                // position is already covered, and covered more strictly, by
                // the forwarder path above — which requires EVERY exit to
                // forward and requires the method to own its signature. Letting
                // a `return`/arrow body in here as well would promote members
                // whose G# signature this translator does not actually repaint,
                // and the analysis and the emitted code would disagree: the
                // generated `public static implicit operator DocumentUri(string
                // value) => From(value)` is exactly that — a
                // ConversionOperatorDeclaration, whose G# `func operator
                // implicit(value string) DocumentUri` keeps its conversion
                // contract. Calling it promoted dropped the `!!` its return
                // still needed and produced GS0155 in migrated
                // `Protocol/Models.gs`.
                let target ISymbol? = switch node {
                    case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                        SyntaxKind.SimpleAssignmentExpression
                    ): Model()
                        .GetSymbolInfo(assignment.Left)
                        .Symbol
                    case EqualsValueClauseSyntax{
                        Parent: VariableDeclaratorSyntax or PropertyDeclarationSyntax
                    } initializer: Model().GetDeclaredSymbol(initializer.Parent!!)
                    default: default(ISymbol?)
                }
                if (target is IFieldSymbol || target is IPropertySymbol) &&
                    IsEvidenceDecidedGeneratedDeclaration(target) &&
                    target!!.OriginalDefinition.GetDocumentationCommentId() is {} sinkId {
                    let value ExpressionSyntax? = switch node {
                        case assignment is AssignmentExpressionSyntax: assignment.Right
                        case initializer is EqualsValueClauseSyntax: initializer.Value
                        default: default(ExpressionSyntax?)
                    }
                    if value != nil {
                        sinks.Add((Model(), sinkId, value))
                    }
                }
            }
        }
        for var hop = 0; hop < MaxForwardingHops; hop++ {
            // Each round is evaluated against a SNAPSHOT of the previous round's
            // result, never against the set being built. Without that, a chain
            // whose links happen to be visited in order collapses into a single
            // round and the hop bound measures nothing — and worse, the answer
            // would depend on syntax-tree and declaration ORDER, which a
            // translation that must be identical in every project cannot afford.
            let settled = HashSet[string](promoted, StringComparer.Ordinal)
            var changed = false
            for (model, id, exits) in forwarders {
                if !settled.Contains(id) &&
                    exits.All((exit ExpressionSyntax) -> IsPureForwardOfPromoted(csharp, model, exit, settled)) {
                    changed |= promoted.Add(id)
                }
            }
            for (model, id, value) in sinks {
                if !settled.Contains(id) && IsPureForwardOfPromoted(csharp, model, value!!, settled) {
                    changed |= promoted.Add(id)
                }
            }
            if !changed {
                break
            }
        }
        return promoted
    }

    // Clauses 1-5 of the rule: whether `method` is even eligible to be a pure
    // forwarder, and if so what its own exit expressions are. Clause 6 (are
    // those exits actually forwards?) is re-evaluated every hop and lives in
    // `IsPureForwardOfPromoted`.
    private func CollectForwarderCandidate(
        model SemanticModel,
        method MethodDeclarationSyntax,
        forwarders List[(Model SemanticModel, Id string, Exits IReadOnlyList[ExpressionSyntax])]
    ) {
        if model.GetDeclaredSymbol(method) is not IMethodSymbol symbol ||
            symbol.ReturnsVoid ||
            symbol.ReturnsByRef ||
            symbol.ReturnsByRefReadonly ||
            symbol.IsAsync ||
            TranslationContext.GetRawCSharpReturnType(symbol, RawRoslynTypeReason.PrePassAnalysis) is not{
                IsReferenceType: true
            } ||
            NullabilityImportAdapter.IsDeclaredNullable(
                TranslationContext.GetRawCSharpReturnType(symbol, RawRoslynTypeReason.PrePassAnalysis)
            ) ||
            IsSignatureFixedByAnotherDeclaration(symbol) ||
            symbol.OriginalDefinition.GetDocumentationCommentId() is not{} id {
            return
        }
        let exits = List[ExpressionSyntax]()
        if method.ExpressionBody is {Expression: {} arrow} {
            exits.Add(arrow)
        } else if method.Body is {} body {
            for node in body.DescendantNodes() {
                // A `yield` makes the declared type an enumerable of the
                // yielded values, not the type of anything forwarded.
                if node is YieldStatementSyntax {
                    return
                }
                if node is ReturnStatementSyntax{Expression: {} returned} && !IsInsideNestedBody(returned, body) {
                    exits.Add(returned)
                }
            }
        }
        if exits.Count > 0 {
            forwarders.Add((model, id, exits))
        }
    }

    // Whether `node` sits inside a lambda / anonymous method / local function
    // nested in `body`: such a `return` belongs to that nested body, not to the
    // method being tested.
    private func IsInsideNestedBody(node SyntaxNode, body SyntaxNode) bool {
        for var current SyntaxNode? = node.Parent; current != nil && current != body; current = current!!.Parent {
            if current is AnonymousFunctionExpressionSyntax || current is LocalFunctionStatementSyntax {
                return true
            }
        }
        return false
    }

    // Clause 6: `expression` hands an already-promoted value straight on. Only
    // a direct call or a direct field/property read qualifies — deliberately
    // NOT a local or parameter read (a different slot), a conditional or switch
    // (an arm may substitute a value), `??` (which REMOVES the null), or any
    // other operation.
    private func IsPureForwardOfPromoted(
        compilation CSharpCompilation,
        model SemanticModel,
        expression ExpressionSyntax,
        promoted HashSet[string]
    ) bool {
        var expression = expression
        while expression is ParenthesizedExpressionSyntax parenthesized {
            expression = parenthesized.Expression
        }
        if !(
            (
                expression is InvocationExpressionSyntax ||
                    expression is IdentifierNameSyntax ||
                    expression is MemberAccessExpressionSyntax
            )
        ) {
            return false
        }
        let source ISymbol? = model.GetSymbolInfo(expression).Symbol
        if !((source is IMethodSymbol || source is IPropertySymbol || source is IFieldSymbol)) ||
            source!!.OriginalDefinition.GetDocumentationCommentId() is not{} id {
            return false
        }
        // The seed — direct generated null evidence — or a promotion an earlier
        // hop already established. Siblings are deliberately not consulted
        // here: this closure is per-compilation and the run unions the results
        // in `IsPromotedByPureForwarding`.
        return promoted.Contains(id) || IsGeneratedDeclarationAssignedNull(compilation, source, nil)
    }

    // Issue #3851: the write evidence, widened from "the source spells `null`"
    // to "the C# compiler's own flow analysis says this value MAY be null".
    //
    // A declaration in an `<auto-generated/>` file is OBLIVIOUS — verified
    // empirically: an `<auto-generated/>` `class Node { public Node Parent
    // { get; set; } }` swallows the CS8601 for `new Node { Parent = maybeNull }`
    // written in a hand-authored, nullable-ENABLED file, while the identical
    // pair without the header reports it. So the writes that contradict a
    // generated declaration's annotation are not confined to literal `null`;
    // any maybe-null value flows in silently, which is exactly how migrated
    // `LspServer.pendingWorkspaceRootPath` (`request?.RootPath ?? …`) and
    // `SelectionRange.Parent` (a `SelectionRange?` local) reached gsc as
    // non-null declarations carrying a use-site `!!` that then threw at run
    // time on the null the C# quietly accepted.
    //
    // Flow state, not the taint fixpoint #3676 rejected: it is per-write,
    // computed by Roslyn itself, and is precisely the condition under which the
    // compiler WOULD have warned had the suppression not silenced it. In a
    // nullable-oblivious compilation Roslyn reports `FlowState.None`, so this
    // adds nothing there and #2113's analysis stays in charge.
    private func WritesNull(model SemanticModel, expression ExpressionSyntax?) bool -> WritesNull(expression) ||
        (expression != nil && TranslationContext.IsFlowMaybeNull(model, expression))

    // `null`, `default`, or either reachable through parentheses or a branch of
    // a conditional / switch expression — all of which make null one of the
    // values the C# actually writes into the target.
    private func WritesNull(expression ExpressionSyntax?) bool -> switch expression {
        case nil: false
        case parenthesized is ParenthesizedExpressionSyntax: WritesNull(parenthesized.Expression)
        case conditional is ConditionalExpressionSyntax: WritesNull(conditional.WhenTrue) ||
            WritesNull(conditional.WhenFalse)
        case switched is SwitchExpressionSyntax: switched.Arms.Any(
            (arm SwitchExpressionArmSyntax) -> WritesNull(arm.Expression)
        )
        case _ is DefaultExpressionSyntax: true
        case literal is LiteralExpressionSyntax: literal.IsKind(SyntaxKind.NullLiteralExpression) ||
            literal.IsKind(SyntaxKind.DefaultLiteralExpression)
        default: false
    }

    // The declaration a `return`/arrow body belongs to: the method itself, or
    // the property behind a getter rather than the synthesized accessor.
    private func OwningMember(symbol ISymbol?) ISymbol? {
        if symbol is IMethodSymbol method &&
            method.MethodKind == MethodKind.PropertyGet &&
            method.AssociatedSymbol is {} property {
            return property
        }
        return symbol
    }

    private func ContainingExecutableMember(symbol ISymbol?) ISymbol? {
        var current = symbol
        while current is ILocalSymbol or IParameterSymbol or IMethodSymbol{MethodKind: MethodKind.AnonymousFunction} {
            current = current?.ContainingSymbol
        }
        return OwningMember(current)
    }

    private func IsWithinExecutableMember(symbol ISymbol?, member ISymbol?) bool {
        if symbol == nil || member == nil {
            return false
        }
        var current = ContainingExecutableMember(symbol)
        while current != nil {
            if SymbolEqualityComparer.Default.Equals(current, member) {
                return true
            }
            if current is IMethodSymbol{MethodKind: MethodKind.LocalFunction} localFunction {
                current = OwningMember(localFunction.ContainingSymbol)
            } else {
                break
            }
        }
        return false
    }

    private func IsCrossMemberSubstitutablePosition(
        endpoint ISymbol?,
        endpointPath string,
        other ISymbol?,
        valuePosition bool = false
    ) bool {
        if endpoint is not(IMethodSymbol or IParameterSymbol) ||
            !TryGetMethodTypeParameterPosition(
                endpoint,
                endpointPath,
                out var parameter,
                out var isNestedLeaf,
                valuePosition
            ) {
            return false
        }
        if !isNestedLeaf && CSharpTypeMapper.TypeParameterForbidsNullableReferenceArgument(parameter!!) {
            return false
        }
        let owner = ContainingExecutableMember(endpoint)
        let declaringMethod = parameter!!.DeclaringMethod?.OriginalDefinition
        if owner == nil ||
            declaringMethod == nil ||
            !SymbolEqualityComparer.Default.Equals(owner, owner.OriginalDefinition) {
            return true
        }
        return !IsWithinExecutableMember(owner, declaringMethod) || !IsWithinExecutableMember(other, declaringMethod)
    }

    // Every declaration whose `[AllowNull]` binds `symbol`'s write contract:
    // the symbol itself, a property setter's `value` parameter, and the base or
    // interface declaration an inherited signature comes from.
    private func AllowNullContractSites(symbol ISymbol) sequence[ISymbol] {
        switch symbol {
            case property is IPropertySymbol {
                yield property
                if property.SetMethod is {Parameters: {Length: > 0}} setter {
                    yield setter.Parameters[0]
                }
                for inherited in InheritedDeclarations(property) {
                    yield inherited
                    if inherited is IPropertySymbol{SetMethod: {Parameters: {Length: > 0}}} inheritedProperty {
                        yield inheritedProperty.SetMethod!!.Parameters[0]
                    }
                }
            }
            case parameter is IParameterSymbol {
                yield parameter
                if parameter.ContainingSymbol is IMethodSymbol owner {
                    for inherited in InheritedDeclarations(owner) {
                        // Issue #3804: `>= 0` as well as `<`, defensively. A
                        // `this` parameter (Ordinal -1) cannot reach here
                        // today — HasAllowNullWriteContract's
                        // DeclaringSyntaxReferences gate turns it away first,
                        // which is precisely the gate HasNullDataRowArgument
                        // applied to the METHOD rather than the parameter, and
                        // that is how the #3804 crash got in. An ordinal
                        // bounded on one side only is the bug shape; bound it
                        // on both.
                        if inherited is IMethodSymbol inheritedMethod &&
                            parameter.Ordinal >= 0 &&
                            parameter.Ordinal < inheritedMethod.Parameters.Length {
                            yield inheritedMethod.Parameters[parameter.Ordinal]
                        }
                    }
                }
            }
            case field is IFieldSymbol {
                yield field
            }
        }
    }

    internal func HasFixedImportedGetterContract(compilation CSharpCompilation, property IPropertySymbol) bool {
        for inherited in InheritedDeclarations(property) {
            if inherited is IPropertySymbol contract &&
                !SymbolEqualityComparer.Default.Equals(compilation.Assembly, contract.ContainingAssembly) &&
                !TryGetSourceMember(compilation, contract, out _, out _) &&
                !IsImportedStatedNullablePosition(contract, compilation) {
                return true
            }
        }
        return false
    }

    // The base-class overrides and interface members `member` inherits its
    // signature from.
    private func InheritedDeclarations(member ISymbol?) sequence[ISymbol] {
        for var current ISymbol? = OverriddenDeclaration(member);
            current != nil;
            current = OverriddenDeclaration(current) {
            yield current
        }
        for explicitImplementation in ExplicitImplementations(member) {
            yield explicitImplementation
        }
        let containing INamedTypeSymbol? = member!!.ContainingType
        if containing == nil {
            yield break
        }
        for contract in containing.AllInterfaces {
            for candidate in contract.GetMembers(member!!.Name) {
                if SymbolEqualityComparer.Default.Equals(
                    containing.FindImplementationForInterfaceMember(candidate),
                    member
                ) {
                    yield candidate
                }
            }
        }
    }

    private func OverriddenDeclaration(member ISymbol?) ISymbol? -> switch member {
        case method is IMethodSymbol: (method.OverriddenMethod as ISymbol)
        case property is IPropertySymbol: (property.OverriddenProperty as ISymbol)
        default: nil
    }

    private func ExplicitImplementations(member ISymbol?) IEnumerable[ISymbol] -> switch member {
        case method is IMethodSymbol: method.ExplicitInterfaceImplementations
        case property is IPropertySymbol: property.ExplicitInterfaceImplementations
        default: Enumerable.Empty[ISymbol]()
    }

    private func CarriesAllowNull(symbol ISymbol?) bool {
        // A metadata base declaration is already emitted as plain `T`, so an
        // `[AllowNull]` there must not repaint a source override that has to
        // keep matching it.
        let declaring ISymbol? = if symbol is IParameterSymbol parameter { parameter.ContainingSymbol } else { symbol }
        if declaring == nil || declaring.DeclaringSyntaxReferences.Length == 0 {
            return false
        }
        for attribute in symbol!!.GetAttributes() {
            if attribute.AttributeClass?.Name == AllowNullAttributeName {
                return true
            }
        }
        return false
    }

    // Whether the member owning `symbol`'s type position inherits that position
    // from a base class or interface declaration, so its nullability is not the
    // member's own to restate. Covers the member itself and — since a parameter
    // list is matched as a whole — every parameter of such a member.
    private func IsSignatureFixedByAnotherDeclaration(symbol ISymbol?) bool {
        let member ISymbol? = if symbol is IParameterSymbol parameter { parameter.ContainingSymbol } else { symbol }
        return switch member {
            case method is IMethodSymbol: method.IsOverride ||
                method.ExplicitInterfaceImplementations.Length > 0 ||
                ImplementsInterfaceMember(method)
            case property is IPropertySymbol: property.IsOverride ||
                property.ExplicitInterfaceImplementations.Length > 0 ||
                ImplementsInterfaceMember(property)
            default: false
        }
    }

    // Whether `member` implicitly implements an interface member of its
    // containing type (the explicit form is tested directly by the caller).
    private func ImplementsInterfaceMember(member ISymbol) bool {
        let containing INamedTypeSymbol? = member.ContainingType
        if containing == nil {
            return false
        }
        for contract in containing.AllInterfaces {
            for candidate in contract.GetMembers(member.Name) {
                if SymbolEqualityComparer.Default.Equals(
                    containing.FindImplementationForInterfaceMember(candidate),
                    member
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func Compute(compilation Compilation) TaintResult {
        let computeCount = ComputeCounts.GetOrCreateValue(compilation)
        lock computeCount {
            computeCount.Value += 1
        }
        let tainted = HashSet[ISymbol](SymbolEqualityComparer.Default)
        var tupleTainted = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
        // Transitive edges: (target <- source). If `source` is tainted then
        // `target` becomes tainted. Both are canonicalized declaration symbols
        // (field/property/parameter/local for a value target; method for a
        // return target; field/property/parameter/local/method for a source).
        let edges = List[(Target ISymbol, Source ISymbol)]()
        let tupleEdges = List[(Target TupleElementKey, Source TupleElementKey)]()
        let tupleContractEdges = List[(Target TupleElementKey, Source TupleElementKey)]()
        let tupleScalarEdges = List[(Target TupleElementKey, Source ISymbol)]()
        let scalarTupleEdges = List[(Target ISymbol, Source TupleElementKey)]()
        let delegateReturnEdges = List[(Target ISymbol, Source ISymbol)]()
        let paramsElementTainted = HashSet[string](StringComparer.Ordinal)
        let paramsElementEdges = List[(Target string, Source ISymbol)]()
        let constructedTypes = HashSet[INamedTypeSymbol](SymbolEqualityComparer.Default)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                if node is GenericNameSyntax generic &&
                    TranslationContext.GetRawCSharpExpressionType(
                        model,
                        generic,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is INamedTypeSymbol constructed {
                    constructedTypes.Add(constructed)
                }
                SeedDirectTaint(node, model, tainted)
                CollectEdges(node, model, tainted, edges, scalarTupleEdges, paramsElementTainted, paramsElementEdges)
            }
            // Method / accessor / local-function RETURN taint: a `return null`,
            // `return default`, or `return <nullable-expr>` path taints the
            // enclosing member's return symbol; a non-directly-null `return`
            // records a transitive edge from the return symbol to the returned
            // value's source.
            SeedReturnTaint(root, model, tainted, edges, scalarTupleEdges)
            CollectTupleFlows(
                root,
                model,
                tainted,
                edges,
                tupleTainted,
                tupleEdges,
                tupleScalarEdges,
                scalarTupleEdges,
                tupleContractEdges
            )
            CollectDelegateReturnContractEdges(
                compilation,
                root,
                model,
                tainted,
                edges,
                delegateReturnEdges,
                tupleTainted,
                tupleContractEdges
            )
        }
        // Issue #3060: EF entity properties are promoted by policy rather than
        // syntax evidence, so seed them before contract edges synchronize
        // interface and implementation nullability.
        SeedEfEntityPropertyTaint(compilation, tainted)
        // Issue #2285: an interface member and every member that implements it
        // (across the whole compilation) must reach the SAME tainted-ness, so
        // cs2gs never promotes one endpoint (e.g. a record's primary-ctor
        // parameter) to `T?` while leaving the other (the interface property it
        // satisfies) non-null `T` — see <see cref="CollectInterfaceImplementationEdges"/>.
        CollectInterfaceImplementationEdges(compilation, edges)
        CollectOverrideContractEdges(compilation, edges)
        CollectTupleContractEdges(compilation, tupleTainted, tupleContractEdges)
        CollectConstructedTupleContractEdges(compilation, constructedTypes, tupleTainted, tupleContractEdges)
        CollectRefArrayAliasEdges(compilation, tainted, edges, scalarTupleEdges)
        // A signature component shares one contract, even when only one
        // implementation inherits a fixed non-null metadata position.
        let fixedTupleContracts = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
        let CanPromote = func(key TupleElementKey) bool {
            return !fixedTupleContracts.Contains(key) &&
                CanPromoteTuplePosition(compilation, key.ContractSymbol, key.ContractPath)
        }
        let IsSubstitutable = func(key TupleElementKey) bool {
            let (owner, path) = ProjectTupleContractPosition(key.ContractSymbol, key.ContractPath)
            return TuplePositionType(Canonical(owner), path) is not{IsReferenceType: true} ||
                IsSubstitutableMethodPosition(key.ContractSymbol, key.ContractPath)
        }
        let FreezeNonNullableContract = func(key TupleElementKey) {
            if IsSubstitutable(key) {
                return
            }
            if TuplePositionType(key.ContractSymbol, key.ContractPath) is {IsReferenceType: true} &&
                !TupleContractPositionAcceptsNil(compilation, key.ContractSymbol, key.ContractPath) &&
                !CanPromoteTuplePosition(compilation, key.ContractSymbol, key.ContractPath) {
                fixedTupleContracts.Add(key)
            }
        }
        for (target, source) in tupleContractEdges {
            FreezeNonNullableContract(target)
            FreezeNonNullableContract(source)
        }
        var contractsChanged bool
        do {
            contractsChanged = false
            for (target, source) in tupleContractEdges {
                if !IsSubstitutable(target) &&
                    !IsDeclaredNullablePosition(TuplePositionType(target.ContractSymbol, target.ContractPath)) &&
                    fixedTupleContracts.Contains(source) &&
                    fixedTupleContracts.Add(target) {
                    contractsChanged = true
                }
            }
        } while contractsChanged
        tupleEdges.AddRange(tupleContractEdges)
        // Filter each declaration's seeds before sharing projected type-argument evidence.
        let CanPromoteScalar = func(symbol ISymbol?) bool {
            return symbol != nil && !fixedTupleContracts.Contains(TupleElementKey(symbol, string.Empty))
        }
        tainted.RemoveWhere((symbol ISymbol) -> !CanPromoteScalar(symbol))
        edges.RemoveAll((edge(Target ISymbol, Source ISymbol)) -> !CanPromoteScalar(edge.Target))
        scalarTupleEdges.RemoveAll((edge(Target ISymbol, Source TupleElementKey)) -> !CanPromoteScalar(edge.Target))
        tupleTainted.RemoveWhere((key TupleElementKey) -> !CanPromote(key))
        tupleTainted = HashSet[TupleElementKey](tupleTainted, TupleElementKeyComparer.Instance)
        tupleEdges.RemoveAll((edge(Target TupleElementKey, Source TupleElementKey)) -> !CanPromote(edge.Target))
        tupleScalarEdges.RemoveAll((edge(Target TupleElementKey, Source ISymbol)) -> !CanPromote(edge.Target))
        // Fixpoint: propagate taint along the edge set until it stabilizes.
        var changed = true
        while changed {
            changed = false
            for (target, source) in edges {
                if !tainted.Contains(target) && tainted.Contains(source) {
                    tainted.Add(target)
                    changed = true
                }
            }
            for (target, source) in tupleScalarEdges {
                if !tupleTainted.Contains(target) && tainted.Contains(source) {
                    tupleTainted.Add(target)
                    changed = true
                }
            }
            for (target, source) in scalarTupleEdges {
                if !tainted.Contains(target) && tupleTainted.Contains(source) && CanPromote(source) {
                    tainted.Add(target)
                    changed = true
                }
            }
            for (target, source) in tupleEdges {
                if !tupleTainted.Contains(target) && tupleTainted.Contains(source) && CanPromote(source) {
                    tupleTainted.Add(target)
                    changed = true
                }
            }
        }
        return TaintResult(
            tainted,
            tupleTainted,
            fixedTupleContracts,
            tupleContractEdges,
            tupleEdges,
            tupleScalarEdges,
            scalarTupleEdges,
            delegateReturnEdges,
            paramsElementTainted,
            paramsElementEdges
        )
    }

    private func CollectRefArrayAliasEdges(
        compilation Compilation,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        let aliases = RefArraySources.GetValue(compilation, BuildRefArraySources).Sources
        for sources in aliases
            .Values
            .SelectMany((positions Dictionary[int32, List[ISymbol]]) -> positions.Values)
            .Distinct() {
            for source in sources.Skip(1) {
                edges.Add((sources[0], source))
                edges.Add((source, sources[0]))
            }
        }
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for assignment in TranslationContext
                .GetEffectiveNodes(root, compilation)
                .OfType[AssignmentExpressionSyntax]() {
                if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                    continue
                }
                let (source, depth) = RefArrayStorage(assignment.Left, model)
                if source != nil &&
                    depth > 0 &&
                    aliases.TryGetValue(source, out var positions) &&
                    positions.TryGetValue(depth, out var sources) {
                    CollectScalarValueFlow(sources[0], assignment.Right, model, tainted, edges, scalarTupleEdges)
                }
            }
        }
    }

    private func BuildRefArraySources(compilation Compilation) RefArraySourceIndex {
        let slots = Dictionary[ISymbol, Dictionary[int32, RefArraySourceSlot]](SymbolEqualityComparer.Default)
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for reference in TranslationContext.GetEffectiveNodes(root, compilation).OfType[RefExpressionSyntax]() {
                let target = RefStorageDestination(reference, model)
                if target == nil {
                    continue
                }
                let (source, depth) = RefArrayStorage(reference.Expression, model)
                if depth > 0 && source != nil {
                    RefArraySourceSlotFor(slots, source, depth).Root().Sources.Add(target)
                }
                ConnectRefArraySources(slots, target, reference.Expression, model)
            }
            for argument in TranslationContext.GetEffectiveNodes(root, compilation).OfType[ArgumentSyntax]() {
                if argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) &&
                    model.GetOperation(argument) is IArgumentOperation{Parameter: {} output} {
                    let (owner, depth) = RefArrayStorage(argument.Expression, model)
                    if owner != nil && depth > 0 {
                        RefArraySourceSlotFor(slots, owner, depth).Root().Outputs.Add(Canonical(output)!!)
                    }
                }
                if argument.RefKindKeyword.IsKind(SyntaxKind.RefKeyword) &&
                    model.GetOperation(argument) is IArgumentOperation{Parameter: {RefKind: RefKind.Ref} parameter} {
                    let (owner, depth) = RefArrayStorage(argument.Expression, model)
                    if owner != nil && depth > 0 {
                        RefArraySourceSlotFor(slots, owner, depth).Root().Sources.Add(Canonical(parameter)!!)
                    }
                    ConnectRefArraySources(slots, parameter, argument.Expression, model)
                }
            }
        }
        for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
            let tree = root.SyntaxTree
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for assignment in TranslationContext
                .GetEffectiveNodes(root, compilation)
                .OfType[AssignmentExpressionSyntax]() {
                let (owner, depth) = RefArrayStorage(assignment.Left, model)
                if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    owner != nil &&
                    slots.TryGetValue(owner, out var positions) &&
                    positions.TryGetValue(depth, out var slot) {
                    slot.Root().Writes.Add(assignment.Right)
                }
            }
        }
        let index = RefArraySourceIndex()
        for owner in slots {
            let positions = Dictionary[int32, List[ISymbol]]()
            let writes = Dictionary[int32, List[ExpressionSyntax]]()
            let outputs = Dictionary[int32, List[ISymbol]]()
            for slot in owner.Value {
                let sources = slot.Value.Root().Sources
                let values = slot.Value.Root().Writes
                let writtenOutputs = slot.Value.Root().Outputs
                if sources.Count > 0 {
                    positions.Add(slot.Key, sources)
                }
                if values.Count > 0 {
                    writes.Add(slot.Key, values)
                }
                if writtenOutputs.Count > 0 {
                    outputs.Add(slot.Key, writtenOutputs)
                }
            }
            if positions.Count > 0 {
                index.Sources.Add(owner.Key, positions)
            }
            if writes.Count > 0 {
                index.Writes.Add(owner.Key, writes)
            }
            if outputs.Count > 0 {
                index.Outputs.Add(owner.Key, outputs)
            }
        }
        return index
    }

    private func RefArraySourceSlotFor(
        slots Dictionary[ISymbol, Dictionary[int32, RefArraySourceSlot]],
        owner ISymbol,
        depth int32
    ) RefArraySourceSlot {
        if !slots.TryGetValue(owner, out var positions) {
            positions = Dictionary[int32, RefArraySourceSlot]()
            slots.Add(owner, positions)
        }
        if !positions.TryGetValue(depth, out var slot) {
            slot = RefArraySourceSlot()
            positions.Add(depth, slot)
        }
        return slot
    }

    private func ConnectRefArraySources(
        slots Dictionary[ISymbol, Dictionary[int32, RefArraySourceSlot]],
        target ISymbol,
        expression ExpressionSyntax,
        model SemanticModel
    ) {
        let value = Unwrap(expression, unwrapSuppressions: true)
        if value is RefExpressionSyntax reference {
            ConnectRefArraySources(slots, target, reference.Expression, model)
            return
        }
        if value is ConditionalExpressionSyntax conditional {
            ConnectRefArraySources(slots, target, conditional.WhenTrue, model)
            ConnectRefArraySources(slots, target, conditional.WhenFalse, model)
            return
        }
        var type ITypeSymbol? = SymbolValueType(target)
        if type is not IArrayTypeSymbol || value == nil {
            return
        }
        let (source, depth) = RefArrayStorage(value, model)
        if source == nil {
            return
        }
        let owner = Canonical(
            GetArrayStorageOwner(target, model, HashSet[ISymbol](SymbolEqualityComparer.Default)) ?? target
        )!!
        var position = 0
        while true {
            let left = RefArraySourceSlotFor(slots, owner, position).Root()
            let right = RefArraySourceSlotFor(slots, source, depth + position).Root()
            if !object.ReferenceEquals(left, right) {
                let larger = if left.Size >= right.Size { left } else { right }
                let smaller = if object.ReferenceEquals(larger, left) { right } else { left }
                smaller.Parent = larger
                larger.Size += smaller.Size
                larger.Sources.AddRange(smaller.Sources)
                smaller.Sources.Clear()
                larger.Writes.AddRange(smaller.Writes)
                smaller.Writes.Clear()
                larger.Outputs.AddRange(smaller.Outputs)
                smaller.Outputs.Clear()
            }
            if type is not IArrayTypeSymbol array {
                break
            }
            type = array.ElementType
            position++
        }
    }

    internal func IsRangeElementAccess(access ElementAccessExpressionSyntax, model SemanticModel) bool {
        let rangeType ITypeSymbol? = model.Compilation.GetTypeByMetadataName("System.Range")
        return rangeType != nil &&
            access.ArgumentList.Arguments.Count == 1 &&
            SymbolEqualityComparer.Default.Equals(
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    access.ArgumentList.Arguments[0].Expression,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                rangeType
            )
    }

    internal func RefArrayStorage(expression ExpressionSyntax, model SemanticModel, preserveSubstitution bool = false)(
        Owner ISymbol?,
        Depth int32
    ) -> RefArrayStorage(expression, model, out _, preserveSubstitution)

    internal func RefArrayStorage(
        expression ExpressionSyntax,
        model SemanticModel,
        out receiver ExpressionSyntax,
        preserveSubstitution bool = false
    )(Owner ISymbol?, Depth int32) {
        // A slice consumes syntax, but not an element position. Return the receiver from this same walk.
        receiver = Unwrap(expression, unwrapSuppressions: true)
        var depth = 0
        while receiver is ElementAccessExpressionSyntax access &&
            TranslationContext.GetRawCSharpExpressionType(
                model,
                access.Expression,
                RawRoslynTypeReason.PrePassAnalysis
            ) is IArrayTypeSymbol {
            if !IsRangeElementAccess(access, model) {
                depth++
            }
            receiver = Unwrap(access.Expression, unwrapSuppressions: true)
        }
        let symbol = model.GetSymbolInfo(receiver).Symbol
        let owner = GetArrayStorageOwner(
            symbol,
            model,
            HashSet[ISymbol](SymbolEqualityComparer.Default),
            preserveSubstitution
        ) ??
            symbol
        return (if preserveSubstitution { owner } else { Canonical(owner) }, depth)
    }

    internal func GetDeconstructionAliasValue(designation SingleVariableDesignationSyntax) ExpressionSyntax? {
        var target SyntaxNode = designation
        let elementIndices = Stack[int32]()
        while true {
            switch target.Parent {
                case parenthesized is ParenthesizedVariableDesignationSyntax {
                    elementIndices.Push(parenthesized.Variables.IndexOf(cast[VariableDesignationSyntax](target)))
                    target = parenthesized
                    continue
                }
                case declaration is DeclarationExpressionSyntax when declaration.Type.IsVar {
                    target = declaration
                    continue
                }
                case argument is ArgumentSyntax when argument.Parent is TupleExpressionSyntax tuple {
                    elementIndices.Push(tuple.Arguments.IndexOf(argument))
                    target = tuple
                    continue
                }
                case assignment is AssignmentExpressionSyntax when assignment.Left == target {
                    var value = assignment.Right
                    for index in elementIndices {
                        value = Unwrap(value)
                        if value is not TupleExpressionSyntax tupleValue ||
                            index < 0 ||
                            index >= tupleValue.Arguments.Count {
                            return nil
                        }
                        value = tupleValue.Arguments[index].Expression
                    }
                    return Unwrap(value)
                }
                default {
                    return nil
                }
            }
        }
    }

    internal func IsErasedArrayCarrierType(type ITypeSymbol?) bool -> type != nil &&
        (
            type.SpecialType == SpecialType.System_Object ||
                type.SpecialType == SpecialType.System_Array ||
                type.TypeKind == TypeKind.Interface ||
                type is ITypeParameterSymbol{IsValueType: false}
        )

    internal func GetArrayStorageOwner(
        symbol ISymbol?,
        model SemanticModel,
        visited HashSet[ISymbol],
        preserveSubstitution bool = false,
        allowReferenceUpcasts bool = false,
        resolvedCache Dictionary[ISymbol, ISymbol?]? = nil
    ) ISymbol? {
        var hitCycle = false
        return GetArrayStorageOwnerCore(
            symbol,
            model,
            visited,
            preserveSubstitution,
            allowReferenceUpcasts,
            resolvedCache,
            ref hitCycle
        )
    }

    private func GetArrayStorageOwnerCore(
        symbol ISymbol?,
        model SemanticModel,
        visited HashSet[ISymbol],
        preserveSubstitution bool,
        allowReferenceUpcasts bool,
        resolvedCache Dictionary[ISymbol, ISymbol?]?,
        ref hitCycle bool
    ) ISymbol? {
        if symbol == nil {
            return nil
        }
        let cacheKey = if preserveSubstitution { symbol } else { symbol.OriginalDefinition }
        if resolvedCache != nil && resolvedCache.TryGetValue(cacheKey, out var cached) {
            return cached
        }
        let declaredType = SymbolValueType(symbol)
        let arrayType = declaredType as IArrayTypeSymbol
        let erasedArrayCarrier = allowReferenceUpcasts && IsErasedArrayCarrierType(declaredType)
        if (arrayType == nil && !erasedArrayCarrier) ||
            (
                arrayType != nil &&
                    !allowReferenceUpcasts &&
                    !arrayType.ElementType.IsReferenceType &&
                    !HasNestedTupleSlots(arrayType)
            ) {
            return nil
        }
        if !visited.Add(symbol) {
            hitCycle = true
            return nil
        }
        if resolvedCache != nil {
            CompilationMeasurements.Count("translation.cross_project_envelope_array_owner_steps")
        }
        var result ISymbol? = nil
        var localCycle = false
        if symbol is not ILocalSymbol local {
            result = if (symbol is IFieldSymbol field && !field.ContainingType.IsTupleType) ||
                symbol is IPropertySymbol or
                IParameterSymbol or
                IMethodSymbol {
                cacheKey
            } else {
                default(ISymbol?)
            }
        } else {
            result = local
            for reference in local.DeclaringSyntaxReferences {
                let declaration = reference.GetSyntax()
                let declarationModel = TranslationContext.GetEffectiveSemanticModel(
                    model.Compilation,
                    declaration.SyntaxTree
                )
                if declaration is SingleVariableDesignationSyntax designation &&
                    GetDeconstructionAliasValue(designation) is {} value &&
                    declarationModel.GetSymbolInfo(value).Symbol is {} deconstructedSource {
                    var childCycle = false
                    result = GetArrayStorageOwnerCore(
                        deconstructedSource,
                        declarationModel,
                        visited,
                        preserveSubstitution,
                        allowReferenceUpcasts,
                        resolvedCache,
                        ref childCycle
                    ) ??
                        local
                    localCycle = childCycle
                    break
                }
                if declaration is VariableDeclaratorSyntax{
                    Initializer: {Value: {} initializer},
                    Parent: VariableDeclarationSyntax{Type: {} type}
                } {
                    let value = if initializer is RefExpressionSyntax referenceExpression {
                        referenceExpression.Expression
                    } else {
                        initializer
                    }
                    let source = if allowReferenceUpcasts {
                        var operation = declarationModel.GetOperation(Unwrap(value, unwrapSuppressions: true))
                        while operation is IConversionOperation conversion && conversion.OperatorMethod == nil {
                            operation = conversion.Operand
                        }
                        switch operation {
                            case reference is ILocalReferenceOperation: cast[ISymbol](reference.Local)
                            case reference is IFieldReferenceOperation: cast[ISymbol](reference.Field)
                            case reference is IPropertyReferenceOperation: cast[ISymbol](reference.Property)
                            case reference is IParameterReferenceOperation: cast[ISymbol](reference.Parameter)
                            case invocation is IInvocationOperation: cast[ISymbol](invocation.TargetMethod)
                            default: default(ISymbol?)
                        }
                    } else {
                        declarationModel.GetSymbolInfo(Unwrap(value)).Symbol
                    }
                    if (
                        allowReferenceUpcasts ||
                            type.IsVar ||
                            initializer is RefExpressionSyntax ||
                            (
                                !declarationModel
                                    .GetNullableContext(declaration.SpanStart)
                                    .HasFlag(NullableContext.AnnotationsEnabled) &&
                                    SymbolEqualityComparer.Default.Equals(
                                        TranslationContext.GetRawCSharpLocalType(
                                            local,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        ),
                                        TranslationContext.GetRawCSharpExpressionType(
                                            declarationModel,
                                            value,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        )
                                    )
                            )
                    ) &&
                        source != nil &&
                        source is not IFieldSymbol{ContainingType: {IsTupleType: true}} &&
                        source is ILocalSymbol or
                        IFieldSymbol or
                        IPropertySymbol or
                        IParameterSymbol or
                        IMethodSymbol {
                        var childCycle = false
                        result = GetArrayStorageOwnerCore(
                            source,
                            declarationModel,
                            visited,
                            preserveSubstitution,
                            allowReferenceUpcasts,
                            resolvedCache,
                            ref childCycle
                        ) ??
                            local
                        localCycle = childCycle
                        break
                    }
                }
            }
        }
        if resolvedCache != nil {
            visited.Remove(symbol)
            if !localCycle {
                resolvedCache[cacheKey] = result
            }
        }
        if localCycle {
            hitCycle = true
        }
        return result
    }

    private func SeedEfEntityPropertyTaint(compilation Compilation, tainted HashSet[ISymbol]) {
        for entity in CollectEfEntityTypes(compilation) {
            for property in entity.GetMembers().OfType[IPropertySymbol]() {
                if IsEligibleScalarTarget(property) {
                    tainted.Add(Canonical(property)!!)
                }
            }
        }
    }

    // Seeds direct null evidence for a value declaration symbol (field /
    // property / parameter / local): the exact forms the translator's local
    // ComputeIsUsedAsNullable / IsNullableInitializer already recognize, applied
    // whole-program.
    private func SeedDirectTaint(node SyntaxNode, model SemanticModel, tainted HashSet[ISymbol]) {
        switch node {
            case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.EqualsExpression) ||
                binary.IsKind(SyntaxKind.NotEqualsExpression) {
                if IsNullLiteral(binary.Right) {
                    TaintTarget(binary.Left, model, tainted)
                } else if IsNullLiteral(binary.Left) {
                    TaintTarget(binary.Right, model, tainted)
                }
            }
            case assign is AssignmentExpressionSyntax when assign.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                IsNullOrSuppressedNull(assign.Right) {
                TaintTarget(assign.Left, model, tainted)
            }
            case coalesceAssign is AssignmentExpressionSyntax when coalesceAssign.IsKind(
                SyntaxKind.CoalesceAssignmentExpression
            ) {
                TaintTarget(coalesceAssign.Left, model, tainted)
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                // Coalescing a local is declaration evidence, including storage shared by ref aliases.
                if ResolveAssignable(coalesce.Left, model) is ILocalSymbol local {
                    tainted.Add(local)
                }
            }
            case isPattern is IsPatternExpressionSyntax when IsNullConstantPattern(isPattern.Pattern) {
                TaintTarget(isPattern.Expression, model, tainted)
            }
            case conditionalAccess is ConditionalAccessExpressionSyntax {
                TaintTarget(conditionalAccess.Expression, model, tainted)
            }
            case declarator is VariableDeclaratorSyntax when declarator.Initializer != nil {
                if model.GetDeclaredSymbol(declarator) is ISymbol declared &&
                    IsValueDeclarationSymbol(declared) &&
                    IsDirectlyNullable(declarator.Initializer!!.Value, model) {
                    tainted.Add(Canonical(declared)!!)
                }
            }
            case property is PropertyDeclarationSyntax when property.Initializer != nil {
                if model.GetDeclaredSymbol(property) is IPropertySymbol propertySymbol &&
                    IsDirectlyNullable(property.Initializer!!.Value, model) {
                    tainted.Add(Canonical(propertySymbol)!!)
                }
            }
            case parameter is ParameterSyntax when parameter.Default != nil {
                if model.GetDeclaredSymbol(parameter) is IParameterSymbol parameterSymbol &&
                    IsDirectlyNullable(parameter.Default!!.Value, model) {
                    tainted.Add(Canonical(parameterSymbol)!!)
                }
            }
        }
    }

    // Records transitive taint edges for the assignment / initializer forms
    // whose RHS is not itself directly-null but reads another declaration.
    private func CollectEdges(
        node SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        paramsElementTainted HashSet[string],
        paramsElementEdges List[(Target string, Source ISymbol)]
    ) {
        // Interprocedural parameter taint: an argument that is directly null or
        // reads a (possibly tainted) declaration flows to the bound parameter, so
        // a parameter that ever receives null becomes `T?` too. This keeps a
        // pass-through call `Callee(maybeNull)` from demanding a non-null
        // parameter (GS0154) once `maybeNull` is promoted.
        //
        // Issue #914 (oblivious sink): a constructor initializer delegation
        // (`: this(...)` / `: base(...)`) is an argument-passing call site too.
        // A convenience initializer that forwards its own (possibly promoted)
        // parameters to the designated initializer — e.g. `LogMessage(string
        // context, string message) : this(DateTime.Now, threadId, context,
        // message)` where `context`/`message` are themselves promoted `string?`
        // — must promote the designated initializer's matching parameters, else
        // the delegating call demands a non-null value (GS0154). Roslyn models a
        // constructor initializer as an `IInvocationOperation`, so it flows
        // through the same argument→parameter edge collection.
        // Issue #3501: BaseObjectCreationExpressionSyntax covers BOTH explicit
        // `new Entry(null, …)` and target-typed `new(null, …)` creations — the
        // implicit form (C# 9) is a sibling syntax type, not an
        // ObjectCreationExpressionSyntax, so the RoslynAnalyzerApiMap-style
        // `[key] = new(null, "…")` initializer never flowed its null argument
        // into the record's positional parameter (GS0155 nil → string).
        if node is InvocationExpressionSyntax ||
            node is BaseObjectCreationExpressionSyntax ||
            node is ConstructorInitializerSyntax ||
            node is ElementAccessExpressionSyntax ||
            node is ElementBindingExpressionSyntax ||
            (
                node is InitializerExpressionSyntax initSyntax &&
                    initSyntax.IsKind(SyntaxKind.CollectionInitializerExpression)
            ) {
            CollectArgumentEdges(node, model, tainted, edges, scalarTupleEdges)
            CollectExpandedParamsElementEdges(node, model, paramsElementTainted, paramsElementEdges)
        }
        switch node {
            case assign is AssignmentExpressionSyntax when assign.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                let assignTarget ISymbol? = ResolveAssignable(assign.Left, model)
                if assignTarget != nil {
                    // A declaration's emitted type is the JOIN over its
                    // initializer AND every assignment to it. A later `lhs =
                    // <nullable>` (e.g. `id = mo["ProcessorID"]!!.ToString()`,
                    // where `object.ToString()` is declared `string?`) therefore
                    // promotes `lhs` even when the declaration's initializer was
                    // non-null (issue #2167, the `var` local-join case). A
                    // directly-nullable RHS taints immediately; any other RHS
                    // records a transitive edge so a nullable source propagates.
                    CollectScalarValueFlow(assignTarget, assign.Right, model, tainted, edges, scalarTupleEdges)
                }
                if assign.Left is TupleExpressionSyntax or DeclarationExpressionSyntax {
                    CollectDeconstructedElementEdges(assign.Left, model, tainted, edges)
                }
            }
            case loop is ForEachVariableStatementSyntax {
                CollectDeconstructedElementEdges(loop.Variable, model, tainted, edges)
            }
            case declarator is VariableDeclaratorSyntax when declarator.Initializer != nil {
                if model.GetDeclaredSymbol(declarator) is ISymbol declared && IsValueDeclarationSymbol(declared) {
                    if declared is ILocalSymbol{RefKind: not RefKind.None} &&
                        Unwrap(declarator.Initializer!!.Value) is RefExpressionSyntax reference {
                        // A ref initializer names storage. Guards narrow reads, not the shared declaration contract.
                        CollectRefStorageFlow(
                            Canonical(declared),
                            reference.Expression,
                            model,
                            tainted,
                            edges,
                            scalarTupleEdges
                        )
                        break
                    }
                    CollectScalarValueFlow(
                        Canonical(declared),
                        declarator.Initializer!!.Value,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
            }
            case property is PropertyDeclarationSyntax when property.Initializer != nil {
                if model.GetDeclaredSymbol(property) is IPropertySymbol propertySymbol {
                    CollectScalarValueFlow(
                        Canonical(propertySymbol),
                        property.Initializer!!.Value,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
            }
        }
    }

    // Issue #3888: Roslyn represents an expanded params tail as one synthesized
    // array argument, so the ordinary argument→parameter pass above sees only
    // the carrier. Walk the source arguments positionally and record evidence
    // against the distinct element position. A normal-form array argument is
    // excluded by its conversion to the full carrier type.
    private func CollectExpandedParamsElementEdges(
        call SyntaxNode,
        model SemanticModel,
        paramsElementTainted HashSet[string],
        paramsElementEdges List[(Target string, Source ISymbol)]
    ) {
        let RecordParamsElement = func(target string, elementExpression ExpressionSyntax) {
            if IsDirectlyNullable(elementExpression, model) {
                paramsElementTainted.Add(target)
                return
            }
            for source in ResolveSources(elementExpression, model) {
                paramsElementEdges.Add((target, source!!))
            }
        }
        if call is InitializerExpressionSyntax initSyntax &&
            initSyntax.IsKind(SyntaxKind.CollectionInitializerExpression) &&
            model.GetOperation(call) is IObjectOrCollectionInitializerOperation initializerOp {
            for element in initializerOp.Initializers {
                if element is not IInvocationOperation addInvocation {
                    continue
                }
                let addParameters = addInvocation.TargetMethod.Parameters
                if addParameters.IsDefaultOrEmpty ||
                    !(
                        addParameters[^1] is {IsParams: true} addParamsParameter &&
                            TranslationContext.GetRawCSharpParameterType(
                                addParamsParameter,
                                RawRoslynTypeReason.PrePassAnalysis
                            ) is IArrayTypeSymbol addArray
                    ) ||
                    addArray.ElementType is not{IsReferenceType: true} ||
                    NullabilityImportAdapter.IsDeclaredNullable(addArray.ElementType) {
                    continue
                }
                if ParamsElementId(addParamsParameter) is not{} addTarget {
                    continue
                }
                for argument in addInvocation.Arguments {
                    if SymbolEqualityComparer.Default.Equals(argument.Parameter, addParamsParameter) &&
                        argument.ArgumentKind == ArgumentKind.ParamArray &&
                        argument.Value is IArrayCreationOperation{Initializer: {} arrayInitializer} {
                        for item in arrayInitializer.ElementValues {
                            if item.Syntax is ExpressionSyntax itemSyntax {
                                RecordParamsElement(addTarget, itemSyntax)
                            }
                        }
                    }
                }
            }
            return
        }
        let argumentList BaseArgumentListSyntax? = switch call {
            case invocation is InvocationExpressionSyntax: cast[BaseArgumentListSyntax](invocation.ArgumentList)
            case creation is BaseObjectCreationExpressionSyntax: (creation.ArgumentList as BaseArgumentListSyntax)
            case initializer is ConstructorInitializerSyntax: cast[BaseArgumentListSyntax](initializer.ArgumentList)
            case elementAccess is ElementAccessExpressionSyntax: cast[BaseArgumentListSyntax](
                elementAccess.ArgumentList
            )
            case elementBinding is ElementBindingExpressionSyntax: cast[BaseArgumentListSyntax](
                elementBinding.ArgumentList
            )
            default: nil
        }
        let callable ISymbol? = model.GetSymbolInfo(call).Symbol
        let parameters = switch callable {
            case method is IMethodSymbol: method.Parameters
            case property is IPropertySymbol: property.Parameters
            default: default(ImmutableArray[IParameterSymbol])
        }
        if argumentList == nil ||
            parameters.IsDefaultOrEmpty ||
            !(
                parameters[^1] is {IsParams: true} parameter &&
                    TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is IArrayTypeSymbol array
            ) ||
            array.ElementType is not{IsReferenceType: true} ||
            NullabilityImportAdapter.IsDeclaredNullable(array.ElementType) {
            return
        }
        let target string? = ParamsElementId(parameter)
        if target == nil {
            return
        }
        let firstExpandedPosition = parameters.Length - 1
        for var i = firstExpandedPosition; i < argumentList.Arguments.Count; i++ {
            let argument = argumentList.Arguments[i]
            if argument.NameColon != nil {
                continue
            }
            let convertedType ITypeSymbol? = TranslationContext.GetRawCSharpConvertedType(
                model,
                argument.Expression,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if convertedType != nil &&
                SymbolEqualityComparer.Default.Equals(
                    convertedType,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                continue
            }
            RecordParamsElement(target, argument.Expression)
        }
    }

    private func IsUnreassignedNonNullLocal(value ExpressionSyntax, model SemanticModel) bool {
        if value is not IdentifierNameSyntax identifier ||
            model.GetSymbolInfo(identifier).Symbol is not ILocalSymbol local ||
            local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is not VariableDeclaratorSyntax declarator ||
            declarator
                .Initializer
                ?.Value is not(
                    BaseObjectCreationExpressionSyntax or
                        ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax or
                        AnonymousObjectCreationExpressionSyntax
                ) ||
            (
                GetResultConversion(declarator.Initializer!!.Value, model) is IConversionOperation and
                    {OperatorMethod: not nil}
            ) ||
            declarator.SpanStart >= value.SpanStart {
            return false
        }
        let scope_ SyntaxNode? = value
            .Ancestors()
            .FirstOrDefault(
                (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                    node is LocalFunctionStatementSyntax ||
                    node is AnonymousFunctionExpressionSyntax
            )
        if scope_ == nil || !scope_.Span.Contains(declarator.Span) {
            return false
        }
        return !scope_
            .DescendantNodes()
            .Any(
                (node SyntaxNode) -> node.SpanStart > declarator.Span.End &&
                    CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, local, model)
            )
    }

    // Parameters do not have documentation IDs of their own. The owning
    // method's ID includes its full parameter-type signature, and the ordinal
    // selects this declaration position without the overload ambiguity of the
    // general-purpose cross-compilation remapper.
    private func ParamsElementId(parameter IParameterSymbol?) string? -> if parameter
        ?.ContainingSymbol
        ?.OriginalDefinition
        .GetDocumentationCommentId() is {} ownerId {
        ownerId + ":" + parameter.Ordinal.ToString()
    } else {
        default(string?)
    }

    // Interprocedural: map each call argument to its bound parameter and add a
    // taint edge (or a direct taint for a directly-null argument), so a parameter
    // that ever receives a nullable value is itself promoted to `T?`.
    private func CollectArgumentEdges(
        call SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        for (parameter, value) in EnumerateArgumentValueFlows(call, model) {
            CollectScalarValueFlow(Canonical(parameter), value, model, tainted, edges, scalarTupleEdges)
        }
        let arguments = GetCallArguments(call, model)
        if arguments.IsDefaultOrEmpty {
            return
        }
        for (receiver, parameter) in EnumerateRefOutputFlows(call, model) {
            edges.Add((CanonicalNonNull(receiver), CanonicalNonNull(parameter)))
        }
        for argument in arguments {
            if argument.Parameter is not IParameterSymbol parameter ||
                argument.Value?.Syntax is not ExpressionSyntax value {
                continue
            }
            let parameterSymbol = CanonicalNonNull(parameter)
            // A parameter forwarded unchanged into another parameter inherits
            // that downstream nullable contract. This lets a null-check at the
            // end of a pass-through chain widen every upstream declaration even
            // when the original null-producing caller lives in another project.
            for source in ResolveSources(value, model) {
                if source is IParameterSymbol sourceParameter &&
                    TranslationContext
                        .GetRawCSharpParameterType(sourceParameter, RawRoslynTypeReason.PrePassAnalysis)
                        .TypeKind == TypeKind.Delegate &&
                    TranslationContext
                        .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                        .TypeKind == TypeKind.Delegate {
                    edges.Add((CanonicalNonNull(source), parameterSymbol))
                }
            }
        }
    }

    private func EnumerateRefOutputFlows(call SyntaxNode, model SemanticModel) sequence[
        (Receiver ISymbol, Parameter IParameterSymbol)
    ] {
        let arguments = GetCallArguments(call, model)
        if arguments.IsDefaultOrEmpty {
            yield break
        }
        for argument in arguments {
            if argument.Parameter is not IParameterSymbol parameter ||
                argument.Value?.Syntax is not ExpressionSyntax value {
                continue
            }
            // Issue #3501: an `out` argument flows the OPPOSITE way — the
            // callee writes the parameter's value into the caller's variable, so
            // a tainted out parameter (`bool TryGetTupleType(..., out
            // INamedTypeSymbol tupleType)` assigning an `as`-cast) makes the
            // receiving out-var local `T?` too. Without this edge the local's
            // symbol stayed untainted while gsc independently inferred the
            // out-var's type from the promoted parameter (`T?`), so downstream
            // reads passed a `T?` where the translator believed a `T` flowed
            // (GS0154) and never bridged with `!!`.
            //
            // `Deconstruct` is excluded: its out parameters feed positional
            // deconstruction locals (`for (item, comp) in pairs`) whose G#
            // types come from the tuple element rendering, not the parameter,
            // and whose oblivious dereferences are not receiver-bridged —
            // tainting them regressed the Oahu gate (member reads on a
            // now-`T?` deconstructed local). `ref` stays excluded too: the
            // caller's variable was initialized before the call, so its own
            // initializer/assignment edges already model its nullability.
            //
            // Issue #4482: `ref` now flows the same way. The caller's
            // initializer does model its own nullability, but a by-ref slot is
            // storage the callee writes through, and gsc requires it to match
            // the parameter's nullability exactly (GS0612): a `ref string?`
            // parameter needs `string?` storage however it was initialized.
            if (parameter.RefKind == RefKind.Out || parameter.RefKind == RefKind.Ref) &&
                (
                    parameter.ContainingSymbol is not IMethodSymbol containingMethod ||
                        containingMethod.Name != "Deconstruct"
                ) {
                let receiver ISymbol? = if value is DeclarationExpressionSyntax{
                    Designation: SingleVariableDesignationSyntax designation
                } {
                    model.GetDeclaredSymbol(designation)
                } else {
                    ResolveAssignable(value, model)
                }
                if receiver != nil && IsValueDeclarationSymbol(receiver) {
                    yield (receiver, parameter)
                }
            }
        }
    }

    private func EnumerateArgumentValueFlows(
        call SyntaxNode,
        model SemanticModel,
        includeGuarded bool = false
    ) sequence[(Parameter IParameterSymbol, Value ExpressionSyntax)] {
        if call is not InvocationExpressionSyntax and
            not BaseObjectCreationExpressionSyntax and
            not ConstructorInitializerSyntax and
            not ElementAccessExpressionSyntax and
            not ElementBindingExpressionSyntax and
            not InitializerExpressionSyntax {
            yield break
        }
        if call is InitializerExpressionSyntax collectionInitializer &&
            !collectionInitializer.IsKind(SyntaxKind.CollectionInitializerExpression) {
            yield break
        }
        let arguments = GetCallArguments(call, model)
        if arguments.IsDefaultOrEmpty {
            yield break
        }
        for argument in arguments {
            if argument.Parameter is not IParameterSymbol parameter ||
                argument.Value?.Syntax is not ExpressionSyntax value {
                continue
            }
            // Guarded concrete values do not widen storage. Open parameters retain promotion consolidation (#3501/#4816).
            let guarded = (
                call is BaseObjectCreationExpressionSyntax &&
                    (IsNullGuardDominatedRead(value, model) || IsUnreassignedNonNullLocal(value, model))
            ) ||
                (
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis) is {
                        IsReferenceType: true
                    } and
                        not ITypeParameterSymbol &&
                        (IsNullGuardDominatedRead(value, model) || IsNullGuardDominatedExpression(value, model))
                )
            if (includeGuarded || !guarded) &&
                !(parameter.RefKind != RefKind.None && IsSubstitutableMethodPosition(parameter, string.Empty)) {
                yield (parameter, value)
            }
        }
    }

    private func GetCallArguments(call SyntaxNode, model SemanticModel) ImmutableArray[IArgumentOperation] {
        switch model.GetOperation(call) {
            case invocation is IInvocationOperation {
                return invocation.Arguments
            }
            case creation is IObjectCreationOperation {
                return creation.Arguments
            }
            case property is IPropertyReferenceOperation {
                return property.Arguments
            }
            case initializer is IObjectOrCollectionInitializerOperation when call.IsKind(
                SyntaxKind.CollectionInitializerExpression
            ) {
                let builder = ImmutableArray.CreateBuilder[IArgumentOperation]()
                for element in initializer.Initializers {
                    if element is IInvocationOperation addInvocation {
                        for argument in addInvocation.Arguments {
                            if argument.Value is not IInstanceReferenceOperation &&
                                argument.ArgumentKind != ArgumentKind.ParamArray &&
                                argument.ArgumentKind != ArgumentKind.ParamCollection {
                                builder.Add(argument)
                            }
                        }
                    }
                }
                return builder.ToImmutable()
            }
            default {
                return default(ImmutableArray[IArgumentOperation])
            }
        }
    }

    // Issue #2469: tuple-valued declarations need the same direct/transitive
    // evidence graph as scalar declarations, but keyed by an element path.
    // This pass covers tuple literals, nested tuples, conditionals/switches,
    // tuple locals/parameters/properties, calls, and deconstruction.
    private func CollectTupleFlows(
        root SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        for node in TranslationContext.GetEffectiveNodes(root, model.Compilation) {
            switch node {
                case reference is RefExpressionSyntax when RefStorageDestination(reference, model) is {} target {
                    CollectRefTupleStorage(
                        target,
                        reference.Expression,
                        model,
                        tupleTainted,
                        tupleContractEdges,
                        tupleEdges,
                        tupleScalarEdges,
                        scalarTupleEdges
                    )
                }
                case method is MethodDeclarationSyntax {
                    let effective = TranslationContext.GetEffectiveDeclaration(
                        method,
                        model.Compilation
                    ) as MethodDeclarationSyntax ??
                        method
                    let effectiveModel = TranslationContext.GetEffectiveSemanticModel(
                        model.Compilation,
                        effective.SyntaxTree
                    )
                    CollectTupleReturnFlows(
                        TranslationContext.GetEffectiveDeclaredSymbol(effectiveModel, effective),
                        effective.ExpressionBody?.Expression,
                        effective.Body,
                        effectiveModel,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        tupleContractEdges
                    )
                }
                case localFunction is LocalFunctionStatementSyntax {
                    CollectTupleReturnFlows(
                        model.GetDeclaredSymbol(localFunction),
                        localFunction.ExpressionBody?.Expression,
                        localFunction.Body,
                        model,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        tupleContractEdges
                    )
                }
                case lambda is AnonymousFunctionExpressionSyntax {
                    CollectTupleReturnFlows(
                        model.GetSymbolInfo(lambda).Symbol as IMethodSymbol,
                        lambda.Body as ExpressionSyntax,
                        lambda.Body as BlockSyntax,
                        model,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        tupleContractEdges
                    )
                }
                case property is PropertyDeclarationSyntax {
                    let propertySymbol IPropertySymbol? = model.GetDeclaredSymbol(property)
                    if propertySymbol != nil {
                        if property.Initializer?.Value is ExpressionSyntax initializer {
                            CollectDeclarationTupleFlow(
                                Canonical(propertySymbol),
                                TranslationContext.GetRawCSharpPropertyType(
                                    propertySymbol,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                initializer,
                                model,
                                tupleTainted,
                                tupleEdges,
                                tupleScalarEdges,
                                tupleContractEdges: tupleContractEdges
                            )
                        }
                        CollectTupleGetterFlows(
                            propertySymbol,
                            property.ExpressionBody?.Expression,
                            property.AccessorList,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            tupleContractEdges
                        )
                    }
                }
                case indexer is IndexerDeclarationSyntax {
                    let indexerSymbol IPropertySymbol? = model.GetDeclaredSymbol(indexer)
                    if indexerSymbol != nil {
                        CollectTupleGetterFlows(
                            indexerSymbol,
                            indexer.ExpressionBody?.Expression,
                            indexer.AccessorList,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            tupleContractEdges
                        )
                    }
                }
                case declarator is VariableDeclaratorSyntax when declarator
                    .Initializer
                    ?.Value is ExpressionSyntax initializer {
                    let declared ISymbol? = model.GetDeclaredSymbol(declarator)
                    if declared != nil && SymbolValueType(declared) is ITypeSymbol declaredType {
                        CollectDeclarationTupleFlow(
                            Canonical(declared),
                            declaredType,
                            initializer,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            tupleContractEdges: tupleContractEdges
                        )
                    }
                }
                case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                    SyntaxKind.SimpleAssignmentExpression
                ) {
                    CollectGenericReceiverTupleValueFlow(assignment, model, tupleTainted, tupleEdges, tupleScalarEdges)
                    let target ISymbol? = ResolveAssignable(assignment.Left, model)
                    if target != nil && SymbolValueType(target) is ITypeSymbol assignedType {
                        CollectDeclarationTupleFlow(
                            target,
                            assignedType,
                            assignment.Right,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            tupleContractEdges: tupleContractEdges
                        )
                    } else if (assignment.Left is TupleExpressionSyntax or DeclarationExpressionSyntax) {
                        CollectDeconstructionFlow(
                            assignment.Left,
                            assignment.Right,
                            model,
                            tainted,
                            edges,
                            scalarTupleEdges
                        )
                    } else if TryResolveTupleContainerSource(
                        assignment.Left,
                        model,
                        out var containerTarget,
                        out var containerType,
                        out var containerPrefix,
                        unwrapSuppressions: true
                    ) &&
                        containerPrefix.Length > 0 {
                        CollectDeclarationTupleFlow(
                            containerTarget,
                            containerType,
                            assignment.Right,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            containerPrefix,
                            tupleContractEdges: tupleContractEdges
                        )
                    }
                }
                case _ is InvocationExpressionSyntax or
                    _ is BaseObjectCreationExpressionSyntax or
                    _ is ConstructorInitializerSyntax or
                    _ is ElementAccessExpressionSyntax or
                    _ is ElementBindingExpressionSyntax {
                    CollectTupleArgumentFlows(
                        node,
                        model,
                        tainted,
                        edges,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        tupleContractEdges,
                        scalarTupleEdges
                    )
                }
            }
        }
    }

    // Dictionary-style indexer assignment sends the RHS through the receiver's
    // generic value slot, which is not one of the indexer's ordinary arguments.
    private func CollectGenericReceiverTupleValueFlow(
        assignment AssignmentExpressionSyntax,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)]
    ) {
        if assignment.Left is not ElementAccessExpressionSyntax elementAccess ||
            model.GetSymbolInfo(elementAccess.Expression).Symbol is not ISymbol target ||
            !(
                (
                    target is IFieldSymbol ||
                        target is IPropertySymbol ||
                        target is ILocalSymbol ||
                        target is IParameterSymbol
                )
            ) ||
            SymbolValueType(target) is not INamedTypeSymbol receiverType ||
            model.GetSymbolInfo(elementAccess).Symbol is not IPropertySymbol indexer ||
            !TryGetGenericReceiverTuplePath(
                receiverType,
                TranslationContext.GetRawCSharpPropertyType(
                    indexer.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                out var tupleType,
                out var tuplePath
            ) {
            return
        }
        CollectTupleValueFlow(
            Canonical(target),
            tupleType,
            assignment.Right,
            model,
            EncodeTuplePath(tuplePath),
            tupleTainted,
            tupleEdges,
            tupleScalarEdges
        )
    }

    private func CollectTupleReturnFlows(
        declaration ISymbol?,
        arrowBody ExpressionSyntax?,
        body BlockSyntax?,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil
    ) {
        let returnType ITypeSymbol? = SymbolValueType(declaration)
        let returnsTuple = returnType is INamedTypeSymbol namedReturn && namedReturn.IsTupleType
        if !returnsTuple && NestedTupleSlots(returnType).Count == 0 {
            return
        }
        let target ISymbol? = Canonical(declaration)
        if arrowBody != nil {
            CollectDeclarationTupleFlow(
                target,
                returnType,
                arrowBody,
                model,
                tupleTainted,
                tupleEdges,
                tupleScalarEdges,
                tupleContractEdges: tupleContractEdges
            )
        }
        for statement in EnumerateOwnReturns(body) {
            if statement.Expression != nil {
                CollectDeclarationTupleFlow(
                    target,
                    returnType,
                    statement.Expression,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    tupleContractEdges: tupleContractEdges
                )
            }
        }
        // A yield flows into the envelope's element, not the envelope itself.
        // Keep its type-argument prefix so forwarding collections and projected
        // iterator signatures consult the same tuple-element keys.
        if returnType is INamedTypeSymbol{TypeArguments: {Length: 1}} envelope &&
            envelope.TypeArguments[0] is INamedTypeSymbol{IsTupleType: true} elementTuple {
            for statement in EnumerateOwnYields(body) {
                CollectTupleValueFlow(
                    target,
                    elementTuple,
                    statement.Expression,
                    model,
                    AppendTuplePath(string.Empty, 0),
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    respectNullGuards: true
                )
            }
        }
    }

    private func CollectTupleGetterFlows(
        property IPropertySymbol,
        arrowBody ExpressionSyntax?,
        accessorList AccessorListSyntax?,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil
    ) {
        let getter AccessorDeclarationSyntax? = accessorList?.Accessors.FirstOrDefault(
            (a AccessorDeclarationSyntax) -> a.IsKind(SyntaxKind.GetAccessorDeclaration)
        )
        CollectTupleReturnFlows(
            property,
            arrowBody ?? getter?.ExpressionBody?.Expression,
            getter?.Body,
            model,
            tupleTainted,
            tupleEdges,
            tupleScalarEdges,
            tupleContractEdges
        )
    }

    private func CollectTupleArgumentFlows(
        call SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        let arguments = GetCallArguments(call, model)
        if arguments.IsDefaultOrEmpty {
            return
        }
        let sharedTypeParameterStorages = Dictionary[
            ITypeParameterSymbol,
            List[(Symbol ISymbol, Type ITypeSymbol, Path string, IsOutput bool)]
        ](SymbolEqualityComparer.Default)
        for argument in arguments {
            if argument.Parameter is {RefKind: not RefKind.None} refParameter {
                // Roslyn can associate a ref-conditional argument operation with its value syntax.
                let refArgument = argument
                    .Syntax
                    .AncestorsAndSelf()
                    .TakeWhile((node SyntaxNode) -> node != call)
                    .OfType[ArgumentSyntax]()
                    .FirstOrDefault()
                let refExpression ExpressionSyntax? = if refArgument is ArgumentSyntax sourceArgument {
                    sourceArgument.Expression
                } else if call is InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax memberAccess} &&
                    argument.Value?.Syntax == memberAccess.Expression {
                    memberAccess.Expression
                } else {
                    default(ExpressionSyntax?)
                }
                if refExpression != nil {
                    CollectRefTupleStorage(
                        refParameter,
                        refExpression,
                        model,
                        tupleTainted,
                        tupleContractEdges,
                        tupleEdges,
                        tupleScalarEdges,
                        scalarTupleEdges
                    )
                    let paramPaths = List[(Parameter ITypeParameterSymbol, Path string)]()
                    CollectMethodTypeParameterPaths(
                        TranslationContext.GetRawCSharpParameterType(
                            refParameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        string.Empty,
                        paramPaths
                    )
                    if paramPaths.Count > 0 {
                        let resolvedSources = EnumerateTupleContainerSources(
                            refExpression,
                            model,
                            unwrapSuppressions: true,
                            HashSet[ISymbol](SymbolEqualityComparer.Default)
                        ).ToList()
                        for (typeParameter, paramPath) in paramPaths {
                            for resolved in resolvedSources {
                                let fullPath = CombineTuplePaths(resolved.Prefix, paramPath)
                                if resolved.Symbol is IMethodSymbol &&
                                    IsSubstitutableMethodPosition(resolved.Symbol, fullPath) {
                                    continue
                                }
                                if TuplePositionType(resolved.StorageType, paramPath) is {} subType {
                                    let hasNestedTupleLeaves = subType is INamedTypeSymbol{IsTupleType: true} ||
                                        HasNestedTupleSlots(subType)
                                    if !hasNestedTupleLeaves &&
                                        (
                                            NullabilityImportAdapter.IsDeclaredNullable(typeParameter) ||
                                                CSharpTypeMapper.TypeParameterForbidsNullableReferenceArgument(
                                                    typeParameter
                                                )
                                        ) {
                                        continue
                                    }
                                    if !sharedTypeParameterStorages.TryGetValue(typeParameter, out var entries) {
                                        entries = List[(Symbol ISymbol, Type ITypeSymbol, Path string, IsOutput bool)]()
                                        sharedTypeParameterStorages.Add(typeParameter, entries)
                                    }
                                    entries.Add(
                                        (resolved.Symbol, subType, fullPath, refParameter.RefKind == RefKind.Out)
                                    )
                                }
                            }
                        }
                    }
                }
            }
            if argument.Parameter is IParameterSymbol parameter &&
                parameter.RefKind != RefKind.Out &&
                argument.Value?.Syntax is ExpressionSyntax value &&
                TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is ITypeSymbol parameterType {
                CollectDeclarationTupleFlow(
                    Canonical(parameter),
                    parameterType,
                    value,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    isCallBoundary: true,
                    tupleContractEdges: tupleContractEdges
                )
            }
            CollectGenericReceiverTupleArgumentFlow(
                call,
                argument,
                model,
                tupleTainted,
                tupleEdges,
                tupleScalarEdges,
                tupleContractEdges
            )
        }
        let ConnectSharedLeaf = func(
            dst(Symbol ISymbol, Type ITypeSymbol, Path string, IsOutput bool),
            src(Symbol ISymbol, Type ITypeSymbol, Path string, IsOutput bool),
            isOutputPair bool
        ) {
            if !dst.Type.IsReferenceType || !src.Type.IsReferenceType {
                return
            }
            let dstContractKey = TupleElementKey(dst.Symbol, dst.Path)
            let srcContractKey = TupleElementKey(src.Symbol, src.Path)
            if !isOutputPair {
                tupleContractEdges.Add((dstContractKey, srcContractKey))
            }
            if dst.Path.Length > 0 {
                if !IsEligibleTupleLeaf(dst.Type) {
                    return
                }
                if IsDeclaredNullablePosition(src.Type) {
                    tupleTainted.Add(dstContractKey)
                } else if src.Path.Length > 0 {
                    if isOutputPair {
                        tupleEdges.Add((dstContractKey, srcContractKey))
                    }
                } else {
                    tupleScalarEdges.Add((dstContractKey, Canonical(src.Symbol)!!))
                }
            } else if IsEligibleScalarTarget(dst.Symbol) {
                let dstScalar = Canonical(dst.Symbol)!!
                if IsDeclaredNullablePosition(src.Type) {
                    tainted.Add(dstScalar)
                } else if src.Path.Length > 0 {
                    scalarTupleEdges.Add((dstScalar, srcContractKey))
                } else {
                    edges.Add((dstScalar, Canonical(src.Symbol)!!))
                }
            }
        }
        for entries in sharedTypeParameterStorages.Values {
            let nonOutputIndex = entries.FindIndex(
                (entry(Symbol ISymbol, Type ITypeSymbol, Path string, IsOutput bool)) -> !entry.IsOutput
            )
            let representativeIndex = if nonOutputIndex >= 0 { nonOutputIndex } else { 0 }
            let representative = entries[representativeIndex]
            for var i = 0; i < entries.Count; i++ {
                if i == representativeIndex {
                    continue
                }
                let current = entries[i]
                let isOutputPair = representative.IsOutput || current.IsOutput
                let contractOrValueEdges = if isOutputPair { tupleEdges } else { tupleContractEdges }
                if representative.Type is INamedTypeSymbol{IsTupleType: true} ||
                    HasNestedTupleSlots(representative.Type) {
                    AddTupleContractPair(
                        representative.Symbol,
                        representative.Type,
                        current.Symbol,
                        current.Type,
                        tupleTainted,
                        contractOrValueEdges,
                        secondPrefix: current.Path,
                        bidirectional: true,
                        firstPrefix: representative.Path,
                        isContractBoundary: true
                    )
                } else {
                    ConnectSharedLeaf(current, representative, isOutputPair)
                    ConnectSharedLeaf(representative, current, isOutputPair)
                }
            }
        }
    }

    private func CollectMethodTypeParameterPaths(
        type ITypeSymbol?,
        prefix string,
        paths List[(Parameter ITypeParameterSymbol, Path string)]
    ) {
        switch type {
            case parameter is ITypeParameterSymbol{TypeParameterKind: TypeParameterKind.Method} {
                paths.Add((parameter, prefix))
            }
            case array is IArrayTypeSymbol {
                CollectMethodTypeParameterPaths(array.ElementType, AppendTuplePath(prefix, 0), paths)
            }
            case tuple is INamedTypeSymbol{IsTupleType: true} {
                for var i = 0; i < tuple.TupleElements.Length; i++ {
                    CollectMethodTypeParameterPaths(
                        TranslationContext.GetRawCSharpFieldType(
                            tuple.TupleElements[i],
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        AppendTuplePath(prefix, i),
                        paths
                    )
                }
            }
            case named is INamedTypeSymbol {
                for var i = 0; i < named.TypeArguments.Length; i++ {
                    CollectMethodTypeParameterPaths(named.TypeArguments[i], AppendTuplePath(prefix, i), paths)
                }
            }
        }
    }

    // Issue #3564: Dictionary<TKey, TValue> indexer/method parameters use the
    // receiver's generic TKey slot. When a promoted tuple flows into that slot,
    // carry its per-element taint back to the source field/property type so all
    // uses share Dictionary[(T?, U), TValue] instead of asserting at each use.
    private func CollectGenericReceiverTupleArgumentFlow(
        call SyntaxNode,
        argument IArgumentOperation,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let receiver ExpressionSyntax? = switch call {
            case InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax member}: member.Expression
            case elementAccess is ElementAccessExpressionSyntax: elementAccess.Expression
            default: default(ExpressionSyntax?)
        }
        if call is BaseObjectCreationExpressionSyntax creation {
            let sink ISymbol? = ResolveCreationTupleSink(creation, model)
            if TranslationContext.GetRawCSharpExpressionType(
                model,
                creation,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not INamedTypeSymbol createdType ||
                argument.Parameter is not IParameterSymbol creationParameter ||
                creationParameter.RefKind == RefKind.Out ||
                creationParameter.RefKind == RefKind.Ref ||
                argument.Value?.Syntax is not ExpressionSyntax creationValue {
                return
            }
            if !TryGetGenericReceiverTuplePath(
                createdType,
                creationParameter,
                out var creationTupleType,
                out var creationTuplePath
            ) {
                CollectCreatedTypeInterfaceTupleContractEdges(
                    creation,
                    sink,
                    createdType,
                    creationParameter,
                    creationValue,
                    model,
                    tupleContractEdges
                )
                return
            }
            let createdTainted = HashSet[TupleElementKey](TupleElementKeyComparer.Instance)
            let createdEdges = List[(Target TupleElementKey, Source TupleElementKey)]()
            let createdScalarEdges = List[(Target TupleElementKey, Source ISymbol)]()
            CollectTupleValueFlow(
                createdType,
                creationTupleType,
                creationValue,
                model,
                EncodeTuplePath(creationTuplePath),
                createdTainted,
                createdEdges,
                createdScalarEdges
            )
            for key in createdTainted {
                for (mappedTarget, mappedPath) in MapCreationTupleTargets(sink, createdType, key.Path, creation) {
                    tupleTainted.Add(TupleElementKey(mappedTarget, mappedPath))
                }
            }
            for (targetKey, sourceKey) in createdEdges {
                for (mappedTarget, mappedPath) in MapCreationTupleTargets(sink, createdType, targetKey.Path, creation) {
                    tupleEdges.Add((TupleElementKey(mappedTarget, mappedPath), sourceKey))
                }
            }
            for (targetKey, scalarSource) in createdScalarEdges {
                for (mappedTarget, mappedPath) in MapCreationTupleTargets(sink, createdType, targetKey.Path, creation) {
                    tupleScalarEdges.Add((TupleElementKey(mappedTarget, mappedPath), scalarSource))
                }
            }
            return
        }
        let target ISymbol? = if receiver != nil { model.GetSymbolInfo(receiver).Symbol } else { default(ISymbol?) }
        // Issue #3641: a LOCAL collection is just as much a declaration sink as
        // a field/property — `var prepared = new List<(string, byte[])>();
        // prepared.Add((path, original))` is where the null-bearing element
        // enters the tuple that the enclosing method then returns.
        let targetType ITypeSymbol? = SymbolValueType(target)
        // Scalar flow already treats out as callee-to-caller and deliberately
        // excludes ref, so neither is receiver-directed here.
        if !(
            (
                target is IFieldSymbol ||
                    target is IPropertySymbol ||
                    target is ILocalSymbol ||
                    target is IParameterSymbol
            )
        ) ||
            targetType is not INamedTypeSymbol receiverType ||
            argument.Parameter is not IParameterSymbol parameter ||
            parameter.RefKind == RefKind.Out ||
            parameter.RefKind == RefKind.Ref ||
            !TryGetGenericReceiverTuplePath(receiverType, parameter, out var tupleType, out var tuplePath) ||
            argument.Value?.Syntax is not ExpressionSyntax value {
            return
        }
        CollectTupleValueFlow(
            Canonical(target),
            tupleType,
            value,
            model,
            EncodeTuplePath(tuplePath),
            tupleTainted,
            tupleEdges,
            tupleScalarEdges
        )
    }

    internal func IsCreationTupleElementTainted(
        compilation CSharpCompilation?,
        sink ISymbol?,
        createdType INamedTypeSymbol,
        createdPath IReadOnlyList[int32],
        siblingCompilations IReadOnlyList[CSharpCompilation]? = nil,
        creation BaseObjectCreationExpressionSyntax? = nil
    ) bool {
        if compilation == nil || createdPath.Count == 0 {
            return false
        }
        using let catalogScope = UseCatalogScope(compilation, siblingCompilations)
        let targets = MapCreationTupleTargets(sink, createdType, EncodeTuplePath(createdPath), creation)
        for (targetSymbol, targetPath) in targets {
            if !IsTupleElementTaintedCore(
                compilation,
                targetSymbol,
                targetPath,
                siblingCompilations,
                HashSet[ScalarQuery](ScalarQueryComparer.Instance),
                HashSet[TupleElementQuery](TupleElementQueryComparer.Instance)
            ) {
                return false
            }
        }
        return targets.Count > 0
    }

    internal func MapCreationTupleTargets(
        sink ISymbol?,
        createdType INamedTypeSymbol,
        createdPath string,
        creation BaseObjectCreationExpressionSyntax? = nil
    ) IReadOnlyList[(Target ISymbol, Path string)] {
        let fallbackPath = CreationScopedTuplePath(creation, createdPath)
        if sink == nil || SymbolValueType(sink) is not INamedTypeSymbol sinkType {
            return [](Target ISymbol, Path string){(createdType, fallbackPath)}
        }
        if SymbolEqualityComparer.Default.Equals(
            NormalizeContractTupleNames(createdType),
            NormalizeContractTupleNames(sinkType)
        ) {
            return [](Target ISymbol, Path string){(Canonical(sink)!!, createdPath)}
        }
        let canonicalSink = Canonical(sink)!!
        let matches = List[(Target ISymbol, Path string)]()
        let seen = HashSet[string](StringComparer.Ordinal)
        for slot in ProjectedTupleContractSlots(sink, createdType, createdType, sinkType) {
            if createdPath == slot.DerivedPath ||
                createdPath.StartsWith(slot.DerivedPath + ".", StringComparison.Ordinal) {
                let mappedPath = slot.BasePath + createdPath.Substring(slot.DerivedPath.Length)
                if seen.Add(mappedPath) {
                    matches.Add((canonicalSink, mappedPath))
                }
            }
        }
        if matches.Count > 0 {
            return matches
        }
        return [](Target ISymbol, Path string){(createdType, fallbackPath)}
    }

    private func CreationScopedTuplePath(creation BaseObjectCreationExpressionSyntax?, path string) string {
        if creation == nil {
            return path
        }
        let file = creation.SyntaxTree.FilePath ?? string.Empty
        let span = creation.SpanStart.ToString(CultureInfo.InvariantCulture)
        return "creation@" + file + "#" + span + ":" + path
    }

    private func StripCreationTupleScope(path string) string {
        if !path.StartsWith("creation@", StringComparison.Ordinal) {
            return path
        }
        let separator = path.LastIndexOf(':')
        return if separator < 0 { path } else { path.Substring(separator + 1) }
    }

    internal func ResolveCreationTupleSink(creation BaseObjectCreationExpressionSyntax, model SemanticModel) ISymbol? {
        var node SyntaxNode = creation
        while true {
            if (node.Parent is ParenthesizedExpressionSyntax or CastExpressionSyntax or CheckedExpressionSyntax) ||
                (
                    node.Parent is PostfixUnaryExpressionSyntax suppress &&
                        suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression)
                ) ||
                (
                    node.Parent is ConditionalExpressionSyntax conditional &&
                        (conditional.WhenTrue == node || conditional.WhenFalse == node)
                ) ||
                (
                    node.Parent is BinaryExpressionSyntax coalesce &&
                        coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                        (coalesce.Left == node || coalesce.Right == node)
                ) {
                node = node.Parent!!
                continue
            }
            if node.Parent is SwitchExpressionArmSyntax arm && arm.Expression == node && arm.Parent != nil {
                node = arm.Parent!!
                continue
            }
            break
        }
        return switch node.Parent {
            case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator}: model.GetDeclaredSymbol(
                declarator
            )
            case EqualsValueClauseSyntax{Parent: PropertyDeclarationSyntax property}: model.GetDeclaredSymbol(property)
            case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                SyntaxKind.SimpleAssignmentExpression
            ) &&
                assignment.Right == node: ResolveAssignable(assignment.Left, model)
            case argument is ArgumentSyntax: (model.GetOperation(argument) as IArgumentOperation)?.Parameter
            case returnStatement is ReturnStatementSyntax: OwningMember(
                model.GetEnclosingSymbol(returnStatement.SpanStart)
            )
            case yieldStatement is YieldStatementSyntax: OwningMember(
                model.GetEnclosingSymbol(yieldStatement.SpanStart)
            )
            case arrow is ArrowExpressionClauseSyntax: OwningMember(model.GetDeclaredSymbol(arrow.Parent!!))
            default: default(ISymbol?)
        }
    }

    /// Issue #3641: routes a value flowing into a declaration to the bare-tuple
    /// collector or to the nested (generic type argument) one, so a tuple that
    /// lives under `List<T>` / `IReadOnlyList<T>` / `IEnumerable<T>` is the same
    /// declaration sink as a bare tuple. G# tuple types agree structurally, so a
    /// producer's return, the intermediate locals and the consumer's parameter
    /// must all render an element identically or none of them may.
    /// @param target The declaration receiving the value.
    /// @param targetType The declaration's declared (or awaited) type.
    /// @param value The flowing value expression.
    /// @param model The semantic model for [`value`](paramref).
    /// @param tupleTainted Directly tainted tuple leaves.
    /// @param tupleEdges Tuple-leaf to tuple-leaf edges.
    /// @param tupleTainted Directly tainted tuple leaves.
    /// @param tupleEdges Tuple-leaf to tuple-leaf edges.
    /// @param tupleScalarEdges Tuple-leaf to scalar-declaration edges.
    /// @param prefix The enclosing array-element path.
    /// @param isCallBoundary True when collecting an argument at a call boundary.
    /// @param tupleContractEdges Bidirectional contract edges for invariant storage.
    private func CollectDeclarationTupleFlow(
        target ISymbol?,
        targetType ITypeSymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        prefix string = "",
        isCallBoundary bool = false,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil
    ) {
        if target == nil {
            return
        }
        if targetType is INamedTypeSymbol tuple && tuple.IsTupleType {
            CollectTupleValueFlow(
                target,
                tuple,
                value,
                model,
                prefix,
                tupleTainted,
                tupleEdges,
                tupleScalarEdges,
                isCallBoundary: isCallBoundary,
                tupleContractEdges: tupleContractEdges
            )
            return
        }
        if targetType is INamedTypeSymbol{
            OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T},
            TypeArguments: {Length: 1}
        } nullableTuple &&
            nullableTuple.TypeArguments[0] is INamedTypeSymbol{IsTupleType: true} underlyingTuple {
            CollectTupleValueFlow(
                target,
                underlyingTuple,
                value,
                model,
                AppendTuplePath(prefix, 0),
                tupleTainted,
                tupleEdges,
                tupleScalarEdges,
                isCallBoundary: isCallBoundary,
                tupleContractEdges: tupleContractEdges
            )
            return
        }
        CollectNestedTupleValueFlow(
            target,
            targetType,
            value,
            model,
            tupleTainted,
            tupleEdges,
            tupleScalarEdges,
            prefix,
            isCallBoundary,
            tupleContractEdges
        )
    }

    // Collect constructions in their own shape, then project evidence into the destination's generic view.
    private func CollectNestedTupleValueFlow(
        target ISymbol,
        targetType ITypeSymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        prefix string,
        isCallBoundary bool = false,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil
    ) {
        var value = value
        let targetSlots = List[(Path string, Tuple INamedTypeSymbol)]()
        CollectNestedTupleSlots(targetType, prefix, targetSlots)
        if targetSlots.Count == 0 {
            return
        }
        value = UnwrapTupleValue(value)
        switch value {
            case nil {
                return
            }
            case conditional is ConditionalExpressionSyntax {
                CollectNestedTupleValueFlow(
                    target,
                    targetType,
                    conditional.WhenTrue,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    prefix,
                    isCallBoundary,
                    tupleContractEdges
                )
                CollectNestedTupleValueFlow(
                    target,
                    targetType,
                    conditional.WhenFalse,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    prefix,
                    isCallBoundary,
                    tupleContractEdges
                )
                return
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                CollectNestedTupleValueFlow(
                    target,
                    targetType,
                    coalesce.Left,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    prefix,
                    isCallBoundary,
                    tupleContractEdges
                )
                CollectNestedTupleValueFlow(
                    target,
                    targetType,
                    coalesce.Right,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    prefix,
                    isCallBoundary,
                    tupleContractEdges
                )
                return
            }
            case switchExpression is SwitchExpressionSyntax {
                for arm in switchExpression.Arms {
                    CollectNestedTupleValueFlow(
                        target,
                        targetType,
                        arm.Expression,
                        model,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        prefix,
                        isCallBoundary,
                        tupleContractEdges
                    )
                }
                return
            }
        }
        let initializer InitializerExpressionSyntax? = switch value {
            case creation is BaseObjectCreationExpressionSyntax: creation.Initializer
            case array is ArrayCreationExpressionSyntax: array.Initializer
            case array is ImplicitArrayCreationExpressionSyntax: array.Initializer
            case bare is InitializerExpressionSyntax: bare
            default: default(InitializerExpressionSyntax?)
        }
        let valueType = TranslationContext.GetRawCSharpExpressionType(
            model,
            value!!,
            RawRoslynTypeReason.PrePassAnalysis
        )
        if value is ArrayCreationExpressionSyntax &&
            initializer == nil &&
            targetType is IArrayTypeSymbol &&
            target != nil {
            for slot in targetSlots {
                for var i = 0; i < slot.Tuple.TupleElements.Length; i++ {
                    let elementType = TranslationContext.GetRawCSharpFieldType(
                        slot.Tuple.TupleElements[i],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    if CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(elementType, model.Compilation) {
                        tupleTainted.Add(TupleElementKey(target, AppendTuplePath(slot.Path, i)))
                    }
                }
            }
            return
        }
        if initializer != nil && valueType != nil && !SymbolEqualityComparer.Default.Equals(valueType, targetType) {
            let direct = HashSet[TupleElementKey](TupleContractKeyComparer.Instance)
            let edges = List[(Target TupleElementKey, Source TupleElementKey)]()
            let scalarEdges = List[(Target TupleElementKey, Source ISymbol)]()
            CollectDeclarationTupleFlow(valueType, valueType, value, model, direct, edges, scalarEdges)
            for slot in targetSlots {
                let relativePath = if prefix.Length == 0 { slot.Path } else { slot.Path.Substring(prefix.Length + 1) }
                if !TryProjectTupleSlot(valueType, targetType, relativePath, out var projected) {
                    continue
                }
                let sourcePrefix = if projected.Length == 0 { "" } else { projected + "." }
                let MapKey = func(key TupleElementKey) TupleElementKey? {
                    if !key.ContractPath.StartsWith(sourcePrefix, StringComparison.Ordinal) {
                        return nil
                    }
                    let leaf = key.ContractPath.Substring(sourcePrefix.Length)
                    let mappedPath = if slot.Path.Length == 0 { leaf } else { slot.Path + "." + leaf }
                    if isCallBoundary &&
                        target is IParameterSymbol &&
                        IsSubstitutableMethodPosition(target, mappedPath) {
                        return nil
                    }
                    return TupleElementKey(target, mappedPath)
                }
                for key in direct {
                    if MapKey(key) is {} mapped {
                        tupleTainted.Add(mapped)
                    }
                }
                for (key, source) in edges {
                    if MapKey(key) is {} mapped {
                        tupleEdges.Add((mapped, source))
                    }
                }
                for (key, source) in scalarEdges {
                    if MapKey(key) is {} mapped {
                        tupleScalarEdges.Add((mapped, source))
                    }
                }
            }
            return
        }
        if initializer != nil && targetType is IArrayTypeSymbol arrayType {
            for element in InitializerLeaves(initializer) {
                CollectDeclarationTupleFlow(
                    target,
                    arrayType.ElementType,
                    element,
                    model,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    AppendTuplePath(prefix, 0),
                    isCallBoundary,
                    tupleContractEdges
                )
            }
            return
        }
        if initializer != nil &&
            value is BaseObjectCreationExpressionSyntax creation &&
            TranslationContext.GetRawCSharpExpressionType(
                model,
                creation,
                RawRoslynTypeReason.PrePassAnalysis
            ) is INamedTypeSymbol createdType {
            let CollectWrite = func(contractType ITypeSymbol, element ExpressionSyntax) {
                if TryGetGenericReceiverTuplePath(createdType, contractType, out _, out var path) {
                    let encodedPath = EncodeTuplePath(path)
                    for slot in targetSlots {
                        let relativePath = if prefix.Length == 0 {
                            slot.Path
                        } else {
                            slot.Path.Substring(prefix.Length + 1)
                        }
                        if !TryProjectTupleSlot(createdType, targetType, relativePath, out var projected) ||
                            projected != encodedPath {
                            continue
                        }
                        CollectTupleValueFlow(
                            target,
                            slot.Tuple,
                            element,
                            model,
                            slot.Path,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            isCallBoundary: isCallBoundary,
                            tupleContractEdges: tupleContractEdges
                        )
                    }
                    return
                }
                if contractType is ITypeParameterSymbol typeParameter &&
                    typeParameter.ContainingType is {} declaringType &&
                    TryGetEffectiveTypeParameterIndex(
                        createdType,
                        declaringType.OriginalDefinition,
                        typeParameter.Ordinal,
                        out var paramIndex
                    ) {
                    let effectiveArguments = EffectiveTypeArguments(createdType)
                    if paramIndex >= 0 && paramIndex < effectiveArguments.Count {
                        let slotType = effectiveArguments[paramIndex]
                        if NestedTupleSlots(slotType).Count > 0 {
                            CollectDeclarationTupleFlow(
                                target,
                                slotType,
                                element,
                                model,
                                tupleTainted,
                                tupleEdges,
                                tupleScalarEdges,
                                AppendTuplePath(prefix, paramIndex),
                                isCallBoundary,
                                tupleContractEdges
                            )
                        }
                    }
                }
            }
            for element in initializer.Expressions {
                if element is AssignmentExpressionSyntax assignment &&
                    assignment.Left is ImplicitElementAccessSyntax &&
                    model.GetSymbolInfo(assignment.Left).Symbol is IPropertySymbol indexer {
                    CollectWrite(
                        TranslationContext.GetRawCSharpPropertyType(
                            indexer.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        assignment.Right
                    )
                    for argument in GetCallArguments(assignment.Left, model) {
                        if argument.Parameter is {} parameter && argument.Value.Syntax is ExpressionSyntax key {
                            CollectWrite(
                                TranslationContext.GetRawCSharpParameterType(
                                    parameter.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                key
                            )
                        }
                    }
                } else if initializer.IsKind(SyntaxKind.CollectionInitializerExpression) &&
                    model.GetCollectionInitializerSymbolInfo(element).Symbol is IMethodSymbol add &&
                    !add.IsExtensionMethod {
                    let values = if element is InitializerExpressionSyntax complex {
                        complex.Expressions.ToList()
                    } else {
                        List[ExpressionSyntax]{element}
                    }
                    for var i = 0; i < values.Count && i < add.OriginalDefinition.Parameters.Length; i++ {
                        CollectWrite(
                            TranslationContext.GetRawCSharpParameterType(
                                add.OriginalDefinition.Parameters[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            values[i]
                        )
                    }
                }
            }
            return
        }
        if !TryResolveTupleContainerSource(value, model, out var source, out var sourceType, out var sourcePrefix) {
            return
        }
        let sourceSlots = NestedTupleSlots(sourceType, sourcePrefix)
        for slot in targetSlots {
            let relativePath = if prefix.Length == 0 { slot.Path } else { slot.Path.Substring(prefix.Length + 1) }
            if !TryProjectTupleSlot(sourceType, targetType, relativePath, out var projected) {
                continue
            }
            let expectedPath = if sourcePrefix.Length == 0 {
                projected
            } else if projected.Length == 0 {
                sourcePrefix
            } else {
                sourcePrefix + "." + projected
            }
            let i = sourceSlots.FindIndex(
                (sourceSlot(Path string, Tuple INamedTypeSymbol)) -> sourceSlot.Path == expectedPath
            )
            if i < 0 || slot.Tuple.TupleElements.Length != sourceSlots[i].Tuple.TupleElements.Length {
                continue
            }
            let sharedContainerContract = tupleContractEdges != nil &&
                (
                    (targetType is IArrayTypeSymbol && sourceType is IArrayTypeSymbol) ||
                        (
                            targetType is INamedTypeSymbol &&
                                sourceType is INamedTypeSymbol &&
                                SlotCrossesSharedContainer(targetType, prefix, slot.Path) &&
                                SlotCrossesSharedContainer(sourceType, sourcePrefix, sourceSlots[i].Path)
                        )
                )
            let crossSubstitutable = IsCrossMemberSubstitutablePosition(target, slot.Path, source) ||
                IsCrossMemberSubstitutablePosition(source, sourceSlots[i].Path, target)
            let activeEdges = if sharedContainerContract && !crossSubstitutable {
                tupleContractEdges!!
            } else {
                tupleEdges
            }
            AddTupleShapeEdges(
                target,
                slot.Tuple,
                slot.Path,
                source,
                sourceSlots[i].Tuple,
                sourceSlots[i].Path,
                tupleTainted,
                activeEdges,
                tupleContractEdges,
                isCallBoundary,
                isContractBoundary: sharedContainerContract && !crossSubstitutable
            )
            if sharedContainerContract && !crossSubstitutable {
                AddTupleReverseContractEdges(
                    source,
                    sourceSlots[i].Tuple,
                    sourceSlots[i].Path,
                    target,
                    slot.Tuple,
                    slot.Path,
                    tupleContractEdges!!
                )
            }
        }
    }

    // Issue #6409: when a constructed generic container (`new Dictionary<(A, B), V>(comparer)`)
    // accepts a source-declared object implementing a generic interface parameterized by one of
    // the constructed type's tuple type arguments (`IEqualityComparer<TKey>`), link the container's
    // tuple leaves bidirectionally with the implemented interface and its implementing members.
    private func CollectCreatedTypeInterfaceTupleContractEdges(
        creation BaseObjectCreationExpressionSyntax,
        sink ISymbol?,
        createdType INamedTypeSymbol,
        creationParameter IParameterSymbol,
        creationValue ExpressionSyntax,
        model SemanticModel,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        if TranslationContext.GetRawCSharpParameterType(
            creationParameter.OriginalDefinition,
            RawRoslynTypeReason.PrePassAnalysis
        ) is not INamedTypeSymbol{TypeKind: TypeKind.Interface, IsGenericType: true} paramIface ||
            TranslationContext.GetRawCSharpExpressionType(
                model,
                creationValue,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not INamedTypeSymbol argType ||
            !IsSourceAssembly(model.Compilation, argType.ContainingAssembly) {
            return
        }
        let expectedIface = NormalizeContractTupleNames(
            TranslationContext.GetRawCSharpParameterType(creationParameter, RawRoslynTypeReason.PrePassAnalysis)
        )
        var implementedIface INamedTypeSymbol? = nil
        for candidate in argType.AllInterfaces {
            if SymbolEqualityComparer.Default.Equals(NormalizeContractTupleNames(candidate), expectedIface) {
                implementedIface = candidate
                break
            }
        }
        if implementedIface == nil {
            return
        }
        let resolvedIface = implementedIface
        let createdDefArgs = EffectiveTypeArguments(createdType.OriginalDefinition)
        let createdArgs = EffectiveTypeArguments(createdType)
        let ifaceArgs = EffectiveTypeArguments(resolvedIface)
        let ifaceDefParams = resolvedIface.OriginalDefinition.TypeParameters
        let AddMatchedTupleEdges = func(
            createdTuple INamedTypeSymbol,
            createdPrefix string,
            ifaceTuple INamedTypeSymbol,
            ifacePrefix string,
            ifaceTypeParam ITypeParameterSymbol,
            relativePrefix string
        ) {
            let stack = Stack[
                (Created INamedTypeSymbol, CreatedPath string, Iface INamedTypeSymbol, IfacePath string, RelPath string)
            ]()
            stack.Push((createdTuple, createdPrefix, ifaceTuple, ifacePrefix, relativePrefix))
            while stack.Count > 0 {
                let (cTuple, cPath, iTuple, iPath, relPath) = stack.Pop()
                let count = Math.Min(cTuple.TupleElements.Length, iTuple.TupleElements.Length)
                for var e = 0; e < count; e++ {
                    let cElem = TranslationContext.GetRawCSharpFieldType(
                        cTuple.TupleElements[e],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let iElem = TranslationContext.GetRawCSharpFieldType(
                        iTuple.TupleElements[e],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let nextCPath = AppendTuplePath(cPath, e)
                    let nextIPath = AppendTuplePath(iPath, e)
                    let nextRelPath = AppendTuplePath(relPath, e)
                    if cElem is INamedTypeSymbol nestedC &&
                        nestedC.IsTupleType &&
                        iElem is INamedTypeSymbol nestedI &&
                        nestedI.IsTupleType {
                        stack.Push((nestedC, nextCPath, nestedI, nextIPath, nextRelPath))
                    } else if cElem.IsReferenceType && iElem.IsReferenceType {
                        let ifaceKey = TupleElementKey(resolvedIface, nextIPath)
                        for (mappedTarget, mappedPath) in MapCreationTupleTargets(
                            sink,
                            createdType,
                            nextCPath,
                            creation
                        ) {
                            let targetKey = TupleElementKey(mappedTarget, mappedPath)
                            tupleContractEdges.Add((targetKey, ifaceKey))
                            tupleContractEdges.Add((ifaceKey, targetKey))
                        }
                        for ifaceMember in resolvedIface.GetMembers() {
                            if ifaceMember is not IMethodSymbol{MethodKind: MethodKind.Ordinary} ifaceMethod ||
                                argType.FindImplementationForInterfaceMember(
                                    ifaceMethod
                                ) is not IMethodSymbol implMethod {
                                continue
                            }
                            let origMethod = ifaceMethod.OriginalDefinition
                            for var mIdx = 0;
                                mIdx < origMethod.Parameters.Length && mIdx < implMethod.Parameters.Length;
                                mIdx++ {
                                if SymbolEqualityComparer.Default.Equals(
                                    TranslationContext.GetRawCSharpParameterType(
                                        origMethod.Parameters[mIdx],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    ),
                                    ifaceTypeParam
                                ) {
                                    let implKey = TupleElementKey(implMethod.Parameters[mIdx], nextRelPath)
                                    tupleContractEdges.Add((implKey, ifaceKey))
                                    tupleContractEdges.Add((ifaceKey, implKey))
                                }
                            }
                            if !origMethod.ReturnsVoid &&
                                SymbolEqualityComparer.Default.Equals(
                                    TranslationContext.GetRawCSharpReturnType(
                                        origMethod,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    ),
                                    ifaceTypeParam
                                ) {
                                let implRetKey = TupleElementKey(implMethod, nextRelPath)
                                tupleContractEdges.Add((implRetKey, ifaceKey))
                                tupleContractEdges.Add((ifaceKey, implRetKey))
                            }
                        }
                    }
                }
            }
        }
        for var pIdx = 0;
            pIdx < paramIface.TypeArguments.Length && pIdx < ifaceArgs.Count && pIdx < ifaceDefParams.Length;
            pIdx++ {
            if paramIface.TypeArguments[pIdx] is not ITypeParameterSymbol tp {
                continue
            }
            var createdIdx = -1
            for var cIdx = 0; cIdx < createdDefArgs.Count && cIdx < createdArgs.Count; cIdx++ {
                if SymbolEqualityComparer.Default.Equals(createdDefArgs[cIdx], tp) {
                    createdIdx = cIdx
                    break
                }
            }
            if createdIdx < 0 {
                continue
            }
            if createdArgs[createdIdx] is INamedTypeSymbol{IsTupleType: true} createdTuple &&
                ifaceArgs[pIdx] is INamedTypeSymbol{IsTupleType: true} ifaceTuple &&
                createdTuple.TupleElements.Length == ifaceTuple.TupleElements.Length {
                AddMatchedTupleEdges(
                    createdTuple,
                    createdIdx.ToString(CultureInfo.InvariantCulture),
                    ifaceTuple,
                    pIdx.ToString(CultureInfo.InvariantCulture),
                    ifaceDefParams[pIdx],
                    string.Empty
                )
            }
        }
    }

    private func AddTupleReverseContractEdges(
        target ISymbol?,
        targetTuple INamedTypeSymbol?,
        targetPrefix string,
        source ISymbol?,
        sourceTuple INamedTypeSymbol?,
        sourcePrefix string,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let count = Math.Min(targetTuple!!.TupleElements.Length, sourceTuple!!.TupleElements.Length)
        for var i = 0; i < count; i++ {
            let targetType = TranslationContext.GetRawCSharpFieldType(
                targetTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let sourceType = TranslationContext.GetRawCSharpFieldType(
                sourceTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let targetPath = AppendTuplePath(targetPrefix, i)
            let sourcePath = AppendTuplePath(sourcePrefix, i)
            if targetType is INamedTypeSymbol nestedTarget &&
                nestedTarget.IsTupleType &&
                sourceType is INamedTypeSymbol nestedSource &&
                nestedSource.IsTupleType {
                AddTupleReverseContractEdges(
                    target,
                    nestedTarget,
                    targetPath,
                    source,
                    nestedSource,
                    sourcePath,
                    tupleContractEdges
                )
            } else if targetType.IsReferenceType {
                if IsCrossMemberSubstitutablePosition(target, targetPath, source) ||
                    IsCrossMemberSubstitutablePosition(source, sourcePath, target) {
                    continue
                }
                tupleContractEdges.Add((TupleElementKey(target, targetPath), TupleElementKey(source, sourcePath)))
            }
        }
    }

    private func CollectTupleValueFlow(
        target ISymbol?,
        targetTuple INamedTypeSymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        prefix string,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        respectNullGuards bool = false,
        isCallBoundary bool = false,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil,
        valueFlow Action[TupleElementKey, ExpressionSyntax]? = nil
    ) {
        var value = value
        value = UnwrapTupleValue(value)
        switch value {
            case nil {
                return
            }
            case conditional is ConditionalExpressionSyntax {
                CollectTupleValueFlow(
                    target,
                    targetTuple,
                    conditional.WhenTrue,
                    model,
                    prefix,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    respectNullGuards,
                    isCallBoundary,
                    tupleContractEdges,
                    valueFlow
                )
                CollectTupleValueFlow(
                    target,
                    targetTuple,
                    conditional.WhenFalse,
                    model,
                    prefix,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    respectNullGuards,
                    isCallBoundary,
                    tupleContractEdges,
                    valueFlow
                )
                return
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                CollectTupleValueFlow(
                    target,
                    targetTuple,
                    coalesce.Left,
                    model,
                    prefix,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    respectNullGuards,
                    isCallBoundary,
                    tupleContractEdges,
                    valueFlow
                )
                CollectTupleValueFlow(
                    target,
                    targetTuple,
                    coalesce.Right,
                    model,
                    prefix,
                    tupleTainted,
                    tupleEdges,
                    tupleScalarEdges,
                    respectNullGuards,
                    isCallBoundary,
                    tupleContractEdges,
                    valueFlow
                )
                return
            }
            case switchExpression is SwitchExpressionSyntax {
                for arm in switchExpression.Arms {
                    CollectTupleValueFlow(
                        target,
                        targetTuple,
                        arm.Expression,
                        model,
                        prefix,
                        tupleTainted,
                        tupleEdges,
                        tupleScalarEdges,
                        respectNullGuards,
                        isCallBoundary,
                        tupleContractEdges,
                        valueFlow
                    )
                }
                return
            }
            case tuple is TupleExpressionSyntax when tuple.Arguments.Count == targetTuple!!.TupleElements.Length {
                for var i = 0; i < targetTuple!!.TupleElements.Length; i++ {
                    let targetType = TranslationContext.GetRawCSharpFieldType(
                        targetTuple!!.TupleElements[i],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let elementValue = tuple.Arguments[i].Expression
                    let path = AppendTuplePath(prefix, i)
                    if targetType is INamedTypeSymbol nestedTarget && nestedTarget.IsTupleType {
                        CollectTupleValueFlow(
                            target,
                            nestedTarget,
                            elementValue,
                            model,
                            path,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            respectNullGuards,
                            isCallBoundary,
                            tupleContractEdges,
                            valueFlow
                        )
                        continue
                    }
                    valueFlow?.Invoke(TupleElementKey(target, path), elementValue)
                    if HasNestedTupleSlots(targetType) {
                        CollectDeclarationTupleFlow(
                            target,
                            targetType,
                            elementValue,
                            model,
                            tupleTainted,
                            tupleEdges,
                            tupleScalarEdges,
                            path,
                            isCallBoundary,
                            tupleContractEdges
                        )
                    }
                    if IsEligibleTupleLeaf(targetType) &&
                        !(isCallBoundary && target is IParameterSymbol && IsSubstitutableMethodPosition(target, path)) {
                        let targetKey = TupleElementKey(target, path)
                        let contextualOperator IMethodSymbol? = GetContextualOperator(elementValue, model, targetType)
                        let canForwardElement = contextualOperator == nil ||
                            CanForwardConversionOperandNullability(
                                targetType,
                                TranslationContext.GetRawCSharpExpressionType(
                                    model,
                                    elementValue,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                contextualOperator
                            )
                        if IsNullOrSuppressedNull(elementValue) ||
                            IsDirectlyNullable(elementValue, model, respectNullGuards, resultType: targetType) {
                            tupleTainted.Add(targetKey)
                        } else if canForwardElement &&
                            TryResolveTupleElementSource(elementValue, model, out var tupleSource) {
                            tupleEdges.Add((targetKey, tupleSource))
                        } else {
                            for flow in ResolveSourceFlows(
                                elementValue,
                                model,
                                respectNullGuards: respectNullGuards,
                                resultType: targetType
                            ) {
                                if flow.RootGuarded ||
                                    flow.RootNarrowed ||
                                    (
                                        flow.AwaitDepth == 0 &&
                                            flow.Symbol is IMethodSymbol method &&
                                            (
                                                HasProjectedReturnResult(method) ||
                                                    IsSourceIteratorEnvelope(model.Compilation, method)
                                            )
                                    ) {
                                    continue
                                }
                                let scalarSource = Canonical(flow.Symbol)
                                // Issue #3615 (2026-08-28 nightly, Cs2Gs.Translator
                                // wall): only SOURCE-declared symbols propagate
                                // into a declaration's tuple element. An imported
                                // metadata member can enter the tainted set only
                                // through the defensive-use seeds (`x?.M` /
                                // `x == null` at some OTHER site) — its declared
                                // annotation is the contract for the value
                                // flowing HERE, and an annotated-nullable
                                // imported read is already caught by
                                // IsDirectlyNullable above. Letting the
                                // defensive-use heuristic rewrite a source
                                // field's element type widened
                                // `HashSet[(SyntaxTree, ...)]` to
                                // `(SyntaxTree?, ...)` and broke every
                                // deconstructing reader. Source-declared is
                                // tested via DeclaringSyntaxReferences (an
                                // imported metadata symbol has none); the null
                                // guard also keeps the self-migrated form of
                                // this loop well-typed — ResolveSources'
                                // iterator element is promoted to ISymbol? by
                                // the same analysis this file implements.
                                if scalarSource == nil {
                                    continue
                                }
                                if scalarSource.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                                    !IsSourceAssembly(model.Compilation, scalarSource.ContainingAssembly) {
                                    continue
                                }
                                tupleScalarEdges.Add((targetKey, scalarSource))
                            }
                        }
                    }
                }
                return
            }
        }
        if IsDefaultTupleValue(value, model) {
            TaintAllTupleLeaves(target, targetTuple, prefix, tupleTainted, isCallBoundary)
            return
        }
        if TryResolveTupleStorageSource(value, model, out var source, out var sourceTuple, out var sourcePrefix) {
            AddTupleShapeEdges(
                target,
                targetTuple,
                prefix,
                source,
                sourceTuple,
                sourcePrefix,
                tupleTainted,
                tupleEdges,
                tupleContractEdges,
                isCallBoundary,
                includeTaskLinks: valueFlow != nil
            )
        }
    }

    private func AddTupleShapeEdges(
        target ISymbol?,
        targetTuple INamedTypeSymbol?,
        targetPrefix string,
        source ISymbol?,
        sourceTuple INamedTypeSymbol?,
        sourcePrefix string,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil,
        isCallBoundary bool = false,
        isContractBoundary bool = false,
        includeTaskLinks bool = false
    ) {
        let count = Math.Min(targetTuple!!.TupleElements.Length, sourceTuple!!.TupleElements.Length)
        for var i = 0; i < count; i++ {
            let targetType = TranslationContext.GetRawCSharpFieldType(
                targetTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let sourceType = TranslationContext.GetRawCSharpFieldType(
                sourceTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let targetPath = AppendTuplePath(targetPrefix, i)
            let sourcePath = AppendTuplePath(sourcePrefix, i)
            if targetType is INamedTypeSymbol nestedTarget &&
                nestedTarget.IsTupleType &&
                sourceType is INamedTypeSymbol nestedSource &&
                nestedSource.IsTupleType {
                AddTupleShapeEdges(
                    target,
                    nestedTarget,
                    targetPath,
                    source,
                    nestedSource,
                    sourcePath,
                    tupleTainted,
                    tupleEdges,
                    tupleContractEdges,
                    isCallBoundary,
                    isContractBoundary,
                    includeTaskLinks
                )
                continue
            }
            if HasNestedTupleSlots(targetType) && HasNestedTupleSlots(sourceType) {
                let targetSlots = NestedTupleSlots(targetType, targetPath)
                let sourceSlots = NestedTupleSlots(sourceType, sourcePath)
                if targetSlots.Count == sourceSlots.Count {
                    let sharedArray = tupleContractEdges != nil &&
                        targetType is IArrayTypeSymbol &&
                        sourceType is IArrayTypeSymbol
                    for var j = 0; j < targetSlots.Count; j++ {
                        if targetSlots[j].Tuple.TupleElements.Length == sourceSlots[j].Tuple.TupleElements.Length {
                            let crossSubstitutable = IsCrossMemberSubstitutablePosition(
                                target,
                                targetSlots[j].Path,
                                source
                            ) ||
                                IsCrossMemberSubstitutablePosition(source, sourceSlots[j].Path, target)
                            let activeEdges = if sharedArray && !crossSubstitutable {
                                tupleContractEdges!!
                            } else {
                                tupleEdges
                            }
                            AddTupleShapeEdges(
                                target,
                                targetSlots[j].Tuple,
                                targetSlots[j].Path,
                                source,
                                sourceSlots[j].Tuple,
                                sourceSlots[j].Path,
                                tupleTainted,
                                activeEdges,
                                tupleContractEdges,
                                isCallBoundary,
                                isContractBoundary || (sharedArray && !crossSubstitutable),
                                includeTaskLinks
                            )
                            if sharedArray && !crossSubstitutable {
                                AddTupleReverseContractEdges(
                                    source,
                                    sourceSlots[j].Tuple,
                                    sourceSlots[j].Path,
                                    target,
                                    targetSlots[j].Tuple,
                                    targetSlots[j].Path,
                                    tupleContractEdges!!
                                )
                            }
                        }
                    }
                }
            }
            let constructedTarget = target is IMethodSymbol targetMethod &&
                !SymbolEqualityComparer.Default.Equals(targetMethod, targetMethod.OriginalDefinition)
            if (isCallBoundary || isContractBoundary || constructedTarget) &&
                IsCrossMemberSubstitutablePosition(target, targetPath, source) {
                continue
            }
            if includeTaskLinks && IsTaskLike(targetType) {
                tupleEdges.Add((TupleElementKey(target, targetPath), TupleElementKey(source, sourcePath)))
            } else {
                AddTupleLeafEdge(
                    target,
                    targetPath,
                    targetType,
                    source,
                    sourcePath,
                    sourceType,
                    tupleTainted,
                    tupleEdges
                )
            }
        }
    }

    private func AddTupleLeafEdge(
        target ISymbol?,
        targetPath string,
        targetType ITypeSymbol,
        source ISymbol?,
        sourcePath string,
        sourceType ITypeSymbol,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let isManagedRefLeaf = CSharpTypeMapper.IsRecognizedRuntimeType(targetType, "ManagedRef", "ReadOnlyManagedRef")
        if !IsEligibleTupleLeaf(targetType) && !isManagedRefLeaf {
            return
        }
        let targetKey = TupleElementKey(target, targetPath)
        if sourceType.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(sourceType) {
            tupleTainted.Add(targetKey)
        } else {
            tupleEdges.Add((targetKey, TupleElementKey(source, sourcePath)))
        }
    }

    private func TaintAllTupleLeaves(
        target ISymbol?,
        tupleType INamedTypeSymbol?,
        prefix string,
        tupleTainted HashSet[TupleElementKey],
        isCallBoundary bool = false
    ) {
        for var i = 0; i < tupleType!!.TupleElements.Length; i++ {
            let elementType = TranslationContext.GetRawCSharpFieldType(
                tupleType!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let path = AppendTuplePath(prefix, i)
            if elementType is INamedTypeSymbol nested && nested.IsTupleType {
                TaintAllTupleLeaves(target, nested, path, tupleTainted, isCallBoundary)
            } else if IsEligibleTupleLeaf(elementType) &&
                !(isCallBoundary && target is IParameterSymbol && IsSubstitutableMethodPosition(target, path)) {
                tupleTainted.Add(TupleElementKey(target, path))
            }
        }
    }

    private func CollectDeconstructionFlow(
        targetPattern ExpressionSyntax,
        value ExpressionSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        valueFlow Action[ISymbol?, ExpressionSyntax?]? = nil
    ) {
        if TryResolveDeconstructionTarget(targetPattern, model, out var scalarTarget) {
            if valueFlow != nil {
                valueFlow(scalarTarget, value)
            } else {
                CollectScalarValueFlow(scalarTarget, value, model, tainted, edges, scalarTupleEdges)
            }
            return
        }
        var value = value
        value = UnwrapTupleValue(value)
        if value is ConditionalExpressionSyntax conditional {
            CollectDeconstructionFlow(
                targetPattern,
                conditional.WhenTrue,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                valueFlow
            )
            CollectDeconstructionFlow(
                targetPattern,
                conditional.WhenFalse,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                valueFlow
            )
            return
        }
        if value is SwitchExpressionSyntax switchExpression {
            for arm in switchExpression.Arms {
                CollectDeconstructionFlow(
                    targetPattern,
                    arm.Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    valueFlow
                )
            }
            return
        }
        if value is TupleExpressionSyntax tupleValue &&
            TryGetDeconstructionElements(targetPattern, out var targets) &&
            targets!!.Count == tupleValue.Arguments.Count {
            for var i = 0; i < targets!!.Count; i++ {
                CollectDeconstructionFlow(
                    targets!![i],
                    tupleValue.Arguments[i].Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    valueFlow
                )
            }
            return
        }
        if value is TupleExpressionSyntax declarationTupleValue &&
            targetPattern is DeclarationExpressionSyntax{
                Designation: ParenthesizedVariableDesignationSyntax declarationPattern
            } &&
            declarationPattern.Variables.Count == declarationTupleValue.Arguments.Count {
            for var i = 0; i < declarationPattern.Variables.Count; i++ {
                CollectDesignationFlow(
                    declarationPattern.Variables[i],
                    declarationTupleValue.Arguments[i].Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    valueFlow
                )
            }
            return
        }
        if TryResolveTupleStorageSource(value, model, out var tupleSource, out var sourceTuple, out var sourcePrefix) {
            if targetPattern is DeclarationExpressionSyntax{
                Designation: ParenthesizedVariableDesignationSyntax forwardedPattern
            } {
                CollectDesignationPatternFromTupleSource(
                    forwardedPattern,
                    tupleSource,
                    sourceTuple,
                    sourcePrefix,
                    model,
                    scalarTupleEdges
                )
                return
            }
            CollectPatternFromTupleSource(
                targetPattern,
                tupleSource,
                sourceTuple,
                sourcePrefix,
                model,
                scalarTupleEdges
            )
        }
    }

    private func CollectDesignationFlow(
        target VariableDesignationSyntax,
        value ExpressionSyntax,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        valueFlow Action[ISymbol?, ExpressionSyntax?]? = nil
    ) {
        if target is ParenthesizedVariableDesignationSyntax parenthesized &&
            value is TupleExpressionSyntax tuple &&
            parenthesized.Variables.Count == tuple.Arguments.Count {
            for var i = 0; i < parenthesized.Variables.Count; i++ {
                CollectDesignationFlow(
                    parenthesized.Variables[i],
                    tuple.Arguments[i].Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    valueFlow
                )
            }
            return
        }
        if target is not SingleVariableDesignationSyntax single ||
            model.GetDeclaredSymbol(single) is not ISymbol declared ||
            !IsValueDeclarationSymbol(declared) {
            return
        }
        let scalarTarget ISymbol? = Canonical(declared)
        if valueFlow != nil {
            valueFlow(scalarTarget, value)
        } else {
            CollectScalarValueFlow(scalarTarget, value, model, tainted, edges, scalarTupleEdges)
        }
    }

    private func CollectPatternFromTupleSource(
        pattern ExpressionSyntax,
        source ISymbol?,
        sourceTuple INamedTypeSymbol?,
        prefix string,
        model SemanticModel,
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        if !TryGetDeconstructionElements(pattern, out var targets) {
            return
        }
        let count = Math.Min(targets!!.Count, sourceTuple!!.TupleElements.Length)
        for var i = 0; i < count; i++ {
            let sourceType = TranslationContext.GetRawCSharpFieldType(
                sourceTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let path = AppendTuplePath(prefix, i)
            if sourceType is INamedTypeSymbol nested && nested.IsTupleType {
                CollectPatternFromTupleSource(targets!![i], source, nested, path, model, scalarTupleEdges)
            } else if TryResolveDeconstructionTarget(targets!![i], model, out var scalarTarget) && scalarTarget != nil {
                scalarTupleEdges.Add((scalarTarget, TupleElementKey(source, path)))
            }
        }
    }

    private func CollectDesignationPatternFromTupleSource(
        pattern ParenthesizedVariableDesignationSyntax,
        source ISymbol?,
        sourceTuple INamedTypeSymbol?,
        prefix string,
        model SemanticModel,
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        let count = Math.Min(pattern.Variables.Count, sourceTuple!!.TupleElements.Length)
        for var i = 0; i < count; i++ {
            let target = pattern.Variables[i]
            let sourceType = TranslationContext.GetRawCSharpFieldType(
                sourceTuple!!.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let path = AppendTuplePath(prefix, i)
            if target is ParenthesizedVariableDesignationSyntax nestedPattern &&
                sourceType is INamedTypeSymbol nestedTuple &&
                nestedTuple.IsTupleType {
                CollectDesignationPatternFromTupleSource(
                    nestedPattern,
                    source,
                    nestedTuple,
                    path,
                    model,
                    scalarTupleEdges
                )
            } else if target is SingleVariableDesignationSyntax single &&
                model.GetDeclaredSymbol(single) is ISymbol declared &&
                IsValueDeclarationSymbol(declared) {
                scalarTupleEdges.Add((CanonicalNonNull(declared), TupleElementKey(source, path)))
            }
        }
    }

    private func TryGetDeconstructionElements(
        pattern ExpressionSyntax,
        out elements IReadOnlyList[ExpressionSyntax]?
    ) bool {
        if pattern is TupleExpressionSyntax tuple {
            elements = tuple.Arguments.Select((a ArgumentSyntax) -> a.Expression).ToList()
            return true
        }
        elements = nil
        return false
    }

    private func TryResolveDeconstructionTarget(
        target ExpressionSyntax,
        model SemanticModel,
        out symbol ISymbol?
    ) bool {
        symbol = switch target {
            case identifier is IdentifierNameSyntax: model.GetSymbolInfo(identifier).Symbol
            case DeclarationExpressionSyntax{
                Designation: SingleVariableDesignationSyntax single
            }: model.GetDeclaredSymbol(single)
            default: default(ISymbol?)
        }
        if symbol != nil && IsValueDeclarationSymbol(symbol) {
            symbol = Canonical(symbol)
            return true
        }
        symbol = nil
        return false
    }

    private func CollectRefTupleStorage(
        target ISymbol?,
        expression ExpressionSyntax,
        model SemanticModel,
        tupleTainted HashSet[TupleElementKey],
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        tupleScalarEdges List[(Target TupleElementKey, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        position ScalarFlowPosition = ScalarFlowPosition.AwaitedResult
    ) {
        if target == nil {
            return
        }
        let storage = Unwrap(expression, unwrapSuppressions: true)
        if storage is RefExpressionSyntax reference {
            CollectRefTupleStorage(
                target,
                reference.Expression,
                model,
                tupleTainted,
                tupleContractEdges,
                tupleEdges,
                tupleScalarEdges,
                scalarTupleEdges,
                position
            )
            return
        }
        if storage is ConditionalExpressionSyntax conditional {
            CollectRefTupleStorage(
                target,
                conditional.WhenTrue,
                model,
                tupleTainted,
                tupleContractEdges,
                tupleEdges,
                tupleScalarEdges,
                scalarTupleEdges,
                position
            )
            CollectRefTupleStorage(
                target,
                conditional.WhenFalse,
                model,
                tupleTainted,
                tupleContractEdges,
                tupleEdges,
                tupleScalarEdges,
                scalarTupleEdges,
                position
            )
            return
        }
        let targetType = if position == ScalarFlowPosition.Value {
            SymbolDeclaredType(target)
        } else {
            SymbolValueType(target)
        }
        // Out writes caller storage without freezing the caller's declaration.
        let isOutput = target is IParameterSymbol{RefKind: RefKind.Out}
        let sources = List[(Symbol ISymbol?, Type ITypeSymbol?, Path string)]()
        for containerSource in EnumerateTupleContainerSources(
            storage,
            model,
            unwrapSuppressions: true,
            HashSet[ISymbol](SymbolEqualityComparer.Default)
        ) {
            if containerSource.StorageType is INamedTypeSymbol{IsTupleType: true} ||
                HasNestedTupleSlots(containerSource.StorageType) ||
                (
                    containerSource.Prefix.Length > 0 &&
                        TuplePositionType(containerSource.Symbol, containerSource.Prefix, requireTuple: true) != nil
                ) {
                sources.Add((containerSource.Symbol, containerSource.StorageType, containerSource.Prefix))
            }
        }
        if sources.Count == 0 {
            if !isOutput && targetType?.IsReferenceType == true {
                for scalar in ResolveSources(storage, model) {
                    AddRefRootContractEdges(target, targetType, scalar, position, tupleContractEdges)
                }
            }
            return
        }
        for (sourceSymbol, sourceType, sourcePath) in sources {
            if targetType is INamedTypeSymbol{IsTupleType: true} || HasNestedTupleSlots(targetType) {
                AddTupleContractPair(
                    target,
                    targetType,
                    sourceSymbol,
                    sourceType,
                    tupleTainted,
                    if isOutput { tupleEdges } else { tupleContractEdges },
                    secondPrefix: sourcePath,
                    bidirectional: !isOutput,
                    isContractBoundary: true,
                    tupleContractEdges: tupleContractEdges
                )
                if targetType is INamedTypeSymbol{IsTupleType: true} {
                    continue
                }
            }
            if targetType?.IsReferenceType != true {
                continue
            }
            if sourcePath.Length == 0 {
                if !isOutput {
                    AddRefRootContractEdges(target, targetType, sourceSymbol, position, tupleContractEdges)
                }
                continue
            }
            if IsCrossMemberSubstitutablePosition(
                target,
                string.Empty,
                sourceSymbol,
                position == ScalarFlowPosition.Value
            ) ||
                IsCrossMemberSubstitutablePosition(
                    sourceSymbol,
                    sourcePath,
                    target,
                    position == ScalarFlowPosition.Value
                ) {
                continue
            }
            let canonicalTarget = Canonical(target)!!
            let source = TupleElementKey(sourceSymbol, sourcePath)
            tupleScalarEdges.Add((source, canonicalTarget))
            if !isOutput {
                let targetKey = TupleElementKey(target, string.Empty)
                scalarTupleEdges.Add((canonicalTarget, source))
                tupleContractEdges.Add((source, targetKey))
                tupleContractEdges.Add((targetKey, source))
            }
            if IsDeclaredNullablePosition(targetType) {
                tupleTainted.Add(source)
            }
        }
    }

    private func AddRefRootContractEdges(
        target ISymbol,
        targetType ITypeSymbol?,
        source ISymbol?,
        position ScalarFlowPosition,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let canonicalSource = Canonical(source)
        if canonicalSource == nil || targetType?.IsReferenceType != true {
            return
        }
        let valuePosition = position == ScalarFlowPosition.Value
        let sourceType = if valuePosition {
            SymbolDeclaredType(canonicalSource)
        } else {
            SymbolValueType(canonicalSource)
        }
        if sourceType?.IsReferenceType != true {
            return
        }
        if IsCrossMemberSubstitutablePosition(target, string.Empty, canonicalSource, valuePosition) ||
            IsCrossMemberSubstitutablePosition(canonicalSource, string.Empty, target, valuePosition) {
            return
        }
        let first = TupleElementKey(target, string.Empty)
        let second = TupleElementKey(canonicalSource, string.Empty)
        tupleContractEdges.Add((first, second))
        tupleContractEdges.Add((second, first))
    }

    private func TryResolveTupleStorageSource(
        expression ExpressionSyntax?,
        model SemanticModel?,
        out symbol ISymbol?,
        out tupleType INamedTypeSymbol?,
        out prefix string,
        unwrapSuppressions bool = false
    ) bool {
        if TryResolveTupleContainerSource(
            expression,
            model,
            out symbol,
            out var storageType,
            out prefix,
            unwrapSuppressions
        ) {
            if storageType is INamedTypeSymbol{IsTupleType: true} tuple {
                tupleType = tuple
                return true
            }
            if storageType is INamedTypeSymbol{
                OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T},
                TypeArguments: {Length: 1}
            } nullableTuple &&
                nullableTuple.TypeArguments[0] is INamedTypeSymbol{IsTupleType: true} underlyingTuple {
                tupleType = underlyingTuple
                prefix = AppendTuplePath(prefix, 0)
                return true
            }
        }
        symbol = nil
        tupleType = nil
        prefix = string.Empty
        return false
    }

    internal func TryResolveTupleContainerSource(
        expression ExpressionSyntax?,
        model SemanticModel?,
        out symbol ISymbol?,
        out storageType ITypeSymbol?,
        out prefix string,
        unwrapSuppressions bool = false
    ) bool {
        for candidate in EnumerateTupleContainerSources(
            expression,
            model,
            unwrapSuppressions,
            HashSet[ISymbol](SymbolEqualityComparer.Default)
        ) {
            symbol = candidate.Symbol
            storageType = candidate.StorageType
            prefix = candidate.Prefix
            return true
        }
        symbol = nil
        storageType = nil
        prefix = string.Empty
        return false
    }

    private func EnumerateTupleContainerSources(
        expression ExpressionSyntax?,
        model SemanticModel?,
        unwrapSuppressions bool,
        visited HashSet[ISymbol]
    ) sequence[(Symbol ISymbol, StorageType ITypeSymbol, Prefix string)] {
        if model == nil {
            yield break
        }
        var current = UnwrapTupleValue(expression, model)
        if unwrapSuppressions && current != nil {
            current = Unwrap(current, unwrapSuppressions: true)
        }
        if current == nil {
            yield break
        }
        if current is RefExpressionSyntax reference {
            for candidate in EnumerateTupleContainerSources(reference.Expression, model, unwrapSuppressions, visited) {
                yield candidate
            }
            yield break
        }
        if current is ConditionalExpressionSyntax conditional {
            for candidate in EnumerateTupleContainerSources(conditional.WhenTrue, model, unwrapSuppressions, visited) {
                yield candidate
            }
            for candidate in EnumerateTupleContainerSources(conditional.WhenFalse, model, unwrapSuppressions, visited) {
                yield candidate
            }
            yield break
        }
        if current is MemberAccessExpressionSyntax nullableValue &&
            model
                .GetSymbolInfo(nullableValue)
                .Symbol is IPropertySymbol{
                    Name: "Value",
                    ContainingType: {OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T}}
                } {
            let receiver = if unwrapSuppressions {
                Unwrap(nullableValue.Expression, unwrapSuppressions: true)
            } else {
                nullableValue.Expression
            }
            for parent in EnumerateTupleContainerSources(receiver, model, unwrapSuppressions, visited) {
                if parent.StorageType is INamedTypeSymbol{
                    OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T},
                    TypeArguments: {Length: 1}
                } nullableParent {
                    yield (parent.Symbol, nullableParent.TypeArguments[0], AppendTuplePath(parent.Prefix, 0))
                }
            }
            yield break
        }
        if current is MemberAccessExpressionSyntax member && model.GetSymbolInfo(member).Symbol is IFieldSymbol field {
            let receiver = if unwrapSuppressions {
                Unwrap(member.Expression, unwrapSuppressions: true)
            } else {
                member.Expression
            }
            if TranslationContext.GetRawCSharpExpressionType(
                model,
                receiver,
                RawRoslynTypeReason.PrePassAnalysis
            ) is INamedTypeSymbol{IsTupleType: true} receiverTuple {
                let index = TupleElementIndex(receiverTuple, field)
                if index >= 0 {
                    for parent in EnumerateTupleContainerSources(receiver, model, unwrapSuppressions, visited) {
                        if parent.StorageType is INamedTypeSymbol{IsTupleType: true} parentTuple &&
                            index < parentTuple.TupleElements.Length {
                            yield (
                                parent.Symbol,
                                TranslationContext.GetRawCSharpFieldType(
                                    parentTuple.TupleElements[index],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                AppendTuplePath(parent.Prefix, index)
                            )
                        }
                    }
                    yield break
                }
            }
        }
        if current is ElementAccessExpressionSyntax access &&
            TranslationContext.GetRawCSharpExpressionType(
                model,
                access.Expression,
                RawRoslynTypeReason.PrePassAnalysis
            ) is IArrayTypeSymbol {
            let (storageOwner, depth) = RefArrayStorage(access, model, out var receiver, preserveSubstitution: true)
            var resolvedReceiver = false
            for parent in EnumerateTupleContainerSources(receiver, model, unwrapSuppressions, visited) {
                var type ITypeSymbol? = parent.StorageType
                var prefix = parent.Prefix
                var matched = true
                for var i = 0; i < depth; i++ {
                    if type is not IArrayTypeSymbol array {
                        matched = false
                        break
                    }
                    type = array.ElementType
                    prefix = AppendTuplePath(prefix, 0)
                }
                if matched && type != nil {
                    resolvedReceiver = true
                    yield (parent.Symbol, type, prefix)
                }
            }
            if resolvedReceiver {
                yield break
            }
            var type = SymbolValueType(storageOwner)
            var prefix = string.Empty
            for var i = 0; i < depth && type is IArrayTypeSymbol array; i++ {
                type = array.ElementType
                prefix = AppendTuplePath(prefix, 0)
            }
            if storageOwner != nil && type != nil {
                yield (storageOwner, type, prefix)
                yield break
            }
        }
        if current is ElementAccessExpressionSyntax indexAccess &&
            model.GetSymbolInfo(indexAccess).Symbol is IPropertySymbol indexer {
            var resolvedReceiver = false
            for parent in EnumerateTupleContainerSources(indexAccess.Expression, model, unwrapSuppressions, visited) {
                if parent.StorageType is INamedTypeSymbol receiverType &&
                    TryGetGenericReceiverTuplePath(
                        receiverType,
                        TranslationContext.GetRawCSharpPropertyType(
                            indexer.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        out var tupleType,
                        out var tuplePath
                    ) {
                    var prefix = parent.Prefix
                    for index in tuplePath!! {
                        prefix = AppendTuplePath(prefix, index)
                    }
                    resolvedReceiver = true
                    yield (parent.Symbol, tupleType!!, prefix)
                }
            }
            if resolvedReceiver {
                yield break
            }
        }
        if current is InvocationExpressionSyntax invocation &&
            model.GetSymbolInfo(invocation).Symbol is IMethodSymbol method &&
            IsRefStorageSymbol(method) {
            for forwarded in EnumerateRefInvocationSources(invocation, method, model, unwrapSuppressions, visited) {
                yield forwarded
            }
        }
        var symbol ISymbol? = switch current {
            case DeclarationExpressionSyntax{
                Designation: SingleVariableDesignationSyntax designation
            }: model.GetDeclaredSymbol(designation)
            case _ is InvocationExpressionSyntax or
                _ is IdentifierNameSyntax or
                _ is MemberAccessExpressionSyntax or
                _ is ElementAccessExpressionSyntax: model.GetSymbolInfo(current).Symbol
            default: default(ISymbol?)
        }
        if symbol is ILocalSymbol{RefKind: not RefKind.None} refLocal && visited.Add(refLocal) {
            for reference in refLocal.DeclaringSyntaxReferences {
                if reference.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} {
                    let declarationModel = TranslationContext.GetEffectiveSemanticModel(
                        model.Compilation,
                        reference.SyntaxTree
                    )
                    for target in EnumerateTupleContainerSources(
                        initializer,
                        declarationModel,
                        unwrapSuppressions: true,
                        visited
                    ) {
                        yield target
                    }
                }
            }
        }
        if symbol is ILocalSymbol local &&
            local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is ForEachStatementSyntax forEach {
            let forEachModel = TranslationContext.GetEffectiveSemanticModel(model.Compilation, forEach.SyntaxTree)
            if forEachModel
                .GetForEachStatementInfo(forEach)
                .ElementType is INamedTypeSymbol{IsTupleType: true} elementTuple &&
                TryResolveTupleContainerSource(
                    forEach.Expression,
                    forEachModel,
                    out var collection,
                    out var collectionType,
                    out var collectionPrefix,
                    unwrapSuppressions
                ) {
                let slots = NestedTupleSlots(collectionType, collectionPrefix)
                    .Where(
                        (slot(Path string, Tuple INamedTypeSymbol)) -> SymbolEqualityComparer.Default.Equals(
                            slot.Tuple,
                            elementTuple
                        )
                    )
                    .ToList()
                if slots.Count == 1 && collection != nil {
                    yield (collection, elementTuple, slots[0].Path)
                    yield break
                }
            }
        }
        var storageType = SymbolValueType(symbol)
        if storageType is IArrayTypeSymbol {
            symbol = GetArrayStorageOwner(
                symbol,
                model,
                HashSet[ISymbol](SymbolEqualityComparer.Default),
                preserveSubstitution: true
            ) ??
                symbol
            storageType = SymbolValueType(symbol)
        }
        if symbol != nil && storageType != nil {
            yield (symbol, storageType, string.Empty)
        }
    }

    private func TryResolveTupleElementSource(
        expression ExpressionSyntax?,
        model SemanticModel?,
        out source TupleElementKey,
        unwrapSuppressions bool = false
    ) bool {
        if model != nil {
            var syntacticCurrent = UnwrapTupleValue(expression)
            if unwrapSuppressions && syntacticCurrent != nil {
                syntacticCurrent = Unwrap(syntacticCurrent, unwrapSuppressions: true)
            }
            let syntacticEligible = switch syntacticCurrent {
                case member is MemberAccessExpressionSyntax: switch model.GetSymbolInfo(member).Symbol {
                    case field is IFieldSymbol: field.ContainingType.IsTupleType
                    case property is IPropertySymbol: property.Name == "Value" &&
                        property.ContainingType.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T
                    default: false
                }
                case invocation is InvocationExpressionSyntax: model
                    .GetSymbolInfo(invocation)
                    .Symbol is IMethodSymbol method &&
                    IsRefStorageSymbol(method)
                default: false
            }
            if syntacticEligible {
                var current = UnwrapTupleValue(expression, model)
                if unwrapSuppressions && current != nil {
                    current = Unwrap(current, unwrapSuppressions: true)
                }
                if current is MemberAccessExpressionSyntax or InvocationExpressionSyntax {
                    for candidate in EnumerateTupleContainerSources(
                        current,
                        model,
                        unwrapSuppressions,
                        HashSet[ISymbol](SymbolEqualityComparer.Default)
                    ) {
                        if candidate.Prefix.Length > 0 &&
                            TuplePositionType(candidate.Symbol, candidate.Prefix, requireTuple: true) != nil {
                            source = TupleElementKey(candidate.Symbol, candidate.Prefix)
                            return true
                        }
                    }
                }
            }
        }
        source = default(TupleElementKey)
        return false
    }

    internal func GetRefInvocationForwardedArguments(
        invocation InvocationExpressionSyntax,
        method IMethodSymbol,
        model SemanticModel,
        visited HashSet[ISymbol]? = nil
    ) sequence[(Expression ExpressionSyntax, Prefix string)] {
        let activeVisited = visited ?? HashSet[ISymbol](SymbolEqualityComparer.Default)
        let definition = (method.ReducedFrom ?? method).OriginalDefinition
        let implementation = definition.PartialImplementationPart ?? definition
        let parameterReturns = List[(Ordinal int32, Prefix string)]()
        var inspectedImplementation = HasRefImplementation(implementation, model.Compilation)
        if activeVisited.Add(implementation) {
            try {
                for (returned, declarationModel) in RefReturnExpressions(implementation, model.Compilation) {
                    inspectedImplementation = true
                    for inner in EnumerateTupleContainerSources(
                        returned,
                        declarationModel,
                        unwrapSuppressions: true,
                        activeVisited
                    ) {
                        if inner.Symbol is IParameterSymbol parameter &&
                            SymbolEqualityComparer.Default.Equals(parameter.ContainingSymbol, implementation) {
                            parameterReturns.Add((parameter.Ordinal, inner.Prefix))
                        }
                    }
                }
            } finally {
                activeVisited.Remove(implementation)
            }
        } else {
            inspectedImplementation = true
        }
        if !inspectedImplementation && parameterReturns.Count == 0 && implementation.Arity > 0 {
            for parameter in implementation.Parameters {
                if (
                    parameter.RefKind == RefKind.Ref ||
                        parameter.RefKind == RefKind.In ||
                        parameter.RefKind == RefKind.RefReadOnlyParameter
                ) &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis),
                        TranslationContext.GetRawCSharpReturnType(implementation, RawRoslynTypeReason.PrePassAnalysis)
                    ) {
                    parameterReturns.Add((parameter.Ordinal, string.Empty))
                }
            }
        }
        for (ordinal, innerPrefix) in parameterReturns {
            if GetRefInvocationArgumentExpression(invocation, ordinal, model) is {} argumentExpression {
                yield (argumentExpression, innerPrefix)
            }
        }
    }

    private func EnumerateRefInvocationSources(
        invocation InvocationExpressionSyntax,
        method IMethodSymbol,
        model SemanticModel,
        unwrapSuppressions bool,
        visited HashSet[ISymbol]
    ) sequence[(Symbol ISymbol, StorageType ITypeSymbol, Prefix string)] {
        for (argumentExpression, innerPrefix) in GetRefInvocationForwardedArguments(
            invocation,
            method,
            model,
            visited
        ) {
            for caller in EnumerateTupleContainerSources(argumentExpression, model, unwrapSuppressions, visited) {
                let prefix = CombineTuplePaths(caller.Prefix, innerPrefix)
                let storageType = TuplePositionType(caller.StorageType, innerPrefix)
                if storageType != nil {
                    yield (caller.Symbol, storageType, prefix)
                }
            }
        }
    }

    private func HasRefImplementation(method IMethodSymbol, compilation Compilation) bool {
        for reference in method.DeclaringSyntaxReferences {
            let original = reference.GetSyntax()
            if !compilation.ContainsSyntaxTree(original.SyntaxTree) {
                continue
            }
            let syntax = TranslationContext.GetEffectiveDeclaration(original, compilation)
            if syntax is MethodDeclarationSyntax methodDecl &&
                (methodDecl.ExpressionBody != nil || methodDecl.Body != nil) {
                return true
            }
            if syntax is LocalFunctionStatementSyntax localFunc &&
                (localFunc.ExpressionBody != nil || localFunc.Body != nil) {
                return true
            }
        }
        return false
    }

    private func RefReturnExpressions(method IMethodSymbol, compilation Compilation) sequence[
        (Expression ExpressionSyntax, Model SemanticModel)
    ] {
        for reference in method.DeclaringSyntaxReferences {
            let original = reference.GetSyntax()
            if !compilation.ContainsSyntaxTree(original.SyntaxTree) {
                continue
            }
            let syntax = TranslationContext.GetEffectiveDeclaration(original, compilation)
            let declarationModel = TranslationContext.GetEffectiveSemanticModel(compilation, syntax.SyntaxTree)
            let arrow ExpressionSyntax? = switch syntax {
                case methodDecl is MethodDeclarationSyntax: methodDecl.ExpressionBody?.Expression
                case localFunc is LocalFunctionStatementSyntax: localFunc.ExpressionBody?.Expression
                default: default(ExpressionSyntax?)
            }
            if arrow != nil {
                for returned in UnwrapRefReturnExpressions(arrow) {
                    yield (returned, declarationModel)
                }
            }
            let body BlockSyntax? = switch syntax {
                case methodDecl is MethodDeclarationSyntax: methodDecl.Body
                case localFunc is LocalFunctionStatementSyntax: localFunc.Body
                default: default(BlockSyntax?)
            }
            for statement in EnumerateOwnReturns(body) {
                for returned in UnwrapRefReturnExpressions(statement.Expression) {
                    yield (returned, declarationModel)
                }
            }
        }
    }

    private func UnwrapRefReturnExpressions(expression ExpressionSyntax?) sequence[ExpressionSyntax] {
        if expression == nil {
            yield break
        }
        let unwrapped = Unwrap(expression, unwrapSuppressions: true)
        if unwrapped is RefExpressionSyntax reference {
            for inner in UnwrapRefReturnExpressions(reference.Expression) {
                yield inner
            }
            yield break
        }
        if unwrapped is ConditionalExpressionSyntax conditional {
            for whenTrue in UnwrapRefReturnExpressions(conditional.WhenTrue) {
                yield whenTrue
            }
            for whenFalse in UnwrapRefReturnExpressions(conditional.WhenFalse) {
                yield whenFalse
            }
            yield break
        }
        yield unwrapped
    }

    private func GetRefInvocationArgumentExpression(
        invocation InvocationExpressionSyntax,
        ordinal int32,
        model SemanticModel
    ) ExpressionSyntax? {
        for argument in GetCallArguments(invocation, model) {
            if argument.Parameter is not{} parameter || ReducedExtensionParameter(parameter).Ordinal != ordinal {
                continue
            }
            let syntax = argument
                .Syntax
                .AncestorsAndSelf()
                .OfType[ArgumentSyntax]()
                .FirstOrDefault((candidate ArgumentSyntax) -> candidate.Parent == invocation.ArgumentList)
            return syntax?.Expression ?? argument.Value?.Syntax as ExpressionSyntax
        }
        return nil
    }

    private func CombineTuplePaths(prefix string, suffix string) string -> if prefix.Length == 0 {
        suffix
    } else if suffix.Length == 0 {
        prefix
    } else {
        prefix + "." + suffix
    }

    // Issue #3663: resolves a read of a variable declared by a DECONSTRUCTING
    // `foreach` header back to the leaf it aliases — the enumerated collection's
    // declaration symbol plus the element path the type mapper walks when it
    // renders that declaration (`PromoteTupleTypeArguments`: type-argument
    // indexes first, tuple element indexes after). Both header spellings climb
    // the same way: `var (a, b)` nests SingleVariableDesignations inside a
    // ParenthesizedVariableDesignation, while the explicitly typed `(A a, B b)`
    // nests DeclarationExpressions inside a TupleExpression.
    private func TryResolveForEachDeconstructionSource(
        expression ExpressionSyntax?,
        model SemanticModel?,
        out source TupleElementKey
    ) bool {
        source = default(TupleElementKey)
        if model.GetSymbolInfo(expression!!).Symbol is not ILocalSymbol local ||
            local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is not SingleVariableDesignationSyntax designation {
            return false
        }
        let indexes = List[int32]()
        var current SyntaxNode = designation
        var climbing = true
        while climbing {
            switch current.Parent {
                case nested is ParenthesizedVariableDesignationSyntax when current is VariableDesignationSyntax variable {
                    let nestedIndex = nested.Variables.IndexOf(variable)
                    if nestedIndex < 0 {
                        return false
                    }
                    indexes.Insert(0, nestedIndex)
                    current = nested
                }
                case declaration is DeclarationExpressionSyntax {
                    current = declaration
                }
                case argument is ArgumentSyntax when argument.Parent is TupleExpressionSyntax tuple {
                    let tupleIndex = tuple.Arguments.IndexOf(argument)
                    if tupleIndex < 0 {
                        return false
                    }
                    indexes.Insert(0, tupleIndex)
                    current = tuple
                }
                default {
                    climbing = false
                }
            }
        }
        if indexes.Count == 0 ||
            current.Parent is not ForEachVariableStatementSyntax forEach ||
            forEach.Variable != current {
            return false
        }
        if model.GetForEachStatementInfo(forEach).ElementType is not INamedTypeSymbol elementTuple ||
            !elementTuple.IsTupleType ||
            model.GetSymbolInfo(forEach.Expression).Symbol is not{} collection ||
            SymbolValueType(collection) is not{} collectionType {
            return false
        }
        // The enumerated element tuple has to sit at exactly ONE position of the
        // collection's rendered type; an ambiguous match (two identical tuple
        // slots) would key the leaf arbitrarily, so leave those unbridged.
        let slots = NestedTupleSlots(collectionType)
            .Where(
                (slot(Path string, Tuple INamedTypeSymbol)) -> SymbolEqualityComparer.Default.Equals(
                    slot.Tuple,
                    elementTuple
                )
            )
            .ToList()
        if slots.Count != 1 {
            return false
        }
        var path = slots[0].Path
        for index in indexes {
            path = AppendTuplePath(path, index)
        }
        source = TupleElementKey(Canonical(collection), path)
        return true
    }

    private func TupleElementIndex(tupleType INamedTypeSymbol, field IFieldSymbol) int32 {
        let canonicalField = field.CorrespondingTupleField ?? field
        for var i = 0; i < tupleType.TupleElements.Length; i++ {
            let candidate = tupleType.TupleElements[i].CorrespondingTupleField ?? tupleType.TupleElements[i]
            if SymbolEqualityComparer.Default.Equals(candidate, canonicalField) ||
                tupleType.TupleElements[i].Name == field.Name {
                return i
            }
        }
        return -1
    }

    /// Issue #3641: tuple slots reachable through arrays, generic arguments, and tuple elements.
    /// Paths follow the type mapper's array, generic-argument, and tuple-element positions.
    /// Bare root tuples are excluded because they already own the empty-prefix key.
    /// @param type The declared type to scan.
    /// @returns The nested tuple slots, outermost type argument first.
    private func NestedTupleSlots(type ITypeSymbol?, prefix string = "") List[(Path string, Tuple INamedTypeSymbol)] {
        let slots = List[(Path string, Tuple INamedTypeSymbol)]()
        if type is IArrayTypeSymbol || (type is INamedTypeSymbol named && !named.IsTupleType) {
            CollectNestedTupleSlots(type, prefix, slots)
        }
        return slots
    }

    private func CollectNestedTupleSlots(
        type ITypeSymbol?,
        prefix string,
        slots List[(Path string, Tuple INamedTypeSymbol)],
        includeTuple bool = true
    ) {
        if type is IArrayTypeSymbol array {
            CollectNestedTupleSlots(array.ElementType, AppendTuplePath(prefix, 0), slots)
            return
        }
        if type is not INamedTypeSymbol named {
            return
        }
        if named.IsTupleType {
            if includeTuple {
                slots.Add((prefix, named))
            }
            // Parent shape edges cover direct tuples, but containers own separate tuple slots.
            for var i = 0; i < named.TupleElements.Length; i++ {
                CollectNestedTupleSlots(
                    TranslationContext.GetRawCSharpFieldType(
                        named.TupleElements[i],
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    AppendTuplePath(prefix, i),
                    slots,
                    includeTuple: false
                )
            }
            return
        }
        let typeArguments = EffectiveTypeArguments(named)
        for var i = 0; i < typeArguments.Count; i++ {
            CollectNestedTupleSlots(typeArguments[i], AppendTuplePath(prefix, i), slots)
        }
    }

    internal func EffectiveTypeArguments(named INamedTypeSymbol) IReadOnlyList[ITypeSymbol] {
        if named.ContainingType == nil {
            return named.TypeArguments
        }
        let chain = List[INamedTypeSymbol]()
        for var current INamedTypeSymbol? = named; current != nil; current = current?.ContainingType {
            chain.Add(current)
        }
        let result = List[ITypeSymbol]()
        for var i = chain.Count - 1; i >= 0; i-- {
            for argument in chain[i].TypeArguments {
                result.Add(argument)
            }
        }
        return result
    }

    internal func EffectiveTypeParameters(named INamedTypeSymbol) IReadOnlyList[ITypeParameterSymbol] {
        if named.ContainingType == nil {
            return named.TypeParameters
        }
        let chain = List[INamedTypeSymbol]()
        for var current INamedTypeSymbol? = named; current != nil; current = current?.ContainingType {
            chain.Add(current)
        }
        let result = List[ITypeParameterSymbol]()
        for var i = chain.Count - 1; i >= 0; i-- {
            for parameter in chain[i].TypeParameters {
                result.Add(parameter)
            }
        }
        return result
    }

    private func TryGetEffectiveTypeParameterIndex(
        owner INamedTypeSymbol,
        declaringType INamedTypeSymbol,
        ordinal int32,
        out index int32
    ) bool {
        index = 0
        if owner.ContainingType == nil {
            if SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, declaringType) &&
                ordinal >= 0 &&
                ordinal < owner.TypeParameters.Length {
                index = ordinal
                return true
            }
            return false
        }
        let parameters = EffectiveTypeParameters(owner)
        for var i = 0; i < parameters.Count; i++ {
            let candidate = parameters[i]
            if candidate.Ordinal == ordinal &&
                candidate.ContainingType != nil &&
                SymbolEqualityComparer.Default.Equals(
                    candidate.ContainingType.OriginalDefinition,
                    declaringType.OriginalDefinition
                ) {
                index = i
                return true
            }
        }
        return false
    }

    private func NestedTupleLeaves(type ITypeSymbol?) List[(Path string, Type ITypeSymbol)] {
        let leaves = List[(Path string, Type ITypeSymbol)]()
        for (path, tuple) in NestedTupleSlots(type) {
            CollectTupleLeaves(tuple, path, leaves)
        }
        return leaves
    }

    private func CollectTupleLeaves(
        tuple INamedTypeSymbol,
        prefix string,
        leaves List[(Path string, Type ITypeSymbol)]
    ) {
        for var i = 0; i < tuple.TupleElements.Length; i++ {
            let elementType = TranslationContext.GetRawCSharpFieldType(
                tuple.TupleElements[i],
                RawRoslynTypeReason.PrePassAnalysis
            )
            let path = AppendTuplePath(prefix, i)
            if elementType is INamedTypeSymbol{IsTupleType: true} nested {
                CollectTupleLeaves(nested, path, leaves)
            } else {
                leaves.Add((path, elementType))
            }
        }
    }

    private func TryResolveReceiverTypeParameterPath(
        receiverType INamedTypeSymbol?,
        declaringType INamedTypeSymbol,
        ordinal int32,
        out tupleType INamedTypeSymbol?,
        out path IReadOnlyList[int32]?
    ) bool {
        tupleType = nil
        path = nil
        if TryGetEffectiveTypeParameterIndex(receiverType!!, declaringType, ordinal, out var directIndex) {
            let directArguments = EffectiveTypeArguments(receiverType!!)
            if directIndex >= directArguments.Count ||
                directArguments[directIndex] is not INamedTypeSymbol directTuple ||
                !directTuple.IsTupleType {
                return false
            }
            tupleType = directTuple
            path = []int32{directIndex}
            return true
        }
        for (constructed, template) in EnumerateDirectReceiverTypes(receiverType) {
            if !TryResolveReceiverTypeParameterPath(
                constructed,
                declaringType,
                ordinal,
                out var inheritedTuple,
                out var inheritedPath
            ) ||
                !TryFollowTypeArgumentPath(template, inheritedPath, out var source) ||
                source is not ITypeParameterSymbol sourceParameter ||
                sourceParameter.ContainingType is not INamedTypeSymbol sourceOwner ||
                !TryGetEffectiveTypeParameterIndex(
                    receiverType!!,
                    sourceOwner.OriginalDefinition,
                    sourceParameter.Ordinal,
                    out var sourceIndex
                ) {
                continue
            }
            tupleType = inheritedTuple
            path = []int32{sourceIndex}
            return true
        }
        return false
    }

    private func EnumerateDirectReceiverTypes(receiverType INamedTypeSymbol?) sequence[
        (Constructed INamedTypeSymbol, Template INamedTypeSymbol)
    ] {
        let original = receiverType!!.OriginalDefinition
        if receiverType!!.BaseType is INamedTypeSymbol baseType && original.BaseType is INamedTypeSymbol baseTemplate {
            yield (baseType, baseTemplate)
        }
        for iface in receiverType!!.Interfaces {
            let template INamedTypeSymbol? = original.Interfaces.FirstOrDefault(
                (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                    candidate.OriginalDefinition,
                    iface.OriginalDefinition
                )
            )
            if template != nil {
                yield (iface, template)
            }
        }
    }

    private func TryFollowTypeArgumentPath(
        type INamedTypeSymbol,
        path IReadOnlyList[int32]?,
        out result ITypeSymbol?
    ) bool {
        result = type
        for index in path!! {
            if result is not INamedTypeSymbol named {
                result = nil
                return false
            }
            let typeArguments = EffectiveTypeArguments(named)
            if index < 0 || index >= typeArguments.Count {
                result = nil
                return false
            }
            result = typeArguments[index]
        }
        return true
    }

    private func IsEligibleTupleLeaf(type ITypeSymbol?) bool -> type != nil &&
        type.IsReferenceType &&
        NullabilityImportAdapter.IsDeclaredOblivious(type)

    internal func IsSubstitutableMethodPosition(symbol ISymbol?, path string, valuePosition bool = false) bool {
        if !TryGetMethodTypeParameterPosition(symbol, path, out var parameter, out var isNestedLeaf, valuePosition) {
            return false
        }
        return isNestedLeaf || !CSharpTypeMapper.TypeParameterForbidsNullableReferenceArgument(parameter!!)
    }

    private func TryGetMethodTypeParameterPosition(
        symbol ISymbol?,
        path string,
        out parameter ITypeParameterSymbol?,
        out isNestedLeaf bool,
        valuePosition bool = false
    ) bool {
        parameter = nil
        isNestedLeaf = false
        var type ITypeSymbol? = if valuePosition {
            SymbolDeclaredType(symbol?.OriginalDefinition)
        } else {
            SymbolValueType(symbol?.OriginalDefinition)
        }
        if type == nil {
            return false
        }
        if path.Length == 0 {
            if type is ITypeParameterSymbol{TypeParameterKind: TypeParameterKind.Method} rootParameter {
                parameter = rootParameter
                return true
            }
            return false
        }
        for component in path.Split('.') {
            if type is ITypeParameterSymbol{TypeParameterKind: TypeParameterKind.Method} prefixParameter {
                parameter = prefixParameter
                isNestedLeaf = true
                return true
            }
            if type is IArrayTypeSymbol array && component == "0" {
                type = array.ElementType
                continue
            }
            if type is not INamedTypeSymbol named || !int32.TryParse(component, out var index) || index < 0 {
                return false
            }
            if named.IsTupleType && index < named.TupleElements.Length {
                type = TranslationContext.GetRawCSharpFieldType(
                    named.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else if !named.IsTupleType && index < named.TypeArguments.Length {
                type = named.TypeArguments[index]
            } else {
                return false
            }
        }
        if type is ITypeParameterSymbol{TypeParameterKind: TypeParameterKind.Method} leafParameter {
            parameter = leafParameter
            return true
        }
        return false
    }

    private func CanPromoteTuplePosition(
        compilation Compilation?,
        symbol ISymbol?,
        path string
    ) bool -> CanPromoteTuplePosition(compilation, symbol, path, HashSet[ISymbol](SymbolEqualityComparer.Default))

    private func CanPromoteTuplePosition(
        compilation Compilation?,
        symbol ISymbol?,
        path string,
        visited HashSet[ISymbol]
    ) bool {
        var symbol = symbol
        var path = path
        if symbol is IParameterSymbol{
            ContainingSymbol: IMethodSymbol{AssociatedSymbol: IPropertySymbol property} setter
        } parameter &&
            setter.MethodKind == MethodKind.PropertySet &&
            parameter.Ordinal == setter.Parameters.Length - 1 {
            symbol = property
        }
        symbol = OwningMember(symbol)
        let contractSymbol ISymbol? = symbol
        let contractPath = path
        if path.Length == 0 {
            // Scalar endpoints share the tuple ref-storage contract graph.
            let type = SymbolValueType(symbol)
            if !(
                IsSourceAssembly(compilation, symbol?.ContainingAssembly) &&
                    type?.IsReferenceType == true &&
                    (
                        IsEligibleTupleLeaf(type) ||
                            HasAllowNullWriteContract(symbol) ||
                            HasMaybeNullReturnContract(compilation, symbol) ||
                            HasNullDataRowArgument(symbol) ||
                            IsNullArgumentTarget(compilation as CSharpCompilation, symbol, nil)
                    )
            ) {
                return false
            }
            if !HasMaybeNullReturnContract(compilation, symbol) {
                return true
            }
        } else {
            let declaredPosition ITypeSymbol? = TuplePositionType(Canonical(symbol), path)
            symbol, path = ProjectTupleContractPosition(symbol, path)
            let sourceOwnedContract = contractSymbol != nil &&
                IsSourceAssembly(compilation, contractSymbol.ContainingAssembly)
            // A caller owns nested tuple leaves, not a native reference slot itself.
            let position ITypeSymbol? = TuplePositionType(
                symbol,
                path,
                requireTuple: symbol is INamedTypeSymbol && !sourceOwnedContract
            )
            let isEligibleOrManagedRef = (leaf ITypeSymbol?) -> IsEligibleTupleLeaf(leaf) ||
                (compilation != nil && CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(leaf, compilation))
            if !isEligibleOrManagedRef(position) ||
                (declaredPosition != nil && !isEligibleOrManagedRef(declaredPosition)) ||
                (symbol is not INamedTypeSymbol && declaredPosition == nil) {
                return false
            }
            // Constructed type arguments belong to their source use, not to the
            // imported generic definition. Member signatures retain their owner.
            if contractSymbol is INamedTypeSymbol || (symbol is INamedTypeSymbol && !sourceOwnedContract) {
                return true
            }
            if !sourceOwnedContract {
                return false
            }
        }
        if !visited.Add(contractSymbol!!) {
            return true
        }
        for contract in TupleContractDeclarations(compilation, contractSymbol) {
            if !TupleContractAllowsPromotion(compilation, contractSymbol!!, contractPath, contract, visited) {
                return false
            }
        }
        return true
    }

    internal func TupleContractPositionAcceptsNil(
        compilation Compilation?,
        symbol ISymbol?,
        elementPath IReadOnlyList[int32]?
    ) bool -> compilation != nil &&
        symbol != nil &&
        elementPath != nil &&
        elementPath.Count > 0 &&
        TupleContractPositionAcceptsNil(compilation, OwningMember(symbol), EncodeTuplePath(elementPath))

    private func TupleContractPositionAcceptsNil(
        compilation Compilation?,
        symbol ISymbol?,
        path string,
        declaredReturn bool = false
    ) bool {
        var symbol = symbol
        if declaredReturn && TryGetSourceMember(compilation, symbol, out _, out var source) {
            symbol = source
        }
        let type = if declaredReturn { SymbolDeclaredType(symbol) } else { TuplePositionType(symbol, path) }
        let definitionType = if declaredReturn {
            SymbolDeclaredType(symbol?.OriginalDefinition)
        } else {
            TuplePositionType(symbol?.OriginalDefinition, path)
        }
        return IsDeclaredNullablePosition(type) ||
            (
                symbol != nil &&
                    !IsSourceAssembly(compilation, symbol.ContainingAssembly) &&
                    IsObliviousConcreteReferencePosition(definitionType)
            )
    }

    internal func TuplePositionType(symbol ISymbol?, path string, requireTuple bool = false) ITypeSymbol? {
        let strippedPath = StripCreationTupleScope(path)
        var type ITypeSymbol? = SymbolValueType(symbol) ?? symbol as ITypeSymbol
        if strippedPath.Length == 0 {
            return if requireTuple { default(ITypeSymbol?) } else { type }
        }
        var crossesTuple = false
        for component in strippedPath.Split('.') {
            if type is IArrayTypeSymbol array && component == "0" {
                type = array.ElementType
                continue
            }
            if type is not INamedTypeSymbol named || !int32.TryParse(component, out var index) || index < 0 {
                return nil
            }
            if named.IsTupleType && index < named.TupleElements.Length {
                crossesTuple = true
                type = TranslationContext.GetRawCSharpFieldType(
                    named.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else if !named.IsTupleType {
                let typeArguments = EffectiveTypeArguments(named)
                if index >= typeArguments.Count {
                    return nil
                }
                type = typeArguments[index]
            } else {
                return nil
            }
        }
        return if !requireTuple || crossesTuple { type } else { default(ITypeSymbol?) }
    }

    private func TupleContractDeclarations(compilation Compilation?, symbol ISymbol?) sequence[ISymbol?] {
        if symbol is IParameterSymbol parameter {
            for contract in TupleContractDeclarations(compilation, OwningMember(parameter.ContainingSymbol)) {
                let inheritedParameter IParameterSymbol? = switch contract {
                    case method is IMethodSymbol when parameter.Ordinal >= 0 &&
                        parameter.Ordinal < method.Parameters.Length: method.Parameters[parameter.Ordinal]
                    case property is IPropertySymbol when parameter.Ordinal >= 0 &&
                        parameter.Ordinal < property.Parameters.Length: property.Parameters[parameter.Ordinal]
                    default: default(IParameterSymbol?)
                }
                if inheritedParameter != nil {
                    yield inheritedParameter
                }
            }
            yield break
        }
        if symbol is IMethodSymbol partial {
            if partial.MethodKind == MethodKind.AnonymousFunction {
                for reference in partial.DeclaringSyntaxReferences {
                    if reference.GetSyntax() is AnonymousFunctionExpressionSyntax lambda &&
                        compilation!!.ContainsSyntaxTree(lambda.SyntaxTree) &&
                        TranslationContext.GetRawCSharpConvertedType(
                            TranslationContext.GetEffectiveSemanticModel(compilation!!, lambda.SyntaxTree),
                            lambda,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) is INamedTypeSymbol{DelegateInvokeMethod: {} invoke} {
                        yield invoke
                    }
                }
            }
            if partial.PartialDefinitionPart != nil {
                yield partial.PartialDefinitionPart!!
            }
            if partial.PartialImplementationPart != nil {
                yield partial.PartialImplementationPart!!
            }
        }
        if symbol is IPropertySymbol partialProperty {
            if partialProperty.PartialDefinitionPart != nil {
                yield partialProperty.PartialDefinitionPart!!
            }
            if partialProperty.PartialImplementationPart != nil {
                yield partialProperty.PartialImplementationPart!!
            }
        }
        if !((symbol is IMethodSymbol || symbol is IPropertySymbol)) {
            yield break
        }
        for inherited in InheritedDeclarations(symbol) {
            yield inherited
        }
    }

    private func IsEligibleScalarTarget(symbol ISymbol?) bool {
        let type ITypeSymbol? = SymbolValueType(symbol)
        return type != nil && type.IsReferenceType && !NullabilityImportAdapter.IsDeclaredNullable(type)
    }

    private func IsDefaultTupleValue(expression ExpressionSyntax?, model SemanticModel) bool -> (
        expression is DefaultExpressionSyntax defaultExpression &&
            (
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    defaultExpression,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol and
                    {IsTupleType: true}
            )
    ) ||
        (
            expression is LiteralExpressionSyntax literal &&
                literal.IsKind(SyntaxKind.DefaultLiteralExpression) &&
                (
                    TranslationContext.GetRawCSharpConvertedType(
                        model,
                        literal,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is INamedTypeSymbol and
                        {IsTupleType: true}
                )
        )

    private func UnwrapTupleValue(expression ExpressionSyntax?, model SemanticModel? = nil) ExpressionSyntax? {
        var expression = expression
        while true {
            if model != nil {
                for var conversion IConversionOperation? = GetResultConversion(expression, model);
                    conversion != nil;
                    conversion = conversion!!.Operand as IConversionOperation {
                    // Tuple envelopes preserve leaf flow, not scalar nulls.
                    if TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis) is not(
                        INamedTypeSymbol and {IsTupleType: true}
                    ) &&
                        !(
                            TranslationContext.GetRawCSharpOpType(
                                conversion,
                                RawRoslynTypeReason.PrePassAnalysis
                            ) is INamedTypeSymbol{
                                OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T},
                                TypeArguments: {Length: 1}
                            } nullableTuple &&
                                nullableTuple.TypeArguments[0] is INamedTypeSymbol{IsTupleType: true}
                        ) &&
                        !CanForwardCastOperandNullability(conversion) {
                        return nil
                    }
                }
            }
            switch expression {
                case parenthesized is ParenthesizedExpressionSyntax {
                    expression = parenthesized.Expression
                    continue
                }
                case checkedExpression is CheckedExpressionSyntax {
                    expression = checkedExpression.Expression
                    continue
                }
                case cast is CastExpressionSyntax {
                    expression = cast.Expression
                    continue
                }
                case awaitExpression is AwaitExpressionSyntax {
                    expression = awaitExpression.Expression
                    continue
                }
                default {
                    return expression
                }
            }
        }
    }

    private func AppendTuplePath(prefix string, index int32) string -> if string.IsNullOrEmpty(prefix) {
        index.ToString(CultureInfo.InvariantCulture)
    } else {
        prefix + "." + index.ToString(CultureInfo.InvariantCulture)
    }

    private func EncodeTuplePath(path IReadOnlyList[int32]?) string -> string.Join(
        ".",
        path!!.Select((i int32) -> i.ToString(CultureInfo.InvariantCulture))
    )

    // Return taint: for each method / accessor / local function, examine every
    // `return` (or arrow expression body) that belongs to it (not to a nested
    // lambda / local function). A directly-null return taints the member's
    // return symbol immediately; any other return records a transitive edge.
    private func SeedReturnTaint(
        root SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        for node in TranslationContext.GetEffectiveNodes(root, model.Compilation) {
            switch node {
                case method is MethodDeclarationSyntax {
                    let effective = TranslationContext.GetEffectiveDeclaration(
                        method,
                        model.Compilation
                    ) as MethodDeclarationSyntax ??
                        method
                    let effectiveModel = TranslationContext.GetEffectiveSemanticModel(
                        model.Compilation,
                        effective.SyntaxTree
                    )
                    SeedMethodLikeReturnTaint(
                        TranslationContext.GetEffectiveDeclaredSymbol(effectiveModel, effective),
                        effective.ExpressionBody?.Expression,
                        effective.Body,
                        effectiveModel,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
                case localFunction is LocalFunctionStatementSyntax {
                    SeedMethodLikeReturnTaint(
                        model.GetDeclaredSymbol(localFunction),
                        localFunction.ExpressionBody?.Expression,
                        localFunction.Body,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
                case lambda is AnonymousFunctionExpressionSyntax {
                    SeedMethodLikeReturnTaint(
                        model.GetSymbolInfo(lambda).Symbol,
                        lambda.Body as ExpressionSyntax,
                        lambda.Body as BlockSyntax,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
                case property is PropertyDeclarationSyntax {
                    SeedPropertyLikeReturnTaint(
                        model.GetDeclaredSymbol(property),
                        property.ExpressionBody?.Expression,
                        property.AccessorList,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
                case indexer is IndexerDeclarationSyntax {
                    SeedPropertyLikeReturnTaint(
                        model.GetDeclaredSymbol(indexer),
                        indexer.ExpressionBody?.Expression,
                        indexer.AccessorList,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges
                    )
                }
            }
        }
    }

    private func SeedMethodLikeReturnTaint(
        returnSymbol ISymbol?,
        arrowBody ExpressionSyntax?,
        body BlockSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        if !(returnSymbol is IMethodSymbol && returnSymbol.ReturnsVoid == false) {
            return
        }
        let canonicalReturn ISymbol? = Canonical(returnSymbol)
        for value in EnumerateReturnValues(arrowBody, body) {
            ApplyReturnValue(canonicalReturn, value, model, tainted, edges, scalarTupleEdges, transitive: true)
        }
        // Issue #3501: an ITERATOR'S yields are its returns for element-taint
        // purposes — `yield return null` (or yielding a promoted-nullable
        // value) makes the iterator's ELEMENT nullable, which the translator
        // renders as `sequence[T?]`. Without this, the signature stayed
        // `sequence[T]` while the yield-seam bridge stood down (the method
        // looked promoted), leaving a bare `T? -> T` at every guarded yield.
        for statement in EnumerateOwnYields(body) {
            let yielded ExpressionSyntax? = statement.Expression
            // Issue #3700: a yield that a syntactic null-check guard proves
            // non-null yields no evidence about the ELEMENT. The canonical
            // shape is `var child = (T)p.GetValue(o); if (child != null) {
            // yield return child; }` — the local is nullable because the
            // reflective read lowers to `as`, but the element never is.
            // Promoting it anyway widens the iterator's element to `T?`,
            // and that `T?` then escapes through every `foreach` variable
            // and recursive call the sequence feeds (gsc GS0154). The
            // repair belongs at the DECLARATION, exactly as it does for a
            // guarded constructor argument above: gsc's own smart-cast
            // narrows the same guarded read at the yield seam, so standing
            // the promotion down reintroduces no `T? -> T`.
            // The guard proves the operand, not a nullable operator result.
            if IsNullGuardDominatedRead(yielded, model) &&
                !IsDirectlyNullable(yielded, model, respectNullGuards: true) {
                continue
            }
            ApplyReturnValue(canonicalReturn, yielded, model, tainted, edges, scalarTupleEdges, transitive: true)
        }
    }

    private func SeedPropertyLikeReturnTaint(
        propertySymbol IPropertySymbol?,
        propertyArrowBody ExpressionSyntax?,
        accessorList AccessorListSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        // Only reference-typed, not-already-nullable property/indexer types are
        // governed by this analysis; value types and `T?` declarations are left
        // untouched.
        if !(
            propertySymbol != nil &&
                TranslationContext
                    .GetRawCSharpPropertyType(propertySymbol, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType == true
        ) ||
            NullabilityImportAdapter.IsDeclaredNullable(
                TranslationContext.GetRawCSharpPropertyType(propertySymbol, RawRoslynTypeReason.PrePassAnalysis)
            ) {
            return
        }
        let canonicalReturn ISymbol? = Canonical(propertySymbol)
        // A property/indexer getter is direct-taint always: a syntactically
        // nullable body (`?.` / `??`-with-nullable-fallback / ternary /
        // `return null`) promotes the property to `T?` (issue #2157).
        //
        // Issue #2167: it is ALSO transitive for a property that neither
        // overrides a base member nor implements an interface member — a getter
        // that returns a nullable-returning method / forwards a tainted
        // declaration (e.g. `MotherboardInfo.InstallDate` returning
        // `ConvertToDateTime(...)` whose own return is `string?`) must itself be
        // `T?`, otherwise gsc rejects the `T? -> T` return (GS0156). For an
        // OVERRIDE / interface implementation we keep the direct-taint-only
        // behavior and rely on the translator's null-forgiveness pass (issue
        // #1354) to assert the forwarded value non-null, preserving the property
        // contract with the base / interface declaration.
        //
        // Issue #914 (oblivious sink): a NON-CONTRACT getter that merely FORWARDS
        // a promoted-nullable field/local/parameter (e.g. `TextWriter Writer =>
        // logStreamWriter;` where the backing field is a promoted `StreamWriter?`
        // — null-assigned in `CloseWriter`) must itself be `T?`, otherwise the
        // `StreamWriter? -> TextWriter` getter return is rejected (GS0155). Such
        // a property genuinely can be null, so field/local/param forwarding is
        // followed (`SourceScope.CallsAndNonPropertyDeclarations`); every
        // downstream member use (`Writer.WriteLine(...)`) then gets its `!!`
        // assertion from the translator's null-forgiveness pass, which keys off
        // the same promotion. Forwarding ANOTHER PROPERTY is deliberately NOT
        // followed, so `string Forward => Work;` keeps its declared type and the
        // #1354 / #2167 property-contract guardrail is preserved. A contract
        // member stays direct-taint-only (transitive is false below, so the
        // forwarding edges are not recorded for it regardless).
        let transitive = !ImplementsBaseOrInterfaceMember(propertySymbol)
        for value in EnumeratePropertyReturnValues(propertyArrowBody, accessorList) {
            ApplyReturnValue(
                canonicalReturn,
                value,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                transitive,
                SourceScope.CallsAndNonPropertyDeclarations
            )
        }
    }

    // Whether the property/indexer overrides a base member or implements an
    // interface member (explicitly or implicitly). Such a member's emitted G#
    // return type must stay in lock-step with the base / interface declaration,
    // so it is excluded from TRANSITIVE return promotion (issue #2167 guardrail;
    // preserves issue #2157 / #1354 behavior for contract members).
    private func ImplementsBaseOrInterfaceMember(property IPropertySymbol?) bool {
        if property!!.IsOverride || !property!!.ExplicitInterfaceImplementations.IsDefaultOrEmpty {
            return true
        }
        let containingType INamedTypeSymbol? = property!!.ContainingType
        if containingType == nil {
            return false
        }
        for iface in containingType.AllInterfaces {
            for member in iface.GetMembers() {
                if member is IPropertySymbol &&
                    SymbolEqualityComparer.Default.Equals(
                        containingType.FindImplementationForInterfaceMember(member),
                        property
                    ) {
                    return true
                }
            }
        }
        return false
    }

    /// Issue #2285: for every source-declared type in [`compilation`](paramref)
    /// that implements an interface, records BIDIRECTIONAL taint edges between
    /// each reference-typed interface property and the member that implements
    /// it, so the two endpoints of the same logical contract always reach the
    /// SAME tainted-ness in the fixpoint below — cs2gs must never promote only
    /// one side (the interface property's `T` vs. the implementation's `T?`),
    /// since gsc's Kotlin-style get-only-property variance rejects a non-null
    /// interface contract satisfied by a nullable member (GS0187, tightened by
    /// the #2150/#2284 follow-up). Both directions are recorded (not just the
    /// sound "impl nullable -> widen the interface" direction) so the two
    /// endpoints CONVERGE regardless of which side taint was originally seeded
    /// on (e.g. a caller might null-check through the INTERFACE-typed reference
    /// rather than the concrete type).
    ///
    /// A C# record's positional parameter is a distinct (cref:ISymbol)
    /// from its synthesized auto-property (the one
    /// `INamedTypeSymbol.FindImplementationForInterfaceMember`
    /// reports as the interface-member implementation) — yet cs2gs maps the
    /// PARAMETER's own type, not the property's, to the emitted G# primary-
    /// constructor parameter ((cref:CSharpToGSharpTranslator.DeclarationVisitor.MapParameter)).
    /// The synthesized property's declaring syntax reference IS the parameter
    /// syntax node itself for a positional record member, so the corresponding
    /// (cref:IParameterSymbol) is resolved from it and wired into the
    /// same edge set, generalizing this fix beyond ordinary classes/properties
    /// to record positional parameters.
    /// @param compilation The C# compilation being translated.
    /// @param edges The taint-edge list to append to.
    private func CollectInterfaceImplementationEdges(
        compilation Compilation,
        edges List[(Target ISymbol, Source ISymbol)],
        position ScalarFlowPosition = ScalarFlowPosition.AwaitedResult
    ) {
        for type in EnumerateSourceNamedTypes(compilation) {
            if (type.TypeKind != TypeKind.Class && type.TypeKind != TypeKind.Struct) ||
                type.AllInterfaces.IsDefaultOrEmpty {
                continue
            }
            for iface in type.AllInterfaces {
                for member in iface.GetMembers() {
                    switch member {
                        case interfaceProperty is IPropertySymbol {
                            CollectInterfacePropertyEdges(compilation, type, interfaceProperty, edges, position)
                        }
                        case interfaceMethod is IMethodSymbol {
                            CollectInterfaceMethodEdges(type, interfaceMethod, edges, position)
                        }
                    }
                }
            }
        }
    }

    private func CollectInterfacePropertyEdges(
        compilation Compilation,
        type INamedTypeSymbol,
        interfaceProperty IPropertySymbol,
        edges List[(Target ISymbol, Source ISymbol)],
        position ScalarFlowPosition = ScalarFlowPosition.AwaitedResult
    ) {
        if type.FindImplementationForInterfaceMember(interfaceProperty) is not IPropertySymbol implementingProperty {
            return
        }
        if IsEligibleScalarTarget(interfaceProperty) {
            let interfaceCanonical = CanonicalNonNull(interfaceProperty)
            let implCanonical = CanonicalNonNull(implementingProperty)
            edges.Add((interfaceCanonical, implCanonical))
            edges.Add((implCanonical, interfaceCanonical))
            let positionalParameter IParameterSymbol? = FindPositionalRecordParameter(compilation, implementingProperty)
            if positionalParameter != nil {
                let paramCanonical = CanonicalNonNull(positionalParameter)
                edges.Add((interfaceCanonical, paramCanonical))
                edges.Add((paramCanonical, interfaceCanonical))
            }
        }
        AddParameterContractEdges(
            interfaceProperty.Parameters,
            implementingProperty.Parameters,
            edges,
            position == ScalarFlowPosition.Value
        )
    }

    // Issue #2423: the method-return analog of
    // <see cref="CollectInterfacePropertyEdges"/>. `CollectInterfaceImplementationEdges`
    // previously handled ONLY properties, so a method that implements an
    // interface member had no synchronization at all: `SeedMethodLikeReturnTaint`
    // (unlike its property counterpart) applies UNCONDITIONAL transitive
    // return-taint promotion to every method, including one that implements an
    // interface — so an implementation whose body forwards a tainted call (e.g.
    // an `async Task&lt;T&gt;` method delegating to a sibling overload that can
    // return null) is correctly promoted to `T?`, but the interface declaration
    // it implements — which has no body of its own to seed taint from — never
    // is, producing an internally-inconsistent translation gsc's Kotlin-style
    // interface-conformance check rejects (GS0187: "does not implement interface
    // method"). Only an ORDINARY method member is considered (interface property
    // accessors surface as <see cref="IMethodSymbol"/> too via
    // <see cref="ITypeSymbol.GetMembers()"/> and are already handled by the
    // property edge above). The eligibility check is keyed off the UNWRAPPED
    // `async Task&lt;T&gt;`/`ValueTask&lt;T&gt;` result type (mirroring
    // <c>CSharpToGSharpTranslator.PromoteAwaitedReturnIfTainted</c>'s own
    // unwrap), since the interface method symbol's own <c>ReturnType</c> is the
    // `Task&lt;T&gt;` envelope regardless of the implementing method's `async`
    // modifier (a signature-level fact, not an implementation detail) — so a
    // value-typed `Task&lt;int&gt;` is correctly left untouched, exactly like the
    // synchronous case. Both directions are recorded (mirroring the property
    // fix) so the two endpoints always converge to the same tainted-ness
    // regardless of which side (interface or implementation) the taint was
    // originally seeded on.
    private func CollectInterfaceMethodEdges(
        type INamedTypeSymbol,
        interfaceMethod IMethodSymbol,
        edges List[(Target ISymbol, Source ISymbol)],
        position ScalarFlowPosition
    ) {
        if interfaceMethod.MethodKind != MethodKind.Ordinary ||
            type.FindImplementationForInterfaceMember(interfaceMethod) is not IMethodSymbol implementingMethod {
            return
        }
        AddReturnContractEdges(interfaceMethod, implementingMethod, edges, position)
        AddParameterContractEdges(
            interfaceMethod.Parameters,
            implementingMethod.Parameters,
            edges,
            position == ScalarFlowPosition.Value
        )
    }

    private func CollectOverrideContractEdges(
        compilation Compilation,
        edges List[(Target ISymbol, Source ISymbol)],
        position ScalarFlowPosition = ScalarFlowPosition.AwaitedResult
    ) {
        for type in EnumerateSourceNamedTypes(compilation) {
            for method in type.GetMembers().OfType[IMethodSymbol]() {
                if method.MethodKind == MethodKind.Ordinary && method.OverriddenMethod is IMethodSymbol overridden {
                    AddReturnContractEdges(method, overridden, edges, position)
                    AddParameterContractEdges(
                        method.Parameters,
                        overridden.Parameters,
                        edges,
                        position == ScalarFlowPosition.Value
                    )
                }
            }
            for property in type.GetMembers().OfType[IPropertySymbol]() {
                if property.OverriddenProperty is IPropertySymbol overridden {
                    AddParameterContractEdges(
                        property.Parameters,
                        overridden.Parameters,
                        edges,
                        position == ScalarFlowPosition.Value
                    )
                }
                if property.PartialImplementationPart is IPropertySymbol implementation {
                    if IsEligibleScalarTarget(property) && IsEligibleScalarTarget(implementation) {
                        let firstCanonical = CanonicalNonNull(property)
                        let secondCanonical = CanonicalNonNull(implementation)
                        edges.Add((firstCanonical, secondCanonical))
                        edges.Add((secondCanonical, firstCanonical))
                    }
                    AddParameterContractEdges(
                        property.Parameters,
                        implementation.Parameters,
                        edges,
                        position == ScalarFlowPosition.Value
                    )
                }
            }
        }
    }

    private func AddReturnContractEdges(
        first IMethodSymbol,
        second IMethodSymbol,
        edges List[(Target ISymbol, Source ISymbol)],
        position ScalarFlowPosition
    ) {
        let effectiveReturnType = if position == ScalarFlowPosition.Value {
            TranslationContext.GetRawCSharpReturnType(first, RawRoslynTypeReason.PrePassAnalysis)
        } else {
            SymbolValueType(first)
        }
        if first.ReturnsVoid ||
            second.ReturnsVoid ||
            !(effectiveReturnType != nil && effectiveReturnType.IsReferenceType == true) ||
            NullabilityImportAdapter.IsDeclaredNullable(effectiveReturnType) {
            return
        }
        let firstCanonical = CanonicalNonNull(first)
        let secondCanonical = CanonicalNonNull(second)
        edges.Add((firstCanonical, secondCanonical))
        edges.Add((secondCanonical, firstCanonical))
    }

    private func AddParameterContractEdges(
        first ImmutableArray[IParameterSymbol],
        second ImmutableArray[IParameterSymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        includeNullableStorage bool = false
    ) {
        let count = Math.Min(first.Length, second.Length)
        for var i = 0; i < count; i++ {
            if !(
                IsEligibleScalarTarget(first[i]) ||
                    (
                        includeNullableStorage &&
                            IsDeclaredNullablePosition(
                                TranslationContext.GetRawCSharpParameterType(
                                    first[i],
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            )
                    )
            ) ||
                !(
                    IsEligibleScalarTarget(second[i]) ||
                        (
                            includeNullableStorage &&
                                IsDeclaredNullablePosition(
                                    TranslationContext.GetRawCSharpParameterType(
                                        second[i],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                )
                        )
                ) {
                continue
            }
            let firstCanonical = CanonicalNonNull(first[i])
            let secondCanonical = CanonicalNonNull(second[i])
            edges.Add((firstCanonical, secondCanonical))
            edges.Add((secondCanonical, firstCanonical))
        }
    }

    private func CollectTupleContractEdges(
        compilation Compilation,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        for type in EnumerateSourceNamedTypes(compilation) {
            for method in type.GetMembers().OfType[IMethodSymbol]() {
                if method.MethodKind != MethodKind.Ordinary {
                    continue
                }
                if method.OverriddenMethod is IMethodSymbol overridden {
                    AddTupleContractPair(
                        method,
                        SymbolValueType(method),
                        overridden,
                        SymbolValueType(overridden),
                        tupleTainted,
                        tupleEdges
                    )
                    AddParameterTupleContractPairs(method.Parameters, overridden.Parameters, tupleTainted, tupleEdges)
                }
                if method.PartialImplementationPart is IMethodSymbol implementation {
                    AddTupleContractPair(
                        method,
                        SymbolValueType(method),
                        implementation,
                        SymbolValueType(implementation),
                        tupleTainted,
                        tupleEdges
                    )
                    AddParameterTupleContractPairs(
                        method.Parameters,
                        implementation.Parameters,
                        tupleTainted,
                        tupleEdges
                    )
                }
            }
            for iface in type.AllInterfaces {
                for interfaceMember in iface.GetMembers() {
                    if !((interfaceMember is IMethodSymbol || interfaceMember is IPropertySymbol)) ||
                        (
                            interfaceMember is IMethodSymbol interfaceMethod &&
                                interfaceMethod.MethodKind != MethodKind.Ordinary
                        ) ||
                        type.FindImplementationForInterfaceMember(interfaceMember) is not ISymbol implementation {
                        continue
                    }
                    AddTupleContractPair(
                        interfaceMember,
                        SymbolValueType(interfaceMember),
                        implementation,
                        SymbolValueType(implementation),
                        tupleTainted,
                        tupleEdges
                    )
                    if interfaceMember is IMethodSymbol ifaceMethod && implementation is IMethodSymbol implMethod {
                        AddParameterTupleContractPairs(
                            ifaceMethod.Parameters,
                            implMethod.Parameters,
                            tupleTainted,
                            tupleEdges
                        )
                    } else if interfaceMember is IPropertySymbol ifaceProp &&
                        implementation is IPropertySymbol implProp {
                        AddParameterTupleContractPairs(
                            ifaceProp.Parameters,
                            implProp.Parameters,
                            tupleTainted,
                            tupleEdges
                        )
                    }
                }
            }
            for property in type.GetMembers().OfType[IPropertySymbol]() {
                let positionalParameter IParameterSymbol? = FindPositionalRecordParameter(compilation, property)
                if positionalParameter != nil {
                    AddTupleContractPair(
                        property,
                        SymbolValueType(property),
                        positionalParameter,
                        SymbolValueType(positionalParameter),
                        tupleTainted,
                        tupleEdges
                    )
                }
                if property.PartialImplementationPart is IPropertySymbol implementation {
                    AddTupleContractPair(
                        property,
                        SymbolValueType(property),
                        implementation,
                        SymbolValueType(implementation),
                        tupleTainted,
                        tupleEdges
                    )
                    AddParameterTupleContractPairs(
                        property.Parameters,
                        implementation.Parameters,
                        tupleTainted,
                        tupleEdges
                    )
                }
                if property.OverriddenProperty is IPropertySymbol overridden {
                    AddTupleContractPair(
                        property,
                        SymbolValueType(property),
                        overridden,
                        SymbolValueType(overridden),
                        tupleTainted,
                        tupleEdges
                    )
                    AddParameterTupleContractPairs(property.Parameters, overridden.Parameters, tupleTainted, tupleEdges)
                }
            }
        }
    }

    private func AddParameterTupleContractPairs(
        first ImmutableArray[IParameterSymbol],
        second ImmutableArray[IParameterSymbol],
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let count = Math.Min(first.Length, second.Length)
        for var i = 0; i < count; i++ {
            AddTupleContractPair(
                first[i],
                SymbolValueType(first[i]),
                second[i],
                SymbolValueType(second[i]),
                tupleTainted,
                tupleEdges
            )
        }
    }

    private func CollectConstructedTupleContractEdges(
        compilation Compilation,
        constructedTypes HashSet[INamedTypeSymbol],
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        let pending = Queue[INamedTypeSymbol](EnumerateSourceNamedTypes(compilation).Concat(constructedTypes))
        let visited = HashSet[INamedTypeSymbol](SymbolEqualityComparer.Default)
        while pending.Count > 0 {
            let type = pending.Dequeue()
            if !visited.Add(type) {
                continue
            }
            for (inherited, template) in EnumerateDirectReceiverTypes(type) {
                pending.Enqueue(inherited)
                for (path, tuple) in NestedTupleSlots(inherited) {
                    let leaves = List[(Target TupleElementKey, Source TupleElementKey)]()
                    AddTupleShapeEdges(inherited, tuple, path, inherited, tuple, path, tupleTainted, leaves)
                    for (leaf, _) in leaves {
                        let (owner, sourcePath) = ProjectTupleContractPosition(inherited, leaf.Path, template, type)
                        let projected = TupleElementKey(owner, sourcePath)
                        if TupleElementKeyComparer.Instance.Equals(leaf, projected) {
                            continue
                        }
                        tupleEdges.Add((leaf, projected))
                        tupleEdges.Add((projected, leaf))
                    }
                }
            }
        }
    }

    private func AddTupleContractPair(
        first ISymbol,
        firstType ITypeSymbol?,
        second ISymbol?,
        secondType ITypeSymbol?,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)],
        secondPrefix string = "",
        bidirectional bool = true,
        firstPrefix string = "",
        isContractBoundary bool = false,
        tupleContractEdges List[(Target TupleElementKey, Source TupleElementKey)]? = nil
    ) {
        let comparisonType = TupleContractComparisonType(first, firstType, second)
        // Covariant envelopes can reorder type arguments. Bare tuple
        // conversions still pair their elements directly, as before.
        if (
            !(firstType is INamedTypeSymbol && firstType.IsTupleType == true) ||
                !(secondType is INamedTypeSymbol && secondType.IsTupleType == true)
        ) &&
            !SymbolEqualityComparer.Default.Equals(comparisonType, secondType) {
            if firstType is INamedTypeSymbol firstNamed &&
                comparisonType is INamedTypeSymbol comparisonNamed &&
                secondType is INamedTypeSymbol secondNamed &&
                second != nil {
                if !AddProjectedTupleContractPair(
                    first,
                    firstNamed,
                    comparisonNamed,
                    second,
                    secondNamed,
                    tupleTainted,
                    tupleEdges
                ) {
                    let _ = AddProjectedTupleContractPair(
                        second,
                        secondNamed,
                        secondNamed,
                        first,
                        firstNamed,
                        tupleTainted,
                        tupleEdges
                    )
                }
            }
            return
        }
        let firstSlots = NestedTupleSlots(firstType, firstPrefix)
        let secondSlots = NestedTupleSlots(secondType, secondPrefix)
        if firstType is INamedTypeSymbol{IsTupleType: true} firstTuple {
            CollectNestedTupleSlots(firstTuple, firstPrefix, firstSlots)
        }
        if secondType is INamedTypeSymbol{IsTupleType: true} secondTuple {
            CollectNestedTupleSlots(secondTuple, secondPrefix, secondSlots)
        }
        if firstSlots.Count == 0 || firstSlots.Count != secondSlots.Count {
            return
        }
        for var i = 0; i < firstSlots.Count; i++ {
            if firstSlots[i].Tuple.TupleElements.Length != secondSlots[i].Tuple.TupleElements.Length {
                return
            }
        }
        for var i = 0; i < firstSlots.Count; i++ {
            let secondPath = secondSlots[i].Path
            let isContainerSlot = SlotCrossesSharedContainer(firstType, firstPrefix, firstSlots[i].Path)
            let slotEdges = if isContainerSlot && tupleContractEdges != nil { tupleContractEdges } else { tupleEdges }
            if bidirectional || isContainerSlot {
                AddTupleShapeEdges(
                    first,
                    firstSlots[i].Tuple,
                    firstSlots[i].Path,
                    second,
                    secondSlots[i].Tuple,
                    secondPath,
                    tupleTainted,
                    slotEdges,
                    tupleContractEdges,
                    isContractBoundary: isContractBoundary
                )
            }
            AddTupleShapeEdges(
                second,
                secondSlots[i].Tuple,
                secondPath,
                first,
                firstSlots[i].Tuple,
                firstSlots[i].Path,
                tupleTainted,
                slotEdges,
                tupleContractEdges,
                isContractBoundary: isContractBoundary
            )
        }
    }

    // Inline tuple elements and Nullable<T> value wrappers live in caller storage (#5905).
    // Only array elements and other constructed generic type arguments share a container object.
    private func SlotCrossesSharedContainer(rootType ITypeSymbol?, rootPrefix string, slotPath string) bool {
        if slotPath == rootPrefix {
            return false
        }
        let relativePath = if rootPrefix.Length == 0 {
            slotPath
        } else if slotPath.StartsWith(rootPrefix + ".", StringComparison.Ordinal) {
            slotPath.Substring(rootPrefix.Length + 1)
        } else {
            return false
        }
        var current = rootType
        for component in relativePath.Split('.') {
            if current is IArrayTypeSymbol {
                return true
            }
            if current is not INamedTypeSymbol named || !int32.TryParse(component, out var index) || index < 0 {
                return false
            }
            if named.IsTupleType {
                if index >= named.TupleElements.Length {
                    return false
                }
                current = TranslationContext.GetRawCSharpFieldType(
                    named.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
                continue
            }
            if named.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                index == 0 &&
                named.TypeArguments.Length == 1 {
                current = named.TypeArguments[0]
                continue
            }
            return true
        }
        return false
    }

    private func TupleContractComparisonType(first ISymbol, firstType ITypeSymbol?, second ISymbol?) ITypeSymbol? {
        if first is IMethodSymbol{Arity: > 0} firstMethod &&
            second is IMethodSymbol secondMethod &&
            firstMethod.Arity == secondMethod.Arity {
            // Compare method parameters by ordinal without changing tuple-key ownership.
            return SymbolValueType(firstMethod.ConstructedFrom.Construct(secondMethod.TypeArguments.ToArray()))
        } else if first is IParameterSymbol{ContainingSymbol: IMethodSymbol{Arity: > 0} firstOwner} firstParam &&
            second is IParameterSymbol{ContainingSymbol: IMethodSymbol secondOwner} &&
            firstOwner.Arity == secondOwner.Arity &&
            firstParam.Ordinal >= 0 &&
            firstParam.Ordinal < firstOwner.Parameters.Length {
            return SymbolValueType(
                firstOwner.ConstructedFrom.Construct(secondOwner.TypeArguments.ToArray()).Parameters[firstParam.Ordinal]
            )
        }
        return firstType
    }

    private func TupleContractAllowsPromotion(
        compilation Compilation?,
        symbol ISymbol,
        path string,
        contract ISymbol?,
        visited HashSet[ISymbol]
    ) bool {
        let type = SymbolValueType(symbol)
        let target = SymbolValueType(contract)
        let comparison = TupleContractComparisonType(symbol, type, contract)
        if path.Length == 0 ||
            SymbolEqualityComparer.Default.Equals(comparison, target) ||
            (type is INamedTypeSymbol{IsTupleType: true} && target is INamedTypeSymbol{IsTupleType: true}) {
            return TupleContractPositionAcceptsNil(compilation, contract, path) ||
                CanPromoteTuplePosition(compilation, contract, path, visited)
        }
        if type is not INamedTypeSymbol derived ||
            comparison is not INamedTypeSymbol compared ||
            target is not INamedTypeSymbol baseType ||
            !HasMatchingContractView(compared, baseType) {
            return false
        }
        for slot in ProjectedTupleContractSlots(symbol, derived, compared, baseType) {
            if path != slot.DerivedPath && !path.StartsWith(slot.DerivedPath + ".", StringComparison.Ordinal) {
                continue
            }
            let basePath = slot.BasePath + path.Substring(slot.DerivedPath.Length)
            if !TupleContractPositionAcceptsNil(compilation, contract, basePath) &&
                !CanPromoteTuplePosition(compilation, contract, basePath, visited) {
                return false
            }
        }
        return true
    }

    private func HasMatchingContractView(sourceNamed INamedTypeSymbol, targetNamed INamedTypeSymbol) bool {
        if SymbolEqualityComparer.Default.Equals(sourceNamed.OriginalDefinition, targetNamed.OriginalDefinition) {
            return MatchesConstructedContractView(
                sourceNamed,
                targetNamed,
                exact: false,
                inProgress: List[(Source ITypeSymbol, Target ITypeSymbol)]()
            )
        }
        return EnumerateMatchingContractViews(sourceNamed, targetNamed).Any()
    }

    private func AddProjectedTupleContractPair(
        derivedSymbol ISymbol,
        derivedType INamedTypeSymbol,
        comparisonType INamedTypeSymbol,
        baseSymbol ISymbol,
        baseType INamedTypeSymbol,
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) bool {
        var paired = false
        for slot in ProjectedTupleContractSlots(derivedSymbol, derivedType, comparisonType, baseType) {
            AddTupleLeafEdge(
                derivedSymbol,
                slot.DerivedPath,
                slot.DerivedLeaf,
                baseSymbol,
                slot.BasePath,
                slot.BaseLeaf,
                tupleTainted,
                tupleEdges
            )
            AddTupleLeafEdge(
                baseSymbol,
                slot.BasePath,
                slot.BaseLeaf,
                derivedSymbol,
                slot.DerivedPath,
                slot.DerivedLeaf,
                tupleTainted,
                tupleEdges
            )
            paired = true
        }
        return paired
    }

    private func ProjectedTupleContractSlots(
        derivedSymbol ISymbol,
        derivedType INamedTypeSymbol,
        comparisonType INamedTypeSymbol,
        baseType INamedTypeSymbol
    ) sequence[(DerivedLeaf ITypeSymbol, DerivedPath string, BaseLeaf ITypeSymbol, BasePath string)] {
        let derivedLeaves = NestedTupleLeaves(derivedType)
        let baseLeaves = NestedTupleLeaves(baseType)
        if derivedLeaves.Count == 0 || baseLeaves.Count == 0 {
            yield break
        }
        for slot in baseLeaves {
            for path in ProjectContractPathsToSource(
                derivedSymbol,
                comparisonType,
                baseType,
                slot.Path,
                VarianceKind.Out
            ) {
                for derivedLeaf in derivedLeaves {
                    if derivedLeaf.Path != path {
                        continue
                    }
                    yield (derivedLeaf.Type, path, slot.Type, slot.Path)
                }
            }
        }
    }

    private func ProjectContractPathsToSource(
        derivedSymbol ISymbol,
        source ITypeSymbol,
        target ITypeSymbol,
        targetPath string,
        variance VarianceKind
    ) sequence[string] {
        if targetPath.Length == 0 {
            yield string.Empty
            yield break
        }
        if source is IArrayTypeSymbol sourceArray &&
            target is IArrayTypeSymbol targetArray &&
            sourceArray.Rank == targetArray.Rank &&
            sourceArray.IsSZArray == targetArray.IsSZArray &&
            TrySplitTuplePath(targetPath, out var arrayIndex, out var arrayRemainder) &&
            arrayIndex == 0 {
            for projected in ProjectContractPathsToSource(
                derivedSymbol,
                sourceArray.ElementType,
                targetArray.ElementType,
                arrayRemainder,
                variance
            ) {
                yield PrependTuplePath(0, projected)
            }
            yield break
        }
        if source is not INamedTypeSymbol sourceNamed || target is not INamedTypeSymbol targetNamed {
            yield break
        }
        if sourceNamed.IsTupleType && targetNamed.IsTupleType {
            if sourceNamed.TupleElements.Length == targetNamed.TupleElements.Length &&
                TrySplitTuplePath(targetPath, out var tupleIndex, out var tupleRemainder) &&
                tupleIndex < sourceNamed.TupleElements.Length {
                for projected in ProjectContractPathsToSource(
                    derivedSymbol,
                    TranslationContext.GetRawCSharpFieldType(
                        sourceNamed.TupleElements[tupleIndex],
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    TranslationContext.GetRawCSharpFieldType(
                        targetNamed.TupleElements[tupleIndex],
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    tupleRemainder,
                    variance
                ) {
                    yield PrependTuplePath(tupleIndex, projected)
                }
            }
            yield break
        }
        if SymbolEqualityComparer.Default.Equals(sourceNamed.OriginalDefinition, targetNamed.OriginalDefinition) {
            let compatible = if variance == VarianceKind.In {
                MatchesConstructedContractView(
                    targetNamed,
                    sourceNamed,
                    exact: false,
                    inProgress: List[(Source ITypeSymbol, Target ITypeSymbol)]()
                )
            } else {
                MatchesConstructedContractView(
                    sourceNamed,
                    targetNamed,
                    exact: false,
                    inProgress: List[(Source ITypeSymbol, Target ITypeSymbol)]()
                )
            }
            let sourceArguments = EffectiveTypeArguments(sourceNamed)
            let targetArguments = EffectiveTypeArguments(targetNamed)
            let sourceParameters = EffectiveTypeParameters(sourceNamed)
            if compatible &&
                TrySplitTuplePath(targetPath, out var argIndex, out var argRemainder) &&
                argIndex < sourceArguments.Count &&
                argIndex < targetArguments.Count &&
                argIndex < sourceParameters.Count {
                let childVariance = ComposeContractVariance(variance, sourceParameters[argIndex].Variance)
                for projected in ProjectContractPathsToSource(
                    derivedSymbol,
                    sourceArguments[argIndex],
                    targetArguments[argIndex],
                    argRemainder,
                    childVariance
                ) {
                    yield PrependTuplePath(argIndex, projected)
                }
            }
            yield break
        }
        if variance == VarianceKind.Out {
            for (actual, template) in EnumerateMatchingContractViews(sourceNamed, targetNamed) {
                for viewPath in ProjectContractPathsToSource(derivedSymbol, actual, targetNamed, targetPath, variance) {
                    let (owner, path) = ProjectTupleContractPosition(derivedSymbol, viewPath, template, sourceNamed)
                    if SymbolEqualityComparer.Default.Equals(owner, sourceNamed) {
                        yield path
                    }
                }
            }
        } else if variance == VarianceKind.In {
            for (actual, template) in EnumerateMatchingContractViews(targetNamed, sourceNamed) {
                for slot in NestedTupleLeaves(actual) {
                    let (owner, projectedTargetPath) = ProjectTupleContractPosition(
                        derivedSymbol,
                        slot.Path,
                        template,
                        targetNamed
                    )
                    if !SymbolEqualityComparer.Default.Equals(owner, targetNamed) || projectedTargetPath != targetPath {
                        continue
                    }
                    for path in ProjectContractPathsToSource(derivedSymbol, sourceNamed, actual, slot.Path, variance) {
                        yield path
                    }
                }
            }
        }
    }

    private func EnumerateMatchingContractViews(sourceNamed INamedTypeSymbol, targetNamed INamedTypeSymbol) sequence[
        (Actual INamedTypeSymbol, Template INamedTypeSymbol)
    ] {
        let candidates = List[(Actual INamedTypeSymbol, Template INamedTypeSymbol)]()
        let pending = Queue[(Actual INamedTypeSymbol, Template INamedTypeSymbol)]()
        let visited = HashSet[INamedTypeSymbol](SymbolEqualityComparer.Default)
        pending.Enqueue((sourceNamed, sourceNamed.OriginalDefinition))
        while pending.Count > 0 {
            let (actual, template) = pending.Dequeue()
            if !visited.Add(template) {
                continue
            }
            candidates.Add((actual, template))
            if actual.BaseType is {} actualBase && template.BaseType is {} templateBase {
                pending.Enqueue((actualBase, templateBase))
            }
            for var i = 0; i < actual.Interfaces.Length && i < template.Interfaces.Length; i++ {
                pending.Enqueue((actual.Interfaces[i], template.Interfaces[i]))
            }
        }
        let inProgress = List[(Source ITypeSymbol, Target ITypeSymbol)]()
        let exact = candidates.Any(
            (candidate(Actual INamedTypeSymbol, Template INamedTypeSymbol)) -> MatchesConstructedContractView(
                candidate.Actual,
                targetNamed,
                exact: true,
                inProgress: inProgress
            )
        )
        for (actual, template) in candidates {
            if MatchesConstructedContractView(actual, targetNamed, exact, inProgress) {
                yield (actual, template)
            }
        }
    }

    private func ComposeContractVariance(outer VarianceKind, inner VarianceKind) VarianceKind {
        if outer == VarianceKind.None || inner == VarianceKind.None {
            return VarianceKind.None
        }
        return if outer == inner { VarianceKind.Out } else { VarianceKind.In }
    }

    private func TrySplitTuplePath(path string, out index int32, out remainder string) bool {
        let dot = path.IndexOf('.')
        let head = if dot < 0 { path } else { path.Substring(0, dot) }
        remainder = if dot < 0 { string.Empty } else { path.Substring(dot + 1) }
        return int32.TryParse(head, out index) && index >= 0
    }

    private func PrependTuplePath(index int32, suffix string) string {
        let prefix = index.ToString(CultureInfo.InvariantCulture)
        return if suffix.Length == 0 { prefix } else { prefix + "." + suffix }
    }

    private func MatchesConstructedContractView(
        actual INamedTypeSymbol,
        target INamedTypeSymbol,
        exact bool,
        inProgress List[(Source ITypeSymbol, Target ITypeSymbol)]
    ) bool {
        let normalizedActual = NormalizeContractTupleNames(actual)
        let normalizedTarget = NormalizeContractTupleNames(target)
        if SymbolEqualityComparer.Default.Equals(normalizedActual, normalizedTarget) {
            return true
        }
        if exact ||
            !SymbolEqualityComparer.Default.Equals(actual.OriginalDefinition, target.OriginalDefinition) ||
            actual.TypeArguments.Length != target.TypeArguments.Length {
            return false
        }
        if (actual.ContainingType != nil) != (target.ContainingType != nil) ||
            (
                actual.ContainingType != nil &&
                    !MatchesConstructedContractView(
                        actual.ContainingType!!,
                        target.ContainingType!!,
                        exact: false,
                        inProgress: inProgress
                    )
            ) {
            return false
        }
        for var i = 0; i < actual.TypeParameters.Length && i < actual.TypeArguments.Length; i++ {
            if !IsVarianceCompatibleContractArgument(
                actual.TypeArguments[i],
                target.TypeArguments[i],
                actual.TypeParameters[i].Variance,
                inProgress
            ) {
                return false
            }
        }
        return true
    }

    private func IsVarianceCompatibleContractArgument(
        actual ITypeSymbol,
        target ITypeSymbol,
        variance VarianceKind,
        inProgress List[(Source ITypeSymbol, Target ITypeSymbol)]
    ) bool {
        if SymbolEqualityComparer.Default.Equals(
            NormalizeContractTupleNames(actual),
            NormalizeContractTupleNames(target)
        ) {
            return true
        }
        return switch variance {
            case VarianceKind.Out: IsReferenceAssignableContractType(actual, target, inProgress)
            case VarianceKind.In: IsReferenceAssignableContractType(target, actual, inProgress)
            default: false
        }
    }

    private func IsReferenceAssignableContractType(
        source ITypeSymbol,
        target ITypeSymbol,
        inProgress List[(Source ITypeSymbol, Target ITypeSymbol)]
    ) bool {
        if !source.IsReferenceType || !target.IsReferenceType {
            return false
        }
        let normalizedSource = NormalizeContractTupleNames(source)
        let normalizedTarget = NormalizeContractTupleNames(target)
        if SymbolEqualityComparer.Default.Equals(normalizedSource, normalizedTarget) ||
            target.SpecialType == SpecialType.System_Object {
            return true
        }
        if inProgress.Any(
            (pair(Source ITypeSymbol, Target ITypeSymbol)) -> SymbolEqualityComparer.Default.Equals(
                pair.Source,
                normalizedSource
            ) &&
                SymbolEqualityComparer.Default.Equals(pair.Target, normalizedTarget)
        ) {
            return false
        }
        inProgress.Add((normalizedSource, normalizedTarget))
        try {
            if source is IArrayTypeSymbol sourceArray && target is IArrayTypeSymbol targetArray {
                return sourceArray.Rank == targetArray.Rank &&
                    sourceArray.IsSZArray == targetArray.IsSZArray &&
                    IsReferenceAssignableContractType(sourceArray.ElementType, targetArray.ElementType, inProgress)
            }
            if target is not INamedTypeSymbol targetNamed {
                return false
            }
            if source is INamedTypeSymbol sourceNamed &&
                MatchesConstructedContractView(sourceNamed, targetNamed, exact: false, inProgress: inProgress) {
                return true
            }
            var current = source.BaseType
            while current != nil {
                if MatchesConstructedContractView(current, targetNamed, exact: false, inProgress: inProgress) {
                    return true
                }
                current = current.BaseType
            }
            return source.AllInterfaces.Any(
                (iface INamedTypeSymbol) -> MatchesConstructedContractView(
                    iface,
                    targetNamed,
                    exact: false,
                    inProgress: inProgress
                )
            )
        } finally {
            inProgress.RemoveAt(inProgress.Count - 1)
        }
    }

    // Issue #2504: a source named delegate's Invoke return is a declaration
    // contract just like an interface/base method return. Roslyn exposes the
    // selected method group or synthesized lambda method and the converted
    // delegate type at every conversion seam, independent of whether that seam
    // is an initializer, assignment, argument, return, or multicast update.
    private func CollectDelegateReturnContractEdges(
        compilation Compilation,
        root SyntaxNode,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        delegateReturnEdges List[(Target ISymbol, Source ISymbol)],
        tupleTainted HashSet[TupleElementKey],
        tupleEdges List[(Target TupleElementKey, Source TupleElementKey)]
    ) {
        for (delegateType, invoke, source) in EnumerateDelegateReturnFlows(root, model) {
            AddParameterTupleContractPairs(invoke.Parameters, source.Parameters, tupleTainted, tupleEdges)
            if invoke.ReturnsVoid || source.ReturnsVoid {
                continue
            }
            AddTupleContractPair(
                invoke,
                SymbolValueType(invoke),
                source,
                SymbolValueType(source),
                tupleTainted,
                tupleEdges
            )
            if !IsSourceDelegateType(compilation, delegateType) || !IsEligibleScalarTarget(invoke) {
                continue
            }
            let invokeCanonical = CanonicalNonNull(invoke)
            let sourceCanonical = CanonicalNonNull(source)
            edges.Add((invokeCanonical, sourceCanonical))
            edges.Add((sourceCanonical, invokeCanonical))
            delegateReturnEdges.Add((invokeCanonical, sourceCanonical))
            delegateReturnEdges.Add((sourceCanonical, invokeCanonical))
            if NullabilityImportAdapter.IsDeclaredNullable(
                UnwrapAwaitedType(
                    TranslationContext.GetRawCSharpReturnType(source, RawRoslynTypeReason.PrePassAnalysis)
                )
            ) {
                tainted.Add(invokeCanonical)
            }
        }
    }

    private func EnumerateDelegateReturnFlows(root SyntaxNode, model SemanticModel) sequence[
        (Delegate INamedTypeSymbol, Invoke IMethodSymbol, Source IMethodSymbol)
    ] {
        for expression in TranslationContext.GetEffectiveNodes(root, model.Compilation).OfType[ExpressionSyntax]() {
            if expression is not AnonymousFunctionExpressionSyntax &&
                model.GetMemberGroup(expression).IsDefaultOrEmpty {
                continue
            }
            if TranslationContext.GetRawCSharpConvertedType(
                model,
                expression,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not INamedTypeSymbol delegateType ||
                delegateType.TypeKind != TypeKind.Delegate ||
                delegateType.DelegateInvokeMethod is not IMethodSymbol invoke ||
                model.GetSymbolInfo(expression).Symbol is not IMethodSymbol source {
                continue
            }
            yield (delegateType, invoke, source)
        }
    }

    internal func ComputeCount(compilation Compilation?) int32 {
        if compilation != nil && ComputeCounts.TryGetValue(compilation, out var countBox) {
            lock countBox {
                return countBox.Value
            }
        }
        return 0
    }

    private func IsSourceDelegateType(compilation Compilation, delegateType INamedTypeSymbol) bool -> IsSourceAssembly(
        compilation,
        delegateType.ContainingAssembly
    )

    private func IsSourceAssembly(compilation Compilation?, assembly IAssemblySymbol?) bool {
        if assembly == nil {
            return false
        }
        let assemblies = SourceAssemblies.GetValue(compilation!!, (current Compilation) -> SourceAssemblySet(current))
        lock assemblies.Names {
            return assemblies.Names.Contains(assembly.Identity.GetDisplayName())
        }
    }

    // Unwraps a (non-generic-parameter) `System.Threading.Tasks.Task<T>` or
    // `System.Threading.Tasks.ValueTask<T>` return type to its awaited result
    // `T`, mirroring `CSharpToGSharpTranslator.PromoteAwaitedReturnIfTainted`'s
    // own unwrap so an interface method's `Task<T>`-declared signature is judged
    // on the SAME effective type an `async` implementation's return is. Any
    // other type (including the non-generic `Task`/`ValueTask`, and a
    // value-typed `Task<int>`, whose `T` is filtered out by the reference-type
    // eligibility check at the call site) is returned unchanged.
    private func UnwrapAwaitedType(returnType ITypeSymbol) ITypeSymbol {
        if returnType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named &&
            named.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T &&
            (named.Name == "Task" || named.Name == "ValueTask") &&
            named.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" {
            return named.TypeArguments[0]
        }
        return returnType
    }

    // A record's positional-parameter property has a declaring syntax
    // reference that IS the `ParameterSyntax` node itself (verified against
    // Roslyn's actual behavior), so the corresponding primary-constructor
    // `IParameterSymbol` — the symbol cs2gs's own primary-constructor mapping
    // promotes — is resolved by re-binding that same syntax node. Returns
    // `null` for an ordinary (non-positional) property.
    private func FindPositionalRecordParameter(compilation Compilation, property IPropertySymbol) IParameterSymbol? {
        for reference in property.DeclaringSyntaxReferences {
            if reference.GetSyntax() is ParameterSyntax parameterSyntax {
                let model = TranslationContext.GetEffectiveSemanticModel(compilation, parameterSyntax.SyntaxTree)
                if model.GetDeclaredSymbol(parameterSyntax) is IParameterSymbol parameterSymbol {
                    return parameterSymbol
                }
            }
        }
        return nil
    }

    // Every source-declared named type reachable from the compilation's
    // assembly, walking nested types too (mirrors
    // `CSharpToGSharpTranslator.EnumerateNamedTypes`, duplicated locally so
    // this analyzer stays a self-contained, independently testable unit).
    private func EnumerateSourceNamedTypes(compilation Compilation) sequence[INamedTypeSymbol] {
        for type in EnumerateNamespaceTypes(compilation.Assembly.GlobalNamespace) {
            yield type
        }
    }

    private func EnumerateNamespaceTypes(ns INamespaceSymbol) sequence[INamedTypeSymbol] {
        for type in ns.GetTypeMembers() {
            for typeOrNested in EnumerateTypeAndNested(type) {
                yield typeOrNested
            }
        }
        for nested in ns.GetNamespaceMembers() {
            for type in EnumerateNamespaceTypes(nested) {
                yield type
            }
        }
    }

    private func EnumerateTypeAndNested(type INamedTypeSymbol) sequence[INamedTypeSymbol] {
        yield type
        for nested in type.GetTypeMembers() {
            for nestedOrDeeper in EnumerateTypeAndNested(nested) {
                yield nestedOrDeeper
            }
        }
    }

    private func ApplyReturnValue(
        returnSymbol ISymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        transitive bool,
        $scope SourceScope = SourceScope.AllSources
    ) {
        // A nullable envelope is not evidence that its awaited result can be nil.
        if returnSymbol is IMethodSymbol{IsAsync: false} method && HasProjectedReturnResult(method) {
            if transitive {
                AddEdges(returnSymbol, value, model, tainted, edges, $scope, ScalarFlowPosition.AwaitedResult)
            }
            return
        }
        if value is RefExpressionSyntax reference {
            CollectRefStorageFlow(returnSymbol, reference.Expression, model, tainted, edges, scalarTupleEdges)
        } else if IsDirectlyNullable(value, model) {
            tainted.Add(returnSymbol!!)
        } else if transitive {
            CollectScalarValueFlow(returnSymbol, value, model, tainted, edges, scalarTupleEdges, $scope)
        }
    }

    private func CollectRefStorageFlow(
        target ISymbol?,
        value ExpressionSyntax,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)]
    ) {
        let storage = Unwrap(value, unwrapSuppressions: true)
        CollectScalarValueFlow(target, storage, model, tainted, edges, scalarTupleEdges)
        for source in ResolveSources(storage, model) {
            if !IsEligibleScalarTarget(source) {
                continue
            }
            if IsDeclaredNullablePosition(SymbolValueType(target)) {
                tainted.Add(source!!)
            }
            edges.Add((source!!, Canonical(target)!!))
        }
    }

    internal func IsRefStorageSymbol(symbol ISymbol?) bool -> symbol is ILocalSymbol{RefKind: not RefKind.None} ||
        symbol is IMethodSymbol{ReturnsByRef: true} or
        IMethodSymbol{ReturnsByRefReadonly: true} ||
        symbol is IPropertySymbol{ReturnsByRef: true} or
        IPropertySymbol{ReturnsByRefReadonly: true}

    internal func RefStorageDestination(reference RefExpressionSyntax, model SemanticModel) ISymbol? {
        var target ISymbol? = if reference.Parent is EqualsValueClauseSyntax{
            Parent: VariableDeclaratorSyntax declaration
        } {
            model.GetDeclaredSymbol(declaration)
        } else if reference.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax {
            model.GetEnclosingSymbol(reference.SpanStart)
        } else {
            default(ISymbol?)
        }
        if target is IMethodSymbol{AssociatedSymbol: IPropertySymbol property} {
            target = property
        }
        return if IsRefStorageSymbol(target) { Canonical(target) } else { default(ISymbol?) }
    }

    private func EnumerateReturnValues(arrow ExpressionSyntax?, body BlockSyntax?) sequence[ExpressionSyntax] {
        if arrow != nil {
            yield arrow
        }
        for statement in EnumerateOwnReturns(body) {
            if statement.Expression is {} value {
                yield value
            }
        }
    }

    private func EnumeratePropertyReturnValues(arrow ExpressionSyntax?, accessors AccessorListSyntax?) sequence[
        ExpressionSyntax
    ] {
        if arrow != nil {
            yield arrow
        }
        let getter = accessors?.Accessors.FirstOrDefault(
            (accessor AccessorDeclarationSyntax) -> accessor.IsKind(SyntaxKind.GetAccessorDeclaration)
        )
        if getter != nil {
            for value in EnumerateReturnValues(getter.ExpressionBody?.Expression, getter.Body) {
                yield value
            }
        }
    }

    // The `return` statements that belong to <paramref name="body"/> itself,
    // excluding those inside a nested lambda / local function (which have their
    // own return contract).
    private func EnumerateOwnReturns(body BlockSyntax?) sequence[ReturnStatementSyntax] {
        if body == nil {
            yield break
        }
        for descendant in body.DescendantNodes(
            (n SyntaxNode) -> !((n is LocalFunctionStatementSyntax || n is AnonymousFunctionExpressionSyntax))
        ) {
            if descendant is ReturnStatementSyntax statement {
                yield statement
            }
        }
    }

    private func EnumerateOwnYields(body BlockSyntax?) sequence[YieldStatementSyntax] {
        if body == nil {
            yield break
        }
        for descendant in body.DescendantNodes(
            (n SyntaxNode) -> !((n is LocalFunctionStatementSyntax || n is AnonymousFunctionExpressionSyntax))
        ) {
            if descendant is YieldStatementSyntax{Expression: not nil} statement &&
                statement.IsKind(SyntaxKind.YieldReturnStatement) {
                yield statement
            }
        }
    }

    // Adds transitive edges `target <- source` for every declaration symbol the
    // value expression reads (identifier/member) or the method it calls
    // (invocation), unwrapping the compositional forms `??`, `?:`, `(cast)`.
    // <paramref name="scope"/> selects which forwarding sources are followed
    // (see <see cref="SourceScope"/>). This is the interprocedural edge used for
    // property/indexer getters (issue #2167 / #914): a getter returning a
    // nullable-returning method call is promoted; a non-contract getter that
    // forwards a tainted field/local/param is promoted; but a getter that merely
    // FORWARDS another PROPERTY keeps its declared type and relies on the
    // translator's null-forgiveness `!!` pass (issue #1354 / #2157), preserving
    // the property contract.
    private func AddEdges(
        target ISymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        $scope SourceScope = SourceScope.AllSources,
        position ScalarFlowPosition = ScalarFlowPosition.Value
    ) {
        let pending = Queue[(Owner Compilation, Symbol ISymbol, AwaitDepth int32)]()
        for source in ResolveSourceFlows(value, model, $scope) {
            if position == ScalarFlowPosition.Value && (source.RootGuarded || source.RootNarrowed) {
                continue
            }
            pending.Enqueue(
                (
                    model.Compilation,
                    source.Symbol,
                    source.AwaitDepth + (if position == ScalarFlowPosition.AwaitedResult { 1 } else { 0 })
                )
            )
        }
        CollectSourceEdges(target, pending, tainted, edges)
    }

    private func ProjectedSourceType(source ISymbol, awaitDepth int32, tuplePath string = "") ITypeSymbol? {
        var type = if tuplePath.Length == 0 { SymbolDeclaredType(source) } else { TuplePositionType(source, tuplePath) }
        if awaitDepth < 0 {
            return nil
        }
        for var depth = 0; depth < awaitDepth; depth++ {
            if type is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} || !IsTaskLike(type) {
                return nil
            }
            type = UnwrapAwaitedType(type)
        }
        return type
    }

    private func ProjectedSourceTypeIsNullable(source ISymbol, awaitDepth int32, tuplePath string = "") bool ->
    ProjectedSourceType(source, awaitDepth, tuplePath) is {IsReferenceType: true} type &&
        IsDeclaredNullablePosition(type)

    private func CollectSourceEdges(
        target ISymbol?,
        pending Queue[(Owner Compilation, Symbol ISymbol, AwaitDepth int32)],
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)]
    ) {
        let visited = Dictionary[ISymbol, HashSet[int32]](SymbolEqualityComparer.Default)
        while pending.Count != 0 {
            let (owner, source, depth) = pending.Dequeue()
            if !visited.TryGetValue(source, out var depths) {
                depths = HashSet[int32]()
                visited.Add(source, depths)
            }
            if !depths.Add(depth) {
                continue
            }
            if depth == 0 {
                if source is IMethodSymbol method {
                    if target != nil && ReturnContractIsNullable(owner, method) {
                        tainted.Add(target)
                    }
                    // A method's taint denotes its logical result (or yielded element for
                    // an iterator), not the returned envelope.
                    if HasProjectedReturnResult(method) || IsSourceIteratorEnvelope(owner, method) {
                        continue
                    }
                }
                if target != nil {
                    edges.Add((target, CanonicalNonNull(source)))
                }
                continue
            }
            if ProjectedSourceType(source, depth) == nil {
                continue
            }
            if ProjectedSourceTypeIsNullable(source, depth) && target != nil {
                tainted.Add(target)
            }
            if TryGetSourceMember(owner, source, out var sourceOwner, out var declaration) {
                let signature = RemapMemberOwner(sourceOwner, source) ?? declaration
                if ProjectedSourceTypeIsNullable(signature!!, depth) && target != nil {
                    tainted.Add(target)
                }
                if target != nil &&
                    ReturnSourceIsNullable(
                        sourceOwner!!,
                        signature!!,
                        ReturnContracts.GetValue(sourceOwner!!, ComputeReturnContracts),
                        awaitDepth: depth
                    ) {
                    tainted.Add(target)
                }
            }
            if depth == 1 && source is IMethodSymbol returning && HasProjectedReturnResult(returning) {
                let emitted = if sourceOwner != nil {
                    RemapMemberOwner(sourceOwner, returning) ?? declaration
                } else {
                    returning
                }
                if target != nil && IsEligibleTupleLeaf(SymbolValueType(emitted)) {
                    edges.Add((target, CanonicalNonNull(returning)))
                }
                continue
            }
            if sourceOwner != nil && declaration != nil {
                let graph = ReturnContracts.GetValue(sourceOwner, ComputeReturnContracts)
                if graph.Nodes.TryGetValue(declaration, out var storage) {
                    for incoming in storage.Sources {
                        let projectedDepth = depth + incoming.AwaitDepth
                        if projectedDepth >= 0 {
                            pending.Enqueue((incoming.Owner, incoming.Symbol, projectedDepth))
                        }
                    }
                }
            }
        }
    }

    // Issue #2490: a scalar declaration/return/parameter can receive one
    // independently-tainted leaf from the tuple graph introduced for #2469.
    // Preserve the scalar expression-shape rules used by ResolveSources while
    // recording tuple-member reads as element-path edges instead of collapsing
    // them to the synthesized ValueTuple field symbol.
    private func CollectScalarValueFlow(
        target ISymbol?,
        value ExpressionSyntax?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        $scope SourceScope = SourceScope.AllSources,
        readConversion bool = true,
        visitedArrayWrites HashSet[List[ExpressionSyntax]]? = nil
    ) {
        if !IsEligibleScalarTarget(target) {
            return
        }
        // Issue #2504/#2496: assigning or returning a lambda/method group moves
        // the callable object, not the value produced by invoking it. Its result
        // taint is wired separately to the converted named delegate's Invoke
        // contract; it must never make the delegate envelope itself nullable.
        if IsCallableValueExpression(value, model) {
            return
        }
        if readConversion && GetResultConversion(value, model) is IConversionOperation conversion {
            CollectScalarValueFlow(
                target,
                conversion,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                $scope,
                visitedArrayWrites
            )
            return
        }
        if value is AwaitExpressionSyntax awaited {
            AddEdges(
                target,
                UnwrapConfigureAwait(awaited.Expression, model),
                model,
                tainted,
                edges,
                $scope,
                ScalarFlowPosition.AwaitedResult
            )
            return
        }
        if TryGetSynchronousAwaiterTarget(value, model, out var awaitedTask) {
            AddEdges(target, awaitedTask, model, tainted, edges, $scope, ScalarFlowPosition.AwaitedResult)
            return
        }
        if IsDirectlyNullable(value, model, readConversion: false) {
            tainted.Add(target!!)
            return
        }
        switch value {
            case parenthesized is ParenthesizedExpressionSyntax {
                CollectScalarValueFlow(
                    target,
                    parenthesized.Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                return
            }
            case checkedExpression is CheckedExpressionSyntax {
                CollectScalarValueFlow(
                    target,
                    checkedExpression.Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                return
            }
            case awaitExpression is AwaitExpressionSyntax {
                CollectScalarValueFlow(
                    target,
                    awaitExpression.Expression,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                return
            }
            case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                return
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                CollectScalarValueFlow(
                    target,
                    coalesce.Right,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                return
            }
            case conditional is ConditionalExpressionSyntax {
                CollectScalarValueFlow(
                    target,
                    conditional.WhenTrue,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                CollectScalarValueFlow(
                    target,
                    conditional.WhenFalse,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites: visitedArrayWrites
                )
                return
            }
            case switchExpression is SwitchExpressionSyntax {
                for arm in switchExpression.Arms {
                    CollectScalarValueFlow(
                        target,
                        arm.Expression,
                        model,
                        tainted,
                        edges,
                        scalarTupleEdges,
                        $scope,
                        visitedArrayWrites: visitedArrayWrites
                    )
                }
                return
            }
        }
        // Issue #3802: a `[return: NotNullIfNotNull(nameof(p))]` call FORWARDS
        // its named argument's nullability — it is exactly as nullable as `p`
        // is. Recording that as an EDGE rather than a verdict is what keeps
        // cs2gs and gsc agreeing: if the fixpoint later promotes the argument's
        // own declaration to `T?` (which is invisible to the syntactic
        // judgement in `IsDirectlyNullable`, since oblivious C# annotates
        // nothing), the target is promoted with it, exactly as gsc will refuse
        // to narrow a call whose argument it sees as `T?`.
        if ConditionalNotNullPostcondition.TryGetForwardedArgument(
            value!!,
            func(node ExpressionSyntax) ISymbol? {
                return model.GetSymbolInfo(node).Symbol
            },
            out var forwarded
        ) {
            CollectScalarValueFlow(
                target,
                forwarded,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                $scope,
                visitedArrayWrites: visitedArrayWrites
            )
            return
        }
        if $scope != SourceScope.CallsOnly &&
            value is ElementAccessExpressionSyntax access &&
            !IsNullGuardDominatedRead(access, model) {
            let (owner, depth) = RefArrayStorage(access, model)
            if owner != nil &&
                RefArraySources
                    .GetValue(model.Compilation, BuildRefArraySources)
                    .Writes
                    .TryGetValue(owner, out var positions) &&
                positions.TryGetValue(depth, out var writes) {
                let visited = visitedArrayWrites ?? HashSet[List[ExpressionSyntax]]()
                if visited.Add(writes) {
                    for written in writes {
                        CollectScalarValueFlow(
                            target,
                            written,
                            TranslationContext.GetEffectiveSemanticModel(model.Compilation, written.SyntaxTree),
                            tainted,
                            edges,
                            scalarTupleEdges,
                            $scope,
                            visitedArrayWrites: visited
                        )
                    }
                }
            }
        }
        if $scope != SourceScope.CallsOnly && TryResolveTupleElementSource(value, model, out var tupleSource) {
            if target != nil {
                scalarTupleEdges.Add((target, tupleSource))
            }
            return
        }
        AddEdges(target, value, model, tainted, edges, $scope)
    }

    private func CollectScalarValueFlow(
        target ISymbol?,
        value IOperation?,
        model SemanticModel,
        tainted HashSet[ISymbol],
        edges List[(Target ISymbol, Source ISymbol)],
        scalarTupleEdges List[(Target ISymbol, Source TupleElementKey)],
        $scope SourceScope,
        visitedArrayWrites HashSet[List[ExpressionSyntax]]? = nil
    ) {
        if value is IConversionOperation conversion {
            if IsDirectlyNullable(conversion, model, respectNullGuards: false) {
                tainted.Add(target!!)
                return
            }
            if CanForwardCastOperandNullability(conversion) {
                CollectScalarValueFlow(
                    target,
                    conversion.Operand,
                    model,
                    tainted,
                    edges,
                    scalarTupleEdges,
                    $scope,
                    visitedArrayWrites
                )
            }
            if conversion.OperatorMethod != nil &&
                !IsNonNullableValueType(
                    TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                CollectConversionResultFlow(target, conversion.OperatorMethod!!, tainted, edges)
            }
        } else if value?.Syntax is ExpressionSyntax expression {
            CollectScalarValueFlow(
                target,
                expression,
                model,
                tainted,
                edges,
                scalarTupleEdges,
                $scope,
                readConversion: false,
                visitedArrayWrites: visitedArrayWrites
            )
        }
    }

    private func IsCallableValueExpression(expression ExpressionSyntax?, model SemanticModel) bool {
        var expression = expression
        while expression is ParenthesizedExpressionSyntax parenthesized {
            expression = parenthesized.Expression
        }
        return expression is AnonymousFunctionExpressionSyntax || !model.GetMemberGroup(expression!!).IsDefaultOrEmpty
    }

    private func ResolveSources(
        expression ExpressionSyntax?,
        model SemanticModel,
        $scope SourceScope = SourceScope.AllSources,
        respectNullGuards bool = false,
        readConversion bool = true,
        resultType ITypeSymbol? = nil
    ) sequence[ISymbol?] {
        for source in ResolveSourceFlows(expression, model, $scope, respectNullGuards, readConversion, resultType) {
            if !source.RootGuarded && !source.RootNarrowed {
                yield Canonical(source.Symbol)
            }
        }
    }

    private func ResolveSourceFlows(
        expression ExpressionSyntax?,
        model SemanticModel,
        $scope SourceScope = SourceScope.AllSources,
        respectNullGuards bool = false,
        readConversion bool = true,
        resultType ITypeSymbol? = nil
    ) sequence[(Symbol ISymbol, AwaitDepth int32, RootGuarded bool, RootNarrowed bool)] {
        if GetContextualOperator(expression, model, resultType) is IMethodSymbol contextualOperator {
            if CanForwardConversionOperandNullability(
                resultType,
                TranslationContext.GetRawCSharpExpressionType(model, expression!!, RawRoslynTypeReason.PrePassAnalysis),
                contextualOperator
            ) {
                for source in ResolveSourceFlows(expression, model, $scope, respectNullGuards, readConversion: false) {
                    yield source
                }
            }
            if !IsNonNullableValueType(resultType) {
                yield (contextualOperator, 0, false, false)
            }
            yield break
        }
        if readConversion && GetResultConversion(expression, model) is IConversionOperation conversion {
            for source in ResolveSourceFlows(conversion, model, $scope, respectNullGuards) {
                yield source
            }
            yield break
        }
        if respectNullGuards && IsNullGuardDominatedRead(expression, model) {
            yield break
        }
        switch expression {
            case nil {
                yield break
            }
            case paren is ParenthesizedExpressionSyntax {
                for source in ResolveSourceFlows(paren.Expression, model, $scope, respectNullGuards) {
                    yield source
                }
            }
            case checkedExpression is CheckedExpressionSyntax {
                for source in ResolveSourceFlows(checkedExpression.Expression, model, $scope, respectNullGuards) {
                    yield source
                }
            }
            case awaitExpression is AwaitExpressionSyntax {
                for source in ResolveSourceFlows(
                    UnwrapConfigureAwait(awaitExpression.Expression, model),
                    model,
                    $scope,
                    respectNullGuards
                ) {
                    yield (source.Symbol, source.AwaitDepth + 1, false, false)
                }
            }
            case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                for source in ResolveSourceFlows(suppress.Operand, model, $scope, respectNullGuards) {
                    yield (source.Symbol, source.AwaitDepth, source.RootGuarded, true)
                }
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                for source in ResolveSourceFlows(coalesce.Left, model, $scope, respectNullGuards) {
                    yield (source.Symbol, source.AwaitDepth, true, source.RootNarrowed)
                }
                for source in ResolveSourceFlows(coalesce.Right, model, $scope, respectNullGuards) {
                    yield source
                }
            }
            case ternary is ConditionalExpressionSyntax {
                for source in ResolveSourceFlows(ternary.WhenTrue, model, $scope, respectNullGuards).Concat(
                    ResolveSourceFlows(ternary.WhenFalse, model, $scope, respectNullGuards)
                ) {
                    yield source
                }
            }
            case switchExpression is SwitchExpressionSyntax {
                for arm in switchExpression.Arms {
                    for source in ResolveSourceFlows(arm.Expression, model, $scope, respectNullGuards) {
                        yield source
                    }
                }
            }
            case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                SyntaxKind.SimpleAssignmentExpression
            ) {
                for source in ResolveSourceFlows(assignment.Left, model, $scope) {
                    yield source
                }
            }
            case invocation is InvocationExpressionSyntax {
                if TryGetSynchronousAwaiterTarget(invocation, model, out var awaitedTask) {
                    for source in ResolveSourceFlows(awaitedTask, model, $scope, respectNullGuards) {
                        yield (source.Symbol, source.AwaitDepth + 1, false, false)
                    }
                } else if model.GetSymbolInfo(invocation).Symbol is IMethodSymbol called && !called.ReturnsVoid {
                    yield (called, 0, false, false)
                }
            }
            case access is ElementAccessExpressionSyntax when
            $scope != SourceScope.CallsOnly &&
                $scope != SourceScope.CallsAndNonPropertyDeclarations &&
                model.GetSymbolInfo(access).Symbol is IPropertySymbol property {
                yield (property, 0, false, false)
            }
            case access is ElementAccessExpressionSyntax when $scope != SourceScope.CallsOnly {
                let (owner, depth) = RefArrayStorage(access, model)
                if owner != nil &&
                    RefArraySources
                        .GetValue(model.Compilation, BuildRefArraySources)
                        .Sources
                        .TryGetValue(owner, out var positions) &&
                    positions.TryGetValue(depth, out var sources) {
                    for source in sources {
                        yield (source, 0, false, false)
                    }
                }
                if owner != nil &&
                    RefArraySources
                        .GetValue(model.Compilation, BuildRefArraySources)
                        .Outputs
                        .TryGetValue(owner, out var outputPositions) &&
                    outputPositions.TryGetValue(depth, out var outputs) {
                    for output in outputs {
                        yield (output, 0, false, false)
                    }
                }
            }
            case IdentifierNameSyntax, MemberAccessExpressionSyntax {
                if $scope == SourceScope.CallsOnly {
                    yield break
                }
                let symbol ISymbol? = model.GetSymbolInfo(expression!!).Symbol
                if symbol == nil {
                    break
                }
                // A NON-CONTRACT getter follows field/local/param forwarding but
                // never PROPERTY forwarding (that would regress the #1354 /
                // #2167 property-contract guardrail).
                if $scope == SourceScope.CallsAndNonPropertyDeclarations && symbol is IPropertySymbol {
                    yield break
                }
                if IsValueDeclarationSymbol(symbol) || symbol is IMethodSymbol {
                    yield (symbol, 0, false, false)
                }
            }
        }
    }

    private func ResolveSourceFlows(
        value IOperation?,
        model SemanticModel,
        $scope SourceScope,
        respectNullGuards bool
    ) sequence[(Symbol ISymbol, AwaitDepth int32, RootGuarded bool, RootNarrowed bool)] {
        if value is IConversionOperation conversion {
            if CanForwardCastOperandNullability(conversion) {
                for source in ResolveSourceFlows(conversion.Operand, model, $scope, respectNullGuards) {
                    yield source
                }
            }
            if conversion.OperatorMethod is {} method &&
                !IsNonNullableValueType(
                    TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                yield (method, 0, false, false)
            }
        } else if value?.Syntax is ExpressionSyntax expression {
            for source in ResolveSourceFlows(expression, model, $scope, respectNullGuards, readConversion: false) {
                yield source
            }
        }
    }

    // Taints the declaration symbol an lvalue-ish expression binds to (the
    // receiver of a null-check / null-assignment / `?.`).
    // Oblivious taint must not seed explicitly annotated (#nullable enable) declarations.
    private func TaintTarget(expression ExpressionSyntax, model SemanticModel, tainted HashSet[ISymbol]) {
        let symbol ISymbol? = ResolveAssignable(expression, model)
        if symbol != nil && NullabilityImportAdapter.IsDeclaredOblivious(SymbolValueType(symbol)) {
            tainted.Add(symbol)
        }
    }

    // Resolves the field/property/parameter/local a reference expression binds
    // to (canonicalized), or null when the expression is not a simple binding to
    // one of those (e.g. an element access, a method group, a `this`).
    // Issue #3501 / #5585: true when a local, parameter, or source readonly
    // instance field has an unchanged value under an enclosing null guard.
    // Fields require the current class instance; properties and other receivers remain unproven.
    // An enclosing syntactic null-check guard proves non-null at this
    // exact use — either a surrounding `if (x != null) { …use… }` /
    // `if (x == null) {…} else { …use… }` branch (and the ternary forms), or a
    // PRECEDING early-exit guard in an enclosing block
    // (`if (x is null) { continue/return/break/throw; } …use…`). Mirrors the
    // translator-side `IsDominatedByNullCheckGuard` walk, extended with the
    // early-exit form, so a guarded read does not forward nil through argument edges.
    // This semantic proof does not imply surviving G# member narrowing.
    internal func IsNullGuardDominatedRead(value ExpressionSyntax?, model SemanticModel) bool ->
    NullGuardDominatingRead(value, model) != nil

    internal func NullGuardDominatingRead(
        value ExpressionSyntax?,
        model SemanticModel,
        activeSwitchLabel((SwitchSectionSyntax) -> SwitchLabelSyntax?)? = nil,
        includeConditionalValueTests bool = false
    ) ExpressionSyntax? {
        var stripped ExpressionSyntax? = value
        while stripped is ParenthesizedExpressionSyntax paren {
            stripped = paren.Expression
        }
        if stripped == nil {
            return nil
        }
        let symbol ISymbol? = model.GetSymbolInfo(stripped).Symbol
        let readonlyField = symbol is IFieldSymbol{
            IsReadOnly: true,
            IsStatic: false,
            ContainingType: {IsReferenceType: true}
        } field &&
            field.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> model.Compilation.ContainsSyntaxTree(reference.SyntaxTree)
            ) &&
            !MayHaveOverlappingFields(field.ContainingType) &&
            CSharpToGSharpTranslator.IsUnqualifiedOrThisQualifiedFieldRead(stripped)
        if !readonlyField &&
            (!(stripped is IdentifierNameSyntax) || (!(symbol is ILocalSymbol) && !(symbol is IParameterSymbol))) {
            return nil
        }
        for var node SyntaxNode? = stripped; node != nil; node = node!!.Parent {
            switch node.Parent {
                case binary is BinaryExpressionSyntax when node == binary.Right &&
                    (binary.IsKind(SyntaxKind.LogicalAndExpression) || binary.IsKind(SyntaxKind.LogicalOrExpression)) &&
                    IsBuiltInBooleanOperation(binary, model) &&
                    NullTestOf(
                        binary.Left,
                        symbol,
                        model,
                        whenTrueIsNull: binary.IsKind(SyntaxKind.LogicalOrExpression),
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(binary.Left, node, stripped, symbol, model) {
                    return guardTest
                }
                case elseClause is ElseClauseSyntax when elseClause.Parent is IfStatementSyntax elseIf &&
                    node == elseClause.Statement &&
                    NullTestOf(
                        elseIf.Condition,
                        symbol,
                        model,
                        whenTrueIsNull: true,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(elseIf.Condition, node, stripped, symbol, model) {
                    return guardTest
                }
                case ifStatement is IfStatementSyntax when node == ifStatement.Statement &&
                    NullTestOf(
                        ifStatement.Condition,
                        symbol,
                        model,
                        whenTrueIsNull: false,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(ifStatement.Condition, node, stripped, symbol, model) {
                    return guardTest
                }
                case ternary is ConditionalExpressionSyntax when
                (node == ternary.WhenFalse || node == ternary.WhenTrue) &&
                    NullTestOf(
                        ternary.Condition,
                        symbol,
                        model,
                        whenTrueIsNull: node == ternary.WhenFalse,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(ternary.Condition, node, stripped, symbol, model) {
                    return guardTest
                }
                case whileStatement is WhileStatementSyntax when node == whileStatement.Statement &&
                    NullTestOf(
                        whileStatement.Condition,
                        symbol,
                        model,
                        whenTrueIsNull: false,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(whileStatement.Condition, node, stripped, symbol, model) {
                    return guardTest
                }
                case forStatement is ForStatementSyntax when node == forStatement.Statement &&
                    forStatement.Condition is {} forCondition &&
                    NullTestOf(
                        forCondition,
                        symbol,
                        model,
                        whenTrueIsNull: false,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(forCondition, node, stripped, symbol, model) {
                    return guardTest
                }
                case arm is SwitchExpressionArmSyntax when node == arm.Expression &&
                    arm.WhenClause is {} whenClause &&
                    NullTestOf(
                        whenClause.Condition,
                        symbol,
                        model,
                        whenTrueIsNull: false,
                        includeConditionalValueTests: includeConditionalValueTests
                    ) is {} guardTest &&
                    GuardValueRemainsUnchanged(whenClause.Condition, node, stripped, symbol, model) {
                    return guardTest
                }
                case section is SwitchSectionSyntax when node is StatementSyntax &&
                    !(section.Parent is SwitchStatementSyntax switchStmt && HasGotoIntoSwitchSection(switchStmt)) {
                    let activeLabel = if activeSwitchLabel != nil {
                        activeSwitchLabel(section)
                    } else if section.Labels.Count == 1 {
                        section.Labels[0]
                    } else {
                        default(SwitchLabelSyntax?)
                    }
                    if activeLabel is CasePatternSwitchLabelSyntax{WhenClause: {} whenClause} &&
                        NullTestOf(
                            whenClause.Condition,
                            symbol,
                            model,
                            whenTrueIsNull: false,
                            includeConditionalValueTests: includeConditionalValueTests
                        ) is {} guardTest &&
                        GuardValueRemainsUnchanged(whenClause.Condition, section, stripped, symbol, model) {
                        return guardTest
                    }
                }
            }
            // A preceding sibling `if (x == null) <always-exits>` in an
            // enclosing block proves non-null for everything after it.
            if node is StatementSyntax statement && node.Parent is BlockSyntax block {
                let index = block.Statements.IndexOf(statement)
                for var i = 0; i < index; i++ {
                    if block.Statements[i] is IfStatementSyntax guard_ &&
                        guard_.Else == nil &&
                        NullTestOf(
                            guard_.Condition,
                            symbol,
                            model,
                            whenTrueIsNull: true,
                            includeConditionalValueTests: includeConditionalValueTests
                        ) is {} guardTest &&
                        AlwaysExits(guard_.Statement) &&
                        GuardValueRemainsUnchanged(guard_, block, stripped, symbol, model) {
                        return guardTest
                    }
                }
            }
            if node is AccessorDeclarationSyntax ||
                node is BaseMethodDeclarationSyntax ||
                node is LocalFunctionStatementSyntax ||
                node is AnonymousFunctionExpressionSyntax ||
                node is ArrowExpressionClauseSyntax {
                break
            }
        }
        return nil
    }

    // Explicit or unresolved layout cannot prove that readonly storage is separate.
    internal func MayHaveOverlappingFields(type INamedTypeSymbol?) bool -> type == nil ||
        type
            .GetAttributes()
            .Any(
                (attribute AttributeData) -> attribute.AttributeClass == nil ||
                    attribute.AttributeClass?.TypeKind == TypeKind.Error ||
                    (
                        attribute
                            .AttributeClass
                            ?.ToDisplayString() == "System.Runtime.InteropServices.StructLayoutAttribute" &&
                            (
                                attribute.ConstructorArguments.Length != 1 ||
                                    attribute.ConstructorArguments[0].Value is not int32 layout ||
                                    (
                                        layout != int32(System.Runtime.InteropServices.LayoutKind.Auto) &&
                                            layout != int32(System.Runtime.InteropServices.LayoutKind.Sequential)
                                    )
                            )
                    )
            )

    private func IsNullGuardDominatedExpression(value ExpressionSyntax, model SemanticModel) bool {
        var stripped = value
        while stripped is ParenthesizedExpressionSyntax parentheses {
            stripped = parentheses.Expression
        }
        if stripped is not MemberAccessExpressionSyntax member ||
            model.GetSymbolInfo(member).Symbol is not IPropertySymbol{SetMethod: nil} property ||
            !IsSourceGetOnlyAutoProperty(property) {
            return false
        }
        for var node SyntaxNode? = value; node != nil; node = node!!.Parent {
            if node.Parent is ConditionalExpressionSyntax conditional &&
                node == conditional.WhenTrue &&
                IsNullTestOfExpression(conditional.Condition, member) &&
                MemberReceiverRemainsUnchanged(member, conditional.Condition, conditional.WhenTrue, model) {
                return true
            }
        }
        return false
    }

    private func IsSourceGetOnlyAutoProperty(property IPropertySymbol) bool {
        let declarations = property.DeclaringSyntaxReferences
        if declarations.IsDefaultOrEmpty ||
            property.IsAbstract ||
            property.IsVirtual ||
            property.IsOverride ||
            property.ContainingType.TypeKind == TypeKind.Interface {
            return false
        }
        for reference in declarations {
            if reference.GetSyntax() is not PropertyDeclarationSyntax declaration ||
                declaration.AccessorList is not{} accessorList ||
                accessorList.Accessors.Count != 1 {
                return false
            }
            let getter = accessorList.Accessors[0]
            if !getter.IsKind(SyntaxKind.GetAccessorDeclaration) ||
                getter.Body != nil ||
                getter.ExpressionBody != nil ||
                !getter.SemicolonToken.IsKind(SyntaxKind.SemicolonToken) {
                return false
            }
        }
        return true
    }

    private func MemberReceiverRemainsUnchanged(
        value MemberAccessExpressionSyntax,
        $guard ExpressionSyntax,
        region ExpressionSyntax,
        model SemanticModel
    ) bool {
        var receiver = value.Expression
        while receiver is ParenthesizedExpressionSyntax parentheses {
            receiver = parentheses.Expression
        }
        return receiver is IdentifierNameSyntax identifier &&
            model.GetSymbolInfo(identifier).Symbol is ISymbol symbol &&
            (symbol is ILocalSymbol || symbol is IParameterSymbol) &&
            GuardValueRemainsUnchanged($guard, region, identifier, symbol, model)
    }

    private func IsNullTestOfExpression(condition ExpressionSyntax, value ExpressionSyntax) bool {
        var condition = condition
        var value = value
        while condition is ParenthesizedExpressionSyntax conditionParentheses {
            condition = conditionParentheses.Expression
        }
        while value is ParenthesizedExpressionSyntax valueParentheses {
            value = valueParentheses.Expression
        }
        if condition is BinaryExpressionSyntax conjunction && conjunction.IsKind(SyntaxKind.LogicalAndExpression) {
            return IsNullTestOfExpression(conjunction.Left, value) || IsNullTestOfExpression(conjunction.Right, value)
        }
        return condition is BinaryExpressionSyntax comparison &&
            comparison.IsKind(SyntaxKind.NotEqualsExpression) &&
            (
                (
                    SyntaxFactory.AreEquivalent(comparison.Left, value) &&
                        comparison.Right.IsKind(SyntaxKind.NullLiteralExpression)
                ) ||
                    (
                        SyntaxFactory.AreEquivalent(comparison.Right, value) &&
                            comparison.Left.IsKind(SyntaxKind.NullLiteralExpression)
                    )
            )
    }

    private func GuardValueRemainsUnchanged(
        $guard SyntaxNode,
        region SyntaxNode,
        use ExpressionSyntax,
        symbol ISymbol?,
        model SemanticModel
    ) bool {
        let Descend = func(node SyntaxNode) bool {
            return !((node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax))
        }
        let Writes = func(node SyntaxNode) bool {
            return CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, symbol, model)
        }
        let declaration SyntaxNode? = symbol!!.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
        var scope_ SyntaxNode? = declaration
            ?.Ancestors()
            .FirstOrDefault(
                (node SyntaxNode) -> node is AccessorDeclarationSyntax ||
                    node is BaseMethodDeclarationSyntax ||
                    node is LocalFunctionStatementSyntax ||
                    node is AnonymousFunctionExpressionSyntax ||
                    node is CompilationUnitSyntax
            )
        // ponytail: lexical freshness cannot prove unstructured control flow.
        // Retain nullable storage until a CFG-based proof can cover jumps.
        let useScope SyntaxNode? = use
            .Ancestors()
            .FirstOrDefault(
                (node SyntaxNode) -> node is AccessorDeclarationSyntax ||
                    node is BaseMethodDeclarationSyntax ||
                    node is LocalFunctionStatementSyntax ||
                    node is AnonymousFunctionExpressionSyntax ||
                    node is CompilationUnitSyntax
            )
        if symbol is IFieldSymbol {
            scope_ = useScope
        }
        if scope_ == nil {
            return false
        }
        if useScope == nil ||
            useScope
                .DescendantNodes((node SyntaxNode) -> object.ReferenceEquals(node, useScope) || Descend(node))
                .OfType[GotoStatementSyntax]()
                .Any() {
            return false
        }
        if !object.ReferenceEquals(scope_, useScope) &&
            scope_.DescendantNodes().Any((node SyntaxNode) -> !useScope.Span.Contains(node.Span) && Writes(node)) {
            return false
        }
        // Writable captures and escaped references are not stable smart-cast
        // values. Without an interprocedural proof, never trust their storage.
        if scope_
            .DescendantNodes()
            .Any(
                (node SyntaxNode) -> (
                    (node is RefExpressionSyntax || node is ArgumentSyntax || node is InvocationExpressionSyntax) &&
                        Writes(node)
                ) ||
                    (
                        (node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax) &&
                            node.DescendantNodes().Any(Writes)
                    )
            ) {
            return false
        }
        if $guard.DescendantNodesAndSelf(Descend).Any(Writes) ||
            region
                .DescendantNodesAndSelf(Descend)
                .Any(
                    (node SyntaxNode) -> node.SpanStart >= $guard.Span.End &&
                        node.SpanStart < use.SpanStart &&
                        Writes(node)
                ) {
            return false
        }
        for var node SyntaxNode? = use.Parent; node != nil; node = node!!.Parent {
            if node is SwitchSectionSyntax section &&
                !section.Span.Contains($guard.Span) &&
                section.Labels.Any((label SwitchLabelSyntax) -> label is DefaultSwitchLabelSyntax) &&
                section.Parent is SwitchStatementSyntax switchStatement &&
                switchStatement.Sections.Any(
                    (later SwitchSectionSyntax) -> later.SpanStart > section.SpanStart &&
                        later.Labels.Any((label SwitchLabelSyntax) -> label.DescendantNodes(Descend).Any(Writes))
                ) {
                return false
            }
            if (
                node is WhileStatementSyntax ||
                    node is DoStatementSyntax ||
                    node is ForStatementSyntax ||
                    node is ForEachStatementSyntax ||
                    node is ForEachVariableStatementSyntax
            ) &&
                !node.Span.Contains($guard.Span) &&
                node.DescendantNodes(Descend).Any(Writes) {
                return false
            }
            if node is AccessorDeclarationSyntax ||
                node is BaseMethodDeclarationSyntax ||
                node is LocalFunctionStatementSyntax ||
                node is AnonymousFunctionExpressionSyntax {
                break
            }
        }
        return true
    }

    private func AlwaysExits(statement StatementSyntax) bool -> switch statement {
        case _ is ReturnStatementSyntax or
            _ is ContinueStatementSyntax or
            _ is BreakStatementSyntax or
            _ is ThrowStatementSyntax: true
        case block is BlockSyntax: block.Statements.Count > 0 && AlwaysExits(block.Statements[^1])
        default: false
    }

    private func IsBuiltInBooleanOperation(expression BinaryExpressionSyntax, model SemanticModel) bool ->
    model.GetOperation(expression) is IBinaryOperation{OperatorMethod: nil} binaryOp &&
        TranslationContext.GetRawCSharpOpType(binaryOp, RawRoslynTypeReason.PrePassAnalysis)?.SpecialType ==
    SpecialType.System_Boolean

    internal func IsPossibleStringNullGuard(invocation InvocationExpressionSyntax) bool {
        if invocation.ArgumentList.Arguments.Count != 1 {
            return false
        }
        let name = switch invocation.Expression {
            case identifier is IdentifierNameSyntax: identifier.Identifier.ValueText
            case member is MemberAccessExpressionSyntax: member.Name.Identifier.ValueText
            default: ""
        }
        return name == "IsNullOrEmpty" || name == "IsNullOrWhiteSpace"
    }

    internal func TryGetBuiltInStringNullGuardArgument(
        invocation InvocationExpressionSyntax,
        model SemanticModel
    ) ExpressionSyntax? {
        if !IsPossibleStringNullGuard(invocation) ||
            model.GetOperation(invocation) is not IInvocationOperation operation ||
            !operation.TargetMethod.IsStatic ||
            operation.TargetMethod.ContainingType.SpecialType != SpecialType.System_String ||
            operation.Arguments.Length != 1 ||
            operation.Arguments[0].Value.Syntax is not ExpressionSyntax value ||
            TranslationContext
                .GetRawCSharpExpressionType(model, value, RawRoslynTypeReason.PrePassAnalysis)
                ?.SpecialType != SpecialType.System_String {
            return nil
        }
        return value
    }

    internal func IsBuiltInStringNullGuard(
        invocation InvocationExpressionSyntax,
        symbol ISymbol?,
        model SemanticModel
    ) bool ->
    symbol != nil &&
        TryGetBuiltInStringNullGuardArgument(invocation, model) is {} value &&
        (symbol is not IFieldSymbol || CSharpToGSharpTranslator.IsUnqualifiedOrThisQualifiedFieldRead(value)) &&
        SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(value).Symbol, symbol)

    private func HasGotoIntoSwitchSection(switchStatement SwitchStatementSyntax) bool -> switchStatement
        .DescendantNodes()
        .OfType[GotoStatementSyntax]()
        .Any(
            (jump GotoStatementSyntax) -> (
                jump.IsKind(SyntaxKind.GotoCaseStatement) || jump.IsKind(SyntaxKind.GotoDefaultStatement)
            ) &&
                jump.Ancestors().OfType[SwitchStatementSyntax]().First() == switchStatement
        )

    // The opposite branch proves non-null; a rejecting branch can also include empty strings.
    private func NullTestOf(
        condition ExpressionSyntax,
        symbol ISymbol?,
        model SemanticModel,
        whenTrueIsNull bool,
        includeConditionalValueTests bool = false
    ) ExpressionSyntax? {
        var condition = condition
        while condition is ParenthesizedExpressionSyntax paren {
            condition = paren.Expression
        }
        let IsSymbolIdentifier = func(expression ExpressionSyntax, symbol ISymbol?) bool {
            var expression = expression
            while expression is ParenthesizedExpressionSyntax inner {
                expression = inner.Expression
            }
            if symbol is IFieldSymbol {
                return CSharpToGSharpTranslator.IsUnqualifiedOrThisQualifiedFieldRead(expression) &&
                    SymbolEqualityComparer.Default.Equals(model.GetSymbolInfo(expression).Symbol, symbol)
            }
            return expression is IdentifierNameSyntax id &&
                string.Equals(id.Identifier.ValueText, symbol!!.Name, StringComparison.Ordinal)
        }
        let IsSymbolConditionalAccess = func(expression ExpressionSyntax, symbol ISymbol?) bool {
            var expression = expression
            while expression is ParenthesizedExpressionSyntax inner {
                expression = inner.Expression
            }
            if expression is not ConditionalAccessExpressionSyntax access {
                return false
            }
            var root ExpressionSyntax = access.Expression
            while true {
                while root is ParenthesizedExpressionSyntax inner {
                    root = inner.Expression
                }
                if root is ConditionalAccessExpressionSyntax nested {
                    root = nested.Expression
                    continue
                }
                break
            }
            return IsSymbolIdentifier(root, symbol)
        }
        let IsNullLiteral = func(expression ExpressionSyntax) bool {
            return expression is LiteralExpressionSyntax literal && literal.IsKind(SyntaxKind.NullLiteralExpression)
        }
        let IsBooleanLiteral = func(expression ExpressionSyntax) bool {
            var expression = expression
            while expression is ParenthesizedExpressionSyntax inner {
                expression = inner.Expression
            }
            return expression is LiteralExpressionSyntax literal &&
                (literal.IsKind(SyntaxKind.TrueLiteralExpression) || literal.IsKind(SyntaxKind.FalseLiteralExpression))
        }
        let IsBooleanConditionalAccess = func(expression ExpressionSyntax, symbol ISymbol?) bool {
            if !IsSymbolConditionalAccess(expression, symbol) {
                return false
            }
            var accessType = TranslationContext.GetRawCSharpExpressionType(
                model,
                expression,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if accessType is INamedTypeSymbol nullable &&
                nullable.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T {
                accessType = nullable.TypeArguments[0]
            }
            return accessType?.SpecialType == SpecialType.System_Boolean
        }
        switch condition {
            case unary is PrefixUnaryExpressionSyntax when unary.IsKind(SyntaxKind.LogicalNotExpression) {
                return NullTestOf(unary.Operand, symbol, model, !whenTrueIsNull, includeConditionalValueTests)
            }
            case conjunction is BinaryExpressionSyntax when conjunction.IsKind(
                if whenTrueIsNull { SyntaxKind.LogicalOrExpression } else { SyntaxKind.LogicalAndExpression }
            ) &&
                IsBuiltInBooleanOperation(conjunction, model) {
                return NullTestOf(conjunction.Right, symbol, model, whenTrueIsNull, includeConditionalValueTests) ??
                    NullTestOf(conjunction.Left, symbol, model, whenTrueIsNull, includeConditionalValueTests)
            }
            case invocation is InvocationExpressionSyntax when whenTrueIsNull &&
                IsBuiltInStringNullGuard(invocation, symbol, model) {
                return invocation
            }
            case binary is BinaryExpressionSyntax when binary.IsKind(
                if whenTrueIsNull { SyntaxKind.EqualsExpression } else { SyntaxKind.NotEqualsExpression }
            ) {
                if !IsBuiltInBooleanOperation(binary, model) {
                    return nil
                }
                if (IsSymbolIdentifier(binary.Left, symbol) && IsNullLiteral(binary.Right)) ||
                    (IsSymbolIdentifier(binary.Right, symbol) && IsNullLiteral(binary.Left)) {
                    return condition
                }
                if symbol is IFieldSymbol &&
                    (
                        (IsSymbolConditionalAccess(binary.Left, symbol) && IsNullLiteral(binary.Right)) ||
                            (IsSymbolConditionalAccess(binary.Right, symbol) && IsNullLiteral(binary.Left))
                    ) {
                    return condition
                }
                return nil
            }
            case binary is BinaryExpressionSyntax when binary.IsKind(
                if whenTrueIsNull { SyntaxKind.NotEqualsExpression } else { SyntaxKind.EqualsExpression }
            ) {
                if includeConditionalValueTests &&
                    !(symbol is IParameterSymbol parameter && parameter.RefKind != RefKind.None) &&
                    IsBuiltInBooleanOperation(binary, model) &&
                    model
                        .GetOperation(binary)
                        ?.DescendantsAndSelf()
                        .Any((operation IOperation) -> operation is IConversionOperation{OperatorMethod: {}}) != true {
                    let IsBuiltinValueAccess = func(expression ExpressionSyntax) bool {
                        if !IsSymbolConditionalAccess(expression, symbol) {
                            return false
                        }
                        var unwrapped = expression
                        while unwrapped is ParenthesizedExpressionSyntax parenthesized {
                            unwrapped = parenthesized.Expression
                        }
                        let access = cast[ConditionalAccessExpressionSyntax](unwrapped)
                        let underlying = TranslationContext.GetRawCSharpExpressionType(
                            model,
                            access.WhenNotNull,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        return underlying?.TypeKind == TypeKind.Enum || switch underlying?.SpecialType {
                            case SpecialType.System_Boolean or
                                SpecialType.System_Char or
                                SpecialType.System_SByte or
                                SpecialType.System_Byte or
                                SpecialType.System_Int16 or
                                SpecialType.System_UInt16 or
                                SpecialType.System_Int32 or
                                SpecialType.System_UInt32 or
                                SpecialType.System_Int64 or
                                SpecialType.System_UInt64 or
                                SpecialType.System_Single or
                                SpecialType.System_Double or
                                SpecialType.System_Decimal: true
                            default: false
                        }
                    }
                    let left = model.GetConstantValue(binary.Left)
                    let right = model.GetConstantValue(binary.Right)
                    if (IsBuiltinValueAccess(binary.Left) && right.HasValue && right.Value != nil) ||
                        (IsBuiltinValueAccess(binary.Right) && left.HasValue && left.Value != nil) {
                        return condition
                    }
                }
                if symbol is IFieldSymbol &&
                    IsBuiltInBooleanOperation(binary, model) &&
                    (
                        (IsBooleanConditionalAccess(binary.Left, symbol) && IsBooleanLiteral(binary.Right)) ||
                            (IsBooleanConditionalAccess(binary.Right, symbol) && IsBooleanLiteral(binary.Left))
                    ) {
                    return condition
                }
                return nil
            }
            case isExpr is BinaryExpressionSyntax when !whenTrueIsNull &&
                isExpr.IsKind(SyntaxKind.IsExpression) &&
                (
                    IsSymbolIdentifier(isExpr.Left, symbol) ||
                        (symbol is IFieldSymbol && IsSymbolConditionalAccess(isExpr.Left, symbol))
                ) &&
                model.GetSymbolInfo(isExpr.Right).Symbol is ITypeSymbol testedType &&
                testedType.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T {
                return condition
            }
            case isPattern is IsPatternExpressionSyntax when IsSymbolIdentifier(isPattern.Expression, symbol) ||
                (symbol is IFieldSymbol && IsSymbolConditionalAccess(isPattern.Expression, symbol)) {
                if whenTrueIsNull {
                    return if isPattern.Pattern is ConstantPatternSyntax{
                        Expression: LiteralExpressionSyntax nullPattern
                    } &&
                        nullPattern.IsKind(SyntaxKind.NullLiteralExpression) {
                        condition
                    } else {
                        nil
                    }
                }
                return if (
                    isPattern.Pattern is UnaryPatternSyntax{
                        Pattern: ConstantPatternSyntax{Expression: LiteralExpressionSyntax notNullPattern}
                    } &&
                        notNullPattern.IsKind(SyntaxKind.NullLiteralExpression)
                ) ||
                    isPattern.Pattern is TypePatternSyntax or
                    DeclarationPatternSyntax {
                    condition
                } else {
                    nil
                }
            }
            default {
                return nil
            }
        }
    }

    private func ResolveAssignable(expression ExpressionSyntax, model SemanticModel) ISymbol? {
        switch expression {
            case paren is ParenthesizedExpressionSyntax {
                return ResolveAssignable(paren.Expression, model)
            }
            case IdentifierNameSyntax, MemberAccessExpressionSyntax {
                let symbol ISymbol? = model.GetSymbolInfo(expression).Symbol
                return if symbol != nil &&
                    symbol is not IFieldSymbol{ContainingType: {IsTupleType: true}} &&
                    IsValueDeclarationSymbol(symbol) {
                    Canonical(symbol)
                } else {
                    default(ISymbol?)
                }
            }
            default {
                return nil
            }
        }
    }

    // Whether an expression is directly (syntactically or by its declared
    // result contract) nullable, independent of any other declaration's taint.
    // Mirrors the translator's IsNullableInitializer, plus the `null`/`default`
    // literal forms used in initializer/return positions.
    private func IsDirectlyNullable(
        expression ExpressionSyntax?,
        model SemanticModel,
        respectNullGuards bool = false,
        readConversion bool = true,
        resultType ITypeSymbol? = nil
    ) bool {
        if GetContextualOperator(expression, model, resultType) is IMethodSymbol contextualOperator {
            return (
                CanForwardConversionOperandNullability(
                    resultType,
                    TranslationContext.GetRawCSharpExpressionType(
                        model,
                        expression!!,
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    contextualOperator
                ) &&
                    IsDirectlyNullable(expression, model, respectNullGuards, readConversion: false)
            ) ||
                (
                    !IsNonNullableValueType(resultType) &&
                        IsDeclaredNullablePosition(
                            TranslationContext.GetRawCSharpReturnType(
                                contextualOperator,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        )
                )
        }
        if readConversion && GetResultConversion(expression, model) is IConversionOperation conversion {
            return IsDirectlyNullable(conversion, model, respectNullGuards)
        }
        if respectNullGuards && IsNullGuardDominatedRead(expression, model) {
            return false
        }
        if expression == nil || IsCallableValueExpression(expression, model) {
            return false
        }
        switch expression {
            case paren is ParenthesizedExpressionSyntax {
                return IsDirectlyNullable(paren.Expression, model, respectNullGuards)
            }
            case checkedExpression is CheckedExpressionSyntax {
                return IsDirectlyNullable(checkedExpression.Expression, model, respectNullGuards)
            }
            case awaitExpression is AwaitExpressionSyntax {
                let awaited = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    UnwrapConfigureAwait(awaitExpression.Expression, model),
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return awaited != nil && IsDeclaredNullablePosition(UnwrapAwaitedType(awaited))
            }
            case invocation is InvocationExpressionSyntax when TryGetSynchronousAwaiterTarget(
                invocation,
                model,
                out var awaitedTask
            ) {
                let awaited = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    awaitedTask!!,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return awaited != nil && IsDeclaredNullablePosition(UnwrapAwaitedType(awaited))
            }
            case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                return false
            }
            case literal is LiteralExpressionSyntax {
                return literal.IsKind(SyntaxKind.NullLiteralExpression) ||
                    (
                        literal.IsKind(SyntaxKind.DefaultLiteralExpression) &&
                            (
                                IsReferenceLike(
                                    TranslationContext.GetRawCSharpConvertedType(
                                        model,
                                        literal,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                ) ||
                                    IsNullableValueType(
                                        TranslationContext.GetRawCSharpConvertedType(
                                            model,
                                            literal,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        )
                                    )
                            )
                    )
            }
            case defaultExpression is DefaultExpressionSyntax {
                return IsReferenceLike(
                    TranslationContext.GetRawCSharpExpressionType(
                        model,
                        defaultExpression,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                ) ||
                    IsNullableValueType(
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            defaultExpression,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    )
            }
            case ConditionalAccessExpressionSyntax {
                return true
            }
            case asExpression is BinaryExpressionSyntax when asExpression.IsKind(SyntaxKind.AsExpression) {
                return !IsNonNullReferenceAsConversion(asExpression, model)
            }
            case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return IsDirectlyNullable(coalesce.Right, model, respectNullGuards)
            }
            case ternary is ConditionalExpressionSyntax {
                return IsDirectlyNullable(ternary.WhenTrue, model, respectNullGuards) ||
                    IsDirectlyNullable(ternary.WhenFalse, model, respectNullGuards)
            }
            case switchExpression is SwitchExpressionSyntax {
                for arm in switchExpression.Arms {
                    if IsDirectlyNullable(arm.Expression, model, respectNullGuards) {
                        return true
                    }
                }
                return false
            }
        }
        // Flow nullability when the context happens to be enabled (inert in a
        // truly oblivious compilation, but harmless).
        let infoType = TranslationContext.GetRawCSharpExpressionType(
            model,
            expression,
            RawRoslynTypeReason.PrePassAnalysis
        )
        if TranslationContext.IsFlowNullable(model, expression) {
            return true
        }
        // Issue #3802: `[return: NotNullIfNotNull(nameof(p))]` makes that
        // declared `string?` CONDITIONAL — `Path.GetExtension(source)` is
        // exactly as nullable as `source` is, so answer for the ARGUMENT
        // instead of reading the declared `string?` below. Promoting it
        // unconditionally is what widened RepositoryMirror's iterator to
        // `sequence[string?]` and left a `string?` dictionary key gsc rightly
        // rejected. When the argument is not DIRECTLY nullable the answer here
        // is "no", and `CollectScalarValueFlow` records a forwarding edge so
        // the fixpoint can still promote both together.
        if ConditionalNotNullPostcondition.TryGetForwardedArgument(
            expression,
            func(node ExpressionSyntax) ISymbol? {
                return model.GetSymbolInfo(node).Symbol
            },
            out var conditionalSource
        ) {
            return IsDirectlyNullable(conditionalSource, model, respectNullGuards)
        }
        // Otherwise consult the bound symbol's DECLARED annotation, which
        // survives in BCL/source metadata regardless of the consuming context
        // (e.g. `AssemblyName.Name` and `Path.GetFileNameWithoutExtension(...)`
        // are declared `string?`).
        let symbol ISymbol? = model.GetSymbolInfo(expression).Symbol
        let symbolType ITypeSymbol? = switch symbol {
            case m is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(m, RawRoslynTypeReason.PrePassAnalysis)
            case p is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                p,
                RawRoslynTypeReason.PrePassAnalysis
            )
            case f is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(f, RawRoslynTypeReason.PrePassAnalysis)
            case l is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(l, RawRoslynTypeReason.PrePassAnalysis)
            case pr is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                pr,
                RawRoslynTypeReason.PrePassAnalysis
            )
            default: default(ITypeSymbol?)
        }
        return IsImportedStatedNullablePosition(symbol, model.Compilation) ||
            IsDeclaredNullablePosition(symbolType ?? infoType)
    }

    internal func IsDeclaredNullablePosition(type ITypeSymbol?) bool -> IsNullableValueType(type) ||
        (type != nil && type.IsReferenceType == true && NullabilityImportAdapter.IsDeclaredNullable(type))

    private func IsReferenceLike(type ITypeSymbol?) bool -> (type != nil && type.IsReferenceType) ||
        type is ITypeParameterSymbol

    private func IsNullableValueType(type ITypeSymbol?) bool -> type
        ?.OriginalDefinition
        .SpecialType == SpecialType.System_Nullable_T

    internal func IsNonNullableValueType(type ITypeSymbol?) bool -> type != nil &&
        type.IsValueType == true &&
        !IsNullableValueType(type)

    internal func CanForwardCastOperandNullability(
        conversion IConversionOperation
    ) bool -> CanForwardConversionOperandNullability(
        TranslationContext.GetRawCSharpOpType(conversion, RawRoslynTypeReason.PrePassAnalysis),
        TranslationContext.GetRawCSharpOpType(conversion.Operand, RawRoslynTypeReason.PrePassAnalysis),
        conversion.OperatorMethod
    )

    internal func CanForwardConversionOperandNullability(
        resultType ITypeSymbol?,
        operandType ITypeSymbol?,
        operatorMethod IMethodSymbol?
    ) bool -> !IsNonNullableValueType(resultType) &&
        !IsNonNullableValueType(operandType) &&
        (
            operatorMethod == nil ||
                (
                    IsNullableValueType(operandType) &&
                        operatorMethod.Parameters.Length == 1 &&
                        IsNonNullableValueType(
                            TranslationContext.GetRawCSharpParameterType(
                                operatorMethod.Parameters[0],
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        )
                )
        )

    // The declaration kinds whose emitted reference type this analysis governs.
    private func IsValueDeclarationSymbol(symbol ISymbol?) bool -> symbol is IFieldSymbol ||
        symbol is IPropertySymbol ||
        symbol is IParameterSymbol ||
        symbol is ILocalSymbol

    private func CanonicalNonNull(symbol ISymbol) ISymbol {
        // Constructed type-argument sinks must not merge unrelated instantiations.
        if symbol is INamedTypeSymbol {
            return symbol
        }
        // A reduced extension-method invocation (`value.Ext(...)`) binds to the
        // REDUCED method symbol, whereas the extension's own declaration node
        // binds to the UNREDUCED static method; normalize to the unreduced
        // original so a return-taint keyed on the declaration matches a call-site
        // edge that reads it (issue #2113 — otherwise chained extension methods
        // like `values.FirstEtAlImpl(...)` never propagate their nullable return).
        if symbol is IMethodSymbol method {
            return (method.ReducedFrom ?? method).OriginalDefinition
        }
        return symbol.OriginalDefinition ?? symbol
    }

    private func Canonical(symbol ISymbol?) ISymbol? {
        if symbol == nil {
            return nil
        }
        return CanonicalNonNull(symbol)
    }

    // `x is null` / `x is not null` constant pattern.
    private func IsNullConstantPattern(pattern PatternSyntax) bool {
        var pattern = pattern
        if pattern is UnaryPatternSyntax unary && unary.IsKind(SyntaxKind.NotPattern) {
            pattern = unary.Pattern
        }
        return pattern is ConstantPatternSyntax constant && IsNullLiteral(constant.Expression)
    }

    private func IsNullLiteral(expression ExpressionSyntax) bool -> expression is LiteralExpressionSyntax literal &&
        literal.IsKind(SyntaxKind.NullLiteralExpression)

    // `null` or `null!` (a SuppressNullableWarning over a null literal).
    private func IsNullOrSuppressedNull(expression ExpressionSyntax) bool ->
    IsNullLiteral(Unwrap(expression, unwrapSuppressions: true))

    private func ProjectTupleContractPosition(
        symbol ISymbol?,
        path string,
        template ITypeSymbol? = nil,
        receiver INamedTypeSymbol? = nil
    )(Owner ISymbol?, Path string) {
        if path.StartsWith("creation@", StringComparison.Ordinal) {
            return (symbol, path)
        }
        var template = template
        template ??= SymbolValueType(Canonical(symbol))
        let indexes = path.Split('.')
        for var offset = 0; offset <= indexes.Length; offset++ {
            if template is ITypeParameterSymbol parameter &&
                parameter.TypeParameterKind == TypeParameterKind.Type &&
                parameter.ContainingType is INamedTypeSymbol parameterOwner {
                if receiver != nil {
                    if TryGetEffectiveTypeParameterIndex(
                        receiver,
                        parameterOwner.OriginalDefinition,
                        parameter.Ordinal,
                        out var receiverIndex
                    ) {
                        let suffix = string.Join(".", indexes.Skip(offset))
                        let prefix = receiverIndex.ToString(CultureInfo.InvariantCulture)
                        return (receiver, if suffix.Length == 0 { prefix } else { prefix + "." + suffix })
                    }
                } else {
                    var owner INamedTypeSymbol? = symbol!!.ContainingType
                    while owner != nil &&
                        !SymbolEqualityComparer.Default.Equals(
                            owner.OriginalDefinition,
                            parameterOwner.OriginalDefinition
                        ) {
                        owner = owner.ContainingType
                    }
                    if owner != nil &&
                        TryGetEffectiveTypeParameterIndex(
                            owner,
                            parameterOwner.OriginalDefinition,
                            parameter.Ordinal,
                            out var ownerIndex
                        ) {
                        let suffix = string.Join(".", indexes.Skip(offset))
                        let prefix = ownerIndex.ToString(CultureInfo.InvariantCulture)
                        return (owner, if suffix.Length == 0 { prefix } else { prefix + "." + suffix })
                    }
                }
            }
            if offset == indexes.Length || !int32.TryParse(indexes[offset], out var index) || index < 0 {
                break
            }
            if template is IArrayTypeSymbol array && index == 0 {
                template = array.ElementType
                continue
            }
            if template is not INamedTypeSymbol named {
                break
            }
            if named.IsTupleType && index < named.TupleElements.Length {
                template = TranslationContext.GetRawCSharpFieldType(
                    named.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else if !named.IsTupleType {
                let typeArguments = EffectiveTypeArguments(named)
                if index >= typeArguments.Count {
                    break
                }
                template = typeArguments[index]
            } else {
                break
            }
        }
        return (symbol, path)
    }

    private func NormalizeContractTupleNames(type ITypeSymbol) ITypeSymbol {
        if type is not INamedTypeSymbol initialNamed {
            return type
        }
        // Tuple labels are rendered at each use, not part of contract identity.
        var named INamedTypeSymbol = initialNamed.TupleUnderlyingType ?? initialNamed
        var containingChanged = false
        if named.ContainingType is INamedTypeSymbol containingType &&
            NormalizeContractTupleNames(containingType) is INamedTypeSymbol normalizedContaining &&
            !SymbolEqualityComparer.IncludeNullability.Equals(normalizedContaining, containingType) {
            for member in normalizedContaining.GetTypeMembers(named.Name, named.Arity) {
                if !SymbolEqualityComparer.Default.Equals(member.OriginalDefinition, named.OriginalDefinition) {
                    continue
                }
                named = if named.Arity > 0 {
                    NullabilityImportAdapter.ConstructPreservingTypeArgumentNullability(
                        member.ConstructedFrom,
                        named.TypeArguments,
                        named
                    )
                } else {
                    member
                }
                containingChanged = true
                break
            }
        }
        let arguments = named.TypeArguments.Select(NormalizeContractTupleNames).ToArray()
        return if !containingChanged &&
            arguments.SequenceEqual(named.TypeArguments, SymbolEqualityComparer.IncludeNullability) {
            cast[ITypeSymbol](named)
        } else if named.Arity > 0 {
            NullabilityImportAdapter.WithAnnotationFrom(
                NullabilityImportAdapter.ConstructPreservingTypeArgumentNullability(
                    named.ConstructedFrom,
                    arguments.ToImmutableArray(),
                    named
                ),
                named
            )
        } else {
            NullabilityImportAdapter.WithAnnotationFrom(named, named)
        }
    }
}
