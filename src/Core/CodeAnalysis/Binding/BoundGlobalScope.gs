// <copyright file="BoundGlobalScope.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Global scope-level binding. Enables compilations to be chained.
class BoundGlobalScope {
    /// Initializes a new instance of the (cref:BoundGlobalScope) class.
    /// @param previous Previous compilation global scope.
    /// @param package The entry-point package for the current compilation.
    /// @param packages All distinct packages declared in the current compilation, in declaration order.
    /// @param diagnostics Diagnostics for the current compilation.
    /// @param imports Imports in the current compilation.
    /// @param functions Functions in the current compilation.
    /// @param variables Variables in the current compilation.
    /// @param entryPoint The entry-point function for this compilation, or null if the compilation is a
    /// library.
    /// @param statements Statements in the current compilation.
    convenience init(
        previous BoundGlobalScope?,
        $package PackageSymbol,
        packages ImmutableArray[PackageSymbol],
        diagnostics ImmutableArray[Diagnostic],
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        variables ImmutableArray[VariableSymbol],
        entryPoint FunctionSymbol?,
        statements ImmutableArray[BoundStatement]
    ) {
        init(
            previous,
            $package,
            packages,
            diagnostics,
            imports,
            functions,
            variables,
            ImmutableDictionary[string, TypeSymbol].Empty,
            ImmutableArray[StructSymbol].Empty,
            entryPoint,
            statements
        )
    }

    /// Initializes a new instance of the (cref:BoundGlobalScope) class
    /// with declared type aliases.
    /// @param previous Previous compilation global scope.
    /// @param package The entry-point package for the current compilation.
    /// @param packages All distinct packages declared in the current compilation, in declaration order.
    /// @param diagnostics Diagnostics for the current compilation.
    /// @param imports Imports in the current compilation.
    /// @param functions Functions in the current compilation.
    /// @param variables Variables in the current compilation.
    /// @param typeAliases Type aliases declared in the current compilation.
    /// @param structs User-defined struct types declared in the current compilation.
    /// @param interfaces User-defined interface types declared in the current compilation (Phase 3.B.4).
    /// @param entryPoint The entry-point function for this compilation, or null if the compilation is a
    /// library.
    /// @param statements Statements in the current compilation.
    convenience init(
        previous BoundGlobalScope?,
        $package PackageSymbol,
        packages ImmutableArray[PackageSymbol],
        diagnostics ImmutableArray[Diagnostic],
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        variables ImmutableArray[VariableSymbol],
        typeAliases ImmutableDictionary[string, TypeSymbol],
        structs ImmutableArray[StructSymbol],
        interfaces ImmutableArray[InterfaceSymbol],
        entryPoint FunctionSymbol?,
        statements ImmutableArray[BoundStatement]
    ) {
        init(
            previous,
            $package,
            packages,
            diagnostics,
            imports,
            functions,
            variables,
            typeAliases,
            structs,
            interfaces,
            ImmutableArray[EnumSymbol].Empty,
            entryPoint,
            statements
        )
    }

    /// Initializes a new instance of the (cref:BoundGlobalScope) class with declared enums (#193).
    /// @param previous Previous compilation global scope.
    /// @param package The entry-point package for the current compilation.
    /// @param packages All distinct packages declared in the current compilation, in declaration order.
    /// @param diagnostics Diagnostics for the current compilation.
    /// @param imports Imports in the current compilation.
    /// @param functions Functions in the current compilation.
    /// @param variables Variables in the current compilation.
    /// @param typeAliases Type aliases declared in the current compilation.
    /// @param structs User-defined struct types declared in the current compilation.
    /// @param interfaces User-defined interface types declared in the current compilation (Phase 3.B.4).
    /// @param enums User-defined enum types declared in the current compilation (#193).
    /// @param entryPoint The entry-point function for this compilation, or null if the compilation is a
    /// library.
    /// @param statements Statements in the current compilation.
    convenience init(
        previous BoundGlobalScope?,
        $package PackageSymbol,
        packages ImmutableArray[PackageSymbol],
        diagnostics ImmutableArray[Diagnostic],
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        variables ImmutableArray[VariableSymbol],
        typeAliases ImmutableDictionary[string, TypeSymbol],
        structs ImmutableArray[StructSymbol],
        interfaces ImmutableArray[InterfaceSymbol],
        enums ImmutableArray[EnumSymbol],
        entryPoint FunctionSymbol?,
        statements ImmutableArray[BoundStatement]
    ) {
        init(
            previous,
            $package,
            packages,
            diagnostics,
            imports,
            functions,
            variables,
            typeAliases,
            structs,
            interfaces,
            enums,
            ImmutableArray[DelegateTypeSymbol].Empty,
            entryPoint,
            statements
        )
    }

    /// Initializes a new instance of the (cref:BoundGlobalScope) class with declared named delegate types
    /// (ADR-0059 / issue #255).
    /// @param previous Previous compilation global scope.
    /// @param package The entry-point package for the current compilation.
    /// @param packages All distinct packages declared in the current compilation, in declaration order.
    /// @param diagnostics Diagnostics for the current compilation.
    /// @param imports Imports in the current compilation.
    /// @param functions Functions in the current compilation.
    /// @param variables Variables in the current compilation.
    /// @param typeAliases Type aliases declared in the current compilation.
    /// @param structs User-defined struct types declared in the current compilation.
    /// @param interfaces User-defined interface types declared in the current compilation (Phase 3.B.4).
    /// @param enums User-defined enum types declared in the current compilation (#193).
    /// @param delegates User-declared named delegate types in the current compilation (ADR-0059).
    /// @param entryPoint The entry-point function for this compilation, or null if the compilation is a
    /// library.
    /// @param statements Statements in the current compilation.
    init(
        previous BoundGlobalScope?,
        $package PackageSymbol,
        packages ImmutableArray[PackageSymbol],
        diagnostics ImmutableArray[Diagnostic],
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        variables ImmutableArray[VariableSymbol],
        typeAliases ImmutableDictionary[string, TypeSymbol],
        structs ImmutableArray[StructSymbol],
        interfaces ImmutableArray[InterfaceSymbol],
        enums ImmutableArray[EnumSymbol],
        delegates ImmutableArray[DelegateTypeSymbol],
        entryPoint FunctionSymbol?,
        statements ImmutableArray[BoundStatement]
    ) {
        if previous != nil {
            throw ArgumentException(
                "Chaining a global scope through 'previous' is not supported; pass nil.",
                "previous"
            )
        }
        Previous = previous
        Package = $package
        Packages = packages
        Diagnostics = diagnostics
        Imports = imports
        Functions = functions
        Variables = variables
        TypeAliases = typeAliases
        Structs = structs
        Interfaces = interfaces
        Enums = enums
        Delegates = if delegates.IsDefault { ImmutableArray[DelegateTypeSymbol].Empty } else { delegates }
        EntryPoint = entryPoint
        Statements = statements
    }

    /// Initializes a new instance of the (cref:BoundGlobalScope) class
    /// with declared type aliases.
    /// @param previous Previous compilation global scope.
    /// @param package The entry-point package for the current compilation.
    /// @param packages All distinct packages declared in the current compilation, in declaration order.
    /// @param diagnostics Diagnostics for the current compilation.
    /// @param imports Imports in the current compilation.
    /// @param functions Functions in the current compilation.
    /// @param variables Variables in the current compilation.
    /// @param typeAliases Type aliases declared in the current compilation.
    /// @param structs User-defined struct types declared in the current compilation.
    /// @param entryPoint The entry-point function for this compilation, or null if the compilation is a
    /// library.
    /// @param statements Statements in the current compilation.
    convenience init(
        previous BoundGlobalScope?,
        $package PackageSymbol,
        packages ImmutableArray[PackageSymbol],
        diagnostics ImmutableArray[Diagnostic],
        imports ImmutableArray[ImportSymbol],
        functions ImmutableArray[FunctionSymbol],
        variables ImmutableArray[VariableSymbol],
        typeAliases ImmutableDictionary[string, TypeSymbol],
        structs ImmutableArray[StructSymbol],
        entryPoint FunctionSymbol?,
        statements ImmutableArray[BoundStatement]
    ) {
        init(
            previous,
            $package,
            packages,
            diagnostics,
            imports,
            functions,
            variables,
            typeAliases,
            structs,
            ImmutableArray[InterfaceSymbol].Empty,
            entryPoint,
            statements
        )
    }

    /// Gets the previous compilation global scope.
    prop Previous BoundGlobalScope? {
        get;
    }

    /// Gets the entry-point package symbol for the current compilation. This
    /// is the package owning the synthesized top-level statements or the
    /// explicit `Main` function, and it is the package whose
    /// `<Program>` type holds the assembly's entry point.
    prop Package PackageSymbol {
        get;
    }

    /// Gets all distinct packages declared across the current compilation's
    /// syntax trees, in first-seen declaration order. Each user-defined
    /// function is tagged with its declaring package via
    /// (cref:FunctionSymbol.Package).
    prop Packages ImmutableArray[PackageSymbol] {
        get;
    }

    /// Gets the diagnostics for the current compilation.
    prop Diagnostics ImmutableArray[Diagnostic] {
        get;
    }

    /// Gets the imports declared by this compilation's own syntax trees. A
    /// global scope is never chained (ADR-0212 S8), so this is every import
    /// visible to the compilation.
    prop Imports ImmutableArray[ImportSymbol] {
        get;
    }

    /// Gets the functions in the current compilation.
    prop Functions ImmutableArray[FunctionSymbol] {
        get;
    }

    /// Gets the variables in the current compilation.
    prop Variables ImmutableArray[VariableSymbol] {
        get;
    }

    /// Gets the type aliases declared in the current compilation.
    prop TypeAliases ImmutableDictionary[string, TypeSymbol] {
        get;
    }

    /// Gets the user-defined struct types declared in the current compilation.
    prop Structs ImmutableArray[StructSymbol] {
        get;
    }

    /// Gets the user-defined interface types declared in the current compilation (Phase 3.B.4).
    prop Interfaces ImmutableArray[InterfaceSymbol] {
        get;
    }

    /// Gets the user-defined enum types declared in the current compilation (#193).
    prop Enums ImmutableArray[EnumSymbol] {
        get;
    }

    /// Gets the user-declared named delegate types in the current compilation (ADR-0059 / issue #255).
    prop Delegates ImmutableArray[DelegateTypeSymbol] {
        get;
    }

    private var _declaredTypeAliases ImmutableArray[TypeAliasSymbol] = ImmutableArray[TypeAliasSymbol].Empty
    private var _aliasDeclaringPackages ImmutableDictionary[string, string] = ImmutableDictionary[string, string].Empty

    /// Gets the source-declared `type Name = Target` alias symbols in declaration order (#5333).
    internal prop DeclaredTypeAliases ImmutableArray[TypeAliasSymbol] {
        get {
            return _declaredTypeAliases
        }
        set {
            _declaredTypeAliases = value
        }
    }

    internal prop AliasDeclaringPackages ImmutableDictionary[string, string] {
        get {
            return _aliasDeclaringPackages
        }
        set {
            _aliasDeclaringPackages = value
        }
    }

    private var _failedCalls ImmutableArray[BoundErrorExpression] = ImmutableArray[BoundErrorExpression].Empty

    /// Gets the failed-call records collected while binding declaration-phase expressions (field initializers, parameter defaults).
    internal prop FailedCalls ImmutableArray[BoundErrorExpression] {
        get {
            return _failedCalls
        }
        set {
            _failedCalls = value
        }
    }

    /// Gets the synthesized or explicit entry-point function for this compilation,
    /// or null if the compilation produces a library (no entry point).
    prop EntryPoint FunctionSymbol? {
        get;
    }

    /// Gets the statements in the current compilation.
    prop Statements ImmutableArray[BoundStatement] {
        get;
    }

    /// Gets or sets the reference resolver that bound this global scope (#4729).
    internal prop References ReferenceResolver?

    /// Gets the active preprocessor symbol set used by
    /// `[Conditional("SYMBOL")]` call-site elision (ADR-0047 §6 /
    /// issue #176). Threaded onto the bound global scope so that
    /// (cref:Binder.BindProgram(BoundGlobalScope, Symbols.ReferenceResolver)) — which builds its own scope
    /// chain
    /// from this snapshot — can rehydrate the same symbol set when binding
    /// function bodies. Defaults to (cref:ImmutableHashSet{T}.Empty).
    private var _preprocessorSymbols ImmutableHashSet[string] = ImmutableHashSet[string].Empty

    // Header errors survive body-only reuse; body-local errors stay on BinderContext.
    internal var SourceNullableAnnotationErrors ImmutableHashSet[TypeParameterSymbol] =
    ImmutableHashSet[TypeParameterSymbol].Empty

    prop PreprocessorSymbols ImmutableHashSet[string] {
        get {
            return _preprocessorSymbols
        }

        internal set {
            _preprocessorSymbols = value
        }
    }

    internal prop ConditionalCompilation ConditionalCompilationMap? {
        get;
        set;
    }

    /// Gets the distinct set of friend-assembly names this compilation
    /// declares via `@assembly:InternalsVisibleTo("...")` annotations
    /// (issue #1929/#1953). The emitter writes a real
    /// (cref:System.Runtime.CompilerServices.InternalsVisibleToAttribute)
    /// custom attribute row for each entry so the producer genuinely opts
    /// in to cross-assembly internal access — there is no consumer-side
    /// name-based heuristic.
    private var _friendAssemblies ImmutableArray[string] = ImmutableArray[string].Empty

    prop FriendAssemblies ImmutableArray[string] {
        get {
            return _friendAssemblies
        }
        internal set {
            _friendAssemblies = value
        }
    }

    /// Gets every file-level `@assembly:` annotation (issue #2237)
    /// EXCEPT `InternalsVisibleTo` (see (cref:FriendAssemblies)),
    /// bound through the general attribute binder so any C#-parity assembly
    /// attribute (`AssemblyVersionAttribute`,
    /// `AssemblyMetadataAttribute`, a same-compilation user attribute,
    /// ...) becomes a real assembly-level `CustomAttribute` row.
    private var _assemblyAttributes ImmutableArray[BoundAttribute] = ImmutableArray[BoundAttribute].Empty

    prop AssemblyAttributes ImmutableArray[BoundAttribute] {
        get {
            return _assemblyAttributes
        }
        internal set {
            _assemblyAttributes = value
        }
    }

    /// Gets every file-level `@module:` annotation, bound through the
    /// general attribute binder for emission on the module metadata row.
    private var _moduleAttributes ImmutableArray[BoundAttribute] = ImmutableArray[BoundAttribute].Empty

    prop ModuleAttributes ImmutableArray[BoundAttribute] {
        get {
            return _moduleAttributes
        }
        internal set {
            _moduleAttributes = value
        }
    }

    /// Gets or sets the consumer assembly name this global scope was bound for (#6070).
    internal prop ConsumerAssemblyName string?

    internal prop HasExplicitConsumerAssemblyName bool

    /// Gets the interactive submission import set this scope was bound with
    /// (ADR-0156 Phase 2), or `null` for an ordinary
    /// compilation. Carried on the scope so `BindProgram`'s
    /// freshly-derived scope chain rehydrates prior-submission metadata
    /// lookup when binding member bodies.
    prop SubmissionImports SubmissionImports? {
        get;
        internal set;
    }

    /// Gets or sets every anonymous-class type (issue #2224) synthesized
    /// while binding this compilation's top-level statements and (once
    /// `Binder.BindProgram` runs) its function/method bodies.
    /// `Binder.BindProgram` unions this set into the emitted
    /// `BoundProgram.Structs` so every synthesized shape gets a real
    /// TypeDef, regardless of which phase's bind pass first encountered its
    /// shape.
    private var _anonymousTypes ImmutableArray[StructSymbol] = ImmutableArray[StructSymbol].Empty

    internal prop AnonymousTypes ImmutableArray[StructSymbol] {
        get {
            return _anonymousTypes
        }
        set {
            _anonymousTypes = value
        }
    }

    /// Gets or sets the map from each "rich" anonymous-object literal (one
    /// carrying a base/interface clause, method, or event — ADR-0146 / issue
    /// #2243) to its compiler-synthesized backing class. Populated while
    /// binding the global scope and consumed by `Binder.BindProgram`
    /// (which rehydrates it onto the fresh body-binding scope) so a literal
    /// appearing inside a function or method body binds to the right
    /// synthesized class.
    private var _richAnonymousClassMap Dictionary[AnonymousClassExpressionSyntax, StructSymbol] = Dictionary[
        AnonymousClassExpressionSyntax,
        StructSymbol
    ]()

    internal prop RichAnonymousClassMap Dictionary[AnonymousClassExpressionSyntax, StructSymbol] {
        get {
            return _richAnonymousClassMap
        }
        set {
            _richAnonymousClassMap = value
        }
    }

    private var _richAnonymousObjectPlans Dictionary[
        RichAnonymousObjectBindingKey,
        RichAnonymousObjectPlan
    ] = Dictionary[RichAnonymousObjectBindingKey, RichAnonymousObjectPlan]()

    internal prop RichAnonymousObjectPlans Dictionary[RichAnonymousObjectBindingKey, RichAnonymousObjectPlan] {
        get {
            return _richAnonymousObjectPlans
        }
        set {
            _richAnonymousObjectPlans = value
        }
    }

    private var _latestRichAnonymousObjectPlans Dictionary[StructSymbol, RichAnonymousObjectPlan] = Dictionary[
        StructSymbol,
        RichAnonymousObjectPlan
    ]()

    internal prop LatestRichAnonymousObjectPlans Dictionary[StructSymbol, RichAnonymousObjectPlan] {
        get {
            return _latestRichAnonymousObjectPlans
        }
        set {
            _latestRichAnonymousObjectPlans = value
        }
    }

    private var _structuralAdapters StructuralAdapterRegistry = StructuralAdapterRegistry()

    internal prop StructuralAdapters StructuralAdapterRegistry {
        get {
            return _structuralAdapters
        }
        set {
            _structuralAdapters = value
        }
    }

    internal prop HasNativeProtocols bool ->
    Interfaces.Any((type InterfaceSymbol) -> type.IsProtocol) ||
        StructuralAdapters.HasNativeProtocolDeclarations ||
        StructuralAdapters.ProtocolEntries.Count != 0 ||
        StructuralAdapters.ImportedProtocolEntries.Count != 0 ||
        StructuralAdapters.ProtocolOperations.Count != 0

    /// Gets or sets the ref-kind delegate cache (issue #3501 A2) shared with
    /// `BindProgram`'s body-binding pass so a function-type shape with
    /// `ref`/`out`/`in` slots resolves to one synthesized
    /// delegate symbol across both passes.
    internal prop RefDelegateCache SynthesizedRefDelegateCache?

    /// Gets or sets the anonymous-class-literal type cache (issue #2224)
    /// shared with `BindProgram`'s body-binding pass (issue #5281), so a shape
    /// bound in a top-level statement and the same shape bound in a body resolve
    /// to one synthesized type, and the two passes cannot both emit
    /// `<>AnonymousType0`.
    internal prop AnonymousTypeCache AnonymousTypeCache?

    private sealed class CachedBodyParentScopeBox {
        internal init(declScope BoundScope, references ReferenceResolver?) {
            DeclScope = declScope
            References = references
        }

        internal prop DeclScope BoundScope {
            get;
        }

        internal prop References ReferenceResolver? {
            get;
        }
    }

    private var _treeIndex GlobalScopeTreeIndex?
    private var _treeIndexAliases Dictionary[SyntaxTree, SyntaxTree]?
    private var _cachedBodyParentScope CachedBodyParentScopeBox?

    /// Returns a cached read-only declaration lookup scope for body-binding passes (#6426).
    internal func GetOrCreateCachedBodyParentScope(
        effectiveRefs ReferenceResolver?,
        factory() -> BoundScope
    ) BoundScope {
        let existing = System.Threading.Volatile.Read[CachedBodyParentScopeBox?](&_cachedBodyParentScope)
        if existing != nil && object.ReferenceEquals(existing.References, effectiveRefs) {
            return existing.DeclScope
        }
        let built = factory()
        if existing == nil {
            let box = CachedBodyParentScopeBox(built, effectiveRefs)
            let winner = System.Threading.Interlocked.CompareExchange(&_cachedBodyParentScope, box, nil) ?? box
            if object.ReferenceEquals(winner.References, effectiveRefs) {
                return winner.DeclScope
            }
        }
        return built
    }

    internal func ShareCachedBodyParentScopeFrom(other BoundGlobalScope) {
        if System.Threading.Volatile.Read[CachedBodyParentScopeBox?](&other._cachedBodyParentScope) is {} existing {
            System.Threading.Volatile.Write[CachedBodyParentScopeBox?](&_cachedBodyParentScope, existing)
        }
    }

    internal func RepointCachedParentScopeImports(oldTree SyntaxTree, newTree SyntaxTree) {
        if System.Threading.Volatile.Read[CachedBodyParentScopeBox?](&_cachedBodyParentScope) is {} cached {
            cached.DeclScope.RepointCachedImportTree(oldTree, newTree)
        }
    }

    /// Returns the lazily built per-tree symbol index for this scope (#6426).
    internal func GetOrBuildTreeIndex() GlobalScopeTreeIndex {
        let existing = System.Threading.Volatile.Read[GlobalScopeTreeIndex?](&_treeIndex)
        if existing != nil {
            return existing
        }
        let built = GlobalScopeTreeIndex.Build(this)
        return System.Threading.Interlocked.CompareExchange(&_treeIndex, built, nil) ?? built
    }

    /// Returns the declaration slice for [`tree`](paramref), resolving fork tree aliases when present (#6426).
    internal func GetTreeMembers(tree SyntaxTree) GlobalScopeTreeMembers {
        let index = GetOrBuildTreeIndex()
        if _treeIndexAliases is {} aliases && aliases.TryGetValue(tree, out var originTree) {
            return index.GetMembers(originTree)
        }
        return index.GetMembers(tree)
    }

    internal prop ExistingTreeIndex GlobalScopeTreeIndex? -> System
        .Threading
        .Volatile
        .Read[GlobalScopeTreeIndex?](&_treeIndex)

    /// True when this scope has a shared per-tree index and fork tree-alias table covering every
    /// repointed tree (`BuildBodyOnlyPlan`), distinguishing it from member-level forks (#6426).
    internal prop HasMappedTreeIndex bool -> System
        .Threading
        .Volatile
        .Read[GlobalScopeTreeIndex?](&_treeIndex) != nil &&
        _treeIndexAliases != nil

    // Default denotes a fork that must rediscover interceptor symbols from its updated declarations.
    internal var InterceptorFunctions ImmutableArray[FunctionSymbol]
    internal var InterceptorIndex Dictionary[string, InterceptorMapping]?

    internal var TopLevelCallEffects CallEffectDependencySnapshot?

    /// Exact syntax trees from which (cref:Statements) were bound, preserving provenance even when
    /// top-level lowering wraps the root block in a synthesized statement without syntax (e.g. `defer`) (#6178).
    internal var GlobalStatementTrees ImmutableArray[SyntaxTree] = ImmutableArray[SyntaxTree].Empty

    internal func AttachSharedTreeIndex(index GlobalScopeTreeIndex, aliases Dictionary[SyntaxTree, SyntaxTree]? = nil) {
        System.Threading.Volatile.Write[GlobalScopeTreeIndex?](&_treeIndex, index)
        _treeIndexAliases = aliases
    }

    /// Creates a shallow fork copy that shares immutable declaration tables with this scope
    /// while isolating mutable caches and replacing functions, delegates, and diagnostics (#6269, #6270).
    /// @param interceptorFunctions The fork's interceptor set, recomputed by a fork that changes
    /// declarations. The default carries this scope's set over, which is what a fork that leaves every
    /// declaration alone needs: (cref:InterceptorFunctions) then stays a bound fact rather than becoming
    /// unknown (#6765).
    internal func CreateForkCopy(
        diagnostics ImmutableArray[Diagnostic],
        functions ImmutableArray[FunctionSymbol],
        failedCalls ImmutableArray[BoundErrorExpression],
        delegates ImmutableArray[DelegateTypeSymbol] = default(ImmutableArray[DelegateTypeSymbol]),
        refDelegateCache SynthesizedRefDelegateCache? = nil,
        interceptorFunctions ImmutableArray[FunctionSymbol] = default(ImmutableArray[FunctionSymbol])
    ) BoundGlobalScope {
        let copy = BoundGlobalScope(
            previous: nil,
            Package,
            Packages,
            diagnostics,
            Imports,
            functions,
            Variables,
            TypeAliases,
            Structs,
            Interfaces,
            Enums,
            if delegates.IsDefault { Delegates } else { delegates },
            EntryPoint,
            Statements
        )
        copy.DeclaredTypeAliases = DeclaredTypeAliases
        copy.AliasDeclaringPackages = AliasDeclaringPackages
        copy.FailedCalls = failedCalls
        copy.References = References
        copy.SourceNullableAnnotationErrors = SourceNullableAnnotationErrors
        copy.PreprocessorSymbols = PreprocessorSymbols
        copy.ConditionalCompilation = ConditionalCompilation
        copy.FriendAssemblies = FriendAssemblies
        copy.AssemblyAttributes = AssemblyAttributes
        copy.ModuleAttributes = ModuleAttributes
        copy.ConsumerAssemblyName = ConsumerAssemblyName
        copy.HasExplicitConsumerAssemblyName = HasExplicitConsumerAssemblyName
        copy.SubmissionImports = SubmissionImports
        copy.AnonymousTypes = AnonymousTypes
        copy.TopLevelCallEffects = TopLevelCallEffects
        copy.InterceptorFunctions = if interceptorFunctions.IsDefault {
            InterceptorFunctions
        } else {
            interceptorFunctions
        }
        copy.InterceptorIndex = if interceptorFunctions.IsDefault {
            InterceptorIndex
        } else if interceptorFunctions.IsEmpty {
            nil
        } else {
            InvocationInterceptorLowerer.TargetIndex(interceptorFunctions)
        }
        copy.GlobalStatementTrees = GlobalStatementTrees
        if RichAnonymousClassMap.Count > 0 {
            for kv in RichAnonymousClassMap {
                copy.RichAnonymousClassMap[kv.Key] = kv.Value
            }
        }
        if RichAnonymousObjectPlans.Count > 0 {
            for kv in RichAnonymousObjectPlans {
                copy.RichAnonymousObjectPlans[kv.Key] = kv.Value
            }
        }
        if LatestRichAnonymousObjectPlans.Count > 0 {
            for kv in LatestRichAnonymousObjectPlans {
                copy.LatestRichAnonymousObjectPlans[kv.Key] = kv.Value
            }
        }
        copy.RefDelegateCache = refDelegateCache ?? RefDelegateCache?.CreateSpeculativeCopy()
        copy.AnonymousTypeCache = AnonymousTypeCache?.CreateBodyPassCopy()
        return copy
    }
}
