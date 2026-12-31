// <copyright file="CSharpToGSharpTranslator.ObliviousContainerStorage.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System.Collections.Generic
import System.Linq
import System.Runtime.CompilerServices

/// Issue #5541: the nested positions that G# gives a value read from an imported
/// oblivious container. A position is the dotted list of element (`0`) and
/// type-argument indexes from the top level. The empty position is the value itself.
/// A type argument index counts the arguments of the containing types first, as the
/// CLR does, so `Dictionary[K, V].KeyCollection` has the positions of `K` and `V`.
internal class ObliviousPositionSet {
    init() {
        this.Nullable = HashSet[string](System.StringComparer.Ordinal)
        this.Platform = HashSet[string](System.StringComparer.Ordinal)
    }

    // Positions that G# types `T?`.
    prop Nullable HashSet[string] {
        get;
    }

    // Positions that G# types `T!` (ADR-0186 §2).
    prop Platform HashSet[string] {
        get;
    }

    prop IsEmpty bool -> this.Nullable.Count == 0 && this.Platform.Count == 0

    func UnionWith(other ObliviousPositionSet?) {
        if other != nil {
            this.Nullable.UnionWith(other.Nullable)
            this.Platform.UnionWith(other.Platform)
        }
    }
}

/// Issue #5541: overriding and implementing members, and the members that they
/// override or implement, share one signature. A group of such members states one
/// set of positions, and only when this compilation declares every member with the
/// same type.
internal class ObliviousSignatureGroups {
    private let parents Dictionary[ISymbol, ISymbol] = Dictionary[ISymbol, ISymbol](SymbolEqualityComparer.Default)
    private let orderedSymbols List[ISymbol] = List[ISymbol]()
    private let members Dictionary[ISymbol, List[ISymbol]] = Dictionary[ISymbol, List[ISymbol]](
        SymbolEqualityComparer.Default
    )

    init(compilation Compilation) {
        let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
        for tree in compilation.SyntaxTrees {
            let model = TranslationContext.GetEffectiveSemanticModel(compilation, tree)
            for declaration in tree.GetRoot().DescendantNodes().OfType[BaseTypeDeclarationSyntax]() {
                if model.GetDeclaredSymbol(declaration) is not INamedTypeSymbol type || !visited.Add(type) {
                    continue
                }
                for member in type.GetMembers() {
                    if member is IMethodSymbol method {
                        if method.OverriddenMethod != nil {
                            this.Union(method, method.OverriddenMethod!!)
                        }
                        for implemented in method.ExplicitInterfaceImplementations {
                            this.Union(method, implemented)
                        }
                    } else if member is IPropertySymbol property {
                        if property.OverriddenProperty != nil {
                            this.Union(property, property.OverriddenProperty!!)
                        }
                        for implemented in property.ExplicitInterfaceImplementations {
                            this.Union(property, implemented)
                        }
                    } else if member is IEventSymbol ev {
                        if ev.OverriddenEvent != nil {
                            this.Union(ev, ev.OverriddenEvent!!)
                        }
                        for implemented in ev.ExplicitInterfaceImplementations {
                            this.Union(ev, implemented)
                        }
                    }
                }
                for interfaceType in type.AllInterfaces {
                    for interfaceMember in interfaceType.GetMembers() {
                        if !(
                            interfaceMember is IMethodSymbol ||
                                interfaceMember is IPropertySymbol ||
                                interfaceMember is IEventSymbol
                        ) {
                            continue
                        }
                        let implementation ISymbol? = type.FindImplementationForInterfaceMember(interfaceMember)
                        if implementation != nil {
                            this.Union(implementation, interfaceMember)
                        }
                    }
                }
            }
        }
        for symbol in this.orderedSymbols {
            let root = this.Find(symbol)
            if !this.members.TryGetValue(root, out var group) {
                group = List[ISymbol]()
                this.members.Add(root, group)
            }
            group.Add(symbol)
        }
    }

    // The member that stands for the group of [`symbol`](paramref).
    func Find(symbol ISymbol) ISymbol {
        var current = symbol.OriginalDefinition
        while this.parents.TryGetValue(current, out var parent) &&
            !SymbolEqualityComparer.Default.Equals(parent, current) {
            current = parent
        }
        return current
    }

    // The members of the group that [`root`](paramref) stands for.
    func Members(root ISymbol) IReadOnlyList[ISymbol] -> if this.members.TryGetValue(root, out var group) {
        group
    } else {
        List[ISymbol]{root}
    }

    private func Union(left ISymbol, right ISymbol) {
        let leftRoot = this.Find(left)
        let rightRoot = this.Find(right)
        if this.parents.TryAdd(leftRoot, leftRoot) {
            this.orderedSymbols.Add(leftRoot)
        }
        if this.parents.TryAdd(rightRoot, rightRoot) {
            this.orderedSymbols.Add(rightRoot)
        }
        if this.parents.TryAdd(left.OriginalDefinition, leftRoot) {
            this.orderedSymbols.Add(left.OriginalDefinition)
        }
        if this.parents.TryAdd(right.OriginalDefinition, rightRoot) {
            this.orderedSymbols.Add(right.OriginalDefinition)
        }
        if !SymbolEqualityComparer.Default.Equals(leftRoot, rightRoot) {
            this.parents[rightRoot] = leftRoot
        }
    }
}

/// Issue #5541: the result of the nested-position flow analysis for one compilation.
internal class ObliviousContainerFlow {
    prop ElementPositionApproval Func[ISymbol, string, bool]? {
        get;
        set;
    }
    prop ElementPositionBoundary Func[ISymbol, string, bool]? {
        get;
        set;
    }

    internal func AllowsPosition(
        symbol ISymbol,
        position string
    ) bool -> if this.ElementPositionBoundary is {} allowed { allowed(symbol, position) } else { true }

    private var hasNullable bool = false
    private var isSealed bool = false
    private let relaxedClassConstraints HashSet[ITypeParameterSymbol] = HashSet[ITypeParameterSymbol](
        SymbolEqualityComparer.Default
    )

    init() {
        this.Destinations = Dictionary[ISymbol, HashSet[string]](SymbolEqualityComparer.Default)
        this.Inferred = Dictionary[ISymbol, ObliviousPositionSet](SymbolEqualityComparer.Default)
        this.LambdaParameters = Dictionary[SyntaxNode, HashSet[string]]()
        this.UnsupportedDiagnostics = List[(Tree SyntaxTree, Location Location, Message string)]()
        this.AnonymousShapePositions = Dictionary[string, List[HashSet[string]]](System.StringComparer.Ordinal)
        this.FrozenParams = HashSet[ISymbol](SymbolEqualityComparer.Default)
    }

    // Storage whose declaration spells its recorded positions nullable.
    prop Destinations Dictionary[ISymbol, HashSet[string]] {
        get;
    }

    // Lambda parameters, which G# declares with a stated type, keyed by their
    // declaration: each semantic model makes its own lambda symbols.
    prop LambdaParameters Dictionary[SyntaxNode, HashSet[string]] {
        get;
    }

    // Locals that take their G# type from their value: a `foreach` variable and a
    // local whose declaration has no type clause.
    prop Inferred Dictionary[ISymbol, ObliviousPositionSet] {
        get;
    }

    // Deterministic unsupported diagnostics recorded when a nullable delegate or
    // event handler flows into a frozen contract; replayed per document.
    prop UnsupportedDiagnostics List[(Tree SyntaxTree, Location Location, Message string)] {
        get;
    }

    // Merged finalized nested nullable positions per anonymous-type shape key,
    // shared across every anonymous creation and property lookup of that shape.
    prop AnonymousShapePositions Dictionary[string, List[HashSet[string]]] {
        get;
    }

    // Per-position delegate freeze reasons during analysis (`symbol -> position -> reason`).
    // Nil outside the analysis.
    prop FrozenDelegates Dictionary[ISymbol, Dictionary[string, string]]? {
        get;
        set;
    }

    // Per-position container freezes during analysis (`symbol -> positions`) for
    // same-compilation containers flowing directly into fixed non-null external
    // container consumers. Nil outside the analysis.
    prop FrozenContainers Dictionary[ISymbol, HashSet[string]]? {
        get;
        set;
    }

    // `params T[]` parameters that receive an unexpanded non-nullable `[]T`
    // array call site, so their element cannot be widened to `...T?`.
    prop FrozenParams HashSet[ISymbol] {
        get;
    }

    // The positions of values during one pass of the fixed point, which reads one
    // state of the flow. Nil outside the analysis.
    prop Memo Dictionary[ExpressionSyntax, ObliviousPositionSet?]? {
        get;
        set;
    }

    // The signature groups, built when a member that can share its signature
    // receives positions.
    prop Groups ObliviousSignatureGroups? {
        get;
        set;
    }

    // Whether any storage holds a nullable position, so a read can need `!!`.
    prop HasNullable bool -> this.hasNullable

    // Whether flow collection has finished and cached its result.
    prop IsSealed bool -> this.isSealed

    // Whether the translation states a nullable position, so a read can need `!!`.
    // A construction or an explicit type argument can state one without storage
    // (#5541).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow sealing check after whole-compilation pre-pass")
    func Seal(spellsNullablePosition bool) {
        this.isSealed = true
        this.hasNullable = spellsNullablePosition ||
            this.Destinations.Count > 0 ||
            this.LambdaParameters.Count > 0 ||
            this.relaxedClassConstraints.Count > 0 ||
            this.Inferred.Values.Any((positions ObliviousPositionSet) -> positions.Nullable.Count > 0)
    }

    /// Reads inferred oblivious container positions for [`symbol`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow inferred-position read")
    internal func TryGetInferred(symbol ISymbol, out inferred ObliviousPositionSet) bool ->
    this.Inferred.TryGetValue(symbol, out inferred)

    /// Records inferred oblivious container positions for [`symbol`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow inferred-position write")
    internal func AddInferred(symbol ISymbol, positions ObliviousPositionSet) {
        this.Inferred.Add(symbol, positions)
    }

    /// Reads declared oblivious container destination positions for [`symbol`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination read")
    internal func TryGetDestinations(symbol ISymbol, out positions HashSet[string]) bool ->
    this.Destinations.TryGetValue(symbol, out positions)

    /// Reports whether [`symbol`](paramref) has declared destination positions.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination check")
    internal func ContainsDestination(symbol ISymbol) bool -> this.Destinations.ContainsKey(symbol)

    /// Gets the number of declared oblivious container destination entries.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination count")
    internal prop DestinationCount int32 -> this.Destinations.Count

    /// Enumerates declared oblivious container destination entries.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination enumeration")
    internal func GetDestinationEntries() IEnumerable[KeyValuePair[ISymbol, HashSet[string]]] -> this.Destinations

    /// Sets declared oblivious container destination positions for [`symbol`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination set")
    internal func SetDestinations(symbol ISymbol, positions HashSet[string]) {
        this.Destinations[symbol] = HashSet[string](
            positions.Where((position string) -> this.AllowsPosition(symbol, position)),
            StringComparer.Ordinal
        )
    }

    /// Merges declared destination positions for [`destination`](paramref), returning whether new paths were added.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow destination merge")
    internal func AddDestinationPositions(destination ISymbol, positions HashSet[string]) bool {
        let filtered = HashSet[string](
            positions.Where((position string) -> this.AllowsPosition(destination, position)),
            StringComparer.Ordinal
        )
        if filtered.Count == 0 {
            return false
        }
        if this.Destinations.TryGetValue(destination, out var existing) {
            let count = existing.Count
            existing.UnionWith(filtered)
            return existing.Count > count
        }
        this.Destinations.Add(destination, HashSet[string](filtered, System.StringComparer.Ordinal))
        return true
    }

    /// Reads recorded lambda-parameter oblivious positions for [`declaration`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow lambda-parameter read")
    internal func TryGetLambdaParameters(declaration SyntaxNode, out positions HashSet[string]) bool ->
    this.LambdaParameters.TryGetValue(declaration, out positions)

    /// Records lambda-parameter oblivious positions for [`declaration`](paramref).
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow lambda-parameter write")
    internal func AddLambdaParameterPositions(declaration SyntaxNode, positions HashSet[string]) {
        this.LambdaParameters.Add(declaration, HashSet[string](positions, System.StringComparer.Ordinal))
    }

    /// Reads finalized oblivious positions for an anonymous shape key.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow anonymous-shape read")
    internal func TryGetAnonymousShapePositions(shapeKey string, out positions List[HashSet[string]]) bool ->
    this.AnonymousShapePositions.TryGetValue(shapeKey, out positions)

    /// Records finalized oblivious positions for an anonymous shape key.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow anonymous-shape write")
    internal func SetAnonymousShapePositions(shapeKey string, positions List[HashSet[string]]) {
        this.AnonymousShapePositions[shapeKey] = positions
    }

    /// Reports whether a `params` symbol is frozen against element nullability widening.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow frozen-params read")
    internal func IsFrozenParam(symbol ISymbol) bool -> this.FrozenParams.Contains(symbol)

    /// Records that a `params` symbol is frozen against element nullability widening.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow frozen-params write")
    internal func AddFrozenParam(symbol ISymbol) bool -> this.FrozenParams.Add(symbol)

    /// Clears all position tables before rebuilding a filtered snapshot.
    @EffectiveTypeFunnel("Encapsulated ObliviousContainerFlow table reset")
    internal func ClearPositionTables() {
        this.Destinations.Clear()
        this.Inferred.Clear()
        this.LambdaParameters.Clear()
        this.relaxedClassConstraints.Clear()
    }

    /// Records that a compilation-local helper's `where T : class` constraint is
    /// safely relaxed to `where T : class?` (#6264).
    internal func AddRelaxedClassConstraint(typeParameter ITypeParameterSymbol) bool ->
    this.relaxedClassConstraints.Add(typeParameter.OriginalDefinition)

    /// Reports whether [`typeParameter`](paramref)'s `where T : class` constraint
    /// was safely relaxed to `where T : class?` (#6264).
    internal func IsRelaxedClassConstraint(typeParameter ITypeParameterSymbol?) bool ->
    typeParameter != nil && this.relaxedClassConstraints.Contains(typeParameter.OriginalDefinition)
}

partial class CSharpToGSharpTranslator {
    shared {
        internal func TryGetSealedAnonymousShapePositions(
            context TranslationContext,
            shapeKey string,
            out isSealed bool
        ) IReadOnlyList[HashSet[string]]? {
            isSealed = false
            if DeclarationVisitor.TryGetCachedObliviousContainerFlow(context) is not{} flow {
                return nil
            }
            isSealed = true
            return if flow.TryGetAnonymousShapePositions(shapeKey, out var positions) { positions } else { nil }
        }

        internal func PromoteAnonymousNestedPositions(
            type GTypeReference,
            declared ITypeSymbol,
            positions HashSet[string]
        ) GTypeReference -> DeclarationVisitor.PromoteNestedPositionsForAnonymousShape(type, declared, positions)
    }

    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        /// Issue #5537: whether [`symbol`](paramref) is source storage that receives an
        /// imported oblivious container from frozen metadata.
        ///
        /// gsc reads such a container as `C[T!]` (ADR-0186 §2). ADR-0186 §3 rule 3 gives
        /// `C[T!]` no conversion to an enabled `C[T]`, so a top-level `!!` cannot
        /// bridge the value. The storage makes each nested position that the producer
        /// leaves platform nullable (`[]T?`, `C[T?]`), which rule 2 accepts. Each non-null
        /// use of an element then gets `!!`, which throws where C# throws. This applies the
        /// #5413 decision A principle to translated code.
        ///
        /// Issue #5541: one flow analysis
        /// ((cref:CollectObliviousContainerFlow)) finds this storage. It follows each
        /// value through assignments, initializers, arguments, returns, `foreach`,
        /// conditional, switch and coalescing arms, element and member reads, generic
        /// calls, constructions and lambdas, back to its root storage and full
        /// position path.
        ///
        /// The declaration ((cref:PromoteObliviousContainerStorage)), a construction
        /// stored there ((cref:PromoteObliviousContainerCreation)), and every element read
        /// ((cref:ReadsObliviousContainerStorageElement)) ask this one analysis.
        /// @param symbol A local, field, property, parameter, or method return.
        /// @returns True when the storage keeps nullable nested reference positions.
        private func StoresObliviousContainerElements(symbol ISymbol?) bool -> this.ObliviousContainerPositions(
            symbol
        ) != nil

        private func ObliviousContainerFlowState() ObliviousContainerFlow -> this.ObliviousContainerFlowStateFor(
            this.context.Compilation
        )

        private let activeContainerFlows Dictionary[Compilation, ObliviousContainerFlow] = Dictionary[
            Compilation,
            ObliviousContainerFlow
        ]()

        private let activeInferredGenericCalls HashSet[SyntaxNode] = HashSet[SyntaxNode]()

        private func ObliviousContainerFlowStateFor(targetCompilation Compilation) ObliviousContainerFlow {
            if this.activeContainerFlows.TryGetValue(targetCompilation, out var active) {
                return active
            }
            return ObliviousContainerFlowCache
                .GetOrCreateValue(this.context.CatalogIdentity)
                .GetValue(
                    targetCompilation,
                    (compilation Compilation) -> this.CollectObliviousContainerFlow(compilation)
                )
        }

        internal func ReportObliviousContainerFlowDiagnostics(
            tree SyntaxTree,
            unitDeclarations IReadOnlyList[MemberDeclarationSyntax],
            globalStatements IReadOnlyList[GlobalStatementSyntax],
            hasNativeTopLevelStatements bool,
            packageFilter string?
        ) {
            let flow = this.ObliviousContainerFlowState()
            for entry in flow.UnsupportedDiagnostics {
                let span = entry.Location.SourceSpan
                if entry.Tree == tree {
                    if packageFilter != nil {
                        var belongsToUnit = false
                        for member in unitDeclarations {
                            if !(member is GlobalStatementSyntax) && member.Span.Contains(span) {
                                belongsToUnit = true
                                break
                            }
                        }
                        if !belongsToUnit && hasNativeTopLevelStatements {
                            for globalStmt in globalStatements {
                                if globalStmt.Span.Contains(span) {
                                    belongsToUnit = true
                                    break
                                }
                            }
                        }
                        if !belongsToUnit {
                            continue
                        }
                    }
                    if this.skippedAggregateParts.TryGetValue(tree, out var skippedSpans) &&
                        skippedSpans.Any((s Microsoft.CodeAnalysis.Text.TextSpan) -> s.Contains(span)) &&
                        !(
                            this.translatedAggregateParts.TryGetValue(tree, out var translatedSpans) &&
                                translatedSpans.Any((s Microsoft.CodeAnalysis.Text.TextSpan) -> s.Contains(span))
                        ) {
                        continue
                    }
                } else {
                    if !this.translatedAggregateParts.TryGetValue(entry.Tree, out var foreignSpans) ||
                        !foreignSpans.Any((s Microsoft.CodeAnalysis.Text.TextSpan) -> s.Contains(span)) {
                        continue
                    }
                }
                this.context.Report(
                    TranslationDiagnostic(
                        "ObliviousContainerFlow",
                        entry.Message,
                        entry.Location,
                        TranslationSeverity.Unsupported
                    )
                )
            }
        }

        // The nested positions of the storage that become nullable, consulting
        // finalized upstream dependency flows when the symbol is declared in a
        // referenced sibling project.
        private func ObliviousFlowLocalHasNullableTopLevel(local ILocalSymbol?) bool {
            if local == nil ||
                !TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType {
                return false
            }
            let flow = this.ObliviousContainerFlowState()
            return flow.TryGetInferred(local.OriginalDefinition, out var inferred) && inferred.Nullable.Contains("")
        }

        private func ObliviousContainerPositions(symbol ISymbol?) HashSet[string]? -> this.EffectiveDeclaredPositions(
            this.ObliviousContainerFlowState(),
            symbol,
            this.context.Compilation
        )

        private func IsRelaxedClassConstraint(typeParameter ITypeParameterSymbol?) bool ->
        this.ObliviousContainerFlowState().IsRelaxedClassConstraint(typeParameter)

        private func EffectiveDeclaredPositions(
            flow ObliviousContainerFlow,
            symbol ISymbol?,
            compilation Compilation
        ) HashSet[string]? {
            if symbol == nil {
                return nil
            }
            if DeclaredPositions(flow, symbol) is {} direct {
                return direct
            }
            if symbol.ContainingAssembly != nil &&
                !SymbolEqualityComparer.Default.Equals(symbol.ContainingAssembly, compilation.Assembly) &&
                this.TryResolveDependencySymbol(compilation, symbol, out var dep, out var depSymbol) {
                return DeclaredPositions(this.ObliviousContainerFlowStateFor(dep!!), depSymbol)
            }
            return nil
        }

        private func GetDependencyCompilations(compilation Compilation) List[CSharpCompilation] {
            let result = List[CSharpCompilation]()
            let siblings = this.context.SiblingCompilations
            if siblings == nil || siblings.Count == 0 {
                return result
            }
            let byIdentity = Dictionary[AssemblyIdentity, CSharpCompilation]()
            for candidate in siblings {
                if !SymbolEqualityComparer.Default.Equals(candidate.Assembly, compilation.Assembly) {
                    byIdentity.TryAdd(candidate.Assembly.Identity, candidate)
                }
            }
            if byIdentity.Count == 0 {
                return result
            }
            let visited = HashSet[AssemblyIdentity]()
            let queue = Queue[Compilation]()
            queue.Enqueue(compilation)
            while queue.Count > 0 {
                let current = queue.Dequeue()
                for referenced in current.ReferencedAssemblyNames {
                    if byIdentity.TryGetValue(referenced, out var dep) && visited.Add(referenced) {
                        result.Add(dep)
                        queue.Enqueue(dep)
                    }
                }
            }
            return result
        }

        private func TryResolveDependencySymbol(
            compilation Compilation,
            symbol ISymbol,
            out dependency CSharpCompilation?,
            out dependencySymbol ISymbol?
        ) bool {
            dependency = nil
            dependencySymbol = nil
            let targetAssembly = symbol.ContainingAssembly?.Identity
            if targetAssembly == nil {
                return false
            }
            for dep in this.GetDependencyCompilations(compilation) {
                if dep.Assembly.Identity.Equals(targetAssembly) {
                    let resolved = ResolveSymbolInDependency(symbol, dep)
                    if resolved != nil {
                        dependency = dep
                        dependencySymbol = UnreducedDefinition(resolved)
                        return true
                    }
                }
            }
            return false
        }

        private func EmittedTopLevelIsNullable(symbol ISymbol, compilation Compilation) bool {
            if symbol is IEventSymbol {
                return false
            }
            let unreduced = UnreducedDefinition(symbol)
            if unreduced is IMethodSymbol asyncMethod && asyncMethod.IsAsync {
                return false
            }
            let declared ITypeSymbol? = StorageType(unreduced)
            if declared == nil ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(declared) ||
                NullabilityImportAdapter.IsDeclaredNullable(declared) {
                return false
            }
            if unreduced is ILocalSymbol local {
                if ObliviousNullabilityAnalyzer.ValueContractIsPromoted(compilation, local) {
                    return true
                }
                if NullabilityImportAdapter.IsDeclaredOblivious(declared) {
                    let deps = this.GetDependencyCompilations(compilation)
                    let scopeCompilations IReadOnlyList[CSharpCompilation]? = if deps.Count > 0 {
                        let all = List[CSharpCompilation](deps.Count + 1)
                        if compilation is CSharpCompilation selfComp {
                            all.Add(selfComp)
                        }
                        all.AddRange(deps)
                        all
                    } else {
                        nil
                    }
                    if ObliviousNullabilityAnalyzer.IsTainted(
                        compilation as CSharpCompilation,
                        local,
                        scopeCompilations
                    ) {
                        return true
                    }
                }
                return SymbolEqualityComparer.Default.Equals(compilation.Assembly, this.context.Compilation.Assembly) &&
                    this.ShouldPromoteToNullableReference(local)
            }
            if symbol.ContainingAssembly != nil &&
                !SymbolEqualityComparer.Default.Equals(symbol.ContainingAssembly, compilation.Assembly) {
                if this.TryResolveDependencySymbol(compilation, symbol, out var dep, out var depSymbol) {
                    return this.EmittedTopLevelIsNullable(depSymbol!!, dep!!)
                }
                return false
            }
            if unreduced is IMethodSymbol method {
                if ObliviousNullabilityAnalyzer.ReturnContractIsPromoted(compilation, method) {
                    return true
                }
                if IsGenericTaskLike(declared) {
                    return false
                }
            }
            if ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(unreduced) {
                return true
            }
            if compilation is CSharpCompilation csharp &&
                csharp.Options.NullableContextOptions == NullableContextOptions.Disable &&
                unreduced is IPropertySymbol property &&
                ObliviousNullabilityAnalyzer
                    .CollectEfEntityTypes(compilation)
                    .Contains(property.ContainingType.OriginalDefinition) {
                return true
            }
            if NullabilityImportAdapter.IsDeclaredOblivious(declared) {
                let deps = this.GetDependencyCompilations(compilation)
                let scopeCompilations IReadOnlyList[CSharpCompilation]? = if deps.Count > 0 {
                    let all = List[CSharpCompilation](deps.Count + 1)
                    if compilation is CSharpCompilation selfComp {
                        all.Add(selfComp)
                    }
                    all.AddRange(deps)
                    all
                } else {
                    nil
                }
                if PartialPartnerAllowsObliviousPromotion(unreduced) &&
                    ObliviousNullabilityAnalyzer.IsTainted(
                        compilation as CSharpCompilation,
                        NormalizePositionalRecordProperty(unreduced),
                        scopeCompilations
                    ) {
                    return true
                }
            }
            if SymbolEqualityComparer.Default.Equals(compilation.Assembly, this.context.Compilation.Assembly) &&
                this.ShouldPromoteToNullableReference(unreduced) {
                return true
            }
            return false
        }

        private func MethodAwaitedReturnIsEmittedNullable(method IMethodSymbol, compilation Compilation) bool {
            let unreduced = UnreducedDefinition(method) as IMethodSymbol
            if unreduced == nil ||
                !IsGenericTaskLike(
                    TranslationContext.GetRawCSharpReturnType(unreduced, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return false
            }
            let awaitedType = (
                TranslationContext.GetRawCSharpReturnType(
                    unreduced,
                    RawRoslynTypeReason.PrePassAnalysis
                ) as INamedTypeSymbol
            )!!.TypeArguments[0]
            if !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(awaitedType) {
                return false
            }
            if NullabilityImportAdapter.IsDeclaredNullable(awaitedType) {
                return true
            }
            if unreduced.ContainingAssembly != nil &&
                !SymbolEqualityComparer.Default.Equals(unreduced.ContainingAssembly, compilation.Assembly) {
                if this.TryResolveDependencySymbol(compilation, unreduced, out var dep, out var depSymbol) &&
                    depSymbol is IMethodSymbol depMethod {
                    return this.MethodAwaitedReturnIsEmittedNullable(depMethod, dep!!)
                }
                return false
            }
            if !NullabilityImportAdapter.IsDeclaredOblivious(awaitedType) {
                return false
            }
            let deps = this.GetDependencyCompilations(compilation)
            let scopeCompilations IReadOnlyList[CSharpCompilation]? = if deps.Count > 0 {
                let all = List[CSharpCompilation](deps.Count + 1)
                if compilation is CSharpCompilation selfComp {
                    all.Add(selfComp)
                }
                all.AddRange(deps)
                all
            } else {
                nil
            }
            return ObliviousNullabilityAnalyzer.IsTainted(
                compilation as CSharpCompilation,
                unreduced,
                scopeCompilations
            )
        }

        // Whether a `foreach` variable has nested oblivious container positions and an
        // emitted non-null top level, so the loop variable is emitted as a non-null
        // container whose elements are nullable.
        private func ForEachBindingHasObliviousContainerElements(symbol ISymbol?) bool {
            let flow = this.ObliviousContainerFlowState()
            if symbol is not ILocalSymbol local ||
                !flow.HasNullable ||
                !TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType ||
                this.ShouldPromoteToNullableReference(local) ||
                this.IsTranslatorWidenedDeclaration(local) {
                return false
            }
            var forEachSyntax ForEachStatementSyntax? = nil
            for reference in local.DeclaringSyntaxReferences {
                if reference.GetSyntax() is ForEachStatementSyntax forEach &&
                    SymbolEqualityComparer.Default.Equals(this.context.GetDeclaredSymbol(forEach), local) {
                    forEachSyntax = forEach
                    break
                }
            }
            if forEachSyntax == nil {
                return false
            }
            if !forEachSyntax.Type.IsVar &&
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return false
            }
            let forEachInfo = this.context.SemanticModel.GetForEachStatementInfo(forEachSyntax)
            if this.ArrayExpressionHasNullableReferenceLikeElement(forEachSyntax.Expression) ||
                this.ForEachIteratesPromotedSourceIteratorElement(forEachSyntax, forEachInfo) {
                return false
            }
            let collectionExpression ExpressionSyntax = if this
                .context
                .GetSymbolInfo(forEachSyntax.Expression)
                .Symbol is ILocalSymbol collectionLocal &&
                IsImplicitlyTypedLocal(collectionLocal) &&
                collectionLocal
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} collectionInitializer}} {
                collectionInitializer
            } else {
                forEachSyntax.Expression
            }
            let collectionType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                collectionExpression,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let elementIsDeclaredNullable = if collectionType is IArrayTypeSymbol arrayCollection {
                NullabilityImportAdapter.IsElementDeclaredNullable(arrayCollection)
            } else {
                NullabilityImportAdapter.IsDeclaredNullable(forEachInfo.ElementType)
            }
            if elementIsDeclaredNullable {
                return false
            }
            let declared = DeclaredPositions(flow, local)
            let hasInferred = flow.TryGetInferred(local.OriginalDefinition, out var inferred)
            if declared?.Contains("") == true || (hasInferred && inferred.Nullable.Contains("")) {
                return false
            }
            return (declared != nil && declared.Count > 0) || (hasInferred && inferred.Nullable.Count > 0)
        }

        // Whether an implicitly typed deconstruction variable has nested oblivious
        // container positions and an emitted non-null top level, so the variable is
        // emitted as a non-null container whose elements are nullable (#5584).
        private func DeconstructedBindingHasObliviousContainerElements(symbol ISymbol?) bool {
            let flow = this.ObliviousContainerFlowState()
            if symbol is not ILocalSymbol local ||
                !flow.HasNullable ||
                !TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType ||
                this.ShouldPromoteToNullableReference(local) ||
                this.IsTranslatorWidenedDeclaration(local) ||
                (
                    IsAnnotatedNullableReference(
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
                    ) &&
                        this.IsUsedAsNullable(local, this.GetNullabilityScope(local))
                ) {
                return false
            }
            let designation = local
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() as SingleVariableDesignationSyntax
            if designation == nil {
                return false
            }
            let indices = List[int32]()
            var current SyntaxNode = designation
            while true {
                if current.Parent is ParenthesizedVariableDesignationSyntax parenthesized {
                    indices.Insert(0, parenthesized.Variables.IndexOf(cast[VariableDesignationSyntax](current)))
                    current = parenthesized
                } else if current.Parent is DeclarationExpressionSyntax declaration && declaration.Type.IsVar {
                    current = declaration
                } else if current.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} argument {
                    indices.Insert(0, tuple.Arguments.IndexOf(argument))
                    current = tuple
                } else {
                    break
                }
            }
            if indices.Count == 0 ||
                current.Parent is not AssignmentExpressionSyntax assignment ||
                assignment.Left != current {
                return false
            }
            let elementType ITypeSymbol? = NestedTupleElementType(
                this.context.GetRawCSharpExpressionType(assignment.Right, RawRoslynTypeReason.PrePassAnalysis),
                indices
            )
            if elementType == nil || NullabilityImportAdapter.IsDeclaredNullable(elementType) {
                return false
            }
            let declared = DeclaredPositions(flow, local)
            let hasInferred = flow.TryGetInferred(local.OriginalDefinition, out var inferred)
            if declared?.Contains("") == true ||
                (hasInferred && (inferred.Nullable.Contains("") || inferred.Platform.Contains(""))) {
                return false
            }
            return (declared != nil && declared.Count > 0) || (hasInferred && inferred.Nullable.Count > 0)
        }

        /// Issue #5537: makes the recorded nested positions of a storage declaration
        /// nullable when (cref:StoresObliviousContainerElements) holds. A lambda
        /// parameter can also record its own top level (#5541).
        /// @param type The mapped declaration type.
        /// @param symbol The declared storage.
        /// @returns The declaration type to emit.
        private func PromoteObliviousContainerStorage(type GTypeReference?, symbol ISymbol?) GTypeReference? {
            if type is not{} mapped || symbol is not{} declaration {
                return type
            }
            let declared = StorageType(declaration.OriginalDefinition)
            var promoted GTypeReference = mapped
            let positions = this.ObliviousContainerPositions(symbol)
            if positions == nil {
                return promoted
            }
            promoted = PromoteNestedPositions(promoted, declared, positions, "")!!
            if promoted is ArrayTypeReference arrayType &&
                !arrayType.ElementType.IsNullable &&
                this.IsWidenedArrayElementStorage(symbol) {
                promoted = ArrayTypeReference(MakeNullable(arrayType.ElementType)!!, arrayType.Rank){
                    IsNullable = arrayType.IsNullable
                }
            }
            return if positions.Contains("") && !promoted.IsNullable { MakeNullable(promoted) } else { promoted }
        }

        /// Issue #5537: a `params` parameter states the same nullable positions as
        /// other oblivious container storage. A carrier that keeps its type after the
        /// ellipsis (`...[]List[T]`, `...IEnumerable[T]`) is promoted as whole storage;
        /// an array spelled as its element (`...T`) is promoted below position `0`.
        /// @param type The mapped type that follows the ellipsis.
        /// @param mappedType The C# type that `type` spells.
        /// @param parameter The `params` parameter.
        /// @returns The variadic type to emit.
        private func PromoteObliviousParamsElement(
            type GTypeReference?,
            mappedType ITypeSymbol,
            parameter IParameterSymbol
        ) GTypeReference? {
            if this.IsFrozenParamsElement(parameter) {
                return type
            }
            var type = type
            if type != nil && this.NullArgumentParamsElementIsPromoted(parameter) {
                type = if SymbolEqualityComparer.Default.Equals(
                    mappedType,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                    PromoteNestedPositions(type, mappedType, HashSet[string](System.StringComparer.Ordinal){"0"}, "")
                } else {
                    MakeNullable(type)
                }
            }
            if SymbolEqualityComparer.Default.Equals(
                mappedType,
                TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
            ) {
                return this.PromoteObliviousContainerStorage(type, parameter)
            }
            let positions = this.ObliviousContainerPositions(parameter)
            if type == nil ||
                positions == nil ||
                TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not IArrayTypeSymbol arrayType {
                return type
            }
            let element = PromoteNestedPositions(type, arrayType.ElementType, positions, "0.")!!
            return if positions.Contains("0") && !element.IsNullable { MakeNullable(element) } else { element }
        }

        /// Issue #5537: whether (cref:PromoteObliviousParamsElement) makes the expanded
        /// element of a `params` parameter nullable. Position `0` is the array element
        /// or the single type argument of a collection carrier.
        /// @param parameter The `params` parameter.
        /// @returns True when an expanded argument may be nil.
        private func ObliviousParamsElementIsPromoted(parameter IParameterSymbol) bool -> !this.IsFrozenParamsElement(
            parameter
        ) &&
            GetParamsElementType(parameter) != nil &&
            (
                this.ObliviousContainerPositions(parameter)?.Contains("0") == true ||
                    this.NullArgumentParamsElementIsPromoted(parameter)
            )

        private func NullArgumentParamsElementIsPromoted(parameter IParameterSymbol) bool {
            if this.IsFrozenParamsElement(parameter) {
                return false
            }
            return ObliviousNullabilityAnalyzer.IsNullArgumentParamsElementTarget(
                this.context.Compilation,
                parameter,
                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            )
        }

        /// Issue #5537: a construction stored in oblivious container storage spells the
        /// same nullable positions as the storage, so no conversion changes them.
        /// Issue #5541: a construction also spells the positions that its arguments give
        /// its type arguments (`List[string?](lines)`), because the construction states
        /// those type arguments where G# would otherwise infer them.
        /// @param type The mapped constructed type.
        /// @param createdType The constructed C# type.
        /// @param creation The construction.
        /// @returns The constructed type to emit.
        private func PromoteObliviousContainerCreation(
            type GTypeReference?,
            createdType ITypeSymbol?,
            creation ExpressionSyntax
        ) GTypeReference? {
            if type == nil {
                return type
            }
            if creation is BaseObjectCreationExpressionSyntax &&
                this.TryProjectErasedGenericType(
                    this.ResolveValueSink(creation),
                    this.context.GetRawCSharpExpressionType(creation, RawRoslynTypeReason.PrePassAnalysis)
                ) != nil {
                return type
            }
            let positions = HashSet[string](
                this.EffectiveCreationPositions(creation, createdType).Nullable,
                System.StringComparer.Ordinal
            )
            let initializerValue = OutermostTransparentNode(creation, stopAtAssignment: true) as ExpressionSyntax ??
                creation
            // Array, collection-initializer, collection-expression and expanded params
            // elements fill one slot of the sink, which (cref:SinkNullablePositions)
            // already projects. A whole-member initializer write takes the member's contract.
            let wholeParent = initializerValue.Parent
            let model = this.context.SemanticModel
            let fillsSlot = wholeParent is InitializerExpressionSyntax or
                ExpressionElementSyntax ||
                wholeParent is ArgumentSyntax{Parent: BaseArgumentListSyntax} argument &&
                model.GetOperation(argument) is not IArgumentOperation{ArgumentKind: ArgumentKind.Explicit}
            if !fillsSlot &&
                this.ResolveValueSink(creation) is {} sink &&
                (
                    sink is IParameterSymbol{IsParams: true} paramsParameter &&
                        ObliviousNullabilityAnalyzer.IsNullArgumentParamsElementTarget(
                            this.context.Compilation,
                            paramsParameter,
                            this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                        ) ||
                        this.ObliviousContainerPositions(sink)?.Contains("0") == true
                ) {
                positions.Add("0")
            }
            return if positions.Count == 0 { type } else { PromoteNestedPositions(type, createdType, positions, "") }
        }

        // The positions that a construction states: those of the sink that receives it
        // (an `async` method's task result included) and those that its arguments and
        // initializer give its type arguments. The spelling, the constructor arguments
        // and the initializer writes all read these.
        private func CreationSlotHasNullablePositions(
            creation BaseObjectCreationExpressionSyntax,
            createdType ITypeSymbol?,
            slotType ITypeSymbol?
        ) bool {
            if createdType is not INamedTypeSymbol created {
                return false
            }
            let stated = this.EffectiveCreationPositions(creation, createdType)
            if stated.Nullable.Count == 0 {
                return false
            }
            if slotType == nil {
                return true
            }
            let bindings = TypeParameterMap()
            let parameters = FlatTypeArguments(created.OriginalDefinition)
            for var i = 0; i < parameters.Count; i++ {
                if parameters[i] is ITypeParameterSymbol parameter {
                    bindings[parameter] = Subtree(stated, IndexPosition(i))
                }
            }
            var current INamedTypeSymbol? = created.BaseType
            while current != nil {
                Unify(current.OriginalDefinition, created, stated, bindings)
                current = current.BaseType
            }
            for iface in created.AllInterfaces {
                Unify(iface.OriginalDefinition, created, stated, bindings)
            }
            let projected = ObliviousPositionSet()
            Substitute(slotType, bindings, "", projected)
            return projected.Nullable.Count > 0
        }

        private func EffectiveCreationPositions(
            creation ExpressionSyntax,
            createdType ITypeSymbol?,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) ObliviousPositionSet {
            let activeModel = model ?? this.context.SemanticModel
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            let positions = ObliviousPositionSet()
            positions.Nullable.UnionWith(this.SinkNullablePositions(creation, createdType, activeModel, activeFlow))
            if creation is BaseObjectCreationExpressionSyntax objectCreation {
                positions.UnionWith(this.ObliviousCreationPositions(objectCreation, activeModel, activeFlow))
                if creation.Parent is MemberAccessExpressionSyntax member &&
                    member.Parent is InvocationExpressionSyntax call &&
                    this.FreshFactoryResult(call, activeModel) is {} resultParameter {
                    positions.Nullable.Add(IndexPosition(resultParameter.Ordinal))
                }
            }
            if createdType != nil && activeModel.Compilation is CSharpCompilation csharpCompilation {
                let tuplePositions = ObliviousNullabilityAnalyzer.NullableTupleConstructionPositions(
                    csharpCompilation,
                    creation,
                    createdType,
                    nil,
                    Array.Empty[int32](),
                    activeModel,
                    this.context.SiblingCompilations
                )
                for tuplePosition in tuplePositions {
                    positions.Nullable.Add(tuplePosition)
                }
            }
            return positions
        }

        // The nullable positions that the sink of [`value`](paramref) states for it:
        // the storage, enclosing element literal, tuple literal, initializer or
        // `foreach` statement that receives it.
        private func SinkNullablePositions(
            value ExpressionSyntax?,
            valueType ITypeSymbol?,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) HashSet[string] {
            let positions = HashSet[string](System.StringComparer.Ordinal)
            if value == nil {
                return positions
            }
            let activeModel = model ?? this.context.SemanticModel
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            var whole ExpressionSyntax = value
            while true {
                let parent SyntaxNode? = whole.Parent
                let next ExpressionSyntax? = switch parent {
                    case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                    case castExpression is CastExpressionSyntax: castExpression
                    case checkedExpression is CheckedExpressionSyntax: checkedExpression
                    case suppression is PostfixUnaryExpressionSyntax when suppression.IsKind(
                        SyntaxKind.SuppressNullableWarningExpression
                    ): suppression
                    case conditional is ConditionalExpressionSyntax when conditional.Condition != whole: conditional
                    case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression): {
                        let sibling ExpressionSyntax = if coalesce.Left == whole {
                            coalesce.Right
                        } else {
                            coalesce.Left
                        }
                        let siblingType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                            activeModel,
                            sibling,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if SameContainerShape(valueType, siblingType) {
                            if this.ObliviousPositionsOf(sibling, activeModel, activeFlow) is {} siblingFlow {
                                positions.UnionWith(siblingFlow.Nullable)
                                positions.Remove("")
                            }
                            CollectAnnotatedPositions(siblingType, "", positions)
                            if ArgumentStorageSymbol(sibling, activeModel) is {} siblingSymbol &&
                                this.StoredValueContractRequiresType(siblingSymbol) {
                                positions.Add("0")
                            }
                        }
                        coalesce
                    }
                    case arm is SwitchExpressionArmSyntax when arm.Expression == whole: arm.Parent as SwitchExpressionSyntax
                    default: default(ExpressionSyntax?)
                }
                if next == nil {
                    break
                }
                whole = next
            }
            let parent SyntaxNode? = whole.Parent
            if parent is AnonymousObjectMemberDeclaratorSyntax memberDecl &&
                memberDecl.Parent is AnonymousObjectCreationExpressionSyntax anonymousCreation {
                let index = anonymousCreation.Initializers.IndexOf(memberDecl)
                if index >= 0 {
                    let anonymousType = TranslationContext.GetRawCSharpExpressionType(
                        activeModel,
                        anonymousCreation,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol
                    let shape = this.GetScratchMergedAnonymousPropertyTypes(
                        anonymousType,
                        activeModel,
                        anonymousCreation
                    )
                    if index < shape.PropertyTypes.Count &&
                        index < shape.Properties.Count &&
                        SameContainerShape(
                            valueType,
                            TranslationContext.GetRawCSharpPropertyType(
                                shape.Properties[index],
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        ) {
                        CollectGTypeReferenceNullablePositions(
                            shape.PropertyTypes[index],
                            TranslationContext.GetRawCSharpPropertyType(
                                shape.Properties[index],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            "",
                            positions
                        )
                        positions.Remove("")
                    }
                }
                return positions
            }
            if parent is InitializerExpressionSyntax arrayInitializer &&
                arrayInitializer.IsKind(SyntaxKind.ArrayInitializerExpression) {
                let enclosing ExpressionSyntax = EnclosingArrayLiteral(arrayInitializer, 1, activeModel)
                SubtreeInto(this.ObliviousArrayLiteralPositions(enclosing, activeModel, activeFlow), "0", positions)
                positions.Remove("")
                return positions
            }
            if parent is ExpressionElementSyntax{Parent: CollectionExpressionSyntax collection} {
                SubtreeInto(this.ObliviousArrayLiteralPositions(collection, activeModel, activeFlow), "0", positions)
                positions.Remove("")
                return positions
            }
            if parent is SpreadElementSyntax{Parent: CollectionExpressionSyntax spreadCollection} {
                if ElementIsPositionZero(valueType) {
                    let element = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(
                        this.ObliviousArrayLiteralPositions(spreadCollection, activeModel, activeFlow),
                        "0",
                        element
                    )
                    for position in element {
                        positions.Add(JoinPosition("0", position))
                    }
                }
                return positions
            }
            if parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} tupleArgument {
                let tupleType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                    activeModel,
                    tuple,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                SubtreeInto(
                    this.SinkNullablePositions(tuple, tupleType, activeModel, activeFlow),
                    TupleElementPosition(tuple.Arguments.IndexOf(tupleArgument)),
                    positions
                )
                positions.Remove("")
                return positions
            }
            if parent is ForEachStatementSyntax forEach && forEach.Expression == whole {
                let loopSymbol ISymbol? = activeModel.GetDeclaredSymbol(forEach)
                let loopPositions = DeclaredPositions(activeFlow, loopSymbol)
                if loopPositions != nil {
                    let mapped = CollectionPositionsForElement(
                        valueType,
                        StorageType(loopSymbol?.OriginalDefinition),
                        loopPositions,
                        activeModel.Compilation
                    )
                    if mapped != nil {
                        positions.UnionWith(mapped)
                    }
                }
                return positions
            }
            let (creation, member) = this.InitializerWriteTarget(whole, activeModel)
            if creation != nil && member != nil {
                let createdType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                    activeModel,
                    creation,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let slot = MemberPositions(
                    this.EffectiveCreationPositions(creation, createdType, activeModel, activeFlow),
                    createdType,
                    member
                )
                if slot != nil {
                    positions.UnionWith(slot.Nullable)
                    positions.Remove("")
                }
                return positions
            }
            if parent is ArgumentSyntax callArgument && callArgument.Parent?.Parent is ExpressionSyntax argumentCall {
                let (parameter, argumentPrefix) = ArgumentDestination(callArgument, activeModel)
                if parameter != nil && argumentPrefix == "" {
                    let slot = this.CallSlotPositions(
                        argumentCall,
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        activeModel,
                        activeFlow
                    )
                    if slot != nil &&
                        (
                            SameContainerShape(
                                valueType,
                                TranslationContext.GetRawCSharpParameterType(
                                    parameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            ) ||
                                (
                                    ElementIsPositionZero(valueType) &&
                                        ElementIsPositionZero(
                                            TranslationContext.GetRawCSharpParameterType(
                                                parameter,
                                                RawRoslynTypeReason.PrePassAnalysis
                                            )
                                        )
                                )
                        ) {
                        positions.UnionWith(slot.Nullable)
                        positions.Remove("")
                    }
                }
            }
            if parent is AnonymousFunctionExpressionSyntax expressionLambda &&
                expressionLambda.ExpressionBody == whole {
                this.CollectLambdaSinkReturnPositionsForValue(
                    expressionLambda,
                    value,
                    valueType,
                    activeModel,
                    activeFlow,
                    positions
                )
                return positions
            }
            if parent is ReturnStatementSyntax lambdaReturn {
                var enclosingNode SyntaxNode? = lambdaReturn.Parent
                while enclosingNode != nil && !(enclosingNode is AnonymousFunctionExpressionSyntax) {
                    if enclosingNode is LocalFunctionStatementSyntax || enclosingNode is BaseMethodDeclarationSyntax {
                        enclosingNode = nil
                        break
                    }
                    enclosingNode = enclosingNode.Parent
                }
                if enclosingNode is AnonymousFunctionExpressionSyntax blockLambda {
                    this.CollectLambdaSinkReturnPositionsForValue(
                        blockLambda,
                        value,
                        valueType,
                        activeModel,
                        activeFlow,
                        positions
                    )
                    return positions
                }
            }
            let (sink, prefix) = this.DirectValueSink(whole, activeModel)
            let (sinkPositions, sinkType) = this.SinkStorage(sink, activeFlow, activeModel.Compilation)
            let effectiveSinkPositions = HashSet[string](System.StringComparer.Ordinal)
            if sinkPositions != nil {
                effectiveSinkPositions.UnionWith(sinkPositions)
            }
            let resolvedSinkType ITypeSymbol? = if sink is IParameterSymbol paramSink {
                if prefix == "" &&
                    whole.Parent is ArgumentSyntax sinkArgument &&
                    activeModel.GetOperation(sinkArgument) is IArgumentOperation{Parameter: {} bound} sinkOperation &&
                    SymbolEqualityComparer.Default.Equals(bound, paramSink) {
                    this.ProjectedArgumentParameterType(sinkOperation)
                } else {
                    TranslationContext.GetRawCSharpParameterType(paramSink, RawRoslynTypeReason.PrePassAnalysis)
                }
            } else {
                sinkType
            }
            if resolvedSinkType != nil {
                let effectiveSinkType ITypeSymbol = this.TryProjectErasedGenericType(sink, resolvedSinkType) ??
                    resolvedSinkType
                CollectAnnotatedPositions(effectiveSinkType, "", effectiveSinkPositions)
            }
            if sink != nil && resolvedSinkType != nil {
                this.CollectTupleStoragePositions(
                    sink,
                    resolvedSinkType,
                    activeModel,
                    List[int32](),
                    "",
                    effectiveSinkPositions
                )
                if !(sink is IMethodSymbol asyncSink && asyncSink.IsAsync) &&
                    this.StoredValueContractRequiresType(sink) {
                    effectiveSinkPositions.Add("0")
                }
                if sink is IMethodSymbol methodSink &&
                    this.ArrayReturnElementAcceptsNullableSelectorResult(methodSink) {
                    effectiveSinkPositions.Add("0")
                }
                if activeFlow.IsSealed &&
                    activeModel == this.context.SemanticModel &&
                    sink is ILocalSymbol localSink &&
                    this.IsFreshLocalArrayPromotedToNullableElement(localSink) {
                    effectiveSinkPositions.Add("0")
                }
            }
            if effectiveSinkPositions.Count == 0 {
                return positions
            }
            if prefix == "0" {
                if SameContainerShape(valueType, (resolvedSinkType as IArrayTypeSymbol)?.ElementType) {
                    SubtreeInto(effectiveSinkPositions, "0", positions)
                    positions.Remove("")
                }
            } else if SameContainerShape(valueType, resolvedSinkType) ||
                (
                    value is CollectionExpressionSyntax &&
                        ElementIsPositionZero(valueType) &&
                        ElementIsPositionZero(resolvedSinkType)
                ) {
                positions.UnionWith(effectiveSinkPositions)
                positions.Remove("")
            } else if prefix == "" &&
                this.ProjectSinkPositionsToValue(valueType, resolvedSinkType, effectiveSinkPositions) is {} mapped {
                positions.UnionWith(mapped)
                positions.Remove("")
            }
            return positions
        }

        // Recursively projects sink positions into [`valueType`](paramref), descending
        // through matching outer tuple/container shapes so nested hierarchy conversions
        // (such as `(Dictionary<string, string>, int)` into
        // `(IEnumerable<KeyValuePair<string, string>>, int)`) remap their inner paths.
        private func ProjectSinkPositionsToValue(
            valueType ITypeSymbol?,
            sinkType ITypeSymbol?,
            sinkPositions HashSet[string]
        ) HashSet[string]? {
            if valueType == nil || sinkType == nil || sinkPositions.Count == 0 {
                return nil
            }
            if SameContainerShape(valueType, sinkType) {
                let valArgs = PositionArguments(valueType)
                let sinkArgs = PositionArguments(sinkType)
                if valArgs == nil || sinkArgs == nil {
                    return sinkPositions
                }
                let projected = HashSet[string](System.StringComparer.Ordinal)
                for var i = 0; i < valArgs.Count && i < sinkArgs.Count; i++ {
                    let head = IndexPosition(i)
                    let childSink = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(sinkPositions, head, childSink)
                    if childSink.Remove("") {
                        projected.Add(head)
                    }
                    if childSink.Count > 0 &&
                        this.ProjectSinkPositionsToValue(valArgs[i], sinkArgs[i], childSink) is {} mappedChild {
                        for pos in mappedChild {
                            if pos != "" {
                                projected.Add(JoinPosition(head, pos))
                            }
                        }
                    }
                }
                return if projected.Count > 0 { projected } else { nil }
            }
            return MapSinkPositionsThroughHierarchy(valueType, sinkType, sinkPositions)
        }

        private func IsOneDimensionalArrayViewInterface(type INamedTypeSymbol) bool {
            return switch type.OriginalDefinition.SpecialType {
                case SpecialType.System_Collections_Generic_IEnumerable_T: true
                case SpecialType.System_Collections_Generic_ICollection_T: true
                case SpecialType.System_Collections_Generic_IList_T: true
                case SpecialType.System_Collections_Generic_IReadOnlyCollection_T: true
                case SpecialType.System_Collections_Generic_IReadOnlyList_T: true
                default: false
            }
        }

        // Issue #4321: a sink that views the value through a generic base or interface
        // (`IEnumerable<string?[]>` receiving a `List<string[]>`) states the value's own
        // positions through that view. Only positions that the view does not reach
        // strictly covariantly are needed: an array or invariant argument nested in it.
        private func MapSinkPositionsThroughHierarchy(
            valueType ITypeSymbol?,
            sinkType ITypeSymbol?,
            sinkPositions HashSet[string]
        ) HashSet[string]? {
            if valueType is IArrayTypeSymbol{Rank: 1} arrayValue &&
                sinkType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} arrayViewSink &&
                IsOneDimensionalArrayViewInterface(arrayViewSink) {
                let sinkElementType = arrayViewSink.TypeArguments[0]
                let valueElementType = arrayValue.ElementType
                let needed = HashSet[string](System.StringComparer.Ordinal)
                let elementSubtree = HashSet[string](System.StringComparer.Ordinal)
                for position in sinkPositions {
                    if position != "" && !PositionIsStrictlyCovariantToRoot(arrayViewSink, position) {
                        if position == "0" {
                            needed.Add("0")
                        } else if position.StartsWith("0.", System.StringComparison.Ordinal) {
                            elementSubtree.Add(position.Substring(2))
                        }
                    }
                }
                if elementSubtree.Count > 0 &&
                    ProjectElementSinkPositions(valueElementType, sinkElementType, elementSubtree) is {} mappedElement {
                    for rel in mappedElement {
                        needed.Add(JoinPosition("0", rel))
                    }
                }
                return if needed.Count > 0 { needed } else { nil }
            }
            if valueType is not INamedTypeSymbol{IsGenericType: true} value ||
                sinkType is not INamedTypeSymbol{IsGenericType: true} sink {
                return nil
            }
            let definition = value.OriginalDefinition
            var view INamedTypeSymbol? = nil
            var current INamedTypeSymbol? = definition.BaseType
            while current != nil {
                if SymbolEqualityComparer.Default.Equals(current.OriginalDefinition, sink.OriginalDefinition) {
                    view = current
                }
                current = current.BaseType
            }
            for iface in definition.AllInterfaces {
                if SymbolEqualityComparer.Default.Equals(iface.OriginalDefinition, sink.OriginalDefinition) {
                    if view != nil {
                        return nil
                    }
                    view = iface
                }
            }
            if view == nil {
                return nil
            }
            let needed = ObliviousPositionSet()
            for position in sinkPositions {
                if position != "" && !PositionIsStrictlyCovariantToRoot(sink, position) {
                    needed.Nullable.Add(position)
                }
            }
            if needed.IsEmpty {
                return nil
            }
            let bindings = TypeParameterMap()
            Unify(view, sink, needed, bindings)
            let projected = ObliviousPositionSet()
            Substitute(definition, bindings, "", projected)
            return if projected.Nullable.Count > 0 { projected.Nullable } else { nil }
        }

        private func ProjectElementSinkPositions(
            valueType ITypeSymbol?,
            sinkType ITypeSymbol?,
            sinkPositions HashSet[string]
        ) HashSet[string]? {
            if valueType == nil || sinkType == nil || sinkPositions.Count == 0 {
                return nil
            }
            if SymbolEqualityComparer.Default.Equals(valueType, sinkType) {
                return HashSet[string](sinkPositions, System.StringComparer.Ordinal)
            }
            if valueType is IArrayTypeSymbol{Rank: 1} valArray && sinkType is IArrayTypeSymbol{Rank: 1} sinkArray {
                let result = HashSet[string](System.StringComparer.Ordinal)
                let nested = HashSet[string](System.StringComparer.Ordinal)
                for position in sinkPositions {
                    if position == "0" {
                        result.Add("0")
                    } else if position.StartsWith("0.", System.StringComparison.Ordinal) {
                        nested.Add(position.Substring(2))
                    }
                }
                if nested.Count > 0 &&
                    ProjectElementSinkPositions(
                        valArray.ElementType,
                        sinkArray.ElementType,
                        nested
                    ) is {} mappedNested {
                    for rel in mappedNested {
                        result.Add(JoinPosition("0", rel))
                    }
                }
                return if result.Count > 0 { result } else { nil }
            }
            if valueType is INamedTypeSymbol{IsGenericType: true} valNamed &&
                sinkType is INamedTypeSymbol{IsGenericType: true} sinkNamed &&
                SymbolEqualityComparer.Default.Equals(valNamed.OriginalDefinition, sinkNamed.OriginalDefinition) {
                let valArgs = FlatTypeArguments(valNamed)
                let sinkArgs = FlatTypeArguments(sinkNamed)
                if valArgs.Count == sinkArgs.Count {
                    let result = HashSet[string](System.StringComparer.Ordinal)
                    for var i = 0; i < valArgs.Count; i++ {
                        let idxStr = IndexPosition(i)
                        let idxPrefix = idxStr + "."
                        let childSubtree = HashSet[string](System.StringComparer.Ordinal)
                        for position in sinkPositions {
                            if position == idxStr {
                                result.Add(idxStr)
                            } else if position.StartsWith(idxPrefix, System.StringComparison.Ordinal) {
                                childSubtree.Add(position.Substring(idxPrefix.Length))
                            }
                        }
                        if childSubtree.Count > 0 &&
                            ProjectElementSinkPositions(valArgs[i], sinkArgs[i], childSubtree) is {} mappedChild {
                            for rel in mappedChild {
                                result.Add(JoinPosition(idxStr, rel))
                            }
                        }
                    }
                    return if result.Count > 0 { result } else { nil }
                }
            }
            return MapSinkPositionsThroughHierarchy(valueType, sinkType, sinkPositions)
        }

        private func DirectValueSink(whole ExpressionSyntax, model SemanticModel? = nil)(Sink ISymbol?, Prefix string) {
            let activeModel = model ?? this.context.SemanticModel
            return switch whole.Parent {
                case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator}: (
                    activeModel.GetDeclaredSymbol(declarator),
                    ""
                )
                case EqualsValueClauseSyntax{Parent: PropertyDeclarationSyntax property}: (
                    activeModel.GetDeclaredSymbol(property),
                    ""
                )
                case assignment is AssignmentExpressionSyntax when assignment.IsKind(
                    SyntaxKind.SimpleAssignmentExpression
                ) &&
                    assignment.Right == whole: if activeModel.GetSymbolInfo(assignment.Left).Symbol is {} assigned &&
                        assigned is not IFieldSymbol{ContainingType: {IsTupleType: true}} {
                        (assigned, "")
                    } else if ObliviousNullabilityAnalyzer.TryResolveTupleContainerSource(
                        assignment.Left,
                        activeModel,
                        out var containerOwner,
                        out _,
                        out var containerPrefix,
                        unwrapSuppressions: true
                    ) {
                        (containerOwner, containerPrefix)
                    } else {
                        (default(ISymbol?), "")
                    }
                case argument is ArgumentSyntax: ArgumentDestination(argument, activeModel)
                case returnStatement is ReturnStatementSyntax: (
                    activeModel.GetEnclosingSymbol(returnStatement.SpanStart) as IMethodSymbol,
                    ""
                )
                case yieldStatement is YieldStatementSyntax: (
                    activeModel.GetEnclosingSymbol(yieldStatement.SpanStart) as IMethodSymbol,
                    "0"
                )
                case arrow is ArrowExpressionClauseSyntax: (
                    activeModel.GetEnclosingSymbol(arrow.Expression.SpanStart),
                    ""
                )
                default: (default(ISymbol?), "")
            }
        }

        // The declared positions and type of the storage that receives a value. An
        // `async` method receives its task's result, and a property or indexer
        // accessor stands for its property.
        private func SinkStorage(resolved ISymbol?, flow ObliviousContainerFlow? = nil, compilation Compilation? = nil)(
            Positions HashSet[string]?,
            Type ITypeSymbol?
        ) {
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            let activeCompilation = compilation ?? this.context.Compilation
            let sink ISymbol? = AccessorStorage(resolved)
            var positions = this.EffectiveDeclaredPositions(activeFlow, sink, activeCompilation)
            if positions == nil &&
                activeFlow.IsSealed &&
                sink is ILocalSymbol &&
                activeFlow.TryGetInferred(sink.OriginalDefinition, out var inferred) &&
                inferred.Nullable.Count > 0 {
                let nested = HashSet[string](inferred.Nullable, System.StringComparer.Ordinal)
                nested.Remove("")
                if nested.Count > 0 {
                    positions = nested
                }
            }
            let type ITypeSymbol? = StorageType(sink?.OriginalDefinition)
            if sink is IMethodSymbol method && method.IsAsync && IsGenericTaskLike(type) {
                let result = HashSet[string](System.StringComparer.Ordinal)
                if positions != nil {
                    SubtreeInto(positions, "0", result)
                    result.Remove("")
                }
                return (result, (type as INamedTypeSymbol)!!.TypeArguments[0])
            }
            return (positions, type)
        }

        /// Issue #5541: an explicit type argument of a generic call spells the positions
        /// that the arguments give its type parameter (`Id[[]string?](lines)`), so the
        /// argument converts without an unchecked nested conversion.
        /// @param type The mapped type argument.
        /// @param typeArgument The C# type argument.
        /// @param invocation The call.
        /// @param index The index of the type argument.
        /// @returns The type argument to emit.
        private func PromoteObliviousTypeArgument(
            type GTypeReference?,
            typeArgument ITypeSymbol?,
            invocation InvocationExpressionSyntax,
            index int32
        ) GTypeReference? {
            if type == nil ||
                typeArgument == nil ||
                this.context.SemanticModel.GetOperation(invocation) is not IInvocationOperation operation {
                return type
            }
            let definition = operation.TargetMethod.OriginalDefinition
            if index >= definition.TypeParameters.Length {
                return type
            }
            let targetTypeParam = definition.TypeParameters[index]
            let model = this.context.SemanticModel
            let flow = this.ObliviousContainerFlowState()
            let bindings = TypeParameterMap()
            this.SeedReceiverTypeArgumentBindings(invocation, operation.TargetMethod, model, flow, bindings)
            this.InferObliviousTypeArguments(
                invocation,
                definition.TypeParameters,
                operation.Arguments,
                true,
                model,
                flow,
                bindings
            )
            // Issue #6113 / #4321: when an unconstrained C# type parameter lowered `T?`
            // to `T` in a container parameter (`T?[]`, `List<T?>`), an argument whose C#
            // element type is already annotated nullable (`string?[]`, `List<string?>`)
            // requires the explicit type argument to carry `string?` so invariant
            // container parameters bind.
            for argument in operation.Arguments {
                if argument.Parameter is {} parameter &&
                    MentionsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    ) &&
                    TranslationContext.GetRawCSharpOpType(
                        argument.Value,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is {} argType &&
                    this.TryProjectErasedGenericType(parameter, argType) == nil {
                    let annotated = ObliviousPositionSet()
                    CollectAnnotatedPositions(argType, "", annotated.Nullable)
                    if !annotated.IsEmpty {
                        Unify(
                            TranslationContext.GetRawCSharpParameterType(
                                parameter.OriginalDefinition,
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            argType,
                            annotated,
                            bindings
                        )
                    }
                }
            }
            this.UnifyReturnSinkTypeArguments(invocation, operation, model, flow, bindings)
            RefineMethodTypeArgumentBindings(operation.TargetMethod, bindings, flow: flow)
            if !bindings.TryGetValue(targetTypeParam, out var bound) {
                return type
            }
            let nested = HashSet[string](System.StringComparer.Ordinal)
            for position in bound.Nullable {
                if position != "" && IsPromotablePosition(typeArgument, position, includeOblivious: true) {
                    nested.Add(position)
                }
            }
            let promoted = PromoteNestedPositions(type, typeArgument, nested, "")
            return if bound.Nullable.Contains("") &&
                !NullableTypeArgumentViolatesTranslatedConstraints(targetTypeParam, flow: flow) &&
                IsNonNullReferencePosition(typeArgument, includeOblivious: true) &&
                !promoted!!.IsNullable {
                MakeNullable(promoted)
            } else {
                promoted
            }
        }

        private func SeedReceiverTypeArgumentBindings(
            call ExpressionSyntax,
            symbol ISymbol,
            model SemanticModel,
            flow ObliviousContainerFlow,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet]
        ) {
            let receiver ExpressionSyntax? = if symbol is IMethodSymbol{MethodKind: MethodKind.DelegateInvoke} &&
                call is InvocationExpressionSyntax delegateCall {
                switch delegateCall.Expression {
                    case target is MemberAccessExpressionSyntax when target.Name.Identifier.ValueText == "Invoke" &&
                        model.GetSymbolInfo(target).Symbol is IMethodSymbol{MethodKind: MethodKind.DelegateInvoke}:
                    target.Expression
                    case binding is MemberBindingExpressionSyntax when binding.Name.Identifier.ValueText == "Invoke" &&
                        model.GetSymbolInfo(binding).Symbol is IMethodSymbol{MethodKind: MethodKind.DelegateInvoke}:
                    ConditionalReceiver(binding)
                    default: delegateCall.Expression
                }
            } else {
                MemberReceiver(call)
            }
            let reduced = symbol is IMethodSymbol method && method.ReducedFrom != nil
            if receiver != nil &&
                !symbol.IsStatic &&
                !reduced &&
                symbol.ContainingType != nil &&
                !(receiver is BaseExpressionSyntax || receiver is ThisExpressionSyntax) {
                let receiverPositions = this.ObliviousPositionsOf(receiver, model, flow)
                if receiverPositions != nil {
                    Unify(
                        symbol.ContainingType.OriginalDefinition,
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            receiver,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        receiverPositions,
                        bindings
                    )
                }
            }
        }

        private func UnifyReturnSinkTypeArguments(
            invocation InvocationExpressionSyntax,
            operation IInvocationOperation,
            model SemanticModel,
            flow ObliviousContainerFlow,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
            precomputedSinkPositions HashSet[string]? = nil
        ) {
            let definition = operation.TargetMethod.OriginalDefinition
            if !MentionsTypeParameter(
                TranslationContext.GetRawCSharpReturnType(definition, RawRoslynTypeReason.PrePassAnalysis)
            ) {
                return
            }
            let sinkPositions = precomputedSinkPositions ??
                this.SinkNullablePositions(
                    invocation,
                    TranslationContext.GetRawCSharpReturnType(
                        operation.TargetMethod,
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    model,
                    flow
                )
            if sinkPositions.Count == 0 {
                return
            }
            let byRefTypeParams = CollectByRefTypeParameters(operation)
            let carried = ObliviousPositionSet()
            carried.Nullable.UnionWith(sinkPositions)
            let sinkBindings = TypeParameterMap()
            Unify(
                TranslationContext.GetRawCSharpReturnType(definition, RawRoslynTypeReason.PrePassAnalysis),
                TranslationContext.GetRawCSharpReturnType(operation.TargetMethod, RawRoslynTypeReason.PrePassAnalysis),
                carried,
                sinkBindings
            )
            for entry in sinkBindings {
                let tp = entry.Key
                if byRefTypeParams.Contains(tp) {
                    continue
                }
                let tpIndex = definition.TypeParameters.IndexOf(tp)
                let boundTypeArg ITypeSymbol? = if tpIndex >= 0 &&
                    tpIndex < operation.TargetMethod.TypeArguments.Length {
                    operation.TargetMethod.TypeArguments[tpIndex]
                } else {
                    nil
                }
                for position in entry.Value.Nullable {
                    if position == "" && NullableTypeArgumentViolatesTranslatedConstraints(tp, flow: flow) {
                        continue
                    }
                    if bindings.TryGetValue(tp, out var existing) && existing.Nullable.Contains(position) {
                        continue
                    }
                    if boundTypeArg != nil &&
                        this.ReturnSinkPromotionInvalidatesAnyArgument(operation, tp, position, boundTypeArg) {
                        continue
                    }
                    if !bindings.TryGetValue(tp, out var target) {
                        target = ObliviousPositionSet()
                        bindings[tp] = target
                    }
                    target.Nullable.Add(position)
                }
            }
            RefineMethodTypeArgumentBindings(operation.TargetMethod, bindings, byRefTypeParams, flow: flow)
        }

        private func PromoteInferredGenericCallTypeArguments(invocation InvocationExpressionSyntax) IReadOnlyList[
            GTypeReference
        ]? {
            if this.context.SemanticModel.GetOperation(invocation) is not IInvocationOperation operation ||
                !operation.TargetMethod.IsGenericMethod ||
                operation.TargetMethod.TypeArguments.IsDefaultOrEmpty {
                return nil
            }
            let method = operation.TargetMethod
            // A generic local function is emitted as a generic `let` function that
            // takes type arguments, so it takes the same sink promotion.
            if method.MethodKind != MethodKind.Ordinary &&
                method.MethodKind != MethodKind.ReducedExtension &&
                method.MethodKind != MethodKind.LocalFunction {
                return nil
            }
            let definition = method.OriginalDefinition
            if !MentionsTypeParameter(
                TranslationContext.GetRawCSharpReturnType(definition, RawRoslynTypeReason.PrePassAnalysis)
            ) ||
                method.TypeArguments.Any((t ITypeSymbol) -> t.TypeKind == TypeKind.Error) {
                return nil
            }
            let sinkPositions = this.SinkNullablePositions(
                invocation,
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
            )
            if sinkPositions.Count == 0 &&
                TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol assignedArrayType &&
                this.TryGetAssignedInferredArrayInitializer(
                    invocation,
                    out var lhsDepthOffset
                ) is {} assignedInitArray {
                let initComponent = this.GetImplicitArrayComponent(assignedInitArray)
                if this.typeMapper.Map(
                    NullabilityImportAdapter.WithDeclaredNonNull(assignedArrayType),
                    this.context,
                    invocation.GetLocation()
                ) is ArrayTypeReference mappedArrayRef {
                    let promotedElem = this.PromoteImplicitArrayLevel(
                        mappedArrayRef.ElementType,
                        assignedArrayType.ElementType,
                        assignedInitArray,
                        initComponent.Levels,
                        initComponent.Depth + lhsDepthOffset
                    )
                    if promotedElem != nil && !object.ReferenceEquals(promotedElem, mappedArrayRef.ElementType) {
                        CollectGTypeReferenceNullablePositions(
                            ArrayTypeReference(promotedElem, mappedArrayRef.Rank),
                            assignedArrayType,
                            "",
                            sinkPositions
                        )
                    }
                }
            }
            // Only skip return-sink positions reachable strictly through covariant (`out`)
            // interface slots; nested mutable containers (`IEnumerable<List<T>>`,
            // `IEnumerable<T[]>`) remain invariant and still require promotion.
            sinkPositions.RemoveWhere(
                (position string) -> PositionIsStrictlyCovariantToRoot(
                    TranslationContext.GetRawCSharpReturnType(definition, RawRoslynTypeReason.PrePassAnalysis),
                    position
                )
            )
            if sinkPositions.Count == 0 {
                return nil
            }
            let model = this.context.SemanticModel
            let flow = this.ObliviousContainerFlowState()
            let bindings = TypeParameterMap()
            this.SeedReceiverTypeArgumentBindings(invocation, method, model, flow, bindings)
            this.InferObliviousTypeArguments(
                invocation,
                definition.TypeParameters,
                operation.Arguments,
                true,
                model,
                flow,
                bindings
            )
            this.UnifyReturnSinkTypeArguments(invocation, operation, model, flow, bindings, sinkPositions)
            if bindings.Count == 0 {
                return nil
            }
            let byRefTypeParams = CollectByRefTypeParameters(operation)
            var anyPromoted = false
            let result = List[GTypeReference](method.TypeArguments.Length)
            for var i = 0; i < method.TypeArguments.Length; i++ {
                let typeArg = method.TypeArguments[i]
                let typeParam = definition.TypeParameters[i]
                var mapped = this.typeMapper.Map(typeArg, this.context, invocation.GetLocation())!!
                if !byRefTypeParams.Contains(typeParam) &&
                    bindings.TryGetValue(typeParam, out var bound) &&
                    !bound.IsEmpty {
                    let nested = HashSet[string](System.StringComparer.Ordinal)
                    for position in bound.Nullable {
                        if position != "" && IsPromotablePosition(typeArg, position, includeOblivious: true) {
                            nested.Add(position)
                        }
                    }
                    if nested.Count > 0 {
                        let next = PromoteNestedPositions(mapped, typeArg, nested, "")!!
                        if !object.ReferenceEquals(next, mapped) {
                            mapped = next
                            anyPromoted = true
                        }
                    }
                    if bound.Nullable.Contains("") &&
                        !NullableTypeArgumentViolatesTranslatedConstraints(typeParam, flow: flow) &&
                        typeArg.IsReferenceType &&
                        typeArg is not ITypeParameterSymbol {
                        if IsNonNullReferencePosition(typeArg, includeOblivious: true) && !mapped.IsNullable {
                            mapped = MakeNullable(mapped)!!
                            anyPromoted = true
                        } else if mapped.IsNullable &&
                            IsAnnotatedNullableReference(typeArg) &&
                            IsGenericTaskLike(
                                TranslationContext.GetRawCSharpReturnType(
                                    definition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            ) {
                            // `Task.FromResult(sessions.FirstOrDefault(...))` returning into `Task<T?>`:
                            // Roslyn inferred `T?`, while G# infers from the argument unless spelled.
                            anyPromoted = true
                        }
                    }
                }
                result.Add(mapped)
            }
            return if anyPromoted { result } else { nil }
        }

        private func PromoteCastTargetType(
            cast CastExpressionSyntax,
            sourceSymbol ITypeSymbol?,
            targetSymbol ITypeSymbol,
            mappedTarget GTypeReference
        ) GTypeReference {
            if !this.IsObliviousCompilation() && !this.ObliviousContainerFlowState().HasNullable {
                return mappedTarget
            }
            let castPositions = HashSet[string](System.StringComparer.Ordinal)
            let sinkPositions = this.SinkNullablePositions(cast, targetSymbol)
            if sinkPositions.Count > 0 {
                castPositions.UnionWith(sinkPositions)
            }
            var outerCast ExpressionSyntax = cast
            while outerCast.Parent is ParenthesizedExpressionSyntax outerParen {
                outerCast = outerParen
            }
            if outerCast.Parent is MemberAccessExpressionSyntax{
                Name: {Identifier: {ValueText: "ToArray" or "ToList"}},
                Parent: InvocationExpressionSyntax matCall
            } &&
                ElementIsPositionZero(targetSymbol) &&
                this.context.GetRawCSharpExpressionType(matCall, RawRoslynTypeReason.PrePassAnalysis) is {} matType {
                let matSinkPositions = this.SinkNullablePositions(matCall, matType)
                if matSinkPositions.Count > 0 {
                    castPositions.UnionWith(matSinkPositions)
                }
            }
            if this.IsObliviousCompilation() && sourceSymbol != nil {
                let siblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                let sourceAnnotated = ObliviousPositionSet()
                CollectAnnotatedPositions(sourceSymbol, "", sourceAnnotated.Nullable)
                if this.ObliviousValuePositions(cast.Expression) is {} flowPositions {
                    sourceAnnotated.UnionWith(flowPositions)
                }
                if !sourceAnnotated.IsEmpty ||
                    ObliviousNullabilityAnalyzer.HasPromotedImplementedInterface(
                        this.context.Compilation,
                        sourceSymbol,
                        siblings
                    ) {
                    let mapped = MapToStorageType(
                        sourceSymbol,
                        targetSymbol,
                        sourceAnnotated,
                        this.context.Compilation,
                        siblings
                    )
                    if mapped != nil {
                        castPositions.UnionWith(mapped.Nullable)
                    }
                }
            }
            castPositions.Remove("")
            return if castPositions.Count == 0 {
                mappedTarget
            } else {
                PromoteNestedPositions(mappedTarget, targetSymbol, castPositions, "")!!
            }
        }

        private func CastFlowsIntoNullableObjectSink(cast CastExpressionSyntax) bool {
            var current SyntaxNode? = cast
            while current != nil {
                if current is AnonymousFunctionExpressionSyntax lambda {
                    return this.LambdaResultFlowsToNullableSink(lambda)
                }
                if current is StatementSyntax || current is MemberDeclarationSyntax {
                    break
                }
                current = current.Parent
            }
            return false
        }

        private func CollectWidenedImplicitArrayPositions(
            value ExpressionSyntax,
            widenedArray IArrayTypeSymbol
        ) HashSet[string] {
            let positions = HashSet[string](System.StringComparer.Ordinal)
            let underlying = List[ImplicitArrayCreationExpressionSyntax]()
            this.CollectUnderlyingImplicitArrays(value, underlying)
            if underlying.Count == 0 {
                return positions
            }
            if this.typeMapper.Map(
                NullabilityImportAdapter.WithDeclaredNonNull(widenedArray),
                this.context,
                value.GetLocation()
            ) is not ArrayTypeReference mappedArrayRef {
                return positions
            }
            let targetRank = this.CountArrayDimensions(widenedArray)
            for implicitArr in underlying {
                using let _ = this.context.UseSemanticModelFor(implicitArr.SyntaxTree)
                if this.ImplicitArrayDelegateSlotIsDeclared(implicitArr) {
                    continue
                }
                let arrType = this.context.GetRawCSharpExpressionType(
                    implicitArr,
                    RawRoslynTypeReason.PrePassAnalysis
                ) as IArrayTypeSymbol
                let depthOffset = if arrType != nil {
                    Math.Max(0, this.CountArrayDimensions(arrType) - targetRank)
                } else {
                    0
                }
                let component = this.GetImplicitArrayComponent(implicitArr)
                let promotedElem = this.PromoteImplicitArrayLevel(
                    mappedArrayRef.ElementType,
                    widenedArray.ElementType,
                    implicitArr,
                    component.Levels,
                    component.Depth + depthOffset
                )
                if promotedElem != nil && !object.ReferenceEquals(promotedElem, mappedArrayRef.ElementType) {
                    CollectGTypeReferenceNullablePositions(
                        ArrayTypeReference(promotedElem, mappedArrayRef.Rank),
                        widenedArray,
                        "",
                        positions
                    )
                }
            }
            return positions
        }

        // Tuple storage uses flat Roslyn indexes. Generic inference uses CLR Rest positions.
        private func CollectTupleStoragePositions(
            storage ISymbol,
            declared ITypeSymbol?,
            model SemanticModel,
            path List[int32],
            prefix string,
            positions HashSet[string]
        ) {
            if path.Count > 0 &&
                declared?.IsReferenceType == true &&
                (
                    NullabilityImportAdapter.IsDeclaredNullable(declared) ||
                        ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                            model.Compilation as CSharpCompilation,
                            storage,
                            path,
                            this.context.SiblingCompilations
                        )
                ) {
                positions.Add(prefix)
            }
            let arguments IReadOnlyList[ITypeSymbol]? = switch declared {
                case array is IArrayTypeSymbol: []ITypeSymbol{array.ElementType}
                case tuple is INamedTypeSymbol{IsTupleType: true}: tuple
                    .TupleElements
                    .Select(
                        (element IFieldSymbol) -> TranslationContext.GetRawCSharpFieldType(
                            element,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    )
                    .ToList()
                case named is INamedTypeSymbol: named.TypeArguments
                default: default(IReadOnlyList[ITypeSymbol]?)
            }
            if arguments == nil {
                return
            }
            for var i = 0; i < arguments.Count; i++ {
                path.Add(i)
                let position = if declared is INamedTypeSymbol{IsTupleType: true} {
                    TupleElementPosition(i)
                } else {
                    IndexPosition(i)
                }
                this.CollectTupleStoragePositions(
                    storage,
                    arguments[i],
                    model,
                    path,
                    JoinPosition(prefix, position),
                    positions
                )
                path.RemoveAt(path.Count - 1)
            }
        }

        /// Issue #5541: an `async` method or a task-returning declaration spells the
        /// positions of its task's result.
        /// @param type The mapped awaited type.
        /// @param awaitedType The C# awaited type.
        /// @param symbol The method.
        /// @returns The awaited type to emit.
        private func PromoteObliviousAwaitedResult(
            type GTypeReference?,
            awaitedType ITypeSymbol,
            symbol IMethodSymbol?
        ) GTypeReference? {
            let positions = this.ObliviousContainerPositions(symbol)
            if type == nil || positions == nil {
                return type
            }
            let awaited = HashSet[string](System.StringComparer.Ordinal)
            SubtreeInto(positions, "0", awaited)
            let promoteTopLevel = awaited.Remove("") &&
                awaitedType.IsReferenceType &&
                awaitedType is not ITypeParameterSymbol &&
                CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(awaitedType) &&
                NullabilityImportAdapter.IsDeclaredOblivious(awaitedType)
            var result = if awaited.Count == 0 { type } else { PromoteNestedPositions(type, awaitedType, awaited, "") }
            if promoteTopLevel && result != nil && !result.IsNullable {
                result = MakeNullable(result)
            }
            return result
        }

        /// Issue #5537: whether an array construction stored in oblivious container
        /// storage has a nullable element.
        /// @param creation The array construction.
        /// @returns True when the element type is nullable.
        private func ObliviousContainerSinkPromotesArrayElement(creation ExpressionSyntax?) bool -> this
            .ObliviousArrayLiteralPositions(creation)
            .Contains("0")

        /// Issue #5541: the element type that an array construction, a bare array
        /// initializer or a collection expression states: the whole position subtree
        /// below its element position `0`, as a construction states its type
        /// arguments (`new[] { lines }` is `[][]string?{lines}`). Every array literal
        /// emitter asks this.
        /// @param elementType The mapped element type.
        /// @param elementTypeSymbol The C# element type.
        /// @param literal The construction, initializer or collection expression.
        /// @returns The element type to emit.
        private func PromoteObliviousArrayElement(
            elementType GTypeReference?,
            elementTypeSymbol ITypeSymbol?,
            literal ExpressionSyntax?
        ) GTypeReference? {
            if elementType == nil || elementTypeSymbol == nil {
                return elementType
            }
            let positions = this.ObliviousArrayLiteralPositions(literal)
            let (sink, elementPosition) = this.ResolveArrayStorageSink(literal)
            var current = elementTypeSymbol
            var position = elementPosition
            var relativePosition = "0"
            while true {
                if this.IsWidenedArrayElementStorage(sink, position) &&
                    !(
                        relativePosition == "0" &&
                            literal != nil &&
                            this.IsConditionalArmWithNonNullArraySibling(literal) &&
                            !this.ElementLiteralHasOwnNullableElement(literal, this.context.SemanticModel)
                    ) {
                    positions.Add(relativePosition)
                }
                if current is not IArrayTypeSymbol array {
                    break
                }
                current = array.ElementType
                position = JoinPosition(position, "0")
                relativePosition = JoinPosition(relativePosition, "0")
            }
            return if positions.Count == 0 {
                elementType
            } else {
                PromoteNestedPosition(elementType, elementTypeSymbol, positions, "0")
            }
        }

        /// Issue #5541: a collection expression that builds a class (`List<T> l = [x]`)
        /// states the same positions as an array literal, below its type argument.
        /// @param type The mapped target type.
        /// @param targetType The C# target type.
        /// @param collection The collection expression.
        /// @returns The target type to emit.
        private func PromoteObliviousCollectionTarget(
            type GTypeReference?,
            targetType ITypeSymbol?,
            collection CollectionExpressionSyntax
        ) GTypeReference? {
            let positions = this.ObliviousArrayLiteralPositions(collection)
            positions.Remove("")
            return if positions.Count == 0 { type } else { PromoteNestedPositions(type, targetType, positions, "") }
        }

        // The nullable positions of an array literal's type: those of the sink that
        // receives it (an `async` method's task result included) and those that its
        // elements give it.
        private func ObliviousArrayLiteralPositions(
            literal ExpressionSyntax?,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) HashSet[string] {
            if literal == nil {
                return HashSet[string](System.StringComparer.Ordinal)
            }
            let activeModel = model ?? this.context.SemanticModel
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            let literalType ITypeSymbol? = ElementLiteralType(literal, activeModel)
            let positions = if literalType is IArrayTypeSymbol || literal is CollectionExpressionSyntax {
                this.SinkNullablePositions(literal, literalType, activeModel, activeFlow)
            } else {
                HashSet[string](System.StringComparer.Ordinal)
            }
            if IsElementLiteral(literal) {
                let own = this.ObliviousPositionsOf(literal, activeModel, activeFlow)
                if own != nil {
                    positions.UnionWith(own.Nullable)
                }
            }
            // Do not widen a conditional-arm array literal from the sink when
            // its sibling arm is a non-literal non-nullable array (`[]T`),
            // which would break GS0263 branch agreement (`[]T` vs `[]T?`),
            // unless the literal's own elements require a nullable element type.
            if positions.Contains("0") &&
                literalType is IArrayTypeSymbol &&
                this.IsConditionalArmWithNonNullArraySibling(literal, activeModel, activeFlow) &&
                !this.ElementLiteralHasOwnNullableElement(literal, activeModel, activeFlow) {
                positions.Remove("0")
            }
            if literalType != nil && activeModel.Compilation is CSharpCompilation csharpCompilation {
                let tuplePositions = ObliviousNullabilityAnalyzer.NullableTupleConstructionPositions(
                    csharpCompilation,
                    literal,
                    literalType,
                    nil,
                    Array.Empty[int32](),
                    activeModel,
                    this.context.SiblingCompilations
                )
                for tuplePosition in tuplePositions {
                    positions.Add(tuplePosition)
                }
            }
            return positions
        }

        private func IsConditionalArmWithNonNullArraySibling(
            literal ExpressionSyntax,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) bool {
            let activeModel = model ?? this.context.SemanticModel
            if activeModel.GetNullableContext(literal.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) {
                return false
            }
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            var arm ExpressionSyntax = literal
            while arm.Parent is ParenthesizedExpressionSyntax parenArm {
                arm = parenArm
            }
            if arm.Parent is not ConditionalExpressionSyntax condArm ||
                (condArm.WhenTrue != arm && condArm.WhenFalse != arm) {
                return false
            }
            let siblingArm = Unparenthesize(if condArm.WhenTrue == arm { condArm.WhenFalse } else { condArm.WhenTrue })
            return siblingArm != nil &&
                !IsElementLiteral(siblingArm) &&
                !(siblingArm is ArrayCreationExpressionSyntax) &&
                !IsNullOrDefaultLiteral(siblingArm) &&
                TranslationContext.GetRawCSharpExpressionType(
                    activeModel,
                    siblingArm,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol siblingArr &&
                !NullabilityImportAdapter.IsElementDeclaredNullable(siblingArr) &&
                !NullabilityImportAdapter.IsDeclaredNullable(siblingArr.ElementType) &&
                this.ObliviousPositionsOf(siblingArm, activeModel, activeFlow)?.Nullable.Contains("0") != true
        }

        private func ElementExpressionIsOwnNullable(
            el ExpressionSyntax,
            model SemanticModel,
            activeFlow ObliviousContainerFlow
        ) bool {
            let unwrapped = Unparenthesize(el)
            let elSym ISymbol? = if unwrapped != nil {
                model.GetSymbolInfo(unwrapped).Symbol
            } else {
                default(ISymbol?)
            }
            return this.IsNullPreservingElementExpression(el, model) ||
                this.IsNullDataRowRead(el, model) ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpExpressionType(model, el, RawRoslynTypeReason.PrePassAnalysis)
                ) ||
                this.ObliviousPositionsOf(el, model, activeFlow)?.Nullable.Contains("") == true ||
                (elSym != nil && this.ShouldPromoteToNullableReference(elSym)) ||
                (
                    model.SyntaxTree == this.context.SemanticModel.SyntaxTree &&
                        this.InitializerLambdaReturnsNilableBeyondItsCSharpType(el, nil)
                )
        }

        private func ElementLiteralHasOwnNullableElement(
            literal ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow? = nil
        ) bool {
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            let initSyntax InitializerExpressionSyntax? = switch literal {
                case explicitArr is ArrayCreationExpressionSyntax: explicitArr.Initializer
                case implicitArr is ImplicitArrayCreationExpressionSyntax: implicitArr.Initializer
                case bareInit is InitializerExpressionSyntax: bareInit
                default: default(InitializerExpressionSyntax?)
            }
            if initSyntax != nil {
                for el in initSyntax.Expressions {
                    if this.ElementExpressionIsOwnNullable(el, model, activeFlow) {
                        return true
                    }
                }
            }
            if literal is CollectionExpressionSyntax collection {
                for element in collection.Elements {
                    if element is ExpressionElementSyntax expressionElement {
                        if this.ElementExpressionIsOwnNullable(expressionElement.Expression, model, activeFlow) {
                            return true
                        }
                    } else if element is SpreadElementSyntax spread {
                        let spreadExpr = Unparenthesize(spread.Expression)
                        if spreadExpr != nil {
                            if this
                                .ObliviousPositionsOf(spreadExpr, model, activeFlow)
                                ?.Nullable
                                .Contains("0") == true {
                                return true
                            }
                            let spreadType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                                model,
                                spreadExpr,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                            if spreadType is IArrayTypeSymbol{ElementType: {IsReferenceType: true}} spreadArr &&
                                (
                                    NullabilityImportAdapter.IsElementDeclaredNullable(spreadArr) ||
                                        NullabilityImportAdapter.IsDeclaredNullable(spreadArr.ElementType)
                                ) {
                                return true
                            }
                            if PositionType(spreadType, "0") is {} spreadElem &&
                                spreadElem.IsReferenceType &&
                                NullabilityImportAdapter.IsDeclaredNullable(spreadElem) {
                                return true
                            }
                            if (IsElementLiteral(spreadExpr) || spreadExpr is ArrayCreationExpressionSyntax) &&
                                this.ElementLiteralHasOwnNullableElement(spreadExpr, model, activeFlow) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }

        /// Issue #5537: whether [`value`](paramref) reads an element that oblivious
        /// container storage keeps nullable. Issue #5541: this is any read whose value
        /// the flow analysis gives a nullable top level: an indexer, field, property or
        /// call result, through any chain of element and member reads, a generic call
        /// result, a `foreach` variable, a lambda parameter, or a local that takes its
        /// type from one of these. A local that a G# nil test narrows is not.
        /// @param value The C# expression.
        /// @returns True when the translated read is nullable.
        private func ReadsObliviousContainerStorageElement(value ExpressionSyntax?) bool {
            let expression ExpressionSyntax? = Unparenthesize(value)
            if !(
                expression is IdentifierNameSyntax ||
                    expression is MemberAccessExpressionSyntax ||
                    expression is ElementAccessExpressionSyntax ||
                    expression is ElementBindingExpressionSyntax ||
                    expression is InvocationExpressionSyntax ||
                    expression is AwaitExpressionSyntax
            ) {
                return false
            }
            let positions = this.ObliviousValuePositions(expression)
            return positions != nil && positions.Nullable.Contains("") && !this.IsGSharpFlowNarrowedLocal(expression)
        }

        /// Issue #5537: whether [`value`](paramref) is written into a position that
        /// oblivious container storage keeps nullable, so the write accepts nil. The
        /// container is the receiver of a call or element write, or a construction
        /// stored in such storage whose collection initializer holds the value. The
        /// written parameter or indexer is typed by the container's type parameter, or
        /// the value is an array element.
        /// @param value The written C# value.
        /// @returns True when the destination position of the value is `T?` in G#.
        ///
        /// Issue #5541: a value that the analysis gives a nullable top level gets no
        /// `!!` unless its slot is proven non-null (see `SlotProvesNonNull`). A slot
        /// that the analysis cannot resolve fails closed: the translation keeps the
        /// value as it is, so it either binds or reports a compile error, and never
        /// throws where C# stores nil.
        private func WritesObliviousContainerStorageElement(value ExpressionSyntax?) bool {
            if value == nil || !this.ObliviousContainerFlowState().HasNullable {
                return false
            }
            let written = this.WrittenWholeValue(value)
            if this.GetUserDefinedConversionInputOperator(written, nil, out _) is {} directOperator {
                return this.ObliviousContainerPositions(directOperator.Parameters[0])?.Contains("") == true
            }
            if this.UserDefinedConversionOperator(written, this.context.SemanticModel) is {} conversionOperator {
                return this.ObliviousContainerPositions(conversionOperator.Parameters[0])?.Contains("") == true
            }
            if this.WritesNullableSlot(value) {
                return true
            }
            return this.ReadsObliviousContainerStorageElement(value) && !this.SlotProvesNonNull(written)
        }

        // Whether the slot that [`written`](paramref) is written into is proven
        // non-null: a declared parameter, local, field, property, return, iterator
        // element or delegate result (the caller asks whether the run widens it), a
        // type parameter whose constraint rejects `T?`, or a type parameter of a
        // receiver whose storage the analysis knows. Any other slot, such as a type
        // parameter that a construction, a call or a lambda binds, or an array
        // element, is not proven.
        private func SlotProvesNonNull(written ExpressionSyntax) bool {
            let parent SyntaxNode? = written.Parent
            let model = this.context.SemanticModel
            if parent is ArgumentSyntax{Parent: TupleExpressionSyntax tuple} element {
                return this.TupleElementSlotProvesNonNull(tuple, tuple.Arguments.IndexOf(element))
            }
            if parent is ArgumentSyntax argument {
                let (parameter, prefix) = ArgumentDestination(argument, model)
                if parameter == nil {
                    return false
                }
                var slotType ITypeSymbol? = TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if prefix == "0" {
                    slotType = (slotType as IArrayTypeSymbol)?.ElementType
                }
                return slotType != nil &&
                    this.SlotTypeProvesNonNull(argument.Parent?.Parent as ExpressionSyntax, slotType)
            }
            if parent is EqualsValueClauseSyntax {
                return true
            }
            if parent is AssignmentExpressionSyntax assignment && assignment.Right == written {
                let member ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                // An object initializer member of a construction.
                if assignment.Parent is InitializerExpressionSyntax memberInitializer &&
                    memberInitializer.Parent is BaseObjectCreationExpressionSyntax memberCreation {
                    let memberType ITypeSymbol? = StorageType(member?.OriginalDefinition)
                    return memberType != nil && this.SlotTypeProvesNonNull(memberCreation, memberType)
                }
                return this.StoreTargetProvesNonNull(assignment.Left)
            }
            if parent is ReturnStatementSyntax ||
                parent is YieldStatementSyntax ||
                parent is ArrowExpressionClauseSyntax ||
                parent is AnonymousFunctionExpressionSyntax {
                return this.ResultSlotProvesNonNull(written)
            }
            if parent is InitializerExpressionSyntax initializer {
                // A collection initializer element (`new List<T> { value }`, also inside a
                // complex element). An array element is not proven.
                let element ExpressionSyntax = if initializer.IsKind(SyntaxKind.ComplexElementInitializerExpression) {
                    initializer
                } else {
                    written
                }
                let collection SyntaxNode? = element.Parent
                if collection is not InitializerExpressionSyntax collectionInitializer ||
                    !collectionInitializer.IsKind(SyntaxKind.CollectionInitializerExpression) ||
                    collectionInitializer.Parent is not BaseObjectCreationExpressionSyntax collectionCreation ||
                    model.GetCollectionInitializerSymbolInfo(element).Symbol is not IMethodSymbol add {
                    return false
                }
                let index = if object.ReferenceEquals(element, written) {
                    0
                } else {
                    initializer.Expressions.IndexOf(written)
                }
                return index >= 0 &&
                    index < add.OriginalDefinition.Parameters.Length &&
                    this.SlotTypeProvesNonNull(
                        collectionCreation,
                        TranslationContext.GetRawCSharpParameterType(
                            add.OriginalDefinition.Parameters[index],
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    )
            }
            if parent is ExpressionElementSyntax{Parent: CollectionExpressionSyntax collectionExpression} {
                let targetType ITypeSymbol? = TranslationContext.GetRawCSharpConvertedType(
                    model,
                    collectionExpression,
                    RawRoslynTypeReason.PrePassAnalysis
                ) ??
                    TranslationContext.GetRawCSharpExpressionType(
                        model,
                        collectionExpression,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                if targetType is INamedTypeSymbol namedTarget &&
                    namedTarget.TypeKind == TypeKind.Class &&
                    this.GetCollectionAddParameter(
                        collectionExpression,
                        namedTarget,
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            written,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) ??
                            GetCollectionTargetElementType(namedTarget),
                        written
                    ) is {} addParameter &&
                    this.CollectionAddParameterRejectsNull(addParameter, written) {
                    return this.SlotTypeProvesNonNull(
                        collectionExpression,
                        TranslationContext.GetRawCSharpParameterType(
                            addParameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    )
                }
                return false
            }
            return false
        }

        private func CollectionAddParameterRejectsNull(
            addParameter IParameterSymbol,
            writtenValue ExpressionSyntax
        ) bool {
            let parameterType = TranslationContext.GetRawCSharpParameterType(
                addParameter,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if !parameterType.IsReferenceType ||
                NullabilityImportAdapter.IsDeclaredNullable(parameterType) ||
                (this.InAnalyzerApiMode && RoslynAnalyzerApiMap.IsNamespaceSymbolType(parameterType)) ||
                ObliviousNullabilityAnalyzer.HasRunAllowNullWriteContract(
                    addParameter,
                    this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                ) ||
                this.IsImportedObliviousNullableTarget(addParameter, parameterType, writtenValue) ||
                this.ObliviousContainerPositions(addParameter)?.Contains("") == true {
                return false
            }
            let targetDeclaredInThisCompilation = addParameter.DeclaringSyntaxReferences.Any(
                (reference SyntaxReference) -> this.context.Compilation.ContainsSyntaxTree(reference.SyntaxTree)
            )
            if !targetDeclaredInThisCompilation &&
                ObliviousNullabilityAnalyzer.IsNullArgumentTarget(
                    this.context.Compilation,
                    addParameter,
                    this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                ) {
                return false
            }
            return !(targetDeclaredInThisCompilation && this.IsTranslatorWidenedDeclaration(addParameter))
        }

        // Whether a store into [`target`](paramref), the left of `target = value` or a
        // target of a deconstruction, is proven non-null. The plain store and the
        // deconstruction ask this one question. An element access asks the element-store
        // query that both forms share (#2259, #5595): a slot that accepts nil and
        // oblivious container storage (#5537) are not proven. As in
        // `BridgeDeconstructedElementStore`, a deconstructed array element whose storage
        // is not a declaration is not proven either (#5598); the plain store keeps its
        // #2259 decision there. A type parameter of the receiver is bound by the
        // receiver's storage. A discard and storage that the analysis widens are not
        // proven; any other declared target is.
        private func StoreTargetProvesNonNull(target ExpressionSyntax, deconstructed bool = false) bool {
            if this.StoreTargetIsObliviousContainerElement(target) {
                return false
            }
            let member ISymbol? = this.context.GetSymbolInfo(target).Symbol
            if member is IDiscardSymbol || this.ObliviousContainerPositions(member)?.Contains("") == true {
                return false
            }
            if (target is ElementAccessExpressionSyntax || target is MemberAccessExpressionSyntax) &&
                StorageType(member?.OriginalDefinition) is ITypeParameterSymbol receiverParameter {
                return this.SlotTypeProvesNonNull(target, receiverParameter)
            }
            if target is ElementAccessExpressionSyntax access {
                return !(deconstructed && member == nil && this.ArrayElementStorage(access).Root == nil) &&
                    this.ElementAccessStoreRequiresNonNullReference(target)
            }
            return true
        }

        // Whether element [`index`](paramref) of a tuple literal goes into a slot
        // that is proven non-null: an element of a declared tuple local, field,
        // parameter or return, or a deconstruction target that is declared with a
        // type or is existing storage. An implicitly typed (`var`) target, a discard
        // and a slot that the run widens are not proven.
        private func TupleElementSlotProvesNonNull(tuple TupleExpressionSyntax, index int32) bool {
            let model = this.context.SemanticModel
            let indices = List[int32]{index}
            let rootTuple TupleExpressionSyntax = CollectTupleAncestors(tuple, indices)
            let rootExpression ExpressionSyntax = UnwrapParenthesizedAncestors(rootTuple)
            var storage ISymbol? = nil
            var slotType ITypeSymbol? = nil
            var position = ""
            for step in indices {
                position = JoinPosition(position, TupleElementPosition(step))
            }
            switch rootExpression.Parent {
                case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                    storage = model.GetDeclaredSymbol(declarator)
                    if storage is ILocalSymbol local && IsImplicitlyTypedLocal(local) {
                        return false
                    }
                    slotType = NestedTupleElementType(StorageType(storage?.OriginalDefinition), indices)
                }
                case assignment is AssignmentExpressionSyntax when assignment.Right == rootExpression {
                    let leftTarget = Unparenthesize(assignment.Left)
                    if leftTarget is TupleExpressionSyntax targets {
                        // A deconstruction writes each element into its own target.
                        if ResolveDeconstructedTupleTarget(targets, indices, 0) is not{} target {
                            return false
                        }
                        if target is not DeclarationExpressionSyntax declaration {
                            // Existing storage, an element or a member is the target of a
                            // plain store (`target = value`) and is decided as one.
                            return !(target is TupleExpressionSyntax) &&
                                this.StoreTargetProvesNonNull(target, deconstructed: true)
                        }
                        if declaration.Type.IsVar ||
                            declaration.Designation is not SingleVariableDesignationSyntax designation {
                            return false
                        }
                        storage = model.GetDeclaredSymbol(designation)
                        slotType = StorageType(storage?.OriginalDefinition)
                        position = ""
                    } else if leftTarget is DeclarationExpressionSyntax {
                        return false
                    } else {
                        storage = model.GetSymbolInfo(assignment.Left).Symbol
                        slotType = NestedTupleElementType(StorageType(storage?.OriginalDefinition), indices)
                    }
                }
                case result is SyntaxNode when result is ReturnStatementSyntax ||
                    result is ArrowExpressionClauseSyntax {
                    if !this.ResultSlotProvesNonNull(rootExpression) ||
                        model.GetEnclosingSymbol(rootExpression.SpanStart) is not IMethodSymbol method ||
                        method.IsAsync ||
                        method.MethodKind == MethodKind.AnonymousFunction {
                        return false
                    }
                    storage = AccessorStorage(method)
                    slotType = NestedTupleElementType(StorageType(storage?.OriginalDefinition), indices)
                }
                case argument is ArgumentSyntax {
                    let (parameter, prefix) = ArgumentDestination(argument, model)
                    if parameter == nil || prefix != "" {
                        return false
                    }
                    storage = parameter
                    slotType = NestedTupleElementType(
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        indices
                    )
                    if slotType == nil &&
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) is ITypeParameterSymbol{TypeParameterKind: TypeParameterKind.Type} &&
                        argument.Parent?.Parent is ExpressionSyntax call &&
                        this.ReceiverBoundMember(call) != nil &&
                        NestedTupleElementType(
                            TranslationContext.GetRawCSharpParameterType(
                                parameter,
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            indices
                        ) is {} boundElementType {
                        if NullabilityImportAdapter.IsDeclaredNullable(boundElementType) ||
                            this
                                .CallSlotPositions(
                                    call,
                                    TranslationContext.GetRawCSharpParameterType(
                                        parameter.OriginalDefinition,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                )
                                ?.Nullable
                                .Contains(position) == true {
                            return false
                        }
                        return boundElementType is not ITypeParameterSymbol boundTp ||
                            NullableTypeArgumentViolatesTranslatedConstraints(
                                boundTp,
                                flow: this.ObliviousContainerFlowState()
                            )
                    }
                }
                default {
                    return false
                }
            }
            if slotType == nil || this.ObliviousContainerPositions(storage)?.Contains(position) == true {
                return false
            }
            return slotType is not ITypeParameterSymbol parameterType ||
                NullableTypeArgumentViolatesTranslatedConstraints(
                    parameterType,
                    flow: this.ObliviousContainerFlowState()
                )
        }

        // Whether the result slot of the function that returns [`result`](paramref) is
        // proven non-null: a method, property, local function or a lambda with a fixed
        // delegate is declared; a lambda whose delegate result a call binds is not.
        private func ResultSlotProvesNonNull(result ExpressionSyntax) bool {
            if this.LambdaResultSlotIsNullable(result) {
                return false
            }
            var node SyntaxNode? = result.Parent
            while node != nil && !(node is AnonymousFunctionExpressionSyntax) {
                if node is LocalFunctionStatementSyntax ||
                    node is BaseMethodDeclarationSyntax ||
                    node is AccessorDeclarationSyntax ||
                    node is BasePropertyDeclarationSyntax {
                    if this.context.SemanticModel.GetEnclosingSymbol(result.SpanStart) is IMethodSymbol method &&
                        method.IsAsync &&
                        this.ObliviousContainerPositions(method)?.Contains("0") == true {
                        return false
                    }
                    return true
                }
                node = node.Parent
            }
            if node is not AnonymousFunctionExpressionSyntax lambda {
                return false
            }
            var argumentNode SyntaxNode? = lambda.Parent
            while argumentNode is ParenthesizedExpressionSyntax {
                argumentNode = argumentNode.Parent
            }
            if argumentNode is not ArgumentSyntax argument {
                // A lambda stored in declared delegate storage has a fixed result.
                return true
            }
            if this.context.SemanticModel.GetOperation(argument) is not IArgumentOperation operation ||
                operation.Parameter == nil {
                return false
            }
            let invoke IMethodSymbol? = (
                TranslationContext.GetRawCSharpParameterType(
                    operation.Parameter!!.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) as INamedTypeSymbol
            )?.DelegateInvokeMethod
            if invoke == nil {
                return false
            }
            var slotType ITypeSymbol? = TranslationContext.GetRawCSharpReturnType(
                invoke,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword) {
                // The result of an `async` lambda is its task's result.
                slotType = if slotType is INamedTypeSymbol task && IsGenericTaskLike(task) {
                    task.TypeArguments[0]
                } else {
                    nil
                }
            }
            return slotType != nil && this.SlotTypeProvesNonNull(argument.Parent?.Parent as ExpressionSyntax, slotType)
        }

        // Whether a slot of declared type [`slotType`](paramref) (in the declaring
        // definition's terms) is proven non-null at the top level.
        private func SlotTypeProvesNonNull(call ExpressionSyntax?, slotType ITypeSymbol) bool {
            if slotType is not ITypeParameterSymbol parameter {
                return true
            }
            if NullableTypeArgumentViolatesTranslatedConstraints(parameter, flow: this.ObliviousContainerFlowState()) {
                return true
            }
            // A type parameter of the receiver's type, which the receiver's storage
            // binds: `list.Add(value)` on `List[string]` storage, the key of
            // `table[key]` and the value of `table[key] = value` or `box.Value = value`.
            if parameter.TypeParameterKind == TypeParameterKind.Type && this.ReceiverBoundMember(call) != nil {
                return !this.CallSlotIsNullable(call!!, slotType)
            }
            return false
        }

        // The instance member that [`access`](paramref) reaches through a receiver
        // whose storage binds the member's type parameters: a method call, an indexer
        // read or write, or a field or property read or write. An extension call, a
        // static member and a `this` or `base` receiver bind nothing.
        private func ReceiverBoundMember(access ExpressionSyntax?, model SemanticModel? = nil) ISymbol? {
            let receiver ExpressionSyntax? = MemberReceiver(access)
            if receiver == nil || receiver is ThisExpressionSyntax || receiver is BaseExpressionSyntax {
                return nil
            }
            let activeModel = model ?? this.context.SemanticModel
            let member ISymbol? = activeModel.GetSymbolInfo(access!!).Symbol
            return if member == nil ||
                member.IsStatic ||
                (member is IMethodSymbol method && method.ReducedFrom != nil) ||
                !(member is IMethodSymbol || member is IPropertySymbol || member is IFieldSymbol) {
                nil
            } else {
                member
            }
        }

        // Whether [`value`](paramref) is written into a slot that the analysis makes
        // nullable.
        private func WritesNullableSlot(value ExpressionSyntax?) bool {
            if value == nil || !this.ObliviousContainerFlowState().HasNullable {
                return false
            }
            let written ExpressionSyntax = this.WrittenWholeValue(value)
            let parent SyntaxNode? = written.Parent
            // `items.Add(value)`, `items.Insert(0, value)`, `map.Add(key, value)` and an
            // index argument such as `lookup[value]`.
            // An expanded `params` argument is an element of the parameter's array.
            if parent is ArgumentSyntax expandedArgument {
                let (paramsParameter, paramsPrefix) = ArgumentDestination(expandedArgument, this.context.SemanticModel)
                if paramsParameter != nil &&
                    paramsPrefix == "0" &&
                    TranslationContext.GetRawCSharpParameterType(
                        paramsParameter.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is IArrayTypeSymbol paramsArray &&
                    expandedArgument.Parent?.Parent is ExpressionSyntax paramsCall &&
                    this.CallSlotIsNullable(paramsCall, paramsArray.ElementType) {
                    return true
                }
            }
            if parent is ArgumentSyntax argument &&
                this.context.SemanticModel.GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} {
                let receiver ExpressionSyntax? = switch argument.Parent?.Parent {
                    case invocation is InvocationExpressionSyntax: (
                        if invocation.Expression is MemberAccessExpressionSyntax target &&
                            parameter.ContainingSymbol is IMethodSymbol{ReducedFrom: nil} {
                            target.Expression
                        } else {
                            default(ExpressionSyntax?)
                        }
                    )
                    case access is ElementAccessExpressionSyntax: access.Expression
                    default: default(ExpressionSyntax?)
                }
                if receiver != nil && this.ElementPositionIsPromoted(receiver, parameter) {
                    return true
                }
                // Issue #5541: a parameter typed by a type parameter that the call binds to
                // a nullable position (`Id[string?](x)`, `Box[string?](x)`, or an
                // inferred `T?`) takes the value as it is.
                return argument.Parent?.Parent is ExpressionSyntax call &&
                    this.CallSlotIsNullable(
                        call,
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    )
            }
            // A lambda result whose delegate result type the call binds to a nullable
            // position: `lines.Select(l => { return l; })`.
            if parent is ReturnStatementSyntax ||
                (parent is AnonymousFunctionExpressionSyntax resultLambda && resultLambda.ExpressionBody == written) {
                return this.LambdaResultSlotIsNullable(written)
            }
            if parent is AssignmentExpressionSyntax assignment &&
                assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                assignment.Right == written {
                if assignment.Left is ElementAccessExpressionSyntax || assignment.Left is MemberAccessExpressionSyntax {
                    return this.StoreTargetIsObliviousContainerElement(assignment.Left)
                }
            }
            let (creation, member) = this.InitializerWriteTarget(written)
            if creation != nil && member != nil {
                let createdType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    creation,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return MemberPositionIsNullable(
                    this.EffectiveCreationPositions(creation, createdType),
                    createdType,
                    member
                )
            }
            return false
        }

        // The construction and the member or `Add` parameter that an object or
        // collection initializer write fills: `new List<T> { value }`,
        // `new Dictionary<K, V> { { key, value } }`, `new Dictionary<K, V> { [key] = value }`
        // and `new Box<T> { Value = value }`.
        private func InitializerWriteTarget(written ExpressionSyntax, model SemanticModel? = nil)(
            Creation BaseObjectCreationExpressionSyntax?,
            Member ISymbol?
        ) {
            let activeModel = model ?? this.context.SemanticModel
            let parent SyntaxNode? = written.Parent
            var element SyntaxNode = written
            var index = 0
            var member ISymbol? = nil
            if parent is AssignmentExpressionSyntax initializerAssignment &&
                initializerAssignment.Right == written &&
                (
                    initializerAssignment.Left is ImplicitElementAccessSyntax ||
                        initializerAssignment.Left is IdentifierNameSyntax
                ) {
                member = activeModel.GetSymbolInfo(initializerAssignment.Left).Symbol
                element = initializerAssignment
            } else if parent is InitializerExpressionSyntax complex &&
                complex.IsKind(SyntaxKind.ComplexElementInitializerExpression) {
                index = complex.Expressions.IndexOf(written)
                element = complex
            }
            if element.Parent is not InitializerExpressionSyntax initializer ||
                initializer.Parent is not BaseObjectCreationExpressionSyntax creation {
                return (nil, nil)
            }
            if member == nil {
                if !initializer.IsKind(SyntaxKind.CollectionInitializerExpression) ||
                    activeModel
                        .GetCollectionInitializerSymbolInfo(cast[ExpressionSyntax](element))
                        .Symbol is not IMethodSymbol add ||
                    index < 0 ||
                    index >= add.Parameters.Length {
                    return (nil, nil)
                }
                member = add.Parameters[index]
            }
            return (creation, member)
        }

        /// Issue #5595: whether the store target [`target`](paramref) is a position that
        /// oblivious container storage keeps nullable. A plain assignment and a
        /// deconstruction into the same target ask this one question.
        /// @param target The C# store target.
        /// @returns True when the target is `T?` in G#.
        private func StoreTargetIsObliviousContainerElement(target ExpressionSyntax?) bool {
            return switch target {
                // `items[0] = value`, `lines[0] = value`, `map[key] = value`.
                case access is ElementAccessExpressionSyntax: this.ElementPositionIsPromoted(
                    access.Expression,
                    this.context.GetSymbolInfo(access).Symbol
                )
                // `box.Value = value`.
                case memberAccess is MemberAccessExpressionSyntax: this.ElementPositionIsPromoted(
                    memberAccess.Expression,
                    this.context.GetSymbolInfo(memberAccess).Symbol
                )
                default: false
            }
        }

        // Whether the type [`slotType`](paramref) of a parameter or delegate result of
        // the call [`call`](paramref), with the call's type arguments bound as the
        // analysis binds them, is nullable at the top level.
        private func CallSlotIsNullable(call ExpressionSyntax, slotType ITypeSymbol, position string = "") bool -> this
            .CallSlotPositions(call, slotType)
            ?.Nullable
            .Contains(position) == true

        // The positions of the type [`slotType`](paramref) of a parameter or delegate
        // result of the call [`call`](paramref), with the call's type arguments bound
        // as the analysis binds them.
        private func CallSlotPositions(
            call ExpressionSyntax,
            slotType ITypeSymbol,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) ObliviousPositionSet? {
            if !MentionsTypeParameter(slotType) {
                return nil
            }
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            let activeModel = model ?? this.context.SemanticModel
            var bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet]? = nil
            if call is InvocationExpressionSyntax invocation &&
                activeModel.GetSymbolInfo(invocation).Symbol is IMethodSymbol method {
                bindings = this.ObliviousMemberTypeArguments(invocation, method, activeModel, activeFlow)
                if activeModel.GetOperation(invocation) is IInvocationOperation operation &&
                    operation.TargetMethod.IsGenericMethod {
                    this.UnifyReturnSinkTypeArguments(invocation, operation, activeModel, activeFlow, bindings)
                }
            } else if call is ImplicitElementAccessSyntax &&
                MemberReceiver(call) is BaseObjectCreationExpressionSyntax initialized &&
                this.ReceiverBoundMember(call, activeModel) is {} initializedMember &&
                TranslationContext.GetRawCSharpExpressionType(
                    activeModel,
                    initialized,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol initializedType {
                // An indexer write in an object initializer (`new D { [key] = value }`)
                // binds the indexer's type parameters to the positions that the
                // construction states.
                bindings = TypeParameterMap()
                Unify(
                    initializedMember.ContainingType.OriginalDefinition,
                    initializedType,
                    this.EffectiveCreationPositions(initialized, initializedType, activeModel, activeFlow),
                    bindings
                )
            } else if !(call is InvocationExpressionSyntax) &&
                this.ReceiverBoundMember(call, activeModel) is {} member {
                // An indexer, field or property binds its type's parameters to the
                // receiver's positions, as a method call does; `table?[key]` binds them
                // to the conditional receiver's.
                bindings = this.ObliviousMemberTypeArguments(call, member, activeModel, activeFlow)
            } else if call is BaseObjectCreationExpressionSyntax creation &&
                TranslationContext.GetRawCSharpExpressionType(
                    activeModel,
                    creation,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol created {
                // A construction binds its type parameters to the positions it states.
                let stated = this.EffectiveCreationPositions(creation, created, activeModel, activeFlow)
                bindings = TypeParameterMap()
                let parameters = FlatTypeArguments(created.OriginalDefinition)
                for var i = 0; i < parameters.Count; i++ {
                    if parameters[i] is ITypeParameterSymbol parameter {
                        bindings[parameter] = Subtree(stated, IndexPosition(i))
                    }
                }
            }
            if bindings == nil {
                return nil
            }
            let slot = ObliviousPositionSet()
            Substitute(slotType, bindings, "", slot)
            return slot
        }

        // The nullable positions and logical return type that a lambda's receiving
        // delegate sink states for the lambda's return value (unwrapped below `"0"`
        // for an `async` lambda). Walks enclosing conditional/coalesce/switch arms
        // and transparent wrappers while stopping at user-defined conversions.
        private func LambdaSinkReturnContract(
            lambda AnonymousFunctionExpressionSyntax,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        )(Positions HashSet[string], LogicalReturnType ITypeSymbol?) {
            let result = HashSet[string](System.StringComparer.Ordinal)
            let activeModel = model ?? this.context.SemanticModel
            let activeFlow = flow ?? this.ObliviousContainerFlowState()
            var whole ExpressionSyntax = lambda
            while true {
                if this.UserDefinedConversionOperator(whole, activeModel) != nil {
                    break
                }
                let next ExpressionSyntax? = switch whole.Parent {
                    case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                    case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                        SyntaxKind.SuppressNullableWarningExpression
                    ): suppress
                    case castExpr is CastExpressionSyntax when this.IsTransparentDelegateCast(
                        castExpr,
                        activeModel
                    ): castExpr
                    case conditional is ConditionalExpressionSyntax when conditional.Condition != whole: conditional
                    case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression):
                    coalesce
                    case arm is SwitchExpressionArmSyntax when arm.Expression == whole: arm.Parent as SwitchExpressionSyntax
                    default: default(ExpressionSyntax?)
                }
                if next == nil {
                    break
                }
                whole = next
            }
            // Climb explicit delegate-creation wrappers (`new Factory<string>(() => ...)`).
            if whole.Parent is ArgumentSyntax{
                Parent: ArgumentListSyntax{Parent: BaseObjectCreationExpressionSyntax delegateCtor}
            } &&
                delegateCtor.ArgumentList?.Arguments.Count == 1 &&
                activeModel.GetOperation(delegateCtor) is IDelegateCreationOperation {
                whole = delegateCtor
                while true {
                    if this.UserDefinedConversionOperator(whole, activeModel) != nil {
                        break
                    }
                    let next ExpressionSyntax? = switch whole.Parent {
                        case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                        case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                            SyntaxKind.SuppressNullableWarningExpression
                        ): suppress
                        case castExpr is CastExpressionSyntax when this.IsTransparentDelegateCast(
                            castExpr,
                            activeModel
                        ): castExpr
                        case conditional is ConditionalExpressionSyntax when conditional.Condition != whole: conditional
                        case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression):
                        coalesce
                        case arm is SwitchExpressionArmSyntax when arm.Expression == whole: arm.Parent as SwitchExpressionSyntax
                        default: default(ExpressionSyntax?)
                    }
                    if next == nil {
                        break
                    }
                    whole = next
                }
            }
            var sinkType INamedTypeSymbol? = nil
            let combined = HashSet[string](System.StringComparer.Ordinal)
            // Recursively resolve nested lambdas returned from an expression-bodied or
            // block-bodied enclosing lambda (`Take(() => () => value)`).
            var enclosingLambda AnonymousFunctionExpressionSyntax? = nil
            if whole.Parent is AnonymousFunctionExpressionSyntax exprEnclosing &&
                exprEnclosing.ExpressionBody == whole {
                enclosingLambda = exprEnclosing
            } else if whole.Parent is ReturnStatementSyntax enclosingReturn {
                var walk SyntaxNode? = enclosingReturn.Parent
                while walk != nil && !(walk is AnonymousFunctionExpressionSyntax) {
                    if walk is LocalFunctionStatementSyntax || walk is BaseMethodDeclarationSyntax {
                        walk = nil
                        break
                    }
                    walk = walk.Parent
                }
                enclosingLambda = walk as AnonymousFunctionExpressionSyntax
            }
            if enclosingLambda != nil {
                let (outerPositions, outerLogicalReturn) = this.LambdaSinkReturnContract(
                    enclosingLambda,
                    activeModel,
                    activeFlow
                )
                sinkType = outerLogicalReturn as INamedTypeSymbol
                combined.UnionWith(outerPositions)
            } else {
                let convOp = this.UserDefinedConversionOperator(whole, activeModel)
                let sink ISymbol? = if convOp is {Parameters: {Length: 1}} convOpNonNull {
                    convOpNonNull.Parameters[0]
                } else {
                    switch whole.Parent {
                        case argument is ArgumentSyntax: ArgumentDestination(argument, activeModel).Parameter
                        case assignment is AssignmentExpressionSyntax when(
                            assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                                assignment.IsKind(SyntaxKind.AddAssignmentExpression) ||
                                assignment.IsKind(SyntaxKind.SubtractAssignmentExpression)
                        ) &&
                            assignment.Right == whole: activeModel.GetSymbolInfo(assignment.Left).Symbol
                        case EqualsValueClauseSyntax{
                            Parent: VariableDeclaratorSyntax declarator
                        }: activeModel.GetDeclaredSymbol(declarator)
                        case EqualsValueClauseSyntax{
                            Parent: PropertyDeclarationSyntax property
                        }: activeModel.GetDeclaredSymbol(property)
                        case returnStatement is ReturnStatementSyntax: ReturnDestination(
                            activeModel.GetEnclosingSymbol(returnStatement.SpanStart)
                        )
                        case arrow is ArrowExpressionClauseSyntax: ReturnDestination(
                            activeModel.GetEnclosingSymbol(arrow.Expression.SpanStart)
                        )
                        default: default(ISymbol?)
                    }
                }
                if sink != nil {
                    let (sinkPositions, resolvedSinkType) = this.SinkStorage(sink, activeFlow, activeModel.Compilation)
                    sinkType = resolvedSinkType as INamedTypeSymbol
                    if sinkPositions != nil {
                        combined.UnionWith(sinkPositions)
                    }
                    if activeFlow.TryGetInferred(UnreducedDefinition(sink), out var inferredSink) {
                        combined.UnionWith(inferredSink.Nullable)
                    }
                }
                let blockedByCast = whole.Parent is CastExpressionSyntax nonTransCast &&
                    !this.IsTransparentDelegateCast(nonTransCast, activeModel)
                if (sinkType == nil || sinkType.TypeKind != TypeKind.Delegate) && convOp == nil && !blockedByCast {
                    let candidateDelegate = (
                        TranslationContext.GetRawCSharpConvertedType(
                            activeModel,
                            whole,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) ??
                            TranslationContext.GetRawCSharpExpressionType(
                                activeModel,
                                whole,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                    ) as INamedTypeSymbol
                    if candidateDelegate != nil && candidateDelegate.TypeKind == TypeKind.Delegate {
                        sinkType = candidateDelegate
                        combined.Clear()
                        combined.UnionWith(
                            this.SinkNullablePositions(whole, candidateDelegate, activeModel, activeFlow)
                        )
                    }
                }
                if sinkType == nil {
                    return (result, nil)
                }
            }
            if sinkType == nil ||
                sinkType.TypeKind != TypeKind.Delegate ||
                sinkType.DelegateInvokeMethod is not{} invoke ||
                sinkType.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                invokeDef.ReturnsVoid {
                return (result, nil)
            }
            let isAsync = lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
            let logicalReturnType ITypeSymbol = if isAsync &&
                IsGenericTaskLike(
                    TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                (
                    TranslationContext.GetRawCSharpReturnType(
                        invoke,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol
                )!!.TypeArguments[0]
            } else {
                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
            }
            CollectAnnotatedPositions(sinkType, "", combined)
            if combined.Count == 0 {
                return (result, logicalReturnType)
            }
            let posSet = ObliviousPositionSet()
            posSet.Nullable.UnionWith(combined)
            let bindings = TypeParameterMap()
            let flatParams = FlatTypeArguments(sinkType.OriginalDefinition)
            for var i = 0; i < flatParams.Count; i++ {
                if flatParams[i] is ITypeParameterSymbol tp {
                    bindings[tp] = Subtree(posSet, IndexPosition(i))
                }
            }
            let returnPositions = ObliviousPositionSet()
            Substitute(
                TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                bindings,
                "",
                returnPositions
            )
            if isAsync {
                SubtreeInto(returnPositions.Nullable, "0", result)
            } else {
                result.UnionWith(returnPositions.Nullable)
            }
            return (result, logicalReturnType)
        }

        private func LambdaSinkReturnPositions(
            lambda AnonymousFunctionExpressionSyntax,
            model SemanticModel? = nil,
            flow ObliviousContainerFlow? = nil
        ) HashSet[string] -> this
            .LambdaSinkReturnContract(lambda, model, flow)
            .Positions

        private func CollectLambdaSinkReturnPositionsForValue(
            lambda AnonymousFunctionExpressionSyntax,
            value ExpressionSyntax,
            valueType ITypeSymbol?,
            model SemanticModel,
            flow ObliviousContainerFlow,
            positions HashSet[string]
        ) {
            let (lambdaSink, logicalReturnType) = this.LambdaSinkReturnContract(lambda, model, flow)
            lambdaSink.Remove("")
            if lambdaSink.Count == 0 {
                return
            }
            if logicalReturnType == nil ||
                (
                    value is CollectionExpressionSyntax &&
                        ElementIsPositionZero(valueType) &&
                        ElementIsPositionZero(logicalReturnType)
                ) {
                positions.UnionWith(lambdaSink)
            } else if this.ProjectSinkPositionsToValue(valueType, logicalReturnType, lambdaSink) is {} mapped {
                positions.UnionWith(mapped)
                positions.Remove("")
            }
        }

        private func PromoteObliviousLambdaReturn(
            exactReturnType GTypeReference?,
            targetReturnType ITypeSymbol,
            lambda AnonymousFunctionExpressionSyntax,
            isAsync bool
        ) GTypeReference? {
            if exactReturnType == nil {
                return exactReturnType
            }
            let positions = this.LambdaSinkReturnPositions(lambda)
            if positions.Count == 0 {
                return exactReturnType
            }
            let envelopeRetained = isAsync &&
                targetReturnType is INamedTypeSymbol{TypeArguments: {Length: 1}} envelope &&
                IsTaskLikeEnvelope(envelope) &&
                !(envelope.Name == "Task" && !IsTaskLikeEnvelope(envelope.TypeArguments[0]))
            if envelopeRetained &&
                exactReturnType is NamedTypeReference{TypeArguments: {Count: 1}} named &&
                targetReturnType is INamedTypeSymbol{TypeArguments: {Length: 1}} envelopeSymbol {
                let innerType = envelopeSymbol.TypeArguments[0]
                var promotedInner = PromoteNestedPositions(named.TypeArguments[0], innerType, positions, "")!!
                if positions.Contains("") && !promotedInner.IsNullable && innerType.IsReferenceType {
                    promotedInner = MakeNullable(promotedInner)!!
                }
                return if object.ReferenceEquals(promotedInner, named.TypeArguments[0]) {
                    exactReturnType
                } else {
                    cast[GTypeReference](
                        NamedTypeReference(named.Name, []GTypeReference{promotedInner}, named.ContainingType){
                            IsNullable = named.IsNullable
                        }
                    )
                }
            }
            let logicalType ITypeSymbol = if isAsync && IsGenericTaskLike(targetReturnType) {
                (targetReturnType as INamedTypeSymbol)!!.TypeArguments[0]
            } else {
                targetReturnType
            }
            var promoted = PromoteNestedPositions(exactReturnType, logicalType, positions, "")
            if positions.Contains("") && promoted != nil && !promoted.IsNullable && logicalType.IsReferenceType {
                promoted = MakeNullable(promoted)
            }
            return promoted
        }

        // Whether a value that a lambda returns has a nullable delegate result, because
        // the call or delegate/event sink that receives the lambda binds that result's
        // type to a nullable position.
        private func LambdaResultSlotIsNullable(result ExpressionSyntax) bool {
            var node SyntaxNode? = result.Parent
            while node != nil && !(node is AnonymousFunctionExpressionSyntax) {
                if node is LocalFunctionStatementSyntax || node is BaseMethodDeclarationSyntax {
                    return false
                }
                node = node.Parent
            }
            if node is not AnonymousFunctionExpressionSyntax lambda {
                return false
            }
            let slotPos = if this.FindResultLambda(result) == lambda {
                this.TuplePositionFromPath(this.GetLambdaResultTuplePath(result))
            } else {
                ""
            }
            if this.LambdaSinkReturnPositions(lambda).Contains(slotPos) {
                return true
            }
            let isAsync = lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
            var argumentNode SyntaxNode? = lambda.Parent
            while argumentNode is ParenthesizedExpressionSyntax {
                argumentNode = argumentNode.Parent
            }
            if argumentNode is not ArgumentSyntax argument || argument.Parent?.Parent is not ExpressionSyntax call {
                return false
            }
            var parameter IParameterSymbol? = (
                this.context.SemanticModel.GetOperation(argument) as IArgumentOperation
            )?.Parameter
            if parameter == nil &&
                call is InvocationExpressionSyntax invocation &&
                this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation invOp {
                parameter = invOp
                    .Arguments
                    .FirstOrDefault((candidate IArgumentOperation) -> argument.Span.Contains(candidate.Syntax.Span))
                    ?.Parameter
            }
            if parameter == nil &&
                !this.TryGetExpandedParamsElementTarget(
                    argument,
                    this.GetArgumentParameter(argument),
                    out _,
                    out parameter
                ) {
                return false
            }
            let openParam = parameter!!.OriginalDefinition
            let delegateType ITypeSymbol = if openParam.IsParams {
                GetParamsElementType(openParam) ??
                    TranslationContext.GetRawCSharpParameterType(openParam, RawRoslynTypeReason.PrePassAnalysis)
            } else {
                TranslationContext.GetRawCSharpParameterType(openParam, RawRoslynTypeReason.PrePassAnalysis)
            }
            let invoke IMethodSymbol? = (delegateType as INamedTypeSymbol)?.DelegateInvokeMethod
            // An `async` lambda returns its task's result, position `0` of the result.
            let effectivePos = if isAsync { JoinPosition("0", slotPos) } else { slotPos }
            return invoke != nil &&
                !invoke.ReturnsVoid &&
                this.CallSlotIsNullable(
                    call,
                    TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                    effectivePos
                )
        }

        // The whole value that a write stores: an arm of a conditional or switch
        // expression, the right operand of `??`, or a parenthesized value flows into the
        // enclosing expression, unless a user-defined conversion converts it first.
        private func WrittenWholeValue(value ExpressionSyntax) ExpressionSyntax {
            var written ExpressionSyntax = value
            while true {
                let parent SyntaxNode? = written.Parent
                let whole ExpressionSyntax? = switch parent {
                    case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                    case conditional is ConditionalExpressionSyntax when conditional.Condition != written: conditional
                    case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                        coalesce.Right == written: coalesce
                    case arm is SwitchExpressionArmSyntax when arm.Expression == written: arm.Parent as SwitchExpressionSyntax
                    default: default(ExpressionSyntax?)
                }
                if whole == nil || this.context.SemanticModel.GetConversion(written).IsUserDefined {
                    return written
                }
                written = whole
            }
        }

        // Whether the element of the container that [`container`](paramref) reads, or
        // the member result, parameter or indexer typed by one of its type parameters,
        // is a nullable position. A nil member is the element of an array.
        private func ElementPositionIsPromoted(container ExpressionSyntax?, member ISymbol?) bool {
            let positions = this.ObliviousValuePositions(container)
            return positions != nil &&
                MemberPositionIsNullable(
                    positions,
                    this.context.GetRawCSharpExpressionType(container!!, RawRoslynTypeReason.PrePassAnalysis),
                    member
                )
        }

        // The positions of a value in the document being translated. Only a nullable
        // position changes the translation, so a compilation without one has none.
        private func ObliviousValuePositions(value ExpressionSyntax?) ObliviousPositionSet? {
            let flow = this.ObliviousContainerFlowState()
            return if value == nil || !flow.HasNullable {
                nil
            } else {
                this.ObliviousPositionsOf(value, this.context.SemanticModel, flow)
            }
        }

        // The user-defined conversion operator that converts [`value`](paramref) to its
        // target slot, or nil when no user-defined conversion applies.
        private func UserDefinedConversionOperator(value ExpressionSyntax?, model SemanticModel) IMethodSymbol? {
            if value == nil {
                return nil
            }
            for var conversion IConversionOperation? = ObliviousNullabilityAnalyzer.GetResultConversion(value, model);
                conversion != nil && conversion.IsImplicit == true;
                conversion = conversion!!.Operand as IConversionOperation {
                if conversion.OperatorMethod is {Parameters: {Length: 1}} method {
                    return method
                }
            }
            let directConversion = model.GetConversion(value)
            if directConversion.IsUserDefined &&
                directConversion.MethodSymbol is {Parameters: {Length: 1}} directMethod {
                return directMethod
            }
            let convertedType ITypeSymbol? = TranslationContext.GetRawCSharpConvertedType(
                model,
                value,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if convertedType != nil &&
                ObliviousNullabilityAnalyzer.GetContextualOperator(value, model, convertedType) is {
                    Parameters: {Length: 1}
                } contextual {
                return contextual
            }
            let (creation, member) = this.InitializerWriteTarget(value, model)
            if creation != nil && member != nil {
                let slotType ITypeSymbol? = switch member {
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
                    default: default(ITypeSymbol?)
                }
                if slotType != nil &&
                    ObliviousNullabilityAnalyzer.GetContextualOperator(value, model, slotType) is {
                        Parameters: {Length: 1}
                    } initializerOperator {
                    return initializerOperator
                }
            }
            return nil
        }

        // The positions that [`value`](paramref) gives the slot that receives it: the
        // return positions of its user-defined conversion operator when one converts
        // it, and its own positions otherwise.
        private func ConvertedObliviousPositionsOf(
            value ExpressionSyntax?,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            if value == nil {
                return nil
            }
            if this.UserDefinedConversionOperator(value, model) is {} conversionOperator {
                let result = ObliviousPositionSet()
                let declared = this.EffectiveDeclaredPositions(flow, conversionOperator, model.Compilation)
                if declared != nil {
                    result.Nullable.UnionWith(declared)
                }
                CollectAnnotatedPositions(
                    TranslationContext.GetRawCSharpReturnType(conversionOperator, RawRoslynTypeReason.PrePassAnalysis),
                    "",
                    result.Nullable
                )
                if this.IsFrozenObliviousImportMember(conversionOperator) {
                    CollectPlatformPositions(StorageType(UnreducedDefinition(conversionOperator)), "", result.Platform)
                }
                return Filtered(
                    TranslationContext.GetRawCSharpReturnType(conversionOperator, RawRoslynTypeReason.PrePassAnalysis),
                    result
                )
            }
            return this.ObliviousPositionsOf(value, model, flow)
        }

        /// Issue #5541: the positions that G# gives the value of
        /// [`value`](paramref): the positions recorded for the storage that it reads,
        /// the platform positions of a frozen oblivious member, and the positions that
        /// the element, member, generic call or construction takes from its receiver and
        /// arguments. Conditional, switch and coalescing arms merge.
        /// @param value The C# expression.
        /// @param model The semantic model of its tree.
        /// @param flow The recorded storage.
        /// @returns The positions, or nil when there are none.
        private func ObliviousPositionsOf(
            value ExpressionSyntax?,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let memo = flow.Memo
            if memo == nil || value == nil {
                return this.ComputeObliviousPositionsOf(value, model, flow)
            }
            if memo.TryGetValue(value, out var cached) {
                return cached
            }
            let computed = this.ComputeObliviousPositionsOf(value, model, flow)
            memo[value] = computed
            return computed
        }

        private func ComputeObliviousPositionsOf(
            value ExpressionSyntax?,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            if value is ParenthesizedExpressionSyntax parenthesized {
                return this.ObliviousPositionsOf(parenthesized.Expression, model, flow)
            }
            if value is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                return WithoutTopLevel(this.ObliviousPositionsOf(suppression.Operand, model, flow))
            }
            if value is ConditionalExpressionSyntax conditional {
                return Merge(
                    this.ObliviousPositionsOf(conditional.WhenTrue, model, flow),
                    this.ObliviousPositionsOf(conditional.WhenFalse, model, flow)
                )
            }
            // The top level of `a ?? b` is the top level of `b`.
            if value is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return Merge(
                    WithoutTopLevel(this.ObliviousPositionsOf(coalesce.Left, model, flow)),
                    this.ObliviousPositionsOf(coalesce.Right, model, flow)
                )
            }
            if value is SwitchExpressionSyntax switchExpression {
                var arms ObliviousPositionSet? = nil
                for arm in switchExpression.Arms {
                    arms = Merge(arms, this.ObliviousPositionsOf(arm.Expression, model, flow))
                }
                return arms
            }
            if value is AwaitExpressionSyntax awaitExpression {
                return this.ObliviousAwaitedPositions(awaitExpression, model, flow)
            }
            if IsElementLiteral(value!!) || value is ArrayCreationExpressionSyntax {
                return this.ObliviousLiteralPositions(value!!, model, flow)
            }
            // A tuple literal holds each element's positions below the element's index.
            if value is TupleExpressionSyntax tuple {
                let tupleInfoType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    tuple,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let tupleInfoConvertedType = TranslationContext.GetRawCSharpConvertedType(
                    model,
                    tuple,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let elements = ObliviousPositionSet()
                for var i = 0; i < tuple.Arguments.Count; i++ {
                    let elementPositions = this.ObliviousPositionsOf(tuple.Arguments[i].Expression, model, flow)
                    if elementPositions != nil {
                        elements.UnionWith(Prefixed(elementPositions, TupleElementPosition(i)))
                    }
                }
                return Filtered(tupleInfoType ?? tupleInfoConvertedType, elements)
            }
            // `a?.b` has the positions of its bound part, read from `a`; G# keeps the
            // result's outer `?`.
            if value is ConditionalAccessExpressionSyntax conditionalAccess {
                let inner = this.ObliviousPositionsOf(conditionalAccess.WhenNotNull, model, flow)
                let condType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    conditionalAccess,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if condType?.IsReferenceType == true &&
                    !model.GetNullableContext(conditionalAccess.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) {
                    let result = ObliviousPositionSet()
                    result.UnionWith(inner)
                    result.Nullable.Add("")
                    return Filtered(condType, result)
                }
                return inner
            }
            if value is AnonymousFunctionExpressionSyntax lambda {
                return this.ObliviousLambdaDelegatePositions(lambda, model, flow)
            }
            if value is CastExpressionSyntax castExpression &&
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    castExpression,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is {} castType &&
                castType.TypeKind == TypeKind.Delegate &&
                this.IsTransparentDelegateCast(castExpression, model) {
                if this.ObliviousPositionsOf(castExpression.Expression, model, flow) is {} innerPositions {
                    return this.ProjectReturnPositionsToTarget(
                        StoredValueType(castExpression.Expression, model),
                        castType,
                        innerPositions,
                        model.Compilation
                    )
                }
                return nil
            }
            if value is BaseObjectCreationExpressionSyntax delegateCtor &&
                delegateCtor.ArgumentList is {Arguments: {Count: 1}} delegateCtorArgs &&
                model.GetOperation(delegateCtor) is IDelegateCreationOperation {
                return this.ObliviousPositionsOf(delegateCtorArgs.Arguments[0].Expression, model, flow)
            }
            if !(
                value is IdentifierNameSyntax ||
                    value is DeclarationExpressionSyntax ||
                    value is MemberAccessExpressionSyntax ||
                    value is MemberBindingExpressionSyntax ||
                    value is ElementAccessExpressionSyntax ||
                    value is ElementBindingExpressionSyntax ||
                    value is InvocationExpressionSyntax ||
                    value is BaseObjectCreationExpressionSyntax
            ) {
                return nil
            }
            let symbol ISymbol? = ArgumentStorageSymbol(value!!, model)
            // A method group converted to a delegate carries its return positions onto
            // the target delegate's return type parameter; otherwise a method group is not
            // the value of a call.
            if !(value is InvocationExpressionSyntax || value is BaseObjectCreationExpressionSyntax) {
                let methodGroup IMethodSymbol? = if symbol is IMethodSymbol m {
                    m
                } else if model.GetOperation(value!!) is IMethodReferenceOperation methodRef {
                    methodRef.Method
                } else {
                    default(IMethodSymbol?)
                }
                if methodGroup != nil {
                    return this.ObliviousMethodGroupDelegatePositions(value!!, methodGroup, model, flow)
                }
            }
            let positions = ObliviousPositionSet()
            if symbol != nil && !(value is BaseObjectCreationExpressionSyntax) {
                let declared = this.EffectiveDeclaredPositions(flow, symbol, model.Compilation)
                if declared != nil {
                    positions.Nullable.UnionWith(declared)
                }
                if flow.TryGetInferred(symbol.OriginalDefinition, out var inferred) {
                    positions.UnionWith(inferred)
                }
                if this.IsFrozenObliviousImportMember(symbol) {
                    CollectPlatformPositions(
                        StorageType(UnreducedDefinition(symbol)),
                        "",
                        positions.Platform,
                        allowOpenTypeParameter: !this.IsObliviousCompilation()
                    )
                }
                let declaredResultType ITypeSymbol? = StorageType(UnreducedDefinition(symbol))
                if declaredResultType != nil &&
                    (
                        !model.GetNullableContext(value!!.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) ||
                            declaredResultType.TypeKind == TypeKind.Delegate
                    ) {
                    CollectAnnotatedPositions(declaredResultType, "", positions.Nullable)
                }
                if symbol is IMethodSymbol invokedMethod &&
                    value is InvocationExpressionSyntax &&
                    this.MethodAwaitedReturnIsEmittedNullable(invokedMethod, model.Compilation) {
                    positions.Nullable.Add("0")
                }
                if symbol is IPropertySymbol efProp && this.IsObliviousEfEntityProperty(efProp, model.Compilation) {
                    positions.Nullable.Add("")
                }
                if symbol is IMethodSymbol iterMethod && this.IsPromotedSourceIteratorMethod(iterMethod) {
                    positions.Nullable.Add("0")
                }
                // A local that a G# nil test narrows reads as non-null at its top level,
                // so a generic call or local that takes its type from it does too.
                if positions.Nullable.Contains("") && value is IdentifierNameSyntax && this.IsNarrowedLocalRead(value) {
                    positions.Nullable.Remove("")
                }
            }
            let arrayReceiver ExpressionSyntax? = if value is ElementAccessExpressionSyntax ||
                value is ElementBindingExpressionSyntax {
                MemberReceiver(value)
            } else {
                nil
            }
            if arrayReceiver != nil &&
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    arrayReceiver,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol {
                let receiverPositions = this.ObliviousPositionsOf(arrayReceiver, model, flow)
                // A `System.Range` slice is an array of the same element; an index reads
                // the element at position `0`.
                if IsRangeElementArguments(value!!, model) {
                    positions.UnionWith(WithoutTopLevel(receiverPositions) ?? ObliviousPositionSet())
                } else {
                    positions.UnionWith(Subtree(receiverPositions, "0"))
                }
            } else if value is BaseObjectCreationExpressionSyntax creation {
                positions.UnionWith(this.ObliviousCreationPositions(creation, model, flow))
            } else if symbol is IFieldSymbol tupleField && tupleField.ContainingType?.IsTupleType == true {
                let tupleIndex = TupleFieldIndex(tupleField)
                let tupleReceiver ExpressionSyntax? = if value is MemberBindingExpressionSyntax {
                    ConditionalReceiver(value)
                } else {
                    MemberReceiver(value)
                }
                if tupleIndex >= 0 && tupleReceiver != nil {
                    positions.UnionWith(
                        Subtree(this.ObliviousPositionsOf(tupleReceiver, model, flow), TupleElementPosition(tupleIndex))
                    )
                }
            } else if (symbol is IFieldSymbol || symbol is IPropertySymbol || symbol is IMethodSymbol) &&
                StorageType(UnreducedDefinition(symbol!!)) is {} memberType &&
                MentionsTypeParameter(memberType) {
                let bindings = this.ObliviousMemberTypeArguments(value!!, symbol!!, model, flow)
                Substitute(memberType, bindings, "", positions)
            }
            return Filtered(
                TranslationContext.GetRawCSharpExpressionType(model, value!!, RawRoslynTypeReason.PrePassAnalysis) ??
                    StorageType(symbol),
                positions
            )
        }

        private func ResolveTargetDelegateType(value ExpressionSyntax, model SemanticModel) INamedTypeSymbol? {
            let infoType = TranslationContext.GetRawCSharpExpressionType(
                model,
                value,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let infoConvertedType = TranslationContext.GetRawCSharpConvertedType(
                model,
                value,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if infoConvertedType is INamedTypeSymbol{TypeKind: TypeKind.Delegate} converted {
                return converted
            }
            if infoType is INamedTypeSymbol{TypeKind: TypeKind.Delegate} direct {
                return direct
            }
            let op IOperation? = model.GetOperation(value)
            if op is IDelegateCreationOperation &&
                TranslationContext.GetRawCSharpOpType(op, RawRoslynTypeReason.PrePassAnalysis) is INamedTypeSymbol{
                    TypeKind: TypeKind.Delegate
                } created {
                return created
            }
            if op?.Parent is IDelegateCreationOperation parentDelegateOp &&
                TranslationContext.GetRawCSharpOpType(
                    parentDelegateOp,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol{TypeKind: TypeKind.Delegate} parentCreated {
                return parentCreated
            }
            var node ExpressionSyntax = value
            while node.Parent is ParenthesizedExpressionSyntax paren {
                node = paren
            }
            if node.Parent is AssignmentExpressionSyntax assignment &&
                assignment.Right == node &&
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    assignment.Left,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol{TypeKind: TypeKind.Delegate} assignedDelegate {
                return assignedDelegate
            }
            return nil
        }

        private func ProjectReturnPositionsToTarget(
            sourceType ITypeSymbol?,
            targetReturnType ITypeSymbol?,
            positions ObliviousPositionSet,
            compilation Compilation
        ) ObliviousPositionSet {
            if sourceType == nil || targetReturnType == nil || positions.IsEmpty {
                return positions
            }
            let projected = ObliviousPositionSet()
            if targetReturnType.IsReferenceType {
                if positions.Nullable.Contains("") {
                    projected.Nullable.Add("")
                }
                if positions.Platform.Contains("") {
                    projected.Platform.Add("")
                }
            }
            if SameContainerShape(sourceType, targetReturnType) {
                let srcArgs = PositionArguments(sourceType)
                let dstArgs = PositionArguments(targetReturnType)
                if srcArgs != nil && dstArgs != nil {
                    for var i = 0; i < srcArgs.Count && i < dstArgs.Count; i++ {
                        let head = IndexPosition(i)
                        let childPos = Subtree(positions, head)
                        if !childPos.IsEmpty {
                            let projectedChild = this.ProjectReturnPositionsToTarget(
                                srcArgs[i],
                                dstArgs[i],
                                childPos,
                                compilation
                            )
                            projected.UnionWith(Prefixed(projectedChild, head))
                        }
                    }
                }
                return projected
            }
            let flowSiblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            if targetReturnType is INamedTypeSymbol named &&
                FlatTypeArguments(named).Count > 0 &&
                ViewPositions(
                    sourceType,
                    named.OriginalDefinition,
                    positions,
                    compilation as CSharpCompilation,
                    flowSiblings
                ) is {} view {
                let dstArgs = FlatTypeArguments(named)
                for var i = 0; i < view.Count && i < dstArgs.Count; i++ {
                    if !view[i].Positions.IsEmpty {
                        let projectedArg = this.ProjectReturnPositionsToTarget(
                            view[i].Argument,
                            dstArgs[i],
                            view[i].Positions,
                            compilation
                        )
                        projected.UnionWith(Prefixed(projectedArg, IndexPosition(i)))
                    }
                }
                return projected
            }
            if MapToStorageType(
                sourceType,
                targetReturnType,
                positions,
                compilation as CSharpCompilation,
                flowSiblings
            ) is {} mapped {
                projected.UnionWith(mapped)
            }
            return projected
        }

        private func IsObliviousEfEntityProperty(property IPropertySymbol, compilation Compilation) bool {
            let unreduced = UnreducedDefinition(property) as IPropertySymbol
            if unreduced == nil ||
                !TranslationContext
                    .GetRawCSharpPropertyType(unreduced, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpPropertyType(unreduced, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return false
            }
            if unreduced.ContainingAssembly != nil &&
                !SymbolEqualityComparer.Default.Equals(unreduced.ContainingAssembly, compilation.Assembly) {
                if this.TryResolveDependencySymbol(compilation, unreduced, out var dep, out var depSym) &&
                    dep is CSharpCompilation depComp &&
                    depSym is IPropertySymbol depProp {
                    if depComp.Options.NullableContextOptions == NullableContextOptions.Disable &&
                        ObliviousNullabilityAnalyzer
                            .CollectEfEntityTypes(depComp)
                            .Contains(depProp.ContainingType.OriginalDefinition) {
                        return true
                    }
                    if NullabilityImportAdapter.IsDeclaredOblivious(
                        TranslationContext.GetRawCSharpPropertyType(depProp, RawRoslynTypeReason.PrePassAnalysis)
                    ) &&
                        depProp.ContainingType.IsRecord &&
                        NormalizePositionalRecordProperty(depProp) is IParameterSymbol depRecordParam &&
                        PartialPartnerAllowsObliviousPromotion(depProp) &&
                        ObliviousNullabilityAnalyzer.IsTainted(depComp, depRecordParam, nil) {
                        return true
                    }
                }
                return false
            }
            return compilation is CSharpCompilation csharp &&
                csharp.Options.NullableContextOptions == NullableContextOptions.Disable &&
                ObliviousNullabilityAnalyzer
                    .CollectEfEntityTypes(compilation)
                    .Contains(unreduced.ContainingType.OriginalDefinition)
        }

        private func ObliviousLambdaDelegatePositions(
            lambda AnonymousFunctionExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let targetDelegate = this.ResolveTargetDelegateType(lambda, model)
            if targetDelegate == nil ||
                targetDelegate.TypeKind != TypeKind.Delegate ||
                targetDelegate.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                invokeDef.ReturnsVoid ||
                !MentionsTypeParameter(
                    TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return nil
            }
            let isAsync = lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
            let delegateReturnType = TranslationContext.GetRawCSharpReturnType(
                targetDelegate.DelegateInvokeMethod!!,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let lambdaReturnType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                (model.GetSymbolInfo(lambda).Symbol as IMethodSymbol),
                RawRoslynTypeReason.PrePassAnalysis
            ) ??
                delegateReturnType
            if isAsync && !IsGenericTaskLike(lambdaReturnType) {
                return nil
            }
            let targetLogicalReturn ITypeSymbol = if isAsync && IsGenericTaskLike(delegateReturnType) {
                (delegateReturnType as INamedTypeSymbol)!!.TypeArguments[0]
            } else {
                delegateReturnType
            }
            let allowAmbientNullability = isAsync || IsGenericTaskLike(delegateReturnType)
            let combined = ObliviousPositionSet()
            for result in LambdaResults(lambda) {
                this.CollectProjectedLambdaResultPositions(
                    result,
                    targetLogicalReturn,
                    allowAmbientNullability,
                    model,
                    flow,
                    combined
                )
            }
            if targetLogicalReturn.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(targetLogicalReturn) {
                combined.Nullable.Remove("")
            }
            if combined.IsEmpty {
                return nil
            }
            let bindings = TypeParameterMap()
            if isAsync {
                Unify(
                    TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                    delegateReturnType,
                    Prefixed(combined, "0"),
                    bindings
                )
            } else {
                Unify(
                    TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                    delegateReturnType,
                    combined,
                    bindings
                )
            }
            if bindings.Count == 0 {
                return nil
            }
            let delegatePositions = ObliviousPositionSet()
            Substitute(targetDelegate.OriginalDefinition, bindings, "", delegatePositions)
            return Filtered(targetDelegate, delegatePositions)
        }

        private func CollectProjectedLambdaResultPositions(
            expression ExpressionSyntax?,
            targetLogicalReturn ITypeSymbol,
            allowAmbientNullability bool,
            model SemanticModel,
            flow ObliviousContainerFlow,
            combined ObliviousPositionSet
        ) {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return
            }
            if this.UserDefinedConversionOperator(unwrapped, model) == nil {
                if unwrapped is ConditionalExpressionSyntax conditional {
                    this.CollectProjectedLambdaResultPositions(
                        conditional.WhenTrue,
                        targetLogicalReturn,
                        allowAmbientNullability,
                        model,
                        flow,
                        combined
                    )
                    this.CollectProjectedLambdaResultPositions(
                        conditional.WhenFalse,
                        targetLogicalReturn,
                        allowAmbientNullability,
                        model,
                        flow,
                        combined
                    )
                    return
                }
                if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    let leftCombined = ObliviousPositionSet()
                    this.CollectProjectedLambdaResultPositions(
                        coalesce.Left,
                        targetLogicalReturn,
                        allowAmbientNullability,
                        model,
                        flow,
                        leftCombined
                    )
                    leftCombined.Nullable.Remove("")
                    leftCombined.Platform.Remove("")
                    combined.UnionWith(leftCombined)
                    this.CollectProjectedLambdaResultPositions(
                        coalesce.Right,
                        targetLogicalReturn,
                        allowAmbientNullability,
                        model,
                        flow,
                        combined
                    )
                    return
                }
                if unwrapped is SwitchExpressionSyntax switchExpression {
                    for arm in switchExpression.Arms {
                        this.CollectProjectedLambdaResultPositions(
                            arm.Expression,
                            targetLogicalReturn,
                            allowAmbientNullability,
                            model,
                            flow,
                            combined
                        )
                    }
                    return
                }
            }
            if this.LambdaResultPositionsOf(unwrapped, allowAmbientNullability, model, flow) is {} resultPositions {
                let resultType ITypeSymbol? = if this.UserDefinedConversionOperator(unwrapped, model) is {} op {
                    TranslationContext.GetRawCSharpReturnType(op, RawRoslynTypeReason.PrePassAnalysis)
                } else {
                    StoredValueType(unwrapped, model)
                }
                let projected = this.ProjectReturnPositionsToTarget(
                    resultType,
                    targetLogicalReturn,
                    resultPositions,
                    model.Compilation
                )
                combined.UnionWith(projected)
            }
        }

        private func LambdaResultPositionsOf(
            result ExpressionSyntax,
            allowAmbientNullability bool,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let positions = ObliviousPositionSet()
            if this.ConvertedObliviousPositionsOf(result, model, flow) is {} flowPositions {
                positions.UnionWith(flowPositions)
            }
            if !allowAmbientNullability &&
                !model.GetNullableContext(result.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) &&
                Unparenthesize(result) is ConditionalAccessExpressionSyntax {
                positions.Nullable.Remove("")
            }
            if this.ExpressionMayBeNullAtTopLevel(result, model, allowAmbientNullability) {
                positions.Nullable.Add("")
            }
            return if positions.IsEmpty { nil } else { positions }
        }

        private func ExpressionMayBeNullAtTopLevel(
            expression ExpressionSyntax?,
            model SemanticModel,
            allowAmbientNullability bool = true
        ) bool {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return false
            }
            if unwrapped is AnonymousFunctionExpressionSyntax {
                return false
            }
            if !(unwrapped is InvocationExpressionSyntax || unwrapped is BaseObjectCreationExpressionSyntax) &&
                (
                    model.GetSymbolInfo(unwrapped).Symbol is IMethodSymbol ||
                        model.GetOperation(unwrapped) is IMethodReferenceOperation
                ) {
                return false
            }
            if this.UserDefinedConversionOperator(unwrapped, model) is {} conversionOp {
                let returnType = TranslationContext.GetRawCSharpReturnType(
                    conversionOp,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if (returnType.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(returnType)) ||
                    returnType.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T ||
                    this.EmittedTopLevelIsNullable(conversionOp, model.Compilation) {
                    return true
                }
                let infoType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    unwrapped,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let infoConvertedType = TranslationContext.GetRawCSharpConvertedType(
                    model,
                    unwrapped,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if !ObliviousNullabilityAnalyzer.CanForwardConversionOperandNullability(
                    infoConvertedType,
                    infoType,
                    conversionOp
                ) {
                    return false
                }
            }
            if unwrapped is PostfixUnaryExpressionSyntax suppress &&
                suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                return false
            }
            if this.IsNullPreservingElementExpression(unwrapped, model) {
                return true
            }
            if unwrapped is ConditionalExpressionSyntax conditional {
                return this.ExpressionMayBeNullAtTopLevel(conditional.WhenTrue, model, allowAmbientNullability) ||
                    this.ExpressionMayBeNullAtTopLevel(conditional.WhenFalse, model, allowAmbientNullability)
            }
            if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.ExpressionMayBeNullAtTopLevel(coalesce.Right, model, allowAmbientNullability)
            }
            if unwrapped is SwitchExpressionSyntax switchExpression {
                return switchExpression.Arms.Any(
                    (arm SwitchExpressionArmSyntax) -> this.ExpressionMayBeNullAtTopLevel(
                        arm.Expression,
                        model,
                        allowAmbientNullability
                    )
                )
            }
            let annotationsEnabled = model
                .GetNullableContext(unwrapped.SpanStart)
                .HasFlag(NullableContext.AnnotationsEnabled)
            if unwrapped is ConditionalAccessExpressionSyntax {
                return allowAmbientNullability || annotationsEnabled
            }
            if unwrapped is BinaryExpressionSyntax asExpr && asExpr.IsKind(SyntaxKind.AsExpression) {
                return allowAmbientNullability || annotationsEnabled
            }
            if unwrapped is IdentifierNameSyntax && this.IsNarrowedLocalRead(unwrapped) {
                return false
            }
            if (allowAmbientNullability || annotationsEnabled) && TranslationContext.IsFlowNullable(model, unwrapped) {
                return true
            }
            if unwrapped is AwaitExpressionSyntax awaited {
                let awaitedSymbol ISymbol? = model.GetSymbolInfo(awaited.Expression).Symbol
                if awaitedSymbol is IMethodSymbol awaitedMethod &&
                    this.MethodAwaitedReturnIsEmittedNullable(awaitedMethod, model.Compilation) {
                    return true
                }
            }
            let sym ISymbol? = model.GetSymbolInfo(unwrapped).Symbol
            if !allowAmbientNullability &&
                !annotationsEnabled &&
                sym is IMethodSymbol m &&
                m.Name == "ToString" &&
                m.Parameters.Length == 0 &&
                !ObliviousNullabilityAnalyzer.IsTainted(model.Compilation as CSharpCompilation, m, nil) {
                return false
            }
            return sym != nil && this.EmittedTopLevelIsNullable(sym, model.Compilation)
        }

        private func ObliviousMethodGroupDelegatePositions(
            value ExpressionSyntax,
            method IMethodSymbol,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let targetDelegate = this.ResolveTargetDelegateType(value, model)
            if targetDelegate == nil ||
                targetDelegate.TypeKind != TypeKind.Delegate ||
                targetDelegate.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                invokeDef.ReturnsVoid ||
                !MentionsTypeParameter(
                    TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return nil
            }
            let returnPositions = ObliviousPositionSet()
            if this.EffectiveDeclaredPositions(flow, method, model.Compilation) is {} declared {
                returnPositions.Nullable.UnionWith(declared)
            }
            CollectAnnotatedPositions(
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis),
                "",
                returnPositions.Nullable
            )
            if TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis).IsReferenceType &&
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                returnPositions.Nullable.Add("")
            }
            if this.MethodAwaitedReturnIsEmittedNullable(method, model.Compilation) {
                returnPositions.Nullable.Add("0")
            }
            if this.EmittedTopLevelIsNullable(method, model.Compilation) {
                returnPositions.Nullable.Add("")
            }
            if returnPositions.Nullable.Contains("") {
                var sinkPositions HashSet[string]? = nil
                var destSymbol ISymbol? = nil
                var whole ExpressionSyntax = value
                while true {
                    if whole.Parent is ArgumentSyntax{
                        Parent: ArgumentListSyntax{Parent: BaseObjectCreationExpressionSyntax delegateCtor}
                    } &&
                        delegateCtor.ArgumentList?.Arguments.Count == 1 &&
                        model.GetOperation(delegateCtor) is IDelegateCreationOperation {
                        whole = delegateCtor
                        continue
                    }
                    let next ExpressionSyntax? = switch whole.Parent {
                        case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                        case suppress is PostfixUnaryExpressionSyntax when suppress.IsKind(
                            SyntaxKind.SuppressNullableWarningExpression
                        ): suppress
                        case castExpression is CastExpressionSyntax: castExpression
                        case checkedExpression is CheckedExpressionSyntax: checkedExpression
                        case conditional is ConditionalExpressionSyntax when conditional.Condition != whole: conditional
                        case coalesce is BinaryExpressionSyntax when coalesce.IsKind(
                            SyntaxKind.CoalesceExpression
                        ): coalesce
                        case arm is SwitchExpressionArmSyntax when arm.Expression == whole:
                        arm.Parent as SwitchExpressionSyntax
                        default: default(ExpressionSyntax?)
                    }
                    if next == nil {
                        break
                    }
                    whole = next
                }
                let (sink, sinkPrefix) = this.DirectValueSink(whole, model)
                if sink != nil && sinkPrefix == "" {
                    destSymbol = sink
                    let merged = HashSet[string](System.StringComparer.Ordinal)
                    if this.EffectiveDeclaredPositions(flow, sink, model.Compilation) is {} declaredSink {
                        merged.UnionWith(declaredSink)
                    }
                    if flow.TryGetInferred(sink.OriginalDefinition, out var inferredSink) {
                        merged.UnionWith(inferredSink.Nullable)
                    }
                    if merged.Count > 0 {
                        sinkPositions = merged
                    }
                }
                if destSymbol != nil &&
                    this.MethodGroupNotNullIfNotNullSatisfied(
                        value,
                        method,
                        targetDelegate,
                        model,
                        flow,
                        sinkPositions,
                        destSymbol
                    ) {
                    returnPositions.Nullable.Remove("")
                }
            }
            if returnPositions.IsEmpty {
                return nil
            }
            let targetReturnType = TranslationContext.GetRawCSharpReturnType(
                targetDelegate.DelegateInvokeMethod!!,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let projectedReturn = this.ProjectReturnPositionsToTarget(
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis),
                targetReturnType,
                returnPositions,
                model.Compilation
            )
            if targetReturnType.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(targetReturnType) {
                projectedReturn.Nullable.Remove("")
            }
            if projectedReturn.IsEmpty {
                return nil
            }
            let bindings = TypeParameterMap()
            Unify(
                TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                targetReturnType,
                projectedReturn,
                bindings
            )
            if bindings.Count == 0 {
                return nil
            }
            let delegatePositions = ObliviousPositionSet()
            Substitute(targetDelegate.OriginalDefinition, bindings, "", delegatePositions)
            return Filtered(targetDelegate, delegatePositions)
        }

        // Whether G# narrows the local or parameter that [`read`](paramref) reads to
        // non-null. The answer depends only on the read's own tree and enclosing body,
        // so the analysis and the translation of every document agree on it.
        private func IsNarrowedLocalRead(read ExpressionSyntax) bool {
            let modelScope = this.context.UseSemanticModelFor(read.SyntaxTree)
            let bodyScope SyntaxNode? = this.state.CurrentBodyScope
            this.state.CurrentBodyScope = nil
            let narrowed = this.IsGSharpFlowNarrowedLocal(read)
            this.state.CurrentBodyScope = bodyScope
            modelScope.Dispose()
            return narrowed
        }

        // The positions of an awaited result: the awaitable's positions carried
        // through its `GetAwaiter()` and the awaiter's `GetResult()`, so a task, a
        // value task and a configured awaitable (`ConfigureAwait(false)`) read alike.
        private func ObliviousAwaitedPositions(
            awaitExpression AwaitExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let info = model.GetAwaitExpressionInfo(awaitExpression)
            let getAwaiter IMethodSymbol? = info.GetAwaiterMethod
            let getResult IMethodSymbol? = info.GetResultMethod
            if getAwaiter == nil ||
                getResult == nil ||
                getAwaiter.IsExtensionMethod ||
                getAwaiter.ContainingType == nil ||
                getResult.ContainingType == nil {
                return nil
            }
            let operand = this.ObliviousPositionsOf(awaitExpression.Expression, model, flow)
            if operand == nil {
                return nil
            }
            let awaitableBindings = TypeParameterMap()
            Unify(
                getAwaiter.ContainingType.OriginalDefinition,
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    awaitExpression.Expression,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                operand,
                awaitableBindings
            )
            let awaiter = ObliviousPositionSet()
            Substitute(
                TranslationContext.GetRawCSharpReturnType(
                    getAwaiter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                awaitableBindings,
                "",
                awaiter
            )
            let awaiterBindings = TypeParameterMap()
            Unify(
                getResult.ContainingType.OriginalDefinition,
                TranslationContext.GetRawCSharpReturnType(getAwaiter, RawRoslynTypeReason.PrePassAnalysis),
                awaiter,
                awaiterBindings
            )
            let result = ObliviousPositionSet()
            Substitute(
                TranslationContext.GetRawCSharpReturnType(
                    getResult.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                awaiterBindings,
                "",
                result
            )
            return Filtered(
                TranslationContext.GetRawCSharpExpressionType(
                    model,
                    awaitExpression,
                    RawRoslynTypeReason.PrePassAnalysis
                ),
                result
            )
        }

        // The positions that the receiver of a member read and the arguments of a
        // generic call give the type parameters of the member's type.
        private func ObliviousMemberTypeArguments(
            value ExpressionSyntax,
            symbol ISymbol,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) Dictionary[ITypeParameterSymbol, ObliviousPositionSet] {
            let bindings = TypeParameterMap()
            this.SeedReceiverTypeArgumentBindings(value, symbol, model, flow, bindings)
            if value is InvocationExpressionSyntax call &&
                model.GetOperation(call) is IInvocationOperation operation &&
                operation.TargetMethod.IsGenericMethod {
                this.InferObliviousTypeArguments(
                    call,
                    operation.TargetMethod.OriginalDefinition.TypeParameters,
                    operation.Arguments,
                    HasExplicitTypeArguments(call.Expression),
                    model,
                    flow,
                    bindings
                )
            }
            return bindings
        }

        // The positions that a construction spells: its arguments give positions to
        // the type parameters of the constructed type, which the construction states.
        private func ObliviousCreationPositions(
            creation BaseObjectCreationExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            if model.GetOperation(creation) is not IObjectCreationOperation operation ||
                operation.Constructor == nil ||
                TranslationContext.GetRawCSharpOpType(
                    operation,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not INamedTypeSymbol created ||
                (operation.Arguments.Length == 0 && creation.Initializer == nil) {
                return nil
            }
            let definition = created.OriginalDefinition
            let parameters = FlatTypeArguments(definition)
            if parameters.Count == 0 {
                return nil
            }
            let bindings = TypeParameterMap()
            this.InferObliviousTypeArguments(
                creation,
                parameters.OfType[ITypeParameterSymbol]().ToList(),
                operation.Arguments,
                true,
                model,
                flow,
                bindings,
                creation.Initializer
            )
            if bindings.Count == 0 {
                return nil
            }
            let substituted = ObliviousPositionSet()
            Substitute(definition, bindings, "", substituted)
            let result = ObliviousPositionSet()
            for position in substituted.Nullable {
                if IsPromotablePosition(created, position, includeOblivious: true) {
                    result.Nullable.Add(position)
                }
            }
            return if result.IsEmpty { nil } else { result }
        }

        // Adds to [`bindings`](paramref) the positions that the arguments of a call give the
        // [`inferred`](paramref) type parameters. A lambda argument gives its results to
        // the result type of its delegate. A type argument that the call states
        // (`spelled`) is nullable at each position, because the translation spells it.
        private func InferObliviousTypeArguments(
            call SyntaxNode,
            inferred IEnumerable[ITypeParameterSymbol],
            arguments System.Collections.Immutable.ImmutableArray[IArgumentOperation],
            spelled bool,
            model SemanticModel,
            flow ObliviousContainerFlow,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
            initializer InitializerExpressionSyntax? = nil
        ) {
            if !this.activeInferredGenericCalls.Add(call) {
                return
            }
            try {
                this.InferObliviousTypeArgumentsCore(
                    call,
                    inferred,
                    arguments,
                    spelled,
                    model,
                    flow,
                    bindings,
                    initializer
                )
            } finally {
                this.activeInferredGenericCalls.Remove(call)
            }
        }

        private func InferObliviousTypeArgumentsCore(
            call SyntaxNode,
            inferred IEnumerable[ITypeParameterSymbol],
            arguments System.Collections.Immutable.ImmutableArray[IArgumentOperation],
            spelled bool,
            model SemanticModel,
            flow ObliviousContainerFlow,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
            initializer InitializerExpressionSyntax? = nil
        ) {
            let found = TypeParameterMap()
            // A construction's initializer writes give its type arguments positions as
            // its arguments do: `new List<string> { value }`, `new Box<T> { Value = value }`.
            if initializer != nil {
                for written in InitializerWrites(initializer, model) {
                    if !MentionsTypeParameter(written.Pattern) {
                        continue
                    }
                    var writtenPositions = this.ConvertedObliviousPositionsOf(written.Value, model, flow)
                    if !model.GetNullableContext(written.Value.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) &&
                        IsNullOrSuppressedNull(written.Value) {
                        let seeded = ObliviousPositionSet()
                        seeded.UnionWith(writtenPositions)
                        seeded.Nullable.Add("")
                        writtenPositions = seeded
                    }
                    if writtenPositions != nil {
                        Unify(written.Pattern, StoredValueType(written.Value, model), writtenPositions, found)
                    }
                }
            }
            let lambdas = List[(DelegateType ITypeSymbol, Lambda AnonymousFunctionExpressionSyntax)]()
            for argument in arguments {
                let argumentParameter IParameterSymbol? = argument.Parameter
                if argumentParameter == nil || argument.ArgumentKind == ArgumentKind.DefaultValue {
                    continue
                }
                let parameterType = TranslationContext.GetRawCSharpParameterType(
                    argumentParameter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if !MentionsTypeParameter(parameterType) {
                    continue
                }
                if argument.ArgumentKind == ArgumentKind.ParamArray {
                    if parameterType is IArrayTypeSymbol arrayParameter &&
                        argument.Value is IArrayCreationOperation{Initializer: {} initializer} {
                        for element in initializer.ElementValues {
                            let elementValue ExpressionSyntax? = ArgumentValueSyntax(element)
                            if !IsWrittenIn(call, elementValue) {
                                continue
                            }
                            if Unparenthesize(elementValue) is AnonymousFunctionExpressionSyntax paramLambda {
                                lambdas.Add((arrayParameter.ElementType, paramLambda))
                                continue
                            }
                            let elementPositions = this.ConvertedObliviousPositionsOf(elementValue, model, flow)
                            if elementPositions != nil {
                                Unify(
                                    arrayParameter.ElementType,
                                    StoredValueType(elementValue!!, model),
                                    elementPositions,
                                    found
                                )
                            }
                        }
                    }
                    continue
                }
                if argument.ArgumentKind == ArgumentKind.ParamCollection &&
                    argument.Value is ICollectionExpressionOperation collectionOp &&
                    GetParamsElementType(argumentParameter.OriginalDefinition) is {} paramCollectionElementType {
                    for element in collectionOp.Elements {
                        let elementValue ExpressionSyntax? = ArgumentValueSyntax(element)
                        if !IsWrittenIn(call, elementValue) {
                            continue
                        }
                        if Unparenthesize(elementValue) is AnonymousFunctionExpressionSyntax paramLambda {
                            lambdas.Add((paramCollectionElementType, paramLambda))
                            continue
                        }
                        let elementPositions = this.ConvertedObliviousPositionsOf(elementValue, model, flow)
                        if elementPositions != nil {
                            Unify(
                                paramCollectionElementType,
                                StoredValueType(elementValue!!, model),
                                elementPositions,
                                found
                            )
                        }
                    }
                    continue
                }
                let argumentValue ExpressionSyntax? = ArgumentValueSyntax(argument.Value)
                // An implicit argument, such as a `params` collection, can stand
                // for the call itself.
                if !IsWrittenIn(call, argumentValue) {
                    continue
                }
                if Unparenthesize(argumentValue) is AnonymousFunctionExpressionSyntax lambda {
                    lambdas.Add((parameterType, lambda))
                    continue
                }
                if argumentValue != nil &&
                    !model.GetNullableContext(argumentValue.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) &&
                    parameterType is ITypeParameterSymbol nullTp &&
                    Unparenthesize(argumentValue) is LiteralExpressionSyntax nullLit &&
                    nullLit.IsKind(SyntaxKind.NullLiteralExpression) {
                    var safeNullArg = true
                    let nullBoundArg ITypeSymbol? = ResolveCallBoundTypeArgument(call, model, nullTp)
                    if (
                        nullBoundArg != nil &&
                            this.ReturnSinkPromotionInvalidatesArguments(arguments, nullTp, "", nullBoundArg)
                    ) ||
                        !this.ResultSinkAllowsPromotion(call, nullTp, "", model, flow) {
                        safeNullArg = false
                    }
                    if safeNullArg {
                        let nullPos = ObliviousPositionSet()
                        nullPos.Nullable.Add("")
                        Unify(
                            parameterType,
                            TranslationContext.GetRawCSharpParameterType(
                                argumentParameter,
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            nullPos,
                            found
                        )
                    }
                    continue
                }
                var argumentPositions = this.ConvertedObliviousPositionsOf(argumentValue, model, flow)
                if !spelled && argumentPositions != nil && argumentValue != nil {
                    let unwrappedArg = Unparenthesize(argumentValue)
                    if unwrappedArg != nil &&
                        this.IsFrozenObliviousImportMember(model.GetSymbolInfo(unwrappedArg).Symbol) &&
                        !HasNestedReferencePosition(
                            TranslationContext.GetRawCSharpExpressionType(
                                model,
                                unwrappedArg,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        ) {
                        using let _ = this.context.UseSemanticModelFor(argumentValue.SyntaxTree)
                        if this.ValueFeedsTypeInference(argumentValue) {
                            argumentPositions = WithoutTopLevel(argumentPositions)
                        }
                    }
                }
                if (argumentParameter.RefKind != RefKind.None || ContainsArrayType(parameterType)) &&
                    ObliviousNullabilityAnalyzer.TryResolveTupleContainerSource(
                        argumentValue,
                        model,
                        out var storage,
                        out var declared,
                        out var storagePrefix,
                        unwrapSuppressions: true
                    ) {
                    let path = if storagePrefix.Length == 0 {
                        List[int32]()
                    } else {
                        storagePrefix
                            .Split('.')
                            .Select(
                                (index string) -> int32.Parse(index, System.Globalization.CultureInfo.InvariantCulture)
                            )
                            .ToList()
                    }
                    let tuplePositions = ObliviousPositionSet()
                    this.CollectTupleStoragePositions(storage!!, declared, model, path, "", tuplePositions.Nullable)
                    if !tuplePositions.IsEmpty {
                        if argumentPositions != nil {
                            tuplePositions.UnionWith(argumentPositions)
                        }
                        argumentPositions = tuplePositions
                    }
                }
                let argValueType ITypeSymbol? = StoredValueType(argumentValue!!, model)
                let siblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                if argumentPositions != nil ||
                    ObliviousNullabilityAnalyzer.HasPromotedImplementedInterface(
                        this.context.Compilation,
                        argValueType,
                        siblings
                    ) {
                    let isMethodGroupArg = parameterType.TypeKind == TypeKind.Delegate &&
                        !(
                            argumentValue is InvocationExpressionSyntax ||
                                argumentValue is BaseObjectCreationExpressionSyntax
                        ) &&
                        (
                            ArgumentStorageSymbol(argumentValue!!, model) is IMethodSymbol ||
                                model.GetOperation(argumentValue!!) is IMethodReferenceOperation
                        )
                    if isMethodGroupArg {
                        let candidateFound = TypeParameterMap()
                        Unify(
                            parameterType,
                            argValueType,
                            argumentPositions ?? ObliviousPositionSet(),
                            candidateFound,
                            this.context.Compilation,
                            siblings
                        )
                        for kv in candidateFound {
                            let candidateTp = kv.Key
                            let candidatePos = kv.Value
                            let safePositions = ObliviousPositionSet()
                            safePositions.Platform.UnionWith(candidatePos.Platform)
                            for pos in candidatePos.Nullable {
                                if pos == "" && this.ResultSinkRejectsPromotion(call, candidateTp, pos, model, flow) {
                                    continue
                                }
                                safePositions.Nullable.Add(pos)
                            }
                            if !safePositions.IsEmpty {
                                AddTypeParameterPositions(found, candidateTp, safePositions)
                            }
                        }
                    } else {
                        Unify(
                            parameterType,
                            argValueType,
                            argumentPositions ?? ObliviousPositionSet(),
                            found,
                            this.context.Compilation,
                            siblings
                        )
                    }
                }
            }
            let callReturnsGenericTaskLike = call is InvocationExpressionSyntax taskCall &&
                model.GetOperation(taskCall) is IInvocationOperation taskCallOp &&
                !taskCallOp.TargetMethod.OriginalDefinition.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                IsGenericTaskLike(
                    TranslationContext.GetRawCSharpReturnType(
                        taskCallOp.TargetMethod,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                )
            for (delegateType, lambda) in lambdas {
                let invoke IMethodSymbol? = GetDelegateInvokeMethod(delegateType)
                if invoke == nil || invoke.ReturnsVoid {
                    continue
                }
                // An `async` lambda's results are its task's result, position `0` of the
                // task that the lambda returns.
                let isAsync = lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
                let lambdaTask ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                    (model.GetSymbolInfo(lambda).Symbol as IMethodSymbol),
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if isAsync && !IsGenericTaskLike(lambdaTask) {
                    continue
                }
                for result in LambdaResults(lambda) {
                    if call is BaseObjectCreationExpressionSyntax creation &&
                        TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                    is ITypeParameterSymbol factoryResult &&
                        this.FactoryResultCanBeNullable(creation, result, factoryResult, model) {
                        let nullableResult = ObliviousPositionSet()
                        nullableResult.Nullable.Add("")
                        AddTypeParameterPositions(found, factoryResult, nullableResult)
                    }
                    let resultPositions = this.ConvertedObliviousPositionsOf(result, model, flow)
                    let addTopLevelFromCall = callReturnsGenericTaskLike &&
                        !model.GetNullableContext(result.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) &&
                        this.UserDefinedConversionOperator(result, model) == nil &&
                        !model.GetConversion(result).IsUserDefined &&
                        ArgumentStorageSymbol(result, model) is IMethodSymbol resultMethod &&
                        !ObliviousNullabilityAnalyzer.IsReferenceReturnEnvelope(resultMethod) &&
                        !this.IsPromotedSourceIteratorMethod(resultMethod) &&
                        {
                        let resultReturn = StorageType(UnreducedDefinition(resultMethod))
                        (
                            resultReturn != nil &&
                                resultReturn.IsReferenceType &&
                                NullabilityImportAdapter.IsDeclaredNullable(resultReturn)
                        ) ||
                            (
                                resultReturn != nil &&
                                    resultReturn.IsReferenceType &&
                                    NullabilityImportAdapter.IsDeclaredOblivious(resultReturn) &&
                                    ObliviousNullabilityAnalyzer.IsTainted(
                                        this.context.Compilation,
                                        resultMethod,
                                        this.context.SiblingCompilations
                                    )
                            )
                    }
                    if resultPositions != nil {
                        let candidateFound = TypeParameterMap()
                        if isAsync {
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                lambdaTask,
                                Prefixed(resultPositions, "0"),
                                candidateFound
                            )
                        } else {
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                StoredValueType(result, model),
                                resultPositions,
                                candidateFound
                            )
                        }
                        for kv in candidateFound {
                            let candidateTp = kv.Key
                            let candidatePos = kv.Value
                            let safePositions = ObliviousPositionSet()
                            safePositions.Platform.UnionWith(candidatePos.Platform)
                            for pos in candidatePos.Nullable {
                                if pos == "" && this.ResultSinkRejectsPromotion(call, candidateTp, pos, model, flow) {
                                    continue
                                }
                                safePositions.Nullable.Add(pos)
                            }
                            if !safePositions.IsEmpty {
                                AddTypeParameterPositions(found, candidateTp, safePositions)
                            }
                        }
                    }
                    if !isAsync && call is InvocationExpressionSyntax invCall {
                        let filteredSeeded = this.CollectNullFilteredLambdaResultPositions(invCall, result, model)
                        if filteredSeeded != nil && !filteredSeeded.IsEmpty {
                            let candidateFound = TypeParameterMap()
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                StoredValueType(result, model),
                                filteredSeeded,
                                candidateFound
                            )
                            for kv in candidateFound {
                                let candidateTp = kv.Key
                                let candidatePos = kv.Value
                                let safePositions = ObliviousPositionSet()
                                for pos in candidatePos.Nullable {
                                    if this.ResultSinkRejectsPromotion(call, candidateTp, pos, model, flow) {
                                        continue
                                    }
                                    safePositions.Nullable.Add(pos)
                                }
                                if !safePositions.IsEmpty {
                                    AddTypeParameterPositions(found, candidateTp, safePositions)
                                }
                            }
                        }
                    }
                    if addTopLevelFromCall {
                        let topOnly = ObliviousPositionSet()
                        topOnly.Nullable.Add("")
                        let candidateFound = TypeParameterMap()
                        if isAsync {
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                lambdaTask,
                                Prefixed(topOnly, "0"),
                                candidateFound
                            )
                        } else {
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                StoredValueType(result, model),
                                topOnly,
                                candidateFound
                            )
                        }
                        for kv in candidateFound {
                            let candidateTp = kv.Key
                            let candidatePos = kv.Value
                            let boundArg ITypeSymbol? = ResolveCallBoundTypeArgument(call, model, candidateTp)
                            let safePositions = ObliviousPositionSet()
                            for pos in candidatePos.Nullable {
                                if (
                                    boundArg == nil ||
                                        !this.ReturnSinkPromotionInvalidatesArguments(
                                            arguments,
                                            candidateTp,
                                            pos,
                                            boundArg
                                        )
                                ) &&
                                    this.ResultSinkAllowsPromotion(call, candidateTp, pos, model, flow) {
                                    safePositions.Nullable.Add(pos)
                                }
                            }
                            if !safePositions.IsEmpty {
                                AddTypeParameterPositions(found, candidateTp, safePositions)
                            }
                        }
                    }
                }
            }
            for parameter in inferred {
                if found.TryGetValue(parameter, out var positions) {
                    // A constrained type parameter takes no `T?` argument in G#, so
                    // the argument keeps its non-null bridge instead.
                    if NullableTypeArgumentViolatesTranslatedConstraints(parameter, flow: flow) {
                        positions.Nullable.Remove("")
                        positions.Platform.Remove("")
                    }
                    if spelled {
                        positions.Nullable.UnionWith(positions.Platform)
                        positions.Platform.Clear()
                    }
                    AddTypeParameterPositions(bindings, parameter, positions)
                }
            }
            let callOperation = model.GetOperation(call)
            if callOperation is IInvocationOperation invocationOp && invocationOp.TargetMethod.IsGenericMethod {
                RefineMethodTypeArgumentBindings(invocationOp.TargetMethod, bindings, flow: flow)
            } else if callOperation is IObjectCreationOperation creationOp &&
                TranslationContext.GetRawCSharpOpType(
                    creationOp,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol created {
                RefineNamedTypeArgumentBindings(created, bindings)
            }
        }

        // Issue #6450: seed promoted nullable scalar or tuple-element positions on
        // a selector lambda result when a downstream LINQ predicate or projection
        // filters or observes that exact position for null.
        private func CollectNullFilteredLambdaResultPositions(
            call InvocationExpressionSyntax,
            result ExpressionSyntax,
            model SemanticModel
        ) ObliviousPositionSet? {
            if model.Compilation is not CSharpCompilation csharp ||
                model.GetNullableContext(result.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) {
                return nil
            }
            let seeded = ObliviousPositionSet()
            let tuplePath = List[int32]()
            using let _ = this.context.UseSemanticModelFor(call.SyntaxTree, csharp)
            this.CollectNullFilteredLambdaResultPositionsInto(call, result, model, tuplePath, "", seeded)
            return if seeded.IsEmpty { nil } else { seeded }
        }

        private func CollectNullFilteredLambdaResultPositionsInto(
            call InvocationExpressionSyntax,
            expression ExpressionSyntax?,
            model SemanticModel,
            tuplePath List[int32],
            positionPrefix string,
            seeded ObliviousPositionSet
        ) {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return
            }
            if this.UserDefinedConversionOperator(unwrapped, model) == nil {
                if unwrapped is ConditionalExpressionSyntax conditional {
                    this.CollectNullFilteredLambdaResultPositionsInto(
                        call,
                        conditional.WhenTrue,
                        model,
                        tuplePath,
                        positionPrefix,
                        seeded
                    )
                    this.CollectNullFilteredLambdaResultPositionsInto(
                        call,
                        conditional.WhenFalse,
                        model,
                        tuplePath,
                        positionPrefix,
                        seeded
                    )
                    return
                }
                if unwrapped is SwitchExpressionSyntax switchExpression {
                    for arm in switchExpression.Arms {
                        this.CollectNullFilteredLambdaResultPositionsInto(
                            call,
                            arm.Expression,
                            model,
                            tuplePath,
                            positionPrefix,
                            seeded
                        )
                    }
                    return
                }
                if unwrapped is TupleExpressionSyntax tuple {
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        tuplePath.Add(i)
                        this.CollectNullFilteredLambdaResultPositionsInto(
                            call,
                            tuple.Arguments[i].Expression,
                            model,
                            tuplePath,
                            JoinPosition(positionPrefix, TupleElementPosition(i)),
                            seeded
                        )
                        tuplePath.RemoveAt(tuplePath.Count - 1)
                    }
                    return
                }
            }
            if unwrapped is CastExpressionSyntax castExpr &&
                !NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpExpressionType(model, castExpr, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return
            }
            if this.ExpressionMayBeNullAtTopLevel(unwrapped, model, allowAmbientNullability: true) &&
                this.LambdaResultFeedsNullFilteringInvocation(
                    call,
                    includeNullHelperPredicates: true,
                    tuplePath: tuplePath
                ) {
                seeded.Nullable.Add(positionPrefix)
            }
        }

        private func ResultSinkAllowsPromotion(
            call SyntaxNode,
            typeParameter ITypeParameterSymbol,
            position string,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            if call is not ExpressionSyntax callExpr {
                return false
            }
            var openResultType ITypeSymbol? = nil
            var boundResultType ITypeSymbol? = nil
            let callOp = model.GetOperation(call)
            if callOp is IInvocationOperation invocationOp {
                openResultType = TranslationContext.GetRawCSharpReturnType(
                    invocationOp.TargetMethod.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                boundResultType = TranslationContext.GetRawCSharpReturnType(
                    invocationOp.TargetMethod,
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else if callOp is IObjectCreationOperation creationOp {
                openResultType = TranslationContext
                    .GetRawCSharpOpType(creationOp, RawRoslynTypeReason.PrePassAnalysis)
                    ?.OriginalDefinition
                boundResultType = TranslationContext.GetRawCSharpOpType(creationOp, RawRoslynTypeReason.PrePassAnalysis)
            } else {
                return false
            }
            if openResultType == nil || boundResultType == nil || !MentionsTypeParameter(openResultType) {
                return true
            }
            let singlePos = ObliviousPositionSet()
            singlePos.Nullable.Add(position)
            let singleBinding = TypeParameterMap()
            singleBinding[typeParameter] = singlePos
            let substituted = ObliviousPositionSet()
            Substitute(openResultType, singleBinding, "", substituted)
            if substituted.Nullable.Count == 0 {
                return true
            }
            var whole ExpressionSyntax = callExpr
            while whole.Parent is ParenthesizedExpressionSyntax or CheckedExpressionSyntax {
                whole = cast[ExpressionSyntax](whole.Parent)
            }
            // Fail-closed allowlist: only permit null-literal / task-lambda
            // promotion when the immediate destination is affirmatively proven
            // to accept the widened result without re-entering call inference.
            let parent SyntaxNode? = whole.Parent
            if parent is ExpressionStatementSyntax {
                return true
            }
            if parent is AwaitExpressionSyntax &&
                !model.GetNullableContext(call.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) &&
                IsGenericTaskLike(boundResultType) &&
                substituted.Nullable.Count == 1 &&
                substituted.Nullable.Contains("0") {
                return true
            }
            var sink ISymbol? = nil
            var sinkType ITypeSymbol? = nil
            var openSinkType ITypeSymbol? = nil
            var sealedDeclared HashSet[string]? = nil
            var requireAnnotatedSink = false
            if parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                if model.GetDeclaredSymbol(declarator) is not ILocalSymbol localSink ||
                    IsImplicitlyTypedLocal(localSink) {
                    return false
                }
                sink = localSink
                sinkType = TranslationContext.GetRawCSharpLocalType(localSink, RawRoslynTypeReason.PrePassAnalysis)
                openSinkType = TranslationContext.GetRawCSharpLocalType(localSink, RawRoslynTypeReason.PrePassAnalysis)
                requireAnnotatedSink = true
            } else if parent is ReturnStatementSyntax || parent is ArrowExpressionClauseSyntax {
                let anchor = if parent is ArrowExpressionClauseSyntax arrow {
                    arrow.Expression.SpanStart
                } else {
                    parent!!.SpanStart
                }
                if model.GetEnclosingSymbol(anchor) is not IMethodSymbol enclosingMethod ||
                    enclosingMethod.MethodKind == MethodKind.AnonymousFunction {
                    return false
                }
                let (declaredPositions, storageType) = this.SinkStorage(enclosingMethod, flow, model.Compilation)
                sink = enclosingMethod
                sinkType = storageType
                openSinkType = storageType
                sealedDeclared = declaredPositions
            } else {
                return false
            }
            if sink == nil || sinkType == nil || !SymbolEqualityComparer.Default.Equals(boundResultType, sinkType) {
                return false
            }
            let targetDecl ISymbol? = AccessorStorage(sink)?.OriginalDefinition
            let isSameCompilationSource = targetDecl != nil &&
                !targetDecl.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                targetDecl.DeclaringSyntaxReferences.Any(
                    (r SyntaxReference) -> model.Compilation.ContainsSyntaxTree(r.SyntaxTree)
                )
            for resultPos in substituted.Nullable {
                if resultPos == "" {
                    if !sinkType.IsReferenceType {
                        return false
                    }
                    if NullabilityImportAdapter.IsDeclaredNullable(sinkType) {
                        continue
                    }
                    if !requireAnnotatedSink &&
                        !flow.IsSealed &&
                        isSameCompilationSource &&
                        NullabilityImportAdapter.IsDeclaredOblivious(sinkType) {
                        continue
                    }
                    return false
                }
                let mappedPosType ITypeSymbol? = PositionType(sinkType, resultPos)
                if mappedPosType == nil || !mappedPosType.IsReferenceType {
                    return false
                }
                if NullabilityImportAdapter.IsDeclaredNullable(mappedPosType) {
                    continue
                }
                if requireAnnotatedSink || !NullabilityImportAdapter.IsDeclaredOblivious(mappedPosType) {
                    return false
                }
                if flow.IsSealed {
                    if sealedDeclared == nil || !sealedDeclared.Contains(resultPos) {
                        return false
                    }
                } else if !isSameCompilationSource ||
                    openSinkType == nil ||
                    !IsPromotablePosition(openSinkType, resultPos, includeOblivious: true) {
                    return false
                }
            }
            return true
        }

        private func FactoryResultCanBeNullable(
            creation BaseObjectCreationExpressionSyntax,
            result ExpressionSyntax?,
            typeParameter ITypeParameterSymbol,
            model SemanticModel
        ) bool {
            if creation.Parent is not MemberAccessExpressionSyntax member ||
                member.Expression != creation ||
                model.GetSymbolInfo(member).Symbol is not IPropertySymbol property ||
                !SymbolEqualityComparer.Default.Equals(
                    TranslationContext.GetRawCSharpPropertyType(
                        property.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    typeParameter
                ) {
                return false
            }
            return this.FactoryResultCanFlow(member, result, typeParameter, model)
        }

        private func FactoryResultCanFlow(
            exposed ExpressionSyntax,
            result ExpressionSyntax?,
            typeParameter ITypeParameterSymbol,
            model SemanticModel
        ) bool {
            if result == nil ||
                model.GetNullableContext(result.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) ||
                typeParameter.TypeParameterKind != TypeParameterKind.Type ||
                typeParameter.HasNotNullConstraint ||
                typeParameter.HasValueTypeConstraint ||
                typeParameter.HasReferenceTypeConstraint ||
                typeParameter.ConstraintTypes.Length != 0 ||
                model.Compilation is not CSharpCompilation compilation {
                return false
            }
            using let _ = this.context.UseSemanticModelFor(exposed.SyntaxTree, compilation)
            return this.NullableScalarReadIsObserved(exposed) && this.ExpressionMayBeNullAtTopLevel(result, model)
        }

        private func FreshFactoryResult(call InvocationExpressionSyntax, model SemanticModel) ITypeParameterSymbol? {
            if call.Expression is not MemberAccessExpressionSyntax{
                Expression: BaseObjectCreationExpressionSyntax{ArgumentList: {Arguments: {Count: 0}}, Initializer: nil}
            } ||
                model.GetOperation(call) is not IInvocationOperation operation ||
                operation.Instance == nil ||
                TranslationContext.GetRawCSharpReturnType(
                    operation.TargetMethod.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not ITypeParameterSymbol result ||
                !SymbolEqualityComparer.Default.Equals(
                    result.ContainingSymbol,
                    operation.TargetMethod.ContainingType.OriginalDefinition
                ) {
                return nil
            }
            for argument in operation.Arguments {
                if argument.Syntax is ArgumentSyntax source &&
                    Unparenthesize(source.Expression) is AnonymousFunctionExpressionSyntax lambda &&
                    argument.Parameter is {} parameter &&
                    GetDelegateInvokeMethod(
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    ) is {} invoke &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                        result
                    ) &&
                    LambdaResults(lambda).Any(
                        (value ExpressionSyntax) -> this.FactoryResultCanFlow(call, value, result, model)
                    ) {
                    return result
                }
            }
            return nil
        }

        // Issue #6422: whether a fixed non-null consumer sink rejects promoting
        // [`typeParameter`](paramref) at [`position`](paramref) on [`call`](paramref).
        // Walks strictly upward in syntax without re-entering type-argument inference.
        // Issue #6450: checks whether every promoted sequence-element position in
        // [`currentPositions`](paramref) feeds a downstream null-filtering or
        // null-observing LINQ invocation, including nested tuple-element paths.
        private func CurrentPositionsFeedNullFilteringInvocation(
            wholeInv InvocationExpressionSyntax,
            currentType ITypeSymbol,
            currentPositions HashSet[string]
        ) bool {
            if currentPositions.Count == 0 {
                return false
            }
            for pos in currentPositions {
                if pos == "0" {
                    if !this.LambdaResultFeedsNullFilteringInvocation(wholeInv, includeNullHelperPredicates: true) {
                        return false
                    }
                    continue
                }
                if pos.StartsWith("0.", System.StringComparison.Ordinal) &&
                    PositionType(currentType, "0") is INamedTypeSymbol{IsTupleType: true} elemTuple &&
                    TryTuplePathFromClrPosition(elemTuple, pos.Substring(2), out var tuplePath) &&
                    this.LambdaResultFeedsNullFilteringInvocation(
                        wholeInv,
                        includeNullHelperPredicates: true,
                        tuplePath: tuplePath
                    ) {
                    continue
                }
                return false
            }
            return true
        }

        private func ResultSinkRejectsPromotion(
            call SyntaxNode,
            typeParameter ITypeParameterSymbol,
            position string,
            model SemanticModel,
            flow ObliviousContainerFlow,
            requireInferredReadProof bool = false,
            allowScalarDereference bool = false
        ) bool {
            if call is not ExpressionSyntax callExpr {
                return false
            }
            var openResultType ITypeSymbol? = nil
            var boundResultType ITypeSymbol? = nil
            let callOp = model.GetOperation(call)
            if callOp is IInvocationOperation invocationOp {
                openResultType = TranslationContext.GetRawCSharpReturnType(
                    invocationOp.TargetMethod.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                boundResultType = TranslationContext.GetRawCSharpReturnType(
                    invocationOp.TargetMethod,
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else if callOp is IObjectCreationOperation creationOp {
                openResultType = TranslationContext
                    .GetRawCSharpOpType(creationOp, RawRoslynTypeReason.PrePassAnalysis)
                    ?.OriginalDefinition
                boundResultType = TranslationContext.GetRawCSharpOpType(creationOp, RawRoslynTypeReason.PrePassAnalysis)
            } else {
                return false
            }
            if openResultType == nil || boundResultType == nil || !MentionsTypeParameter(openResultType) {
                return false
            }
            let singlePos = ObliviousPositionSet()
            singlePos.Nullable.Add(position)
            let singleBinding = TypeParameterMap()
            singleBinding[typeParameter] = singlePos
            let substituted = ObliviousPositionSet()
            Substitute(openResultType, singleBinding, "", substituted)
            var currentPositions = HashSet[string](System.StringComparer.Ordinal)
            for resultPos in substituted.Nullable {
                if resultPos.Length > 0 {
                    currentPositions.Add(resultPos)
                }
            }
            if currentPositions.Count == 0 {
                return requireInferredReadProof && !this.NullableScalarReadIsObserved(callExpr, allowScalarDereference)
            }
            var currentExpr ExpressionSyntax = callExpr
            var currentType ITypeSymbol = boundResultType
            while currentPositions.Count > 0 {
                var whole ExpressionSyntax = currentExpr
                while true {
                    if model.GetConversion(whole).IsUserDefined {
                        break
                    }
                    let next ExpressionSyntax? = switch whole.Parent {
                        case parenthesized is ParenthesizedExpressionSyntax: parenthesized
                        case checkedExpression is CheckedExpressionSyntax: checkedExpression
                        case suppression is PostfixUnaryExpressionSyntax when suppression.IsKind(
                            SyntaxKind.SuppressNullableWarningExpression
                        ): suppression
                        case conditional is ConditionalExpressionSyntax when conditional.Condition != whole: conditional
                        case coalesce is BinaryExpressionSyntax when coalesce.IsKind(SyntaxKind.CoalesceExpression):
                        coalesce
                        case arm is SwitchExpressionArmSyntax when arm.Expression == whole:
                        arm.Parent as SwitchExpressionSyntax
                        case condAccess is ConditionalAccessExpressionSyntax when condAccess.WhenNotNull == whole:
                        condAccess
                        default: default(ExpressionSyntax?)
                    }
                    if next == nil {
                        break
                    }
                    whole = next
                }
                let parent SyntaxNode? = whole.Parent
                var outerCall ExpressionSyntax? = nil
                var outerParam IParameterSymbol? = nil
                var paramPrefix = ""
                if parent is MemberAccessExpressionSyntax member &&
                    member.Expression == whole &&
                    member.Parent is InvocationExpressionSyntax memberCall &&
                    model.GetOperation(memberCall) is IInvocationOperation memberOp &&
                    memberOp.TargetMethod.IsExtensionMethod &&
                    memberOp.Instance == nil {
                    let unreduced = memberOp.TargetMethod.ReducedFrom ?? memberOp.TargetMethod
                    if unreduced.Parameters.Length > 0 {
                        outerCall = memberCall
                        outerParam = unreduced.Parameters[0]
                    }
                } else if parent is ConditionalAccessExpressionSyntax condReceiver && condReceiver.Expression == whole {
                    var spine SyntaxNode? = condReceiver.WhenNotNull
                    while spine != nil {
                        if spine is InvocationExpressionSyntax condInv &&
                            condInv.Expression is MemberBindingExpressionSyntax {
                            if model.GetOperation(condInv) is IInvocationOperation condOp &&
                                condOp.TargetMethod.IsExtensionMethod &&
                                condOp.Instance == nil {
                                let unreduced = condOp.TargetMethod.ReducedFrom ?? condOp.TargetMethod
                                if unreduced.Parameters.Length > 0 {
                                    outerCall = condInv
                                    outerParam = unreduced.Parameters[0]
                                }
                            }
                            break
                        }
                        if spine is MemberAccessExpressionSyntax m {
                            spine = m.Expression
                        } else if spine is InvocationExpressionSyntax inv {
                            spine = inv.Expression
                        } else {
                            break
                        }
                    }
                } else if parent is ArgumentSyntax arg &&
                    arg.Expression == whole &&
                    arg.Parent?.Parent is ExpressionSyntax argCall {
                    let (resolvedParam, resolvedPrefix) = ArgumentDestination(arg, model)
                    if resolvedParam != nil {
                        outerCall = argCall
                        outerParam = resolvedParam
                        paramPrefix = resolvedPrefix
                    }
                }
                if outerCall != nil && outerParam != nil {
                    if whole is InvocationExpressionSyntax wholeInv && model.Compilation is CSharpCompilation csharp {
                        using let _ = this.context.UseSemanticModelFor(wholeInv.SyntaxTree, csharp)
                        if this.CurrentPositionsFeedNullFilteringInvocation(wholeInv, currentType, currentPositions) {
                            return false
                        }
                    }
                    let openParamType ITypeSymbol = TranslationContext.GetRawCSharpParameterType(
                        outerParam.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let boundParamType ITypeSymbol = TranslationContext.GetRawCSharpParameterType(
                        outerParam,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let incomingSet = ObliviousPositionSet()
                    for p in currentPositions {
                        incomingSet.Nullable.Add(p)
                    }
                    let projected = if paramPrefix.Length == 0 {
                        this.ProjectReturnPositionsToTarget(currentType, boundParamType, incomingSet, model.Compilation)
                    } else if boundParamType is IArrayTypeSymbol paramsArray {
                        Prefixed(
                            this.ProjectReturnPositionsToTarget(
                                currentType,
                                paramsArray.ElementType,
                                incomingSet,
                                model.Compilation
                            ),
                            paramPrefix
                        )
                    } else {
                        Prefixed(incomingSet, paramPrefix)
                    }
                    let genericPassthrough = ObliviousPositionSet()
                    let outerOp = model.GetOperation(outerCall)
                    let outerInvOp IInvocationOperation? = outerOp as IInvocationOperation
                    let outerCtorOp IObjectCreationOperation? = outerOp as IObjectCreationOperation
                    let createdOuter INamedTypeSymbol? = if TranslationContext.GetRawCSharpOpType(
                        outerCtorOp,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is INamedTypeSymbol{IsGenericType: true} createdNamed {
                        createdNamed
                    } else {
                        nil
                    }
                    for pos in projected.Nullable {
                        if pos.Length == 0 {
                            continue
                        }
                        let (enclosingTp, tpSuffix) = FindEnclosingTypeParameterAtPosition(openParamType, pos)
                        if requireInferredReadProof &&
                            outerCtorOp != nil &&
                            this.StorageSinkRejectsPosition(outerParam, boundParamType, pos, model, flow) {
                            return true
                        }
                        if enclosingTp != nil {
                            if tpSuffix.Length == 0 &&
                                NullabilityImportAdapter.IsDeclaredNullable(enclosingTp) &&
                                CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(enclosingTp) {
                                continue
                            }
                            let isInferableOnOuter = if outerInvOp != nil {
                                outerInvOp.TargetMethod.IsGenericMethod &&
                                    enclosingTp.TypeParameterKind == TypeParameterKind.Method &&
                                    SymbolEqualityComparer.Default.Equals(
                                        enclosingTp.ContainingSymbol,
                                        outerInvOp.TargetMethod.OriginalDefinition
                                    )
                            } else if createdOuter != nil {
                                enclosingTp.TypeParameterKind == TypeParameterKind.Type &&
                                    FlatTypeArguments(createdOuter.OriginalDefinition).Any(
                                        (arg ITypeSymbol) -> SymbolEqualityComparer.Default.Equals(arg, enclosingTp)
                                    )
                            } else {
                                false
                            }
                            if isInferableOnOuter {
                                let boundAtPos = PositionType(boundParamType, pos)
                                if !NullabilityImportAdapter.IsDeclaredNullable(boundAtPos) {
                                    genericPassthrough.Nullable.Add(pos)
                                }
                                continue
                            }
                            if outerInvOp != nil &&
                                outerInvOp.Instance != nil &&
                                enclosingTp.TypeParameterKind == TypeParameterKind.Type &&
                                outerInvOp.TargetMethod.ContainingType is {} ownerType &&
                                MemberReceiver(outerCall) is {} receiverExpr {
                                let flatOwnerParams = FlatTypeArguments(ownerType.OriginalDefinition)
                                var ownerIdx = -1
                                for var i = 0; i < flatOwnerParams.Count; i++ {
                                    if SymbolEqualityComparer.Default.Equals(flatOwnerParams[i], enclosingTp) {
                                        ownerIdx = i
                                        break
                                    }
                                }
                                if ownerIdx >= 0 {
                                    let mappedOwnerPos = JoinPosition(IndexPosition(ownerIdx), tpSuffix)
                                    let receiverType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                                        model,
                                        receiverExpr,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                    let recvKnown = this.KnownNonReentrantPositions(receiverExpr, model, flow)
                                    let projectedRecvKnown = if receiverType != nil && !recvKnown.IsEmpty {
                                        this.ProjectReturnPositionsToTarget(
                                            receiverType,
                                            ownerType,
                                            recvKnown,
                                            model.Compilation
                                        )
                                    } else {
                                        recvKnown
                                    }
                                    if projectedRecvKnown.Nullable.Contains(mappedOwnerPos) {
                                        continue
                                    }
                                    if model.GetSymbolInfo(Unparenthesize(receiverExpr)).Symbol is {} recvSym &&
                                        (
                                            recvSym is ILocalSymbol ||
                                                recvSym is IFieldSymbol ||
                                                recvSym is IPropertySymbol ||
                                                recvSym is IParameterSymbol ||
                                                recvSym is IMethodSymbol
                                        ) &&
                                        StorageType(recvSym) is {} recvType {
                                        let ownerTarget = HashSet[string](System.StringComparer.Ordinal){mappedOwnerPos}
                                        let mappedRecvPositions = if SameContainerShape(recvType, ownerType) {
                                            ownerTarget
                                        } else {
                                            this.ProjectSinkPositionsToValue(recvType, ownerType, ownerTarget)
                                        }
                                        if mappedRecvPositions != nil && mappedRecvPositions.Count > 0 {
                                            for mappedRecvPos in mappedRecvPositions {
                                                if this.StorageSinkRejectsPosition(
                                                    recvSym,
                                                    recvType,
                                                    mappedRecvPos,
                                                    model,
                                                    flow
                                                ) {
                                                    return true
                                                }
                                            }
                                            continue
                                        }
                                    }
                                }
                            }
                            if !requireInferredReadProof &&
                                parent is ArgumentSyntax &&
                                pos == "0" &&
                                currentType.IsReferenceType &&
                                IsBridgeableOneArgReferenceSequenceInterface(boundParamType) {
                                continue
                            }
                            if this.StorageSinkRejectsPosition(outerParam, boundParamType, pos, model, flow) {
                                return true
                            }
                            continue
                        }
                        if !requireInferredReadProof &&
                            parent is ArgumentSyntax &&
                            pos == "0" &&
                            currentType.IsReferenceType &&
                            IsBridgeableOneArgReferenceSequenceInterface(boundParamType) {
                            continue
                        }
                        if this.StorageSinkRejectsPosition(outerParam, boundParamType, pos, model, flow) {
                            return true
                        }
                    }
                    if genericPassthrough.IsEmpty {
                        return false
                    }
                    let outerBindings = TypeParameterMap()
                    Unify(openParamType, boundParamType, genericPassthrough, outerBindings)
                    let candidateBindings = List[(TypeParam ITypeParameterSymbol, Pos string)]()
                    for kv in outerBindings {
                        for p in kv.Value.Nullable {
                            candidateBindings.Add((kv.Key, p))
                        }
                    }
                    this.SeedKnownOuterCallEnvironment(
                        outerCall,
                        outerInvOp,
                        outerCtorOp,
                        whole,
                        model,
                        flow,
                        outerBindings
                    )
                    var outerOpenReturn ITypeSymbol? = nil
                    var outerBoundReturn ITypeSymbol? = nil
                    if outerInvOp != nil && outerInvOp.TargetMethod.IsGenericMethod {
                        RefineMethodTypeArgumentBindings(outerInvOp.TargetMethod, outerBindings, flow: flow)
                        outerOpenReturn = TranslationContext.GetRawCSharpReturnType(
                            outerInvOp.TargetMethod.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        outerBoundReturn = TranslationContext.GetRawCSharpReturnType(
                            outerInvOp.TargetMethod,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    } else if createdOuter != nil {
                        RefineNamedTypeArgumentBindings(createdOuter, outerBindings)
                        outerOpenReturn = createdOuter.OriginalDefinition
                        outerBoundReturn = createdOuter
                    } else {
                        return false
                    }
                    let forwardedBindings = TypeParameterMap()
                    for (candidateTp, candidatePos) in candidateBindings {
                        if !outerBindings.TryGetValue(candidateTp, out var refinedSet) ||
                            !refinedSet.Nullable.Contains(candidatePos) {
                            return true
                        }
                        if candidatePos.Length > 0 &&
                            ResolveCallBoundTypeArgument(outerCall, model, candidateTp) is {} boundArg &&
                            !IsPromotablePosition(boundArg, candidatePos, includeOblivious: true) {
                            return true
                        }
                        let survived = ObliviousPositionSet()
                        survived.Nullable.Add(candidatePos)
                        AddTypeParameterPositions(forwardedBindings, candidateTp, survived)
                    }
                    if outerOpenReturn == nil || outerBoundReturn == nil || !MentionsTypeParameter(outerOpenReturn) {
                        return false
                    }
                    let outerSubstituted = ObliviousPositionSet()
                    Substitute(outerOpenReturn, forwardedBindings, "", outerSubstituted)
                    let nextPositions = HashSet[string](System.StringComparer.Ordinal)
                    for p in outerSubstituted.Nullable {
                        if p.Length > 0 {
                            nextPositions.Add(p)
                        }
                    }
                    if nextPositions.Count == 0 {
                        return requireInferredReadProof &&
                            outerSubstituted.Nullable.Contains("") &&
                            !this.NullableScalarReadIsObserved(outerCall, allowScalarDereference)
                    }
                    currentExpr = outerCall
                    currentType = outerBoundReturn
                    currentPositions = nextPositions
                    continue
                }
                var sink ISymbol? = nil
                var sinkType ITypeSymbol? = nil
                var prefix = ""
                if parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                    let declaredSym = model.GetDeclaredSymbol(declarator)
                    if declaredSym is ILocalSymbol local {
                        if !IsImplicitlyTypedLocal(local) {
                            sink = local
                            sinkType = TranslationContext.GetRawCSharpLocalType(
                                local,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        } else if requireInferredReadProof {
                            return !this.EveryLocalReadAcceptsNullable(local, nestedOnly: true)
                        }
                    } else if declaredSym is IFieldSymbol field {
                        sink = field
                        sinkType = TranslationContext.GetRawCSharpFieldType(field, RawRoslynTypeReason.PrePassAnalysis)
                    }
                } else if requireInferredReadProof &&
                    parent is CommonForEachStatementSyntax loop &&
                    loop.Expression == whole {
                    let incoming = ObliviousPositionSet()
                    incoming.Nullable.UnionWith(currentPositions)
                    if EnumeratedPositions(currentType, incoming, model.Compilation)?.Nullable.Contains("") == true {
                        if loop is not ForEachStatementSyntax typed ||
                            model.GetDeclaredSymbol(typed) is not ILocalSymbol item {
                            return true
                        }
                        let itemType = TranslationContext.GetRawCSharpLocalType(
                            item,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        return !NullabilityImportAdapter.IsDeclaredNullable(itemType) &&
                            (
                                !typed.Type.IsVar ||
                                    !flow.IsSealed ||
                                    model != this.context.SemanticModel ||
                                    !this.EveryLocalReadAcceptsNullable(item)
                            )
                    }
                } else if parent is EqualsValueClauseSyntax{Parent: PropertyDeclarationSyntax propDecl} &&
                    model.GetDeclaredSymbol(propDecl) is IPropertySymbol propSym {
                    sink = propSym
                    sinkType = TranslationContext.GetRawCSharpPropertyType(propSym, RawRoslynTypeReason.PrePassAnalysis)
                } else if parent is AssignmentExpressionSyntax assign &&
                    (
                        assign.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                            assign.IsKind(SyntaxKind.CoalesceAssignmentExpression)
                    ) &&
                    assign.Right == whole &&
                    model.GetSymbolInfo(assign.Left).Symbol is {} assignedSym {
                    sink = assignedSym
                    sinkType = StorageType(assignedSym)
                } else if parent is ReturnStatementSyntax || parent is ArrowExpressionClauseSyntax {
                    let anchor = if parent is ArrowExpressionClauseSyntax arrow {
                        arrow.Expression.SpanStart
                    } else {
                        parent!!.SpanStart
                    }
                    if model.GetEnclosingSymbol(anchor) is IMethodSymbol enclosing &&
                        enclosing.MethodKind != MethodKind.AnonymousFunction {
                        sink = AccessorStorage(enclosing)
                        sinkType = StorageType(sink)
                        if enclosing.IsAsync && IsGenericTaskLike(sinkType) {
                            prefix = "0"
                        }
                    }
                }
                if sink == nil || sinkType == nil {
                    if requireInferredReadProof {
                        if model == this.context.SemanticModel &&
                            whole is InvocationExpressionSyntax materialization &&
                            this.TryGetLocalListMaterialization(materialization, out var listLocal, out var isArray) &&
                            this.LocalListReadsAcceptNullableElements(listLocal, isArray) {
                            return false
                        }
                        if parent is MemberAccessExpressionSyntax member && member.Expression == whole {
                            return model.GetSymbolInfo(member).Symbol is not IPropertySymbol property ||
                                MentionsTypeParameter(
                                    TranslationContext.GetRawCSharpPropertyType(
                                        property.OriginalDefinition,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                ) &&
                                !this.NullableScalarReadIsObserved(
                                    member,
                                    allowScalarDereference &&
                                        TranslationContext.GetRawCSharpPropertyType(
                                            property.OriginalDefinition,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        ) is ITypeParameterSymbol propertyParameter &&
                                        currentPositions.Contains(IndexPosition(propertyParameter.Ordinal))
                                )
                        }
                        if parent is ElementAccessExpressionSyntax element && element.Expression == whole {
                            return !this.NullableScalarReadIsObserved(
                                element,
                                allowScalarDereference && currentPositions.Contains("0")
                            )
                        }
                        if parent is ExpressionStatementSyntax {
                            return false
                        }
                        if parent is AwaitExpressionSyntax awaited &&
                            awaited.Expression == whole &&
                            IsGenericTaskLike(currentType) &&
                            currentPositions.Count == 1 &&
                            currentPositions.Contains("0") &&
                            (
                                this.NullableScalarReadIsObserved(awaited, allowScalarDereference) ||
                                    awaited.Parent is EqualsValueClauseSyntax{
                                        Parent: VariableDeclaratorSyntax targetLocal
                                    } &&
                                    model.GetDeclaredSymbol(targetLocal) is ILocalSymbol awaitLocal &&
                                    NullabilityImportAdapter.IsDeclaredOblivious(
                                        TranslationContext.GetRawCSharpLocalType(
                                            awaitLocal,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        )
                                    ) &&
                                    this.EveryLocalReadAcceptsNullable(awaitLocal)
                            ) {
                            return false
                        }
                        if parent is IsPatternExpressionSyntax observation &&
                            observation.Expression == whole &&
                            IsCollectionPatternIndependentOfElements(observation.Pattern, model) {
                            return false
                        }
                        // The converted type carries the contract of a tuple leaf, an
                        // initializer element, a yielded value or a delegate result.
                        // A missing projection is not evidence that the slot accepts nil.
                        let converted = TranslationContext.GetRawCSharpConvertedType(
                            model,
                            whole,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if converted == nil {
                            return true
                        }
                        let incoming = ObliviousPositionSet()
                        incoming.Nullable.UnionWith(currentPositions)
                        let target = this.ProjectReturnPositionsToTarget(
                            currentType,
                            converted,
                            incoming,
                            model.Compilation
                        )
                        return target.Nullable.Count == 0 ||
                            target.Nullable.Any(
                                (pos string) -> !NullabilityImportAdapter.IsDeclaredNullable(
                                    PositionType(converted, pos)
                                )
                            )
                    }
                    return false
                }
                let incomingSet = ObliviousPositionSet()
                for p in currentPositions {
                    incomingSet.Nullable.Add(p)
                }
                let targetTypeForProjection ITypeSymbol = if prefix == "0" &&
                    sinkType is INamedTypeSymbol taskSink &&
                    taskSink.TypeArguments.Length > 0 {
                    taskSink.TypeArguments[0]
                } else {
                    sinkType
                }
                let projected = this.ProjectReturnPositionsToTarget(
                    currentType,
                    targetTypeForProjection,
                    incomingSet,
                    model.Compilation
                )
                if requireInferredReadProof && projected.Nullable.Count == 0 {
                    return true
                }
                for pos in projected.Nullable {
                    let fullPos = JoinPosition(prefix, pos)
                    if fullPos.Length > 0 && this.StorageSinkRejectsPosition(sink, sinkType, fullPos, model, flow) {
                        return true
                    }
                }
                return false
            }
            return false
        }

        private func IsCollectionPatternIndependentOfElements(pattern PatternSyntax, model SemanticModel) bool ->
        IsNullConstantPattern(pattern) ||
            (
                pattern is RecursivePatternSyntax{
                    Type: nil,
                    Designation: nil,
                    PositionalPatternClause: nil,
                    PropertyPatternClause: {} clause
                } &&
                    clause.Subpatterns.All(
                        (subpattern SubpatternSyntax) -> model.GetOperation(subpattern) is IPropertySubpatternOperation{
                            Member: IPropertyReferenceOperation member,
                            Pattern: IConstantPatternOperation
                        } &&
                            !MentionsTypeParameter(
                                TranslationContext.GetRawCSharpPropertyType(
                                    member.Property.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            )
                    )
            )

        private func StorageSinkRejectsPosition(
            sink ISymbol,
            sinkType ITypeSymbol,
            pos string,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            let posType ITypeSymbol? = PositionType(sinkType, pos)
            if posType == nil || !posType.IsReferenceType {
                return false
            }
            if NullabilityImportAdapter.IsDeclaredNullable(posType) {
                return false
            }
            let declared = this.EffectiveDeclaredPositions(flow, sink, model.Compilation)
            if declared != nil && declared.Contains(pos) {
                return false
            }
            if flow.TryGetInferred(sink.OriginalDefinition, out var inferredSink) &&
                inferredSink.Nullable.Contains(pos) {
                return false
            }
            if pos == "0" {
                if !(sink is IMethodSymbol asyncSink && asyncSink.IsAsync) &&
                    this.StoredValueContractRequiresType(sink) {
                    return false
                }
                if flow.IsSealed && model == this.context.SemanticModel {
                    if sink is IMethodSymbol methodSink &&
                        this.ArrayReturnElementAcceptsNullableSelectorResult(methodSink) {
                        return false
                    }
                    if sink is ILocalSymbol localSink && this.IsFreshLocalArrayPromotedToNullableElement(localSink) {
                        return false
                    }
                }
            }
            if flow.IsSealed {
                return true
            }
            let unreduced = UnreducedDefinition(sink)
            if !IsObliviousContainerStorageCandidate(unreduced, model.Compilation) {
                return true
            }
            let key ISymbol? = SignatureKey(flow, unreduced, model.Compilation)
            if key == nil {
                return true
            }
            let keyType ITypeSymbol? = StorageType(key)
            return keyType == nil ||
                !IsPromotablePosition(keyType, pos, includeOblivious: true) ||
                IsFrozenDelegatePosition(flow.FrozenDelegates, key, pos) ||
                IsFrozenContainerPosition(flow.FrozenContainers, unreduced, pos) ||
                IsFrozenContainerPosition(flow.FrozenContainers, key, pos) ||
                !MetadataGroupMembersAdmitPosition(flow, key, pos)
        }

        private func SeedKnownOuterCallEnvironment(
            outerCall ExpressionSyntax,
            outerInvOp IInvocationOperation?,
            outerCtorOp IObjectCreationOperation?,
            currentArgSyntax ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet]
        ) {
            if outerInvOp != nil &&
                outerInvOp.Instance != nil &&
                outerInvOp.TargetMethod.ContainingType is {} ownerType &&
                MemberReceiver(outerCall) is {} receiverExpr {
                let recvKnown = this.KnownNonReentrantPositions(receiverExpr, model, flow)
                if !recvKnown.IsEmpty {
                    Unify(
                        ownerType.OriginalDefinition,
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            receiverExpr,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        recvKnown,
                        bindings,
                        this.context.Compilation,
                        this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                    )
                }
            }
            let args = if outerInvOp != nil {
                outerInvOp.Arguments
            } else if outerCtorOp != nil {
                outerCtorOp.Arguments
            } else {
                System.Collections.Immutable.ImmutableArray[IArgumentOperation].Empty
            }
            let siblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            for sibArg in args {
                if sibArg.Parameter is not{} sibParam ||
                    sibArg.ArgumentKind == ArgumentKind.DefaultValue ||
                    !MentionsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(
                            sibParam.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    ) {
                    continue
                }
                if sibArg.Syntax.Span.Contains(currentArgSyntax.Span) ||
                    currentArgSyntax.Span.Contains(sibArg.Syntax.Span) {
                    continue
                }
                let sibExpr ExpressionSyntax? = ArgumentValueSyntax(sibArg.Value)
                if sibExpr == nil {
                    continue
                }
                let known = this.KnownNonReentrantPositions(sibExpr, model, flow)
                if !known.IsEmpty {
                    Unify(
                        TranslationContext.GetRawCSharpParameterType(
                            sibParam.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        StoredValueType(sibExpr, model),
                        known,
                        bindings,
                        this.context.Compilation,
                        siblings
                    )
                }
            }
        }

        // Reads already-known nullable positions for [`expr`](paramref) from Roslyn
        // annotations, sealed/collected storage, memoized entries, and literal nulls
        // without re-entering generic call inference.
        private func KnownNonReentrantPositions(
            expr ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet {
            let known = ObliviousPositionSet()
            var current ExpressionSyntax = expr
            while true {
                if current is ParenthesizedExpressionSyntax p {
                    current = p.Expression
                } else if current is CheckedExpressionSyntax c {
                    current = c.Expression
                } else if current is PostfixUnaryExpressionSyntax s &&
                    s.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    current = s.Operand
                } else {
                    break
                }
            }
            if current is AwaitExpressionSyntax awaitExpr {
                let awaited = this.KnownNonReentrantPositions(awaitExpr.Expression, model, flow)
                known.UnionWith(Subtree(awaited, "0"))
                return known
            }
            let exprType ITypeSymbol? = TranslationContext.GetRawCSharpExpressionType(
                model,
                current,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if exprType != nil {
                CollectAnnotatedPositions(exprType, "", known.Nullable)
                if exprType.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(exprType) {
                    known.Nullable.Add("")
                }
            }
            if let memo = flow.Memo {
                if memo.TryGetValue(current, out var memoized) && memoized != nil {
                    known.UnionWith(memoized)
                }
            }
            if ArgumentStorageSymbol(current, model) is {} sym {
                if this.EffectiveDeclaredPositions(flow, sym, model.Compilation) is {} declared {
                    known.Nullable.UnionWith(declared)
                }
                if flow.TryGetInferred(sym.OriginalDefinition, out var inferred) {
                    known.UnionWith(inferred)
                }
                if StorageType(UnreducedDefinition(sym)) is {} symType {
                    CollectAnnotatedPositions(symType, "", known.Nullable)
                }
                if sym is IPropertySymbol efProp && this.IsObliviousEfEntityProperty(efProp, model.Compilation) {
                    known.Nullable.Add("")
                }
                if sym is IMethodSymbol iterMethod && this.IsPromotedSourceIteratorMethod(iterMethod) {
                    known.Nullable.Add("0")
                }
            }
            if current is ImplicitArrayCreationExpressionSyntax implArr && implArr.Initializer != nil {
                for elem in implArr.Initializer.Expressions {
                    if Unparenthesize(elem) is LiteralExpressionSyntax lit &&
                        lit.IsKind(SyntaxKind.NullLiteralExpression) {
                        known.Nullable.Add("0")
                    } else if Unparenthesize(elem) is CastExpressionSyntax castLit &&
                        Unparenthesize(castLit.Expression) is LiteralExpressionSyntax castNull &&
                        castNull.IsKind(SyntaxKind.NullLiteralExpression) {
                        known.Nullable.Add("0")
                    }
                }
            } else if current is ArrayCreationExpressionSyntax{Initializer: {} arrInit} {
                for elem in arrInit.Expressions {
                    if Unparenthesize(elem) is LiteralExpressionSyntax lit &&
                        lit.IsKind(SyntaxKind.NullLiteralExpression) {
                        known.Nullable.Add("0")
                    }
                }
            } else if current is CollectionExpressionSyntax colExpr {
                for elem in colExpr.Elements {
                    if elem is ExpressionElementSyntax exprElem &&
                        Unparenthesize(exprElem.Expression) is LiteralExpressionSyntax lit &&
                        lit.IsKind(SyntaxKind.NullLiteralExpression) {
                        known.Nullable.Add("0")
                    }
                }
            }
            return known
        }

        private func CollectObliviousContainerFlow(compilation Compilation) ObliviousContainerFlow {
            let flow = ObliviousContainerFlow()
            let repository = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            // Resolve the whole closure before this flow records or propagates any declaration positions.
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let model = TranslationContext.GetEffectiveSemanticModel(compilation, root.SyntaxTree)
                for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                    if node is ParameterSyntax or
                        MethodDeclarationSyntax or
                        PropertyDeclarationSyntax or
                        IndexerDeclarationSyntax or
                        VariableDeclaratorSyntax {
                        ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(
                            compilation as CSharpCompilation,
                            model.GetDeclaredSymbol(node),
                            repository
                        )
                    }
                }
            }
            flow.ElementPositionApproval = (symbol ISymbol, position string) -> {
                let type = StorageType(UnreducedDefinition(symbol))
                if position == "" ||
                    type == nil ||
                    type.TypeKind == TypeKind.Delegate ||
                    type is INamedTypeSymbol{IsTupleType: true} {
                    return true
                }
                let positioned = PositionType(type, position)
                if positioned?.IsReferenceType != true || NullabilityImportAdapter.IsDeclaredNullable(positioned) {
                    return true
                }
                if type is not IArrayTypeSymbol && type is not INamedTypeSymbol{TypeArguments: {Length: 1}} {
                    return true
                }
                return position == "0" &&
                    ObliviousNullabilityAnalyzer.NullArgumentAllowedContainerElement(type) != nil &&
                    (
                        if symbol is IParameterSymbol{IsParams: true} parameter {
                            ObliviousNullabilityAnalyzer.IsNullArgumentParamsElementTarget(
                                compilation as CSharpCompilation,
                                parameter,
                                repository
                            )
                        } else {
                            ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(
                                compilation as CSharpCompilation,
                                symbol,
                                repository
                            )
                        }
                    )
            }

            flow.ElementPositionBoundary = (symbol ISymbol, position string) -> {
                return position != "0" ||
                    !ObliviousNullabilityAnalyzer.IsNullArgumentElementPinned(
                        compilation as CSharpCompilation,
                        symbol,
                        repository
                    )
            }

            this.activeContainerFlows[compilation] = flow
            try {
                this.CollectObliviousContainerFlowCore(compilation, flow)
            } finally {
                this.activeContainerFlows.Remove(compilation)
            }
            return flow
        }

        private func CollectObliviousContainerFlowCore(compilation Compilation, flow ObliviousContainerFlow) {
            let assignedLocals = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let initializedLocals = List[(Local ILocalSymbol, Value ExpressionSyntax, Model SemanticModel)]()
            // Kind 0 stores a value in declared storage, 1 in an inferred local, 2
            // enumerates a value into a `foreach` variable, 3 types the lambda
            // parameters of a call, and 4 deconstructs element `Prefix` of a value
            // into an inferred local.
            let edges = List[
                (Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)
            ]()
            // Constructions and calls with stated type arguments, which can spell a
            // nullable position that no storage records.
            let spelledSites = List[(Site ExpressionSyntax, Model SemanticModel)]()
            let methodGroupConvertedMethods = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let delegateEdges = List[(Destination ISymbol, Value ExpressionSyntax, Model SemanticModel)]()
            let nestedDelegateLiterals = List[
                (
                    Site ExpressionSyntax,
                    ElementType INamedTypeSymbol,
                    Elements List[ExpressionSyntax],
                    Model SemanticModel
                )
            ]()
            let awaitedDelegateLocals = List[
                (Local ILocalSymbol, Target ISymbol, Model SemanticModel, Scope SyntaxNode?)
            ]()
            let elementAssignedArrayParams = List[IParameterSymbol]()
            let seenElementAssignedArrayParams = HashSet[ISymbol](SymbolEqualityComparer.Default)
            let anonymousGroups = Dictionary[
                string,
                List[
                    (Creation AnonymousObjectCreationExpressionSyntax, Properties[]IPropertySymbol, Model SemanticModel)
                ]
            ](System.StringComparer.Ordinal)
            let widenedDeclarations = HashSet[ISymbol](SymbolEqualityComparer.Default)
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let tree = root.SyntaxTree
                let model = this.context.GetOwnedSemanticModel(tree, cast[CSharpCompilation](compilation))
                for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                    if node is ParameterSyntax ||
                        node is MethodDeclarationSyntax ||
                        node is PropertyDeclarationSyntax ||
                        node is IndexerDeclarationSyntax ||
                        node is VariableDeclaratorSyntax {
                        let declaration = model.GetDeclaredSymbol(node)
                        if declaration != nil &&
                            ObliviousNullabilityAnalyzer.IsNullArgumentCollectionElementTarget(
                                compilation as CSharpCompilation,
                                declaration,
                                this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                            ) {
                            widenedDeclarations.Add(declaration)
                        }
                    }
                    if node is ExpressionSyntax exprNode &&
                        !(exprNode is InvocationExpressionSyntax || exprNode is BaseObjectCreationExpressionSyntax) &&
                        (
                            exprNode is IdentifierNameSyntax ||
                                exprNode is MemberAccessExpressionSyntax ||
                                exprNode is GenericNameSyntax
                        ) &&
                        exprNode.Parent is not MemberAccessExpressionSyntax &&
                        model.GetOperation(exprNode) is IMethodReferenceOperation methodRef {
                        methodGroupConvertedMethods.Add(UnreducedDefinition(methodRef.Method))
                    }
                    if node is AnonymousObjectCreationExpressionSyntax anonymousCreation &&
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            anonymousCreation,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) is INamedTypeSymbol anonymousType {
                        let properties = anonymousType.GetMembers().OfType[IPropertySymbol]().ToArray()
                        let shapeKey = string.Join(
                            "|",
                            properties.Select(
                                (property IPropertySymbol) -> property.Name +
                                    ":" +
                                    TranslationContext
                                        .GetRawCSharpPropertyType(property, RawRoslynTypeReason.PrePassAnalysis)
                                        .ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat)
                            )
                        )
                        if !anonymousGroups.TryGetValue(shapeKey, out var group) {
                            group = List[
                                (
                                    Creation AnonymousObjectCreationExpressionSyntax,
                                    Properties[]IPropertySymbol,
                                    Model SemanticModel
                                )
                            ]()
                            anonymousGroups.Add(shapeKey, group)
                        }
                        group.Add((anonymousCreation, properties, model))
                    }
                    if node is AssignmentExpressionSyntax assignment {
                        if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                            let destination ISymbol? = model.GetSymbolInfo(assignment.Left).Symbol
                            if destination is ILocalSymbol {
                                assignedLocals.Add(destination)
                            }
                            if assignment.Left is ElementAccessExpressionSyntax elemAccessLeft &&
                                !model
                                    .GetNullableContext(assignment.SpanStart)
                                    .HasFlag(NullableContext.AnnotationsEnabled) {
                                let containerParam IParameterSymbol? = SingleArgRefContainerParamFromElementAccess(
                                    elemAccessLeft,
                                    model
                                )
                                if containerParam != nil &&
                                    IsObliviousContainerStorageCandidate(
                                        UnreducedDefinition(containerParam),
                                        compilation
                                    ) &&
                                    seenElementAssignedArrayParams.Add(UnreducedDefinition(containerParam)) {
                                    elementAssignedArrayParams.Add(containerParam)
                                }
                            }
                            edges.Add((destination, assignment.Right, model, "", 0))
                            if destination != nil &&
                                StorageType(UnreducedDefinition(destination))?.TypeKind == TypeKind.Delegate {
                                delegateEdges.Add((destination, assignment.Right, model))
                            }
                            // An implicitly typed deconstruction local takes the positions of
                            // its element of the value.
                            for (local, prefix) in InferredDeconstructionLocals(assignment, model) {
                                edges.Add((local, assignment.Right, model, prefix, 4))
                            }
                        } else if assignment.IsKind(SyntaxKind.AddAssignmentExpression) ||
                            assignment.IsKind(SyntaxKind.SubtractAssignmentExpression) {
                            let destination ISymbol? = model.GetSymbolInfo(assignment.Left).Symbol
                            if destination is ILocalSymbol {
                                assignedLocals.Add(destination)
                            }
                            if destination is IEventSymbol ||
                                (
                                    destination != nil &&
                                        StorageType(UnreducedDefinition(destination))?.TypeKind == TypeKind.Delegate
                                ) {
                                edges.Add((destination, assignment.Right, model, "", 0))
                                delegateEdges.Add((destination!!, assignment.Right, model))
                            }
                        } else if model.GetSymbolInfo(assignment.Left).Symbol is ILocalSymbol compoundLocal {
                            assignedLocals.Add(compoundLocal)
                        }
                    } else if node is VariableDeclaratorSyntax{Initializer: {} declaratorInitializer} declarator {
                        let declared ISymbol? = model.GetDeclaredSymbol(declarator)
                        if declared is ILocalSymbol initializedLocal {
                            initializedLocals.Add((initializedLocal, declaratorInitializer.Value, model))
                            if Unparenthesize(declaratorInitializer.Value) is AwaitExpressionSyntax awaitedExpr &&
                                TryGetInvokedDelegateStorage(awaitedExpr.Expression, model) is {} delegateTarget {
                                awaitedDelegateLocals.Add(
                                    (
                                        initializedLocal,
                                        delegateTarget,
                                        model,
                                        this.GetNullabilityScope(initializedLocal)
                                    )
                                )
                            }
                        } else {
                            edges.Add((declared, declaratorInitializer.Value, model, "", 0))
                        }
                        if declared != nil &&
                            StorageType(UnreducedDefinition(declared))?.TypeKind == TypeKind.Delegate {
                            delegateEdges.Add((declared, declaratorInitializer.Value, model))
                        }
                    } else if node is PropertyDeclarationSyntax{Initializer: {} propertyInitializer} property {
                        let propSym = model.GetDeclaredSymbol(property)
                        edges.Add((propSym, propertyInitializer.Value, model, "", 0))
                        if propSym != nil && StorageType(UnreducedDefinition(propSym))?.TypeKind == TypeKind.Delegate {
                            delegateEdges.Add((propSym, propertyInitializer.Value, model))
                        }
                    } else if node is ArgumentSyntax argument {
                        let (parameter, prefix) = ArgumentDestination(argument, model)
                        if parameter != nil {
                            if !argument.RefKindKeyword.IsKind(SyntaxKind.None) &&
                                ArgumentStorageSymbol(argument.Expression, model) is ILocalSymbol refLocal {
                                assignedLocals.Add(refLocal)
                            }
                            edges.Add((parameter, argument.Expression, model, prefix, 0))
                            if prefix == "" &&
                                TranslationContext
                                    .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis)
                                    .TypeKind == TypeKind.Delegate {
                                delegateEdges.Add((parameter, argument.Expression, model))
                            }
                        }
                        if (
                            argument.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) ||
                                argument.RefKindKeyword.IsKind(SyntaxKind.RefKeyword)
                        ) &&
                            Unparenthesize(argument.Expression) is ElementAccessExpressionSyntax elementAccess &&
                            model.GetOperation(argument) is IArgumentOperation{Parameter: {} byRefParameter} &&
                            TranslationContext
                                .GetRawCSharpParameterType(byRefParameter, RawRoslynTypeReason.PrePassAnalysis)
                                .IsReferenceType &&
                            (
                                IsAnnotatedNullableReference(
                                    TranslationContext.GetRawCSharpParameterType(
                                        byRefParameter,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    )
                                ) ||
                                    this.ShouldPromoteToNullableReference(byRefParameter)
                            ) {
                            let (_, accessDepth) = ObliviousNullabilityAnalyzer.RefArrayStorage(
                                elementAccess,
                                model,
                                out var target
                            )
                            let accessPosition = string.Join(".", Enumerable.Repeat("0", accessDepth))
                            if accessPosition != "" {
                                this.AddAliasedSourcePositions(
                                    flow,
                                    target,
                                    model,
                                    TranslationContext.GetRawCSharpExpressionType(
                                        model,
                                        target,
                                        RawRoslynTypeReason.PrePassAnalysis
                                    ),
                                    HashSet[string](System.StringComparer.Ordinal){accessPosition},
                                    compilation
                                )
                            }
                        }
                    } else if node is ReturnStatementSyntax{Expression: {} returned} {
                        let enclosing ISymbol? = model.GetEnclosingSymbol(returned.SpanStart)
                        let retDest = ReturnDestination(enclosing)
                        edges.Add((retDest, returned, model, ReturnPrefix(enclosing), 0))
                        if retDest != nil &&
                            ReturnPrefix(enclosing) == "" &&
                            StorageType(UnreducedDefinition(retDest))?.TypeKind == TypeKind.Delegate {
                            delegateEdges.Add((retDest, returned, model))
                        }
                    } else if node is YieldStatementSyntax{Expression: {} yielded} &&
                        node.IsKind(SyntaxKind.YieldReturnStatement) {
                        let enclosing ISymbol? = model.GetEnclosingSymbol(yielded.SpanStart)
                        let yieldDest = ReturnDestination(enclosing)
                        edges.Add((yieldDest, yielded, model, "0", 0))
                    } else if node is ArrowExpressionClauseSyntax arrow {
                        let enclosing ISymbol? = model.GetEnclosingSymbol(arrow.Expression.SpanStart)
                        let retDest = ReturnDestination(enclosing)
                        edges.Add((retDest, arrow.Expression, model, ReturnPrefix(enclosing), 0))
                        if retDest != nil &&
                            ReturnPrefix(enclosing) == "" &&
                            StorageType(UnreducedDefinition(retDest))?.TypeKind == TypeKind.Delegate {
                            delegateEdges.Add((retDest, arrow.Expression, model))
                        }
                    } else if node is ForEachStatementSyntax forEach {
                        edges.Add((model.GetDeclaredSymbol(forEach), forEach.Expression, model, "", 2))
                    }
                    if node is BaseObjectCreationExpressionSyntax spelledCreation &&
                        (
                            (spelledCreation.ArgumentList?.Arguments.Count ?? 0) > 0 ||
                                spelledCreation.Initializer != nil
                        ) {
                        spelledSites.Add((spelledCreation, model))
                    } else if node is InvocationExpressionSyntax spelledCall &&
                        HasExplicitTypeArguments(spelledCall.Expression) {
                        spelledSites.Add((spelledCall, model))
                    }
                    if (node is InvocationExpressionSyntax || node is BaseObjectCreationExpressionSyntax) &&
                        HasLambdaArgument(node) {
                        edges.Add((nil, cast[ExpressionSyntax](node), model, "", 3))
                    }
                    if node is ExpressionSyntax literalNode &&
                        (IsElementLiteral(literalNode) || literalNode is ArrayCreationExpressionSyntax) &&
                        !(
                            literalNode is InitializerExpressionSyntax &&
                                (
                                    literalNode.Parent is ArrayCreationExpressionSyntax ||
                                        literalNode.Parent is ImplicitArrayCreationExpressionSyntax
                                )
                        ) &&
                        ElementLiteralType(literalNode, model) is {} elemLiteralType &&
                        ElementIsPositionZero(elemLiteralType) &&
                        PositionType(elemLiteralType, "0") is INamedTypeSymbol{
                            TypeKind: TypeKind.Delegate
                        } delegateElementType {
                        let elements = List[ExpressionSyntax]()
                        let initSyntax InitializerExpressionSyntax? = switch literalNode {
                            case explicitArr is ArrayCreationExpressionSyntax: explicitArr.Initializer
                            case implicitArr is ImplicitArrayCreationExpressionSyntax: implicitArr.Initializer
                            case bareInit is InitializerExpressionSyntax: bareInit
                            default: default(InitializerExpressionSyntax?)
                        }
                        if initSyntax != nil {
                            elements.AddRange(ArrayInitializerLeaves(initSyntax, elemLiteralType))
                        } else if literalNode is CollectionExpressionSyntax colExpr {
                            for el in colExpr.Elements {
                                if el is ExpressionElementSyntax exprEl {
                                    elements.Add(exprEl.Expression)
                                }
                            }
                        }
                        if elements.Count > 0 {
                            nestedDelegateLiterals.Add((literalNode, delegateElementType, elements, model))
                        }
                    } else if node is BaseObjectCreationExpressionSyntax{Initializer: {} colInit} colCreation &&
                        colInit.IsKind(SyntaxKind.CollectionInitializerExpression) &&
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            colCreation,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) is INamedTypeSymbol{TypeArguments: {Length: 1}} colType &&
                        colType.TypeArguments[0] is INamedTypeSymbol{TypeKind: TypeKind.Delegate} colDelegateElem {
                        let elements = List[ExpressionSyntax]()
                        for el in colInit.Expressions {
                            if !(el is InitializerExpressionSyntax) {
                                elements.Add(el)
                            }
                        }
                        if elements.Count > 0 {
                            nestedDelegateLiterals.Add((colCreation, colDelegateElem, elements, model))
                        }
                    }
                }
            }
            // A local without a type clause takes the type of its initializer. It needs
            // declared storage only when it is also assigned.
            for (local, value, model) in initializedLocals {
                let statesType = LocalInitializerStatesType(
                    local,
                    TranslationContext.GetRawCSharpExpressionType(model, value, RawRoslynTypeReason.PrePassAnalysis)
                )
                edges.Add((local, value, model, "", if statesType || assignedLocals.Contains(local) { 0 } else { 1 }))
            }
            let live = List[
                (Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)
            ]()
            for edge in edges {
                let keep = if edge.Kind == 0 {
                    edge.Destination != nil &&
                        (
                            IsObliviousContainerStorageCandidate(
                                UnreducedDefinition(edge.Destination!!),
                                compilation
                            ) ||
                                (
                                    edge.Destination is ILocalSymbol localDest &&
                                        ObliviousLocalPreservesFlowTopLevel(localDest, edge.Value, edge.Model)
                                )
                        )
                } else if edge.Kind == 3 {
                    true
                } else {
                    edge.Destination is ILocalSymbol
                }
                if keep && CanCarryPositions(edge.Value) {
                    live.Add(edge)
                }
                if edge.Kind != 3 &&
                    CanCarryPositions(edge.Value) &&
                    edge.Model.GetConversion(edge.Value) is {
                        IsUserDefined: true,
                        IsImplicit: true,
                        MethodSymbol: {Parameters: {Length: 1}} opMethod
                    } &&
                    IsObliviousContainerStorageCandidate(UnreducedDefinition(opMethod.Parameters[0]), compilation) {
                    live.Add((opMethod.Parameters[0], edge.Value, edge.Model, "", 0))
                }
            }
            // Compute frozen container boundaries before any seeding (anonymous
            // shapes, widened array literals, or dependency groups) so a
            // container flowing into a fixed non-null external sink is never
            // pre-seeded with nullable element position "0".
            let covariantExemptArrays = HashSet[ISymbol](SymbolEqualityComparer.Default)
            flow.FrozenContainers = this.ComputeFrozenContainers(flow, edges, compilation, covariantExemptArrays)
            for declaration in widenedDeclarations {
                let key = SignatureKey(flow, UnreducedDefinition(declaration), compilation) ?? declaration
                if !IsFrozenContainerPosition(flow.FrozenContainers, declaration, "0") &&
                    !IsFrozenContainerPosition(flow.FrozenContainers, key, "0") {
                    if flow.ElementPositionApproval is {} approved && approved(key, "0") {
                        flow.AddDestinationPositions(key, HashSet[string](StringComparer.Ordinal){"0"})
                    }
                }
            }
            for group in anonymousGroups.Values {
                let propertyCount = group[0].Properties.Length
                let mergedByItem = List[IReadOnlyList[GTypeReference]](group.Count)
                for item in group {
                    let anonymousType = TranslationContext.GetRawCSharpExpressionType(
                        item.Model,
                        item.Creation,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol
                    let shape = this.GetScratchMergedAnonymousPropertyTypes(anonymousType, item.Model, item.Creation)
                    mergedByItem.Add(shape.PropertyTypes)
                }
                for var index = 0; index < propertyCount; index++ {
                    let annotated = HashSet[string](System.StringComparer.Ordinal)
                    for var itemIndex = 0; itemIndex < group.Count; itemIndex++ {
                        let item = group[itemIndex]
                        if index < item.Properties.Length {
                            CollectAnnotatedPositions(
                                TranslationContext.GetRawCSharpPropertyType(
                                    item.Properties[index],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                "",
                                annotated
                            )
                            let propertyTypes = mergedByItem[itemIndex]
                            if index < propertyTypes.Count {
                                CollectGTypeReferenceNullablePositions(
                                    propertyTypes[index],
                                    TranslationContext.GetRawCSharpPropertyType(
                                        item.Properties[index],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    ),
                                    "",
                                    annotated
                                )
                            }
                        }
                    }
                    annotated.Remove("")
                    if annotated.Count == 0 {
                        continue
                    }
                    for item in group {
                        if index < item.Properties.Length && index < item.Creation.Initializers.Count {
                            this.AddAliasedSourcePositions(
                                flow,
                                item.Creation.Initializers[index].Expression,
                                item.Model,
                                TranslationContext.GetRawCSharpPropertyType(
                                    item.Properties[index],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                annotated,
                                compilation
                            )
                        }
                    }
                }
            }
            for containerParam in elementAssignedArrayParams {
                let unreducedParam = UnreducedDefinition(containerParam)
                let key ISymbol? = SignatureKey(flow, unreducedParam, compilation)
                if IsFrozenContainerPosition(flow.FrozenContainers, unreducedParam, "0") ||
                    (key != nil && IsFrozenContainerPosition(flow.FrozenContainers, key, "0")) {
                    continue
                }
                let hasElementWrite = if TranslationContext.GetRawCSharpParameterType(
                    containerParam,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol {
                    this.ElementWrittenMaybeNil(containerParam, "0", checkRefStorage: false)
                } else {
                    this.ContainerParameterElementWrittenMaybeNil(containerParam)
                }
                if (
                    covariantExemptArrays.Contains(unreducedParam) ||
                        this.ArrayParameterHasDirectNullWriteOrNullCheck(containerParam)
                ) &&
                    hasElementWrite &&
                    key != nil {
                    let seeded = ObliviousPositionSet()
                    seeded.Nullable.Add("0")
                    AddDeclaredPositions(flow, key, StorageType(key), seeded)
                }
            }
            for edge in live {
                if edge.Kind == 0 &&
                    edge.Prefix == "" &&
                    edge.Destination is IParameterSymbol arrayParam &&
                    TranslationContext.GetRawCSharpParameterType(
                        arrayParam,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is IArrayTypeSymbol {
                    var seedArrayParam = this.RefStorageArrayIsNullable(arrayParam, "0")
                    if !seedArrayParam &&
                        ArgumentStorageSymbol(edge.Value, edge.Model) is ILocalSymbol argLocal &&
                        TranslationContext.GetRawCSharpLocalType(
                            argLocal,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) is IArrayTypeSymbol {
                        using let _ = this.context.UseSemanticModelFor(edge.Value.SyntaxTree)
                        seedArrayParam = this.ElementWrittenMaybeNil(argLocal, "0", checkRefStorage: false)
                    }
                    if seedArrayParam {
                        let key ISymbol? = SignatureKey(flow, UnreducedDefinition(arrayParam), compilation)
                        if key != nil {
                            let seeded = ObliviousPositionSet()
                            seeded.Nullable.Add("0")
                            AddDeclaredPositions(flow, key, StorageType(key), seeded)
                        }
                    }
                }
                if edge.Kind == 0 && edge.Prefix == "" && edge.Destination != nil {
                    using let _ = this.context.UseSemanticModelFor(edge.Value.SyntaxTree)
                    if this.ExpressionYieldsWidenedImplicitArray(edge.Value, out var widenedArray) &&
                        widenedArray != nil {
                        let key ISymbol? = SignatureKey(flow, UnreducedDefinition(edge.Destination!!), compilation)
                        if key != nil {
                            let widenedPositions = this.CollectWidenedImplicitArrayPositions(edge.Value, widenedArray)
                            if widenedPositions.Count > 0 {
                                let seeded = ObliviousPositionSet()
                                seeded.Nullable.UnionWith(widenedPositions)
                                AddDeclaredPositions(flow, key, StorageType(key), seeded)
                            }
                        }
                    }
                }
            }
            // Issue #6409: in oblivious compilations, a covariant read-only sequence parameter
            // (`IEnumerable<T>`, `IReadOnlyCollection<T>`, `IReadOnlyList<T>`) whose elements are
            // explicitly compared against `null` in a LINQ predicate (`elementNames.Any(n => n != null)`)
            // accepts nullable elements without breaking non-null callers (`out T` covariance).
            if this.IsObliviousCompilation() {
                this.SeedNullCheckedCovariantSequenceParameters(compilation, flow)
            }
            // Seed nested member/parameter signature positions forced by promoted
            // implemented-interface contracts (e.g. `Accept(T[] values)` -> `[]object?`).
            // Stored on each implementing member's own symbol so siblings implementing the
            // same imported interface without null forwarding (e.g. `NonNullProvider`) stay unchanged.
            let flowSiblings = this.context.RepositoryCompilations ?? this.context.SiblingCompilations
            let csharpCompilation = compilation as CSharpCompilation
            if ObliviousNullabilityAnalyzer.HasAnyPromotedImplementedInterface(csharpCompilation, flowSiblings) {
                let SeedInterfaceMemberPositions = func(memberSymbol ISymbol?) {
                    if memberSymbol == nil {
                        return
                    }
                    if ObliviousNullabilityAnalyzer.GetPromotedImplementedInterfaceMemberPositions(
                        csharpCompilation,
                        memberSymbol,
                        flowSiblings
                    ) is {} promotedPositions {
                        let unreduced = UnreducedDefinition(memberSymbol)
                        let memberType ITypeSymbol? = StorageType(unreduced)
                        if memberType == nil {
                            return
                        }
                        let nested = HashSet[string](System.StringComparer.Ordinal)
                        for pos in promotedPositions {
                            if pos != "" && IsPromotablePosition(memberType, pos, includeOblivious: true) {
                                nested.Add(pos)
                            }
                        }
                        if nested.Count > 0 {
                            flow.AddDestinationPositions(unreduced, nested)
                        }
                    }
                }
                for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                    let tree = root.SyntaxTree
                    let model = this.context.GetOwnedSemanticModel(tree, cast[CSharpCompilation](compilation))
                    for typeDecl in root.DescendantNodes().OfType[TypeDeclarationSyntax]() {
                        if model.GetDeclaredSymbol(typeDecl) is not INamedTypeSymbol declaredType ||
                            !ObliviousNullabilityAnalyzer.HasPromotedImplementedInterface(
                                csharpCompilation,
                                declaredType,
                                flowSiblings
                            ) {
                            continue
                        }
                        for member in declaredType.GetMembers() {
                            if member is IMethodSymbol m && m.MethodKind == MethodKind.Ordinary {
                                SeedInterfaceMemberPositions(m)
                                for p in m.Parameters {
                                    SeedInterfaceMemberPositions(p)
                                }
                            } else if member is IPropertySymbol prop {
                                SeedInterfaceMemberPositions(prop)
                                for p in prop.Parameters {
                                    SeedInterfaceMemberPositions(p)
                                }
                            }
                        }
                    }
                }
            }
            // Seed finalized upstream dependency group members and sink aliasing.
            this.SeedDependencyGroupAndSinkPositions(flow, edges, compilation)
            // Compute frozen delegate boundaries and propagate freezes backward along
            // delegate edges before running the fixed point.
            let frozenDelegates = this.ComputeFrozenDelegates(
                flow,
                delegateEdges,
                methodGroupConvertedMethods,
                compilation
            )
            flow.FrozenDelegates = frozenDelegates
            // Seed awaited-result positions for oblivious delegates/events whose
            // awaited local is explicitly null-checked in this compilation.
            this.SeedAwaitedDelegateNullChecks(flow, awaitedDelegateLocals, compilation)
            // Snapshot seeded state in case a mixed-caller conflict requires freezing a
            // newly discovered delegate conflict and re-solving cleanly.
            let seedDestinations = Dictionary[ISymbol, HashSet[string]](SymbolEqualityComparer.Default)
            for entry in flow.GetDestinationEntries() {
                seedDestinations[entry.Key] = HashSet[string](entry.Value, System.StringComparer.Ordinal)
            }
            while true {
                // The positions only grow, and each storage has finitely many, so this
                // reaches a fixed point. The result does not depend on the edge order.
                var changed = true
                while changed {
                    changed = false
                    // A pass that changes the flow is followed by another pass, so a value
                    // read before the change is read again with a fresh memo.
                    flow.Memo = Dictionary[ExpressionSyntax, ObliviousPositionSet?]()
                    for (destination, value, model, prefix, kind) in live {
                        if kind == 3 {
                            changed |= this.TypeObliviousLambdaParameters(value, model, flow)
                            continue
                        }
                        let positions = if destination is IParameterSymbol paramDest &&
                            this.UserDefinedConversionOperator(value, model) is {} convOp &&
                            SymbolEqualityComparer.Default.Equals(
                                UnreducedDefinition(paramDest),
                                UnreducedDefinition(convOp.Parameters[0])
                            ) {
                            this.ObliviousPositionsOf(value, model, flow)
                        } else {
                            this.ConvertedObliviousPositionsOf(value, model, flow)
                        }
                        let valueType ITypeSymbol? = StoredValueType(value, model)
                        let hasPromotedInterface = ObliviousNullabilityAnalyzer.HasPromotedImplementedInterface(
                            csharpCompilation,
                            valueType,
                            flowSiblings
                        )
                        if positions == nil && !hasPromotedInterface && flow.DestinationCount == 0 {
                            continue
                        }
                        var original = UnreducedDefinition(destination!!)
                        let destinationType ITypeSymbol? = StorageType(original)
                        if kind == 0 {
                            let directDest = original
                            let key ISymbol? = SignatureKey(flow, original, compilation)
                            if key != nil {
                                original = key
                                // An expanded `params` argument is the element at position `0`,
                                // nil included, so a nil element passes through. An oblivious
                                // `async` method preserves a nullable awaited return; an enabled
                                // `async` method keeps its declared top level.
                                if positions != nil || hasPromotedInterface {
                                    let effectivePositions = positions ?? ObliviousPositionSet()
                                    let preserveAsyncTopLevel = destination is IMethodSymbol asyncMethod &&
                                        asyncMethod.IsAsync &&
                                        prefix == "0" &&
                                        IsGenericTaskLike(destinationType) &&
                                        NullabilityImportAdapter.IsDeclaredOblivious(PositionType(destinationType, "0"))
                                    let mapped = if prefix == "" {
                                        MapToStorageType(
                                            valueType,
                                            destinationType,
                                            effectivePositions,
                                            csharpCompilation,
                                            flowSiblings
                                        )
                                    } else if destination is IParameterSymbol || preserveAsyncTopLevel {
                                        Prefixed(effectivePositions, prefix)
                                    } else {
                                        Prefixed(WithoutTopLevel(effectivePositions) ?? ObliviousPositionSet(), prefix)
                                    }
                                    changed |= AddDeclaredPositions(flow, original, destinationType, mapped)
                                }
                            }
                            if destination is ILocalSymbol localTarget &&
                                prefix == "" &&
                                positions != nil &&
                                positions.Nullable.Contains("") &&
                                ObliviousLocalPreservesFlowTopLevel(localTarget, value, model) {
                                let topOnly = ObliviousPositionSet()
                                topOnly.Nullable.Add("")
                                changed |= AddInferredPositions(flow, original, Filtered(destinationType, topOnly))
                            }
                            // A container is invariant in its element: storage whose value
                            // is stored as a whole in the same container shape states the
                            // same positions, so no conversion widens it (#4321).
                            let storedKey = if flow.ContainsDestination(original) { original } else { directDest }
                            if prefix == "" && flow.TryGetDestinations(storedKey, out var stored) {
                                let combined = HashSet[string](stored, System.StringComparer.Ordinal)
                                if destinationType != nil {
                                    CollectAnnotatedPositions(destinationType, "", combined)
                                }
                                changed |= this.AddAliasedSourcePositions(
                                    flow,
                                    value,
                                    model,
                                    destinationType,
                                    combined,
                                    compilation
                                )
                            } else if destination is IMethodSymbol &&
                                flow.TryGetDestinations(storedKey, out var storedResult) {
                                // An `async` method stores the returned value as its task's
                                // result, below position `0`.
                                let result = HashSet[string](System.StringComparer.Ordinal)
                                SubtreeInto(storedResult, prefix, result)
                                result.Remove("")
                                if result.Count > 0 {
                                    changed |= this.AddAliasedSourcePositions(
                                        flow,
                                        value,
                                        model,
                                        PositionType(destinationType, prefix),
                                        result,
                                        compilation
                                    )
                                }
                            }
                        } else {
                            // An inferred local, a `foreach` variable or a deconstruction
                            // local that is stored into declared storage gives its own
                            // source those positions.
                            if flow.TryGetDestinations(original, out var storedLocal) {
                                if kind == 1 {
                                    changed |= this.AddAliasedSourcePositions(
                                        flow,
                                        value,
                                        model,
                                        destinationType,
                                        storedLocal,
                                        compilation
                                    )
                                } else if kind == 2 {
                                    let collectionType ITypeSymbol? = StoredValueType(value, model)
                                    let collectionPositions = CollectionPositionsForElement(
                                        collectionType,
                                        destinationType,
                                        storedLocal,
                                        compilation
                                    )
                                    if collectionPositions != nil {
                                        changed |= this.AddAliasedSourcePositions(
                                            flow,
                                            value,
                                            model,
                                            collectionType,
                                            collectionPositions,
                                            compilation
                                        )
                                    }
                                } else if kind == 4 {
                                    let tuplePositions = HashSet[string](System.StringComparer.Ordinal)
                                    for position in storedLocal {
                                        tuplePositions.Add(JoinPosition(prefix, position))
                                    }
                                    changed |= this.AddAliasedSourcePositions(
                                        flow,
                                        value,
                                        model,
                                        StoredValueType(value, model),
                                        tuplePositions,
                                        compilation
                                    )
                                }
                            }
                            if positions == nil && !hasPromotedInterface {
                                continue
                            }
                            let effectiveLocalPositions = positions ?? ObliviousPositionSet()
                            // A local whose C# type is not annotated gets a `!!` on its
                            // initializer (TranslateValueWithNullForgiveness), so only its
                            // nested positions follow the value. A deconstruction binding
                            // has no element initializer assertion, so it keeps the
                            // element's top level.
                            let source ObliviousPositionSet? = if kind == 4 {
                                Subtree(effectiveLocalPositions, prefix)
                            } else {
                                effectiveLocalPositions
                            }
                            let stored = if kind == 2 {
                                EnumeratedPositions(valueType, effectiveLocalPositions, compilation, flowSiblings)
                            } else if kind == 4 ||
                                (
                                    kind == 1 &&
                                        (
                                            NullabilityImportAdapter.IsDeclaredNullable(destinationType) ||
                                                (
                                                    destination is ILocalSymbol inferredLocal &&
                                                        ObliviousLocalPreservesFlowTopLevel(inferredLocal, value, model)
                                                )
                                        )
                                ) {
                                source
                            } else {
                                WithoutTopLevel(source)
                            }
                            changed |= AddInferredPositions(flow, original, Filtered(destinationType, stored))
                            if kind == 2 &&
                                destination is ILocalSymbol loopLocal &&
                                ForEachStatesRangeType(loopLocal, model) {
                                changed |= AddDeclaredPositions(flow, original, destinationType, stored)
                            }
                            // Arms that give different positions have no common G# type,
                            // so the local states the merged type and each arm converts to it.
                            if kind == 1 && this.MergedArmsDiffer(value, model, flow) {
                                changed |= AddDeclaredPositions(
                                    flow,
                                    original,
                                    destinationType,
                                    MapToStorageType(
                                        valueType,
                                        destinationType,
                                        effectiveLocalPositions,
                                        csharpCompilation,
                                        flowSiblings
                                    )
                                )
                            }
                        }
                    }
                    if delegateEdges.Count > 0 {
                        for (dest, value, model) in delegateEdges {
                            changed |= this.TypeLambdaParametersFromDelegateSink(dest, value, model, flow, compilation)
                        }
                    }
                    if nestedDelegateLiterals.Count > 0 || edges.Count > 0 {
                        changed |= this.TypeLambdaParametersFromDelegateContainers(
                            nestedDelegateLiterals,
                            edges,
                            flow,
                            compilation
                        )
                    }
                    if anonymousGroups.Count > 0 {
                        for entry in anonymousGroups {
                            let group = entry.Value
                            let propertyCount = group[0].Properties.Length
                            for var index = 0; index < propertyCount; index++ {
                                let merged = HashSet[string](System.StringComparer.Ordinal)
                                for item in group {
                                    if index < item.Creation.Initializers.Count &&
                                        this.ObliviousPositionsOf(
                                            item.Creation.Initializers[index].Expression,
                                            item.Model,
                                            flow
                                        ) is {} itemPos {
                                        merged.UnionWith(itemPos.Nullable)
                                    }
                                }
                                merged.Remove("")
                                if merged.Count == 0 {
                                    continue
                                }
                                for item in group {
                                    if index < item.Properties.Length && index < item.Creation.Initializers.Count {
                                        changed |= this.AddAliasedSourcePositions(
                                            flow,
                                            item.Creation.Initializers[index].Expression,
                                            item.Model,
                                            TranslationContext.GetRawCSharpPropertyType(
                                                item.Properties[index],
                                                RawRoslynTypeReason.PrePassAnalysis
                                            ),
                                            merged,
                                            compilation
                                        )
                                    }
                                }
                            }
                        }
                    }
                    changed |= this.PropagateCompilationLocalHelperWidening(
                        flow,
                        edges,
                        compilation,
                        methodGroupConvertedMethods
                    )
                }
                // The frozen-symbol set grows strictly monotonically over a finite set of
                // delegate symbols, so iterating until convergence always terminates.
                let mixedConflict = this.DetectMixedDelegateCallerConflicts(
                    flow,
                    delegateEdges,
                    frozenDelegates,
                    compilation
                )
                let nestedConflict = this.DetectNestedDelegateContainerConflicts(
                    flow,
                    nestedDelegateLiterals,
                    edges,
                    frozenDelegates,
                    compilation
                )
                if !mixedConflict && !nestedConflict {
                    break
                }
                this.PropagateFrozenDelegatesBackward(flow, delegateEdges, frozenDelegates, compilation)
                flow.ClearPositionTables()
                for entry in seedDestinations {
                    let surviving = HashSet[string](System.StringComparer.Ordinal)
                    for pos in entry.Value {
                        if !IsFrozenDelegatePosition(frozenDelegates, entry.Key, pos) {
                            surviving.Add(pos)
                        }
                    }
                    if surviving.Count > 0 {
                        flow.SetDestinations(entry.Key, surviving)
                    }
                }
                this.SeedAwaitedDelegateNullChecks(flow, awaitedDelegateLocals, compilation)
            }
            flow.Memo = Dictionary[ExpressionSyntax, ObliviousPositionSet?]()
            for entry in anonymousGroups {
                let group = entry.Value
                let propertyCount = group[0].Properties.Length
                let perProperty = List[HashSet[string]](propertyCount)
                var anyNested = false
                for var index = 0; index < propertyCount; index++ {
                    let merged = HashSet[string](System.StringComparer.Ordinal)
                    for item in group {
                        if index < item.Creation.Initializers.Count &&
                            this.ObliviousPositionsOf(
                                item.Creation.Initializers[index].Expression,
                                item.Model,
                                flow
                            ) is {} itemPos {
                            merged.UnionWith(itemPos.Nullable)
                        }
                    }
                    merged.Remove("")
                    anyNested |= merged.Count > 0
                    perProperty.Add(merged)
                }
                if anyNested {
                    flow.SetAnonymousShapePositions(entry.Key, perProperty)
                }
            }
            this.RecordUnsupportedDelegateDiagnostics(flow, delegateEdges, assignedLocals, frozenDelegates, compilation)
            this.RecordUnsupportedNestedDelegateContainerDiagnostics(
                flow,
                nestedDelegateLiterals,
                edges,
                frozenDelegates,
                compilation
            )
            var spellsNullablePosition = false
            for (site, siteModel) in spelledSites {
                if this.SpellsNullablePosition(site, siteModel, flow) {
                    spellsNullablePosition = true
                    break
                }
            }
            if !spellsNullablePosition {
                for dep in this.GetDependencyCompilations(compilation) {
                    if this.ObliviousContainerFlowStateFor(dep).HasNullable {
                        spellsNullablePosition = true
                        break
                    }
                }
            }
            flow.FrozenDelegates = nil
            flow.Memo = nil
            flow.Seal(spellsNullablePosition)
        }

        private var scratchAnonymousMapperCache Dictionary[Compilation, CSharpTypeMapper]?

        private func GetScratchMergedAnonymousPropertyTypes(
            anonymousType INamedTypeSymbol?,
            model SemanticModel,
            creation AnonymousObjectCreationExpressionSyntax
        )(Properties IReadOnlyList[IPropertySymbol], PropertyTypes IReadOnlyList[GTypeReference]) {
            if anonymousType == nil || model.Compilation is not CSharpCompilation csharp {
                return (Array.Empty[IPropertySymbol](), Array.Empty[GTypeReference]())
            }
            // Reuse one isolated scratch mapper per compilation so scanning other
            // files or dependency compilations never mutates the active file's type
            // mapper while still hitting `anonymousShapeContracts` in O(1).
            this.scratchAnonymousMapperCache ??= Dictionary[Compilation, CSharpTypeMapper]()
            if !this.scratchAnonymousMapperCache!!.TryGetValue(csharp, out var scratchMapper) {
                scratchMapper = CSharpTypeMapper(AnonymousTypeRegistry()){
                    AnalyzerApiMode = this.typeMapper.AnalyzerApiMode
                }
                this.scratchAnonymousMapperCache!![csharp] = scratchMapper
            }
            let related = this.context.CreateRelatedContext(csharp, model, creation.SyntaxTree.FilePath)
            return scratchMapper.GetMergedAnonymousPropertyTypes(anonymousType, related, creation.GetLocation())
        }

        private func HasSingleFlattenedTypeArgument(type INamedTypeSymbol) bool {
            var total = 0
            var cur INamedTypeSymbol? = type
            while cur != nil {
                total += cur.TypeArguments.Length
                if total > 1 {
                    return false
                }
                cur = cur.ContainingType
            }
            return total == 1
        }

        private func SingleArgRefContainerParamFromElementAccess(
            elementAccess ElementAccessExpressionSyntax,
            model SemanticModel
        ) IParameterSymbol? {
            let (arrStorage, arrDepth) = ObliviousNullabilityAnalyzer.RefArrayStorage(elementAccess, model)
            if arrDepth == 1 &&
                arrStorage is IParameterSymbol arrParam &&
                TranslationContext.GetRawCSharpParameterType(
                    arrParam,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol{Rank: 1, ElementType: {IsReferenceType: true}} {
                return arrParam
            }
            // Only map a non-array indexer write to container position 0 when the
            // container has exactly one flattened generic type argument (rejecting
            // nested generics like `Outer<string>.Cell<object>` whose enclosing type
            // occupies position 0) and the bound indexer's declared value type is
            // that single reference type parameter (never assuming e.g. `Tagged<T>`
            // with an unrelated `object? this[int]` stores `T`).
            if Unparenthesize(elementAccess.Expression) is {} receiver &&
                model.GetSymbolInfo(receiver).Symbol is IParameterSymbol containerParam &&
                TranslationContext.GetRawCSharpParameterType(
                    containerParam,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol{IsReferenceType: true, TypeArguments: {Length: 1}} namedType &&
                HasSingleFlattenedTypeArgument(namedType) &&
                namedType.TypeArguments[0].IsReferenceType &&
                model.GetSymbolInfo(elementAccess).Symbol is IPropertySymbol{IsIndexer: true} indexer &&
                TranslationContext.GetRawCSharpPropertyType(
                    indexer.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is ITypeParameterSymbol indexerTp &&
                indexerTp.Ordinal == 0 &&
                SymbolEqualityComparer.Default.Equals(indexerTp.ContainingType, namedType.OriginalDefinition) {
                return containerParam
            }
            return nil
        }

        private func ContainerParameterElementWrittenMaybeNil(containerParam IParameterSymbol) bool {
            let scope_ SyntaxNode? = this.GetNullabilityScope(containerParam)
            if scope_ == nil {
                return false
            }
            using let _ = this.context.UseSemanticModelFor(scope_.SyntaxTree)
            let model = this.context.SemanticModel
            for assignment in scope_.DescendantNodes().OfType[AssignmentExpressionSyntax]() {
                if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                    assignment.Left is not ElementAccessExpressionSyntax elemAccess ||
                    model.GetNullableContext(assignment.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) {
                    continue
                }
                let targetParam = SingleArgRefContainerParamFromElementAccess(elemAccess, model)
                if !SymbolEqualityComparer.Default.Equals(targetParam, containerParam) {
                    continue
                }
                if IsNullOrSuppressedNull(assignment.Right) {
                    return true
                }
                if !TranslationContext.IsFlowNonNull(model, assignment.Right) &&
                    !this.IsGSharpFlowNarrowedLocal(assignment.Right) &&
                    (
                        this.IsNullableInitializer(assignment.Right) ||
                            this.ShouldPromoteToNullableReference(
                                model.GetSymbolInfo(assignment.Right).Symbol,
                                checkRefStorage: false
                            )
                    ) {
                    return true
                }
            }
            return false
        }

        private func ArrayParameterHasDirectNullWriteOrNullCheck(arrayParam IParameterSymbol) bool {
            let scope_ SyntaxNode? = this.GetNullabilityScope(arrayParam)
            if scope_ == nil {
                return false
            }
            using let _ = this.context.UseSemanticModelFor(scope_.SyntaxTree)
            let model = this.context.SemanticModel
            for node in scope_.DescendantNodes() {
                if node is AssignmentExpressionSyntax assignment &&
                    assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    assignment.Left is ElementAccessExpressionSyntax elemAssign &&
                    IsNullOrSuppressedNull(assignment.Right) {
                    let targetParam = SingleArgRefContainerParamFromElementAccess(elemAssign, model)
                    if SymbolEqualityComparer.Default.Equals(targetParam, arrayParam) {
                        return true
                    }
                } else if node is BinaryExpressionSyntax binary &&
                    (binary.IsKind(SyntaxKind.EqualsExpression) || binary.IsKind(SyntaxKind.NotEqualsExpression)) {
                    let checkedExpr ExpressionSyntax? = if IsNullOrDefaultLiteral(binary.Right) {
                        Unparenthesize(binary.Left)
                    } else if IsNullOrDefaultLiteral(binary.Left) {
                        Unparenthesize(binary.Right)
                    } else {
                        default(ExpressionSyntax?)
                    }
                    if checkedExpr is ElementAccessExpressionSyntax elemBin {
                        let targetParam = SingleArgRefContainerParamFromElementAccess(elemBin, model)
                        if SymbolEqualityComparer.Default.Equals(targetParam, arrayParam) {
                            return true
                        }
                    }
                } else if node is IsPatternExpressionSyntax isPattern &&
                    Unparenthesize(isPattern.Expression) is ElementAccessExpressionSyntax elemAccess {
                    let targetParam = SingleArgRefContainerParamFromElementAccess(elemAccess, model)
                    if SymbolEqualityComparer.Default.Equals(targetParam, arrayParam) {
                        return true
                    }
                }
            }
            return false
        }

        private func ComputeFrozenContainers(
            flow ObliviousContainerFlow,
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            compilation Compilation,
            covariantExemptArrays HashSet[ISymbol]
        ) Dictionary[ISymbol, HashSet[string]] {
            let frozen = Dictionary[ISymbol, HashSet[string]](SymbolEqualityComparer.Default)
            let directEdges = List[(Destination ISymbol, Source ISymbol)]()
            for edge in edges {
                if edge.Destination == nil || edge.Prefix != "" || (edge.Kind != 0 && edge.Kind != 1) {
                    continue
                }
                let destUnreduced = UnreducedDefinition(edge.Destination!!)
                let destType ITypeSymbol? = StorageType(destUnreduced)
                if !IsSingleElementGenericContainerType(destType) {
                    continue
                }
                let srcSymbol ISymbol? = ArgumentStorageSymbol(edge.Value, edge.Model)
                if srcSymbol == nil {
                    continue
                }
                let srcUnreduced = UnreducedDefinition(srcSymbol)
                if !IsObliviousContainerStorageCandidate(srcUnreduced, compilation) &&
                    srcUnreduced is not ILocalSymbol {
                    continue
                }
                let srcType ITypeSymbol? = StorageType(srcUnreduced)
                let srcIsArray = srcType is IArrayTypeSymbol{Rank: 1}
                if !IsSingleElementGenericContainerType(srcType) && !srcIsArray {
                    continue
                }
                if !IsObliviousContainerStorageCandidate(destUnreduced, compilation) {
                    let destNamed = cast[INamedTypeSymbol](destType)
                    let destElem = destNamed.TypeArguments[0]
                    // Do not freeze a reference-type single-element container (`[]T`,
                    // `List<T>`, `IReadOnlyList<T>`, `IEnumerable<T>`, etc., with
                    // reference-type `T`) solely for an external covariant sequence
                    // consumer (`IEnumerable<T>`, `IReadOnlyCollection<T>`,
                    // `IReadOnlyList<T>`): CLR erases reference-type element
                    // nullability so `TryBridgeObliviousNullableSequenceArgument`
                    // bridges zero-copy via `Unsafe.As` at that call site without
                    // discarding nullable-element evidence or asserting `!!`.
                    // Value-type containers such as `ImmutableArray<T>` remain frozen.
                    let srcIsRefSingleElemContainer = srcType != nil &&
                        srcType.IsReferenceType &&
                        (
                            (srcIsArray && srcType is IArrayTypeSymbol{ElementType: {IsReferenceType: true}}) ||
                                (
                                    srcType is INamedTypeSymbol{TypeArguments: {Length: 1}} srcNamed &&
                                        srcNamed.TypeArguments[0].IsReferenceType
                                )
                        )
                    if srcIsRefSingleElemContainer && IsBridgeableOneArgReferenceSequenceInterface(destType) {
                        covariantExemptArrays.Add(srcUnreduced)
                        continue
                    }
                    if destElem.IsReferenceType &&
                        destElem.TypeKind != TypeKind.TypeParameter &&
                        destElem.TypeKind != TypeKind.Error &&
                        !NullabilityImportAdapter.IsDeclaredNullable(destElem) &&
                        this.EffectiveDeclaredPositions(flow, destUnreduced, compilation)?.Contains("0") != true {
                        AddFrozenContainerPosition(frozen, srcUnreduced, "0")
                        if srcUnreduced is IParameterSymbol{IsParams: true} {
                            flow.AddFrozenParam(srcUnreduced)
                        }
                        if SignatureKey(flow, srcUnreduced, compilation) is {} srcKey {
                            AddFrozenContainerPosition(frozen, srcKey, "0")
                            if srcUnreduced is IParameterSymbol{IsParams: true} {
                                flow.AddFrozenParam(srcKey)
                            }
                        }
                    }
                    continue
                }
                if !srcIsArray {
                    directEdges.Add((destUnreduced, srcUnreduced))
                }
            }
            var changed = true
            while changed {
                changed = false
                for (destSym, srcSym) in directEdges {
                    let destKey ISymbol? = SignatureKey(flow, destSym, compilation)
                    if IsFrozenContainerPosition(frozen, destSym, "0") ||
                        (destKey != nil && IsFrozenContainerPosition(frozen, destKey, "0")) {
                        changed |= AddFrozenContainerPosition(frozen, srcSym, "0")
                        if SignatureKey(flow, srcSym, compilation) is {} srcKey {
                            changed |= AddFrozenContainerPosition(frozen, srcKey, "0")
                        }
                    }
                }
            }
            return frozen
        }

        private func SeedDependencyGroupAndSinkPositions(
            flow ObliviousContainerFlow,
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            compilation Compilation
        ) {
            let deps = this.GetDependencyCompilations(compilation)
            if deps.Count == 0 {
                return
            }
            // Seed source overrides/implementations whose group includes a promoted
            // upstream dependency member so derived declarations match the dependency.
            flow.Groups ??= ObliviousSignatureGroups(compilation)
            let groups = flow.Groups!!
            let seenGroups = HashSet[ISymbol](SymbolEqualityComparer.Default)
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let model = this.context.GetOwnedSemanticModel(root.SyntaxTree, cast[CSharpCompilation](compilation))
                for decl in root.DescendantNodes().OfType[BaseTypeDeclarationSyntax]() {
                    if model.GetDeclaredSymbol(decl) is not INamedTypeSymbol type {
                        continue
                    }
                    for member in type.GetMembers() {
                        if !(member is IMethodSymbol || member is IPropertySymbol || member is IEventSymbol) {
                            continue
                        }
                        let groupRoot = groups.Find(member)
                        if !seenGroups.Add(groupRoot) {
                            continue
                        }
                        let groupMembers = groups.Members(groupRoot)
                        let ordinals = List[int32]{-1}
                        if member is IMethodSymbol m {
                            for var i = 0; i < m.Parameters.Length; i++ {
                                ordinals.Add(i)
                            }
                        } else if member is IPropertySymbol p {
                            for var i = 0; i < p.Parameters.Length; i++ {
                                ordinals.Add(i)
                            }
                        }
                        for ordinal in ordinals {
                            var imported HashSet[string]? = nil
                            for gm in groupMembers {
                                if SymbolEqualityComparer.Default.Equals(gm.ContainingAssembly, compilation.Assembly) {
                                    continue
                                }
                                let gmStorage ISymbol? = GroupStorage(gm, ordinal)
                                if gmStorage != nil &&
                                    this.TryResolveDependencySymbol(
                                        compilation,
                                        gmStorage,
                                        out var dep,
                                        out var depSym
                                    ) &&
                                    DeclaredPositions(
                                        this.ObliviousContainerFlowStateFor(dep!!),
                                        depSym
                                    ) is {} depPos &&
                                    depPos.Count > 0 {
                                    imported ??= HashSet[string](System.StringComparer.Ordinal)
                                    imported.UnionWith(depPos)
                                }
                            }
                            if imported != nil && imported.Count > 0 {
                                for gm in groupMembers {
                                    if !SymbolEqualityComparer.Default.Equals(
                                        gm.ContainingAssembly,
                                        compilation.Assembly
                                    ) {
                                        continue
                                    }
                                    if GroupStorage(gm, ordinal) is {} sourceStorage {
                                        flow.AddDestinationPositions(UnreducedDefinition(sourceStorage), imported)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Seed aliased source storage written into a promoted dependency sink
            // (e.g. `new LibraryItem { Authors = authors }` where `LibraryItem.Authors`
            // was promoted in an upstream project).
            for edge in edges {
                if edge.Kind != 0 || edge.Prefix != "" || edge.Destination == nil || !CanCarryPositions(edge.Value) {
                    continue
                }
                let dest = UnreducedDefinition(edge.Destination!!)
                if SymbolEqualityComparer.Default.Equals(dest.ContainingAssembly, compilation.Assembly) {
                    continue
                }
                if this.TryResolveDependencySymbol(compilation, dest, out var dep, out var depSym) &&
                    DeclaredPositions(this.ObliviousContainerFlowStateFor(dep!!), depSym) is {} depPos &&
                    depPos.Count > 0 {
                    this.AddAliasedSourcePositions(flow, edge.Value, edge.Model, StorageType(dest), depPos, compilation)
                }
            }
        }

        private func IsTransparentDelegateCast(castExpression CastExpressionSyntax, model SemanticModel) bool {
            if this.UserDefinedConversionOperator(castExpression.Expression, model) != nil {
                return false
            }
            if model.GetOperation(castExpression) is IConversionOperation op && op.OperatorMethod != nil {
                return false
            }
            let conv = model.GetConversion(castExpression.Expression)
            return !conv.IsUserDefined &&
                (
                    conv.IsIdentity ||
                        conv.IsReference ||
                        conv.IsExplicit ||
                        conv.IsAnonymousFunction ||
                        conv.IsMethodGroup
                )
        }

        // Unwraps transparent parentheses, null-forgiving `!`, and non-user-defined
        // identity/reference delegate casts, then recursively collects all leaf expressions
        // across conditional (`?:`), coalescing (`??`), and `switch` expression arms.
        private func CollectDelegateValueLeaves(
            value ExpressionSyntax?,
            model SemanticModel,
            leaves List[ExpressionSyntax]
        ) {
            var current ExpressionSyntax? = value
            while current != nil {
                if this.UserDefinedConversionOperator(current, model) != nil {
                    leaves.Add(current)
                    return
                }
                if current is ParenthesizedExpressionSyntax paren {
                    current = paren.Expression
                    continue
                }
                if current is PostfixUnaryExpressionSyntax suppress &&
                    suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    current = suppress.Operand
                    continue
                }
                if current is CastExpressionSyntax castExpr && this.IsTransparentDelegateCast(castExpr, model) {
                    current = castExpr.Expression
                    continue
                }
                if current is BaseObjectCreationExpressionSyntax delegateCtor &&
                    delegateCtor.ArgumentList is {Arguments: {Count: 1}} delegateCtorArgs &&
                    model.GetOperation(delegateCtor) is IDelegateCreationOperation {
                    current = delegateCtorArgs.Arguments[0].Expression
                    continue
                }
                break
            }
            if current == nil {
                return
            }
            if current is ConditionalExpressionSyntax conditional {
                this.CollectDelegateValueLeaves(conditional.WhenTrue, model, leaves)
                this.CollectDelegateValueLeaves(conditional.WhenFalse, model, leaves)
                return
            }
            if current is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                this.CollectDelegateValueLeaves(coalesce.Left, model, leaves)
                this.CollectDelegateValueLeaves(coalesce.Right, model, leaves)
                return
            }
            if current is SwitchExpressionSyntax switchExpression {
                for arm in switchExpression.Arms {
                    this.CollectDelegateValueLeaves(arm.Expression, model, leaves)
                }
                return
            }
            leaves.Add(current)
        }

        private func TypeLambdaParametersFromDelegatePositions(
            value ExpressionSyntax,
            delegateType INamedTypeSymbol,
            positions HashSet[string],
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            if positions.Count == 0 ||
                delegateType.TypeKind != TypeKind.Delegate ||
                delegateType.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                invokeDef.Parameters.Length == 0 {
                return false
            }
            let leaves = List[ExpressionSyntax]()
            this.CollectDelegateValueLeaves(value, model, leaves)
            if leaves.Count == 0 {
                return false
            }
            let bindings = TypeParameterMap()
            let posSet = ObliviousPositionSet()
            posSet.Nullable.UnionWith(positions)
            let flatParams = FlatTypeArguments(delegateType.OriginalDefinition)
            for var i = 0; i < flatParams.Count; i++ {
                if flatParams[i] is ITypeParameterSymbol tp {
                    let sub = Subtree(posSet, IndexPosition(i))
                    if !sub.IsEmpty {
                        bindings[tp] = sub
                    }
                }
            }
            if bindings.Count == 0 {
                return false
            }
            var changed = false
            for leaf in leaves {
                if leaf is not AnonymousFunctionExpressionSyntax lambda ||
                    model.GetSymbolInfo(lambda).Symbol is not IMethodSymbol lambdaMethod {
                    continue
                }
                for var i = 0; i < lambdaMethod.Parameters.Length && i < invokeDef.Parameters.Length; i++ {
                    let substituted = ObliviousPositionSet()
                    Substitute(
                        TranslationContext.GetRawCSharpParameterType(
                            invokeDef.Parameters[i],
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        bindings,
                        "",
                        substituted
                    )
                    if substituted.Nullable.Count == 0 {
                        continue
                    }
                    let lambdaParameter = lambdaMethod.Parameters[i]
                    let declaration SyntaxNode? = lambdaParameter
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax()
                    if declaration == nil {
                        continue
                    }
                    let paramPositions = HashSet[string](System.StringComparer.Ordinal)
                    for position in substituted.Nullable {
                        if position == "" &&
                            IsNonNullReferencePosition(
                                TranslationContext.GetRawCSharpParameterType(
                                    lambdaParameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                includeOblivious: true
                            ) ||
                            position != "" &&
                            IsPromotablePosition(
                                TranslationContext.GetRawCSharpParameterType(
                                    lambdaParameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                position,
                                includeOblivious: true
                            ) {
                            paramPositions.Add(position)
                        }
                    }
                    if paramPositions.Count > 0 {
                        changed |= AddLambdaParameterPositions(flow, declaration, paramPositions)
                    }
                }
            }
            return changed
        }

        private func TypeLambdaParametersFromDelegateSink(
            destination ISymbol,
            value ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            let destSym = UnreducedDefinition(destination)
            let destType = StorageType(destSym) as INamedTypeSymbol
            if destType == nil || destType.TypeKind != TypeKind.Delegate {
                return false
            }
            let positions = HashSet[string](System.StringComparer.Ordinal)
            if this.EffectiveDeclaredPositions(flow, destSym, compilation) is {} declared {
                positions.UnionWith(declared)
            }
            if flow.TryGetInferred(destSym, out var inferred) {
                positions.UnionWith(inferred.Nullable)
            }
            return this.TypeLambdaParametersFromDelegatePositions(value, destType, positions, model, flow)
        }

        private func TypeLambdaParametersFromDelegateContainers(
            nestedDelegateLiterals List[
                (
                    Site ExpressionSyntax,
                    ElementType INamedTypeSymbol,
                    Elements List[ExpressionSyntax],
                    Model SemanticModel
                )
            ],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            var changed = false
            let literalBySite = Dictionary[
                ExpressionSyntax,
                (ElementType INamedTypeSymbol, Elements List[ExpressionSyntax], Model SemanticModel)
            ]()
            for (site, elemType, elements, model) in nestedDelegateLiterals {
                literalBySite[site] = (elemType, elements, model)
                if this.ObliviousPositionsOf(site, model, flow) is {} ownPos && ownPos.Nullable.Count > 0 {
                    let elemPositions = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(ownPos.Nullable, "0", elemPositions)
                    if elemPositions.Count > 0 {
                        for el in elements {
                            changed |= this.TypeLambdaParametersFromDelegatePositions(
                                el,
                                elemType,
                                elemPositions,
                                model,
                                flow
                            )
                        }
                    }
                }
            }
            for edge in edges {
                if (edge.Kind != 0 && edge.Kind != 1) || edge.Destination == nil {
                    continue
                }
                let destSym = UnreducedDefinition(edge.Destination!!)
                let destType ITypeSymbol? = StorageType(destSym)
                if destType == nil ||
                    !this.IsDelegateElementContainer(destType) ||
                    PositionType(destType, "0") is not INamedTypeSymbol{TypeKind: TypeKind.Delegate} destElemType {
                    continue
                }
                let destPositions = HashSet[string](System.StringComparer.Ordinal)
                if this.EffectiveDeclaredPositions(flow, destSym, compilation) is {} declared {
                    destPositions.UnionWith(declared)
                }
                if flow.TryGetInferred(destSym, out var inferredDest) {
                    destPositions.UnionWith(inferredDest.Nullable)
                }
                CollectAnnotatedPositions(destType, "", destPositions)
                let elemPositions = HashSet[string](System.StringComparer.Ordinal)
                SubtreeInto(destPositions, "0", elemPositions)
                if elemPositions.Count == 0 {
                    continue
                }
                let containerLeaves = List[ExpressionSyntax]()
                this.CollectContainerValueLeaves(edge.Value, edge.Model, containerLeaves)
                if edge.Prefix == "0" {
                    for leaf in containerLeaves {
                        changed |= this.TypeLambdaParametersFromDelegatePositions(
                            leaf,
                            destElemType,
                            elemPositions,
                            edge.Model,
                            flow
                        )
                    }
                } else if edge.Prefix == "" {
                    for leaf in containerLeaves {
                        if literalBySite.TryGetValue(leaf, out var lit) {
                            for el in lit.Elements {
                                changed |= this.TypeLambdaParametersFromDelegatePositions(
                                    el,
                                    destElemType,
                                    elemPositions,
                                    lit.Model,
                                    flow
                                )
                            }
                        }
                    }
                }
            }
            return changed
        }

        private func ComputeFrozenDelegates(
            flow ObliviousContainerFlow,
            delegateEdges List[(Destination ISymbol, Value ExpressionSyntax, Model SemanticModel)],
            methodGroupConvertedMethods HashSet[ISymbol],
            compilation Compilation
        ) Dictionary[ISymbol, Dictionary[string, string]] {
            let frozen = Dictionary[ISymbol, Dictionary[string, string]](SymbolEqualityComparer.Default)
            if delegateEdges.Count == 0 {
                return frozen
            }
            flow.Groups ??= ObliviousSignatureGroups(compilation)
            let groups = flow.Groups!!
            let InspectSymbol = func(raw ISymbol) {
                let sym = UnreducedDefinition(raw)
                let symType ITypeSymbol? = StorageType(sym)
                if symType == nil || symType.TypeKind != TypeKind.Delegate {
                    return
                }
                let direct = this.CollectDirectDelegateFreezePositions(
                    flow,
                    groups,
                    sym,
                    symType,
                    methodGroupConvertedMethods,
                    compilation
                )
                if direct.Count == 0 {
                    return
                }
                let symKey ISymbol? = if SymbolEqualityComparer.Default.Equals(
                    sym.ContainingAssembly,
                    compilation.Assembly
                ) {
                    SignatureKey(flow, sym, compilation)
                } else {
                    nil
                }
                for entry in direct {
                    AddFrozenDelegatePosition(frozen, sym, entry.Key, entry.Value)
                    if symKey != nil {
                        AddFrozenDelegatePosition(frozen, symKey, entry.Key, entry.Value)
                    }
                }
            }
            for (dest, value, model) in delegateEdges {
                InspectSymbol(dest)
                let leaves = List[ExpressionSyntax]()
                this.CollectDelegateValueLeaves(value, model, leaves)
                for leaf in leaves {
                    if leaf is AnonymousFunctionExpressionSyntax {
                        continue
                    }
                    if this.UserDefinedConversionOperator(leaf, model) is {} convOp {
                        InspectSymbol(convOp)
                        continue
                    }
                    if ArgumentStorageSymbol(leaf, model) is {} srcSym &&
                        !(srcSym is IMethodSymbol && !(leaf is InvocationExpressionSyntax)) {
                        InspectSymbol(srcSym)
                    }
                }
            }
            this.PropagateFrozenDelegatesBackward(flow, delegateEdges, frozen, compilation)
            return frozen
        }

        private func CollectDirectDelegateFreezePositions(
            flow ObliviousContainerFlow,
            groups ObliviousSignatureGroups,
            sym ISymbol,
            symType ITypeSymbol,
            methodGroupConvertedMethods HashSet[ISymbol],
            compilation Compilation
        ) Dictionary[string, string] {
            let result = Dictionary[string, string](System.StringComparer.Ordinal)
            let allPositions = List[string]()
            CollectNestedReferencePositions(symType, "", allPositions)
            if allPositions.Count == 0 {
                return result
            }
            let AddFixedPositions = func(referenceType ITypeSymbol, promoted HashSet[string]?, reason string) {
                let annotated = HashSet[string](System.StringComparer.Ordinal)
                CollectAnnotatedPositions(referenceType, "", annotated)
                for pos in allPositions {
                    if DelegatePositionVariance(symType, pos) == VarianceKind.In {
                        continue
                    }
                    if annotated.Contains(pos) || (promoted != nil && promoted.Contains(pos)) {
                        continue
                    }
                    result.TryAdd(pos, reason)
                }
            }
            if !SymbolEqualityComparer.Default.Equals(sym.ContainingAssembly, compilation.Assembly) {
                if this.TryResolveDependencySymbol(compilation, sym, out var dep, out var depSym) {
                    let depPos = DeclaredPositions(this.ObliviousContainerFlowStateFor(dep!!), depSym)
                    AddFixedPositions(
                        symType,
                        depPos,
                        "upstream oblivious declaration in '${dep!!.AssemblyName}' cannot be rewritten by downstream callers"
                    )
                } else {
                    AddFixedPositions(symType, nil, "unmodifiable member '${sym.ToDisplayString()}'")
                }
                return result
            }
            let owner ISymbol? = if sym is IParameterSymbol parameter { parameter.ContainingSymbol } else { sym }
            let ordinal = if sym is IParameterSymbol ordered { ordered.Ordinal } else { -1 }
            if owner is IMethodSymbol || owner is IPropertySymbol || owner is IEventSymbol {
                let root = groups.Find(owner!!)
                for member in groups.Members(root) {
                    if methodGroupConvertedMethods.Contains(UnreducedDefinition(member)) {
                        let mgReason = "method-group conversion of '${member.Name}' pins its signature"
                        for pos in allPositions {
                            result.TryAdd(pos, mgReason)
                        }
                    }
                    if !SymbolEqualityComparer.Default.Equals(member.ContainingAssembly, compilation.Assembly) {
                        if GroupStorage(member, ordinal) is {} extStorage {
                            let extType ITypeSymbol? = StorageType(extStorage)
                            if extType != nil {
                                if this.TryResolveDependencySymbol(
                                    compilation,
                                    extStorage,
                                    out var dep,
                                    out var depSym
                                ) {
                                    let depPos = DeclaredPositions(this.ObliviousContainerFlowStateFor(dep!!), depSym)
                                    AddFixedPositions(
                                        extType,
                                        depPos,
                                        "unmodifiable member '${extStorage.ToDisplayString()}' in upstream '${dep!!.AssemblyName}'"
                                    )
                                } else {
                                    AddFixedPositions(
                                        extType,
                                        nil,
                                        "unmodifiable member '${extStorage.ToDisplayString()}'"
                                    )
                                }
                            } else {
                                let extReason = "unmodifiable member '${member.ToDisplayString()}'"
                                for pos in allPositions {
                                    result.TryAdd(pos, extReason)
                                }
                            }
                        } else {
                            let extReason = "unmodifiable member '${member.ToDisplayString()}'"
                            for pos in allPositions {
                                result.TryAdd(pos, extReason)
                            }
                        }
                    }
                }
            }
            for pos in allPositions {
                if DelegatePositionVariance(symType, pos) == VarianceKind.In {
                    continue
                }
                if NullabilityImportAdapter.IsDeclaredNonNull(PositionType(symType, pos)) {
                    result.TryAdd(pos, "non-null contract on '${sym.Name}'")
                }
            }
            return result
        }

        private func PropagateFrozenDelegatesBackward(
            flow ObliviousContainerFlow,
            delegateEdges List[(Destination ISymbol, Value ExpressionSyntax, Model SemanticModel)],
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) {
            var changed = true
            while changed {
                changed = false
                for (dest, value, model) in delegateEdges {
                    let destSym = UnreducedDefinition(dest)
                    var destFrozen Dictionary[string, string]? = nil
                    if frozen.TryGetValue(destSym, out var directFrozen) {
                        destFrozen = directFrozen
                    } else if SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) &&
                        SignatureKey(flow, destSym, compilation) is {} destKey &&
                        frozen.TryGetValue(destKey, out var keyFrozen) {
                        destFrozen = keyFrozen
                    }
                    if destFrozen == nil || destFrozen.Count == 0 {
                        continue
                    }
                    let destType ITypeSymbol? = StorageType(destSym)
                    let leaves = List[ExpressionSyntax]()
                    this.CollectDelegateValueLeaves(value, model, leaves)
                    for leaf in leaves {
                        if leaf is AnonymousFunctionExpressionSyntax {
                            continue
                        }
                        let srcRaw ISymbol? = if this.UserDefinedConversionOperator(leaf, model) is {} convOp {
                            convOp
                        } else {
                            let directSrc = ArgumentStorageSymbol(leaf, model)
                            if directSrc is IMethodSymbol && !(leaf is InvocationExpressionSyntax) {
                                default(ISymbol?)
                            } else {
                                directSrc
                            }
                        }
                        if srcRaw == nil {
                            continue
                        }
                        let srcSym = UnreducedDefinition(srcRaw)
                        if !SymbolEqualityComparer.Default.Equals(srcSym.ContainingAssembly, compilation.Assembly) ||
                            !SameContainerShape(StorageType(srcSym), destType) {
                            continue
                        }
                        let srcKey ISymbol? = SignatureKey(flow, srcSym, compilation)
                        for entry in destFrozen {
                            let pos = entry.Key
                            if destType != nil &&
                                DelegatePositionIsCompatible(
                                    destType,
                                    pos,
                                    srcIsNullable: true,
                                    destIsNullable: false,
                                    isMethodGroup: false
                                ) {
                                continue
                            }
                            let propagatedReason = if destSym is IEventSymbol {
                                "flows into oblivious event '${destSym.Name}' blocked by ${entry.Value}"
                            } else {
                                "flows into '${destSym.Name}' blocked by ${entry.Value}"
                            }
                            if AddFrozenDelegatePosition(frozen, srcSym, pos, propagatedReason) {
                                changed = true
                            }
                            if srcKey != nil && AddFrozenDelegatePosition(frozen, srcKey, pos, propagatedReason) {
                                changed = true
                            }
                        }
                    }
                }
            }
        }

        private func SeedAwaitedDelegateNullChecks(
            flow ObliviousContainerFlow,
            awaitedDelegateLocals List[(Local ILocalSymbol, Target ISymbol, Model SemanticModel, Scope SyntaxNode?)],
            compilation Compilation
        ) {
            for (local, target, model, scope_) in awaitedDelegateLocals {
                if scope_ == nil || !compilation.ContainsSyntaxTree(scope_.SyntaxTree) {
                    continue
                }
                let targetSym = UnreducedDefinition(target)
                if !SymbolEqualityComparer.Default.Equals(targetSym.ContainingAssembly, compilation.Assembly) {
                    continue
                }
                let targetType = StorageType(targetSym) as INamedTypeSymbol
                if targetType == nil ||
                    targetType.TypeKind != TypeKind.Delegate ||
                    targetType.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                    invokeDef.ReturnsVoid ||
                    !IsGenericTaskLike(
                        TranslationContext.GetRawCSharpSymbolType(
                            targetType.DelegateInvokeMethod,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    ) ||
                    !MentionsTypeParameter(
                        TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis)
                    ) {
                    continue
                }
                let awaitedType = (
                    TranslationContext.GetRawCSharpReturnType(
                        targetType.DelegateInvokeMethod!!,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol
                )!!.TypeArguments[0]
                if !NullabilityImportAdapter.IsDeclaredOblivious(awaitedType) || !awaitedType.IsReferenceType {
                    continue
                }
                if !ScopeUsesAsNullable(model, local, scope_) {
                    continue
                }
                let key ISymbol? = SignatureKey(flow, targetSym, compilation)
                if key == nil {
                    continue
                }
                let bindings = TypeParameterMap()
                let taskPos = ObliviousPositionSet()
                taskPos.Nullable.Add("0")
                Unify(
                    TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                    TranslationContext.GetRawCSharpReturnType(
                        targetType.DelegateInvokeMethod!!,
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    taskPos,
                    bindings
                )
                let delegatePos = ObliviousPositionSet()
                Substitute(targetType.OriginalDefinition, bindings, "", delegatePos)
                AddDeclaredPositions(flow, key, StorageType(key), delegatePos)
            }
        }

        private func DetectMixedDelegateCallerConflicts(
            flow ObliviousContainerFlow,
            delegateEdges List[(Destination ISymbol, Value ExpressionSyntax, Model SemanticModel)],
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) bool {
            var foundConflict = false
            flow.Memo = Dictionary[ExpressionSyntax, ObliviousPositionSet?]()
            for (dest, value, model) in delegateEdges {
                let destSym = UnreducedDefinition(dest)
                if !SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) {
                    continue
                }
                let destKey ISymbol? = SignatureKey(flow, destSym, compilation)
                let lookupKey = destKey ?? destSym
                if !flow.TryGetDestinations(lookupKey, out var destPositions) || destPositions.Count == 0 {
                    continue
                }
                let destType ITypeSymbol? = StorageType(destSym)
                let leaves = List[ExpressionSyntax]()
                this.CollectDelegateValueLeaves(value, model, leaves)
                for leaf in leaves {
                    if leaf is AnonymousFunctionExpressionSyntax ||
                        this.IsNullPreservingElementExpression(leaf, model) {
                        continue
                    }
                    let convOp IMethodSymbol? = this.UserDefinedConversionOperator(leaf, model)
                    let srcSym ISymbol? = if convOp != nil { convOp } else { ArgumentStorageSymbol(leaf, model) }
                    let isMethodGroup = convOp == nil &&
                        !(leaf is InvocationExpressionSyntax || leaf is BaseObjectCreationExpressionSyntax) &&
                        (srcSym is IMethodSymbol || model.GetOperation(leaf) is IMethodReferenceOperation)
                    let unreducedSrc ISymbol? = if srcSym != nil { UnreducedDefinition(srcSym) } else { nil }
                    let rawSrcPositions = this.ConvertedObliviousPositionsOf(leaf, model, flow)
                    let leafType ITypeSymbol? = if convOp != nil {
                        TranslationContext.GetRawCSharpReturnType(convOp, RawRoslynTypeReason.PrePassAnalysis)
                    } else {
                        StoredValueType(leaf, model)
                    }
                    let srcPositions = if rawSrcPositions != nil && destType != nil {
                        this.ProjectReturnPositionsToTarget(leafType, destType, rawSrcPositions, compilation)
                    } else {
                        rawSrcPositions
                    }
                    let methodGroupSymbol IMethodSymbol? = if isMethodGroup {
                        (srcSym as IMethodSymbol) ?? (model.GetOperation(leaf) as IMethodReferenceOperation)?.Method
                    } else {
                        nil
                    }
                    for pos in destPositions {
                        if IsFrozenDelegatePosition(frozen, lookupKey, pos) {
                            continue
                        }
                        if methodGroupSymbol != nil &&
                            destType is INamedTypeSymbol{TypeKind: TypeKind.Delegate} namedDest &&
                            !this.MethodGroupParametersAcceptPromotedPosition(
                                methodGroupSymbol,
                                namedDest,
                                pos,
                                flow,
                                compilation
                            ) {
                            let paramReason = "mixed caller/subscriber: method group '${methodGroupSymbol.Name}' requires a non-null parameter incompatible with promoted delegate '${namedDest.Name}'"
                            if AddFrozenDelegatePosition(frozen, destSym, pos, paramReason) {
                                foundConflict = true
                            }
                            if destKey != nil && AddFrozenDelegatePosition(frozen, destKey, pos, paramReason) {
                                foundConflict = true
                            }
                            continue
                        }
                        if srcPositions != nil && srcPositions.Nullable.Contains(pos) {
                            continue
                        }
                        if destType != nil &&
                            DelegatePositionIsCompatible(
                                destType,
                                pos,
                                srcIsNullable: false,
                                destIsNullable: true,
                                isMethodGroup: isMethodGroup
                            ) {
                            continue
                        }
                        let leafIsFixedAtPos = isMethodGroup ||
                            (
                                unreducedSrc != nil &&
                                    (
                                        IsFrozenDelegatePosition(frozen, unreducedSrc, pos) ||
                                            !SymbolEqualityComparer.Default.Equals(
                                                unreducedSrc.ContainingAssembly,
                                                compilation.Assembly
                                            )
                                    )
                            )
                        if !leafIsFixedAtPos {
                            continue
                        }
                        let reason = "mixed caller/subscriber passes a fixed non-null delegate incompatible with promotion"
                        if AddFrozenDelegatePosition(frozen, destSym, pos, reason) {
                            foundConflict = true
                        }
                        if destKey != nil && AddFrozenDelegatePosition(frozen, destKey, pos, reason) {
                            foundConflict = true
                        }
                    }
                }
            }
            return foundConflict
        }

        // Validates that every parameter of [`method`](paramref) accepts the nullability
        // induced by promoting [`position`](paramref) on [`destType`](paramref) (for
        // delegates such as `delegate T Echo<T>(T value)` where one type parameter feeds
        // both input and return).
        private func MethodGroupParametersAcceptPromotedPosition(
            method IMethodSymbol,
            destType INamedTypeSymbol,
            position string,
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            if destType.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                invokeDef.Parameters.Length != method.Parameters.Length {
                return true
            }
            let posSet = ObliviousPositionSet()
            posSet.Nullable.Add(position)
            let bindings = TypeParameterMap()
            let flatParams = FlatTypeArguments(destType.OriginalDefinition)
            for var i = 0; i < flatParams.Count; i++ {
                if flatParams[i] is ITypeParameterSymbol tp {
                    let sub = Subtree(posSet, IndexPosition(i))
                    if !sub.IsEmpty {
                        bindings[tp] = sub
                    }
                }
            }
            if bindings.Count == 0 {
                return true
            }
            for var i = 0; i < invokeDef.Parameters.Length; i++ {
                let paramPromoted = ObliviousPositionSet()
                Substitute(
                    TranslationContext.GetRawCSharpParameterType(
                        invokeDef.Parameters[i],
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    bindings,
                    "",
                    paramPromoted
                )
                if paramPromoted.Nullable.Count == 0 {
                    continue
                }
                let methodParam = method.Parameters[i]
                let accepted = HashSet[string](System.StringComparer.Ordinal)
                if this.EffectiveDeclaredPositions(flow, methodParam, compilation) is {} declaredParam {
                    accepted.UnionWith(declaredParam)
                }
                CollectAnnotatedPositions(
                    TranslationContext.GetRawCSharpParameterType(methodParam, RawRoslynTypeReason.PrePassAnalysis),
                    "",
                    accepted
                )
                if (
                    TranslationContext
                        .GetRawCSharpParameterType(methodParam, RawRoslynTypeReason.PrePassAnalysis)
                        .IsReferenceType &&
                        NullabilityImportAdapter.IsDeclaredNullable(
                            TranslationContext.GetRawCSharpParameterType(
                                methodParam,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                        )
                ) ||
                    this.EmittedTopLevelIsNullable(methodParam, compilation) {
                    accepted.Add("")
                }
                for p in paramPromoted.Nullable {
                    if !accepted.Contains(p) {
                        return false
                    }
                }
            }
            return true
        }

        private func IsDelegateElementContainer(type ITypeSymbol?) bool {
            if type is IArrayTypeSymbol {
                return true
            }
            if type is not INamedTypeSymbol named ||
                named.TypeKind == TypeKind.Delegate ||
                !ElementIsPositionZero(named) {
                return false
            }
            if named.OriginalDefinition.SpecialType == SpecialType.System_Collections_Generic_IEnumerable_T ||
                named.OriginalDefinition.Name is "Span" or
                "ReadOnlySpan" {
                return true
            }
            for iface in named.AllInterfaces {
                if iface.OriginalDefinition.SpecialType == SpecialType.System_Collections_Generic_IEnumerable_T {
                    return true
                }
            }
            return false
        }

        private func CollectContainerValueLeaves(
            value ExpressionSyntax?,
            model SemanticModel,
            leaves List[ExpressionSyntax]
        ) {
            var current ExpressionSyntax? = value
            while current != nil {
                if this.UserDefinedConversionOperator(current, model) != nil {
                    leaves.Add(current)
                    return
                }
                if current is ParenthesizedExpressionSyntax paren {
                    current = paren.Expression
                    continue
                }
                if current is PostfixUnaryExpressionSyntax suppress &&
                    suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    current = suppress.Operand
                    continue
                }
                if current is CastExpressionSyntax castExpr && this.IsTransparentDelegateCast(castExpr, model) {
                    current = castExpr.Expression
                    continue
                }
                if current is ConditionalExpressionSyntax cond {
                    this.CollectContainerValueLeaves(cond.WhenTrue, model, leaves)
                    this.CollectContainerValueLeaves(cond.WhenFalse, model, leaves)
                    return
                }
                if current is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    this.CollectContainerValueLeaves(coalesce.Left, model, leaves)
                    this.CollectContainerValueLeaves(coalesce.Right, model, leaves)
                    return
                }
                if current is SwitchExpressionSyntax switchExpr {
                    for arm in switchExpr.Arms {
                        this.CollectContainerValueLeaves(arm.Expression, model, leaves)
                    }
                    return
                }
                leaves.Add(current)
                return
            }
        }

        private func DetectNestedDelegateContainerConflicts(
            flow ObliviousContainerFlow,
            nestedDelegateLiterals List[
                (
                    Site ExpressionSyntax,
                    ElementType INamedTypeSymbol,
                    Elements List[ExpressionSyntax],
                    Model SemanticModel
                )
            ],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) bool {
            var foundConflict = false
            flow.Memo = Dictionary[ExpressionSyntax, ObliviousPositionSet?]()
            let literalBySite = Dictionary[
                ExpressionSyntax,
                (ElementType INamedTypeSymbol, Elements List[ExpressionSyntax], Model SemanticModel)
            ]()
            for (site, elemType, elements, model) in nestedDelegateLiterals {
                literalBySite[site] = (elemType, elements, model)
            }
            // 1. Within-literal conflicts (covers multi-element standalone or stored literals).
            for (site, elemType, elements, model) in nestedDelegateLiterals {
                if elements.Count <= 1 {
                    continue
                }
                let conflicting = this.FindNestedDelegateElementConflicts(
                    elemType,
                    elements,
                    model,
                    flow,
                    frozen,
                    compilation
                )
                if conflicting.Count == 0 {
                    continue
                }
                let reason = "mixed fixed non-null and nullable delegate elements in container"
                for edge in edges {
                    if edge.Kind != 0 || edge.Destination == nil {
                        continue
                    }
                    let leaves = List[ExpressionSyntax]()
                    this.CollectContainerValueLeaves(edge.Value, edge.Model, leaves)
                    if !leaves.Contains(site) {
                        continue
                    }
                    let destSym = UnreducedDefinition(edge.Destination!!)
                    if !SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) {
                        continue
                    }
                    let destKey ISymbol? = SignatureKey(flow, destSym, compilation)
                    for pos in conflicting {
                        let nestedPos = JoinPosition(JoinPosition(edge.Prefix, "0"), pos)
                        if AddFrozenDelegatePosition(frozen, destSym, nestedPos, reason) {
                            foundConflict = true
                        }
                        if destKey != nil && AddFrozenDelegatePosition(frozen, destKey, nestedPos, reason) {
                            foundConflict = true
                        }
                    }
                }
            }
            // 2. Cross-caller conflicts against the shared receiving container contract
            // (covers singleton arrays, singleton list initializers, `params` elements,
            // and fixed container variables flowing into the same delegate-container sink).
            for edge in edges {
                if (edge.Kind != 0 && edge.Kind != 1) || edge.Destination == nil {
                    continue
                }
                let destSym = UnreducedDefinition(edge.Destination!!)
                let destType ITypeSymbol? = StorageType(destSym)
                if destType == nil ||
                    !this.IsDelegateElementContainer(destType) ||
                    PositionType(destType, "0") is not INamedTypeSymbol{TypeKind: TypeKind.Delegate} destElemType {
                    continue
                }
                let destPositions = HashSet[string](System.StringComparer.Ordinal)
                if this.EffectiveDeclaredPositions(flow, destSym, compilation) is {} declared {
                    destPositions.UnionWith(declared)
                }
                if flow.TryGetInferred(destSym, out var inferredDest) {
                    destPositions.UnionWith(inferredDest.Nullable)
                }
                CollectAnnotatedPositions(destType, "", destPositions)
                let elemSubtree = HashSet[string](System.StringComparer.Ordinal)
                SubtreeInto(destPositions, "0", elemSubtree)
                let promotedElemPositions = HashSet[string](System.StringComparer.Ordinal)
                for pos in elemSubtree {
                    if pos != "" && DelegatePositionVariance(destElemType, pos) != VarianceKind.In {
                        promotedElemPositions.Add(pos)
                    }
                }
                if promotedElemPositions.Count == 0 {
                    continue
                }
                let containerLeaves = List[ExpressionSyntax]()
                this.CollectContainerValueLeaves(edge.Value, edge.Model, containerLeaves)
                let conflicts = HashSet[string](System.StringComparer.Ordinal)
                if edge.Prefix == "0" {
                    for leaf in containerLeaves {
                        this.FindDelegateElementLeafConflicts(
                            leaf,
                            destElemType,
                            promotedElemPositions,
                            edge.Model,
                            flow,
                            frozen,
                            compilation,
                            conflicts
                        )
                    }
                } else if edge.Prefix == "" {
                    for leaf in containerLeaves {
                        if literalBySite.TryGetValue(leaf, out var lit) {
                            for el in lit.Elements {
                                this.FindDelegateElementLeafConflicts(
                                    el,
                                    destElemType,
                                    promotedElemPositions,
                                    lit.Model,
                                    flow,
                                    frozen,
                                    compilation,
                                    conflicts
                                )
                            }
                        } else if ArgumentStorageSymbol(leaf, edge.Model) is {} srcSym {
                            let unreducedSrc = UnreducedDefinition(srcSym)
                            let srcType ITypeSymbol? = StorageType(unreducedSrc)
                            if srcType != nil &&
                                this.IsDelegateElementContainer(srcType) &&
                                PositionType(srcType, "0") is INamedTypeSymbol{TypeKind: TypeKind.Delegate} {
                                let srcPositions = HashSet[string](System.StringComparer.Ordinal)
                                if this.EffectiveDeclaredPositions(flow, unreducedSrc, compilation) is {} srcDecl {
                                    srcPositions.UnionWith(srcDecl)
                                }
                                if flow.TryGetInferred(unreducedSrc, out var srcInf) {
                                    srcPositions.UnionWith(srcInf.Nullable)
                                }
                                CollectAnnotatedPositions(srcType, "", srcPositions)
                                for pos in promotedElemPositions {
                                    let nestedPos = JoinPosition("0", pos)
                                    if srcPositions.Contains(nestedPos) {
                                        continue
                                    }
                                    if DelegatePositionIsCompatible(
                                        destType,
                                        nestedPos,
                                        srcIsNullable: false,
                                        destIsNullable: true,
                                        isMethodGroup: false
                                    ) {
                                        continue
                                    }
                                    let srcFixed = IsFrozenDelegatePosition(frozen, unreducedSrc, nestedPos) ||
                                        !SymbolEqualityComparer.Default.Equals(
                                            unreducedSrc.ContainingAssembly,
                                            compilation.Assembly
                                        ) ||
                                        NullabilityImportAdapter.IsDeclaredNonNull(PositionType(srcType, nestedPos))
                                    if srcFixed {
                                        conflicts.Add(pos)
                                    }
                                }
                            }
                        }
                    }
                }
                if conflicts.Count > 0 &&
                    SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) {
                    let destKey ISymbol? = SignatureKey(flow, destSym, compilation)
                    let reason = "mixed fixed non-null and nullable delegate elements across callers"
                    for pos in conflicts {
                        let nestedPos = JoinPosition("0", pos)
                        if AddFrozenDelegatePosition(frozen, destSym, nestedPos, reason) {
                            foundConflict = true
                        }
                        if destKey != nil && AddFrozenDelegatePosition(frozen, destKey, nestedPos, reason) {
                            foundConflict = true
                        }
                    }
                }
            }
            return foundConflict
        }

        private func FindDelegateElementLeafConflicts(
            element ExpressionSyntax,
            elemType INamedTypeSymbol,
            promotedPositions HashSet[string],
            model SemanticModel,
            flow ObliviousContainerFlow,
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation,
            conflicts HashSet[string]
        ) {
            let leaves = List[ExpressionSyntax]()
            this.CollectDelegateValueLeaves(element, model, leaves)
            for leaf in leaves {
                if leaf is AnonymousFunctionExpressionSyntax || this.IsNullPreservingElementExpression(leaf, model) {
                    continue
                }
                let convOp IMethodSymbol? = this.UserDefinedConversionOperator(leaf, model)
                let srcSym ISymbol? = if convOp != nil { convOp } else { ArgumentStorageSymbol(leaf, model) }
                let isMethodGroup = convOp == nil &&
                    !(leaf is InvocationExpressionSyntax || leaf is BaseObjectCreationExpressionSyntax) &&
                    (srcSym is IMethodSymbol || model.GetOperation(leaf) is IMethodReferenceOperation)
                let unreducedSrc ISymbol? = if srcSym != nil { UnreducedDefinition(srcSym) } else { nil }
                let rawSrcPositions = this.ConvertedObliviousPositionsOf(leaf, model, flow)
                let leafType ITypeSymbol? = if convOp != nil {
                    TranslationContext.GetRawCSharpReturnType(convOp, RawRoslynTypeReason.PrePassAnalysis)
                } else {
                    StoredValueType(leaf, model)
                }
                let srcPositions = if rawSrcPositions != nil {
                    this.ProjectReturnPositionsToTarget(leafType, elemType, rawSrcPositions, compilation)
                } else {
                    nil
                }
                let methodGroupSymbol IMethodSymbol? = if isMethodGroup {
                    (srcSym as IMethodSymbol) ?? (model.GetOperation(leaf) as IMethodReferenceOperation)?.Method
                } else {
                    nil
                }
                for pos in promotedPositions {
                    if methodGroupSymbol != nil &&
                        !this.MethodGroupParametersAcceptPromotedPosition(
                            methodGroupSymbol,
                            elemType,
                            pos,
                            flow,
                            compilation
                        ) {
                        conflicts.Add(pos)
                        continue
                    }
                    if srcPositions != nil && srcPositions.Nullable.Contains(pos) {
                        continue
                    }
                    if DelegatePositionIsCompatible(
                        elemType,
                        pos,
                        srcIsNullable: false,
                        destIsNullable: true,
                        isMethodGroup: isMethodGroup
                    ) {
                        continue
                    }
                    let leafIsFixedAtPos = isMethodGroup ||
                        (
                            unreducedSrc != nil &&
                                (
                                    IsFrozenDelegatePosition(frozen, unreducedSrc, pos) ||
                                        !SymbolEqualityComparer.Default.Equals(
                                            unreducedSrc.ContainingAssembly,
                                            compilation.Assembly
                                        ) ||
                                        (
                                            StorageType(unreducedSrc) is {} unreducedType &&
                                                NullabilityImportAdapter.IsDeclaredNonNull(
                                                    PositionType(unreducedType, pos)
                                                )
                                        )
                                )
                        )
                    if leafIsFixedAtPos {
                        conflicts.Add(pos)
                    }
                }
            }
        }

        private func FindNestedDelegateElementConflicts(
            elemType INamedTypeSymbol,
            elements List[ExpressionSyntax],
            model SemanticModel,
            flow ObliviousContainerFlow,
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) HashSet[string] {
            let promotedPositions = HashSet[string](System.StringComparer.Ordinal)
            for element in elements {
                if this.ConvertedObliviousPositionsOf(element, model, flow) is {} elemPos {
                    let elemTypeActual ITypeSymbol? = if this.UserDefinedConversionOperator(element, model) is {} op {
                        TranslationContext.GetRawCSharpReturnType(op, RawRoslynTypeReason.PrePassAnalysis)
                    } else {
                        StoredValueType(element, model)
                    }
                    let projected = this.ProjectReturnPositionsToTarget(elemTypeActual, elemType, elemPos, compilation)
                    for pos in projected.Nullable {
                        if pos != "" && DelegatePositionVariance(elemType, pos) != VarianceKind.In {
                            promotedPositions.Add(pos)
                        }
                    }
                }
            }
            let conflicts = HashSet[string](System.StringComparer.Ordinal)
            if promotedPositions.Count == 0 {
                return conflicts
            }
            for element in elements {
                this.FindDelegateElementLeafConflicts(
                    element,
                    elemType,
                    promotedPositions,
                    model,
                    flow,
                    frozen,
                    compilation,
                    conflicts
                )
            }
            return conflicts
        }

        private func RecordUnsupportedNestedDelegateContainerDiagnostics(
            flow ObliviousContainerFlow,
            nestedDelegateLiterals List[
                (
                    Site ExpressionSyntax,
                    ElementType INamedTypeSymbol,
                    Elements List[ExpressionSyntax],
                    Model SemanticModel
                )
            ],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) {
            let reported = HashSet[(Tree SyntaxTree, Start int32, Length int32)]()
            let literalSites = HashSet[ExpressionSyntax]()
            for (site, elemType, elements, model) in nestedDelegateLiterals {
                literalSites.Add(site)
                if elements.Count <= 1 {
                    continue
                }
                let conflicts = this.FindNestedDelegateElementConflicts(
                    elemType,
                    elements,
                    model,
                    flow,
                    frozen,
                    compilation
                )
                if conflicts.Count == 0 {
                    continue
                }
                let message = "Cannot promote nested oblivious delegate element '${elemType.ToDisplayString()}' in container (mixed fixed non-null and nullable delegate elements)."
                let location = site.GetLocation()
                let tree = site.SyntaxTree
                if reported.Add((tree, location.SourceSpan.Start, location.SourceSpan.Length)) {
                    flow.UnsupportedDiagnostics.Add((tree, location, message))
                }
            }
            for edge in edges {
                if (edge.Kind != 0 && edge.Kind != 1) || edge.Destination == nil {
                    continue
                }
                let destSym = UnreducedDefinition(edge.Destination!!)
                let destType ITypeSymbol? = StorageType(destSym)
                if destType == nil ||
                    !this.IsDelegateElementContainer(destType) ||
                    PositionType(destType, "0") is not INamedTypeSymbol{TypeKind: TypeKind.Delegate} destElemType {
                    continue
                }
                let rawSrcPositions = this.ConvertedObliviousPositionsOf(edge.Value, edge.Model, flow)
                if rawSrcPositions == nil || rawSrcPositions.Nullable.Count == 0 {
                    continue
                }
                let valueType ITypeSymbol? = if this.UserDefinedConversionOperator(edge.Value, edge.Model) is {} op {
                    TranslationContext.GetRawCSharpReturnType(op, RawRoslynTypeReason.PrePassAnalysis)
                } else {
                    StoredValueType(edge.Value, edge.Model)
                }
                let elemSrcPositions = HashSet[string](System.StringComparer.Ordinal)
                if edge.Prefix == "0" {
                    let projected = this.ProjectReturnPositionsToTarget(
                        valueType,
                        destElemType,
                        rawSrcPositions,
                        compilation
                    )
                    elemSrcPositions.UnionWith(projected.Nullable)
                } else if edge.Prefix == "" {
                    let projected = this.ProjectReturnPositionsToTarget(
                        valueType,
                        destType,
                        rawSrcPositions,
                        compilation
                    )
                    SubtreeInto(projected.Nullable, "0", elemSrcPositions)
                }
                if elemSrcPositions.Count == 0 {
                    continue
                }
                let destEffective = HashSet[string](System.StringComparer.Ordinal)
                if this.EffectiveDeclaredPositions(flow, destSym, compilation) is {} declared {
                    destEffective.UnionWith(declared)
                }
                if flow.TryGetInferred(destSym, out var inferredDest) {
                    destEffective.UnionWith(inferredDest.Nullable)
                }
                CollectAnnotatedPositions(destType, "", destEffective)
                let destElemEffective = HashSet[string](System.StringComparer.Ordinal)
                SubtreeInto(destEffective, "0", destElemEffective)
                let isStoredContainerEdge = edge.Prefix == "" && !literalSites.Contains(Unparenthesize(edge.Value))
                var uncoveredPos string? = nil
                for pos in elemSrcPositions {
                    let compatible = if isStoredContainerEdge {
                        DelegatePositionIsCompatible(
                            destType,
                            JoinPosition("0", pos),
                            srcIsNullable: true,
                            destIsNullable: false,
                            isMethodGroup: false
                        )
                    } else {
                        DelegatePositionIsCompatible(
                            destElemType,
                            pos,
                            srcIsNullable: true,
                            destIsNullable: false,
                            isMethodGroup: false
                        )
                    }
                    if pos != "" &&
                        !destElemEffective.Contains(pos) &&
                        IsReferencePosition(destElemType, pos) &&
                        !compatible {
                        uncoveredPos = pos
                        break
                    }
                }
                if uncoveredPos == nil {
                    continue
                }
                let nestedPos = JoinPosition("0", uncoveredPos)
                let destKey ISymbol? = if SymbolEqualityComparer.Default.Equals(
                    destSym.ContainingAssembly,
                    compilation.Assembly
                ) {
                    SignatureKey(flow, destSym, compilation)
                } else {
                    nil
                }
                let reason = TryGetFrozenDelegateReason(frozen, destSym, destKey, nestedPos) ??
                    if !SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) {
                        if this.TryResolveDependencySymbol(compilation, destSym, out var dep, out _) {
                            "upstream oblivious declaration in '${dep!!.AssemblyName}' cannot be rewritten by downstream callers"
                        } else {
                            "unmodifiable member '${destSym.ToDisplayString()}'"
                        }
                    } else {
                        "signature group contains an unmodifiable member"
                    }
                let message = "Cannot promote nested oblivious delegate element '${destElemType.ToDisplayString()}' in container '${destSym.Name}' ($reason)."
                let location = edge.Value.GetLocation()
                let tree = edge.Value.SyntaxTree
                if reported.Add((tree, location.SourceSpan.Start, location.SourceSpan.Length)) {
                    flow.UnsupportedDiagnostics.Add((tree, location, message))
                }
            }
        }

        private func RecordUnsupportedDelegateDiagnostics(
            flow ObliviousContainerFlow,
            delegateEdges List[(Destination ISymbol, Value ExpressionSyntax, Model SemanticModel)],
            assignedLocals HashSet[ISymbol],
            frozen Dictionary[ISymbol, Dictionary[string, string]],
            compilation Compilation
        ) {
            let delegateEdgesByDest = Dictionary[ISymbol, List[(Value ExpressionSyntax, Model SemanticModel)]](
                SymbolEqualityComparer.Default
            )
            for (dest, value, model) in delegateEdges {
                let key = UnreducedDefinition(dest)
                if !delegateEdgesByDest.TryGetValue(key, out var list) {
                    list = List[(Value ExpressionSyntax, Model SemanticModel)]()
                    delegateEdgesByDest.Add(key, list)
                }
                list.Add((value, model))
            }
            let reported = HashSet[(Tree SyntaxTree, Start int32, Length int32, Message string)]()
            for (dest, value, model) in delegateEdges {
                let destSym = UnreducedDefinition(dest)
                let destType ITypeSymbol? = StorageType(destSym)
                if destType == nil || destType.TypeKind != TypeKind.Delegate {
                    continue
                }
                let destEffective = HashSet[string](System.StringComparer.Ordinal)
                if this.EffectiveDeclaredPositions(flow, destSym, compilation) is {} declared {
                    destEffective.UnionWith(declared)
                }
                if flow.TryGetInferred(destSym, out var inferredDest) {
                    destEffective.UnionWith(inferredDest.Nullable)
                }
                CollectAnnotatedPositions(destType, "", destEffective)
                var uncoveredPos string? = nil
                let rawSrcPositions = this.ConvertedObliviousPositionsOf(value, model, flow)
                if rawSrcPositions != nil && rawSrcPositions.Nullable.Count > 0 {
                    let valueType ITypeSymbol? = if this.UserDefinedConversionOperator(value, model) is {} op {
                        TranslationContext.GetRawCSharpReturnType(op, RawRoslynTypeReason.PrePassAnalysis)
                    } else {
                        StoredValueType(value, model)
                    }
                    let srcPositions = this.ProjectReturnPositionsToTarget(
                        valueType,
                        destType,
                        rawSrcPositions,
                        compilation
                    )
                    for pos in srcPositions.Nullable {
                        if pos != "" &&
                            !destEffective.Contains(pos) &&
                            IsReferencePosition(destType, pos) &&
                            !DelegatePositionIsCompatible(
                                destType,
                                pos,
                                srcIsNullable: true,
                                destIsNullable: false,
                                isMethodGroup: false
                            ) {
                            if DelegateReturnPositionIsDirectCovariant(destType, pos) &&
                                destType is INamedTypeSymbol namedDest &&
                                this.ReadOnlyMethodGroupLocalSatisfiesNotNullIfNotNull(
                                    value,
                                    model,
                                    namedDest,
                                    destEffective,
                                    destSym,
                                    flow,
                                    assignedLocals,
                                    compilation
                                ) {
                                continue
                            }
                            uncoveredPos = pos
                            break
                        }
                    }
                }
                if uncoveredPos == nil &&
                    destType is INamedTypeSymbol namedDestForProvenance &&
                    DirectDelegateReturnPosition(namedDestForProvenance) is {} directReturnPos &&
                    !destEffective.Contains(directReturnPos) &&
                    IsReferencePosition(destType, directReturnPos) {
                    let reaching = List[(Expr ExpressionSyntax, Method IMethodSymbol, Model SemanticModel)]()
                    let visitedSymbols = HashSet[ISymbol](SymbolEqualityComparer.Default)
                    this.CollectReachingNotNullIfNotNullMethodGroups(
                        value,
                        model,
                        delegateEdgesByDest,
                        compilation,
                        visitedSymbols,
                        reaching
                    )
                    for (mgExpr, mgMethod, mgModel) in reaching {
                        if !this.MethodGroupNotNullIfNotNullSatisfied(
                            mgExpr,
                            mgMethod,
                            namedDestForProvenance,
                            mgModel,
                            flow,
                            destEffective,
                            destSym
                        ) {
                            uncoveredPos = directReturnPos
                            break
                        }
                    }
                }
                if uncoveredPos == nil {
                    continue
                }
                if Unparenthesize(value) is AnonymousFunctionExpressionSyntax directLambda &&
                    !directLambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword) &&
                    DelegateReturnPositionIsDirectCovariant(destType, uncoveredPos) &&
                    !LambdaResults(directLambda).Any(
                        (r ExpressionSyntax) -> this.IsNullPreservingElementExpression(r, model)
                    ) {
                    continue
                }
                let destKey ISymbol? = if SymbolEqualityComparer.Default.Equals(
                    destSym.ContainingAssembly,
                    compilation.Assembly
                ) {
                    SignatureKey(flow, destSym, compilation)
                } else {
                    nil
                }
                let reason = TryGetFrozenDelegateReason(frozen, destSym, destKey, uncoveredPos) ??
                    if !SymbolEqualityComparer.Default.Equals(destSym.ContainingAssembly, compilation.Assembly) {
                        if this.TryResolveDependencySymbol(compilation, destSym, out var dep, out _) {
                            "upstream oblivious declaration in '${dep!!.AssemblyName}' cannot be rewritten by downstream callers"
                        } else {
                            "unmodifiable member '${destSym.ToDisplayString()}'"
                        }
                    } else {
                        "signature group contains an unmodifiable member"
                    }
                let isUpstream = !SymbolEqualityComparer.Default.Equals(
                    destSym.ContainingAssembly,
                    compilation.Assembly
                ) &&
                    this.TryResolveDependencySymbol(compilation, destSym, out _, out _)
                let kindLabel = if destSym is IEventSymbol {
                    if isUpstream {
                        "upstream oblivious event '${destSym.Name}'"
                    } else {
                        "oblivious event '${destSym.Name}'"
                    }
                } else if destSym is IParameterSymbol {
                    if isUpstream {
                        "upstream oblivious delegate parameter '${destSym.Name}'"
                    } else {
                        "oblivious delegate parameter '${destSym.Name}'"
                    }
                } else {
                    "oblivious delegate storage '${destSym.Name}'"
                }
                let message = "Cannot promote $kindLabel to accept nullable delegate return ($reason)."
                let location = value.GetLocation()
                let tree = value.SyntaxTree
                if reported.Add((tree, location.SourceSpan.Start, location.SourceSpan.Length, message)) {
                    flow.UnsupportedDiagnostics.Add((tree, location, message))
                }
            }
        }

        // Whether [`value`](paramref) reads a never-reassigned local initialized from a
        // method group whose `[return: NotNullIfNotNull]` contract guarantees a non-null
        // return when invoked through [`targetDelegate`](paramref).
        private func ReadOnlyMethodGroupLocalSatisfiesNotNullIfNotNull(
            value ExpressionSyntax,
            model SemanticModel,
            targetDelegate INamedTypeSymbol,
            destPositions HashSet[string],
            destSymbol ISymbol?,
            flow ObliviousContainerFlow,
            assignedLocals HashSet[ISymbol]?,
            compilation Compilation
        ) bool {
            if !this.TryResolveReadOnlyMethodGroupLocal(
                value,
                model,
                assignedLocals,
                compilation,
                out var initExpr,
                out var method,
                out var initModel
            ) {
                return false
            }
            if !this.MethodGroupNotNullIfNotNullSatisfied(
                initExpr!!,
                method!!,
                targetDelegate,
                initModel!!,
                flow,
                destPositions,
                destSymbol
            ) {
                return false
            }
            if Unparenthesize(value) is IdentifierNameSyntax identifier &&
                model.GetSymbolInfo(identifier).Symbol is ILocalSymbol local &&
                TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol localNamed &&
                localNamed.TypeKind == TypeKind.Delegate &&
                localNamed.DelegateInvokeMethod is {} localInvoke &&
                this.LocalDelegateReturnIsEmittedNullable(
                    local,
                    localNamed,
                    localInvoke,
                    method!!,
                    initModel!!,
                    flow,
                    compilation
                ) {
                if !this.DelegateTypeAllowsUnsafeAsBridge(localNamed, targetDelegate, compilation) ||
                    this.IsWithinExpressionTreeLambda(value, model) ||
                    compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") == nil {
                    return false
                }
            }
            return true
        }

        private func IsWithinExpressionTreeLambda(node SyntaxNode, model SemanticModel) bool -> node
            .AncestorsAndSelf()
            .OfType[AnonymousFunctionExpressionSyntax]()
            .Any(
                (lambda AnonymousFunctionExpressionSyntax) -> TranslationContext.GetRawCSharpConvertedType(
                    model,
                    lambda,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol converted &&
                    converted.IsGenericType &&
                    converted.OriginalDefinition.MetadataName == "Expression`1" &&
                    converted.ContainingNamespace?.ToDisplayString() == "System.Linq.Expressions" &&
                    converted.TypeArguments.Length == 1 &&
                    converted.TypeArguments[0].TypeKind == TypeKind.Delegate
            )

        private func IsPlainLocalDelegateExpression(expr GExpression?) bool {
            var current = expr
            while true {
                if current is ParenthesizedExpression paren {
                    current = paren.Inner
                    continue
                }
                if current is NonNullAssertionExpression nonNull {
                    current = nonNull.Operand
                    continue
                }
                break
            }
            return current is IdentifierExpression
        }

        private func DelegateTypeAllowsUnsafeAsBridge(
            source INamedTypeSymbol,
            target INamedTypeSymbol,
            compilation Compilation
        ) bool {
            if !SymbolEqualityComparer.Default.Equals(source.OriginalDefinition, target.OriginalDefinition) {
                return false
            }
            if compilation is not CSharpCompilation csharpComp {
                return SymbolEqualityComparer.Default.Equals(source, target)
            }
            let conversion = csharpComp.ClassifyConversion(source, target)
            return conversion.IsImplicit && (conversion.IsIdentity || conversion.IsReference)
        }

        private func LocalDelegateReturnIsEmittedNullable(
            local ILocalSymbol,
            localNamed INamedTypeSymbol,
            localInvoke IMethodSymbol,
            method IMethodSymbol,
            initModel SemanticModel,
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            return NullabilityImportAdapter.IsDeclaredNullable(
                TranslationContext.GetRawCSharpReturnType(localInvoke, RawRoslynTypeReason.PrePassAnalysis)
            ) ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                ) ||
                this.EmittedTopLevelIsNullable(method, initModel.Compilation) ||
                (
                    DirectDelegateReturnPosition(localNamed) is {} localRetPos &&
                        (
                            this.EffectiveDeclaredPositions(flow, local, compilation)?.Contains(localRetPos) == true ||
                                (
                                    flow.TryGetInferred(local.OriginalDefinition, out var localInferred) &&
                                        localInferred.Nullable.Contains(localRetPos)
                                )
                        )
                )
        }

        private func TryResolveReadOnlyMethodGroupLocal(
            value ExpressionSyntax,
            model SemanticModel,
            assignedLocals HashSet[ISymbol]?,
            compilation Compilation,
            out methodGroupExpr ExpressionSyntax?,
            out method IMethodSymbol?,
            out methodGroupModel SemanticModel?
        ) bool {
            methodGroupExpr = nil
            method = nil
            methodGroupModel = nil
            if compilation is not CSharpCompilation csharpCompilation {
                return false
            }
            let visited = HashSet[ISymbol](SymbolEqualityComparer.Default)
            var currentExpr ExpressionSyntax? = Unparenthesize(value)
            var currentModel = model
            while currentExpr is IdentifierNameSyntax identifier &&
                currentModel.GetSymbolInfo(identifier).Symbol is ILocalSymbol local {
                if !visited.Add(local) ||
                    local.RefKind != RefKind.None ||
                    (assignedLocals != nil && assignedLocals.Contains(local)) ||
                    local.DeclaringSyntaxReferences.Length != 1 ||
                    local.DeclaringSyntaxReferences[0].GetSyntax() is not VariableDeclaratorSyntax declarator ||
                    declarator.Initializer?.Value is not{} initValue {
                    return false
                }
                let initModel = this.context.GetOwnedSemanticModel(declarator.SyntaxTree, csharpCompilation)
                let scope_ = this.GetNullabilityScope(local) ?? declarator.SyntaxTree.GetRoot()
                for node in scope_.DescendantNodes() {
                    if CSharpToGSharpTranslator.SyntaxNodeWritesSymbol(node, local, initModel) {
                        return false
                    }
                }
                let initUnwrapped ExpressionSyntax? = Unparenthesize(initValue)
                if initUnwrapped == nil {
                    return false
                }
                if initUnwrapped is IdentifierNameSyntax nextId &&
                    initModel.GetSymbolInfo(nextId).Symbol is ILocalSymbol {
                    currentExpr = initUnwrapped
                    currentModel = initModel
                    continue
                }
                if initUnwrapped is InvocationExpressionSyntax || initUnwrapped is BaseObjectCreationExpressionSyntax {
                    return false
                }
                let initSym ISymbol? = ArgumentStorageSymbol(initUnwrapped, initModel)
                let resolvedMethod IMethodSymbol? = if initSym is IMethodSymbol m {
                    m
                } else if initModel.GetOperation(initUnwrapped) is IMethodReferenceOperation methodRef {
                    methodRef.Method
                } else {
                    default(IMethodSymbol?)
                }
                if resolvedMethod == nil {
                    return false
                }
                methodGroupExpr = initUnwrapped
                method = resolvedMethod
                methodGroupModel = initModel
                return true
            }
            return false
        }

        // Emits a zero-copy, identity-preserving `Unsafe.As[TargetDelegate](local)`
        // when a read-only local initialized from a `[return: NotNullIfNotNull]`
        // method group has an emitted nullable return type (`(Type?) -> Type?`) and
        // flows into a delegate slot requiring a non-null return (`(Type) -> Type`).
        private func TryWrapReadOnlyNotNullIfNotNullDelegateLocal(
            value ExpressionSyntax?,
            translated GExpression?,
            targetType ITypeSymbol?,
            targetSymbol ISymbol?
        ) GExpression? {
            if value == nil ||
                !this.IsPlainLocalDelegateExpression(translated) ||
                targetType is not INamedTypeSymbol namedTarget ||
                namedTarget.TypeKind != TypeKind.Delegate ||
                namedTarget.DelegateInvokeMethod is not{} targetInvoke ||
                targetInvoke.ReturnsVoid ||
                !TranslationContext
                    .GetRawCSharpReturnType(targetInvoke, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpReturnType(targetInvoke, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return nil
            }
            if Unparenthesize(value) is not IdentifierNameSyntax identifier ||
                this.context.GetSymbolInfo(identifier).Symbol is not ILocalSymbol local ||
                TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not INamedTypeSymbol localNamed ||
                localNamed.TypeKind != TypeKind.Delegate ||
                localNamed.DelegateInvokeMethod is not{} localInvoke ||
                localInvoke.ReturnsVoid ||
                !TranslationContext
                    .GetRawCSharpReturnType(localInvoke, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType ||
                localInvoke.Parameters.Length != targetInvoke.Parameters.Length ||
                !this.DelegateTypeAllowsUnsafeAsBridge(localNamed, namedTarget, this.context.Compilation) {
                return nil
            }
            let flow = this.ObliviousContainerFlowState()
            let destEffective = HashSet[string](System.StringComparer.Ordinal)
            if targetSymbol != nil {
                let destSym = UnreducedDefinition(targetSymbol)
                if this.EffectiveDeclaredPositions(flow, destSym, this.context.Compilation) is {} declared {
                    destEffective.UnionWith(declared)
                }
                if flow.TryGetInferred(destSym, out var inferredDest) {
                    destEffective.UnionWith(inferredDest.Nullable)
                }
            }
            CollectAnnotatedPositions(namedTarget, "", destEffective)
            if DirectDelegateReturnPosition(namedTarget) is {} returnPos && destEffective.Contains(returnPos) {
                return nil
            }
            if !this.TryResolveReadOnlyMethodGroupLocal(
                value,
                this.context.SemanticModel,
                nil,
                this.context.Compilation,
                out var initExpr,
                out var method,
                out var initModel
            ) ||
                initExpr == nil ||
                method == nil ||
                initModel == nil {
                return nil
            }
            if !this.LocalDelegateReturnIsEmittedNullable(
                local,
                localNamed,
                localInvoke,
                method,
                initModel,
                flow,
                this.context.Compilation
            ) {
                return nil
            }
            if !this.MethodGroupNotNullIfNotNullSatisfied(
                initExpr,
                method,
                namedTarget,
                initModel,
                flow,
                destEffective,
                targetSymbol
            ) {
                return nil
            }
            if this.IsWithinExpressionTreeLambda(value, this.context.SemanticModel) {
                let loc = value.GetLocation()
                let alreadyReported = flow.UnsupportedDiagnostics.Any(
                    (entry(Tree SyntaxTree, Location Location, Message string)) -> entry.Tree == value.SyntaxTree &&
                        entry.Location.SourceSpan == loc.SourceSpan
                )
                if !alreadyReported {
                    this.context.ReportUnsupported(
                        value,
                        "Cannot narrow nullable delegate return for '${local.Name}' inside an expression tree."
                    )
                }
                return nil
            }
            let unsafeType INamedTypeSymbol? = this
                .context
                .Compilation
                .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
            if unsafeType == nil {
                let loc = value.GetLocation()
                let alreadyReported = flow.UnsupportedDiagnostics.Any(
                    (entry(Tree SyntaxTree, Location Location, Message string)) -> entry.Tree == value.SyntaxTree &&
                        entry.Location.SourceSpan == loc.SourceSpan
                )
                if !alreadyReported {
                    this.context.ReportUnsupported(
                        value,
                        "Cannot narrow nullable delegate return for '${local.Name}' without System.Runtime.CompilerServices.Unsafe."
                    )
                }
                return nil
            }
            var targetGType GTypeReference? = this.typeMapper.Map(
                NullabilityImportAdapter.WithDeclaredNonNull(namedTarget),
                this.context,
                value.GetLocation()
            )
            if targetGType == nil {
                return nil
            }
            if targetSymbol != nil {
                targetGType = this.PromoteObliviousContainerStorage(targetGType, targetSymbol)
                if targetGType is ArrowTypeReference arrow {
                    let unreducedTarget = UnreducedDefinition(targetSymbol)
                    let invokedWithNull HashSet[int32] = if unreducedTarget is IParameterSymbol tp &&
                        SymbolEqualityComparer.Default.Equals(
                            tp.ContainingAssembly,
                            this.context.Compilation.Assembly
                        ) {
                        this.DelegateParameterInvokedWithNullPositions(tp, this.context.Compilation)
                    } else if !SymbolEqualityComparer.Default.Equals(
                        unreducedTarget.ContainingAssembly,
                        this.context.Compilation.Assembly
                    ) &&
                        this.TryResolveDependencySymbol(
                            this.context.Compilation,
                            unreducedTarget,
                            out var depComp,
                            out var depSym
                        ) &&
                        depSym is IParameterSymbol depParam {
                        this.DelegateParameterInvokedWithNullPositions(depParam, depComp!!)
                    } else {
                        HashSet[int32]()
                    }
                    let parameterTypes = List[GTypeReference](arrow.ParameterTypes.Count)
                    var paramsChanged = false
                    for var i = 0; i < arrow.ParameterTypes.Count && i < targetInvoke.Parameters.Length; i++ {
                        var paramGType = arrow.ParameterTypes[i]
                        let invokeParam = targetInvoke.Parameters[i]
                        if !paramGType.IsNullable &&
                            TranslationContext
                                .GetRawCSharpParameterType(invokeParam, RawRoslynTypeReason.PrePassAnalysis)
                                .IsReferenceType &&
                            (
                                invokedWithNull.Contains(i) ||
                                    ParameterCarriesAllowNullAttribute(invokeParam) ||
                                    this.EmittedTopLevelIsNullable(invokeParam, this.context.Compilation)
                            ) {
                            paramGType = MakeNullable(paramGType)!!
                            paramsChanged = true
                        }
                        parameterTypes.Add(paramGType)
                    }
                    if paramsChanged || arrow.IsNullable {
                        targetGType = ArrowTypeReference(parameterTypes, arrow.ReturnTypes, arrow.IsAsync){
                            IsNullable = false
                        }
                    }
                }
            }
            if targetGType!!.IsNullable {
                targetGType = CSharpTypeMapper.WithNullable(targetGType, false)
            }
            return InvocationExpression(
                MemberAccessExpression(this.StaticQualifierReceiver(unsafeType, value.GetLocation()), "As"),
                []GExpression{translated!!},
                []GTypeReference{targetGType!!}
            )
        }

        private func CollectReachingNotNullIfNotNullMethodGroups(
            value ExpressionSyntax,
            model SemanticModel,
            delegateEdgesByDest Dictionary[ISymbol, List[(Value ExpressionSyntax, Model SemanticModel)]],
            compilation Compilation,
            visitedSymbols HashSet[ISymbol],
            results List[(Expr ExpressionSyntax, Method IMethodSymbol, Model SemanticModel)]
        ) {
            let leaves = List[ExpressionSyntax]()
            this.CollectDelegateValueLeaves(value, model, leaves)
            for leaf in leaves {
                let unwrapped ExpressionSyntax? = Unparenthesize(leaf)
                if unwrapped == nil || unwrapped is AnonymousFunctionExpressionSyntax {
                    continue
                }
                if unwrapped is BaseObjectCreationExpressionSyntax delegateCtor {
                    if let argList = delegateCtor.ArgumentList &&
                        argList.Arguments.Count == 1 &&
                        model.GetOperation(delegateCtor) is IDelegateCreationOperation {
                        this.CollectReachingNotNullIfNotNullMethodGroups(
                            argList.Arguments[0].Expression,
                            model,
                            delegateEdgesByDest,
                            compilation,
                            visitedSymbols,
                            results
                        )
                    }
                    continue
                }
                if unwrapped is InvocationExpressionSyntax invocation {
                    if model.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod {
                        let unreducedInvoked = UnreducedDefinition(invokedMethod)
                        if visitedSymbols.Add(unreducedInvoked) &&
                            delegateEdgesByDest.TryGetValue(unreducedInvoked, out var invokedEdges) {
                            for (edgeValue, edgeModel) in invokedEdges {
                                this.CollectReachingNotNullIfNotNullMethodGroups(
                                    edgeValue,
                                    edgeModel,
                                    delegateEdgesByDest,
                                    compilation,
                                    visitedSymbols,
                                    results
                                )
                            }
                        }
                    }
                    continue
                }
                let sym ISymbol? = ArgumentStorageSymbol(unwrapped, model)
                let method IMethodSymbol? = if sym is IMethodSymbol m {
                    m
                } else if model.GetOperation(unwrapped) is IMethodReferenceOperation methodRef {
                    methodRef.Method
                } else {
                    default(IMethodSymbol?)
                }
                if method != nil {
                    if ConditionalNotNullPostcondition.NamedParameters(method).Count > 0 &&
                        (
                            (
                                TranslationContext
                                    .GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                                    .IsReferenceType &&
                                    NullabilityImportAdapter.IsDeclaredNullable(
                                        TranslationContext.GetRawCSharpReturnType(
                                            method,
                                            RawRoslynTypeReason.PrePassAnalysis
                                        )
                                    )
                            ) ||
                                this.EmittedTopLevelIsNullable(method, model.Compilation)
                        ) {
                        results.Add((unwrapped, method, model))
                    }
                    continue
                }
                if sym == nil {
                    continue
                }
                let unreduced = UnreducedDefinition(sym)
                if !visitedSymbols.Add(unreduced) {
                    continue
                }
                if unreduced is ILocalSymbol local &&
                    local.DeclaringSyntaxReferences.Length == 1 &&
                    local.DeclaringSyntaxReferences[0].GetSyntax() is VariableDeclaratorSyntax declarator &&
                    declarator.Initializer?.Value is {} initValue &&
                    compilation is CSharpCompilation csharpCompilation {
                    let initModel = this.context.GetOwnedSemanticModel(declarator.SyntaxTree, csharpCompilation)
                    this.CollectReachingNotNullIfNotNullMethodGroups(
                        initValue,
                        initModel,
                        delegateEdgesByDest,
                        compilation,
                        visitedSymbols,
                        results
                    )
                }
                if delegateEdgesByDest.TryGetValue(unreduced, out var incoming) {
                    for (edgeValue, edgeModel) in incoming {
                        this.CollectReachingNotNullIfNotNullMethodGroups(
                            edgeValue,
                            edgeModel,
                            delegateEdgesByDest,
                            compilation,
                            visitedSymbols,
                            results
                        )
                    }
                }
            }
        }

        private func ReducedExtensionReceiverMayBeNull(
            receiverExpr ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            if ArgumentStorageSymbol(receiverExpr, model) is {} recvSym &&
                this.EmittedTopLevelIsNullable(recvSym, model.Compilation) {
                return true
            }
            if this.ObliviousPositionsOf(receiverExpr, model, flow) is {} recvFlow &&
                (recvFlow.Nullable.Contains("") || recvFlow.Platform.Contains("")) {
                return true
            }
            if model.Compilation is CSharpCompilation csharp {
                using let _ = this.context.UseSemanticModelFor(receiverExpr.SyntaxTree, csharp)
                if this.IsNullablePromotedValue(receiverExpr) ||
                    this.IsNullableArrayElementAccess(receiverExpr) ||
                    this.ReadsObliviousContainerStorageElement(receiverExpr) {
                    return true
                }
            }
            return false
        }

        // Whether `[return: NotNullIfNotNull(name)]` on [`method`](paramref) guarantees
        // a non-null return when invoked through [`targetDelegate`](paramref), checking
        // the effective emitted parameter contract including `[AllowNull]` (local,
        // dependency-resolved, or metadata) and promoted delegate parameter nullability.
        private func MethodGroupNotNullIfNotNullSatisfied(
            value ExpressionSyntax,
            method IMethodSymbol,
            targetDelegate INamedTypeSymbol,
            model SemanticModel,
            flow ObliviousContainerFlow,
            destPositions HashSet[string]? = nil,
            destSymbol ISymbol? = nil
        ) bool {
            let names = ConditionalNotNullPostcondition.NamedParameters(method)
            if names.Count == 0 || targetDelegate.DelegateInvokeMethod is not{} invoke {
                return false
            }
            let definition = (method.ReducedFrom ?? method).OriginalDefinition
            for name in names {
                var paramIndex = -1
                for var i = 0; i < definition.Parameters.Length; i++ {
                    if string.Equals(definition.Parameters[i].Name, name, System.StringComparison.Ordinal) {
                        paramIndex = i
                        break
                    }
                }
                if paramIndex < 0 {
                    continue
                }
                if method.ReducedFrom != nil && paramIndex == 0 {
                    if Unparenthesize(value) is MemberAccessExpressionSyntax memberAccess {
                        let receiverInfoType = TranslationContext.GetRawCSharpExpressionType(
                            model,
                            memberAccess.Expression,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if receiverInfoType is {} receiverType {
                            if receiverType.IsValueType &&
                                receiverType.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T {
                                return true
                            }
                            if receiverType.IsReferenceType &&
                                NullabilityImportAdapter.IsDeclaredNonNull(receiverType) &&
                                TranslationContext.IsFlowNonNull(model, memberAccess.Expression) &&
                                !this.ReducedExtensionReceiverMayBeNull(memberAccess.Expression, model, flow) {
                                return true
                            }
                        }
                    }
                    continue
                }
                let invokeIndex = if method.ReducedFrom != nil { paramIndex - 1 } else { paramIndex }
                if invokeIndex < 0 || invokeIndex >= invoke.Parameters.Length {
                    continue
                }
                let invokeParam = invoke.Parameters[invokeIndex]
                let invokeParamType = TranslationContext.GetRawCSharpParameterType(
                    invokeParam,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if this.DelegateParameterAcceptsNull(
                    invokeParam,
                    targetDelegate,
                    invokeIndex,
                    destPositions,
                    destSymbol,
                    flow,
                    model.Compilation
                ) {
                    continue
                }
                if (
                    invokeParamType.IsValueType &&
                        invokeParamType.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T
                ) ||
                    (
                        NullabilityImportAdapter.IsDeclaredNonNull(invokeParamType) &&
                            (
                                invokeParamType.IsReferenceType ||
                                    (invokeParamType is ITypeParameterSymbol tp && tp.HasNotNullConstraint)
                            )
                    ) {
                    return true
                }
            }
            return false
        }

        private func DelegateParameterAcceptsNull(
            invokeParam IParameterSymbol,
            targetDelegate INamedTypeSymbol,
            invokeIndex int32,
            destPositions HashSet[string]?,
            destSymbol ISymbol?,
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            if ParameterCarriesAllowNullAttribute(invokeParam) ||
                this.EmittedTopLevelIsNullable(invokeParam, compilation) ||
                this.EffectiveDeclaredPositions(flow, invokeParam, compilation)?.Contains("") == true {
                return true
            }
            if !SymbolEqualityComparer.Default.Equals(invokeParam.ContainingAssembly, compilation.Assembly) &&
                this.TryResolveDependencySymbol(compilation, invokeParam, out var dep, out var depParam) &&
                depParam != nil {
                if ParameterCarriesAllowNullAttribute(depParam) ||
                    ObliviousNullabilityAnalyzer.HasAllowNullWriteContract(depParam) ||
                    this.EmittedTopLevelIsNullable(depParam, dep!!) ||
                    DeclaredPositions(this.ObliviousContainerFlowStateFor(dep!!), depParam)?.Contains("") == true {
                    return true
                }
            }
            if destSymbol != nil &&
                TranslationContext
                    .GetRawCSharpParameterType(invokeParam, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType {
                let unreducedDest = UnreducedDefinition(destSymbol)
                if unreducedDest is IParameterSymbol destParam &&
                    SymbolEqualityComparer.Default.Equals(destParam.ContainingAssembly, compilation.Assembly) &&
                    this.DelegateParameterInvokedWithNullPositions(destParam, compilation).Contains(invokeIndex) {
                    return true
                }
                if !SymbolEqualityComparer.Default.Equals(unreducedDest.ContainingAssembly, compilation.Assembly) &&
                    this.TryResolveDependencySymbol(
                        compilation,
                        unreducedDest,
                        out var depDestComp,
                        out var depDestSym
                    ) &&
                    depDestSym is IParameterSymbol depDestParam &&
                    this.DelegateParameterInvokedWithNullPositions(depDestParam, depDestComp!!).Contains(invokeIndex) {
                    return true
                }
            }
            if destPositions != nil &&
                destPositions.Count > 0 &&
                targetDelegate.OriginalDefinition.DelegateInvokeMethod is {} invokeDef &&
                invokeIndex < invokeDef.Parameters.Length &&
                TranslationContext.GetRawCSharpParameterType(
                    invokeDef.Parameters[invokeIndex],
                    RawRoslynTypeReason.PrePassAnalysis
                ) is ITypeParameterSymbol paramTp {
                let flatParams = FlatTypeArguments(targetDelegate.OriginalDefinition)
                for var i = 0; i < flatParams.Count; i++ {
                    if SymbolEqualityComparer.Default.Equals(flatParams[i], paramTp) {
                        if destPositions.Contains(IndexPosition(i)) {
                            return true
                        }
                        break
                    }
                }
            }
            return false
        }

        // Whether a construction or a call with stated type arguments spells a nullable
        // position (PromoteObliviousContainerCreation, PromoteObliviousTypeArgument).
        private func SpellsNullablePosition(
            site ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            if site is BaseObjectCreationExpressionSyntax creation {
                return this.ObliviousCreationPositions(creation, model, flow) != nil
            }
            if model.GetOperation(site) is not IInvocationOperation operation ||
                !operation.TargetMethod.IsGenericMethod {
                return false
            }
            let bindings = TypeParameterMap()
            this.InferObliviousTypeArguments(
                site,
                operation.TargetMethod.OriginalDefinition.TypeParameters,
                operation.Arguments,
                true,
                model,
                flow,
                bindings
            )
            return bindings.Values.Any((positions ObliviousPositionSet) -> positions.Nullable.Count > 0)
        }

        // Gives source storage that a value reads as a whole the positions of the
        // storage of the same container shape that receives it. Each arm of a
        // conditional, switch or coalescing value is such a read.
        private func AddAliasedSourcePositions(
            flow ObliviousContainerFlow,
            value ExpressionSyntax,
            model SemanticModel,
            destinationType ITypeSymbol?,
            positions HashSet[string],
            compilation Compilation
        ) bool {
            var read ExpressionSyntax? = Unparenthesize(value)
            while read is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                read = Unparenthesize(suppression.Operand)
            }
            if read is ConditionalExpressionSyntax conditional {
                return this.AddAliasedSourcePositions(
                    flow,
                    conditional.WhenTrue,
                    model,
                    destinationType,
                    positions,
                    compilation
                ) |
                this.AddAliasedSourcePositions(
                    flow,
                    conditional.WhenFalse,
                    model,
                    destinationType,
                    positions,
                    compilation
                )
            }
            if read is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.AddAliasedSourcePositions(
                    flow,
                    coalesce.Left,
                    model,
                    destinationType,
                    positions,
                    compilation
                ) |
                this.AddAliasedSourcePositions(flow, coalesce.Right, model, destinationType, positions, compilation)
            }
            if read is SwitchExpressionSyntax switchExpression {
                var changed = false
                for arm in switchExpression.Arms {
                    changed |= this.AddAliasedSourcePositions(
                        flow,
                        arm.Expression,
                        model,
                        destinationType,
                        positions,
                        compilation
                    )
                }
                return changed
            }
            if read is TupleExpressionSyntax tuple {
                var tupleChanged = false
                for var i = 0; i < tuple.Arguments.Count; i++ {
                    let element = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(positions, TupleElementPosition(i), element)
                    element.Remove("")
                    if element.Count > 0 {
                        tupleChanged |= this.AddAliasedSourcePositions(
                            flow,
                            tuple.Arguments[i].Expression,
                            model,
                            TupleElementType(destinationType, i),
                            element,
                            compilation
                        )
                    }
                }
                return tupleChanged
            }
            if read != nil && IsElementLiteral(read) && ElementIsPositionZero(destinationType) {
                let element = HashSet[string](System.StringComparer.Ordinal)
                SubtreeInto(positions, "0", element)
                element.Remove("")
                if element.Count == 0 {
                    return false
                }
                let elementType ITypeSymbol? = PositionType(destinationType, "0")
                var literalChanged = false
                let initializer InitializerExpressionSyntax? = switch read {
                    case explicitArray is ArrayCreationExpressionSyntax: explicitArray.Initializer
                    case implicitArray is ImplicitArrayCreationExpressionSyntax: implicitArray.Initializer
                    case bare is InitializerExpressionSyntax: bare
                    default: default(InitializerExpressionSyntax?)
                }
                if initializer != nil {
                    for item in ArrayInitializerLeaves(initializer, destinationType) {
                        literalChanged |= this.AddAliasedSourcePositions(
                            flow,
                            item,
                            model,
                            elementType,
                            element,
                            compilation
                        )
                    }
                }
                if read is CollectionExpressionSyntax collection {
                    for item in collection.Elements {
                        if item is ExpressionElementSyntax expressionElement {
                            literalChanged |= this.AddAliasedSourcePositions(
                                flow,
                                expressionElement.Expression,
                                model,
                                elementType,
                                element,
                                compilation
                            )
                        } else if item is SpreadElementSyntax spread {
                            let spreadType ITypeSymbol? = StoredValueType(spread.Expression, model)
                            let spreadPositions = CollectionPositionsForElement(
                                spreadType,
                                elementType,
                                element,
                                compilation
                            )
                            if spreadPositions != nil {
                                literalChanged |= this.AddAliasedSourcePositions(
                                    flow,
                                    spread.Expression,
                                    model,
                                    spreadType,
                                    spreadPositions,
                                    compilation
                                )
                            }
                        }
                    }
                }
                return literalChanged
            }
            if !(
                read is IdentifierNameSyntax ||
                    read is DeclarationExpressionSyntax ||
                    read is MemberAccessExpressionSyntax ||
                    read is InvocationExpressionSyntax
            ) {
                return false
            }
            if read is InvocationExpressionSyntax call &&
                model.GetOperation(call) is IInvocationOperation operation &&
                operation.TargetMethod.IsGenericMethod &&
                MentionsTypeParameter(
                    TranslationContext.GetRawCSharpReturnType(
                        operation.TargetMethod.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                ) {
                let definition = operation.TargetMethod.OriginalDefinition
                let carried = ObliviousPositionSet()
                carried.Nullable.UnionWith(positions)
                let bindings = TypeParameterMap()
                this.SeedReceiverTypeArgumentBindings(call, operation.TargetMethod, model, flow, bindings)
                Unify(
                    TranslationContext.GetRawCSharpReturnType(definition, RawRoslynTypeReason.PrePassAnalysis),
                    TranslationContext.GetRawCSharpReturnType(
                        operation.TargetMethod,
                        RawRoslynTypeReason.PrePassAnalysis
                    ),
                    carried,
                    bindings
                )
                RefineMethodTypeArgumentBindings(operation.TargetMethod, bindings, flow: flow)
                if bindings.Count > 0 {
                    var callChanged = false
                    for argument in operation.Arguments {
                        let argumentParameter IParameterSymbol? = argument.Parameter
                        if argumentParameter == nil ||
                            argument.ArgumentKind == ArgumentKind.DefaultValue ||
                            !MentionsTypeParameter(
                                TranslationContext.GetRawCSharpParameterType(
                                    argumentParameter.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            ) {
                            continue
                        }
                        let argPositions = ObliviousPositionSet()
                        Substitute(
                            TranslationContext.GetRawCSharpParameterType(
                                argumentParameter.OriginalDefinition,
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            bindings,
                            "",
                            argPositions
                        )
                        argPositions.Nullable.Remove("")
                        if argPositions.Nullable.Count == 0 {
                            continue
                        }
                        if argument.ArgumentKind == ArgumentKind.ParamArray {
                            if TranslationContext.GetRawCSharpParameterType(
                                argumentParameter,
                                RawRoslynTypeReason.PrePassAnalysis
                            ) is IArrayTypeSymbol arrayParameter &&
                                argument.Value is IArrayCreationOperation{Initializer: {} paramInitializer} {
                                let element = HashSet[string](System.StringComparer.Ordinal)
                                SubtreeInto(argPositions.Nullable, "0", element)
                                element.Remove("")
                                if element.Count > 0 {
                                    for item in paramInitializer.ElementValues {
                                        if ArgumentValueSyntax(item) is {} elementValue &&
                                            IsWrittenIn(call, elementValue) {
                                            callChanged |= this.AddAliasedSourcePositions(
                                                flow,
                                                elementValue,
                                                model,
                                                arrayParameter.ElementType,
                                                element,
                                                compilation
                                            )
                                        }
                                    }
                                }
                            }
                            continue
                        }
                        if ArgumentValueSyntax(argument.Value) is {} argumentValue && IsWrittenIn(call, argumentValue) {
                            callChanged |= this.AddAliasedSourcePositions(
                                flow,
                                argumentValue,
                                model,
                                TranslationContext.GetRawCSharpParameterType(
                                    argumentParameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                argPositions.Nullable,
                                compilation
                            )
                        }
                    }
                    if callChanged {
                        return true
                    }
                }
            }
            let symbol ISymbol? = ArgumentStorageSymbol(read!!, model)
            if symbol == nil || (symbol is IMethodSymbol && !(read is InvocationExpressionSyntax)) {
                return false
            }
            let source = UnreducedDefinition(symbol)
            if !IsObliviousContainerStorageCandidate(source, compilation) ||
                !SameContainerShape(StorageType(source), destinationType) {
                return false
            }
            let key ISymbol? = SignatureKey(flow, source, compilation)
            if key == nil {
                return false
            }
            let carried = ObliviousPositionSet()
            carried.Nullable.UnionWith(positions)
            return AddDeclaredPositions(flow, key, StorageType(key), carried)
        }

        // Issue #6264: widens safe compilation-local (private/internal, non-exported,
        // non-overriding/non-implementing) helper return signatures and `where T : class`
        // constraints when a sink requires widened inner element nullability and all
        // callers and return expressions remain sound without copying or `!!`.
        private func PropagateCompilationLocalHelperWidening(
            flow ObliviousContainerFlow,
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            compilation Compilation,
            methodGroupConvertedMethods HashSet[ISymbol]
        ) bool {
            let candidates = Dictionary[IMethodSymbol, HashSet[string]](SymbolEqualityComparer.Default)
            let candidateOrder = List[IMethodSymbol]()
            var changed = false
            for edge in edges {
                if (edge.Kind != 0 && edge.Kind != 1) || edge.Prefix != "" || edge.Destination == nil {
                    continue
                }
                let dest = UnreducedDefinition(edge.Destination!!)
                let destType ITypeSymbol? = StorageType(dest)
                if destType == nil {
                    continue
                }
                let destNullable = HashSet[string](System.StringComparer.Ordinal)
                CollectAnnotatedPositions(destType, "", destNullable)
                if flow.TryGetDestinations(dest, out var directFlowPos) {
                    destNullable.UnionWith(directFlowPos)
                }
                if SignatureKey(flow, dest, compilation) is {} destKey &&
                    flow.TryGetDestinations(destKey, out var keyFlowPos) {
                    destNullable.UnionWith(keyFlowPos)
                }
                destNullable.Remove("")
                if destNullable.Count == 0 {
                    continue
                }
                let arms = List[ExpressionSyntax]()
                CollectSinkArms(edge.Value, arms)
                for arm in arms {
                    if arm is not InvocationExpressionSyntax call {
                        continue
                    }
                    let invokedMethod IMethodSymbol? = if edge.Model.GetOperation(call) is IInvocationOperation invOp {
                        invOp.TargetMethod
                    } else {
                        edge.Model.GetSymbolInfo(call).Symbol as IMethodSymbol
                    }
                    if invokedMethod == nil {
                        continue
                    }
                    let method = invokedMethod.OriginalDefinition
                    if method.IsGenericMethod {
                        // Also allow direct annotated-sink relaxation for safe private
                        // generic helpers (e.g. `KeepElement(arr)` -> `string?[]`) when
                        // all argument storage is strictly local to the caller.
                        let openReturn = TranslationContext.GetRawCSharpReturnType(
                            method,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        let boundReturn = TranslationContext.GetRawCSharpReturnType(
                            invokedMethod,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if MentionsTypeParameter(openReturn) {
                            let requiredForCall = MapSinkPositionsToSourceContainer(boundReturn, destType, destNullable)
                            if requiredForCall.Count > 0 &&
                                edge.Model.GetOperation(call) is IInvocationOperation genericInvOp {
                                let carried = ObliviousPositionSet()
                                carried.Nullable.UnionWith(requiredForCall)
                                let bindings = TypeParameterMap()
                                this.SeedReceiverTypeArgumentBindings(call, invokedMethod, edge.Model, flow, bindings)
                                Unify(openReturn, boundReturn, carried, bindings)
                                if this.GenericCallArgumentsAreAdaptable(
                                    call,
                                    genericInvOp,
                                    bindings,
                                    edge.Model,
                                    edges,
                                    flow,
                                    compilation
                                ) {
                                    let relaxed = this.TryRelaxPrivateHelperClassConstraints(
                                        flow,
                                        method,
                                        bindings,
                                        compilation,
                                        methodGroupConvertedMethods
                                    )
                                    RefineMethodTypeArgumentBindings(invokedMethod, bindings, flow: flow)
                                    if relaxed {
                                        changed = true
                                    }
                                    if bindings.Count > 0 {
                                        for argument in genericInvOp.Arguments {
                                            let argParam IParameterSymbol? = argument.Parameter
                                            if argParam == nil ||
                                                argument.ArgumentKind == ArgumentKind.DefaultValue ||
                                                !MentionsTypeParameter(
                                                    TranslationContext.GetRawCSharpParameterType(
                                                        argParam.OriginalDefinition,
                                                        RawRoslynTypeReason.PrePassAnalysis
                                                    )
                                                ) {
                                                continue
                                            }
                                            let argPositions = ObliviousPositionSet()
                                            Substitute(
                                                TranslationContext.GetRawCSharpParameterType(
                                                    argParam.OriginalDefinition,
                                                    RawRoslynTypeReason.PrePassAnalysis
                                                ),
                                                bindings,
                                                "",
                                                argPositions
                                            )
                                            argPositions.Nullable.Remove("")
                                            if argPositions.Nullable.Count > 0 &&
                                                ArgumentValueSyntax(argument.Value) is {} argExpr &&
                                                IsWrittenIn(call, argExpr) &&
                                                ArgumentStorageSymbol(argExpr, edge.Model) is ILocalSymbol argLocal &&
                                                !IsFrozenContainerPosition(flow.FrozenContainers, argLocal, "0") {
                                                changed |= AddDeclaredPositions(
                                                    flow,
                                                    argLocal,
                                                    StorageType(argLocal),
                                                    argPositions
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        continue
                    }
                    if !IsSafeCompilationLocalHelperMethod(method, compilation, flow, methodGroupConvertedMethods) {
                        continue
                    }
                    let retType ITypeSymbol? = StorageType(method)
                    if retType == nil {
                        continue
                    }
                    let required = MapSinkPositionsToSourceContainer(retType, destType, destNullable)
                    if required.Count == 0 {
                        continue
                    }
                    let filtered = HashSet[string](System.StringComparer.Ordinal)
                    let existing HashSet[string]? = if flow.TryGetDestinations(method, out var existingSet) {
                        existingSet
                    } else {
                        nil
                    }
                    for pos in required {
                        if (existing == nil || !existing.Contains(pos)) &&
                            IsPromotablePosition(retType, pos, includeOblivious: true) &&
                            !IsFrozenContainerPosition(flow.FrozenContainers, method, pos) {
                            filtered.Add(pos)
                        }
                    }
                    if filtered.Count == 0 {
                        continue
                    }
                    if !candidates.TryGetValue(method, out var bucket) {
                        bucket = HashSet[string](System.StringComparer.Ordinal)
                        candidates.Add(method, bucket)
                        candidateOrder.Add(method)
                    }
                    bucket.UnionWith(filtered)
                }
            }
            if candidateOrder.Count == 0 {
                return changed
            }
            let edgeByValue = Dictionary[
                ExpressionSyntax,
                List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)]
            ](System.Collections.Generic.ReferenceEqualityComparer.Instance)
            for edge in edges {
                if !edgeByValue.TryGetValue(edge.Value, out var list) {
                    list = List[
                        (Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)
                    ]()
                    edgeByValue.Add(edge.Value, list)
                }
                list.Add(edge)
            }
            for method in candidateOrder {
                let required = candidates[method]
                let retType ITypeSymbol? = StorageType(method)
                if retType == nil {
                    continue
                }
                if !this.AllCallersAcceptWidenedReturn(method, retType, required, edgeByValue, flow, compilation) {
                    continue
                }
                if !this.AllReturnsAdaptableToWidenedPositions(method, retType, required, edges, flow, compilation) {
                    continue
                }
                let toAdd = ObliviousPositionSet()
                toAdd.Nullable.UnionWith(required)
                if AddDeclaredPositions(flow, method, retType, toAdd) {
                    changed = true
                }
            }
            return changed
        }

        private func GenericCallArgumentsAreAdaptable(
            call InvocationExpressionSyntax,
            operation IInvocationOperation,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
            model SemanticModel,
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            for argument in operation.Arguments {
                let argParam IParameterSymbol? = argument.Parameter
                if argParam == nil || argument.ArgumentKind == ArgumentKind.DefaultValue {
                    continue
                }
                let openParamType = TranslationContext.GetRawCSharpParameterType(
                    argParam.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if !MentionsTypeParameter(openParamType) {
                    continue
                }
                let argPositions = ObliviousPositionSet()
                Substitute(openParamType, bindings, "", argPositions)
                argPositions.Nullable.Remove("")
                if argPositions.Nullable.Count == 0 {
                    continue
                }
                if ArgumentValueSyntax(argument.Value) is not{} argExpr || !IsWrittenIn(call, argExpr) {
                    return false
                }
                if ArgumentStorageSymbol(argExpr, model) is {} sym {
                    let unreduced = UnreducedDefinition(sym)
                    if unreduced is not ILocalSymbol ||
                        !SymbolEqualityComparer.Default.Equals(unreduced.ContainingAssembly, compilation.Assembly) ||
                        IsFrozenContainerPosition(flow.FrozenContainers, unreduced, "0") {
                        return false
                    }
                }
                let boundParamType = TranslationContext.GetRawCSharpParameterType(
                    argParam,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let visitedLocals = HashSet[ISymbol](SymbolEqualityComparer.Default)
                if !this.IsExpressionAdaptableToWidenedPositions(
                    argExpr,
                    model,
                    boundParamType,
                    argPositions.Nullable,
                    edges,
                    flow,
                    compilation,
                    visitedLocals
                ) {
                    return false
                }
            }
            return true
        }

        // Issue #6264: relaxes `where T : class` to `where T : class?` on a safe
        // compilation-local generic helper when a call site demands nullable `T`
        // and the helper body never dereferences or converts `T` as non-null.
        private func TryRelaxPrivateHelperClassConstraints(
            flow ObliviousContainerFlow,
            definition IMethodSymbol,
            bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
            compilation Compilation,
            methodGroupConvertedMethods HashSet[ISymbol]? = nil
        ) bool {
            if bindings.Count == 0 ||
                !IsSafeCompilationLocalHelperMethod(definition, compilation, flow, methodGroupConvertedMethods) {
                return false
            }
            var relaxed = false
            for entry in bindings {
                let tp = entry.Key.OriginalDefinition
                if !(entry.Value.Nullable.Contains("") || entry.Value.Platform.Contains("")) {
                    continue
                }
                if flow.IsRelaxedClassConstraint(tp) {
                    continue
                }
                if tp.TypeParameterKind != TypeParameterKind.Method ||
                    !SymbolEqualityComparer.Default.Equals(tp.DeclaringMethod?.OriginalDefinition, definition) {
                    continue
                }
                if !tp.HasReferenceTypeConstraint ||
                    NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNullable(tp) ||
                    tp.HasValueTypeConstraint ||
                    tp.HasUnmanagedTypeConstraint ||
                    tp.HasConstructorConstraint ||
                    tp.HasNotNullConstraint ||
                    !tp.ConstraintTypes.IsEmpty {
                    continue
                }
                var constrainedBySibling = false
                for sibling in definition.TypeParameters {
                    if SymbolEqualityComparer.Default.Equals(sibling.OriginalDefinition, tp) {
                        continue
                    }
                    for c in sibling.ConstraintTypes {
                        if MentionsSpecificTypeParameter(c, tp) {
                            constrainedBySibling = true
                            break
                        }
                    }
                    if constrainedBySibling {
                        break
                    }
                }
                if constrainedBySibling {
                    continue
                }
                if !this.IsTypeParameterNullSafeInMethodBody(definition, tp, compilation) {
                    continue
                }
                if flow.AddRelaxedClassConstraint(tp) {
                    relaxed = true
                }
            }
            return relaxed
        }

        private func IsTypeParameterNullSafeInMethodBody(
            method IMethodSymbol,
            tp ITypeParameterSymbol,
            compilation Compilation
        ) bool {
            // Check signature types do not pass `tp` into any forbidding generic constraint.
            if TypeUsesTypeParameterInForbiddingConstraint(
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis),
                tp
            ) ||
                TypeMentionsAnnotatedTypeParameter(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis),
                    tp
                ) {
                return false
            }
            for param in method.Parameters {
                let paramType = TranslationContext.GetRawCSharpParameterType(param, RawRoslynTypeReason.PrePassAnalysis)
                if TypeUsesTypeParameterInForbiddingConstraint(paramType, tp) ||
                    TypeMentionsAnnotatedTypeParameter(paramType, tp) {
                    return false
                }
            }
            if method.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            for syntaxRef in method.DeclaringSyntaxReferences {
                let syntax = syntaxRef.GetSyntax()
                let bodyNode SyntaxNode? = switch syntax {
                    case decl is MethodDeclarationSyntax: (decl.Body as SyntaxNode) ?? decl.ExpressionBody
                    case localFn is LocalFunctionStatementSyntax: (localFn.Body as SyntaxNode) ?? localFn.ExpressionBody
                    default: default(SyntaxNode?)
                }
                if bodyNode == nil {
                    return false
                }
                let model = this.context.GetOwnedSemanticModel(syntax.SyntaxTree, cast[CSharpCompilation](compilation))
                let rootOp = model.GetOperation(bodyNode)
                if rootOp == nil {
                    return false
                }
                // Invariant 1 (syntax-wide): every symbol, declaration, and type reference
                // anywhere in the method body must respect `tp`'s relaxed `class?` constraint
                // (covering `typeof(NeedsClass<T>)`, method groups `Action<T> f = NeedsClass<T>`,
                // `is`/`as`/`default`, casts, and generic instantiations uniformly).
                for node in bodyNode.DescendantNodesAndSelf() {
                    if !CheckSymbolForRelaxedTypeParameter(model.GetSymbolInfo(node).Symbol, tp) {
                        return false
                    }
                    if model.GetDeclaredSymbol(node) is {} declared {
                        if !CheckSymbolForRelaxedTypeParameter(declared, tp) {
                            return false
                        }
                        let declType = TranslationContext.GetRawCSharpSymbolType(
                            declared,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if declType != nil && TypeUsesTypeParameterInForbiddingConstraint(declType, tp) {
                            return false
                        }
                    }
                    if node is TypeSyntax typeSyntax {
                        let resolvedType = TranslationContext.GetRawCSharpExpressionType(
                            model,
                            typeSyntax,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        if resolvedType != nil && TypeUsesTypeParameterInForbiddingConstraint(resolvedType, tp) {
                            return false
                        }
                    }
                }
                for forEachNode in bodyNode.DescendantNodesAndSelf().OfType[CommonForEachStatementSyntax]() {
                    let collectionType = TranslationContext.GetRawCSharpExpressionType(
                        model,
                        forEachNode.Expression,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    let forEachInfo = model.GetForEachStatementInfo(forEachNode)
                    let involvesTp = MentionsSpecificTypeParameter(collectionType, tp) ||
                        MentionsSpecificTypeParameter(forEachInfo.ElementType, tp)
                    if involvesTp {
                        if !forEachInfo.ElementConversion.IsIdentity || !forEachInfo.CurrentConversion.IsIdentity {
                            return false
                        }
                        if forEachNode is ForEachStatementSyntax typedForEach &&
                            model.GetDeclaredSymbol(typedForEach) is ILocalSymbol loopLocal {
                            let localType = TranslationContext.GetRawCSharpLocalType(
                                loopLocal,
                                RawRoslynTypeReason.PrePassAnalysis
                            )
                            if localType != nil &&
                                !MentionsSpecificTypeParameter(localType, tp) &&
                                !NullabilityImportAdapter.IsDeclaredNullable(localType) {
                                return false
                            }
                        }
                    }
                }
                // Invariant 2 (operation-wide): check every constructed symbol/type operand,
                // every conversion whose source type contains `tp` (including covariant container
                // conversions such as `T[] -> IEnumerable<object>`), and every direct `T` value use.
                for op in rootOp.DescendantsAndSelf() {
                    let opType = TranslationContext.GetRawCSharpOpType(op, RawRoslynTypeReason.PrePassAnalysis)
                    if opType != nil && TypeUsesTypeParameterInForbiddingConstraint(opType, tp) {
                        return false
                    }
                    if op is ITypeOfOperation typeOfOp &&
                        TypeUsesTypeParameterInForbiddingConstraint(typeOfOp.TypeOperand, tp) {
                        return false
                    }
                    if op is IIsTypeOperation isTypeOp &&
                        TypeUsesTypeParameterInForbiddingConstraint(isTypeOp.TypeOperand, tp) {
                        return false
                    }
                    if op is ITypePatternOperation typePatOp &&
                        TypeUsesTypeParameterInForbiddingConstraint(typePatOp.MatchedType, tp) {
                        return false
                    }
                    if op is IDeclarationPatternOperation declPatOp &&
                        TypeUsesTypeParameterInForbiddingConstraint(declPatOp.MatchedType, tp) {
                        return false
                    }
                    if op is IInvocationOperation invOp && !CheckSymbolForRelaxedTypeParameter(invOp.TargetMethod, tp) {
                        return false
                    }
                    if op is IMethodReferenceOperation methodRefOp &&
                        !CheckSymbolForRelaxedTypeParameter(methodRefOp.Method, tp) {
                        return false
                    }
                    if op is IObjectCreationOperation objCreateOp &&
                        !CheckSymbolForRelaxedTypeParameter(objCreateOp.Constructor, tp) {
                        return false
                    }
                    if op is IMemberReferenceOperation memberRefOp &&
                        !CheckSymbolForRelaxedTypeParameter(memberRefOp.Member, tp) {
                        return false
                    }
                    if op is IConversionOperation convOp {
                        let operandType = TranslationContext.GetRawCSharpOpType(
                            convOp.Operand,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                        let srcMentions = operandType != nil && MentionsSpecificTypeParameter(operandType, tp)
                        let dstMentions = opType != nil && MentionsSpecificTypeParameter(opType, tp)
                        if (srcMentions || dstMentions) &&
                            !IsSafeConversionForRelaxedTypeParameter(convOp, operandType, opType, tp) {
                            return false
                        }
                    }
                    if opType != nil && SymbolEqualityComparer.Default.Equals(opType, tp) {
                        if !IsSafeUsageOfRelaxedTypeParameterValue(op, tp) {
                            return false
                        }
                    }
                }
            }
            return true
        }

        private func AllCallersAcceptWidenedReturn(
            method IMethodSymbol,
            retType ITypeSymbol,
            required HashSet[string],
            edgeByValue Dictionary[
                ExpressionSyntax,
                List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)]
            ],
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            let targetDef = method.OriginalDefinition
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let model = this.context.GetOwnedSemanticModel(root.SyntaxTree, cast[CSharpCompilation](compilation))
                for call in root.DescendantNodes().OfType[InvocationExpressionSyntax]() {
                    let sym IMethodSymbol? = if model.GetOperation(call) is IInvocationOperation invOp {
                        invOp.TargetMethod.OriginalDefinition
                    } else {
                        (model.GetSymbolInfo(call).Symbol as IMethodSymbol)?.OriginalDefinition
                    }
                    if sym == nil || !SymbolEqualityComparer.Default.Equals(sym, targetDef) {
                        continue
                    }
                    if !CallerSiteAcceptsWidenedReturn(call, model, retType, required, edgeByValue, flow, compilation) {
                        return false
                    }
                }
            }
            return true
        }

        private func AllReturnsAdaptableToWidenedPositions(
            method IMethodSymbol,
            retType ITypeSymbol,
            required HashSet[string],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            flow ObliviousContainerFlow,
            compilation Compilation
        ) bool {
            let targetDef = method.OriginalDefinition
            var foundReturn = false
            for edge in edges {
                if edge.Kind != 0 || edge.Destination == nil {
                    continue
                }
                let dest = UnreducedDefinition(edge.Destination!!)
                if !SymbolEqualityComparer.Default.Equals(dest, targetDef) {
                    continue
                }
                if edge.Prefix != "" {
                    return false
                }
                foundReturn = true
                let visitedLocals = HashSet[ISymbol](SymbolEqualityComparer.Default)
                if !IsExpressionAdaptableToWidenedPositions(
                    edge.Value,
                    edge.Model,
                    retType,
                    required,
                    edges,
                    flow,
                    compilation,
                    visitedLocals
                ) {
                    return false
                }
            }
            return foundReturn
        }

        private func IsExpressionAdaptableToWidenedPositions(
            value ExpressionSyntax,
            model SemanticModel,
            expectedType ITypeSymbol?,
            required HashSet[string],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            flow ObliviousContainerFlow,
            compilation Compilation,
            visitedLocals HashSet[ISymbol]
        ) bool {
            if required.Count == 0 {
                return true
            }
            var expr ExpressionSyntax? = Unparenthesize(value)
            while expr is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                expr = Unparenthesize(suppression.Operand)
            }
            if expr == nil {
                return false
            }
            if expr is LiteralExpressionSyntax lit &&
                (lit.IsKind(SyntaxKind.NullLiteralExpression) || lit.IsKind(SyntaxKind.DefaultLiteralExpression)) {
                return true
            }
            if expr is DefaultExpressionSyntax {
                return true
            }
            if expr is ConditionalExpressionSyntax cond {
                return this.IsExpressionAdaptableToWidenedPositions(
                    cond.WhenTrue,
                    model,
                    expectedType,
                    required,
                    edges,
                    flow,
                    compilation,
                    visitedLocals
                ) &&
                    this.IsExpressionAdaptableToWidenedPositions(
                        cond.WhenFalse,
                        model,
                        expectedType,
                        required,
                        edges,
                        flow,
                        compilation,
                        visitedLocals
                    )
            }
            if expr is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.IsExpressionAdaptableToWidenedPositions(
                    coalesce.Left,
                    model,
                    expectedType,
                    required,
                    edges,
                    flow,
                    compilation,
                    visitedLocals
                ) &&
                    this.IsExpressionAdaptableToWidenedPositions(
                        coalesce.Right,
                        model,
                        expectedType,
                        required,
                        edges,
                        flow,
                        compilation,
                        visitedLocals
                    )
            }
            if expr is SwitchExpressionSyntax sw {
                for arm in sw.Arms {
                    if !this.IsExpressionAdaptableToWidenedPositions(
                        arm.Expression,
                        model,
                        expectedType,
                        required,
                        edges,
                        flow,
                        compilation,
                        visitedLocals
                    ) {
                        return false
                    }
                }
                return sw.Arms.Count > 0
            }
            let childRequired = HashSet[string](System.StringComparer.Ordinal)
            SubtreeInto(required, "0", childRequired)
            childRequired.Remove("")
            let childType ITypeSymbol? = PositionType(expectedType, "0")
            if expr is BaseObjectCreationExpressionSyntax creation {
                // Only allow direct parameterless or verified collection-initializer constructions
                // of the exact widenable container definition (never a derived subclass whose
                // base type argument is fixed, nor a copy constructor wrapping an unadapted source).
                let createdType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    creation,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if createdType is not INamedTypeSymbol createdNamed ||
                    createdNamed.TypeArguments.IsEmpty ||
                    !SameContainerShape(createdNamed, expectedType) {
                    return false
                }
                if creation.ArgumentList is {} argList && argList.Arguments.Count > 0 {
                    return false
                }
                if creation.Initializer is not{} creationInit || creationInit.Expressions.Count == 0 {
                    return true
                }
                if IsSingleElementGenericContainerType(expectedType) {
                    for pos in required {
                        if pos != "0" && !pos.StartsWith("0.", System.StringComparison.Ordinal) {
                            return false
                        }
                    }
                    for initExpr in creationInit.Expressions {
                        if initExpr is InitializerExpressionSyntax || initExpr is AssignmentExpressionSyntax {
                            return false
                        }
                        if childRequired.Count > 0 &&
                            !this.IsExpressionAdaptableToWidenedPositions(
                                initExpr,
                                model,
                                childType,
                                childRequired,
                                edges,
                                flow,
                                compilation,
                                visitedLocals
                            ) {
                            return false
                        }
                    }
                    return true
                }
                if expectedType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 2}} dictNamed &&
                    dictNamed.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" &&
                    dictNamed.OriginalDefinition.Name == "Dictionary" {
                    for pos in required {
                        if pos != "0" &&
                            !pos.StartsWith("0.", System.StringComparison.Ordinal) &&
                            pos != "1" &&
                            !pos.StartsWith("1.", System.StringComparison.Ordinal) {
                            return false
                        }
                    }
                    let keyRequired = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(required, "0", keyRequired)
                    keyRequired.Remove("")
                    let valRequired = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(required, "1", valRequired)
                    valRequired.Remove("")
                    let keyType = PositionType(expectedType, "0")
                    let valType = PositionType(expectedType, "1")
                    for initExpr in creationInit.Expressions {
                        if initExpr is InitializerExpressionSyntax pairInit && pairInit.Expressions.Count == 2 {
                            if keyRequired.Count > 0 &&
                                !this.IsExpressionAdaptableToWidenedPositions(
                                    pairInit.Expressions[0],
                                    model,
                                    keyType,
                                    keyRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                ) {
                                return false
                            }
                            if valRequired.Count > 0 &&
                                !this.IsExpressionAdaptableToWidenedPositions(
                                    pairInit.Expressions[1],
                                    model,
                                    valType,
                                    valRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                ) {
                                return false
                            }
                            continue
                        }
                        if initExpr is AssignmentExpressionSyntax indexAssign &&
                            indexAssign.Left is ImplicitElementAccessSyntax{
                                ArgumentList: {Arguments: {Count: 1}}
                            } elemAccess {
                            if keyRequired.Count > 0 &&
                                !this.IsExpressionAdaptableToWidenedPositions(
                                    elemAccess.ArgumentList.Arguments[0].Expression,
                                    model,
                                    keyType,
                                    keyRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                ) {
                                return false
                            }
                            if valRequired.Count > 0 &&
                                !this.IsExpressionAdaptableToWidenedPositions(
                                    indexAssign.Right,
                                    model,
                                    valType,
                                    valRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                ) {
                                return false
                            }
                            continue
                        }
                        return false
                    }
                    return true
                }
                return false
            }
            if expr is ArrayCreationExpressionSyntax arrayCreation {
                if arrayCreation.Initializer is {} arrayInit && childRequired.Count > 0 {
                    for item in ArrayInitializerLeaves(arrayInit, expectedType) {
                        if !this.IsExpressionAdaptableToWidenedPositions(
                            item,
                            model,
                            childType,
                            childRequired,
                            edges,
                            flow,
                            compilation,
                            visitedLocals
                        ) {
                            return false
                        }
                    }
                }
                return true
            }
            if expr is ImplicitArrayCreationExpressionSyntax implicitArray {
                if childRequired.Count > 0 {
                    for item in ArrayInitializerLeaves(implicitArray.Initializer, expectedType) {
                        if !this.IsExpressionAdaptableToWidenedPositions(
                            item,
                            model,
                            childType,
                            childRequired,
                            edges,
                            flow,
                            compilation,
                            visitedLocals
                        ) {
                            return false
                        }
                    }
                }
                return true
            }
            if expr is CollectionExpressionSyntax collection {
                if childRequired.Count > 0 {
                    for elem in collection.Elements {
                        if elem is ExpressionElementSyntax exprElem {
                            if !this.IsExpressionAdaptableToWidenedPositions(
                                exprElem.Expression,
                                model,
                                childType,
                                childRequired,
                                edges,
                                flow,
                                compilation,
                                visitedLocals
                            ) {
                                return false
                            }
                        } else {
                            return false
                        }
                    }
                }
                return true
            }
            if expr is InvocationExpressionSyntax emptyCall &&
                model.GetSymbolInfo(emptyCall).Symbol is IMethodSymbol emptyMethod &&
                emptyMethod.IsGenericMethod &&
                emptyMethod.Parameters.IsEmpty &&
                emptyMethod.Name == "Empty" &&
                emptyMethod.ContainingType?.ToDisplayString() is ("System.Array" or "System.Linq.Enumerable") {
                return true
            }
            if expr is IdentifierNameSyntax &&
                ArgumentStorageSymbol(expr, model) is ILocalSymbol localSym &&
                SameContainerShape(StorageType(localSym), expectedType) &&
                !IsFrozenContainerPosition(flow.FrozenContainers, localSym, "0") {
                if !visitedLocals.Add(localSym) {
                    return true
                }
                var sawLocalEdge = false
                for localEdge in edges {
                    if localEdge.Destination != nil &&
                        SymbolEqualityComparer.Default.Equals(UnreducedDefinition(localEdge.Destination!!), localSym) &&
                        localEdge.Prefix == "" {
                        sawLocalEdge = true
                        if !this.IsExpressionAdaptableToWidenedPositions(
                            localEdge.Value,
                            localEdge.Model,
                            StorageType(localSym),
                            required,
                            edges,
                            flow,
                            compilation,
                            visitedLocals
                        ) {
                            return false
                        }
                    }
                }
                return sawLocalEdge &&
                    this.AllLocalReferencesAdaptable(
                        localSym,
                        expr,
                        model,
                        StorageType(localSym),
                        required,
                        edges,
                        flow,
                        compilation,
                        visitedLocals
                    )
            }
            return false
        }

        private func AllLocalReferencesAdaptable(
            localSym ILocalSymbol,
            exemptRead ExpressionSyntax,
            model SemanticModel,
            localType ITypeSymbol?,
            required HashSet[string],
            edges List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)],
            flow ObliviousContainerFlow,
            compilation Compilation,
            visitedLocals HashSet[ISymbol]
        ) bool {
            let scopeNode SyntaxNode? = this.GetNullabilityScope(localSym)
            if scopeNode == nil {
                return false
            }
            let scopeModel = this.context.GetOwnedSemanticModel(
                scopeNode.SyntaxTree,
                cast[CSharpCompilation](compilation)
            )
            let childRequired = HashSet[string](System.StringComparer.Ordinal)
            SubtreeInto(required, "0", childRequired)
            childRequired.Remove("")
            let childType = PositionType(localType, "0")
            let isSingleElem = localType is IArrayTypeSymbol{Rank: 1} || IsSingleElementGenericContainerType(localType)
            let isDict = localType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 2}} dictSym &&
                dictSym.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" &&
                dictSym.OriginalDefinition.Name == "Dictionary"
            let keyRequired = HashSet[string](System.StringComparer.Ordinal)
            let valRequired = HashSet[string](System.StringComparer.Ordinal)
            if isDict {
                SubtreeInto(required, "0", keyRequired)
                keyRequired.Remove("")
                SubtreeInto(required, "1", valRequired)
                valRequired.Remove("")
            }
            for id in scopeNode.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if object.ReferenceEquals(id, exemptRead) {
                    continue
                }
                if !SymbolEqualityComparer.Default.Equals(scopeModel.GetSymbolInfo(id).Symbol, localSym) {
                    continue
                }
                // Reject any capture or return inside a nested lambda, anonymous method, or local function.
                if !SymbolEqualityComparer.Default.Equals(
                    scopeModel.GetEnclosingSymbol(id.SpanStart),
                    localSym.ContainingSymbol
                ) {
                    return false
                }
                var current ExpressionSyntax = id
                while current.Parent is ParenthesizedExpressionSyntax paren {
                    current = paren
                }
                // Simple assignment LHS (`xs = ...`) is already verified via `edges`.
                if current.Parent is AssignmentExpressionSyntax assign &&
                    assign.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    object.ReferenceEquals(assign.Left, current) {
                    continue
                }
                // Return statements and arrow bodies of the local's owning callable are verified by caller.
                if current.Parent is ReturnStatementSyntax || current.Parent is ArrowExpressionClauseSyntax {
                    continue
                }
                // Null checks (`xs == null` / `xs != null`).
                if current.Parent is BinaryExpressionSyntax bin &&
                    (bin.IsKind(SyntaxKind.EqualsExpression) || bin.IsKind(SyntaxKind.NotEqualsExpression)) {
                    let other = if object.ReferenceEquals(bin.Left, current) { bin.Right } else { bin.Left }
                    if other is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.NullLiteralExpression) {
                        continue
                    }
                }
                // Scalar `.Count` / `.Length` property reads.
                if current.Parent is MemberAccessExpressionSyntax countMember &&
                    object.ReferenceEquals(countMember.Expression, current) &&
                    !(countMember.Parent is InvocationExpressionSyntax) &&
                    countMember.Name.Identifier.ValueText is ("Count" or "Length") &&
                    scopeModel.GetSymbolInfo(countMember).Symbol is IPropertySymbol countProp {
                    let countType = TranslationContext.GetRawCSharpPropertyType(
                        countProp,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    if countType.SpecialType == SpecialType.System_Int32 ||
                        countType.SpecialType == SpecialType.System_Int64 {
                        continue
                    }
                }
                // Mutating `Add`/`Insert` calls on verified container shapes (instance methods only,
                // resolving arguments by parameter ordinal so named arguments cannot reorder them).
                if current.Parent is MemberAccessExpressionSyntax callMember &&
                    object.ReferenceEquals(callMember.Expression, current) &&
                    callMember.Parent is InvocationExpressionSyntax mutCall &&
                    object.ReferenceEquals(mutCall.Expression, callMember) &&
                    scopeModel.GetOperation(mutCall) is IInvocationOperation mutInvOp {
                    let mutMethod = mutInvOp.TargetMethod
                    if mutMethod.IsExtensionMethod || mutMethod.IsStatic {
                        return false
                    }
                    let methodName = mutMethod.Name
                    if isSingleElem &&
                        IsSingleElementGenericContainerType(mutMethod.ContainingType) &&
                        (
                            (methodName == "Add" && mutMethod.Parameters.Length == 1) ||
                                (methodName == "Insert" && mutMethod.Parameters.Length == 2)
                        ) {
                        let elemOrdinal = if methodName == "Add" { 0 } else { 1 }
                        if GetInvocationArgumentByOrdinal(mutInvOp, elemOrdinal) is {} elemArg &&
                            (
                                childRequired.Count == 0 ||
                                    this.IsExpressionAdaptableToWidenedPositions(
                                        elemArg,
                                        scopeModel,
                                        childType,
                                        childRequired,
                                        edges,
                                        flow,
                                        compilation,
                                        visitedLocals
                                    )
                            ) {
                            continue
                        }
                        return false
                    }
                    if isDict &&
                        mutMethod
                            .ContainingType
                            ?.ContainingNamespace
                            ?.ToDisplayString() == "System.Collections.Generic" &&
                        mutMethod.ContainingType?.OriginalDefinition.Name is ("Dictionary" or "IDictionary") &&
                        methodName == "Add" &&
                        mutMethod.Parameters.Length == 2 {
                        let keyArg = GetInvocationArgumentByOrdinal(mutInvOp, 0)
                        let valArg = GetInvocationArgumentByOrdinal(mutInvOp, 1)
                        if keyArg != nil && valArg != nil {
                            let keyOk = keyRequired.Count == 0 ||
                                this.IsExpressionAdaptableToWidenedPositions(
                                    keyArg,
                                    scopeModel,
                                    PositionType(localType, "0"),
                                    keyRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                )
                            let valOk = valRequired.Count == 0 ||
                                this.IsExpressionAdaptableToWidenedPositions(
                                    valArg,
                                    scopeModel,
                                    PositionType(localType, "1"),
                                    valRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                )
                            if keyOk && valOk {
                                continue
                            }
                        }
                        return false
                    }
                }
                // Element write `xs[i] = val`.
                if current.Parent is ElementAccessExpressionSyntax elemAccess &&
                    object.ReferenceEquals(elemAccess.Expression, current) &&
                    elemAccess.ArgumentList.Arguments.Count == 1 &&
                    elemAccess.Parent is AssignmentExpressionSyntax elemAssign &&
                    elemAssign.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    object.ReferenceEquals(elemAssign.Left, elemAccess) {
                    if isSingleElem &&
                        (
                            childRequired.Count == 0 ||
                                this.IsExpressionAdaptableToWidenedPositions(
                                    elemAssign.Right,
                                    scopeModel,
                                    childType,
                                    childRequired,
                                    edges,
                                    flow,
                                    compilation,
                                    visitedLocals
                                )
                        ) {
                        continue
                    }
                    if isDict {
                        let keyOk = keyRequired.Count == 0 ||
                            this.IsExpressionAdaptableToWidenedPositions(
                                elemAccess.ArgumentList.Arguments[0].Expression,
                                scopeModel,
                                PositionType(localType, "0"),
                                keyRequired,
                                edges,
                                flow,
                                compilation,
                                visitedLocals
                            )
                        let valOk = valRequired.Count == 0 ||
                            this.IsExpressionAdaptableToWidenedPositions(
                                elemAssign.Right,
                                scopeModel,
                                PositionType(localType, "1"),
                                valRequired,
                                edges,
                                flow,
                                compilation,
                                visitedLocals
                            )
                        if keyOk && valOk {
                            continue
                        }
                    }
                    return false
                }
                // Any other read, alias, or call on the local is conservatively rejected.
                return false
            }
            return true
        }

        private func GetInvocationArgumentByOrdinal(operation IInvocationOperation, ordinal int32) ExpressionSyntax? {
            for argOp in operation.Arguments {
                if argOp.Parameter is {} p && p.Ordinal == ordinal {
                    return ArgumentValueSyntax(argOp.Value)
                }
            }
            return nil
        }

        // Whether the arms of a conditional, switch or coalescing value give different
        // nested positions.
        private func MergedArmsDiffer(value ExpressionSyntax, model SemanticModel, flow ObliviousContainerFlow) bool {
            let merged ExpressionSyntax? = Unparenthesize(value)
            let arms = List[ExpressionSyntax]()
            if merged is ConditionalExpressionSyntax conditional {
                arms.Add(conditional.WhenTrue)
                arms.Add(conditional.WhenFalse)
            } else if merged is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                arms.Add(coalesce.Left)
                arms.Add(coalesce.Right)
            } else if merged is SwitchExpressionSyntax switchExpression {
                for arm in switchExpression.Arms {
                    arms.Add(arm.Expression)
                }
            }
            var first ObliviousPositionSet? = nil
            for var i = 0; i < arms.Count; i++ {
                let positions = WithoutTopLevel(this.ObliviousPositionsOf(arms[i], model, flow)) ??
                    ObliviousPositionSet()
                if i == 0 {
                    first = positions
                } else if !first!!.Nullable.SetEquals(positions.Nullable) ||
                    !first!!.Platform.SetEquals(positions.Platform) {
                    return true
                }
            }
            return false
        }

        // Gives each lambda parameter of a generic call the positions that the
        // receiver and the other arguments give its delegate parameter type. G# states
        // a lambda parameter type, so the parameter is declared storage.
        private func TypeObliviousLambdaParameters(
            call ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) bool {
            let operation IOperation? = model.GetOperation(call)
            var arguments = System.Collections.Immutable.ImmutableArray[IArgumentOperation].Empty
            let bindings = TypeParameterMap()
            if operation is IInvocationOperation invocation {
                arguments = invocation.Arguments
                let method = invocation.TargetMethod
                let instance IOperation? = invocation.Instance
                let containingType INamedTypeSymbol? = method.ContainingType
                if instance != nil && !instance.IsImplicit && containingType != nil {
                    let receiver ExpressionSyntax? = instance.Syntax as ExpressionSyntax
                    let receiverPositions = this.ObliviousPositionsOf(receiver, model, flow)
                    if receiverPositions != nil {
                        Unify(
                            containingType.OriginalDefinition,
                            TranslationContext.GetRawCSharpOpType(instance, RawRoslynTypeReason.PrePassAnalysis),
                            receiverPositions,
                            bindings
                        )
                    }
                }
                if method.IsGenericMethod {
                    this.InferObliviousTypeArguments(
                        call,
                        method.OriginalDefinition.TypeParameters,
                        arguments,
                        call is InvocationExpressionSyntax syntax && HasExplicitTypeArguments(syntax.Expression),
                        model,
                        flow,
                        bindings
                    )
                }
            } else if operation is IObjectCreationOperation creation &&
                TranslationContext.GetRawCSharpOpType(
                    creation,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol created {
                arguments = creation.Arguments
                let stated = this.EffectiveCreationPositions(call, created, model, flow)
                let parameters = FlatTypeArguments(created.OriginalDefinition)
                for var i = 0; i < parameters.Count; i++ {
                    if parameters[i] is ITypeParameterSymbol parameter {
                        let bound = Subtree(stated, IndexPosition(i))
                        if !bound.IsEmpty {
                            AddTypeParameterPositions(bindings, parameter, bound)
                        }
                    }
                }
                RefineNamedTypeArgumentBindings(created, bindings)
            }
            if bindings.Count == 0 {
                return false
            }
            var changed = false
            for argument in arguments {
                let argumentParameter IParameterSymbol? = argument.Parameter
                if argumentParameter == nil ||
                    ArgumentValueSyntax(argument.Value) is not AnonymousFunctionExpressionSyntax lambda ||
                    model.GetSymbolInfo(lambda).Symbol is not IMethodSymbol lambdaMethod {
                    continue
                }
                let invoke IMethodSymbol? = (
                    TranslationContext.GetRawCSharpParameterType(
                        argumentParameter.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) as INamedTypeSymbol
                )?.DelegateInvokeMethod
                if invoke == nil {
                    continue
                }
                for var i = 0; i < lambdaMethod.Parameters.Length && i < invoke.Parameters.Length; i++ {
                    let substituted = ObliviousPositionSet()
                    Substitute(
                        TranslationContext.GetRawCSharpParameterType(
                            invoke.Parameters[i],
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        bindings,
                        "",
                        substituted
                    )
                    let lambdaParameter = lambdaMethod.Parameters[i]
                    let positions = HashSet[string](System.StringComparer.Ordinal)
                    for position in substituted.Nullable {
                        if position == "" &&
                            IsNonNullReferencePosition(
                                TranslationContext.GetRawCSharpParameterType(
                                    lambdaParameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                includeOblivious: true
                            ) ||
                            position != "" &&
                            IsPromotablePosition(
                                TranslationContext.GetRawCSharpParameterType(
                                    lambdaParameter,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                position,
                                includeOblivious: true
                            ) {
                            positions.Add(position)
                        }
                    }
                    let declaration SyntaxNode? = lambdaParameter
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax()
                    if positions.Count > 0 && declaration != nil {
                        changed |= AddLambdaParameterPositions(flow, declaration, positions)
                    }
                }
            }
            return changed
        }

        // The positions of an element literal: each element's positions below position
        // `0`, and each spread element's positions below its own position `0`.
        private func ObliviousLiteralPositions(
            literal ExpressionSyntax,
            model SemanticModel,
            flow ObliviousContainerFlow
        ) ObliviousPositionSet? {
            let literalType ITypeSymbol? = ElementLiteralType(literal, model)
            if !ElementIsPositionZero(literalType) {
                return nil
            }
            let initializer InitializerExpressionSyntax? = switch literal {
                case explicitArray is ArrayCreationExpressionSyntax: explicitArray.Initializer
                case implicitArray is ImplicitArrayCreationExpressionSyntax: implicitArray.Initializer
                case bare is InitializerExpressionSyntax: bare
                default: default(InitializerExpressionSyntax?)
            }
            let positions = ObliviousPositionSet()
            let seedNullElement = ElementIsPositionZero(literalType) &&
                PositionType(literalType, "0")?.IsReferenceType == true &&
                !(
                    literal is CollectionExpressionSyntax &&
                        model.GetNullableContext(literal.SpanStart).HasFlag(NullableContext.AnnotationsEnabled)
                )
            if initializer != nil {
                for element in ArrayInitializerLeaves(initializer, literalType) {
                    if seedNullElement && this.IsNullPreservingElementExpression(element, model) {
                        positions.Nullable.Add("0")
                    }
                    this.AddLiteralElementPositions(element, false, model, flow, positions)
                }
            }
            if literal is CollectionExpressionSyntax collection {
                for element in collection.Elements {
                    if element is ExpressionElementSyntax expressionElement {
                        if seedNullElement &&
                            this.IsNullPreservingElementExpression(expressionElement.Expression, model) {
                            positions.Nullable.Add("0")
                        }
                        this.AddLiteralElementPositions(expressionElement.Expression, false, model, flow, positions)
                    } else if element is SpreadElementSyntax spread {
                        this.AddLiteralElementPositions(spread.Expression, true, model, flow, positions)
                    }
                }
            }
            if seedNullElement &&
                !positions.Nullable.Contains("0") &&
                this.IsConditionalArmWithNonNullArraySibling(literal, model, flow) &&
                this.ElementLiteralHasOwnNullableElement(literal, model, flow) {
                positions.Nullable.Add("0")
            }
            return Filtered(literalType, positions)
        }

        private func AddLiteralElementPositions(
            element ExpressionSyntax,
            spread bool,
            model SemanticModel,
            flow ObliviousContainerFlow,
            positions ObliviousPositionSet
        ) {
            let elementPositions = this.ConvertedObliviousPositionsOf(element, model, flow)
            if elementPositions == nil {
                return
            }
            if !spread {
                positions.UnionWith(Prefixed(elementPositions, "0"))
            } else if ElementIsPositionZero(
                TranslationContext.GetRawCSharpExpressionType(model, element, RawRoslynTypeReason.PrePassAnalysis)
            ) {
                positions.UnionWith(Prefixed(Subtree(elementPositions, "0"), "0"))
            }
        }

        // Verifies that an element expression produces null through the active semantic
        // model, excluding boxed non-nullable values and non-lifted user-defined conversions.
        private func IsNullPreservingElementExpression(expression ExpressionSyntax?, model SemanticModel) bool {
            if expression == nil {
                return false
            }
            if this.UserDefinedConversionOperator(expression, model) is {} outerOperator {
                let infoType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    expression,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let infoConvertedType = TranslationContext.GetRawCSharpConvertedType(
                    model,
                    expression,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if !ObliviousNullabilityAnalyzer.CanForwardConversionOperandNullability(
                    infoConvertedType,
                    infoType,
                    outerOperator
                ) {
                    return false
                }
            }
            var unwrapped ExpressionSyntax? = expression
            while unwrapped is ParenthesizedExpressionSyntax ||
                unwrapped is CheckedExpressionSyntax ||
                (
                    unwrapped is PostfixUnaryExpressionSyntax suppress &&
                        suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression)
                ) {
                unwrapped = switch unwrapped {
                    case parenthesized is ParenthesizedExpressionSyntax: parenthesized.Expression
                    case checkedExpression is CheckedExpressionSyntax: checkedExpression.Expression
                    case suppressExpr is PostfixUnaryExpressionSyntax: suppressExpr.Operand
                    default: default(ExpressionSyntax?)
                }
            }
            if unwrapped == nil {
                return false
            }
            let operation IOperation? = ObliviousNullabilityAnalyzer.GetResultConversion(unwrapped, model) ??
                model.GetOperation(unwrapped)
            return IsNullPreservingElementOperation(operation)
        }

        shared {
            private let ObliviousContainerFlowCache ConditionalWeakTable[
                object,
                ConditionalWeakTable[Compilation, ObliviousContainerFlow]
            ] = ConditionalWeakTable[object, ConditionalWeakTable[Compilation, ObliviousContainerFlow]]()

            internal func TryGetCachedObliviousContainerFlow(context TranslationContext) ObliviousContainerFlow? {
                if ObliviousContainerFlowCache.TryGetValue(context.CatalogIdentity, out var byCompilation) &&
                    byCompilation.TryGetValue(context.Compilation, out var flow) {
                    return flow
                }
                return nil
            }

            internal func PromoteNestedPositionsForAnonymousShape(
                type GTypeReference,
                declared ITypeSymbol,
                positions HashSet[string]
            ) GTypeReference -> PromoteNestedPositions(type, declared, positions, "")!!

            // The declared positions of storage. A lambda parameter is found by its
            // declaration.
            private func DeclaredPositions(flow ObliviousContainerFlow, symbol ISymbol?) HashSet[string]? {
                if symbol == nil {
                    return nil
                }
                if symbol is IParameterSymbol parameter &&
                    parameter.ContainingSymbol is IMethodSymbol owner &&
                    owner.MethodKind == MethodKind.AnonymousFunction {
                    let declaration SyntaxNode? = parameter.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
                    return if declaration != nil && flow.TryGetLambdaParameters(declaration, out var lambdaPositions) {
                        lambdaPositions
                    } else {
                        nil
                    }
                }
                let unreduced = UnreducedDefinition(symbol)
                if flow.TryGetDestinations(unreduced, out var directPositions) {
                    return directPositions
                }
                let key ISymbol? = SignatureKey(flow, unreduced, nil)
                return if key != nil && flow.TryGetDestinations(key, out var positions) { positions } else { nil }
            }

            // The storage that records the positions of [`symbol`](paramref): the
            // group member that stands for an overriding or implementing member, or nil
            // when the group cannot change its signature. A nil
            // [`compilation`](paramref) asks without building the groups.
            private func SignatureKey(flow ObliviousContainerFlow, symbol ISymbol, compilation Compilation?) ISymbol? {
                if symbol.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    return nil
                }
                let owner ISymbol? = if symbol is IParameterSymbol parameter {
                    parameter.ContainingSymbol
                } else {
                    symbol
                }
                // The analysis builds the groups before any method, property or
                // parameter receives positions, so without groups none holds any.
                if !(owner is IMethodSymbol || owner is IPropertySymbol || owner is IEventSymbol) ||
                    (flow.Groups == nil && compilation == nil) {
                    return symbol
                }
                if flow.Groups == nil {
                    flow.Groups = ObliviousSignatureGroups(compilation!!)
                }
                let groups = flow.Groups!!
                let root = groups.Find(owner!!)
                let ordinal = if symbol is IParameterSymbol ordered { ordered.Ordinal } else { -1 }
                let type ITypeSymbol? = StorageType(symbol)
                var key ISymbol? = nil
                for member in groups.Members(root) {
                    let memberStorage ISymbol? = GroupStorage(member, ordinal)
                    if memberStorage == nil ||
                        !SymbolEqualityComparer.Default.Equals(StorageType(memberStorage), type) {
                        return nil
                    }
                    if !memberStorage.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                        if compilation != nil &&
                            !SymbolEqualityComparer.Default.Equals(
                                memberStorage.ContainingAssembly,
                                compilation.Assembly
                            ) {
                            return nil
                        }
                        key ??= memberStorage
                    }
                }
                return key
            }

            // The return, property or parameter of a group member.
            private func GroupStorage(member ISymbol, ordinal int32) ISymbol? {
                if ordinal < 0 {
                    return member
                }
                let parameters = switch member {
                    case method is IMethodSymbol: method.Parameters
                    case property is IPropertySymbol: property.Parameters
                    default: System.Collections.Immutable.ImmutableArray[IParameterSymbol].Empty
                }
                return if ordinal < parameters.Length { parameters[ordinal] } else { nil }
            }

            private func AddLambdaParameterPositions(
                flow ObliviousContainerFlow,
                declaration SyntaxNode,
                positions HashSet[string]
            ) bool {
                if flow.TryGetLambdaParameters(declaration, out var existing) {
                    let count = existing.Count
                    existing.UnionWith(positions)
                    return existing.Count > count
                }
                flow.AddLambdaParameterPositions(declaration, positions)
                return true
            }

            // The generic definition of a member: an extension method's unreduced form,
            // an indexer accessor's implicit key parameter mapped to the property's
            // parameter, a setter or init accessor's implicit `value` parameter mapped
            // to its property, and a named tuple element's `ItemN` field.
            private func UnreducedDefinition(symbol ISymbol) ISymbol {
                if symbol is IMethodSymbol method {
                    return method.ReducedFrom?.OriginalDefinition ?? method.OriginalDefinition
                }
                if symbol is IParameterSymbol parameter &&
                    parameter.IsImplicitlyDeclared &&
                    parameter.ContainingSymbol is IMethodSymbol accessor {
                    if accessor.AssociatedSymbol is IPropertySymbol property {
                        let parameters = property.OriginalDefinition.Parameters
                        if parameter.Ordinal < parameters.Length {
                            return parameters[parameter.Ordinal]
                        }
                        if accessor.MethodKind == MethodKind.PropertySet {
                            return property.OriginalDefinition
                        }
                    } else if accessor.AssociatedSymbol is IEventSymbol ev &&
                        (accessor.MethodKind == MethodKind.EventAdd || accessor.MethodKind == MethodKind.EventRemove) {
                        return ev.OriginalDefinition
                    }
                }
                if symbol is IParameterSymbol recordParam &&
                    recordParam.ContainingSymbol is IMethodSymbol{
                        MethodKind: MethodKind.Constructor,
                        ContainingType: {IsRecord: true} recordType
                    } &&
                    recordParam.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() is ParameterSyntax paramSyntax {
                    for member in recordType.OriginalDefinition.GetMembers(recordParam.Name) {
                        if member is IPropertySymbol recordProp &&
                            SymbolEqualityComparer.Default.Equals(
                                TranslationContext.GetRawCSharpPropertyType(
                                    recordProp,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                TranslationContext.GetRawCSharpParameterType(
                                    recordParam.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            ) &&
                            recordProp.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() == paramSyntax {
                            return recordProp.OriginalDefinition
                        }
                    }
                }
                if symbol is IFieldSymbol{CorrespondingTupleField: {} tupleField} {
                    return tupleField.OriginalDefinition
                }
                return symbol.OriginalDefinition
            }

            private func ResolveSymbolInDependency(symbol ISymbol, dependency Compilation) ISymbol? {
                let original = symbol.OriginalDefinition
                if original is IParameterSymbol parameter {
                    if parameter.ContainingSymbol is not{} owner {
                        return nil
                    }
                    let resolvedOwner = ResolveSymbolInDependency(owner, dependency)
                    let parameters = switch resolvedOwner {
                        case method is IMethodSymbol: method.Parameters
                        case property is IPropertySymbol: property.Parameters
                        default: System.Collections.Immutable.ImmutableArray[IParameterSymbol].Empty
                    }
                    return if parameter.Ordinal >= 0 &&
                        parameter.Ordinal < parameters.Length &&
                        parameters[parameter.Ordinal].DeclaringSyntaxReferences.Length > 0 {
                        parameters[parameter.Ordinal]
                    } else {
                        nil
                    }
                }
                let docId = DocumentationCommentId.CreateDeclarationId(original)
                if string.IsNullOrEmpty(docId) {
                    return nil
                }
                let resolved = DocumentationCommentId.GetFirstSymbolForDeclarationId(docId, dependency)
                return if resolved != nil && resolved.DeclaringSyntaxReferences.Length > 0 { resolved } else { nil }
            }

            private func TypeParameterMap() Dictionary[ITypeParameterSymbol, ObliviousPositionSet] -> Dictionary[
                ITypeParameterSymbol,
                ObliviousPositionSet
            ](SymbolEqualityComparer.Default)

            private func AddTypeParameterPositions(
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                parameter ITypeParameterSymbol,
                positions ObliviousPositionSet
            ) {
                if !bindings.TryGetValue(parameter, out var existing) {
                    existing = ObliviousPositionSet()
                    bindings.Add(parameter, existing)
                }
                existing.UnionWith(positions)
            }

            // The value that an argument or array element passes, without the implicit
            // conversion to the parameter type.
            private func ArgumentValueSyntax(operation IOperation?) ExpressionSyntax? {
                var current IOperation? = operation
                while current is IConversionOperation conversion && conversion.IsImplicit {
                    current = conversion.Operand
                }
                if current is IDelegateCreationOperation delegateCreation && delegateCreation.IsImplicit {
                    current = delegateCreation.Target
                }
                return current?.Syntax as ExpressionSyntax
            }

            // The parameter that an argument writes, and the position of the argument in
            // it: an expanded `params` argument is position `0` of the parameter.
            private func ArgumentDestination(argument ArgumentSyntax, model SemanticModel)(
                Parameter IParameterSymbol?,
                Prefix string
            ) {
                if model.GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} operation {
                    return (parameter, if operation.ArgumentKind == ArgumentKind.ParamArray { "0" } else { "" })
                }
                var current IOperation? = model.GetOperation(argument.Expression)
                while current?.Parent is IConversionOperation conversion && conversion.IsImplicit {
                    current = conversion
                }
                if current?.Parent is IArrayInitializerOperation initializer &&
                    initializer.Parent is IArrayCreationOperation creation &&
                    creation.IsImplicit &&
                    creation.Parent is IArgumentOperation{Parameter: {} expanded} expandedArgument &&
                    expandedArgument.ArgumentKind == ArgumentKind.ParamArray {
                    return (expanded, "0")
                }
                return (nil, "")
            }

            // The values that an object or collection initializer writes, with the type
            // of the slot each one fills in the declaring definition's terms.
            private func InitializerWrites(initializer InitializerExpressionSyntax, model SemanticModel) List[
                (Pattern ITypeSymbol, Value ExpressionSyntax)
            ] {
                let writes = List[(Pattern ITypeSymbol, Value ExpressionSyntax)]()
                for expression in initializer.Expressions {
                    if expression is AssignmentExpressionSyntax memberWrite {
                        let memberType ITypeSymbol? = StorageType(
                            model.GetSymbolInfo(memberWrite.Left).Symbol?.OriginalDefinition
                        )
                        if memberType != nil {
                            writes.Add((memberType, memberWrite.Right))
                        }
                        continue
                    }
                    if !initializer.IsKind(SyntaxKind.CollectionInitializerExpression) ||
                        model.GetCollectionInitializerSymbolInfo(expression).Symbol is not IMethodSymbol add ||
                        add.IsExtensionMethod {
                        continue
                    }
                    let values = if expression is InitializerExpressionSyntax complex {
                        complex.Expressions.ToList()
                    } else {
                        List[ExpressionSyntax]{expression}
                    }
                    let parameters = add.OriginalDefinition.Parameters
                    for var i = 0; i < values.Count && i < parameters.Length; i++ {
                        writes.Add(
                            (
                                TranslationContext.GetRawCSharpParameterType(
                                    parameters[i],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                values[i]
                            )
                        )
                    }
                }
                return writes
            }

            // The receiver of a member access, an element access or a call through one:
            // the expression before `.` or `[`, the receiver of a conditional access for
            // `?.member` and `?[index]`, and the construction for an object initializer's
            // `[index] = value`.
            private func MemberReceiver(access ExpressionSyntax?) ExpressionSyntax? {
                switch access {
                    case invocation is InvocationExpressionSyntax {
                        return switch invocation.Expression {
                            case target is MemberAccessExpressionSyntax: target.Expression
                            case binding is MemberBindingExpressionSyntax: ConditionalReceiver(binding)
                            default: default(ExpressionSyntax?)
                        }
                    }
                    case elementAccess is ElementAccessExpressionSyntax {
                        return elementAccess.Expression
                    }
                    case memberAccess is MemberAccessExpressionSyntax {
                        return memberAccess.Expression
                    }
                    case elementBinding is ElementBindingExpressionSyntax {
                        return ConditionalReceiver(elementBinding)
                    }
                    case memberBinding is MemberBindingExpressionSyntax {
                        return ConditionalReceiver(memberBinding)
                    }
                    case implicitAccess is ImplicitElementAccessSyntax {
                        return if implicitAccess.Parent is AssignmentExpressionSyntax{
                            Parent: InitializerExpressionSyntax{Parent: BaseObjectCreationExpressionSyntax creation}
                        } {
                            creation
                        } else {
                            default(ExpressionSyntax?)
                        }
                    }
                    default {
                        return nil
                    }
                }
            }

            // The receiver that a `?.` or `?[` binding reads: the expression of the
            // nearest conditional access whose bound part holds the binding.
            private func ConditionalReceiver(binding ExpressionSyntax) ExpressionSyntax? {
                var node SyntaxNode? = binding.Parent
                while node != nil {
                    if node is ConditionalAccessExpressionSyntax conditional &&
                        conditional.WhenNotNull.Span.Contains(binding.Span) {
                        return conditional.Expression
                    }
                    node = node.Parent
                }
                return nil
            }

            // The type of element [`index`](paramref) of a tuple type, or nil.
            private func TupleElementType(
                type ITypeSymbol?,
                index int32
            ) ITypeSymbol? -> if type is INamedTypeSymbol tupleType &&
                tupleType.IsTupleType &&
                index >= 0 &&
                index < tupleType.TupleElements.Length {
                TranslationContext.GetRawCSharpFieldType(
                    tupleType.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
            } else {
                nil
            }

            // The type at the nested tuple element path [`indices`](paramref), or nil.
            private func NestedTupleElementType(type ITypeSymbol?, indices List[int32]) ITypeSymbol? {
                var current ITypeSymbol? = type
                for step in indices {
                    current = TupleElementType(current, step)
                    if current == nil {
                        return nil
                    }
                }
                return current
            }

            // The target expression at the nested tuple element path [`indices`](paramref),
            // or nil.
            private func ResolveDeconstructedTupleTarget(
                target ExpressionSyntax,
                indices List[int32],
                depth int32
            ) ExpressionSyntax? {
                let unwrapped = Unparenthesize(target)!!
                if depth >= indices.Count {
                    return unwrapped
                }
                if unwrapped is not TupleExpressionSyntax tupleTargets {
                    return nil
                }
                let arguments = tupleTargets.Arguments
                let step = indices[depth]
                if step < 0 || step >= arguments.Count {
                    return nil
                }
                return ResolveDeconstructedTupleTarget(arguments[step].Expression, indices, depth + 1)
            }

            private func CollectTupleAncestors(tuple TupleExpressionSyntax, indices List[int32]) TupleExpressionSyntax {
                let unwrapped = UnwrapParenthesizedAncestors(tuple)
                if unwrapped.Parent is ArgumentSyntax{Parent: TupleExpressionSyntax outerTuple} outerArgument {
                    indices.Insert(0, outerTuple.Arguments.IndexOf(outerArgument))
                    return CollectTupleAncestors(outerTuple, indices)
                }
                return tuple
            }

            private func UnwrapParenthesizedAncestors(expression ExpressionSyntax) ExpressionSyntax {
                if expression.Parent is ParenthesizedExpressionSyntax parenthesized {
                    return UnwrapParenthesizedAncestors(parenthesized)
                }
                return expression
            }

            private func EnclosingArrayLiteral(
                initializer InitializerExpressionSyntax,
                depth int32,
                model SemanticModel
            ) ExpressionSyntax {
                if initializer.Parent is InitializerExpressionSyntax outerInitializer &&
                    outerInitializer.IsKind(SyntaxKind.ArrayInitializerExpression) {
                    var outerEnclosing ExpressionSyntax = outerInitializer
                    if outerInitializer.Parent is ArrayCreationExpressionSyntax ||
                        outerInitializer.Parent is ImplicitArrayCreationExpressionSyntax {
                        outerEnclosing = cast[ExpressionSyntax](outerInitializer.Parent)
                    }
                    if ElementLiteralType(outerEnclosing, model) is IArrayTypeSymbol outerArray &&
                        outerArray.Rank > depth {
                        return EnclosingArrayLiteral(outerInitializer, depth + 1, model)
                    }
                }
                if initializer.Parent is ArrayCreationExpressionSyntax ||
                    initializer.Parent is ImplicitArrayCreationExpressionSyntax {
                    return cast[ExpressionSyntax](initializer.Parent)
                }
                return initializer
            }

            // The scalar leaf expressions of an array initializer, flattened across all
            // dimensions of a rectangular array.
            private func ArrayInitializerLeaves(
                initializer InitializerExpressionSyntax,
                arrayOrCollectionType ITypeSymbol?
            ) List[ExpressionSyntax] {
                let rank = if arrayOrCollectionType is IArrayTypeSymbol arrayType && arrayType.Rank > 1 {
                    arrayType.Rank
                } else {
                    1
                }
                let leaves = List[ExpressionSyntax]()
                CollectArrayInitializerLeaves(initializer, 0, rank, leaves)
                return leaves
            }

            private func CollectArrayInitializerLeaves(
                initializer InitializerExpressionSyntax,
                level int32,
                rank int32,
                leaves List[ExpressionSyntax]
            ) {
                if level + 1 >= rank {
                    for expression in initializer.Expressions {
                        leaves.Add(expression)
                    }
                    return
                }
                for child in initializer.Expressions {
                    if child is InitializerExpressionSyntax childInitializer {
                        CollectArrayInitializerLeaves(childInitializer, level + 1, rank, leaves)
                    }
                }
            }

            // Whether a `foreach` statement emits an explicit range type for its loop
            // variable (`!forEach.Type.IsVar && !forEachInfo.ElementConversion.IsIdentity`).
            private func ForEachStatesRangeType(local ILocalSymbol, model SemanticModel) bool {
                for reference in local.DeclaringSyntaxReferences {
                    if reference.GetSyntax() is ForEachStatementSyntax forEach {
                        let forEachInfo = model.GetForEachStatementInfo(forEach)
                        return !forEach.Type.IsVar && !forEachInfo.ElementConversion.IsIdentity
                    }
                }
                return false
            }

            // Issue #5541: an array literal (explicit, implicit or a bare array
            // initializer) or a collection expression. Its element type is position `0`
            // of its type, and its elements and spread elements give that position's
            // subtree.
            private func IsElementLiteral(value ExpressionSyntax) bool -> value is ArrayCreationExpressionSyntax{
                Initializer: {}
            } ||
                value is ImplicitArrayCreationExpressionSyntax ||
                value is CollectionExpressionSyntax ||
                value.IsKind(SyntaxKind.ArrayInitializerExpression)

            // The type of an element literal: an array construction states its own, and a
            // bare initializer or a collection expression takes its target's.
            private func ElementLiteralType(literal ExpressionSyntax, model SemanticModel) ITypeSymbol? {
                let infoType = TranslationContext.GetRawCSharpExpressionType(
                    model,
                    literal,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                let infoConvertedType = TranslationContext.GetRawCSharpConvertedType(
                    model,
                    literal,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return if literal is ArrayCreationExpressionSyntax || literal is ImplicitArrayCreationExpressionSyntax {
                    infoType
                } else {
                    infoConvertedType ?? infoType
                }
            }

            // The type of a value that is stored: an element literal's own type (a bare
            // initializer or a collection expression has only its target's).
            private func StoredValueType(
                value ExpressionSyntax,
                model SemanticModel
            ) ITypeSymbol? -> if IsElementLiteral(value) {
                ElementLiteralType(value, model)
            } else if Unparenthesize(value) is DeclarationExpressionSyntax declaration {
                StorageType(ArgumentStorageSymbol(declaration, model)) ??
                    TranslationContext.GetRawCSharpExpressionType(
                        model,
                        declaration.Type,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
            } else {
                TranslationContext.GetRawCSharpExpressionType(model, value, RawRoslynTypeReason.PrePassAnalysis) ??
                    TranslationContext.GetRawCSharpConvertedType(model, value, RawRoslynTypeReason.PrePassAnalysis) ??
                    TranslationContext.GetRawCSharpOpType(
                        (model.GetOperation(value) as IDelegateCreationOperation),
                        RawRoslynTypeReason.PrePassAnalysis
                    ) ??
                    TranslationContext.GetRawCSharpOpType(
                        (model.GetOperation(value)?.Parent as IDelegateCreationOperation),
                        RawRoslynTypeReason.PrePassAnalysis
                    )
            }

            private func ArgumentStorageSymbol(expression ExpressionSyntax?, model SemanticModel) ISymbol? {
                let unwrapped = Unparenthesize(expression)
                if unwrapped is DeclarationExpressionSyntax{Designation: SingleVariableDesignationSyntax designation} {
                    return model.GetDeclaredSymbol(designation)
                }
                return if unwrapped != nil { model.GetSymbolInfo(unwrapped).Symbol } else { nil }
            }

            // Whether position `0` of [`type`](paramref) is the element of a literal or a
            // spread of that type: an array, or a generic type whose one type argument is
            // its collection element (`List[T]`, `Span[T]`, `IEnumerable[T]`).
            private func ElementIsPositionZero(type ITypeSymbol?) bool {
                if type is IArrayTypeSymbol {
                    return true
                }
                return type is INamedTypeSymbol named &&
                    named.TypeArguments.Length == 1 &&
                    FlatTypeArguments(named).Count == 1 &&
                    SymbolEqualityComparer.Default.Equals(GetCollectionElementTypeSymbol(named), named.TypeArguments[0])
            }

            // Whether [`value`](paramref) is written inside the call, not the call.
            private func IsWrittenIn(call SyntaxNode, value ExpressionSyntax?) bool -> value != nil &&
                value.SyntaxTree == call.SyntaxTree &&
                call.Span.Contains(value.Span) &&
                value.Span.Length < call.Span.Length

            private func HasLambdaArgument(node SyntaxNode) bool {
                let list ArgumentListSyntax? = switch node {
                    case invocation is InvocationExpressionSyntax: invocation.ArgumentList
                    case creation is BaseObjectCreationExpressionSyntax: creation.ArgumentList
                    default: default(ArgumentListSyntax?)
                }
                if list == nil {
                    return false
                }
                for argument in list.Arguments {
                    if Unparenthesize(argument.Expression) is AnonymousFunctionExpressionSyntax {
                        return true
                    }
                }
                return false
            }

            // The values that a lambda returns.
            private func LambdaResults(lambda AnonymousFunctionExpressionSyntax) List[ExpressionSyntax] {
                let results = List[ExpressionSyntax]()
                if lambda.ExpressionBody != nil {
                    results.Add(lambda.ExpressionBody)
                    return results
                }
                let block BlockSyntax? = lambda.Block
                if block == nil {
                    return results
                }
                for returned in block
                    .DescendantNodes(
                        (node SyntaxNode) -> !(
                            node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax
                        )
                    )
                    .OfType[ReturnStatementSyntax]() {
                    if returned.Expression != nil {
                        results.Add(returned.Expression)
                    }
                }
                return results
            }

            // The implicitly typed locals that the deconstruction [`assignment`](paramref)
            // declares, with the dotted element position each one takes: `var (a, b) = v`,
            // `(var a, var b) = v` and nested designations or tuple targets. A typed
            // target is not listed.
            private func InferredDeconstructionLocals(assignment AssignmentExpressionSyntax, model SemanticModel) List[
                (Local ILocalSymbol, Prefix string)
            ] {
                let locals = List[(Local ILocalSymbol, Prefix string)]()
                CollectInferredDeconstructionLocals(assignment.Left, "", model, locals)
                return locals
            }

            private func CollectInferredDeconstructionLocals(
                target ExpressionSyntax,
                prefix string,
                model SemanticModel,
                locals List[(Local ILocalSymbol, Prefix string)]
            ) {
                if target is DeclarationExpressionSyntax declaration && declaration.Type.IsVar {
                    CollectInferredDesignationLocals(declaration.Designation, prefix, model, locals)
                } else if target is TupleExpressionSyntax targets {
                    for var i = 0; i < targets.Arguments.Count; i++ {
                        CollectInferredDeconstructionLocals(
                            targets.Arguments[i].Expression,
                            JoinPosition(prefix, TupleElementPosition(i)),
                            model,
                            locals
                        )
                    }
                }
            }

            private func CollectInferredDesignationLocals(
                designation VariableDesignationSyntax,
                prefix string,
                model SemanticModel,
                locals List[(Local ILocalSymbol, Prefix string)]
            ) {
                if designation is SingleVariableDesignationSyntax single &&
                    prefix != "" &&
                    model.GetDeclaredSymbol(single) is ILocalSymbol local {
                    locals.Add((local, prefix))
                } else if designation is ParenthesizedVariableDesignationSyntax designations {
                    for var i = 0; i < designations.Variables.Count; i++ {
                        CollectInferredDesignationLocals(
                            designations.Variables[i],
                            JoinPosition(prefix, TupleElementPosition(i)),
                            model,
                            locals
                        )
                    }
                }
            }

            // Whether the element access or binding [`access`](paramref) takes one
            // `System.Range` argument: a slice, not an element.
            private func IsRangeElementArguments(access ExpressionSyntax, model SemanticModel) bool {
                let arguments BracketedArgumentListSyntax? = switch access {
                    case elementAccess is ElementAccessExpressionSyntax: elementAccess.ArgumentList
                    case elementBinding is ElementBindingExpressionSyntax: elementBinding.ArgumentList
                    default: default(BracketedArgumentListSyntax?)
                }
                let rangeType ITypeSymbol? = model.Compilation.GetTypeByMetadataName("System.Range")
                return arguments != nil &&
                    rangeType != nil &&
                    arguments.Arguments.Count == 1 &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpExpressionType(
                            model,
                            arguments.Arguments[0].Expression,
                            RawRoslynTypeReason.PrePassAnalysis
                        ),
                        rangeType
                    )
            }

            // Only these values can carry positions (see ObliviousPositionsOf).
            private func CanCarryPositions(value ExpressionSyntax) bool -> IsElementLiteral(value) ||
                value is ArrayCreationExpressionSyntax ||
                value is TupleExpressionSyntax ||
                value is ConditionalAccessExpressionSyntax ||
                value is AnonymousFunctionExpressionSyntax ||
                value is CastExpressionSyntax ||
                value is ThisExpressionSyntax ||
                value is BaseExpressionSyntax ||
                value is IdentifierNameSyntax ||
                value is DeclarationExpressionSyntax ||
                value is MemberAccessExpressionSyntax ||
                value is ElementAccessExpressionSyntax ||
                value is InvocationExpressionSyntax ||
                value is BaseObjectCreationExpressionSyntax ||
                value is ParenthesizedExpressionSyntax ||
                value is PostfixUnaryExpressionSyntax ||
                value is ConditionalExpressionSyntax ||
                value is BinaryExpressionSyntax ||
                value is SwitchExpressionSyntax ||
                value is AwaitExpressionSyntax

            private func IsGenericTaskLike(type ITypeSymbol?) bool -> type is INamedTypeSymbol task &&
                task.IsGenericType &&
                task.TypeArguments.Length == 1 &&
                task.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" &&
                (task.Name is "Task" or "ValueTask")

            // The type arguments of a named type, after those of its containing types.
            private func FlatTypeArguments(type INamedTypeSymbol) List[ITypeSymbol] {
                let arguments = if type.ContainingType != nil {
                    FlatTypeArguments(type.ContainingType)
                } else {
                    List[ITypeSymbol]()
                }
                arguments.AddRange(type.TypeArguments)
                return arguments
            }

            private func ResolveCallBoundTypeArgument(
                call SyntaxNode,
                model SemanticModel,
                tp ITypeParameterSymbol
            ) ITypeSymbol? {
                let operation = model.GetOperation(call)
                if operation is IInvocationOperation invOp {
                    let tpIndex = invOp.TargetMethod.OriginalDefinition.TypeParameters.IndexOf(tp)
                    if tpIndex >= 0 && tpIndex < invOp.TargetMethod.TypeArguments.Length {
                        return invOp.TargetMethod.TypeArguments[tpIndex]
                    }
                    if invOp.TargetMethod.ContainingType is {} owner {
                        let openArgs = FlatTypeArguments(owner.OriginalDefinition)
                        let closedArgs = FlatTypeArguments(owner)
                        for var i = 0; i < openArgs.Count && i < closedArgs.Count; i++ {
                            if SymbolEqualityComparer.Default.Equals(openArgs[i], tp) {
                                return closedArgs[i]
                            }
                        }
                    }
                    return nil
                }
                if operation is IObjectCreationOperation ctorOp &&
                    TranslationContext.GetRawCSharpOpType(
                        ctorOp,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is INamedTypeSymbol created {
                    let openArgs = FlatTypeArguments(created.OriginalDefinition)
                    let closedArgs = FlatTypeArguments(created)
                    for var i = 0; i < openArgs.Count && i < closedArgs.Count; i++ {
                        if SymbolEqualityComparer.Default.Equals(openArgs[i], tp) {
                            return closedArgs[i]
                        }
                    }
                }
                return nil
            }

            // The types at the positions directly below [`type`](paramref).
            private func PositionArguments(type ITypeSymbol?) List[ITypeSymbol]? -> switch type {
                case array is IArrayTypeSymbol: List[ITypeSymbol]{array.ElementType}
                case named is INamedTypeSymbol: FlatTypeArguments(named)
                default: default(List[ITypeSymbol]?)
            }

            private func MentionsTypeParameter(type ITypeSymbol?) bool {
                if type is ITypeParameterSymbol {
                    return true
                }
                let arguments = PositionArguments(type)
                return arguments != nil && arguments.Any((argument ITypeSymbol) -> MentionsTypeParameter(argument))
            }

            private func ContainsArrayType(type ITypeSymbol?) bool {
                if type is IArrayTypeSymbol {
                    return true
                }
                if type is INamedTypeSymbol{IsTupleType: true} tuple {
                    return tuple.TupleElements.Any(
                        (element IFieldSymbol) -> ContainsArrayType(
                            TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.PrePassAnalysis)
                        )
                    )
                }
                return false
            }

            private func JoinPosition(prefix string, position string) string {
                if prefix == "" {
                    return position
                }
                return if position == "" { prefix } else { prefix + "." + position }
            }

            private func IndexPosition(index int32) string -> index.ToString(
                System.Globalization.CultureInfo.InvariantCulture
            )

            // The dotted position of element [`index`](paramref) in a CLR tuple type,
            // following `Rest` (`7`) for tuples with eight or more elements.
            private func TupleElementPosition(index int32) string {
                if index < 7 {
                    return IndexPosition(index)
                }
                var prefix = ""
                var current = index
                while current >= 7 {
                    prefix = JoinPosition(prefix, "7")
                    current -= 7
                }
                return JoinPosition(prefix, IndexPosition(current))
            }

            // The zero-based element index of a tuple field in its containing tuple type,
            // or -1.
            private func TryTuplePathFromClrPosition(
                tupleType INamedTypeSymbol,
                clrPosition string,
                out tuplePath List[int32]
            ) bool {
                tuplePath = List[int32]()
                if string.IsNullOrEmpty(clrPosition) {
                    return false
                }
                let rawSegments = clrPosition.Split('.')
                let segments = List[int32](rawSegments.Length)
                for segment in rawSegments {
                    if !int32.TryParse(
                        segment,
                        System.Globalization.NumberStyles.None,
                        System.Globalization.CultureInfo.InvariantCulture,
                        out var parsed
                    ) ||
                        parsed < 0 {
                        return false
                    }
                    segments.Add(parsed)
                }
                var current ITypeSymbol = tupleType
                var cursor = 0
                while cursor < segments.Count {
                    if current is not INamedTypeSymbol{IsTupleType: true} currentTuple {
                        return false
                    }
                    var elementIndex = 0
                    while cursor < segments.Count && segments[cursor] == 7 {
                        elementIndex += 7
                        cursor++
                    }
                    if cursor >= segments.Count || segments[cursor] < 0 || segments[cursor] > 6 {
                        return false
                    }
                    elementIndex += segments[cursor]
                    cursor++
                    if elementIndex >= currentTuple.TupleElements.Length {
                        return false
                    }
                    tuplePath.Add(elementIndex)
                    current = TranslationContext.GetRawCSharpFieldType(
                        currentTuple.TupleElements[elementIndex],
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                }
                return tuplePath.Count > 0
            }

            private func TupleFieldIndex(field IFieldSymbol) int32 {
                let tupleType = field.ContainingType
                if tupleType == nil || !tupleType.IsTupleType {
                    return -1
                }
                let target = field.CorrespondingTupleField ?? field
                let elements = tupleType.TupleElements
                for var i = 0; i < elements.Length; i++ {
                    let element = elements[i].CorrespondingTupleField ?? elements[i]
                    if SymbolEqualityComparer.Default.Equals(element, target) ||
                        SymbolEqualityComparer.Default.Equals(element.OriginalDefinition, target.OriginalDefinition) ||
                        elements[i].Name == field.Name {
                        return i
                    }
                }
                return -1
            }

            // The positions below [`head`](paramref), relative to it.
            private func Subtree(positions ObliviousPositionSet?, head string) ObliviousPositionSet {
                let result = ObliviousPositionSet()
                if positions != nil {
                    SubtreeInto(positions.Nullable, head, result.Nullable)
                    SubtreeInto(positions.Platform, head, result.Platform)
                }
                return result
            }

            private func SubtreeInto(positions HashSet[string], head string, result HashSet[string]) {
                for position in positions {
                    if position == head {
                        result.Add("")
                    } else if position.StartsWith(head + ".", System.StringComparison.Ordinal) {
                        result.Add(position.Substring(head.Length + 1))
                    }
                }
            }

            private func Prefixed(positions ObliviousPositionSet, prefix string) ObliviousPositionSet {
                let result = ObliviousPositionSet()
                for position in positions.Nullable {
                    result.Nullable.Add(JoinPosition(prefix, position))
                }
                for position in positions.Platform {
                    result.Platform.Add(JoinPosition(prefix, position))
                }
                return result
            }

            private func WithoutTopLevel(positions ObliviousPositionSet?) ObliviousPositionSet? {
                if positions == nil {
                    return nil
                }
                let result = ObliviousPositionSet()
                result.UnionWith(positions)
                result.Nullable.Remove("")
                result.Platform.Remove("")
                return if result.IsEmpty { nil } else { result }
            }

            private func Merge(left ObliviousPositionSet?, right ObliviousPositionSet?) ObliviousPositionSet? {
                if left == nil {
                    return right
                }
                if right == nil {
                    return left
                }
                let result = ObliviousPositionSet()
                result.UnionWith(left)
                result.UnionWith(right)
                return result
            }

            // Keeps the positions that are reference types in [`type`](paramref).
            private func Filtered(type ITypeSymbol?, positions ObliviousPositionSet?) ObliviousPositionSet? {
                if type == nil || positions == nil {
                    return nil
                }
                let result = ObliviousPositionSet()
                for position in positions.Nullable {
                    if IsReferencePosition(type, position) {
                        result.Nullable.Add(position)
                    }
                }
                for position in positions.Platform {
                    if IsReferencePosition(type, position) {
                        result.Platform.Add(position)
                    }
                }
                return if result.IsEmpty { nil } else { result }
            }

            private func IsReferencePosition(type ITypeSymbol, position string) bool {
                let positionType ITypeSymbol? = if position == "" { type } else { PositionType(type, position) }
                return positionType != nil && positionType.IsReferenceType
            }

            // Adds to [`bindings`](paramref) the positions that a value of type
            // [`actual`](paramref) gives each type parameter that [`pattern`](paramref)
            // mentions. The value can be a container that implements or derives from
            // the pattern's generic type, such as an array for `IEnumerable[T]`.
            private func Unify(
                pattern ITypeSymbol,
                actual ITypeSymbol?,
                positions ObliviousPositionSet,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                compilation CSharpCompilation? = nil,
                siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
            ) {
                if actual == nil ||
                    (
                        positions.IsEmpty &&
                            !ObliviousNullabilityAnalyzer.HasPromotedImplementedInterface(
                                compilation,
                                actual,
                                siblingCompilations
                            )
                    ) {
                    return
                }
                if pattern is ITypeParameterSymbol parameter {
                    let parameterPositions = if NullabilityImportAdapter.IsDeclaredNullable(parameter) &&
                        CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(parameter) {
                        WithoutTopLevel(positions)
                    } else {
                        positions
                    }
                    if parameterPositions != nil && !parameterPositions.IsEmpty {
                        AddTypeParameterPositions(bindings, parameter, parameterPositions)
                    }
                    return
                }
                if pattern is IArrayTypeSymbol patternArray {
                    if actual is IArrayTypeSymbol actualArray && patternArray.Rank == actualArray.Rank {
                        Unify(
                            patternArray.ElementType,
                            actualArray.ElementType,
                            Subtree(positions, "0"),
                            bindings,
                            compilation,
                            siblingCompilations
                        )
                    }
                    return
                }
                if pattern is not INamedTypeSymbol patternNamed {
                    return
                }
                let patternArguments = FlatTypeArguments(patternNamed)
                if patternArguments.Count == 0 {
                    return
                }
                let view = ViewPositions(
                    actual,
                    patternNamed.OriginalDefinition,
                    positions,
                    compilation,
                    siblingCompilations
                )
                if view == nil {
                    return
                }
                for var i = 0; i < patternArguments.Count && i < view.Count; i++ {
                    Unify(
                        patternArguments[i],
                        view[i].Argument,
                        view[i].Positions,
                        bindings,
                        compilation,
                        siblingCompilations
                    )
                }
            }

            // The type arguments of [`actual`](paramref) seen as the generic type
            // [`target`](paramref), which it is, implements or derives from, with the
            // positions of each argument.
            private func ViewPositions(
                actual ITypeSymbol,
                target INamedTypeSymbol,
                positions ObliviousPositionSet,
                compilation CSharpCompilation? = nil,
                siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
            ) List[(Argument ITypeSymbol, Positions ObliviousPositionSet)]? {
                let result = List[(Argument ITypeSymbol, Positions ObliviousPositionSet)]()
                if actual is IArrayTypeSymbol array {
                    for implemented in array.AllInterfaces {
                        if SymbolEqualityComparer.Default.Equals(implemented.OriginalDefinition, target) {
                            for argument in implemented.TypeArguments {
                                result.Add(
                                    (
                                        argument,
                                        if SymbolEqualityComparer.Default.Equals(argument, array.ElementType) {
                                            Subtree(positions, "0")
                                        } else {
                                            ObliviousPositionSet()
                                        }
                                    )
                                )
                            }
                            return result
                        }
                    }
                    return nil
                }
                if actual is not INamedTypeSymbol named {
                    return nil
                }
                let definition = named.OriginalDefinition
                let parameters = FlatTypeArguments(definition)
                let bindings = TypeParameterMap()
                for var i = 0; i < parameters.Count; i++ {
                    if parameters[i] is ITypeParameterSymbol parameter {
                        bindings[parameter] = Subtree(positions, IndexPosition(i))
                    }
                }
                let definitionViews = ContainerViews(definition)
                let actualViews = ContainerViews(named)
                for var k = 0; k < definitionViews.Count && k < actualViews.Count; k++ {
                    if SymbolEqualityComparer.Default.Equals(definitionViews[k].OriginalDefinition, target) {
                        let definitionArguments = FlatTypeArguments(definitionViews[k])
                        let actualArguments = FlatTypeArguments(actualViews[k])
                        for var j = 0; j < definitionArguments.Count && j < actualArguments.Count; j++ {
                            let argumentPositions = ObliviousPositionSet()
                            Substitute(definitionArguments[j], bindings, "", argumentPositions)
                            result.Add((actualArguments[j], argumentPositions))
                        }
                        if compilation != nil {
                            for var cur INamedTypeSymbol? = named; cur != nil; cur = cur!!.BaseType {
                                for declaredIface in cur.OriginalDefinition.Interfaces {
                                    if ObliviousNullabilityAnalyzer.GetPromotedImplementedInterfaceOrdinals(
                                        compilation,
                                        cur,
                                        declaredIface,
                                        siblingCompilations
                                    ) is not{} ordinals {
                                        continue
                                    }
                                    let declaredDef = declaredIface.OriginalDefinition
                                    if SymbolEqualityComparer.Default.Equals(declaredDef, target) {
                                        var parentCount = 0
                                        for var enc = declaredDef.ContainingType;
                                            enc != nil;
                                            enc = enc!!.ContainingType {
                                            parentCount += enc.TypeParameters.Length
                                        }
                                        for ordinal in ordinals {
                                            let slot = parentCount + ordinal
                                            if slot >= 0 && slot < result.Count {
                                                result[slot].Positions.Nullable.Add("")
                                            }
                                        }
                                    } else {
                                        for baseDef in declaredDef.AllInterfaces {
                                            if !SymbolEqualityComparer.Default.Equals(
                                                baseDef.OriginalDefinition,
                                                target
                                            ) {
                                                continue
                                            }
                                            let baseFlatArgs = FlatTypeArguments(baseDef)
                                            for var j = 0; j < baseFlatArgs.Count && j < result.Count; j++ {
                                                if baseFlatArgs[j] is ITypeParameterSymbol mappedTp &&
                                                    SymbolEqualityComparer.Default.Equals(
                                                        mappedTp.ContainingSymbol,
                                                        declaredDef
                                                    ) &&
                                                    ordinals.Contains(mappedTp.Ordinal) {
                                                    result[j].Positions.Nullable.Add("")
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        return result
                    }
                }
                return nil
            }

            // The type, its base types and its interfaces, in a fixed order.
            private func ContainerViews(type INamedTypeSymbol) List[
                INamedTypeSymbol
            ] -> ObliviousNullabilityAnalyzer.ContainerViews(type)

            // Adds the positions of [`type`](paramref) after each type parameter is
            // replaced by its positions in [`bindings`](paramref).
            private func Substitute(
                type ITypeSymbol,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                prefix string,
                result ObliviousPositionSet
            ) {
                if type is ITypeParameterSymbol parameter {
                    if bindings.TryGetValue(parameter, out var bound) {
                        for position in bound.Nullable {
                            result.Nullable.Add(JoinPosition(prefix, position))
                        }
                        for position in bound.Platform {
                            result.Platform.Add(JoinPosition(prefix, position))
                        }
                    }
                    return
                }
                let arguments = PositionArguments(type)
                if arguments == nil {
                    return
                }
                for var i = 0; i < arguments.Count; i++ {
                    Substitute(arguments[i], bindings, JoinPosition(prefix, IndexPosition(i)), result)
                }
            }

            // The positions of the element that `foreach` reads from a value.
            private func EnumeratedPositions(
                collectionType ITypeSymbol?,
                positions ObliviousPositionSet,
                compilation Compilation,
                siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
            ) ObliviousPositionSet? {
                if collectionType is IArrayTypeSymbol {
                    return Subtree(positions, "0")
                }
                if collectionType == nil {
                    return nil
                }
                let view = ViewPositions(
                    collectionType,
                    compilation.GetSpecialType(SpecialType.System_Collections_Generic_IEnumerable_T),
                    positions,
                    compilation as CSharpCompilation,
                    siblingCompilations
                )
                return if view != nil && view.Count == 1 { view[0].Positions } else { nil }
            }

            // The positions on a collection of type [`collectionType`](paramref) that
            // give its enumerated element of type [`elementType`](paramref) the
            // [`elementPositions`](paramref).
            private func CollectionPositionsForElement(
                collectionType ITypeSymbol?,
                elementType ITypeSymbol?,
                elementPositions HashSet[string],
                compilation Compilation
            ) HashSet[string]? {
                if collectionType == nil || elementType == nil || elementPositions.Count == 0 {
                    return nil
                }
                if collectionType is IArrayTypeSymbol {
                    let result = HashSet[string](System.StringComparer.Ordinal)
                    for position in elementPositions {
                        result.Add(JoinPosition("0", position))
                    }
                    return result
                }
                if collectionType is not INamedTypeSymbol named {
                    return nil
                }
                let enumerableType = compilation.GetSpecialType(SpecialType.System_Collections_Generic_IEnumerable_T)
                let definition = named.OriginalDefinition
                for view in ContainerViews(definition) {
                    if SymbolEqualityComparer.Default.Equals(view.OriginalDefinition, enumerableType) &&
                        view.TypeArguments.Length == 1 {
                        let carried = ObliviousPositionSet()
                        carried.Nullable.UnionWith(elementPositions)
                        let bindings = TypeParameterMap()
                        Unify(view.TypeArguments[0], elementType, carried, bindings)
                        let result = ObliviousPositionSet()
                        Substitute(definition, bindings, "", result)
                        return if result.Nullable.Count == 0 { nil } else { result.Nullable }
                    }
                }
                return nil
            }

            // The positions of a value of type [`valueType`](paramref) in storage of
            // type [`storageType`](paramref): the same container, or a generic type that
            // the container implements or derives from, such as `IEnumerable[T]` for
            // `[]T` or `List[T]`.
            private func MapToStorageType(
                valueType ITypeSymbol?,
                storageType ITypeSymbol?,
                positions ObliviousPositionSet,
                compilation CSharpCompilation? = nil,
                siblingCompilations IReadOnlyList[CSharpCompilation]? = nil
            ) ObliviousPositionSet? {
                if valueType == nil || storageType == nil {
                    return nil
                }
                if SameContainerShape(valueType, storageType) {
                    let srcArgs = PositionArguments(valueType)
                    let dstArgs = PositionArguments(storageType)
                    if srcArgs == nil || dstArgs == nil {
                        return positions
                    }
                    let projected = ObliviousPositionSet()
                    if positions.Nullable.Contains("") {
                        projected.Nullable.Add("")
                    }
                    if positions.Platform.Contains("") {
                        projected.Platform.Add("")
                    }
                    for var i = 0; i < srcArgs.Count && i < dstArgs.Count; i++ {
                        let head = IndexPosition(i)
                        let childPos = Subtree(positions, head)
                        if childPos.IsEmpty {
                            continue
                        }
                        if SameContainerShape(srcArgs[i], dstArgs[i]) ||
                            (
                                !childPos.IsEmpty &&
                                    (srcArgs[i] is INamedTypeSymbol || srcArgs[i] is IArrayTypeSymbol) &&
                                    dstArgs[i] is INamedTypeSymbol
                            ) {
                            let mappedChild = MapToStorageType(
                                srcArgs[i],
                                dstArgs[i],
                                childPos,
                                compilation,
                                siblingCompilations
                            )
                            if mappedChild != nil {
                                projected.UnionWith(Prefixed(mappedChild, head))
                            }
                            if dstArgs[i].IsReferenceType {
                                if childPos.Nullable.Contains("") {
                                    projected.Nullable.Add(head)
                                }
                                if childPos.Platform.Contains("") {
                                    projected.Platform.Add(head)
                                }
                            }
                        } else {
                            projected.UnionWith(Prefixed(childPos, head))
                        }
                    }
                    return projected
                }
                if storageType is not INamedTypeSymbol named || FlatTypeArguments(named).Count == 0 {
                    return nil
                }
                let view = ViewPositions(
                    valueType,
                    named.OriginalDefinition,
                    positions,
                    compilation,
                    siblingCompilations
                )
                if view == nil {
                    return nil
                }
                let dstArgs = FlatTypeArguments(named)
                let result = ObliviousPositionSet()
                for var i = 0; i < view.Count; i++ {
                    let argPos = view[i].Positions
                    if !argPos.IsEmpty &&
                        i < dstArgs.Count &&
                        !SameContainerShape(view[i].Argument, dstArgs[i]) &&
                        (view[i].Argument is INamedTypeSymbol || view[i].Argument is IArrayTypeSymbol) &&
                        dstArgs[i] is INamedTypeSymbol &&
                        MapToStorageType(
                            view[i].Argument,
                            dstArgs[i],
                            argPos,
                            compilation,
                            siblingCompilations
                        ) is {} mappedArg {
                        result.UnionWith(Prefixed(mappedArg, IndexPosition(i)))
                        if dstArgs[i].IsReferenceType {
                            if argPos.Nullable.Contains("") {
                                result.Nullable.Add(IndexPosition(i))
                            }
                            if argPos.Platform.Contains("") {
                                result.Platform.Add(IndexPosition(i))
                            }
                        }
                    } else {
                        result.UnionWith(Prefixed(argPos, IndexPosition(i)))
                    }
                }
                return result
            }

            private func PositionIsInsideDelegate(type ITypeSymbol, position string) bool {
                if type.TypeKind == TypeKind.Delegate {
                    return true
                }
                var current ITypeSymbol? = type
                let parts = position.Split('.')
                for var i = 0; i < parts.Length - 1; i++ {
                    let index = int32.Parse(parts[i], System.Globalization.CultureInfo.InvariantCulture)
                    let arguments = PositionArguments(current)
                    if arguments == nil || index < 0 || index >= arguments.Count {
                        return false
                    }
                    current = arguments[index]
                    if current.TypeKind == TypeKind.Delegate {
                        return true
                    }
                }
                return false
            }

            // Declared storage spells each nested position that the value leaves
            // nullable or platform and that the storage states as a non-null reference.
            private func AddDeclaredPositions(
                flow ObliviousContainerFlow,
                destination ISymbol,
                destinationType ITypeSymbol?,
                positions ObliviousPositionSet?
            ) bool {
                if positions == nil || destinationType == nil {
                    return false
                }
                let isDelegate = destinationType.TypeKind == TypeKind.Delegate
                let declared = HashSet[string](System.StringComparer.Ordinal)
                for position in positions.Nullable.Concat(positions.Platform) {
                    let insideDelegate = isDelegate || PositionIsInsideDelegate(destinationType, position)
                    if position != "" &&
                        flow.AllowsPosition(destination, position) &&
                        !IsFrozenDelegatePosition(flow.FrozenDelegates, destination, position) &&
                        !IsFrozenContainerPosition(flow.FrozenContainers, destination, position) &&
                        IsPromotablePosition(destinationType, position, includeOblivious: true) &&
                        (
                            !insideDelegate ||
                                (
                                    NullabilityImportAdapter.IsDeclaredOblivious(
                                        PositionType(destinationType, position)
                                    ) &&
                                        (
                                            !isDelegate ||
                                                DelegatePositionVariance(destinationType, position) != VarianceKind.In
                                        )
                                )
                        ) &&
                        MetadataGroupMembersAdmitPosition(flow, destination, position) {
                        declared.Add(position)
                    }
                }
                return declared.Count > 0 && flow.AddDestinationPositions(destination, declared)
            }

            private func AddFrozenDelegatePosition(
                frozen Dictionary[ISymbol, Dictionary[string, string]],
                symbol ISymbol,
                position string,
                reason string
            ) bool {
                if !frozen.TryGetValue(symbol, out var byPosition) {
                    byPosition = Dictionary[string, string](System.StringComparer.Ordinal)
                    frozen.Add(symbol, byPosition)
                }
                return byPosition.TryAdd(position, reason)
            }

            private func IsFrozenDelegatePosition(
                frozen Dictionary[ISymbol, Dictionary[string, string]]?,
                symbol ISymbol,
                position string
            ) bool -> frozen != nil &&
                frozen.TryGetValue(symbol, out var byPosition) &&
                byPosition.ContainsKey(position)

            private func AddFrozenContainerPosition(
                frozen Dictionary[ISymbol, HashSet[string]],
                symbol ISymbol,
                position string
            ) bool {
                if !frozen.TryGetValue(symbol, out var positions) {
                    positions = HashSet[string](System.StringComparer.Ordinal)
                    frozen.Add(symbol, positions)
                }
                return positions.Add(position)
            }

            private func IsFrozenContainerPosition(
                frozen Dictionary[ISymbol, HashSet[string]]?,
                symbol ISymbol,
                position string
            ) bool -> frozen != nil &&
                frozen.TryGetValue(symbol, out var positions) &&
                positions.Contains(position)

            private func IsSingleElementGenericContainerType(type ITypeSymbol?) bool {
                if type is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named {
                    return false
                }
                if named.TypeKind == TypeKind.Delegate || named.IsTupleType {
                    return false
                }
                let ns = named.ContainingNamespace?.ToDisplayString()
                return (
                    ns == "System.Collections.Generic" &&
                        named
                            .OriginalDefinition
                            .Name is (
                                "IEnumerable" or
                                    "ICollection" or
                                    "IList" or
                                    "IReadOnlyCollection" or
                                    "IReadOnlyList" or
                                    "List" or
                                    "HashSet" or
                                    "ISet" or
                                    "IReadOnlySet"
                            )
                ) ||
                    (
                        ns == "System.Collections.Immutable" &&
                            named.OriginalDefinition.Name is ("ImmutableArray" or "ImmutableList" or "IImmutableList")
                    )
            }

            private func TryGetFrozenDelegateReason(
                frozen Dictionary[ISymbol, Dictionary[string, string]],
                symbol ISymbol,
                key ISymbol?,
                position string
            ) string? {
                if frozen.TryGetValue(symbol, out var byPosition) && byPosition.TryGetValue(position, out var direct) {
                    return direct
                }
                if key != nil &&
                    frozen.TryGetValue(key, out var keyByPosition) &&
                    keyByPosition.TryGetValue(position, out var keyReason) {
                    return keyReason
                }
                return nil
            }

            private func CollectNestedReferencePositions(declared ITypeSymbol?, prefix string, positions List[string]) {
                let arguments = PositionArguments(declared)
                if arguments == nil {
                    return
                }
                for var i = 0; i < arguments.Count; i++ {
                    let position = JoinPosition(prefix, IndexPosition(i))
                    if arguments[i].IsReferenceType {
                        positions.Add(position)
                    }
                    CollectNestedReferencePositions(arguments[i], position, positions)
                }
            }

            // Composed variance of [`position`](paramref) across every nested delegate
            // and interface slot, flipping direction on each contravariant (`in`) slot
            // and stopping at invariant boundaries (classes, structs, arrays, invariant params).
            private func DelegatePositionVariance(delegateType ITypeSymbol, position string) VarianceKind {
                if position.Length == 0 {
                    return VarianceKind.None
                }
                var current ITypeSymbol = delegateType
                var effective = VarianceKind.Out
                for part in position.Split('.') {
                    if current is not INamedTypeSymbol named ||
                        (named.TypeKind != TypeKind.Delegate && named.TypeKind != TypeKind.Interface) {
                        return VarianceKind.None
                    }
                    let index = int32.Parse(part, System.Globalization.CultureInfo.InvariantCulture)
                    let flatParams = FlatTypeArguments(named.OriginalDefinition)
                    let flatArgs = FlatTypeArguments(named)
                    if index < 0 ||
                        index >= flatParams.Count ||
                        index >= flatArgs.Count ||
                        flatParams[index] is not ITypeParameterSymbol tp ||
                        tp.Variance == VarianceKind.None {
                        return VarianceKind.None
                    }
                    if tp.Variance == VarianceKind.In {
                        effective = if effective == VarianceKind.Out { VarianceKind.In } else { VarianceKind.Out }
                    }
                    current = flatArgs[index]
                }
                return effective
            }

            private func DirectDelegateReturnPosition(delegateType INamedTypeSymbol) string? {
                if delegateType.TypeKind != TypeKind.Delegate ||
                    delegateType.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                    invokeDef.ReturnsVoid ||
                    invokeDef.ReturnsByRef ||
                    invokeDef.ReturnsByRefReadonly ||
                    TranslationContext.GetRawCSharpReturnType(
                        invokeDef,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is not ITypeParameterSymbol returnTp {
                    return nil
                }
                for parameter in invokeDef.Parameters {
                    if MentionsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis),
                        returnTp
                    ) {
                        return nil
                    }
                }
                let flatParams = FlatTypeArguments(delegateType.OriginalDefinition)
                for var i = 0; i < flatParams.Count; i++ {
                    if SymbolEqualityComparer.Default.Equals(flatParams[i], returnTp) {
                        return IndexPosition(i)
                    }
                }
                return nil
            }

            // Whether [`position`](paramref) is a by-value direct return slot of a
            // delegate whose type parameter does not appear in any parameter of `Invoke`,
            // so a non-null method-group return widens safely without altering inputs.
            private func DelegateReturnPositionIsDirectCovariant(delegateType ITypeSymbol, position string) bool {
                if position.IndexOf('.') >= 0 ||
                    delegateType is not INamedTypeSymbol{TypeKind: TypeKind.Delegate} named ||
                    named.OriginalDefinition.DelegateInvokeMethod is not{} invokeDef ||
                    invokeDef.ReturnsVoid ||
                    invokeDef.ReturnsByRef ||
                    invokeDef.ReturnsByRefReadonly ||
                    TranslationContext.GetRawCSharpReturnType(
                        invokeDef,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) is not ITypeParameterSymbol returnTp {
                    return false
                }
                let index = int32.Parse(position, System.Globalization.CultureInfo.InvariantCulture)
                let flatParams = FlatTypeArguments(named.OriginalDefinition)
                if index < 0 ||
                    index >= flatParams.Count ||
                    !SymbolEqualityComparer.Default.Equals(flatParams[index], returnTp) {
                    return false
                }
                for parameter in invokeDef.Parameters {
                    if MentionsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.PrePassAnalysis),
                        returnTp
                    ) {
                        return false
                    }
                }
                return true
            }

            // Whether [`symbol`](paramref) (or its original definition) carries
            // `AllowNullAttribute`, regardless of whether it is source or metadata.
            private func ParameterCarriesAllowNullAttribute(symbol ISymbol) bool {
                for attribute in symbol.GetAttributes() {
                    if attribute.AttributeClass?.Name == "AllowNullAttribute" {
                        return true
                    }
                }
                let original = symbol.OriginalDefinition
                if !SymbolEqualityComparer.Default.Equals(original, symbol) {
                    for attribute in original.GetAttributes() {
                        if attribute.AttributeClass?.Name == "AllowNullAttribute" {
                            return true
                        }
                    }
                }
                return false
            }

            // Variance-aware compatibility for one nested position when passing a
            // delegate value or method group into a delegate destination.
            private func DelegatePositionIsCompatible(
                destType ITypeSymbol,
                position string,
                srcIsNullable bool,
                destIsNullable bool,
                isMethodGroup bool
            ) bool {
                if srcIsNullable == destIsNullable {
                    return true
                }
                let variance = DelegatePositionVariance(destType, position)
                if srcIsNullable && !destIsNullable {
                    return variance == VarianceKind.In
                }
                return variance == VarianceKind.Out ||
                    (isMethodGroup && DelegateReturnPositionIsDirectCovariant(destType, position))
            }

            // A metadata declaration in an override or interface-implementation group
            // admits promoting a nested position only when that metadata declaration does
            // not explicitly annotate the position as non-null (`NotAnnotated`).
            private func MetadataGroupMembersAdmitPosition(
                flow ObliviousContainerFlow,
                destination ISymbol,
                position string
            ) bool {
                let owner ISymbol? = if destination is IParameterSymbol parameter {
                    parameter.ContainingSymbol
                } else {
                    destination
                }
                if !(owner is IMethodSymbol || owner is IPropertySymbol || owner is IEventSymbol) ||
                    flow.Groups == nil {
                    return true
                }
                let root = flow.Groups!!.Find(owner!!)
                let ordinal = if destination is IParameterSymbol ordered { ordered.Ordinal } else { -1 }
                let isDelegate = StorageType(destination)?.TypeKind == TypeKind.Delegate
                for member in flow.Groups!!.Members(root) {
                    if !member.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                        continue
                    }
                    let memberStorage ISymbol? = GroupStorage(member, ordinal)
                    if memberStorage == nil {
                        return false
                    }
                    let memberPositionType = PositionType(StorageType(memberStorage), position)
                    if memberPositionType == nil ||
                        NullabilityImportAdapter.IsDeclaredNonNull(memberPositionType) ||
                        (isDelegate && !NullabilityImportAdapter.IsDeclaredNullable(memberPositionType)) {
                        return false
                    }
                }
                return true
            }

            private func AddInferredPositions(
                flow ObliviousContainerFlow,
                destination ISymbol,
                positions ObliviousPositionSet?
            ) bool {
                if positions == nil {
                    return false
                }
                if !flow.TryGetInferred(destination, out var existing) {
                    existing = ObliviousPositionSet()
                    flow.AddInferred(destination, existing)
                }
                let count = existing.Nullable.Count + existing.Platform.Count
                for pos in positions.Nullable {
                    if flow.AllowsPosition(destination, pos) &&
                        !IsFrozenContainerPosition(flow.FrozenContainers, destination, pos) {
                        existing.Nullable.Add(pos)
                    }
                }
                for pos in positions.Platform {
                    if flow.AllowsPosition(destination, pos) &&
                        !IsFrozenContainerPosition(flow.FrozenContainers, destination, pos) {
                        existing.Platform.Add(pos)
                    }
                }
                return existing.Nullable.Count + existing.Platform.Count > count
            }

            // The positions of the member result, parameter or indexer of a container with
            // these positions, typed by one of the container's type parameters. A nil
            // member is the element of an array.
            private func MemberPositions(
                positions ObliviousPositionSet,
                containerType ITypeSymbol?,
                member ISymbol?
            ) ObliviousPositionSet? {
                if containerType is IArrayTypeSymbol {
                    return if member == nil { Subtree(positions, "0") } else { default(ObliviousPositionSet?) }
                }
                let memberType ITypeSymbol? = if member != nil { StorageType(UnreducedDefinition(member)) } else { nil }
                let owner INamedTypeSymbol? = if member is IParameterSymbol parameter {
                    parameter.ContainingSymbol.ContainingType
                } else {
                    member?.ContainingType
                }
                if memberType == nil || owner == nil || containerType == nil {
                    return nil
                }
                let bindings = TypeParameterMap()
                Unify(owner.OriginalDefinition, containerType, positions, bindings)
                let result = ObliviousPositionSet()
                Substitute(memberType, bindings, "", result)
                return result
            }

            // Whether the member result, parameter or indexer of a container with these
            // positions, typed by one of the container's type parameters, is nullable. A
            // nil member is the element of an array.
            private func MemberPositionIsNullable(
                positions ObliviousPositionSet,
                containerType ITypeSymbol?,
                member ISymbol?
            ) bool -> MemberPositions(positions, containerType, member)
                ?.Nullable
                .Contains("") == true

            // Source storage that can carry oblivious container positions to another
            // destination.
            private func IsObliviousContainerStorageCandidate(symbol ISymbol, compilation Compilation) bool {
                if symbol.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                    !SymbolEqualityComparer.Default.Equals(symbol.ContainingAssembly, compilation.Assembly) {
                    return false
                }
                if !(
                    symbol is ILocalSymbol ||
                        symbol is IFieldSymbol ||
                        symbol is IPropertySymbol ||
                        symbol is IEventSymbol ||
                        symbol is IParameterSymbol ||
                        symbol is IMethodSymbol
                ) {
                    return false
                }
                var signatureOwner ISymbol = symbol
                if symbol is IParameterSymbol parameter {
                    if parameter.ContainingSymbol == nil {
                        return false
                    }
                    signatureOwner = parameter.ContainingSymbol!!
                    // A lambda parameter takes its type from its delegate.
                    if signatureOwner is IMethodSymbol owner && owner.MethodKind == MethodKind.AnonymousFunction {
                        return false
                    }
                }
                return HasNonNullNestedReferencePosition(StorageType(symbol))
            }

            // Whether the translation can spell the nested [`position`](paramref) of
            // [`type`](paramref) nullable: a non-null reference whose slot is not a type
            // argument of a type parameter that a `T?` argument violates.
            private func IsPromotablePosition(type ITypeSymbol, position string, includeOblivious bool = false) bool {
                if PositionType(type, position) is not{} positionType ||
                    !IsNonNullReferencePosition(positionType, includeOblivious) {
                    return false
                }
                let separator = position.LastIndexOf('.')
                let owner ITypeSymbol? = if separator < 0 {
                    type
                } else {
                    PositionType(type, position.Substring(0, separator))
                }
                if owner is not INamedTypeSymbol named {
                    return true
                }
                let index = int32.Parse(
                    position.Substring(separator + 1),
                    System.Globalization.CultureInfo.InvariantCulture
                )
                let parameters = FlatTypeArguments(named.OriginalDefinition)
                return !(
                    index < parameters.Count &&
                        parameters[index] is ITypeParameterSymbol parameter &&
                        NullableTypeArgumentViolatesTranslatedConstraints(parameter, named)
                )
            }

            // The type at a dotted position below the top level of [`type`](paramref).
            private func PositionType(type ITypeSymbol?, position string) ITypeSymbol? {
                var current ITypeSymbol? = type
                for part in position.Split('.') {
                    let index = int32.Parse(part, System.Globalization.CultureInfo.InvariantCulture)
                    let arguments = PositionArguments(current)
                    current = if arguments != nil && index < arguments.Count { arguments[index] } else { nil }
                    if current == nil {
                        return nil
                    }
                }
                return current
            }

            // Returns the open type parameter at or above [`position`](paramref) in
            // [`type`](paramref), together with any remaining dotted suffix beneath it.
            private func FindEnclosingTypeParameterAtPosition(type ITypeSymbol?, position string)(
                TypeParam ITypeParameterSymbol?,
                Suffix string
            ) {
                var current ITypeSymbol? = type
                if current is ITypeParameterSymbol rootTp {
                    return (rootTp, position)
                }
                let parts = position.Split('.')
                for var i = 0; i < parts.Length; i++ {
                    let index = int32.Parse(parts[i], System.Globalization.CultureInfo.InvariantCulture)
                    let arguments = PositionArguments(current)
                    current = if arguments != nil && index < arguments.Count { arguments[index] } else { nil }
                    if current == nil {
                        return (nil, "")
                    }
                    if current is ITypeParameterSymbol tp {
                        let suffix = if i + 1 < parts.Length { string.Join(".", parts.Skip(i + 1)) } else { "" }
                        return (tp, suffix)
                    }
                }
                return (nil, "")
            }

            // Returns true when the destination gains a position.
            private func AddPositions(
                destinations Dictionary[ISymbol, HashSet[string]],
                destination ISymbol,
                positions HashSet[string]
            ) bool {
                if destinations.TryGetValue(destination, out var existing) {
                    let count = existing.Count
                    existing.UnionWith(positions)
                    return existing.Count > count
                }
                destinations.Add(destination, HashSet[string](positions, System.StringComparer.Ordinal))
                return true
            }

            // Records each nested position that gsc reads as `T!` in the declared type of
            // a frozen oblivious member (ADR-0186 §2). An oblivious concrete reference
            // position is platform. An open type parameter position takes the type argument
            // of the call (NullableFlagsBuilder.MergeDeclarationNullability), so its
            // positions come from the call (ObliviousPositionsOf). A stated position keeps
            // its own contract.
            private func CollectPlatformPositions(
                declared ITypeSymbol?,
                prefix string,
                positions HashSet[string],
                allowOpenTypeParameter bool = true
            ) {
                let arguments = PositionArguments(declared)
                if arguments == nil {
                    return
                }
                for var i = 0; i < arguments.Count; i++ {
                    let position = JoinPosition(prefix, IndexPosition(i))
                    if IsPlatformPosition(
                        arguments[i],
                        inArrayElement: declared is IArrayTypeSymbol,
                        allowOpenTypeParameter: allowOpenTypeParameter
                    ) {
                        positions.Add(position)
                    }
                    CollectPlatformPositions(arguments[i], position, positions, allowOpenTypeParameter)
                }
            }

            private func IsPlatformPosition(type ITypeSymbol, inArrayElement bool, allowOpenTypeParameter bool) bool {
                if type is ITypeParameterSymbol {
                    return !inArrayElement && allowOpenTypeParameter
                }
                return type.IsReferenceType && NullabilityImportAdapter.IsDeclaredOblivious(type)
            }

            private func CollectAnnotatedPositions(declared ITypeSymbol?, prefix string, positions HashSet[string]) {
                let arguments = PositionArguments(declared)
                if arguments == nil {
                    return
                }
                for var i = 0; i < arguments.Count; i++ {
                    let position = JoinPosition(prefix, IndexPosition(i))
                    if arguments[i].IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(arguments[i]) {
                        positions.Add(position)
                    }
                    CollectAnnotatedPositions(arguments[i], position, positions)
                }
            }

            private func CollectGTypeReferenceNullablePositions(
                type GTypeReference?,
                declared ITypeSymbol?,
                prefix string,
                positions HashSet[string]
            ) {
                if type == nil || declared == nil {
                    return
                }
                if prefix != "" && type.IsNullable {
                    positions.Add(prefix)
                }
                if type is ArrowTypeReference arrow &&
                    declared is INamedTypeSymbol{
                        TypeKind: TypeKind.Delegate,
                        DelegateInvokeMethod: {} invoke
                    } delegateSymbol &&
                    delegateSymbol.OriginalDefinition.DelegateInvokeMethod is {} invokeDef {
                    let bindings = TypeParameterMap()
                    for var i = 0;
                        i < arrow.ParameterTypes.Count &&
                            i < invokeDef.Parameters.Length &&
                            i < invoke.Parameters.Length;
                        i++ {
                        let paramPositions = ObliviousPositionSet()
                        if arrow.ParameterTypes[i].IsNullable {
                            paramPositions.Nullable.Add("")
                        }
                        CollectGTypeReferenceNullablePositions(
                            arrow.ParameterTypes[i],
                            TranslationContext.GetRawCSharpParameterType(
                                invoke.Parameters[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            "",
                            paramPositions.Nullable
                        )
                        if !paramPositions.IsEmpty {
                            Unify(
                                TranslationContext.GetRawCSharpParameterType(
                                    invokeDef.Parameters[i],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                TranslationContext.GetRawCSharpParameterType(
                                    invoke.Parameters[i],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                paramPositions,
                                bindings
                            )
                        }
                    }
                    if arrow.ReturnTypes.Count == 1 && !invoke.ReturnsVoid {
                        let retPositions = ObliviousPositionSet()
                        let isAsyncTask = arrow.IsAsync &&
                            IsGenericTaskLike(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                            )
                        let logicalRetType ITypeSymbol = if isAsyncTask {
                            (
                                TranslationContext.GetRawCSharpReturnType(
                                    invoke,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ) as INamedTypeSymbol
                            )!!.TypeArguments[0]
                        } else {
                            TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                        }
                        if arrow.ReturnTypes[0].IsNullable {
                            retPositions.Nullable.Add("")
                        }
                        CollectGTypeReferenceNullablePositions(
                            arrow.ReturnTypes[0],
                            logicalRetType,
                            "",
                            retPositions.Nullable
                        )
                        if !retPositions.IsEmpty {
                            let mappedRet = if isAsyncTask { Prefixed(retPositions, "0") } else { retPositions }
                            Unify(
                                TranslationContext.GetRawCSharpReturnType(
                                    invokeDef,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis),
                                mappedRet,
                                bindings
                            )
                        }
                    }
                    if bindings.Count > 0 {
                        let delegatePos = ObliviousPositionSet()
                        Substitute(delegateSymbol.OriginalDefinition, bindings, "", delegatePos)
                        for pos in delegatePos.Nullable {
                            if pos != "" {
                                positions.Add(JoinPosition(prefix, pos))
                            }
                        }
                    }
                    return
                }
                if type is TupleTypeReference tupleReference &&
                    declared is INamedTypeSymbol{IsTupleType: true} tupleSymbol &&
                    tupleReference.ElementTypes.Count == tupleSymbol.TupleElements.Length {
                    for var i = 0; i < tupleReference.ElementTypes.Count; i++ {
                        CollectGTypeReferenceNullablePositions(
                            tupleReference.ElementTypes[i],
                            TranslationContext.GetRawCSharpFieldType(
                                tupleSymbol.TupleElements[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            JoinPosition(prefix, TupleElementPosition(i)),
                            positions
                        )
                    }
                    return
                }
                if type is ArrayTypeReference array && declared is IArrayTypeSymbol arraySymbol {
                    CollectGTypeReferenceNullablePositions(
                        array.ElementType,
                        arraySymbol.ElementType,
                        JoinPosition(prefix, "0"),
                        positions
                    )
                    return
                }
                if type is NamedTypeReference named &&
                    declared is INamedTypeSymbol namedSymbol &&
                    named.TypeArguments.Count == namedSymbol.TypeArguments.Length {
                    if named.ContainingType != nil && namedSymbol.ContainingType != nil {
                        CollectGTypeReferenceNullablePositions(
                            named.ContainingType,
                            namedSymbol.ContainingType,
                            prefix,
                            positions
                        )
                    }
                    let offset = FlatTypeArguments(namedSymbol).Count - namedSymbol.TypeArguments.Length
                    for var i = 0; i < named.TypeArguments.Count; i++ {
                        CollectGTypeReferenceNullablePositions(
                            named.TypeArguments[i],
                            namedSymbol.TypeArguments[i],
                            JoinPosition(prefix, IndexPosition(offset + i)),
                            positions
                        )
                    }
                }
            }

            // A return or expression body stores its value in the enclosing method
            // or property. A lambda has no declaration that cs2gs can widen. An `async`
            // method stores it in its task's result.
            private func ReturnDestination(enclosing ISymbol?) ISymbol? {
                if enclosing is not IMethodSymbol method ||
                    method.ReturnsByRef ||
                    (
                        method.IsAsync &&
                            !IsGenericTaskLike(
                                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                            )
                    ) {
                    return nil
                }
                if method.MethodKind == MethodKind.PropertyGet {
                    return AccessorStorage(method)
                }
                return if method.MethodKind == MethodKind.Ordinary || method.MethodKind == MethodKind.LocalFunction {
                    method
                } else {
                    nil
                }
            }

            // The storage that a property, indexer, or event accessor reads and
            // writes: its property or event. The analysis records positions there,
            // so every lookup of a sink that is an accessor goes through this.
            private func AccessorStorage(symbol ISymbol?) ISymbol? -> if symbol is IMethodSymbol accessor &&
                (accessor.MethodKind == MethodKind.PropertyGet || accessor.MethodKind == MethodKind.PropertySet) &&
                accessor.AssociatedSymbol is IPropertySymbol property {
                property
            } else if symbol is IMethodSymbol eventAccessor &&
                (
                    eventAccessor.MethodKind == MethodKind.EventAdd ||
                        eventAccessor.MethodKind == MethodKind.EventRemove
                ) &&
                eventAccessor.AssociatedSymbol is IEventSymbol ev {
                ev
            } else {
                symbol
            }

            private func ReturnPrefix(enclosing ISymbol?) string -> if enclosing is IMethodSymbol method &&
                method.IsAsync {
                "0"
            } else {
                ""
            }

            // Whether an oblivious reference local preserves a flow-nullable top level
            // unasserted (`let value string? = source()`) in both declaration emission
            // and `ObliviousContainerFlow` propagation.
            private func ObliviousLocalPreservesFlowTopLevel(
                local ILocalSymbol,
                initializer ExpressionSyntax,
                model SemanticModel
            ) bool {
                if !TranslationContext
                    .GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType ||
                    model.GetNullableContext(initializer.SpanStart).HasFlag(NullableContext.AnnotationsEnabled) {
                    return false
                }
                let unwrapped = Unparenthesize(initializer)
                return !(
                    unwrapped is (IdentifierNameSyntax or MemberAccessExpressionSyntax) &&
                        ArgumentStorageSymbol(unwrapped, model) is (IFieldSymbol or IPropertySymbol or IParameterSymbol)
                )
            }

            // The translator emits a local type clause for an initializer only when the
            // C# type differs from the initializer type or states an outer `?`
            // (TranslateLocalDeclaration).
            private func LocalInitializerStatesType(local ILocalSymbol, initializerType ITypeSymbol?) bool ->
            !IsImplicitlyTypedLocal(local) &&
                (
                    !SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis),
                        initializerType
                    ) ||
                        NullabilityImportAdapter.IsDeclaredNullable(
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
                        )
                )

            private func StorageType(symbol ISymbol?) ITypeSymbol? -> switch symbol {
                case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                    local,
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
                case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                    ev,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                default: default(ITypeSymbol?)
            }

            // The value and the storage have the same container: arrays of one rank, or
            // constructions of one generic definition.
            private func SameContainerShape(source ITypeSymbol?, storage ITypeSymbol?) bool {
                if source is IArrayTypeSymbol sourceArray {
                    return storage is IArrayTypeSymbol storageArray &&
                        sourceArray.Rank == storageArray.Rank &&
                        (
                            !(
                                sourceArray.ElementType is IArrayTypeSymbol ||
                                    storageArray.ElementType is IArrayTypeSymbol
                            ) ||
                                SameContainerShape(sourceArray.ElementType, storageArray.ElementType)
                        )
                }
                return source is INamedTypeSymbol sourceNamed &&
                    storage is INamedTypeSymbol storageNamed &&
                    FlatTypeArguments(sourceNamed).Count > 0 &&
                    SymbolEqualityComparer.Default.Equals(
                        (sourceNamed.TupleUnderlyingType ?? sourceNamed).OriginalDefinition,
                        (storageNamed.TupleUnderlyingType ?? storageNamed).OriginalDefinition
                    )
            }

            private func CollectSinkArms(value ExpressionSyntax, arms List[ExpressionSyntax]) {
                var current ExpressionSyntax? = Unparenthesize(value)
                while current is PostfixUnaryExpressionSyntax suppression &&
                    suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    current = Unparenthesize(suppression.Operand)
                }
                if current == nil {
                    return
                }
                if current is ConditionalExpressionSyntax cond {
                    CollectSinkArms(cond.WhenTrue, arms)
                    CollectSinkArms(cond.WhenFalse, arms)
                    return
                }
                if current is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                    CollectSinkArms(coalesce.Left, arms)
                    CollectSinkArms(coalesce.Right, arms)
                    return
                }
                if current is SwitchExpressionSyntax sw {
                    for arm in sw.Arms {
                        CollectSinkArms(arm.Expression, arms)
                    }
                    return
                }
                arms.Add(current)
            }

            private func IsSafeCompilationLocalHelperMethod(
                method IMethodSymbol,
                compilation Compilation,
                flow ObliviousContainerFlow,
                methodGroupConvertedMethods HashSet[ISymbol]?
            ) bool {
                let def = method.OriginalDefinition
                if def.MethodKind != MethodKind.Ordinary && def.MethodKind != MethodKind.LocalFunction {
                    return false
                }
                if def.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                    !SymbolEqualityComparer.Default.Equals(def.ContainingAssembly, compilation.Assembly) {
                    return false
                }
                if def.IsVirtual ||
                    def.IsAbstract ||
                    def.IsOverride ||
                    def.IsExtern ||
                    def.IsPartialDefinition ||
                    def.PartialDefinitionPart != nil ||
                    !def.ExplicitInterfaceImplementations.IsEmpty {
                    return false
                }
                if methodGroupConvertedMethods != nil && methodGroupConvertedMethods.Contains(def) {
                    return false
                }
                if def.MethodKind == MethodKind.LocalFunction {
                    return true
                }
                if IsExportedCompilationSymbol(def, compilation) {
                    return false
                }
                flow.Groups ??= ObliviousSignatureGroups(compilation)
                let root = flow.Groups!!.Find(def)
                return flow.Groups!!.Members(root).Count <= 1
            }

            private func IsExportedCompilationSymbol(symbol ISymbol, compilation Compilation) bool {
                let hasFriendAssembly = HasInternalsVisibleTo(compilation.Assembly)
                let memberAccessible = switch symbol.DeclaredAccessibility {
                    case Accessibility.Public, Accessibility.Protected, Accessibility.ProtectedOrInternal: true
                    case Accessibility.Internal, Accessibility.ProtectedAndInternal: hasFriendAssembly
                    default: false
                }
                if !memberAccessible {
                    return false
                }
                for var current INamedTypeSymbol? = symbol.ContainingType;
                    current != nil;
                    current = current!!.ContainingType {
                    if current.IsFileLocal {
                        return false
                    }
                    let typeAccessible = switch current.DeclaredAccessibility {
                        case Accessibility.Public, Accessibility.Protected, Accessibility.ProtectedOrInternal: true
                        case Accessibility.Internal, Accessibility.ProtectedAndInternal: hasFriendAssembly
                        default: false
                    }
                    if !typeAccessible {
                        return false
                    }
                }
                return true
            }

            private func HasInternalsVisibleTo(assembly IAssemblySymbol) bool {
                for attr in assembly.GetAttributes() {
                    if attr.AttributeClass?.ToDisplayString() ==
                    "System.Runtime.CompilerServices.InternalsVisibleToAttribute" {
                        return true
                    }
                }
                return false
            }

            private func MentionsSpecificTypeParameter(type ITypeSymbol?, target ITypeParameterSymbol) bool {
                if type == nil {
                    return false
                }
                if type is ITypeParameterSymbol tp &&
                    SymbolEqualityComparer.Default.Equals(tp.OriginalDefinition, target.OriginalDefinition) {
                    return true
                }
                if type is IPointerTypeSymbol ptr {
                    return MentionsSpecificTypeParameter(ptr.PointedAtType, target)
                }
                if type is IFunctionPointerTypeSymbol fnPtr {
                    if MentionsSpecificTypeParameter(
                        TranslationContext.GetRawCSharpReturnType(fnPtr.Signature, RawRoslynTypeReason.PrePassAnalysis),
                        target
                    ) {
                        return true
                    }
                    for param in fnPtr.Signature.Parameters {
                        if MentionsSpecificTypeParameter(
                            TranslationContext.GetRawCSharpParameterType(param, RawRoslynTypeReason.PrePassAnalysis),
                            target
                        ) {
                            return true
                        }
                    }
                    return false
                }
                let arguments = PositionArguments(type)
                return arguments != nil &&
                    arguments.Any((arg ITypeSymbol) -> MentionsSpecificTypeParameter(arg, target))
            }

            private func CheckSymbolForRelaxedTypeParameter(symbol ISymbol?, tp ITypeParameterSymbol) bool {
                if symbol == nil {
                    return true
                }
                if symbol is ITypeSymbol typeSym {
                    return !TypeUsesTypeParameterInForbiddingConstraint(typeSym, tp)
                }
                if symbol is IMethodSymbol methodSym {
                    if methodSym.ContainingType != nil &&
                        TypeUsesTypeParameterInForbiddingConstraint(methodSym.ContainingType, tp) {
                        return false
                    }
                    if methodSym.IsGenericMethod {
                        let targetDef = methodSym.OriginalDefinition
                        for var i = 0; i < targetDef.TypeParameters.Length && i < methodSym.TypeArguments.Length; i++ {
                            let targetTp = targetDef.TypeParameters[i]
                            let targetArg = methodSym.TypeArguments[i]
                            if SymbolEqualityComparer.Default.Equals(targetArg, tp) &&
                                !SymbolEqualityComparer.Default.Equals(targetTp.OriginalDefinition, tp) &&
                                NullableTypeArgumentViolatesTranslatedConstraints(targetTp) {
                                return false
                            }
                            if TypeUsesTypeParameterInForbiddingConstraint(targetArg, tp) {
                                return false
                            }
                        }
                    }
                    return true
                }
                return symbol.ContainingType == nil ||
                    !TypeUsesTypeParameterInForbiddingConstraint(symbol.ContainingType, tp)
            }

            private func IsSafeConversionForRelaxedTypeParameter(
                convOp IConversionOperation,
                operandType ITypeSymbol?,
                targetType ITypeSymbol?,
                tp ITypeParameterSymbol
            ) bool {
                if convOp.Conversion.IsIdentity {
                    return true
                }
                if targetType == nil {
                    return false
                }
                if operandType == nil {
                    return (
                        convOp.Operand is ILiteralOperation lit &&
                            lit.ConstantValue.HasValue &&
                            lit.ConstantValue.Value == nil
                    ) ||
                        convOp.Operand is IDefaultValueOperation
                }
                // Direct `T` value converting to `T` or a declared-nullable reference type (`object?`).
                if SymbolEqualityComparer.Default.Equals(operandType, tp) {
                    return SymbolEqualityComparer.Default.Equals(targetType, tp) ||
                        NullabilityImportAdapter.IsDeclaredNullable(targetType)
                }
                if SymbolEqualityComparer.Default.Equals(targetType, tp) {
                    return (
                        convOp.Operand is ILiteralOperation lit &&
                            lit.ConstantValue.HasValue &&
                            lit.ConstantValue.Value == nil
                    ) ||
                        convOp.Operand is IDefaultValueOperation
                }
                // Any composite conversion involving `tp` (on either source or target side, e.g.
                // `Func<T, T> -> Func<T, object>`, `Action<object> -> Action<T>`, `T[] -> IEnumerable<object>`)
                // is safe only when every occurrence of `tp` is preserved symmetrically.
                return !TypeUsesTypeParameterInForbiddingConstraint(targetType, tp) &&
                    PreservesEveryOccurrenceOfTypeParameter(operandType, targetType, tp)
            }

            private func PreservesEveryOccurrenceOfTypeParameter(
                src ITypeSymbol,
                dst ITypeSymbol,
                tp ITypeParameterSymbol
            ) bool {
                let srcMentions = MentionsSpecificTypeParameter(src, tp)
                let dstMentions = MentionsSpecificTypeParameter(dst, tp)
                if !srcMentions && !dstMentions {
                    return true
                }
                if SymbolEqualityComparer.Default.Equals(src, tp) || SymbolEqualityComparer.Default.Equals(dst, tp) {
                    return SymbolEqualityComparer.Default.Equals(src, tp) &&
                        SymbolEqualityComparer.Default.Equals(dst, tp)
                }
                if src is IPointerTypeSymbol srcPtr && dst is IPointerTypeSymbol dstPtr {
                    return PreservesEveryOccurrenceOfTypeParameter(srcPtr.PointedAtType, dstPtr.PointedAtType, tp)
                }
                if src is IFunctionPointerTypeSymbol srcFn && dst is IFunctionPointerTypeSymbol dstFn {
                    if srcFn.Signature.Parameters.Length != dstFn.Signature.Parameters.Length {
                        return false
                    }
                    if !PreservesEveryOccurrenceOfTypeParameter(
                        TranslationContext.GetRawCSharpReturnType(srcFn.Signature, RawRoslynTypeReason.PrePassAnalysis),
                        TranslationContext.GetRawCSharpReturnType(dstFn.Signature, RawRoslynTypeReason.PrePassAnalysis),
                        tp
                    ) {
                        return false
                    }
                    for var i = 0; i < srcFn.Signature.Parameters.Length; i++ {
                        if !PreservesEveryOccurrenceOfTypeParameter(
                            TranslationContext.GetRawCSharpParameterType(
                                srcFn.Signature.Parameters[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            TranslationContext.GetRawCSharpParameterType(
                                dstFn.Signature.Parameters[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            tp
                        ) {
                            return false
                        }
                    }
                    return true
                }
                if src is IArrayTypeSymbol srcArr {
                    if dst is IArrayTypeSymbol dstArr && srcArr.Rank == dstArr.Rank {
                        return PreservesEveryOccurrenceOfTypeParameter(srcArr.ElementType, dstArr.ElementType, tp)
                    }
                    if srcArr.Rank == 1 &&
                        dst is INamedTypeSymbol{TypeArguments: {Length: 1}} dstNamed &&
                        dstNamed
                            .OriginalDefinition
                            .SpecialType is (
                                SpecialType.System_Collections_Generic_IEnumerable_T or
                                    SpecialType.System_Collections_Generic_IReadOnlyList_T or
                                    SpecialType.System_Collections_Generic_IReadOnlyCollection_T or
                                    SpecialType.System_Collections_Generic_IList_T or
                                    SpecialType.System_Collections_Generic_ICollection_T
                            ) {
                        return PreservesEveryOccurrenceOfTypeParameter(
                            srcArr.ElementType,
                            dstNamed.TypeArguments[0],
                            tp
                        )
                    }
                    return false
                }
                if src is INamedTypeSymbol srcNamed && dst is INamedTypeSymbol dstNamed {
                    if SymbolEqualityComparer.Default.Equals(srcNamed.OriginalDefinition, dstNamed.OriginalDefinition) {
                        let srcArgs = FlatTypeArguments(srcNamed)
                        let dstArgs = FlatTypeArguments(dstNamed)
                        if srcArgs.Count != dstArgs.Count {
                            return false
                        }
                        for var i = 0; i < srcArgs.Count; i++ {
                            if !PreservesEveryOccurrenceOfTypeParameter(srcArgs[i], dstArgs[i], tp) {
                                return false
                            }
                        }
                        return true
                    }
                    if IsSingleElementGenericContainerType(srcNamed) && IsCovariantOneArgSequenceInterface(dstNamed) {
                        return PreservesEveryOccurrenceOfTypeParameter(
                            srcNamed.TypeArguments[0],
                            dstNamed.TypeArguments[0],
                            tp
                        )
                    }
                }
                return false
            }

            private func TypeMentionsAnnotatedTypeParameter(type ITypeSymbol?, target ITypeParameterSymbol) bool {
                if type == nil {
                    return false
                }
                if type is ITypeParameterSymbol tp &&
                    SymbolEqualityComparer.Default.Equals(tp.OriginalDefinition, target.OriginalDefinition) {
                    return NullabilityImportAdapter.IsDeclaredNullable(type)
                }
                if type is IPointerTypeSymbol ptr {
                    return TypeMentionsAnnotatedTypeParameter(ptr.PointedAtType, target)
                }
                if type is IFunctionPointerTypeSymbol fnPtr {
                    if TypeMentionsAnnotatedTypeParameter(
                        TranslationContext.GetRawCSharpReturnType(fnPtr.Signature, RawRoslynTypeReason.PrePassAnalysis),
                        target
                    ) {
                        return true
                    }
                    for param in fnPtr.Signature.Parameters {
                        if TypeMentionsAnnotatedTypeParameter(
                            TranslationContext.GetRawCSharpParameterType(param, RawRoslynTypeReason.PrePassAnalysis),
                            target
                        ) {
                            return true
                        }
                    }
                    return false
                }
                let arguments = PositionArguments(type)
                return arguments != nil &&
                    arguments.Any((arg ITypeSymbol) -> TypeMentionsAnnotatedTypeParameter(arg, target))
            }

            private func TypeUsesTypeParameterInForbiddingConstraint(
                type ITypeSymbol?,
                target ITypeParameterSymbol
            ) bool {
                if type == nil {
                    return false
                }
                if type is IArrayTypeSymbol arr {
                    return TypeUsesTypeParameterInForbiddingConstraint(arr.ElementType, target)
                }
                if type is IPointerTypeSymbol ptr {
                    return TypeUsesTypeParameterInForbiddingConstraint(ptr.PointedAtType, target)
                }
                if type is IFunctionPointerTypeSymbol fnPtr {
                    if TypeUsesTypeParameterInForbiddingConstraint(
                        TranslationContext.GetRawCSharpReturnType(fnPtr.Signature, RawRoslynTypeReason.PrePassAnalysis),
                        target
                    ) {
                        return true
                    }
                    for param in fnPtr.Signature.Parameters {
                        if TypeUsesTypeParameterInForbiddingConstraint(
                            TranslationContext.GetRawCSharpParameterType(param, RawRoslynTypeReason.PrePassAnalysis),
                            target
                        ) {
                            return true
                        }
                    }
                    return false
                }
                if type is INamedTypeSymbol named {
                    let def = named.OriginalDefinition
                    let flatParams = FlatTypeArguments(def)
                    let flatArgs = FlatTypeArguments(named)
                    let count = Math.Min(flatParams.Count, flatArgs.Count)
                    for var i = 0; i < count; i++ {
                        let arg = flatArgs[i]
                        if arg is ITypeParameterSymbol argTp &&
                            SymbolEqualityComparer.Default.Equals(
                                argTp.OriginalDefinition,
                                target.OriginalDefinition
                            ) &&
                            flatParams[i] is ITypeParameterSymbol paramTp &&
                            !SymbolEqualityComparer.Default.Equals(
                                paramTp.OriginalDefinition,
                                target.OriginalDefinition
                            ) &&
                            NullableTypeArgumentViolatesTranslatedConstraints(paramTp, named) {
                            return true
                        }
                        if TypeUsesTypeParameterInForbiddingConstraint(arg, target) {
                            return true
                        }
                    }
                }
                return false
            }

            private func IsSafeUsageOfRelaxedTypeParameterValue(op IOperation, tp ITypeParameterSymbol) bool {
                var current IOperation = op
                var parent IOperation? = current.Parent
                while parent is IParenthesizedOperation {
                    current = parent
                    parent = current.Parent
                }
                if parent == nil {
                    return true
                }
                if parent is IConditionalAccessOperation condAccess &&
                    object.ReferenceEquals(condAccess.Operation, current) {
                    return true
                }
                if parent is IReturnOperation ||
                    parent is IVariableInitializerOperation ||
                    parent is IArrayInitializerOperation ||
                    parent is ICollectionExpressionOperation {
                    return true
                }
                if parent is ISimpleAssignmentOperation assign {
                    if object.ReferenceEquals(assign.Target, current) {
                        return true
                    }
                    let targetType = TranslationContext.GetRawCSharpOpType(
                        assign.Target,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    return targetType != nil &&
                        (
                            SymbolEqualityComparer.Default.Equals(targetType, tp) ||
                                NullabilityImportAdapter.IsDeclaredNullable(targetType)
                        )
                }
                if parent is IBinaryOperation binary {
                    return binary.OperatorKind == BinaryOperatorKind.Equals ||
                        binary.OperatorKind == BinaryOperatorKind.NotEquals
                }
                if parent is IIsPatternOperation isPattern && object.ReferenceEquals(isPattern.Value, current) {
                    return isPattern.Pattern is IConstantPatternOperation constPat &&
                        constPat.Value.ConstantValue.HasValue &&
                        constPat.Value.ConstantValue.Value == nil
                }
                if parent is ICoalesceOperation || parent is IConditionalOperation {
                    return true
                }
                if parent is IConversionOperation conv {
                    let targetType = TranslationContext.GetRawCSharpOpType(conv, RawRoslynTypeReason.PrePassAnalysis)
                    return targetType != nil &&
                        (
                            SymbolEqualityComparer.Default.Equals(targetType, tp) ||
                                NullabilityImportAdapter.IsDeclaredNullable(targetType)
                        )
                }
                if parent is IArgumentOperation argOp && argOp.Parameter != nil {
                    let paramType = TranslationContext.GetRawCSharpParameterType(
                        argOp.Parameter!!,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    return SymbolEqualityComparer.Default.Equals(paramType, tp) ||
                        NullabilityImportAdapter.IsDeclaredNullable(paramType)
                }
                return false
            }

            private func IsCovariantOneArgSequenceInterface(type ITypeSymbol?) bool ->
            type is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named &&
                named
                    .OriginalDefinition
                    .SpecialType is (
                        SpecialType.System_Collections_Generic_IEnumerable_T or
                            SpecialType.System_Collections_Generic_IReadOnlyCollection_T or
                            SpecialType.System_Collections_Generic_IReadOnlyList_T
                    )

            // Maps nullable positions required by `sinkType` onto the corresponding
            // inner positions of `sourceType` that must be widened to eliminate GS0155.
            // Covariant 1-arg sequence interfaces (`IEnumerable<T>`, `IReadOnlyList<T>`,
            // `IReadOnlyCollection<T>`) only require widening positions strictly below
            // `"0"`, because top-level element widening at `"0"` is already covariant.
            private func MapSinkPositionsToSourceContainer(
                sourceType ITypeSymbol?,
                sinkType ITypeSymbol?,
                sinkPositions HashSet[string]
            ) HashSet[string] {
                let result = HashSet[string](System.StringComparer.Ordinal)
                if sourceType == nil || sinkType == nil || sinkPositions.Count == 0 {
                    return result
                }
                if IsCovariantOneArgSequenceInterface(sinkType) &&
                    (sourceType is IArrayTypeSymbol{Rank: 1} || IsSingleElementGenericContainerType(sourceType)) {
                    let srcElem = PositionType(sourceType, "0")
                    let dstElem = PositionType(sinkType, "0")
                    if srcElem == nil || dstElem == nil {
                        return result
                    }
                    let innerSink = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(sinkPositions, "0", innerSink)
                    innerSink.Remove("")
                    if innerSink.Count == 0 {
                        return result
                    }
                    let mappedInner = MapSinkPositionsToSourceContainer(srcElem, dstElem, innerSink)
                    for pos in mappedInner {
                        result.Add(JoinPosition("0", pos))
                    }
                    return result
                }
                if SameContainerShape(sourceType, sinkType) {
                    for pos in sinkPositions {
                        if pos != "" && PositionType(sourceType, pos) != nil {
                            result.Add(pos)
                        }
                    }
                }
                return result
            }

            // Reports whether `sinkType` (with nullable positions `sinkPositions`) accepts
            // `sourceType` after `sourceType` is widened at `required`.
            private func SinkAcceptsWidenedSourcePositions(
                sourceType ITypeSymbol?,
                sinkType ITypeSymbol?,
                sinkPositions HashSet[string],
                required HashSet[string]
            ) bool {
                if required.Count == 0 {
                    return true
                }
                if sourceType == nil || sinkType == nil {
                    return false
                }
                if sinkType.SpecialType == SpecialType.System_Object {
                    return true
                }
                if IsCovariantOneArgSequenceInterface(sinkType) &&
                    (sourceType is IArrayTypeSymbol{Rank: 1} || IsSingleElementGenericContainerType(sourceType)) {
                    let srcElem = PositionType(sourceType, "0")
                    let dstElem = PositionType(sinkType, "0")
                    if dstElem?.SpecialType == SpecialType.System_Object {
                        return !required.Contains("0") || sinkPositions.Contains("0")
                    }
                    if srcElem == nil || dstElem == nil {
                        return false
                    }
                    if required.Contains("0") && !sinkPositions.Contains("0") {
                        return false
                    }
                    let innerRequired = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(required, "0", innerRequired)
                    innerRequired.Remove("")
                    if innerRequired.Count == 0 {
                        return true
                    }
                    let innerSink = HashSet[string](System.StringComparer.Ordinal)
                    SubtreeInto(sinkPositions, "0", innerSink)
                    innerSink.Remove("")
                    return SinkAcceptsWidenedSourcePositions(srcElem, dstElem, innerSink, innerRequired)
                }
                if SameContainerShape(sourceType, sinkType) {
                    return required.IsSubsetOf(sinkPositions)
                }
                return false
            }

            private func CallerSiteAcceptsWidenedReturn(
                call InvocationExpressionSyntax,
                model SemanticModel,
                retType ITypeSymbol,
                required HashSet[string],
                edgeByValue Dictionary[
                    ExpressionSyntax,
                    List[(Destination ISymbol?, Value ExpressionSyntax, Model SemanticModel, Prefix string, Kind int32)]
                ],
                flow ObliviousContainerFlow,
                compilation Compilation
            ) bool {
                var current ExpressionSyntax = call
                while true {
                    if current.Parent is ParenthesizedExpressionSyntax paren {
                        current = paren
                        continue
                    }
                    if current.Parent is PostfixUnaryExpressionSyntax suppression &&
                        suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                        current = suppression
                        continue
                    }
                    if current.Parent is ConditionalExpressionSyntax cond &&
                        (
                            object.ReferenceEquals(cond.WhenTrue, current) ||
                                object.ReferenceEquals(cond.WhenFalse, current)
                        ) {
                        current = cond
                        continue
                    }
                    if current.Parent is BinaryExpressionSyntax coalesce &&
                        coalesce.IsKind(SyntaxKind.CoalesceExpression) &&
                        (
                            object.ReferenceEquals(coalesce.Left, current) ||
                                object.ReferenceEquals(coalesce.Right, current)
                        ) {
                        current = coalesce
                        continue
                    }
                    if current.Parent is SwitchExpressionArmSyntax arm &&
                        object.ReferenceEquals(arm.Expression, current) &&
                        arm.Parent is SwitchExpressionSyntax sw {
                        current = sw
                        continue
                    }
                    break
                }
                if current.Parent is ExpressionStatementSyntax {
                    return true
                }
                if current.Parent is BinaryExpressionSyntax bin &&
                    (bin.IsKind(SyntaxKind.EqualsExpression) || bin.IsKind(SyntaxKind.NotEqualsExpression)) {
                    let other = if object.ReferenceEquals(bin.Left, current) { bin.Right } else { bin.Left }
                    if other is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.NullLiteralExpression) {
                        return true
                    }
                }
                if current.Parent is MemberAccessExpressionSyntax member &&
                    object.ReferenceEquals(member.Expression, current) &&
                    !(member.Parent is InvocationExpressionSyntax) &&
                    member.Name.Identifier.ValueText is ("Count" or "Length") &&
                    model.GetSymbolInfo(member).Symbol is IPropertySymbol countProp {
                    let countPropType = TranslationContext.GetRawCSharpPropertyType(
                        countProp,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    if countPropType.SpecialType == SpecialType.System_Int32 ||
                        countPropType.SpecialType == SpecialType.System_Int64 {
                        return true
                    }
                }
                if edgeByValue.TryGetValue(current, out var matchingEdges) && matchingEdges.Count > 0 {
                    var allMatch = true
                    for edge in matchingEdges {
                        if (edge.Kind != 0 && edge.Kind != 1) || edge.Prefix != "" || edge.Destination == nil {
                            allMatch = false
                            break
                        }
                        let dest = UnreducedDefinition(edge.Destination!!)
                        let destType ITypeSymbol? = StorageType(dest)
                        if destType == nil {
                            allMatch = false
                            break
                        }
                        if destType.SpecialType == SpecialType.System_Object {
                            continue
                        }
                        let destNullable = HashSet[string](System.StringComparer.Ordinal)
                        CollectAnnotatedPositions(destType, "", destNullable)
                        if flow.TryGetDestinations(dest, out var destFlowPos) {
                            destNullable.UnionWith(destFlowPos)
                        }
                        if SignatureKey(flow, dest, compilation) is {} destKey &&
                            flow.TryGetDestinations(destKey, out var destKeyPos) {
                            destNullable.UnionWith(destKeyPos)
                        }
                        destNullable.Remove("")
                        if !SinkAcceptsWidenedSourcePositions(retType, destType, destNullable, required) {
                            allMatch = false
                            break
                        }
                    }
                    if allMatch {
                        return true
                    }
                }
                return false
            }

            private func IsNullPreservingElementOperation(operation IOperation?) bool {
                return switch operation {
                    case conversion is IConversionOperation: ObliviousNullabilityAnalyzer.CanForwardCastOperandNullability(
                        conversion
                    ) &&
                        IsNullPreservingElementOperation(conversion.Operand)
                    case parenthesized is IParenthesizedOperation: IsNullPreservingElementOperation(
                        parenthesized.Operand
                    )
                    case literal is ILiteralOperation: literal.ConstantValue.HasValue &&
                        literal.ConstantValue.Value == nil
                    case defaultOp is IDefaultValueOperation: TranslationContext.GetRawCSharpOpType(
                        defaultOp,
                        RawRoslynTypeReason.PrePassAnalysis
                    ) != nil &&
                        !ObliviousNullabilityAnalyzer.IsNonNullableValueType(
                            TranslationContext.GetRawCSharpOpType(defaultOp, RawRoslynTypeReason.PrePassAnalysis)
                        )
                    default: false
                }
            }

            private func HasNonNullNestedReferencePosition(type ITypeSymbol?) bool {
                let arguments = PositionArguments(type)
                return arguments != nil &&
                    arguments.Any(
                        (argument ITypeSymbol) -> IsNonNullReferencePosition(argument, includeOblivious: true) ||
                            HasNonNullNestedReferencePosition(argument)
                    )
            }

            private func IsNonNullReferencePosition(
                type ITypeSymbol,
                includeOblivious bool = false
            ) bool -> type.IsReferenceType &&
                type is not ITypeParameterSymbol &&
                (
                    NullabilityImportAdapter.IsDeclaredNonNull(type) ||
                        (includeOblivious && NullabilityImportAdapter.IsDeclaredOblivious(type))
                )

            private func TryGetInvokedDelegateStorage(expression ExpressionSyntax, model SemanticModel) ISymbol? {
                let unwrapped = Unparenthesize(expression)
                if unwrapped is InvocationExpressionSyntax invocation &&
                    model.GetSymbolInfo(invocation).Symbol is IMethodSymbol{MethodKind: MethodKind.DelegateInvoke} {
                    let target ExpressionSyntax = switch invocation.Expression {
                        case member is MemberAccessExpressionSyntax when member.Name.Identifier.ValueText == "Invoke":
                        member.Expression
                        default: invocation.Expression
                    }
                    return ArgumentStorageSymbol(target, model)
                }
                if unwrapped is ConditionalAccessExpressionSyntax conditional &&
                    conditional.WhenNotNull is InvocationExpressionSyntax{
                        Expression: MemberBindingExpressionSyntax{Name: {Identifier: {ValueText: "Invoke"}}}
                    } {
                    return ArgumentStorageSymbol(conditional.Expression, model)
                }
                return nil
            }

            // Makes each recorded nested position nullable. The top level keeps its
            // nullability.
            private func PromoteNestedPositions(
                type GTypeReference?,
                declared ITypeSymbol?,
                positions HashSet[string],
                prefix string
            ) GTypeReference? {
                if type is ArrowTypeReference arrow &&
                    declared is INamedTypeSymbol{
                        TypeKind: TypeKind.Delegate,
                        DelegateInvokeMethod: {} invoke
                    } delegateSymbol &&
                    delegateSymbol.OriginalDefinition.DelegateInvokeMethod is {} invokeDef {
                    let bindings = TypeParameterMap()
                    let posSet = ObliviousPositionSet()
                    if prefix == "" {
                        posSet.Nullable.UnionWith(positions)
                    } else {
                        let trimPrefix = prefix.Substring(0, prefix.Length - 1)
                        SubtreeInto(positions, trimPrefix, posSet.Nullable)
                    }
                    let flatParams = FlatTypeArguments(delegateSymbol.OriginalDefinition)
                    for var i = 0; i < flatParams.Count; i++ {
                        if flatParams[i] is ITypeParameterSymbol tp {
                            bindings[tp] = Subtree(posSet, IndexPosition(i))
                        }
                    }
                    let newParams = List[GTypeReference](arrow.ParameterTypes.Count)
                    var arrowChanged = false
                    for var i = 0; i < arrow.ParameterTypes.Count; i++ {
                        var paramType = arrow.ParameterTypes[i]
                        if i < invokeDef.Parameters.Length && i < invoke.Parameters.Length {
                            let paramPos = ObliviousPositionSet()
                            Substitute(
                                TranslationContext.GetRawCSharpParameterType(
                                    invokeDef.Parameters[i],
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                bindings,
                                "",
                                paramPos
                            )
                            if paramPos.Nullable.Count > 0 {
                                let promoted = PromoteNestedPositions(
                                    paramType,
                                    TranslationContext.GetRawCSharpParameterType(
                                        invoke.Parameters[i],
                                        RawRoslynTypeReason.PrePassAnalysis
                                    ),
                                    paramPos.Nullable,
                                    ""
                                )!!
                                paramType = if paramPos.Nullable.Contains("") &&
                                    !promoted.IsNullable &&
                                    TranslationContext
                                        .GetRawCSharpParameterType(
                                            invoke.Parameters[i],
                                            RawRoslynTypeReason.PrePassAnalysis
                                        )
                                        .IsReferenceType {
                                    MakeNullable(promoted)!!
                                } else {
                                    promoted
                                }
                                arrowChanged |= !object.ReferenceEquals(paramType, arrow.ParameterTypes[i])
                            }
                        }
                        newParams.Add(paramType)
                    }
                    let newReturns = List[GTypeReference](arrow.ReturnTypes.Count)
                    if arrow.ReturnTypes.Count == 1 && !invoke.ReturnsVoid {
                        var retType = arrow.ReturnTypes[0]
                        let retPos = ObliviousPositionSet()
                        Substitute(
                            TranslationContext.GetRawCSharpReturnType(invokeDef, RawRoslynTypeReason.PrePassAnalysis),
                            bindings,
                            "",
                            retPos
                        )
                        let effectiveRetPos = if arrow.IsAsync &&
                            IsGenericTaskLike(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                            ) {
                            Subtree(retPos, "0")
                        } else {
                            retPos
                        }
                        let logicalRetType ITypeSymbol = if arrow.IsAsync &&
                            IsGenericTaskLike(
                                TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                            ) {
                            (
                                TranslationContext.GetRawCSharpReturnType(
                                    invoke,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ) as INamedTypeSymbol
                            )!!.TypeArguments[0]
                        } else {
                            TranslationContext.GetRawCSharpReturnType(invoke, RawRoslynTypeReason.PrePassAnalysis)
                        }
                        if effectiveRetPos.Nullable.Count > 0 {
                            let promoted = PromoteNestedPositions(
                                retType,
                                logicalRetType,
                                effectiveRetPos.Nullable,
                                ""
                            )!!
                            retType = if effectiveRetPos.Nullable.Contains("") &&
                                !promoted.IsNullable &&
                                logicalRetType.IsReferenceType {
                                MakeNullable(promoted)!!
                            } else {
                                promoted
                            }
                            arrowChanged |= !object.ReferenceEquals(retType, arrow.ReturnTypes[0])
                        }
                        newReturns.Add(retType)
                    } else {
                        newReturns.AddRange(arrow.ReturnTypes)
                    }
                    return if arrowChanged {
                        cast[GTypeReference](
                            ArrowTypeReference(newParams, newReturns, arrow.IsAsync){IsNullable = arrow.IsNullable}
                        )
                    } else {
                        type
                    }
                }
                // A tuple states each element's positions below the element's index.
                if type is TupleTypeReference tupleReference &&
                    declared is INamedTypeSymbol{IsTupleType: true} tupleSymbol &&
                    tupleReference.ElementTypes.Count == tupleSymbol.TupleElements.Length {
                    let elementTypes = List[GTypeReference](tupleReference.ElementTypes.Count)
                    var tupleChanged = false
                    for var i = 0; i < tupleReference.ElementTypes.Count; i++ {
                        let elementType = PromoteNestedPosition(
                            tupleReference.ElementTypes[i],
                            TranslationContext.GetRawCSharpFieldType(
                                tupleSymbol.TupleElements[i],
                                RawRoslynTypeReason.PrePassAnalysis
                            ),
                            positions,
                            prefix + TupleElementPosition(i)
                        )
                        tupleChanged |= !object.ReferenceEquals(elementType, tupleReference.ElementTypes[i])
                        elementTypes.Add(elementType)
                    }
                    return if tupleChanged {
                        cast[GTypeReference](
                            TupleTypeReference(elementTypes, tupleReference.ElementNames){
                                IsNullable = tupleReference.IsNullable
                            }
                        )
                    } else {
                        type
                    }
                }
                if type is ArrayTypeReference array && declared is IArrayTypeSymbol arraySymbol {
                    let element = PromoteNestedPosition(
                        array.ElementType,
                        arraySymbol.ElementType,
                        positions,
                        prefix + "0"
                    )
                    return if object.ReferenceEquals(element, array.ElementType) {
                        type
                    } else {
                        cast[GTypeReference](ArrayTypeReference(element, array.Rank){IsNullable = array.IsNullable})
                    }
                }
                if type is NamedTypeReference named &&
                    declared is INamedTypeSymbol namedSymbol &&
                    named.TypeArguments.Count == namedSymbol.TypeArguments.Length &&
                    (named.TypeArguments.Count > 0 || named.ContainingType != nil) {
                    let containingType = if named.ContainingType != nil && namedSymbol.ContainingType != nil {
                        PromoteNestedPositions(named.ContainingType, namedSymbol.ContainingType, positions, prefix)
                    } else {
                        named.ContainingType
                    }
                    let offset = FlatTypeArguments(namedSymbol).Count - namedSymbol.TypeArguments.Length
                    let proposedArguments = List[GTypeReference](named.TypeArguments.Count)
                    for var i = 0; i < named.TypeArguments.Count; i++ {
                        let allow = i >= namedSymbol.OriginalDefinition.TypeParameters.Length ||
                            !NullableTypeArgumentViolatesTranslatedConstraints(
                                namedSymbol.OriginalDefinition.TypeParameters[i],
                                namedSymbol
                            )
                        proposedArguments.Add(
                            PromoteNestedPosition(
                                named.TypeArguments[i],
                                namedSymbol.TypeArguments[i],
                                positions,
                                prefix + IndexPosition(offset + i),
                                allowNullable: allow
                            )
                        )
                    }
                    let (refinedContaining, refinedArguments) = CSharpTypeMapper.RefineNamedTypeReferencePromotions(
                        namedSymbol,
                        named,
                        containingType,
                        proposedArguments
                    )
                    var changed = !object.ReferenceEquals(refinedContaining, named.ContainingType)
                    for var i = 0; i < refinedArguments.Count; i++ {
                        changed |= !object.ReferenceEquals(refinedArguments[i], named.TypeArguments[i])
                    }
                    return if changed {
                        cast[GTypeReference](
                            NamedTypeReference(named.Name, refinedArguments, refinedContaining){
                                IsNullable = named.IsNullable
                            }
                        )
                    } else {
                        type
                    }
                }
                return type
            }

            private func CollectByRefTypeParameters(operation IInvocationOperation) HashSet[ITypeParameterSymbol] {
                let definition = operation.TargetMethod.OriginalDefinition
                let result = HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                for argument in operation.Arguments {
                    if argument.Parameter is {RefKind: not RefKind.None} refParam {
                        for tp in definition.TypeParameters {
                            if MentionsTypeParameter(
                                TranslationContext.GetRawCSharpParameterType(
                                    refParam.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                ),
                                tp
                            ) {
                                result.Add(tp)
                            }
                        }
                    }
                }
                return result
            }

            private func PositionIsStrictlyCovariantToRoot(openType ITypeSymbol, position string) bool {
                if position.Length == 0 {
                    return false
                }
                var current ITypeSymbol = openType
                for part in position.Split('.') {
                    if current is not INamedTypeSymbol{TypeKind: TypeKind.Interface} named {
                        return false
                    }
                    let index = int32.Parse(part, System.Globalization.CultureInfo.InvariantCulture)
                    let parameters = FlatTypeArguments(named.OriginalDefinition)
                    let arguments = FlatTypeArguments(named)
                    if index < 0 ||
                        index >= parameters.Count ||
                        index >= arguments.Count ||
                        parameters[index] is not ITypeParameterSymbol{Variance: VarianceKind.Out} {
                        return false
                    }
                    current = arguments[index]
                }
                return true
            }

            private func RefineMethodTypeArgumentBindings(
                method IMethodSymbol,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                excluded HashSet[ITypeParameterSymbol]? = nil,
                flow ObliviousContainerFlow? = nil
            ) {
                if bindings.Count == 0 {
                    return
                }
                let definition = method.OriginalDefinition
                let parameters = List[ITypeParameterSymbol]()
                let typeArguments = List[ITypeSymbol]()
                if method.ContainingType is {} containingType {
                    let containingParams = FlatTypeArguments(containingType.OriginalDefinition)
                    let containingArgs = FlatTypeArguments(containingType)
                    let count = Math.Min(containingParams.Count, containingArgs.Count)
                    for var i = 0; i < count; i++ {
                        if containingParams[i] is ITypeParameterSymbol tp {
                            parameters.Add(tp)
                            typeArguments.Add(containingArgs[i])
                        }
                    }
                }
                let containingCount = parameters.Count
                let methodCount = Math.Min(definition.TypeParameters.Length, method.TypeArguments.Length)
                for var i = 0; i < methodCount; i++ {
                    parameters.Add(definition.TypeParameters[i])
                    typeArguments.Add(method.TypeArguments[i])
                }
                RefineTypeArgumentBindings(parameters, typeArguments, nil, bindings, excluded, containingCount, flow)
            }

            private func RefineNamedTypeArgumentBindings(
                named INamedTypeSymbol,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet]
            ) {
                if bindings.Count == 0 {
                    return
                }
                let flatParams = FlatTypeArguments(named.OriginalDefinition)
                let flatArgs = FlatTypeArguments(named)
                let parameters = List[ITypeParameterSymbol]()
                let typeArguments = List[ITypeSymbol]()
                let count = Math.Min(flatParams.Count, flatArgs.Count)
                for var i = 0; i < count; i++ {
                    if flatParams[i] is ITypeParameterSymbol tp {
                        parameters.Add(tp)
                        typeArguments.Add(flatArgs[i])
                    }
                }
                RefineTypeArgumentBindings(parameters, typeArguments, named, bindings, nil, 0, nil)
            }

            private func RefineTypeArgumentBindings(
                parameters IReadOnlyList[ITypeParameterSymbol],
                typeArguments IReadOnlyList[ITypeSymbol],
                owner INamedTypeSymbol?,
                bindings Dictionary[ITypeParameterSymbol, ObliviousPositionSet],
                excluded HashSet[ITypeParameterSymbol]?,
                firstMutableIndex int32,
                flow ObliviousContainerFlow?
            ) {
                if parameters.Count == 0 {
                    return
                }
                let alreadyNullable = List[HashSet[string]](parameters.Count)
                let freshPromotions = List[HashSet[string]](parameters.Count)
                let initialFresh = List[HashSet[string]](parameters.Count)
                for var i = 0; i < parameters.Count; i++ {
                    let tp = parameters[i]
                    let arg = typeArguments[i]
                    let already = HashSet[string](System.StringComparer.Ordinal)
                    let fresh = HashSet[string](System.StringComparer.Ordinal)
                    CSharpTypeMapper.CollectAnnotatedTypePositions(arg, "", already)
                    let isReceiverFixed = i < firstMutableIndex
                    let isExcluded = excluded != nil && excluded.Contains(tp)
                    if bindings.TryGetValue(tp, out var bound) {
                        let allowTopLevel = !isExcluded &&
                            IsNonNullReferencePosition(arg, includeOblivious: true) &&
                            !NullableTypeArgumentViolatesTranslatedConstraints(tp, owner, flow)
                        for pos in bound.Nullable {
                            if isReceiverFixed {
                                already.Add(pos)
                            } else if !isExcluded && !already.Contains(pos) {
                                if pos == "" {
                                    if allowTopLevel {
                                        fresh.Add(pos)
                                    }
                                } else if IsPromotablePosition(arg, pos, includeOblivious: true) {
                                    fresh.Add(pos)
                                }
                            }
                        }
                        for pos in bound.Platform {
                            if isReceiverFixed {
                                already.Add(pos)
                            } else if !isExcluded && !already.Contains(pos) {
                                if pos == "" {
                                    if allowTopLevel {
                                        fresh.Add(pos)
                                    }
                                } else if IsPromotablePosition(arg, pos, includeOblivious: true) {
                                    fresh.Add(pos)
                                }
                            }
                        }
                    }
                    alreadyNullable.Add(already)
                    freshPromotions.Add(fresh)
                    initialFresh.Add(HashSet[string](fresh, System.StringComparer.Ordinal))
                }
                CSharpTypeMapper.RefineTypeParameterPromotions(
                    parameters,
                    typeArguments,
                    alreadyNullable,
                    freshPromotions
                )
                for var i = firstMutableIndex; i < parameters.Count; i++ {
                    if !bindings.TryGetValue(parameters[i], out var bound) {
                        continue
                    }
                    if !alreadyNullable[i].Contains("") && !freshPromotions[i].Contains("") {
                        bound.Nullable.Remove("")
                        bound.Platform.Remove("")
                    }
                    for pos in initialFresh[i] {
                        if !freshPromotions[i].Contains(pos) {
                            bound.Nullable.Remove(pos)
                            bound.Platform.Remove(pos)
                        }
                    }
                }
            }

            private func PromoteNestedPosition(
                type GTypeReference,
                declared ITypeSymbol,
                positions HashSet[string],
                position string,
                allowNullable bool = true
            ) GTypeReference {
                let inner = PromoteNestedPositions(type, declared, positions, position + ".")!!
                return if allowNullable && positions.Contains(position) && !inner.IsNullable {
                    MakeNullable(inner)!!
                } else {
                    inner
                }
            }
        }
    }
}
